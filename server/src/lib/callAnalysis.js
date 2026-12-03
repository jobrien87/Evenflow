const { z } = require('zod');
const { callEd, isConfigured } = require('./aiProvider');
const { redactTranscript, deepRedact } = require('./transcriptRedaction');

const SCORING_DIMENSIONS = [
  'Opening', 'Rapport', 'Discovery', 'Needs Analysis', 'Question Quality',
  'Product Positioning', 'Value Communication', 'Objection Handling',
  'Closing', 'Next-Step Clarity', 'Cross-Sell Awareness', 'Professionalism',
];

// A dimension this call genuinely never created an opportunity to
// demonstrate (NOT_APPLICABLE — e.g. Cross-Sell Awareness on a call that
// was purely a billing question) or that the transcript doesn't contain
// enough signal to fairly judge (INSUFFICIENT_EVIDENCE — a call cut off
// early) is excluded from every weighted average lib/callScoring.js
// computes, rather than unfairly penalizing (or inflating) a score the
// call never gave real evidence for. dimension_scores still always
// carries a number for schema simplicity, but callScoring.js only ever
// trusts it when this map says SCORED.
const DIMENSION_APPLICABILITY_VALUES = ['SCORED', 'NOT_APPLICABLE', 'INSUFFICIENT_EVIDENCE'];
const COACHING_MOMENT_TYPES = ['STRENGTH', 'MISSED_OPPORTUNITY', 'OBJECTION_HANDLING', 'WEAK_TRANSITION', 'GREAT_QUESTION'];

const analysisSchema = z.object({
  summary: z.string(),
  products_discussed: z.array(z.string()),
  objections: z.array(z.object({ objection: z.string(), handled_well: z.boolean(), note: z.string() })),
  buying_signals: z.array(z.string()),
  missed_opportunities: z.array(z.string()),
  cross_sell_opportunities: z.array(z.string()),
  follow_up_commitments: z.array(z.object({ commitment: z.string(), when: z.string().optional() })),
  next_steps: z.array(z.string()),
  strengths: z.array(z.string()),
  coaching_opportunities: z.array(z.string()),
  overall_score: z.number().int().min(0).max(100),
  dimension_scores: z.record(z.number().int().min(0).max(100)),
  // Optional for backward compatibility with any already-stored response
  // shape — absent entirely means "treat every dimension as SCORED",
  // same as before this existed.
  dimension_applicability: z.record(z.enum(DIMENSION_APPLICABILITY_VALUES)).optional(),
  // Only ever populated when real segment timestamps were available to
  // anchor a moment to (see buildTimestampedTranscript below) — an empty
  // array, never a fabricated timestamp, when they weren't.
  coaching_moments: z.array(z.object({
    timestamp_seconds: z.number().min(0),
    dimension: z.string(),
    type: z.enum(COACHING_MOMENT_TYPES),
    note: z.string(),
  })).optional(),
  review_recommended: z.boolean(),
  review_reason: z.string().optional(),
});

function formatTimestamp(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

// Redacts each segment's own text defensively (the same deterministic
// pass the full transcript already went through before being persisted —
// see jobs/callProcessing.js — applied again here for the same
// defense-in-depth reasoning the call below already uses on the full
// transcript) and lays the transcript out as one [MM:SS]-prefixed line
// per segment so the model can anchor a coaching moment to a real,
// recoverable timestamp instead of guessing one.
function buildTimestampedTranscript(segments) {
  return segments
    .map((seg) => `[${formatTimestamp(seg.start)}] ${redactTranscript(seg.text || '').trim()}`)
    .join('\n');
}

function buildAnalysisPrompt(hasSegments) {
  return `You are analyzing an insurance sales call transcript for EvenFlow's call coaching system.

Score the call on these exact dimensions (0-100 each): ${SCORING_DIMENSIONS.join(', ')}.

For EVERY dimension, also decide its applicability:
- "SCORED": the call gave you real evidence to judge it — score normally.
- "NOT_APPLICABLE": this call never created an opportunity to demonstrate this dimension at all (e.g. Cross-Sell Awareness on a call that was purely a billing question).
- "INSUFFICIENT_EVIDENCE": the transcript is too short, cut off, or otherwise doesn't contain enough signal to fairly judge this dimension.
When a dimension is NOT_APPLICABLE or INSUFFICIENT_EVIDENCE, you must still provide a number in dimension_scores (put a neutral 50) — it will not be used, so do not strain to invent a meaningful score for it.

${hasSegments
    ? 'The transcript below has each line prefixed with its real timestamp as [MM:SS] from the start of the call. When you identify a coaching moment (a clear strength, a missed opportunity, how an objection was handled, a weak transition, or a great question), record it in coaching_moments with the EXACT timestamp (in whole seconds from the start) of the line it occurred on — never a timestamp you are not directly reading off a line below.'
    : 'The transcript below has no timestamps. Return an empty coaching_moments array — never invent a timestamp you do not have.'}

Respond with ONLY a single JSON object, no markdown fences, no preamble, matching exactly this shape:
{
  "summary": string,
  "products_discussed": string[],
  "objections": [{ "objection": string, "handled_well": boolean, "note": string }],
  "buying_signals": string[],
  "missed_opportunities": string[],
  "cross_sell_opportunities": string[],
  "follow_up_commitments": [{ "commitment": string, "when": string }],
  "next_steps": string[],
  "strengths": string[],
  "coaching_opportunities": string[],
  "overall_score": number,
  "dimension_scores": { "Opening": number, "Rapport": number, "Discovery": number, "Needs Analysis": number, "Question Quality": number, "Product Positioning": number, "Value Communication": number, "Objection Handling": number, "Closing": number, "Next-Step Clarity": number, "Cross-Sell Awareness": number, "Professionalism": number },
  "dimension_applicability": { "Opening": "SCORED" | "NOT_APPLICABLE" | "INSUFFICIENT_EVIDENCE", "Rapport": ..., "Discovery": ..., "Needs Analysis": ..., "Question Quality": ..., "Product Positioning": ..., "Value Communication": ..., "Objection Handling": ..., "Closing": ..., "Next-Step Clarity": ..., "Cross-Sell Awareness": ..., "Professionalism": ... },
  "coaching_moments": [{ "timestamp_seconds": number, "dimension": string, "type": "STRENGTH" | "MISSED_OPPORTUNITY" | "OBJECTION_HANDLING" | "WEAK_TRANSITION" | "GREAT_QUESTION", "note": string }],
  "review_recommended": boolean,
  "review_reason": string
}

Do not invent compliance violations as definitive legal conclusions, only flag "review_recommended": true with a plain-language reason if something seems worth a human look. Base every field only on what is actually in the transcript below, do not invent details not present.`;
}

// segments: optional [{ start, end, text }] (Call.transcriptSegments) —
// when present, the model gets a timestamped transcript and can anchor
// real coaching_moments to it; when absent (a manually-entered
// transcript, or a transcription provider that doesn't return segments),
// analysis proceeds exactly as before, with an empty coaching_moments
// array rather than a guessed one.
async function analyzeTranscript(transcript, segments = null) {
  if (!isConfigured()) {
    return { available: false };
  }

  const hasSegments = Array.isArray(segments) && segments.length > 0;
  const systemPrompt = buildAnalysisPrompt(hasSegments);
  // Strip obvious PII (SSNs, card numbers, phone numbers, emails, DOB,
  // policy numbers, addresses) before this ever leaves our servers for
  // the Anthropic API — redundant with the pipeline's own redaction
  // before this is called, same defense-in-depth reasoning applied to
  // each segment's text in buildTimestampedTranscript above.
  const userMessage = hasSegments ? buildTimestampedTranscript(segments) : redactTranscript(transcript);
  const result = await callEd({ systemPrompt, userMessage, maxTokens: 2500 });
  if (!result.available) {
    return { available: false };
  }

  let parsed;
  try {
    const cleaned = result.text.replace(/```json|```/g, '').trim();
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new Error(`Analysis response was not valid JSON: ${err.message}`);
  }

  const validated = analysisSchema.safeParse(parsed);
  if (!validated.success) {
    throw new Error(`Analysis response did not match expected schema: ${JSON.stringify(validated.error.flatten())}`);
  }

  return {
    available: true,
    // Defense in depth: the model is only ever given a redacted transcript,
    // but nothing stops it from echoing a structured PII pattern back in
    // its own generated text (a summary, a quoted objection, a coaching
    // moment's note) — redact its output too before it's ever persisted.
    analysis: deepRedact(validated.data),
    model: result.model,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
  };
}

module.exports = { analyzeTranscript, SCORING_DIMENSIONS, analysisSchema, DIMENSION_APPLICABILITY_VALUES, COACHING_MOMENT_TYPES };
