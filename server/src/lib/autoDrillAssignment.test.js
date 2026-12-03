// Real-DB tests for automatic drill assignment, matching this app's
// "never mock the database for real logic" convention (see
// callScoring.test.js, flowScore.test.js).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { prisma } = require('./db');
const { autoAssignDrillForProducer } = require('./autoDrillAssignment');

const suffix = Date.now();
let agencyId, producerId, trainingCourseId;
const callIds = [];

function weakObjectionHandlingScores(objectionScore) {
  return {
    Opening: 85, Rapport: 85, Discovery: 85, 'Needs Analysis': 85, 'Question Quality': 85,
    'Objection Handling': objectionScore,
    Closing: 85, 'Next-Step Clarity': 85, 'Cross-Sell Awareness': 85, Professionalism: 85,
  };
}

async function createAnalyzedCall(dimensionScores) {
  const call = await prisma.call.create({
    data: {
      agencyId, uploadedById: producerId, filename: 'auto-drill-test.wav', status: 'COMPLETE',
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
  return call;
}

before(async () => {
  const agency = await prisma.agency.create({ data: { name: `Auto Drill Test Agency ${suffix}` } });
  agencyId = agency.id;
  const producer = await prisma.user.create({
    data: { email: `auto-drill-producer-${suffix}@test.local`, firstName: 'Auto', lastName: 'Producer', role: 'PRODUCER', status: 'ACTIVE', agencyId },
  });
  producerId = producer.id;
  const course = await prisma.trainingCourse.create({ data: { title: 'Objection Handling', isActive: true } });
  trainingCourseId = course.id;
});

after(async () => {
  await prisma.trainingAssignment.deleteMany({ where: { userId: producerId } });
  await prisma.callAnalysis.deleteMany({ where: { callId: { in: callIds } } });
  await prisma.call.deleteMany({ where: { id: { in: callIds } } });
  await prisma.user.delete({ where: { id: producerId } });
  await prisma.agency.delete({ where: { id: agencyId } });
  await prisma.trainingCourse.delete({ where: { id: trainingCourseId } });
  await prisma.$disconnect();
});

test('auto-assigns the real weakest category\'s course when a producer has a genuine coaching opportunity', async () => {
  await createAnalyzedCall(weakObjectionHandlingScores(30));
  await createAnalyzedCall(weakObjectionHandlingScores(40));

  const result = await autoAssignDrillForProducer(producerId, agencyId);
  assert.equal(result.assigned, true);
  assert.equal(result.assignment.courseId, trainingCourseId);
  assert.equal(result.assignment.userId, producerId);
  assert.equal(result.assignment.status, 'ASSIGNED');
  assert.equal(result.assignment.assignedById, null);
  assert.ok(result.assignment.dueAt);

  const dbRow = await prisma.trainingAssignment.findUnique({ where: { courseId_userId: { courseId: trainingCourseId, userId: producerId } } });
  assert.ok(dbRow);
});

test('never assigns a second time once an assignment for that course/producer already exists', async () => {
  const result = await autoAssignDrillForProducer(producerId, agencyId);
  assert.equal(result.assigned, false);
  assert.match(result.reason, /already exists/);

  const count = await prisma.trainingAssignment.count({ where: { userId: producerId, courseId: trainingCourseId } });
  assert.equal(count, 1, 'must never create a duplicate assignment for the same course/producer pair');
});

test('does not assign anything when there is no coaching opportunity with a real linked course', async () => {
  const agency = await prisma.agency.create({ data: { name: `Auto Drill No-Op Agency ${suffix}` } });
  const producer = await prisma.user.create({
    data: { email: `auto-drill-noop-${suffix}@test.local`, firstName: 'NoOp', lastName: 'Producer', role: 'PRODUCER', status: 'ACTIVE', agencyId: agency.id },
  });
  try {
    const result = await autoAssignDrillForProducer(producer.id, agency.id);
    assert.equal(result.assigned, false);
    assert.match(result.reason, /No coaching opportunity/);
  } finally {
    await prisma.user.delete({ where: { id: producer.id } });
    await prisma.agency.delete({ where: { id: agency.id } });
  }
});
