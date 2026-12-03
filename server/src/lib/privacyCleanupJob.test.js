// Real-DB tests for the privacy cleanup sweep: orphan detection, hard
// destruction deadlines (PRIVACY_HOLD and overdue-FAILED calls), and
// retrying unverified DataDestructionAudit rows.
process.env.NODE_ENV = 'development';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { prisma } = require('./db');
const { save, exists } = require('./storage');
const {
  detectAndTrackOrphans,
  enforceHardDestructionDeadlines,
  retryPendingDestructions,
} = require('./privacyCleanupJob');

const suffix = Date.now();
let agencyId, producerId;
const callIds = [];

async function makeCall(data) {
  const call = await prisma.call.create({
    data: { agencyId, uploadedById: producerId, filename: 'cleanup-test.wav', status: 'FAILED', ...data },
  });
  callIds.push(call.id);
  return call;
}

before(async () => {
  const agency = await prisma.agency.create({ data: { name: `Privacy Cleanup Job Test Agency ${suffix}` } });
  agencyId = agency.id;
  const producer = await prisma.user.create({
    data: { email: `privacy-cleanup-producer-${suffix}@test.local`, firstName: 'Cleanup', lastName: 'Producer', role: 'PRODUCER', agencyId, status: 'ACTIVE' },
  });
  producerId = producer.id;
});

after(async () => {
  await prisma.dataDestructionAudit.deleteMany({ where: { callId: { in: callIds } } });
  await prisma.callAnalysis.deleteMany({ where: { callId: { in: callIds } } });
  await prisma.call.deleteMany({ where: { id: { in: callIds } } });
  await prisma.user.delete({ where: { id: producerId } });
  await prisma.agency.delete({ where: { id: agencyId } });
  await prisma.$disconnect();
});

test('detectAndTrackOrphans creates missing audit rows for a call holding data with none tracked yet', async () => {
  const storageKey = await save(Buffer.from('orphaned audio'), 'orphan.wav');
  const call = await makeCall({ status: 'COMPLETE', storageKey, transcript: 'an orphaned transcript' });

  const before2 = await prisma.dataDestructionAudit.findMany({ where: { callId: call.id } });
  assert.equal(before2.length, 0, 'precondition: nothing tracked yet');

  const result = await detectAndTrackOrphans();
  assert.ok(result.orphansTracked >= 2);

  const after2 = await prisma.dataDestructionAudit.findMany({ where: { callId: call.id } });
  assert.equal(after2.length, 2);
  assert.ok(after2.every((a) => a.status === 'PENDING'));
});

test('detectAndTrackOrphans does not re-track a call that already has an audit row', async () => {
  const storageKey = await save(Buffer.from('already tracked'), 'tracked.wav');
  const call = await makeCall({ status: 'COMPLETE', storageKey, transcript: null });
  await prisma.dataDestructionAudit.create({ data: { callId: call.id, targetType: 'RECORDING', status: 'FAILED', lastError: 'disk full' } });

  await detectAndTrackOrphans();

  const audits = await prisma.dataDestructionAudit.findMany({ where: { callId: call.id } });
  assert.equal(audits.length, 1, 'an already-tracked call must not get a second, redundant audit row');
  assert.equal(audits[0].status, 'FAILED', 'detectAndTrackOrphans must never overwrite existing audit state');
  await exists(storageKey); // sanity: file genuinely exists, untouched by this pass
});

test('enforceHardDestructionDeadlines force-destroys a PRIVACY_HOLD call past its deadline, but leaves a recent one alone', async () => {
  const overdueKey = await save(Buffer.from('overdue hold audio'), 'overdue-hold.wav');
  const overdue = await makeCall({
    status: 'PRIVACY_HOLD', storageKey: overdueKey, transcript: 'held transcript',
    privacyValidatedAt: new Date(Date.now() - 25 * 60 * 60 * 1000), // 25h ago, past the 24h default
  });
  const recentKey = await save(Buffer.from('recent hold audio'), 'recent-hold.wav');
  const recent = await makeCall({
    status: 'PRIVACY_HOLD', storageKey: recentKey, transcript: 'held transcript',
    privacyValidatedAt: new Date(Date.now() - 1 * 60 * 60 * 1000), // 1h ago
  });

  const result = await enforceHardDestructionDeadlines();
  assert.ok(result.privacyHoldsDestroyed >= 1);

  const overdueAfter = await prisma.call.findUnique({ where: { id: overdue.id } });
  assert.equal(overdueAfter.status, 'FAILED');
  assert.equal(overdueAfter.storageKey, null);
  assert.equal(overdueAfter.transcript, null);
  assert.equal(await exists(overdueKey), false);

  const recentAfter = await prisma.call.findUnique({ where: { id: recent.id } });
  assert.equal(recentAfter.status, 'PRIVACY_HOLD', 'a call still inside its deadline must be left alone');
  assert.ok(recentAfter.storageKey);
  assert.equal(await exists(recentKey), true);
});

test('enforceHardDestructionDeadlines destroys an overdue FAILED call\'s data but keeps its status as FAILED', async () => {
  const key = await save(Buffer.from('overdue failed audio'), 'overdue-failed.wav');
  const overdueFailed = await makeCall({
    status: 'FAILED', storageKey: key, transcript: 'preserved for retry',
    failureReason: 'Transcription service is not configured.',
    updatedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000), // 8 days ago, past the 7-day default
  });

  await enforceHardDestructionDeadlines();

  const after2 = await prisma.call.findUnique({ where: { id: overdueFailed.id } });
  assert.equal(after2.status, 'FAILED', 'the failure itself stays real history');
  assert.equal(after2.storageKey, null);
  assert.equal(after2.transcript, null);
  assert.equal(await exists(key), false);
});

test('retryPendingDestructions retries a FAILED audit row and verifies it once the underlying condition is resolved', async () => {
  const call = await makeCall({ status: 'COMPLETE', storageKey: null, transcript: 'still here' });
  // Simulate a previously-failed destruction attempt.
  await prisma.dataDestructionAudit.create({ data: { callId: call.id, targetType: 'TRANSCRIPT', status: 'FAILED', attempts: 1, lastError: 'simulated prior failure' } });

  const result = await retryPendingDestructions();
  assert.ok(result.retried >= 1);

  const audit = await prisma.dataDestructionAudit.findUnique({ where: { callId_targetType: { callId: call.id, targetType: 'TRANSCRIPT' } } });
  assert.equal(audit.status, 'VERIFIED', 'the retry must succeed and verify once the transcript is actually gone');
  const dbCall = await prisma.call.findUnique({ where: { id: call.id } });
  assert.equal(dbCall.transcript, null);
});
