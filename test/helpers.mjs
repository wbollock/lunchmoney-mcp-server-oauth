import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config.mjs";
import { createApp } from "../server.mjs";

export const SECRET = "test-secret-0123456789abcdef0123456789abcdef";
export const CB = "https://claude.ai/api/mcp/auth_callback";

export const fakeLm = (calls = []) => ({
  async get(path, params = {}) {
    calls.push({ path, params });
    switch (path) {
      case "/manual_accounts": return { manual_accounts: [{ id: 1, name: "Checking", type: "cash", balance: "1000.00", currency: "usd", to_base: 1000, status: "active" }, { id: 2, name: "Card", type: "credit", balance: "250.00", to_base: 250, status: "active" }] };
      case "/plaid_accounts": return { plaid_accounts: [{ id: 9, name: "Savings", type: "depository", balance: "5000.50", to_base: 5000.5 }] };
      case "/categories": return { categories: [{ id: 10, name: "Groceries" }, { id: 11, name: "Salary", is_income: true }, { id: 12, name: "Transfers", exclude_from_totals: true }] };
      case "/tags": return { tags: [{ id: 5, name: "trip" }] };
      case "/transactions": {
        const all = [
          { id: 1, date: "2026-11-01", payee: "Market", amount: "40.00", to_base: 40, category_id: 10 },
          { id: 2, date: "2026-11-02", payee: "Market", amount: "60.00", to_base: 60, category_id: 10 },
          { id: 3, date: "2026-11-03", payee: "Employer", amount: "-3000.00", to_base: -3000, category_id: 11 },
          { id: 4, date: "2026-11-04", payee: "Bank", amount: "500.00", to_base: 500, category_id: 12 },
          { id: 5, date: "2026-11-05", payee: "Cafe", amount: "7.00", to_base: 7, category_id: null },
        ];
        return { transactions: all.slice(params.offset ?? 0, (params.offset ?? 0) + params.limit), has_more: false };
      }
      case "/summary": return { categories: [{ category_id: 10, name: "Groceries", budgeted: 400, spent: 100 }] };
      case "/recurring_items": return { recurring_items: [{ id: 7, payee: "Netflix", amount: "15.99" }] };
      default: throw new Error("unexpected path " + path);
    }
  },
});

export async function boot(over = {}, lm = fakeLm()) {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const cfg = loadConfig({
    LUNCHMONEY_API_TOKEN: "x", MCP_AUTH_TOKEN: SECRET, BASE_URL: base, DATA_DIR: mkdtempSync(join(tmpdir(), "lm-")),
    DATA_PATH_ALLOWED_CIDRS: "", ...over,
  });
  const { app } = createApp(cfg, { lm });
  srv.on("request", app);
  return { base, cfg, close: () => { srv.closeAllConnections(); srv.close(); }, srv };
}

export const form = (url, body, headers = {}) => fetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(body), redirect: "manual" });
export const json = (url, body, headers = {}) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), redirect: "manual" });

export async function connect(base, { redirect = CB, secret = SECRET, headers = {} } = {}) {
  const reg = await json(base + "/register", { client_name: "Claude", redirect_uris: [redirect] }, headers);
  const { client_id } = await reg.json();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: redirect, state: "s1", code_challenge: challenge, code_challenge_method: "S256", resource: base + "/mcp" });
  const page = await fetch(`${base}/authorize?${q}`, { headers, redirect: "manual" });
  const txn = /name="txn" value="([^"]+)"/.exec(await page.text())?.[1];
  const consent = await form(base + "/consent", { txn, password: secret }, headers);
  const loc = new URL(consent.headers.get("location"));
  return { client_id, verifier, code: loc.searchParams.get("code"), loc, redirect };
}

export const exchange = (base, c) => form(base + "/token", { grant_type: "authorization_code", client_id: c.client_id, code: c.code, redirect_uri: c.redirect, code_verifier: c.verifier });
export const refresh = (base, client_id, refresh_token) => form(base + "/token", { grant_type: "refresh_token", client_id, refresh_token });

export async function rpc(base, token, method, params, headers = {}) {
  const r = await json(base + "/mcp", { jsonrpc: "2.0", id: 1, method, params }, { accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, ...headers });
  return { status: r.status, body: await r.json().catch(() => null) };
}
