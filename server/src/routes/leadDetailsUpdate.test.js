// Real-DB, real-HTTP tests for PATCH /:leadId — the one general-purpose
// "fix the wrong info this transfer came in with" route (Josh's own words:
// "a lot of transfers come over with the wrong info and I want users to
// be able to easily edit lead information"). Matches leadReassign.test.js's
// real-DB/real-HTTP convention rather than mocking Prisma.
process.env.NODE_ENV = 'development';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const bcrypt = require('bcryptjs');
const { prisma } = require('../lib/db');
const { createSession } = require('../lib/auth');
const app = require('../app');

const suffix = Date.now();
let agencyId, otherAgencyId, server, baseUrl;
let ownerId, producer1Id, producer2Id, otherAgencyOwnerId;
let ownerCookie, producer1Cookie, producer2Cookie, otherAgencyOwnerCookie;
let leadIds = [];
let customerIds = [];

before(async () => {
  const agency = await prisma.agency.create({ data: { name: `Lead Edit Test Agency ${suffix}` } });
  agencyId = agency.id;
  const otherAgency = await prisma.agency.create({ data: { name: `Lead Edit Other Agency ${suffix}` } });
  otherAgencyId = otherAgency.id;

  const hash = await bcrypt.hash('TestPass123!', 12);
  const owner = await prisma.user.create({
    data: { email: `lead-edit-owner-${suffix}@test.local`, passwordHash: hash, firstName: 'Edit', lastName: 'Owner', role: 'AGENCY_OWNER', agencyId, status: 'ACTIVE' },
  });
  ownerId = owner.id;
  const producer1 = await prisma.user.create({
    data: { email: `lead-edit-p1-${suffix}@test.local`, passwordHash: hash, firstName: 'Prod', lastName: 'One', role: 'PRODUCER', agencyId, status: 'ACTIVE' },
  });
  producer1Id = producer1.id;
  const producer2 = await prisma.user.create({
    data: { email: `lead-edit-p2-${suffix}@test.local`, passwordHash: hash, firstName: 'Prod', lastName: 'Two', role: 'PRODUCER', agencyId, status: 'ACTIVE' },
  });
  producer2Id = producer2.id;
  const otherAgencyOwner = await prisma.user.create({
    data: { email: `lead-edit-other-owner-${suffix}@test.local`, passwordHash: hash, firstName: 'Other', lastName: 'Owner', role: 'AGENCY_OWNER', agencyId: otherAgencyId, status: 'ACTIVE' },
  });
  otherAgencyOwnerId = otherAgencyOwner.id;

  ownerCookie = `evenflow_session=${(await createSession(ownerId)).rawToken}`;
  producer1Cookie = `evenflow_session=${(await createSession(producer1Id)).rawToken}`;
  producer2Cookie = `evenflow_session=${(await createSession(producer2Id)).rawToken}`;
  otherAgencyOwnerCookie = `evenflow_session=${(await createSession(otherAgencyOwnerId)).rawToken}`;

  await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  await prisma.auditEvent.deleteMany({ where: { entityId: { in: leadIds }, entityType: 'Lead' } });
  await prisma.leadEvent.deleteMany({ where: { leadId: { in: leadIds } } });
  await prisma.lead.deleteMany({ where: { id: { in: leadIds } } });
  await prisma.customer.deleteMany({ where: { id: { in: customerIds } } });
  await prisma.session.deleteMany({ where: { userId: { in: [ownerId, producer1Id, producer2Id, otherAgencyOwnerId] } } });
  await prisma.user.deleteMany({ where: { agencyId: { in: [agencyId, otherAgencyId] } } });
  await prisma.agency.deleteMany({ where: { id: { in: [agencyId, otherAgencyId] } } });
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

async function makeCustomer(overrides = {}) {
  const customer = await prisma.customer.create({
    data: { firstName: 'Jon', lastName: 'Smyth', phoneNormalized: '5555550100', email: 'jon@example.com', ...overrides },
  });
  customerIds.push(customer.id);
  return customer;
}

async function makeLead({ assignedToId = null, customerId = null, agencyIdOverride = agencyId, ...rest } = {}) {
  const lead = await prisma.lead.create({
    data: { agencyId: agencyIdOverride, source: 'telemarketer', status: 'NEW', assignedToId, customerId, createdById: ownerId, ...rest },
  });
  leadIds.push(lead.id);
  return lead;
}

function patch(leadId, cookie, body) {
  return fetch(`${baseUrl}/api/leads/${leadId}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body),
  });
}

test('an Owner can correct a transfer\'s wrong contact info and intake fields in one request', async () => {
  const customer = await makeCustomer();
  const lead = await makeLead({ assignedToId: producer1Id, customerId: customer.id });

  const res = await patch(lead.id, ownerCookie, {
    firstName: 'Jonathan', lastName: 'Smith', phone: '(555) 555-0101', email: 'JONATHAN@Example.com ',
    address: '123 Main St', city: 'Austin', state: 'TX', zip: '78701',
    vehicleYear: '2020', vehicleMake: 'Honda', vehicleModel: 'Accord',
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));

  assert.equal(body.lead.customer.firstName, 'Jonathan');
  assert.equal(body.lead.customer.lastName, 'Smith');
  assert.equal(body.lead.customer.phoneNormalized, '5555550101', 'phone must be normalized the same way creation does');
  assert.equal(body.lead.customer.email, 'jonathan@example.com', 'email must be trimmed/lowercased the same way creation does');
  assert.equal(body.lead.address, '123 Main St');
  assert.equal(body.lead.city, 'Austin');
  assert.equal(body.lead.state, 'TX');
  assert.equal(body.lead.zip, '78701');
  assert.equal(body.lead.vehicleYear, '2020');
  assert.equal(body.lead.vehicleMake, 'Honda');
  assert.equal(body.lead.vehicleModel, 'Accord');
});

test('a producer can edit their own assigned lead', async () => {
  const lead = await makeLead({ assignedToId: producer1Id });
  const res = await patch(lead.id, producer1Cookie, { tmNotes: 'Customer prefers evening calls' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.lead.tmNotes, 'Customer prefers evening calls');
});

test('a producer cannot edit a lead assigned to someone else', async () => {
  const lead = await makeLead({ assignedToId: producer2Id });
  const res = await patch(lead.id, producer1Cookie, { tmNotes: 'should not land' });
  assert.equal(res.status, 403);
});

test('no role can edit a lead belonging to a different agency', async () => {
  const lead = await makeLead({ assignedToId: producer1Id });
  const res = await patch(lead.id, otherAgencyOwnerCookie, { tmNotes: 'should not land' });
  assert.equal(res.status, 403);
});

test('a nonexistent lead 404s', async () => {
  const res = await patch('00000000-0000-0000-0000-000000000000', ownerCookie, { tmNotes: 'x' });
  assert.equal(res.status, 404);
});

test('rejects an invalid email', async () => {
  const lead = await makeLead({ assignedToId: producer1Id });
  const res = await patch(lead.id, ownerCookie, { email: 'not-an-email' });
  assert.equal(res.status, 400);
});

test('rejects an empty body (no editable fields provided)', async () => {
  const lead = await makeLead({ assignedToId: producer1Id });
  const res = await patch(lead.id, ownerCookie, {});
  assert.equal(res.status, 400);
});

test('side-effecting fields can never be touched through this route, even when sent in the body', async () => {
  const lead = await makeLead({ assignedToId: producer1Id, status: 'NEW' });
  const res = await patch(lead.id, ownerCookie, {
    tmNotes: 'a real edit so the request is otherwise valid',
    status: 'SOLD',
    assignedToId: producer2Id,
    firstAttemptAt: new Date().toISOString(),
    priorityScore: 999,
    archivedAt: new Date().toISOString(),
    saleProduct: 'AUTO',
    salePremiumCents: 123456,
  });
  assert.equal(res.status, 200);

  const fresh = await prisma.lead.findUnique({ where: { id: lead.id } });
  assert.equal(fresh.status, 'NEW', 'status must stay owned by /disposition');
  assert.equal(fresh.assignedToId, producer1Id, 'assignedToId must stay owned by /claim and /reassign');
  assert.equal(fresh.firstAttemptAt, null, 'firstAttemptAt must stay owned by /activities and /disposition');
  assert.equal(fresh.archivedAt, null);
  assert.equal(fresh.saleProduct, null, 'sale* fields must stay owned by /disposition');
  assert.equal(fresh.salePremiumCents, null);
  assert.equal(fresh.tmNotes, 'a real edit so the request is otherwise valid', 'the one real, allowed field in the same request must still have landed');
});

test('Customer compliance/derived fields can never be touched through this route', async () => {
  const customer = await makeCustomer({ doNotContact: true, doNotContactReason: 'prior request', products: ['AUTO'] });
  const lead = await makeLead({ assignedToId: producer1Id, customerId: customer.id });

  const res = await patch(lead.id, ownerCookie, { firstName: 'Corrected', doNotContact: false, products: ['LIFE'] });
  assert.equal(res.status, 200);

  const fresh = await prisma.customer.findUnique({ where: { id: customer.id } });
  assert.equal(fresh.firstName, 'Corrected');
  assert.equal(fresh.doNotContact, true, 'doNotContact is a compliance field, never editable from a plain info-correction action');
  assert.deepEqual(fresh.products, ['AUTO'], 'products is derived from real SOLD dispositions, never hand-edited');
});

test('recomputes priority when product or lead type is corrected', async () => {
  const lead = await makeLead({ assignedToId: producer1Id, leadType: 'MANUAL', product: 'AUTO' });
  const before = await prisma.lead.findUnique({ where: { id: lead.id } });

  const res = await patch(lead.id, ownerCookie, { product: 'HOME', leadTypeOverride: 'TRANSFER' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.lead.product, 'HOME');
  assert.equal(body.lead.leadType, 'TRANSFER');

  const fresh = await prisma.lead.findUnique({ where: { id: lead.id } });
  assert.notEqual(fresh.priorityReason, before.priorityReason, 'priority must be recomputed once leadType actually changes (typeRankBonus keys off it)');
});

test('creates a Customer record when a lead has none yet, given a name', async () => {
  const lead = await makeLead({ assignedToId: producer1Id, customerId: null });
  const res = await patch(lead.id, ownerCookie, { firstName: 'Brand', lastName: 'New', phone: '5125551234' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.lead.customerId, 'a new Customer must be created and linked');
  assert.equal(body.lead.customer.firstName, 'Brand');
  customerIds.push(body.lead.customerId);
});

test('records a real audit entry with only the fields that actually changed', async () => {
  const customer = await makeCustomer({ firstName: 'Old', lastName: 'Name' });
  const lead = await makeLead({ assignedToId: producer1Id, customerId: customer.id, tmNotes: 'original note' });

  const res = await patch(lead.id, ownerCookie, { firstName: 'New' });
  assert.equal(res.status, 200);

  const audit = await prisma.auditEvent.findFirst({ where: { entityId: lead.id, action: 'lead.details_corrected' } });
  assert.ok(audit, 'a real audit entry must be recorded');
  assert.equal(audit.actorId, ownerId);
  assert.equal(audit.before.customer.firstName, 'Old');
  assert.equal(audit.after.customer.firstName, 'New');
  assert.equal(Object.keys(audit.before.lead).length, 0, 'tmNotes was never sent in this request, so the lead side of the diff must be empty');
});

test('a Customer shared across two agencies is corrected in place for both — same precedent POST /customers/:id/anonymize already established', async () => {
  const sharedCustomer = await makeCustomer({ firstName: 'Shared', lastName: 'Person' });
  const leadInAgencyA = await makeLead({ assignedToId: producer1Id, customerId: sharedCustomer.id, agencyIdOverride: agencyId });
  const leadInAgencyB = await makeLead({ assignedToId: null, customerId: sharedCustomer.id, agencyIdOverride: otherAgencyId, createdById: otherAgencyOwnerId });

  const res = await patch(leadInAgencyA.id, ownerCookie, { firstName: 'Corrected' });
  assert.equal(res.status, 200);

  const viaOtherAgenciesLead = await prisma.lead.findUnique({ where: { id: leadInAgencyB.id }, include: { customer: true } });
  assert.equal(viaOtherAgenciesLead.customer.firstName, 'Corrected', 'the shared Customer record is a single identity across agencies, by established design');
});
