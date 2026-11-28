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
    // A redirect would be followed without coming back through this check. The API never redirects.
    return real(input, { ...init, redirect: "error" });
  };
}

// Frees the connection when a body will not be read, instead of holding it until the timeout.
const discard = (res) => res.body?.cancel().catch(() => {});

// Reads at most `max` bytes, stopping as soon as the limit is passed instead of buffering first.
async function readLimited(res, max) {
  if (Number(res.headers.get("content-length")) > max) {
    await discard(res);
    throw new Error("Lunch Money response too large");
  }
  if (!res.body) return "";
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.byteLength;
    if (total > max) {
      await res.body.cancel?.().catch(() => {});
      throw new Error("Lunch Money response too large");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createLm(token, { fetchImpl = (...a) => globalThis.fetch(...a), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  async function get(path, params = {}) {
    if (!PATHS.some((re) => re.test(path))) throw new Error(`path not allowed: ${path}`);
    const url = new URL(BASE + path);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    for (let attempt = 0; ; attempt++) {
      const res = await fetchImpl(url, { method: "GET", headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(20_000) });
      if ([429, 502, 503, 504].includes(res.status) && attempt < 2) {
        await discard(res);
        await sleep(Math.min(1000 * 2 ** attempt, 5000));
        continue;
      }
      if (!res.ok) {
        await discard(res);
        throw new Error(`Lunch Money answered ${res.status}`);
      } // never echo the body: it may hold account data
      const text = await readLimited(res, MAX_BYTES);
      try {
        return JSON.parse(text);
      } catch {
        throw new Error("Lunch Money returned an unreadable response"); // a parse error would quote the body
      }
    }
  }
  return { get };
}
