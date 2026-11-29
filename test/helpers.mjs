import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config.mjs";
import { createApp } from "../server.mjs";
import { createOwner, totpCode, totpStep } from "../owner.mjs";

export const SECRET = "test-secret-0123456789abcdef0123456789abcdef";
export const CB = "https://claude.ai/api/mcp/auth_callback";

// Behaves like the real API where it matters: transactions come back OLDEST first, filtered by date range.
// Pass rows to use your own data; order "desc" or "shuffled" makes the API return another order.
export const fakeLm = (calls = [], { rows = null, order = "asc" } = {}) => ({
  async get(path, params = {}) {
    calls.push({ path, params });
    switch (path) {
      case "/manual_accounts": return { manual_accounts: [{ id: 1, name: "Checking", type: "cash", balance: "1000.00", currency: "usd", to_base: 1000, status: "active" }, { id: 2, name: "Card", type: "credit", balance: "250.00", to_base: 250, status: "active" }] };
      case "/plaid_accounts": return { plaid_accounts: [{ id: 9, name: "Savings", type: "depository", balance: "5000.50", to_base: 5000.5 }] };
      case "/categories": return { categories: [{ id: 10, name: "Groceries" }, { id: 11, name: "Salary", is_income: true }, { id: 12, name: "Transfers", exclude_from_totals: true }] };
      case "/tags": return { tags: [{ id: 5, name: "trip" }] };
      case "/transactions": {
        const source = rows ?? [
          { id: 1, date: "2026-11-01", payee: "Market", amount: "40.00", to_base: 40, category_id: 10 },
          { id: 2, date: "2026-11-02", payee: "Market", amount: "60.00", to_base: 60, category_id: 10 },
          { id: 3, date: "2026-11-03", payee: "Employer", amount: "-3000.00", to_base: -3000, category_id: 11 },
          { id: 4, date: "2026-11-04", payee: "Bank", amount: "500.00", to_base: 500, category_id: 12 },
          { id: 5, date: "2026-11-05", payee: "Cafe", amount: "7.00", to_base: 7, category_id: null },
        ];
        let all = source.filter((t) => (!params.start_date || t.date >= params.start_date) && (!params.end_date || t.date <= params.end_date))
          .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id)); // oldest first, like the real API
        if (order === "desc") all.reverse();
        if (order === "shuffled") all = all.map((t, i) => [(i * 7919) % 104729, t]).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
        const off = params.offset ?? 0;
        return { transactions: all.slice(off, off + params.limit), has_more: off + params.limit < all.length };
      }
      case "/summary": return { categories: [{ category_id: 10, name: "Groceries", budgeted: 400, spent: 100 }] };
      case "/recurring_items": return { recurring_items: [{ id: 7, payee: "Netflix", amount: "15.99" }] };
      default: throw new Error("unexpected path " + path);
    }
  },
});

// base -> { owner, secret, clock }, so the helpers below can open the registration window and make 2FA codes.
const ctxs = new Map();

export async function boot(over = {}, lm = fakeLm(), { totp = true } = {}) {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const cfg = loadConfig({
    LUNCHMONEY_API_TOKEN: "x", MCP_AUTH_TOKEN: SECRET, BASE_URL: base, DATA_DIR: mkdtempSync(join(tmpdir(), "lm-")),
    DATA_PATH_ALLOWED_CIDRS: "", ...over,
  });
  // The 2FA clock is ours to move: a code works once, so each sign-in in a test needs a later time-step.
  const clock = { ms: Date.now(), tick() { this.ms += 31_000; return this.ms; } };
  const owner = createOwner(cfg.dataDir, cfg.password, { nowMs: () => clock.ms });
  const secret = totp ? owner.setupTotp({ force: true }).secret : null;
  const { app } = createApp(cfg, { lm, clock: () => clock.ms });
  srv.on("request", app);
  ctxs.set(base, { owner, secret, clock, cfg });
  return { base, cfg, owner, secret, clock, close: () => { srv.closeAllConnections(); srv.close(); }, srv };
}

export const ctxOf = (base) => ctxs.get(base);
/** A valid 2FA code for the clock's current time-step. */
export const codeFor = (base) => { const c = ctxs.get(base); return totpCode(c.secret, totpStep(c.clock.ms)); };

export const form = (url, body, headers = {}) => fetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(body), redirect: "manual" });
export const json = (url, body, headers = {}) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), redirect: "manual" });

/** Registers an app the way the owner allows it: open the window, then register. */
export async function reg(base, body, headers = {}) {
  ctxs.get(base).owner.openWindow();
  return json(base + "/register", body, headers);
}

export async function connect(base, { redirect = CB, secret = SECRET, headers = {}, code } = {}) {
  const c = ctxs.get(base);
  const registered = await reg(base, { client_name: "Claude", redirect_uris: [redirect] }, headers);
  const { client_id } = await registered.json();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: redirect, state: "s1", code_challenge: challenge, code_challenge_method: "S256", resource: base + "/mcp" });
  const page = await fetch(`${base}/authorize?${q}`, { headers, redirect: "manual" });
  const txn = /name="txn" value="([^"]+)"/.exec(await page.text())?.[1];
  c.clock.tick();
  const consent = await form(base + "/consent", { txn, password: secret, code: code ?? codeFor(base) }, headers);
  const loc = new URL(consent.headers.get("location"));
  return { client_id, verifier, code: loc.searchParams.get("code"), loc, redirect };
}

export const exchange = (base, c) => form(base + "/token", { grant_type: "authorization_code", client_id: c.client_id, code: c.code, redirect_uri: c.redirect, code_verifier: c.verifier });
export const refresh = (base, client_id, refresh_token) => form(base + "/token", { grant_type: "refresh_token", client_id, refresh_token });

export async function rpc(base, token, method, params, headers = {}) {
  const r = await json(base + "/mcp", { jsonrpc: "2.0", id: 1, method, params }, { accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, ...headers });
  return { status: r.status, body: await r.json().catch(() => null) };
}
