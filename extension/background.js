// The service worker — holds no audio/media APIs itself (Manifest V3
// service workers can't use getUserMedia/MediaRecorder), only
// orchestrates: it owns the offscreen document's lifecycle, resolves
// which tab to capture, and relays start/stop requests between the
// popup and the offscreen document where the real capture/upload logic
// lives (offscreen.js). Capture state is also mirrored into
// chrome.storage.local so a freshly (re)opened popup — MV3 popups close
// whenever they lose focus, which is expected during an actual call —
// can always show the truth instead of assuming "idle."

const OFFSCREEN_URL = 'offscreen.html';
const CAPTURE_STATE_KEY = 'captureState'; // { recording: boolean, startedAt: number|null }

async function ensureOffscreenDocument() {
  const existing = await chrome.offscreen.hasDocument?.();
  if (existing) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA'],
    justification: 'Captures tab + microphone audio for an explicitly consented, authorized sales call recording.',
  });
}

async function getActiveTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw new Error('No active tab to capture.');
  return tab.id;
}

async function setCaptureState(state) {
  await chrome.storage.local.set({ [CAPTURE_STATE_KEY]: state });
}

async function getCaptureState() {
  const { [CAPTURE_STATE_KEY]: state } = await chrome.storage.local.get(CAPTURE_STATE_KEY);
  return state || { recording: false, startedAt: null };
}

function sendToOffscreen(message) {
  return chrome.runtime.sendMessage({ target: 'offscreen', ...message });
}

async function handleStartCapture({ consentConfirmed }) {
  if (!consentConfirmed) {
    throw new Error('Consent must be confirmed before capture can start.');
  }
  const tabId = await getActiveTabId();
  const tabStreamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });

  await ensureOffscreenDocument();
  const result = await sendToOffscreen({ type: 'OFFSCREEN_START_CAPTURE', tabStreamId, consentConfirmed });
  if (!result?.ok) {
    throw new Error(result?.error || 'Could not start capture.');
  }
  await setCaptureState({ recording: true, startedAt: Date.now() });
  return { ok: true };
}

async function handleStopCapture() {
  const result = await sendToOffscreen({ type: 'OFFSCREEN_STOP_CAPTURE' });
  await setCaptureState({ recording: false, startedAt: null });
  // The offscreen document's job is done once it has either uploaded or
  // honestly reported why it couldn't — close it rather than leave an
  // idle capture surface (a microphone-capable document) running with
  // nothing left for it to do.
  if (await chrome.offscreen.hasDocument?.()) {
    await chrome.offscreen.closeDocument();
  }
  return result;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target === 'offscreen') return false; // not for us

  if (message?.type === 'GET_CAPTURE_STATE') {
    getCaptureState().then(sendResponse);
    return true;
  }
  if (message?.type === 'START_CAPTURE') {
    handleStartCapture(message).then((r) => sendResponse(r)).catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
  if (message?.type === 'STOP_CAPTURE') {
    handleStopCapture().then((r) => sendResponse(r)).catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
  return false;
});
