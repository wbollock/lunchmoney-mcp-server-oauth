import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boot, connect, exchange, rpc, fakeLm, reg } from "./helpers.mjs";
import { TOOL_NAMES, window } from "../tools.mjs";
import { createLm, installGetOnlyFetch } from "../lm.mjs";
import { createSnapshots, summarize } from "../snapshots.mjs";

async function session(over, lm) {
  const s = await boot(over, lm);
  const tok = await (await exchange(s.base, await connect(s.base))).json();
  const call = async (name, args = {}) => {
    const r = await rpc(s.base, tok.access_token, "tools/call", { name, arguments: args });
    const res = r.body?.result;
    return { error: r.body?.error, isError: res?.isError, text: res?.content?.[0]?.text, data: res && !res.isError ? JSON.parse(res.content[0].text) : undefined };
  };
  return { ...s, tok, call };
}

test("exactly the eight allowlisted tools, all read-only", async () => {
  const s = await session();
  const r = await rpc(s.base, s.tok.access_token, "tools/list", {});
  const tools = r.body.result.tools;
  assert.deepEqual(tools.map((t) => t.name).sort(), [...TOOL_NAMES].sort());
  assert.equal(TOOL_NAMES.length, 8);
  for (const t of tools) {
    assert.equal(t.annotations.readOnlyHint, true, t.name);
    assert.doesNotMatch(t.name, /create|update|delete|remove|upsert|split|attach|refresh|trigger/);
  }
  const bad = await s.call("delete_transaction", { id: 1 });
  assert.ok(bad.error || bad.isError, "unknown tool must fail");
  s.close();
});

test("list_transactions caps rows at 500 and windows at 366 days", async () => {
  const calls = [];
  const s = await session({}, fakeLm(calls));
  assert.ok((await s.call("list_transactions", { limit: 501 })).error || (await s.call("list_transactions", { limit: 501 })).isError);
  const tooLong = await s.call("list_transactions", { start_date: "2025-01-01", end_date: "2026-11-01" });
  assert.equal(tooLong.isError, true);
  assert.match(tooLong.text, /at most 366 days/);
  const okRes = await s.call("list_transactions", { start_date: "2026-11-01", end_date: "2026-11-30", limit: 500 });
  assert.equal(okRes.data.count, 5);
  const sent = calls.filter((c) => c.path === "/transactions").pop();
  assert.equal(sent.params.limit, 500);
  assert.equal((await s.call("list_transactions", { start_date: "2026-13-45" })).isError ?? true, true);
  s.close();
});

test("spending_by_category skips income, excluded categories and credits", async () => {
  const s = await session();
  const r = await s.call("spending_by_category", { start_date: "2026-11-01", end_date: "2026-11-30" });
  const by = Object.fromEntries(r.data.categories.map((c) => [c.category, c.total]));
  assert.deepEqual(by, { Groceries: 100, Uncategorized: 7 });
  s.close();
});

test("the other read tools return their data", async () => {
  const s = await session();
  assert.equal((await s.call("get_accounts")).data.accounts.length, 3);
  assert.equal((await s.call("list_categories")).data.categories.length, 3);
  assert.equal((await s.call("list_tags")).data.tags[0].name, "trip");
  assert.equal((await s.call("list_recurring")).data.recurring_items[0].payee, "Netflix");
  assert.equal((await s.call("get_budget")).data.categories[0].name, "Groceries");
  assert.equal((await s.call("list_recurring", { start_date: "2026-11-01" })).isError, true);
  s.close();
});

test("net_worth_trend records one snapshot a day and counts liabilities against net worth", async () => {
  const s = await session();
  const r = await s.call("net_worth_trend", { days: 30 });
  assert.equal(r.data.snapshots.length, 1);
  assert.deepEqual({ ...r.data.snapshots[0], date: undefined }, { date: undefined, assets: 6000.5, liabilities: 250, net: 5750.5, accounts: 3 });
  assert.equal((await s.call("net_worth_trend")).data.snapshots.length, 1, "no second snapshot the same day");
  s.close();
  assert.deepEqual(summarize([{ type: "credit", balance: "10" }], []), { assets: 0, liabilities: 10, net: -10, accounts: 1 });
});

test("audit lines carry tool, timing and row counts but no financial data", async () => {
  const lines = [];
  const orig = console.log;
  console.log = (l) => { lines.push(String(l)); };
  try {
    const s = await session();
    for (const t of ["get_accounts", "list_transactions", "spending_by_category", "list_recurring", "get_budget"]) await s.call(t, { start_date: "2026-11-01", end_date: "2026-11-30" }).catch(() => {});
    s.close();
  } finally { console.log = orig; }
  const log = lines.join("\n");
  assert.match(log, /"event":"tool"/);
  assert.match(log, /"rows":/);
  for (const secret of ["1000.00", "5000.50", "Market", "Employer", "Netflix", "15.99", "Checking", "40.00", "x\""]) assert.ok(!log.includes(secret), `log leaked ${secret}`);
  for (const l of lines) JSON.parse(l);
});

test("the read-only client refuses writes, other hosts and paths off the allowlist", async () => {
  const seen = [];
  const lm = createLm("tok", { fetchImpl: async (u, init) => { seen.push([String(u), init.method]); return new Response("{}", { status: 200 }); } });
  await lm.get("/tags");
  assert.deepEqual(seen[0], ["https://api.lunchmoney.dev/v2/tags", "GET"]);
  for (const p of ["/transactions/5/attachments", "/me/user/settings", "/crypto/manual", "/../v1/me", "/tags/1"]) await assert.rejects(lm.get(p), /not allowed/, p);

  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response("ok");
  installGetOnlyFetch();
  try {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) await assert.rejects(fetch("https://api.lunchmoney.dev/v2/transactions", { method }), /read-only/, method);
    await assert.rejects(fetch("https://api.lunchmoney.dev/v2/tags", { method: "GET", body: "x" }), /read-only/);
    await assert.rejects(fetch("https://evil.example/x"), /read-only/);
    await assert.rejects(fetch("http://api.lunchmoney.dev/v2/tags"), /read-only/);
    assert.equal(await (await fetch("https://api.lunchmoney.dev/v2/tags")).text(), "ok");
  } finally { globalThis.fetch = real; }
});

test("Lunch Money errors never reach the model with upstream detail", async () => {
  const lm = createLm("tok", { fetchImpl: async () => new Response('{"secret":"account 1234"}', { status: 500 }), sleep: async () => {} });
  const s = await session({}, lm);
  const r = await s.call("get_accounts");
  assert.equal(r.isError, true);
  assert.ok(!r.text.includes("1234") && !r.text.includes("secret"));
  s.close();
});

test("window helper", () => {
  assert.throws(() => window("2026-02-01", "2026-01-01", 30), /after/);
  assert.equal(window("2025-11-28", "2026-11-28", 30).start, "2025-11-28"); // 365 days is fine
  assert.throws(() => window("2025-11-01", "2026-11-28", 30), /366/);
});

test("snapshots persist to disk", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snap-"));
  const snaps = createSnapshots(dir, fakeLm());
  assert.equal(await snaps.ensureToday(), true);
  assert.equal(await snaps.ensureToday(), false);
  assert.match(readFileSync(join(dir, "net-worth.jsonl"), "utf8"), /"net":5750.5/);
});

test("an overpaid credit card raises net worth instead of counting as debt", () => {
  assert.deepEqual(summarize([{ type: "credit", balance: "-10" }, { type: "cash", balance: "100" }], []), { assets: 100, liabilities: -10, net: 110, accounts: 2 });
  assert.deepEqual(summarize([{ type: "credit", balance: "40" }, { type: "cash", balance: "100" }], []), { assets: 100, liabilities: 40, net: 60, accounts: 2 });
  assert.equal(summarize([{ type: "cash", balance: "-25" }], []).net, -25, "an overdrawn account stays negative");
});

test("a failed snapshot is reported, with or without older history", async () => {
  const down = { async get() { throw new Error("Lunch Money answered 500"); } };
  const s = await boot({}, down);
  const tok = await (await exchange(s.base, await connect(s.base))).json();
  const call = (args = {}) => rpc(s.base, tok.access_token, "tools/call", { name: "net_worth_trend", arguments: args }).then((r) => r.body.result);
  const fresh = await call();
  assert.equal(fresh.isError, true, "a fresh install with no history must not return success");
  assert.match(fresh.content[0].text, /Could not record today's net worth/);
  s.close();

  // With older history, the old days are returned but the failure is stated.
  const dir = mkdtempSync(join(tmpdir(), "nw-"));
  const { writeFileSync } = await import("node:fs");
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  writeFileSync(join(dir, "net-worth.jsonl"), JSON.stringify({ date: yesterday, assets: 1, liabilities: 0, net: 1, accounts: 1 }) + "\n");
  const s2 = await boot({ DATA_DIR: dir }, down);
  const tok2 = await (await exchange(s2.base, await connect(s2.base))).json();
  const r = (await rpc(s2.base, tok2.access_token, "tools/call", { name: "net_worth_trend", arguments: {} })).body.result;
  const out = JSON.parse(r.content[0].text);
  assert.equal(out.snapshots.length, 1);
  assert.equal(out.today_recorded, false);
  assert.match(out.note, /could not be recorded/);
  s2.close();
});

test("unread response bodies are cancelled on retries, errors and oversize", async () => {
  const cancelled = [];
  const mk = (status, headers = {}) => { const body = new ReadableStream({ cancel() { cancelled.push(status); } }); return new Response(body, { status, headers }); };
  const seq = [mk(503), mk(500)];
  const lm = createLm("t", { fetchImpl: async () => seq.shift(), sleep: async () => {} });
  await assert.rejects(lm.get("/tags"), /answered 500/);
  assert.deepEqual(cancelled, [503, 500], "the retried response and the final error body are both released");
  const cl = [];
  const big = new Response(new ReadableStream({ cancel() { cl.push("big"); } }), { status: 200, headers: { "content-length": String(50 << 20) } });
  await assert.rejects(createLm("t", { fetchImpl: async () => big }).get("/tags"), /too large/);
  assert.deepEqual(cl, ["big"]);
});
