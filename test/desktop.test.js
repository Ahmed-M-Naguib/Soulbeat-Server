import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { findTool, ServerControl } from "../desktop/server.js";
import { createApp } from "../src/app.js";
import { homeAddress } from "../src/access.js";

const script = fileURLToPath(new URL("../src/index.js", import.meta.url));
const until = async (control, done) => {
  for (let i = 0; i < 100 && !done(); i++) await new Promise((resolve) => { const timer = setTimeout(resolve, 100); control.once("change", () => { clearTimeout(timer); resolve(); }); });
  assert.ok(done(), `phase ${control.phase}, tunnel ${control.tunnel}, ${control.message}`);
};
const make = (port, env = {}) => new ServerControl({ script, dataDir: mkdtempSync(join(tmpdir(), "soulbeat server ")), command: process.execPath, env: { PORT: String(port), CLOUDFLARED: "no-such-tunnel", ...env } });

test("the tray app starts the server, makes a link, and stops it", async () => {
  const control = make(18787);
  control.start();
  await until(control, () => control.phase === "running" && control.tunnel === "failed");
  assert.match(control.tunnelMessage, /not installed/);
  const answer = await fetch("http://127.0.0.1:18787/health");
  assert.equal(answer.status, 200);
  if (control.home) {
    const link = new URL(control.connectLink);
    assert.equal(link.protocol, "soulbeat:");
    assert.ok(link.searchParams.get("key").length > 10);
  }
  await control.stop();
  assert.equal(control.phase, "stopped");
  assert.equal(control.connectLink, null);
  await assert.rejects(fetch("http://127.0.0.1:18787/health"));
});

test("a port that is taken is explained", async () => {
  const first = make(18788), second = make(18788);
  first.start();
  await until(first, () => first.phase === "running");
  second.start();
  await until(second, () => second.phase === "failed" && !second.isOn);
  assert.match(second.message, /already in use/);
  await first.stop();
});

test("a server with a public address offers only that one", async () => {
  const control = make(18789, { PUBLIC_URL: "https://love.example.org/" });
  control.start();
  await until(control, () => control.phase === "running" && control.tunnel === "ready");
  assert.equal(new URL(control.connectLink).searchParams.get("away"), "https://love.example.org");
  assert.equal(control.home, null);
  const answer = await fetch("http://127.0.0.1:18789/v1/auth/dev", { method: "POST", headers: { "content-type": "application/json" }, body: '{"displayName":"X"}' });
  assert.equal(answer.status, 403, "a proxy without headers does not open the server");
  await control.stop();
});

test("network adapters are found on every system", () => {
  const item = (address, internal = false) => [{ family: "IPv4", address, internal }];
  for (const name of ["en0", "eth0", "wlp3s0", "Ethernet", "Wi-Fi", "WLAN"]) assert.equal(homeAddress(1, { [name]: item("10.0.0.2") }), "http://10.0.0.2:1", name);
  assert.equal(homeAddress(1, { "vEthernet (WSL)": item("172.20.0.1"), docker0: item("172.17.0.1") }), null);
});

test("tools are found in the folders that are asked", () => {
  const folder = mkdtempSync(join(tmpdir(), "tools "));
  assert.equal(findTool("cloudflared", [folder]), null);
  const file = join(folder, process.platform === "win32" ? "cloudflared.exe" : "cloudflared");
  writeFileSync(file, "");
  assert.equal(findTool("cloudflared", ["", folder]), file);
  assert.equal(typeof createApp, "function");
});
