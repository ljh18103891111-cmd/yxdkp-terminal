const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("yxdkpDesktop", Object.freeze({
  isDesktop: true,
  insetTitleBar: process.platform === "darwin",
  getTheme: () => ipcRenderer.invoke("yxdkp:get-theme"),
  setTheme: (theme) => ipcRenderer.invoke("yxdkp:set-theme", theme),
  getWorkspaceState: () => ipcRenderer.invoke("yxdkp:workspace-get"),
  saveWorkspaceState: (patch) => ipcRenderer.invoke("yxdkp:workspace-save", patch),
  migrateWorkspaceState: (payload) => ipcRenderer.invoke("yxdkp:workspace-migrate", payload),
  getWorkspaceBackups: () => ipcRenderer.invoke("yxdkp:workspace-backups"),
  restoreWorkspaceBackup: (payload) => ipcRenderer.invoke("yxdkp:workspace-restore", payload),
  getFaultLogs: (limit) => ipcRenderer.invoke("yxdkp:fault-logs", limit),
  openSettings: () => ipcRenderer.invoke("yxdkp:open-settings"),
  openExternal: (url) => ipcRenderer.invoke("yxdkp:open-external", url),
  getInfo: () => ipcRenderer.invoke("yxdkp:get-info")
}));
