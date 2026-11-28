// Environment configuration, validated once at boot. Never logs secret values.
import { BlockList, isIP } from "node:net";

// Claude's published egress range for connectors (verify against Anthropic's docs before relying on it).
export const CLAUDE_CIDRS = "160.79.104.0/21";
export const CLAUDE_REDIRECTS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
];

export function loadConfig(env = process.env) {
  const errors = [];
  const need = (name, ok, hint) => ok || errors.push(`${name}: ${hint}`);
  const baseUrl = (env.BASE_URL ?? "").replace(/\/+$/, "");
  const local = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(baseUrl);
  need("LUNCHMONEY_API_TOKEN", !!env.LUNCHMONEY_API_TOKEN, "required");
  need("MCP_AUTH_TOKEN", (env.MCP_AUTH_TOKEN ?? "").length >= 32, "required, at least 32 characters (the consent password)");
  need("BASE_URL", /^https:\/\//.test(baseUrl) || local, "public https URL, e.g. https://lunchmoney.wboll.dev");
  const port = Number(env.PORT ?? 3000);
  need("PORT", Number.isInteger(port) && port > 0 && port < 65536, "1-65535");

  // Empty string turns the application-level check off (the ingress still enforces it).
  const cidrText = env.DATA_PATH_ALLOWED_CIDRS ?? CLAUDE_CIDRS;
  const allow = new BlockList();
  for (const c of cidrText.split(",").map((s) => s.trim()).filter(Boolean)) {
    const [addr, bits] = c.split("/");
    const v = isIP(addr);
    if (!v || !/^\d+$/.test(bits ?? "")) errors.push(`DATA_PATH_ALLOWED_CIDRS: bad entry ${c}`);
    else allow.addSubnet(addr, Number(bits), v === 4 ? "ipv4" : "ipv6");
  }
  const extra = (env.EXTRA_REDIRECT_URIS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const u of extra) need("EXTRA_REDIRECT_URIS", /^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(u), `${u} must be https or loopback`);
  const hops = Number(env.TRUST_PROXY_HOPS ?? 1);
  need("TRUST_PROXY_HOPS", Number.isInteger(hops) && hops >= 0 && hops <= 5, "0-5");

  if (errors.length) throw new Error("invalid configuration:\n  " + errors.join("\n  "));
  return {
    port, baseUrl, apiToken: env.LUNCHMONEY_API_TOKEN, password: env.MCP_AUTH_TOKEN,
    dataDir: env.DATA_DIR ?? "/data",
    allowList: cidrText.trim() ? allow : null,
    redirectUris: [...CLAUDE_REDIRECTS, ...extra],
    trustProxyHops: hops,
    extraOrigins: extra.map((u) => new URL(u).origin),
  };
}
