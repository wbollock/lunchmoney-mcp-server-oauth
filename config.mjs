// Environment configuration, validated once at boot. Never logs secret values.
import { BlockList, isIP } from "node:net";

export const CLAUDE_REDIRECTS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
];

// `--allowed-cidrs=LIST` (or `--allowed-cidrs LIST`) overrides DATA_PATH_ALLOWED_CIDRS.
function flagValue(argv, name) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${name}`) {
      // A flag with nothing after it must not quietly become "no restriction". Opting out is
      // explicit: `--name=` or `--name ""`.
      if (argv[i + 1] === undefined || argv[i + 1].startsWith("--"))
        throw new Error(`--${name} needs a value; pass --${name}= (empty) to turn the check off on purpose`);
      return argv[i + 1];
    }
    if (argv[i].startsWith(`--${name}=`)) return argv[i].slice(name.length + 3);
  }
  return undefined;
}

export function loadConfig(env = process.env, argv = []) {
  const errors = [];
  const need = (name, ok, hint) => ok || errors.push(`${name}: ${hint}`);
  const baseUrl = (env.BASE_URL ?? "").replace(/\/+$/, "");
  const local = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(baseUrl);
  need("LUNCHMONEY_API_TOKEN", !!env.LUNCHMONEY_API_TOKEN, "required");
  need("MCP_AUTH_TOKEN", (env.MCP_AUTH_TOKEN ?? "").length >= 32, "required, at least 32 characters (the consent password)");
  need("BASE_URL", /^https:\/\//.test(baseUrl) || local, "public https URL, e.g. https://lunchmoney.wboll.dev");
  const port = Number(env.PORT ?? 3000);
  need("PORT", Number.isInteger(port) && port > 0 && port < 65536, "1-65535");

  // Optional second lock. No address list is built in: Anthropic publishes its ranges and may change
  // them, so the list is configuration (see deploy/), never code. Unset or empty means no
  // address check here; OAuth still protects every data path.
  const cidrText = flagValue(argv, "allowed-cidrs") ?? env.DATA_PATH_ALLOWED_CIDRS ?? "";
  for (const a of argv) if (!/^--allowed-cidrs(=|$)/.test(a) && a.startsWith("--")) errors.push(`unknown option ${a}`);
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
