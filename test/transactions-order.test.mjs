import test from "node:test";
import assert from "node:assert/strict";
import { boot, connect, exchange, rpc, fakeLm } from "./helpers.mjs";
import { LIMITS } from "../tools.mjs";

// A realistic year-ish of data, one row a day for 120 days from 2026-07-01, and a second row on every
// tenth day (a higher id, so it was added later). The true answer is date descending, then id descending.
const DAY = 86_400_000;
const isoDay = (n) => new Date(Date.UTC(2026, 6, 1) + n * DAY).toISOString().slice(0, 10);
function makeRows(days = 120) {
  const rows = [];
  let id = 100;
  for (let d = 0; d < days; d++) {
    rows.push({ id: ++id, date: isoDay(d), payee: `P${d}`, amount: "10.00", to_base: 10, category_id: 10 });
    if (d % 10 === 0) rows.push({ id: ++id, date: isoDay(d), payee: `P${d}b`, amount: "5.00", to_base: 5, category_id: 10 });
  }
  return rows;
}
const truth = (rows) => [...rows].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id));
const FROM = isoDay(0), TO = isoDay(119);

async function session(lm) {
  const s = await boot({}, lm);
  const tok = await (await exchange(s.base, await connect(s.base))).json();
  const call = async (args) => {
    const r = await rpc(s.base, tok.access_token, "tools/call", { name: "list_transactions", arguments: args });
    const res = r.body?.result;
    return { isError: res?.isError, text: res?.content?.[0]?.text, data: res && !res.isError ? JSON.parse(res.content[0].text) : undefined };
  };
  return { ...s, call };
}
const ids = (r) => r.data.transactions.map((t) => t.id);

test("newest first: a 5-row call returns the 5 latest, not the 5 oldest", async () => {
  const rows = makeRows();
  const s = await session(fakeLm([], { rows }));
  const r = await s.call({ start_date: FROM, end_date: TO, limit: 5 });
  assert.deepEqual(ids(r), truth(rows).slice(0, 5).map((t) => t.id));
  assert.equal(r.data.transactions[0].date, TO, "the first row is the latest day, not the earliest");
  assert.ok(r.data.transactions.every((t, i, a) => i === 0 || a[i - 1].date >= t.date), "dates never go up");
  assert.equal(r.data.order, "newest first");
  assert.equal(r.data.has_more, true);
  s.close();
});

test("rows on the same date come most recently added first", async () => {
  const rows = makeRows();
  const s = await session(fakeLm([], { rows }));
  const r = await s.call({ start_date: isoDay(0), end_date: isoDay(0), limit: 10 }); // day 0 has two rows
  assert.equal(r.data.count, 2);
  assert.ok(r.data.transactions[0].id > r.data.transactions[1].id, "the higher id comes first");
  s.close();
});

test("pages with offset walk back through time with no gaps and no repeats", async () => {
  const rows = makeRows();
  const want = truth(rows).map((t) => t.id);
  const s = await session(fakeLm([], { rows }));
  const seen = [];
  for (let offset = 0, guard = 0; guard < 100; guard++) {
    const r = await s.call({ start_date: FROM, end_date: TO, limit: 7, offset });
    seen.push(...ids(r));
    if (!r.data.has_more) { assert.ok(r.data.count <= 7); break; }
    assert.equal(r.data.count, 7, "a page that has more must be full");
    offset += 7;
  }
  assert.deepEqual(seen, want, "all pages joined are exactly the newest-first list");
  assert.equal(new Set(seen).size, rows.length, "no repeats");
  const past = await s.call({ start_date: FROM, end_date: TO, limit: 5, offset: rows.length + 50 });
  assert.deepEqual([past.data.count, past.data.has_more], [0, false], "paging past the end is empty");
  const edge = await s.call({ start_date: FROM, end_date: TO, limit: 5, offset: rows.length - 5 });
  assert.deepEqual([edge.data.count, edge.data.has_more], [5, false], "the last page ends exactly at the oldest row");
  s.close();
});

test("the result does not depend on the order the API returns", async () => {
  const rows = makeRows();
  const want = truth(rows).slice(3, 13).map((t) => t.id);
  for (const order of ["asc", "desc", "shuffled"]) {
    const s = await session(fakeLm([], { rows, order }));
    assert.deepEqual(ids(await s.call({ start_date: FROM, end_date: TO, limit: 10, offset: 3 })), want, order);
    s.close();
  }
});

test("a long window is not downloaded whole: the newest end is asked for first", async () => {
  const rows = makeRows(); // data ends 2026-10-28; ask for a year ending there
  const calls = [];
  const s = await session(fakeLm(calls, { rows }));
  const r = await s.call({ start_date: "2025-11-01", end_date: TO, limit: 5 });
  assert.deepEqual(ids(r), truth(rows).slice(0, 5).map((t) => t.id));
  const tx = calls.filter((c) => c.path === "/transactions");
  assert.equal(tx.length, 1, `one request was enough, got ${tx.length}`);
  assert.equal(tx[0].params.end_date, TO, "it started at the newest day");
  assert.ok(tx[0].params.start_date > "2026-09-01", "and only asked for the newest chunk");
  s.close();
});

test("filters are passed to Lunch Money on every request", async () => {
  const calls = [];
  const s = await session(fakeLm(calls, { rows: makeRows() }));
  await s.call({ start_date: FROM, end_date: TO, limit: 5, offset: 40, category_id: 10, manual_account_id: 3 });
  const tx = calls.filter((c) => c.path === "/transactions");
  assert.ok(tx.length > 1);
  assert.ok(tx.every((c) => c.params.category_id === 10 && c.params.manual_account_id === 3));
  s.close();
});

test("a chunk with too many rows is split, not cut, so the newest rows are never lost", async () => {
  const rows = [];
  for (let i = 0; i < 90; i++) rows.push({ id: 1000 + i, date: isoDay(90 + (i % 30)), amount: "1.00", to_base: 1, payee: "x" }); // 90 rows in one 31-day chunk
  const old = { ...LIMITS };
  LIMITS.maxChunkRows = 40; // pretend a chunk may hold only 40 rows
  try {
    const s = await session(fakeLm([], { rows }));
    const r = await s.call({ start_date: isoDay(60), end_date: isoDay(119), limit: 12 });
    assert.deepEqual(ids(r), truth(rows).slice(0, 12).map((t) => t.id));
    assert.equal(r.data.truncated, undefined, "splitting is not truncation");
    const all = await s.call({ start_date: isoDay(60), end_date: isoDay(119), limit: 100 });
    assert.deepEqual(ids(all), truth(rows).map((t) => t.id));
    s.close();
  } finally { Object.assign(LIMITS, old); }
});

test("one day with more rows than can be held says so instead of pretending", async () => {
  const rows = [];
  for (let i = 0; i < 60; i++) rows.push({ id: 5000 + i, date: isoDay(100), amount: "1.00", to_base: 1, payee: "x" });
  const old = { ...LIMITS };
  LIMITS.maxChunkRows = 40;
  try {
    const s = await session(fakeLm([], { rows }));
    const r = await s.call({ start_date: isoDay(95), end_date: isoDay(105), limit: 10 });
    assert.equal(r.data.truncated, true);
    assert.match(r.data.note, /narrow it/);
    s.close();
  } finally { Object.assign(LIMITS, old); }
});

test("a walk that would take too many requests stops and says it was cut short", async () => {
  const rows = [{ id: 1, date: isoDay(0), amount: "1.00", to_base: 1, payee: "oldest only" }];
  const old = { ...LIMITS };
  LIMITS.maxRequests = 3;
  LIMITS.chunkDays = 7;
  try {
    const s = await session(fakeLm([], { rows }));
    const r = await s.call({ start_date: isoDay(0), end_date: isoDay(119), limit: 5 }); // ~17 week-chunks to reach the one old row
    assert.equal(r.data.truncated, true);
    s.close();
  } finally { Object.assign(LIMITS, old); }
});

test("the limit and the window are still enforced", async () => {
  const s = await session(fakeLm([], { rows: makeRows() }));
  assert.equal((await s.call({ start_date: FROM, end_date: TO, limit: 501 })).isError ?? true, true);
  const wide = await s.call({ start_date: "2025-01-01", end_date: "2026-11-01" });
  assert.equal(wide.isError, true);
  assert.match(wide.text, /at most 366 days/);
  s.close();
});
