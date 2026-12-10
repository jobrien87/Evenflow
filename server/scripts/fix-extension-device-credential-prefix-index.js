// One-time data fixup, run automatically before `prisma db push` on every
// deploy (see render.yaml's startCommand, and fix-removed-lead-statuses.js,
// which calls this directly as a guaranteed-to-execute hook — see the
// comment there for why). credentialPrefix/credentialSecretHash are
// brand-new nullable columns (Phase 4 of the Call Intelligence build)
// that have never existed in production before this deploy — confirmed
// live: `prisma db push` failed with "column \"credentialPrefix\" does
// not exist" when this script tried to index a column that had in fact
// never been added at all, not just never indexed. Prisma's own warning
// ("A unique constraint... will be added") only ever surfaces the
// constraint half of that as a "possible data loss" risk — it can't know
// in advance whether duplicate values exist, not because any real data
// is actually at risk on a column that's never held any. This adds the
// column(s) first if missing, then pre-creates the exact unique index
// Prisma would, so `db push` finds the schema already fully satisfied
// and never raises that warning (or needs --accept-data-loss) again.
//
// Idempotent and safe to run on every deploy indefinitely: checks each
// column's/the index's real existence before doing anything, so once
// everything is in place (this run, or any future `prisma db push`
// success), every later run is a harmless no-op. CONCURRENTLY on the
// index avoids locking the table for reads/writes while building it;
// IF NOT EXISTS is pure defense-in-depth on top of the explicit
// existence checks below. If a genuine duplicate value somehow existed
// once the column is populated, the index step throws a clear, specific
// Postgres error naming it — a far better signal than Prisma's generic
// warning — and the deploy fails loudly here instead of silently.
const { PrismaClient } = require('@prisma/client');

async function columnExists(prisma, table, column) {
  const rows = await prisma.$queryRawUnsafe(
    `SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = $2 LIMIT 1`,
    table, column
  );
  return rows && rows.length > 0;
}

async function ensureCredentialPrefixUniqueIndex(prisma) {
  if (!(await columnExists(prisma, 'ExtensionDevice', 'credentialPrefix'))) {
    await prisma.$executeRawUnsafe(`ALTER TABLE "ExtensionDevice" ADD COLUMN IF NOT EXISTS "credentialPrefix" TEXT`);
    console.log('[fix-extension-device-credential-prefix-index] Added the missing credentialPrefix column.');
  }
  if (!(await columnExists(prisma, 'ExtensionDevice', 'credentialSecretHash'))) {
    await prisma.$executeRawUnsafe(`ALTER TABLE "ExtensionDevice" ADD COLUMN IF NOT EXISTS "credentialSecretHash" TEXT`);
    console.log('[fix-extension-device-credential-prefix-index] Added the missing credentialSecretHash column.');
  }

  const existingIndex = await prisma.$queryRawUnsafe(`
    SELECT 1 FROM pg_indexes WHERE tablename = 'ExtensionDevice' AND indexname = 'ExtensionDevice_credentialPrefix_key'
    LIMIT 1
  `);
  if (existingIndex && existingIndex.length > 0) {
    console.log('[fix-extension-device-credential-prefix-index] Index already exists — nothing to do.');
    return;
  }

  await prisma.$executeRawUnsafe(`
    CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "ExtensionDevice_credentialPrefix_key" ON "ExtensionDevice" ("credentialPrefix")
  `);
  console.log('[fix-extension-device-credential-prefix-index] Created the unique index on ExtensionDevice.credentialPrefix.');
}

async function main() {
  const prisma = new PrismaClient();
  try {
    await ensureCredentialPrefixUniqueIndex(prisma);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[fix-extension-device-credential-prefix-index] failed:', err);
    process.exit(1);
  });
}

module.exports = { ensureCredentialPrefixUniqueIndex };
