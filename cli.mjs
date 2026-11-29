// Owner controls for lunchmoney-mcp, run inside the container (there is no admin web page):
//
//   docker compose exec lunchmoney-mcp /nodejs/bin/node cli.mjs <command>
//
//   status              what is set up (never prints a secret)
//   totp-setup          create the 2FA secret and print it once, to scan into an authenticator app
//   open-registration   let ONE new app register in the next 10 minutes (the "Allow a new app" step)
//   revoke-all          disconnect every connected app at once
//
// It uses MCP_AUTH_TOKEN and DATA_DIR from the container's environment.
import { createOwner, WINDOW_TTL_S } from "./owner.mjs";

const password = process.env.MCP_AUTH_TOKEN ?? "";
if (password.length < 32) { console.error("MCP_AUTH_TOKEN is not set in this environment (min 32 characters)"); process.exit(1); }
const owner = createOwner(process.env.DATA_DIR ?? "/data", password);
const [cmd, ...flags] = process.argv.slice(2);

try {
  switch (cmd) {
    case "status": {
      const s = owner.status();
      console.log(`2FA:                 ${s.totp ? "set up" : "NOT set up (approvals are refused until you run totp-setup)"}`);
      console.log(`registration window: ${s.windowOpen ? `open until ${new Date(s.window.expires * 1000).toISOString()}` : "closed"}`);
      console.log(`disconnect-all:      ${s.revokedBefore ? `tokens issued before ${new Date(s.revokedBefore * 1000).toISOString()} are dead` : "never used"}`);
      break;
    }
    case "totp-setup": {
      const { secret, uri } = owner.setupTotp({ force: flags.includes("--force") });
      console.log("Add this to your authenticator app (type the key, or turn the link into a QR code). It is shown once.\n");
      console.log(`  key:  ${secret}`);
      console.log(`  link: ${uri}\n`);
      console.log("Then confirm it works by approving the connector. A code can be used only once.");
      break;
    }
    case "open-registration": {
      if (!owner.totpConfigured()) { console.error("Set up 2FA first: cli.mjs totp-setup"); process.exit(1); }
      const w = owner.openWindow();
      console.log(`One new app may register until ${new Date(w.expires * 1000).toISOString()} (${WINDOW_TTL_S / 60} minutes).`);
      console.log("Add the connector in Claude now.");
      break;
    }
    case "revoke-all":
      owner.revokeAll();
      console.log("Every connected app is disconnected. Add the connector again to reconnect.");
      break;
    default:
      console.error("usage: cli.mjs status | totp-setup [--force] | open-registration | revoke-all");
      process.exit(2);
  }
} catch (e) { console.error("error:", e.message); process.exit(1); }
