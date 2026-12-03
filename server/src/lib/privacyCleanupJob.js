// Enforces the hard, no-exception data-destruction guarantees Call
// Intelligence requires, on a periodic in-process sweep (same honest,
// no-separate-queue tradeoff as every other background job in this app —
// see jobs/callProcessing.js's header comment). Three things, in order:
//
//  1. Orphan detection: any call with a real recording/transcript still
//     on it but NO DataDestructionAudit row at all (meaning nothing is
//     even tracking it for cleanup — only reachable by a future bug in a
//     code path that bypasses lib/dataDestruction.js's destroyCallData())
//     gets a row created so step 3 picks it up this same tick rather than
//     drifting forever.
//  2. Hard destruction deadlines: a call held in PRIVACY_HOLD past
//     PRIVACY_HOLD_MAX_HOURS is force-destroyed via
//     forceDestroyPrivacyHold() — there is no admin override and no
//     retention exception. Separately, a FAILED call's "preserved so a
//     retry doesn't require re-recording" grace period
//     (jobs/callProcessing.js) is itself bounded: a FAILED call still
//     holding real data past FAILED_CALL_MAX_RETENTION_HOURS is destroyed
//     too — the hard deadline applies to every path, not only the happy
//     one. Its status stays FAILED (the failure is still real history);
//     only the underlying data is gone.
//  3. Retries any DataDestructionAudit row that isn't yet VERIFIED,
//     whether from step 1/2 above or a prior inline attempt in
//     jobs/callProcessing.js's runAnalysis() that failed or couldn't be
//     verified — escalates to the Platform Owners if a specific target
//     keeps failing rather than retrying silently forever.
//
// Deliberately NOT built here (tracked as a follow-up, not a silent gap):
// a path to re-run contextual redaction + privacy validation on a
// PRIVACY_HOLD call and recover it to COMPLETE. In this phase the only
// way out of PRIVACY_HOLD is destruction — see
// lib/dataDestruction.js's forceDestroyPrivacyHold().
const { prisma } = require('./db');
const { notifyPlatformOwners } = require('./notifications');
const { destroyTarget, forceDestroyPrivacyHold } = require('./dataDestruction');

const PRIVACY_HOLD_MAX_HOURS = Number(process.env.PRIVACY_HOLD_MAX_HOURS) || 24;
const FAILED_CALL_MAX_RETENTION_HOURS = Number(process.env.FAILED_CALL_MAX_RETENTION_HOURS) || 24 * 7;
// A hard ceiling per sweep so a large backlog can't balloon memory/runtime
// on one tick — same technique used platform-wide (see
// lib/staleLeadReminders.js and the round-3 OOM fix across several jobs).
const MAX_ROWS_PER_SWEEP = 500;

function hoursAgo(hours) {
  return new Date(Date.now() - hours * 60 * 60 * 1000);
}

async function detectAndTrackOrphans() {
  const candidates = await prisma.call.findMany({
    where: {
      OR: [{ storageKey: { not: null } }, { transcript: { not: null } }],
      destructionAudits: { none: {} },
    },
    select: { id: true, storageKey: true, transcript: true },
    take: MAX_ROWS_PER_SWEEP,
  });

  let tracked = 0;
  for (const call of candidates) {
    if (call.storageKey) {
      await prisma.dataDestructionAudit.upsert({
        where: { callId_targetType: { callId: call.id, targetType: 'RECORDING' } },
        create: { callId: call.id, targetType: 'RECORDING' },
        update: {},
      });
      tracked += 1;
    }
    if (call.transcript) {
      await prisma.dataDestructionAudit.upsert({
        where: { callId_targetType: { callId: call.id, targetType: 'TRANSCRIPT' } },
        create: { callId: call.id, targetType: 'TRANSCRIPT' },
        update: {},
      });
      tracked += 1;
    }
  }
  return { orphansTracked: tracked };
}

async function enforceHardDestructionDeadlines() {
  const [overdueHolds, overdueFailed] = await Promise.all([
    prisma.call.findMany({
      where: { status: 'PRIVACY_HOLD', privacyValidatedAt: { lt: hoursAgo(PRIVACY_HOLD_MAX_HOURS) } },
      select: { id: true },
      take: MAX_ROWS_PER_SWEEP,
    }),
    prisma.call.findMany({
      where: {
        status: 'FAILED',
        updatedAt: { lt: hoursAgo(FAILED_CALL_MAX_RETENTION_HOURS) },
        OR: [{ storageKey: { not: null } }, { transcript: { not: null } }],
      },
      select: { id: true },
      take: MAX_ROWS_PER_SWEEP,
    }),
  ]);

  for (const call of overdueHolds) {
    await forceDestroyPrivacyHold(
      call.id,
      `Held in PRIVACY_HOLD past the ${PRIVACY_HOLD_MAX_HOURS}-hour destruction deadline with no manual resolution — permanently destroyed per data-retention policy.`
    );
  }

  for (const call of overdueFailed) {
    await Promise.all([destroyTarget(call.id, 'RECORDING'), destroyTarget(call.id, 'TRANSCRIPT')]);
  }

  return { privacyHoldsDestroyed: overdueHolds.length, failedCallsDestroyed: overdueFailed.length };
}

async function retryPendingDestructions() {
  const stuck = await prisma.dataDestructionAudit.findMany({
    where: { status: { in: ['PENDING', 'FAILED'] } },
    orderBy: { updatedAt: 'asc' },
    take: MAX_ROWS_PER_SWEEP,
  });

  let retried = 0;
  let escalated = 0;
  for (const audit of stuck) {
    const updated = await destroyTarget(audit.callId, audit.targetType);
    retried += 1;
    // Escalate every 5th failed attempt (5, 10, 15, ...) rather than
    // every single tick — a genuinely stuck row still gets re-alerted
    // periodically instead of just once and then going quiet.
    if (updated.status === 'FAILED' && updated.attempts > 0 && updated.attempts % 5 === 0) {
      const call = await prisma.call.findUnique({ where: { id: audit.callId }, select: { agencyId: true, filename: true } });
      if (call) {
        await notifyPlatformOwners(call.agencyId, {
          type: 'call_intelligence.destruction_failing',
          severity: 'CRITICAL',
          title: 'A call recording/transcript has repeatedly failed to destroy',
          body: `${call.filename} (${audit.targetType.toLowerCase()}) has failed destruction ${updated.attempts} times: ${updated.lastError || 'unknown error'}.`,
          relatedEntityType: 'Call',
          relatedEntityId: audit.callId,
        }).catch((err) => console.error('[privacyCleanupJob] escalation notification failed', err.message));
        escalated += 1;
      }
    }
  }
  return { retried, escalated };
}

async function runPrivacyCleanupSweep() {
  const orphanResult = await detectAndTrackOrphans();
  const deadlineResult = await enforceHardDestructionDeadlines();
  const retryResult = await retryPendingDestructions();
  return { ...orphanResult, ...deadlineResult, ...retryResult };
}

module.exports = {
  runPrivacyCleanupSweep,
  detectAndTrackOrphans,
  enforceHardDestructionDeadlines,
  retryPendingDestructions,
  PRIVACY_HOLD_MAX_HOURS,
  FAILED_CALL_MAX_RETENTION_HOURS,
};
