# KeySentry Scanner

Free leaked API key scanner for public GitHub repos, plus a user-started
Timed sweep across public code and websites. A standalone product: paste
a public repo URL and it checks for leaked AI API keys and common
vibe-code security mistakes, with plain-language fixes. Keys are shown
masked (first 4 characters only).

## How it differs from the KeySentry business app

| | KeySentry Scanner (this app) | KeySentry business app |
|---|---|---|
| What it does | Free public-repo scans + shareable reports | Full leaked-key platform |
| Accounts | None | Team accounts / roles |
| Caps | None | Free/paid tier limits |
| Database | None | Postgres (vault, fingerprints, audit) |
| Payments | None | Stripe (Maker/Starter/Premium/…) |
| Email alerts | None | Resend alerts |
| Vault | None | Encrypted admin-only vault |
| MCP server | None | Read-only MCP server |
| Audits / monitoring | None | Identity audits, fingerprint monitoring |

The business app lives in `~/workspace/key-sentry/` (repo
`Rtumma756/key-sentry`). This app shares only the scan engine with it:
`lib/detector-patterns.json` and `lib/github.ts` are copied verbatim, and
`lib/scanner.ts` is a browser-safe port of its `lib/vibe-checks.ts`.

## Run it

```bash
npm install
npm run dev      # http://localhost:3000
npm run build    # normal Next.js build (.next) — serve with `npm run start`
```

## Timed sweep

A second mode on the same page, started by the visitor only — never
automatic, never on page load, no schedule, no cron, nothing after the
page is closed. The visitor picks a duration (2, 5, 10 or 15 minutes)
and the areas to cover, presses Start, and the sweep runs until the
time is up or they press Stop. Results reuse the same findings list,
severity summary, share link, and `.md` download (the report records
the duration, areas, and counts).

- **GitHub public code** — searches public code via GitHub's code
  search API for the literal key prefixes from `DETECTOR_PATTERNS`
  (`sk-proj-`, `sk-ant-api03-`, `gsk_`, `hf_`, `r8_`, …). Code search
  needs authentication, so the visitor pastes their OWN fine-grained
  personal access token (read-only, public repositories). The token
  lives only in React state — and in `sessionStorage` only if they tick
  "remember in this tab" — is sent only to `api.github.com`, and never
  appears in a report, share link, or download. Search requests are
  paced at most one per 2 seconds (GitHub allows 30 code searches a
  minute for authenticated users). On a 403/429 the sweep stops with a
  plain-language rate-limit message. Each search hit's file is fetched
  from `raw.githubusercontent.com` and scanned with the same engine.
- **Public websites** — the visitor lists public website URLs (one per
  line). Browsers block cross-site reads (CORS), so each page is
  fetched through `GET /api/fetch?url=…`, which returns text only.
  The route (`app/api/fetch/route.ts`) allows http/https only, refuses
  localhost and private / loopback / link-local addresses (re-checked
  on every redirect), follows at most 3 redirects, times out after 10
  seconds, caps the response at 500 KB, and refuses non-text content.
  It stores nothing and logs no page content. The URL rules live in
  the testable module `lib/fetch-guard.ts`.

## Architecture

- **Normal Next.js app** (no `output: "export"` — the `/api/fetch`
  route needs a server function). No environment variables are needed
  for scanning. Voice only: `GEMINI_API_KEY` (optional) enables the
  Genie Talk live voice — without it, Talk falls back to the browser
  voice and says so.
- **Genie (Talk only)** (`components/Genie.tsx`, `lib/genie.ts`,
  `lib/genie-live.ts`): a voice-only helper — no text input, no typed
  messages, no chips, no persisted chat history. Gemini Live first
  (model `gemini-3.8-live`, free tier, ephemeral token minted by
  `app/api/genie-live-token/route.ts` — the key never reaches the
  browser), browser voice as fallback, and a plain notice when no
  voice path works. Grounding is the Live snapshot + the
  `getScanSnapshot` function tool, fed by the app's own live data
  (scan report, score policy, shareable reports, timed sweep). Talk
  conversations are ephemeral: transcripts live in memory only while
  the session runs and are discarded on End, idle auto-end, or panel
  close — never written to any storage. Cloud TTS fallback for spoken
  replies is `app/api/genie-tts/route.ts` (English only).
- **Repo scan** (`lib/github.ts` + `lib/scanner.ts`): runs entirely in
  the visitor's browser, using only the unauthenticated public GitHub
  API plus `raw.githubusercontent.com`. No token, no account.
  - GitHub's unauthenticated limit — **60 requests/hour per visitor's IP**
    — applies. The app surfaces GitHub's reset time when the limit is hit.
  - Bounded: at most 25 files, 200 KB each, text files only.
- **Scan engine** (`lib/scanner.ts`): port of the business app's
  `lib/vibe-checks.ts`. Same check ids, titles, severities, and fixes;
  same `maskKey` (first 4 characters only); same example-key filter; same
  entropy fallback (threshold 4.5, min length 16). Fingerprints are
  SHA-256 (first 16 hex chars) via WebCrypto (`crypto.subtle.digest`)
  instead of `node:crypto`, so `scanVibeFileSecrets` is async.
  The Pillar 3 audit-event code is deliberately not ported — this product
  has no audit trail.
- **Share links**: a report is encoded as JSON → base64url in the URL hash
  (`#r=...`), so a report can be shared with a link and no database is
  needed. Reports over ~30 KB encoded show a warning that the link may be
  too long for some apps, and point at the downloadable `.md` report
  instead.
- **Privacy**: nothing is uploaded, stored, or tracked. Fetched repo files
  and findings exist only in the visitor's browser tab. Only masked key
  fragments (first 4 characters) and SHA-256 fingerprints ever appear in
  a report.

## Smoke test

```bash
npx tsc lib/scanner.ts tests/smoke.ts --outDir /tmp/scanner-smoke \
  --module commonjs --target es2022 --resolveJsonModule \
  --esModuleInterop --skipLibCheck
cp lib/detector-patterns.json /tmp/scanner-smoke/lib/
node /tmp/scanner-smoke/tests/smoke.js
```

The smoke test checks, on fixture text only (never a real key):
a synthetic high-entropy fake key in a fake `.env` produces a
leaked-secret finding, an example key containing `testfake` produces none,
and `checkVibeFile` flags a committed `.env` file.

```bash
npx tsc lib/fetch-guard.ts tests/fetch-guard-smoke.ts --outDir /tmp/fetch-guard-smoke \
  --module commonjs --target es2022 --esModuleInterop --skipLibCheck
node /tmp/fetch-guard-smoke/tests/fetch-guard-smoke.js
```

The fetch-guard smoke test checks the `/api/fetch` URL rules with no
network: `https://example.com` is allowed; `localhost`, `127.0.0.1`,
`192.168.1.1`, `10.0.0.5`, `169.254.169.254`, and `ftp://example.com`
are all refused.

```bash
npx tsc lib/genie.ts tests/genie-smoke.ts --outDir /tmp/genie-smoke \
  --module commonjs --target es2022 --resolveJsonModule \
  --esModuleInterop --skipLibCheck
node /tmp/genie-smoke/tests/genie-smoke.js
```

The Genie smoke test checks, on a fixture report only (never a real
key): results answers quote the report's real numbers with keys masked
(prefix4 only), provider questions answer from that finding, the score
policy is 80+ billable / 50–79 review / under 50 excluded, no-report
answers stay honest instead of inventing figures, and no answer
mentions typing, chips, or suggestions (Talk only) or any non-English
script.
