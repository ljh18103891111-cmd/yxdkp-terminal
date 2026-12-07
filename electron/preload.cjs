const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("yxdkpDesktop", Object.freeze({
  isDesktop: true,
  openSettings: () => ipcRenderer.invoke("yxdkp:open-settings"),
  openExternal: (url) => ipcRenderer.invoke("yxdkp:open-external", url),
  getInfo: () => ipcRenderer.invoke("yxdkp:get-info")
}));
