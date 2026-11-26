// Smoke test for lib/scanner.ts — fixture text only, never a real key.
// Run: see README.md. Exits non-zero on any failed check.

import {
  DETECTOR_PATTERNS,
  checkVibeFile,
  fingerprintOf,
  maskKey,
  scanVibeFileSecrets,
} from "../lib/scanner";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  // eslint-disable-next-line no-console
  console.log(`${ok ? "PASS" : "FAIL"} — ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures++;
}

async function main() {
  // 1. A synthetic high-entropy fake key in a fake .env must produce a
  //    leaked-secret finding. The value is invented for this test and is
  //    not a real credential.
  const fakeKey = "sk-proj-" + "Qw7xK9mZ2vB4nR8tY5uP3sA6dF1gH0jL";
  const envText = `OPENAI_API_KEY=${fakeKey}\nDEBUG=true\n`;
  const secretFindings = await scanVibeFileSecrets(
    ".env",
    envText,
    DETECTOR_PATTERNS,
  );
  check(
    "fake high-entropy key produces a leaked-secret finding",
    secretFindings.length >= 1 &&
      secretFindings[0].id === "vibe-leaked-secret",
    `${secretFindings.length} finding(s)`,
  );
  if (secretFindings.length >= 1) {
    const f = secretFindings[0];
    check("masked value is prefix4 only", f.masked === "sk-p…", f.masked ?? "null");
    check(
      "fingerprint is 16 hex chars",
      /^[0-9a-f]{16}$/.test(f.fingerprint ?? ""),
      f.fingerprint ?? "null",
    );
    check(
      "evidence does not contain the full key",
      !f.evidence.includes(fakeKey),
    );
    check(
      "fingerprint matches WebCrypto SHA-256 first-16",
      f.fingerprint === (await fingerprintOf(fakeKey)),
    );
  }

  // 2. An example key containing "testfake" must be filtered out.
  const exampleText = `OPENAI_API_KEY=sk-proj-testfake-AbCdEfGhIjKlMnOpQrStUvWx\n`;
  const exampleFindings = await scanVibeFileSecrets(
    ".env",
    exampleText,
    DETECTOR_PATTERNS,
  );
  check(
    "example key with testfake produces no finding",
    exampleFindings.length === 0,
    `${exampleFindings.length} finding(s)`,
  );

  // 3. checkVibeFile flags a committed .env file.
  const configFindings = checkVibeFile(".env", envText);
  check(
    "committed .env file is flagged",
    configFindings.some((f) => f.id === "vibe-env-committed"),
    configFindings.map((f) => f.id).join(", ") || "none",
  );

  // 4. A clean file produces nothing.
  const cleanFindings = await scanVibeFileSecrets(
    "app.ts",
    `export const hello = "world";\n`,
    DETECTOR_PATTERNS,
  );
  check("clean file produces no secret finding", cleanFindings.length === 0);

  // 5. maskKey helper behaves as specified.
  check("maskKey prefix4", maskKey("abcdef") === "abcd…", maskKey("abcdef"));

  if (failures > 0) {
    // eslint-disable-next-line no-console
    console.log(`${failures} check(s) failed.`);
    process.exit(1);
  }
  // eslint-disable-next-line no-console
  console.log("All smoke checks passed.");
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error("Smoke test crashed:", err);
  process.exit(1);
});
