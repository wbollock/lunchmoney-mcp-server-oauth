# Deploying with Flux

Manifests for `https://lunchmoney.wboll.dev/mcp`. These were written without access to your
cluster, so check the assumptions below. Move this directory into your Flux repository (for example
`apps/lunchmoney-mcp/`) and point a Flux `Kustomization` at it.

## What it sets up

- Namespace `lunchmoney-mcp` with the *restricted* Pod Security level.
- One pod, non-root (uid 65532), read-only root filesystem, all capabilities dropped,
  seccomp `RuntimeDefault`, no service account token, 100 Mi volume at `/data`.
- NetworkPolicy: default deny, then ingress only from the ingress controller, egress only to DNS
  and the four `api.lunchmoney.dev` addresses on port 443.
- Two Ingresses. `/authorize` and `/consent` are open to anyone. `/mcp`, `/token`, `/register`,
  `/revoke` and the `/.well-known/oauth-*` documents only accept `160.79.104.0/21`. The app checks
  the same range itself.
- `replicas: 0` until you finish the steps below, so nothing crash-loops while waiting for secrets.

## Assumptions to check

1. **ingress-nginx and cert-manager** with a `letsencrypt-prod` ClusterIssuer. For Traefik or
   Gateway API, keep the same split of paths and swap the annotations.
2. **Client IPs reach the app.** The IP allowlist is only as good as the source address ingress-nginx
   sees. Behind a cloud load balancer or NodePort you need `externalTrafficPolicy: Local` or
   proxy protocol. Verify: from outside, `curl -si -X POST https://lunchmoney.wboll.dev/mcp`
   must give **403** (not 401), and the pod log must show a `gate.denied` line.
3. **`160.79.104.0/21` is Claude's connector egress range.** Confirm it against Anthropic's
   current documentation before relying on it. If it is wrong, claude.ai cannot connect and you
   will see 403s on `/token`; the fix is one value in three places (both Ingress and
   `DATA_PATH_ALLOWED_CIDRS`).
4. **Lunch Money's addresses are not stable.** `api.lunchmoney.dev` sits behind AWS Global
   Accelerator. A standard NetworkPolicy cannot match a hostname, so the four addresses are listed.
   If they change the server fails closed (tools report "Lunch Money request failed") and you update
   `networkpolicy.yaml`. With Cilium, use a `toFQDNs` rule instead.
5. **DNS.** `*.wboll.dev` is a wildcard to `172.105.149.192` (the Blair host). `wboll.dev` is on
   Linode DNS, **not Cloudflare**, so there is no Tunnel option. Add an `A` record for
   `lunchmoney` that points at your cluster's ingress address if that is a different machine.

## Steps

1. Build the image: merge the code to `main` in your fork and let `image.yml` publish
   `ghcr.io/wbollock/lunchmoney-mcp`. Copy the digest from the release's `checksums.txt`.
2. Put it in `deployment.yaml` (`image: …@sha256:<digest>`). Check with
   `kubectl kustomize deploy | deploy/check-digest.sh`.
3. In Lunch Money (Settings → Developers) create an API token named `claude-duet-mcp`.
4. Create the Secret `lunchmoney-mcp` in the namespace with `LUNCHMONEY_API_TOKEN` and
   `MCP_AUTH_TOKEN` (see `secret.example.yaml`). Generate the consent password yourself, for example
   `openssl rand -base64 48`, and keep it in your password manager: you type it once when connecting.
5. Set `replicas: 1` and let Flux reconcile.
6. In claude.ai: Settings → Connectors → Add custom connector → `https://lunchmoney.wboll.dev/mcp`.
   Enter the consent password when asked.

## Operating

- **Disconnect everything:** change `MCP_AUTH_TOKEN` (and restart), or delete the `oauth-state.json`
  file and change it. **Disconnect one connection:** the app revokes by itself if a token is replayed.
- **Rotate the Lunch Money token:** update the Secret and restart.
- **Logs:** `kubectl -n lunchmoney-mcp logs deploy/lunchmoney-mcp`. One JSON line per event, no amounts.
