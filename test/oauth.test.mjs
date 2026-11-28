import test from "node:test";
import assert from "node:assert/strict";
import { boot, connect, exchange, refresh, form, json, CB, SECRET } from "./helpers.mjs";

test("metadata: S256 only, public clients, scope lm.read, resource_metadata path", async () => {
  const { base, close } = await boot();
  const as = await (await fetch(base + "/.well-known/oauth-authorization-server")).json();
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(as.token_endpoint_auth_methods_supported, ["none"]);
  assert.deepEqual(as.scopes_supported, ["lm.read"]);
  assert.ok(as.registration_endpoint.endsWith("/register") && as.revocation_endpoint.endsWith("/revoke"));
  const pr = await (await fetch(base + "/.well-known/oauth-protected-resource/mcp")).json();
  assert.ok(pr.resource.endsWith("/mcp"));
  const r = await fetch(base + "/mcp", { method: "POST" });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate"), /resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/mcp"/);
  close();
});

test("registration accepts only the two Claude callbacks", async () => {
  const { base, close } = await boot();
  for (const ok of [CB, "https://claude.com/api/mcp/auth_callback"]) assert.equal((await json(base + "/register", { redirect_uris: [ok] })).status, 201);
  for (const bad of ["https://evil.example/cb", "http://claude.ai/api/mcp/auth_callback", "https://claude.ai/api/mcp/auth_callback/x", "http://localhost:6274/oauth/callback", "https://claude.ai.evil.example/api/mcp/auth_callback"]) {
    const r = await json(base + "/register", { redirect_uris: [bad] });
    assert.equal(r.status, 400, bad);
    assert.equal((await r.json()).error, "invalid_redirect_uri");
  }
  assert.equal((await json(base + "/register", { redirect_uris: [CB], token_endpoint_auth_method: "client_secret_basic" })).status, 400);
  close();
});

test("registration is rate limited", async () => {
  const { base, close } = await boot();
  let last;
  for (let i = 0; i < 12; i++) last = await json(base + "/register", { redirect_uris: [CB] });
  assert.equal(last.status, 429);
  assert.ok(last.headers.get("retry-after"));
  close();
});

test("full flow, then refresh rotation, then reuse revokes the family", async () => {
  const { base, close } = await boot();
  const c = await connect(base);
  assert.equal(c.loc.searchParams.get("state"), "s1");
  assert.ok(c.loc.searchParams.get("iss"));
  const tok = await (await exchange(base, c)).json();
  assert.equal(tok.token_type, "Bearer");
  assert.equal(tok.expires_in, 3600);
  assert.equal(tok.scope, "lm.read");
  const ok = await fetch(base + "/mcp", { method: "POST", headers: { authorization: `Bearer ${tok.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  assert.equal(ok.status, 200);

  const t2 = await (await refresh(base, c.client_id, tok.refresh_token)).json();
  assert.ok(t2.refresh_token && t2.refresh_token !== tok.refresh_token);
  const replay = await refresh(base, c.client_id, tok.refresh_token);
  assert.equal(replay.status, 400);
  // The new tokens belong to the same family and died with it.
  const after = await fetch(base + "/mcp", { method: "POST", headers: { authorization: `Bearer ${t2.access_token}` } });
  assert.equal(after.status, 401);
  assert.equal((await refresh(base, c.client_id, t2.refresh_token)).status, 400);
  close();
});

test("a code works once; replaying it revokes what it issued", async () => {
  const { base, close } = await boot();
  const c = await connect(base);
  const tok = await (await exchange(base, c)).json();
  assert.equal((await exchange(base, c)).status, 400);
  const r = await fetch(base + "/mcp", { method: "POST", headers: { authorization: `Bearer ${tok.access_token}` } });
  assert.equal(r.status, 401);
  close();
});

test("PKCE: wrong verifier, plain and missing method are refused", async () => {
  const { base, close } = await boot();
  const c = await connect(base);
  assert.equal((await exchange(base, { ...c, verifier: "x".repeat(43) })).status, 400);
  const { client_id } = await (await json(base + "/register", { redirect_uris: [CB] })).json();
  for (const extra of [{ code_challenge_method: "plain" }, { code_challenge_method: "" }, { code_challenge: "short" }]) {
    const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: CB, state: "s", code_challenge: "A".repeat(43), code_challenge_method: "S256", ...extra });
    const r = await fetch(`${base}/authorize?${q}`, { redirect: "manual" });
    assert.equal(r.status, 303);
    assert.equal(new URL(r.headers.get("location")).searchParams.get("error"), "invalid_request");
  }
  close();
});

test("authorize refuses unregistered redirects, other scopes and other resources", async () => {
  const { base, close } = await boot();
  const { client_id } = await (await json(base + "/register", { redirect_uris: [CB] })).json();
  const mk = (o) => `${base}/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri: CB, state: "s", code_challenge: "A".repeat(43), code_challenge_method: "S256", ...o })}`;
  assert.equal((await fetch(mk({ redirect_uri: "https://evil.example/cb" }), { redirect: "manual" })).status, 400);
  assert.equal((await fetch(mk({ redirect_uri: "https://claude.com/api/mcp/auth_callback" }), { redirect: "manual" })).status, 400, "not registered for this client");
  assert.equal(new URL((await fetch(mk({ scope: "lm.write" }), { redirect: "manual" })).headers.get("location")).searchParams.get("error"), "invalid_scope");
  assert.equal(new URL((await fetch(mk({ resource: "https://other.example/mcp" }), { redirect: "manual" })).headers.get("location")).searchParams.get("error"), "invalid_target");
  const page = await fetch(mk({}));
  assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
  assert.doesNotMatch(page.headers.get("content-security-policy"), /unsafe-inline/);
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  close();
});

test("consent: wrong password gives nothing, and lockout follows repeated guesses", async () => {
  const { base, close } = await boot();
  const { client_id } = await (await json(base + "/register", { redirect_uris: [CB] })).json();
  const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: CB, state: "s", code_challenge: "A".repeat(43), code_challenge_method: "S256" });
  const txn = /name="txn" value="([^"]+)"/.exec(await (await fetch(`${base}/authorize?${q}`)).text())[1];
  const bad = await form(base + "/consent", { txn, password: "nope" });
  assert.equal(bad.status, 401);
  assert.equal(bad.headers.get("location"), null);
  assert.equal((await form(base + "/consent", { txn: "garbage", password: SECRET })).status, 400);
  let last;
  for (let i = 0; i < 8; i++) last = await form(base + "/consent", { txn, password: "nope" });
  assert.equal(last.status, 429);
  close();
});

test("client name is shown escaped", async () => {
  const { base, close } = await boot();
  const { client_id } = await (await json(base + "/register", { client_name: "<script>alert(1)</script>", redirect_uris: [CB] })).json();
  const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: CB, state: "s", code_challenge: "A".repeat(43), code_challenge_method: "S256" });
  const html = await (await fetch(`${base}/authorize?${q}`)).text();
  assert.ok(!html.includes("<script>alert") && html.includes("&lt;script&gt;"));
  close();
});

test("revoke endpoint kills the whole family and always answers 200", async () => {
  const { base, close } = await boot();
  const c = await connect(base);
  const tok = await (await exchange(base, c)).json();
  assert.equal((await form(base + "/revoke", { token: "garbage", client_id: c.client_id })).status, 200);
  assert.equal((await form(base + "/revoke", { token: tok.refresh_token, client_id: c.client_id })).status, 200);
  assert.equal((await fetch(base + "/mcp", { method: "POST", headers: { authorization: `Bearer ${tok.access_token}` } })).status, 401);
  assert.equal((await refresh(base, c.client_id, tok.refresh_token)).status, 400);
  close();
});

test("a refresh token is not an access token and vice versa", async () => {
  const { base, close } = await boot();
  const tok = await (await exchange(base, await connect(base))).json();
  assert.equal((await fetch(base + "/mcp", { method: "POST", headers: { authorization: `Bearer ${tok.refresh_token}` } })).status, 401);
  assert.equal((await form(base + "/token", { grant_type: "refresh_token", client_id: "x", refresh_token: tok.access_token })).status, 400);
  close();
});

test("data paths are limited to Claude's range; /authorize and /consent stay open", async () => {
  const { base, close } = await boot({ DATA_PATH_ALLOWED_CIDRS: "160.79.104.0/21", TRUST_PROXY_HOPS: "1" });
  const from = (ip) => ({ "x-forwarded-for": ip });
  for (const p of ["/mcp", "/token", "/register", "/revoke", "/.well-known/oauth-authorization-server"]) {
    const r = await fetch(base + p, { method: p === "/.well-known/oauth-authorization-server" ? "GET" : "POST", headers: from("203.0.113.9") });
    assert.equal(r.status, 403, p);
  }
  assert.notEqual((await fetch(base + "/mcp", { method: "POST", headers: from("160.79.104.5") })).status, 403);
  assert.notEqual((await fetch(base + "/mcp", { method: "POST", headers: from("160.79.111.255") })).status, 403);
  assert.equal((await fetch(base + "/mcp", { method: "POST", headers: from("160.79.112.1") })).status, 403);
  // The browser pages are reachable from anywhere.
  assert.equal((await fetch(base + "/authorize", { headers: from("203.0.113.9") })).status, 400); // reaches the handler (bad request, not forbidden)
  assert.equal((await form(base + "/consent", { txn: "x", password: "y" }, from("203.0.113.9"))).status, 400);
  // A spoofed first hop does not help when the proxy appends the real address.
  assert.equal((await fetch(base + "/mcp", { method: "POST", headers: from("160.79.104.5, 203.0.113.9") })).status, 403);
  close();
});

test("OAuth state survives a restart: a spent refresh token stays spent", async () => {
  const dir = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "lm-"));
  const a = await boot({ DATA_DIR: dir });
  const c = await connect(a.base);
  const tok = await (await exchange(a.base, c)).json();
  await refresh(a.base, c.client_id, tok.refresh_token);
  a.close();
  const b = await boot({ DATA_DIR: dir });
  assert.equal((await refresh(b.base, c.client_id, tok.refresh_token)).status, 400);
  b.close();
});

test("address list: off by default, set by env, and a CLI flag overrides the environment", async () => {
  const { loadConfig } = await import("../config.mjs");
  const base = { LUNCHMONEY_API_TOKEN: "x", MCP_AUTH_TOKEN: SECRET, BASE_URL: "https://lm.example.com" };
  assert.equal(loadConfig(base).allowList, null, "no list unless asked for");
  assert.equal(loadConfig({ ...base, DATA_PATH_ALLOWED_CIDRS: "10.0.0.0/8" }).allowList.check("10.1.2.3"), true);
  const flagged = loadConfig({ ...base, DATA_PATH_ALLOWED_CIDRS: "10.0.0.0/8" }, ["--allowed-cidrs=160.79.104.0/21,153.61.208.0/20"]);
  assert.equal(flagged.allowList.check("10.1.2.3"), false, "the flag replaces the environment");
  assert.equal(flagged.allowList.check("153.61.215.9"), true);
  assert.equal(loadConfig({ ...base, DATA_PATH_ALLOWED_CIDRS: "10.0.0.0/8" }, ["--allowed-cidrs", ""]).allowList, null, "an empty flag removes the limit");
  assert.equal(loadConfig(base, ["--allowed-cidrs", "160.79.104.0/21"]).allowList.check("160.79.105.1"), true);
  assert.throws(() => loadConfig(base, ["--allowed-cidrs=nope"]), /bad entry/);
  assert.throws(() => loadConfig(base, ["--bogus"]), /unknown option/);
  // A missing value must refuse to start, never drop a restriction that the environment set.
  const withEnv = { ...base, DATA_PATH_ALLOWED_CIDRS: "10.0.0.0/8" };
  assert.throws(() => loadConfig(withEnv, ["--allowed-cidrs"]), /needs a value/);
  assert.throws(() => loadConfig(withEnv, ["--allowed-cidrs", "--other"]), /needs a value/);
  assert.equal(loadConfig(withEnv, ["--allowed-cidrs="]).allowList, null, "an explicit empty value is the opt-out");
  // The shipped manifest default ("allow all") really allows everything, IPv4 and IPv6.
  const open = loadConfig(base, ["--allowed-cidrs=0.0.0.0/0,::/0"]).allowList;
  assert.ok(open.check("203.0.113.9") && open.check("2001:db8::1", "ipv6"));
});

test("the consent page may redirect to every configured callback origin and no others", async () => {
  const s = await boot({ EXTRA_REDIRECT_URIS: "http://localhost:6274/oauth/callback,https://inspector.example.com/cb" });
  const { client_id } = await (await json(s.base + "/register", { redirect_uris: ["http://localhost:6274/oauth/callback"] })).json();
  const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: "http://localhost:6274/oauth/callback", state: "s", code_challenge: "A".repeat(43), code_challenge_method: "S256" });
  const csp = (await fetch(`${s.base}/authorize?${q}`)).headers.get("content-security-policy");
  assert.match(csp, /form-action 'self' https:\/\/claude\.ai https:\/\/claude\.com http:\/\/localhost:6274 https:\/\/inspector\.example\.com;/);
  assert.doesNotMatch(csp, /unsafe-inline|\*/);
  s.close();
  const plain = await boot();
  const reg = await (await json(plain.base + "/register", { redirect_uris: [CB] })).json();
  const q2 = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: CB, state: "s", code_challenge: "A".repeat(43), code_challenge_method: "S256" });
  assert.match((await fetch(`${plain.base}/authorize?${q2}`)).headers.get("content-security-policy"), /form-action 'self' https:\/\/claude\.ai https:\/\/claude\.com;/);
  plain.close();
});
