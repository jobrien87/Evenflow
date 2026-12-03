# EvenFlow Call Intelligence — Chrome Extension

Manifest V3 extension that captures a sales call's audio (the tab + the
agent's own microphone, as two stereo channels) and uploads it into the
existing Call Intelligence pipeline — gated end to end by deny-by-default
authorization (`server/src/lib/callIntelligenceAuth.js`), never on its own.

## Loading it unpacked (development)

1. `chrome://extensions` → enable Developer Mode → **Load unpacked** →
   select this `extension/` directory.
2. By default the extension talks to the production server
   (`shared/config.js`'s `DEFAULT_API_BASE_URL`). To point it at a local
   dev server instead, open the extension's service worker console (or
   any extension page) and run:
   ```js
   chrome.storage.local.set({ apiBaseUrlOverride: 'http://localhost:4000' })
   ```
   Clear it with `chrome.storage.local.remove('apiBaseUrlOverride')`.

## Pairing a device

1. A Producer signs into the EvenFlow web app and opens **Call
   Intelligence** (`/producer/call-intelligence`), which generates a
   short-lived, single-use pairing code — gated by the same
   deny-by-default chain (`devicePairingEnabled` must already be granted
   to the agency).
2. Click the extension's toolbar icon, enter that code in the popup.
   `POST /api/call-intelligence/devices/redeem` exchanges it for a
   persistent device bearer token, stored in `chrome.storage.local` —
   every later request authenticates with that token
   (`Authorization: Bearer evfext_...`), never a session cookie (the
   extension's background/offscreen contexts have no access to the
   webapp's cookie at all).

## Capturing a call

The popup checks `GET /api/extension/status` (an `evaluate()` call
against the real, current authorization state) before showing capture
controls at all. Starting capture requires an explicit, per-session
consent confirmation checkbox — this isn't optional UI polish, it's a
required field the server's `evaluate()` call enforces
(`consentConfirmed`) before allowing `temporaryCaptureEnabled`.

Architecture, per Chrome's documented MV3 pattern for this exact use case:
- `background.js` (service worker) — owns the offscreen document's
  lifecycle and calls `chrome.tabCapture.getMediaStreamId()` (this call
  must happen in the background context, and requires the extension to
  have actually been invoked — e.g. the toolbar icon clicked — for the
  target tab; a popup opened by directly navigating to its URL rather
  than through a real icon click does not satisfy this, a real
  constraint to keep in mind if scripting this flow rather than clicking
  through it by hand).
- `offscreen.js` (the only context that can hold `getUserMedia`/
  `MediaRecorder` in MV3) — captures the tab's audio via the stream id
  from `background.js` and the agent's own mic via `getUserMedia`,
  routes the tab audio to both the speakers (so the agent keeps hearing
  the call — tab capture silences the tab otherwise) and a
  `ChannelMergerNode` (tab → left channel, mic → right channel), records
  that merged stereo stream with `MediaRecorder`, and uploads the result
  to `POST /api/extension/calls` on stop.
- `popup.js`/`popup.html`/`popup.css` — the only UI. State lives in
  `chrome.storage.local` (recording state) so a freshly reopened popup
  always reflects the truth — MV3 popups close whenever they lose focus,
  which is expected mid-call; recording continues in the offscreen
  document regardless of whether the popup is open.

## What this reuses, not reinvents

`POST /api/extension/calls` creates an ordinary `Call` row with
`source: 'BROWSER_EXTENSION'` and enqueues it through the exact same
`jobs/callProcessing.js` pipeline every other call source uses — the
same redaction, independent privacy validation, analysis, and verified
destruction steps, unchanged. This extension is a new *capture* path
into that pipeline, not a parallel one.

## Chrome Web Store submission

See `PRIVACY_POLICY.md` (host this publicly before submitting),
`STORE_LISTING.md` (listing copy + permission justifications), and
`PACKAGING_CHECKLIST.md` (step-by-step, including stripping the dev-only
`localhost` host permission before zipping).

## Known testing boundary

Pairing, the authorization-gated UI states, and the consent-gated upload
path are covered by real end-to-end tests
(`server/src/routes/callIntelligenceDevicePairing.test.js`,
`server/src/routes/extensionCapture.test.js`) and were verified live
against a real running server with the extension loaded unpacked in
Chromium. The live `tabCapture` + `MediaRecorder` capture itself needs a
genuine toolbar-icon click to satisfy Chrome's invocation requirement —
something browser automation can't simulate the same way a person
clicking the icon does — so that specific step should be confirmed by
actually clicking through it once installed, rather than taken only on
the strength of code review.
