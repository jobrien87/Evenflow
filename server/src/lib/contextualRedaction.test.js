const { test } = require('node:test');
const assert = require('node:assert/strict');
const { redactTranscriptContextual } = require('./contextualRedaction');

function mockFetchOnce(t, { text, usage = { input_tokens: 400, output_tokens: 350 } }) {
  t.mock.method(global, 'fetch', async () => ({
    ok: true,
    json: async () => ({ content: [{ type: 'text', text }], usage }),
  }));
}

test('returns available:false honestly when no AI provider is configured — never pretends a pass ran', async () => {
  const original = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    const result = await redactTranscriptContextual('producer: hi, this is John Smith calling about your policy.');
    assert.equal(result.available, false);
    // The original (deterministic-only) transcript is returned unchanged,
    // never dropped.
    assert.equal(result.transcript, 'producer: hi, this is John Smith calling about your policy.');
  } finally {
    if (original) process.env.ANTHROPIC_API_KEY = original;
  }
});

test('returns the model-redacted transcript when available', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
  const input = 'producer: hi, this is John Smith calling about your policy. customer: ok, I have diabetes so I need good coverage.';
  const redacted = 'producer: hi, this is [REDACTED-NAME] calling about your policy. customer: ok, I have [REDACTED-MEDICAL] so I need good coverage.';
  mockFetchOnce(t, { text: redacted });

  const result = await redactTranscriptContextual(input);
  assert.equal(result.available, true);
  assert.equal(result.transcript, redacted);
  assert.equal(result.inputTokens, 400);
  assert.equal(result.outputTokens, 350);
});

test('falls back honestly when the model response is implausibly short (a refusal/summary, not a real redaction)', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
  const input = 'producer: '.repeat(100) + 'this is a long transcript that should not be summarized away.';
  mockFetchOnce(t, { text: 'Sorry, I cannot help with that.' });

  const result = await redactTranscriptContextual(input);
  assert.equal(result.available, false);
  assert.equal(result.transcript, input);
});

test('handles null/empty input without throwing', async () => {
  const result = await redactTranscriptContextual(null);
  assert.equal(result.available, false);
});
