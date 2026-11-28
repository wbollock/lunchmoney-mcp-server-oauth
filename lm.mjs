// Read-only Lunch Money client. Two independent guards keep this server from ever changing
// data: the client only builds GET requests for an allowlist of paths, and the process-wide
// fetch refuses anything that is not a GET to the Lunch Money API host.
const HOST = "api.lunchmoney.dev";
const BASE = `https://${HOST}/v2`;
const PATHS = [
  /^\/me$/, /^\/manual_accounts$/, /^\/plaid_accounts$/, /^\/transactions$/, /^\/categories$/,
  /^\/tags$/, /^\/recurring_items$/, /^\/summary$/, /^\/balance_history$/,
];
const MAX_BYTES = 8 << 20;

export function installGetOnlyFetch() {
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const req = input instanceof Request ? input : null;
    const method = String(init.method ?? req?.method ?? "GET").toUpperCase();
    const url = new URL(req ? req.url : String(input));
    if (method !== "GET" || url.protocol !== "https:" || url.hostname !== HOST || init.body != null)
      throw new Error(`blocked outbound ${method} ${url.hostname}: this server is read-only`);
    return real(input, init);
  };
}

export function createLm(token, { fetchImpl = (...a) => globalThis.fetch(...a), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  async function get(path, params = {}) {
    if (!PATHS.some((re) => re.test(path))) throw new Error(`path not allowed: ${path}`);
    const url = new URL(BASE + path);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    for (let attempt = 0; ; attempt++) {
      const res = await fetchImpl(url, { method: "GET", headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
      if ([429, 502, 503, 504].includes(res.status) && attempt < 2) {
        await sleep(Math.min(1000 * 2 ** attempt, 5000));
        continue;
      }
      if (!res.ok) throw new Error(`Lunch Money answered ${res.status}`); // never echo the body: it may hold account data
      const text = await res.text();
      if (text.length > MAX_BYTES) throw new Error("Lunch Money response too large");
      return JSON.parse(text);
    }
  }
  return { get };
}
