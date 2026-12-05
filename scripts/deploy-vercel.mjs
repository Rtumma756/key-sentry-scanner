// Deploy KeySentry Scanner to Vercel via the connector CLI (project is NOT Git-linked).
// Uploads binary assets with upload_file, inlines text files, then creates a
// production deployment with create_deployment. First run creates the project
// (projectSettings framework null is required for a new project); later runs
// reuse the saved project id in .vercel-project.json.
// Usage: node scripts/deploy-vercel.mjs
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const TEAM_ID = "team_RioNrdga3Q1JDQxnbYBPW1HM";
const VERCEL_CLI = "/opt/hatch/bin/vercel";

const BINARY = new Set([".jpg", ".jpeg", ".png", ".ico", ".webp"]);
const EXCLUDE_DIRS = new Set(["node_modules", ".git", "tests", ".next", "out"]);
const EXCLUDE_FILES = new Set(["scripts/deploy-vercel.mjs", ".vercel-project.json", "tsconfig.tsbuildinfo", "GENIE-HOLD.md"]);

function listFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(ROOT, full);
    if (entry.isDirectory()) {
      if (!EXCLUDE_DIRS.has(entry.name)) listFiles(full, out);
    } else if (!EXCLUDE_FILES.has(rel)) {
      out.push(rel);
    }
  }
  return out;
}

function callTool(name, args) {
  return new Promise((resolve, reject) => {
    execFile(
      VERCEL_CLI,
      ["call-tool", "--name", name, "--arguments-json", JSON.stringify(args)],
      { maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`${name} failed: ${stderr || err.message}`));
        try {
          const outer = JSON.parse(stdout);
          const text = outer?.content?.[0]?.text;
          resolve(text ? JSON.parse(text) : outer);
        } catch (e) {
          reject(new Error(`${name} unparsable output: ${stdout.slice(0, 500)}`));
        }
      }
    );
  });
}

const saved = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, ".vercel-project.json"), "utf-8")); }
  catch { return null; }
})();

const files = listFiles(ROOT).sort();
console.log(`Uploading ${files.length} files...`);
// Every file goes up as a blob (upload_file) and is referenced by sha:
// inlining all file contents into the create_deployment argv overflows
// the OS argument limit (spawn E2BIG) once the JSON gets large.
const deploymentFiles = [];
for (const rel of files) {
  const buf = fs.readFileSync(path.join(ROOT, rel));
  const sha = createHash("sha1").update(buf).digest("hex");
  const res = await callTool("upload_file", {
    teamId: TEAM_ID,
    xVercelDigest: sha,
    contentLength: buf.length,
    requestBody: buf.toString("base64"),
  });
  console.log(`  uploaded ${rel} (${buf.length} bytes, sha ${sha.slice(0, 8)}) ->`, JSON.stringify(res).slice(0, 200));
  deploymentFiles.push({ file: rel, sha, size: buf.length });
}

console.log("Creating production deployment...");
const body = {
  name: "key-sentry-scanner",
  target: "production",
  files: deploymentFiles,
  projectSettings: { framework: null },
};
if (saved?.projectId) body.project = saved.projectId;
const dep = await callTool("create_deployment", { teamId: TEAM_ID, requestBody: body });
console.log(JSON.stringify(dep, null, 2).slice(0, 3000));
const depId = dep?.id || dep?.deployment?.id;
const projectId = dep?.projectId || dep?.project?.id || dep?.deployment?.projectId;
const url = dep?.url || dep?.deployment?.url;
if (projectId && !saved) {
  fs.writeFileSync(path.join(ROOT, ".vercel-project.json"), JSON.stringify({ projectId }, null, 2) + "\n");
  console.log("Saved project id to .vercel-project.json");
}
console.log("deployment:", depId);
console.log("url:", url ? `https://${url}` : "(see above)");
