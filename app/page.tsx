"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { fetchRepoFiles, type RepoScanProgress } from "../lib/github";
import {
  DETECTOR_PATTERNS,
  checkVibeFile,
  parseVibeRepoUrl,
  scanVibeFileSecrets,
  type VibeFinding,
  type VibeSeverity,
} from "../lib/scanner";

// ---------------------------------------------------------------------------
// Report shape — the same JSON is shared via the URL hash and the .md download
// ---------------------------------------------------------------------------

interface SeveritySummary {
  critical: number;
  high: number;
  medium: number;
  low: number;
  total: number;
}

interface SweepMeta {
  durationMinutes: number;
  areas: string[];
  queriesDone: number;
  reposChecked: number;
  filesChecked: number;
  stoppedReason: string;
}

interface ScanReport {
  repoUrl: string;
  summary: SeveritySummary;
  findings: VibeFinding[];
  filesScanned: number;
  scannedAt: string;
  sweep?: SweepMeta;
}

const SEVERITY_ORDER: Record<VibeSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

// Bootstrap badge colour for each severity (Bootstrap has no
// "critical" or "high" — danger red and warning amber are the match).
const SEVERITY_BADGE: Record<VibeSeverity, string> = {
  critical: "danger",
  high: "warning",
  medium: "primary",
  low: "success",
};

// A share link much longer than this may be refused or truncated by some
// apps and browsers, so we warn and point at the download instead.
const SHARE_LINK_LIMIT = 30000;

function summarize(findings: VibeFinding[]): SeveritySummary {
  const summary: SeveritySummary = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    total: findings.length,
  };
  for (const f of findings) summary[f.severity] += 1;
  return summary;
}

function sortFindings(findings: VibeFinding[]): VibeFinding[] {
  return [...findings].sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      a.file.localeCompare(b.file) ||
      a.line - b.line,
  );
}

/** Dedupe leaked-secret findings across files by fingerprint; keep the first. */
function dedupeFindings(findings: VibeFinding[]): VibeFinding[] {
  const seenFingerprints = new Set<string>();
  const out: VibeFinding[] = [];
  for (const f of findings) {
    if (f.id === "vibe-leaked-secret" && f.fingerprint) {
      if (seenFingerprints.has(f.fingerprint)) continue;
      seenFingerprints.add(f.fingerprint);
    }
    out.push(f);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Share-link encoding: report JSON -> base64url in the URL hash (#r=...)
// ---------------------------------------------------------------------------

function encodeReport(report: ScanReport): string {
  const bytes = new TextEncoder().encode(JSON.stringify(report));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function decodeReport(encoded: string): ScanReport | null {
  try {
    const base64 = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(base64);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof (parsed as ScanReport).repoUrl !== "string" ||
      !Array.isArray((parsed as ScanReport).findings) ||
      typeof (parsed as ScanReport).filesScanned !== "number" ||
      typeof (parsed as ScanReport).scannedAt !== "string"
    ) {
      return null;
    }
    return parsed as ScanReport;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Markdown report download
// ---------------------------------------------------------------------------

function reportToMarkdown(report: ScanReport): string {
  const lines: string[] = [
    `# KeySentry Scanner report`,
    ``,
    `- **Repository:** ${report.repoUrl}`,
    `- **Scanned:** ${report.scannedAt}`,
    `- **Files scanned:** ${report.filesScanned}`,
    ...(report.sweep
      ? [
          `- **Mode:** Timed sweep (${report.sweep.durationMinutes} minutes)`,
          `- **Areas:** ${report.sweep.areas.join(", ")}`,
          `- **Code-search queries:** ${report.sweep.queriesDone}`,
          `- **Repos checked:** ${report.sweep.reposChecked}`,
          `- **Stopped:** ${report.sweep.stoppedReason}`,
        ]
      : []),
    ``,
    `## Summary`,
    ``,
    `- Total findings: ${report.summary.total}`,
    `- Critical: ${report.summary.critical}`,
    `- High: ${report.summary.high}`,
    `- Medium: ${report.summary.medium}`,
    `- Low: ${report.summary.low}`,
    ``,
  ];
  if (report.findings.length === 0) {
    lines.push(`No issues found in the scanned files.`, ``);
  } else {
    lines.push(`## Findings`, ``);
    for (const f of report.findings) {
      lines.push(
        `### [${f.severity}] ${f.title}`,
        ``,
        `- **File:** ${f.file}${f.line ? `:${f.line}` : ""}`,
        ...(f.masked ? [`- **Key (masked):** \`${f.masked}\``] : []),
        ...(f.fingerprint ? [`- **Fingerprint:** \`${f.fingerprint}\``] : []),
        ...(f.evidence ? [`- **Evidence:** \`${f.evidence}\``] : []),
        ``,
        `${f.fix}`,
        ``,
      );
    }
  }
  lines.push(
    `---`,
    ``,
    `Keys are shown masked (first 4 characters only) and never leave your browser. ` +
      `Generated by KeySentry Scanner — free, no account, no limits.`,
    ``,
  );
  return lines.join("\n");
}

function downloadText(filename: string, text: string, mime: string) {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// ---------------------------------------------------------------------------
// Timed sweep
//
// User-started only — never automatic, never on page load, no schedule,
// no cron. The visitor picks a duration (2/5/10/15 minutes) and the
// areas to cover, presses Start, and the sweep runs until the time is
// up or they press Stop. Closing the page ends it.
//
// GitHub public code: GitHub's code search API needs authentication,
// so the visitor supplies their OWN fine-grained personal access token
// (read-only, public repositories). The token lives only in React state
// — and in sessionStorage only if the visitor ticks "remember in this
// tab" — and is sent only to api.github.com. It is never logged, never
// stored by the app, and never appears in a report or share link.
// Search queries are the literal prefixes from DETECTOR_PATTERNS
// (sk-proj-, sk-ant-api03-, gsk_, …). Search requests are paced at most
// one per 2 seconds (GitHub allows 30 code-search requests a minute
// for authenticated users).
//
// Public websites: browsers block cross-site reads (CORS), so the page
// is fetched through the app's /api/fetch route, which returns text
// only and stores nothing (see app/api/fetch/route.ts).
// ---------------------------------------------------------------------------

const SWEEP_DURATIONS = [2, 5, 10, 15] as const;
type SweepDuration = (typeof SWEEP_DURATIONS)[number];

const AREA_GITHUB = "GitHub public code";
const AREA_WEBSITES = "Public websites";

const GH_TOKEN_SESSION_KEY = "keysentry-gh-token";

function formatCountdown(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Leading run of regex-literal characters in a detector pattern. */
function literalPrefix(pattern: string | null): string | null {
  if (!pattern) return null;
  const m = pattern.match(/^[A-Za-z0-9._-]+/);
  return m ? m[0] : null;
}

/**
 * Code-search queries for the sweep, derived from DETECTOR_PATTERNS.
 * Skipped: patterns with no literal prefix (Together AI's 64-hex
 * pattern; Mistral/Cohere are entropy-only), and "sk-" alone, which is
 * too broad — legacy OpenAI and DeepSeek keys share it, so searching
 * it would flood the results. Those keys are still detected by the
 * scanner in any file the sweep fetches.
 */
const SWEEP_QUERIES: string[] = (() => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const det of DETECTOR_PATTERNS) {
    const prefix = literalPrefix(det.pattern);
    if (!prefix || prefix === "sk-") continue;
    if (seen.has(prefix)) continue;
    seen.add(prefix);
    out.push(prefix);
  }
  return out;
})();

interface CodeSearchItem {
  path: string;
  repository: { full_name: string; default_branch: string };
}

interface CodeSearchResponse {
  items?: CodeSearchItem[];
}

interface SweepRuntime {
  cancelled: boolean;
  done: boolean;
  controller: AbortController | null;
  timer: ReturnType<typeof setInterval> | null;
  findings: VibeFinding[];
  fingerprints: Set<string>;
  configKeys: Set<string>;
  filesChecked: number;
  repos: Set<string>;
  queriesDone: number;
  startedAt: number;
  durationMs: number;
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function Home() {
  const [repoInput, setRepoInput] = useState("");
  const [phase, setPhase] = useState<"idle" | "scanning" | "error">("idle");
  const [progress, setProgress] = useState<RepoScanProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<ScanReport | null>(null);
  const [sharedView, setSharedView] = useState(false);
  const [badLink, setBadLink] = useState(false);
  const [copied, setCopied] = useState(false);
  const [shareTooLong, setShareTooLong] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  // --- Timed sweep state ---
  const [mode, setMode] = useState<"repo" | "sweep">("repo");
  const [durationMin, setDurationMin] = useState<SweepDuration>(5);
  const [areaGithub, setAreaGithub] = useState(true);
  const [areaWebsites, setAreaWebsites] = useState(false);
  const [ghToken, setGhToken] = useState("");
  const [rememberToken, setRememberToken] = useState(false);
  const [websiteInput, setWebsiteInput] = useState("");
  const [sweepRunning, setSweepRunning] = useState(false);
  const [sweepElapsedMs, setSweepElapsedMs] = useState(0);
  const [sweepFiles, setSweepFiles] = useState(0);
  const [sweepRepos, setSweepRepos] = useState(0);
  const [sweepQueries, setSweepQueries] = useState(0);
  const [sweepFindingsCount, setSweepFindingsCount] = useState(0);
  const [sweepError, setSweepError] = useState<string | null>(null);
  const sweepRef = useRef<SweepRuntime>({
    cancelled: false,
    done: false,
    controller: null,
    timer: null,
    findings: [],
    fingerprints: new Set(),
    configKeys: new Set(),
    filesChecked: 0,
    repos: new Set(),
    queriesDone: 0,
    startedAt: 0,
    durationMs: 0,
  });

  // On load, render a shared report from the URL hash (#r=...).
  useEffect(() => {
    if (!window.location.hash.startsWith("#r=")) return;
    const decoded = decodeReport(window.location.hash.slice(3));
    if (decoded) {
      decoded.findings = sortFindings(decoded.findings);
      setReport(decoded);
      setSharedView(true);
      if (decoded.sweep) setMode("sweep");
    } else {
      setBadLink(true);
    }
  }, []);

  // Restore a remembered GitHub token for this tab only (sessionStorage).
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(GH_TOKEN_SESSION_KEY);
      if (saved) {
        setGhToken(saved);
        setRememberToken(true);
      }
    } catch {
      // Storage unavailable — the token field just starts empty.
    }
  }, []);

  useEffect(() => {
    try {
      if (rememberToken && ghToken) {
        sessionStorage.setItem(GH_TOKEN_SESSION_KEY, ghToken);
      } else if (!rememberToken) {
        sessionStorage.removeItem(GH_TOKEN_SESSION_KEY);
      }
    } catch {
      // Storage unavailable — ignore.
    }
  }, [rememberToken, ghToken]);

  // Stop any running sweep if the page is left.
  useEffect(() => {
    return () => {
      const ref = sweepRef.current;
      ref.cancelled = true;
      if (ref.timer) clearInterval(ref.timer);
      ref.controller?.abort();
    };
  }, []);

  const runScan = useCallback(async () => {
    const parsed = parseVibeRepoUrl(repoInput);
    if (!parsed) {
      setError(
        "Provide a public GitHub repo — paste a github.com/owner/repo link, or just owner/repo.",
      );
      setPhase("error");
      return;
    }
    setError(null);
    setReport(null);
    setSharedView(false);
    setCopied(false);
    setShareTooLong(false);
    setPhase("scanning");
    setProgress({ stage: "Looking up the repo…", filesFetched: 0, filesTotal: 0 });
    try {
      const files = await fetchRepoFiles(parsed.owner, parsed.repo, (p) =>
        setProgress(p),
      );
      const allFindings: VibeFinding[] = [];
      for (const file of files) {
        const secrets = await scanVibeFileSecrets(
          file.name,
          file.text,
          DETECTOR_PATTERNS,
        );
        const configs = checkVibeFile(file.name, file.text);
        allFindings.push(...secrets, ...configs);
      }
      const findings = sortFindings(dedupeFindings(allFindings));
      const repoUrl = `https://github.com/${parsed.owner}/${parsed.repo}`;
      setReport({
        repoUrl,
        summary: summarize(findings),
        findings,
        filesScanned: files.length,
        scannedAt: new Date().toISOString(),
      });
      setPhase("idle");
      setProgress(null);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Something went wrong.";
      // fetch() network failures surface as a bare TypeError.
      setError(
        message === "Failed to fetch" || err instanceof TypeError
          ? "Couldn't reach GitHub. Check your connection and try again."
          : message,
      );
      setPhase("error");
      setProgress(null);
    }
  }, [repoInput]);

  // --- Timed sweep engine ---

  /** Scan one fetched file/page and fold its findings into the sweep. */
  const scanAndCollect = useCallback(
    async (displayName: string, text: string, sourceLabel: string) => {
      const ref = sweepRef.current;
      const secrets = await scanVibeFileSecrets(
        displayName,
        text,
        DETECTOR_PATTERNS,
      );
      const configs = checkVibeFile(displayName, text);
      const kept: VibeFinding[] = [];
      for (const f of [...secrets, ...configs]) {
        if (f.id === "vibe-leaked-secret" && f.fingerprint) {
          if (ref.fingerprints.has(f.fingerprint)) continue;
          ref.fingerprints.add(f.fingerprint);
        } else {
          const key = `${f.id}|${f.file}|${f.line}`;
          if (ref.configKeys.has(key)) continue;
          ref.configKeys.add(key);
        }
        // Rewrite the file label so the report shows where it came from.
        kept.push({ ...f, file: sourceLabel });
      }
      ref.filesChecked += 1;
      setSweepFiles(ref.filesChecked);
      if (kept.length > 0) {
        ref.findings.push(...kept);
        setSweepFindingsCount(ref.findings.length);
      }
    },
    [],
  );

  /** GitHub code-search worker: cycles the literal-prefix queries. */
  const runGithubSweep = useCallback(
    async (token: string, signal: AbortSignal) => {
      const ref = sweepRef.current;
      let qi = 0;
      while (!ref.cancelled) {
        const q = SWEEP_QUERIES[qi % SWEEP_QUERIES.length];
        qi++;
        const res = await fetch(
          `https://api.github.com/search/code?q=${encodeURIComponent(q)}&per_page=10`,
          {
            headers: {
              Accept: "application/vnd.github+json",
              Authorization: `Bearer ${token}`,
            },
            signal,
          },
        );
        ref.queriesDone += 1;
        setSweepQueries(ref.queriesDone);
        if (res.status === 401) {
          throw new Error(
            "That GitHub token was rejected — check it is a fine-grained token with public-repository read access.",
          );
        }
        if (res.status === 403 || res.status === 429) {
          const reset = res.headers.get("x-ratelimit-reset");
          const when = reset
            ? ` It resets around ${new Date(Number(reset) * 1000).toLocaleTimeString()}.`
            : "";
          throw new Error(
            `GitHub rate limit reached — try again later.${when}`,
          );
        }
        if (!res.ok) {
          throw new Error(`GitHub code search failed (HTTP ${res.status}).`);
        }
        const data = (await res.json()) as CodeSearchResponse;
        for (const item of data.items ?? []) {
          if (ref.cancelled) return;
          const repoFull = item.repository.full_name;
          const branch = item.repository.default_branch;
          const rawUrl = `https://raw.githubusercontent.com/${repoFull}/${branch}/${item.path}`;
          try {
            const fileRes = await fetch(rawUrl, { signal });
            if (!fileRes.ok) continue;
            const text = await fileRes.text();
            if (new TextEncoder().encode(text).length > 200 * 1024) continue;
            ref.repos.add(repoFull);
            setSweepRepos(ref.repos.size);
            await scanAndCollect(
              item.path,
              text,
              `${repoFull}/${item.path}`,
            );
          } catch {
            // Skip unreadable files and keep going.
            continue;
          }
        }
        // Pace the searches: at most one per 2 seconds.
        try {
          await sleep(2000, signal);
        } catch {
          return;
        }
      }
    },
    [scanAndCollect],
  );

  /** Public-websites worker: cycles the visitor's URLs via /api/fetch. */
  const runWebsiteSweep = useCallback(
    async (urls: string[], signal: AbortSignal) => {
      const ref = sweepRef.current;
      let i = 0;
      while (!ref.cancelled) {
        const url = urls[i % urls.length];
        i++;
        try {
          const res = await fetch(
            `/api/fetch?url=${encodeURIComponent(url)}`,
            { signal },
          );
          if (!res.ok) continue;
          const text = await res.text();
          await scanAndCollect(url, text, url);
        } catch {
          // Skip a failed fetch and keep going.
          continue;
        }
        try {
          await sleep(1000, signal);
        } catch {
          return;
        }
      }
    },
    [scanAndCollect],
  );

  const finishSweep = useCallback(
    (reason: string) => {
      const ref = sweepRef.current;
      if (ref.done) return;
      ref.done = true;
      ref.cancelled = true;
      if (ref.timer) {
        clearInterval(ref.timer);
        ref.timer = null;
      }
      ref.controller?.abort();
      const findings = sortFindings(ref.findings);
      const areas: string[] = [];
      if (areaGithub) areas.push(AREA_GITHUB);
      if (areaWebsites) areas.push(AREA_WEBSITES);
      setReport({
        repoUrl: "Timed sweep",
        summary: summarize(findings),
        findings,
        filesScanned: ref.filesChecked,
        scannedAt: new Date().toISOString(),
        sweep: {
          durationMinutes: durationMin,
          areas,
          queriesDone: ref.queriesDone,
          reposChecked: ref.repos.size,
          filesChecked: ref.filesChecked,
          stoppedReason: reason,
        },
      });
      setSweepRunning(false);
    },
    [areaGithub, areaWebsites, durationMin],
  );

  const startSweep = useCallback(async () => {
    if (!areaGithub && !areaWebsites) {
      setSweepError("Pick at least one area: GitHub public code or public websites.");
      return;
    }
    const token = ghToken.trim();
    if (areaGithub && !token) {
      setSweepError(
        "GitHub code search needs your own free read-only token — paste it above.",
      );
      return;
    }
    const urls = websiteInput
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (areaWebsites) {
      if (urls.length === 0) {
        setSweepError("Paste at least one public website URL, one per line.");
        return;
      }
      const bad = urls.find((u) => {
        try {
          const parsed = new URL(u);
          return parsed.protocol !== "http:" && parsed.protocol !== "https:";
        } catch {
          return true;
        }
      });
      if (bad) {
        setSweepError(`That is not a valid http(s) URL: ${bad}`);
        return;
      }
    }
    const ref = sweepRef.current;
    if (ref.timer) {
      clearInterval(ref.timer);
      ref.timer = null;
    }
    ref.cancelled = false;
    ref.done = false;
    ref.controller = new AbortController();
    ref.findings = [];
    ref.fingerprints = new Set();
    ref.configKeys = new Set();
    ref.filesChecked = 0;
    ref.repos = new Set();
    ref.queriesDone = 0;
    ref.startedAt = Date.now();
    ref.durationMs = durationMin * 60 * 1000;
    setSweepError(null);
    setReport(null);
    setSharedView(false);
    setCopied(false);
    setShareTooLong(false);
    setSweepFiles(0);
    setSweepRepos(0);
    setSweepQueries(0);
    setSweepFindingsCount(0);
    setSweepElapsedMs(0);
    setSweepRunning(true);
    ref.timer = setInterval(() => {
      const elapsed = Date.now() - ref.startedAt;
      setSweepElapsedMs(elapsed);
      if (elapsed >= ref.durationMs) finishSweep("Time up");
    }, 1000);
    try {
      await Promise.all([
        areaGithub
          ? runGithubSweep(token, ref.controller.signal)
          : Promise.resolve(),
        areaWebsites
          ? runWebsiteSweep(urls, ref.controller.signal)
          : Promise.resolve(),
      ]);
      if (!ref.cancelled) finishSweep("Time up");
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "The sweep stopped.";
      if (!ref.cancelled) finishSweep(message);
    }
  }, [
    areaGithub,
    areaWebsites,
    durationMin,
    ghToken,
    websiteInput,
    runGithubSweep,
    runWebsiteSweep,
    finishSweep,
  ]);

  const stopSweep = useCallback(() => {
    finishSweep("Stopped by you");
  }, [finishSweep]);

  const reset = useCallback(
    (toMode?: "repo" | "sweep") => {
      if (toMode) setMode(toMode);
      setReport(null);
      setSharedView(false);
      setError(null);
      setPhase("idle");
      setProgress(null);
      setCopied(false);
      setShareTooLong(false);
      setBadLink(false);
      setRepoInput("");
      setSweepError(null);
      setSweepElapsedMs(0);
      setSweepFiles(0);
      setSweepRepos(0);
      setSweepQueries(0);
      setSweepFindingsCount(0);
      if (window.location.hash.startsWith("#r=")) {
        history.replaceState(null, "", window.location.pathname);
      }
      inputRef.current?.focus();
    },
    [],
  );

  const copyShareLink = useCallback(async () => {
    if (!report) return;
    const encoded = encodeReport(report);
    const url = `${window.location.origin}${window.location.pathname}#r=${encoded}`;
    setShareTooLong(encoded.length > SHARE_LINK_LIMIT);
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      // Clipboard API unavailable (e.g. non-secure context): fall back to
      // a temporary textarea select + copy.
      const textarea = document.createElement("textarea");
      textarea.value = url;
      document.body.appendChild(textarea);
      textarea.select();
      try {
        document.execCommand("copy");
        setCopied(true);
      } catch {
        setCopied(false);
      }
      textarea.remove();
    }
  }, [report]);

  const downloadReport = useCallback(() => {
    if (!report) return;
    const slug = report.sweep
      ? "timed-sweep"
      : report.repoUrl
          .replace("https://github.com/", "")
          .replace("/", "-");
    downloadText(
      `keysentry-scan-${slug}.md`,
      reportToMarkdown(report),
      "text/markdown",
    );
  }, [report]);

  const scanning = phase === "scanning";
  const sweepDurationMs = durationMin * 60 * 1000;
  const sweepRemainingMs = Math.max(0, sweepDurationMs - sweepElapsedMs);
  const sweepAreasLabel = [
    areaGithub ? AREA_GITHUB : null,
    areaWebsites ? AREA_WEBSITES : null,
  ]
    .filter(Boolean)
    .join(" + ");

  return (
    <div className="page">
      <header className="site-header">
        <div className="site-header-inner">
          <a className="brand" href="#" onClick={(e) => { e.preventDefault(); reset("repo"); }}>
            KeySentry <span>Scanner</span>
          </a>
          <span className="badge text-bg-primary">Free leaked API key scanner</span>
        </div>
      </header>

      <main className="main">
        <div className="btn-group mt-4" role="tablist" aria-label="Scan mode">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "repo"}
            className={mode === "repo" ? "btn btn-primary" : "btn btn-outline-primary"}
            onClick={() => setMode("repo")}
            disabled={sweepRunning}
          >
            Scan a repo
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "sweep"}
            className={mode === "sweep" ? "btn btn-primary" : "btn btn-outline-primary"}
            onClick={() => setMode("sweep")}
            disabled={sweepRunning}
          >
            Timed sweep
          </button>
        </div>

        {!report && mode === "repo" && (
          <>
            <section className="hero">
              <h1>Check a public repo for leaked API keys — free.</h1>
              <p>
                Paste a public GitHub repo URL. The scanner looks for{" "}
                <strong>leaked AI API keys</strong> and common vibe-code
                security mistakes, and shows you what to fix in plain
                language. <strong>Everything is masked</strong> — keys are
                shown as their first 4 characters only.
              </p>
            </section>

            <form
              className="scan-form"
              onSubmit={(e) => {
                e.preventDefault();
                void runScan();
              }}
            >
              <input
                ref={inputRef}
                className="form-control"
                type="text"
                inputMode="url"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                placeholder="github.com/owner/repo or owner/repo"
                value={repoInput}
                onChange={(e) => setRepoInput(e.target.value)}
                disabled={scanning}
                aria-label="Public GitHub repo URL"
              />
              <button className="btn btn-primary" type="submit" disabled={scanning}>
                {scanning ? "Scanning…" : "Scan repo"}
              </button>
            </form>
            <p className="hint">
              Public repos only. Up to 25 files, 200 KB each. GitHub allows
              60 requests an hour per visitor without a token.
            </p>

            {badLink && (
              <div className="alert alert-danger mt-4" role="alert">
                <p className="mb-0">
                  That share link couldn&apos;t be read — it may have been cut
                  off when it was copied. Try scanning the repo again below.
                </p>
              </div>
            )}

            {scanning && progress && (
              <div className="alert alert-info mt-4" aria-live="polite">
                <p className="mb-1">{progress.stage}</p>
                <p className="mb-2">
                  {progress.filesFetched} / {progress.filesTotal} files
                  fetched
                </p>
                <div
                  className="progress"
                  role="progressbar"
                  aria-valuenow={
                    progress.filesTotal > 0
                      ? Math.round(
                          (progress.filesFetched / progress.filesTotal) * 100,
                        )
                      : 0
                  }
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className="progress-bar"
                    style={{
                      width:
                        progress.filesTotal > 0
                          ? `${Math.round(
                              (progress.filesFetched / progress.filesTotal) * 100,
                            )}%`
                          : "0%",
                    }}
                  />
                </div>
              </div>
            )}

            {phase === "error" && error && (
              <div className="alert alert-danger mt-4" role="alert">
                <p className="mb-0">{error}</p>
              </div>
            )}
          </>
        )}

        {!report && mode === "sweep" && (
          <>
            <section className="hero">
              <h1>Run a timed sweep across the public areas.</h1>
              <p>
                Pick a time — <strong>2, 5, 10 or 15 minutes</strong> — and
                the areas to cover. You start it, it stops when the time is
                up or you press Stop. <strong>Nothing runs on its own</strong>
                : no schedule, no background job, nothing after you close
                the page.
              </p>
            </section>

            {!sweepRunning && (
              <div className="sweep-form">
                <div className="field">
                  <span className="field-label" id="duration-label">
                    How long should it run?
                  </span>
                  <div
                    className="btn-group flex-wrap"
                    role="group"
                    aria-labelledby="duration-label"
                  >
                    {SWEEP_DURATIONS.map((minutes) => (
                      <button
                        key={minutes}
                        type="button"
                        className={
                          durationMin === minutes
                            ? "btn btn-primary"
                            : "btn btn-outline-primary"
                        }
                        aria-pressed={durationMin === minutes}
                        onClick={() => setDurationMin(minutes)}
                      >
                        {minutes} min
                      </button>
                    ))}
                  </div>
                </div>

                <div className="field">
                  <span className="field-label" id="areas-label">
                    Which public areas?
                  </span>
                  <div className="area-list" role="group" aria-labelledby="areas-label">
                    <div className="form-check">
                      <input
                        className="form-check-input"
                        type="checkbox"
                        id="area-github"
                        checked={areaGithub}
                        onChange={(e) => setAreaGithub(e.target.checked)}
                      />
                      <label className="form-check-label" htmlFor="area-github">
                        <strong>{AREA_GITHUB}</strong> — searches public code
                        on GitHub for leaked keys
                      </label>
                    </div>
                    <div className="form-check">
                      <input
                        className="form-check-input"
                        type="checkbox"
                        id="area-websites"
                        checked={areaWebsites}
                        onChange={(e) => setAreaWebsites(e.target.checked)}
                      />
                      <label className="form-check-label" htmlFor="area-websites">
                        <strong>{AREA_WEBSITES}</strong> — fetches pages from
                        public websites you list and scans their text
                      </label>
                    </div>
                  </div>
                </div>

                {areaGithub && (
                  <div className="field">
                    <label className="field-label" htmlFor="gh-token">
                      Your GitHub token
                    </label>
                    <input
                      id="gh-token"
                      className="form-control"
                      type="password"
                      autoComplete="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      placeholder="Paste a fine-grained read-only token"
                      value={ghToken}
                      onChange={(e) => setGhToken(e.target.value)}
                    />
                    <p className="token-note">
                      GitHub code search needs your own free read-only token
                      — it stays in your browser and is sent only to
                      api.github.com, never to any other server.{" "}
                      <a
                        href="https://github.com/settings/personal-access-tokens/new"
                        target="_blank"
                        rel="noreferrer"
                      >
                        Create a fine-grained token
                      </a>{" "}
                      with public-repository read access.
                    </p>
                    <div className="form-check">
                      <input
                        className="form-check-input"
                        type="checkbox"
                        id="remember-token"
                        checked={rememberToken}
                        onChange={(e) => setRememberToken(e.target.checked)}
                      />
                      <label className="form-check-label" htmlFor="remember-token">
                        Remember this token in this browser tab only
                      </label>
                    </div>
                  </div>
                )}

                {areaWebsites && (
                  <div className="field">
                    <label className="field-label" htmlFor="website-urls">
                      Public website URLs — one per line
                    </label>
                    <textarea
                      id="website-urls"
                      className="form-control"
                      rows={4}
                      autoComplete="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      placeholder={"https://example.com\nhttps://example.org/about"}
                      value={websiteInput}
                      onChange={(e) => setWebsiteInput(e.target.value)}
                    />
                    <p className="hint">
                      Pages are fetched through the app&apos;s server relay,
                      which returns text only and stores nothing. Localhost
                      and private addresses are refused.
                    </p>
                  </div>
                )}

                <button
                  className="btn btn-primary"
                  type="button"
                  onClick={() => void startSweep()}
                >
                  Start {durationMin}-minute sweep
                </button>
                <p className="hint">
                  GitHub allows 30 code searches a minute with a token, so
                  searches are paced at one per 2 seconds.
                </p>
              </div>
            )}

            {sweepRunning && (
              <div className="alert alert-info sweep-live mt-4" aria-live="polite">
                <p className="countdown">
                  {formatCountdown(sweepRemainingMs)} left
                </p>
                <p>
                  {formatCountdown(sweepElapsedMs)} elapsed · {sweepFiles}{" "}
                  file{sweepFiles === 1 ? "" : "s"} checked · {sweepRepos}{" "}
                  repo{sweepRepos === 1 ? "" : "s"} · {sweepQueries} code
                  search{sweepQueries === 1 ? "" : "es"} ·{" "}
                  {sweepFindingsCount} finding
                  {sweepFindingsCount === 1 ? "" : "s"} so far
                </p>
                <p className="sweep-areas">Covering: {sweepAreasLabel}</p>
                <div
                  className="progress"
                  role="progressbar"
                  aria-valuenow={Math.min(
                    100,
                    Math.round((sweepElapsedMs / sweepDurationMs) * 100),
                  )}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className="progress-bar"
                    style={{
                      width: `${Math.min(
                        100,
                        Math.round((sweepElapsedMs / sweepDurationMs) * 100),
                      )}%`,
                    }}
                  />
                </div>
                <div className="btn-row">
                  <button
                    className="btn btn-secondary"
                    type="button"
                    onClick={stopSweep}
                  >
                    Stop sweep
                  </button>
                </div>
              </div>
            )}

            {sweepError && (
              <div className="alert alert-danger mt-4" role="alert">
                <p className="mb-0">{sweepError}</p>
              </div>
            )}
          </>
        )}

        {report && (
          <>
            <section className="summary" aria-label="Scan summary">
              <h2>
                {report.sweep
                  ? "Sweep complete"
                  : sharedView
                    ? "Shared scan report"
                    : "Scan complete"}{" "}
                —{" "}
                {report.findings.length === 0
                  ? "no issues found"
                  : `${report.summary.total} finding${report.summary.total === 1 ? "" : "s"}`}
              </h2>
              <p className="meta">
                {report.sweep ? (
                  <>
                    Timed sweep · {report.sweep.durationMinutes} min ·{" "}
                    {report.sweep.areas.join(" + ")} ·{" "}
                    {report.filesScanned} file
                    {report.filesScanned === 1 ? "" : "s"} checked ·{" "}
                    {new Date(report.scannedAt).toLocaleString()}
                    <br />
                    Stopped: {report.sweep.stoppedReason} ·{" "}
                    {report.sweep.queriesDone} code search
                    {report.sweep.queriesDone === 1 ? "" : "es"} ·{" "}
                    {report.sweep.reposChecked} repo
                    {report.sweep.reposChecked === 1 ? "" : "s"}
                  </>
                ) : (
                  <>
                    {report.repoUrl} · {report.filesScanned} file
                    {report.filesScanned === 1 ? "" : "s"} scanned ·{" "}
                    {new Date(report.scannedAt).toLocaleString()}
                  </>
                )}
              </p>
              {report.findings.length > 0 && (
                <div className="counts">
                  {report.summary.critical > 0 && (
                    <span className="badge text-bg-danger">
                      {report.summary.critical} critical
                    </span>
                  )}
                  {report.summary.high > 0 && (
                    <span className="badge text-bg-warning">
                      {report.summary.high} high
                    </span>
                  )}
                  {report.summary.medium > 0 && (
                    <span className="badge text-bg-primary">
                      {report.summary.medium} medium
                    </span>
                  )}
                  {report.summary.low > 0 && (
                    <span className="badge text-bg-success">
                      {report.summary.low} low
                    </span>
                  )}
                </div>
              )}
              <div className="btn-row">
                <button className="btn btn-secondary" type="button" onClick={copyShareLink}>
                  {copied ? "Link copied" : "Copy share link"}
                </button>
                <button className="btn btn-secondary" type="button" onClick={downloadReport}>
                  Download report (.md)
                </button>
                <button className="btn btn-secondary" type="button" onClick={() => reset()}>
                  {report.sweep ? "Run another sweep" : "Scan another repo"}
                </button>
              </div>
              {shareTooLong && (
                <div className="alert alert-warning mt-3">
                  <p className="mb-0">
                    This report is large, so the share link is over ~30 KB and
                    may be too long for some apps to open. Use the downloaded
                    .md report to share it instead.
                  </p>
                </div>
              )}
            </section>

            {report.findings.length === 0 ? (
              <div className="alert alert-success text-center mt-4">
                No issues found in the scanned files.
              </div>
            ) : (
              <ul className="findings">
                {report.findings.map((f, i) => (
                  <li className="finding" key={`${f.id}-${f.file}-${f.line}-${i}`}>
                    <div className="finding-head">
                      <span
                        className={`badge text-bg-${SEVERITY_BADGE[f.severity]} text-uppercase`}
                      >
                        {f.severity}
                      </span>
                      <span className="finding-title">{f.title}</span>
                    </div>
                    <p className="finding-location">
                      <code>
                        {f.file}
                        {f.line ? `:${f.line}` : ""}
                      </code>
                    </p>
                    {f.masked && (
                      <p className="masked-value">
                        Key: <code>{f.masked}</code>
                        {f.fingerprint && (
                          <>
                            {" "}· Fingerprint: <code>{f.fingerprint}</code>
                          </>
                        )}
                      </p>
                    )}
                    {f.evidence && (
                      <p className="evidence">
                        <code>{f.evidence}</code>
                      </p>
                    )}
                    <p className="fix">
                      <span className="fix-label">Fix: </span>
                      {f.fix}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </main>

      <footer className="site-footer">
        <div className="site-footer-inner">
          <p>
            Keys are shown masked (first 4 characters only) and never leave
            your browser. The repo scan runs entirely in your browser —
            nothing is uploaded, stored, or tracked. No account, no limits.
          </p>
          {mode === "sweep" && (
            <p>
              In a Timed sweep, website pages are fetched through the
              app&apos;s server relay, which returns text only, stores
              nothing, and refuses localhost and private addresses. Your
              GitHub token goes only to GitHub, and only if you paste it in.
            </p>
          )}
          <p>
            KeySentry Scanner is the free scanner from KeySentry. The
            KeySentry business app adds vault, monitoring, alerts, and team
            features.
          </p>
        </div>
      </footer>
    </div>
  );
}
