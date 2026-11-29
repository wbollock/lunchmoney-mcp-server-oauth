# Deploying with Flux (alternative, not the path in use)

> **The tested, documented deployment is Docker Compose behind Caddy on the Blair host: see
> [`RUNBOOK.md`](RUNBOOK.md).** These Kubernetes manifests are kept as an alternative. They predate the registration
> window and 2FA (the CLI works the same with `kubectl exec`), and must only ever be applied to a cluster made for this
> app. Check `kubectl config current-context` first.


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
  `/revoke` and the `/.well-known/oauth-*` documents can be limited to the ranges in
  `claude-ranges.yaml`. That is **off by default** (allow all); see assumption 3 to turn it on.
- `replicas: 0` until you finish the steps below, so nothing crash-loops while waiting for secrets.

## Assumptions to check

1. **ingress-nginx and cert-manager** with a `letsencrypt-prod` ClusterIssuer. For Traefik or
   Gateway API, keep the same split of paths and swap the annotations.
2. **Client IPs reach the app.** The IP allowlist is only as good as the source address ingress-nginx
   sees. Behind a cloud load balancer or NodePort you need `externalTrafficPolicy: Local` or
   proxy protocol. Verify: from outside, `curl -si -X POST https://lunchmoney.wboll.dev/mcp`
   must give **403** (not 401), and the pod log must show a `gate.denied` line.
3. **The address list is optional and off by default.** OAuth already protects every data path.
   To add the extra lock, put Anthropic's outbound ranges in `claude-ranges.yaml`
   (`160.79.104.0/21,153.61.208.0/20` when read on 2026-11-28 from Anthropic's IP address page).
   Anthropic says they "will not change without notice" and has no change feed, so if you turn it
   on and connecting later fails with 403 on `/token` or `/mcp`, look for `gate.denied` lines in the
   pod log (they show the caller's address), compare with the page, and edit that one value. The
   same list can be given to the app on its own with `--allowed-cidrs` (container `args`).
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
