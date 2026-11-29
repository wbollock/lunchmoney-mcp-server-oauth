# Runbook: lunchmoney-mcp on the Blair server

Puts the read-only Lunch Money connector at `https://lunchmoney.wboll.dev/mcp`, next to Blair, behind the
same Caddy. Docker Compose on the host, not Kubernetes. (`deploy/README.md` and the manifests beside it
are an unused alternative; do not point them at an unrelated cluster.)

## What protects it

| Protection | How it works here |
| --- | --- |
| Sign-in | OAuth 2.1 with S256-only PKCE. The consent page needs your access token (`MCP_AUTH_TOKEN`) **and** a 6-digit authenticator code |
| 2FA | TOTP, secret encrypted at rest, each code works once, nothing can be approved until 2FA is set up |
| Registration window | A new app can only register while you have opened a 10-minute, one-use window (`cli.mjs open-registration`). Otherwise `403` |
| Consent page | Names the app (unverified), shows where you return to, strict CSP, no framing |
| Stale apps | An app that was never approved stops working about 10 minutes after it registered |
| Rate limits | Per address on every OAuth endpoint, per connection on `/mcp`, and a lockout after repeated wrong passwords |
| Read-only | Eight read tools; the Lunch Money client only builds `GET`s for eight paths, and the process refuses any other outbound request. No tool can move money, edit, create or delete anything |
| Logs | One JSON line per event; never amounts, balances, payees, notes, arguments, tokens or codes |

## By hand (never in a chat, never committed)

1. **Lunch Money API token.** Lunch Money, Settings, Developers. Create one named `claude-duet-mcp`.
2. **Consent password.** `openssl rand -base64 48` (32 characters or more). Keep it in your password manager.
3. **DNS:** nothing to do. `*.wboll.dev` already points at this host (`172.105.149.192`), so
   `lunchmoney.wboll.dev` resolves. Check with `dig +short lunchmoney.wboll.dev`.

## Deploy

```sh
# 0. Backup first. Caddy serves every site on this host, so keep a copy of its config.
cp -a ~/docker/caddy/sites.caddy ~/docker/caddy/sites.caddy.bak-$(date +%F-%H%M)

# 1. The image digest: from the GitHub release of the version you are deploying.
gh release view --repo wbollock/lunchmoney-mcp-server-oauth --json body --jq .body | grep -o 'sha256:[0-9a-f]\{64\}' | head -1

# 2. The service directory (next to ~/docker/blair).
mkdir -p ~/docker/lunchmoney-mcp/data && cd ~/docker/lunchmoney-mcp
cp ~/repos/lunchmoney-mcp-server-oauth/deploy/server/docker-compose.yml .
cp ~/repos/lunchmoney-mcp-server-oauth/deploy/server/env.example .env && chmod 600 .env
$EDITOR docker-compose.yml     # put the digest from step 1 after "@sha256:"
$EDITOR .env                   # type the two values by hand
grep -E '^\s+image:' docker-compose.yml | sh ~/repos/lunchmoney-mcp-server-oauth/deploy/check-digest.sh   # must say: all images pinned by digest

# 3. Start it and look at the log.
docker compose pull && docker compose up -d
docker logs lunchmoney-mcp --since 1m        # "listening on 0.0.0.0:3000", no errors

# 4. Put it behind Caddy (same pattern as Blair), check the config, reload.
cat ~/repos/lunchmoney-mcp-server-oauth/deploy/server/caddy-site.snippet >> ~/docker/caddy/sites.caddy
docker exec caddy caddy validate --config /etc/caddy/Caddyfile && docker exec caddy caddy reload --config /etc/caddy/Caddyfile

# 5. Check it from outside. Registration must still be closed, so use --expect-closed.
~/repos/lunchmoney-mcp-server-oauth/deploy/verify.sh https://lunchmoney.wboll.dev --expect-closed
```

If `caddy validate` fails, restore the backup from step 0 (`cp` it back over `sites.caddy`) and do not reload.
Blair and every other site keep running either way.

## Set up 2FA (once)

```sh
cd ~/docker/lunchmoney-mcp
docker compose exec lunchmoney-mcp /nodejs/bin/node cli.mjs totp-setup
```

It prints a key and a link once. Add the key to your authenticator app. Then
`docker compose exec lunchmoney-mcp /nodejs/bin/node cli.mjs status` should say `2FA: set up`.

## Connect Claude

1. `docker compose exec lunchmoney-mcp /nodejs/bin/node cli.mjs open-registration`
2. Within ten minutes, in claude.ai: Settings, Connectors, Add custom connector, `https://lunchmoney.wboll.dev/mcp`.
3. The sign-in page opens. Check the app name, type your access token and the 6-digit code, choose Authorize.
4. Ask Claude "what are my account balances?", then "what did I spend by category last month?".
   Asking it to change or delete something should be impossible: there is no such tool.

If step 2 reports that registration failed, the window had closed or was already used (one app per window): run step 1 again.

## Day to day

```sh
cd ~/docker/lunchmoney-mcp
X='docker compose exec lunchmoney-mcp /nodejs/bin/node cli.mjs'
$X status              # 2FA, registration window, disconnect-all marker (never prints a secret)
$X open-registration   # allow one new app for 10 minutes
$X revoke-all          # disconnect every app at once
docker logs lunchmoney-mcp --since 1h
```

Worth alerting on in the log: `oauth.refresh_reuse` or `oauth.code_reuse` (a token was replayed; that connection is
already revoked), a burst of `oauth.consent_denied`, `oauth.registration_denied` when you did not just add an app,
and any `gate.denied` if you turned the address list on.

## Update to a new version

```sh
cd ~/docker/lunchmoney-mcp
cp -a data data.bak-$(date +%F-%H%M)     # backup of the state first
$EDITOR docker-compose.yml               # new digest from the new release
docker compose pull && docker compose up -d
~/repos/lunchmoney-mcp-server-oauth/deploy/verify.sh https://lunchmoney.wboll.dev --expect-closed
```

## Roll back

- **Disconnect all apps, keep the service:** `cli.mjs revoke-all`.
- **Previous version:** put the previous digest back in `docker-compose.yml`, restore `data.bak-...` if the new
  version changed state, `docker compose up -d`.
- **Take it off the internet:** restore the Caddy backup (`cp sites.caddy.bak-... sites.caddy`), reload Caddy
  (`docker exec caddy caddy reload --config /etc/caddy/Caddyfile`). The connector then fails closed.
- **Stop it entirely:** `docker compose down`, then revoke the `claude-duet-mcp` token in Lunch Money. That alone
  makes everything inert, whatever else is left running.

## Known limits

- **The registration window cannot be tied to you.** The app registers itself from claude.ai's servers, not from your
  browser, so during the ten minutes a stranger who happened to register first would get an app that you might
  approve. They still need your access token and a current code, the consent page names the app, and the app goes
  stale in ten minutes. Open the window only just before adding the connector. (Same limit as Blair; see its ADR-0016.)
- **Changing `MCP_AUTH_TOKEN`** disconnects everything and makes the 2FA secret unreadable. Run `totp-setup --force` after.
- **Not tested against the live Lunch Money API.** Response shapes follow the upstream package and are mocked.
- **Anthropic's address ranges** are not enforced by default (they can change without notice). `DATA_PATH_ALLOWED_CIDRS`
  can turn that on; see `deploy/claude-ranges.yaml` for the ranges as last read.
