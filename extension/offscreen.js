// Runs in a Manifest V3 offscreen document — the only context that can
// hold getUserMedia()/MediaRecorder for this extension, since the
// background service worker can't. Captures the active tab's audio (the
// call platform — the other party) and the agent's own microphone as two
// genuinely separate channels of one stereo recording (tab audio on the
// left channel, mic on the right), rather than flattening both into one
// indistinguishable mono mix.
import { uploadCall } from './shared/api.js';

let mediaRecorder = null;
let recordedChunks = [];
let tabStream = null;
let micStream = null;
let audioContext = null;
let stopResolvers = null;

async function startCapture({ tabStreamId }) {
  tabStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: tabStreamId,
      },
    },
    video: false,
  });

  micStream = await navigator.mediaDevices.getUserMedia({ audio: true });

  audioContext = new AudioContext();
  const tabSource = audioContext.createMediaStreamSource(tabStream);
  const micSource = audioContext.createMediaStreamSource(micStream);

  // Capturing a tab's audio via chromeMediaSource:'tab' silences it for
  // the user unless it's explicitly routed back out — without this, the
  // agent would stop hearing the other party the instant capture starts.
  tabSource.connect(audioContext.destination);

  // Two-channel: the other party's audio (the tab) on the left, the
  // agent's own mic on the right — a real stereo separation, not a
  // flattened mono mix of both speakers.
  const merger = audioContext.createChannelMerger(2);
  tabSource.connect(merger, 0, 0);
  micSource.connect(merger, 0, 1);

  const destination = audioContext.createMediaStreamDestination();
  merger.connect(destination);

  recordedChunks = [];
  mediaRecorder = new MediaRecorder(destination.stream, { mimeType: 'audio/webm;codecs=opus' });
  mediaRecorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) recordedChunks.push(e.data);
  };
  mediaRecorder.start(1000); // 1s timeslice — chunks accumulate but are only uploaded once, assembled, on stop
}

function stopMediaRecorder() {
  return new Promise((resolve) => {
    if (!mediaRecorder || mediaRecorder.state === 'inactive') {
      resolve();
      return;
    }
    stopResolvers = resolve;
    mediaRecorder.onstop = () => {
      stopResolvers?.();
      stopResolvers = null;
    };
    mediaRecorder.stop();
  });
}

function releaseStreams() {
  tabStream?.getTracks().forEach((t) => t.stop());
  micStream?.getTracks().forEach((t) => t.stop());
  audioContext?.close().catch(() => {});
  tabStream = null;
  micStream = null;
  audioContext = null;
  mediaRecorder = null;
}

async function stopCaptureAndUpload() {
  await stopMediaRecorder();
  const blob = new Blob(recordedChunks, { type: 'audio/webm' });
  recordedChunks = [];
  releaseStreams();

  if (blob.size === 0) {
    return { ok: false, error: 'No audio was captured.' };
  }

  try {
    const result = await uploadCall(blob, { consentConfirmed: true });
    return { ok: true, callId: result.callId };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target !== 'offscreen') return false;

  if (message.type === 'OFFSCREEN_START_CAPTURE') {
    startCapture(message)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
  if (message.type === 'OFFSCREEN_STOP_CAPTURE') {
    stopCaptureAndUpload().then(sendResponse);
    return true;
  }
  return false;
});
