// Connectivity probe with fresh sockets: classify a target as OK / FLAKY /
// DOWN and wait for a usable window (K consecutive successes). Built for
// egress paths that flap in bursts (connection closed fast, then fine).
import http from "node:http";
import https from "node:https";

export function probeOnce(url, timeoutMs = 10000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let done = false;
    const finish = (ok, detail) => { if (!done) { done = true; resolve({ ok, ms: Date.now() - t0, detail }); } };
    try {
      const u = new URL(url);
      const lib = u.protocol === "https:" ? https : http;
      const req = lib.request(u, { method: "GET", agent: false, timeout: timeoutMs,
        headers: { "user-agent": "pilot-runner-probe/1.0", connection: "close" } }, (res) => {
        res.resume();
        res.on("end", () => finish(res.statusCode < 500, `HTTP ${res.statusCode}`));
        res.on("error", (e) => finish(false, String(e.code || e.message)));
      });
      req.on("timeout", () => { req.destroy(); finish(false, "timeout"); });
      req.on("error", (e) => finish(false, String(e.code || e.message)));
      req.end();
    } catch (e) { finish(false, String(e.message)); }
  });
}

export async function probe(url, { samples = 5, timeoutMs = 10000, gapMs = 300 } = {}) {
  const results = [];
  for (let i = 0; i < samples; i++) {
    results.push(await probeOnce(url, timeoutMs));
    if (gapMs && i < samples - 1) await new Promise((r) => setTimeout(r, gapMs));
  }
  const ok = results.filter((r) => r.ok).length;
  const cls = ok === samples ? "OK" : ok === 0 ? "DOWN" : "FLAKY";
  return { class: cls, ok, fail: samples - ok, samples, results };
}

export async function waitForWindow(url, { needConsecutive = 3, deadlineMs = 300000, intervalMs = 5000, timeoutMs = 10000, onProbe = null } = {}) {
  const t0 = Date.now();
  let streak = 0, tries = 0;
  while (Date.now() - t0 < deadlineMs) {
    const r = await probeOnce(url, timeoutMs);
    tries++;
    streak = r.ok ? streak + 1 : 0;
    if (onProbe) onProbe({ tries, streak, ...r });
    if (streak >= needConsecutive) return { ok: true, tries, waitedMs: Date.now() - t0 };
    await new Promise((res) => setTimeout(res, intervalMs));
  }
  return { ok: false, tries, waitedMs: Date.now() - t0 };
}
