// What the owner controls, kept in files under DATA_DIR so that a small CLI (cli.mjs, run inside the
// container) and the server share it without an admin web page:
//   totp.json            the owner's 2FA secret, encrypted with a key derived from MCP_AUTH_TOKEN
//   totp-last.json       the last accepted 2FA time-step (a code works once)
//   window.json          the registration window: one new app may register for ten minutes
//   revoke-before.json   "disconnect everything": tokens issued before this time stop working
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const WINDOW_TTL_S = 600;

export const b32encode = (buf) => {
  let bits = "", out = "";
  for (const b of buf) bits += b.toString(2).padStart(8, "0");
  for (let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5).padEnd(5, "0"), 2)];
  return out;
};
export const b32decode = (s) => {
  let bits = "";
  for (const c of s.replace(/=+$/, "").toUpperCase()) { const i = B32.indexOf(c); if (i < 0) throw new Error("bad base32"); bits += i.toString(2).padStart(5, "0"); }
  const out = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
};

// RFC 6238: SHA-1, 30-second steps, 6 digits.
export const totpStep = (nowMs) => Math.floor(nowMs / 30_000);
export function totpCode(secret, step) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", b32decode(secret)).update(msg).digest();
  const off = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(off) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

export function createOwner(dir, password, { nowMs = () => Date.now() } = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = Buffer.from(hkdfSync("sha256", password, "lunchmoney-mcp-owner", "totp-secret-v1", 32));
  const f = (name) => join(dir, name);
  const readJson = (name) => { try { return JSON.parse(readFileSync(f(name), "utf8")); } catch (e) { if (e.code === "ENOENT") return null; throw e; } };
  const writeJson = (name, v) => { const tmp = f(name) + ".tmp"; writeFileSync(tmp, JSON.stringify(v), { mode: 0o600 }); renameSync(tmp, f(name)); };
  const secs = () => Math.floor(Date.now() / 1000); // real time: windows and revocation do not follow the TOTP clock

  const secret = () => {
    const j = readJson("totp.json");
    if (!j) return null;
    try {
      const d = createDecipheriv("aes-256-gcm", key, Buffer.from(j.iv, "base64"));
      d.setAuthTag(Buffer.from(j.tag, "base64"));
      return Buffer.concat([d.update(Buffer.from(j.data, "base64")), d.final()]).toString("utf8");
    } catch { return null; } // wrong MCP_AUTH_TOKEN: the secret cannot be read, so 2FA counts as not set up
  };

  let nb = { at: 0, v: 0 };
  return {
    totpConfigured: () => secret() !== null,
    // Creates the secret and returns it once, for the owner's authenticator app. Refuses to replace one.
    setupTotp({ force = false } = {}) {
      if (!force && readJson("totp.json")) throw new Error("2FA is already set up (use --force to replace it; every authenticator entry for it stops working)");
      const s = b32encode(randomBytes(20));
      const iv = randomBytes(12);
      const c = createCipheriv("aes-256-gcm", key, iv);
      const data = Buffer.concat([c.update(s, "utf8"), c.final()]);
      writeJson("totp.json", { v: 1, iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") });
      writeJson("totp-last.json", { step: 0 });
      return { secret: s, uri: `otpauth://totp/lunchmoney-mcp?secret=${s}&issuer=lunchmoney-mcp&algorithm=SHA1&digits=6&period=30` };
    },
    // True once per time-step: the previous, current and next step are accepted, and never twice.
    verifyTotp(code) {
      const s = secret();
      if (!s || !/^\d{6}$/.test(String(code ?? "").trim())) return false;
      const last = readJson("totp-last.json")?.step ?? 0;
      const now = totpStep(nowMs());
      for (const step of [now - 1, now, now + 1]) {
        if (step > last && totpCode(s, step) === String(code).trim()) { writeJson("totp-last.json", { step }); return true; }
      }
      return false;
    },
    // The registration window: opened by the owner, consumed by one registration.
    openWindow(ttlS = WINDOW_TTL_S, uses = 1) { const w = { expires: secs() + ttlS, remaining: uses }; writeJson("window.json", w); return w; },
    windowOpen() { const w = readJson("window.json"); return !!w && w.remaining > 0 && w.expires > secs(); },
    takeWindow() {
      const w = readJson("window.json");
      if (!w || w.remaining <= 0 || w.expires <= secs()) return false;
      writeJson("window.json", { ...w, remaining: w.remaining - 1 });
      return true;
    },
    // "Disconnect everything": tokens issued before now stop working.
    revokeAll() { writeJson("revoke-before.json", { notBefore: secs() }); return secs(); },
    notBefore() { // read at most once a second: it is checked on every request
      if (Date.now() - nb.at > 1000) { nb = { at: Date.now(), v: readJson("revoke-before.json")?.notBefore ?? 0 }; }
      return nb.v;
    },
    status() { return { totp: this.totpConfigured(), windowOpen: this.windowOpen(), window: readJson("window.json"), revokedBefore: readJson("revoke-before.json")?.notBefore ?? null }; },
  };
}
