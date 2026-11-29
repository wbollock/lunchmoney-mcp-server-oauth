import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { boot } from "./helpers.mjs";

// Async on purpose: the server under test lives in this process, and a blocking spawn would freeze it.
const run = (...args) => new Promise((resolve) => {
  const p = spawn("bash", ["deploy/verify.sh", ...args]);
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  p.on("close", (status) => resolve({ status, stdout: out, stderr: "" }));
});

// The post-deploy script is part of the product: keep it honest by running it against a real instance.
test("deploy/verify.sh passes against a running server, and does not spend the registration window", async () => {
  const s = await boot();
  s.owner.openWindow();
  const r = await run(s.base);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /all checks passed/);
  assert.equal(s.owner.windowOpen(), true, "the verifier must not use up an open window");
  s.close();
});

test("deploy/verify.sh --expect-closed passes while the window is closed, and catches an open one", async () => {
  const s = await boot();
  assert.equal((await run(s.base, "--expect-closed")).status, 0);
  s.owner.openWindow();
  const r = await run(s.base, "--expect-closed");
  assert.notEqual(r.status, 0, "an open window must make the strict check fail");
  s.close();
});

test("deploy/verify.sh fails against something that is not this server", async () => {
  const r = await run("http://127.0.0.1:1");
  assert.notEqual(r.status, 0);
});
