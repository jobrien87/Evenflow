import { redeemPairingCode, fetchCaptureStatus, getDeviceToken, clearDeviceToken } from './shared/api.js';

const root = document.getElementById('root');

function sendToBackground(message) {
  return chrome.runtime.sendMessage(message);
}

function render(html) {
  root.innerHTML = html;
}

function attach(selector, event, handler) {
  const el = root.querySelector(selector);
  if (el) el.addEventListener(event, handler);
}

async function renderPairingForm(errorMessage = '') {
  render(`
    <div class="header">EvenFlow Call Intelligence</div>
    <p class="help">Enter the pairing code shown in the EvenFlow web app (Call Intelligence page) to connect this browser to your account.</p>
    <form id="pair-form">
      <input id="pairing-code" type="text" maxlength="8" placeholder="PAIRING CODE" autocomplete="off" autocapitalize="characters" />
      <button type="submit">PAIR DEVICE</button>
    </form>
    ${errorMessage ? `<div class="error">${escapeHtml(errorMessage)}</div>` : ''}
  `);

  attach('#pair-form', 'submit', async (e) => {
    e.preventDefault();
    const code = root.querySelector('#pairing-code').value.trim();
    if (!code) return;
    render(`<div class="header">EvenFlow Call Intelligence</div><p class="help">Pairing&hellip;</p>`);
    try {
      await redeemPairingCode(code);
      await renderStatus();
    } catch (err) {
      await renderPairingForm(err.message);
    }
  });
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

function fmtElapsed(startedAt) {
  const seconds = Math.floor((Date.now() - startedAt) / 1000);
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

async function renderNotAllowed(reason) {
  render(`
    <div class="header">EvenFlow Call Intelligence</div>
    <div class="banner banner-warning">${escapeHtml(reason || 'Call Intelligence is not currently available for your account.')}</div>
    <button id="recheck">CHECK AGAIN</button>
    <button id="unpair" class="secondary">UNPAIR THIS DEVICE</button>
  `);
  attach('#recheck', 'click', () => renderStatus());
  attach('#unpair', 'click', async () => {
    await clearDeviceToken();
    await renderPairingForm();
  });
}

async function renderIdle() {
  render(`
    <div class="header">EvenFlow Call Intelligence</div>
    <label class="consent">
      <input type="checkbox" id="consent" />
      I've informed everyone on this call that it may be recorded and analyzed for coaching.
    </label>
    <button id="start" disabled>START CAPTURE</button>
    <div id="start-error" class="error"></div>
  `);
  const consentBox = root.querySelector('#consent');
  const startBtn = root.querySelector('#start');
  consentBox.addEventListener('change', () => { startBtn.disabled = !consentBox.checked; });
  attach('#start', 'click', async () => {
    startBtn.disabled = true;
    const result = await sendToBackground({ type: 'START_CAPTURE', consentConfirmed: consentBox.checked });
    if (!result?.ok) {
      root.querySelector('#start-error').textContent = result?.error || 'Could not start capture.';
      startBtn.disabled = false;
      return;
    }
    await renderRecording(Date.now());
  });
}

let elapsedInterval = null;

async function renderRecording(startedAt) {
  render(`
    <div class="header">EvenFlow Call Intelligence</div>
    <div class="recording-indicator">● RECORDING <span id="elapsed">${fmtElapsed(startedAt)}</span></div>
    <button id="stop" class="danger">STOP CAPTURE</button>
  `);
  clearInterval(elapsedInterval);
  elapsedInterval = setInterval(() => {
    const el = root.querySelector('#elapsed');
    if (el) el.textContent = fmtElapsed(startedAt);
  }, 1000);

  attach('#stop', 'click', async () => {
    clearInterval(elapsedInterval);
    render(`<div class="header">EvenFlow Call Intelligence</div><p class="help">Uploading&hellip;</p>`);
    const result = await sendToBackground({ type: 'STOP_CAPTURE' });
    if (result?.ok) {
      render(`
        <div class="header">EvenFlow Call Intelligence</div>
        <div class="banner banner-success">Call uploaded — analysis is now in progress.</div>
        <button id="done">DONE</button>
      `);
      attach('#done', 'click', () => renderStatus());
    } else {
      render(`
        <div class="header">EvenFlow Call Intelligence</div>
        <div class="banner banner-error">${escapeHtml(result?.error || 'The recording could not be uploaded.')}</div>
        <button id="done">OK</button>
      `);
      attach('#done', 'click', () => renderStatus());
    }
  });
}

async function renderStatus() {
  render(`<div class="header">EvenFlow Call Intelligence</div><p class="help">Checking status&hellip;</p>`);

  const captureState = await sendToBackground({ type: 'GET_CAPTURE_STATE' });
  if (captureState?.recording) {
    await renderRecording(captureState.startedAt);
    return;
  }

  try {
    const status = await fetchCaptureStatus();
    if (status.allowed) {
      await renderIdle();
    } else {
      await renderNotAllowed(status.reason);
    }
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      await clearDeviceToken();
      await renderPairingForm();
      return;
    }
    await renderNotAllowed(err.message || 'Could not reach the server. Check your connection and try again.');
  }
}

async function init() {
  const token = await getDeviceToken();
  if (!token) {
    await renderPairingForm();
    return;
  }
  await renderStatus();
}

init();
