import { spawn } from "node:child_process";
import { Resolver } from "node:dns/promises";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Keeps a free Cloudflare quick tunnel open. The address is new after each start.
 * Quick tunnels hold back server-sent events, so away clients use long poll.
 */
export function openTunnel({ port, command = process.env.CLOUDFLARED || "cloudflared", onChange, isReady = nameIsPublic }) {
  let child = null;
  let closed = false;
  let failures = 0;

  function start() {
    if (closed) return;
    let log = "";
    let url = null;
    let live = false;
    onChange({ state: "connecting", url: null });
    const current = spawn(command, ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`], { stdio: ["ignore", "ignore", "pipe"] });
    child = current;
    let ended = false;
    const finish = (message) => {
      if (ended) return;
      ended = true;
      if (closed) return;
      failures += 1;
      onChange({ state: "failed", url: null, message });
      setTimeout(start, Math.min(60_000, 2_000 * 2 ** failures)).unref?.();
    };
    current.on("error", (error) => finish(error.code === "ENOENT" ? "cloudflared is not installed." : error.message));
    current.on("exit", () => finish("The tunnel closed. Trying again."));
    current.stderr.on("data", async (part) => {
      if (live) return;
      log = (log + part).slice(-20_000);
      url ||= /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/.exec(log)?.[0];
      if (!url || !log.includes("Registered tunnel connection")) return;
      live = true;
      // A device that asks too early remembers the miss, so share the address only once it works.
      const ready = await isReady(url);
      if (closed || ended) return;
      if (!ready) return void current.kill();
      failures = 0;
      onChange({ state: "ready", url });
    });
  }

  start();
  return {
    close() {
      closed = true;
      child?.kill();
    },
  };
}

async function nameIsPublic(url) {
  const resolver = new Resolver();
  resolver.setServers(["1.1.1.1", "8.8.8.8"]);
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      if ((await resolver.resolve4(new URL(url).hostname)).length) return true;
    } catch {
      // Not known yet.
    }
    await wait(1_000);
  }
  return false;
}
