// Every call in this file talks to the server's device-authenticated
// Call Intelligence API (server/src/routes/extensionCapture.js and
// server/src/routes/callIntelligenceDevicePairing.js) — never the
// session-cookie-authenticated webapp API, since this extension's
// background/offscreen contexts have no access to that cookie at all.
import { getApiBaseUrl } from './config.js';

const DEVICE_TOKEN_KEY = 'deviceToken';
const DEVICE_FINGERPRINT_KEY = 'deviceFingerprint';

export async function getDeviceToken() {
  const { [DEVICE_TOKEN_KEY]: token } = await chrome.storage.local.get(DEVICE_TOKEN_KEY);
  return token || null;
}

async function setDeviceToken(token) {
  await chrome.storage.local.set({ [DEVICE_TOKEN_KEY]: token });
}

export async function clearDeviceToken() {
  await chrome.storage.local.remove(DEVICE_TOKEN_KEY);
}

// A random, persistent, high-entropy id generated once per browser
// install and never derived from anything identifying about the person
// or machine — purely a pairing/revocation handle, matching the server's
// own description of ExtensionDevice.deviceFingerprint.
export async function getOrCreateDeviceFingerprint() {
  const { [DEVICE_FINGERPRINT_KEY]: existing } = await chrome.storage.local.get(DEVICE_FINGERPRINT_KEY);
  if (existing) return existing;
  const fingerprint = crypto.randomUUID();
  await chrome.storage.local.set({ [DEVICE_FINGERPRINT_KEY]: fingerprint });
  return fingerprint;
}

async function deviceFetch(path, options = {}) {
  const base = await getApiBaseUrl();
  const token = await getDeviceToken();
  const headers = { ...(options.headers || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`${base}${path}`, { ...options, headers });
  let body = {};
  try {
    body = await res.json();
  } catch {
    // A non-JSON response (a dropped connection, an HTML error page) is
    // still reported honestly below rather than assumed to be success.
  }
  if (!res.ok) {
    const err = new Error(body.message || body.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = body;
    throw err;
  }
  return body;
}

export async function redeemPairingCode(pairingCode) {
  const deviceFingerprint = await getOrCreateDeviceFingerprint();
  const base = await getApiBaseUrl();
  const res = await fetch(`${base}/api/call-intelligence/devices/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      pairingCode,
      deviceFingerprint,
      extensionVersion: chrome.runtime.getManifest().version,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.message || 'Could not pair this device.');
    err.status = res.status;
    throw err;
  }
  await setDeviceToken(body.deviceToken);
  return body;
}

export async function fetchCaptureStatus() {
  return deviceFetch('/api/extension/status');
}

export async function uploadCall(blob, { consentConfirmed, leadId } = {}) {
  const form = new FormData();
  form.append('recording', blob, `call-${Date.now()}.webm`);
  form.append('consentConfirmed', consentConfirmed ? 'true' : 'false');
  if (leadId) form.append('leadId', leadId);
  return deviceFetch('/api/extension/calls', { method: 'POST', body: form });
}
