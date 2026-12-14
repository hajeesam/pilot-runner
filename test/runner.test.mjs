import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { probe, waitForWindow } from "../src/probe.mjs";
import { runJob } from "../src/runner.mjs";
import { gotoRetry, classifyError } from "../src/job-helpers.mjs";

let pass = 0, fail = 0;
const check = (name, cond, extra = "") => { if (cond) { pass++; console.log("PASS", name); } else { fail++; console.log("FAIL", name, extra); } };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-runner-test-"));

// Flaky server: destroys first K sockets, then serves 200.
function flakyServer(killFirst) {
  let n = 0;
  const srv = http.createServer((req, res) => { res.writeHead(200); res.end("ok"); });
  srv.on("connection", (s) => { n++; if (n <= killFirst) s.destroy(); });
  return new Promise((res) => srv.listen(0, "127.0.0.1", () => res({ srv, url: `http://127.0.0.1:${srv.address().port}/` })));
}

const { srv, url } = await flakyServer(2);
const p1 = await probe(url, { samples: 5, gapMs: 50 });
check("T1 probe FLAKY on burst failures", p1.class === "FLAKY" && p1.ok >= 2, JSON.stringify(p1));
const w1 = await waitForWindow(url, { needConsecutive: 2, deadlineMs: 8000, intervalMs: 100 });
check("T2 waitForWindow opens after burst", w1.ok === true, JSON.stringify(w1));
srv.close();

const dead = await flakyServer(9999);
const w2 = await waitForWindow(dead.url, { needConsecutive: 2, deadlineMs: 1200, intervalMs: 100 });
check("T3 waitForWindow deadline on DOWN", w2.ok === false, JSON.stringify(w2));
dead.srv.close();

check("T4 classify transient", classifyError(new Error("page.goto: net::ERR_CONNECTION_CLOSED")) === "TRANSIENT_NET");
check("T5 classify app error", classifyError(new Error("selector not found")) === "APP_ERROR");

// gotoRetry against a fake page that fails twice transiently
let tries = 0;
const fakePage = { goto: async () => { tries++; if (tries < 3) throw new Error("net::ERR_CONNECTION_CLOSED"); return "ok"; } };
const gr = await gotoRetry(fakePage, "http://x/", { baseBackoffMs: 10, maxBackoffMs: 20 });
check("T6 gotoRetry recovers", gr === "ok" && tries === 3, `tries=${tries}`);

// Job scripts
const mkJob = (name, body) => { const f = path.join(TMP, name); fs.writeFileSync(f, body); return f; };
const okJob = mkJob("ok.mjs", `import fs from "node:fs"; fs.writeFileSync(process.env.PILOT_HEARTBEAT, "{}"); fs.writeFileSync("${TMP}/r-ok.json", JSON.stringify({ok:true}));`);
const rOk = await runJob({ name: "ok", cmd: "node", args: [okJob], heartbeatFile: `${TMP}/hb1`, resultFile: `${TMP}/r-ok.json`, log: () => {} });
check("T7 runner OK job", rOk.status === "OK" && rOk.attempts === 1, JSON.stringify(rOk));

// transient-then-ok via counter
const counter = `${TMP}/counter`;
const flakyJob = mkJob("flaky.mjs", `import fs from "node:fs"; const c = fs.existsSync("${counter}") ? Number(fs.readFileSync("${counter}","utf8")) : 0; fs.writeFileSync("${counter}", String(c+1)); fs.writeFileSync(process.env.PILOT_HEARTBEAT, "{}"); if (c < 1) { fs.writeFileSync("${TMP}/r-flaky.json", JSON.stringify({ok:false, class:"TRANSIENT_NET", error:"net::ERR_CONNECTION_CLOSED"})); process.exit(1);} fs.writeFileSync("${TMP}/r-flaky.json", JSON.stringify({ok:true}));`);
const rFlaky = await runJob({ name: "flaky", cmd: "node", args: [flakyJob], heartbeatFile: `${TMP}/hb2`, resultFile: `${TMP}/r-flaky.json`, retries: 2, retryBackoffMs: 50, log: () => {} });
check("T8 runner retries transient then OK", rFlaky.status === "OK" && rFlaky.attempts === 2, JSON.stringify(rFlaky));

// hung job: writes heartbeat once then sleeps forever
const hangJob = mkJob("hang.mjs", `import fs from "node:fs"; fs.writeFileSync(process.env.PILOT_HEARTBEAT, "{}"); setTimeout(()=>{}, 60000);`);
const rHang = await runJob({ name: "hang", cmd: "node", args: [hangJob], heartbeatFile: `${TMP}/hb3`, heartbeatStaleMs: 1500, overallTimeoutMs: 20000, retries: 0, log: () => {} });
check("T9 runner kills hung job fast", rHang.status === "HUNG", JSON.stringify(rHang));

// app error: no retry
const appJob = mkJob("app.mjs", `import fs from "node:fs"; fs.writeFileSync(process.env.PILOT_HEARTBEAT, "{}"); fs.writeFileSync("${TMP}/r-app.json", JSON.stringify({ok:false, error:"selector missing"})); process.exit(1);`);
const rApp = await runJob({ name: "app", cmd: "node", args: [appJob], heartbeatFile: `${TMP}/hb4`, resultFile: `${TMP}/r-app.json`, retries: 3, retryBackoffMs: 10, log: () => {} });
check("T10 runner APP_ERROR no retry", rApp.status === "APP_ERROR" && rApp.attempts === 1, JSON.stringify(rApp));

// lock: second run while first holds lock -> LOCKED (simulate by pre-creating lock)
const lockFile = `${TMP}/job.lock`;
fs.writeFileSync(lockFile, "99999");
const rLock = await runJob({ name: "lock", cmd: "node", args: [okJob], lockFile, log: () => {} });
check("T11 runner LOCKED", rLock.status === "LOCKED", JSON.stringify(rLock));

// SITE_DOWN fast-fail via probe
const dead2 = await flakyServer(9999);
const t0 = Date.now();
const rDown = await runJob({ name: "down", cmd: "node", args: [okJob], probe: { url: dead2.url, needConsecutive: 2, deadlineMs: 1500, intervalMs: 100 }, log: () => {} });
check("T12 runner SITE_DOWN fast", rDown.status === "SITE_DOWN" && Date.now() - t0 < 6000, JSON.stringify(rDown));
dead2.srv.close();

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`RESULT: ${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
