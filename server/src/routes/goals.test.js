// Real-database, real-HTTP test for GET /goals' period filter —
//   DATABASE_URL=postgresql://... node --test src/routes/goals.test.js
//
// Covers the fix for "Goals only need to show goals for the current
// month" — the route previously had no from/to filter at all and always
// returned up to the 100 most recent goals across every month. Confirms
// a goal whose period overlaps the requested range is returned, one that
// doesn't is excluded, and omitting from/to keeps the prior unfiltered
// behavior for any other caller.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const bcrypt = require('bcryptjs');
const { prisma } = require('../lib/db');
const { createSession } = require('../lib/auth');
const app = require('../app');

const suffix = Date.now();
let agencyId, ownerId, producerId, ownerCookie, server, baseUrl;
let thisMonthGoalId, lastYearGoalId;

before(async () => {
  const agency = await prisma.agency.create({ data: { name: `Goals Test Agency ${suffix}` } });
  agencyId = agency.id;
  const hash = await bcrypt.hash('TestPass123!', 12);
  const owner = await prisma.user.create({
    data: { email: `goals-owner-${suffix}@test.local`, passwordHash: hash, firstName: 'Goals', lastName: 'Owner', role: 'AGENCY_OWNER', agencyId, status: 'ACTIVE' },
  });
  ownerId = owner.id;
  const producer = await prisma.user.create({
    data: { email: `goals-producer-${suffix}@test.local`, passwordHash: hash, firstName: 'Goals', lastName: 'Producer', role: 'PRODUCER', agencyId, status: 'ACTIVE' },
  });
  producerId = producer.id;
  ownerCookie = `evenflow_session=${(await createSession(ownerId)).rawToken}`;

  const now = new Date();
  const thisMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const thisMonthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const thisMonthGoal = await prisma.goal.create({
    data: { agencyId, userId: producerId, metric: 'items', targetValue: 100, periodType: 'monthly', periodStart: thisMonthStart, periodEnd: thisMonthEnd },
  });
  thisMonthGoalId = thisMonthGoal.id;

  // A full year before this month — genuinely outside any "this month"/
  // "this quarter" request, the exact shape the demo seeder's 6-month
  // history produces relative to whichever month is current.
  const lastYearStart = new Date(now.getFullYear() - 1, now.getMonth(), 1);
  const lastYearEnd = new Date(now.getFullYear() - 1, now.getMonth() + 1, 1);
  const lastYearGoal = await prisma.goal.create({
    data: { agencyId, userId: producerId, metric: 'items', targetValue: 100, periodType: 'monthly', periodStart: lastYearStart, periodEnd: lastYearEnd },
  });
  lastYearGoalId = lastYearGoal.id;

  await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  await prisma.goal.deleteMany({ where: { agencyId } });
  await prisma.session.deleteMany({ where: { userId: { in: [ownerId, producerId] } } });
  await prisma.user.deleteMany({ where: { agencyId } });
  await prisma.agency.delete({ where: { id: agencyId } }).catch(() => {});
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

test('GET /goals with no from/to returns every goal regardless of period — unchanged, unfiltered behavior for any other caller', async () => {
  const res = await fetch(`${baseUrl}/api/goals`, { headers: { Cookie: ownerCookie } });
  assert.equal(res.status, 200);
  const body = await res.json();
  const ids = body.goals.map((g) => g.id);
  assert.ok(ids.includes(thisMonthGoalId));
  assert.ok(ids.includes(lastYearGoalId));
});

test('GET /goals?from=...&to=... (this month) only returns the goal whose period overlaps it, excluding last year\'s', async () => {
  const now = new Date();
  const from = new Date(now.getFullYear(), now.getMonth(), 1);
  const to = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const params = `?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`;
  const res = await fetch(`${baseUrl}/api/goals${params}`, { headers: { Cookie: ownerCookie } });
  assert.equal(res.status, 200);
  const body = await res.json();
  const ids = body.goals.map((g) => g.id);
  assert.ok(ids.includes(thisMonthGoalId), 'this month\'s goal must be included');
  assert.ok(!ids.includes(lastYearGoalId), 'last year\'s goal must be excluded from a this-month request');
});

test('GET /goals?from=...&to=... covering last year only returns last year\'s goal', async () => {
  const now = new Date();
  const from = new Date(now.getFullYear() - 1, now.getMonth(), 1);
  const to = new Date(now.getFullYear() - 1, now.getMonth() + 1, 1);
  const params = `?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`;
  const res = await fetch(`${baseUrl}/api/goals${params}`, { headers: { Cookie: ownerCookie } });
  assert.equal(res.status, 200);
  const body = await res.json();
  const ids = body.goals.map((g) => g.id);
  assert.ok(ids.includes(lastYearGoalId), 'last year\'s goal must be included when the requested range covers it');
  assert.ok(!ids.includes(thisMonthGoalId), 'this month\'s goal must be excluded from a last-year request');
});
