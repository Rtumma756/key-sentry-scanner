/**
 * KeySentry Scanner "Genie" — a floating helper built on the app's own data.
 *
 * Client-side only, English only: keyword/intent matching over a fixed
 * knowledge base. No API key, no backend call, no cost, no LLM — Genie
 * answers from the app's live state (the current scan report, scan
 * progress, timed-sweep state) and from fixed guidance text about how
 * each feature works.
 *
 * Genie never invents numbers: when there is no scan report yet it says
 * so, and every figure it quotes comes from the loaded report. Keys stay
 * masked — Genie only ever repeats the masked form (first 4 characters)
 * that the report itself carries, and it never unmasks or tests a key.
 */
import type { VibeSeverity } from "./scanner";

export interface GenieFinding {
  title: string;
  severity: VibeSeverity;
  file: string;
  line: number;
  masked: string | null;
  provider: string | null;
  fix: string;
}

export interface GenieReport {
  repoUrl: string;
  summary: {
    critical: number;
    high: number;
    medium: number;
    low: number;
    total: number;
  };
  filesScanned: number;
  scannedAt: string;
  findings: GenieFinding[];
  sweep?: {
    durationMinutes: number;
    areas: string[];
    queriesDone: number;
    reposChecked: number;
    filesChecked: number;
    distinctPages: number;
    stoppedReason: string;
    websites: string[];
  } | null;
}

export interface GenieSweepState {
  running: boolean;
  durationMinutes: number;
  areas: string[];
  elapsedMs: number;
  queriesDone: number;
  reposChecked: number;
  filesChecked: number;
  findingsCount: number;
  error: string | null;
}

export interface GenieContext {
  phase: "idle" | "scanning" | "error";
  scanning: boolean;
  progress: { stage: string; filesFetched: number; filesTotal: number } | null;
  error: string | null;
  report: GenieReport | null;
  sharedView: boolean;
  mode: "repo" | "sweep";
  sweep: GenieSweepState;
}

export const GREETING =
  "Hello! I'm Genie, your voice helper for KeySentry Scanner. Speak to me about your scan — what it found, what the score means, how to share a report, or what to do if a key leaked.";

export const FREE_NOTE =
  "Live voice runs on Gemini's free tier — Google may use audio to improve its products. A paid plan (about $0.84/month) keeps it private.";

export const FREE_DETAILS =
  "The free tier costs nothing at your usage. The trade-off: Google may use your voice audio to improve its products. A paid Gemini plan costs about $0.84 a month at the same usage and does not use your audio to improve products. Nothing about the app changes — same Genie, same answers.";

const HELP_TEXT =
  "I can help with how to use KeySentry Scanner — scanning a public repo, timed sweeps, reading your results, the score policy, sharing a report, and what to do if a key leaked. Just ask me out loud — for example, \"What did my scan find?\"";

const LIMITS_TEXT =
  "This app is free, with no account, no caps, no database, no vault, no MCP, no audits and no monitoring. A repo scan runs entirely in your browser — nothing is uploaded, stored or tracked. There is nothing to sign up for and nothing to pay for.";

/* ---------------- Contextual answers (from live app state) ---------------- */

function noReportText(ctx: GenieContext): string | null {
  if (ctx.scanning) {
    const p = ctx.progress;
    return p
      ? `A scan is running right now (${p.stage} — ${p.filesFetched} of ${p.filesTotal} files fetched). Wait for it to finish, then ask me again and I'll read out the results.`
      : "A scan is running right now. Wait for it to finish, then ask me again and I'll read out the results.";
  }
  if (ctx.phase === "error" && ctx.error) {
    return `No scan finished yet — the last attempt failed: ${ctx.error}. Fix the repo URL and scan again, then ask me about the results.`;
  }
  if (!ctx.report) {
    return "No scan has finished yet. Paste a public GitHub repo URL and press Scan repo — or run a timed sweep — and then ask me what it found.";
  }
  return null;
}

function summaryLine(r: GenieReport): string {
  const s = r.summary;
  return `${s.total} finding${s.total === 1 ? "" : "s"} in ${r.filesScanned} file${r.filesScanned === 1 ? "" : "s"} scanned (${s.critical} critical, ${s.high} high, ${s.medium} medium, ${s.low} low)`;
}

function topFindingsText(r: GenieReport, count: number): string {
  const top = r.findings.slice(0, count);
  if (!top.length) return "";
  return top
    .map((f) => {
      const where = f.line ? `${f.file}:${f.line}` : f.file;
      const masked = f.masked ? ` — key shown masked as ${f.masked}` : "";
      return `• [${f.severity}] ${f.title} — ${where}${masked}`;
    })
    .join("\n");
}

function resultsAnswer(ctx: GenieContext): string {
  const none = noReportText(ctx);
  if (none) return none;
  const r = ctx.report as GenieReport;
  const head = ctx.sharedView
    ? `This shared report is for ${r.repoUrl} (scanned ${r.scannedAt}). It found ${summaryLine(r)}.`
    : `Your scan of ${r.repoUrl} (scanned ${r.scannedAt}) found ${summaryLine(r)}.`;
  if (r.findings.length === 0) {
    const clean =
      r.filesScanned === 0
        ? "But no files were actually scanned — only binary files, files over 200 KB, or files the scanner does not read as text — so this is not a clean verdict."
        : "No issues were found in the scanned files.";
    return `${head}\n\n${clean}`;
  }
  const top = topFindingsText(r, 5);
  const more =
    r.findings.length > 5
      ? `\n\nThat's the top 5 of ${r.findings.length} — the full list is in the findings table below, sorted by severity.`
      : "";
  const next =
    r.summary.critical + r.summary.high > 0
      ? "\n\nAny critical or high finding means a key is visible in the code — revoke it at the provider's console and issue a new one. Ask me \"I found a leaked key, what should I do?\" for the full steps."
      : "";
  return `${head}\n\n${top}${more}${next}`;
}

/** Find a finding the user is asking about — by provider or file name. */
export function findFinding(text: string, findings: GenieFinding[]): GenieFinding | null {
  const lower = text.toLowerCase();
  const tokens = lower.split(/[^a-z0-9._-]+/).filter((t) => t.length >= 3);
  for (const t of tokens) {
    const byProvider = findings.find(
      (f) => f.provider && f.provider.toLowerCase().includes(t),
    );
    if (byProvider) return byProvider;
  }
  for (const t of tokens) {
    const byFile = findings.find((f) => f.file.toLowerCase().includes(t));
    if (byFile) return byFile;
  }
  return null;
}

function findingAnswer(f: GenieFinding): string {
  const where = f.line ? `${f.file}:${f.line}` : f.file;
  const masked = f.masked ? ` The key is shown masked as ${f.masked} — Genie never shows the full key.` : "";
  return `[${f.severity}] ${f.title} — found in ${where}.${masked}\n\n${f.fix}`;
}

/* ---------------- Knowledge base ---------------- */

type AnswerFn = (ctx: GenieContext) => string;

interface Intent {
  id: string;
  keywords: string[];
  answer: AnswerFn | string;
}

const INTENTS: Intent[] = [
  {
    id: "greeting",
    keywords: ["hello", "hi", "hey", "good morning", "good afternoon", "good evening"],
    answer: GREETING,
  },
  {
    id: "results",
    keywords: [
      "what did my scan find", "my scan", "my results", "scan results",
      "what did you find", "what did it find", "any leaks", "any keys",
      "how many findings", "how many issues", "findings", "results",
      "what was found", "did it find",
    ],
    answer: resultsAnswer,
  },
  {
    id: "score",
    keywords: [
      "score", "scores", "scoring", "80", "billable", "review", "excluded",
      "confidence", "what does the score mean", "how is it scored",
    ],
    answer: (ctx) =>
      "KeySentry scores a possible leak out of 100. 80 or more counts as a billable leak, 50 to 79 needs a human review, and under 50 is excluded. The score is the scanner's confidence that the match is a real, live secret — a high score means the pattern, the context around it and the shape of the value all point the same way.\n\n" +
      (ctx.report
        ? `Your current report has ${summaryLine(ctx.report)}.`
        : "You have no scan report loaded right now, so there is no score of yours to read out — scan a repo first."),
  },
  {
    id: "severity",
    keywords: ["critical", "severity", "severities", "high finding", "medium finding", "low finding", "what does critical mean"],
    answer: (ctx) => {
      const live = ctx.report
        ? ` Your current report has ${ctx.report.summary.critical} critical, ${ctx.report.summary.high} high, ${ctx.report.summary.medium} medium and ${ctx.report.summary.low} low.`
        : " You have no scan report loaded right now.";
      return (
        "Findings are graded by severity. Critical means a live secret is exposed and must be revoked now. High means a likely secret in code that needs revoking and rotating. Medium is a risky setup — for example a config file that should not be committed. Low is a hygiene note worth fixing when you get to it. The findings table is sorted most severe first." +
        live
      );
    },
  },
  {
    id: "how-scan",
    keywords: [
      "how do i scan", "how to scan", "scan a repo", "how do i use",
      "how to use", "how does the scan work", "get started", "paste",
    ],
    answer:
      "Paste a public GitHub repo URL — github.com/owner/repo, or just owner/repo — and press Scan repo. The scan runs entirely in your browser: it fetches the repo's text files (up to 25 files, 200 KB each), checks each one for leaked API keys and common config mistakes, and shows a findings table sorted by severity. Public repos only. GitHub allows 60 requests an hour per visitor without a token, so a big repo may need a short wait.",
  },
  {
    id: "share",
    keywords: [
      "share", "share link", "share my report", "send the report",
      "download", "copy link", "how do i share",
    ],
    answer:
      "After a scan, press Copy share link — the report is encoded into the page address after #r=, so anyone opening that link sees the same report. Very long reports (over about 30,000 characters in the link) warn you instead, because some apps cut long links off — use Download .md in that case. The download is a Markdown report with the same summary and findings.",
  },
  {
    id: "sweep",
    keywords: [
      "sweep", "timed sweep", "timed", "sweep mode", "scan the web",
      "public code", "code search",
    ],
    answer: (ctx) => {
      const live = ctx.sweep.running
        ? ` A sweep is running right now — ${ctx.sweep.queriesDone} code-search queries done, ${ctx.sweep.reposChecked} repos checked, ${ctx.sweep.filesChecked} pages fetched, ${ctx.sweep.findingsCount} findings so far.`
        : "";
      return (
        "A timed sweep is a user-started scan that keeps going for a set time — 2, 5, 10 or 15 minutes — instead of one repo. Pick a duration and the areas to cover, press Start, and it runs until the time is up or you press Stop. Closing the page ends it.\n\nGitHub public code needs a token: GitHub's code search API needs authentication, so you paste your own fine-grained personal access token (read-only, public repos). It lives only in this tab and goes only to api.github.com. Public websites are fetched through the app's server relay, which returns text only and stores nothing." +
        live
      );
    },
  },
  {
    id: "leaked",
    keywords: [
      "leaked", "leak", "found a key", "my key", "what should i do",
      "revoke", "rotate", "compromised", "exposed key", "secret leaked",
      "i found",
    ],
    answer: (ctx) => {
      // Findings are stored most-severe first, so the first one is the
      // most severe finding in the report.
      const f = ctx.report && ctx.report.findings.length ? ctx.report.findings[0] : null;
      const specific = f
        ? `\n\nThe most severe finding in your report is [${f.severity}] ${f.title} in ${f.file}${f.line ? `:${f.line}` : ""}${f.masked ? ` (masked as ${f.masked})` : ""}.`
        : "";
      return (
        "If a key leaked, treat it as already copied by someone else. Revoke it now at the provider's console and issue a new one, then take the old key out of the code — and out of git history, because deleting the file alone leaves it in past commits — and store the new key in your hosting provider's secret settings instead. Never paste the full key into a chat or a search box, and never test it to see if it still works — testing a leaked key is using a compromised credential." +
        specific
      );
    },
  },
  {
    id: "masked",
    keywords: [
      "masked", "mask", "privacy", "safe", "do keys leave", "is my key safe",
      "upload", "stored", "tracking", "private",
    ],
    answer:
      "Keys stay masked and stay in your browser. A repo scan runs entirely in your browser — nothing is uploaded, stored or tracked. Any key the scanner finds is shown as its first 4 characters only (for example, sk-p…), and the full value is never put in a report, a share link or a download. Genie works the same way: it only ever repeats the masked form.",
  },
  {
    id: "limits",
    keywords: [
      "limit", "limits", "free", "account", "cost", "price", "pay",
      "vault", "audit", "monitoring", "mcp", "caps", "sign up", "signup",
    ],
    answer: LIMITS_TEXT,
  },
  {
    id: "help",
    keywords: ["help", "what can you", "guide", "what do you do"],
    answer: HELP_TEXT,
  },
];

const FALLBACK = HELP_TEXT;

/* ---------------- Gemini Live grounding (Talk mode, live voice) ---------------- */

/**
 * Compact live snapshot for the Gemini Live session: scan state, report
 * summary with the top findings (masked only), sweep state, and the
 * app's limits. Seeded into the session system instruction at connect
 * and re-pushed when the scan state changes mid-conversation. Never
 * invents numbers: when there is no report it says so.
 */
export function buildLiveSnapshot(ctx: GenieContext): string {
  const lines: string[] = [];
  if (ctx.scanning) {
    const p = ctx.progress;
    lines.push(
      p
        ? `A repo scan is running: ${p.stage} — ${p.filesFetched} of ${p.filesTotal} files fetched.`
        : "A repo scan is running.",
    );
  } else if (ctx.report) {
    const r = ctx.report;
    lines.push(
      `Latest scan: ${r.repoUrl}, scanned ${r.scannedAt}. ${summaryLine(r)}.`,
    );
    const top = topFindingsText(r, 5);
    if (top) lines.push(`Top findings:\n${top}`);
    if (r.sweep) {
      lines.push(
        `This report came from a ${r.sweep.durationMinutes}-minute timed sweep (${r.sweep.areas.join(", ")}): ${r.sweep.queriesDone} queries, ${r.sweep.reposChecked} repos checked, ${r.sweep.filesChecked} pages fetched. Stopped: ${r.sweep.stoppedReason}.`,
      );
    }
  } else if (ctx.phase === "error" && ctx.error) {
    lines.push(`No scan has finished. The last attempt failed: ${ctx.error}.`);
  } else {
    lines.push("No scan has finished yet.");
  }
  if (ctx.sweep.running) {
    lines.push(
      `A timed sweep is running (${ctx.sweep.durationMinutes} minutes, ${ctx.sweep.areas.join(", ")}): ${ctx.sweep.queriesDone} queries, ${ctx.sweep.reposChecked} repos checked, ${ctx.sweep.filesChecked} pages fetched, ${ctx.sweep.findingsCount} findings so far.`,
    );
  }
  lines.push(
    "App limits: free, no account, no caps, no database, no vault, no MCP, no audits, no monitoring. Repo scans run in the browser; up to 25 files, 200 KB each; public repos only.",
  );
  return lines.join("\n");
}

/**
 * System instruction for the Live session. The snapshot is the model's
 * only source of numbers — it must never invent a count, a score or a
 * file name, and must say when there is no scan yet. Keys stay masked
 * (first 4 characters only); the model must never unmask or test a key.
 */
export function buildLiveSystemInstruction(snapshot: string): string {
  return [
    "You are Genie, the voice helper inside the KeySentry Scanner app — a free scanner that checks public GitHub repos for leaked API keys. Reply in English. Keep spoken replies short — one or two sentences where possible, plain numbers, no markdown, no lists unless asked.",
    "Use ONLY the numbers in the live snapshot below, and numbers returned by the getScanSnapshot tool. Never invent a finding count, a score, a file name or a percentage. If there is no scan report yet, say so plainly instead of guessing.",
    "Keys are always masked (first 4 characters only, for example sk-p…). Never show, guess or test a full key. If the user asks what to do about a leaked key, tell them to revoke it at the provider console, issue a new one, remove it from the code and from git history, and store the new key in their hosting provider's secret settings.",
    "If the user asks how to use a feature (scanning a repo, timed sweeps, sharing a report, the score policy), explain the steps briefly.",
    `Live snapshot (data as stated inside it):\n${snapshot}`,
  ].join("\n\n");
}

/**
 * Execute the getScanSnapshot tool call client-side, against the
 * already-loaded scan state — zero extra API cost. Returns a plain
 * JSON object the model can read. Findings carry masked values only.
 */
export function executeScanSnapshot(
  ctx: GenieContext,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    scanning: ctx.scanning,
    hasReport: ctx.report !== null,
    sharedView: ctx.sharedView,
    mode: ctx.mode,
  };
  if (ctx.report) {
    const r = ctx.report;
    out.repoUrl = r.repoUrl;
    out.scannedAt = r.scannedAt;
    out.filesScanned = r.filesScanned;
    out.summary = r.summary;
    let findings = r.findings;
    if (typeof args.severity === "string" && args.severity) {
      findings = findings.filter((f) => f.severity === args.severity);
    }
    out.topFindings = findings.slice(0, 5).map((f) => ({
      title: f.title,
      severity: f.severity,
      file: f.file,
      line: f.line,
      masked: f.masked,
      provider: f.provider,
    }));
    if (r.sweep) out.sweep = r.sweep;
  }
  out.sweepRunning = ctx.sweep.running;
  if (ctx.sweep.running) {
    out.sweepLive = {
      durationMinutes: ctx.sweep.durationMinutes,
      areas: ctx.sweep.areas,
      queriesDone: ctx.sweep.queriesDone,
      reposChecked: ctx.sweep.reposChecked,
      filesChecked: ctx.sweep.filesChecked,
      findingsCount: ctx.sweep.findingsCount,
    };
  }
  out.limits = {
    free: true,
    account: false,
    caps: false,
    database: false,
    vault: false,
    mcp: false,
    audits: false,
    monitoring: false,
    maxFiles: 25,
    maxFileKB: 200,
    publicReposOnly: true,
  };
  return out;
}

/**
 * Answer a user question. A question about a specific finding in the
 * loaded report (by provider or file name) is answered first; then the
 * best keyword-matching intent; then the fallback.
 *
 * Matching: a multi-word keyword matches as a phrase; a single-word
 * keyword matches as a whole word only — so "hi" never fires inside
 * "this", and "mask" never fires inside "masked" (which has its own
 * keyword).
 */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function keywordMatches(lower: string, kw: string): boolean {
  if (kw.includes(" ")) return lower.includes(kw);
  return new RegExp(`\\b${escapeRegExp(kw)}\\b`).test(lower);
}

export function answerQuestion(text: string, ctx: GenieContext): { text: string } {
  if (ctx.report && ctx.report.findings.length) {
    const f = findFinding(text, ctx.report.findings);
    if (f) return { text: findingAnswer(f) };
  }
  const lower = text.toLowerCase();
  let best: Intent | null = null;
  let bestHits = 0;
  for (const intent of INTENTS) {
    let hits = 0;
    for (const kw of intent.keywords) {
      if (kw && keywordMatches(lower, kw.toLowerCase())) hits++;
    }
    if (hits > bestHits) {
      bestHits = hits;
      best = intent;
    }
  }
  if (best && bestHits > 0) {
    const fn = best.answer;
    return { text: typeof fn === "function" ? fn(ctx) : fn };
  }
  return { text: FALLBACK };
}
