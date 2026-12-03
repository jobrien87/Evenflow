// Automatic drill assignment — the moment a call's analysis reveals (or
// re-confirms) a producer's real weakest coaching category, assign them
// the matching real course automatically rather than leaving it to a
// manager to notice and assign by hand. Built on lib/callScoring.js's
// computeCoachingBreakdown (the 6-category, drill-library-aligned
// rubric, already applicability-aware per Phase 6) — never
// lib/trainingRecommendation.js, a separate, simpler, single-weakest-
// dimension mechanism with its own existing callers; this is additive,
// not a replacement for either.
//
// Deliberately conservative: never assigns a second time once any
// TrainingAssignment already exists for that (course, producer) pair, in
// any status — a manager may have already assigned it by hand, with
// their own due date, and this never overrides that choice.
// TrainingAssignment's own @@unique([courseId, userId]) constraint would
// refuse a second create() for the same pair regardless; this checks
// first so a redundant call is a clean no-op, not a caught exception.
const { prisma } = require('./db');
const { computeCoachingBreakdown } = require('./callScoring');
const { notifyUser } = require('./notifications');

const LOOKBACK_DAYS = 30;
const DUE_IN_DAYS = 14;

async function autoAssignDrillForProducer(userId, agencyId) {
  const to = new Date();
  const from = new Date(to.getTime() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000);

  const breakdown = await computeCoachingBreakdown({ prisma, agencyId, userId, from, to });
  const opportunity = breakdown.coachingOpportunities.find((o) => o.courseId);
  if (!opportunity) {
    return { assigned: false, reason: 'No coaching opportunity with a real linked course right now.' };
  }

  const existing = await prisma.trainingAssignment.findUnique({
    where: { courseId_userId: { courseId: opportunity.courseId, userId } },
  });
  if (existing) {
    return { assigned: false, reason: 'A TrainingAssignment for this course/producer already exists.' };
  }

  const assignment = await prisma.trainingAssignment.create({
    data: {
      courseId: opportunity.courseId,
      userId,
      assignedById: null, // system-assigned — no human actor
      dueAt: new Date(Date.now() + DUE_IN_DAYS * 24 * 60 * 60 * 1000),
      status: 'ASSIGNED',
    },
  });

  await notifyUser({
    userId,
    agencyId,
    type: 'training.auto_assigned',
    severity: 'INFO',
    title: 'A new drill was assigned to you',
    body: `Based on your recent calls, "${opportunity.courseTitle}" (averaging ${opportunity.averageScore}/100) was automatically assigned to help you improve.`,
    relatedEntityType: 'TrainingAssignment',
    relatedEntityId: assignment.id,
  }).catch((err) => console.error('[autoDrillAssignment] notification failed', err.message));

  return { assigned: true, assignment, opportunity };
}

module.exports = { autoAssignDrillForProducer, LOOKBACK_DAYS, DUE_IN_DAYS };
