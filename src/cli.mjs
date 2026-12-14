#!/usr/bin/env node
import fs from "node:fs";
import { probe, waitForWindow } from "./probe.mjs";
import { runJob } from "./runner.mjs";

const [cmd, ...rest] = process.argv.slice(2);
const opt = (name, dflt) => { const i = rest.indexOf(name); return i > -1 ? rest[i + 1] : dflt; };

if (cmd === "probe") {
  const url = rest[0];
  const r = await probe(url, { samples: Number(opt("--samples", 5)) });
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.class === "DOWN" ? 1 : 0);
} else if (cmd === "wait-window") {
  const url = rest[0];
  const r = await waitForWindow(url, { needConsecutive: Number(opt("--need", 3)), deadlineMs: Number(opt("--deadline-ms", 300000)), intervalMs: Number(opt("--interval-ms", 5000)),
    onProbe: (p) => console.log(`probe ${p.tries}: ${p.ok ? "ok" : p.detail} streak=${p.streak}`) });
  console.log(JSON.stringify(r));
  process.exit(r.ok ? 0 : 1);
} else if (cmd === "run") {
  const cfg = JSON.parse(fs.readFileSync(opt("--config"), "utf8"));
  const r = await runJob(cfg);
  console.log("OUTCOME:", JSON.stringify({ status: r.status, detail: r.detail, attempts: r.attempts }));
  process.exit(r.status === "OK" ? 0 : 1);
} else {
  console.log("usage: pilot-runner probe <url> | wait-window <url> | run --config job.json");
  process.exit(2);
}
