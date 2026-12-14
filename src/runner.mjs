// Resilient job runner: wait for a connectivity window, run the job under
// a heartbeat watchdog, classify the outcome, retry only what can heal.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { waitForWindow } from "./probe.mjs";
import { classifyError } from "./job-helpers.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function acquireLock(lockFile) {
  try {
    const fd = fs.openSync(lockFile, "wx");
    fs.writeSync(fd, String(process.pid));
    return () => { try { fs.closeSync(fd); fs.unlinkSync(lockFile); } catch {} };
  } catch { return null; }
}

async function runOnce(job) {
  const { cmd, args = [], cwd, env = {}, heartbeatFile, heartbeatStaleMs = 120000, overallTimeoutMs = 600000, resultFile } = job;
  if (heartbeatFile) { try { fs.unlinkSync(heartbeatFile); } catch {} }
  const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env, ...(heartbeatFile ? { PILOT_HEARTBEAT: heartbeatFile } : {}) }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  const t0 = Date.now();
  let hung = false, timedOut = false;
  const watchdog = setInterval(() => {
    if (Date.now() - t0 > overallTimeoutMs) { timedOut = true; child.kill("SIGKILL"); return; }
    if (heartbeatFile) {
      try {
        const st = fs.statSync(heartbeatFile);
        if (Date.now() - st.mtimeMs > heartbeatStaleMs) { hung = true; child.kill("SIGKILL"); }
      } catch { if (Date.now() - t0 > heartbeatStaleMs) { hung = true; child.kill("SIGKILL"); } }
    }
  }, 1000);
  const code = await new Promise((res) => child.on("close", res));
  clearInterval(watchdog);
  let result = null;
  if (resultFile) { try { result = JSON.parse(fs.readFileSync(resultFile, "utf8")); } catch {} }
  if (hung) return { status: "HUNG", detail: `no heartbeat for ${heartbeatStaleMs}ms; killed`, out, err, code };
  if (timedOut) return { status: "TIMEOUT", detail: `overall ${overallTimeoutMs}ms exceeded`, out, err, code };
  if (result && result.ok === true) return { status: "OK", detail: "result ok", out, err, code, result };
  const errText = (result && (result.error || result.class)) || err || out;
  const cls = (result && result.class) || classifyError(errText);
  if (cls === "TRANSIENT_NET") return { status: "TRANSIENT", detail: String(errText).slice(0, 200), out, err, code, result };
  if (result && result.ok === false) return { status: "APP_ERROR", detail: String(errText).slice(0, 200), out, err, code, result };
  return { status: code === 0 ? "OK" : "APP_ERROR", detail: `exit ${code}`, out, err, code, result };
}

export async function runJob(job) {
  const { name = "job", lockFile, probe: probeCfg, retries = 2, retryBackoffMs = 15000, log = console.log } = job;
  let release = null;
  if (lockFile) {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    release = acquireLock(lockFile);
    if (!release) return { status: "LOCKED", detail: "another instance holds the lock", attempts: 0 };
  }
  const attempts = [];
  try {
    for (let attempt = 1; attempt <= retries + 1; attempt++) {
      if (probeCfg && probeCfg.url) {
        log(`[${name}] waiting for connectivity window: ${probeCfg.url}`);
        const w = await waitForWindow(probeCfg.url, probeCfg);
        if (!w.ok) {
          attempts.push({ attempt, status: "SITE_DOWN", detail: `no window in ${w.waitedMs}ms (${w.tries} probes)` });
          return { status: "SITE_DOWN", detail: attempts.at(-1).detail, attempts: attempts.length, history: attempts };
        }
        log(`[${name}] window open after ${w.tries} probes (${w.waitedMs}ms)`);
      }
      const r = await runOnce(job);
      attempts.push({ attempt, status: r.status, detail: r.detail });
      log(`[${name}] attempt ${attempt}: ${r.status} — ${r.detail}`);
      if (r.status === "OK") return { status: "OK", detail: r.detail, attempts: attempts.length, history: attempts, result: r.result };
      if (r.status === "APP_ERROR") return { status: "APP_ERROR", detail: r.detail, attempts: attempts.length, history: attempts, result: r.result };
      if (attempt <= retries) await sleep(retryBackoffMs * attempt);
    }
    const last = attempts.at(-1);
    return { status: last.status, detail: last.detail, attempts: attempts.length, history: attempts };
  } finally { if (release) release(); }
}
