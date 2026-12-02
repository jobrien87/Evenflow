// Real-database test for the realistic demo-data seeder —
//   DATABASE_URL=postgresql... node --test src/lib/demoDataSeeder.test.js
//
// Runs at a small scale (months:1, leadsPerDay:20, etc.) so the suite
// stays fast — the seeder's own numeric defaults (6 months, 300/day) are
// exercised manually, not in this automated suite (see the session's
// manual full-scale smoke test). Covers every invariant the plan called
// out: exactly 5 "Lead Source" vendors with a ~$5.25 blended cost; a real
// CostEvent per vendor-sourced lead; every SOLD lead has exactly one
// non-voided linked Sale; Opportunity counts match the requested totals
// with a real matching Sale for every WON one; every producer gets one
// Goal per month with metric 'items'/target 100, and completedAt agrees
// with the real summed Sale.items for that exact month; HR rows exist for
// every roster member; and re-running the seeder on the same agency wipes
// old rows first instead of duplicating them.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { prisma } = require('./db');
const { seedRealisticDemoData, wipeAgencyDemoData } = require('./demoDataSeeder');
const { computeGoalActual } = require('./runningReport');
const { computeAgencyScore, computeProducerScore, scoreToGrade } = require('./flowScore');

const suffix = Date.now();
const SMALL = { months: 1, leadsPerDay: 20, transfersPerDay: 3, crossSellCount: 30, winbackCount: 30 };

let agency;
let owner;
let producers;
let telemarketers;
let trainingCourse;

after(async () => {
  if (!agency) return;
  const agencyId = agency.id;
  // Reuses the real wipe function rather than duplicating its FK-safe
  // order here — keeps teardown automatically in sync with it.
  await wipeAgencyDemoData(agencyId);
  await prisma.auditEvent.deleteMany({ where: { agencyId } });
  const userIds = [owner.id, ...producers.map((p) => p.id), ...telemarketers.map((t) => t.id)];
  await prisma.telemarketerAssignment.deleteMany({ where: { agencyId } });
  await prisma.telemarketerProfile.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.agencySubscription.deleteMany({ where: { agencyId } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.agency.delete({ where: { id: agencyId } });

  // Round 8's own throwaway grade-verification agency — cleaned up here,
  // before the shared trainingCourse/trainingLesson delete below, since
  // its seeding run also assigns TrainingAssignment/LessonCompletion rows
  // against that same platform-wide course (TrainingCourse has no
  // agencyId to scope it by) and those must be gone first or the
  // trainingLesson delete just below FK-fails against them.
  if (r8Agency) {
    await wipeAgencyDemoData(r8Agency.id);
    await prisma.auditEvent.deleteMany({ where: { agencyId: r8Agency.id } });
    const r8UserIds = [r8Owner.id, ...r8Producers.map((p) => p.id)];
    await prisma.agencySubscription.deleteMany({ where: { agencyId: r8Agency.id } });
    await prisma.user.deleteMany({ where: { id: { in: r8UserIds } } });
    await prisma.agency.delete({ where: { id: r8Agency.id } });
  }

  // TrainingCourse/TrainingLesson are platform-wide (no agencyId), so
  // wipeAgencyDemoData never touches them — this fixture is this test
  // file's own to clean up. Any TrainingAssignment/LessonCompletion the
  // seeder created against it is already gone via wipeAgencyDemoData above.
  if (trainingCourse) {
    await prisma.trainingLesson.deleteMany({ where: { courseId: trainingCourse.id } });
    await prisma.trainingCourse.delete({ where: { id: trainingCourse.id } });
  }
  await prisma.$disconnect();
});

test('setup: build a throwaway demo-shaped agency + roster', async () => {
  agency = await prisma.agency.create({ data: { name: `Seeder Test Agency ${suffix}`, status: 'ACTIVE', isDemo: true } });
  const passwordHash = await bcrypt.hash('password123', 12);
  owner = await prisma.user.create({ data: { email: `seeder-owner-${suffix}@test.local`, firstName: 'Seeder', lastName: 'Owner', role: 'AGENCY_OWNER', agencyId: agency.id, status: 'ACTIVE', passwordHash } });
  producers = await Promise.all([1, 2, 3].map((i) => prisma.user.create({ data: { email: `seeder-p${i}-${suffix}@test.local`, firstName: 'Seeder', lastName: `Producer${i}`, role: 'PRODUCER', agencyId: agency.id, status: 'ACTIVE', passwordHash } })));
  telemarketers = await Promise.all([1, 2].map(async (i) => {
    const u = await prisma.user.create({ data: { email: `seeder-tm${i}-${suffix}@test.local`, firstName: 'Seeder', lastName: `TM${i}`, role: 'TELEMARKETER', status: 'ACTIVE', passwordHash } });
    await prisma.telemarketerProfile.create({ data: { userId: u.id, status: 'ACTIVE' } });
    await prisma.telemarketerAssignment.create({ data: { telemarketerId: u.id, agencyId: agency.id, status: 'ACTIVE' } });
    return u;
  }));
  assert.ok(agency.id);
});

test('setup: a real TrainingCourse/TrainingLesson fixture for the seeder\'s Training step to assign against', async () => {
  // TrainingCourse/TrainingLesson are platform-wide content (no
  // agencyId) — this file creates its own small, deterministic fixture
  // rather than relying on whatever courses happen to already exist in
  // the shared test database.
  trainingCourse = await prisma.trainingCourse.create({ data: { title: `Seeder Test Course ${suffix}`, isActive: true } });
  await prisma.trainingLesson.createMany({
    data: [
      { id: `${suffix}-lesson-1`, courseId: trainingCourse.id, title: 'Lesson 1', content: 'x', orderIndex: 0, quiz: [{ question: 'q', options: ['a', 'b'], correctIndex: 0 }] },
      { id: `${suffix}-lesson-2`, courseId: trainingCourse.id, title: 'Lesson 2', content: 'x', orderIndex: 1 },
    ],
  });
  assert.ok(trainingCourse.id);
});

test('seedRealisticDemoData: exactly 5 "Lead Source" vendors averaging ~$5.25/lead, each with real CostEvent coverage', async () => {
  await seedRealisticDemoData(agency.id, SMALL);

  const vendors = await prisma.vendor.findMany({ where: { agencyId: agency.id }, orderBy: { name: 'asc' } });
  assert.equal(vendors.length, 5);
  assert.deepEqual(vendors.map((v) => v.name), ['Lead Source A', 'Lead Source B', 'Lead Source C', 'Lead Source D', 'Lead Source E']);

  const blended = Math.round(vendors.reduce((sum, v) => sum + v.costPerLeadCents, 0) / vendors.length);
  assert.equal(blended, 525, 'plain-average vendor cost must be exactly $5.25');

  for (const vendor of vendors) {
    const leadCount = await prisma.lead.count({ where: { agencyId: agency.id, vendorId: vendor.id } });
    const costEventCount = await prisma.costEvent.count({ where: { agencyId: agency.id, vendorId: vendor.id } });
    assert.equal(costEventCount, leadCount, `every lead from ${vendor.name} must have exactly one matching CostEvent`);
  }
});

test('seedRealisticDemoData: every SOLD lead has exactly one real, non-voided linked Sale, carrying a real GA zip', async () => {
  const soldLeads = await prisma.lead.findMany({ where: { agencyId: agency.id, status: 'SOLD' }, select: { id: true } });
  assert.ok(soldLeads.length > 0, 'the small-scale seed should still produce at least one closed deal');
  for (const lead of soldLeads) {
    const sales = await prisma.sale.findMany({ where: { leadId: lead.id, voidedAt: null } });
    assert.equal(sales.length, 1, `lead ${lead.id} marked SOLD must have exactly one real Sale`);
    // Billboard's own "BY ZIP CODE" breakdown reads Sale.zip directly, not
    // the linked Lead's zip — every seeded Sale must carry its own real
    // GA zip or it silently buckets into Billboard's "Unknown" row.
    assert.ok(sales[0].zip, 'the Sale row itself must carry a real zip, not just its linked Lead');
    assert.equal(sales[0].state, 'GA');
  }
});

test('seedRealisticDemoData: every won-opportunity Sale also carries a real GA zip', async () => {
  const wonOpps = await prisma.opportunity.findMany({ where: { agencyId: agency.id, status: 'WON' }, select: { customerId: true } });
  for (const opp of wonOpps) {
    const sale = await prisma.sale.findFirst({ where: { agencyId: agency.id, customerId: opp.customerId, voidedAt: null } });
    assert.ok(sale, 'a WON opportunity must have a matching Sale');
    assert.ok(sale.zip, 'an opportunity-driven Sale must carry a real zip too');
  }
});

test("seedRealisticDemoData: Cross-Sell/Winback Opportunity counts match the request (plus round 8's per-archetype top-up), and every WON one has a real matching Sale", async () => {
  const crossSell = await prisma.opportunity.findMany({ where: { agencyId: agency.id, type: 'CROSS_SELL' } });
  const winback = await prisma.opportunity.findMany({ where: { agencyId: agency.id, type: 'WINBACK' } });
  // Round 8's deterministic archetype top-up adds its own small,
  // exact-WON-rate CROSS_SELL batch per archetype producer (up to the
  // first 4 producers) on top of the requested crossSellCount — see
  // ARCHETYPE_OPPORTUNITY_BATCH in demoDataSeeder.js.
  const ARCHETYPE_OPPORTUNITY_BATCH = 20;
  const archetypeCount = Math.min(4, producers.length);
  assert.equal(crossSell.length, SMALL.crossSellCount + archetypeCount * ARCHETYPE_OPPORTUNITY_BATCH);
  assert.equal(winback.length, SMALL.winbackCount);

  for (const opp of [...crossSell, ...winback]) {
    if (opp.type === 'WINBACK') {
      assert.ok(opp.previousProduct, 'a Winback opportunity must carry a fabricated previousProduct');
      assert.ok(opp.lostAt, 'a Winback opportunity must carry a fabricated lostAt');
      assert.ok(opp.lostReason, 'a Winback opportunity must carry a fabricated lostReason');
    } else {
      assert.equal(opp.previousProduct, null, 'a Cross-Sell opportunity must never carry Winback-only fields');
    }
  }

  const won = [...crossSell, ...winback].filter((o) => o.status === 'WON');
  assert.ok(won.length > 0, 'at least one opportunity should have converted at this scale');
  for (const opp of won) {
    assert.ok(opp.wonPremiumCents > 0);
    const events = await prisma.opportunityEvent.findMany({ where: { opportunityId: opp.id } });
    assert.ok(events.length >= 1, 'every opportunity must have at least a creation event');
  }
  // Total real sales = closed-lead sales + won-opportunity sales; this
  // just confirms the won-opportunity share exists as real Sale rows by
  // checking total sales comfortably exceeds the lead-only SOLD count.
  const soldLeadCount = await prisma.lead.count({ where: { agencyId: agency.id, status: 'SOLD' } });
  const totalSales = await prisma.sale.count({ where: { agencyId: agency.id } });
  assert.ok(totalSales >= soldLeadCount + won.length, 'total sales must cover both closed leads and won opportunities');
});

test('seedRealisticDemoData: every producer has one monthly "items" Goal per month, agreeing with the real computed total', async () => {
  for (const producer of producers) {
    const goals = await prisma.goal.findMany({ where: { agencyId: agency.id, userId: producer.id } });
    assert.equal(goals.length, SMALL.months);
    for (const goal of goals) {
      assert.equal(goal.metric, 'items');
      assert.equal(goal.targetValue, 100);
      const actual = await computeGoalActual({ metric: 'items', userId: producer.id, agencyId: agency.id, periodStart: goal.periodStart, periodEnd: goal.periodEnd });
      assert.equal(!!goal.completedAt, actual >= 100, `completedAt must agree with the real live computation for producer ${producer.lastName}`);
    }
  }
});

test('seedRealisticDemoData: HR rows (TimeClockEntry, PtoRequest) exist for every roster member', async () => {
  for (const user of [owner, ...producers, ...telemarketers]) {
    const clockCount = await prisma.timeClockEntry.count({ where: { agencyId: agency.id, userId: user.id } });
    const ptoCount = await prisma.ptoRequest.count({ where: { agencyId: agency.id, userId: user.id } });
    assert.ok(clockCount > 0, `${user.lastName} must have at least one TimeClockEntry`);
    assert.ok(ptoCount > 0, `${user.lastName} must have at least one PtoRequest`);
  }
});

test('seedRealisticDemoData: re-running on the same agency wipes old rows first, never duplicating', async () => {
  const before = {
    leads: await prisma.lead.count({ where: { agencyId: agency.id } }),
    opportunities: await prisma.opportunity.count({ where: { agencyId: agency.id } }),
    vendors: await prisma.vendor.count({ where: { agencyId: agency.id } }),
  };

  await seedRealisticDemoData(agency.id, SMALL);

  const after = {
    leads: await prisma.lead.count({ where: { agencyId: agency.id } }),
    opportunities: await prisma.opportunity.count({ where: { agencyId: agency.id } }),
    vendors: await prisma.vendor.count({ where: { agencyId: agency.id } }),
  };

  // Same seed config -> same row counts (randomized content, stable
  // shape), never additive across a reseed.
  assert.equal(after.vendors, 5);
  assert.equal(after.opportunities, before.opportunities, 'a reseed must not duplicate opportunities');
  assert.ok(Math.abs(after.leads - before.leads) <= 1, 'lead count should match the same config, not accumulate across a reseed');
});

test('seedRealisticDemoData: reseeding wipes cleanly even when the agency has real prior activity (vendor credential, lead notes/tasks/calls/quotes)', async () => {
  // Reproduces the exact production failure: a demo agency that's
  // actually been clicked around in (not just seeded by this function)
  // accumulates real rows — a live vendor credential, inbound API/
  // webhook logs, lead notes/tasks/calls/activities/product quotes, an
  // appointment, a historical import row — none of which cascade, so a
  // naive wipe FK-blocks on deleting the Vendor/Lead they reference.
  const vendor = await prisma.vendor.findFirst({ where: { agencyId: agency.id } });
  const lead = await prisma.lead.findFirst({ where: { agencyId: agency.id } });
  const batch = await prisma.leadImportBatch.create({ data: { agencyId: agency.id, uploadedById: owner.id, totalRows: 0, created: 0, skipped: 0 } });

  try {
    await prisma.vendorCredential.create({ data: { vendorId: vendor.id, keyPrefix: `test_${suffix}`, secretHash: 'x' } });
    await prisma.apiTransaction.create({ data: { vendorId: vendor.id, method: 'POST', endpoint: '/x', statusCode: 200, latencyMs: 1, resultCode: 'OK' } });
    await prisma.highLevelWebhookEvent.create({ data: { id: `hl-${suffix}`, vendorId: vendor.id, type: 'test', payload: {} } });
    await prisma.leadNote.create({ data: { leadId: lead.id, authorId: owner.id, content: 'test note' } });
    await prisma.leadEvent.create({ data: { leadId: lead.id, type: 'test.event' } });
    await prisma.leadActivity.create({ data: { leadId: lead.id, type: 'CALL', createdById: owner.id } });
    await prisma.leadProductQuote.create({ data: { leadId: lead.id, product: 'AUTO' } });
    const task = await prisma.task.create({ data: { agencyId: agency.id, leadId: lead.id, type: 'FOLLOW_UP', title: 'test task' } });
    await prisma.call.create({ data: { agencyId: agency.id, uploadedById: owner.id, leadId: lead.id, filename: 'test.mp3' } });
    const now = new Date();
    await prisma.appointment.create({
      data: {
        agencyId: agency.id, leadId: lead.id, vendorId: vendor.id, taskId: task.id,
        providerLocationId: 'loc', providerCalendarId: 'cal', providerBookingId: `booking-${suffix}`,
        startAt: now, endAt: new Date(now.getTime() + 30 * 60 * 1000),
      },
    });
    await prisma.historicalRecord.create({ data: { agencyId: agency.id, importBatchId: batch.id, vendorId: vendor.id, recordDate: new Date(), sourceSystem: 'AGENCYZOOM' } });

    // Must not throw — this is the regression this test locks in.
    const result = await seedRealisticDemoData(agency.id, SMALL);
    assert.equal(result.seeded, true);
    assert.equal(result.counts.vendors, 5);
  } finally {
    // wipeAgencyDemoData (via seedRealisticDemoData above) already
    // cleared HistoricalRecord; the batch itself is outside its scope by
    // design, so this test cleans up its own fixture regardless of
    // whether the body above threw.
    await prisma.historicalRecord.deleteMany({ where: { importBatchId: batch.id } });
    await prisma.leadImportBatch.delete({ where: { id: batch.id } });
  }
});

test('seedRealisticDemoData: worked leads carry real notes, and the live pipeline has open follow-up tasks', async () => {
  const soldCount = await prisma.lead.count({ where: { agencyId: agency.id, status: 'SOLD' } });
  const soldNoteCount = await prisma.leadNote.count({ where: { lead: { agencyId: agency.id, status: 'SOLD' } } });
  assert.equal(soldNoteCount, soldCount, 'every SOLD lead must carry exactly one closing note');

  const newLeadCount = await prisma.lead.count({ where: { agencyId: agency.id, status: 'NEW' } });
  const newLeadNoteCount = await prisma.leadNote.count({ where: { lead: { agencyId: agency.id, status: 'NEW' } } });
  assert.equal(newLeadNoteCount, 0, 'an unworked NEW lead must never have a note yet');

  const openTasks = await prisma.task.count({ where: { agencyId: agency.id, status: 'OPEN' } });
  assert.ok(openTasks > 0, 'the live pipeline should have at least one open follow-up task');
  // Round 8's deterministic archetype top-up batch creates its own
  // standalone tasks (leadId: null — see demoDataSeeder.js) to control
  // pipelineDiscipline exactly, independent of any real lead's status;
  // only lead-linked tasks are checked against their lead's status here.
  const openTaskLeads = await prisma.task.findMany({ where: { agencyId: agency.id, status: 'OPEN', leadId: { not: null } }, select: { leadId: true } });
  for (const t of openTaskLeads) {
    const lead = await prisma.lead.findUnique({ where: { id: t.leadId } });
    assert.ok(['CONTACTED', 'QUOTED', 'FOLLOW_UP', 'APPOINTMENT', 'NEW'].includes(lead.status), 'an open follow-up task must only sit on a still-in-progress lead');
  }
});

test('seedRealisticDemoData: firstAttemptAt/firstContactAt agree with status — contact rate and speed-to-attempt must never be a blanket zero', async () => {
  const newLead = await prisma.lead.findFirst({ where: { agencyId: agency.id, status: 'NEW' } });
  assert.ok(newLead, 'the small-scale seed should still produce at least one untouched NEW lead');
  assert.equal(newLead.firstAttemptAt, null, 'a NEW lead has never been attempted');
  assert.equal(newLead.firstContactAt, null, 'a NEW lead has never been contacted');

  const soldLeads = await prisma.lead.findMany({ where: { agencyId: agency.id, status: 'SOLD' } });
  for (const lead of soldLeads) {
    assert.ok(lead.firstAttemptAt, `a SOLD lead (${lead.id}) must have been attempted`);
    assert.ok(lead.firstContactAt, `a SOLD lead (${lead.id}) must have been genuinely contacted — you can't close a sale with no contact`);
    assert.ok(lead.firstContactAt >= lead.firstAttemptAt, 'contact can never happen before the first attempt');
    assert.ok(lead.firstAttemptAt >= lead.assignedAt, 'the first attempt can never happen before the lead was assigned');
  }

  // Across the whole seeded set, a terminal-unsold lead (LOST/
  // NOT_INTERESTED/DO_NOT_CONTACT/BAD_CONTACT) only probabilistically
  // gets a firstContactAt — confirm both outcomes actually occur, not a
  // blanket always/never.
  const terminalUnsold = await prisma.lead.findMany({
    where: { agencyId: agency.id, status: { in: ['LOST', 'NOT_INTERESTED', 'DO_NOT_CONTACT', 'BAD_CONTACT'] } },
  });
  assert.ok(terminalUnsold.length > 0, 'the small-scale seed should still produce some terminal-unsold leads');
  assert.ok(terminalUnsold.every((l) => l.firstAttemptAt), 'every terminal-unsold lead was still attempted');
  assert.ok(terminalUnsold.some((l) => l.firstContactAt), 'some terminal-unsold leads must have actually been reached');
  assert.ok(terminalUnsold.some((l) => !l.firstContactAt), 'some terminal-unsold leads must never have actually been reached');
});

test('seedRealisticDemoData: a small, genuinely-unclaimed Moshpit pool exists', async () => {
  const moshpitLeads = await prisma.lead.findMany({
    where: { agencyId: agency.id, assignedToId: null, status: 'NEW' },
  });
  assert.equal(moshpitLeads.length, 12, 'MOSHPIT_UNCLAIMED_COUNT unclaimed leads must exist');
  for (const lead of moshpitLeads) {
    assert.equal(lead.moshpitEligible, true);
    assert.equal(lead.isLiveTransfer, true);
    assert.equal(lead.assignedAt, null, 'an unclaimed lead was never assigned');
  }
});

test('seedRealisticDemoData: Training/Drills progress is seeded for producers against real courses, never fabricated course content', async () => {
  const assignments = await prisma.trainingAssignment.findMany({ where: { courseId: trainingCourse.id, userId: { in: producers.map((p) => p.id) } } });
  assert.ok(assignments.length > 0, 'at least one producer should have been assigned the real test course');

  for (const assignment of assignments) {
    const completions = await prisma.lessonCompletion.findMany({ where: { assignmentId: assignment.id } });
    if (assignment.status === 'ASSIGNED') {
      assert.equal(completions.length, 0, 'an ASSIGNED-only assignment has no lesson completions yet');
    } else if (assignment.status === 'COMPLETED') {
      assert.equal(completions.length, 2, 'a COMPLETED assignment must have completed every lesson in the course');
      assert.ok(assignment.completedAt, 'a COMPLETED assignment must carry a completedAt');
    } else {
      assert.equal(assignment.status, 'IN_PROGRESS');
      assert.ok(completions.length >= 1 && completions.length < 2, 'an IN_PROGRESS assignment has completed some but not all lessons');
    }
  }
});

test('seedRealisticDemoData: fake-but-safe Record Store subscriptions exist, never carrying a real Boberdoo id', async () => {
  const subs = await prisma.recordStoreSubscription.findMany({ where: { agencyId: agency.id } });
  assert.ok(subs.length >= 2 && subs.length <= 4, 'should seed a small, plausible handful of subscriptions');
  for (const sub of subs) {
    assert.equal(sub.boberdooPartnerId, null, 'must never fabricate a real Boberdoo partner id');
    assert.equal(sub.boberdooFilterSetId, null, 'must never fabricate a real Boberdoo filter set id — this is also what keeps it invisible to recordStoreSourceOptimization\'s sweep');
    assert.equal(sub.autoOptimizeSources, false);
    assert.equal(sub.status, 'ACTIVE');
    assert.ok(sub.priceSnapshotCents > 0, 'a demo subscription must still carry a plausible price for display');
  }
});

test('seedRealisticDemoData: a reseed on any day produces real, resolved production within the last couple of days — "this month" is never structurally empty', async () => {
  const recentSale = await prisma.sale.findFirst({
    where: { agencyId: agency.id, saleDate: { gte: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) } },
  });
  assert.ok(recentSale, 'at least one Sale must be dated within the last 2 days — the fix for the Goals/Financials "this month" dead zone');

  const recentSoldLead = await prisma.lead.findFirst({
    where: { agencyId: agency.id, status: 'SOLD', receivedAt: { gte: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) } },
  });
  assert.ok(recentSoldLead, 'a lead received only a couple of days ago must already be able to resolve to SOLD');
});

test('seedRealisticDemoData: the Agency Activity Feed shows real, varied team activity — not just the one reseed event', async () => {
  const events = await prisma.auditEvent.findMany({ where: { agencyId: agency.id } });
  const actions = new Set(events.map((e) => e.action));
  assert.ok(events.length > 1, 'more than just the single agency.demoReseeded event must exist');
  assert.ok(actions.has('agency.demoReseeded'));
  assert.ok(actions.has('sale.created') || actions.has('lead.disposition') || actions.has('task.completed'), 'real sampled team-activity events must exist alongside the reseed event itself');
  for (const event of events) {
    if (event.action !== 'agency.demoReseeded') {
      assert.ok(event.actorId, `a real ${event.action} event must have a real actor, not an anonymous one`);
    }
  }
});

test('seedRealisticDemoData: a reseed re-syncs the Activity Feed instead of piling up across repeated reseeds', async () => {
  const before = await prisma.auditEvent.count({ where: { agencyId: agency.id } });
  await seedRealisticDemoData(agency.id, SMALL);
  const after = await prisma.auditEvent.count({ where: { agencyId: agency.id } });
  // Same seed config -> roughly the same shape each time, never additive.
  assert.ok(after <= before * 1.5, 'a reseed must clear the prior Activity Feed, not accumulate on top of it indefinitely');
});

test('seedRealisticDemoData: Main Stage\'s Appointments are seeded against real vendor-sourced leads, with a mix of past and upcoming', async () => {
  const appointments = await prisma.appointment.findMany({ where: { agencyId: agency.id } });
  assert.ok(appointments.length > 0, 'at least one Appointment must exist');
  const now = new Date();
  assert.ok(appointments.some((a) => a.startAt < now), 'at least one appointment must already be in the past (resolved)');
  assert.ok(appointments.some((a) => a.startAt >= now), 'at least one appointment must still be upcoming');
  for (const appt of appointments) {
    const lead = await prisma.lead.findUnique({ where: { id: appt.leadId }, select: { vendorId: true } });
    assert.ok(lead.vendorId, 'an Appointment must only ever be seeded against a vendor-sourced lead, never a transfer (vendorId is a required FK)');
    assert.equal(appt.vendorId, lead.vendorId);
  }
});

test('seedRealisticDemoData: the full Backstage HR suite is seeded for every roster member', async () => {
  const roster = [owner, ...producers, ...telemarketers];

  const legalEmployer = await prisma.hrLegalEmployer.findFirst({ where: { agencyId: agency.id } });
  assert.ok(legalEmployer, 'a legal employer row must exist');

  const departments = await prisma.hrDepartment.findMany({ where: { agencyId: agency.id } });
  assert.ok(departments.length >= 3, 'Sales/Telemarketing/Leadership departments must all exist');

  const positions = await prisma.hrPosition.findMany({ where: { agencyId: agency.id } });
  assert.ok(positions.length > 0);

  for (const user of roster) {
    const profile = await prisma.hrEmployeeProfile.findUnique({ where: { userId: user.id } });
    assert.ok(profile, `${user.lastName} must have an HrEmployeeProfile`);
    assert.equal(profile.onboardingStatus, 'COMPLETE');
    assert.ok(profile.hireDate, `${user.lastName}'s profile must carry a real hireDate`);
    assert.ok(profile.departmentId && profile.positionId, `${user.lastName}'s profile must be linked to a department and position`);

    const historyCount = await prisma.hrEmploymentHistoryEvent.count({ where: { employeeProfileId: profile.id } });
    assert.ok(historyCount > 0, `${user.lastName} must have at least one employment history event`);

    const shiftCount = await prisma.hrShiftAssignment.count({ where: { employeeProfileId: profile.id } });
    assert.ok(shiftCount > 0, `${user.lastName} must have scheduled shifts`);

    const timesheetCount = await prisma.hrTimesheet.count({ where: { employeeProfileId: profile.id } });
    assert.ok(timesheetCount > 0, `${user.lastName} must have at least one timesheet`);

    const leaveAssignmentCount = await prisma.hrLeavePolicyAssignment.count({ where: { employeeProfileId: profile.id } });
    assert.ok(leaveAssignmentCount >= 2, `${user.lastName} must be assigned to both leave policies`);

    const ledgerCount = await prisma.hrLeaveLedgerEntry.count({ where: { employeeProfileId: profile.id } });
    assert.ok(ledgerCount > 0, `${user.lastName} must have real leave-accrual ledger entries`);
  }

  const leaveTypes = await prisma.hrLeaveType.findMany({ where: { agencyId: agency.id } });
  assert.ok(leaveTypes.length >= 2, 'PTO and Sick Time leave types must exist');
  const leavePolicies = await prisma.hrLeavePolicy.findMany({ where: { agencyId: agency.id } });
  assert.ok(leavePolicies.length >= 2);
});

test('seedRealisticDemoData: Flow Score snapshots are computed for the agency and every producer', async () => {
  const agencySnapshot = await prisma.flowScoreSnapshot.findFirst({
    where: { subjectType: 'AGENCY', subjectId: agency.id },
  });
  assert.ok(agencySnapshot, 'the agency must have a real FlowScoreSnapshot, not "No data yet"');

  for (const producer of producers) {
    const producerSnapshot = await prisma.flowScoreSnapshot.findFirst({
      where: { subjectType: 'USER', subjectId: producer.id },
    });
    assert.ok(producerSnapshot, `${producer.lastName} must have a real FlowScoreSnapshot`);
  }
});

test('seedRealisticDemoData: every roster member has a valid, idempotently-reset presenceStatus, and the team looks live', async () => {
  const roster = [owner, ...producers, ...telemarketers];
  const refreshed = await prisma.user.findMany({ where: { id: { in: roster.map((u) => u.id) } } });

  for (const user of refreshed) {
    assert.ok(
      ['GRINDING', 'BREAK', 'LUNCH', 'AWAY'].includes(user.presenceStatus),
      `${user.lastName}'s presenceStatus must be a real PresenceStatus value, got ${user.presenceStatus}`
    );
  }
  assert.ok(
    refreshed.some((u) => u.presenceStatus !== 'AWAY'),
    'Team Status must show at least one non-AWAY member — a demo must never look fully idle'
  );
});

test('seedRealisticDemoData: zero producers is a safe no-op', async () => {
  const soloAgency = await prisma.agency.create({ data: { name: `Seeder Solo Agency ${suffix}`, status: 'ACTIVE', isDemo: true } });
  const result = await seedRealisticDemoData(soloAgency.id, SMALL);
  assert.deepEqual(result, { seeded: false, reason: 'NO_PRODUCERS' });
  await prisma.agency.delete({ where: { id: soloAgency.id } });
});

// Round 8: the agency Flow Score must grade B or better, and the roster
// must show one real producer at each of A/B/C/D with nobody at an F —
// verified against the real, unmodified computeAgencyScore/
// computeProducerScore/scoreToGrade, not hand-derived. Uses its own
// throwaway 5-producer agency (4 archetypes + 1 ordinary baseline
// producer, to also exercise that the baseline producer never gets
// diluted into/by the archetypes' dedicated top-up data) rather than the
// shared 3-producer fixture above, since 4 distinct grades need at least
// 4 producers to exist at all.
let r8Agency;
let r8Owner;
let r8Producers;
const R8_SCALE = { months: 2, leadsPerDay: 80, transfersPerDay: 10, crossSellCount: 300, winbackCount: 300 };

test('round 8 setup: a throwaway 5-producer agency for Flow Score grade verification', async () => {
  r8Agency = await prisma.agency.create({ data: { name: `Round8 Grade Test Agency ${suffix}`, status: 'ACTIVE', isDemo: true } });
  const passwordHash = await bcrypt.hash('password123', 12);
  r8Owner = await prisma.user.create({ data: { email: `r8-owner-${suffix}@test.local`, firstName: 'R8', lastName: 'Owner', role: 'AGENCY_OWNER', agencyId: r8Agency.id, status: 'ACTIVE', passwordHash } });
  r8Producers = await Promise.all([1, 2, 3, 4, 5].map((i) =>
    prisma.user.create({ data: { email: `r8-p${i}-${suffix}@test.local`, firstName: 'R8', lastName: `Producer${i}`, role: 'PRODUCER', agencyId: r8Agency.id, status: 'ACTIVE', passwordHash } })
  ));
  await seedRealisticDemoData(r8Agency.id, R8_SCALE);
  assert.ok(r8Agency.id);
});

test('round 8: the agency Flow Score grades B or better', async () => {
  const snapshot = await computeAgencyScore(r8Agency.id);
  assert.ok(snapshot, 'the agency must have a real computable Flow Score, not "no data yet"');
  const grade = scoreToGrade(snapshot.score);
  assert.ok(['A', 'B'].includes(grade), `agency grade must be B or better, got ${grade} (score ${snapshot.score})`);
});

test('round 8: the roster shows one producer at each of A/B/C/D, and nobody grades F', async () => {
  const grades = [];
  for (const p of r8Producers) {
    const snapshot = await computeProducerScore(p.id);
    assert.ok(snapshot, `${p.lastName} must have a real computable Flow Score`);
    const grade = scoreToGrade(snapshot.score);
    assert.notEqual(grade, 'F', `${p.lastName} must never grade F (score ${snapshot.score})`);
    grades.push(grade);
  }
  for (const required of ['A', 'B', 'C', 'D']) {
    assert.ok(grades.includes(required), `at least one producer must grade ${required} — got [${grades.join(', ')}]`);
  }
});
