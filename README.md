# lunchmoney-mcp-server-oauth (read-only fork)

A remote [MCP](https://modelcontextprotocol.io) server that lets Claude **read** your
[Lunch Money](https://lunchmoney.app) data from claude.ai (web, desktop, mobile) as a custom
connector. Fork of [Squixx/lunchmoney-mcp-server-oauth](https://github.com/Squixx/lunchmoney-mcp-server-oauth),
reduced and hardened. It can never change anything in Lunch Money.

## What changed from upstream

| Upstream | This fork |
| --- | --- |
| About 60 tools from `@akutishevsky/lunchmoney-mcp`, including create, update and delete | **Eight read tools**, written here. The upstream package is no longer a dependency |
| Any https redirect URI accepted at registration | **Only** `https://claude.ai/api/mcp/auth_callback` and `https://claude.com/api/mcp/auth_callback` |
| Stateless signed tokens: refresh tokens can be reused, nothing can be revoked | Single-use codes and refresh tokens, **reuse revokes the grant**, `POST /revoke`, state kept in `/data` |
| A shared password was the only sign-in | Password **plus a TOTP code** at consent (secret encrypted at rest, each code works once) |
| Anyone could register an app | Registration is closed unless the owner opens a **10-minute, one-use window**; never-approved apps go stale in ~10 minutes |
| 90-day refresh, 120 s codes | 30-day refresh, 60 s codes, 1-hour access tokens |
| Rate limits left to the reverse proxy | In-process limits on every endpoint, plus a lockout after repeated wrong passwords |
| No CSP on the consent page, wildcard CORS everywhere | CSP, no framing, `no-store`; CORS only on discovery documents |
| Everything reachable from anywhere | Optional extra lock, off by default: data paths only from Anthropic's published outbound ranges, set in one place (`deploy/claude-ranges.yaml`) or with `--allowed-cidrs` |
| Auto-merging audit and dependency PRs | Removed. Updates are reviewed by hand |

## Tools

All have `readOnlyHint: true`.

| Tool | What it returns |
| --- | --- |
| `get_accounts` | Manual and synced accounts with balances |
| `list_transactions` | Transactions in a window of at most 366 days, **newest first** (page to older ones with `offset`), at most 500 rows per call |
| `spending_by_category` | Spending per category over at most a year (income, excluded categories and credits left out) |
| `get_budget` | Budget summary for a period, default the current month |
| `list_recurring` | Recurring items |
| `net_worth_trend` | Daily net-worth snapshots recorded by this server, oldest first |
| `list_categories` | Categories and groups |
| `list_tags` | Tags |

**Net worth:** Lunch Money only keeps monthly history, so the server stores one total per UTC day
in `/data/net-worth.jsonl`. History begins on the day you first connect. Account types
`credit`, `loan`, `mortgage` and `other liability` count as liabilities; check this matches how
your accounts are typed.

## Read-only guarantees

1. The Lunch Money client only builds `GET` requests, for eight allowed paths.
2. The process-wide `fetch` refuses any request that is not an HTTPS `GET` to `api.lunchmoney.dev`
   with no body.
3. No tool takes a request body or an id that could address a write.
4. In Kubernetes the pod's egress is limited to DNS and Lunch Money (see `deploy/`).

Use a Lunch Money API token you created for this connector (for example `claude-duet-mcp`) so you
can revoke it on its own. Lunch Money tokens are not read-only on their own; points 1 to 4 are what
keep this server read-only.

## Owner controls

There is no admin web page. The owner uses a small CLI inside the container:

```sh
docker compose exec lunchmoney-mcp /nodejs/bin/node cli.mjs status | totp-setup | open-registration | revoke-all
```

`totp-setup` creates the 2FA secret (shown once). `open-registration` is the "allow a new app" step: it lets one app
register in the next ten minutes. `revoke-all` disconnects every app at once. Deployment on the Blair host, with
backup and rollback, is in [`deploy/RUNBOOK.md`](deploy/RUNBOOK.md).

## Configuration

| Variable | Meaning |
| --- | --- |
| `LUNCHMONEY_API_TOKEN` | Lunch Money token. Required |
| `MCP_AUTH_TOKEN` | The consent password you type when connecting. At least 32 characters. Changing it revokes every connection |
| `BASE_URL` | Public https URL, for example `https://lunchmoney.wboll.dev` |
| `DATA_DIR` | Writable state directory. Default `/data` |
| `DATA_PATH_ALLOWED_CIDRS` or `--allowed-cidrs LIST` | Optional comma-separated CIDRs allowed to call data paths. No built-in list: Anthropic publishes its outbound ranges and may change them. Empty means no address check in the app |
| `TRUST_PROXY_HOPS` | Reverse proxies in front of the app. Default `1`. Wrong values break both the IP check and the rate limits |
| `EXTRA_REDIRECT_URIS` | More callbacks, for local testing only (https or loopback) |
| `PORT` | Default `3000` |

Never set `LUNCHMONEY_DEBUG`; this server does not use it, and it would log bodies in other tools.

## Endpoints

`/mcp` (POST, stateless), `/.well-known/oauth-protected-resource[/mcp]`,
`/.well-known/oauth-authorization-server[/mcp]`, `/register`, `/authorize`, `/consent`, `/token`,
`/revoke`, `/healthz`. `/authorize` and `/consent` are the only paths a browser needs, so they are
the only ones open to the internet.

## Audit log

One JSON line on stdout per event: `oauth.register`, `oauth.authorize`, `oauth.token_issued`,
`oauth.token_refreshed`, `oauth.refresh_reuse`, `oauth.code_reuse`, `oauth.revoke`,
`oauth.consent_denied`, `gate.denied`, `tool`. A `tool` line has the tool name, a short hash of the
grant, duration, success and a row count. It never has amounts, balances, payees, notes, arguments
or tokens.

## Develop

```sh
corepack enable && corepack install
pnpm install --frozen-lockfile
pnpm test          # node --test, no network needed
```

Deployment manifests for Flux are in [`deploy/`](deploy/README.md).

## License

MIT, as upstream.
