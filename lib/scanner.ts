// KeySentry Scanner — browser-safe port of the KeySentry business app's
// lib/vibe-checks.ts (Pillar 2, vibe-code security scanner).
//
// Differences from the original:
// - No node:crypto. Fingerprints use WebCrypto (crypto.subtle.digest,
//   SHA-256, first 16 hex chars) — same fingerprint format as before.
// - scanVibeFileSecrets is async (it awaits fingerprintOf).
// - The Pillar 3 audit-event section (buildVibeAuditEvents /
//   verifyVibeAuditChain) is NOT ported: this product has no audit trail,
//   no database, and no accounts.
// - The detector patterns are bundled here: DETECTOR_PATTERNS is loaded
//   from lib/detector-patterns.json (generated from the Python registry
//   by the business app's scripts/export_detector_patterns.py).
//
// Everything else is identical to the original: same check ids, titles,
// severities, plain-language fixes; same maskKey (prefix4 only); same
// isExampleKey filter; same entropy fallback (threshold 4.5, min length
// 16); same checkVibeFile config checks; same parseVibeRepoUrl
// (public GitHub only). A raw secret never leaves this module in a
// finding.

import patternsData from "./detector-patterns.json";

export type VibeSeverity = "critical" | "high" | "medium" | "low";

export interface VibeFinding {
  id: string;
  title: string;
  severity: VibeSeverity;
  file: string;
  line: number;
  evidence: string;
  fix: string;
  masked: string | null;
  fingerprint: string | null;
  provider: string | null;
  confidence: number | null;
}

export interface DetectorPattern {
  provider: string;
  cred_type: string;
  pattern: string | null;
  console_url: string;
  severity: "high" | "medium";
  requires_context: string | null;
}

export interface SecretMatch {
  provider: string;
  credType: string;
  value: string;
  start: number;
  end: number;
  consoleUrl: string;
  severity: "high" | "medium";
  via: "regex" | "context" | "entropy";
}

/** Detector patterns bundled with the app (from detector-patterns.json). */
export const DETECTOR_PATTERNS: DetectorPattern[] = (
  patternsData as { detectors: DetectorPattern[] }
).detectors;

// ---------------------------------------------------------------------------
// Masking + fingerprints (prefix4 only)
// ---------------------------------------------------------------------------

export function maskKey(value: string): string {
  return value.slice(0, 4) + "…";
}

/** SHA-256 fingerprint, first 16 hex chars — same format as the business app. */
export async function fingerprintOf(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(hash)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
}

function safeEvidence(line: string, matches: SecretMatch[]): string {
  let evidence = line.trim();
  for (const m of matches) {
    evidence = evidence.split(m.value).join(maskKey(m.value));
  }
  if (evidence.length > 160) evidence = evidence.slice(0, 160) + "…";
  return evidence;
}

// ---------------------------------------------------------------------------
// Example / test-key filter — port of detectors/registry.py is_example_key.
// Never weaken: a marked value is not a real leak.
// ---------------------------------------------------------------------------

const EXAMPLE_MARKER_SUBSTRINGS = [
  "testfake", "demofake", "deadbeef",
  "example", "changeme", "placeholder", "redacted", "sample", "dummy",
  "changethis",
];
const EXAMPLE_WORD_TOKENS = [
  "test", "fake", "demo", "mock", "xxx", "none", "null", "todo",
  "insert", "replace", "your", "here",
];
const EXAMPLE_TEST_KEY_PREFIXES = [
  "sk_test_", "pk_test_", "rk_test_", "sk-test-", "-test-", "_test_",
];
const EXAMPLE_WORD_RE = new RegExp(
  "(?:^|[^a-z0-9])(" + EXAMPLE_WORD_TOKENS.join("|") + ")(?:[^a-z0-9]|$)",
  "i",
);

export function isExampleKey(value: string): boolean {
  if (!value) return false;
  const lowered = value.toLowerCase();
  if (EXAMPLE_MARKER_SUBSTRINGS.some((m) => lowered.includes(m))) return true;
  if (EXAMPLE_TEST_KEY_PREFIXES.some((p) => lowered.includes(p))) return true;
  return EXAMPLE_WORD_RE.test(value);
}

// ---------------------------------------------------------------------------
// Secret scanning from generated patterns (port of detectors.scan_line)
// ---------------------------------------------------------------------------

export function shannonEntropy(s: string): number {
  if (!s) return 0;
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) {
    const p = c / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

const ENTROPY_THRESHOLD = 4.5;
const MIN_GENERIC_LENGTH = 16;

const PLACEHOLDER_WORDS = [
  "test", "fake", "example", "placeholder", "your-", "xxx", "dummy",
  "sample", "replace", "changeme", "todo", "none", "null", "redacted",
  "insert", "here", "demo",
];

const CONTEXT_PROVIDERS: Array<[string, string, string, string]> = [
  ["mistral", "Mistral", "API key (entropy-detected)", "https://console.mistral.ai/api-keys"],
  ["cohere", "Cohere", "API key (entropy-detected)", "https://dashboard.cohere.com/api-keys"],
  ["together", "Together AI", "API key (entropy-detected)", "https://api.together.ai/settings/api-keys"],
  ["openai", "OpenAI", "API key (entropy-detected)", "https://platform.openai.com/api-keys"],
  ["anthropic", "Anthropic", "API key (entropy-detected)", "https://console.anthropic.com/settings/keys"],
  ["gemini", "Google Gemini", "API key (entropy-detected)", "https://aistudio.google.com/api-keys"],
  ["google", "Google Gemini", "API key (entropy-detected)", "https://aistudio.google.com/api-keys"],
  ["groq", "Groq", "API key (entropy-detected)", "https://console.groq.com/keys"],
  ["openrouter", "OpenRouter", "API key (entropy-detected)", "https://openrouter.ai/keys"],
  ["deepseek", "DeepSeek", "API key (entropy-detected)", "https://platform.deepseek.com/api_keys"],
  ["xai", "xAI", "API key (entropy-detected)", "https://console.x.ai/"],
  ["perplexity", "Perplexity", "API key (entropy-detected)", "https://www.perplexity.ai/settings/api"],
  ["hugging", "Hugging Face", "API token (entropy-detected)", "https://huggingface.co/settings/tokens"],
  ["replicate", "Replicate", "API token (entropy-detected)", "https://replicate.com/account/api-tokens"],
];

const FALLBACK_RE =
  /(api[_-]?key|apikey|access[_-]?token|secret|password|passwd|auth[_-]?token|private[_-]?key)\s*[:=]\s*["']?([A-Za-z0-9_\-./+=]{16,})/gi;

function resolveOverlaps(matches: SecretMatch[]): SecretMatch[] {
  const ordered = [...matches].sort(
    (a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start),
  );
  const kept: SecretMatch[] = [];
  for (const m of ordered) {
    if (kept.some((k) => !(m.end <= k.start || m.start >= k.end))) continue;
    kept.push(m);
  }
  return kept;
}

function classifyContext(line: string): [string, string, string] {
  const low = line.toLowerCase();
  for (const [keyword, provider, credType, consoleUrl] of CONTEXT_PROVIDERS) {
    if (low.includes(keyword)) return [provider, credType, consoleUrl];
  }
  return ["Unknown (generic)", "Generic API key/token", ""];
}

function entropyFallback(line: string): SecretMatch | null {
  const re = new RegExp(FALLBACK_RE.source, "gi");
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    const value = m[2].replace(/["' ]/g, "");
    if (value.length < MIN_GENERIC_LENGTH) continue;
    if (isExampleKey(value)) continue;
    const lowered = value.toLowerCase();
    if (PLACEHOLDER_WORDS.some((w) => lowered.includes(w))) continue;
    if (shannonEntropy(value) < ENTROPY_THRESHOLD) continue;
    const [provider, credType, consoleUrl] = classifyContext(line);
    const start = m.index + m[0].indexOf(m[2]);
    return {
      provider, credType, value, start, end: start + value.length,
      consoleUrl, severity: "medium", via: "entropy",
    };
  }
  return null;
}

/** Scan one line using patterns from detector-patterns.json. */
export function scanLineWithPatterns(
  line: string,
  patterns: DetectorPattern[],
): SecretMatch[] {
  const matches: SecretMatch[] = [];
  const low = line.toLowerCase();
  for (const det of patterns) {
    if (det.pattern === null) continue;
    if (det.requires_context && !low.includes(det.requires_context)) continue;
    const re = new RegExp(det.pattern, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      const value = m[0];
      if (isExampleKey(value)) continue;
      matches.push({
        provider: det.provider,
        credType: det.cred_type,
        value,
        start: m.index,
        end: m.index + value.length,
        consoleUrl: det.console_url,
        severity: det.severity,
        via: det.requires_context ? "context" : "regex",
      });
      if (value.length === 0) re.lastIndex++;
    }
  }
  const resolved = resolveOverlaps(matches);
  if (resolved.length === 0) {
    const fallback = entropyFallback(line);
    if (fallback) resolved.push(fallback);
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Vibe config checks — TS port of vibe_checks.py (same ids/titles/severities)
// ---------------------------------------------------------------------------

function finding(
  id: string, title: string, severity: VibeSeverity,
  file: string, line: number, evidence: string, fix: string,
): VibeFinding {
  return {
    id, title, severity, file, line, evidence, fix,
    masked: null, fingerprint: null, provider: null, confidence: null,
  };
}

function baseName(path: string): string {
  return path.split("/").pop() ?? path;
}

function isEnvFile(path: string): boolean {
  const base = baseName(path);
  return base === ".env" || base.startsWith(".env.");
}

const FIREBASE_ALLOW_RE =
  /allow\s+(read|write|read\s*,\s*write|write\s*,\s*read)\s*:\s*if\s+true\b/i;

const NO_AUTH_URI_RE =
  /\b(?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql|mariadb):\/\/(?!([^/\s:@]+):([^/\s:@]+)@)[^/\s@]+\//i;

const PUBLIC_STORAGE_RES = [
  /public[\s_-]?read\b/i,
  /"?public"?\s*:\s*true/i,
  /acl\s*[:=]\s*["']?public-read["']?/i,
];

const AUTH_WORDS = [
  "auth", "verifytoken", "requireauth", "authenticate", "jwt",
  "session", "middleware", "protected", "isauthenticated", "checkauth",
  "authorize", "permission", "apikey", "api-key",
];
const HANDLER_RES = [
  /export\s+(default\s+)?(async\s+)?function\s+\w*/,
  /export\s+default\s+/,
  /\b(app|router)\.(get|post|put|patch|delete|all)\s*\(/,
  /export\s+(const|async)\s+\w+\s*=\s*(async\s*)?\(/,
];

const CORS_RES = [
  /access-control-allow-origin\s*[:=]\s*["']?\*/i,
  /origin\s*:\s*["']\*+["']/i,
  /allow_origins\s*=\s*\[[\"']\*+[\"']\]/i,
  /allow_all_origins\s*=\s*true/i,
];

const PRIVATE_IP_RE =
  /https?:\/\/(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)[0-9.]+(?::\d+)?(?:\/[^\s"']*)?/;

/** Run every vibe config check over one file's text. */
export function checkVibeFile(path: string, text: string): VibeFinding[] {
  const lines = text.split("\n");
  const findings: VibeFinding[] = [];
  const base = baseName(path).toLowerCase();

  // (b) committed .env / env files
  if (isEnvFile(path) && base !== ".env.example" && base !== ".env.sample") {
    findings.push(finding(
      "vibe-env-committed",
      "Committed .env file — secrets may be in git history",
      "high", path, 0, base,
      "Your app's secret settings file is saved in the project, so " +
      "anyone who can see the code can see the secrets. Move the " +
      "secrets into your hosting provider's settings (for example " +
      "Vercel → Settings → Environment Variables), delete the file " +
      "from the project, and add .env to .gitignore.",
    ));
  }

  // (c) Firebase open rules
  const isRulesFile =
    ["firestore.rules", "database.rules.json", "storage.rules", "firebase.json"].includes(base) ||
    base.endsWith(".rules");
  if (isRulesFile) {
    lines.forEach((line, idx) => {
      if (FIREBASE_ALLOW_RE.test(line)) {
        findings.push(finding(
          "vibe-firebase-open-rules",
          "Firebase rule lets anyone read or write your database",
          "critical", path, idx + 1, safeEvidence(line, []),
          "Your database is open to anyone on the internet. In the " +
          "Firebase console → Rules, change 'allow read: if true' " +
          "(and 'allow write: if true') to a rule that only lets " +
          "signed-in users in, for example " +
          "'allow read, write: if request.auth != null'.",
        ));
      }
    });
  }

  // (c) DB connection strings without auth + storage-public + CORS + IPs
  const isStorageFile =
    ["firebase.json", "storage.rules", "s3.json", "bucket.json", "terraform.tf", "main.tf"].includes(base) ||
    base.endsWith(".tf") || base.includes("storage") || base.includes("bucket");
  lines.forEach((line, idx) => {
    if (NO_AUTH_URI_RE.test(line)) {
      findings.push(finding(
        "vibe-db-no-auth",
        "Database connection has no username or password",
        "high", path, idx + 1, safeEvidence(line, []),
        "Your app connects to its database without a username or " +
        "password, so anyone who finds the address can open it. " +
        "In your database provider's dashboard, create a database " +
        "user with a strong password and put the full connection " +
        "address (with that username and password) in your " +
        "hosting provider's secret settings — never in the code.",
      ));
    }
    if (isStorageFile && PUBLIC_STORAGE_RES.some((rx) => rx.test(line)) && !FIREBASE_ALLOW_RE.test(line)) {
      findings.push(finding(
        "vibe-storage-public",
        "Storage bucket is set to public read",
        "high", path, idx + 1, safeEvidence(line, []),
        "Your file storage is set so anyone on the internet can " +
        "read the files in it. In your storage provider's " +
        "settings, turn off public access and only let signed-in " +
        "users (or signed links) open files.",
      ));
    }
    if (CORS_RES.some((rx) => rx.test(line))) {
      findings.push(finding(
        "vibe-cors-wildcard",
        "Any website may call your API (CORS allows *)",
        "medium", path, idx + 1, safeEvidence(line, []),
        "Your app tells browsers that any website on the internet " +
        "may call its API. Change the allowed website list to " +
        "just your own site's address (for example " +
        "https://your-app.com) instead of '*'.",
      ));
    }
    if (PRIVATE_IP_RE.test(line)) {
      findings.push(finding(
        "vibe-hardcoded-internal-url",
        "Hardcoded internal address in the code",
        "low", path, idx + 1, safeEvidence(line, []),
        "The code contains a private network address (something " +
        "like 192.168.x.x) that only works inside one office or " +
        "home network. Move the address into your hosting " +
        "provider's settings so the app works everywhere and the " +
        "internal address is not published with the code.",
      ));
    }
  });

  // (d) HEURISTIC: API route with no auth reference (one finding per file)
  const lowPath = path.replace(/\\/g, "/").toLowerCase();
  const isApiFile =
    lowPath.includes("/api/") || lowPath.includes("/routes/") ||
    lowPath.startsWith("api/") || lowPath.startsWith("routes/") ||
    base.includes("route.") || base.includes("handler");
  if (isApiFile && /\.(js|jsx|ts|tsx|py)$/.test(base)) {
    const hasHandler = HANDLER_RES.some((rx) => rx.test(text));
    if (hasHandler) {
      const squashed = text.toLowerCase().replace(/[^a-z0-9]+/g, "");
      const hasAuth = AUTH_WORDS.some((w) => squashed.includes(w));
      if (!hasAuth) {
        let firstHandler = 0;
        for (let i = 0; i < lines.length; i++) {
          if (HANDLER_RES.some((rx) => rx.test(lines[i]))) { firstHandler = i + 1; break; }
        }
        findings.push(finding(
          "vibe-api-no-auth",
          "API route shows no sign-in check (heuristic — please verify)",
          "medium", path, firstHandler, base,
          "This check is only a heuristic guess: it could not see any sign-in check " +
          "in this API file, so the endpoint may be open to anyone. Ask " +
          "your developer (or the AI tool that built the app) to confirm " +
          "the endpoint checks that the caller is signed in before it " +
          "returns or changes any data.",
        ));
      }
    }
  }

  const order: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
  findings.sort(
    (a, b) => order[a.severity] - order[b.severity] ||
      a.file.localeCompare(b.file) || a.line - b.line,
  );
  return findings;
}

/** Scan one file's text for leaked secrets (patterns from JSON). Async: fingerprints use WebCrypto. */
export async function scanVibeFileSecrets(
  path: string,
  text: string,
  patterns: DetectorPattern[],
): Promise<VibeFinding[]> {
  const findings: VibeFinding[] = [];
  const seen = new Set<string>();
  const lines = text.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    for (const m of scanLineWithPatterns(lines[idx], patterns)) {
      if (seen.has(m.value)) continue;
      seen.add(m.value);
      findings.push({
        id: "vibe-leaked-secret",
        title: `Leaked ${m.provider} ${m.credType}`,
        severity: m.severity,
        file: path,
        line: idx + 1,
        evidence: safeEvidence(lines[idx], [m]),
        fix:
          "This secret key is visible in the code — anyone who sees the " +
          "project can copy it and use it as you. Revoke it now at " +
          `${m.consoleUrl || "the provider console"} and issue a new one, ` +
          "then take it out of the code (and out of git history) and " +
          "store the new key in your hosting provider's secret " +
          "settings instead.",
        masked: maskKey(m.value),
        fingerprint: await fingerprintOf(m.value),
        provider: m.provider,
        confidence: null,
      });
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Repo URL validation — public GitHub only
// ---------------------------------------------------------------------------

/**
 * Accept "owner/repo" or a full https://github.com/owner/repo URL.
 * Reject anything else: other hosts, extra path segments (e.g. /tree/...),
 * ssh URLs, and empty input. A URL with extra segments looks private or
 * is not a repo root, so it is rejected rather than guessed at.
 */
export function parseVibeRepoUrl(
  input: string,
): { owner: string; repo: string } | null {
  const trimmed = input.trim().replace(/\/$/, "");
  if (!trimmed) return null;
  const full = trimmed.match(
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/,
  );
  if (full) return { owner: full[1], repo: full[2] };
  const short = trimmed.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  // Bare owner/repo: reject when the owner looks like a domain
  // ("example.com/foo" is not a repo slug).
  if (short && !short[1].includes(".")) return { owner: short[1], repo: short[2] };
  return null;
}
