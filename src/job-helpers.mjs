// Helpers for browser jobs (Playwright-style pages): heartbeat + retrying
// navigation that survives burst-flapping connections.
import fs from "node:fs";

const TRANSIENT = [/ERR_CONNECTION_CLOSED/, /ERR_CONNECTION_RESET/, /ERR_TIMED_OUT/, /ERR_NETWORK_CHANGED/,
  /ECONNRESET/, /ECONNREFUSED/, /ETIMEDOUT/, /EAI_AGAIN/, /net::ERR_/, /Navigation timeout/, /Target closed/, /socket hang up/i, /Failed to fetch/i, /NetworkError/i];

export function classifyError(e) {
  const s = String(e && e.message ? e.message : e);
  if (TRANSIENT.some((re) => re.test(s))) return "TRANSIENT_NET";
  return "APP_ERROR";
}

export function heartbeat(step, file = process.env.PILOT_HEARTBEAT) {
  if (!file) return;
  try { fs.writeFileSync(file, JSON.stringify({ step, ts: Date.now() })); } catch {}
}

export async function gotoRetry(page, url, { attempts = 6, timeoutMs = 60000, baseBackoffMs = 3000, maxBackoffMs = 20000, heartbeatFile } = {}) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    heartbeat(`goto ${url} attempt ${i}`, heartbeatFile);
    try {
      return await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    } catch (e) {
      lastErr = e;
      if (classifyError(e) !== "TRANSIENT_NET" || i === attempts) throw e;
      const backoff = Math.min(maxBackoffMs, baseBackoffMs * 2 ** (i - 1)) + Math.floor(Math.random() * 1000);
      await new Promise((r) => setTimeout(r, backoff));
    }
  }
  throw lastErr;
}
