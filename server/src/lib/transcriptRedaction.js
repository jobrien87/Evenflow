// Strips obvious, reliably-regex-detectable PII from a call transcript
// before it's sent to a third-party LLM for analysis (lib/callAnalysis.js).
// This is the code-only alternative to a paid Anthropic zero-data-retention
// enterprise agreement (SOC 2 Tier 1 compliance item). It intentionally
// does not attempt to redact every possible PII token — a customer's name
// spoken in free-flowing conversation isn't reliably detectable by regex
// without risking mangling the legitimate coaching content the analysis
// depends on — only the small set of structured patterns a regex can
// match with very low false-positive risk: SSNs, card-like numbers, phone
// numbers, and email addresses.

const SSN_RE = /\b\d{3}[-.\s]\d{2}[-.\s]\d{4}\b/g;
const PHONE_RE = /\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g;
const EMAIL_RE = /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g;
// Broad candidate match for a card-like run of digits (optionally grouped
// by single spaces/dashes) — filtered below to the real 13-19 digit
// length a card number actually has, so a shorter run (a policy number, a
// phone extension) is left untouched.
const CARD_CANDIDATE_RE = /\b\d[\d\- ]{11,22}\d\b/g;

function redactCardNumbers(text) {
  return text.replace(CARD_CANDIDATE_RE, (match) => {
    const digitsOnly = match.replace(/[^\d]/g, '');
    return digitsOnly.length >= 13 && digitsOnly.length <= 19 ? '[REDACTED-CARD]' : match;
  });
}

// ---------------------------------------------------------------------
// Phase 3 additions — deeper deterministic patterns (spec: "names,
// addresses, DOB, policy numbers, medical info"). A full name and medical
// info are both free text with no reliable structural signature a regex
// can match without a high false-positive rate — a capitalized two-word
// phrase could be a name or a product name; a sentence about a health
// condition has no fixed shape at all — so those two stay the job of
// lib/contextualRedaction.js's Claude-assisted pass. These three additions
// stay in the same "very low false-positive risk" lane as the SSN/card/
// phone/email patterns above: a recognizable structure (a street-suffix
// address, a date immediately next to a birth-related word, an identifier
// immediately next to a policy/account/member keyword), never a guess at
// bare free text.

const ADDRESS_RE = /\b\d{1,6}\s+(?:[A-Za-z0-9.'-]+\s){1,4}(?:Street|St|Avenue|Ave|Road|Rd|Drive|Dr|Lane|Ln|Boulevard|Blvd|Court|Ct|Way|Circle|Cir|Place|Pl|Terrace|Ter|Parkway|Pkwy|Highway|Hwy)\.?\b/gi;

function redactAddresses(text) {
  return text.replace(ADDRESS_RE, '[REDACTED-ADDRESS]');
}

// A birth-related keyword with a date-shaped token somewhere within a
// ~50-character window on either side — narrow enough that an unrelated
// date (a policy effective date, a call timestamp read aloud elsewhere in
// the transcript) stays untouched.
const BIRTH_KEYWORD_RE = /\b(?:date of birth|birth ?date|d\.?o\.?b\.?|born on|born)\b/gi;
const DATE_TOKEN_RE = /\b(?:\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4})\b/gi;
const DOB_WINDOW_CHARS = 50;

function mergeSpans(spans) {
  const sorted = [...spans].sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push([...span]);
  }
  return merged;
}

function redactDatesOfBirth(text) {
  const birthMatches = [...text.matchAll(BIRTH_KEYWORD_RE)];
  if (birthMatches.length === 0) return text;

  const spans = [];
  for (const bm of birthMatches) {
    const windowStart = Math.max(0, bm.index - DOB_WINDOW_CHARS);
    const windowEnd = Math.min(text.length, bm.index + bm[0].length + DOB_WINDOW_CHARS);
    const windowText = text.slice(windowStart, windowEnd);
    for (const dm of windowText.matchAll(DATE_TOKEN_RE)) {
      spans.push([windowStart + dm.index, windowStart + dm.index + dm[0].length]);
    }
  }
  if (spans.length === 0) return text;

  let out = text;
  // Right-to-left so earlier offsets stay valid as later spans splice in.
  for (const [start, end] of mergeSpans(spans).sort((a, b) => b[0] - a[0])) {
    out = out.slice(0, start) + '[REDACTED-DOB]' + out.slice(end);
  }
  return out;
}

// An identifier right next to a policy/account/member keyword. Requires
// the captured token to contain a digit — a real policy/account/member
// identifier always has one; an ordinary following word ("is", "number",
// "required") never does — so a sentence like "the policy number is
// required" is left alone instead of eating "required".
const POLICY_NUMBER_RE = /\b(policy|account|member)\s*(number|#|id|no\.?)\b([^.\n]{0,20}?)([A-Za-z0-9][A-Za-z0-9-]{3,20})\b/gi;

function redactPolicyNumbers(text) {
  return text.replace(POLICY_NUMBER_RE, (full, kind, label, filler, id) => {
    if (!/\d/.test(id)) return full;
    return `${kind} ${label}${filler}[REDACTED-POLICY-NUMBER]`;
  });
}

function redactTranscript(transcript) {
  if (!transcript) return transcript;
  let out = transcript;
  out = out.replace(SSN_RE, '[REDACTED-SSN]');
  out = redactCardNumbers(out);
  out = out.replace(PHONE_RE, '[REDACTED-PHONE]');
  out = out.replace(EMAIL_RE, '[REDACTED-EMAIL]');
  out = redactDatesOfBirth(out);
  out = redactPolicyNumbers(out);
  out = redactAddresses(out);
  return out;
}

// Recursively applies redactTranscript to every string leaf in an object/
// array — defense in depth against a downstream LLM echoing a piece of
// structured PII (an SSN, phone, email, card number) back verbatim inside
// its own generated output (a summary, a quoted objection, a coaching
// note). Non-string leaves (booleans, numbers, null) pass through
// unchanged.
function deepRedact(value) {
  if (typeof value === 'string') return redactTranscript(value);
  if (Array.isArray(value)) return value.map(deepRedact);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, v] of Object.entries(value)) out[key] = deepRedact(v);
    return out;
  }
  return value;
}

module.exports = { redactTranscript, deepRedact };
