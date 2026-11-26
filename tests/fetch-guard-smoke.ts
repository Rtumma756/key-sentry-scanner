// Smoke test for lib/fetch-guard.ts — URL allow/block rules only, no
// network. Run: see README.md. Exits non-zero on any failed check.
// Never includes a real token or credential.

import { checkFetchUrl } from "../lib/fetch-guard";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  // eslint-disable-next-line no-console
  console.log(`${ok ? "PASS" : "FAIL"} — ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures++;
}

function main() {
  // Allowed: plain public https/http.
  check("allow https://example.com", checkFetchUrl("https://example.com").ok);
  check(
    "allow http://example.com/path?q=1",
    checkFetchUrl("http://example.com/path?q=1").ok,
  );
  check(
    "allow https://sub.example.org:8443/x",
    checkFetchUrl("https://sub.example.org:8443/x").ok,
  );

  // Blocked: localhost and loopback.
  check("block http://localhost:3000", !checkFetchUrl("http://localhost:3000").ok);
  check("block http://localhost/", !checkFetchUrl("http://localhost/").ok);
  check("block https://localhost/", !checkFetchUrl("https://localhost/").ok);
  check("block http://127.0.0.1/", !checkFetchUrl("http://127.0.0.1/").ok);
  check("block http://127.0.0.1:8080/x", !checkFetchUrl("http://127.0.0.1:8080/x").ok);
  check("block http://[::1]/", !checkFetchUrl("http://[::1]/").ok);

  // Blocked: private ranges.
  check("block http://192.168.1.1/", !checkFetchUrl("http://192.168.1.1/").ok);
  check("block http://10.0.0.5/", !checkFetchUrl("http://10.0.0.5/").ok);
  check("block http://172.16.5.4/", !checkFetchUrl("http://172.16.5.4/").ok);
  check("block http://172.31.255.1/", !checkFetchUrl("http://172.31.255.1/").ok);
  check("block http://0.0.0.0/", !checkFetchUrl("http://0.0.0.0/").ok);

  // Blocked: link-local (cloud metadata address) and non-http(s).
  check("block http://169.254.169.254/", !checkFetchUrl("http://169.254.169.254/").ok);
  check("block ftp://example.com", !checkFetchUrl("ftp://example.com").ok);
  check("block file:///etc/passwd", !checkFetchUrl("file:///etc/passwd").ok);

  // Blocked: nonsense, and allowed: public IP just outside private ranges.
  check("block not-a-url", !checkFetchUrl("not-a-url").ok);
  check("block empty", !checkFetchUrl("   ").ok);
  check("allow http://8.8.8.8/", checkFetchUrl("http://8.8.8.8/").ok);
  check("allow http://172.15.0.1/", checkFetchUrl("http://172.15.0.1/").ok);
  check("allow http://172.32.0.1/", checkFetchUrl("http://172.32.0.1/").ok);

  if (failures > 0) {
    // eslint-disable-next-line no-console
    console.log(`${failures} check(s) failed.`);
    process.exit(1);
  }
  // eslint-disable-next-line no-console
  console.log("FETCH-GUARD SMOKE OK");
}

main();
