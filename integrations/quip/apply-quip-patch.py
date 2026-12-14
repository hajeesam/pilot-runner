#!/usr/bin/env python3
"""Idempotent patch: Quip daily.mjs -> resilient navigation + heartbeat + classified result."""
import os, shutil, sys, time
path = sys.argv[1] if len(sys.argv) > 1 else "/home/hatch/workspace/quip-pilot/daily.mjs"
s = open(path).read()
orig = s

HELPERS = '''
// ---- pilot-runner resilience helpers (v1.0.0) ----
const __TRANSIENT = [/ERR_CONNECTION_CLOSED/, /ERR_CONNECTION_RESET/, /ERR_TIMED_OUT/, /ERR_NETWORK_CHANGED/, /ECONNRESET/, /ECONNREFUSED/, /ETIMEDOUT/, /EAI_AGAIN/, /net::ERR_/, /Navigation timeout/, /Target closed/, /socket hang up/i];
function __classify(e) { const t = String(e && e.message ? e.message : e); return __TRANSIENT.some((re) => re.test(t)) ? "TRANSIENT_NET" : "APP_ERROR"; }
function __hb(step) { const f = process.env.PILOT_HEARTBEAT || "/data/home/quip-pilot/heartbeat.json"; try { fs.writeFileSync(f, JSON.stringify({ step, ts: Date.now() })); } catch {} }
async function __gotoRetry(page, url, attempts = 6) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    __hb(`goto ${url} attempt ${i}`);
    try { return await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 }); }
    catch (e) {
      lastErr = e;
      if (__classify(e) !== "TRANSIENT_NET" || i === attempts) throw e;
      const backoff = Math.min(20000, 3000 * 2 ** (i - 1)) + Math.floor(Math.random() * 1000);
      log(`goto transient fail (${String(e).slice(0, 80)}), retry ${i}/${attempts} in ${backoff}ms`);
      await new Promise((r) => setTimeout(r, backoff));
    }
  }
  throw lastErr;
}
async function __standingRetry(fn, attempts = 4) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try { return await fn(); }
    catch (e) { lastErr = e; if (i === attempts) throw e; await new Promise((r) => setTimeout(r, 3000 * i)); }
  }
  throw lastErr;
}
// ---- end pilot-runner helpers ----
'''

if "__gotoRetry" not in s:
    anchor = "const page = await context.newPage();"
    assert anchor in s, "anchor page not found"
    s = s.replace(anchor, HELPERS + "\n" + anchor)
    print("patched: helpers")
else:
    print("SKIP helpers")

for url in ["https://app.quip.network/points", "https://app.quip.network/orderbook"]:
    old = f'await page.goto("{url}", {{ waitUntil: "domcontentloaded", timeout: 60000 }});'
    if old in s:
        s = s.replace(old, f'await __gotoRetry(page, "{url}");')
        print(f"patched: goto {url}")
    else:
        print(f"SKIP goto {url}")

if "__standingRetry(standing)" not in s:
    s = s.replace("const before = await standing();", "const before = await __standingRetry(standing);")
    s = s.replace("const afterQuest = await standing();", "const afterQuest = await __standingRetry(standing);")
    s = s.replace("const st0 = await standing();", "const st0 = await __standingRetry(standing);")
    s = s.replace("const st1 = await standing();", "const st1 = await __standingRetry(standing);")
    s = s.replace("const final = await standing();", "const final = await __standingRetry(standing);")
    print("patched: standing retries")
else:
    print("SKIP standing")

if "__hb(" not in s.split("const result = { date: today")[1].split("} catch")[0] if "const result = { date: today" in s else True:
    s = s.replace('  // Step 1: points page daily sign-in quest', '  __hb("step1 points");\n  // Step 1: points page daily sign-in quest')
    s = s.replace('  // Step 2: orderbook paper swaps', '  __hb("step2 orderbook");\n  // Step 2: orderbook paper swaps')
    s = s.replace('    log("swap row:", row);', '    __hb(`swap ${k + 1}`);\n    log("swap row:", row);')
    print("patched: heartbeats")
else:
    print("SKIP heartbeats")

if "result.class" not in s:
    s = s.replace("""  result.ok = false;
  result.error = String(e).slice(0, 500);""",
"""  result.ok = false;
  result.class = __classify(e);
  result.error = String(e).slice(0, 500);""")
    print("patched: result.class")
else:
    print("SKIP result.class")

if s != orig:
    bak = f"{path}.bak-{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}-pilot-runner"
    shutil.copy2(path, bak)
    open(path, "w").write(s)
    print("backup:", bak)
else:
    print("no changes")
