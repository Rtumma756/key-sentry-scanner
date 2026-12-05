# KeySentry Scanner quality bar — the good aspects, kept

This file is the permanent record of what is good about KeySentry
Scanner and must never be lost to a new fix. The items are grouped
the way the product is built: scanning, privacy, timed sweep,
fetch safety, sharing, Genie, UI. Every item is covered by the
regression suite (`npm test` + `npm run test:live`), and no fix or
update ships unless the suite is green.
Last updated: Dec 5, 2026.

## UI quality benchmark (user, Dec 5, 2026 — standing item)

The ChatGPT "Matter financial intelligence" dashboard
(`~/workspace/docketca/DOCKETCA-MATTER-PAGE-REVIEW.md`,
`~/workspace/docketca/DOCKETCA-FINANCIAL-INTELLIGENCE.md`) is the
quality bar for every screen, dashboard, report and transition in
this app: clean typography and hierarchy, generous spacing,
restrained colour (one accent + muted neutrals, colour never the
only signal), a visible value on every bar/segment, axes with units,
every label fully legible at 390px (no truncated labels, no dropped
chart labels, no clipped pills, no overflow), every figure computed
live from the underlying data (never hard-coded showcase numbers —
a labelled "Example" illustration is the only exception, as in the
DocketCA review itself), smooth transitions between screens and
states. A table that crushes its columns at phone width fails the
bar — it must become a stacked row layout instead.

Fixes landed Dec 5, 2026 (audit of every screen at 390px + desktop,
light + dark, by headless-Chromium render + measurements):

1. **Findings table at 390px was unreadable** — five columns
   crushed into 356px: file paths broke one character per line and
   the Details button rendered one letter per line. The table is
   now hidden at ≤576px and the same findings render as stacked
   cards (severity badge + provider, full title, full file path,
   Details button), with a mobile sort control in the toolbar
   carrying the same sort state the table headers carry on desktop.
2. **Drawer masked key ran off-screen** — the `.drawer-meta` grid
   blew out past the drawer edge (masked key is one long unbroken
   run of dots; measured 10px past the viewport at 390px, and
   overflowing at desktop too). Fixed with
   `grid-template-columns: auto minmax(0, 1fr)`, `min-width: 0` on
   the values, and `word-break: break-all` on the code.
3. **Details button wrapped mid-word at desktop** ("Detai / ls") —
   now `white-space: nowrap`.
4. **Scan-form placeholder clipped at 390px** ("github.com/owner/
   repo or owne") — the form stacks vertically at ≤576px, so the
   full placeholder is legible and the button is full-width.
5. **No live chart in the report** — the only chart was the labelled
   "Example" in How-it-works step 3. The summary now shows a live
   severity distribution chart computed from `report.summary`:
   full text label + proportional bar + visible count per severity.
6. **Toasts covered the Genie button** — both were fixed
   bottom-right, so every toast hid "Talk to Genie" for 4.5s.
   Toasts now sit bottom-left; the page has 88px clearance below
   the footer so the fixed button never covers the last lines.
7. **Instant carousel step swap** — the How-it-works card now
   fades/slides on step change (remount via `key={howIdx}`) and the
   summary/cards fade in, all under a reduced-motion guard.

Locked in by `tests/ui-smoke.mjs` (21 checks: 390px + desktop
overflow, stacked cards, drawer containment, live-chart values and
proportions, mobile sort, single-line Details button, toast
placement, carousel step change). It runs as part of `npm test`.

## Scanning (never drop)

1. **Free, no account, no caps, no database.** This is a standalone
   product, not a cut-down trial of the business app: no sign-in, no
   tier limits, no payments, no stored data. A fix must never add an
   account wall, a cap, or a server-side store to the scan path.
2. **Scanning runs entirely in the visitor's browser.** Repo scans use
   only the unauthenticated public GitHub API plus
   `raw.githubusercontent.com`. No token, no account. Nothing is
   uploaded, stored, or tracked; fetched files and findings exist
   only in the visitor's browser tab.
3. **Bounded and honest about the bounds.** At most 25 files, 200 KB
   each, text files only. GitHub's unauthenticated limit — 60
   requests/hour per visitor's IP — applies, and the app surfaces
   GitHub's reset time when the limit is hit. A repo with no
   scannable files says so plainly instead of reporting a false
   clean bill.
4. **Fixture scorecard holds.** A synthetic high-entropy fake key in
   a fake `.env` produces a leaked-secret finding; an example key
   containing `testfake` produces none; `checkVibeFile` flags a
   committed `.env` file; a clean file produces no secret finding.
   (`tests/smoke.ts`)
5. **Same engine as the business app.** `lib/detector-patterns.json`
   and `lib/github.ts` are copied verbatim from KeySentry;
   `lib/scanner.ts` is a browser-safe port of its `lib/vibe-checks.ts`
   — same check ids, titles, severities, fixes, same `maskKey`
   (first 4 characters only), same example-key filter, same entropy
   fallback (threshold 4.5, min length 16). Fingerprints are SHA-256
   (first 16 hex chars) via WebCrypto. If the engine is updated in
   one app, the port must be checked against the other.
6. **Score policy (user, Nov 21, 2026): ≥80 is a billable confirmed
   leak, 50–79 needs review, <50 is excluded.** Genie answers from
   this policy and never invents a score. (`tests/genie-smoke.ts`)

## Privacy and masking (never drop)

1. **Keys are shown masked — first 4 characters only — everywhere:**
   on screen, in findings, in share links, in downloadable reports.
   Only masked key fragments (first 4 characters) and SHA-256
   fingerprints ever appear in a report. (`tests/smoke.ts`,
   `tests/genie-smoke.ts`)
2. **Genie never unmasks, tests, or vaults a key.** This product has
   no vault at all — deliberately. The Pillar 3 audit-event code is
   deliberately not ported; this product has no audit trail.
3. **No real keys in tests.** Every smoke test uses fixture text and
   invented fake values only.

## Timed sweep (never drop)

1. **Visitor-started only — never automatic, never on page load, no
   schedule, no cron, nothing after the page is closed.** The visitor
   picks a duration (2, 5, 10 or 15 minutes) and the areas to cover,
   presses Start; the sweep runs until the time is up or they press
   Stop.
2. **The visitor's GitHub token stays theirs.** Code search needs
   authentication, so the visitor pastes their OWN fine-grained
   personal access token (read-only, public repositories). It lives
   only in React state — and in `sessionStorage` only if they tick
   "remember in this tab" — is sent only to `api.github.com`, and
   never appears in a report, share link, or download.
3. **Paced and polite.** Search requests at most one per 2 seconds
   (GitHub allows 30 code searches a minute for authenticated
   users). On a 403/429 the sweep stops with a plain-language
   rate-limit message.
4. **Sweep results reuse the same findings list, severity summary,
   share link, and `.md` download** — and the report records the
   duration, areas, and counts.

## Fetch safety (never drop)

1. **`/api/fetch` refuses anything that isn't a public web page.**
   http/https only; refuses localhost and private / loopback /
   link-local addresses (re-checked on every redirect); at most 3
   redirects; 10-second timeout; 500 KB cap; non-text content
   refused. It stores nothing and logs no page content.
   (`tests/fetch-guard-smoke.ts`)
2. **The URL rules live in the testable module `lib/fetch-guard.ts`**
   — a safety change must land there and in its smoke test, not
   inline in the route.

## Sharing (never drop)

1. **Share links need no database.** A report is encoded as JSON →
   base64url in the URL hash (`#r=...`). Reports over ~30 KB encoded
   show a warning that the link may be too long for some apps, and
   point at the downloadable `.md` report instead.

## Genie (never drop)

1. **Talk only, English only (user, Nov 29, 2026).** No typing, no
   text input, no chips, no persisted chat history. Gemini Live
   first (`gemini-3.8-live`, free tier, ephemeral token minted by
   `/api/genie-live-token` — the key never reaches the browser),
   browser voice as fallback, plain notice when no voice path works.
   No Telugu/Gujarati replies, no language toggle.
   (`tests/genie-smoke.ts`)
2. **Live-verified Nov 29, 2026, ~7:31 p.m. EST:** with "Learn more"
   expanded, End call fully visible and clickable (panel closed on
   click); LIVE VOICE (GEMINI) pill + free-tier note present; no text
   input / chips / send. (Commits `22b0961`, `4aabc60`.)
3. **Talk is ephemeral.** Transcripts live in memory only while the
   session runs and are discarded on End, idle auto-end, or panel
   close — never written to any storage.
4. **Grounded in the app's own live data, never invented.** Answers
   quote the live scan snapshot via `getScanSnapshot`; with no report
   loaded, Genie says so plainly instead of inventing figures. No
   answer mentions typing, chips, or suggestions. Specific how-to
   questions get specific step-by-step answers, not a generic
   feature-list blurb. (`tests/genie-smoke.ts`)
5. **Stop is VISIBLE whenever voice is active** — while listening,
   while a reply is being spoken, and during Talk live. Mic button
   label reflects the real state (idle = "Tap to speak",
   "Listening…" only while actually listening).
6. **Real mic capture / voice output can only be confirmed by the
   user on his own phone — never claim voice is working from a code
   check.** (Phone-test item.)

## UI (never drop)

1. **Simple 3-step flow** (Paste a repo → scan → fix/share), each
   step with its own background image and interactive animation, plus
   a sample showing how it works — per the standing build rule for
   all apps. Mobile-fit, swipe-enabled carousel, short crisp screens.
2. **Status as of Dec 3, 2026: clean bill of health** — no open
   defects on record for this product. A new fix must not be the
   thing that breaks that record; the suite below is what holds it.

## Process rule (user, Dec 3, 2026)

New fixes must never compromise the basics. Regression test cases run
after EACH fix or any update to hold the good aspects above. The
suite is the gate: **no fix or update ships unless the regression
suite is green.**

Run it with:

```bash
npm test            # all smoke tests: scanner, fetch-guard, Genie, UI
npm run test:ui     # UI benchmark smoke only (headless Chromium)
npm run test:live   # live smoke: homepage returns 200 with the
                    # expected content on https://key-sentry-scanner.vercel.app
npm run build       # production build / typecheck
```
