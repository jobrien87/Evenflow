# Chrome Web Store listing — EvenFlow Call Intelligence

Draft copy and the permission justifications the Developer Dashboard now
requires for each entry in `manifest.json`'s `permissions` and
`host_permissions`. Fill in the `[PLACEHOLDER]` fields, then copy the
relevant sections into the dashboard's listing fields when submitting.

## Listing copy

**Name**: EvenFlow Call Intelligence

**Summary** (132 char max):
> Record and coach insurance sales calls with EvenFlow — approved
> agencies only, with redaction and deletion built in.

**Description**:
> EvenFlow Call Intelligence lets insurance sales producers record a
> sales call directly from their browser and get AI-driven coaching
> feedback through their existing EvenFlow account.
>
> This extension only works for producers at agencies EvenFlow has
> explicitly approved for Call Intelligence, and only on a browser that
> producer has individually paired to their account from inside the
> EvenFlow web app. Every capture requires the producer to confirm that
> every participant on the call has been told it may be recorded.
>
> After a call is captured, it's transcribed, automatically redacted for
> personal information, and independently re-checked for anything the
> first pass missed — a call is never scored if that second check finds
> anything. Once coaching scoring completes, the original recording and
> transcript are permanently deleted; only the coaching analysis is kept.
>
> This extension requires an active EvenFlow account and agency
> subscription. It is not a general-purpose call recorder and has no use
> outside the EvenFlow platform.
> Full privacy policy: `[PLACEHOLDER: hosted PRIVACY_POLICY.md URL]`

**Category**: Productivity (or Business Tools, depending on what the
Chrome Web Store offers at submission time)

**Language**: English

## Required assets

- **Icon**: 128×128 PNG — already at `extension/icons/icon128.png`.
- **Screenshots**: 1-5, each either 1280×800 or 640×400 PNG/JPEG, no
  alpha channel. `[PLACEHOLDER: capture the popup's paired/idle state,
  the active-capture state with the consent confirmation visible, and
  the pairing-code entry state]`.
- **Small promo tile** (440×280): optional but recommended.
  `[PLACEHOLDER]`
- **Marquee promo tile** (1400×560): optional. `[PLACEHOLDER]`

## Permission justifications

Chrome Web Store review requires a plain-language justification for each
powerful permission. Use these as the starting text for the dashboard's
per-permission justification fields:

- **`tabCapture`** — "Used to record the audio of the browser tab the
  producer is actively on a sales call in, only while that producer has
  started a capture from the extension's own popup. Never runs in the
  background or on a tab the producer hasn't explicitly started
  recording."
- **`offscreen`** — "Required by Chrome's Manifest V3 architecture to
  actually process microphone and tab audio (`getUserMedia`/
  `MediaRecorder`) — a service worker cannot hold these APIs directly.
  Used only while an active capture is running."
- **`storage`** — "Stores the producer's own device pairing credential
  and in-progress capture state locally in the browser, so the popup
  reflects accurate state if closed and reopened. Never used for
  tracking or shared with any third party."
- **`activeTab`** — "Confirms the extension was genuinely invoked by the
  producer (toolbar icon click) on the specific tab being recorded,
  consistent with Chrome's own guidance for `tabCapture` usage."
- **Host permissions (`[PLACEHOLDER: production API host]`)** — "The
  extension's only network calls are to EvenFlow's own backend, to
  authenticate the paired device and upload a call recording the
  producer explicitly started. No other host is contacted."

## Data use disclosure (Privacy practices tab)

When the dashboard asks what user data is collected, check/answer
consistent with `PRIVACY_POLICY.md`:
- Audio/screen recordings: **Yes** — tab + microphone audio, only during
  an active, producer-started capture.
- Personally identifiable information: **No** (PII is actively redacted
  before analysis; the extension itself never surfaces or stores it).
- Authentication information: **Yes** — the device pairing credential,
  used solely to authenticate requests to EvenFlow's own server.
- Website content: **No** (only the audio of the active tab, not its
  page content, DOM, or browsing history).

Certify: data is not sold to third parties; data is not used for
purposes unrelated to the extension's described function; data is not
used to determine creditworthiness or for lending purposes.

## Before submitting — see PACKAGING_CHECKLIST.md

Do not zip and submit `extension/` as-is without first going through
that checklist — in particular, the `localhost` dev host permission in
`manifest.json` needs to be stripped from the submitted package.
