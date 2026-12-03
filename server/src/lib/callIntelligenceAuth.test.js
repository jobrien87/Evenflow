// Real-database tests for the centralized Call Intelligence authorization
// service — deny-by-default matrix. PlatformCallIntelligenceSettings is a
// genuine platform-wide singleton, so this file captures whatever state
// it finds at start and restores it exactly in after(), rather than
// leaving Call Intelligence enabled/disabled platform-wide for every
// other agency once this file finishes (this suite runs against a shared
// dev database alongside many other test files).
//
//   DATABASE_URL=postgresql://... node --test src/lib/callIntelligenceAuth.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { prisma } = require('./db');
const { evaluate } = require('./callIntelligenceAuth');

const suffix = Date.now();
let agencyId, producerId, otherAgencyProducerId;
let originalGlobalSettings;

before(async () => {
  originalGlobalSettings = await prisma.platformCallIntelligenceSettings.findUnique({ where: { id: 'singleton' } });

  const agency = await prisma.agency.create({ data: { name: `CallIntel Auth Test Agency ${suffix}` } });
  agencyId = agency.id;
  const producer = await prisma.user.create({
    data: { email: `ci-auth-producer-${suffix}@test.local`, firstName: 'CI', lastName: 'Producer', role: 'PRODUCER', agencyId, status: 'ACTIVE' },
  });
  producerId = producer.id;

  const otherAgency = await prisma.agency.create({ data: { name: `CallIntel Auth Other Agency ${suffix}` } });
  const otherProducer = await prisma.user.create({
    data: { email: `ci-auth-other-${suffix}@test.local`, firstName: 'Other', lastName: 'Producer', role: 'PRODUCER', agencyId: otherAgency.id, status: 'ACTIVE' },
  });
  otherAgencyProducerId = otherProducer.id;

  // Global enabled for the rest of this file's tests — the specific
  // "global shutoff" test below flips it off and back on around itself.
  await prisma.platformCallIntelligenceSettings.upsert({
    where: { id: 'singleton' },
    create: { id: 'singleton', enabled: true },
    update: { enabled: true },
  });
});

after(async () => {
  await prisma.extensionDevice.deleteMany({ where: { authorization: { agencyId } } });
  await prisma.producerRecordingEligibility.deleteMany({ where: { authorization: { agencyId } } });
  await prisma.agencyAccessRequest.deleteMany({ where: { authorization: { agencyId } } });
  await prisma.agencyAuthorizationHistory.deleteMany({ where: { authorization: { agencyId } } });
  await prisma.agencyCallIntelligenceAuthorization.deleteMany({ where: { agencyId: { in: [agencyId] } } });
  await prisma.companyRecordingPolicy.deleteMany({ where: { agencyId } });
  await prisma.carrierRecordingPolicy.deleteMany({ where: { agencyId } });
  await prisma.user.deleteMany({ where: { id: { in: [producerId, otherAgencyProducerId] } } });
  await prisma.agency.deleteMany({ where: { name: { contains: `CallIntel Auth Test Agency ${suffix}` } } });
  await prisma.agency.deleteMany({ where: { name: { contains: `CallIntel Auth Other Agency ${suffix}` } } });

  if (originalGlobalSettings) {
    await prisma.platformCallIntelligenceSettings.update({ where: { id: 'singleton' }, data: { enabled: originalGlobalSettings.enabled, accessRequestsOpen: originalGlobalSettings.accessRequestsOpen } });
  } else {
    await prisma.platformCallIntelligenceSettings.deleteMany({ where: { id: 'singleton' } });
  }
  await prisma.$disconnect();
});

test('a brand-new agency is lazily created DISABLED, never APPROVED', async () => {
  const result = await evaluate({ agencyId, userId: producerId, capability: 'temporaryCaptureEnabled', consentConfirmed: true });
  assert.equal(result.allowed, false);
  assert.match(result.reason, /DISABLED/);
  const row = await prisma.agencyCallIntelligenceAuthorization.findUnique({ where: { agencyId } });
  assert.equal(row.status, 'DISABLED');
});

test('global platform shutoff denies capture even for an otherwise-approved agency', async () => {
  await prisma.agencyCallIntelligenceAuthorization.update({
    where: { agencyId },
    data: { status: 'APPROVED', temporaryCaptureEnabled: true },
  });
  await prisma.producerRecordingEligibility.upsert({
    where: { userId: producerId },
    create: { userId: producerId, authorizationId: (await prisma.agencyCallIntelligenceAuthorization.findUnique({ where: { agencyId } })).id, status: 'ELIGIBLE' },
    update: { status: 'ELIGIBLE' },
  });

  await prisma.platformCallIntelligenceSettings.update({ where: { id: 'singleton' }, data: { enabled: false } });
  try {
    const result = await evaluate({ agencyId, userId: producerId, capability: 'temporaryCaptureEnabled', consentConfirmed: true });
    assert.equal(result.allowed, false);
    assert.match(result.reason, /disabled platform-wide/);
  } finally {
    await prisma.platformCallIntelligenceSettings.update({ where: { id: 'singleton' }, data: { enabled: true } });
  }
});

test('an APPROVED agency with the capability enabled, an ELIGIBLE producer and a paired ACTIVE device is allowed', async () => {
  const authorization = await prisma.agencyCallIntelligenceAuthorization.findUnique({ where: { agencyId } });
  const device = await prisma.extensionDevice.create({
    data: { userId: producerId, authorizationId: authorization.id, deviceFingerprint: `fp-capture-${suffix}`, status: 'ACTIVE' },
  });
  const result = await evaluate({ agencyId, userId: producerId, capability: 'temporaryCaptureEnabled', consentConfirmed: true, deviceFingerprint: device.deviceFingerprint });
  assert.equal(result.allowed, true, result.reason);
});

test('capture without a paired device is denied even when everything else is approved', async () => {
  const result = await evaluate({ agencyId, userId: producerId, capability: 'temporaryCaptureEnabled', consentConfirmed: true });
  assert.equal(result.allowed, false);
  assert.match(result.reason, /device/i);
});

test('capture without confirmed consent is denied even with a paired device and everything else approved', async () => {
  const result = await evaluate({ agencyId, userId: producerId, capability: 'temporaryCaptureEnabled', consentConfirmed: false, deviceFingerprint: `fp-capture-${suffix}` });
  assert.equal(result.allowed, false);
  assert.match(result.reason, /consent/i);
});

test('expired authorization is denied', async () => {
  await prisma.agencyCallIntelligenceAuthorization.update({ where: { agencyId }, data: { expiresAt: new Date(Date.now() - 1000) } });
  try {
    const result = await evaluate({ agencyId, userId: producerId, capability: 'temporaryCaptureEnabled', consentConfirmed: true });
    assert.equal(result.allowed, false);
    assert.match(result.reason, /expired/);
  } finally {
    await prisma.agencyCallIntelligenceAuthorization.update({ where: { agencyId }, data: { expiresAt: null } });
  }
});

test('a capability the agency hasn\'t been granted is denied even though the agency is APPROVED', async () => {
  const result = await evaluate({ agencyId, userId: producerId, capability: 'realTimeCoachingEnabled', consentConfirmed: true });
  assert.equal(result.allowed, false);
  assert.match(result.reason, /realTimeCoachingEnabled/);
});

test('a producer who is not ELIGIBLE (e.g. SUSPENDED) is denied regardless of agency approval', async () => {
  await prisma.producerRecordingEligibility.update({ where: { userId: producerId }, data: { status: 'SUSPENDED' } });
  try {
    const result = await evaluate({ agencyId, userId: producerId, capability: 'temporaryCaptureEnabled', consentConfirmed: true });
    assert.equal(result.allowed, false);
    assert.match(result.reason, /SUSPENDED/);
  } finally {
    await prisma.producerRecordingEligibility.update({ where: { userId: producerId }, data: { status: 'ELIGIBLE' } });
  }
});

test('a producer from a different agency cannot evaluate against this agency\'s authorization', async () => {
  const result = await evaluate({ agencyId, userId: otherAgencyProducerId, capability: 'temporaryCaptureEnabled', consentConfirmed: true });
  assert.equal(result.allowed, false);
  assert.match(result.reason, /membership/);
});

test('an active company recording policy restricting temporary capture overrides agency approval', async () => {
  const policy = await prisma.companyRecordingPolicy.create({
    data: { companyName: 'Restricted Co', agencyId, restrictedCapabilities: ['TEMPORARY_CAPTURE'] },
  });
  try {
    const result = await evaluate({ agencyId, userId: producerId, capability: 'temporaryCaptureEnabled', consentConfirmed: true });
    assert.equal(result.allowed, false);
    assert.match(result.reason, /Restricted Co/);
  } finally {
    await prisma.companyRecordingPolicy.delete({ where: { id: policy.id } });
  }
});

test('a device-scoped capability requires a paired, ACTIVE device matching this user and authorization', async () => {
  const authorization = await prisma.agencyCallIntelligenceAuthorization.findUnique({ where: { agencyId } });
  const noDevice = await evaluate({ agencyId, userId: producerId, capability: 'realTimeCoachingEnabled', consentConfirmed: true });
  // Still denied on capability-not-enabled first, so enable it to isolate the device check.
  await prisma.agencyCallIntelligenceAuthorization.update({ where: { agencyId }, data: { realTimeCoachingEnabled: true } });
  try {
    const stillNoDevice = await evaluate({ agencyId, userId: producerId, capability: 'realTimeCoachingEnabled', consentConfirmed: true });
    assert.equal(stillNoDevice.allowed, false);
    assert.match(stillNoDevice.reason, /device/i);

    const device = await prisma.extensionDevice.create({
      data: { userId: producerId, authorizationId: authorization.id, deviceFingerprint: `fp-${suffix}`, status: 'PENDING_PAIRING' },
    });
    const pendingDevice = await evaluate({ agencyId, userId: producerId, capability: 'realTimeCoachingEnabled', consentConfirmed: true, deviceFingerprint: device.deviceFingerprint });
    assert.equal(pendingDevice.allowed, false);
    assert.match(pendingDevice.reason, /PENDING_PAIRING/);

    await prisma.extensionDevice.update({ where: { id: device.id }, data: { status: 'ACTIVE' } });
    const activeDevice = await evaluate({ agencyId, userId: producerId, capability: 'realTimeCoachingEnabled', consentConfirmed: true, deviceFingerprint: device.deviceFingerprint });
    assert.equal(activeDevice.allowed, true, activeDevice.reason);
  } finally {
    await prisma.extensionDevice.deleteMany({ where: { authorizationId: authorization.id } });
    await prisma.agencyCallIntelligenceAuthorization.update({ where: { agencyId }, data: { realTimeCoachingEnabled: false } });
  }
  assert.equal(noDevice.allowed, false);
});
