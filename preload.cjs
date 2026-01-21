// OBS Scanner preload - exposes a tiny, safe bridge for Electron-only features
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("obsscanner", {
  savePdf: (payload) => ipcRenderer.invoke("obsscanner:savePdf", payload),
  exit: () => ipcRenderer.invoke("obsscanner:exit"),
});
