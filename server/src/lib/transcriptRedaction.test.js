const { test } = require('node:test');
const assert = require('node:assert/strict');
const { redactTranscript, deepRedact } = require('./transcriptRedaction');

test('redacts an SSN', () => {
  const out = redactTranscript('My SSN is 123-45-6789 for verification.');
  assert.equal(out, 'My SSN is [REDACTED-SSN] for verification.');
});

test('redacts phone numbers in several common formats', () => {
  assert.ok(redactTranscript('Call (555) 123-4567 anytime.').includes('[REDACTED-PHONE]'));
  assert.ok(redactTranscript('Call 555-123-4567 anytime.').includes('[REDACTED-PHONE]'));
  assert.ok(redactTranscript('Call 555.123.4567 anytime.').includes('[REDACTED-PHONE]'));
  assert.ok(redactTranscript('Call +1 555 123 4567 anytime.').includes('[REDACTED-PHONE]'));
});

test('redacts an email address', () => {
  const out = redactTranscript('Reach me at jane.doe+test@example.co.uk please.');
  assert.ok(out.includes('[REDACTED-EMAIL]'));
  assert.ok(!out.includes('jane.doe'));
});

test('redacts a 16-digit card number whether grouped or bare', () => {
  assert.equal(redactTranscript('Card: 4111 1111 1111 1111').includes('[REDACTED-CARD]'), true);
  assert.equal(redactTranscript('Card: 4111-1111-1111-1111').includes('[REDACTED-CARD]'), true);
  assert.equal(redactTranscript('Card: 4111111111111111').includes('[REDACTED-CARD]'), true);
});

test('a short policy-number-like sequence (under 13 digits) is never mistaken for a card, but is redacted as a policy number', () => {
  const out = redactTranscript('Policy number is POL-2024-00193847.');
  assert.ok(!out.includes('[REDACTED-CARD]'));
  assert.ok(out.includes('[REDACTED-POLICY-NUMBER]'));
  assert.ok(!out.includes('00193847'));
});

test('redacts a policy/account/member number next to its keyword, but leaves the keyword itself and surrounding text intact', () => {
  assert.equal(redactTranscript('Your account number is AC998877 on file.'), 'Your account number is [REDACTED-POLICY-NUMBER] on file.');
  assert.equal(redactTranscript('The policy number is required before I can proceed.'), 'The policy number is required before I can proceed.');
});

test('redacts a date of birth near a birth-related keyword, in numeric or written-month form, without disturbing nearby text', () => {
  assert.equal(redactTranscript('My date of birth is 04/12/1985, for the record.'), 'My date of birth is [REDACTED-DOB], for the record.');
  assert.equal(redactTranscript('I was born on March 3rd, 1990 in Ohio.'), 'I was born on [REDACTED-DOB] in Ohio.');
});

test('does not redact an ordinary date with no birth-related keyword nearby', () => {
  const out = redactTranscript('The policy is effective 04/12/2025 and renews every year.');
  assert.ok(!out.includes('[REDACTED-DOB]'));
  assert.ok(out.includes('04/12/2025'));
});

test('redacts a street address but leaves a bare apartment/unit number untouched', () => {
  const out = redactTranscript('I live at 123 Maple Street, apartment 4B.');
  assert.ok(out.includes('[REDACTED-ADDRESS]'));
  assert.ok(out.includes('apartment 4B'));
});

test('does not redact ordinary dollar amounts or short numbers', () => {
  const out = redactTranscript('The premium is $1,234.56 per year, effective in 30 days.');
  assert.equal(out, 'The premium is $1,234.56 per year, effective in 30 days.');
});

test('leaves ordinary conversational text completely unchanged', () => {
  const text = 'Hi, thanks for calling. Let me check on your auto policy renewal.';
  assert.equal(redactTranscript(text), text);
});

test('handles null/empty input without throwing', () => {
  assert.equal(redactTranscript(null), null);
  assert.equal(redactTranscript(''), '');
});

test('redacts multiple distinct PII types in the same transcript', () => {
  const out = redactTranscript('SSN 123-45-6789, phone 555-123-4567, email a@b.com, card 4111222233334444.');
  assert.ok(out.includes('[REDACTED-SSN]'));
  assert.ok(out.includes('[REDACTED-PHONE]'));
  assert.ok(out.includes('[REDACTED-EMAIL]'));
  assert.ok(out.includes('[REDACTED-CARD]'));
});

test('deepRedact strips PII from every string leaf of a nested object/array', () => {
  const input = {
    summary: 'Customer SSN is 123-45-6789.',
    objections: [{ objection: 'Price too high', note: 'Call back at 555-123-4567.' }],
    strengths: ['Great rapport', 'Confirmed email jane@example.com'],
    overall_score: 82,
    review_recommended: false,
    nested: { deeper: ['card 4111111111111111', { still: 'deeper still, no PII here' }] },
  };
  const out = deepRedact(input);
  assert.ok(out.summary.includes('[REDACTED-SSN]'));
  assert.ok(out.objections[0].note.includes('[REDACTED-PHONE]'));
  assert.ok(out.strengths[1].includes('[REDACTED-EMAIL]'));
  assert.ok(out.nested.deeper[0].includes('[REDACTED-CARD]'));
  assert.equal(out.nested.deeper[1].still, 'deeper still, no PII here');
  // Non-string leaves pass through completely unchanged.
  assert.equal(out.overall_score, 82);
  assert.equal(out.review_recommended, false);
  assert.equal(out.objections[0].objection, 'Price too high');
});

test('deepRedact handles null/primitive input without throwing', () => {
  assert.equal(deepRedact(null), null);
  assert.equal(deepRedact(42), 42);
  assert.equal(deepRedact(true), true);
  assert.deepEqual(deepRedact([]), []);
  assert.deepEqual(deepRedact({}), {});
});
