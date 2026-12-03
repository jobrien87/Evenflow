// Real-DB, real-HTTP tests for the Call Intelligence extension's own
// device-authenticated API — no session cookie involved anywhere here,
// matching how a real extension install actually talks to this server.
process.env.NODE_ENV = 'development';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { prisma } = require('../lib/db');
const { generateDeviceCredential } = require('../lib/extensionDeviceAuth');
const { read } = require('../lib/storage');
const app = require('../app');

const suffix = Date.now();
let agencyId, producerId, authorizationId, deviceId, deviceToken, server, baseUrl;
let originalGlobalSettings;

function wavBlob() {
  const header = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE')]);
  const body = Buffer.from('fake-audio-payload-for-extension-capture-test');
  return new Blob([Buffer.concat([header, body])], { type: 'audio/wav' });
}

async function pairDevice({ capture = true, eligible = true, status = 'ACTIVE' } = {}) {
  const credential = generateDeviceCredential();
  const device = await prisma.extensionDevice.create({
    data: {
      userId: producerId, authorizationId, status,
      deviceFingerprint: `fp-capture-test-${suffix}-${Date.now()}-${Math.random()}`,
      credentialPrefix: credential.prefix, credentialSecretHash: credential.secretHash,
      pairedAt: new Date(),
    },
  });
  return { device, token: credential.rawToken };
}

before(async () => {
  originalGlobalSettings = await prisma.platformCallIntelligenceSettings.findUnique({ where: { id: 'singleton' } });
  await prisma.platformCallIntelligenceSettings.upsert({
    where: { id: 'singleton' }, create: { id: 'singleton', enabled: true }, update: { enabled: true },
  });

  const agency = await prisma.agency.create({ data: { name: `Extension Capture Test Agency ${suffix}`, coachingEnabled: true } });
  agencyId = agency.id;
  const producer = await prisma.user.create({
    data: { email: `capture-producer-${suffix}@test.local`, firstName: 'Capture', lastName: 'Producer', role: 'PRODUCER', agencyId, status: 'ACTIVE' },
  });
  producerId = producer.id;

  const authorization = await prisma.agencyCallIntelligenceAuthorization.create({
    data: { agencyId, status: 'APPROVED', temporaryCaptureEnabled: true, effectiveAt: new Date() },
  });
  authorizationId = authorization.id;
  await prisma.producerRecordingEligibility.create({ data: { userId: producerId, authorizationId, status: 'ELIGIBLE' } });

  const { device, token } = await pairDevice();
  deviceId = device.id;
  deviceToken = token;

  await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  const calls = await prisma.call.findMany({ where: { agencyId }, select: { id: true, storageKey: true } });
  await Promise.all(calls.map((c) => c.storageKey && require('../lib/storage').remove(c.storageKey).catch(() => {})));
  await prisma.dataDestructionAudit.deleteMany({ where: { callId: { in: calls.map((c) => c.id) } } });
  await prisma.callAnalysis.deleteMany({ where: { callId: { in: calls.map((c) => c.id) } } });
  await prisma.call.deleteMany({ where: { agencyId } });
  await prisma.extensionDevice.deleteMany({ where: { authorizationId } });
  await prisma.producerRecordingEligibility.deleteMany({ where: { authorizationId } });
  await prisma.agencyCallIntelligenceAuthorization.delete({ where: { id: authorizationId } }).catch(() => {});
  await prisma.user.delete({ where: { id: producerId } });
  await prisma.agency.delete({ where: { id: agencyId } }).catch(() => {});
  await new Promise((resolve) => server.close(resolve));

  if (originalGlobalSettings) {
    await prisma.platformCallIntelligenceSettings.update({ where: { id: 'singleton' }, data: { enabled: originalGlobalSettings.enabled } });
  } else {
    await prisma.platformCallIntelligenceSettings.deleteMany({ where: { id: 'singleton' } });
  }
  await prisma.$disconnect();
});

test('every extension route requires a valid device bearer token, never a session cookie', async () => {
  const noAuth = await fetch(`${baseUrl}/api/extension/status`);
  assert.equal(noAuth.status, 401);

  const badToken = await fetch(`${baseUrl}/api/extension/status`, { headers: { Authorization: 'Bearer evfext_bogus.notreal' } });
  assert.equal(badToken.status, 401);
});

test('GET /status reports allowed:true for a fully-approved, eligible, paired device', async () => {
  const res = await fetch(`${baseUrl}/api/extension/status`, { headers: { Authorization: `Bearer ${deviceToken}` } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.allowed, true);
});

test('GET /status honestly reports denial when the agency has not enabled temporary capture', async () => {
  await prisma.agencyCallIntelligenceAuthorization.update({ where: { id: authorizationId }, data: { temporaryCaptureEnabled: false } });
  try {
    const res = await fetch(`${baseUrl}/api/extension/status`, { headers: { Authorization: `Bearer ${deviceToken}` } });
    const body = await res.json();
    assert.equal(body.allowed, false);
    assert.match(body.reason, /temporaryCaptureEnabled/);
  } finally {
    await prisma.agencyCallIntelligenceAuthorization.update({ where: { id: authorizationId }, data: { temporaryCaptureEnabled: true } });
  }
});

test('a revoked device is rejected even with an otherwise-valid token', async () => {
  const { device, token } = await pairDevice({ status: 'REVOKED' });
  const res = await fetch(`${baseUrl}/api/extension/status`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 403);
  const body = await res.json();
  assert.equal(body.error, 'DEVICE_NOT_ACTIVE');
  await prisma.extensionDevice.delete({ where: { id: device.id } });
});

test('POST /calls requires explicit consent confirmation', async () => {
  const form = new FormData();
  form.append('recording', wavBlob(), 'capture.wav');
  const res = await fetch(`${baseUrl}/api/extension/calls`, { method: 'POST', headers: { Authorization: `Bearer ${deviceToken}` }, body: form });
  assert.equal(res.status, 400);
});

test('POST /calls with consent creates a real Call through the existing pipeline, source BROWSER_EXTENSION', async () => {
  const form = new FormData();
  form.append('recording', wavBlob(), 'capture.wav');
  form.append('consentConfirmed', 'true');
  const res = await fetch(`${baseUrl}/api/extension/calls`, { method: 'POST', headers: { Authorization: `Bearer ${deviceToken}` }, body: form });
  assert.equal(res.status, 201, JSON.stringify(await res.clone().json()));
  const body = await res.json();

  const call = await prisma.call.findUnique({ where: { id: body.callId } });
  assert.equal(call.source, 'BROWSER_EXTENSION');
  assert.equal(call.uploadedById, producerId);
  assert.equal(call.agencyId, agencyId);
  assert.ok(call.storageKey);
  const bytes = await read(call.storageKey);
  assert.ok(bytes.length > 0);
});

test('POST /calls is denied when the capability is off, regardless of consent', async () => {
  await prisma.agencyCallIntelligenceAuthorization.update({ where: { id: authorizationId }, data: { temporaryCaptureEnabled: false } });
  try {
    const form = new FormData();
    form.append('recording', wavBlob(), 'capture.wav');
    form.append('consentConfirmed', 'true');
    const res = await fetch(`${baseUrl}/api/extension/calls`, { method: 'POST', headers: { Authorization: `Bearer ${deviceToken}` }, body: form });
    assert.equal(res.status, 403);
  } finally {
    await prisma.agencyCallIntelligenceAuthorization.update({ where: { id: authorizationId }, data: { temporaryCaptureEnabled: true } });
  }
});
