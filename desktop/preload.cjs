const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("soulbeat", {
  connect: () => ipcRenderer.invoke("connect"),
  copy: () => ipcRenderer.invoke("copy"),
  onChange: (work) => ipcRenderer.on("changed", () => work()),
});
