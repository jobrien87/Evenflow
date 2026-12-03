const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateTranscriptPrivacy } = require('./privacyValidation');

function mockFetchOnce(t, { text, usage = { input_tokens: 400, output_tokens: 150 } }) {
  t.mock.method(global, 'fetch', async () => ({
    ok: true,
    json: async () => ({ content: [{ type: 'text', text }], usage }),
  }));
}

test('returns available:false honestly when no AI provider is configured', async () => {
  const original = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    const result = await validateTranscriptPrivacy('producer: hi, this is [REDACTED-NAME] calling.');
    assert.equal(result.available, false);
  } finally {
    if (original) process.env.ANTHROPIC_API_KEY = original;
  }
});

test('reports clean:true with no findings when nothing identifying remains', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
  mockFetchOnce(t, { text: JSON.stringify({ clean: true, findings: [] }) });

  const result = await validateTranscriptPrivacy('producer: hi, this is [REDACTED-NAME] calling about your [REDACTED-POLICY-NUMBER].');
  assert.equal(result.available, true);
  assert.equal(result.clean, true);
  assert.deepEqual(result.findings, []);
});

test('reports clean:false with findings when PII remains', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
  mockFetchOnce(t, {
    text: JSON.stringify({ clean: false, findings: [{ category: 'NAME', excerpt: 'this is John Smith calling' }] }),
  });

  const result = await validateTranscriptPrivacy('producer: hi, this is John Smith calling.');
  assert.equal(result.available, true);
  assert.equal(result.clean, false);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].category, 'NAME');
});

test('fails closed on a self-contradictory response (clean:true but findings non-empty)', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
  mockFetchOnce(t, {
    text: JSON.stringify({ clean: true, findings: [{ category: 'MEDICAL', excerpt: 'I have diabetes' }] }),
  });

  const result = await validateTranscriptPrivacy('producer: customer mentioned they have diabetes.');
  assert.equal(result.available, true);
  assert.equal(result.clean, false, 'a non-empty findings list must never be trusted as clean regardless of the clean flag');
});

test('throws (never silently assumes clean) on non-JSON model output', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
  mockFetchOnce(t, { text: 'Looks fine to me!' });

  await assert.rejects(() => validateTranscriptPrivacy('producer: hi'), /not valid JSON/);
});

test('throws on a schema-invalid response', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
  mockFetchOnce(t, { text: JSON.stringify({ clean: true }) });

  await assert.rejects(() => validateTranscriptPrivacy('producer: hi'), /did not match expected schema/);
});

test('handles null/empty input without throwing', async () => {
  const result = await validateTranscriptPrivacy(null);
  assert.equal(result.available, false);
});
