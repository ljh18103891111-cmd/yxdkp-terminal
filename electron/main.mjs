import { app, BrowserWindow, Menu, dialog, ipcMain, nativeImage, screen, session, shell } from "electron";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { APP_VERSION, createServer } from "../server.mjs";
import { setDefaultFetchImpl } from "../src/utils/http.mjs";
import { getRecentFaultLogs } from "../src/utils/logger.mjs";
import { DesktopProxyManager } from "./proxy.mjs";
import { WorkspaceStore } from "./workspace-store.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = resolve(__dirname, "..");

const APP_NAME = "Yxdkp Terminal";
app.setName(APP_NAME);
if (process.env.YXDKP_USER_DATA_DIR) {
  app.setPath("userData", resolve(process.env.YXDKP_USER_DATA_DIR));
}

let mainWindow = null;
let settingsWindow = null;
let serverInstance = null;
let serverOrigin = "";
let proxyManager = null;
let workspaceStore = null;
let dataDir = "";
let isQuitting = false;
let shutdownPromise = null;

function resolveIconPath() {
  const candidates = [
    join(APP_ROOT, "build", "icon.png"),
    join(APP_ROOT, "public", "yxdkp-touch.png"),
    join(APP_ROOT, "public", "yxdkp-icon.png")
  ];
  return candidates.find((p) => existsSync(p)) || undefined;
}

function isSafeExternalUrl(raw) {
  try {
    const parsed = new URL(String(raw || ""));
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isLocalServerUrl(raw) {
  if (!serverOrigin) return false;
  try {
    const parsed = new URL(String(raw || ""));
    return parsed.origin === serverOrigin;
  } catch {
    return false;
  }
}

function isTrustedMainSender(event) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (event.sender !== mainWindow.webContents) return false;
  const senderUrl = event.senderFrame?.url || event.sender?.getURL?.() || "";
  return isLocalServerUrl(senderUrl);
}

function isTrustedSettingsSender(event) {
  if (!settingsWindow || settingsWindow.isDestroyed()) return false;
  return event.sender === settingsWindow.webContents;
}

function openExternalSafe(url) {
  if (!isSafeExternalUrl(url)) return false;
  shell.openExternal(url).catch(() => {});
  return true;
}

function openSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show();
    settingsWindow.focus();
    return;
  }

  settingsWindow = new BrowserWindow({
    width: 540,
    height: 540,
    minWidth: 480,
    minHeight: 460,
    resizable: true,
    minimizable: false,
    maximizable: false,
    parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
    modal: process.platform === "darwin" ? false : Boolean(mainWindow && !mainWindow.isDestroyed()),
    title: "客户端设置 — Yxdkp Terminal",
    backgroundColor: "#101010",
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: join(__dirname, "settings-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  settingsWindow.once("ready-to-show", () => {
    if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.show();
  });

  settingsWindow.on("closed", () => {
    settingsWindow = null;
  });

  settingsWindow.loadFile(join(__dirname, "settings.html"));
}

function fillCurrentDisplay(win) {
  if (!win || win.isDestroyed()) return;
  if (win.isFullScreen()) return;
  const display = screen.getDisplayMatching(win.getBounds());
  if (display?.workArea) {
    win.setBounds(display.workArea, true);
  }
}

function getSafeInitialBounds(savedBounds) {
  const width = Math.max(960, Number(savedBounds?.width) || 1440);
  const height = Math.max(640, Number(savedBounds?.height) || 900);
  if (!Number.isFinite(savedBounds?.x) || !Number.isFinite(savedBounds?.y)) {
    return { width, height };
  }
  const displays = screen.getAllDisplays();
  const visibleOnSomeDisplay = displays.some((d) => {
    const wa = d.workArea;
    const overlapX = Math.max(0, Math.min(savedBounds.x + width, wa.x + wa.width) - Math.max(savedBounds.x, wa.x));
    const overlapY = Math.max(0, Math.min(savedBounds.y + height, wa.y + wa.height) - Math.max(savedBounds.y, wa.y));
    return overlapX >= 120 && overlapY >= 80;
  });
  if (!visibleOnSomeDisplay) {
    return { width, height };
  }
  return { width, height, x: savedBounds.x, y: savedBounds.y };
}

function buildAppMenu() {
  const isMac = process.platform === "darwin";
  const template = [
    ...(isMac
      ? [
          {
            label: APP_NAME,
            submenu: [
              { role: "about", label: `关于 ${APP_NAME}` },
              { type: "separator" },
              {
                label: "代理与本地设置…",
                accelerator: "CmdOrCtrl+,",
                click: () => openSettingsWindow()
              },
              { type: "separator" },
              { role: "services" },
              { type: "separator" },
              { role: "hide", label: `隐藏 ${APP_NAME}` },
              { role: "hideOthers", label: "隐藏其他" },
              { role: "unhide", label: "全部显示" },
              { type: "separator" },
              { role: "quit", label: `退出 ${APP_NAME}` }
            ]
          }
        ]
      : [
          {
            label: "文件",
            submenu: [
              {
                label: "代理与本地设置…",
                accelerator: "CmdOrCtrl+,",
                click: () => openSettingsWindow()
              },
              { type: "separator" },
              { role: "quit", label: "退出" }
            ]
          }
        ]),
    {
      label: "编辑",
      submenu: [
        { role: "undo", label: "撤销" },
        { role: "redo", label: "重做" },
        { type: "separator" },
        { role: "cut", label: "剪切" },
        { role: "copy", label: "复制" },
        { role: "paste", label: "粘贴" },
        { role: "selectAll", label: "全选" }
      ]
    },
    {
      label: "视图",
      submenu: [
        { role: "reload", label: "重新加载" },
        { role: "forceReload", label: "强制重新加载" },
        { type: "separator" },
        { role: "resetZoom", label: "实际大小" },
        { role: "zoomIn", label: "放大" },
        { role: "zoomOut", label: "缩小" },
        { type: "separator" },
        { role: "togglefullscreen", label: "切换全屏" },
        { type: "separator" },
        { role: "toggleDevTools", label: "开发者工具" }
      ]
    },
    {
      label: "窗口",
      submenu: [
        { role: "minimize", label: "最小化" },
        { role: "zoom", label: "缩放" },
        {
          label: "铺满当前屏幕",
          accelerator: "Shift+CmdOrCtrl+M",
          click: () => fillCurrentDisplay(mainWindow)
        },
        ...(isMac ? [{ type: "separator" }, { role: "front", label: "前置全部窗口" }] : [{ role: "close", label: "关闭" }])
      ]
    }
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createMainWindow() {
  const savedBounds = proxyManager.getWindowBounds();
  const initialBounds = getSafeInitialBounds(savedBounds);
  const iconPath = resolveIconPath();

  mainWindow = new BrowserWindow({
    ...initialBounds,
    minWidth: 960,
    minHeight: 640,
    resizable: true,
    maximizable: true,
    fullscreenable: true,
    enableLargerThanScreen: true,
    title: APP_NAME,
    // Keep native macOS window buttons over the draggable 40px app header.
    ...(process.platform === "darwin" ? {
      titleBarStyle: "hidden",
      trafficLightPosition: { x: 14, y: 13 }
    } : {}),
    backgroundColor: "#080808",
    ...(iconPath ? { icon: iconPath } : {}),
    show: false,
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });

  if (savedBounds.maximized) {
    mainWindow.maximize();
  }

  let boundsTimer = null;
  const persistBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      const maximized = mainWindow.isMaximized();
      const b = maximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();
      proxyManager.saveWindowBounds({ ...b, maximized });
    }, 300);
  };
  mainWindow.on("resize", persistBounds);
  mainWindow.on("move", persistBounds);
  mainWindow.on("maximize", persistBounds);
  mainWindow.on("unmaximize", persistBounds);

  // Background throttling: reduce chart-only polling while keeping alerts & 4H signal scheduler active (A6.4)
  mainWindow.on("minimize", () => serverInstance?.setBackgroundMode(true));
  mainWindow.on("hide", () => serverInstance?.setBackgroundMode(true));
  mainWindow.on("restore", () => serverInstance?.setBackgroundMode(false));
  mainWindow.on("show", () => serverInstance?.setBackgroundMode(false));
  mainWindow.on("focus", () => serverInstance?.setBackgroundMode(false));

  mainWindow.on("page-title-updated", (event, title) => {
    event.preventDefault();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setTitle(title || APP_NAME);
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isLocalServerUrl(url)) {
      return { action: "allow" };
    }
    openExternalSafe(url);
    return { action: "deny" };
  });

  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (isLocalServerUrl(url)) return;
    event.preventDefault();
    openExternalSafe(url);
  });

  mainWindow.once("ready-to-show", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
    }
  });

  mainWindow.on("closed", () => {
    clearTimeout(boundsTimer);
    mainWindow = null;
    if (process.platform === "darwin" && !isQuitting) {
      serverInstance?.setBackgroundMode(true);
    }
  });

  serverInstance?.setBackgroundMode(false);
  mainWindow.loadURL(`${serverOrigin}/#overview`);
}

function registerIpcHandlers() {
  ipcMain.handle("yxdkp:get-theme", () => proxyManager.getTheme());
  ipcMain.handle("yxdkp:set-theme", (event, theme) => {
    if (!isTrustedMainSender(event)) return { ok: false, error: "Forbidden sender" };
    proxyManager.saveTheme(theme);
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.webContents.send("yxdkp:theme-changed", proxyManager.getTheme());
    }
    return { ok: true, theme: proxyManager.getTheme() };
  });

  // C6 Workspace State IPC (strictly validated, partitioned, atomic, independent of proxy/theme)
  ipcMain.handle("yxdkp:workspace-get", (event) => {
    if (!isTrustedMainSender(event)) {
      return { ok: false, code: "FORBIDDEN_SENDER", error: "未授权的调用来源" };
    }
    return workspaceStore.getState();
  });

  ipcMain.handle("yxdkp:workspace-save", async (event, patch) => {
    if (!isTrustedMainSender(event)) {
      return { ok: false, code: "FORBIDDEN_SENDER", error: "未授权的调用来源" };
    }
    return workspaceStore.savePatch(patch);
  });

  ipcMain.handle("yxdkp:workspace-migrate", async (event, payload) => {
    if (!isTrustedMainSender(event)) {
      return { ok: false, code: "FORBIDDEN_SENDER", error: "未授权的调用来源" };
    }
    return workspaceStore.migrateLegacy(payload || {});
  });

  ipcMain.handle("yxdkp:workspace-backups", async (event) => {
    if (!isTrustedMainSender(event)) {
      return { ok: false, code: "FORBIDDEN_SENDER", error: "未授权的调用来源" };
    }
    return workspaceStore.getBackups();
  });

  ipcMain.handle("yxdkp:workspace-restore", async (event, payload) => {
    if (!isTrustedMainSender(event)) {
      return { ok: false, code: "FORBIDDEN_SENDER", error: "未授权的调用来源" };
    }
    return workspaceStore.restoreBackup(payload?.slot || payload?.backupSlot, { confirm: payload?.confirm === true });
  });

  ipcMain.handle("yxdkp:fault-logs", (event, limit = 50) => {
    if (!isTrustedMainSender(event) && !isTrustedSettingsSender(event)) {
      return { ok: false, error: "Forbidden sender" };
    }
    return { ok: true, items: getRecentFaultLogs(limit) };
  });

  ipcMain.handle("yxdkp:open-settings", (event) => {
    if (!isTrustedMainSender(event)) return { ok: false };
    openSettingsWindow();
    return { ok: true };
  });

  ipcMain.handle("yxdkp:close-settings", (event) => {
    if (!isTrustedSettingsSender(event)) return { ok: false };
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.close();
    }
    return { ok: true };
  });

  ipcMain.handle("yxdkp:open-external", (event, url) => {
    if (!isTrustedMainSender(event) && !isTrustedSettingsSender(event)) return { ok: false };
    return { ok: openExternalSafe(url) };
  });

  ipcMain.handle("yxdkp:get-info", (event) => {
    if (!isTrustedMainSender(event) && !isTrustedSettingsSender(event)) return null;
    return {
      version: APP_VERSION,
      platform: process.platform,
      arch: process.arch,
      dataDir,
      serverOrigin
    };
  });

  ipcMain.handle("yxdkp:settings-get", (event) => {
    if (!isTrustedSettingsSender(event)) return null;
    return {
      ...proxyManager.getSettings(),
      version: APP_VERSION,
      platform: process.platform,
      arch: process.arch,
      dataDir
    };
  });

  ipcMain.handle("yxdkp:settings-save-proxy", async (event, payload) => {
    if (!isTrustedSettingsSender(event)) throw new Error("Forbidden sender");
    const updated = await proxyManager.updateProxy(payload || {});
    if (serverInstance) {
      serverInstance.market.reconnectWebSocket();
      serverInstance.market.refreshAll(true).catch(() => {});
      serverInstance.news.refresh(true).catch(() => {});
      serverInstance.calendar.refresh(true).catch(() => {});
    }
    return updated;
  });

  ipcMain.handle("yxdkp:settings-test-proxy", async (event, payload) => {
    if (!isTrustedSettingsSender(event)) throw new Error("Forbidden sender");
    return proxyManager.testConnectivity(payload || null);
  });

  ipcMain.handle("yxdkp:open-data-dir", async (event) => {
    if (!isTrustedSettingsSender(event) && !isTrustedMainSender(event)) return { ok: false };
    await shell.openPath(dataDir);
    return { ok: true };
  });
}

async function shutdownServer() {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    if (workspaceStore) {
      await workspaceStore.flush().catch(() => {});
    }
    if (serverInstance) {
      const target = serverInstance;
      serverInstance = null;
      await target.close({ timeoutMs: 4_000 }).catch(() => {});
    }
  })();
  return shutdownPromise;
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    } else if (serverOrigin) {
      createMainWindow();
    }
  });

  app.on("login", (event, _webContents, _details, authInfo, callback) => {
    if (!authInfo?.isProxy || !proxyManager) return;
    const creds = proxyManager.getActiveProxyCredentials();
    if (creds) {
      event.preventDefault();
      callback(creds.username, creds.password);
    }
  });

  app.on("before-quit", (event) => {
    if (isQuitting) return;
    event.preventDefault();
    isQuitting = true;
    shutdownServer().finally(() => {
      app.exit(0);
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });

  app.on("activate", () => {
    if (!mainWindow && serverOrigin && !isQuitting) {
      createMainWindow();
    }
  });

  app.whenReady().then(async () => {
    try {
      if (process.platform === "darwin" && app.dock) {
        const iconPath = resolveIconPath();
        if (iconPath) {
          const img = nativeImage.createFromPath(iconPath);
          if (!img.isEmpty()) app.dock.setIcon(img);
        }
      }

      const userDataDir = app.getPath("userData");
      dataDir = join(userDataDir, "data");
      const settingsPath = join(userDataDir, "desktop-settings.json");
      const workspacePath = join(userDataDir, "workspace-state.json");

      workspaceStore = new WorkspaceStore(workspacePath);
      await workspaceStore.init();

      const upstreamSession = session.fromPartition("yxdkp-upstream", { cache: false });
      proxyManager = new DesktopProxyManager({ settingsPath, upstreamSession });
      await proxyManager.apply();

      setDefaultFetchImpl(proxyManager.fetchImpl);

      serverInstance = await createServer({
        port: 0,
        host: "127.0.0.1",
        dataDir,
        autoPoll: true,
        fetchImpl: proxyManager.fetchImpl,
        webSocketFactory: proxyManager.webSocketFactory
      });
      const { host, port } = await serverInstance.listen();
      serverOrigin = `http://${host}:${port}`;

      buildAppMenu();
      registerIpcHandlers();
      createMainWindow();
    } catch (err) {
      dialog.showErrorBox(
        `${APP_NAME} 启动失败`,
        `无法启动本地服务：\n${err?.stack || err?.message || String(err)}`
      );
      await shutdownServer();
      app.exit(1);
    }
  });
}
