// Real OpenAI Whisper transcription adapter — per explicit direction,
// transcription is OpenAI, never a separate dedicated vendor (Deepgram
// and similar were explicitly rejected). If OPENAI_API_KEY isn't set,
// this returns { available: false } rather than a fabricated transcript,
// same "no fake AI" contract every other integration in this app follows
// (lib/aiProvider.js, lib/callAnalysis.js). The call remains stored and
// its status stays retryable; it never silently disappears just because
// this integration isn't configured.
//
// Model choice: whisper-1, not gpt-4o-transcribe/gpt-4o-mini-transcribe —
// deliberately, not an oversight. OpenAI's newer transcribe models give
// better raw accuracy, but (as of this writing) only whisper-1's
// response_format=verbose_json returns per-segment timestamps, which
// Phase 6's timestamp-based coaching moments need. segments is already
// returned here so that data exists, but nothing in this pipeline threads
// it anywhere yet (jobs/callProcessing.js never reads transcriptionResult
// .segments, and it doesn't survive past the transcript's own
// "burn after scoring" step) — wiring it through to CallAnalysis is
// Phase 6's job, not silently dropped, just not yet built.
//
// Known limitation: OpenAI's audio/transcriptions endpoint caps request
// size at 25MB, well under this app's own 500MB upload ceiling
// (lib/fileValidation.js). A call whose recording exceeds that fails
// honestly through the same retryable-FAILED path every other
// transcription failure does; splitting/re-stitching a long recording
// across multiple requests is a real follow-up, not implemented here.
const DEFAULT_MODEL = process.env.OPENAI_TRANSCRIPTION_MODEL || 'whisper-1';

function isConfigured() {
  return !!process.env.OPENAI_API_KEY;
}

const EXTENSION_BY_MIME_TYPE = {
  'audio/wav': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/ogg': 'ogg',
  'audio/webm': 'webm',
  'video/mp4': 'mp4',
};

function extensionForMimeType(mimeType) {
  return EXTENSION_BY_MIME_TYPE[mimeType] || 'wav';
}

async function transcribe(audioBuffer, mimeType) {
  if (!isConfigured()) {
    return { available: false };
  }

  const form = new FormData();
  form.append('file', new Blob([audioBuffer], { type: mimeType || 'audio/wav' }), `recording.${extensionForMimeType(mimeType)}`);
  form.append('model', DEFAULT_MODEL);
  if (DEFAULT_MODEL === 'whisper-1') {
    form.append('response_format', 'verbose_json');
    form.append('timestamp_granularities[]', 'segment');
  }

  const resp = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: form,
  });

  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    const err = new Error(`Transcription provider error: ${resp.status} ${text}`);
    err.providerStatus = resp.status;
    throw err;
  }

  const data = await resp.json();
  return {
    available: true,
    transcript: data.text || '',
    segments: Array.isArray(data.segments)
      ? data.segments.map((s) => ({ start: s.start, end: s.end, text: s.text }))
      : null,
    provider: 'openai',
    model: DEFAULT_MODEL,
  };
}

module.exports = { transcribe, isConfigured, DEFAULT_MODEL };
