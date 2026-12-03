// In-process background job runner for call processing.
//
// This is intentionally lightweight: setImmediate() rather than a real queue
// (BullMQ/Redis). That's an honest tradeoff for early scale per spec's cost
// guidance ("avoid unnecessary paid infrastructure") — it means a server
// restart mid-processing loses in-flight jobs (they stay at whatever status
// they were in, and are retryable), and processing doesn't survive across
// multiple server instances. Before real volume, this should be replaced
// with a durable queue; that swap doesn't change the pipeline steps below.
//
// Phase 3 privacy hardening added two things to this pipeline:
//  1. A Claude-assisted contextual redaction pass (lib/contextualRedaction.js)
//     layered on top of the always-applied deterministic regex pass
//     (lib/transcriptRedaction.js) — catches full names and medical info
//     the regex layer structurally cannot.
//  2. An INDEPENDENT second-pass privacy validator
//     (lib/privacyValidation.js) that must come back clean before a
//     transcript is ever allowed into analyzeTranscript(). A dirty result
//     holds the call in PRIVACY_HOLD rather than proceeding — it never
//     reaches coaching analysis. A validator that can't even run (no AI
//     provider configured) fails the call closed, not open.
// It also replaced the old best-effort inline "delete the recording, null
// the transcript, log on failure" step with destroyCallData(), which
// tracks and VERIFIES each destruction target via DataDestructionAudit —
// a failed or unverified attempt stays retryable (lib/privacyCleanupJob.js
// retries it) instead of silently leaving a stray file/transcript behind
// with only a console.error as a trace.
//
// Phase 6 threads the transcription provider's real segment timestamps
// (when it returns any) through to analyzeTranscript() so it can anchor
// coaching_moments to a real moment in the call — Call.transcriptSegments
// is destroyed at the exact same time as transcript (lib/dataDestruction.js),
// never retained a moment longer.

const { prisma } = require('../lib/db');
const { read } = require('../lib/storage');
const { transcribe } = require('../lib/transcriptionProvider');
const { analyzeTranscript } = require('../lib/callAnalysis');
const { redactTranscript } = require('../lib/transcriptRedaction');
const { redactTranscriptContextual } = require('../lib/contextualRedaction');
const { validateTranscriptPrivacy } = require('../lib/privacyValidation');
const { destroyCallData, destroyTarget, forceDestroyPrivacyHold } = require('../lib/dataDestruction');
const { estimateCostMicros } = require('../lib/aiCost');
const { notifyUser, notifyPlatformOwners } = require('../lib/notifications');
const { computeProducerScore, computeAgencyScore } = require('../lib/flowScore');
const { autoAssignDrillForProducer } = require('../lib/autoDrillAssignment');

async function setStatus(callId, status, extra = {}) {
  return prisma.call.update({ where: { id: callId }, data: { status, ...extra } });
}

// Compare-and-swap status transition: only writes if the row is still in
// one of `fromStatuses`, and reports whether it actually won the race.
// The automatic pipeline (enqueueCallProcessing) and a manually-entered
// transcript (enqueueAnalysis) are two independent, concurrently-fired
// background jobs that can both be in flight for the same call — without
// this guard, a slower automatic-pipeline step (e.g. "no transcription
// provider configured") can land its unconditional FAILED write after a
// faster manual-entry path has already completed scoring, silently
// regressing a COMPLETE call back to FAILED.
async function setStatusIfCurrently(callId, fromStatuses, status, extra = {}) {
  const result = await prisma.call.updateMany({ where: { id: callId, status: { in: fromStatuses } }, data: { status, ...extra } });
  return result.count > 0;
}

// Shared by the automatic pipeline (after a real transcription result) and
// the manual-transcript route (after a human pastes one in) — one real
// analysis step, never two divergent implementations of it. Guarded so
// that if both paths ever race to analyze the same call, only the one
// that wins the TRANSCRIBED -> ANALYZING transition actually runs it.
async function runAnalysis(callId) {
  const claimed = await setStatusIfCurrently(callId, ['TRANSCRIBED'], 'ANALYZING');
  if (!claimed) return;

  const call = await prisma.call.findUnique({ where: { id: callId } });
  if (!call) return;

  // Independent second-pass privacy validation — a transcript never
  // reaches analyzeTranscript() without first coming back clean from a
  // SEPARATE Claude call than whatever redacted it. This is the hard gate
  // the spec requires; there is no bypass.
  let validation;
  try {
    validation = await validateTranscriptPrivacy(call.transcript);
  } catch (err) {
    await setStatus(callId, 'FAILED', {
      failureReason: `Privacy validation failed: ${err.message}. The transcript is preserved and this can be retried.`,
    });
    return;
  }

  if (!validation.available) {
    // The validator itself couldn't run (no AI provider configured) —
    // fail CLOSED, never open. A call can sit here retryably forever
    // rather than ever reach analysis unvalidated.
    await setStatus(callId, 'FAILED', {
      failureReason: 'Privacy validation service is not configured. The transcript is preserved and this can be retried once a provider is connected.',
    });
    return;
  }

  if (!validation.clean) {
    await setStatus(callId, 'PRIVACY_HOLD', {
      privacyValidatedAt: new Date(),
      privacyValidationFindings: validation.findings,
    });
    await notifyPlatformOwners(call.agencyId, {
      type: 'call_intelligence.privacy_hold',
      severity: 'CRITICAL',
      title: 'A call was held for a privacy review',
      body: `${call.filename} did not pass independent privacy validation (${validation.findings.length} finding${validation.findings.length === 1 ? '' : 's'}) and will not reach coaching analysis.`,
      relatedEntityType: 'Call',
      relatedEntityId: callId,
    }).catch((err) => console.error('[notifications] call_intelligence.privacy_hold failed', err.message));
    return;
  }

  await prisma.call.update({ where: { id: callId }, data: { privacyValidatedAt: new Date(), privacyValidationFindings: [] } });

  let analysisResult;
  try {
    analysisResult = await analyzeTranscript(call.transcript, call.transcriptSegments);
  } catch (err) {
    await setStatus(callId, 'FAILED', {
      failureReason: `Call analysis failed: ${err.message}. The transcript is preserved and this can be retried.`,
    });
    return;
  }

  if (!analysisResult.available) {
    await setStatus(callId, 'FAILED', {
      failureReason: 'AI analysis service is not configured. The transcript is preserved and this can be retried once a provider is connected.',
    });
    return;
  }

  const a = analysisResult.analysis;
  await prisma.callAnalysis.create({
    data: {
      callId,
      summary: a.summary,
      productsDiscussed: a.products_discussed,
      objections: a.objections,
      buyingSignals: a.buying_signals,
      missedOpportunities: a.missed_opportunities,
      crossSellOpportunities: a.cross_sell_opportunities,
      followUpCommitments: a.follow_up_commitments,
      nextSteps: a.next_steps,
      strengths: a.strengths,
      coachingOpportunities: a.coaching_opportunities,
      overallScore: a.overall_score,
      dimensionScores: a.dimension_scores,
      dimensionApplicability: a.dimension_applicability || null,
      coachingMoments: a.coaching_moments || [],
      reviewRecommended: a.review_recommended,
      reviewReason: a.review_reason || null,
      aiModel: analysisResult.model,
    },
  });

  const estimatedCostMicros = estimateCostMicros(analysisResult.model, analysisResult.inputTokens, analysisResult.outputTokens);
  await prisma.aiUsageLog.create({
    data: {
      feature: 'call_analysis',
      agencyId: call.agencyId,
      userId: call.uploadedById,
      model: analysisResult.model,
      inputTokens: analysisResult.inputTokens,
      outputTokens: analysisResult.outputTokens,
      estimatedCostMicros,
    },
  });

  // Scoring is done — the CallAnalysis row above is the permanent record
  // from here on. Destroy the recording and the transcript, tracked and
  // VERIFIED via destroyCallData() rather than a best-effort inline
  // delete; a destruction that fails or can't be verified stays
  // retryable (lib/privacyCleanupJob.js) instead of silently leaving a
  // stray file or transcript behind. This never blocks the call from
  // reaching COMPLETE — an unverified destruction is a tracked follow-up
  // for the cleanup job, not a reason to leave scoring stuck.
  await destroyCallData(callId).catch((err) => console.error(`[callProcessing] destroyCallData failed for call ${callId}`, err.message));

  await prisma.call.update({ where: { id: callId }, data: { status: 'COMPLETE' } });

  // A new scored call is exactly the kind of real state change that
  // should move a Flow Score — recompute now rather than on every
  // dashboard view (per spec: no synchronous recompute-on-every-click).
  Promise.all([
    computeProducerScore(call.uploadedById),
    computeAgencyScore(call.agencyId),
  ]).catch((err) => console.error('[flowScore] recompute after call analysis failed', err.message));

  // Same non-blocking, fire-and-forget treatment — a newly analyzed call
  // is exactly when a producer's real weakest coaching category might
  // newly cross the threshold, so check and auto-assign now rather than
  // waiting for a human to notice.
  autoAssignDrillForProducer(call.uploadedById, call.agencyId)
    .catch((err) => console.error('[autoDrillAssignment] failed after call analysis', err.message));

  await notifyUser({
    userId: call.uploadedById,
    agencyId: call.agencyId,
    type: 'call.analysis_complete',
    severity: 'INFO',
    title: 'Call analysis ready',
    body: `${call.filename} — score ${a.overall_score}/100`,
    relatedEntityType: 'Call',
    relatedEntityId: callId,
  }).catch((err) => console.error('[notifications] call.analysis_complete failed', err.message));
}

async function processCall(callId) {
  try {
    // Each transition only proceeds if the call is still where this
    // pipeline left it — if a manually-entered transcript has already
    // moved it on (see enqueueAnalysis), these become no-ops rather than
    // clobbering whatever that faster path already wrote.
    if (!(await setStatusIfCurrently(callId, ['UPLOADED'], 'QUEUED'))) return;
    if (!(await setStatusIfCurrently(callId, ['QUEUED'], 'TRANSCRIBING'))) return;

    const call = await prisma.call.findUnique({ where: { id: callId } });
    if (!call) return;

    const audioBuffer = await read(call.storageKey);
    const transcriptionResult = await transcribe(audioBuffer, call.mimeType);

    if (!transcriptionResult.available) {
      await setStatusIfCurrently(callId, ['TRANSCRIBING'], 'FAILED', {
        failureReason: 'Transcription service is not configured. The recording is safely stored and can be retried once a provider is connected, or a transcript can be entered manually.',
      });
      return;
    }

    // Redact the moment a transcript is captured — a raw, unredacted
    // transcript is never written to the database, not even transiently.
    // Layer 1: deterministic regex (SSN/card/phone/email/DOB/policy
    // number/address — lib/transcriptRedaction.js), always applied.
    // Layer 2: Claude-assisted contextual pass (names/medical info —
    // lib/contextualRedaction.js), applied on top when an AI provider is
    // configured; honestly skipped (not faked) when it isn't.
    const deterministicallyRedacted = redactTranscript(transcriptionResult.transcript);
    const contextual = await redactTranscriptContextual(deterministicallyRedacted);

    // Segments (Phase 6: timestamp-anchored coaching moments) only exist
    // when the provider actually returned them (whisper-1's verbose_json;
    // null otherwise — never fabricated). Each segment's own text gets at
    // least the same deterministic regex pass the full transcript does —
    // this is supplementary structured data, not a second independently-
    // validated copy, so it doesn't go through the contextual pass or the
    // privacy validator on its own; analyzeTranscript() redacts it again
    // defensively right before use anyway.
    const transcriptSegments = Array.isArray(transcriptionResult.segments)
      ? transcriptionResult.segments.map((seg) => ({ start: seg.start, end: seg.end, text: redactTranscript(seg.text || '') }))
      : null;

    if (!(await setStatusIfCurrently(callId, ['TRANSCRIBING'], 'TRANSCRIBED', {
      transcript: contextual.transcript,
      transcriptProvider: transcriptionResult.provider,
      contextualRedactionApplied: contextual.available,
      transcriptSegments,
    }))) return;

    await runAnalysis(callId);
  } catch (err) {
    console.error(`[callProcessing] unexpected failure for call ${callId}`, err);
    await setStatusIfCurrently(callId, ['QUEUED', 'TRANSCRIBING'], 'FAILED', {
      failureReason: 'An unexpected error occurred while processing this call. It can be retried.',
    }).catch(() => {});
  }
}

function enqueueCallProcessing(callId) {
  setImmediate(() => {
    processCall(callId).catch((err) => console.error('[callProcessing] fatal', err));
  });
}

function enqueueAnalysis(callId) {
  setImmediate(() => {
    runAnalysis(callId).catch((err) => console.error('[callProcessing] analysis fatal', err));
  });
}

module.exports = {
  enqueueCallProcessing,
  enqueueAnalysis,
  processCall,
  runAnalysis,
  setStatusIfCurrently,
  destroyCallData,
  destroyTarget,
  forceDestroyPrivacyHold,
};
