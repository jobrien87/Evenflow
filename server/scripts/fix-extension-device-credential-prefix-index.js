// One-time data fixup, run automatically before `prisma db push` on every
// deploy (see render.yaml's startCommand, and fix-removed-lead-statuses.js,
// which calls this directly as a guaranteed-to-execute hook — see the
// comment there for why). ExtensionDevice.credentialPrefix is a brand-new
// nullable column (Phase 4 of the Call Intelligence build) that's never
// held data in production before this deploy — Prisma's `db push` flags
// adding its unique constraint as a "possible data loss" change purely
// because it can't know in advance whether duplicate values exist, not
// because any real data is at risk here. Pre-creating the exact same
// index Prisma would create lets `db push` see the schema is already
// satisfied, so it never raises that warning (or needs
// --accept-data-loss) for this column again.
//
// Idempotent and safe to run on every deploy indefinitely: checks whether
// the index already exists before doing anything, so once it's created
// (this run or any future one, including a real `prisma db push` success),
// every later run is a harmless no-op. CONCURRENTLY avoids locking the
// table for reads/writes while building the index; IF NOT EXISTS is pure
// defense-in-depth on top of the explicit existence check below. If a
// genuine duplicate value somehow existed, this throws a clear, specific
// Postgres error naming it — a far better signal than Prisma's generic
// warning — and the deploy fails loudly here instead of silently.
const { PrismaClient } = require('@prisma/client');

async function ensureCredentialPrefixUniqueIndex(prisma) {
  const existing = await prisma.$queryRawUnsafe(`
    SELECT 1 FROM pg_indexes WHERE tablename = 'ExtensionDevice' AND indexname = 'ExtensionDevice_credentialPrefix_key'
    LIMIT 1
  `);

  if (existing && existing.length > 0) {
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
