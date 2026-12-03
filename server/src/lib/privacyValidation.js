// Independent, second-pass privacy validator — a SEPARATE Claude call
// from lib/contextualRedaction.js's redaction pass, deliberately: the
// same call that did the redacting judging its own work would not be
// independent verification, just asking it twice. This call's only job
// is to audit a transcript that has already been through both the
// deterministic (lib/transcriptRedaction.js) and, when available, the
// Claude contextual pass, and report whether anything identifying
// remains.
//
// Per spec, nothing moves on to coaching analysis unless this comes back
// clean — see jobs/callProcessing.js, which holds a dirty result in
// PRIVACY_HOLD rather than proceeding to analyzeTranscript.
const { z } = require('zod');
const { callEd, isConfigured } = require('./aiProvider');

const findingSchema = z.object({
  category: z.enum(['NAME', 'ADDRESS', 'DOB', 'POLICY_OR_ACCOUNT_NUMBER', 'MEDICAL', 'SSN', 'PHONE', 'EMAIL', 'CARD', 'OTHER']),
  excerpt: z.string(),
});

const validationSchema = z.object({
  clean: z.boolean(),
  findings: z.array(findingSchema),
});

function buildValidationPrompt() {
  return `You are a privacy compliance auditor reviewing an insurance sales call transcript that has already been through automated redaction. Your ONLY job is to check whether any personally identifying or sensitive information still remains — you are not redacting anything yourself, and you are not analyzing the sales call.

Look specifically for anything NOT already replaced with a bracketed placeholder like [REDACTED-...]: a person's full name, a street address, a date of birth, a policy/account/member number, medical or health information, a Social Security number, a phone number, an email address, or a payment card number.

Respond with ONLY a single JSON object, no markdown fences, no preamble, matching exactly this shape:
{
  "clean": boolean,
  "findings": [{ "category": "NAME" | "ADDRESS" | "DOB" | "POLICY_OR_ACCOUNT_NUMBER" | "MEDICAL" | "SSN" | "PHONE" | "EMAIL" | "CARD" | "OTHER", "excerpt": string }]
}

"clean" should be true only if findings is empty. Each excerpt must be a short (under 15 words) snippet of the actual remaining text that concerned you, never a paraphrase. If truly nothing remains, return {"clean": true, "findings": []}.`;
}

async function validateTranscriptPrivacy(transcript) {
  if (!transcript) return { available: false };
  if (!isConfigured()) {
    return { available: false };
  }

  const result = await callEd({ systemPrompt: buildValidationPrompt(), userMessage: transcript, maxTokens: 1500 });
  if (!result.available) {
    return { available: false };
  }

  let parsed;
  try {
    const cleaned = result.text.replace(/```json|```/g, '').trim();
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new Error(`Privacy validation response was not valid JSON: ${err.message}`);
  }

  const validated = validationSchema.safeParse(parsed);
  if (!validated.success) {
    throw new Error(`Privacy validation response did not match expected schema: ${JSON.stringify(validated.error.flatten())}`);
  }

  return {
    available: true,
    // Fail closed on a self-contradictory response (clean: true but a
    // non-empty findings list) — never trust the boolean alone.
    clean: validated.data.clean && validated.data.findings.length === 0,
    findings: validated.data.findings,
    model: result.model,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
  };
}

module.exports = { validateTranscriptPrivacy };
