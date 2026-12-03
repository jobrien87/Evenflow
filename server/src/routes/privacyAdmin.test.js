// Real-DB, real-HTTP tests for the Platform-Owner-only Privacy &
// Destruction monitoring routes.
process.env.NODE_ENV = 'development';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const bcrypt = require('bcryptjs');
const { prisma } = require('../lib/db');
const { createSession } = require('../lib/auth');
const { save, exists } = require('../lib/storage');
const app = require('../app');

const suffix = Date.now();
let agencyId, ownerId, ownerCookie, platformOwnerId, platformOwnerCookie, producerId, server, baseUrl;
const callIds = [];

async function makeCall(data) {
  const call = await prisma.call.create({
    data: { agencyId, uploadedById: producerId, filename: `privacy-admin-test-${callIds.length}.wav`, status: 'FAILED', ...data },
  });
  callIds.push(call.id);
  return call;
}

before(async () => {
  const hash = await bcrypt.hash('TestPass123!', 12);
  const agency = await prisma.agency.create({ data: { name: `Privacy Admin Test Agency ${suffix}` } });
  agencyId = agency.id;

  const owner = await prisma.user.create({
    data: { email: `privacy-admin-owner-${suffix}@test.local`, passwordHash: hash, firstName: 'Privacy', lastName: 'Owner', role: 'AGENCY_OWNER', agencyId, status: 'ACTIVE' },
  });
  ownerId = owner.id;
  ownerCookie = `evenflow_session=${(await createSession(ownerId)).rawToken}`;

  const producer = await prisma.user.create({
    data: { email: `privacy-admin-producer-${suffix}@test.local`, passwordHash: hash, firstName: 'Privacy', lastName: 'Producer', role: 'PRODUCER', agencyId, status: 'ACTIVE' },
  });
  producerId = producer.id;

  const platformOwner = await prisma.user.create({
    data: { email: `privacy-admin-platform-${suffix}@test.local`, passwordHash: hash, firstName: 'Privacy', lastName: 'Platform', role: 'PLATFORM_OWNER', status: 'ACTIVE' },
  });
  platformOwnerId = platformOwner.id;
  platformOwnerCookie = `evenflow_session=${(await createSession(platformOwnerId)).rawToken}`;

  await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await prisma.dataDestructionAudit.deleteMany({ where: { callId: { in: callIds } } });
  await prisma.callAnalysis.deleteMany({ where: { callId: { in: callIds } } });
  await prisma.call.deleteMany({ where: { id: { in: callIds } } });
  await prisma.session.deleteMany({ where: { userId: { in: [ownerId, platformOwnerId] } } });
  await prisma.user.deleteMany({ where: { id: { in: [ownerId, producerId, platformOwnerId] } } });
  await prisma.agency.delete({ where: { id: agencyId } }).catch(() => {});
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

test('every privacy-admin route is Platform-Owner-only — an agency owner is forbidden', async () => {
  const res = await fetch(`${baseUrl}/api/privacy-admin/summary`, { headers: { Cookie: ownerCookie } });
  assert.equal(res.status, 403);
});

test('GET /summary returns real counts reflecting current state', async () => {
  const key = await save(Buffer.from('summary test audio'), 'summary.wav');
  await makeCall({ status: 'PRIVACY_HOLD', storageKey: key, transcript: 'held', privacyValidatedAt: new Date(), privacyValidationFindings: [{ category: 'NAME', excerpt: 'x' }] });

  const res = await fetch(`${baseUrl}/api/privacy-admin/summary`, { headers: { Cookie: platformOwnerCookie } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.summary.privacyHoldsCount >= 1);
  assert.equal(typeof body.summary.privacyHoldMaxHours, 'number');
});

test('GET /destruction-audits lists audits with call context, filterable by status', async () => {
  const call = await makeCall({ status: 'COMPLETE', storageKey: null, transcript: null });
  await prisma.dataDestructionAudit.create({ data: { callId: call.id, targetType: 'TRANSCRIPT', status: 'FAILED', lastError: 'simulated' } });

  const res = await fetch(`${baseUrl}/api/privacy-admin/destruction-audits?status=FAILED`, { headers: { Cookie: platformOwnerCookie } });
  assert.equal(res.status, 200);
  const body = await res.json();
  const row = body.audits.find((a) => a.callId === call.id);
  assert.ok(row, 'the failed audit for this call must appear in the filtered list');
  assert.equal(row.call.filename, call.filename);
});

test('GET /privacy-holds flags an overdue hold but not a recent one', async () => {
  const overdueKey = await save(Buffer.from('overdue'), 'overdue.wav');
  const overdue = await makeCall({
    status: 'PRIVACY_HOLD', storageKey: overdueKey, transcript: 'held',
    privacyValidatedAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
    privacyValidationFindings: [{ category: 'MEDICAL', excerpt: 'x' }],
  });
  const recentKey = await save(Buffer.from('recent'), 'recent.wav');
  const recent = await makeCall({
    status: 'PRIVACY_HOLD', storageKey: recentKey, transcript: 'held',
    privacyValidatedAt: new Date(),
    privacyValidationFindings: [{ category: 'NAME', excerpt: 'x' }],
  });

  const res = await fetch(`${baseUrl}/api/privacy-admin/privacy-holds`, { headers: { Cookie: platformOwnerCookie } });
  assert.equal(res.status, 200);
  const body = await res.json();
  const overdueRow = body.holds.find((h) => h.id === overdue.id);
  const recentRow = body.holds.find((h) => h.id === recent.id);
  assert.equal(overdueRow.overdue, true);
  assert.equal(recentRow.overdue, false);
});

test('POST /calls/:callId/force-destroy destroys a PRIVACY_HOLD call and moves it to FAILED', async () => {
  const key = await save(Buffer.from('force destroy me'), 'force.wav');
  const call = await makeCall({ status: 'PRIVACY_HOLD', storageKey: key, transcript: 'held', privacyValidatedAt: new Date(), privacyValidationFindings: [{ category: 'SSN', excerpt: 'x' }] });

  const res = await fetch(`${baseUrl}/api/privacy-admin/calls/${call.id}/force-destroy`, { method: 'POST', headers: { Cookie: platformOwnerCookie } });
  assert.equal(res.status, 200);

  const after2 = await prisma.call.findUnique({ where: { id: call.id } });
  assert.equal(after2.status, 'FAILED');
  assert.equal(after2.storageKey, null);
  assert.equal(after2.transcript, null);
  assert.equal(await exists(key), false);
});

test('POST /destruction-audits/:id/retry retries one specific failed destruction row', async () => {
  const call = await makeCall({ status: 'COMPLETE', storageKey: null, transcript: 'still here, needs destroying' });
  const audit = await prisma.dataDestructionAudit.create({ data: { callId: call.id, targetType: 'TRANSCRIPT', status: 'FAILED', attempts: 1, lastError: 'simulated' } });

  const res = await fetch(`${baseUrl}/api/privacy-admin/destruction-audits/${audit.id}/retry`, { method: 'POST', headers: { Cookie: platformOwnerCookie } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.audit.status, 'VERIFIED');

  const dbCall = await prisma.call.findUnique({ where: { id: call.id } });
  assert.equal(dbCall.transcript, null);
});
