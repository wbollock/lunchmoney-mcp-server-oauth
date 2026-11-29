// The only tools this server offers. All are read-only; none takes an id that could address a
// write. Row counts and date windows are capped here, not left to the caller.
import { z } from "zod";

export const TOOL_NAMES = ["get_accounts", "list_transactions", "spending_by_category", "get_budget", "list_recurring", "net_worth_trend", "list_categories", "list_tags"];
export const MAX_ROWS = 500;
export const MAX_DAYS = 366;
const MAX_TEXT = 200_000;

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD").refine((s) => { const t = Date.parse(s + "T00:00:00Z"); return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s; }, "not a real calendar date");
const day = (s) => Date.parse(s + "T00:00:00Z") / 86_400_000;
const iso = (d) => new Date(d * 86_400_000).toISOString().slice(0, 10);
const todayDay = () => Math.floor(Date.now() / 86_400_000);
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const list = (x, key) => (Array.isArray(x) ? x : x?.[key] ?? []);

// Resolve an optional window to at most MAX_DAYS (about a year). Throws a message the model can act on.
export function window(start, end, defaultDays) {
  const e = end ? day(end) : todayDay();
  const s = start ? day(start) : e - defaultDays;
  if (s > e) throw new Error("start_date is after end_date");
  if (e - s > MAX_DAYS) throw new Error(`the range may cover at most ${MAX_DAYS} days; ask for a shorter one`);
  return { start: iso(s), end: iso(e) };
}

const ok = (data) => {
  let text = JSON.stringify(data);
  if (text.length > MAX_TEXT) text = JSON.stringify({ truncated: true, note: "result too large; narrow the request", preview: text.slice(0, 20_000) });
  return { content: [{ type: "text", text }] };
};
const fail = (msg) => ({ isError: true, content: [{ type: "text", text: msg }] });

const trimTx = (t) => ({
  id: t.id, date: t.date, payee: t.payee, amount: t.amount, currency: t.currency, to_base: t.to_base,
  category_id: t.category_id ?? null, status: t.status, is_pending: t.is_pending, notes: t.notes ? String(t.notes).slice(0, 200) : undefined,
  manual_account_id: t.manual_account_id ?? null, plaid_account_id: t.plaid_account_id ?? null, tag_ids: t.tag_ids ?? t.tags?.map?.((x) => x.id) ?? [],
});

export function registerTools(server, { lm, snapshots, record }) {
  const tool = (name, description, schema, fn) =>
    server.registerTool(name, { description, inputSchema: schema, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
      async (args) => {
        const t0 = Date.now();
        try {
          const { data, rows } = await fn(args ?? {});
          record?.({ tool: name, ok: true, ms: Date.now() - t0, rows });
          return ok(data);
        } catch (e) {
          record?.({ tool: name, ok: false, ms: Date.now() - t0 });
          return fail(e instanceof Error && !/^Lunch Money|fetch|blocked/.test(e.message) ? e.message : "Lunch Money request failed; try again later");
        }
      });

  tool("get_accounts", "List all accounts (manual and synced) with current balances.", {}, async () => {
    const [m, p] = await Promise.all([lm.get("/manual_accounts"), lm.get("/plaid_accounts")]);
    const rows = [
      ...list(m, "manual_accounts").map((a) => ({ source: "manual", id: a.id, name: a.name, institution: a.institution_name, type: a.type, balance: a.balance, currency: a.currency, to_base: a.to_base, status: a.status })),
      ...list(p, "plaid_accounts").map((a) => ({ source: "synced", id: a.id, name: a.name ?? a.display_name, institution: a.institution_name, type: a.type, balance: a.balance, currency: a.currency, to_base: a.to_base, status: a.status })),
    ];
    return { data: { accounts: rows }, rows: rows.length };
  });

  tool("list_transactions", `List transactions in a date range of at most ${MAX_DAYS} days, newest first, ${MAX_ROWS} rows at most per call.`, {
    start_date: date.optional().describe("YYYY-MM-DD; default 30 days before end_date"),
    end_date: date.optional().describe("YYYY-MM-DD; default today"),
    category_id: z.coerce.number().int().positive().optional(),
    manual_account_id: z.coerce.number().int().positive().optional(),
    plaid_account_id: z.coerce.number().int().positive().optional(),
    tag_id: z.coerce.number().int().positive().optional(),
    limit: z.coerce.number().int().min(1).max(MAX_ROWS).optional().describe(`default 100, at most ${MAX_ROWS}`),
    offset: z.coerce.number().int().min(0).max(100_000).optional(),
  }, async (a) => {
    const w = window(a.start_date, a.end_date, 30);
    const limit = a.limit ?? 100;
    const res = await lm.get("/transactions", { start_date: w.start, end_date: w.end, category_id: a.category_id, manual_account_id: a.manual_account_id, plaid_account_id: a.plaid_account_id, tag_id: a.tag_id, limit, offset: a.offset ?? 0 });
    const rows = list(res, "transactions").slice(0, limit).map(trimTx);
    return { data: { start_date: w.start, end_date: w.end, count: rows.length, has_more: res?.has_more ?? rows.length === limit, transactions: rows }, rows: rows.length };
  });

  tool("spending_by_category", "Total spending per category over a date range (at most a year). Income and categories excluded from totals are left out.", {
    start_date: date.optional().describe("default 30 days before end_date"),
    end_date: date.optional().describe("default today"),
  }, async (a) => {
    const w = window(a.start_date, a.end_date, 30);
    const cats = list(await lm.get("/categories", { format: "flattened" }), "categories");
    const byId = new Map(cats.map((c) => [c.id, c]));
    const totals = new Map();
    let seen = 0, truncated = false;
    for (let offset = 0; ; offset += MAX_ROWS) {
      if (offset >= 5000) { truncated = true; break; } // 10 pages: a hard ceiling on work per call
      const page = list(await lm.get("/transactions", { start_date: w.start, end_date: w.end, limit: MAX_ROWS, offset }), "transactions");
      for (const t of page) {
        seen++;
        const c = byId.get(t.category_id);
        if (t.is_pending || c?.is_income || c?.exclude_from_totals) continue;
        const amt = num(t.to_base ?? t.amount);
        if (amt <= 0) continue; // credits and refunds are not spending
        const key = t.category_id ?? 0;
        totals.set(key, (totals.get(key) ?? 0) + amt);
      }
      if (page.length < MAX_ROWS) break;
    }
    const out = [...totals].map(([id, total]) => ({ category_id: id || null, category: byId.get(id)?.name ?? "Uncategorized", total: Math.round(total * 100) / 100 })).sort((x, y) => y.total - x.total);
    return { data: { start_date: w.start, end_date: w.end, transactions_considered: seen, truncated, categories: out }, rows: out.length };
  });

  tool("get_budget", "Budget summary for a period (default the current month): budgeted and actual amounts per category.", {
    start_date: date.optional().describe("default first day of the current month"),
    end_date: date.optional().describe("default last day of the current month"),
  }, async (a) => {
    const n = new Date();
    const s = a.start_date ?? new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1)).toISOString().slice(0, 10);
    const e = a.end_date ?? new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
    const w = window(s, e, 31);
    const data = await lm.get("/summary", { start_date: w.start, end_date: w.end, include_totals: true });
    return { data, rows: list(data, "categories").length };
  });

  tool("list_recurring", "Recurring items (subscriptions, bills, income) and their expected amounts.", {
    start_date: date.optional(), end_date: date.optional(),
  }, async (a) => {
    if (!!a.start_date !== !!a.end_date) throw new Error("give start_date and end_date together, or neither");
    const w = a.start_date ? window(a.start_date, a.end_date, 31) : {};
    const data = await lm.get("/recurring_items", { start_date: w.start, end_date: w.end });
    return { data, rows: list(data, "recurring_items").length };
  });

  tool("net_worth_trend", "Net worth (assets minus liabilities) as daily snapshots this server has recorded, oldest first. History starts the day the connector was first used.", {
    days: z.coerce.number().int().min(1).max(MAX_DAYS).optional().describe("how many days back, default 90"),
  }, async (a) => {
    let failed = false;
    await snapshots.ensureToday().catch(() => { failed = true; });
    const from = iso(todayDay() - (a.days ?? 90));
    const rows = snapshots.read().filter((s) => s.date >= from);
    const hasToday = rows.some((s) => s.date === new Date().toISOString().slice(0, 10));
    // Do not call a failure a success. With nothing recorded yet there is nothing useful to return.
    if (failed && !hasToday && rows.length === 0) throw new Error("Could not record today's net worth because Lunch Money could not be reached; try again shortly");
    const note = failed && !hasToday ? "Today's snapshot could not be recorded (Lunch Money request failed); this history stops at the last good day."
      : rows.length < 2 ? "Snapshots are taken once a day; a trend needs at least two days of history." : undefined;
    return { data: { snapshots: rows, today_recorded: hasToday, note }, rows: rows.length };
  });

  tool("list_categories", "List categories and category groups.", {}, async () => {
    const cats = list(await lm.get("/categories", { format: "flattened" }), "categories").map((c) => ({ id: c.id, name: c.name, is_income: c.is_income, exclude_from_budget: c.exclude_from_budget, exclude_from_totals: c.exclude_from_totals, is_group: c.is_group, group_id: c.group_id ?? null, archived: c.archived }));
    return { data: { categories: cats }, rows: cats.length };
  });

  tool("list_tags", "List tags.", {}, async () => {
    const tags = list(await lm.get("/tags"), "tags").map((t) => ({ id: t.id, name: t.name, description: t.description, archived: t.archived }));
    return { data: { tags }, rows: tags.length };
  });
}
