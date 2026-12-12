// Real-DB, real-HTTP tests for Call Intelligence's device pairing flow:
// a code is generated (session-authenticated), the extension redeems it
// (no session — a bearer credential is issued instead). POST /pairing-code
// is Platform-Owner-only now (the producer-facing pairing page that called
// it is hidden entirely) — the generating user below has role
// PLATFORM_OWNER so the rest of this flow (devicePairingEnabled,
// per-producer eligibility, single-use codes) keeps being exercised
// exactly as before; a separate test confirms a real PRODUCER is forbidden.
process.env.NODE_ENV = 'development';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const bcrypt = require('bcryptjs');
const { prisma } = require('../lib/db');
const { createSession } = require('../lib/auth');
const app = require('../app');

const suffix = Date.now();
let agencyId, producerId, producerCookie, realProducerId, realProducerCookie, server, baseUrl;
let originalGlobalSettings;

before(async () => {
  originalGlobalSettings = await prisma.platformCallIntelligenceSettings.findUnique({ where: { id: 'singleton' } });
  await prisma.platformCallIntelligenceSettings.upsert({
    where: { id: 'singleton' }, create: { id: 'singleton', enabled: true }, update: { enabled: true },
  });

  const hash = await bcrypt.hash('TestPass123!', 12);
  const agency = await prisma.agency.create({ data: { name: `Device Pairing Test Agency ${suffix}` } });
  agencyId = agency.id;

  const producer = await prisma.user.create({
    data: { email: `pairing-producer-${suffix}@test.local`, passwordHash: hash, firstName: 'Pair', lastName: 'Producer', role: 'PLATFORM_OWNER', agencyId, status: 'ACTIVE' },
  });
  producerId = producer.id;
  producerCookie = `evenflow_session=${(await createSession(producerId)).rawToken}`;

  const realProducer = await prisma.user.create({
    data: { email: `pairing-real-producer-${suffix}@test.local`, passwordHash: hash, firstName: 'Real', lastName: 'Producer', role: 'PRODUCER', agencyId, status: 'ACTIVE' },
  });
  realProducerId = realProducer.id;
  realProducerCookie = `evenflow_session=${(await createSession(realProducerId)).rawToken}`;

  // APPROVED with devicePairingEnabled — tested separately below for the
  // deny-by-default case; most tests here want pairing to actually work.
  await prisma.agencyCallIntelligenceAuthorization.create({
    data: { agencyId, status: 'APPROVED', devicePairingEnabled: true, effectiveAt: new Date() },
  });
  await prisma.producerRecordingEligibility.create({
    data: { userId: producerId, authorizationId: (await prisma.agencyCallIntelligenceAuthorization.findUnique({ where: { agencyId } })).id, status: 'ELIGIBLE' },
  });

  await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await prisma.extensionDevice.deleteMany({ where: { authorization: { agencyId } } });
  await prisma.producerRecordingEligibility.deleteMany({ where: { authorization: { agencyId } } });
  await prisma.agencyCallIntelligenceAuthorization.deleteMany({ where: { agencyId } });
  await prisma.session.deleteMany({ where: { userId: { in: [producerId, realProducerId] } } });
  await prisma.user.deleteMany({ where: { id: { in: [producerId, realProducerId] } } });
  await prisma.agency.delete({ where: { id: agencyId } }).catch(() => {});
  await new Promise((resolve) => server.close(resolve));

  if (originalGlobalSettings) {
    await prisma.platformCallIntelligenceSettings.update({ where: { id: 'singleton' }, data: { enabled: originalGlobalSettings.enabled } });
  } else {
    await prisma.platformCallIntelligenceSettings.deleteMany({ where: { id: 'singleton' } });
  }
  await prisma.$disconnect();
});

test('generating a pairing code requires a real session', async () => {
  const res = await fetch(`${baseUrl}/api/call-intelligence/devices/pairing-code`, { method: 'POST' });
  assert.equal(res.status, 401);
});

test('generating a pairing code is Platform-Owner-only now — a producer is forbidden', async () => {
  const res = await fetch(`${baseUrl}/api/call-intelligence/devices/pairing-code`, { method: 'POST', headers: { Cookie: realProducerCookie } });
  assert.equal(res.status, 403);
});

test('generating a pairing code, and redeeming it with a matching fingerprint, issues a working device token', async () => {
  const genRes = await fetch(`${baseUrl}/api/call-intelligence/devices/pairing-code`, { method: 'POST', headers: { Cookie: producerCookie } });
  assert.equal(genRes.status, 201);
  const genBody = await genRes.json();
  assert.equal(genBody.pairingCode.length, 8);

  const redeemRes = await fetch(`${baseUrl}/api/call-intelligence/devices/redeem`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairingCode: genBody.pairingCode, deviceFingerprint: `fp-pairing-test-${suffix}`, extensionVersion: '1.0.0' }),
  });
  assert.equal(redeemRes.status, 200);
  const redeemBody = await redeemRes.json();
  assert.ok(redeemBody.deviceToken.startsWith('evfext_'));
  assert.equal(redeemBody.agencyId, agencyId);

  const device = await prisma.extensionDevice.findUnique({ where: { deviceFingerprint: `fp-pairing-test-${suffix}` } });
  assert.equal(device.status, 'ACTIVE');
  assert.ok(device.credentialPrefix);
  assert.ok(device.credentialSecretHash);
  assert.equal(device.pairingCodeHash, null, 'the code must be single-use — cleared once redeemed');
});

test('redeeming the same code a second time fails — it is single-use', async () => {
  const genRes = await fetch(`${baseUrl}/api/call-intelligence/devices/pairing-code`, { method: 'POST', headers: { Cookie: producerCookie } });
  const { pairingCode } = await genRes.json();

  const first = await fetch(`${baseUrl}/api/call-intelligence/devices/redeem`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairingCode, deviceFingerprint: `fp-single-use-${suffix}` }),
  });
  assert.equal(first.status, 200);

  const second = await fetch(`${baseUrl}/api/call-intelligence/devices/redeem`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairingCode, deviceFingerprint: `fp-single-use-again-${suffix}` }),
  });
  assert.equal(second.status, 401);
  const body = await second.json();
  assert.equal(body.error, 'INVALID_OR_EXPIRED_CODE');
});

test('redeeming an unknown/invalid code is rejected honestly', async () => {
  const res = await fetch(`${baseUrl}/api/call-intelligence/devices/redeem`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairingCode: 'NOTREAL1', deviceFingerprint: `fp-invalid-${suffix}` }),
  });
  assert.equal(res.status, 401);
});

test('generating a new code invalidates a still-outstanding one for the same producer', async () => {
  const first = await (await fetch(`${baseUrl}/api/call-intelligence/devices/pairing-code`, { method: 'POST', headers: { Cookie: producerCookie } })).json();
  const second = await (await fetch(`${baseUrl}/api/call-intelligence/devices/pairing-code`, { method: 'POST', headers: { Cookie: producerCookie } })).json();
  assert.notEqual(first.pairingCode, second.pairingCode);

  const redeemFirst = await fetch(`${baseUrl}/api/call-intelligence/devices/redeem`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairingCode: first.pairingCode, deviceFingerprint: `fp-stale-code-${suffix}` }),
  });
  assert.equal(redeemFirst.status, 401, 'the first code must have been invalidated by generating the second');

  const redeemSecond = await fetch(`${baseUrl}/api/call-intelligence/devices/redeem`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairingCode: second.pairingCode, deviceFingerprint: `fp-fresh-code-${suffix}` }),
  });
  assert.equal(redeemSecond.status, 200);
});

test('pairing is denied when the agency has not granted devicePairingEnabled', async () => {
  await prisma.agencyCallIntelligenceAuthorization.update({ where: { agencyId }, data: { devicePairingEnabled: false } });
  try {
    const res = await fetch(`${baseUrl}/api/call-intelligence/devices/pairing-code`, { method: 'POST', headers: { Cookie: producerCookie } });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.error, 'NOT_AUTHORIZED');
  } finally {
    await prisma.agencyCallIntelligenceAuthorization.update({ where: { agencyId }, data: { devicePairingEnabled: true } });
  }
});

test('a device fingerprint already bound to a different device cannot be reused', async () => {
  const taken = await (await fetch(`${baseUrl}/api/call-intelligence/devices/pairing-code`, { method: 'POST', headers: { Cookie: producerCookie } })).json();
  await fetch(`${baseUrl}/api/call-intelligence/devices/redeem`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairingCode: taken.pairingCode, deviceFingerprint: `fp-collision-${suffix}` }),
  });

  const second = await (await fetch(`${baseUrl}/api/call-intelligence/devices/pairing-code`, { method: 'POST', headers: { Cookie: producerCookie } })).json();
  const res = await fetch(`${baseUrl}/api/call-intelligence/devices/redeem`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairingCode: second.pairingCode, deviceFingerprint: `fp-collision-${suffix}` }),
  });
  assert.equal(res.status, 409);
});
