import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLm, installGetOnlyFetch } from "../lm.mjs";
import { createSnapshots } from "../snapshots.mjs";
import { boot, connect, exchange, rpc, fakeLm, reg } from "./helpers.mjs";

test("redirects are never followed", async () => {
  let seen;
  const lm = createLm("t", { fetchImpl: async (_u, init) => { seen = init.redirect; return new Response("{}"); } });
  await lm.get("/tags");
  assert.equal(seen, "error");
  const real = globalThis.fetch;
  let passed;
  globalThis.fetch = async (_i, init) => { passed = init.redirect; return new Response("ok"); };
  installGetOnlyFetch();
  try {
    await fetch("https://api.lunchmoney.dev/v2/tags", { redirect: "follow" });
    assert.equal(passed, "error", "the process-wide guard forces redirect:error even if the caller asks to follow");
  } finally { globalThis.fetch = real; }
});

test("oversized responses are cut off while streaming, not after buffering", async () => {
  let pulled = 0;
  const big = new ReadableStream({ pull(c) { pulled += 1 << 20; c.enqueue(new Uint8Array(1 << 20)); if (pulled > 64 << 20) c.close(); } });
  const lm = createLm("t", { fetchImpl: async () => new Response(big, { status: 200 }) });
  await assert.rejects(lm.get("/transactions"), /too large/);
  assert.ok(pulled < 20 << 20, `read ${pulled} bytes before stopping`);
  const declared = createLm("t", { fetchImpl: async () => new Response("{}", { headers: { "content-length": String(50 << 20) } }) });
  await assert.rejects(declared.get("/tags"), /too large/);
});

test("a malformed success response does not quote its body", async () => {
  const lm = createLm("t", { fetchImpl: async () => new Response("{account: 12345 secret", { status: 200 }) });
  await assert.rejects(lm.get("/tags"), (e) => e.message === "Lunch Money returned an unreadable response" && !/12345|secret/.test(e.message));
});

test("overlapping snapshot requests write one line", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snap-"));
  let calls = 0;
  const lm = { async get(p) { calls++; await new Promise((r) => setTimeout(r, 20)); return p === "/manual_accounts" ? { manual_accounts: [{ type: "cash", balance: "5" }] } : { plaid_accounts: [] }; } };
  const snaps = createSnapshots(dir, lm);
  await Promise.all([snaps.ensureToday(), snaps.ensureToday(), snaps.ensureToday()]);
  assert.equal(readFileSync(join(dir, "net-worth.jsonl"), "utf8").trim().split("\n").length, 1);
  assert.equal(calls, 2, "one pair of API calls, not three");
});

test("calendar-invalid dates are rejected, not rolled into another period", async () => {
  const s = await boot();
  const tok = await (await exchange(s.base, await connect(s.base))).json();
  for (const bad of ["2026-02-30", "2026-04-31", "2026-13-01", "2025-02-29"]) {
    const r = await rpc(s.base, tok.access_token, "tools/call", { name: "list_transactions", arguments: { start_date: bad, end_date: "2026-11-01" } });
    const res = r.body?.result;
    assert.ok(r.body?.error || res?.isError, `${bad} was accepted`);
  }
  const ok = await rpc(s.base, tok.access_token, "tools/call", { name: "list_transactions", arguments: { start_date: "2024-02-29", end_date: "2024-03-01" } });
  assert.equal(ok.body.result.isError, undefined);
  s.close();
});

test("check-digest.sh accepts only a real 64-hex digest", () => {
  const run = (image) => spawnSync("sh", ["deploy/check-digest.sh"], { input: `        image: ${image}\n`, encoding: "utf8" });
  const good = "a".repeat(63) + "1";
  assert.equal(run(`ghcr.io/x/y@sha256:${good}`).status, 0);
  assert.equal(run(`'ghcr.io/x/y@sha256:${good}'`).status, 0, "compose-style single quotes");
  assert.equal(run(`"ghcr.io/x/y@sha256:${good}"`).status, 0, "double quotes");
  assert.notEqual(run("'ghcr.io/wbollock/lunchmoney-mcp@sha256:REPLACE_WITH_THE_RELEASE_DIGEST'").status, 0, "the placeholder in the shipped compose file");
  for (const bad of [`ghcr.io/x/y@sha256:${"0".repeat(64)}`, "ghcr.io/x/y:latest", "ghcr.io/x/y@sha256:abc", `ghcr.io/x/y@sha256:${"a".repeat(64)}zz`, `ghcr.io/x/y@sha256:${"g".repeat(64)}`, `ghcr.io/x/y@sha256:${"A".repeat(64)}`, `ghcr.io/${"x".repeat(80)}/y@sha256:1234`]) {
    assert.notEqual(run(bad).status, 0, bad);
  }
});
