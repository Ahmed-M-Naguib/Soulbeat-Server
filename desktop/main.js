import { app, BrowserWindow, clipboard, ipcMain, Menu, nativeImage, powerSaveBlocker, shell, Tray } from "electron";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";
import { ServerControl } from "./server.js";

const here = dirname(fileURLToPath(import.meta.url));
const mac = process.platform === "darwin";
const dataDir = process.env.DATA_DIR || join(app.getPath("appData"), "Soulbeat Server");
// The window's own files stay apart from the data of the server.
app.setPath("userData", join(dataDir, "desktop"));

const choicesPath = join(dataDir, "desktop", "choices.json");
let choices = { keepsAwake: true };
try { choices = { ...choices, ...JSON.parse(readFileSync(choicesPath, "utf8")) }; } catch { /* first start */ }
function saveChoices() {
  mkdirSync(dirname(choicesPath), { recursive: true });
  writeFileSync(choicesPath, JSON.stringify(choices));
}

const server = new ServerControl({ script: join(here, "..", "src", "index.js"), dataDir });
let tray = null;
let connectWindow = null;
let blocker = null;
let quitting = false;

const icon = (name) => {
  const image = nativeImage.createFromPath(join(here, "icons", mac ? `${name}Template.png` : `${name}.png`));
  if (mac) image.setTemplateImage(true);
  return image;
};

const serverLine = () => ({ stopped: "Server is stopped", starting: "Server is starting…", running: "Server is running", failed: server.message })[server.phase];
const tunnelLine = () => ({ off: "Not reachable from the internet", connecting: "Opening the tunnel…", ready: "Reachable from anywhere", failed: `Home network only. ${server.tunnelMessage ?? ""}`.trim() })[server.tunnel];

function menu() {
  return Menu.buildFromTemplate([
    { label: serverLine(), enabled: false },
    ...(server.isOn ? [{ label: tunnelLine(), enabled: false }] : []),
    { type: "separator" },
    server.isOn ? { label: "Stop Server", click: () => server.stop() } : { label: "Start Server", click: () => server.start() },
    { type: "separator" },
    { label: "Connect a Phone…", enabled: Boolean(server.connectLink), click: openConnect },
    { label: "Copy Connect Link", enabled: Boolean(server.connectLink), click: () => clipboard.writeText(server.connectLink) },
    { type: "separator" },
    { label: "Keep Computer Awake While Running", type: "checkbox", checked: choices.keepsAwake, click: (item) => { choices.keepsAwake = item.checked; saveChoices(); refresh(); } },
    { label: "Open When I Sign In", type: "checkbox", checked: opensAtLogin(), click: (item) => setOpensAtLogin(item.checked) },
    { label: "Show Data Folder", click: () => shell.openPath(dataDir) },
    { type: "separator" },
    { label: "Quit Soulbeat Server", accelerator: "CommandOrControl+Q", click: () => app.quit() },
  ]);
}

function refresh() {
  if (!tray) return;
  tray.setImage(icon(server.phase === "running" ? "on" : server.phase === "failed" ? "error" : "off"));
  tray.setToolTip(`Soulbeat Server: ${serverLine()}`);
  tray.setContextMenu(menu());
  // A sleeping computer cannot answer anyone. The screen may still turn off.
  const wanted = choices.keepsAwake && server.isOn;
  if (wanted && blocker === null) blocker = powerSaveBlocker.start("prevent-app-suspension");
  if (!wanted && blocker !== null) { powerSaveBlocker.stop(blocker); blocker = null; }
  connectWindow?.webContents.send("changed");
}

// MARK: Opening by itself

const autostartPath = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "autostart", "soulbeat-server.desktop");
function opensAtLogin() { return process.platform === "linux" ? existsSync(autostartPath) : app.getLoginItemSettings().openAtLogin; }
function setOpensAtLogin(on) {
  if (process.platform !== "linux") app.setLoginItemSettings({ openAtLogin: on });
  else if (!on) rmSync(autostartPath, { force: true });
  else {
    mkdirSync(dirname(autostartPath), { recursive: true });
    const command = process.env.APPIMAGE || process.execPath;
    writeFileSync(autostartPath, `[Desktop Entry]\nType=Application\nName=Soulbeat Server\nExec="${command}"${app.isPackaged ? "" : ` "${join(here, "..")}"`}\nX-GNOME-Autostart-enabled=true\n`);
  }
  refresh();
}

// MARK: The code for a phone

function openConnect() {
  if (connectWindow) { connectWindow.show(); return; }
  connectWindow = new BrowserWindow({
    width: 380, height: 540, resizable: false, fullscreenable: false, maximizable: false, title: "Connect a phone", backgroundColor: "#1b0a14",
    autoHideMenuBar: true, icon: join(here, "icons", "app.png"), webPreferences: { preload: join(here, "preload.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  connectWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  connectWindow.webContents.on("will-navigate", (event) => event.preventDefault());
  connectWindow.on("closed", () => { connectWindow = null; });
  connectWindow.loadFile(join(here, "connect.html"));
  if (mac) app.focus({ steal: true });
}

ipcMain.handle("connect", async () => {
  const link = server.connectLink;
  return { code: link ? await QRCode.toDataURL(link, { width: 480, margin: 1 }) : null, away: Boolean(server.away) };
});
ipcMain.handle("copy", () => { if (server.connectLink) clipboard.writeText(server.connectLink); });

/** For the automatic check: opens the window, saves what it shows, and quits. */
function check() {
  const done = async () => {
    if (server.phase !== "running" || !server.connectLink) return;
    server.off("change", done);
    openConnect();
    connectWindow.webContents.once("did-finish-load", () => setTimeout(async () => {
      writeFileSync(process.env.SOULBEAT_CHECK, (await connectWindow.webContents.capturePage()).toPNG());
      console.log(menu().items.map((item) => item.label).filter(Boolean).join(" | "));
      app.quit();
    }, 1_000));
  };
  server.on("change", done);
}

// MARK: Life

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => { if (server.connectLink) openConnect(); });
  app.on("window-all-closed", () => { /* it lives in the tray */ });
  app.on("before-quit", (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    server.stop().finally(() => app.quit());
  });
  if (mac) app.dock?.hide();
  // Not awaited: Electron is only ready after this file has run to its end.
  app.whenReady().then(() => {
    tray = new Tray(icon("off"));
    server.on("change", refresh);
    server.start();
    refresh();
    if (process.env.SOULBEAT_CHECK) check();
  });
}
