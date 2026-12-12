// Real-DB, real-HTTP tests for Call Intelligence's agency-owner-facing
// routes. PlatformCallIntelligenceSettings is a genuine platform-wide
// singleton — captured and restored exactly, same precaution as
// callIntelligenceAdmin.test.js / lib/callIntelligenceAuth.test.js.
process.env.NODE_ENV = 'development';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const bcrypt = require('bcryptjs');
const { prisma } = require('../lib/db');
const { createSession } = require('../lib/auth');
const app = require('../app');

const suffix = Date.now();
let ownerId, ownerCookie, producerId, producerCookie, platformOwnerId, platformOwnerCookie, agencyId, server, baseUrl;
let originalGlobalSettings;

before(async () => {
  originalGlobalSettings = await prisma.platformCallIntelligenceSettings.findUnique({ where: { id: 'singleton' } });
  await prisma.platformCallIntelligenceSettings.upsert({
    where: { id: 'singleton' },
    create: { id: 'singleton', accessRequestsOpen: true },
    update: { accessRequestsOpen: true },
  });

  const hash = await bcrypt.hash('TestPass123!', 12);
  const agency = await prisma.agency.create({ data: { name: `CI Agency Routes Test ${suffix}` } });
  agencyId = agency.id;

  const owner = await prisma.user.create({
    data: { email: `ci-agency-owner-${suffix}@test.local`, passwordHash: hash, firstName: 'CI', lastName: 'Owner', role: 'AGENCY_OWNER', agencyId, status: 'ACTIVE' },
  });
  ownerId = owner.id;
  ownerCookie = `evenflow_session=${(await createSession(ownerId)).rawToken}`;

  const producer = await prisma.user.create({
    data: { email: `ci-agency-producer-${suffix}@test.local`, passwordHash: hash, firstName: 'CI', lastName: 'Producer', role: 'PRODUCER', agencyId, status: 'ACTIVE' },
  });
  producerId = producer.id;
  producerCookie = `evenflow_session=${(await createSession(producerId)).rawToken}`;

  // Call Intelligence's agency-owner-facing router is Platform-Owner-only
  // now (the Extension Management Center page that called it is hidden
  // from agency owners/managers entirely) — this user stands in for the
  // one role that can still pass the router's requireRole check. Real
  // Platform Owners aren't normally agency-scoped, but nothing in the
  // schema forbids it, and giving this one its agencyId lets the rest of
  // the router's real business logic (still agency-scoped via
  // req.user.agencyId) keep being exercised exactly as before.
  const platformOwner = await prisma.user.create({
    data: { email: `ci-agency-platform-owner-${suffix}@test.local`, passwordHash: hash, firstName: 'CI', lastName: 'Platform', role: 'PLATFORM_OWNER', agencyId, status: 'ACTIVE' },
  });
  platformOwnerId = platformOwner.id;
  platformOwnerCookie = `evenflow_session=${(await createSession(platformOwnerId)).rawToken}`;

  await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await prisma.extensionDevice.deleteMany({ where: { authorization: { agencyId } } });
  await prisma.producerRecordingEligibility.deleteMany({ where: { authorization: { agencyId } } });
  await prisma.agencyAccessRequest.deleteMany({ where: { authorization: { agencyId } } });
  await prisma.agencyAuthorizationHistory.deleteMany({ where: { authorization: { agencyId } } });
  await prisma.agencyCallIntelligenceAuthorization.deleteMany({ where: { agencyId } });
  await prisma.notification.deleteMany({ where: { userId: { in: [ownerId, producerId, platformOwnerId] } } });
  await prisma.session.deleteMany({ where: { userId: { in: [ownerId, producerId, platformOwnerId] } } });
  await prisma.user.deleteMany({ where: { id: { in: [ownerId, producerId, platformOwnerId] } } });
  await prisma.agency.delete({ where: { id: agencyId } }).catch(() => {});
  await new Promise((resolve) => server.close(resolve));

  if (originalGlobalSettings) {
    await prisma.platformCallIntelligenceSettings.update({ where: { id: 'singleton' }, data: { accessRequestsOpen: originalGlobalSettings.accessRequestsOpen } });
  } else {
    await prisma.platformCallIntelligenceSettings.deleteMany({ where: { id: 'singleton' } });
  }
  await prisma.$disconnect();
});

test('every agency route is Platform-Owner-only now — a producer and the agency owner are both forbidden', async () => {
  const producerRes = await fetch(`${baseUrl}/api/call-intelligence/agency/status`, { headers: { Cookie: producerCookie } });
  assert.equal(producerRes.status, 403);
  const ownerRes = await fetch(`${baseUrl}/api/call-intelligence/agency/status`, { headers: { Cookie: ownerCookie } });
  assert.equal(ownerRes.status, 403);
});

test('GET /status returns a lazily-created DISABLED authorization and the producer roster', async () => {
  const res = await fetch(`${baseUrl}/api/call-intelligence/agency/status`, { headers: { Cookie: platformOwnerCookie } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.authorization.status, 'DISABLED');
  assert.equal(typeof body.globalEnabled, 'boolean');
  assert.ok(body.roster.find((r) => r.userId === producerId));
});

test('submitting an access request requires policiesReviewed', async () => {
  const res = await fetch(`${baseUrl}/api/call-intelligence/agency/access-requests`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: platformOwnerCookie },
    body: JSON.stringify({ reason: 'We want to pilot this', policiesReviewed: false }),
  });
  assert.equal(res.status, 400);
});

test('access requests are refused while the platform has them closed', async () => {
  await prisma.platformCallIntelligenceSettings.update({ where: { id: 'singleton' }, data: { accessRequestsOpen: false } });
  try {
    const res = await fetch(`${baseUrl}/api/call-intelligence/agency/access-requests`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: platformOwnerCookie },
      body: JSON.stringify({ reason: 'We want to pilot this', policiesReviewed: true }),
    });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.error, 'ACCESS_REQUESTS_CLOSED');
  } finally {
    await prisma.platformCallIntelligenceSettings.update({ where: { id: 'singleton' }, data: { accessRequestsOpen: true } });
  }
});

test('submitting an access request succeeds once, and a second pending one is rejected', async () => {
  const res = await fetch(`${baseUrl}/api/call-intelligence/agency/access-requests`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: platformOwnerCookie },
    body: JSON.stringify({ reason: 'We want to pilot this', policiesReviewed: true }),
  });
  assert.equal(res.status, 201);
  const created = await res.json();
  assert.equal(created.request.status, 'PENDING');

  const dupe = await fetch(`${baseUrl}/api/call-intelligence/agency/access-requests`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: platformOwnerCookie },
    body: JSON.stringify({ reason: 'Again', policiesReviewed: true }),
  });
  assert.equal(dupe.status, 409);

  const list = await (await fetch(`${baseUrl}/api/call-intelligence/agency/access-requests`, { headers: { Cookie: platformOwnerCookie } })).json();
  assert.equal(list.requests.length, 1);
});

test('the agency owner can set producer eligibility within what the platform allows', async () => {
  const res = await fetch(`${baseUrl}/api/call-intelligence/agency/producers/${producerId}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: platformOwnerCookie },
    body: JSON.stringify({ status: 'ELIGIBLE' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.eligibility.status, 'ELIGIBLE');
  assert.equal(body.eligibility.setByRole, 'PLATFORM_OWNER');
});

test('a platform-locked producer status cannot be overridden by the agency owner', async () => {
  const authorization = await prisma.agencyCallIntelligenceAuthorization.findUnique({ where: { agencyId } });
  await prisma.producerRecordingEligibility.update({ where: { userId: producerId }, data: { status: 'SUSPENDED' } });
  try {
    const res = await fetch(`${baseUrl}/api/call-intelligence/agency/producers/${producerId}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: platformOwnerCookie },
      body: JSON.stringify({ status: 'ELIGIBLE' }),
    });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.error, 'PLATFORM_LOCKED');
  } finally {
    await prisma.producerRecordingEligibility.update({ where: { userId: producerId }, data: { status: 'ELIGIBLE' } });
  }
  assert.ok(authorization);
});

test('a reminder creates a real in-app Notification for the producer', async () => {
  const res = await fetch(`${baseUrl}/api/call-intelligence/agency/producers/${producerId}/remind`, {
    method: 'POST', headers: { Cookie: platformOwnerCookie },
  });
  assert.equal(res.status, 200);
  const notification = await prisma.notification.findFirst({ where: { userId: producerId, type: 'call_intelligence.pairing_reminder' } });
  assert.ok(notification, 'a reminder notification must be created');
});

test('the agency owner can revoke a device belonging to their own agency, but not another agency\'s', async () => {
  const authorization = await prisma.agencyCallIntelligenceAuthorization.findUnique({ where: { agencyId } });
  const device = await prisma.extensionDevice.create({
    data: { userId: producerId, authorizationId: authorization.id, deviceFingerprint: `fp-agency-route-${suffix}`, status: 'ACTIVE' },
  });

  const otherAgency = await prisma.agency.create({ data: { name: `CI Agency Routes Other ${suffix}` } });
  const otherAuth = await prisma.agencyCallIntelligenceAuthorization.create({ data: { agencyId: otherAgency.id, status: 'DISABLED' } });
  const otherProducer = await prisma.user.create({
    data: { email: `ci-agency-other-${suffix}@test.local`, firstName: 'Other', lastName: 'Producer', role: 'PRODUCER', agencyId: otherAgency.id, status: 'ACTIVE' },
  });
  const otherDevice = await prisma.extensionDevice.create({
    data: { userId: otherProducer.id, authorizationId: otherAuth.id, deviceFingerprint: `fp-agency-route-other-${suffix}`, status: 'ACTIVE' },
  });

  try {
    const crossAgencyRes = await fetch(`${baseUrl}/api/call-intelligence/agency/devices/${otherDevice.id}/revoke`, { method: 'POST', headers: { Cookie: platformOwnerCookie } });
    assert.equal(crossAgencyRes.status, 404);

    const res = await fetch(`${baseUrl}/api/call-intelligence/agency/devices/${device.id}/revoke`, { method: 'POST', headers: { Cookie: platformOwnerCookie } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.device.status, 'REVOKED');
  } finally {
    await prisma.extensionDevice.deleteMany({ where: { id: { in: [device.id, otherDevice.id] } } });
    await prisma.user.delete({ where: { id: otherProducer.id } }).catch(() => {});
    await prisma.agencyCallIntelligenceAuthorization.delete({ where: { id: otherAuth.id } }).catch(() => {});
    await prisma.agency.delete({ where: { id: otherAgency.id } }).catch(() => {});
  }
});
