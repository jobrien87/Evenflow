# EvenFlow Call Intelligence — Implementation Report

Final report for the complete build: a Chrome extension that captures
real insurance sales calls, redacts PII, independently validates that
redaction, permanently destroys originals, and feeds sanitized
transcripts into AI coaching on the existing drill library — gated
end-to-end by deny-by-default, Platform-Owner-exclusive authorization.

Built in 8 phases, each tested and committed/pushed to
`claude/check-this-out-o9xogs` before moving to the next. This document
summarizes what exists, how it fits together, what was found and fixed
during a dedicated security pass, and what's deliberately left for a
human decision rather than built or guessed at.

## 1. What this feature does, end to end

1. A Platform Owner explicitly approves an agency for Call Intelligence
   and grants it specific capabilities (device pairing, temporary
   capture, etc.) — nothing is enabled by default for any agency.
2. A producer at an approved agency pairs their browser once (a
   session-authenticated, short-lived pairing code generated in the
   webapp, redeemed by the extension for a persistent device
   credential).
3. The producer starts a capture from the extension's popup, confirming
   per-call that every participant has been told the call may be
   recorded. Capture records the browser tab's audio and the producer's
   own microphone as two separate stereo channels.
4. On upload, the recording enters the same pipeline every call source
   uses: OpenAI Whisper transcription (with per-segment timestamps) →
   deterministic PII redaction → optional Claude-assisted contextual
   redaction → an independent second Claude pass that audits the
   redacted transcript for anything missed → only once that comes back
   clean does the transcript ever reach coaching analysis.
5. Analysis produces dimension scores, timestamp-anchored coaching
   moments, and per-dimension applicability (so a dimension the call
   never gave evidence for isn't averaged in, fairly or unfairly).
6. The instant scoring completes (or a privacy hold is resolved), the
   original recording and transcript are **permanently and verifiably**
   destroyed — not just flagged, actually re-checked to confirm they're
   gone, with automatic retry if a destruction attempt fails.
7. Producers, their agency's managers/owners, and Platform Owners see
   the resulting coaching data (scores, strengths, coaching moments,
   drill assignments) in the existing Call Scoring / Sales Studio UI —
   never the original recording or transcript once that's complete.

## 2. Phase-by-phase summary

| Phase | What it built |
|---|---|
| 1–2 | Schema + `lib/callIntelligenceAuth.js`'s single `evaluate()` entrypoint — every enforcement point in every later phase calls this fresh, rather than trusting an earlier check. Platform Owner admin routes + agency access-request flow + Extension Management Center. |
| 3 | Privacy hardening: deeper deterministic redaction (addresses, DOB, policy numbers), `lib/contextualRedaction.js`, `lib/privacyValidation.js`, `PRIVACY_HOLD` status, verified/retried destruction via `lib/dataDestruction.js`, a 15-minute cleanup job with hard destruction deadlines, and a Platform-Owner-only monitoring dashboard. |
| 4 | The Chrome extension itself: pairing-code exchange for a persistent device bearer credential (no session cookie reaches the extension's background/offscreen context), MV3 two-channel tab+mic capture, `routes/extensionCapture.js`. |
| 5 | Real OpenAI Whisper transcription (`whisper-1`, chosen specifically because it's the one model that returns per-segment timestamps), wired in without changing the pipeline's contract. |
| 6 | Timestamp-anchored coaching moments, per-dimension applicability-aware scoring, automatic drill assignment from the existing coaching-breakdown rubric, and ED's daily briefing surfacing a producer's open drill assignment. |
| 7 | Surfaced Phase 6's new data (coaching moments, dimension applicability, call source) into the *existing* Call Scoring profile and roster pages, rather than building new parallel dashboards — those pages already covered the "producer profile" / "producer comparison table" / "extension adoption" requirements once Call Intelligence's own fields were added to them. |
| 8 | Dedicated security/tenant-isolation pass (below), confirmation of synthetic end-to-end test coverage, and Chrome Web Store packaging materials. |

## 3. Security / tenant-isolation findings (Phase 8)

A dedicated pass was made across every route that touches a `Call`,
device credential, or pairing code, specifically looking for data that
crosses an agency or user boundary it shouldn't.

**One real, fixed finding**: `routes/calls.js`'s `GET /:id`,
`GET /:id/audio`, `PATCH /:id/transcript`, `PATCH`/`DELETE /:id/video`,
and `POST /:id/retry` checked that a call belonged to the caller's own
*agency*, but not that a `PRODUCER` caller was the call's own uploader —
any producer could view, hear, retry, or edit another producer's call
recording and transcript within the same agency, given the call's UUID.
This was inconsistent with an already-established convention elsewhere
in the codebase (`leads.js`'s `authorizeLeadAccess`, which confines a
`PRODUCER` to their own assigned leads). Given a call recording/
transcript is at least as sensitive as a Lead record, this was fixed by
adding the same restriction (`authorizeCallAccess`), with new tests
covering: a producer blocked from another producer's call on every
affected route; a producer's full access to their own call preserved;
owner/manager/Platform-Owner access unaffected; cross-agency access
still denied for every non-Platform-Owner role.

**Reviewed and found sound, no changes needed**:
- `routes/extensionCapture.js` and its `requireExtensionDevice`
  middleware — `agencyId`/`uploadedById` are always derived from the
  authenticated device's own record, never from client-supplied body
  fields; a `leadId` passed in a capture upload is independently
  verified to belong to that same agency before being linked.
- `routes/callIntelligenceDevicePairing.js` — pairing codes are
  single-use, time-boxed (10 minutes), and drawn from a large enough
  alphabet/length that brute-forcing one within its window isn't
  practical; a device fingerprint collision with a different device is
  refused rather than silently reassigned.
- `routes/privacyAdmin.js` and `routes/callIntelligenceAdmin.js` —
  intentionally platform-wide (Platform-Owner-only superuser surfaces,
  already covered by existing "every route is Platform-Owner-only"
  tests); no per-agency filtering is needed there by design.
- `routes/callIntelligenceAgency.js` — already had a test confirming an
  agency owner can revoke a device in their own agency but not another
  agency's.

**Noted but out of scope, not fixed**: there is no application-wide rate
limiter on any unauthenticated route (including the extension's
`POST /redeem`), which predates this feature and is true of the whole
codebase (e.g. the login route has the same characteristic). Given the
pairing code's size and short lifetime, this isn't practically
exploitable today, but it's worth knowing about if rate limiting is ever
added as a general hardening pass — that would be a codebase-wide change,
not a Call Intelligence-specific one.

## 4. Test coverage

- 159 tests across every Call Intelligence-specific file (routes, jobs,
  lib) pass cleanly run together in isolation.
- Synthetic end-to-end scenarios are covered, split by concern rather
  than as one mega-test (matching this codebase's established style):
  real-HTTP tests in `calls.test.js` exercise upload → transcription
  stage → manual/automatic transcript → burn, over the real pipeline;
  `callProcessing.test.js` unit-tests every `runAnalysis` branch (clean,
  `PRIVACY_HOLD` with nothing destroyed, fail-closed when the validator
  itself can't run, coaching-moments/applicability persistence,
  destruction verification and retry tracking).
- The full server suite (857 tests as of this report) passes with only
  two known, pre-existing, unrelated failures that were repeatedly
  reconfirmed across every phase of this engagement
  (`resolveAgencyDateRange`'s month-boundary test, `checkStaleLeads`'s
  timing test) plus occasional cross-file parallel-execution flakiness
  in unrelated demo-seeder/HR-accrual test files under full-suite load
  (confirmed by passing cleanly in isolation every time) — none of this
  is new, and none of it touches Call Intelligence.
- Client build is clean.

## 5. Deployment / operational notes

- **Required environment variables**: `OPENAI_API_KEY` (transcription —
  without it, the pipeline honestly reports `available:false` and falls
  back to manual transcript entry rather than fabricating a result);
  `ANTHROPIC_API_KEY` (contextual redaction, privacy validation, and
  analysis — without it, contextual redaction is honestly skipped and
  privacy validation fails closed, holding the call rather than risking
  an unvalidated transcript reaching analysis).
- **Background job**: the privacy cleanup sweep runs every 15 minutes
  (wired in `server/src/index.js`) — retries unverified destructions,
  escalates to Platform Owners after repeated failures, and force-
  destroys `PRIVACY_HOLD` calls past 24 hours and `FAILED` calls still
  holding data past 7 days.
- **Chrome extension**: see `extension/README.md` for architecture and
  the one confirmed testing boundary (the real `tabCapture` gesture
  requirement can't be simulated by browser automation — it was
  confirmed live, but needs a human click-through to re-verify after any
  future change to the capture flow). See
  `extension/PRIVACY_POLICY.md`, `extension/STORE_LISTING.md`, and
  `extension/PACKAGING_CHECKLIST.md` for what's needed before
  submitting to the Chrome Web Store — in particular, the `localhost`
  dev host permission must be stripped from the manifest before
  packaging the submission zip, and the privacy policy needs to be
  filled in (company name, effective date, contact email) and hosted at
  a public URL.

## 6. What's deliberately not built

- No dedicated transcription vendor (Deepgram, etc.) — per your explicit
  instruction, the system uses OpenAI for transcription and Claude for
  everything else.
- No separate legal/consent workflow beyond the per-capture consent
  confirmation already built — per your instruction that legal/consent
  was "already handled."
- No new parallel dashboards in Phase 7 where an existing page already
  covered the requirement once Call Intelligence's own fields were added
  to it (see the Phase 7 row above).

## 7. Suggested next steps (not acted on without your say-so)

- Fill in and host `extension/PRIVACY_POLICY.md`, then work through
  `extension/PACKAGING_CHECKLIST.md` when you're ready to submit to the
  Chrome Web Store.
- If you ever want app-wide rate limiting as general hardening, that's a
  separate, codebase-wide piece of work, not specific to Call
  Intelligence.
