// Read-only Lunch Money MCP server for claude.ai custom connectors.
// Stateless Streamable HTTP at /mcp, OAuth 2.1 in-process (oauth.mjs), eight read tools (tools.mjs).
import { pathToFileURL } from "node:url";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadConfig } from "./config.mjs";
import { createOAuth } from "./oauth.mjs";
import { openStore } from "./store.mjs";
import { createOwner } from "./owner.mjs";
import { createLm, installGetOnlyFetch } from "./lm.mjs";
import { createSnapshots } from "./snapshots.mjs";
import { registerTools } from "./tools.mjs";
import { audit, who } from "./audit.mjs";

export function createApp(cfg, { lm = createLm(cfg.apiToken), snapshots, clock = () => Date.now() } = {}) {
  const store = openStore(cfg.dataDir);
  snapshots ??= createSnapshots(cfg.dataDir, lm, (e) => audit(e));
  const owner = createOwner(cfg.dataDir, cfg.password, { nowMs: clock }); // 2FA, the registration window, disconnect-all
  const { router, requireAuth } = createOAuth({ baseUrl: cfg.baseUrl, password: cfg.password, redirectUris: cfg.redirectUris, store, owner });

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", cfg.trustProxyHops);
  app.use((_req, res, next) => { res.set({ "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" }); next(); });
  app.get("/healthz", (_req, res) => res.type("text/plain").send("ok"));

  // Everything except the browser pages is a "data path": only Claude's addresses may call it.
  // The ingress enforces the same range; this is the second lock.
  const open = new Set(["/authorize", "/consent"]);
  app.use((req, res, next) => {
    if (open.has(req.path) || !cfg.allowList) return next();
    const ip = (req.ip ?? "").replace(/^::ffff:/, "");
    const v = ip.includes(":") ? "ipv6" : "ipv4";
    if (cfg.allowList.check(ip, v)) return next();
    // Logged with the address: if Anthropic moves its ranges this is how you notice.
    audit("gate.denied", { ip });
    res.status(403).type("text/plain").send("forbidden");
  });

  app.use(router);

  app.post("/mcp", requireAuth, express.json({ limit: "256kb" }), async (req, res) => {
    const server = new McpServer({ name: "lunchmoney-readonly", version: "1.0.0" });
    registerTools(server, { lm, snapshots, record: (e) => audit("tool", { who: who(req.grant), ...e }) });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { transport.close(); server.close(); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "internal error" }, id: null });
    }
  });
  app.all("/mcp", requireAuth, (_req, res) => res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "stateless server: use POST" }, id: null }));
  app.use((_req, res) => res.status(404).type("text/plain").send("not found"));
  return { app, snapshots, owner };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  let cfg;
  try { cfg = loadConfig(process.env, process.argv.slice(2)); } catch (e) { console.error("FATAL:", e.message); process.exit(1); }
  installGetOnlyFetch();
  const { app, snapshots } = createApp(cfg);
  snapshots.start();
  const srv = app.listen(cfg.port, "0.0.0.0", () => console.log(`lunchmoney-mcp (read-only) listening on 0.0.0.0:${cfg.port} (issuer: ${cfg.baseUrl})`));
  const stop = (sig) => { console.log(`received ${sig}, shutting down`); srv.close(() => process.exit(0)); setTimeout(() => process.exit(1), 10_000).unref(); };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}
