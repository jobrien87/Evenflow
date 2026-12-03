# EvenFlow Call Intelligence — Privacy Policy

**[PLACEHOLDER: fill in before publishing]**
Company/legal entity name: _____________________
Effective date: _____________________
Contact email for privacy questions: _____________________

This document must be hosted at a stable, publicly reachable URL before
submitting the extension to the Chrome Web Store — the listing's "Privacy
practices" section requires a link to it. It describes only what this
extension and its backend actually do; nothing below should be edited to
claim behavior the code doesn't implement, and nothing the code does
should be left undocumented here.

## What this extension is

EvenFlow Call Intelligence is a Chrome extension used by insurance sales
producers at agencies that have been explicitly approved for it by their
Platform Owner. It records a sales call (the browser tab's audio and the
producer's own microphone, as two separate channels), uploads the
recording to EvenFlow's server, and feeds the resulting coaching analysis
into the producer's existing EvenFlow coaching tools.

It is not available to the general public and cannot be used by anyone
without:
1. The producer's agency being explicitly approved for Call Intelligence
   by an EvenFlow Platform Owner.
2. The producer's own device being individually paired to their EvenFlow
   account (a short-lived, single-use pairing code generated inside the
   webapp).
3. The producer explicitly confirming, for every single capture, that
   every participant on the call has been informed the call may be
   recorded.

Any one of these being absent causes the extension to refuse to start a
capture — this is enforced server-side on every request, not just in the
extension's UI.

## What data this extension collects, and from whom

- **Audio**: the content of the browser tab the producer has open during
  a call, and the producer's own microphone — both while an active
  capture session is running, and never otherwise. The extension cannot
  access any other tab, any other application's audio, or the producer's
  microphone when no capture is in progress.
- **Device identifier**: a random identifier generated once per browser
  installation (`crypto.randomUUID()`, stored only in that browser's own
  local storage) used to recognize that specific paired browser on later
  requests. It is not derived from any hardware or account identifier
  outside EvenFlow, and is not used for cross-site tracking of any kind.
- **Account/session data**: the producer's EvenFlow device credential
  (issued at pairing time, stored only in `chrome.storage.local`), used
  solely to authenticate the extension's requests to EvenFlow's own
  server.

This extension does not collect browsing history, page content from any
tab other than the one actively being recorded, keystrokes, location, or
any data from tabs/windows the producer is not actively recording.

## What happens to a recording after it's captured

1. The raw recording is uploaded directly to EvenFlow's server over an
   encrypted connection and transcribed.
2. The transcript is immediately redacted for personally identifiable
   information (names, phone numbers, emails, addresses, dates of birth,
   policy numbers, SSNs, and similar) using both automated pattern
   matching and an AI-assisted redaction pass.
3. A second, independent AI pass specifically audits the redacted
   transcript for any PII the first pass may have missed. If anything is
   found, the call is immediately pulled out of the normal coaching
   pipeline and held — it is never scored or shown to anyone until the
   issue is resolved or the data is destroyed.
4. Once scoring completes (or the hold above is resolved), the original
   audio recording and the transcript are both **permanently deleted**
   from EvenFlow's storage. This deletion is independently verified
   (not just a database flag) and tracked so that a failed deletion is
   retried automatically rather than silently leaving data behind.
5. From that point on, only the coaching analysis derived from the call
   (scores, strengths, coaching opportunities, and similar summarized
   output) is retained — never the original recording or transcript.

## Who can see this data

Only the producer themselves, their agency's managers/owners, and
EvenFlow Platform Owners can view a call's coaching analysis — and only
for calls within their own agency (a different agency can never see
another agency's data). The underlying recording and transcript are
visible to no one once the process in the previous section completes,
because they no longer exist.

## Data sharing

Recordings and transcripts are processed by EvenFlow's AI providers
(used solely to transcribe and analyze the call, under those providers'
own data-handling terms) and are not sold, shared with advertisers, or
used for any purpose other than producing the coaching analysis
described above.

## Your choices

A producer can decline to start a capture at any time, and no capture
starts without the explicit per-call consent confirmation described
above. An agency's Platform Owner can revoke Call Intelligence access,
and a producer's own paired device can be revoked by their agency owner
or by the producer re-pairing a new device, at which point the old
device's credential stops working immediately.

## Changes to this policy

**[PLACEHOLDER: describe how changes will be communicated, e.g. "Material
changes will be posted here with an updated effective date."]**
