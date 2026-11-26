# KeySentry Scanner

Free leaked API key scanner for public GitHub repos. A standalone product:
paste a public repo URL and it checks for leaked AI API keys and common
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
npm run build    # static export to out/ — serve with any static host, e.g. npx serve out
```

## Architecture

- **Fully static** (`output: "export"` in `next.config.ts`). There is no
  server and no API routes. The whole scan runs in the visitor's browser.
- **Fetch layer** (`lib/github.ts`): uses only the unauthenticated public
  GitHub API plus `raw.githubusercontent.com`. No token, no account.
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
