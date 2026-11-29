// Smoke test for lib/genie.ts — fixture report only, never a real key.
// Run: see README.md. Exits non-zero on any failed check.

import {
  answerQuestion,
  buildLiveSnapshot,
  executeScanSnapshot,
  type GenieContext,
} from "../lib/genie";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  // eslint-disable-next-line no-console
  console.log(`${ok ? "PASS" : "FAIL"} — ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures++;
}

// Fixture report: 3 findings, masked values only. The "full key" string
// below is invented for this test and is not a real credential.
const FAKE_FULL_KEY = "sk-proj-" + "Qw7xK9mZ2vB4nR8tY5uP3sA6dF1gH0jL";
const ctxWithReport: GenieContext = {
  phase: "idle",
  scanning: false,
  progress: null,
  error: null,
  report: {
    repoUrl: "https://github.com/example/demo",
    summary: { critical: 1, high: 1, medium: 1, low: 0, total: 3 },
    filesScanned: 12,
    scannedAt: "2026-11-29T12:00:00.000Z",
    findings: [
      {
        title: "Leaked OpenAI API key",
        severity: "critical",
        file: ".env",
        line: 3,
        masked: "sk-p…",
        provider: "OpenAI",
        fix: "Revoke it now at the provider console and issue a new one.",
      },
      {
        title: "Leaked Anthropic API key",
        severity: "high",
        file: "config.py",
        line: 11,
        masked: "sk-a…",
        provider: "Anthropic",
        fix: "Revoke it now at the provider console and issue a new one.",
      },
      {
        title: "Committed .env file",
        severity: "medium",
        file: ".env",
        line: 0,
        masked: null,
        provider: null,
        fix: "Remove the file from git and stop tracking it.",
      },
    ],
    sweep: null,
  },
  sharedView: false,
  mode: "repo",
  sweep: {
    running: false,
    durationMinutes: 5,
    areas: ["GitHub public code"],
    elapsedMs: 0,
    queriesDone: 0,
    reposChecked: 0,
    filesChecked: 0,
    findingsCount: 0,
    error: null,
  },
};

const ctxEmpty: GenieContext = {
  ...ctxWithReport,
  report: null,
  phase: "idle",
};

function main() {
  // 1. Results answer quotes the fixture report's real numbers.
  const results = answerQuestion("What did my scan find?", ctxWithReport).text;
  check("results answer quotes real counts (3 findings, 12 files)", /3 findings in 12 files/.test(results), results.slice(0, 80));
  check("results answer names the critical finding", /Leaked OpenAI API key/.test(results));
  check("results answer shows masked key only", /sk-p…/.test(results) && !results.includes(FAKE_FULL_KEY));

  // 2. A question about a finding by provider answers from that finding.
  const byProvider = answerQuestion("What about the Anthropic key?", ctxWithReport).text;
  check("provider question answers that finding", /Leaked Anthropic API key/.test(byProvider) && /config\.py:11/.test(byProvider));
  check("provider answer keeps the key masked", /sk-a…/.test(byProvider) && !byProvider.includes(FAKE_FULL_KEY));

  // 3. Score policy is the fixed 80 / 50–79 / under-50 policy.
  const score = answerQuestion("What does the score mean?", ctxWithReport).text;
  check("score answer states 80+ billable, 50–79 review, under 50 excluded",
    /80 or more counts as a billable leak/.test(score) && /50 to 79 needs a human review/.test(score) && /under 50 is excluded/.test(score));

  // 4. With no report, Genie says so instead of inventing figures.
  const noReport = answerQuestion("What did my scan find?", ctxEmpty).text;
  check("no-report answer is honest, no figures", /No scan has finished yet/.test(noReport) && !/\d+ findings/.test(noReport));

  // 5. How-to and limits answers carry the app's real limits.
  const howto = answerQuestion("How do I scan a repo?", ctxEmpty).text;
  check("how-to states 25 files / 200 KB / public only",
    /up to 25 files, 200 KB each/.test(howto) && /Public repos only/.test(howto));
  const limits = answerQuestion("Is this free?", ctxEmpty).text;
  check("limits answer: free, no account, no vault, no audits",
    /free/.test(limits) && /no account/.test(limits) && /no vault/.test(limits) && /no audits/.test(limits));

  // 6. Leaked-key answer gives revoke steps and never tests a key.
  const leaked = answerQuestion("I found a leaked key, what should I do?", ctxWithReport).text;
  check("leaked-key answer says revoke + remove from git history",
    /Revoke it now/.test(leaked) && /git history/.test(leaked));
  check("leaked-key answer says never test a leaked key", /never test it to see if it still works/i.test(leaked));

  // 7. Live snapshot + tool executor carry the same real numbers, masked only.
  const snapshot = buildLiveSnapshot(ctxWithReport);
  check("snapshot quotes real summary", /3 findings in 12 files/.test(snapshot) || /3 finding/.test(snapshot));
  check("snapshot shows masked keys only", /sk-p…/.test(snapshot) && !snapshot.includes(FAKE_FULL_KEY));
  const toolOut = executeScanSnapshot(ctxWithReport, {}) as {
    summary?: { total?: number };
    topFindings?: Array<{ masked?: string | null }>;
  };
  check("tool executor returns real summary", toolOut.summary?.total === 3);
  check("tool executor findings are masked only",
    Array.isArray(toolOut.topFindings) && toolOut.topFindings.some((f) => f.masked === "sk-p…"));

  // 8. English only: no Telugu/Gujarati script anywhere in any answer.
  const allAnswers = [results, byProvider, score, noReport, howto, limits, leaked, snapshot].join("\n");
  check("no Telugu/Gujarati script in any answer", !/[\u0C00-\u0C7F\u0A80-\u0AFF]/.test(allAnswers));

  // 9. Talk only: no answer mentions typing, chips, or suggestions.
  check("no answer mentions typing, chips or suggestions",
    !/type your|tap talk|suggestion|chip/i.test(allAnswers));

  // eslint-disable-next-line no-console
  console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main();
