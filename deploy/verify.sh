#!/usr/bin/env bash
# Checks a running lunchmoney-mcp from the outside. Read-only: it sends no real token, creates no
# app and never opens the registration window.
#
#   deploy/verify.sh https://lunchmoney.wboll.dev
#   deploy/verify.sh https://lunchmoney.wboll.dev --expect-closed
#
# --expect-closed also tries one valid registration and expects 403 (registration closed). Use it
# only while the window is CLOSED: if the owner has opened it, that request would use it up.
set -uo pipefail
BASE="${1:?usage: verify.sh BASE_URL [--expect-closed]}"; BASE="${BASE%/}"
EXTRA="${2:-}"
fail=0
ok()  { printf '  ok    %s\n' "$1"; }
bad() { printf '  FAIL  %s\n' "$1"; fail=1; }
status() { curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$@"; }
json()   { curl -s --max-time 15 "$@"; }
py()     { python3 -c "$1" 2>/dev/null; }
# A made-up token shaped like ours, built here so no token-like literal sits in the repo.
FAKE="$(printf 'x%.0s' $(seq 1 60))"

echo "lunchmoney-mcp at $BASE"
[ "$(status "$BASE/healthz")" = 200 ] && ok "healthz" || bad "healthz is not 200"

pr=$(json "$BASE/.well-known/oauth-protected-resource/mcp")
[ "$(echo "$pr" | py "import sys,json;d=json.load(sys.stdin);print(d['resource']=='$BASE/mcp' and d['authorization_servers']==['$BASE'] and d['scopes_supported']==['lm.read'])")" = True ] \
  && ok "protected-resource metadata points at $BASE/mcp, scope lm.read" || bad "protected-resource metadata is wrong: $pr"

as=$(json "$BASE/.well-known/oauth-authorization-server")
chk() { [ "$(echo "$as" | py "import sys,json;d=json.load(sys.stdin);print($1)")" = True ] && ok "$2" || bad "$2"; }
chk "d['issuer']=='$BASE'" "issuer is $BASE"
chk "d['code_challenge_methods_supported']==['S256']" "PKCE: S256 only"
chk "d['token_endpoint_auth_methods_supported']==['none']" "public clients only"
chk "d['scopes_supported']==['lm.read']" "one scope: lm.read (read-only)"
chk "d['grant_types_supported']==['authorization_code','refresh_token']" "grants: authorization_code and refresh_token"
chk "all(d[k].startswith('$BASE/') for k in ('authorization_endpoint','token_endpoint','registration_endpoint','revocation_endpoint'))" "endpoints are under $BASE/"

hdr=$(curl -s -D - -o /dev/null --max-time 15 -X POST -H 'Content-Type: application/json' -d '{}' "$BASE/mcp")
echo "$hdr" | head -1 | grep -q ' 401' && ok "/mcp without a token is 401" || bad "/mcp without a token: $(echo "$hdr" | head -1)"
echo "$hdr" | grep -i '^www-authenticate:' | grep -q "resource_metadata=\"$BASE/.well-known/oauth-protected-resource/mcp\"" \
  && ok "401 carries resource_metadata" || bad "401 has no usable resource_metadata"

s=$(status -X POST "$BASE/mcp" -H "Authorization: Bearer $FAKE" -H 'Content-Type: application/json' -d '{}')
[ "$s" = 401 ] && ok "/mcp with a made-up token is 401" || bad "/mcp with a made-up token: $s"
s=$(status "$BASE/mcp"); [ "$s" = 401 ] && ok "GET /mcp is refused without a token" || bad "GET /mcp: $s"

reg=$(json -X POST "$BASE/register" -H 'Content-Type: application/json' -d '{"redirect_uris":["https://evil.example/cb"]}')
[ "$(echo "$reg" | py "import sys,json;print(json.load(sys.stdin)['error']=='invalid_redirect_uri')")" = True ] \
  && ok "registration rejects a foreign redirect URI" || bad "registration with a foreign redirect: $reg"

if [ "$EXTRA" = "--expect-closed" ]; then
  s=$(status -X POST "$BASE/register" -H 'Content-Type: application/json' -d '{"redirect_uris":["https://claude.ai/api/mcp/auth_callback"]}')
  [ "$s" = 403 ] && ok "registration is closed (403) until the owner opens the window" || bad "a valid registration answered $s (want 403; is the window open?)"
fi

s=$(status "$BASE/authorize"); [ "$s" = 400 ] && ok "/authorize answers (400 without parameters)" || bad "/authorize: $s"
csp=$(curl -s -D - -o /dev/null --max-time 15 "$BASE/authorize" | grep -i '^content-security-policy:')
echo "$csp" | grep -q "frame-ancestors 'none'" && ok "sign-in page forbids framing" || bad "sign-in page has no frame-ancestors 'none'"
echo "$csp" | grep -q "unsafe-inline" && bad "sign-in page CSP allows unsafe-inline" || ok "sign-in page CSP has no unsafe-inline"
s=$(status -X POST "$BASE/consent" -d 'txn=garbage&password=x&code=000000'); [ "$s" = 400 ] && ok "/consent refuses a made-up request" || bad "/consent: $s"
s=$(status -X POST "$BASE/token" -d 'grant_type=refresh_token&client_id=x&refresh_token=x'); [ "$s" = 400 ] || [ "$s" = 401 ] && ok "/token refuses a made-up refresh token ($s)" || bad "/token: $s"

if [ $fail = 0 ]; then echo "all checks passed"; else echo "SOME CHECKS FAILED"; fi
exit $fail
