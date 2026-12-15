const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("yxdkpDesktop", Object.freeze({
  isDesktop: true,
  getTheme: () => ipcRenderer.invoke("yxdkp:get-theme"),
  setTheme: (theme) => ipcRenderer.invoke("yxdkp:set-theme", theme),
  openSettings: () => ipcRenderer.invoke("yxdkp:open-settings"),
  openExternal: (url) => ipcRenderer.invoke("yxdkp:open-external", url),
  getInfo: () => ipcRenderer.invoke("yxdkp:get-info")
}));
