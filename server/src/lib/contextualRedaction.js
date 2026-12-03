// Claude-assisted contextual redaction pass — catches what the
// deterministic layer (lib/transcriptRedaction.js) structurally cannot:
// full names and medical information, both free text with no reliable
// regex signature a pattern match can catch without a high
// false-positive rate. Always runs AFTER the deterministic pass, never
// instead of it — defense in depth, so a structured pattern the model
// happens to miss (or mangle) is still caught underneath.
//
// Honest-failure, same contract as every other AI integration in this
// app (lib/aiProvider.js's isConfigured()): if no provider is configured,
// or the model's response looks wrong, this returns { available: false }
// and the caller must NOT pretend a contextual pass ran — see
// jobs/callProcessing.js, which only sets Call.contextualRedactionApplied
// when this comes back available, and the independent privacy validator
// (lib/privacyValidation.js) factors that into how much it can trust a
// "clean" result.
const { callEd, isConfigured } = require('./aiProvider');

function buildRedactionPrompt() {
  return `You are a privacy redaction tool for insurance sales call transcripts. The transcript below has already had structured PII redacted by an earlier automated pass (SSNs, card numbers, phone numbers, emails, dates of birth, policy/account numbers, street addresses, each already replaced with a [REDACTED-...] placeholder) — do not look for those again.

Your only job is to find and redact two remaining categories that automated pattern matching cannot reliably catch:
1. Full names of any person mentioned (the customer, the agent, a spouse, a beneficiary, anyone) — replace each occurrence with [REDACTED-NAME].
2. Medical information — any mention of a health condition, diagnosis, medication, disability, or treatment — replace the specific medical detail with [REDACTED-MEDICAL].

Rules:
- Return the ENTIRE transcript back, verbatim, with ONLY those two categories replaced.
- Do not summarize, shorten, paraphrase, or add commentary. Every sentence that contains no name or medical detail must come back completely unchanged, character for character.
- If you are unsure whether something is a person's name, prefer redacting it.
- Respond with ONLY the transcript text. No preamble, no markdown fences, no explanation.`;
}

async function redactTranscriptContextual(transcript) {
  if (!transcript) return { available: false, transcript };
  if (!isConfigured()) {
    return { available: false, transcript };
  }

  const result = await callEd({
    systemPrompt: buildRedactionPrompt(),
    userMessage: transcript,
    maxTokens: Math.max(1000, Math.ceil(transcript.length / 3)),
  });

  if (!result.available) {
    return { available: false, transcript };
  }

  const cleaned = result.text.trim();
  // A blank or drastically truncated response is a sign something went
  // wrong (a refusal, a truncation, a model that summarized instead of
  // returning the full text) — never silently swap in something far
  // shorter than the original and call it "redacted." Fail back to the
  // deterministic-only transcript honestly instead.
  if (!cleaned || cleaned.length < transcript.length * 0.5) {
    return { available: false, transcript, reason: 'Contextual redaction response was empty or implausibly short.' };
  }

  return {
    available: true,
    transcript: cleaned,
    model: result.model,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
  };
}

module.exports = { redactTranscriptContextual };
