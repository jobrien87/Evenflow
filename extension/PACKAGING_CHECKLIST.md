# Chrome Web Store packaging checklist

Steps to go from this `extension/` directory (as used for unpacked
development, per `README.md`) to a zip ready to submit. Work through
this top to bottom for every submission, not just the first one.

## 1. Strip dev-only configuration from `manifest.json`

The development manifest includes `http://localhost:4000/*` in
`host_permissions` so the extension can be pointed at a local dev server
(see `README.md`'s "Loading it unpacked" section). A real end user's
browser has no reason for the extension to ever need to reach
`localhost`, and an unexplained `localhost` host permission is the kind
of thing a Chrome Web Store reviewer may flag or ask about.

Before packaging for submission, remove it:

```json
"host_permissions": [
  "https://evenflow-server.onrender.com/*"
]
```

(or whatever the current production API host is — keep this in sync
with `shared/config.js`'s `DEFAULT_API_BASE_URL`). Do **not** remove it
from the copy of `manifest.json` used for day-to-day development —
only from the one that goes into the submitted zip. The cleanest way to
keep these from drifting apart is to make this edit as the very last
step before zipping, from a clean checkout, rather than maintaining two
permanently-diverged manifest files.

## 2. Bump the version

`manifest.json`'s `"version"` must increase on every submission that
updates a previously-published listing (Chrome rejects a re-upload at
the same version). Follow semver loosely: a patch bump for fixes, minor
for new capability, major for a breaking change to the pairing/capture
flow.

## 3. Confirm the manifest matches what's actually true right now

Before zipping, re-check against the real code (not just against this
checklist from memory):
- `permissions`/`host_permissions` — exactly what `background.js`,
  `offscreen.js`, and `shared/api.js` actually use, nothing broader.
  `STORE_LISTING.md`'s justification text assumes the current four
  permissions (`tabCapture`, `offscreen`, `storage`, `activeTab`) — if
  that list changes, update both files together.
- `description` — still an accurate one-line summary of current
  behavior (consent-gated, approval-gated recording).
- `minimum_chrome_version` — still matches whatever MV3/`chrome.offscreen`
  behavior the code actually depends on.

## 4. Build the submission zip

From a clean, up-to-date checkout (don't zip a directory with
uncommitted local experiments in it):

```sh
cd extension
zip -r ../evenflow-call-intelligence-v<version>.zip . \
  -x "README.md" -x "PRIVACY_POLICY.md" -x "STORE_LISTING.md" -x "PACKAGING_CHECKLIST.md"
```

The three Markdown docs are repo-internal references for whoever is
doing the submission — they aren't extension code and don't need to
ship inside the package (Chrome ignores unknown files in the zip either
way, so including them isn't harmful, just unnecessary).

## 5. Host the privacy policy

`PRIVACY_POLICY.md` needs to live at a public, stable URL before
submission — the listing's "Privacy practices" section requires a link
to it, and it can't just be this file in the GitHub repo if the repo
itself isn't public. Fill in its `[PLACEHOLDER]` fields first (company
name, effective date, contact email).

## 6. Submit via the Developer Dashboard

1. Upload the zip from step 4.
2. Fill in the listing fields from `STORE_LISTING.md` (description,
   category, screenshots, promo tiles).
3. Fill in the per-permission justifications from `STORE_LISTING.md`'s
   "Permission justifications" section.
4. Answer the "Privacy practices" data-use questions per
   `STORE_LISTING.md`'s "Data use disclosure" section, and link the
   hosted privacy policy from step 5.
5. Submit for review.

## 7. Expect additional review time

Extensions requesting `tabCapture` (and, by extension, anything that
touches microphone/tab audio) are routinely subject to Chrome Web
Store's additional scrutiny for sensitive permissions. Build in several
business days of review buffer beyond the normal listing-review window,
and expect the reviewer to ask a clarifying question about why audio
capture is needed — the justification text in `STORE_LISTING.md` is
written to answer that directly, but a reviewer may still follow up.

## 8. After approval — verify the published listing, not just the dev build

Once live, install the *published* extension (not the unpacked dev
copy) on a clean profile and walk through pairing + a real capture once,
per `README.md`'s "Known testing boundary" note — the published build
is what a real producer gets, and it's worth confirming it behaves the
same as the unpacked copy that was last verified during development.
