// Real-DB, real-HTTP tests for Call Intelligence's Platform-Owner admin
// routes. PlatformCallIntelligenceSettings is a genuine platform-wide
// singleton — captured and restored exactly, same precaution as
// lib/callIntelligenceAuth.test.js.
process.env.NODE_ENV = 'development';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const bcrypt = require('bcryptjs');
const { prisma } = require('../lib/db');
const { createSession } = require('../lib/auth');
const app = require('../app');

const suffix = Date.now();
let ownerId, ownerCookie, platformOwnerId, platformOwnerCookie, producerId, server, baseUrl, agencyId;
let originalGlobalSettings;

before(async () => {
  originalGlobalSettings = await prisma.platformCallIntelligenceSettings.findUnique({ where: { id: 'singleton' } });

  const hash = await bcrypt.hash('TestPass123!', 12);
  const agency = await prisma.agency.create({ data: { name: `CI Admin Test Agency ${suffix}` } });
  agencyId = agency.id;

  const owner = await prisma.user.create({
    data: { email: `ci-admin-owner-${suffix}@test.local`, passwordHash: hash, firstName: 'CI', lastName: 'Owner', role: 'AGENCY_OWNER', agencyId, status: 'ACTIVE' },
  });
  ownerId = owner.id;
  ownerCookie = `evenflow_session=${(await createSession(ownerId)).rawToken}`;

  const producer = await prisma.user.create({
    data: { email: `ci-admin-producer-${suffix}@test.local`, passwordHash: hash, firstName: 'CI', lastName: 'Producer', role: 'PRODUCER', agencyId, status: 'ACTIVE' },
  });
  producerId = producer.id;

  const platformOwner = await prisma.user.create({
    data: { email: `ci-admin-platform-${suffix}@test.local`, passwordHash: hash, firstName: 'CI', lastName: 'Platform', role: 'PLATFORM_OWNER', status: 'ACTIVE' },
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
  await prisma.companyRecordingPolicy.deleteMany({ where: { agencyId } });
  await prisma.carrierRecordingPolicy.deleteMany({ where: { agencyId } });
  await prisma.agencyCallIntelligenceAuthorization.deleteMany({ where: { agencyId } });
  await prisma.session.deleteMany({ where: { userId: { in: [ownerId, platformOwnerId] } } });
  await prisma.user.deleteMany({ where: { id: { in: [ownerId, producerId, platformOwnerId] } } });
  await prisma.agency.delete({ where: { id: agencyId } }).catch(() => {});
  await new Promise((resolve) => server.close(resolve));

  if (originalGlobalSettings) {
    await prisma.platformCallIntelligenceSettings.update({ where: { id: 'singleton' }, data: { enabled: originalGlobalSettings.enabled, accessRequestsOpen: originalGlobalSettings.accessRequestsOpen, disabledReason: originalGlobalSettings.disabledReason, disabledById: originalGlobalSettings.disabledById, disabledAt: originalGlobalSettings.disabledAt } });
  } else {
    await prisma.platformCallIntelligenceSettings.deleteMany({ where: { id: 'singleton' } });
  }
  await prisma.$disconnect();
});

test('every admin route is Platform-Owner-only — an agency owner is forbidden', async () => {
  const res = await fetch(`${baseUrl}/api/call-intelligence/admin/settings`, { headers: { Cookie: ownerCookie } });
  assert.equal(res.status, 403);
});

test('GET/PATCH global settings', async () => {
  const getRes = await fetch(`${baseUrl}/api/call-intelligence/admin/settings`, { headers: { Cookie: platformOwnerCookie } });
  assert.equal(getRes.status, 200);
  const before = await getRes.json();
  assert.equal(typeof before.settings.enabled, 'boolean');

  const patchRes = await fetch(`${baseUrl}/api/call-intelligence/admin/settings`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: platformOwnerCookie },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(patchRes.status, 200);
  const after = await patchRes.json();
  assert.equal(after.settings.enabled, true);
  assert.equal(after.settings.disabledById, null);
});

test('a brand-new agency shows DISABLED when first looked at, and lazily creates its row', async () => {
  const res = await fetch(`${baseUrl}/api/call-intelligence/admin/agencies/${agencyId}`, { headers: { Cookie: platformOwnerCookie } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.authorization.status, 'DISABLED');
  assert.equal(body.agency.id, agencyId);
});

test('PATCH agency authorization approves it, enables a capability, and records history', async () => {
  const res = await fetch(`${baseUrl}/api/call-intelligence/admin/agencies/${agencyId}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: platformOwnerCookie },
    body: JSON.stringify({ status: 'APPROVED', temporaryCaptureEnabled: true, approvalReason: 'Compliance review complete', reason: 'Approved after compliance review' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.authorization.status, 'APPROVED');
  assert.equal(body.authorization.temporaryCaptureEnabled, true);
  assert.ok(body.authorization.approvedById);
  assert.ok(body.authorization.effectiveAt);

  const detail = await (await fetch(`${baseUrl}/api/call-intelligence/admin/agencies/${agencyId}`, { headers: { Cookie: platformOwnerCookie } })).json();
  assert.equal(detail.history.length, 1);
  assert.equal(detail.history[0].fromStatus, 'DISABLED');
  assert.equal(detail.history[0].toStatus, 'APPROVED');
});

test('the agencies list includes this agency with its current status', async () => {
  const res = await fetch(`${baseUrl}/api/call-intelligence/admin/agencies?search=${encodeURIComponent('CI Admin Test Agency')}`, { headers: { Cookie: platformOwnerCookie } });
  assert.equal(res.status, 200);
  const body = await res.json();
  const row = body.agencies.find((a) => a.agencyId === agencyId);
  assert.ok(row, 'the agency must appear in the filtered list');
  assert.equal(row.callIntelligenceStatus, 'APPROVED');
});

test('PATCH producer eligibility', async () => {
  const res = await fetch(`${baseUrl}/api/call-intelligence/admin/agencies/${agencyId}/producers/${producerId}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: platformOwnerCookie },
    body: JSON.stringify({ status: 'ELIGIBLE' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.eligibility.status, 'ELIGIBLE');
  assert.equal(body.eligibility.setByRole, 'PLATFORM_OWNER');
});

test('company/carrier recording policy CRUD', async () => {
  const createRes = await fetch(`${baseUrl}/api/call-intelligence/admin/company-policies`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: platformOwnerCookie },
    body: JSON.stringify({ name: 'Test Insurance Co', agencyId, restrictedCapabilities: ['TEMPORARY_CAPTURE'] }),
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.equal(created.policy.companyName, 'Test Insurance Co');

  const listRes = await fetch(`${baseUrl}/api/call-intelligence/admin/company-policies?agencyId=${agencyId}`, { headers: { Cookie: platformOwnerCookie } });
  const list = await listRes.json();
  assert.ok(list.policies.some((p) => p.id === created.policy.id));

  const patchRes = await fetch(`${baseUrl}/api/call-intelligence/admin/company-policies/${created.policy.id}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: platformOwnerCookie },
    body: JSON.stringify({ policyNotes: 'Verified with compliance' }),
  });
  assert.equal(patchRes.status, 200);
  const patched = await patchRes.json();
  assert.equal(patched.policy.policyNotes, 'Verified with compliance');
  assert.ok(patched.policy.lastVerifiedAt);

  const deleteRes = await fetch(`${baseUrl}/api/call-intelligence/admin/company-policies/${created.policy.id}`, {
    method: 'DELETE', headers: { Cookie: platformOwnerCookie },
  });
  assert.equal(deleteRes.status, 200);
});

test('access request submit-then-decide flow moves authorization to PENDING_REVIEW, never straight to APPROVED', async () => {
  // Reset this agency to DISABLED first so the request's effect is visible.
  await fetch(`${baseUrl}/api/call-intelligence/admin/agencies/${agencyId}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: platformOwnerCookie },
    body: JSON.stringify({ status: 'DISABLED', reason: 'Reset for access-request test' }),
  });
  const authorization = await prisma.agencyCallIntelligenceAuthorization.findUnique({ where: { agencyId } });
  const accessRequest = await prisma.agencyAccessRequest.create({
    data: { authorizationId: authorization.id, requestedById: ownerId, reason: 'We want to pilot this', policiesReviewed: true },
  });

  const decideRes = await fetch(`${baseUrl}/api/call-intelligence/admin/access-requests/${accessRequest.id}/decide`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: platformOwnerCookie },
    body: JSON.stringify({ decision: 'APPROVED', decisionNote: 'Will review compliance docs' }),
  });
  assert.equal(decideRes.status, 200);
  const decided = await decideRes.json();
  assert.equal(decided.request.status, 'APPROVED');

  const updatedAuth = await prisma.agencyCallIntelligenceAuthorization.findUnique({ where: { agencyId } });
  assert.equal(updatedAuth.status, 'PENDING_REVIEW', 'approving the access REQUEST must only move to review, never straight to APPROVED');
});

test('bulk status change requires a non-empty reason and updates every listed agency', async () => {
  const noReasonRes = await fetch(`${baseUrl}/api/call-intelligence/admin/agencies/bulk-status`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: platformOwnerCookie },
    body: JSON.stringify({ agencyIds: [agencyId], status: 'SUSPENDED', reason: '' }),
  });
  assert.equal(noReasonRes.status, 400);

  const res = await fetch(`${baseUrl}/api/call-intelligence/admin/agencies/bulk-status`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: platformOwnerCookie },
    body: JSON.stringify({ agencyIds: [agencyId], status: 'SUSPENDED', reason: 'Platform-wide compliance pause' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.results[0].status, 'SUSPENDED');
});
