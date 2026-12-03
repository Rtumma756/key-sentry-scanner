// Live smoke check for the deployed KeySentry Scanner app —
// QUALITY-BAR.md regression gate, live half.
//
//   node tests/live-smoke.mjs   (also via `npm run test:live`)
//
// Hits the production URL only (read-only GET, no data written, no
// keys sent). Exits non-zero on any failed check. Requires network
// access to https://key-sentry-scanner.vercel.app.
//
// Checks: homepage returns 200 and carries the expected content
// (free scan promise, 25 files / 200 KB bounds, 60 requests/hour
// limit stated, keys stay masked).

const BASE = process.env.SCANNER_URL ?? "https://key-sentry-scanner.vercel.app";

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} — ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures++;
}

const res = await fetch(`${BASE}/`, { redirect: "follow" });
const text = await res.text();

check("homepage returns 200", res.status === 200, `HTTP ${res.status}`);
check("homepage promises a free scan", /free/i.test(text));
check("homepage states the 25-file / 200 KB bounds", /25 files, 200 KB each/i.test(text));
check("homepage states the 60-requests-an-hour GitHub limit", /60 requests an hour/i.test(text));
check("homepage says keys stay masked", /keys stay masked/i.test(text));

if (failures > 0) {
  console.error(`LIVE SMOKE FAILED: ${failures} check(s) failed`);
  process.exit(1);
}
console.log("LIVE SMOKE OK");
