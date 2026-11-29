import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boot, connect, exchange, form, json, refresh, reg, rpc, codeFor, ctxOf, CB, SECRET } from "./helpers.mjs";
import { createOwner, totpCode, totpStep, b32decode, b32encode } from "../owner.mjs";

const verifier = () => randomBytes(32).toString("base64url");
const challengeOf = (v) => createHash("sha256").update(v).digest("base64url");

async function startAuthorize(s, { clientId } = {}) {
  let client_id = clientId;
  if (!client_id) client_id = (await (await reg(s.base, { client_name: "Claude", redirect_uris: [CB] })).json()).client_id;
  const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: CB, state: "s", code_challenge: challengeOf("v".repeat(43)), code_challenge_method: "S256", resource: s.base + "/mcp" });
  const page = await fetch(`${s.base}/authorize?${q}`, { redirect: "manual" });
  return { client_id, status: page.status, txn: /name="txn" value="([^"]+)"/.exec(await page.text())?.[1], q };
}

test("TOTP matches the RFC 6238 vectors and base32 round-trips", () => {
  const secret = b32encode(Buffer.from("12345678901234567890"));
  assert.equal(totpCode(secret, 1), "287082");
  assert.equal(totpCode(secret, 37037036), "081804");
  assert.equal(totpStep(59_000), 1);
  const raw = randomBytes(20);
  assert.deepEqual(b32decode(b32encode(raw)), raw);
});

test("registration is closed unless the owner opened the window, and one registration uses it up", async () => {
  const s = await boot();
  const body = { redirect_uris: [CB] };
  const denied = await json(s.base + "/register", body);
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error, "access_denied");
  s.owner.openWindow();
  assert.equal((await json(s.base + "/register", body)).status, 201);
  assert.equal((await json(s.base + "/register", body)).status, 403, "the window had one use");
  s.owner.openWindow(1); // a window that is about to expire
  await new Promise((r) => setTimeout(r, 1300));
  assert.equal((await json(s.base + "/register", body)).status, 403, "an expired window does not count");
  s.close();
});

test("bad registrations are rejected before they can spend the window", async () => {
  const s = await boot();
  s.owner.openWindow();
  assert.equal((await json(s.base + "/register", { redirect_uris: ["https://evil.example/cb"] })).status, 400);
  assert.equal(s.owner.windowOpen(), true, "a rejected request must not consume the window");
  assert.equal((await json(s.base + "/register", { redirect_uris: [CB] })).status, 201);
  s.close();
});

test("consent needs the password AND a valid 2FA code, and never says which was wrong", async () => {
  const s = await boot();
  const a = await startAuthorize(s);
  const cases = { "right password, no code": { password: SECRET }, "right password, wrong code": { password: SECRET, code: "000000" }, "wrong password, right code": { password: "x".repeat(40), code: codeFor(s.base) }, "code only": { code: codeFor(s.base) } };
  const msgs = new Set();
  for (const [name, f] of Object.entries(cases)) {
    const r = await form(s.base + "/consent", { txn: a.txn, ...f });
    assert.equal(r.status, 401, name);
    assert.equal(r.headers.get("location"), null, name);
    msgs.add(/class="err"[^>]*>([^<]+)</.exec(await r.text())?.[1]);
  }
  assert.equal(msgs.size, 1, "every failure gets the same message");
  const ok = await form(s.base + "/consent", { txn: a.txn, password: SECRET, code: codeFor(s.base) });
  assert.equal(ok.status, 303);
  assert.ok(new URL(ok.headers.get("location")).searchParams.get("code"));
  s.close();
});

test("a 2FA code works once, the neighbouring steps work, older ones do not", async () => {
  const s = await boot();
  const c = ctxOf(s.base);
  const code = codeFor(s.base);
  const a = await startAuthorize(s), b = await startAuthorize(s);
  assert.equal((await form(s.base + "/consent", { txn: a.txn, password: SECRET, code })).status, 303);
  assert.equal((await form(s.base + "/consent", { txn: b.txn, password: SECRET, code })).status, 401, "the same code twice");
  // The previous step is still accepted (clock drift), unless it is not newer than the last one used.
  const earlier = totpCode(c.secret, totpStep(c.clock.ms) - 1);
  assert.equal((await form(s.base + "/consent", { txn: b.txn, password: SECRET, code: earlier })).status, 401, "an older step than the one already used");
  c.clock.tick();
  assert.equal((await form(s.base + "/consent", { txn: b.txn, password: SECRET, code: codeFor(s.base) })).status, 303);
  const c2 = await startAuthorize(s);
  const stale = totpCode(c.secret, totpStep(c.clock.ms) - 3); // 90 seconds old
  assert.equal((await form(s.base + "/consent", { txn: c2.txn, password: SECRET, code: stale })).status, 401, "a code from 90 s ago");
  s.close();
});

test("with 2FA not set up, nothing can be approved", async () => {
  const s = await boot({}, undefined, { totp: false });
  const a = await startAuthorize(s);
  const r = await form(s.base + "/consent", { txn: a.txn, password: SECRET, code: "123456" });
  assert.equal(r.status, 503);
  assert.match(await r.text(), /Two-factor authentication is not set up/);
  s.close();
});

test("the consent page asks for both the token and the code", async () => {
  const s = await boot();
  const q = await startAuthorize(s);
  const html = await (await fetch(`${s.base}/authorize?${q.q}`)).text();
  assert.match(html, /name="password"/);
  assert.match(html, /name="code"[^>]*autocomplete="one-time-code"/);
  s.close();
});

test("an app that was never approved goes stale; one that was approved can reconnect", async (t) => {
  const s = await boot();
  const never = (await (await reg(s.base, { redirect_uris: [CB] })).json()).client_id;
  const approved = await connect(s.base);
  await exchange(s.base, approved);
  const real = Date.now;
  t.mock.method(Date, "now", () => real() + 30 * 60_000);
  assert.equal((await startAuthorize(s, { clientId: never })).status, 400, "30 minutes after registering, never approved");
  assert.equal((await startAuthorize(s, { clientId: approved.client_id })).status, 200, "approved clients stay usable");
  s.close();
});

test("revoke-all disconnects every app at once, and apps can be reconnected afterwards", async () => {
  const s = await boot();
  const c = await connect(s.base);
  const tok = await (await exchange(s.base, c)).json();
  const call = (t) => rpc(s.base, t, "tools/list", {}).then((r) => r.status);
  assert.equal(await call(tok.access_token), 200);
  s.owner.revokeAll();
  await new Promise((r) => setTimeout(r, 1200)); // the server re-reads the marker at most once a second
  assert.equal(await call(tok.access_token), 401, "access token");
  assert.equal((await refresh(s.base, c.client_id, tok.refresh_token)).status, 400, "refresh token");
  // A connection made afterwards works.
  const again = await connect(s.base);
  const tok2 = await (await exchange(s.base, again)).json();
  assert.equal(await call(tok2.access_token), 200);
  s.close();
});

test("the 2FA secret is encrypted at rest and unreadable with another MCP_AUTH_TOKEN", () => {
  const dir = mkdtempSync(join(tmpdir(), "own-"));
  const o = createOwner(dir, SECRET);
  const { secret } = o.setupTotp();
  const raw = readFileSync(join(dir, "totp.json"), "utf8");
  assert.ok(!raw.includes(secret), "the secret is on disk in the clear");
  assert.equal(o.totpConfigured(), true);
  assert.equal(createOwner(dir, "another-secret-0123456789abcdef0123456789ab").totpConfigured(), false);
  assert.throws(() => o.setupTotp(), /already set up/);
  assert.doesNotThrow(() => o.setupTotp({ force: true }));
});

test("the CLI: status, totp-setup, open-registration, revoke-all", () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  const run = (...args) => spawnSync("node", ["cli.mjs", ...args], { env: { ...process.env, MCP_AUTH_TOKEN: SECRET, DATA_DIR: dir }, encoding: "utf8" });
  assert.match(run("status").stdout, /NOT set up/);
  assert.equal(run("open-registration").status, 1, "the window needs 2FA first");
  const setup = run("totp-setup");
  assert.equal(setup.status, 0);
  const key = /key:\s+([A-Z2-7]+)/.exec(setup.stdout)[1];
  assert.ok(key.length >= 32);
  assert.notEqual(run("totp-setup").status, 0, "a second setup must refuse");
  assert.match(run("status").stdout, /2FA:\s+set up/);
  assert.match(run("status").stdout, /window:\s+closed/);
  assert.match(run("open-registration").stdout, /may register until/);
  assert.match(run("status").stdout, /window:\s+open until/);
  assert.ok(!run("status").stdout.includes(key), "status never prints the secret");
  assert.match(run("revoke-all").stdout, /disconnected/);
  assert.ok(existsSync(join(dir, "revoke-before.json")));
  assert.equal(run("nonsense").status, 2);
  assert.equal(spawnSync("node", ["cli.mjs", "status"], { env: { ...process.env, MCP_AUTH_TOKEN: "short", DATA_DIR: dir }, encoding: "utf8" }).status, 1);
});
