// Verified, retry-safe destruction of a call's recording and transcript —
// the permanent, no-exception "burn" step every Call Intelligence capture
// must eventually go through. Tracked via one DataDestructionAudit row per
// (callId, targetType), so a failed or unverified attempt stays visible
// and retryable (lib/privacyCleanupJob.js's periodic sweep retries it)
// instead of only ever leaving a console.error as a trace. Used by
// jobs/callProcessing.js's runAnalysis() right after a successful
// CallAnalysis is created, by the cleanup job's retries and hard
// destruction deadlines, and by a Platform Owner's manual force-destroy
// action (routes/privacyAdmin.js).
const { prisma } = require('./db');
const { remove, exists } = require('./storage');

// Destroys exactly one target (the raw recording or the transcript text)
// for a call. Idempotent: a target already VERIFIED is left alone; any
// other state re-attempts the destruction and re-verifies, so this is
// safe to call repeatedly without risk of double-destroying something or
// losing track of a failure.
async function destroyTarget(callId, targetType) {
  const audit = await prisma.dataDestructionAudit.upsert({
    where: { callId_targetType: { callId, targetType } },
    create: { callId, targetType },
    update: {},
  });
  if (audit.status === 'VERIFIED') return audit;

  const call = await prisma.call.findUnique({ where: { id: callId } });
  if (!call) return audit;

  let verified = false;
  let lastError = null;
  try {
    if (targetType === 'RECORDING') {
      if (call.storageKey) {
        await remove(call.storageKey);
        verified = !(await exists(call.storageKey));
      } else {
        verified = true; // nothing to destroy — already gone
      }
    } else {
      // transcriptSegments is destroyed in lockstep with transcript —
      // same privacy guarantee, same timing, no separate retention
      // window for the timestamped copy.
      if (call.transcript !== null || call.transcriptSegments !== null) {
        await prisma.call.update({ where: { id: callId }, data: { transcript: null, transcriptSegments: null } });
      }
      const after = await prisma.call.findUnique({ where: { id: callId }, select: { transcript: true, transcriptSegments: true } });
      verified = after ? after.transcript === null && after.transcriptSegments === null : true;
    }
  } catch (err) {
    lastError = err.message;
  }

  const updated = await prisma.dataDestructionAudit.update({
    where: { id: audit.id },
    data: {
      attempts: { increment: 1 },
      attemptedAt: new Date(),
      status: verified ? 'VERIFIED' : 'FAILED',
      verifiedAt: verified ? new Date() : null,
      lastError: verified ? null : (lastError || 'Verification check failed after the deletion attempt.'),
    },
  });

  if (verified) {
    if (targetType === 'RECORDING') {
      await prisma.call.update({ where: { id: callId }, data: { storageKey: null, recordingDeletedAt: new Date() } });
    } else {
      await prisma.call.update({ where: { id: callId }, data: { transcriptDiscardedAt: new Date() } });
    }
  }

  return updated;
}

async function destroyCallData(callId) {
  const [recording, transcript] = await Promise.all([
    destroyTarget(callId, 'RECORDING'),
    destroyTarget(callId, 'TRANSCRIPT'),
  ]);
  return { recording, transcript };
}

// The only way out of PRIVACY_HOLD in this build: destroy both targets
// and move the call to FAILED (it can never reach COMPLETE from here — a
// call that failed independent privacy validation never gets a second
// chance to reach coaching analysis in this phase; re-running redaction
// and re-validating a held call is a deliberately deferred follow-up, not
// a silent gap — see lib/privacyCleanupJob.js's header comment). Used by
// both the cleanup job's hard destruction deadline and a Platform Owner's
// manual force-destroy action. A no-op status-wise if the call has
// already moved on from PRIVACY_HOLD (destruction still runs regardless,
// so a retry here is always safe) — the same compare-and-swap pattern
// jobs/callProcessing.js's setStatusIfCurrently uses, inlined here rather
// than imported to avoid a circular require between this file and that
// one.
async function forceDestroyPrivacyHold(callId, failureReason) {
  const result = await destroyCallData(callId);
  await prisma.call.updateMany({ where: { id: callId, status: 'PRIVACY_HOLD' }, data: { status: 'FAILED', failureReason } });
  return result;
}

module.exports = { destroyTarget, destroyCallData, forceDestroyPrivacyHold };
