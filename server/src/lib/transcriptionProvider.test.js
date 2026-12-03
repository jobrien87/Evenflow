const { test } = require('node:test');
const assert = require('node:assert/strict');
const { transcribe, isConfigured } = require('./transcriptionProvider');

function mockFetchOnce(t, { ok = true, json, status = 200, text = '' }) {
  t.mock.method(global, 'fetch', async () => ({
    ok,
    status,
    json: async () => json,
    text: async () => text,
  }));
}

test('isConfigured reflects OPENAI_API_KEY honestly', () => {
  const original = process.env.OPENAI_API_KEY;
  try {
    delete process.env.OPENAI_API_KEY;
    assert.equal(isConfigured(), false);
    process.env.OPENAI_API_KEY = 'sk-test-not-real';
    assert.equal(isConfigured(), true);
  } finally {
    if (original) process.env.OPENAI_API_KEY = original;
    else delete process.env.OPENAI_API_KEY;
  }
});

test('transcribe returns available:false honestly when no API key is configured (never fabricates a transcript)', async () => {
  const original = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    const result = await transcribe(Buffer.from('fake audio bytes'), 'audio/wav');
    assert.equal(result.available, false);
  } finally {
    if (original) process.env.OPENAI_API_KEY = original;
  }
});

test('transcribe parses a real whisper-1 verbose_json response, including segment timestamps', async (t) => {
  process.env.OPENAI_API_KEY = 'sk-test-not-real';
  mockFetchOnce(t, {
    json: {
      text: 'Hello, thanks for calling about your auto policy.',
      segments: [
        { start: 0.0, end: 2.1, text: 'Hello, thanks for calling' },
        { start: 2.1, end: 4.5, text: 'about your auto policy.' },
      ],
    },
  });

  const result = await transcribe(Buffer.from('fake audio bytes'), 'audio/wav');
  assert.equal(result.available, true);
  assert.equal(result.transcript, 'Hello, thanks for calling about your auto policy.');
  assert.equal(result.provider, 'openai');
  assert.equal(result.segments.length, 2);
  assert.equal(result.segments[0].start, 0.0);
  assert.equal(result.segments[1].text, 'about your auto policy.');
});

test('transcribe sends the audio as multipart form data with the model and verbose_json options', async (t) => {
  process.env.OPENAI_API_KEY = 'sk-test-not-real';
  let capturedUrl, capturedOptions;
  t.mock.method(global, 'fetch', async (url, options) => {
    capturedUrl = url;
    capturedOptions = options;
    return { ok: true, json: async () => ({ text: 'hi', segments: [] }) };
  });

  await transcribe(Buffer.from('fake audio bytes'), 'audio/mpeg');

  assert.equal(capturedUrl, 'https://api.openai.com/v1/audio/transcriptions');
  assert.equal(capturedOptions.headers.Authorization, 'Bearer sk-test-not-real');
  assert.ok(capturedOptions.body instanceof FormData);
  assert.equal(capturedOptions.body.get('model'), 'whisper-1');
  assert.equal(capturedOptions.body.get('response_format'), 'verbose_json');
  assert.equal(capturedOptions.body.get('timestamp_granularities[]'), 'segment');
  const file = capturedOptions.body.get('file');
  assert.equal(file.name, 'recording.mp3');
});

test('transcribe throws honestly (never silently returns an empty transcript) on a provider error', async (t) => {
  process.env.OPENAI_API_KEY = 'sk-test-not-real';
  mockFetchOnce(t, { ok: false, status: 413, text: 'Maximum content size limit exceeded' });

  await assert.rejects(() => transcribe(Buffer.from('fake audio bytes'), 'audio/wav'), /Transcription provider error: 413/);
});

test('handles a response with no segments field (e.g. a non-whisper model) without throwing', async (t) => {
  process.env.OPENAI_API_KEY = 'sk-test-not-real';
  mockFetchOnce(t, { json: { text: 'just the text, no segments' } });

  const result = await transcribe(Buffer.from('fake audio bytes'), 'audio/wav');
  assert.equal(result.available, true);
  assert.equal(result.segments, null);
});
