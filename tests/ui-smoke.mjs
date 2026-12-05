// UI regression smoke test — DocketCA "Matter financial intelligence"
// quality benchmark (see QUALITY-BAR.md): every label legible at
// 390px, no clipped pills, no overflow, every chart figure computed
// from the report's own data, smooth state transitions.
//
//   node tests/ui-smoke.mjs   (also via `npm test`)
//
// Self-contained: rebuilds when the production build is stale, starts
// its own `next start` on a scratch port, drives headless Chromium
// over CDP (no Playwright dependency — the system Chromium is used),
// then stops everything it started. Skips cleanly (exit 0) when no
// Chromium binary is found, so the suite still runs on machines
// without a browser.
//
// Checks (all against a synthetic shared report loaded from a #r=
// hash, plus the home and sweep screens):
//  - 390px: no page overflow, no element outside the viewport
//  - 390px: findings render as stacked cards, table hidden
//  - 390px: drawer value column stays inside the drawer (masked key
//    wraps instead of running off-screen)
//  - 390px: scan form stacks so the full placeholder is legible
//  - severity chart: 4 rows, visible counts equal the summary, bar
//    widths proportional to the counts
//  - 1280px: Details button stays on one line, no overflow
//  - toasts sit bottom-left, clear of the Genie button (bottom-right)

import { spawn, execSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(ROOT);

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} — ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures++;
}

// --- Chromium discovery ---
function findChrome() {
  if (process.env.CHROME && existsSync(process.env.CHROME)) {
    return process.env.CHROME;
  }
  const home = process.env.HOME ?? "";
  const cache = path.join(home, ".cache", "ms-playwright");
  if (existsSync(cache)) {
    for (const dir of readdirSync(cache)) {
      for (const sub of ["chrome-linux64/chrome", "chrome-linux/chrome"]) {
        const p = path.join(cache, dir, sub);
        if (existsSync(p)) return p;
      }
    }
  }
  for (const p of ["/opt/meta-chromium/chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"]) {
    if (existsSync(p)) return p;
  }
  try {
    const out = execSync("which chromium chromium-browser google-chrome google-chrome-stable 2>/dev/null", { encoding: "utf8" }).trim().split("\n")[0];
    if (out) return out;
  } catch { /* none on PATH */ }
  return null;
}

const CHROME = findChrome();
if (!CHROME) {
  console.log("UI SMOKE SKIPPED — no Chromium binary found (set CHROME to run it)");
  process.exit(0);
}

// --- Production build freshness ---
function newestSourceMtime() {
  let newest = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (/\.(ts|tsx|css|json)$/.test(entry.name)) {
        newest = Math.max(newest, statSync(p).mtimeMs);
      }
    }
  };
  for (const d of ["app", "components", "lib"]) walk(path.join(ROOT, d));
  for (const f of ["package.json", "next.config.ts"]) {
    newest = Math.max(newest, statSync(path.join(ROOT, f)).mtimeMs);
  }
  return newest;
}
const buildId = path.join(ROOT, ".next", "BUILD_ID");
if (!existsSync(buildId) || statSync(buildId).mtimeMs < newestSourceMtime()) {
  console.log("UI SMOKE — production build missing or stale, rebuilding…");
  execSync("npm run build", { stdio: "inherit" });
}

// --- Scratch server ---
let server = null;
let base = "";
for (let port = 3217; port <= 3226; port++) {
  const proc = spawn("npx", ["next", "start", "-p", String(port)], {
    cwd: ROOT, stdio: "ignore",
  });
  let up = false;
  for (let i = 0; i < 30; i++) {
    await sleep(500);
    if (proc.exitCode !== null) break;
    try {
      const r = await fetch(`http://127.0.0.1:${port}/`);
      if (r.ok && (await r.text()).includes("KeySentry")) { up = true; break; }
    } catch { /* not up yet */ }
  }
  if (up) { server = proc; base = `http://127.0.0.1:${port}`; break; }
  proc.kill("SIGKILL");
}
if (!server) {
  console.log("FAIL — could not start a production server for the UI smoke test");
  process.exit(1);
}

const cleanup = () => { try { server?.kill("SIGKILL"); } catch {} try { chromeProc?.kill("SIGKILL"); } catch {} };

// --- Headless Chromium via CDP ---
let chromeProc = null;
try {
chromeProc = spawn(CHROME, [
  "--headless=new", "--remote-debugging-port=9335", "--no-sandbox",
  "--disable-gpu", "--hide-scrollbars",
  "--user-data-dir=/tmp/ks-ui-smoke-profile", "about:blank",
], { stdio: "ignore" });

  const waitFor = async (url, tries = 60) => {
    for (let i = 0; i < tries; i++) {
      try { const r = await fetch(url); if (r.ok) return r.json(); } catch {}
      await sleep(500);
    }
    throw new Error("chrome did not start");
  };
  await waitFor("http://127.0.0.1:9335/json/version");
  const targets = await (await fetch("http://127.0.0.1:9335/json/list")).json();
  const pageTarget = targets.find((t) => t.type === "page");
  const pws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((res, rej) => { pws.onopen = res; pws.onerror = rej; });
  let pid = 0;
  const ppending = new Map();
  pws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && ppending.has(msg.id)) {
      const { res, rej } = ppending.get(msg.id);
      ppending.delete(msg.id);
      msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result);
    }
  };
  const p = (method, params = {}) =>
    new Promise((res, rej) => {
      const mid = ++pid;
      ppending.set(mid, { res, rej });
      pws.send(JSON.stringify({ id: mid, method, params }));
    });
  await p("Page.enable");
  await p("Runtime.enable");
  const evalJs = async (expr) => {
    const r = await p("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400));
    return r.result.value;
  };
  const setViewport = (w, h) =>
    p("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 });
  const nav = async (url) => { await p("Page.navigate", { url }); await sleep(2500); };
  const navFresh = async (url) => {
    await p("Page.navigate", { url: "about:blank" });
    await sleep(400);
    await nav(url);
  };
  const settle = async () => {
    await evalJs("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 300))))");
    await sleep(700);
  };

  const MEASURE = `(() => {
    const vw = window.innerWidth;
    const out = { vw, docOverflow: document.documentElement.scrollWidth - vw, overflowing: [] };
    const inScroller = (el) => {
      let a = el.parentElement;
      while (a) {
        const cs = getComputedStyle(a);
        if (a.scrollWidth > a.clientWidth + 1 && (cs.overflowX === 'auto' || cs.overflowX === 'scroll')) return true;
        a = a.parentElement;
      }
      return false;
    };
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      if ((r.right > vw + 1 || r.left < -1) && !inScroller(el)) {
        out.overflowing.push(el.tagName + '.' + (el.className.baseVal ?? el.className ?? '').toString().slice(0, 50) + ' right=' + Math.round(r.right));
      }
    }
    out.overflowing = out.overflowing.slice(0, 10);
    return out;
  })()`;

  function encodeReport(report) {
    const bytes = new TextEncoder().encode(JSON.stringify(report));
    let binary = "";
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  const findings = [
    { id: "vibe-leaked-secret", title: "OpenAI API key", severity: "critical", file: "src/config/settings/production.env", line: 12, masked: "sk-p••••••••••••••••••••••••••••••••••••••", fingerprint: "a1b2c3d4e5f6a7b8", provider: "OpenAI", confidence: 92, evidence: "sk-p…", fix: "Revoke the key in the provider dashboard, remove it from git history, and move it to a secret manager." },
    { id: "vibe-leaked-secret", title: "Anthropic API key", severity: "critical", file: "backend/.env.local", line: 3, masked: "sk-a••••••••••••••••••••••••••••••••••••••", fingerprint: "b2c3d4e5f6a7b8c9", provider: "Anthropic", confidence: 95, evidence: "sk-a…", fix: "Revoke the key and rotate it." },
    { id: "vibe-leaked-secret", title: "AWS access key", severity: "high", file: "infra/terraform/variables.tfvars", line: 8, masked: "AKIA••••••••••••", fingerprint: "c3d4e5f6a7b8c9d0", provider: "AWS", confidence: 88, evidence: "AKIA…", fix: "Deactivate the access key in IAM and use roles instead." },
    { id: "vibe-leaked-secret", title: "Slack webhook URL", severity: "medium", file: "notifications/slack-integration-config.json", line: 5, masked: "http••••••••••••••••••••••••••••••••••••••", fingerprint: "e5f6a7b8c9d0e1f2", provider: "Slack", confidence: 71, evidence: "hooks.slack.com…", fix: "Regenerate the webhook URL." },
    { id: "vibe-committed-env", title: "Committed .env file", severity: "medium", file: ".env", line: 0, masked: null, fingerprint: null, provider: null, confidence: null, evidence: null, fix: "Remove the file from git history and add .env to .gitignore." },
    { id: "vibe-leaked-secret", title: "GitHub personal access token", severity: "high", file: "scripts/deploy.sh", line: 21, masked: "ghp_••••••••••••••••••••••••••••••••••••", fingerprint: "d4e5f6a7b8c9d0e1", provider: "GitHub", confidence: 90, evidence: "ghp_…", fix: "Revoke the token and use a fine-grained token stored in CI secrets." },
    { id: "vibe-config-issue", title: "Hardcoded database password in config", severity: "low", file: "config/database.yml", line: 14, masked: null, fingerprint: null, provider: null, confidence: null, evidence: null, fix: "Move the password to an environment variable." },
  ];
  const report = {
    repoUrl: "https://github.com/acme-corp/very-long-repository-name-for-testing",
    summary: { critical: 2, high: 2, medium: 2, low: 1, total: 7 },
    findings, filesScanned: 25, scannedAt: new Date().toISOString(),
  };
  const reportUrl = `${base}/#r=${encodeReport(report)}`;

  // --- 390px home ---
  await setViewport(390, 844);
  await nav(`${base}/`);
  await settle();
  let m = await evalJs(MEASURE);
  check("390px home: no page overflow", m.docOverflow === 0, `overflow=${m.docOverflow}`);
  check("390px home: nothing outside the viewport", m.overflowing.length === 0, m.overflowing.join("; "));
  const formDir = await evalJs("getComputedStyle(document.querySelector('.scan-form')).flexDirection");
  check("390px home: scan form stacks vertically (full placeholder legible)", formDir === "column", `flex-direction=${formDir}`);

  // --- 390px report ---
  await navFresh(reportUrl);
  await settle();
  m = await evalJs(MEASURE);
  check("390px report: no page overflow", m.docOverflow === 0, `overflow=${m.docOverflow}`);
  check("390px report: nothing outside the viewport", m.overflowing.length === 0, m.overflowing.join("; "));
  const tableDisplay = await evalJs("getComputedStyle(document.querySelector('.findings-table-wrap')).display");
  check("390px report: five-column table hidden", tableDisplay === "none", `display=${tableDisplay}`);
  const cardCount = await evalJs("document.querySelectorAll('.finding-card').length");
  check("390px report: stacked cards show all findings", cardCount === 7, `cards=${cardCount}`);
  const cardOverflow = await evalJs(`(() => {
    const vw = window.innerWidth;
    const bad = [];
    for (const el of document.querySelectorAll('.finding-card, .finding-card *')) {
      const r = el.getBoundingClientRect();
      if (r.right > vw + 1 || r.left < -1) bad.push(el.className.toString().slice(0, 40) + ' right=' + Math.round(r.right));
    }
    return bad.slice(0, 5);
  })()`);
  check("390px report: every card line stays inside the viewport", cardOverflow.length === 0, cardOverflow.join("; "));
  const chart = await evalJs(`(() => {
    const rows = [...document.querySelectorAll('.severity-row')].map((row) => ({
      label: row.querySelector('.severity-label')?.textContent,
      value: row.querySelector('.severity-value')?.textContent,
      barPct: parseFloat(row.querySelector('.severity-bar')?.style.width ?? "0"),
    }));
    return rows;
  })()`);
  check("report: severity chart has 4 labelled rows with visible counts",
    chart.length === 4 && chart.map((r) => r.value).join(",") === "2,2,2,1",
    JSON.stringify(chart));
  const chartProportional = chart.length === 4 &&
    Math.abs(chart[0].barPct - (2 / 7) * 100) < 1 &&
    Math.abs(chart[3].barPct - (1 / 7) * 100) < 1 &&
    chart[0].barPct > chart[3].barPct;
  check("report: severity chart bars are proportional to the live counts", chartProportional, JSON.stringify(chart.map((r) => r.barPct)));
  const sortVisible = await evalJs(`(() => {
    const el = document.querySelector('.sort-mobile');
    if (!el) return false;
    return getComputedStyle(el).display !== 'none' && !!document.querySelector('#sort-select');
  })()`);
  check("390px report: mobile sort control is visible", sortVisible);
  const firstBefore = await evalJs("document.querySelector('.finding-card-title')?.textContent");
  await evalJs(`(() => {
    const sel = document.querySelector('#sort-select');
    sel.value = 'file';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  await sleep(500);
  const firstAfter = await evalJs("document.querySelector('.finding-card-title')?.textContent");
  check("390px report: mobile sort reorders the cards", firstBefore !== firstAfter, `${firstBefore} -> ${firstAfter}`);

  // --- Drawer at 390px ---
  await evalJs("(() => { const c = document.querySelector('.finding-card'); c && c.click(); return !!c; })()");
  await sleep(700);
  const drawer = await evalJs(`(() => {
    const vw = window.innerWidth;
    const body = document.querySelector('.offcanvas-body');
    const bad = [];
    for (const dd of document.querySelectorAll('.drawer-meta dd')) {
      const r = dd.getBoundingClientRect();
      if (r.right > vw + 1) bad.push(dd.textContent.slice(0, 20) + ' right=' + Math.round(r.right));
    }
    return { bad: bad.slice(0, 5), bodyScrolls: body ? body.scrollWidth > body.clientWidth + 1 : null };
  })()`);
  check("390px drawer: masked key and values stay inside the drawer", drawer.bad.length === 0, drawer.bad.join("; "));
  check("390px drawer: no horizontal scrolling inside the drawer", drawer.bodyScrolls === false, `scrolls=${drawer.bodyScrolls}`);

  // --- Toasts clear of the Genie button (toasts bottom-left, the
  // Genie button bottom-right: 16px desktop, 12px on phones) ---
  const toastSide = await evalJs("getComputedStyle(document.querySelector('.toast-container')).left");
  const fabRight = await evalJs("getComputedStyle(document.querySelector('.genie-fab')).right");
  check("toasts sit bottom-left, clear of the Genie button", toastSide === "16px" && (fabRight === "16px" || fabRight === "12px"), `toast left=${toastSide}, fab right=${fabRight}`);

  // --- 1280px report ---
  await setViewport(1280, 900);
  await navFresh(reportUrl);
  await settle();
  m = await evalJs(MEASURE);
  check("1280px report: no page overflow", m.docOverflow === 0, `overflow=${m.docOverflow}`);
  const detailsBtn = await evalJs(`(() => {
    const b = document.querySelector('.findings-table .btn');
    if (!b) return null;
    return { singleLine: b.scrollWidth <= b.clientWidth + 1 && b.offsetHeight <= 44, h: b.offsetHeight, sw: b.scrollWidth, cw: b.clientWidth };
  })()`);
  check("1280px report: Details button stays on one line", detailsBtn?.singleLine === true, JSON.stringify(detailsBtn));

  // --- 390px sweep ---
  await setViewport(390, 844);
  await nav(`${base}/`);
  await settle();
  await evalJs("(() => { const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='Timed sweep'); b && b.click(); return !!b; })()");
  await sleep(600);
  m = await evalJs(MEASURE);
  check("390px sweep: no page overflow", m.docOverflow === 0, `overflow=${m.docOverflow}`);
  check("390px sweep: nothing outside the viewport", m.overflowing.length === 0, m.overflowing.join("; "));

  // --- Carousel step change ---
  await nav(`${base}/`);
  await settle();
  const h2Before = await evalJs("document.querySelector('.how-carousel h2')?.textContent");
  await evalJs("(() => { const btns=[...document.querySelectorAll('.how-dot')]; btns[2] && btns[2].click(); return true; })()");
  await sleep(600);
  const h2After = await evalJs("document.querySelector('.how-carousel h2')?.textContent");
  check("carousel: step 3 shows the labelled example chart", h2After?.includes("Review the report") && h2Before !== h2After, `${h2Before} -> ${h2After}`);
  const chartLabels = await evalJs("(() => { const svg = document.querySelector('.how-visual svg'); if (!svg) return null; return svg.textContent; })()");
  check("carousel: example chart labels every bar with its value", chartLabels?.includes("Crit") && chartLabels?.includes("Example"), chartLabels?.slice(0, 60));
} catch (err) {
  console.error("UI SMOKE ERROR:", err);
  failures++;
} finally {
  cleanup();
}

if (failures > 0) {
  console.error(`UI SMOKE FAILED: ${failures} check(s) failed`);
  process.exit(1);
}
console.log("UI SMOKE OK");
