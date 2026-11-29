// OAuth 2.1 authorization server for lunchmoney-mcp. The "login" is one shared secret
// (MCP_AUTH_TOKEN) typed by the owner on the consent page.
//
// Artifacts (client_id, code, access and refresh tokens) are HMAC-signed blobs keyed from that
// secret, so restarts keep sessions alive. What a signed blob cannot do is be used only once, so
// codes and refresh tokens are made single-use through store.mjs, and every token belongs to a
// "family" (one consent) that can be revoked: replaying a code or a rotated refresh token
// revokes the family, and so does POST /revoke. Rotating MCP_AUTH_TOKEN revokes everything.
//
// Only the two Claude callback URLs are accepted as redirect URIs, so a client registered by
// someone else can never receive a code. Scope is the single value lm.read.
import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import express from "express";
import { audit, who } from "./audit.mjs";
import { createLimiter } from "./ratelimit.mjs";

export const SCOPE = "lm.read";
const CODE_TTL_S = 60;
const TXN_TTL_S = 600;
const ACCESS_TTL_S = 3600;
const REFRESH_TTL_S = 30 * 24 * 3600;
const CLIENT_FRESH_S = 11 * 60; // an app that was never approved must be authorized soon after it registered

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const sha256 = (s) => createHash("sha256").update(s).digest();
const now = () => Math.floor(Date.now() / 1000);
const safeEqual = (a, b) => timingSafeEqual(sha256(a), sha256(b));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const clientKey = (clientId) => b64url(sha256(String(clientId)));

const STYLE = `:root{color-scheme:light dark}body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:Canvas;color:CanvasText}form,main{border:1px solid color-mix(in srgb,CanvasText 20%,transparent);border-radius:12px;padding:2rem;max-width:24rem;width:90%}h1{font-size:1.1rem;margin-top:0}p{font-size:.9rem}.m{opacity:.75}input,button{width:100%;box-sizing:border-box;padding:.6rem;border-radius:8px;font-size:1rem}input{border:1px solid color-mix(in srgb,CanvasText 30%,transparent)}input+input{margin-top:.5rem}button{margin-top:.75rem;border:none;background:#2f6f4f;color:#fff;cursor:pointer}.err{color:#b3261e}`;

export function createOAuth({ baseUrl, password, redirectUris, store, owner, serviceName = "lunchmoney-mcp" }) {
  const issuer = baseUrl.replace(/\/+$/, "");
  const resource = `${issuer}/mcp`;
  const key = Buffer.from(hkdfSync("sha256", password, "lunchmoney-mcp-oauth", "signing-key-v2", 32));
  // Chromium applies form-action to the redirect after the consent POST, so every callback origin
  // this server accepts must be listed (the two Claude ones, plus EXTRA_REDIRECT_URIS if set).
  const formTargets = ["'self'", ...new Set(redirectUris.map((u) => new URL(u).origin))];
  const csp = `default-src 'none'; style-src 'sha256-${createHash("sha256").update(STYLE).digest("base64")}'; form-action ${formTargets.join(" ")}; frame-ancestors 'none'; base-uri 'none'`;

  const sign = (p) => { const body = b64url(JSON.stringify(p)); return `${body}.${b64url(createHmac("sha256", key).update(body).digest())}`; };
  const verify = (token, type) => {
    if (typeof token !== "string" || token.length > 4096) return null;
    const [body, mac, extra] = token.split(".");
    if (!body || !mac || extra !== undefined) return null;
    const want = createHmac("sha256", key).update(body).digest();
    const got = Buffer.from(mac, "base64url");
    if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
    let p;
    try { p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")); } catch { return null; }
    if (p.t !== type || (typeof p.exp === "number" && p.exp < now())) return null;
    return p;
  };

  const limits = {
    register: createLimiter({ perMinute: 10 / 60, burst: 10 }), // 10 per hour
    token: createLimiter({ perMinute: 60 }),
    consent: createLimiter({ perMinute: 5 }),
    authorize: createLimiter({ perMinute: 30 }),
    revoke: createLimiter({ perMinute: 30 }),
    mcp: createLimiter({ perMinute: 120 }),
    badAuth: createLimiter({ perMinute: 30 }),
  };
  let wrongPasswords = []; // timestamps, global lockout
  const locked = () => { const c = Date.now() - 3_600_000; wrongPasswords = wrongPasswords.filter((t) => t > c); return wrongPasswords.length >= 20; };

  const tooMany = (res, wait) => res.set("Retry-After", String(wait)).status(429).json({ error: "temporarily_unavailable", error_description: "too many requests" });
  const html = (res, status, inner) =>
    res.status(status).set({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": csp, "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff" })
      .send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(serviceName)}</title><style>${STYLE}</style></head><body>${inner}</body></html>`);
  const plain = (res, status, msg) => html(res, status, `<main><h1>Cannot continue</h1><p>${esc(msg)}</p></main>`);

  const asMetadata = {
    issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, registration_endpoint: `${issuer}/register`, revocation_endpoint: `${issuer}/revoke`,
    scopes_supported: [SCOPE], response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], revocation_endpoint_auth_methods_supported: ["none"],
    authorization_response_iss_parameter_supported: true,
  };
  const prMetadata = { resource, authorization_servers: [issuer], scopes_supported: [SCOPE], bearer_methods_supported: ["header"], resource_name: "Lunch Money (read-only)" };

  const router = express.Router();
  const meta = (p, doc) => router.get(p, (_req, res) => res.set({ "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=300" }).json(doc));
  for (const p of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/mcp"]) meta(p, asMetadata);
  for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) meta(p, prMetadata);

  router.post("/register", express.json({ limit: "16kb" }), (req, res) => {
    const wait = limits.register.take(req.ip);
    if (wait) return tooMany(res, wait);
    const { redirect_uris: uris, client_name: name, token_endpoint_auth_method: method } = req.body ?? {};
    const bad = (error, d) => res.status(400).json({ error, error_description: d });
    if (!Array.isArray(uris) || !uris.length || uris.length > 5 || !uris.every((u) => redirectUris.includes(u))) return bad("invalid_redirect_uri", "only the Claude callback URLs are accepted");
    if (method !== undefined && method !== "none") return bad("invalid_client_metadata", "only public clients are supported");
    // Registration is closed unless the owner opened the window (cli.mjs open-registration). It is
    // consumed by this one registration, so a stranger cannot create an app for the owner to approve.
    if (!owner.takeWindow()) {
      audit("oauth.registration_denied", {});
      return res.status(403).json({ error: "access_denied", error_description: "registration is closed: the owner must open it first (cli.mjs open-registration), then add the connector again" });
    }
    const clean = String(name ?? "").replace(/[\p{C}]/gu, "").trim().slice(0, 100) || "MCP client";
    const client_id = sign({ t: "client", ru: uris, name: clean, iat: now(), jti: randomBytes(8).toString("hex") });
    audit("oauth.register", {});
    res.status(201).set("Cache-Control", "no-store").json({ client_id, client_id_issued_at: now(), client_name: clean, redirect_uris: uris, token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], scope: SCOPE });
  });

  router.get("/authorize", (req, res) => {
    const wait = limits.authorize.take(req.ip);
    if (wait) return plain(res, 429, "Too many requests. Wait a minute.");
    const q = req.query;
    for (const k of ["client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "resource", "scope", "response_type"]) if (Array.isArray(q[k])) return plain(res, 400, "A parameter is repeated.");
    const client = verify(q.client_id, "client");
    if (!client) return plain(res, 400, "Unknown app. Remove the connector and add it again.");
    if (typeof q.redirect_uri !== "string" || !client.ru.includes(q.redirect_uri) || !redirectUris.includes(q.redirect_uri)) return plain(res, 400, "The callback address is not allowed.");
    if (!store.isApproved(clientKey(q.client_id)) && client.iat < now() - CLIENT_FRESH_S) return plain(res, 400, "This app's registration expired. Open registration again, then add the connector again.");
    const back = (error, desc) => {
      const u = new URL(q.redirect_uri);
      u.searchParams.set("error", error); u.searchParams.set("error_description", desc);
      if (q.state) u.searchParams.set("state", String(q.state));
      u.searchParams.set("iss", issuer);
      return res.set("Cache-Control", "no-store").redirect(303, u.href);
    };
    if (String(q.state ?? "").length > 512) return plain(res, 400, "The state value is too long.");
    if (q.response_type !== "code") return back("unsupported_response_type", "use response_type=code");
    if (q.code_challenge_method !== "S256" || !/^[A-Za-z0-9\-._~]{43,128}$/.test(String(q.code_challenge ?? ""))) return back("invalid_request", "PKCE with S256 is required");
    if (q.resource !== undefined && q.resource !== resource) return back("invalid_target", `resource must be ${resource}`);
    if (q.scope !== undefined && !String(q.scope).split(" ").filter(Boolean).every((s) => s === SCOPE)) return back("invalid_scope", `only ${SCOPE} exists`);
    const txn = sign({ t: "txn", cid: clientKey(q.client_id), name: client.name, redirect_uri: q.redirect_uri, challenge: String(q.code_challenge), state: q.state ? String(q.state) : undefined, exp: now() + TXN_TTL_S, jti: randomBytes(8).toString("hex") });
    html(res, 200, consentForm(txn, client.name, q.redirect_uri));
  });
  const consentForm = (txn, name, redirect, error) => `<form method="post" action="/consent" autocomplete="off">
<h1>${esc(serviceName)}</h1>
<p><strong>${esc(name)}</strong> asks to <strong>read</strong> your Lunch Money accounts, transactions, budget and categories. It cannot change anything.</p>
<p class="m">That name was supplied by the app and is not verified. After you approve you return to <code>${esc(new URL(redirect).host)}</code>. Enter your access token and the 6-digit code from your authenticator app to approve.</p>
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}
<input type="hidden" name="txn" value="${esc(txn)}"><input type="password" name="password" placeholder="Access token" required autofocus><input type="text" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="6-digit code" required><button type="submit">Authorize</button></form>`;

  router.post("/consent", express.urlencoded({ extended: false, limit: "16kb" }), async (req, res) => {
    const txn = verify(req.body?.txn, "txn");
    if (!txn) return plain(res, 400, "This request expired. Start again from Claude.");
    const wait = limits.consent.take(req.ip);
    if (wait || locked()) return plain(res, 429, "Too many attempts. Try again later.");
    if (!owner.totpConfigured()) {
      return plain(res, 503, "Two-factor authentication is not set up, so nothing can be approved. The owner must run cli.mjs totp-setup.");
    }
    // The password first: a code is spent only once the password is right, so a mistyped password does
    // not burn the owner's code. The reply and the delay are the same either way.
    const passwordOk = !!req.body.password && safeEqual(String(req.body.password), password);
    const codeOk = passwordOk && owner.verifyTotp(req.body.code);
    if (!(passwordOk && codeOk)) {
      wrongPasswords.push(Date.now());
      audit("oauth.consent_denied", {});
      await new Promise((r) => setTimeout(r, 750));
      return html(res, 401, consentForm(req.body.txn, txn.name, txn.redirect_uri, "Wrong access token or code."));
    }
    const fid = randomBytes(12).toString("hex");
    const code = sign({ t: "code", fid, cid: txn.cid, redirect_uri: txn.redirect_uri, challenge: txn.challenge, exp: now() + CODE_TTL_S, jti: randomBytes(8).toString("hex") });
    audit("oauth.authorize", { who: who(fid) });
    const u = new URL(txn.redirect_uri);
    u.searchParams.set("code", code);
    if (txn.state) u.searchParams.set("state", txn.state);
    u.searchParams.set("iss", issuer);
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }).redirect(303, u.href);
  });

  const issue = (fid, cid) => ({
    access_token: sign({ t: "access", fid, aud: resource, scope: SCOPE, iat: now(), exp: now() + ACCESS_TTL_S, jti: randomBytes(8).toString("hex") }),
    token_type: "Bearer", expires_in: ACCESS_TTL_S, scope: SCOPE,
    refresh_token: sign({ t: "refresh", fid, cid, iat: now(), exp: now() + REFRESH_TTL_S, jti: randomBytes(8).toString("hex") }),
  });

  router.post("/token", express.urlencoded({ extended: false, limit: "16kb" }), (req, res) => {
    res.set({ "Cache-Control": "no-store", Pragma: "no-cache" });
    const wait = limits.token.take(req.ip);
    if (wait) return tooMany(res, wait);
    const b = req.body ?? {};
    const fail = (error, d) => res.status(400).json({ error, error_description: d });
    if (req.get("authorization")) return res.status(401).json({ error: "invalid_client", error_description: "public clients only; send client_id in the body" });
    if (b.grant_type === "authorization_code") {
      const code = verify(b.code, "code");
      if (!code) return fail("invalid_grant", "invalid or expired code");
      if (!store.consume(code.jti, code.exp)) { store.revoke(code.fid); audit("oauth.code_reuse", { who: who(code.fid) }); return fail("invalid_grant", "code already used"); }
      if (!b.client_id || clientKey(b.client_id) !== code.cid || b.redirect_uri !== code.redirect_uri) return fail("invalid_grant", "client or redirect_uri mismatch");
      if (b.resource !== undefined && b.resource !== resource) return fail("invalid_target", `resource must be ${resource}`);
      const verifier = String(b.code_verifier ?? "");
      if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier) || !safeEqual(b64url(sha256(verifier)), code.challenge)) return fail("invalid_grant", "PKCE verification failed");
      store.markApproved(code.cid);
      audit("oauth.token_issued", { who: who(code.fid) });
      return res.json(issue(code.fid, code.cid));
    }
    if (b.grant_type === "refresh_token") {
      const rt = verify(b.refresh_token, "refresh");
      if (!rt || store.isRevoked(rt.fid) || (rt.iat ?? 0) <= owner.notBefore()) return fail("invalid_grant", "invalid, expired or revoked refresh token");
      if (!b.client_id || clientKey(b.client_id) !== rt.cid) return fail("invalid_grant", "client mismatch");
      if (!store.consume(rt.jti, rt.exp)) { store.revoke(rt.fid); audit("oauth.refresh_reuse", { who: who(rt.fid) }); return fail("invalid_grant", "refresh token already used; the connection is revoked"); }
      audit("oauth.token_refreshed", { who: who(rt.fid) });
      return res.json(issue(rt.fid, rt.cid));
    }
    return fail("unsupported_grant_type", "use authorization_code or refresh_token");
  });

  // RFC 7009: always 200. Revokes the whole family the token belongs to.
  router.post("/revoke", express.urlencoded({ extended: false, limit: "16kb" }), (req, res) => {
    res.set("Cache-Control", "no-store");
    const wait = limits.revoke.take(req.ip);
    if (wait) return tooMany(res, wait);
    const t = req.body?.token;
    const p = verify(t, "refresh") ?? verify(t, "access");
    if (p && (p.t === "access" || (req.body.client_id && clientKey(req.body.client_id) === p.cid))) { store.revoke(p.fid); audit("oauth.revoke", { who: who(p.fid) }); }
    res.status(200).end();
  });

  const requireAuth = (req, res, next) => {
    const challenge = (code) => {
      const wait = limits.badAuth.take(req.ip);
      if (wait) return tooMany(res, wait);
      res.status(401).set("WWW-Authenticate", `Bearer realm="${serviceName}", resource_metadata="${issuer}/.well-known/oauth-protected-resource/mcp", scope="${SCOPE}"${code ? `, error="${code}"` : ""}`).json({ error: code ?? "unauthorized" });
    };
    const header = req.get("authorization");
    if (!header) return challenge(null);
    const m = /^Bearer\s+(\S+)$/i.exec(header);
    const p = m && verify(m[1], "access");
    if (!p || p.aud !== resource || p.scope !== SCOPE || store.isRevoked(p.fid) || (p.iat ?? 0) <= owner.notBefore()) return challenge("invalid_token");
    const wait = limits.mcp.take(p.fid);
    if (wait) return tooMany(res, wait);
    req.grant = p.fid;
    next();
  };

  return { router, requireAuth };
}
