// Daily net-worth snapshots. Lunch Money only keeps monthly balance history, so this process
// records one total per UTC day to a JSON-lines file and serves the trend from it.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Account types whose balance is money owed. Anything else counts as an asset.
const LIABILITY = new Set(["credit", "credit card", "loan", "mortgage", "other liability", "student loan"]);
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

export function summarize(manual, plaid) {
  let assets = 0, liabilities = 0;
  for (const a of [...manual, ...plaid]) {
    if (String(a.status ?? "").toLowerCase() === "closed") continue;
    const v = num(a.to_base ?? a.balance);
    // Keep the sign. A liability is a positive amount owed; an overpaid card is negative and
    // reduces total liabilities, which raises net worth.
    if (LIABILITY.has(String(a.type ?? "").toLowerCase())) liabilities += v; else assets += v;
  }
  const r = (x) => Math.round(x * 100) / 100;
  return { assets: r(assets), liabilities: r(liabilities), net: r(assets - liabilities), accounts: manual.length + plaid.length };
}

export function createSnapshots(dir, lm, log = () => {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "net-worth.jsonl");
  const read = () => {
    try { return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch (e) { if (e.code === "ENOENT") return []; throw e; }
  };
  const today = () => new Date().toISOString().slice(0, 10);
  let inflight = null;
  function ensureToday() {
    // Callers that overlap (a tool call and the hourly timer) share one run.
    inflight ??= take().finally(() => { inflight = null; });
    return inflight;
  }
  async function take() {
    if (read().some((s) => s.date === today())) return false;
    const [manual, plaid] = await Promise.all([lm.get("/manual_accounts"), lm.get("/plaid_accounts")]);
    const list = (x, k) => (Array.isArray(x) ? x : x?.[k] ?? []);
    if (read().some((s) => s.date === today())) return false; // recheck right before the write
    appendFileSync(file, JSON.stringify({ date: today(), ...summarize(list(manual, "manual_accounts"), list(plaid, "plaid_accounts")) }) + "\n", { mode: 0o600 });
    log("snapshot.taken");
    return true;
  }
  return {
    ensureToday, read,
    start() {
      const run = () => ensureToday().catch(() => log("snapshot.failed"));
      run();
      return setInterval(run, 60 * 60 * 1000).unref();
    },
  };
}
