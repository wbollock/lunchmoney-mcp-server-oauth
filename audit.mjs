// One JSON line per event on stdout. Fields are chosen by the caller and must never carry
// amounts, balances, payees, notes or tokens. `who` is a short hash of the grant family.
import { createHash } from "node:crypto";

export const who = (family) => (family ? createHash("sha256").update(String(family)).digest("hex").slice(0, 8) : "-");
export const audit = (event, fields = {}) => console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...fields }));
