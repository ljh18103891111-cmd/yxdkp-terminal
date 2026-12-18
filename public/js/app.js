/**
 * Yxdkp Terminal — Main Frontend Controller (Batches ①–④: B1–B8).
 * Coordinates C1–C6 integration, multi-chart, resizable/collapsible cockpit,
 * 4 themes, 3 densities, unified timezone, watchlist groups, news subscriptions,
 * layered accessible modals, and visibility-aware performance throttling.
 */

import { apiGet, apiSend, loadChartHistory, connectMarketStream, doesKlineMatchTarget, mergeMarketQuotesDelta, mergeMarketMovers } from "./api.js";
import { createSafeAsync, createLatestController, createRafScheduler, debounce, isAbortError } from "./utils.js";
import { createTradingViewChart, drawOiSparkline, drawPulseCanvas, resolveSupportedIntervals } from "./charts.js";
import { createMultiChartManager } from "./multichart.js";
import {
  formatSearchPlaceholder,
  formatTimestamp,
  getShortcutModifierLabel,
  isImeComposing,
  resolveTotalPerpetuals,
  shouldIgnoreGlobalShortcut,
  VALID_DENSITIES,
  VALID_THEMES
} from "./format.js";
import { iconHtml } from "./icons.js";
import {
  clampLayoutForViewport,
  createWatchlistGroup,
  createWorkspacePersistence,
  DEFAULT_PRESETS,
  deleteWatchlistGroup,
  dispatchClientAlertNotification,
  evaluateNewsSubscriptions,
  moveSymbolToWatchlistGroup,
  moveWatchlistGroup,
  normalizeAlertNotifyPrefs,
  removeSymbolFromWatchlistGroup,
  renameWatchlistGroup,
  toServerAlertPreferences,
  WATCHLIST_GROUP_TEMPLATES
} from "./workspace-state.js";
import {
  closeTopLayer,
  hasOpenModal,
  openConfirmModal,
  openImportPreviewModal,
  openPromptModal,
  openTxEditModal,
  pushLayer,
  removeLayer
} from "./modal.js";
import {
  esc, fmtPrice, fmtPct, fmtCountdown, safeHref, MATRIX_COLUMNS,
  renderTickerTape, renderTopTelemetry, renderDeskQuotes, renderDeskHeader,
  renderMicrostructure, renderDeskQuickStats, renderDeskRight, resetDeskRightCache,
  renderMarketMatrix, renderNewsWorkspace, renderCycleScan, renderValueScan,
  renderSignals, renderRiskWorkspace, renderPortfolioWorkspace,
  renderDetailContent, renderResearchReport
} from "./views.js";

const PUBLIC_VIEW = document.documentElement.dataset.mode === "public";
const PAGES = PUBLIC_VIEW ? ["overview", "markets", "news"] : ["overview", "markets", "news", "scan", "signal", "risk", "portfolio"];
const MARKET_DRIVEN_PAGES = new Set(["overview", "markets", "risk"]);
const F_KEYS = ["all", "geo", "metals", "energy", "crypto", "stocks", "sectors", "apac"];
const THEMES = [...VALID_THEMES];

const state = {
  page: "overview",
  deskSymbol: "bitcoin",
  deskQuote: null,
  deskInterval: "4h",
  preferredPerpInterval: "4h",
  deskSupportedIntervals: null,
  deskEffectiveInterval: "4h",
  deskCat: "all",
  deskWatchGroupId: "all-pins",
  pinsEditMode: false,
  pinsLimit: 60,
  deskShowVol: true,
  deskShowBoll: false,
  deskShowMa: true,
  deskShowRsi: false,
  rightTab: "gainers",

  // Visual / Global Preferences
  density: "standard",
  tzMode: "local",
  audioEnabled: true,
  tickerPaused: false,
  tickerCustomSymbols: null,
  totalPerpetuals: null,

  // Layout & Presets
  activePreset: "trading",
  leftWidth: 322,
  rightWidth: 330,
  leftCollapsed: false,
  rightCollapsed: false,
  chartRatio: DEFAULT_PRESETS.trading.chartRatio,
  customSplit: false,
  obExpanded: false,
  chartMode: 1,
  chartSync: { symbol: false, timeRange: false, crosshair: false },
  chartPanes: [
    { symbol: "bitcoin", interval: "4h" },
    { symbol: "ethereum", interval: "1h" },
    { symbol: "xauusd", interval: "4h" },
    { symbol: "nvda", interval: "1d" }
  ],
  presets: {
    trading: { ...DEFAULT_PRESETS.trading },
    research: { ...DEFAULT_PRESETS.research },
    news: { ...DEFAULT_PRESETS.news }
  },
  preFocusLayout: null,

  // Market Matrix
  marketFilter: "all",
  marketSortKey: "default",
  marketSortDir: "desc",
  matrixHiddenCols: [],

  // News Workspace (separate from Cockpit wire `deskNews`!)
  newsGroup: "all",
  newsImportance: "all",
  newsShowOriginal: false,
  newsSubscriptions: [],
  newsReadIds: new Set(),
  selectedNewsId: null,
  deskNews: null,
  news: null,
  pendingNews: null,
  pendingNewCount: 0,
  newsLastError: "",

  // Scan / Signals / Alerts
  scanPrefs: {
    scope: "fast", scenario: "baseline", range: "1y", interval: "1d",
    sort: "score", minScore: 0, group: "crypto", symbols: "", history: []
  },
  scanRunning: false,
  activeScanJobId: null,
  signalDir: "all",
  selectedSignalId: null,
  signalHistory: null,
  alertTab: "armed",
  alertNotifyPrefs: { desktop: true, sound: true, toast: true },
  alertPrefsUserTouched: false,
  alertHistory: [],

  // Portfolio
  activePortfolioId: null,
  pfTab: "positions",
  pfCompareMode: "return",
  portfolioPrivacy: false,
  portfolioFullPrecision: false,
  portfolios: [],
  portfolioSnapshot: null,
  portfolioHistory: null,
  portfolioComparison: null,
  allPortfolioSnapshots: [],
  lastPortfolioRefreshAt: 0,

  // Live Data
  markets: null,
  lastMicrostructure: null,
  prevPrices: new Map(),
  intel: null,
  sources: [],
  pins: [],
  watchlistGroups: [],
  watchlistGroupsCustomized: false,
  alerts: [],
  readingQueue: [],
  pairs: [],
  cycleData: null,
  valueData: null,
  signalData: null,
  detailSymbol: null,

  // Palettes
  paletteItems: [],
  paletteIdx: 0,
  paletteQueryRendered: "",
  pinSearchItems: []
};

let deskChart = null;
let deskChartReady = false;
let multiChart = null;
let microRequest = null;
let microTimer = null;
let oiSeries = [];

function renderOiSeries(canvas, series) {
  oiSeries = series;
  drawOiSparkline(canvas, series);
}
let clockTimer = null;
let periodicTimer = null;
let tabQuoteRequest = null;
let lastTabQuoteRequestAt = 0;
let marketStreamOnline = false;
let marketStreamHandle = null;
let depthStreamLive = false;
let lastMicroPollAt = 0;
let alertPrefsSeq = 0;
let sharedAudioCtx = null;
let draggingPinId = null;
let serverTimeOffsetMs = 0;
let resyncTimer = null;
let resyncInFlight = false;
let lastKnownPinsBeforeClear = null;
const recentAlertKeys = new Map(); // dedupe key -> timestamp

const deskGuard = createLatestController();
const microGuard = createLatestController();
const detailGuard = createLatestController();
const paletteGuard = createLatestController();
const pinSearchGuard = createLatestController();
const newsGuard = createLatestController();
const deskNewsGuard = createLatestController();
const scanGuard = createLatestController();
const portfolioGuard = createLatestController();
const portfolioHistoryGuard = createLatestController();
const portfolioCompareGuard = createLatestController();
const signalHistoryGuard = createLatestController();

// ── Toast & Error Helpers ──
function formatApiError(err) {
  const suggestions = err?.data?.suggestions;
  if (Array.isArray(suggestions) && suggestions.length > 0 && !String(err.message || "").includes("你是指：")) {
    return `${err.message}（你是指：${suggestions.map((s) => `${s.symbol} ${s.label}`).join(" / ")}）`;
  }
  return err?.message || String(err || "未知错误");
}

function showToast(title, body = "", { actionLabel = "", onAction = null, durationMs = 4600 } = {}) {
  const stack = document.getElementById("toastStack");
  if (!stack) return;
  const el = document.createElement("div");
  el.className = "toast";
  el.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px"><strong class="tone-amber">${esc(title)}</strong>${actionLabel ? `<button type="button" class="btn-micro toast-act">${esc(actionLabel)}</button>` : ""}</div>${body ? `<div style="margin-top:2px;color:var(--text-dim)">${esc(body)}</div>` : ""}`;
  if (actionLabel && typeof onAction === "function") {
    el.querySelector(".toast-act")?.addEventListener("click", () => {
      onAction();
      el.remove();
    });
  }
  stack.appendChild(el);
  setTimeout(() => el.remove(), durationMs);
}

const safeAsync = createSafeAsync((label, err) => {
  showToast(label, formatApiError(err));
});

// ── C6 Workspace Persistence ──
const workspaceStore = createWorkspacePersistence({
  onSaveError: (label, err) => showToast(label, formatApiError(err))
});

function persistPatch(patch) {
  return workspaceStore.savePatch(patch);
}

// ── Audio Alert Chime ──
function playBeep() {
  if (!state.audioEnabled || state.alertNotifyPrefs.sound === false) return;
  try {
    sharedAudioCtx = sharedAudioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (sharedAudioCtx.state === "suspended") sharedAudioCtx.resume().catch(() => {});
    const ctx = sharedAudioCtx;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(1320, ctx.currentTime + 0.12);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.22);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.24);
  } catch {}
}

// ── Populate Static Inline SVG Icons & Platform Modifiers ──
function hydrateStaticIcons() {
  const setIcon = (id, name) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = iconHtml(name);
  };
  setIcon("audioToggle", state.audioEnabled ? "soundOn" : "soundOff");
  setIcon("rqIconHost", "bookmark");
  setIcon("refreshBtn", "refresh");
  setIcon("shortcutBtn", "help");
  setIcon("hdrMoreBtn", "more");
  setIcon("desktopSettingsBtn", "settings");
  setIcon("tickerPauseBtn", state.tickerPaused ? "play" : "pause");
  setIcon("tickerCustomBtn", "sliders");
  setIcon("toggleLeftPaneBtn", "panelLeft");
  setIcon("toggleRightPaneBtn", "panelRight");
  setIcon("deskFullscreenBtn", "expand");
  setIcon("detailCloseBtn", "close");
  setIcon("sourcesCloseBtn", "close");
  setIcon("rqCloseBtn", "close");
  setIcon("shortcutCloseBtn", "close");

  document.querySelectorAll("[data-close-pop]").forEach((btn) => { btn.innerHTML = iconHtml("close"); });
  document.querySelector('[data-chart-mode="1"]').innerHTML = iconHtml("layout1");
  document.querySelector('[data-chart-mode="2"]').innerHTML = iconHtml("layout2");
  document.querySelector('[data-chart-mode="4"]').innerHTML = iconHtml("layout4");

  const toolIcons = { cursor: "cursor", hline: "hline", trend: "trend", measure: "measure", fit: "fit", clear: "trash" };
  document.querySelectorAll("#tvDrawTools [data-tool]").forEach((btn) => {
    const ico = toolIcons[btn.dataset.tool];
    if (ico) btn.innerHTML = iconHtml(ico);
  });

  // Platform-aware shortcut hints (⌘K on macOS, Ctrl+K on Windows/Linux)
  const mod = getShortcutModifierLabel();
  const cmdKey = `${mod}K`;
  const palBtn = document.getElementById("cmdPaletteBtn");
  const palBadge = document.getElementById("paletteModBadge");
  const scKey = document.getElementById("shortcutSearchKey");
  if (palBtn) palBtn.textContent = cmdKey;
  if (palBadge) palBadge.textContent = cmdKey;
  if (scKey) scKey.textContent = cmdKey;
}

// ── Dynamic Universe Contract Count Sync (C5 / B4.2) ──
function syncUniverseCount(payload) {
  const count = resolveTotalPerpetuals(payload);
  if (count === state.totalPerpetuals) return;
  state.totalPerpetuals = count;
  const searchLabel = formatSearchPlaceholder(count, "搜索");
  const palBtn = document.getElementById("cmdPaletteBtn");
  const palInput = document.getElementById("paletteInput");
  const pinAdd = document.getElementById("pinAddInput");
  const mSearch = document.getElementById("marketSearch");
  const scDesc = document.getElementById("shortcutSearchDesc");
  const mod = getShortcutModifierLabel();

  if (palBtn) palBtn.title = searchLabel;
  if (palInput) palInput.placeholder = `${searchLabel}（如 BTC, XAU, NVDA, SOL）…`;
  if (pinAdd) pinAdd.placeholder = `+ ${searchLabel}添加到自选…`;
  if (mSearch) mSearch.placeholder = `过滤矩阵（${mod}K ${searchLabel}）…`;
  if (scDesc) scDesc.textContent = `${searchLabel}并切入主盘面`;
}

// ── Clock & Unified Timezone (B2.3) ──
function updateClockText() {
  const clockEl = document.getElementById("liveClock");
  const cdEl = document.getElementById("deskFundCd");
  if (clockEl) {
    const timeStr = formatTimestamp(Date.now(), { tzMode: state.tzMode, style: "time" });
    clockEl.textContent = state.tzMode === "utc" ? `${timeStr} UTC` : timeStr;
    clockEl.title = `当前显示时区：${state.tzMode === "utc" ? "UTC" : "本地时区"}（点击切换）`;
  }
  if (state.deskQuote?.nextFundingTime && cdEl) {
    cdEl.textContent = fmtCountdown(state.deskQuote.nextFundingTime);
  }
}

function startClock() {
  if (clockTimer) clearInterval(clockTimer);
  updateClockText();
  clockTimer = setInterval(() => {
    if (!document.hidden) updateClockText();
  }, 1000);
}

function setTimezoneMode(nextMode) {
  const mode = nextMode === "utc" ? "utc" : "local";
  state.tzMode = mode;
  const tzSel = document.getElementById("tzSelectPop");
  if (tzSel) tzSel.value = mode;
  updateClockText();
  deskChart?.setTimezone(mode);
  multiChart?.setTimezone(mode);
  resetDeskRightCache();
  persistPatch({ ui: { tzMode: mode } });
  renderCurrentView();
}

function setDensityMode(nextDensity) {
  const d = VALID_DENSITIES.includes(nextDensity) ? nextDensity : "standard";
  state.density = d;
  document.documentElement.dataset.density = d;
  const sel1 = document.getElementById("densitySelect");
  const sel2 = document.getElementById("densitySelectPop");
  if (sel1) sel1.value = d;
  if (sel2) sel2.value = d;
  persistPatch({ ui: { density: d } });
  setTimeout(() => { deskChart?.resize(); multiChart?.resize(); }, 40);
}

// ── Resizable & Collapsible Cockpit Layout + Presets (B6.3, B7.2) ──
function applyCockpitLayout({ save = false } = {}) {
  const clamped = clampLayoutForViewport(
    {
      leftWidth: state.leftWidth,
      rightWidth: state.rightWidth,
      leftCollapsed: state.leftCollapsed,
      rightCollapsed: state.rightCollapsed,
      chartRatio: state.chartRatio
    },
    window.innerWidth,
    window.innerHeight
  );

  const root = document.documentElement;
  root.style.setProperty("--desk-left-w", `${clamped.leftWidth}px`);
  root.style.setProperty("--desk-right-w", `${clamped.rightWidth}px`);
  const chartShare = Math.round(clamped.chartRatio * 10000);
  root.style.setProperty("--desk-chart-fr", `${chartShare}fr`);
  root.style.setProperty("--desk-micro-fr", `${10000 - chartShare}fr`);
  document.getElementById("deskSplitCenter").setAttribute("aria-valuenow", String(Math.round(chartShare / 100)));

  const grid = document.getElementById("deskGrid");
  if (grid) {
    grid.classList.toggle("left-collapsed", clamped.leftCollapsed);
    grid.classList.toggle("right-collapsed", clamped.rightCollapsed);
  }

  const lBtn = document.getElementById("toggleLeftPaneBtn");
  const rBtn = document.getElementById("toggleRightPaneBtn");
  if (lBtn) {
    lBtn.classList.toggle("active", !clamped.leftCollapsed);
    lBtn.setAttribute("aria-pressed", String(!clamped.leftCollapsed));
  }
  if (rBtn) {
    rBtn.classList.toggle("active", !clamped.rightCollapsed);
    rBtn.setAttribute("aria-pressed", String(!clamped.rightCollapsed));
  }

  document.querySelectorAll("#workspacePresetTabs .preset-btn").forEach((b) => {
    const active = b.dataset.preset === state.activePreset;
    b.classList.toggle("active", active);
    b.setAttribute("aria-pressed", String(active));
    if (active) document.getElementById("layoutPresetBtn").textContent = b.textContent + "布局";
  });

  if (save) {
    persistPatch({
      layouts: {
        activePreset: state.activePreset,
        leftWidth: state.leftWidth,
        rightWidth: state.rightWidth,
        leftCollapsed: state.leftCollapsed,
        rightCollapsed: state.rightCollapsed,
        chartRatio: state.chartRatio,
        customSplit: state.customSplit,
        obExpanded: state.obExpanded,
        presets: state.presets
      }
    });
  }

  requestAnimationFrame(() => {
    deskChart?.resize();
    multiChart?.resize();
  });
}

function applyPreset(presetId) {
  const p = state.presets[presetId] || DEFAULT_PRESETS[presetId];
  if (!p) return;
  state.activePreset = presetId;
  state.leftWidth = p.leftWidth;
  state.rightWidth = p.rightWidth;
  state.leftCollapsed = p.leftCollapsed;
  state.rightCollapsed = p.rightCollapsed;
  state.chartRatio = p.chartRatio;
  state.customSplit = Boolean(p.customSplit);
  applyCockpitLayout({ save: true });
  if (p.chartMode && p.chartMode !== state.chartMode) {
    setChartMode(p.chartMode);
  }
}

function bindSplitters() {
  const splitLeft = document.getElementById("deskSplitLeft");
  const splitRight = document.getElementById("deskSplitRight");
  const splitCenter = document.getElementById("deskSplitCenter");
  const center = document.getElementById("deskCenterPane");
  const chart = document.getElementById("deskChartPane");

  const moveCenter = (height) => {
    const available = center.clientHeight - splitCenter.offsetHeight;
    if (available <= 0) return;
    state.chartRatio = Math.max(0.36, Math.min(0.82, (available - 206) / available, height / available));
    state.customSplit = true;
  };

  const startDrag = (ev, mode) => {
    ev.preventDefault();
    ev.stopPropagation();
    const target = ev.currentTarget;
    target.classList.add("dragging");
    document.body.style.cursor = mode === "center" ? "row-resize" : "col-resize";
    const startX = ev.clientX;
    const startY = ev.clientY;
    const initLeft = state.leftWidth;
    const initRight = state.rightWidth;
    const initialChartHeight = chart.getBoundingClientRect().height;

    const onMove = (mEv) => {
      if (mode === "left") {
        state.leftWidth = Math.min(440, Math.max(220, initLeft + (mEv.clientX - startX)));
      } else if (mode === "right") {
        state.rightWidth = Math.min(480, Math.max(250, initRight - (mEv.clientX - startX)));
      } else if (mode === "center") {
        moveCenter(initialChartHeight + mEv.clientY - startY);
      }
      applyCockpitLayout({ save: false });
    };

    const onUp = () => {
      target.classList.remove("dragging");
      document.body.style.cursor = "";
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("blur", onUp);
      applyCockpitLayout({ save: true });
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("blur", onUp);
  };

  splitLeft?.addEventListener("pointerdown", (ev) => startDrag(ev, "left"));
  splitRight?.addEventListener("pointerdown", (ev) => startDrag(ev, "right"));
  splitCenter?.addEventListener("pointerdown", (ev) => startDrag(ev, "center"));
  splitCenter.addEventListener("keydown", (ev) => {
    if (!["ArrowUp", "ArrowDown"].includes(ev.key)) return;
    ev.preventDefault();
    ev.stopPropagation();
    moveCenter(chart.offsetHeight + (ev.key === "ArrowDown" ? 12 : -12));
    applyCockpitLayout({ save: true });
  });
  splitCenter.addEventListener("dblclick", () => {
    state.chartRatio = state.presets[state.activePreset].chartRatio;
    state.customSplit = Boolean(state.presets[state.activePreset].customSplit);
    applyCockpitLayout({ save: true });
  });

  const oiCanvas = document.getElementById("oiSparkCanvas");
  new ResizeObserver(() => {
    if (oiCanvas.clientWidth && oiCanvas.clientHeight) drawOiSparkline(oiCanvas, oiSeries);
  }).observe(oiCanvas);
}

// ── Multi-Chart Setup (B7.1) ──
function ensureMultiChart() {
  if (multiChart) return multiChart;
  const host = document.getElementById("multiChartHost");
  if (!host) return null;
  multiChart = createMultiChartManager({
    containerEl: host,
    fetchHistory: (sym, iv, signal, onRetry) => loadChartHistory(deskHistoryPath(sym, iv, "chart"), signal, onRetry),
    getAlertsForQuote: (q) => getAlertsForInstrument(q),
    getQuoteBySymbol: (sym) => findDeskMarketQuote(sym),
    getTzMode: () => state.tzMode,
    getOverlays: () => ({
      showVol: state.deskShowVol,
      showBoll: state.deskShowBoll,
      showMa: state.deskShowMa,
      showRsi: state.deskShowRsi
    }),
    onLoadDrawings: (k) => workspaceStore.getDrawings(k),
    onSaveDrawings: (k, d) => workspaceStore.saveDrawings(k, d),
    onPaneConfigChange: (panesCfg) => {
      state.chartPanes = panesCfg;
      persistPatch({ layouts: { chartPanes: panesCfg } });
      syncMarketSubscriptions();
    },
    onSubscriptionsChange: () => {
      syncMarketSubscriptions();
    },
    onActivePaneChange: (_idx, sym, iv, quote, supported, stats, divergence) => {
      if (state.chartMode === 1) return;
      const target = quote || findDeskMarketQuote(sym);
      const symbol = target?.id || sym;
      const changed = state.deskSymbol !== symbol || !state.deskQuote;
      const req = deskGuard.next();
      clearPendingResync();
      if (changed) {
        clearInstrumentRequests();
        renderMicrostructure(null, renderOiSeries, { tzMode: state.tzMode, localConnected: marketStreamOnline, obExpanded: state.obExpanded });
      }
      state.deskSymbol = symbol;
      state.deskSupportedIntervals = supported;
      state.deskInterval = state.deskEffectiveInterval = iv;
      if (!isDailyOnlyFxQuote(target, supported)) state.preferredPerpInterval = iv;
      if (changed) state.deskQuote = null;
      if (target) updateDeskQuote(target);
      else renderTabQuote();
      renderDeskHeaderCurrent();
      renderDeskQuoteList();
      const divTag = document.getElementById("sentDivTag");
      if (divTag) divTag.textContent = divergence?.status || "--";
      renderDeskQuickStats(stats || null);
      if (!stats) refreshDeskStats(symbol, iv, req);
      syncMarketSubscriptions();
      if (changed || !state.lastMicrostructure) refreshMicrostructure({ force: true });
    }
  });
  return multiChart;
}

function isDailyOnlyFxQuote(quote, supportedIntervals = null) {
  if (Array.isArray(supportedIntervals) && supportedIntervals.length === 1 && supportedIntervals[0] === "1d") return true;
  if (!quote) return false;
  if (quote.sourceKind === "fx-fallback" || quote.sourceKind === "fx-free" || quote.contractType === "FX_FALLBACK") return true;
  if (Array.isArray(quote.supportedIntervals) && quote.supportedIntervals.length === 1 && quote.supportedIntervals[0] === "1d") return true;
  return false;
}

function getDesiredMarketSubscriptions() {
  if (PUBLIC_VIEW || document.hidden || state.page !== "overview") {
    return { klines: [], depths: [] };
  }
  const klines = [];
  const depths = [];

  if (state.chartMode === 1) {
    const q = state.deskQuote || findDeskMarketQuote(state.deskSymbol);
    const isFx = isDailyOnlyFxQuote(q, state.deskSupportedIntervals);
    if (!isFx) {
      const fut = q?.futuresSymbol || (String(state.deskSymbol || "").toUpperCase().endsWith("USDT") || String(state.deskSymbol || "").toUpperCase().endsWith("USDC") ? String(state.deskSymbol).toUpperCase() : null);
      const iv = String(state.deskEffectiveInterval || state.deskInterval || "4h").toLowerCase();
      if (fut && iv) klines.push({ symbol: fut, interval: iv });
    }
  } else if (multiChart) {
    for (const sub of multiChart.getVisibleSubscriptions()) {
      klines.push(sub);
    }
  }

  // Visible L2 Order Book on overview page tracks active deskQuote
  const obQuote = state.deskQuote || findDeskMarketQuote(state.deskSymbol);
  if (obQuote?.futuresSymbol && !isDailyOnlyFxQuote(obQuote, state.deskSupportedIntervals)) {
    depths.push(obQuote.futuresSymbol);
  }
  return { klines, depths };
}

function syncMarketSubscriptions(force = false) {
  if (!marketStreamHandle) return;
  marketStreamHandle.syncSubscriptions(getDesiredMarketSubscriptions(), { force });
}

function setChartMode(nextMode) {
  const mode = [1, 2, 4].includes(Number(nextMode)) ? Number(nextMode) : 1;
  const previousMode = state.chartMode;
  state.chartMode = mode;

  document.querySelectorAll("#chartModeGroup [data-chart-mode]").forEach((btn) => {
    const active = Number(btn.dataset.chartMode) === mode;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
  const syncGrp = document.getElementById("chartSyncGroup");
  if (syncGrp) syncGrp.hidden = mode === 1;

  const singleStage = document.getElementById("singleChartStage");
  const mc = ensureMultiChart();
  if (mode === 1) {
    mc?.configure({ mode: 1 });
    if (singleStage) singleStage.hidden = false;
    if (previousMode !== 1) {
      selectDeskInstrument(state.deskSymbol, state.deskQuote, {
        navigate: false, userIntervalOverride: state.deskEffectiveInterval || state.deskInterval
      });
    } else deskChart?.resize();
  } else {
    if (previousMode === 1) {
      state.chartPanes[0] = { symbol: state.deskQuote?.id || state.deskSymbol, interval: state.deskEffectiveInterval || state.deskInterval };
      deskGuard.abort();
      clearPendingResync();
      deskChartReady = false;
      deskChart?.destroy();
      deskChart = null;
    }
    if (singleStage) singleStage.hidden = true;
    mc?.configure({ mode, paneConfigs: state.chartPanes, sync: state.chartSync });
  }
  persistPatch({ layouts: { chartMode: mode, chartPanes: state.chartPanes, chartSync: state.chartSync } });
  syncMarketSubscriptions();
}

// ── Live Desk Quote & Chart Helpers ──
function findDeskMarketQuote(symbol, quotes = state.markets?.quotes) {
  if (!symbol || !Array.isArray(quotes)) return null;
  const upper = String(symbol).toUpperCase();
  const lower = String(symbol).toLowerCase();
  return quotes.find((q) => q.id === lower || q.id === symbol || q.futuresSymbol === upper || q.symbol === upper) || null;
}

function getAlertsForInstrument(quote) {
  if (!quote) return [];
  const symUpper = String(quote.symbol || "").toUpperCase();
  return state.alerts.filter(
    (a) => a.instrumentId === quote.id || String(a.symbol || "").toUpperCase() === symUpper
  );
}

function syncChartAlertLines() {
  if (deskChartReady && deskChart && state.deskQuote) {
    deskChart.updateAlertLines(getAlertsForInstrument(state.deskQuote));
  }
  multiChart?.updateAlerts((q) => getAlertsForInstrument(q));
}

function renderTabQuote() {
  const quote = state.deskQuote;
  const symbol = quote?.futuresSymbol || quote?.symbol || String(state.deskSymbol || "").toUpperCase();
  const price = fmtPrice(quote?.price, quote);
  let title = symbol;
  if (price !== "--") {
    title += ` ${price}`;
    if (Number.isFinite(quote.changePercent)) {
      const percent = Number(quote.changePercent.toFixed(2));
      if (percent === 0) title += " 0.00%";
      else title += ` ${percent > 0 ? "▲" : "▼"} ${fmtPct(percent)}`;
    }
  }
  title += " · Yxdkp";
  if (document.title !== title) document.title = title;
}

function updateDeskQuote(quote) {
  if (!quote) return;
  const current = state.deskQuote;
  if (current?.price != null && quote.price == null && current.id === quote.id) return;
  if (current?.id === quote.id && current?.updatedAt && quote.updatedAt && quote.updatedAt < current.updatedAt) return;
  state.deskQuote = quote;
  renderTabQuote();
}

function renderDeskHeaderCurrent() {
  renderDeskHeader(state.deskQuote, state.pins, {
    pendingSymbol: state.deskSymbol,
    supportedIntervals: state.deskSupportedIntervals,
    effectiveInterval: state.deskEffectiveInterval,
    localConnected: marketStreamOnline,
    tzMode: state.tzMode
  });
}

function deskHistoryPath(symbol, interval, view, fresh = false) {
  return `/api/history?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=500&view=${view}${fresh ? "&fresh=1" : ""}`;
}

function calibratedNowMs() {
  return Date.now() + serverTimeOffsetMs;
}

function clearPendingResync() {
  if (resyncTimer) {
    clearTimeout(resyncTimer);
    resyncTimer = null;
  }
}

function setDeskChartStatus(message = "") {
  const mount = document.getElementById("deskChartMount");
  if (mount) mount.classList.toggle("chart-unavailable", Boolean(message));
  const hud = document.getElementById("deskChartHud");
  if (message && hud) hud.textContent = message;
}

async function refreshDeskStats(symbol, interval, req) {
  try {
    const data = await apiGet(deskHistoryPath(symbol, interval, "stats"), { signal: req.signal });
    if (req.isCurrent()) renderDeskQuickStats(data.stats);
  } catch {}
}

function clearInstrumentRequests() {
  microGuard.abort();
  microRequest = null;
  depthStreamLive = false;
  state.lastMicrostructure = null;
  tabQuoteRequest?.abort();
  tabQuoteRequest = null;
  lastTabQuoteRequestAt = 0;
}

async function selectDeskInstrument(symbolOrId, knownQuote = null, { navigate = true, userIntervalOverride = null } = {}) {
  if (state.chartMode > 1) {
    if (navigate && state.page !== "overview") setPage("overview");
    const mc = ensureMultiChart();
    return userIntervalOverride ? mc?.setIntervalOnActive(userIntervalOverride) : mc?.setSymbolOnActive(symbolOrId);
  }

  const req = deskGuard.next();
  const changed = state.deskSymbol !== symbolOrId;
  const quote = (!changed && state.deskQuote) || findDeskMarketQuote(symbolOrId) || knownQuote;

  // Preserve preferred perp interval when switching back from daily-only FX (B2.1)
  const isLikelyFx = isDailyOnlyFxQuote(quote);
  let reqInterval = userIntervalOverride || (isLikelyFx ? "1d" : state.preferredPerpInterval || state.deskInterval);

  if (changed) clearInstrumentRequests();
  clearPendingResync();
  state.deskSymbol = symbolOrId;
  state.deskQuote = quote;
  state.deskSupportedIntervals = isLikelyFx ? ["1d"] : null;
  state.deskEffectiveInterval = reqInterval;
  renderTabQuote();
  deskChartReady = false;
  if (navigate && state.page !== "overview") setPage("overview");

  renderDeskQuoteList();
  renderDeskHeaderCurrent();
  setDeskChartStatus(`正在加载 ${quote?.futuresSymbol || quote?.symbol || symbolOrId} K 线…`);
  const divTag = document.getElementById("sentDivTag");
  if (divTag) divTag.textContent = "--";
  renderDeskQuickStats(null);
  if (changed || !quote) renderMicrostructure(null, renderOiSeries, { tzMode: state.tzMode, localConnected: marketStreamOnline, obExpanded: state.obExpanded });
  if (quote) {
    refreshMicrostructure({ force: true });
    syncMarketSubscriptions();
  }
  if (quote && reqInterval !== "1d") refreshDeskStats(symbolOrId, reqInterval, req);

  try {
    const data = await loadChartHistory(deskHistoryPath(symbolOrId, reqInterval, "chart"), req.signal,
      () => setDeskChartStatus("历史 K 线暂不可用，正在重试…"));
    if (!req.isCurrent()) return;
    if (Number.isFinite(Number(data.serverTime))) {
      serverTimeOffsetMs = Number(data.serverTime) - Date.now();
    }
    updateDeskQuote(data.quote);

    const supported = resolveSupportedIntervals(data);
    const isDailyOnly = supported.length === 1 && supported[0] === "1d";
    const effectiveIv = String(data.effectiveInterval || (isDailyOnly ? "1d" : reqInterval)).toLowerCase();
    state.deskSupportedIntervals = supported;
    state.deskEffectiveInterval = effectiveIv;
    state.deskInterval = effectiveIv;
    if (state.deskQuote && data.intervalNotice) {
      state.deskQuote = { ...state.deskQuote, _intervalNotice: data.intervalNotice };
    }
    if (!isDailyOnly) {
      state.preferredPerpInterval = effectiveIv;
    }

    persistPatch({
      ui: {
        deskSymbol: data.quote?.id || symbolOrId,
        deskInterval: state.deskInterval,
        preferredPerpInterval: state.preferredPerpInterval
      }
    });

    renderDeskQuoteList();
    renderDeskHeaderCurrent();
    if (divTag) divTag.textContent = data.divergence?.status || "--";
    if (effectiveIv === "1d") renderDeskQuickStats(data.stats);
    if (!quote) {
      refreshMicrostructure({ force: true });
      if (effectiveIv !== "1d") refreshDeskStats(symbolOrId, effectiveIv, req);
    }
    if (!data.bars?.length) {
      setDeskChartStatus("暂无 K 线数据，点击标的重试");
      return;
    }

    if (!deskChart) {
      deskChart = createTradingViewChart(
        document.getElementById("deskChartMount"),
        document.getElementById("deskChartHud"),
        {
          onBarClose: silentResyncDeskKlines,
          includeBollingerAndRsi: false,
          tzMode: state.tzMode,
          onLoadDrawings: (key) => workspaceStore.getDrawings(key),
          onSaveDrawings: (key, drawings) => workspaceStore.saveDrawings(key, drawings)
        }
      );
    }

    const symAlerts = getAlertsForInstrument(data.quote);
    deskChart.setData({
      symbolKey: `${data.quote?.id || symbolOrId}:${effectiveIv}`,
      interval: effectiveIv,
      bars: data.bars,
      precision: data.quote?.precision ?? 2,
      priceMeta: data.quote ?? 2,
      alerts: symAlerts,
      allowIntradayRoll: !isDailyOnly,
      dailyReferenceOnly: isDailyOnly
    });
    if (data.liveBar && !isDailyOnly) {
      deskChart.updateLivePrice(data.liveBar, calibratedNowMs());
    }
    deskChart.setOverlays({
      showVol: state.deskShowVol,
      showBoll: state.deskShowBoll,
      showMa: state.deskShowMa,
      showRsi: state.deskShowRsi
    });
    deskChartReady = true;
    setDeskChartStatus();
    syncMarketSubscriptions();
  } catch (err) {
    if (isAbortError(err) || !req.isCurrent()) return;
    // B2.1: Hide previous symbol's stale chart on load error!
    deskChartReady = false;
    setDeskChartStatus(`K 线加载失败（${formatApiError(err)}），点击标的重试`);
    showToast("切换标的失败", formatApiError(err));
  }
}

function silentResyncDeskKlines(_info = null, { delayMs = 1500, retryCount = 0 } = {}) {
  if (!state.deskSymbol || !deskChartReady) return;
  const sym = state.deskSymbol;
  const iv = state.deskEffectiveInterval || state.deskInterval;
  const seqAtStart = deskGuard.currentSeq();
  clearPendingResync();

  resyncTimer = setTimeout(async () => {
    resyncTimer = null;
    if (resyncInFlight || seqAtStart !== deskGuard.currentSeq() || sym !== state.deskSymbol || !deskChartReady) return;
    resyncInFlight = true;
    try {
      const data = await apiGet(deskHistoryPath(sym, iv, "chart", true));
      if (seqAtStart !== deskGuard.currentSeq() || sym !== state.deskSymbol || !data.bars?.length) return;
      if (Number.isFinite(Number(data.serverTime))) {
        serverTimeOffsetMs = Number(data.serverTime) - Date.now();
      }
      const supported = resolveSupportedIntervals(data);
      const isDailyOnly = supported.length === 1 && supported[0] === "1d";
      if (iv === "1d") renderDeskQuickStats(data.stats);
      const syncRes = deskChart.syncBars({
        symbolKey: `${data.quote?.id || sym}:${iv}`,
        interval: iv,
        bars: data.bars,
        precision: data.quote?.precision ?? 2,
        priceMeta: data.quote ?? 2,
        alerts: getAlertsForInstrument(data.quote),
        allowIntradayRoll: !isDailyOnly,
        dailyReferenceOnly: isDailyOnly
      });
      if (syncRes?.stale && retryCount < 1) {
        silentResyncDeskKlines(_info, { delayMs: 3000, retryCount: retryCount + 1 });
      }
    } catch {} finally {
      resyncInFlight = false;
    }
  }, delayMs);
}

async function refreshTabQuote() {
  const selected = state.deskQuote;
  const now = Date.now();
  if (!selected || tabQuoteRequest || now - lastTabQuoteRequestAt < 2500) return;
  const symbol = selected.futuresSymbol || selected.id;
  if (marketStreamOnline && findDeskMarketQuote(symbol)) return;

  const request = new AbortController();
  tabQuoteRequest = request;
  lastTabQuoteRequestAt = now;
  try {
    const data = await apiGet(`/api/markets?id=${encodeURIComponent(symbol)}`, { signal: request.signal });
    if (tabQuoteRequest === request) updateDeskQuote(data.quotes?.[0]);
  } catch {} finally {
    if (tabQuoteRequest === request) tabQuoteRequest = null;
  }
}

const scheduleDepthRender = createRafScheduler(() => {
  if (document.hidden || state.page !== "overview" || !state.lastMicrostructure) return;
  renderMicrostructure(state.lastMicrostructure, renderOiSeries, {
    tzMode: state.tzMode,
    localConnected: marketStreamOnline,
    obExpanded: state.obExpanded,
    depthOnly: true
  });
});

async function refreshMicrostructure({ force = false } = {}) {
  if (state.page !== "overview" || !state.deskQuote || microRequest || (!force && document.hidden)) return;
  const sym = state.deskQuote.futuresSymbol || state.deskQuote.id;
  const req = microGuard.next();
  microRequest = req;
  lastMicroPollAt = Date.now();
  try {
    const micro = await apiGet(`/api/microstructure?symbol=${encodeURIComponent(sym)}`, { signal: req.signal });
    if (!req.isCurrent()) return;
    if (micro.quote) {
      const streamCoversDesk = marketStreamOnline && Boolean(findDeskMarketQuote(sym));
      if (!streamCoversDesk) {
        updateDeskQuote(micro.quote);
        renderDeskHeaderCurrent();
        if (deskChartReady && !isDailyOnlyFxQuote(state.deskQuote, state.deskSupportedIntervals)) {
          deskChart.updateLivePrice({ price: state.deskQuote.price, quote: state.deskQuote }, calibratedNowMs());
        }
      }
    }
    // Preserve newer WS depth book if live depth stream already synced for this symbol
    const prevMicro = state.lastMicrostructure;
    const mergedMicro = (
      depthStreamLive &&
      prevMicro?.orderBook &&
      (prevMicro.futuresSymbol || prevMicro.symbol) === (micro.futuresSymbol || micro.symbol) &&
      (!micro.orderBook || (prevMicro.asOf && (!micro.asOf || prevMicro.asOf > micro.asOf)))
    )
      ? { ...micro, orderBook: prevMicro.orderBook, asOf: prevMicro.asOf || micro.asOf, status: prevMicro.status || micro.status }
      : micro;
    state.lastMicrostructure = mergedMicro;
    renderMicrostructure(mergedMicro, renderOiSeries, {
      tzMode: state.tzMode,
      localConnected: marketStreamOnline,
      obExpanded: state.obExpanded
    });
  } catch {} finally {
    if (microRequest === req) microRequest = null;
  }
}

function startMicroPolling() {
  if (microTimer) clearInterval(microTimer);
  microTimer = setInterval(() => {
    if (document.hidden) return;
    if (state.page === "overview") {
      // When L2 depth WS stream is live, throttle REST polling to ~6s (only for trades / OI / sentiment)
      const minIntervalMs = depthStreamLive && marketStreamOnline ? 6_000 : 2_000;
      if (Date.now() - lastMicroPollAt >= minIntervalMs) refreshMicrostructure();
    } else {
      refreshTabQuote();
    }
  }, 2000);
}

// ── Page Navigation ──
function setPage(page) {
  if (!PAGES.includes(page)) page = "overview";
  state.page = page;
  document.getElementById("deskLayoutStrip").hidden = page !== "overview";
  if (page !== "overview") closePopover("layoutPopover");
  location.hash = `#${page}`;
  document.querySelectorAll(".ws-tab").forEach((btn) => {
    const active = btn.dataset.page === page;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  document.querySelectorAll(".ws-panel").forEach((p) => {
    p.hidden = p.dataset.panel !== page;
  });

  if (page === "overview") {
    setTimeout(() => { deskChart?.resize(); multiChart?.resize(); }, 40);
    if (state.deskQuote) refreshMicrostructure({ force: true });
  }
  syncMarketSubscriptions();
  if (page === "news" && !state.news) loadNews(false);
  if (page === "scan" && !state.cycleData) loadCycleAndValue();
  if (page === "signal") {
    if (!state.signalData) loadSignals(false);
    else ensureSelectedSignalHistory();
  }
  if (page === "risk") {
    if (!state.pairs.length) loadPairs();
    apiGet("/api/alerts/history").then((res) => {
      if (Array.isArray(res?.items) && res.items.length) {
        state.alertHistory = res.items;
        if (state.page === "risk") renderCurrentView();
      }
    }).catch(() => {});
  }
  if (page === "portfolio") {
    loadPortfolioSnapshot(state.activePortfolioId);
    if (state.pfTab === "analytics" && state.activePortfolioId) {
      loadPortfolioHistory(state.activePortfolioId);
    } else if (state.pfTab === "compare") {
      loadPortfolioComparison();
    }
  }
  renderCurrentView();
}

// ── Server Alerts (Deduplicated Sound & Toast + Chart Line Sync — B3.1 / B3.2 / Issue #4) ──
function handleServerAlert(payload) {
  if (!payload) return;
  if (Array.isArray(payload.alerts)) {
    state.alerts = payload.alerts;
  } else if (payload.alert) {
    const idx = state.alerts.findIndex((a) => a.id === payload.alert.id);
    if (idx >= 0) state.alerts[idx] = payload.alert;
    else state.alerts.unshift(payload.alert);
  }

  const res = dispatchClientAlertNotification(payload, {
    prefs: state.alertNotifyPrefs,
    audioEnabled: state.audioEnabled,
    recentKeys: recentAlertKeys,
    playSound: () => playBeep(),
    showToast: (title, message) => showToast(title, message)
  });

  if (!res.duplicate && res.historyEntry) {
    state.alertHistory.unshift(res.historyEntry);
    state.alertHistory = state.alertHistory.slice(0, 100);
  }

  syncChartAlertLines();
  if (!document.hidden) renderCurrentView();
}

function renderDeskQuoteList() {
  renderDeskQuotes({
    quotes: state.markets?.quotes || [],
    pins: state.pins,
    watchlistGroups: state.watchlistGroups,
    activeGroupId: state.deskWatchGroupId,
    pinsEditMode: state.pinsEditMode,
    pinsLimit: state.pinsLimit,
    cat: state.deskCat,
    filterText: document.getElementById("deskFilterInput")?.value || "",
    activeSymbol: state.deskQuote?.id || state.deskSymbol,
    prevPrices: state.prevPrices
  });
}

function setDeskCategory(cat) {
  if (cat === state.deskCat) return;
  state.deskCat = cat;
  if (cat !== "pins") state.pinsEditMode = false;
  document.querySelectorAll("#deskCatTabs .dcat").forEach((b) => {
    const active = b.dataset.dcat === cat;
    b.classList.toggle("active", active);
    b.setAttribute("aria-pressed", String(active));
  });
  const wrap = document.getElementById("deskQuoteTableWrap");
  if (wrap) wrap.scrollTop = 0;
  renderDeskQuoteList();
}

function renderMatrixWatchGroupOptions() {
  const sel = document.getElementById("marketWatchGroupSelect");
  if (!sel) return;
  const current = state.marketFilter.startsWith("wgrp:") ? state.marketFilter : "";
  const opts = [`<option value="">自选分组…</option>`]
    .concat(state.watchlistGroups.map((g) => `<option value="wgrp:${esc(g.id)}" ${current === `wgrp:${g.id}` ? "selected" : ""}>${esc(g.name)} (${g.symbols.length})</option>`))
    .join("");
  if (sel._lastHtml !== opts) {
    sel.innerHTML = opts;
    sel._lastHtml = opts;
  }
}

function renderCurrentView() {
  const quotes = state.markets?.quotes || [];
  if (quotes.length) {
    renderTickerTape(document.getElementById("tickerTape"), quotes, state.prevPrices, {
      paused: state.tickerPaused,
      customSymbols: state.tickerCustomSymbols
    });
  }
  renderTopTelemetry({
    intel: state.intel,
    sources: state.sources,
    markets: state.markets,
    localConnected: marketStreamOnline,
    tzMode: state.tzMode
  });

  if (state.page === "overview") {
    renderDeskQuoteList();
    if (state.deskQuote) {
      renderDeskHeaderCurrent();
      if (deskChartReady && !isDailyOnlyFxQuote(state.deskQuote, state.deskSupportedIntervals)) {
        deskChart.updateLivePrice({ price: state.deskQuote.price, quote: state.deskQuote }, calibratedNowMs());
      }
    }
    if (state.chartMode > 1 && quotes.length) {
      const byId = new Map(quotes.map((q) => [q.id, q]));
      multiChart?.updateLiveQuotes(byId, calibratedNowMs());
    }
    renderDeskRight({
      intel: state.intel,
      markets: state.markets,
      deskNews: state.deskNews || state.news,
      rightTab: state.rightTab,
      tzMode: state.tzMode,
      localConnected: marketStreamOnline,
      readNewsIds: state.newsReadIds,
      showOriginal: state.newsShowOriginal
    });
  } else if (state.page === "markets") {
    renderMatrixWatchGroupOptions();
    renderMarketMatrix({
      quotes,
      pins: state.pins,
      watchlistGroups: state.watchlistGroups,
      filter: state.marketFilter,
      search: document.getElementById("marketSearch")?.value || "",
      sortKey: state.marketSortKey,
      sortDir: state.marketSortDir,
      hiddenCols: state.matrixHiddenCols,
      prevPrices: state.prevPrices
    });
  } else if (state.page === "news") {
    const evalRes = evaluateNewsSubscriptions(state.news?.items || [], state.newsSubscriptions, Array.from(state.newsReadIds));
    renderNewsWorkspace({
      news: state.news,
      selectedId: state.selectedNewsId,
      quotes,
      tzMode: state.tzMode,
      localConnected: marketStreamOnline,
      showOriginal: state.newsShowOriginal,
      importanceFilter: state.newsImportance,
      subscriptions: state.newsSubscriptions,
      readIds: state.newsReadIds,
      subMatchMap: evalRes.matchedById,
      unreadSubCount: evalRes.unreadCount,
      pendingNewCount: state.pendingNewCount,
      lastError: state.newsLastError
    });
  } else if (state.page === "scan") {
    if (state.cycleData) renderCycleScan(state.cycleData, { history: state.scanPrefs.history, tzMode: state.tzMode });
    if (state.valueData) renderValueScan(state.valueData);
  } else if (state.page === "signal") {
    if (state.signalData) {
      state.selectedSignalId = renderSignals(state.signalData, state.signalDir, state.selectedSignalId, {
        tzMode: state.tzMode,
        signalHistory: state.signalHistory
      });
    }
  } else if (state.page === "risk") {
    renderRiskWorkspace({
      alerts: state.alerts,
      alertHistory: state.alertHistory,
      alertTab: state.alertTab,
      alertNotifyPrefs: state.alertNotifyPrefs,
      localConnected: marketStreamOnline,
      pairs: state.pairs,
      sectors: state.intel?.sectors,
      quotes,
      pins: state.pins,
      tzMode: state.tzMode
    });
    drawPulseCanvas(document.getElementById("pulseCanvas"), quotes);
  } else if (state.page === "portfolio") {
    renderPortfolioWorkspace({
      portfolios: state.portfolios,
      snapshot: state.portfolioSnapshot,
      history: state.portfolioHistory,
      comparison: state.portfolioComparison,
      allSnapshots: state.allPortfolioSnapshots,
      intel: state.intel,
      pfTab: state.pfTab,
      compareMode: state.pfCompareMode,
      privacy: state.portfolioPrivacy,
      fullPrecision: state.portfolioFullPrecision,
      tzMode: state.tzMode
    });
  }
}

const scheduleRender = createRafScheduler(() => {
  if (document.hidden) return;
  renderCurrentView();
});

const scheduleNonMarketHeaderRender = createRafScheduler(() => {
  if (document.hidden) return;
  const quotes = state.markets?.quotes || [];
  if (quotes.length) {
    renderTickerTape(document.getElementById("tickerTape"), quotes, state.prevPrices, {
      paused: state.tickerPaused,
      customSymbols: state.tickerCustomSymbols
    });
  }
  renderTopTelemetry({
    intel: state.intel,
    sources: state.sources,
    markets: state.markets,
    localConnected: marketStreamOnline,
    tzMode: state.tzMode
  });
});

function updateMarketsData(next) {
  if (!next) return;
  if (state.markets?.quotes) {
    for (const q of state.markets.quotes) state.prevPrices.set(q.id, q.price);
  }
  state.markets = next;
  syncUniverseCount(next);

  const hadDeskFut = Boolean(state.deskQuote?.futuresSymbol);
  const selected = state.deskQuote?.futuresSymbol || state.deskQuote?.id || state.deskSymbol;
  const streamedQuote = findDeskMarketQuote(selected, next?.quotes);
  updateDeskQuote(streamedQuote);
  if (!hadDeskFut && state.deskQuote?.futuresSymbol) {
    syncMarketSubscriptions();
  }
  if (!streamedQuote && (document.hidden || state.page !== "overview")) refreshTabQuote();

  // B1.2: Refresh active portfolio snapshot on live quote ticks (throttled, preserves form & target ID)
  if (!document.hidden && state.page === "portfolio" && state.activePortfolioId) {
    const now = Date.now();
    if (now - state.lastPortfolioRefreshAt > 2500) {
      state.lastPortfolioRefreshAt = now;
      loadPortfolioSnapshot(state.activePortfolioId, { silent: true });
    }
  }

  if (document.hidden) return;
  if (MARKET_DRIVEN_PAGES.has(state.page)) {
    scheduleRender();
  } else {
    scheduleNonMarketHeaderRender();
  }
}

// ── Bootstrap & Unified Loaders ──
async function bootstrap(force = false) {
  if (PUBLIC_VIEW) {
    try {
      updateMarketsData(await apiGet("/api/markets"));
      renderCurrentView();
    } catch (err) {
      showToast("行情暂不可用", formatApiError(err));
    }
    return;
  }

  const qs = force ? "?force=1" : "";
  const pfQuery = state.activePortfolioId ? `?id=${encodeURIComponent(state.activePortfolioId)}` : "";
  const newsQ = document.getElementById("newsSearch")?.value || "";
  const newsPath = `/api/news?group=${encodeURIComponent(state.newsGroup)}&q=${encodeURIComponent(newsQ)}${force ? "&force=1" : ""}`;
  const prefsSeqAtStart = alertPrefsSeq;

  const [marketsRes, deskNewsRes, wsNewsRes, intelRes, sourcesRes, pinsRes, alertsRes, rqRes, pfRes] = await Promise.allSettled([
    apiGet(`/api/markets${qs}`),
    apiGet(`/api/news?limit=28${force ? "&force=1" : ""}`),
    apiGet(newsPath),
    apiGet("/api/intelligence"),
    apiGet("/api/sources"),
    apiGet("/api/persist/pins"),
    apiGet("/api/persist/alerts"),
    apiGet("/api/persist/reading-queue"),
    apiGet(`/api/portfolio-snapshot${pfQuery}`)
  ]);

  if (pinsRes.status === "fulfilled") {
    state.pins = pinsRes.value.pins || [];
    const maxPins = pinsRes.value.limits?.max ?? pinsRes.value.maxPins ?? pinsRes.value.limit;
    if (Number.isFinite(Number(maxPins))) {
      state.pinsLimit = Number(maxPins);
    }
    // Issue #3: Only seed from pins.json groups if user has NOT explicitly customized/cleared watchlistGroups in workspace
    if (!state.watchlistGroupsCustomized && state.watchlistGroups.length === 0 && Array.isArray(pinsRes.value.groups) && pinsRes.value.groups.length) {
      state.watchlistGroups = pinsRes.value.groups.map((g, i) => ({
        id: g.id || `wgrp-${i + 1}`,
        name: g.name || `分组 ${i + 1}`,
        color: g.color || "#F6C945",
        symbols: Array.isArray(g.symbols) ? [...g.symbols] : (Array.isArray(g.items) ? [...g.items] : [])
      }));
    }
  }
  if (alertsRes.status === "fulfilled") {
    state.alerts = alertsRes.value.alerts || [];
    // Issue #4: Reconcile server alert preferences (osNotifyEnabled / soundEnabled / desktopBannerEnabled) with UI checkboxes
    if (prefsSeqAtStart === alertPrefsSeq && alertsRes.value.preferences && typeof alertsRes.value.preferences === "object") {
      const serverPrefs = normalizeAlertNotifyPrefs(alertsRes.value.preferences);
      const serverPersisted = Boolean(alertsRes.value.preferencesPersisted);
      const workspaceHasCustomOff =
        state.alertNotifyPrefs.desktop === false ||
        state.alertNotifyPrefs.sound === false ||
        state.alertNotifyPrefs.toast === false;
      if (serverPersisted) {
        const changed =
          serverPrefs.desktop !== state.alertNotifyPrefs.desktop ||
          serverPrefs.sound !== state.alertNotifyPrefs.sound ||
          serverPrefs.toast !== state.alertNotifyPrefs.toast;
        state.alertNotifyPrefs = serverPrefs;
        if (changed) persistPatch({ ui: { alertNotifyPrefs: serverPrefs } });
      } else if (!state.alertPrefsUserTouched && workspaceHasCustomOff) {
        // One-time migration from legacy workspace-only alertNotifyPrefs into server LocalStore
        apiSend("/api/persist/alert-preferences", "PUT", toServerAlertPreferences(state.alertNotifyPrefs)).catch(() => {});
      } else if (!state.alertPrefsUserTouched) {
        state.alertNotifyPrefs = serverPrefs;
      }
    }
    syncChartAlertLines();
  }
  if (rqRes.status === "fulfilled") {
    state.readingQueue = rqRes.value.items || [];
    updateReadingQueueBadge();
  }
  if (pfRes.status === "fulfilled") {
    state.portfolios = pfRes.value.portfolios || [];
    const snapId = pfRes.value.snapshot?.portfolioId ?? null;
    if (!state.activePortfolioId || snapId === state.activePortfolioId) {
      const prevId = state.activePortfolioId;
      state.portfolioSnapshot = pfRes.value.snapshot;
      state.activePortfolioId = snapId ?? state.activePortfolioId;
      if (prevId && state.activePortfolioId && prevId !== state.activePortfolioId) {
        state.portfolioHistory = null;
      }
    }
    if (force && state.page === "portfolio") {
      if (state.pfTab === "analytics" && state.activePortfolioId) loadPortfolioHistory(state.activePortfolioId, { force: true });
      if (state.pfTab === "compare") loadPortfolioComparison();
    }
  }
  if (marketsRes.status === "fulfilled") updateMarketsData(marketsRes.value);
  if (deskNewsRes.status === "fulfilled") state.deskNews = deskNewsRes.value;
  if (wsNewsRes.status === "fulfilled") {
    state.news = wsNewsRes.value;
    state.newsLastError = "";
  }
  if (intelRes.status === "fulfilled") state.intel = intelRes.value;
  if (sourcesRes.status === "fulfilled") state.sources = sourcesRes.value.sources || [];
  renderCurrentView();
}

// B4.1: Unified news query used by group filter, keyword search, manual refresh, AND 60s timer!
async function loadNews(force = false, { background = false } = {}) {
  const q = document.getElementById("newsSearch")?.value.trim() || "";
  const req = newsGuard.next();
  const path = `/api/news?group=${encodeURIComponent(state.newsGroup)}&q=${encodeURIComponent(q)}${force && !PUBLIC_VIEW ? "&force=1" : ""}`;
  try {
    const data = await apiGet(path, { signal: req.signal });
    if (!req.isCurrent()) return;
    state.newsLastError = "";

    // If background refresh while reading in News workspace and brand-new items arrived, queue non-intrusively!
    if (background && state.page === "news" && state.news?.items?.length && state.selectedNewsId) {
      const oldIds = new Set(state.news.items.map((x) => x.id));
      const added = (data.items || []).filter((x) => !oldIds.has(x.id));
      if (added.length > 0) {
        state.pendingNews = data;
        state.pendingNewCount = added.length;
        renderCurrentView();
        return;
      }
    }

    state.news = data;
    state.pendingNews = null;
    state.pendingNewCount = 0;
    renderCurrentView();
  } catch (err) {
    if (isAbortError(err) || !req.isCurrent()) return;
    state.newsLastError = formatApiError(err);
    if (!background) showToast("加载快讯失败（保留已有缓存）", state.newsLastError);
    renderCurrentView();
  }
}

async function loadDeskNews(force = false) {
  const req = deskNewsGuard.next();
  try {
    const data = await apiGet(`/api/news?limit=28${force ? "&force=1" : ""}`, { signal: req.signal });
    if (!req.isCurrent()) return;
    state.deskNews = data;
    if (state.page === "overview" && !document.hidden) renderCurrentView();
  } catch {}
}

function cancelActiveCycleScan({ updateUi = true } = {}) {
  const prevJobId = state.activeScanJobId;
  state.activeScanJobId = null;
  scanGuard.abort();
  if (prevJobId) {
    apiSend(`/api/cycle-scan/jobs/${encodeURIComponent(prevJobId)}/cancel`, "POST", {}).catch(() => {});
  }
  state.scanRunning = false;
  if (updateUi) {
    const cancelBtn = document.getElementById("scanCancelBtn");
    const progWrap = document.getElementById("scanProgressWrap");
    const progBar = document.getElementById("scanProgressBar");
    const statusEl = document.getElementById("scanStatus");
    if (cancelBtn) cancelBtn.hidden = true;
    if (progWrap) progWrap.hidden = true;
    if (progBar) progBar.style.width = "0%";
    if (statusEl) statusEl.textContent = "已取消扫描";
  }
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      return reject(err);
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error("Aborted");
      err.name = "AbortError";
      reject(err);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// B3.3 / B7.6 / Issue #6: Race-free cancellable Cycle Scan with full-pool / loaded-pool scope integrity & async job progress
async function loadCycleAndValue() {
  if (state.activeScanJobId) {
    const oldJobId = state.activeScanJobId;
    state.activeScanJobId = null;
    apiSend(`/api/cycle-scan/jobs/${encodeURIComponent(oldJobId)}/cancel`, "POST", {}).catch(() => {});
  }
  const req = scanGuard.next();
  const statusEl = document.getElementById("scanStatus");
  const cancelBtn = document.getElementById("scanCancelBtn");
  const progWrap = document.getElementById("scanProgressWrap");
  const progBar = document.getElementById("scanProgressBar");
  state.scanRunning = true;
  if (statusEl) statusEl.textContent = "扫描中…";
  if (cancelBtn) cancelBtn.hidden = false;
  if (progWrap) progWrap.hidden = false;
  if (progBar) progBar.style.width = "6%";

  const scope = document.getElementById("scanScope")?.value || "fast";
  const scenario = document.getElementById("scanScenario")?.value || "baseline";
  const range = document.getElementById("scanRange")?.value || "1y";
  const interval = document.getElementById("scanInterval")?.value || "1d";
  const sort = document.getElementById("scanSort")?.value || "score";
  const minScore = Number(document.getElementById("scanMinScore")?.value || 0);
  const group = document.getElementById("scanGroup")?.value || "crypto";
  const rawCustomSymbols = document.getElementById("scanSymbols")?.value.trim() || "";

  // Issue #6: NEVER pass loaded quotes as `symbols` for scope=all/loaded/fast/pins/group;
  // only send explicit symbols when scope === "custom".
  const groupsArr = scope === "group" ? [group] : [];
  const symbolsArr = scope === "custom"
    ? rawCustomSymbols.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean)
    : [];

  state.scanPrefs = { ...state.scanPrefs, scope, scenario, range, interval, sort, minScore, group, symbols: rawCustomSymbols };
  persistPatch({ scanPrefs: state.scanPrefs });

  const valuePromise = state.valueData
    ? Promise.resolve(state.valueData)
    : apiGet("/api/value-scan", { signal: req.signal }).catch(() => null);

  let cycle = null;
  let jobId = null;
  try {
    try {
      const started = await apiSend(
        "/api/cycle-scan/jobs",
        "POST",
        {
          scenario,
          range,
          interval,
          sort,
          minScore,
          scope,
          groups: groupsArr,
          symbols: symbolsArr,
          recordHistory: true
        },
        { signal: req.signal }
      );
      if (!req.isCurrent()) {
        if (started?.jobId) apiSend(`/api/cycle-scan/jobs/${encodeURIComponent(started.jobId)}/cancel`, "POST", {}).catch(() => {});
        return;
      }
      jobId = started?.jobId || null;
      state.activeScanJobId = jobId;

      while (jobId && req.isCurrent()) {
        const job = await apiGet(`/api/cycle-scan/jobs/${encodeURIComponent(jobId)}`, { signal: req.signal });
        if (!req.isCurrent()) return;
        const p = job?.progress || {};
        if (p.total > 0) {
          const pct = Math.max(8, Math.min(100, Math.round((p.completed / p.total) * 100)));
          if (progBar) progBar.style.width = `${pct}%`;
          if (statusEl) {
            const skipStr = p.skipped > 0 ? ` · 跳过 ${p.skipped}` : "";
            statusEl.textContent = `扫描中 ${p.completed}/${p.total}${skipStr}…`;
          }
        }
        if (job?.status === "completed") {
          cycle = job.result;
          break;
        }
        if (job?.status === "cancelled") {
          if (statusEl) statusEl.textContent = "已取消扫描";
          return;
        }
        if (job?.status === "failed") {
          throw new Error(job.error || "扫描任务执行失败");
        }
        await sleepAbortable(180, req.signal);
      }
    } catch (jobErr) {
      if (isAbortError(jobErr) || !req.isCurrent()) throw jobErr;
      if (jobErr?.status === 404) {
        // Fallback for older server without /api/cycle-scan/jobs
        const query = `scenario=${encodeURIComponent(scenario)}&range=${encodeURIComponent(range)}&interval=${encodeURIComponent(interval)}&sort=${encodeURIComponent(sort)}&minScore=${encodeURIComponent(minScore)}&scope=${encodeURIComponent(scope)}&groups=${encodeURIComponent(groupsArr.join(","))}&symbols=${encodeURIComponent(symbolsArr.join(","))}`;
        cycle = await apiGet(`/api/cycle-scan?${query}`, { signal: req.signal });
      } else {
        throw jobErr;
      }
    }

    const val = await valuePromise;
    if (!req.isCurrent() || !cycle) return;
    if (progBar) progBar.style.width = "100%";

    state.cycleData = { ...cycle, scope: cycle.scope || cycle.scanMeta?.scope || scope };
    if (val) state.valueData = val;

    // Record run snapshot for run-over-run comparison (B7.6)
    const scoresBySymbol = {};
    for (const r of cycle.items || []) scoresBySymbol[r.symbol] = r.score;
    const histEntry = { at: new Date().toISOString(), scope, scenario, avgScore: cycle.summary?.avgScore ?? 0, count: cycle.count ?? 0, scoresBySymbol };
    state.scanPrefs.history = [histEntry, ...(state.scanPrefs.history || [])].slice(0, 6);
    persistPatch({ scanPrefs: { history: state.scanPrefs.history } });

    renderCycleScan(state.cycleData, { history: state.scanPrefs.history, tzMode: state.tzMode });
    if (state.valueData) renderValueScan(state.valueData);
  } catch (err) {
    if (isAbortError(err)) {
      if (jobId) apiSend(`/api/cycle-scan/jobs/${encodeURIComponent(jobId)}/cancel`, "POST", {}).catch(() => {});
      if (statusEl) statusEl.textContent = "已取消扫描";
      return;
    }
    if (!req.isCurrent()) return;
    if (statusEl) statusEl.textContent = "就绪（上次扫描失败）";
    showToast("周期扫描失败", formatApiError(err));
  } finally {
    if (state.activeScanJobId === jobId) state.activeScanJobId = null;
    if (req.isCurrent()) {
      state.scanRunning = false;
      if (cancelBtn) cancelBtn.hidden = true;
      if (progWrap) progWrap.hidden = true;
    }
  }
}

// B3.4 / Issue #5: Strictly read-only Signal loading & per-instrument historical evaluation loader
async function loadSignalHistory(instrumentId) {
  if (!instrumentId) {
    state.signalHistory = null;
    return;
  }
  const req = signalHistoryGuard.next();
  try {
    const res = await apiGet(`/api/trading-signals/history?instrumentId=${encodeURIComponent(instrumentId)}&limit=100`, { signal: req.signal });
    if (!req.isCurrent()) return;
    state.signalHistory = {
      ...res,
      instrumentId: res.instrumentId || instrumentId
    };
    if (state.page === "signal" && state.signalData) {
      state.selectedSignalId = renderSignals(state.signalData, state.signalDir, state.selectedSignalId, {
        tzMode: state.tzMode,
        signalHistory: state.signalHistory
      });
    }
  } catch (err) {
    if (isAbortError(err) || !req.isCurrent()) return;
  }
}

function ensureSelectedSignalHistory() {
  const signals = state.signalData?.signals || [];
  const filtered = state.signalDir === "all" ? signals : signals.filter((s) => s.direction === state.signalDir);
  const sel = filtered.find((s) => s.id === state.selectedSignalId) || filtered[0] || null;
  if (!sel?.instrumentId) {
    state.signalHistory = null;
    return;
  }
  if (state.signalHistory?.instrumentId !== sel.instrumentId) {
    loadSignalHistory(sel.instrumentId);
  }
}

const loadSignals = safeAsync(async (force = false) => {
  state.signalData = await apiGet(`/api/trading-signals${force ? "?force=1" : ""}`);
  if (!state.selectedSignalId && state.signalData.signals?.[0]) {
    state.selectedSignalId = state.signalData.signals[0].id;
  }
  state.selectedSignalId = renderSignals(state.signalData, state.signalDir, state.selectedSignalId, {
    tzMode: state.tzMode,
    signalHistory: state.signalHistory
  });
  // Refresh history for the selected signal (read-only GET, never writes journal)
  const signals = state.signalData?.signals || [];
  const filtered = state.signalDir === "all" ? signals : signals.filter((s) => s.direction === state.signalDir);
  const sel = filtered.find((s) => s.id === state.selectedSignalId) || filtered[0] || null;
  if (sel?.instrumentId) {
    await loadSignalHistory(sel.instrumentId);
  } else {
    state.signalHistory = null;
  }
}, "加载交易信号失败");

const loadPairs = safeAsync(async () => {
  const res = await apiGet("/api/pairs/ratios");
  state.pairs = res.pairs || [];
  renderCurrentView();
}, "加载跨资产比值失败");

// B1.2 / B1.3 / Issue #2: Race-free Portfolio Snapshot, History & Comparison loaders
async function loadPortfolioHistory(id = state.activePortfolioId, { force = false } = {}) {
  if (!id) return;
  if (!force && state.portfolioHistory?.portfolioId === id) return;
  const req = portfolioHistoryGuard.next();
  try {
    const res = await apiGet(`/api/portfolios/${encodeURIComponent(id)}/history`, { signal: req.signal });
    if (!req.isCurrent() || state.activePortfolioId !== id) return;
    state.portfolioHistory = { ...res, portfolioId: id };
    if (state.page === "portfolio") renderCurrentView();
  } catch (err) {
    if (isAbortError(err) || !req.isCurrent()) return;
  }
}

async function loadPortfolioComparison() {
  if (!state.portfolios.length) return;
  const req = portfolioCompareGuard.next();
  const metric = state.pfCompareMode === "amount" ? "pnl" : "return";
  const ids = state.portfolios.map((p) => p.id).join(",");
  try {
    const [cmpRes, ...snapResults] = await Promise.allSettled([
      apiGet(`/api/portfolios/compare?ids=${encodeURIComponent(ids)}&metric=${encodeURIComponent(metric)}`, { signal: req.signal }),
      ...state.portfolios.map((p) => apiGet(`/api/portfolio-snapshot?id=${encodeURIComponent(p.id)}`, { signal: req.signal }))
    ]);
    if (!req.isCurrent()) return;
    if (cmpRes.status === "fulfilled" && cmpRes.value) {
      state.portfolioComparison = cmpRes.value;
    }
    state.allPortfolioSnapshots = snapResults
      .filter((r) => r.status === "fulfilled" && r.value?.snapshot)
      .map((r) => r.value.snapshot);
    if (state.page === "portfolio") renderCurrentView();
  } catch (err) {
    if (isAbortError(err) || !req.isCurrent()) return;
  }
}

function invalidatePortfolioAnalytics(targetId) {
  if (state.portfolioHistory?.portfolioId === targetId) state.portfolioHistory = null;
  state.portfolioComparison = null;
  if (state.page === "portfolio" && state.activePortfolioId === targetId) {
    if (state.pfTab === "analytics") loadPortfolioHistory(targetId, { force: true });
    else if (state.pfTab === "compare") loadPortfolioComparison();
  }
}

async function loadPortfolioSnapshot(id = state.activePortfolioId, { silent = false } = {}) {
  const prevId = state.activePortfolioId;
  const req = portfolioGuard.next();
  if (id) state.activePortfolioId = id;
  try {
    const res = await apiGet(`/api/portfolio-snapshot${id ? `?id=${encodeURIComponent(id)}` : ""}`, { signal: req.signal });
    if (!req.isCurrent()) return;
    state.portfolios = res.portfolios || [];
    state.portfolioSnapshot = res.snapshot;
    const nextId = res.snapshot?.portfolioId ?? id ?? null;
    state.activePortfolioId = nextId;
    state.lastPortfolioRefreshAt = Date.now();
    const switched = prevId !== nextId;
    if (switched) {
      state.portfolioHistory = null;
      state.portfolioComparison = null;
    }
    if (state.page === "portfolio") {
      renderPortfolioWorkspace({
        portfolios: state.portfolios,
        snapshot: state.portfolioSnapshot,
        history: state.portfolioHistory,
        comparison: state.portfolioComparison,
        allSnapshots: state.allPortfolioSnapshots,
        intel: state.intel,
        pfTab: state.pfTab,
        compareMode: state.pfCompareMode,
        privacy: state.portfolioPrivacy,
        fullPrecision: state.portfolioFullPrecision,
        tzMode: state.tzMode
      });
      if ((!silent || switched) && state.pfTab === "analytics" && nextId) {
        loadPortfolioHistory(nextId, { force: switched });
      } else if ((!silent || switched) && state.pfTab === "compare") {
        loadPortfolioComparison();
      }
    }
  } catch (err) {
    if (isAbortError(err) || !req.isCurrent()) return;
    if (!silent) showToast("加载组合数据失败", formatApiError(err));
  }
}

// ── Layered Drawers & Popovers (Esc closes ONLY topmost layer!) ──
const drawerLayers = new Map();

function registerOverlayLayer(key, closeFn) {
  unregisterOverlayLayer(key);
  const layer = { close: closeFn };
  drawerLayers.set(key, layer);
  pushLayer(layer);
}

function unregisterOverlayLayer(key) {
  const existing = drawerLayers.get(key);
  if (existing) {
    removeLayer(existing);
    drawerLayers.delete(key);
  }
}

function closePopover(popId, restoreFocus = false) {
  const pop = document.getElementById(popId);
  if (!pop || pop.hidden) return;
  pop.hidden = true;
  const trigger = document.querySelector(`[aria-controls="${popId}"]`);
  trigger?.setAttribute("aria-expanded", "false");
  unregisterOverlayLayer(popId);
  if (restoreFocus) trigger?.focus();
}

function togglePopover(popId, triggerBtn) {
  const pop = document.getElementById(popId);
  if (!pop) return;
  if (!pop.hidden) return closePopover(popId, true);
  pop.hidden = false;
  triggerBtn.setAttribute("aria-expanded", "true");
  registerOverlayLayer(popId, () => closePopover(popId, true));
  if (popId === "layoutPopover") pop.querySelector(".preset-btn.active")?.focus();
}

async function openDetail(symbolOrId) {
  const req = detailGuard.next();
  const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  state.detailSymbol = symbolOrId;
  document.getElementById("detailBackdrop").hidden = false;
  document.getElementById("detailDrawer").hidden = false;
  document.getElementById("researchBody").textContent = "本地量化引擎生成研判中…";
  registerOverlayLayer("detailDrawer", () => {
    closeDetail();
    if (trigger && document.contains(trigger)) trigger.focus();
  });
  try {
    const [hist, report] = await Promise.all([
      apiGet(`/api/history?symbol=${encodeURIComponent(symbolOrId)}&interval=1d&limit=365`, { signal: req.signal }),
      apiGet(`/api/research?symbol=${encodeURIComponent(symbolOrId)}`, { signal: req.signal })
    ]);
    if (!req.isCurrent()) return;
    renderDetailContent(hist, state.pins, { tzMode: state.tzMode });
    renderResearchReport(report, state.tzMode);
  } catch (err) {
    if (isAbortError(err) || !req.isCurrent()) return;
    document.getElementById("researchBody").textContent = `研判加载失败：${formatApiError(err)}`;
    showToast("加载研判失败", formatApiError(err));
  }
}

function closeDetail() {
  detailGuard.abort();
  document.getElementById("detailBackdrop").hidden = true;
  document.getElementById("detailDrawer").hidden = true;
  unregisterOverlayLayer("detailDrawer");
}

function updateReadingQueueBadge() {
  const b = document.getElementById("rqBadge");
  if (b) {
    b.textContent = String(state.readingQueue.length);
    b.hidden = state.readingQueue.length === 0;
  }
  const listEl = document.getElementById("rqList");
  if (listEl) {
    listEl.innerHTML = state.readingQueue.length
      ? state.readingQueue.map((item) => `<div class="src-row ok">
          <a href="${esc(safeHref(item.link))}" target="_blank" rel="noopener noreferrer" style="color:var(--text);text-decoration:none;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(item.title)}</a>
          <button type="button" class="btn-icon" data-rm-rq="${esc(item.id)}" aria-label="移出阅读队列">${iconHtml("close")}</button>
        </div>`).join("")
      : `<div class="empty-msg">阅读队列为空</div>`;
  }
}

const toggleReadingQueueItem = safeAsync(async (newsId) => {
  const item = state.news?.items?.find((i) => i.id === newsId) || state.deskNews?.items?.find((i) => i.id === newsId);
  if (!item) return;
  const exists = state.readingQueue.some((x) => x.id === newsId);
  const next = exists
    ? state.readingQueue.filter((x) => x.id !== newsId)
    : [{ id: item.id, title: item.title, link: item.link, sourceName: item.sourceName, publishedAt: item.publishedAt }, ...state.readingQueue];
  const res = await apiSend("/api/persist/reading-queue", "PUT", { items: next });
  state.readingQueue = res.items || [];
  updateReadingQueueBadge();
  showToast(exists ? "已移出阅读队列" : "已加入阅读队列", item.title.slice(0, 38));
}, "更新阅读队列失败");

// ── Watchlist (Pins) & Watchlist Groups (B4.3 / B7.3) ──
function mergeQuotesIntoMarkets(incomingList) {
  if (!Array.isArray(incomingList) || incomingList.length === 0) return;
  if (!state.markets) state.markets = { quotes: [] };
  const byId = new Map((state.markets.quotes || []).map((q) => [q.id, q]));
  for (const q of incomingList) {
    if (q && q.id) byId.set(q.id, q);
  }
  state.markets = { ...state.markets, quotes: Array.from(byId.values()) };
}

function syncDetailPinButton() {
  if (!state.detailSymbol) return;
  const q = findDeskMarketQuote(state.detailSymbol);
  const pinId = q?.id || state.detailSymbol;
  const btn = document.getElementById("detailPinBtn");
  if (btn) btn.textContent = state.pins.includes(pinId) ? "★ 已关注" : "☆ 关注";
}

function refreshPinDependentViews() {
  if (state.deskQuote) renderDeskHeaderCurrent();
  syncDetailPinButton();
  renderCurrentView();
  if (!document.getElementById("cmdPalette")?.hidden) renderPaletteResults();
  if (!document.getElementById("pinAddDropdown")?.hidden) renderPinAddDropdown();
}

const togglePinById = safeAsync(async (rawId, action = null) => {
  if (!rawId) return;
  const prevLen = state.pins.length;
  const wasPinned = state.pins.includes(rawId);

  // Client-side capacity guard when adding over pinsLimit
  if ((action === "add" || (!action && !wasPinned)) && prevLen >= state.pinsLimit) {
    showToast("自选数量已达上限", `当前最多支持 ${state.pinsLimit} 个自选标的，请先移出部分标的后再添加。`);
    return;
  }

  const payload = action ? { id: rawId, action } : { id: rawId };
  const res = await apiSend("/api/persist/pins", "POST", payload);
  if (Number.isFinite(Number(res.maxPins || res.limit))) {
    state.pinsLimit = Number(res.maxPins || res.limit);
  }
  if (res.limitReached || res.rejected) {
    showToast("无法加入自选", res.error || `已达自选上限（${state.pinsLimit} 个），未替换原有标的`);
    return;
  }

  state.pins = res.pins || [];
  if (res.quote) mergeQuotesIntoMarkets([res.quote]);

  // If currently viewing a custom watchlist group and adding, also add to that group
  if (res.pinned && state.deskCat === "pins" && state.deskWatchGroupId !== "all-pins") {
    await saveWatchlistGroups(moveSymbolToWatchlistGroup(state.watchlistGroups, res.id || rawId, state.deskWatchGroupId));
  }
  refreshPinDependentViews();
  const label = res.quote?.symbol || rawId;
  showToast(res.pinned ? `已加入自选: ${label}` : `已移出自选: ${label}`);
}, "更新自选失败");

const savePinOrder = safeAsync(async (nextPins) => {
  state.pins = [...nextPins];
  refreshPinDependentViews();
  const res = await apiSend("/api/persist/pins", "PUT", { pins: nextPins });
  state.pins = res.pins || [];
  if (res.quotes) mergeQuotesIntoMarkets(res.quotes);
  refreshPinDependentViews();
}, "保存自选顺序失败");

function movePinOrder(id, delta) {
  if (document.getElementById("deskFilterInput")?.value.trim()) {
    showToast("提示", "存在过滤条件时暂不调整全量自选顺序，请先清空过滤词");
    return;
  }
  const idx = state.pins.indexOf(id);
  const nextIdx = idx + delta;
  if (idx < 0 || nextIdx < 0 || nextIdx >= state.pins.length) return;
  const next = [...state.pins];
  const [item] = next.splice(idx, 1);
  next.splice(nextIdx, 0, item);
  savePinOrder(next);
}

function reorderPinIds(fromId, toId) {
  if (!fromId || !toId || fromId === toId) return;
  if (document.getElementById("deskFilterInput")?.value.trim()) return;
  const fromIdx = state.pins.indexOf(fromId);
  const toIdx = state.pins.indexOf(toId);
  if (fromIdx < 0 || toIdx < 0) return;
  const next = [...state.pins];
  const [item] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, item);
  savePinOrder(next);
}

async function confirmResetPins() {
  await openConfirmModal({
    title: "恢复默认推荐自选",
    message: "将把「全部自选」重置为系统默认推荐列表，现有自选顺序将被替换（已创建的自选分组不受影响）。",
    confirmText: "确认恢复",
    onConfirm: async () => {
      const prev = [...state.pins];
      const res = await apiSend("/api/persist/pins", "POST", { action: "reset" });
      state.pins = res.pins || [];
      if (res.quotes) mergeQuotesIntoMarkets(res.quotes);
      refreshPinDependentViews();
      showToast("已恢复默认自选", "", {
        actionLabel: "撤销",
        onAction: () => savePinOrder(prev)
      });
    }
  });
}

async function confirmClearPins() {
  if (!state.pins.length) return;
  await openConfirmModal({
    title: "清空全部自选",
    message: `确定清空当前 ${state.pins.length} 个自选标的吗？清空后可通过提示条一键撤销。`,
    danger: true,
    confirmText: "确认清空",
    onConfirm: async () => {
      lastKnownPinsBeforeClear = [...state.pins];
      const res = await apiSend("/api/persist/pins", "PUT", { pins: [] });
      state.pins = res.pins || [];
      refreshPinDependentViews();
      showToast("已清空自选列表", "误操作可立即撤销", {
        actionLabel: "撤销清空",
        durationMs: 8000,
        onAction: () => {
          if (lastKnownPinsBeforeClear) savePinOrder(lastKnownPinsBeforeClear);
        }
      });
    }
  });
}

// Watchlist Groups Dual Persistence (Workspace C6 + LocalStore pins.json groups — preserves pins order!)
async function saveWatchlistGroups(nextGroups) {
  state.watchlistGroups = Array.isArray(nextGroups) ? nextGroups : [];
  state.watchlistGroupsCustomized = true;
  await persistPatch({ watchlistGroups: state.watchlistGroups });
  if (!PUBLIC_VIEW) {
    await apiSend("/api/persist/watchlist-groups", "PUT", { groups: state.watchlistGroups }).catch(() => {});
  }
  return state.watchlistGroups;
}

// Watchlist Groups Management Modal (B7.3)
async function openWatchlistGroupManager() {
  const name = await openPromptModal({
    title: "新建自选分组",
    subtitle: "可按资产主题（如 加密 / 美股科技 / 贵金属 / 能源 / 重点观察 / 持仓）整理自选标的",
    label: "分组名称",
    placeholder: "例如：重点观察",
    maxLength: 24,
    confirmText: "创建分组",
    onSubmit: async (trimmed) => {
      const colors = ["#F6C945", "#23C99A", "#5DA9E9", "#F08C4B", "#B08CC0", "#F05B70"];
      const color = colors[state.watchlistGroups.length % colors.length];
      const { id, groups } = createWatchlistGroup(state.watchlistGroups, { name: trimmed, color, symbols: [] });
      state.deskWatchGroupId = id;
      await saveWatchlistGroups(groups);
      renderDeskQuoteList();
      renderMatrixWatchGroupOptions();
      showToast("已创建自选分组", trimmed);
      return id;
    }
  });
  return name;
}

async function openRenameWatchlistGroup(groupId) {
  const grp = state.watchlistGroups.find((g) => g.id === groupId);
  if (!grp) return;
  await openPromptModal({
    title: `重命名分组「${grp.name}」`,
    subtitle: "重命名不影响该分组内的标的和「全部自选」顺序",
    label: "新的分组名称",
    defaultValue: grp.name,
    maxLength: 24,
    confirmText: "保存名称",
    onSubmit: async (trimmed) => {
      await saveWatchlistGroups(renameWatchlistGroup(state.watchlistGroups, groupId, trimmed));
      renderDeskQuoteList();
      renderMatrixWatchGroupOptions();
      showToast("已重命名自选分组", `${grp.name} → ${trimmed}`);
    }
  });
}

async function openAssignSymbolToGroup(symbolId) {
  if (!state.watchlistGroups.length) {
    // Seed helpful default templates or let user create one
    const created = await openConfirmModal({
      title: "尚无自选分组",
      message: "是否一键初始化推荐分组（加密、美股科技、贵金属、能源、重点观察、持仓）？",
      confirmText: "初始化推荐分组",
      onConfirm: async () => {
        await saveWatchlistGroups(WATCHLIST_GROUP_TEMPLATES.map((g) => ({ ...g, symbols: [...g.symbols] })));
        renderDeskQuoteList();
        renderMatrixWatchGroupOptions();
      }
    });
    if (!created) return;
  }
  const targetName = await openPromptModal({
    title: `将 ${symbolId.toUpperCase()} 移入分组`,
    subtitle: `已有分组：${state.watchlistGroups.map((g) => g.name).join(" / ")}（输入已有名称归入，或输入新名称创建）`,
    label: "目标分组名称",
    defaultValue: state.watchlistGroups[0]?.name || "",
    maxLength: 24,
    confirmText: "确认归入",
    onSubmit: async (trimmed) => {
      let grp = state.watchlistGroups.find((g) => g.name === trimmed);
      let nextGroups;
      if (!grp) {
        const res = createWatchlistGroup(state.watchlistGroups, { name: trimmed, symbols: [symbolId] });
        nextGroups = res.groups;
      } else {
        nextGroups = moveSymbolToWatchlistGroup(state.watchlistGroups, symbolId, grp.id);
      }
      await saveWatchlistGroups(nextGroups);
      renderDeskQuoteList();
      renderMatrixWatchGroupOptions();
      showToast("已更新分组", `${symbolId.toUpperCase()} → ${trimmed}`);
    }
  });
  return targetName;
}

async function confirmDeleteWatchlistGroup(groupId) {
  const grp = state.watchlistGroups.find((g) => g.id === groupId);
  if (!grp) return;
  await openConfirmModal({
    title: `删除分组「${grp.name}」`,
    message: `该分组包含 ${grp.symbols.length} 个标的。删除分组不会强制移除「全部自选」中的标的，您也可以取消勾选同步移出。`,
    checkboxLabel: "保留该分组中的标的在「全部自选」内（推荐）",
    checkboxChecked: true,
    danger: true,
    confirmText: "删除分组",
    onConfirm: async ({ checked }) => {
      const { removed, groups } = deleteWatchlistGroup(state.watchlistGroups, groupId);
      if (state.deskWatchGroupId === groupId) state.deskWatchGroupId = "all-pins";
      await saveWatchlistGroups(groups);
      if (!checked && removed?.symbols?.length) {
        const rmSet = new Set(removed.symbols);
        const remaining = state.pins.filter((p) => !rmSet.has(p));
        await savePinOrder(remaining);
      }
      renderDeskQuoteList();
      renderMatrixWatchGroupOptions();
      showToast("已删除分组", grp.name);
    }
  });
}

// ── ⌘K / Ctrl+K Global Contract Palette (Race-Free Enter & IME Guard — B4.2) ──
function renderPaletteResults() {
  const pinSet = new Set(state.pins || []);
  const el = document.getElementById("paletteResults");
  if (!el) return;
  el.innerHTML = state.paletteItems.length
    ? state.paletteItems.map((item, i) => {
        const pinned = pinSet.has(item.id);
        return `<div class="palette-item ${i === state.paletteIdx ? "selected" : ""}" data-pal-idx="${i}">
          <div><strong class="tone-amber mono">${esc(item.futuresSymbol || item.symbol)}</strong> <span>${esc(item.label)}</span> <span class="tag">${esc((item.group || "").toUpperCase())}</span></div>
          <div class="palette-item-right mono">
            <span>${fmtPrice(item.price, item)}</span>
            <span class="${(item.changePercent || 0) > 0 ? "up" : (item.changePercent || 0) < 0 ? "down" : "neutral"}">${fmtPct(item.changePercent)}</span>
            <button type="button" class="pal-pin-btn ${pinned ? "active" : ""}" data-toggle-pin="${esc(item.id)}" title="${pinned ? "移出自选" : "加入自选"}">${pinned ? "★" : "☆"}</button>
          </div>
        </div>`;
      }).join("")
    : `<div class="empty-msg">未找到匹配合约</div>`;
}

function renderPinAddDropdown() {
  const drop = document.getElementById("pinAddDropdown");
  if (!drop || drop.hidden) return;
  const pinSet = new Set(state.pins || []);
  drop.innerHTML = state.pinSearchItems.length
    ? state.pinSearchItems.map((item) => {
        const pinned = pinSet.has(item.id);
        return `<div class="pin-add-item" data-pin-add-row="${esc(item.id)}">
          <div class="pin-add-info">
            <strong class="mono">${esc(item.symbol)}</strong>
            <span class="muted">${esc(item.label)}</span>
          </div>
          <div class="pin-add-right">
            <span class="mono ${(item.changePercent || 0) > 0 ? "up" : (item.changePercent || 0) < 0 ? "down" : "neutral"}">${fmtPrice(item.price, item)}</span>
            <button type="button" class="pin-add-toggle ${pinned ? "added" : ""}" data-toggle-pin="${esc(item.id)}">${pinned ? "✓ 已选" : "+ 自选"}</button>
          </div>
        </div>`;
      }).join("")
    : `<div class="empty-msg">未找到匹配标的</div>`;
}

function closePinAddDropdown() {
  const drop = document.getElementById("pinAddDropdown");
  if (drop) drop.hidden = true;
}

async function searchPalette(q) {
  const cleanQ = String(q || "").trim();
  const req = paletteGuard.next();
  try {
    const res = await apiGet(`/api/instruments/search?q=${encodeURIComponent(cleanQ)}&limit=28`, { signal: req.signal });
    if (!req.isCurrent()) return false;
    syncUniverseCount(res);
    state.paletteItems = res.items || [];
    state.paletteIdx = 0;
    state.paletteQueryRendered = cleanQ;
    renderPaletteResults();
    return true;
  } catch (err) {
    if (!isAbortError(err) && req.isCurrent()) showToast("搜索合约失败", formatApiError(err));
    return false;
  }
}

const searchPinAdd = safeAsync(async (q) => {
  const req = pinSearchGuard.next();
  const res = await apiGet(`/api/instruments/search?q=${encodeURIComponent(q)}&limit=20`, { signal: req.signal });
  if (!req.isCurrent()) return;
  syncUniverseCount(res);
  state.pinSearchItems = res.items || [];
  const drop = document.getElementById("pinAddDropdown");
  if (drop) {
    drop.hidden = false;
    renderPinAddDropdown();
  }
}, "搜索自选标的失败");

async function openPalette() {
  const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  document.getElementById("paletteBackdrop").hidden = false;
  document.getElementById("cmdPalette").hidden = false;
  const input = document.getElementById("paletteInput");
  input.value = "";
  input.focus();
  registerOverlayLayer("cmdPalette", () => {
    closePalette();
    if (trigger && document.contains(trigger)) trigger.focus();
  });
  await searchPalette("");
}

function closePalette() {
  paletteGuard.abort();
  document.getElementById("paletteBackdrop").hidden = true;
  document.getElementById("cmdPalette").hidden = true;
  unregisterOverlayLayer("cmdPalette");
}

function searchPaletteRenderSelection() {
  document.querySelectorAll("#paletteResults .palette-item").forEach((el, i) => {
    el.classList.toggle("selected", i === state.paletteIdx);
  });
}

// ── YX> Command Parser ──
async function executeCommand(raw) {
  const cmd = String(raw || "").trim();
  if (!cmd) return;
  const lower = cmd.toLowerCase();

  if (lower === "刷新" || lower === "refresh") {
    await bootstrap(true);
    if (!PUBLIC_VIEW) showToast("全市场已强制同步");
    return;
  }
  if (["驾驶舱", "总览", "overview"].includes(lower)) return setPage("overview");
  if (["行情", "矩阵", "markets"].includes(lower)) return setPage("markets");
  if (["新闻", "快讯", "news"].includes(lower)) return setPage("news");
  if (PUBLIC_VIEW) return selectDeskInstrument(cmd.replace(/^(打开|open)\s+/i, "").trim());
  if (["周期", "价值", "scan"].includes(lower)) return setPage("scan");
  if (["信号", "signal"].includes(lower)) return setPage("signal");
  if (["风险", "预警", "risk"].includes(lower)) return setPage("risk");
  if (["组合", "portfolio"].includes(lower)) return setPage("portfolio");

  if (cmd.startsWith("预警 ") || cmd.startsWith("alert ")) {
    const expr = cmd.replace(/^(预警|alert)\s+/i, "").trim();
    try {
      const res = await apiSend("/api/persist/alerts", "POST", { expr });
      state.alerts = res.alerts || [];
      syncChartAlertLines();
      setPage("risk");
      showToast("已添加预警", expr);
    } catch (err) { showToast("预警错误", formatApiError(err)); }
    return;
  }

  if (cmd.startsWith("搜索 ") || cmd.startsWith("search ")) {
    const q = cmd.replace(/^(搜索|search)\s+/i, "").trim();
    document.getElementById("newsSearch").value = q;
    setPage("news");
    await loadNews(false);
    return;
  }

  if (cmd.startsWith("分析 ") || cmd.startsWith("analyze ")) {
    const sym = cmd.replace(/^(分析|analyze)\s+/i, "").trim();
    await selectDeskInstrument(sym);
    await openDetail(sym);
    return;
  }

  const sym = cmd.replace(/^(打开|open)\s+/i, "").trim();
  await selectDeskInstrument(sym);
}

// ── Theme Switcher (Main + Settings + Chart + MultiChart) ──
function changeTheme(theme) {
  const next = THEMES.includes(theme) ? theme : "black-yellow";
  document.documentElement.dataset.theme = next;
  const sel = document.getElementById("themeSelect");
  if (sel) sel.value = next;
  window.yxdkpDesktop?.setTheme(next).catch(() => {});
  try { localStorage.setItem("yxdkp_theme", next); } catch {}
  deskChart?.applyTheme();
  multiChart?.applyTheme();
  resetDeskRightCache();
  renderCurrentView();
}

// ── Focus Mode (Fullscreen Chart preserving prior layout — B6.3) ──
function toggleFocusMode(forceOff = false) {
  const pane = document.getElementById("deskChartPane");
  const btn = document.getElementById("deskFullscreenBtn");
  if (!pane) return;
  const isCurrentlyFs = pane.classList.contains("fullscreen");
  const nextFs = forceOff ? false : !isCurrentlyFs;
  if (nextFs === isCurrentlyFs) return;

  if (nextFs) {
    state.preFocusLayout = {
      leftWidth: state.leftWidth,
      rightWidth: state.rightWidth,
      leftCollapsed: state.leftCollapsed,
      rightCollapsed: state.rightCollapsed,
      chartRatio: state.chartRatio
    };
    pane.classList.add("fullscreen");
    if (btn) {
      btn.classList.add("active");
      btn.setAttribute("aria-pressed", "true");
      btn.innerHTML = iconHtml("compress");
    }
    registerOverlayLayer("focusChart", () => toggleFocusMode(true));
  } else {
    pane.classList.remove("fullscreen");
    if (btn) {
      btn.classList.remove("active");
      btn.setAttribute("aria-pressed", "false");
      btn.innerHTML = iconHtml("expand");
    }
    unregisterOverlayLayer("focusChart");
    if (state.preFocusLayout) {
      Object.assign(state, state.preFocusLayout);
      state.preFocusLayout = null;
      applyCockpitLayout({ save: false });
    }
  }
  setTimeout(() => { deskChart?.resize(); multiChart?.resize(); }, 40);
}

// ── Portfolio C3 Preview & Import Flow (B1.3 / B1.4) ──
async function handlePortfolioImportFile(file) {
  if (!file || !state.activePortfolioId) return;
  const targetPortfolioId = state.activePortfolioId;
  const pfObj = state.portfolios.find((p) => p.id === targetPortfolioId);
  const portfolioName = pfObj?.name || targetPortfolioId;
  const fileKey = `${file.name}:${file.size}:${file.lastModified}`;

  let text = "";
  let format = "json";
  let payload = null;
  try {
    text = await file.text();
    const isCsv = file.name.toLowerCase().endsWith(".csv") || (!text.trim().startsWith("{") && !text.trim().startsWith("["));
    format = isCsv ? "csv" : "json";
    payload = isCsv ? { format: "csv", csv: text } : { format: "json", data: JSON.parse(text) };
  } catch (err) {
    showToast("文件解析失败", formatApiError(err));
    return;
  }

  let previewSupported = true;
  let previewData = null;
  let previewError = "";
  try {
    previewData = await apiSend(`/api/portfolios/${encodeURIComponent(targetPortfolioId)}/import/preview`, "POST", payload);
  } catch (err) {
    if (err?.status === 404) {
      // Strictly follow C3 contract: NEVER auto-call write endpoint when preview returns 404!
      previewSupported = false;
      previewError = "当前本地服务返回 404，暂不支持导入预览接口；为保障数据安全，未执行自动写入。";
    } else {
      showToast("导入预览失败", formatApiError(err));
      return;
    }
  }

  await openImportPreviewModal({
    portfolioId: targetPortfolioId,
    portfolioName,
    fileName: file.name,
    format,
    previewSupported,
    previewError,
    previewData,
    isStillValid: () => state.activePortfolioId === targetPortfolioId && Boolean(fileKey),
    onConfirmImport: async ({ mode, duplicatePolicy }) => {
      const writePayload = {
        ...payload,
        mode,
        duplicatePolicy,
        duplicateAction: duplicatePolicy === "keep" ? "keep" : "skip"
      };
      const res = await apiSend(`/api/portfolios/${encodeURIComponent(targetPortfolioId)}/import`, "POST", writePayload);
      if (state.activePortfolioId === targetPortfolioId) {
        state.portfolioSnapshot = res.snapshot;
        invalidatePortfolioAnalytics(targetPortfolioId);
        renderCurrentView();
      }
      showToast("导入成功", `已导入 ${res.imported ?? 0} 条流水`);
      return res;
    }
  });
}

// ── Portfolio Export with Privacy Mode Warning (B7.5) ──
async function triggerPortfolioExport(format) {
  if (!state.activePortfolioId) return;
  const url = `/api/portfolios/${encodeURIComponent(state.activePortfolioId)}/export?format=${format}`;
  if (state.portfolioPrivacy) {
    const ok = await openConfirmModal({
      title: "隐私模式导出提示",
      message: "您当前开启了「金额隐私模式」，但导出的文件将包含完整的原始持仓数量、价格与金额数据，不会做脱敏遮蔽。确认继续导出吗？",
      confirmText: `确认导出 ${format.toUpperCase()}`
    });
    if (!ok) return;
  }
  window.location.href = url;
}

// ── Alert Backtest Display (B3.1) ──
function formatBacktestBanner(res) {
  const sym = res?.instrument?.symbol || "";
  const bt = res?.backtest;
  if (!bt) {
    return `[${sym}] 历史样本不足，无法生成有效回测统计。`;
  }
  const rangeStr = bt.startDate && bt.endDate ? `区间 ${bt.startDate} ~ ${bt.endDate}` : `共 ${bt.observations ?? 0} 根日线`;
  const cmpStr = bt.comparisons != null ? `有效比较 ${bt.comparisons} 次` : `观测 ${bt.observations ?? 0} 次`;
  const gran = bt.granularity || "日线近似（无法精确还原盘中路径或滚动 24H）";
  return `[${sym}] ${bt.summary || `触发 ${bt.hits ?? 0} 次`} · ${rangeStr} · ${cmpStr} · 粒度：${gran}`;
}

// ── Event Binding ──
function bindEvents() {
  const debouncedPaletteSearch = debounce((val) => searchPalette(val), 110);

  document.addEventListener("click", async (ev) => {
    if (!ev.target.closest(".pins-add-wrap")) closePinAddDropdown();

    // Keep one header popover open and dismiss it on outside clicks.
    for (const pop of document.querySelectorAll(".hdr-popover:not([hidden])")) {
      if (!pop.contains(ev.target) && !ev.target.closest(`[aria-controls="${pop.id}"]`)) closePopover(pop.id);
    }
    // Popover close buttons
    const closePopBtn = ev.target.closest("[data-close-pop]");
    if (closePopBtn) {
      closePopover(closePopBtn.dataset.closePop, true);
      return;
    }
    const proxyClick = ev.target.closest("[data-proxy-click]");
    if (proxyClick) {
      closePopover("hdrMorePopover", true);
      document.getElementById(proxyClick.dataset.proxyClick)?.click();
      return;
    }

    // Watchlist Group pills & management
    const wgrpBtn = ev.target.closest("[data-wgrp]");
    if (wgrpBtn) {
      state.deskWatchGroupId = wgrpBtn.dataset.wgrp;
      renderDeskQuoteList();
      return;
    }
    if (ev.target.closest("#wgrpManageBtn")) {
      await openWatchlistGroupManager();
      return;
    }
    const pinGrpBtn = ev.target.closest("[data-pin-group]");
    if (pinGrpBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      await openAssignSymbolToGroup(pinGrpBtn.dataset.pinGroup);
      return;
    }

    // Watchlist (pins) actions run BEFORE row selection delegates (B4.3: delete NEVER switches symbol!)
    const togglePinBtn = ev.target.closest("[data-toggle-pin]");
    if (togglePinBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      await togglePinById(togglePinBtn.dataset.togglePin);
      return;
    }
    const rmPinBtn = ev.target.closest("[data-pin-remove]");
    if (rmPinBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      const symId = rmPinBtn.dataset.pinRemove;
      if (state.deskCat === "pins" && state.deskWatchGroupId !== "all-pins") {
        await saveWatchlistGroups(removeSymbolFromWatchlistGroup(state.watchlistGroups, state.deskWatchGroupId, symId));
        renderDeskQuoteList();
        showToast("已移出当前分组", `${symId.toUpperCase()} 仍保留在「全部自选」`);
      } else {
        await togglePinById(symId, "remove");
      }
      return;
    }
    const movePinBtn = ev.target.closest("[data-pin-move]");
    if (movePinBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      movePinOrder(movePinBtn.dataset.pinId, Number(movePinBtn.dataset.pinMove));
      return;
    }
    const pinAddFocus = ev.target.closest("[data-pin-add-focus]");
    if (pinAddFocus) {
      ev.preventDefault();
      ev.stopPropagation();
      const inp = document.getElementById("pinAddInput");
      if (inp) { inp.focus(); searchPinAdd(inp.value.trim()); }
      return;
    }
    const pinReset = ev.target.closest("[data-pin-reset]");
    if (pinReset) {
      ev.preventDefault();
      ev.stopPropagation();
      await confirmResetPins();
      return;
    }
    const pinAddRow = ev.target.closest("[data-pin-add-row]");
    if (pinAddRow) {
      ev.preventDefault();
      ev.stopPropagation();
      await togglePinById(pinAddRow.dataset.pinAddRow);
      return;
    }

    // Matrix sortable header clicks (B4.4)
    const sortTh = ev.target.closest("[data-matrix-sort]");
    if (sortTh) {
      const col = sortTh.dataset.matrixSort;
      if (state.marketSortKey === col) {
        state.marketSortDir = state.marketSortDir === "desc" ? "asc" : "desc";
      } else {
        state.marketSortKey = col;
        state.marketSortDir = col === "symbol" || col === "label" || col === "group" ? "asc" : "desc";
      }
      renderCurrentView();
      return;
    }

    // News actions: apply pending new items / toggle original title / remove subscription
    if (ev.target.closest("#newsApplyNewBtn") && state.pendingNews) {
      state.news = state.pendingNews;
      state.pendingNews = null;
      state.pendingNewCount = 0;
      renderCurrentView();
      return;
    }
    if (ev.target.closest("[data-toggle-news-lang]")) {
      state.newsShowOriginal = !state.newsShowOriginal;
      const origBtn = document.getElementById("newsOrigToggle");
      if (origBtn) {
        origBtn.classList.toggle("active", state.newsShowOriginal);
        origBtn.setAttribute("aria-pressed", String(state.newsShowOriginal));
      }
      persistPatch({ newsPrefs: { showOriginal: state.newsShowOriginal } });
      renderCurrentView();
      return;
    }
    const unsubBtn = ev.target.closest("[data-news-unsub]");
    if (unsubBtn) {
      const kw = unsubBtn.dataset.newsUnsub;
      state.newsSubscriptions = state.newsSubscriptions.filter((s) => s !== kw);
      persistPatch({ newsPrefs: { subscriptions: state.newsSubscriptions } });
      renderCurrentView();
      return;
    }

    // Portfolio compare mode toggle
    const cmpBtn = ev.target.closest("[data-pf-cmp]");
    if (cmpBtn) {
      state.pfCompareMode = cmpBtn.dataset.pfCmp;
      if (state.pfTab === "compare") loadPortfolioComparison();
      else renderCurrentView();
      return;
    }

    // Desk instrument select / category / detail open
    const deskSel = ev.target.closest("[data-desk-select]");
    if (deskSel) {
      ev.stopPropagation();
      selectDeskInstrument(deskSel.dataset.deskSelect);
      return;
    }
    const deskCat = ev.target.closest("[data-desk-cat]");
    if (deskCat) {
      setDeskCategory(deskCat.dataset.deskCat);
      return;
    }
    const openEl = ev.target.closest("[data-open]");
    if (openEl) {
      if (PUBLIC_VIEW) selectDeskInstrument(openEl.dataset.open);
      else openDetail(openEl.dataset.open);
      return;
    }
    const newsSel = ev.target.closest("[data-news-select]");
    if (newsSel && !ev.target.closest("a") && !ev.target.closest("button")) {
      const nid = newsSel.dataset.newsSelect;
      state.selectedNewsId = nid;
      if (!state.newsReadIds.has(nid)) {
        state.newsReadIds.add(nid);
        persistPatch({ newsPrefs: { readIds: Array.from(state.newsReadIds).slice(-400) } });
      }
      if (state.page === "news") renderCurrentView();
      return;
    }
    const gotoEl = ev.target.closest("[data-goto]");
    if (gotoEl) { ev.preventDefault(); setPage(gotoEl.dataset.goto); return; }

    const sigEl = ev.target.closest("[data-sig-id]");
    if (sigEl) {
      state.selectedSignalId = sigEl.dataset.sigId;
      renderCurrentView();
      ensureSelectedSignalHistory();
      return;
    }

    // Alert rearm / delete (syncs chart lines immediately without full chart reload — B3.1)
    const rearmAlert = ev.target.closest("[data-rearm-alert]");
    if (rearmAlert) {
      await safeAsync(async () => {
        const res = await apiSend(`/api/persist/alerts?id=${encodeURIComponent(rearmAlert.dataset.rearmAlert)}`, "PATCH", {});
        state.alerts = res.alerts || [];
        syncChartAlertLines();
        renderCurrentView();
        showToast("预警已重新启用");
      }, "重新启用预警失败")();
      return;
    }
    const delAlert = ev.target.closest("[data-del-alert]");
    if (delAlert) {
      await safeAsync(async () => {
        const res = await apiSend(`/api/persist/alerts?id=${encodeURIComponent(delAlert.dataset.delAlert)}`, "DELETE");
        state.alerts = res.alerts || [];
        syncChartAlertLines();
        renderCurrentView();
        showToast("已删除预警");
      }, "删除预警失败")();
      return;
    }

    // Reading queue save / remove
    const saveRq = ev.target.closest("[data-save-rq]");
    if (saveRq) { ev.stopPropagation(); await toggleReadingQueueItem(saveRq.dataset.saveRq); return; }
    const rmRq = ev.target.closest("[data-rm-rq]");
    if (rmRq) {
      await safeAsync(async () => {
        const next = state.readingQueue.filter((x) => x.id !== rmRq.dataset.rmRq);
        const res = await apiSend("/api/persist/reading-queue", "PUT", { items: next });
        state.readingQueue = res.items || [];
        updateReadingQueueBadge();
      }, "移出阅读队列失败")();
      return;
    }

    // Portfolio transaction edit & delete with explicit confirmation details (B1.3 / B7.5)
    const editTxBtn = ev.target.closest("[data-edit-tx]");
    if (editTxBtn && state.activePortfolioId) {
      const tx = state.portfolioSnapshot?.transactions?.find((t) => t.id === editTxBtn.dataset.editTx);
      if (tx) {
        await openTxEditModal({
          tx,
          onSave: async (updated) => {
            try {
              const targetId = state.activePortfolioId;
              const res = await apiSend(`/api/portfolios/${encodeURIComponent(targetId)}/tx/${encodeURIComponent(tx.id)}`, "PUT", updated);
              if (state.activePortfolioId === targetId) {
                state.portfolioSnapshot = res.snapshot;
                invalidatePortfolioAnalytics(targetId);
                renderCurrentView();
              }
              showToast("流水已更新", `${updated.symbol} ${updated.qty}`);
            } catch (err) {
              if (err?.status === 404) {
                throw new Error("当前本地服务版本暂不支持单笔流水编辑接口（待 A1 联调）");
              }
              throw err;
            }
          }
        });
      }
      return;
    }

    const delTx = ev.target.closest("[data-del-tx]");
    if (delTx && state.activePortfolioId) {
      const tx = state.portfolioSnapshot?.transactions?.find((t) => t.id === delTx.dataset.delTx);
      const pfName = state.portfolios.find((p) => p.id === state.activePortfolioId)?.name || state.activePortfolioId;
      await openConfirmModal({
        title: "确认删除该笔交易流水",
        message: "删除后系统将重新校验持仓序列，若导致历史超卖将被后端拒绝。",
        details: tx ? [
          ["所属组合", pfName],
          ["标的", `${tx.symbol} (${tx.type === "buy" ? "买入" : "卖出"})`],
          ["数量 / 单价", `${tx.qty} @ $${tx.price}`],
          ["交易日期", tx.date || "--"]
        ] : [],
        danger: true,
        confirmText: "确认删除",
        onConfirm: async () => {
          const targetId = state.activePortfolioId;
          const res = await apiSend(`/api/portfolios/${encodeURIComponent(targetId)}/tx?txId=${encodeURIComponent(delTx.dataset.delTx)}`, "DELETE");
          if (state.activePortfolioId === targetId) {
            state.portfolioSnapshot = res.snapshot;
            invalidatePortfolioAnalytics(targetId);
            renderCurrentView();
          }
          showToast("流水已删除");
        }
      });
      return;
    }

    const palItem = ev.target.closest("[data-pal-idx]");
    if (palItem) {
      const item = state.paletteItems[Number(palItem.dataset.palIdx)];
      if (item) { closePalette(); selectDeskInstrument(item.futuresSymbol || item.id, item); }
    }
  });

  // Right-click on custom watchlist group pill to delete; double-click to rename
  document.getElementById("deskWatchGroups")?.addEventListener("contextmenu", async (ev) => {
    const btn = ev.target.closest("[data-wgrp]");
    if (!btn || btn.dataset.wgrp === "all-pins") return;
    ev.preventDefault();
    await confirmDeleteWatchlistGroup(btn.dataset.wgrp);
  });
  document.getElementById("deskWatchGroups")?.addEventListener("dblclick", async (ev) => {
    const btn = ev.target.closest("[data-wgrp]");
    if (!btn || btn.dataset.wgrp === "all-pins") return;
    ev.preventDefault();
    await openRenameWatchlistGroup(btn.dataset.wgrp);
  });

  // Workspace tabs
  document.getElementById("workspaceTabs").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-page]");
    if (btn) setPage(btn.dataset.page);
  });

  // Topbar Popovers, Clock Timezone, Density, Ticker Tape Controls
  document.getElementById("telemetrySummaryBtn")?.addEventListener("click", (ev) => togglePopover("telemetryPopover", ev.currentTarget));
  document.getElementById("hdrMoreBtn")?.addEventListener("click", (ev) => togglePopover("hdrMorePopover", ev.currentTarget));
  document.getElementById("liveClock")?.addEventListener("click", () => setTimezoneMode(state.tzMode === "local" ? "utc" : "local"));
  document.getElementById("tzSelectPop")?.addEventListener("change", (ev) => setTimezoneMode(ev.target.value));
  document.getElementById("densitySelect")?.addEventListener("change", (ev) => setDensityMode(ev.target.value));
  document.getElementById("densitySelectPop")?.addEventListener("change", (ev) => setDensityMode(ev.target.value));

  document.getElementById("tickerPauseBtn")?.addEventListener("click", (ev) => {
    state.tickerPaused = !state.tickerPaused;
    ev.currentTarget.classList.toggle("active", state.tickerPaused);
    ev.currentTarget.setAttribute("aria-pressed", String(state.tickerPaused));
    ev.currentTarget.innerHTML = iconHtml(state.tickerPaused ? "play" : "pause");
    document.getElementById("tickerTape")?.classList.toggle("is-paused", state.tickerPaused);
    persistPatch({ ui: { tickerPaused: state.tickerPaused } });
  });

  document.getElementById("tickerCustomBtn")?.addEventListener("click", async () => {
    const quotes = state.markets?.quotes || [];
    const currentText = state.tickerCustomSymbols
      ? state.tickerCustomSymbols.join(", ")
      : quotes.filter((q) => q.tickerTape).map((q) => q.symbol).join(", ");
    await openPromptModal({
      title: "自定义行情带标的",
      subtitle: "输入逗号分隔的代码（如 BTC, ETH, XAU, NVDA, SPY），输入 DEFAULT 恢复默认推荐",
      label: "展示标的列表",
      defaultValue: currentText,
      maxLength: 160,
      confirmText: "应用",
      onSubmit: async (raw) => {
        if (raw.toUpperCase() === "DEFAULT" || raw === "默认") {
          state.tickerCustomSymbols = null;
        } else {
          const tokens = raw.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
          const ids = tokens.map((tok) => findDeskMarketQuote(tok)?.id).filter(Boolean);
          if (!ids.length) throw new Error("未匹配到任何有效标的代码");
          state.tickerCustomSymbols = Array.from(new Set(ids));
        }
        await persistPatch({ ui: { tickerCustomSymbols: state.tickerCustomSymbols } });
        renderCurrentView();
        showToast("已更新行情带配置");
      }
    });
  });

  // Cockpit Layout Controls & Presets (B6.3 / B7.1 / B7.2)
  document.getElementById("layoutPresetBtn").addEventListener("click", (ev) => togglePopover("layoutPopover", ev.currentTarget));
  document.getElementById("toggleLeftPaneBtn")?.addEventListener("click", () => {
    state.leftCollapsed = !state.leftCollapsed;
    applyCockpitLayout({ save: true });
  });
  document.getElementById("toggleRightPaneBtn")?.addEventListener("click", () => {
    state.rightCollapsed = !state.rightCollapsed;
    applyCockpitLayout({ save: true });
  });
  document.getElementById("workspacePresetTabs")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-preset]");
    if (btn) {
      applyPreset(btn.dataset.preset);
      closePopover("layoutPopover", true);
    }
  });
  document.getElementById("savePresetBtn")?.addEventListener("click", async () => {
    const id = state.activePreset;
    state.presets[id] = {
      ...state.presets[id],
      leftWidth: state.leftWidth,
      rightWidth: state.rightWidth,
      leftCollapsed: state.leftCollapsed,
      rightCollapsed: state.rightCollapsed,
      chartRatio: state.chartRatio,
      customSplit: true,
      chartMode: state.chartMode
    };
    const res = await persistPatch({ layouts: { presets: state.presets } });
    if (res?.ok !== false) {
      closePopover("layoutPopover", true);
      showToast(`已保存「${state.presets[id].name}」预设`);
    }
  });
  document.getElementById("resetLayoutBtn")?.addEventListener("click", async () => {
    const id = state.activePreset;
    const def = DEFAULT_PRESETS[id] || DEFAULT_PRESETS.trading;
    state.presets[id] = { ...def };
    applyPreset(id);
    closePopover("layoutPopover", true);
    showToast(`已恢复「${def.name}」默认布局`);
  });

  document.getElementById("resetChartsBtn")?.addEventListener("click", () => {
    if (state.chartMode > 1) multiChart?.resetView();
    else if (deskChartReady) deskChart.resetView();
    else selectDeskInstrument(state.deskSymbol, state.deskQuote, { navigate: false, userIntervalOverride: state.deskEffectiveInterval });
  });
  document.getElementById("chartModeGroup")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-chart-mode]");
    if (btn) setChartMode(Number(btn.dataset.chartMode));
  });
  const bindSyncChk = (id, key) => {
    document.getElementById(id)?.addEventListener("change", (ev) => {
      state.chartSync[key] = ev.target.checked;
      multiChart?.setSync({ [key]: ev.target.checked });
      persistPatch({ layouts: { chartSync: state.chartSync } });
    });
  };
  bindSyncChk("syncSymbolChk", "symbol");
  bindSyncChk("syncRangeChk", "timeRange");
  bindSyncChk("syncCrosshairChk", "crosshair");

  const depthButton = document.getElementById("obExpandBtn");
  const updateDepthButton = () => {
    depthButton.textContent = state.obExpanded ? "收起" : "更多";
    depthButton.classList.toggle("active", state.obExpanded);
    depthButton.setAttribute("aria-pressed", String(state.obExpanded));
    if (!state.obExpanded) {
      document.getElementById("obAsks").scrollTop = 0;
      document.getElementById("obBids").scrollTop = 0;
    }
  };
  updateDepthButton();
  depthButton.addEventListener("click", () => {
    state.obExpanded = !state.obExpanded;
    updateDepthButton();
    persistPatch({ layouts: { obExpanded: state.obExpanded } });
    refreshMicrostructure();
  });

  // Desk left category, filter, edit mode & drag-sort
  document.getElementById("deskCatTabs").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-dcat]");
    if (btn) { closePinAddDropdown(); setDeskCategory(btn.dataset.dcat); }
  });
  document.getElementById("deskFilterInput").addEventListener("input", () => {
    document.getElementById("deskQuoteTableWrap").scrollTop = 0;
    renderDeskQuoteList();
  });
  document.getElementById("pinEditModeBtn")?.addEventListener("click", () => {
    state.pinsEditMode = !state.pinsEditMode;
    renderDeskQuoteList();
  });

  const pinAddInput = document.getElementById("pinAddInput");
  if (pinAddInput) {
    pinAddInput.addEventListener("focus", () => searchPinAdd(pinAddInput.value.trim()));
    pinAddInput.addEventListener("input", debounce((ev) => searchPinAdd(ev.target.value.trim()), 120));
    pinAddInput.addEventListener("keydown", (ev) => {
      if (isImeComposing(ev)) return;
      if (ev.key === "Escape") {
        ev.stopPropagation();
        closePinAddDropdown();
        pinAddInput.blur();
      } else if (ev.key === "Enter") {
        ev.preventDefault();
        const first = state.pinSearchItems[0];
        if (first) togglePinById(first.id, "add");
      }
    });
  }

  document.getElementById("pinResetBtn")?.addEventListener("click", confirmResetPins);
  document.getElementById("pinClearBtn")?.addEventListener("click", confirmClearPins);
  document.getElementById("riskManagePinsBtn")?.addEventListener("click", () => {
    setPage("overview");
    setDeskCategory("pins");
    setTimeout(() => {
      const inp = document.getElementById("pinAddInput");
      if (inp) { inp.focus(); searchPinAdd(""); }
    }, 60);
  });

  // Drag-and-drop reordering in ★自选 edit mode
  const deskBody = document.getElementById("deskQuoteBody");
  if (deskBody) {
    deskBody.addEventListener("dragstart", (ev) => {
      const row = ev.target.closest("tr.q-row");
      if (!row || !row.draggable) return;
      draggingPinId = row.dataset.pinId || null;
      row.classList.add("dragging");
      if (ev.dataTransfer) { ev.dataTransfer.effectAllowed = "move"; ev.dataTransfer.setData("text/plain", draggingPinId || ""); }
    });
    deskBody.addEventListener("dragover", (ev) => {
      if (!draggingPinId) return;
      const row = ev.target.closest("tr.q-row");
      if (!row || row.dataset.pinId === draggingPinId) return;
      ev.preventDefault();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
      deskBody.querySelectorAll("tr.drag-over").forEach((r) => { if (r !== row) r.classList.remove("drag-over"); });
      row.classList.add("drag-over");
    });
    deskBody.addEventListener("dragleave", (ev) => {
      ev.target.closest("tr.q-row")?.classList.remove("drag-over");
    });
    deskBody.addEventListener("drop", (ev) => {
      if (!draggingPinId) return;
      ev.preventDefault();
      const row = ev.target.closest("tr.q-row");
      deskBody.querySelectorAll("tr.drag-over, tr.dragging").forEach((r) => r.classList.remove("drag-over", "dragging"));
      const targetId = row?.dataset.pinId;
      const sourceId = draggingPinId;
      draggingPinId = null;
      if (targetId && sourceId && targetId !== sourceId) reorderPinIds(sourceId, targetId);
    });
    deskBody.addEventListener("dragend", () => {
      draggingPinId = null;
      deskBody.querySelectorAll("tr.drag-over, tr.dragging").forEach((r) => r.classList.remove("drag-over", "dragging"));
    });
  }

  // Desk chart controls
  document.getElementById("deskIntervals").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-div]");
    if (!btn || btn.disabled) return;
    const iv = btn.dataset.div;
    state.deskInterval = iv;
    if (!(state.deskSupportedIntervals?.length === 1 && state.deskSupportedIntervals[0] === "1d")) {
      state.preferredPerpInterval = iv;
    }
    persistPatch({ ui: { deskInterval: iv, preferredPerpInterval: state.preferredPerpInterval } });
    selectDeskInstrument(state.deskSymbol, state.deskQuote, { userIntervalOverride: iv });
  });

  document.getElementById("deskToggleVol").addEventListener("click", (ev) => {
    state.deskShowVol = !state.deskShowVol;
    ev.currentTarget.classList.toggle("active", state.deskShowVol);
    ev.currentTarget.setAttribute("aria-pressed", String(state.deskShowVol));
    persistPatch({ ui: { deskShowVol: state.deskShowVol } });
    deskChart?.setOverlays({ showVol: state.deskShowVol });
    multiChart?.setOverlays({ showVol: state.deskShowVol });
  });
  document.getElementById("deskToggleMa").addEventListener("click", (ev) => {
    state.deskShowMa = !state.deskShowMa;
    ev.currentTarget.classList.toggle("active", state.deskShowMa);
    ev.currentTarget.setAttribute("aria-pressed", String(state.deskShowMa));
    persistPatch({ ui: { deskShowMa: state.deskShowMa } });
    deskChart?.setOverlays({ showMa: state.deskShowMa });
    multiChart?.setOverlays({ showMa: state.deskShowMa });
  });
  document.getElementById("deskFullscreenBtn").addEventListener("click", () => toggleFocusMode());
  document.getElementById("tvDrawTools").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-tool]");
    if (!btn) return;
    const tool = btn.dataset.tool;
    if (tool === "fit" || tool === "clear") { deskChart?.setTool(tool); return; }
    document.querySelectorAll("#tvDrawTools .tv-tool").forEach((b) => b.classList.toggle("active", b === btn));
    deskChart?.setTool(tool);
  });
  document.getElementById("deskPinBtn").addEventListener("click", () => togglePinById(state.deskQuote?.id || state.deskSymbol));
  document.getElementById("deskDeepBtn").addEventListener("click", () => openDetail(state.deskSymbol));

  // Right bottom radar tabs
  document.getElementById("rightRadarTabs").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-rtab]");
    if (!btn) return;
    state.rightTab = btn.dataset.rtab;
    document.querySelectorAll("#rightRadarTabs .mtab").forEach((b) => b.classList.toggle("active", b === btn));
    renderCurrentView();
  });

  // Market Matrix controls
  document.getElementById("marketGroupTabs").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-filter]");
    if (!btn) return;
    state.marketFilter = btn.dataset.filter;
    document.querySelectorAll("#marketGroupTabs .pill").forEach((b) => b.classList.toggle("active", b === btn));
    const wgSel = document.getElementById("marketWatchGroupSelect");
    if (wgSel) wgSel.value = "";
    renderCurrentView();
  });
  document.getElementById("marketWatchGroupSelect")?.addEventListener("change", (ev) => {
    if (ev.target.value) {
      state.marketFilter = ev.target.value;
      document.querySelectorAll("#marketGroupTabs .pill").forEach((b) => b.classList.remove("active"));
    } else {
      state.marketFilter = "all";
      document.querySelector('#marketGroupTabs [data-filter="all"]')?.classList.add("active");
    }
    renderCurrentView();
  });
  document.getElementById("marketSearch").addEventListener("input", () => renderCurrentView());
  document.getElementById("marketSort").addEventListener("change", (ev) => {
    const map = {
      default: ["default", "desc"],
      changeDesc: ["changePercent", "desc"],
      changeAsc: ["changePercent", "asc"],
      volumeDesc: ["quoteVolume", "desc"],
      fundingDesc: ["fundingRate", "desc"],
      fundingAsc: ["fundingRate", "asc"]
    };
    const [k, d] = map[ev.target.value] || ["default", "desc"];
    state.marketSortKey = k;
    state.marketSortDir = d;
    renderCurrentView();
  });
  document.getElementById("matrixColsBtn")?.addEventListener("click", (ev) => {
    const panel = document.getElementById("matrixColsPanel");
    if (!panel) return;
    const willOpen = panel.hidden;
    panel.hidden = !willOpen;
    ev.currentTarget.setAttribute("aria-expanded", String(willOpen));
    if (willOpen) {
      const hiddenSet = new Set(state.matrixHiddenCols);
      panel.innerHTML = MATRIX_COLUMNS.filter((c) => !c.locked).map((col) => `
        <label><input type="checkbox" data-col-toggle="${col.id}" ${hiddenSet.has(col.id) ? "" : "checked"} /><span>${esc(col.label)}</span></label>
      `).join("");
    }
  });
  document.getElementById("matrixColsPanel")?.addEventListener("change", (ev) => {
    const chk = ev.target.closest("[data-col-toggle]");
    if (!chk) return;
    const colId = chk.dataset.colToggle;
    const set = new Set(state.matrixHiddenCols);
    if (chk.checked) set.delete(colId);
    else set.add(colId);
    state.matrixHiddenCols = Array.from(set);
    persistPatch({ ui: { matrixHiddenCols: state.matrixHiddenCols } });
    renderCurrentView();
  });

  // News Workspace controls (B4.1 + B7.4)
  document.getElementById("newsGroupTabs").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-news-group]");
    if (!btn) return;
    state.newsGroup = btn.dataset.newsGroup;
    document.querySelectorAll("#newsGroupTabs .pill").forEach((p) => p.classList.toggle("active", p === btn));
    loadNews(false);
  });
  document.getElementById("newsTierTabs")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-news-tier]");
    if (!btn) return;
    state.newsImportance = btn.dataset.newsTier;
    document.querySelectorAll("#newsTierTabs .mtab").forEach((b) => b.classList.toggle("active", b === btn));
    persistPatch({ newsPrefs: { importanceFilter: state.newsImportance } });
    renderCurrentView();
  });
  document.getElementById("newsSearch").addEventListener("input", debounce(() => loadNews(false), 220));
  document.getElementById("newsRefreshBtn").addEventListener("click", () => loadNews(true));
  document.getElementById("newsOrigToggle")?.addEventListener("click", (ev) => {
    state.newsShowOriginal = !state.newsShowOriginal;
    ev.currentTarget.classList.toggle("active", state.newsShowOriginal);
    ev.currentTarget.setAttribute("aria-pressed", String(state.newsShowOriginal));
    persistPatch({ newsPrefs: { showOriginal: state.newsShowOriginal } });
    renderCurrentView();
  });
  document.getElementById("newsSubForm")?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const inp = document.getElementById("newsSubInput");
    const kw = inp.value.trim();
    if (!kw) return;
    if (!state.newsSubscriptions.includes(kw)) {
      state.newsSubscriptions = [...state.newsSubscriptions, kw].slice(0, 30);
      persistPatch({ newsPrefs: { subscriptions: state.newsSubscriptions } });
    }
    inp.value = "";
    renderCurrentView();
  });
  document.getElementById("newsMarkAllReadBtn")?.addEventListener("click", () => {
    for (const item of state.news?.items || []) state.newsReadIds.add(item.id);
    persistPatch({ newsPrefs: { readIds: Array.from(state.newsReadIds).slice(-400) } });
    renderCurrentView();
    showToast("已全部标为已读");
  });

  // Cycle Scan & Signals
  document.getElementById("scanScope")?.addEventListener("change", (ev) => {
    const grpWrap = document.getElementById("scanGroupWrap");
    if (grpWrap) grpWrap.hidden = ev.target.value !== "group";
  });
  document.getElementById("scanForm").addEventListener("submit", (ev) => { ev.preventDefault(); loadCycleAndValue(); });
  document.getElementById("scanCancelBtn")?.addEventListener("click", () => {
    cancelActiveCycleScan({ updateUi: true });
  });

  document.getElementById("signalDirTabs").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-dir]");
    if (!btn) return;
    state.signalDir = btn.dataset.dir;
    document.querySelectorAll("#signalDirTabs .pill").forEach((p) => p.classList.toggle("active", p === btn));
    state.selectedSignalId = renderSignals(state.signalData, state.signalDir, state.selectedSignalId, {
      tzMode: state.tzMode,
      signalHistory: state.signalHistory
    });
    ensureSelectedSignalHistory();
  });
  document.getElementById("signalRefreshBtn").addEventListener("click", () => loadSignals(false));

  // Alerts: Graphical Builder + Expression + Backtest + Tabs + Notification Prefs
  document.getElementById("alertBuilderForm")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const symbol = document.getElementById("abSymbol").value.trim();
    const op = document.getElementById("abOp").value;
    const threshold = Number(document.getElementById("abThreshold").value);
    const repeat = document.getElementById("abRepeat").value === "repeat";
    const cooldownMins = Math.max(0, Number(document.getElementById("abCooldown").value) || 0);
    if (!symbol || !Number.isFinite(threshold)) return;
    try {
      const res = await apiSend("/api/persist/alerts", "POST", {
        symbol,
        op,
        threshold,
        repeat,
        cooldownMs: repeat ? cooldownMins * 60_000 : 0
      });
      state.alerts = res.alerts || [];
      ev.target.reset();
      syncChartAlertLines();
      renderCurrentView();
      showToast("预警已创建", `${symbol.toUpperCase()} ${op} ${threshold}`);
    } catch (err) { showToast("创建预警失败", formatApiError(err)); }
  });

  document.getElementById("alertAddBtn").addEventListener("click", async () => {
    const input = document.getElementById("alertInput");
    const expr = input.value.trim();
    if (!expr) return;
    try {
      const res = await apiSend("/api/persist/alerts", "POST", { expr });
      state.alerts = res.alerts || [];
      input.value = "";
      syncChartAlertLines();
      renderCurrentView();
      showToast("预警已添加", expr);
    } catch (err) { showToast("预警错误", formatApiError(err)); }
  });

  document.getElementById("alertBacktestBtn").addEventListener("click", async () => {
    const expr = document.getElementById("alertInput").value.trim();
    const box = document.getElementById("alertBacktestResult");
    if (!expr) return;
    box.hidden = false;
    box.textContent = "回测计算中…";
    try {
      const res = await apiGet(`/api/alerts/backtest?expr=${encodeURIComponent(expr)}`);
      box.textContent = formatBacktestBanner(res);
    } catch (err) {
      box.textContent = `回测失败: ${formatApiError(err)}`;
    }
  });

  document.getElementById("alertListTabs")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-alert-tab]");
    if (!btn) return;
    state.alertTab = btn.dataset.alertTab;
    document.querySelectorAll("#alertListTabs .mtab").forEach((b) => b.classList.toggle("active", b === btn));
    renderCurrentView();
  });

  const bindNotifyPref = (id, key) => {
    document.getElementById(id)?.addEventListener("change", async (ev) => {
      const checked = Boolean(ev.target.checked);
      const prev = { ...state.alertNotifyPrefs };
      alertPrefsSeq += 1;
      const mySeq = alertPrefsSeq;
      state.alertPrefsUserTouched = true;
      state.alertNotifyPrefs = normalizeAlertNotifyPrefs({ ...state.alertNotifyPrefs, [key]: checked });
      persistPatch({ ui: { alertNotifyPrefs: state.alertNotifyPrefs } });
      if (!PUBLIC_VIEW) {
        try {
          const res = await apiSend("/api/persist/alert-preferences", "PUT", toServerAlertPreferences(state.alertNotifyPrefs));
          if (mySeq === alertPrefsSeq && res?.preferences) {
            state.alertNotifyPrefs = normalizeAlertNotifyPrefs(res.preferences, state.alertNotifyPrefs);
          }
        } catch (err) {
          if (mySeq === alertPrefsSeq) {
            state.alertNotifyPrefs = prev;
            ev.target.checked = prev[key] !== false;
            persistPatch({ ui: { alertNotifyPrefs: prev } });
            showToast("保存提醒偏好失败", formatApiError(err));
          }
        }
      }
    });
  };
  bindNotifyPref("notifyPrefDesktop", "desktop");
  bindNotifyPref("notifyPrefSound", "sound");
  bindNotifyPref("notifyPrefToast", "toast");

  // Portfolio Controls (B1 + B7.5 / Issue #2)
  document.getElementById("pfSelect").addEventListener("change", (ev) => loadPortfolioSnapshot(ev.target.value));
  document.getElementById("pfSubTabs")?.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("[data-pf-tab]");
    if (!btn) return;
    state.pfTab = btn.dataset.pfTab;
    renderCurrentView();
    if (state.pfTab === "compare") {
      await loadPortfolioComparison();
    } else if (state.pfTab === "analytics" && state.activePortfolioId) {
      await loadPortfolioHistory(state.activePortfolioId);
    }
  });
  document.getElementById("pfPrivacyBtn")?.addEventListener("click", () => {
    state.portfolioPrivacy = !state.portfolioPrivacy;
    persistPatch({ ui: { portfolioPrivacy: state.portfolioPrivacy } });
    renderCurrentView();
  });
  document.getElementById("pfPrecisionBtn")?.addEventListener("click", () => {
    state.portfolioFullPrecision = !state.portfolioFullPrecision;
    persistPatch({ ui: { portfolioFullPrecision: state.portfolioFullPrecision } });
    renderCurrentView();
  });

  // B1.1: In-app dialog replacing window.prompt()
  document.getElementById("pfNewBtn").addEventListener("click", async () => {
    await openPromptModal({
      title: "新建投资组合",
      subtitle: "组合数据仅保存在本机隔离目录",
      label: "组合名称",
      defaultValue: `组合 ${state.portfolios.length + 1}`,
      placeholder: "输入组合名称（如：长线加密配置）",
      maxLength: 40,
      confirmText: "创建并切换",
      onSubmit: async (trimmedName) => {
        const res = await apiSend("/api/portfolios", "POST", { name: trimmedName });
        await loadPortfolioSnapshot(res.portfolio.id);
        showToast("已新建组合", res.portfolio.name);
        return res.portfolio;
      }
    });
  });

  document.getElementById("pfExportJsonBtn")?.addEventListener("click", () => triggerPortfolioExport("json"));
  document.getElementById("pfExportCsvBtn")?.addEventListener("click", () => triggerPortfolioExport("csv"));
  document.getElementById("pfImportBtn")?.addEventListener("click", () => document.getElementById("pfImportFile")?.click());
  document.getElementById("pfImportFile")?.addEventListener("change", async (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = "";
    if (file) await handlePortfolioImportFile(file);
  });

  document.getElementById("pfDelBtn").addEventListener("click", async () => {
    if (!state.activePortfolioId) return;
    const pf = state.portfolios.find((p) => p.id === state.activePortfolioId);
    await openConfirmModal({
      title: "确认删除当前组合",
      message: "删除组合将移除该组合下所有持仓与流水记录，此操作不可撤销。",
      details: [
        ["目标组合", pf?.name || state.activePortfolioId],
        ["流水条数", `${state.portfolioSnapshot?.summary?.txCount ?? 0} 条`]
      ],
      danger: true,
      confirmText: "确认删除组合",
      onConfirm: async () => {
        await apiSend(`/api/portfolios?id=${encodeURIComponent(state.activePortfolioId)}`, "DELETE");
        state.activePortfolioId = null;
        state.portfolioHistory = null;
        state.portfolioComparison = null;
        await loadPortfolioSnapshot(null);
        showToast("已删除组合", pf?.name || "");
      }
    });
  });

  document.getElementById("pfTxForm").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (!state.activePortfolioId) return;
    const targetId = state.activePortfolioId;
    try {
      const res = await apiSend(`/api/portfolios/${encodeURIComponent(targetId)}/tx`, "POST", {
        symbol: document.getElementById("pfSymbol").value.trim(),
        type: document.getElementById("pfType").value,
        qty: Number(document.getElementById("pfQty").value),
        price: Number(document.getElementById("pfPrice").value),
        date: document.getElementById("pfDate")?.value || undefined,
        notes: document.getElementById("pfNotes")?.value || ""
      });
      if (state.activePortfolioId === targetId) {
        state.portfolioSnapshot = res.snapshot;
        ev.target.reset();
        invalidatePortfolioAnalytics(targetId);
        renderCurrentView();
      }
      showToast("交易已入账");
    } catch (err) {
      showToast("记账失败", formatApiError(err));
    }
  });

  // Command bar (IME-safe)
  const cmdInput = document.getElementById("commandInput");
  const runCmd = safeAsync(async () => {
    const val = cmdInput.value;
    cmdInput.value = "";
    await executeCommand(val);
  }, "执行命令失败");
  document.getElementById("commandRun").addEventListener("click", runCmd);
  cmdInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !isImeComposing(ev)) {
      ev.preventDefault();
      runCmd();
    }
  });

  // Detail Drawer
  document.getElementById("detailBackdrop").addEventListener("click", closeDetail);
  document.getElementById("detailCloseBtn").addEventListener("click", closeDetail);
  document.getElementById("detailToDeskBtn").addEventListener("click", () => {
    const sym = state.detailSymbol;
    closeDetail();
    if (sym) selectDeskInstrument(sym);
  });
  document.getElementById("detailPinBtn").addEventListener("click", () => {
    if (!state.detailSymbol) return;
    const q = findDeskMarketQuote(state.detailSymbol);
    togglePinById(q?.id || state.detailSymbol);
  });
  document.getElementById("runResearchBtn").addEventListener("click", safeAsync(async () => {
    if (!state.detailSymbol) return;
    const report = await apiGet(`/api/research?symbol=${encodeURIComponent(state.detailSymbol)}`);
    renderResearchReport(report, state.tzMode);
  }, "重新生成研判失败"));

  // Header controls & drawers
  document.getElementById("themeSelect").addEventListener("change", (ev) => changeTheme(ev.currentTarget.value));
  const desktopSettingsBtn = document.getElementById("desktopSettingsBtn");
  if (window.yxdkpDesktop && desktopSettingsBtn) {
    desktopSettingsBtn.hidden = false;
    desktopSettingsBtn.addEventListener("click", () => window.yxdkpDesktop.openSettings());
  }
  document.getElementById("audioToggle").addEventListener("click", (ev) => {
    state.audioEnabled = !state.audioEnabled;
    ev.currentTarget.classList.toggle("is-muted", !state.audioEnabled);
    ev.currentTarget.setAttribute("aria-pressed", String(state.audioEnabled));
    ev.currentTarget.innerHTML = iconHtml(state.audioEnabled ? "soundOn" : "soundOff");
    persistPatch({ ui: { audioEnabled: state.audioEnabled } });
  });
  document.getElementById("refreshBtn").addEventListener("click", () => { bootstrap(true); refreshMicrostructure(); });
  document.getElementById("cmdPaletteBtn").addEventListener("click", openPalette);
  document.getElementById("paletteBackdrop").addEventListener("click", closePalette);
  document.getElementById("paletteInput").addEventListener("input", (ev) => debouncedPaletteSearch(ev.target.value));
  document.getElementById("paletteInput").addEventListener("keydown", async (ev) => {
    if (isImeComposing(ev)) return;
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      state.paletteIdx = Math.min(state.paletteItems.length - 1, state.paletteIdx + 1);
      searchPaletteRenderSelection();
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      state.paletteIdx = Math.max(0, state.paletteIdx - 1);
      searchPaletteRenderSelection();
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      const curQuery = ev.currentTarget.value.trim();
      // B4.2: Never select stale previous query's item when typing fast + Enter!
      if (curQuery !== state.paletteQueryRendered) {
        debouncedPaletteSearch.cancel();
        const ok = await searchPalette(curQuery);
        if (!ok) return;
      }
      const item = state.paletteItems[state.paletteIdx];
      if (item) { closePalette(); selectDeskInstrument(item.futuresSymbol || item.id, item); }
    }
  });

  const bindDrawer = (btnId, drawerId, closeBtnId) => {
    const btn = document.getElementById(btnId);
    const drawer = document.getElementById(drawerId);
    const closeBtn = document.getElementById(closeBtnId);
    const closeFn = () => {
      if (drawer) drawer.hidden = true;
      unregisterOverlayLayer(drawerId);
      btn?.focus();
    };
    btn?.addEventListener("click", () => {
      if (!drawer) return;
      const willOpen = drawer.hidden;
      drawer.hidden = !willOpen;
      if (willOpen) registerOverlayLayer(drawerId, closeFn);
      else unregisterOverlayLayer(drawerId);
    });
    closeBtn?.addEventListener("click", closeFn);
  };
  bindDrawer("sourcesDrawerBtn", "sourcesDrawer", "sourcesCloseBtn");
  bindDrawer("readingQueueBtn", "rqDrawer", "rqCloseBtn");
  bindDrawer("shortcutBtn", "shortcutModal", "shortcutCloseBtn");

  // Global keyboard shortcuts (layered Esc + pure input/IME guard — B5, B6.3)
  document.addEventListener("keydown", (ev) => {
    if (isImeComposing(ev)) return;
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") {
      ev.preventDefault();
      openPalette();
      return;
    }
    if (ev.key === "Escape") {
      if (closeTopLayer()) {
        ev.preventDefault();
        return;
      }
      closePinAddDropdown();
      return;
    }
    if (shouldIgnoreGlobalShortcut(ev, document.activeElement, hasOpenModal())) return;

    if (ev.key === "/") { ev.preventDefault(); document.getElementById("commandInput")?.focus(); return; }
    if (ev.key >= "1" && ev.key <= String(PAGES.length)) { setPage(PAGES[Number(ev.key) - 1]); return; }
    if (ev.key.startsWith("F") && Number(ev.key.slice(1)) >= 1 && Number(ev.key.slice(1)) <= 8) {
      ev.preventDefault();
      state.marketFilter = F_KEYS[Number(ev.key.slice(1)) - 1];
      document.querySelectorAll("#marketGroupTabs .pill").forEach((b) => b.classList.toggle("active", b.dataset.filter === state.marketFilter));
      setPage("markets");
      return;
    }
    if (ev.key.toLowerCase() === "r") { bootstrap(true); refreshMicrostructure({ force: true }); return; }
    if (ev.key.toLowerCase() === "t") {
      const current = THEMES.indexOf(document.documentElement.dataset.theme);
      changeTheme(THEMES[(current + 1) % THEMES.length]);
      return;
    }
    if (ev.key === "?") { document.getElementById("shortcutBtn")?.click(); }
  });

  window.addEventListener("resize", debounce(() => applyCockpitLayout({ save: false }), 120));

  document.addEventListener("visibilitychange", () => {
    apiSend("/api/markets/background", "POST", { background: document.hidden }).catch(() => {});
    syncMarketSubscriptions();
    if (!document.hidden) {
      updateClockText();
      renderCurrentView();
      if (state.page === "overview") {
        refreshMicrostructure();
        if (state.chartMode > 1 && multiChart) {
          multiChart.resyncAll((sym, iv, signal) => apiGet(deskHistoryPath(sym, iv, "chart", true), { signal }));
        } else if (deskChartReady) {
          silentResyncDeskKlines(null, { delayMs: 400 });
        }
      } else if (state.page === "portfolio" && state.activePortfolioId) {
        loadPortfolioSnapshot(state.activePortfolioId, { silent: true });
      }
    }
  });
}

// ── Init (Await C6 state BEFORE rendering so initial defaults never overwrite saved state — B5.1) ──
(async function init() {
  const root = document.documentElement;
  root.classList.toggle("inset-titlebar", Boolean(window.yxdkpDesktop?.insetTitleBar));
  try {
    const savedTheme = (await window.yxdkpDesktop?.getTheme()) ?? localStorage.getItem("yxdkp_theme");
    if (THEMES.includes(savedTheme)) root.dataset.theme = savedTheme;
  } catch {}
  const themeSel = document.getElementById("themeSelect");
  if (themeSel) themeSel.value = root.dataset.theme;

  // Restore full C6 workspace state (with one-time legacy v1 migration)
  const ws = await workspaceStore.load();
  state.deskSymbol = ws.ui.deskSymbol;
  state.deskInterval = ws.ui.deskInterval;
  state.preferredPerpInterval = ws.ui.preferredPerpInterval || ws.ui.deskInterval;
  state.deskShowVol = ws.ui.deskShowVol;
  state.deskShowBoll = ws.ui.deskShowBoll;
  state.deskShowMa = ws.ui.deskShowMa;
  state.deskShowRsi = ws.ui.deskShowRsi;
  state.density = ws.ui.density;
  state.tzMode = ws.ui.tzMode;
  state.audioEnabled = ws.ui.audioEnabled;
  state.tickerPaused = ws.ui.tickerPaused;
  state.tickerCustomSymbols = ws.ui.tickerCustomSymbols;
  state.portfolioPrivacy = ws.ui.portfolioPrivacy;
  state.portfolioFullPrecision = ws.ui.portfolioFullPrecision;
  state.matrixHiddenCols = ws.ui.matrixHiddenCols || [];
  state.alertNotifyPrefs = normalizeAlertNotifyPrefs(ws.ui.alertNotifyPrefs);

  state.activePreset = ws.layouts.activePreset;
  state.leftWidth = ws.layouts.leftWidth;
  state.rightWidth = ws.layouts.rightWidth;
  state.leftCollapsed = ws.layouts.leftCollapsed;
  state.rightCollapsed = ws.layouts.rightCollapsed;
  state.chartRatio = ws.layouts.chartRatio;
  state.customSplit = ws.layouts.customSplit;
  state.obExpanded = ws.layouts.obExpanded;
  state.chartMode = ws.layouts.chartMode;
  state.chartSync = { ...ws.layouts.chartSync };
  state.chartPanes = ws.layouts.chartPanes.map((p) => ({ ...p }));
  state.presets = {
    trading: { ...ws.layouts.presets.trading },
    research: { ...ws.layouts.presets.research },
    news: { ...ws.layouts.presets.news }
  };
  state.watchlistGroups = ws.watchlistGroups || [];
  state.watchlistGroupsCustomized = Boolean(ws.watchlistGroupsCustomized);
  state.newsSubscriptions = ws.newsPrefs.subscriptions || [];
  state.newsReadIds = new Set(ws.newsPrefs.readIds || []);
  state.newsShowOriginal = Boolean(ws.newsPrefs.showOriginal);
  state.newsImportance = ws.newsPrefs.importanceFilter || "all";
  state.scanPrefs = { ...state.scanPrefs, ...ws.scanPrefs };

  // Apply restored visual settings
  document.documentElement.dataset.density = state.density;
  const dSel1 = document.getElementById("densitySelect");
  const dSel2 = document.getElementById("densitySelectPop");
  const tzSel = document.getElementById("tzSelectPop");
  if (dSel1) dSel1.value = state.density;
  if (dSel2) dSel2.value = state.density;
  if (tzSel) tzSel.value = state.tzMode;

  document.querySelectorAll("#deskIntervals .iv-btn").forEach((b) => b.classList.toggle("active", b.dataset.div === state.deskInterval));
  document.getElementById("deskToggleVol")?.classList.toggle("active", state.deskShowVol);
  document.getElementById("deskToggleVol")?.setAttribute("aria-pressed", String(state.deskShowVol));
  document.getElementById("deskToggleMa")?.classList.toggle("active", state.deskShowMa);
  document.getElementById("deskToggleMa")?.setAttribute("aria-pressed", String(state.deskShowMa));
  document.getElementById("syncSymbolChk").checked = state.chartSync.symbol;
  document.getElementById("syncRangeChk").checked = state.chartSync.timeRange;
  document.getElementById("syncCrosshairChk").checked = state.chartSync.crosshair;

  // Restore saved scan form defaults
  const setVal = (id, val) => { const el = document.getElementById(id); if (el && val !== undefined) el.value = String(val); };
  setVal("scanScope", state.scanPrefs.scope);
  setVal("scanGroup", state.scanPrefs.group);
  setVal("scanScenario", state.scanPrefs.scenario);
  setVal("scanRange", state.scanPrefs.range);
  setVal("scanInterval", state.scanPrefs.interval);
  setVal("scanSort", state.scanPrefs.sort);
  setVal("scanMinScore", state.scanPrefs.minScore);
  setVal("scanSymbols", state.scanPrefs.symbols);
  const scanGrpWrap = document.getElementById("scanGroupWrap");
  if (scanGrpWrap) scanGrpWrap.hidden = state.scanPrefs.scope !== "group";

  // Restore news preference UI states
  const origBtn = document.getElementById("newsOrigToggle");
  if (origBtn) {
    origBtn.classList.toggle("active", state.newsShowOriginal);
    origBtn.setAttribute("aria-pressed", String(state.newsShowOriginal));
  }
  document.querySelectorAll("#newsTierTabs .mtab").forEach((b) => b.classList.toggle("active", b.dataset.newsTier === state.newsImportance));

  hydrateStaticIcons();
  bindSplitters();
  applyCockpitLayout({ save: false });
  startClock();
  bindEvents();

  // Read-only diagnostic handle for B8 leak/performance & QA verification
  window.__yxdkpDebug = {
    getStateSummary: () => ({
      page: state.page,
      deskSymbol: state.deskSymbol,
      deskInterval: state.deskEffectiveInterval,
      chartMode: state.chartMode,
      singleChartActive: Boolean(deskChart),
      multiChartCount: multiChart ? multiChart.getInstanceCount() : 0,
      leftCollapsed: state.leftCollapsed,
      rightCollapsed: state.rightCollapsed,
      marketStreamOnline,
      depthStreamLive,
      usesDesktopC6: workspaceStore.usesDesktopC6(),
      totalPerpetuals: state.totalPerpetuals
    }),
    getDeskChartState: () => deskChart?.getState() || null,
    getMultiChartStates: () => multiChart?.getPaneStates() || [],
    getSubscriptions: () => ({
      clientId: marketStreamHandle?.getClientId?.() || null,
      desired: getDesiredMarketSubscriptions(),
      synced: marketStreamHandle?.getDesiredSubscriptions?.() || null
    }),
    getAlertNotifyPrefs: () => ({ ...state.alertNotifyPrefs }),
    getWatchlistGroups: () => state.watchlistGroups.map((g) => ({ ...g, symbols: [...(g.symbols || [])] })),
    getScanPrefs: () => ({ ...state.scanPrefs }),
    getPortfolioHistory: () => state.portfolioHistory,
    getSignalHistory: () => state.signalHistory,
    getWorkspaceStoreState: () => workspaceStore.getState()
  };

  const hashPage = location.hash.replace("#", "");
  if (PAGES.includes(hashPage)) setPage(hashPage);

  // Connect live SSE stream immediately so market updates & kline/depth subscriptions don't wait on slow news/history bootstrap
  marketStreamHandle = connectMarketStream({
    getInitialSubscriptions: () => getDesiredMarketSubscriptions(),
    onHello: () => {
      depthStreamLive = false;
      syncMarketSubscriptions(true);
    },
    onMarket: (snap) => updateMarketsData(snap),
    onQuotes: (delta) => {
      if (!state.markets) return;
      updateMarketsData(mergeMarketQuotesDelta(state.markets, delta));
    },
    onMovers: (movers) => {
      if (!state.markets) return;
      state.markets = mergeMarketMovers(state.markets, movers);
      syncUniverseCount(movers);
      if (!document.hidden && state.page === "overview") scheduleRender();
    },
    onKline: (kline) => {
      if (!kline) return;
      const nowMs = calibratedNowMs();
      if (state.chartMode > 1 && multiChart) {
        multiChart.updateLiveKline(kline, nowMs);
        return;
      }
      if (!deskChartReady || !state.deskQuote) return;
      if (isDailyOnlyFxQuote(state.deskQuote, state.deskSupportedIntervals)) return;
      const targetIv = state.deskEffectiveInterval || state.deskInterval;
      if (doesKlineMatchTarget(kline, { quote: state.deskQuote, interval: targetIv })) {
        deskChart.updateLivePrice(kline, nowMs);
      }
    },
    onDepth: (depth) => {
      if (!depth?.orderBook || !state.deskQuote) return;
      const activeSym = String(state.deskQuote.futuresSymbol || state.deskQuote.symbol || "").toUpperCase();
      if (String(depth.symbol || "").toUpperCase() !== activeSym) return;
      depthStreamLive = true;
      state.lastMicrostructure = {
        ...(state.lastMicrostructure || {}),
        symbol: state.deskQuote.symbol,
        futuresSymbol: activeSym,
        supported: true,
        quote: state.deskQuote,
        orderBook: depth.orderBook,
        asOf: depth.asOf || new Date().toISOString(),
        status: depth.status || "live"
      };
      if (!document.hidden && state.page === "overview") {
        scheduleDepthRender();
      }
    },
    onAlert: PUBLIC_VIEW ? undefined : handleServerAlert,
    onStatus: (ok) => {
      marketStreamOnline = ok;
      if (!ok) depthStreamLive = false;
      if (!document.hidden) scheduleNonMarketHeaderRender();
    },
    onReconnect: () => {
      // B2.3 / Issue #1: Reconcile bars & re-sync subscriptions after reconnect while preserving user's pan/zoom/indicators/drawings
      syncMarketSubscriptions(true);
      if (state.chartMode > 1 && multiChart) {
        multiChart.resyncAll((sym, iv, signal) => apiGet(deskHistoryPath(sym, iv, "chart", true), { signal }));
      } else if (deskChartReady) {
        silentResyncDeskKlines(null, { delayMs: 500 });
      }
    }
  });

  await bootstrap(false);
  if (state.chartMode === 1 && deskGuard.currentSeq() === 0) {
    const options = { navigate: !PUBLIC_VIEW && state.page === "overview" };
    await selectDeskInstrument(state.deskSymbol, null, options);
    if (deskGuard.currentSeq() === 1 && !state.deskQuote && state.deskSymbol !== "bitcoin") {
      await selectDeskInstrument("bitcoin", null, options);
    }
  }
  if (state.chartMode > 1) {
    setChartMode(state.chartMode);
  }
  syncMarketSubscriptions();
  startMicroPolling();

  if (PUBLIC_VIEW) {
    periodicTimer = setInterval(() => {
      if (!marketStreamOnline && !document.hidden) bootstrap();
      if (!document.hidden) loadDeskNews(false);
    }, 60_000);
    return;
  }

  // B4.1: Unified 60s periodic refresh preserves news group + keyword search via loadNews()
  periodicTimer = setInterval(async () => {
    if (document.hidden) return;
    try {
      const [intel, sources] = await Promise.all([
        apiGet("/api/intelligence"),
        apiGet("/api/sources")
      ]);
      state.intel = intel;
      state.sources = sources.sources || [];
    } catch {}
    loadDeskNews(false);
    loadNews(false, { background: true });
    renderCurrentView();
  }, 60_000);
})();
