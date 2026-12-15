const { contextBridge, ipcRenderer } = require("electron");

ipcRenderer.on("yxdkp:theme-changed", (_event, theme) => {
  document.documentElement.dataset.theme = theme;
});

contextBridge.exposeInMainWorld("yxdkpSettings", Object.freeze({
  getState: () => ipcRenderer.invoke("yxdkp:settings-get"),
  saveProxy: (payload) => ipcRenderer.invoke("yxdkp:settings-save-proxy", payload),
  testProxy: (payload) => ipcRenderer.invoke("yxdkp:settings-test-proxy", payload),
  openDataDir: () => ipcRenderer.invoke("yxdkp:open-data-dir"),
  closeWindow: () => ipcRenderer.invoke("yxdkp:close-settings")
}));
