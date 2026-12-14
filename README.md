<div align="center">

<img src="docs/assets/hero.svg" alt="pilot-runner" width="720"/>

# pilot-runner

**Your scheduled browser job keeps dying on a flaky connection — or worse, hanging for 10 minutes before failing. pilot-runner waits for a connectivity window, watches the job's heartbeat, kills it fast when it hangs, and retries only what can heal.**

[![Node](https://img.shields.io/badge/node-%3E%3D18-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Tests](https://img.shields.io/badge/tests-12%2F12%20PASS-brightgreen)](test/runner.test.mjs)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Dependencies](https://img.shields.io/badge/dependencies-0-success)](package.json)

</div>

---

## The problem

A daily browser pilot runs on a cloud box. The box's route to the target site flaps in bursts: `ERR_CONNECTION_CLOSED` in 0.1 s, then fine for a minute, then closed again. The old wrapper launched the job blind, the first `page.goto` died, and the queue burned another attempt. On other days the job hung inside a selector wait and the wrapper sat for 600 s before declaring timeout — burning queue attempts and telling you nothing about *why*.

```
old:  launch → goto dies (0.1s) → attempt burned
      launch → job hangs → 600s timeout → attempt burned, cause unknown

new:  probe: ✗ ✗ ✓ ✓ ✓ → window open → launch
      heartbeat: step1 ✓ step2 ✓ swap 1 ✓ ... → result OK (94s)
      hung? heartbeat stale 150s → kill → retry once
      site unreachable from box? → SITE_DOWN in ~5 min, attempt NOT burned
```

## What it does

| Piece | Job |
|---|---|
| `probe` | Fresh-socket HTTPS samples → classify target `OK` / `FLAKY` / `DOWN` |
| `wait-window` | Poll until K consecutive successes (a usable window) or deadline |
| `runner` | Single-instance lock → wait-for-window → spawn job → heartbeat watchdog (kill fast when stale) → classify outcome → retry only transient |
| `job-helpers` | For Playwright jobs: `gotoRetry` (backoff+jitter on transient net errors), `heartbeat(step)`, `classifyError` |

Outcomes are explicit: `OK`, `TRANSIENT` (retried), `SITE_DOWN` (fast-fail, don't burn the attempt), `HUNG` (killed by watchdog), `APP_ERROR` (no retry — a human should look), `LOCKED`.

## Quickstart

```bash
# Is the target reachable from here, right now?
node src/cli.mjs probe https://app.example.com/points --samples 5

# Wait for a usable window (3 consecutive OK, up to 5 min)
node src/cli.mjs wait-window https://app.example.com/points --need 3

# Run a job resiliently
node src/cli.mjs run --config job.json
```

`job.json`:

```json
{
  "name": "daily-pilot",
  "cmd": "node", "args": ["daily.mjs"],
  "heartbeatFile": "/tmp/daily-heartbeat.json",
  "heartbeatStaleMs": 150000,
  "overallTimeoutMs": 600000,
  "resultFile": "/tmp/daily-result.json",
  "lockFile": "/tmp/daily.lock",
  "retries": 1, "retryBackoffMs": 15000,
  "probe": { "url": "https://app.example.com/points", "needConsecutive": 3, "deadlineMs": 300000, "intervalMs": 5000 }
}
```

In the job (Playwright):

```js
import { gotoRetry, heartbeat } from "./job-helpers.mjs";
heartbeat("step1 points");
await gotoRetry(page, "https://app.example.com/points");
```

The job writes `resultFile` JSON `{ "ok": true }` or `{ "ok": false, "class": "TRANSIENT_NET", "error": "..." }`. The runner trusts `class` when present, else classifies from stderr/result text.

## How the window logic works

```mermaid
flowchart TD
    A[run] --> B{lock free?}
    B -- no --> L[LOCKED]
    B -- yes --> C[probe until 3 consecutive OK]
    C -- deadline --> S[SITE_DOWN fast-fail]
    C -- window open --> D[spawn job]
    D --> E{heartbeat fresh?}
    E -- stale --> H[kill → HUNG → retry once]
    E -- fresh --> F{result?}
    F -- ok --> OK[OK]
    F -- TRANSIENT_NET --> R[backoff → retry]
    F -- APP_ERROR --> X[stop, report]
```

## Real-world verification

Built for a Quip Network daily pilot on an InstaBox cloud box whose route to `app.quip.network` (Netlify) flaps in bursts — measured: box probes alternate `000` (0.09 s) and `200`; the same site from the VM was 3/3 `200`. The old wrapper burned queue attempts (5/8) on blind launches and 600 s hangs.

With pilot-runner (probe window + `gotoRetry` + heartbeat + honest result classification), live runs on 2026-12-14:

- Window opened after 3 probes (10.9 s); a full daily completed in **94 s** with wrapper exit 0 — versus 600 s timeouts before.
- The first resilient run exposed a deeper truth the old wrapper hid: the job "succeeded" while earning nothing (orderbook rows never loaded through the flaky route). The integration now waits/reloads for listing rows, retries wallet-connect rendering, reloads on in-page fetch failures, and reports `ok` only when points actually move — a fake-green daily is worse than a classified failure.
- Later the same day the box route entered a hard burst (probe: `ECONNRESET` streaks, browser `ERR_CONNECTION_CLOSED`): the wrapper classified `TRANSIENT_NET` and retried once, then `SITE_DOWN_FROM_BOX` (exit 3) in ~4.5 min **without burning a daily attempt** — exactly the fail-fast the queue needed. The daily completes when a window opens; the queue retries on `SITE_DOWN` instead of counting it as a job failure.

Integration code lives in [`integrations/quip/`](integrations/quip/): an idempotent patch for the pilot's `daily.mjs` plus `run-daily-v2.sh`, a VM-side wrapper implementing the same semantics across a remote-exec boundary (probe on the box, heartbeat polling, stale-pilot kill, classified exits: `0` ok, `3` site-down-from-box, `1` app error).

## Tests

12 tests (`node test/runner.test.mjs`): flaky-server probe classification, window open/deadline, error classification, `gotoRetry` recovery, runner OK / transient-retry / hung-kill / app-error-no-retry / lock / SITE_DOWN fast-fail.

## Safety

- Kills only the job process it spawned (watchdog), never browsers or other agents' work.
- Retries only transient network classes; app errors stop immediately.
- `SITE_DOWN` is a distinct exit so schedulers/queues can retry later without treating it as a job failure.
- No credentials anywhere; probe uses plain HTTPS GET.

## Layout

| Path | What |
|---|---|
| `src/probe.mjs` | fresh-socket probe + wait-for-window |
| `src/runner.mjs` | lock, watchdog, classification, bounded retry |
| `src/job-helpers.mjs` | `gotoRetry`, `heartbeat`, `classifyError` for browser jobs |
| `src/cli.mjs` | `probe` / `wait-window` / `run` CLI |
| `test/runner.test.mjs` | 12 tests with a socket-killing mock server |
| `integrations/quip/` | Quip daily patch + v2 wrapper |

## License

MIT
