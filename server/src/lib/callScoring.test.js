const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { computeDrillScore, computeCoachingBreakdown, CATEGORIES } = require('./callScoring');
const { prisma } = require('./db');

test('CATEGORIES weights sum to the real 75-drill library total', () => {
  const total = CATEGORIES.reduce((sum, c) => sum + c.weight, 0);
  assert.equal(total, 75);
});

test('computeDrillScore returns null when there is nothing scoreable', () => {
  assert.equal(computeDrillScore(null), null);
  assert.equal(computeDrillScore({}), null);
});

test('computeDrillScore averages a category\'s dimensions and weights categories by real drill count', () => {
  // Objection Handling (weight 20) scores low; everything else scores high —
  // the overall drillScore should be pulled down noticeably, not diluted
  // away by an equal-weight average across 6 categories.
  const dimensionScores = {
    Opening: 90, Rapport: 90,
    Discovery: 90, 'Needs Analysis': 90, 'Question Quality': 90,
    'Objection Handling': 20,
    Closing: 90, 'Next-Step Clarity': 90,
    'Cross-Sell Awareness': 90,
    Professionalism: 90,
  };
  const result = computeDrillScore(dimensionScores);
  assert.ok(result);
  const objectionCategory = result.categoryScores.find((c) => c.category === 'Objection Handling');
  assert.equal(objectionCategory.score, 20);
  // Weakest-first ordering — the coaching-relevant category should sort first.
  assert.equal(result.categoryScores[0].category, 'Objection Handling');
  // An equal-weight average of the 6 category scores (90,90,20,90,90,90)
  // would be ~78; the real 20/75-weighted average pulls it lower.
  assert.ok(result.drillScore < 75, `expected a materially lower score than an equal-weight average, got ${result.drillScore}`);
});

test('computeDrillScore skips a category with no matching dimension data present (never fabricates a score for it)', () => {
  // Only Opening/Rapport present — every other category is omitted, not
  // scored as 0.
  const result = computeDrillScore({ Opening: 80, Rapport: 60 });
  assert.equal(result.categoryScores.length, 1);
  assert.equal(result.categoryScores[0].category, 'Opening & Rapport');
  assert.equal(result.drillScore, 70);
});

test('computeDrillScore excludes a NOT_APPLICABLE/INSUFFICIENT_EVIDENCE dimension from its category average, never silently counting it', () => {
  const dimensionScores = { 'Next-Step Clarity': 90, 'Cross-Sell Awareness': 10 };
  // Without applicability info, both count — pulls the category average down.
  const withoutApplicability = computeDrillScore(dimensionScores);
  const followUp1 = withoutApplicability.categoryScores.find((c) => c.category === 'Follow-Up & Pipeline');
  assert.equal(followUp1.score, 50); // (90+10)/2

  // Cross-Sell Awareness marked not applicable (e.g. a pure billing call) —
  // the category average must be based on Next-Step Clarity alone.
  const withApplicability = computeDrillScore(dimensionScores, { 'Cross-Sell Awareness': 'NOT_APPLICABLE' });
  const followUp2 = withApplicability.categoryScores.find((c) => c.category === 'Follow-Up & Pipeline');
  assert.equal(followUp2.score, 90);
});

test('computeDrillScore treats a dimension missing from dimensionApplicability as SCORED (backward compatible with pre-Phase-6 analyses)', () => {
  const dimensionScores = { Opening: 80, Rapport: 60 };
  // dimensionApplicability present but says nothing about Opening/Rapport —
  // must behave exactly as if it were entirely absent.
  const result = computeDrillScore(dimensionScores, { 'Objection Handling': 'INSUFFICIENT_EVIDENCE' });
  assert.equal(result.categoryScores[0].score, 70);
});

test('computeDrillScore returns null when every dimension in every category is excluded by applicability', () => {
  const result = computeDrillScore({ Opening: 80, Rapport: 60 }, { Opening: 'NOT_APPLICABLE', Rapport: 'INSUFFICIENT_EVIDENCE' });
  assert.equal(result, null);
});

// Real-database integration test for computeCoachingBreakdown — matching
// this app's "never mock the database for real logic" convention (see
// flowScore.test.js, agencyChat.test.js).
const suffix = Date.now();
let agencyId;
let producerId;
let trainingCourseId;
let callIds = [];

before(async () => {
  const agency = await prisma.agency.create({ data: { name: `Test Agency CS ${suffix}` } });
  agencyId = agency.id;

  const producer = await prisma.user.create({
    data: { email: `producer-cs-${suffix}@test.local`, firstName: 'Test', lastName: 'Producer', role: 'PRODUCER', status: 'ACTIVE', agencyId },
  });
  producerId = producer.id;

  // computeCoachingBreakdown links a coaching opportunity to a real
  // TrainingCourse via an exact title match against the category name
  // (callScoring.js's findFirst({ where: { title: c.category } })). That
  // row is normally created once by scripts/import-training-drills.js —
  // never by this test — so this test must create its own, self-contained
  // like drillRetrieval.test.js, rather than silently depend on that
  // import having already run against whatever database is running these
  // tests. Tracked by id and deleted by that id only (never by title),
  // since TrainingCourse.title has no unique constraint and a real
  // pre-existing "Objection Handling" course may already exist locally.
  const trainingCourse = await prisma.trainingCourse.create({
    data: { title: 'Objection Handling', isActive: true },
  });
  trainingCourseId = trainingCourse.id;

  // Two analyzed calls, both weak on Objection Handling, strong elsewhere —
  // the coaching breakdown should surface Objection Handling as the real
  // opportunity, linked to the real TrainingCourse of that exact title.
  const dimensionSets = [
    { Opening: 85, Rapport: 85, Discovery: 85, 'Needs Analysis': 85, 'Question Quality': 85, 'Objection Handling': 30, Closing: 85, 'Next-Step Clarity': 85, 'Cross-Sell Awareness': 85, Professionalism: 85 },
    { Opening: 80, Rapport: 80, Discovery: 80, 'Needs Analysis': 80, 'Question Quality': 80, 'Objection Handling': 40, Closing: 80, 'Next-Step Clarity': 80, 'Cross-Sell Awareness': 80, Professionalism: 80 },
  ];
  for (const dimensionScores of dimensionSets) {
    const call = await prisma.call.create({
      data: {
        agencyId, uploadedById: producerId, filename: 'test.wav', storageKey: `test/${suffix}`,
        status: 'COMPLETE', transcript: 'test transcript',
        analysis: {
          create: {
            summary: 'test', productsDiscussed: [], objections: [], buyingSignals: [],
            missedOpportunities: [], crossSellOpportunities: [], followUpCommitments: [],
            nextSteps: [], strengths: [], coachingOpportunities: [],
            overallScore: 75, dimensionScores, reviewRecommended: false, aiModel: 'test',
          },
        },
      },
    });
    callIds.push(call.id);
  }
});

after(async () => {
  await prisma.callAnalysis.deleteMany({ where: { callId: { in: callIds } } });
  await prisma.call.deleteMany({ where: { id: { in: callIds } } });
  await prisma.user.delete({ where: { id: producerId } });
  await prisma.agency.delete({ where: { id: agencyId } });
  await prisma.trainingCourse.delete({ where: { id: trainingCourseId } });
  await prisma.$disconnect();
});

test('computeCoachingBreakdown averages real call scores and surfaces the real weakest category, linked to its real course', async () => {
  const from = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const to = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const result = await computeCoachingBreakdown({ prisma, agencyId, userId: producerId, from, to });

  assert.equal(result.analyzedCallCount, 2);
  assert.equal(result.averageOverallScore, 75);

  const objection = result.categoryBreakdown.find((c) => c.category === 'Objection Handling');
  assert.ok(objection, 'expected Objection Handling in the breakdown');
  assert.equal(objection.averageScore, 35); // (30+40)/2
  assert.equal(objection.sampleSize, 2);

  const opportunity = result.coachingOpportunities.find((c) => c.category === 'Objection Handling');
  assert.ok(opportunity, 'expected Objection Handling flagged as a real coaching opportunity (35 < 75 threshold)');
  assert.equal(opportunity.courseTitle, 'Objection Handling');
  assert.ok(opportunity.courseId, 'expected a real linked TrainingCourse id');
});

test('a configured Agency.coachingThreshold is honored over the default — a lower threshold excludes a category the default would have flagged', async () => {
  // Objection Handling averages 35 here, which is below the
  // DEFAULT_COACHING_THRESHOLD (75) and so is flagged as a coaching
  // opportunity in the test above. Lowering this agency's own configured
  // threshold below 35 must exclude it instead.
  await prisma.agency.update({ where: { id: agencyId }, data: { coachingThreshold: 10 } });
  try {
    const from = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const to = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const result = await computeCoachingBreakdown({ prisma, agencyId, userId: producerId, from, to });

    const objection = result.categoryBreakdown.find((c) => c.category === 'Objection Handling');
    assert.ok(objection, 'expected Objection Handling to still appear in the breakdown');
    assert.equal(objection.averageScore, 35);

    const opportunity = result.coachingOpportunities.find((c) => c.category === 'Objection Handling');
    assert.equal(opportunity, undefined, 'a configured threshold of 10 must not flag a 35 average as a coaching opportunity');
  } finally {
    await prisma.agency.update({ where: { id: agencyId }, data: { coachingThreshold: 75 } });
  }
});

test('computeCoachingBreakdown returns an honest empty shape (never fabricated numbers) when there are no analyzed calls in range', async () => {
  const from = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);
  const to = new Date(Date.now() - 300 * 24 * 60 * 60 * 1000);
  const result = await computeCoachingBreakdown({ prisma, agencyId, userId: producerId, from, to });
  assert.equal(result.analyzedCallCount, 0);
  assert.equal(result.averageOverallScore, null);
  assert.deepEqual(result.categoryBreakdown, []);
  assert.deepEqual(result.coachingOpportunities, []);
});

// Agency-wide mode (userId omitted) — added for Flow Score's new
// per-agency call-quality components, which need a real aggregate across
// every producer's calls, not just one. Every existing caller (Call
// Scoring's own routes) always passes a real userId, so this is purely an
// additive new calling mode — this test confirms it aggregates correctly
// across multiple producers rather than silently scoping to just one.
// Fixtures are created and torn down entirely within the test itself
// (rather than a second before/after pair) so cleanup ordering can never
// race against the outer fixture's own after() hook, which deletes this
// same agencyId.
test('computeCoachingBreakdown with no userId runs agency-wide, aggregating every producer\'s calls, not just one', async () => {
  const secondProducer = await prisma.user.create({
    data: { email: `producer-cs2-${suffix}@test.local`, firstName: 'Test', lastName: 'ProducerTwo', role: 'PRODUCER', status: 'ACTIVE', agencyId },
  });
  const secondCall = await prisma.call.create({
    data: {
      agencyId, uploadedById: secondProducer.id, filename: 'test2.wav', storageKey: `test2/${suffix}`,
      status: 'COMPLETE', transcript: 'test transcript 2',
      analysis: {
        create: {
          summary: 'test', productsDiscussed: [], objections: [], buyingSignals: [],
          missedOpportunities: [], crossSellOpportunities: [], followUpCommitments: [],
          nextSteps: [], strengths: [], coachingOpportunities: [],
          overallScore: 90,
          dimensionScores: { Opening: 90, Rapport: 90, Discovery: 90, 'Needs Analysis': 90, 'Question Quality': 90, 'Objection Handling': 90, Closing: 90, 'Next-Step Clarity': 90, 'Cross-Sell Awareness': 90, Professionalism: 90 },
          reviewRecommended: false, aiModel: 'test',
        },
      },
    },
  });

  try {
    const from = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const to = new Date(Date.now() + 24 * 60 * 60 * 1000);

    const perProducer = await computeCoachingBreakdown({ prisma, agencyId, userId: producerId, from, to });
    assert.equal(perProducer.analyzedCallCount, 2, 'per-producer mode must still only see that producer\'s 2 calls');

    const agencyWide = await computeCoachingBreakdown({ prisma, agencyId, userId: undefined, from, to });
    assert.equal(agencyWide.analyzedCallCount, 3, 'agency-wide mode must see all 3 calls across both producers');
    const objection = agencyWide.categoryBreakdown.find((c) => c.category === 'Objection Handling');
    assert.ok(objection);
    // (30 + 40 + 90) / 3 = 53.33 -> rounds to 53
    assert.equal(objection.averageScore, 53);
    assert.equal(objection.sampleSize, 3);
  } finally {
    await prisma.callAnalysis.deleteMany({ where: { callId: secondCall.id } });
    await prisma.call.deleteMany({ where: { id: secondCall.id } });
    await prisma.user.delete({ where: { id: secondProducer.id } });
  }
});
