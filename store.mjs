// Small durable state: revoked grant families, single-use refresh tokens and codes, so that
// restarts do not forget a replayed token. One JSON file, written atomically with mode 0600.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function openStore(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "oauth-state.json");
  let s = { revoked: {}, used: {} }; // revoked: familyId -> time, used: jti -> exp (unix s)
  try { s = { ...s, ...JSON.parse(readFileSync(file, "utf8")) }; } catch (e) { if (e.code !== "ENOENT") throw e; }
  const save = () => {
    const tmp = file + ".tmp";
    writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
    renameSync(tmp, file);
  };
  const now = () => Math.floor(Date.now() / 1000);
  const prune = () => {
    for (const [k, exp] of Object.entries(s.used)) if (exp < now()) delete s.used[k];
    for (const [k, t] of Object.entries(s.revoked)) if (t < now() - 31 * 24 * 3600) delete s.revoked[k];
  };
  prune();
  return {
    // True the first time a jti is seen; false on any replay.
    consume(jti, exp) {
      prune();
      if (s.used[jti]) return false;
      s.used[jti] = exp;
      save();
      return true;
    },
    revoke(family) { s.revoked[family] = now(); save(); },
    isRevoked: (family) => family in s.revoked,
  };
}
