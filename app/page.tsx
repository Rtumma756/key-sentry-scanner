"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchRepoFiles, type RepoScanProgress } from "../lib/github";
import Genie from "../components/Genie";
import type { GenieContext } from "../lib/genie";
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
  /** Distinct pages/files fetched (filesChecked counts every fetch, and a
   *  websites sweep re-fetches the same URLs on each cycle). */
  distinctPages: number;
  stoppedReason: string;
  /** Public website URLs the sweep cycled through (empty for GitHub-only sweeps). */
  websites: string[];
}

interface Toast {
  id: number;
  message: string;
  kind: "ok" | "info";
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
          ...((report.sweep.websites ?? []).length > 0
            ? [
                `- **Websites scanned:** ${(report.sweep.websites ?? []).join(", ")}`,
              ]
            : []),
          `- **Code-search queries:** ${report.sweep.queriesDone}`,
          `- **Repos checked:** ${report.sweep.reposChecked}`,
          `- **Pages fetched:** ${report.sweep.filesChecked} fetches across ${(report.sweep.distinctPages ?? report.sweep.filesChecked)} distinct page${(report.sweep.distinctPages ?? report.sweep.filesChecked) === 1 ? "" : "s"}`,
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
    if (report.filesScanned === 0) {
      lines.push(
        `> **Warning: no files were scanned, so nothing was checked.** ` +
          `This is not a clean verdict — the repo or sweep had no ` +
          `scannable files (only binary files, files over 200 KB, or ` +
          `files the scanner does not read as text).`,
        ``,
      );
    } else {
      lines.push(`No issues found in the scanned files.`, ``);
    }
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
  /** Distinct pages/files fetched (filesChecked counts every fetch). */
  pages: Set<string>;
  repos: Set<string>;
  queriesDone: number;
  startedAt: number;
  durationMs: number;
  /** Website URLs this sweep cycles through (for the summary). */
  websites: string[];
}

// ---------------------------------------------------------------------------
// "How it works" card visuals — one small inline SVG per step, so the
// explanation is a picture + one line, not a paragraph. Decorative only
// (aria-hidden); the card text carries the meaning. The report card's
// bars are labelled "Example": they illustrate the shape of a report,
// they are not data.
// ---------------------------------------------------------------------------

function HowVisual({ step }: { step: number }) {
  if (step === 0) {
    // Paste a repo: an address bar with a repo URL.
    return (
      <svg width="180" height="64" viewBox="0 0 180 64" role="presentation">
        <rect x="6" y="14" width="168" height="36" rx="8" fill="var(--surface-muted)" stroke="var(--border)" />
        <circle cx="24" cy="32" r="7" fill="none" stroke="var(--accent)" strokeWidth="2" />
        <path d="M24 25v14M17 32h14" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" />
        <text x="40" y="36" fontSize="11" fill="var(--muted)" fontFamily="monospace">github.com/owner/repo</text>
      </svg>
    );
  }
  if (step === 1) {
    // Scan: a magnifier over lines of code.
    return (
      <svg width="180" height="64" viewBox="0 0 180 64" role="presentation">
        <g stroke="var(--border)" strokeWidth="6" strokeLinecap="round">
          <line x1="14" y1="16" x2="86" y2="16" />
          <line x1="14" y1="30" x2="110" y2="30" />
          <line x1="14" y1="44" x2="66" y2="44" />
        </g>
        <circle cx="132" cy="28" r="18" fill="none" stroke="var(--accent)" strokeWidth="3" />
        <line x1="145" y1="41" x2="160" y2="54" stroke="var(--accent)" strokeWidth="3" strokeLinecap="round" />
        <path d="M126 28h12M132 22v12" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" />
      </svg>
    );
  }
  if (step === 2) {
    // Review the report: a large, labelled severity bar chart (example
    // values). Bars carry a count on top and a severity label below, so
    // the chart reads without squinting — even at 390px wide, where the
    // SVG scales to the card width.
    return (
      <svg width="260" height="116" viewBox="0 0 260 116" role="presentation">
        <text x="256" y="12" fontSize="11" fill="var(--muted)" textAnchor="end">Example</text>
        <text x="40" y="18" fontSize="13" fontWeight="700" fill="var(--text)" textAnchor="middle">3</text>
        <rect x="22" y="24" width="36" height="64" rx="4" fill="#dc2626" />
        <text x="94" y="36" fontSize="13" fontWeight="700" fill="var(--text)" textAnchor="middle">2</text>
        <rect x="76" y="42" width="36" height="46" rx="4" fill="#d97706" />
        <text x="148" y="52" fontSize="13" fontWeight="700" fill="var(--text)" textAnchor="middle">1</text>
        <rect x="130" y="58" width="36" height="30" rx="4" fill="#2563eb" />
        <text x="202" y="64" fontSize="13" fontWeight="700" fill="var(--text)" textAnchor="middle">1</text>
        <rect x="184" y="70" width="36" height="18" rx="4" fill="#16a34a" />
        <line x1="10" y1="88" x2="250" y2="88" stroke="var(--border)" strokeWidth="2" />
        <g fontSize="11" fill="var(--text)" textAnchor="middle">
          <text x="40" y="104">Crit</text>
          <text x="94" y="104">High</text>
          <text x="148" y="104">Med</text>
          <text x="202" y="104">Low</text>
        </g>
      </svg>
    );
  }
  // Share: a document with a share arrow.
  return (
    <svg width="180" height="64" viewBox="0 0 180 64" role="presentation">
      <rect x="52" y="8" width="52" height="48" rx="6" fill="var(--surface-muted)" stroke="var(--border)" />
      <g stroke="var(--muted)" strokeWidth="3" strokeLinecap="round">
        <line x1="62" y1="20" x2="94" y2="20" />
        <line x1="62" y1="30" x2="94" y2="30" />
        <line x1="62" y1="40" x2="82" y2="40" />
      </g>
      <path d="M118 44c10-2 18-8 22-16" fill="none" stroke="var(--accent)" strokeWidth="3" strokeLinecap="round" />
      <path d="M132 22l8 6-8 6" fill="none" stroke="var(--accent)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Live severity chart — the report summary's distribution, computed
// from the report's own summary counts (never hard-coded). One row per
// severity: full text label + proportional bar + visible count, so the
// chart reads without colour alone.
// ---------------------------------------------------------------------------

const SEVERITY_LABELS: [VibeSeverity, string][] = [
  ["critical", "Critical"],
  ["high", "High"],
  ["medium", "Medium"],
  ["low", "Low"],
];

function SeverityChart({ summary }: { summary: SeveritySummary }) {
  return (
    <div className="severity-chart" role="img"
      aria-label={`Findings by severity: ${SEVERITY_LABELS.map(([k, label]) => `${summary[k]} ${label.toLowerCase()}`).join(", ")}`}>
      {SEVERITY_LABELS.map(([key, label]) => {
        const n = summary[key];
        const pct =
          summary.total > 0 ? (n / summary.total) * 100 : 0;
        return (
          <div className="severity-row" key={key}>
            <span className="severity-label">{label}</span>
            <div className="severity-track">
              <div
                className={`severity-bar severity-${key}`}
                style={{ width: `${pct}%` }}
              />
            </div>
            <span className="severity-value">{n}</span>
          </div>
        );
      })}
    </div>
  );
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
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [shareTooLong, setShareTooLong] = useState(false);
  const [downloaded, setDownloaded] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const sweepFormRef = useRef<HTMLDivElement>(null);

  // --- Toasts (small confirmations, auto-dismissed) ---
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastIdRef = useRef(0);
  const pushToast = useCallback((message: string, kind: Toast["kind"] = "ok") => {
    const id = ++toastIdRef.current;
    setToasts((prev) => [...prev.slice(-2), { id, message, kind }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4500);
  }, []);

  // --- Theme: manual light/dark toggle, persisted; "system" follows the OS ---
  const THEME_KEY = "keysentry-theme";
  const [themeChoice, setThemeChoice] = useState<"system" | "light" | "dark">("system");
  const [systemDark, setSystemDark] = useState(false);
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(THEME_KEY);
      if (stored === "light" || stored === "dark" || stored === "system") {
        setThemeChoice(stored);
      }
    } catch {
      // Storage unavailable — follow the system setting.
    }
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    setSystemDark(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  const effectiveDark =
    themeChoice === "dark" || (themeChoice === "system" && systemDark);
  const toggleTheme = useCallback(() => {
    const next = effectiveDark ? "light" : "dark";
    setThemeChoice(next);
    try {
      window.localStorage.setItem(THEME_KEY, next);
    } catch {
      // Storage unavailable — the choice just applies for this visit.
    }
    document.documentElement.setAttribute("data-bs-theme", next);
  }, [effectiveDark]);

  // --- Repo-scan elapsed time (live progress) ---
  const [scanElapsedMs, setScanElapsedMs] = useState(0);
  const scanStartedAtRef = useRef(0);
  useEffect(() => {
    if (phase !== "scanning") return;
    const timer = window.setInterval(() => {
      setScanElapsedMs(Date.now() - scanStartedAtRef.current);
    }, 500);
    return () => window.clearInterval(timer);
  }, [phase]);

  // --- Findings table: search, filters, sort, detail drawer ---
  const [findQuery, setFindQuery] = useState("");
  const [sevFilter, setSevFilter] = useState<"all" | VibeSeverity>("all");
  const [typeFilter, setTypeFilter] = useState<"all" | "secret" | "config">("all");
  const [sortBy, setSortBy] = useState<"severity" | "file" | "title">("severity");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [selectedFinding, setSelectedFinding] = useState<VibeFinding | null>(null);
  // Escape closes the detail drawer.
  useEffect(() => {
    if (!selectedFinding) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSelectedFinding(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedFinding]);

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
    pages: new Set(),
    repos: new Set(),
    queriesDone: 0,
    startedAt: 0,
    durationMs: 0,
    websites: [],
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
    setShareUrl(null);
    setShareTooLong(false);
    setDownloaded(false);
    setFindQuery("");
    setSevFilter("all");
    setTypeFilter("all");
    setSelectedFinding(null);
    setPhase("scanning");
    scanStartedAtRef.current = Date.now();
    setScanElapsedMs(0);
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
      pushToast(
        files.length === 0
          ? `Scan complete — no files were scanned, so nothing was checked.`
          : findings.length === 0
            ? `Scan complete — no issues found in ${files.length} file${files.length === 1 ? "" : "s"}.`
            : `Scan complete — ${findings.length} finding${findings.length === 1 ? "" : "s"} in ${files.length} file${files.length === 1 ? "" : "s"}.`,
        files.length === 0 ? "info" : "ok",
      );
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
  }, [repoInput, pushToast]);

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
      ref.pages.add(sourceLabel);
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
          distinctPages: ref.pages.size,
          stoppedReason: reason,
          websites: [...ref.websites],
        },
      });
      setSweepRunning(false);
      pushToast(
        findings.length === 0
          ? `Sweep finished (${reason.toLowerCase()}) — no issues found in ${ref.filesChecked} fetch${ref.filesChecked === 1 ? "" : "es"} across ${ref.pages.size} distinct page${ref.pages.size === 1 ? "" : "s"}.`
          : `Sweep finished (${reason.toLowerCase()}) — ${findings.length} finding${findings.length === 1 ? "" : "s"} in ${ref.filesChecked} fetch${ref.filesChecked === 1 ? "" : "es"} across ${ref.pages.size} distinct page${ref.pages.size === 1 ? "" : "s"}.`,
      );
    },
    [areaGithub, areaWebsites, durationMin, pushToast],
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
    ref.pages = new Set();
    ref.repos = new Set();
    ref.queriesDone = 0;
    ref.startedAt = Date.now();
    ref.durationMs = durationMin * 60 * 1000;
    // Remember the websites this sweep covers so the summary can name them.
    ref.websites = urls;
    setSweepError(null);
    setReport(null);
    setSharedView(false);
    setCopied(false);
    setShareUrl(null);
    setShareTooLong(false);
    setDownloaded(false);
    setFindQuery("");
    setSevFilter("all");
    setTypeFilter("all");
    setSelectedFinding(null);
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
      setShareUrl(null);
      setShareTooLong(false);
      setDownloaded(false);
      setBadLink(false);
      setRepoInput("");
      setSweepError(null);
      setSweepElapsedMs(0);
      setSweepFiles(0);
      setSweepRepos(0);
      setSweepQueries(0);
      setSweepFindingsCount(0);
      setFindQuery("");
      setSevFilter("all");
      setTypeFilter("all");
      setSortBy("severity");
      setSortDir("asc");
      setSelectedFinding(null);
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
    setShareUrl(url);
    setShareTooLong(encoded.length > SHARE_LINK_LIMIT);
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      pushToast("Share link copied — anyone with the link can view this report.");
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
        pushToast("Share link copied — anyone with the link can view this report.");
      } catch {
        setCopied(false);
        pushToast("Could not copy the link — use the downloaded .md report instead.", "info");
      }
      textarea.remove();
    }
  }, [report, pushToast]);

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
    setDownloaded(true);
    pushToast("Report downloaded (.md).");
  }, [report, pushToast]);

  // --- Derived: filtered/sorted findings ---
  const scanning = phase === "scanning";

  // --- Genie helper context: the app's own live scan/sweep state, so
  // Genie answers from real loaded data and never invents numbers.
  // Findings carry masked values only (prefix4) — the full key never
  // reaches Genie.
  const genieCtx: GenieContext = useMemo(
    () => ({
      phase,
      scanning,
      progress,
      error,
      report: report
        ? {
            repoUrl: report.repoUrl,
            summary: report.summary,
            filesScanned: report.filesScanned,
            scannedAt: report.scannedAt,
            findings: report.findings.map((f) => ({
              title: f.title,
              severity: f.severity,
              file: f.file,
              line: f.line,
              masked: f.masked,
              provider: f.provider,
              fix: f.fix,
            })),
            sweep: report.sweep ?? null,
          }
        : null,
      sharedView,
      mode,
      sweep: {
        running: sweepRunning,
        durationMinutes: durationMin,
        areas: [
          ...(areaGithub ? [AREA_GITHUB] : []),
          ...(areaWebsites ? [AREA_WEBSITES] : []),
        ],
        elapsedMs: sweepElapsedMs,
        queriesDone: sweepQueries,
        reposChecked: sweepRepos,
        filesChecked: sweepFiles,
        findingsCount: sweepFindingsCount,
        error: sweepError,
      },
    }),
    [
      phase, scanning, progress, error, report, sharedView, mode,
      sweepRunning, durationMin, areaGithub, areaWebsites,
      sweepElapsedMs, sweepQueries, sweepRepos, sweepFiles,
      sweepFindingsCount, sweepError,
    ],
  );

  // --- "How it works" carousel: one short card at a time (same pattern
  // as the Exam Prep dashboard carousel — buttons, dots, touch swipe,
  // mouse/trackpad pointer drag, arrow keys). It replaces the old
  // always-visible step strip and the long hero paragraphs: each card is
  // one small graphic + one line.
  const HOW_STEPS = [
    {
      title: "Paste a repo",
      line: "A public GitHub URL — or switch to Timed sweep above.",
    },
    {
      title: "Scan",
      line: "Runs in your browser. Nothing is uploaded.",
    },
    {
      title: "Review the report",
      line: "Masked findings, worst first, each with a fix.",
    },
    {
      title: "Share",
      line: "Copy a link or download the report as Markdown.",
    },
  ] as const;
  const [howIdx, setHowIdx] = useState(0);
  const howTouchXRef = useRef<number | null>(null);
  const nextHow = () =>
    setHowIdx((i) => Math.min(i + 1, HOW_STEPS.length - 1));
  const prevHow = () => setHowIdx((i) => Math.max(i - 1, 0));
  function onHowTouchStart(e: React.TouchEvent) {
    howTouchXRef.current = e.touches[0].clientX;
  }
  function onHowTouchEnd(e: React.TouchEvent) {
    if (howTouchXRef.current === null) return;
    const dx = e.changedTouches[0].clientX - howTouchXRef.current;
    howTouchXRef.current = null;
    if (Math.abs(dx) < 50) return;
    if (dx < 0) nextHow();
    else prevHow();
  }
  function onHowKeyDown(e: React.KeyboardEvent) {
    if (e.key === "ArrowRight") {
      e.preventDefault();
      nextHow();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      prevHow();
    }
  }

  // Mouse/trackpad drag: pointer events, mouse only — touch keeps its
  // own touch handlers above (pointer events also fire for touch, so
  // handling both would advance twice per swipe). The "dragging" class
  // is added synchronously on pointerdown so text selection is already
  // suppressed before the browser's default mousedown action runs.
  const howDragRef = useRef<{ pointerId: number; startX: number } | null>(null);
  function onHowPointerDown(e: React.PointerEvent) {
    if (e.pointerType !== "mouse") return;
    howDragRef.current = { pointerId: e.pointerId, startX: e.clientX };
    e.currentTarget.classList.add("dragging");
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Pointer already released — the up/cancel handler still cleans up.
    }
  }
  function onHowPointerUp(e: React.PointerEvent) {
    const drag = howDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    howDragRef.current = null;
    e.currentTarget.classList.remove("dragging");
    const dx = e.clientX - drag.startX;
    if (Math.abs(dx) < 50) return;
    if (dx < 0) nextHow();
    else prevHow();
  }
  function onHowPointerCancel(e: React.PointerEvent) {
    if (!howDragRef.current || howDragRef.current.pointerId !== e.pointerId) return;
    howDragRef.current = null;
    e.currentTarget.classList.remove("dragging");
  }

  // "Get started" jumps to the scan form for the current mode and puts
  // the cursor where the user types (repo input / sweep form).
  const getStarted = useCallback(() => {
    if (mode === "repo") {
      inputRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      inputRef.current?.focus({ preventScroll: true });
    } else {
      sweepFormRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      sweepFormRef.current?.focus({ preventScroll: true });
    }
  }, [mode]);

  const visibleFindings = useMemo(() => {
    if (!report) return [];
    const q = findQuery.trim().toLowerCase();
    let list = report.findings.filter((f) => {
      if (sevFilter !== "all" && f.severity !== sevFilter) return false;
      if (typeFilter === "secret" && f.id !== "vibe-leaked-secret") return false;
      if (typeFilter === "config" && f.id === "vibe-leaked-secret") return false;
      if (q) {
        const hay = `${f.title} ${f.file} ${f.provider ?? ""} ${f.id}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    const dir = sortDir === "asc" ? 1 : -1;
    list = [...list].sort((a, b) => {
      if (sortBy === "file") {
        return (
          dir * (a.file.localeCompare(b.file) || a.line - b.line)
        );
      }
      if (sortBy === "title") {
        return dir * a.title.localeCompare(b.title);
      }
      return (
        dir * (SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]) ||
        a.file.localeCompare(b.file) ||
        a.line - b.line
      );
    });
    return list;
  }, [report, findQuery, sevFilter, typeFilter, sortBy, sortDir]);

  const toggleSort = useCallback((key: "severity" | "file" | "title") => {
    setSortBy((prev) => {
      if (prev === key) {
        setSortDir((d) => (d === "asc" ? "desc" : "asc"));
        return prev;
      }
      setSortDir("asc");
      return key;
    });
  }, []);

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
          <div className="header-actions">
            <button
              type="button"
              className="btn btn-outline-secondary btn-sm theme-toggle"
              onClick={toggleTheme}
              aria-label={effectiveDark ? "Switch to light mode" : "Switch to dark mode"}
              title={effectiveDark ? "Switch to light mode" : "Switch to dark mode"}
            >
              {effectiveDark ? (
                <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                  <path d="M8 11a3 3 0 1 1 0-6 3 3 0 0 1 0 6zm0 1a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM8 0a.5.5 0 0 1 .5.5v2a.5.5 0 0 1-1 0v-2A.5.5 0 0 1 8 0zm0 13a.5.5 0 0 1 .5.5v2a.5.5 0 0 1-1 0v-2A.5.5 0 0 1 8 13zm8-5a.5.5 0 0 1-.5.5h-2a.5.5 0 0 1 0-1h2a.5.5 0 0 1 .5.5zM3 8a.5.5 0 0 1-.5.5h-2a.5.5 0 0 1 0-1h2A.5.5 0 0 1 3 8zm10.657-5.657a.5.5 0 0 1 0 .707l-1.414 1.414a.5.5 0 1 1-.707-.707l1.414-1.414a.5.5 0 0 1 .707 0zm-9.193 9.193a.5.5 0 0 1 0 .707L3.05 13.657a.5.5 0 0 1-.707-.707l1.414-1.414a.5.5 0 0 1 .707 0zm9.193 2.121a.5.5 0 0 1-.707 0l-1.414-1.414a.5.5 0 0 1 .707-.707l1.414 1.414a.5.5 0 0 1 0 .707zM4.464 4.465a.5.5 0 0 1-.707 0L2.343 3.05a.5.5 0 1 1 .707-.707l1.414 1.414a.5.5 0 0 1 0 .707z" />
                </svg>
              ) : (
                <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                  <path d="M6 .278a.768.768 0 0 1 .08.858 7.208 7.208 0 0 0-.878 3.46c0 4.021 3.278 7.277 7.318 7.277.527 0 1.04-.055 1.533-.16a.787.787 0 0 1 .81.316.733.733 0 0 1-.031.893A8.349 8.349 0 0 1 8.344 16C3.734 16 0 12.286 0 7.71 0 4.266 2.114 1.312 5.124.06A.752.752 0 0 1 6 .278z" />
                </svg>
              )}
              {effectiveDark ? "Light" : "Dark"}
            </button>
          </div>
        </div>
      </header>

      <div className="photo-band" role="img" aria-label="Developer reviewing code on screen" />

      <main className="main">
        <div className="btn-group mt-3" role="tablist" aria-label="Scan mode">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "repo"}
            className={mode === "repo" ? "btn btn-primary" : "btn btn-outline-primary"}
            onClick={() => {
              // A displayed report replaces both forms, so switching tabs
              // must clear it — otherwise the new tab looks selected
              // while the old report stays on screen.
              if (report) reset("repo");
              else setMode("repo");
            }}
            disabled={sweepRunning}
          >
            Scan a repo
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "sweep"}
            className={mode === "sweep" ? "btn btn-primary" : "btn btn-outline-primary"}
            onClick={() => {
              if (report) reset("sweep");
              else setMode("sweep");
            }}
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
                Paste a public GitHub repo URL and press Scan — it runs
                in your browser, keys stay masked.
              </p>
              <button
                type="button"
                className="btn btn-primary btn-lg get-started"
                onClick={getStarted}
              >
                Get started
              </button>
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
                <p className="mb-1">
                  <span className="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true" />
                  {progress.stage}
                </p>
                <p className="mb-2">
                  {progress.filesFetched} / {progress.filesTotal} files
                  fetched
                  <span className="progress-elapsed">
                    {" "}· {formatCountdown(scanElapsedMs)} elapsed
                  </span>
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
                Pick a time and the areas — you start it, it stops when
                time is up or you press Stop.
              </p>
              <button
                type="button"
                className="btn btn-primary btn-lg get-started"
                onClick={getStarted}
              >
                Get started
              </button>
            </section>

            {!sweepRunning && (
              <div className="sweep-form" ref={sweepFormRef} tabIndex={-1}>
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
                      Code search needs your own free read-only token — it
                      stays in your browser, sent only to api.github.com.{" "}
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
                  fetch{sweepFiles === 1 ? "" : "es"} · {sweepRepos}{" "}
                  repo{sweepRepos === 1 ? "" : "s"} · {sweepQueries} code
                  search{sweepQueries === 1 ? "" : "es"} ·{" "}
                  {sweepFindingsCount} finding
                  {sweepFindingsCount === 1 ? "" : "s"} so far
                </p>
                <p className="sweep-areas">Covering: {sweepAreasLabel}</p>
                {sweepRef.current.websites.length > 0 && (
                  <p className="sweep-targets">
                    Websites:{" "}
                    {sweepRef.current.websites.map((u, i) => (
                      <span key={u}>
                        {i > 0 && ", "}
                        <code>{u}</code>
                      </span>
                    ))}
                  </p>
                )}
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

        {/* How it works — one card at a time, no long scroll. Shown only
            before a report exists and while nothing is running. */}
        {!report && !scanning && !sweepRunning && (
          <section className="how-carousel card p-3 p-md-4" aria-label="How it works">
            <div className="d-flex justify-content-between align-items-center gap-2 flex-wrap">
              <h2 className="h5 mb-0">
                How it works — {HOW_STEPS[howIdx].title} · {howIdx + 1} of{" "}
                {HOW_STEPS.length}
              </h2>
              <span className="small text-muted">Drag or swipe, or use Next →</span>
            </div>
            <div
              className="how-card"
              key={howIdx}
              onTouchStart={onHowTouchStart}
              onTouchEnd={onHowTouchEnd}
              onPointerDown={onHowPointerDown}
              onPointerUp={onHowPointerUp}
              onPointerCancel={onHowPointerCancel}
              tabIndex={0}
              onKeyDown={onHowKeyDown}
              aria-roledescription="carousel"
              aria-label={`How it works — step ${howIdx + 1} of ${HOW_STEPS.length}`}
            >
              <div className="how-visual" aria-hidden="true">
                <HowVisual step={howIdx} />
              </div>
              <p className="how-line">
                <strong>{HOW_STEPS[howIdx].title}:</strong>{" "}
                {HOW_STEPS[howIdx].line}
              </p>
            </div>
            <div className="d-flex flex-wrap justify-content-between align-items-center mt-3 gap-2 how-nav">
              <button
                type="button"
                className="btn btn-outline-primary"
                onClick={prevHow}
                disabled={howIdx === 0}
                aria-label="Previous step"
              >
                ← Previous
              </button>
              <div className="d-flex align-items-center" role="tablist" aria-label="Choose step">
                {HOW_STEPS.map((s, i) => (
                  <button
                    key={s.title}
                    type="button"
                    className={`how-dot${i === howIdx ? " active" : ""}`}
                    onClick={() => setHowIdx(i)}
                    aria-label={`${s.title} — ${i + 1} of ${HOW_STEPS.length}`}
                    aria-current={i === howIdx ? "true" : undefined}
                  >
                    <span className="how-dot-mark" aria-hidden="true" />
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="btn btn-outline-primary"
                onClick={nextHow}
                disabled={howIdx === HOW_STEPS.length - 1}
                aria-label="Next step"
              >
                Next →
              </button>
            </div>
          </section>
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
                {report.filesScanned === 0
                  ? "nothing was scanned"
                  : report.findings.length === 0
                    ? "no issues found"
                    : `${report.summary.total} finding${report.summary.total === 1 ? "" : "s"}`}
              </h2>
              <p className="meta">
                {report.sweep ? (
                  <>
                    Timed sweep · {report.sweep.durationMinutes} min ·{" "}
                    {report.sweep.areas.join(" + ")} ·{" "}
                    {report.filesScanned} fetch
                    {report.filesScanned === 1 ? "" : "es"} across{" "}
                    {(report.sweep.distinctPages ?? report.sweep.filesChecked)} distinct page
                    {(report.sweep.distinctPages ?? report.sweep.filesChecked) === 1 ? "" : "s"} ·{" "}
                    {new Date(report.scannedAt).toLocaleString()}
                    <br />
                    Stopped: {report.sweep.stoppedReason} ·{" "}
                    {report.sweep.queriesDone} code search
                    {report.sweep.queriesDone === 1 ? "" : "es"} ·{" "}
                    {report.sweep.reposChecked} repo
                    {report.sweep.reposChecked === 1 ? "" : "s"}
                    {(report.sweep.websites ?? []).length > 0 && (
                      <>
                        <br />
                        Websites scanned:{" "}
                        {(report.sweep.websites ?? []).map((u, i) => (
                          <span key={u}>
                            {i > 0 && ", "}
                            <code>{u}</code>
                          </span>
                        ))}
                      </>
                    )}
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
                <SeverityChart summary={report.summary} />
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
              {shareUrl && (
                <div className="share-link mt-3">
                  <label className="form-label" htmlFor="share-link-input">
                    Share link — anyone with this link can view this report:
                  </label>
                  <input
                    id="share-link-input"
                    className="form-control"
                    type="text"
                    readOnly
                    value={shareUrl}
                    onFocus={(e) => e.target.select()}
                    aria-label="Share link"
                  />
                </div>
              )}
            </section>

            {report.filesScanned === 0 ? (
              <div className="alert alert-warning text-center mt-4" role="alert">
                <strong>No files were scanned, so nothing was checked.</strong>{" "}
                {report.sweep
                  ? "The sweep fetched no pages or files — check that the areas and URLs were set up, then run it again."
                  : "This repo had no scannable files — only binary files, files over 200 KB, or files the scanner does not read as text. "}
                This is not a clean bill of health.
              </div>
            ) : report.findings.length === 0 ? (
              <div className="alert alert-success text-center mt-4">
                No issues found in the scanned files.
              </div>
            ) : (
              <>
                <div className="findings-toolbar no-print">
                  <input
                    className="form-control"
                    type="search"
                    placeholder="Search findings — title, file, or provider"
                    value={findQuery}
                    onChange={(e) => setFindQuery(e.target.value)}
                    aria-label="Search findings"
                  />
                  <div className="filter-row" role="group" aria-label="Filter by severity">
                    <span className="filter-label">Severity:</span>
                    {(
                      [
                        ["all", `All (${report.summary.total})`],
                        ["critical", `Critical (${report.summary.critical})`],
                        ["high", `High (${report.summary.high})`],
                        ["medium", `Medium (${report.summary.medium})`],
                        ["low", `Low (${report.summary.low})`],
                      ] as const
                    ).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        className={
                          sevFilter === value
                            ? "btn btn-primary btn-sm"
                            : "btn btn-outline-primary btn-sm"
                        }
                        aria-pressed={sevFilter === value}
                        onClick={() => setSevFilter(value)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div className="filter-row" role="group" aria-label="Filter by type">
                    <span className="filter-label">Type:</span>
                    {(
                      [
                        ["all", "All types"],
                        ["secret", "Leaked keys"],
                        ["config", "Config issues"],
                      ] as const
                    ).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        className={
                          typeFilter === value
                            ? "btn btn-primary btn-sm"
                            : "btn btn-outline-primary btn-sm"
                        }
                        aria-pressed={typeFilter === value}
                        onClick={() => setTypeFilter(value)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  {/* Mobile-only sort: the table headers carry sorting on
                      desktop, but the table is replaced by stacked cards
                      at phone width, so the toolbar carries the same
                      sort state there. */}
                  <div className="sort-mobile" role="group" aria-label="Sort findings">
                    <label className="filter-label" htmlFor="sort-select">
                      Sort:
                    </label>
                    <select
                      id="sort-select"
                      className="form-select form-select-sm"
                      value={sortBy}
                      onChange={(e) =>
                        setSortBy(e.target.value as "severity" | "file" | "title")
                      }
                      aria-label="Sort findings by"
                    >
                      <option value="severity">Severity</option>
                      <option value="title">Finding</option>
                      <option value="file">File</option>
                    </select>
                    <button
                      type="button"
                      className="btn btn-outline-primary btn-sm"
                      onClick={() =>
                        setSortDir((d) => (d === "asc" ? "desc" : "asc"))
                      }
                      aria-label={`Sort direction, currently ${sortDir === "asc" ? "ascending" : "descending"}`}
                    >
                      {sortDir === "asc" ? "▲ Asc" : "▼ Desc"}
                    </button>
                  </div>
                </div>

                <p className="findings-count no-print" aria-live="polite">
                  Showing {visibleFindings.length} of {report.findings.length}{" "}
                  finding{report.findings.length === 1 ? "" : "s"}
                  {visibleFindings.length === 0 &&
                    " — nothing matches these filters."}
                </p>

                {visibleFindings.length > 0 && (
                  <div className="findings-table-wrap no-print">
                    <div className="table-responsive">
                      <table className="table table-hover findings-table">
                        <thead>
                          <tr>
                            <th scope="col">
                              <button
                                type="button"
                                className="sortable-th"
                                onClick={() => toggleSort("severity")}
                                aria-label={`Sort by severity${sortBy === "severity" ? `, currently ${sortDir === "asc" ? "most severe first" : "least severe first"}` : ""}`}
                              >
                                Severity
                                {sortBy === "severity" &&
                                  (sortDir === "asc" ? " ▲" : " ▼")}
                              </button>
                            </th>
                            <th scope="col">
                              <button
                                type="button"
                                className="sortable-th"
                                onClick={() => toggleSort("title")}
                                aria-label={`Sort by finding${sortBy === "title" ? `, currently ${sortDir === "asc" ? "A to Z" : "Z to A"}` : ""}`}
                              >
                                Finding
                                {sortBy === "title" &&
                                  (sortDir === "asc" ? " ▲" : " ▼")}
                              </button>
                            </th>
                            <th scope="col">
                              <button
                                type="button"
                                className="sortable-th"
                                onClick={() => toggleSort("file")}
                                aria-label={`Sort by file${sortBy === "file" ? `, currently ${sortDir === "asc" ? "A to Z" : "Z to A"}` : ""}`}
                              >
                                File
                                {sortBy === "file" &&
                                  (sortDir === "asc" ? " ▲" : " ▼")}
                              </button>
                            </th>
                            <th scope="col">Provider</th>
                            <th scope="col">
                              <span className="visually-hidden">Details</span>
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {visibleFindings.map((f, i) => (
                            <tr
                              key={`${f.id}-${f.file}-${f.line}-${i}`}
                              className="findings-row"
                              tabIndex={0}
                              onClick={() => setSelectedFinding(f)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  setSelectedFinding(f);
                                }
                              }}
                            >
                              <td>
                                <span
                                  className={`badge text-bg-${SEVERITY_BADGE[f.severity]} text-uppercase`}
                                >
                                  {f.severity}
                                </span>
                              </td>
                              <td>{f.title}</td>
                              <td className="finding-file">
                                {f.file}
                                {f.line ? `:${f.line}` : ""}
                              </td>
                              <td>{f.provider ?? "—"}</td>
                              <td>
                                <span className="btn btn-outline-secondary btn-sm">
                                  Details
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {/* Stacked cards at phone width: the five-column table
                    crushes file paths to one character per line and the
                    Details button to one letter per line at 390px, so
                    the same findings render as one legible card each.
                    Hidden on desktop, where the table shows. */}
                {visibleFindings.length > 0 && (
                  <div className="findings-cards no-print">
                    {visibleFindings.map((f, i) => (
                      <article
                        key={`${f.id}-${f.file}-${f.line}-${i}`}
                        className="finding-card"
                        tabIndex={0}
                        onClick={() => setSelectedFinding(f)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setSelectedFinding(f);
                          }
                        }}
                      >
                        <div className="finding-card-top">
                          <span
                            className={`badge text-bg-${SEVERITY_BADGE[f.severity]} text-uppercase`}
                          >
                            {f.severity}
                          </span>
                          {f.provider && (
                            <span className="finding-card-provider">
                              {f.provider}
                            </span>
                          )}
                        </div>
                        <h3 className="finding-card-title">{f.title}</h3>
                        <p className="finding-card-file">
                          {f.file}
                          {f.line ? `:${f.line}` : ""}
                        </p>
                        <span className="btn btn-outline-secondary btn-sm">
                          Details
                        </span>
                      </article>
                    ))}
                  </div>
                )}

                {/* Finding detail drawer */}
                {selectedFinding && (
                  <>
                    <div
                      className="offcanvas-backdrop fade show"
                      onClick={() => setSelectedFinding(null)}
                      aria-hidden="true"
                    />
                    <div
                      className="offcanvas offcanvas-end show finding-drawer"
                      role="dialog"
                      aria-modal="true"
                      aria-label={`Details: ${selectedFinding.title}`}
                      style={{ visibility: "visible" }}
                    >
                      <div className="offcanvas-header">
                        <h3 className="offcanvas-title fs-5">
                          {selectedFinding.title}
                        </h3>
                        <button
                          type="button"
                          className="btn-close"
                          aria-label="Close details"
                          onClick={() => setSelectedFinding(null)}
                        />
                      </div>
                      <div className="offcanvas-body">
                        <p>
                          <span
                            className={`badge text-bg-${SEVERITY_BADGE[selectedFinding.severity]} text-uppercase`}
                          >
                            {selectedFinding.severity}
                          </span>{" "}
                          {selectedFinding.provider && (
                            <span className="badge text-bg-secondary">
                              {selectedFinding.provider}
                            </span>
                          )}
                        </p>
                        <dl className="drawer-meta">
                          <dt>File</dt>
                          <dd>
                            <code>
                              {selectedFinding.file}
                              {selectedFinding.line
                                ? `:${selectedFinding.line}`
                                : ""}
                            </code>
                          </dd>
                          {selectedFinding.masked && (
                            <>
                              <dt>Key</dt>
                              <dd>
                                <code>{selectedFinding.masked}</code>
                              </dd>
                            </>
                          )}
                          {selectedFinding.fingerprint && (
                            <>
                              <dt>Fingerprint</dt>
                              <dd>
                                <code>{selectedFinding.fingerprint}</code>
                              </dd>
                            </>
                          )}
                          {selectedFinding.confidence !== null && (
                            <>
                              <dt>Confidence</dt>
                              <dd>{selectedFinding.confidence}%</dd>
                            </>
                          )}
                        </dl>
                        {selectedFinding.evidence && (
                          <p className="evidence">
                            <code>{selectedFinding.evidence}</code>
                          </p>
                        )}
                        <p className="fix">
                          <span className="fix-label">Fix: </span>
                          {selectedFinding.fix}
                        </p>
                        <div className="btn-row">
                          <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={() => setSelectedFinding(null)}
                          >
                            Close
                          </button>
                        </div>
                      </div>
                    </div>
                  </>
                )}

                {/* Print-only full report: the on-screen table opens its
                    fix in a drawer, which cannot print, so the complete
                    findings render here for the printed page only. */}
                <section className="print-report" aria-label="Full report (print)">
                  <h2>Findings</h2>
                  {report.findings.map((f, i) => (
                    <div
                      className="print-finding"
                      key={`print-${f.id}-${f.file}-${f.line}-${i}`}
                    >
                      <h3>
                        [{f.severity}] {f.title}
                      </h3>
                      <p>
                        File:{" "}
                        <code>
                          {f.file}
                          {f.line ? `:${f.line}` : ""}
                        </code>
                      </p>
                      {f.masked && (
                        <p>
                          Key (masked): <code>{f.masked}</code>
                          {f.fingerprint && (
                            <>
                              {" "}· Fingerprint:{" "}
                              <code>{f.fingerprint}</code>
                            </>
                          )}
                        </p>
                      )}
                      {f.evidence && (
                        <p>
                          Evidence: <code>{f.evidence}</code>
                        </p>
                      )}
                      <p>{f.fix}</p>
                    </div>
                  ))}
                </section>
              </>
            )}
          </>
        )}
      </main>

      <footer className="site-footer">
        <div className="site-footer-inner">
          <p>
            Keys stay masked (first 4 characters only) and never leave
            your browser. Free — no account, no limits.
          </p>
          <details className="footer-more">
            <summary>Learn more</summary>
            <p>
              The repo scan runs entirely in your browser — nothing is
              uploaded, stored, or tracked.
            </p>
            {mode === "sweep" && (
              <p>
                In a Timed sweep, website pages are fetched through the
                app&apos;s server relay, which returns text only, stores
                nothing, and refuses localhost and private addresses. Your
                GitHub token goes only to GitHub, and only if you paste it in.
              </p>
            )}
          </details>
        </div>
      </footer>

      {/* Toasts */}
      <div className="toast-container" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`app-toast${t.kind === "info" ? " toast-info" : ""}`} role="status">
            <span className="toast-dot" aria-hidden="true" />
            <span>{t.message}</span>
          </div>
        ))}
      </div>

      <Genie ctx={genieCtx} />
    </div>
  );
}
