import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";
import { startServer } from "./app.js";
import { keepReachable, ownTunnel } from "./tunnel.js";

// The tray app reads these lines to show its status.
const managed = process.env.SOULBEAT_MANAGED === "1";
const report = (status) => { if (managed) console.log(`@status ${JSON.stringify(status)}`); };
let tunnel = null;

/** For `npm run link`, which shows how to connect a phone. */
function noteAddress(url) {
  try { writeFileSync(join(config.dataDir, "public-address"), url ?? "", { mode: 0o600 }); } catch { /* only a help */ }
}

function stop(code = 0) {
  tunnel?.close();
  process.exit(code);
}

startServer({
  onListening(reach) {
    let home = reach.home();
    report({ server: "running", home, key: reach.key });
    // The computer may join another network while this runs.
    setInterval(() => {
      if (reach.home() === home) return;
      home = reach.home();
      report({ server: "running", home, key: reach.key });
    }, 15_000).unref();
    noteAddress(reach.away);
    if (config.publicUrl) return report({ tunnel: "ready", away: config.publicUrl });
    if (process.env.TUNNEL !== "1") return;
    tunnel = keepReachable({
      port: config.port,
      own: ownTunnel(config.dataDir),
      onChange({ state, url, message }) {
        reach.away = url;
        noteAddress(url);
        report({ tunnel: state, away: url, message });
        if (!managed) console.log(`Tunnel ${state}${url ? `: ${url}` : ""}${message ? ` (${message})` : ""}`);
      },
    });
  },
  onError(error) {
    const message = error.code === "EADDRINUSE" ? `Port ${config.port} is already in use. Is another Soulbeat server running?` : error.message;
    report({ server: "failed", message });
    console.error(message);
    stop(1);
  },
});

process.on("SIGTERM", () => stop());
process.on("SIGINT", () => stop());
if (managed) {
  // The app holds this pipe open. If the app goes away, even in a crash, so do we.
  process.stdin.resume();
  process.stdin.on("end", () => stop());
  process.stdin.on("error", () => stop());
}
