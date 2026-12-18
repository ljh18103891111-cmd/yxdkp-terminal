/**
 * C6 Workspace State Persistence, Legacy Migration, Layout Clamping,
 * Workspace Presets, Watchlist Groups, and News Subscriptions (Pure Logic).
 *
 * Works seamlessly with Agent A's C6 bridge (`window.yxdkpDesktop.getWorkspaceState` /
 * `saveWorkspaceState`) when present, and falls back to localStorage (`yxdkp_workspace_state_v2`,
 * plus read-compatibility for `yxdkp_ui_state_v1` and `yxdkp_drawings_v1`) in browsers
 * or older v1.0.3 desktop builds.
 */

import { DRAWINGS_STORAGE_KEY, UI_STATE_STORAGE_KEY } from "./utils.js";
import { VALID_DENSITIES, VALID_INTERVALS, VALID_TZ_MODES } from "./format.js";

export const WORKSPACE_STORAGE_KEY = "yxdkp_workspace_state_v2";
export const WORKSPACE_SCHEMA_VERSION = 2;

export const DEFAULT_PRESETS = Object.freeze({
  trading: {
    id: "trading",
    name: "交易",
    description: "侧重盘口深度与逐笔成交",
    leftWidth: 322,
    rightWidth: 330,
    leftCollapsed: false,
    rightCollapsed: false,
    chartRatio: 0.70,
    chartMode: 1
  },
  research: {
    id: "research",
    name: "研究",
    description: "侧重主图分析与多周期对照",
    leftWidth: 272,
    rightWidth: 280,
    leftCollapsed: false,
    rightCollapsed: true,
    chartRatio: 0.72,
    chartMode: 2
  },
  news: {
    id: "news",
    name: "新闻",
    description: "侧重快讯电报与市场脉搏",
    leftWidth: 268,
    rightWidth: 420,
    leftCollapsed: false,
    rightCollapsed: false,
    chartRatio: 0.62,
    chartMode: 1
  }
});

export const WATCHLIST_GROUP_TEMPLATES = Object.freeze([
  { id: "grp-crypto", name: "加密", color: "#F6C945", symbols: ["bitcoin", "ethereum", "solana"] },
  { id: "grp-tech", name: "美股科技", color: "#5DA9E9", symbols: ["nvda", "spx"] },
  { id: "grp-metals", name: "贵金属", color: "#E8B949", symbols: ["xauusd"] },
  { id: "grp-energy", name: "能源", color: "#F08C4B", symbols: ["cl-f"] },
  { id: "grp-focus", name: "重点观察", color: "#23C99A", symbols: ["bitcoin", "xauusd", "nvda"] },
  { id: "grp-holdings", name: "持仓", color: "#B08CC0", symbols: [] }
]);

export function createDefaultWorkspaceState() {
  return {
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    migratedLegacyV1: false,
    ui: {
      deskSymbol: "bitcoin",
      deskInterval: "4h",
      preferredPerpInterval: "4h",
      deskShowVol: true,
      deskShowBoll: false,
      deskShowMa: true,
      deskShowRsi: false,
      density: "standard",
      tzMode: "local",
      audioEnabled: true,
      tickerPaused: false,
      tickerCustomSymbols: null, // null = default tickerTape instruments
      portfolioPrivacy: false,
      portfolioFullPrecision: false,
      matrixHiddenCols: [],
      alertNotifyPrefs: { desktop: true, sound: true, toast: true }
    },
    layouts: {
      activePreset: "trading",
      leftWidth: 322,
      rightWidth: 330,
      leftCollapsed: false,
      rightCollapsed: false,
      chartRatio: DEFAULT_PRESETS.trading.chartRatio,
      obExpanded: false,
      chartMode: 1, // 1 | 2 | 4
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
      }
    },
    drawings: {}, // key: `${symbolId}:${interval}` -> { hlines: number[], trends: [[p1, p2], ...] }
    watchlistGroups: [], // [{ id, name, color, symbols: string[] }]
    watchlistGroupsCustomized: false,
    newsPrefs: {
      subscriptions: [], // string[] keywords
      readIds: [], // string[] news IDs (capped at 400)
      showOriginal: false,
      importanceFilter: "all" // all | breaking | important
    },
    scanPrefs: {
      scope: "fast", // fast | loaded | pins | group | all | custom
      scenario: "baseline",
      range: "1y",
      interval: "1d",
      sort: "score",
      minScore: 0,
      group: "crypto",
      symbols: "",
      history: [] // up to 6 recent run summaries for comparison
    }
  };
}

function sanitizeDrawingEntry(rec) {
  if (!rec) return { hlines: [], trends: [] };
  // Support Agent A C6 array format: [{ type: "hline", price }, { type: "trend", points: [p1, p2] }]
  if (Array.isArray(rec)) {
    const hlines = [];
    const trends = [];
    for (const item of rec) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "hline" && Number.isFinite(Number(item.price))) {
        hlines.push(Number(item.price));
      } else if (item.type === "trend" && Array.isArray(item.points) && item.points.length === 2) {
        const [a, b] = item.points;
        if (Number.isFinite(Number(a?.time)) && Number.isFinite(Number(a?.value)) && Number.isFinite(Number(b?.time)) && Number.isFinite(Number(b?.value)) && Number(a.time) !== Number(b.time)) {
          const p1 = { time: Number(a.time), value: Number(a.value) };
          const p2 = { time: Number(b.time), value: Number(b.value) };
          trends.push(p1.time < p2.time ? [p1, p2] : [p2, p1]);
        }
      }
    }
    return { hlines: hlines.slice(-40), trends: trends.slice(-30) };
  }
  if (typeof rec !== "object") return { hlines: [], trends: [] };
  const hlines = Array.isArray(rec.hlines)
    ? rec.hlines.map(Number).filter((v) => Number.isFinite(v)).slice(-40)
    : [];
  const trends = Array.isArray(rec.trends)
    ? rec.trends
        .filter(
          (pts) =>
            Array.isArray(pts) &&
            pts.length === 2 &&
            Number.isFinite(Number(pts[0]?.time)) &&
            Number.isFinite(Number(pts[0]?.value)) &&
            Number.isFinite(Number(pts[1]?.time)) &&
            Number.isFinite(Number(pts[1]?.value)) &&
            Number(pts[0].time) !== Number(pts[1].time)
        )
        .map((pts) => {
          const p1 = { time: Number(pts[0].time), value: Number(pts[0].value) };
          const p2 = { time: Number(pts[1].time), value: Number(pts[1].value) };
          return p1.time < p2.time ? [p1, p2] : [p2, p1];
        })
        .slice(-30)
    : [];
  return { hlines, trends };
}

export function encodeDrawingForC6(rec) {
  const clean = sanitizeDrawingEntry(rec);
  const arr = [];
  for (const price of clean.hlines) arr.push({ type: "hline", price });
  for (const pts of clean.trends) arr.push({ type: "trend", points: pts });
  return arr.length > 0 ? arr : null;
}

/**
 * Translates an internal workspace patch into the unified C6 v2 partition schema.
 * Canonical top-level keys: schemaVersion, ui, layouts, drawings, presets,
 * watchlists, watchlistGroups, newsPrefs, scanPrefs, migratedLegacyV1, _deleteDrawings.
 */
export function buildDesktopC6Patch(patch) {
  const out = { schemaVersion: WORKSPACE_SCHEMA_VERSION };
  if (!patch || typeof patch !== "object") return out;

  if (patch.migratedLegacyV1 !== undefined) {
    out.migratedLegacyV1 = Boolean(patch.migratedLegacyV1);
  }
  if (patch.ui && typeof patch.ui === "object") {
    const cleanUi = { ...patch.ui };
    if (cleanUi.scanPrefs && typeof cleanUi.scanPrefs === "object") {
      out.scanPrefs = { ...cleanUi.scanPrefs };
      delete cleanUi.scanPrefs;
    }
    if (Object.keys(cleanUi).length) out.ui = cleanUi;
  }
  if (patch.scanPrefs && typeof patch.scanPrefs === "object") {
    out.scanPrefs = { ...(out.scanPrefs || {}), ...patch.scanPrefs };
  }
  if (patch.layouts && typeof patch.layouts === "object") {
    const { presets, ...restLay } = patch.layouts;
    if (Object.keys(restLay).length) out.layouts = restLay;
    if (presets && typeof presets === "object") out.presets = presets;
  }
  if (patch.presets && typeof patch.presets === "object") {
    out.presets = { ...(out.presets || {}), ...patch.presets };
  }
  if (Array.isArray(patch.watchlistGroups)) {
    out.watchlistGroups = patch.watchlistGroups;
    out.watchlists = { ...(patch.watchlists && typeof patch.watchlists === "object" ? patch.watchlists : {}), groupsCustomized: true };
    delete out.watchlists.groups;
  } else if (patch.watchlists && typeof patch.watchlists === "object") {
    if (Array.isArray(patch.watchlists.groups)) {
      out.watchlistGroups = patch.watchlists.groups;
      out.watchlists = { ...patch.watchlists, groupsCustomized: true };
      delete out.watchlists.groups;
    } else {
      out.watchlists = { ...patch.watchlists };
    }
  }
  if (patch.newsPrefs && typeof patch.newsPrefs === "object") {
    out.newsPrefs = patch.newsPrefs;
  }
  if (patch.drawings && typeof patch.drawings === "object") {
    const encDraw = {};
    const delKeys = [];
    for (const [k, v] of Object.entries(patch.drawings)) {
      if (!k) continue;
      if (v === null) {
        encDraw[k] = null;
        delKeys.push(k);
      } else {
        const arr = encodeDrawingForC6(v);
        if (arr === null) {
          encDraw[k] = null;
          delKeys.push(k);
        } else {
          encDraw[k] = arr;
        }
      }
    }
    if (Object.keys(encDraw).length) out.drawings = encDraw;
    if (delKeys.length) out._deleteDrawings = delKeys;
  }
  return out;
}

export function sanitizeWorkspaceState(raw) {
  const def = createDefaultWorkspaceState();
  if (!raw || typeof raw !== "object") return def;

  const uiIn = raw.ui && typeof raw.ui === "object" ? raw.ui : {};
  const layIn = raw.layouts && typeof raw.layouts === "object" ? raw.layouts : {};
  const presetsIn = raw.presets && typeof raw.presets === "object" ? raw.presets : (layIn.presets && typeof layIn.presets === "object" ? layIn.presets : {});
  const drawIn = raw.drawings && typeof raw.drawings === "object" && !Array.isArray(raw.drawings) ? raw.drawings : {};
  const newsIn = raw.newsPrefs && typeof raw.newsPrefs === "object" ? raw.newsPrefs : {};

  // Merge legacy ui.scanPrefs underneath canonical top-level scanPrefs so empty {} never shadows saved legacy values
  const legacyScanIn = uiIn.scanPrefs && typeof uiIn.scanPrefs === "object" ? uiIn.scanPrefs : {};
  const topScanIn = raw.scanPrefs && typeof raw.scanPrefs === "object" ? raw.scanPrefs : {};
  const scanIn = { ...legacyScanIn, ...topScanIn };

  // Distinguish "never set" vs "explicitly cleared" while staying compatible with legacy watchlists.groups
  const hasExplicitCustomizedFlag = Boolean(raw.watchlistGroupsCustomized || raw.watchlists?.groupsCustomized);
  const topGroups = Array.isArray(raw.watchlistGroups) ? raw.watchlistGroups : null;
  const legacyGroups = Array.isArray(raw.watchlists?.groups) ? raw.watchlists.groups : null;
  let rawGroups = [];
  if (hasExplicitCustomizedFlag) {
    rawGroups = topGroups || [];
  } else if (topGroups && topGroups.length > 0) {
    rawGroups = topGroups;
  } else if (legacyGroups && legacyGroups.length > 0) {
    rawGroups = legacyGroups;
  }
  const watchlistGroupsCustomized = Boolean(
    hasExplicitCustomizedFlag ||
    (topGroups && topGroups.length > 0) ||
    (legacyGroups && legacyGroups.length > 0)
  );

  const ivSet = new Set(VALID_INTERVALS);
  const densSet = new Set(VALID_DENSITIES);
  const tzSet = new Set(VALID_TZ_MODES);

  const drawings = {};
  for (const [k, v] of Object.entries(drawIn)) {
    if (!k || v === null) continue;
    const clean = sanitizeDrawingEntry(v);
    if (clean.hlines.length || clean.trends.length) drawings[k] = clean;
  }

  const presets = {
    trading: { ...DEFAULT_PRESETS.trading, ...(presetsIn?.trading || {}) },
    research: { ...DEFAULT_PRESETS.research, ...(presetsIn?.research || {}) },
    news: { ...DEFAULT_PRESETS.news, ...(presetsIn?.news || {}) }
  };

  // Old trading workspaces started at 62%, but their reset preset used 56%.
  // Only upgrade that original geometry. Preserve explicitly saved split positions.
  const isStockWidth = (layout) =>
    (layout.leftWidth ?? 322) === 322 && (layout.rightWidth ?? 330) === 330;
  const legacyTrading = presets.trading.chartRatio === 0.56 && isStockWidth(presets.trading)
    && !presets.trading.customSplit && presets.trading.chartMode === 1;
  if (legacyTrading) presets.trading.chartRatio = DEFAULT_PRESETS.trading.chartRatio;
  const useNewSplit = (layIn.activePreset ?? "trading") === "trading" && !layIn.customSplit
    && isStockWidth(layIn) && (legacyTrading || !presetsIn.trading)
    && [0.56, 0.62].includes(layIn.chartRatio);

  const chartPanes = Array.isArray(layIn.chartPanes) && layIn.chartPanes.length >= 4
    ? layIn.chartPanes.slice(0, 4).map((p, idx) => ({
        symbol: typeof p?.symbol === "string" && p.symbol.trim() ? p.symbol.trim().slice(0, 60) : def.layouts.chartPanes[idx].symbol,
        interval: ivSet.has(p?.interval) ? p.interval : def.layouts.chartPanes[idx].interval
      }))
    : def.layouts.chartPanes.map((p) => ({ ...p }));

  const watchlistGroups = Array.isArray(rawGroups)
    ? rawGroups
        .filter((g) => g && typeof g === "object" && typeof g.id === "string" && typeof g.name === "string")
        .slice(0, 24)
        .map((g) => {
          const rawSyms = Array.isArray(g.symbols) ? g.symbols : (Array.isArray(g.items) ? g.items : []);
          return {
            id: g.id.trim().slice(0, 40),
            name: g.name.trim().slice(0, 24) || "未命名分组",
            color: typeof g.color === "string" && /^#[0-9a-fA-F]{3,8}$/.test(g.color) ? g.color : "#F6C945",
            symbols: Array.from(new Set(rawSyms.map((s) => String(s).trim()).filter(Boolean))).slice(0, 60)
          };
        })
    : [];

  return {
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    migratedLegacyV1: Boolean(raw.migratedLegacyV1 || uiIn.migratedLegacyV1 || raw.migratedFrom?.["localStorage-v1"]),
    ui: {
      deskSymbol: typeof uiIn.deskSymbol === "string" && uiIn.deskSymbol.trim() ? uiIn.deskSymbol.trim().slice(0, 60) : def.ui.deskSymbol,
      deskInterval: ivSet.has(uiIn.deskInterval) ? uiIn.deskInterval : def.ui.deskInterval,
      preferredPerpInterval: ivSet.has(uiIn.preferredPerpInterval) ? uiIn.preferredPerpInterval : (ivSet.has(uiIn.deskInterval) ? uiIn.deskInterval : def.ui.preferredPerpInterval),
      deskShowVol: typeof uiIn.deskShowVol === "boolean" ? uiIn.deskShowVol : def.ui.deskShowVol,
      deskShowBoll: typeof uiIn.deskShowBoll === "boolean" ? uiIn.deskShowBoll : def.ui.deskShowBoll,
      deskShowMa: typeof uiIn.deskShowMa === "boolean" ? uiIn.deskShowMa : def.ui.deskShowMa,
      deskShowRsi: typeof uiIn.deskShowRsi === "boolean" ? uiIn.deskShowRsi : def.ui.deskShowRsi,
      density: densSet.has(uiIn.density) ? uiIn.density : def.ui.density,
      tzMode: tzSet.has(uiIn.tzMode) ? uiIn.tzMode : def.ui.tzMode,
      audioEnabled: typeof uiIn.audioEnabled === "boolean" ? uiIn.audioEnabled : def.ui.audioEnabled,
      tickerPaused: typeof uiIn.tickerPaused === "boolean" ? uiIn.tickerPaused : def.ui.tickerPaused,
      tickerCustomSymbols: Array.isArray(uiIn.tickerCustomSymbols)
        ? Array.from(new Set(uiIn.tickerCustomSymbols.map((s) => String(s).trim()).filter(Boolean))).slice(0, 40)
        : null,
      portfolioPrivacy: typeof uiIn.portfolioPrivacy === "boolean" ? uiIn.portfolioPrivacy : def.ui.portfolioPrivacy,
      portfolioFullPrecision: typeof uiIn.portfolioFullPrecision === "boolean" ? uiIn.portfolioFullPrecision : def.ui.portfolioFullPrecision,
      matrixHiddenCols: Array.isArray(uiIn.matrixHiddenCols) ? uiIn.matrixHiddenCols.map(String).slice(0, 20) : [],
      alertNotifyPrefs: {
        desktop: uiIn.alertNotifyPrefs?.desktop !== false,
        sound: uiIn.alertNotifyPrefs?.sound !== false,
        toast: uiIn.alertNotifyPrefs?.toast !== false
      }
    },
    layouts: {
      activePreset: ["trading", "research", "news"].includes(layIn.activePreset) ? layIn.activePreset : "trading",
      leftWidth: Number.isFinite(Number(layIn.leftWidth)) ? Math.min(460, Math.max(220, Number(layIn.leftWidth))) : def.layouts.leftWidth,
      rightWidth: Number.isFinite(Number(layIn.rightWidth)) ? Math.min(500, Math.max(240, Number(layIn.rightWidth))) : def.layouts.rightWidth,
      leftCollapsed: Boolean(layIn.leftCollapsed),
      rightCollapsed: Boolean(layIn.rightCollapsed),
      chartRatio: !useNewSplit && Number.isFinite(Number(layIn.chartRatio))
        ? Math.min(0.82, Math.max(0.36, Number(layIn.chartRatio))) : def.layouts.chartRatio,
      customSplit: Boolean(layIn.customSplit),
      obExpanded: Boolean(layIn.obExpanded),
      chartMode: [1, 2, 4].includes(Number(layIn.chartMode)) ? Number(layIn.chartMode) : 1,
      chartSync: {
        symbol: Boolean(layIn.chartSync?.symbol),
        timeRange: Boolean(layIn.chartSync?.timeRange),
        crosshair: Boolean(layIn.chartSync?.crosshair)
      },
      chartPanes,
      presets
    },
    drawings,
    watchlistGroups,
    watchlistGroupsCustomized,
    newsPrefs: {
      subscriptions: Array.isArray(newsIn.subscriptions)
        ? Array.from(new Set(newsIn.subscriptions.map((s) => String(s).trim()).filter(Boolean))).slice(0, 30)
        : [],
      readIds: Array.isArray(newsIn.readIds)
        ? Array.from(new Set(newsIn.readIds.map(String).filter(Boolean))).slice(-400)
        : [],
      showOriginal: Boolean(newsIn.showOriginal),
      importanceFilter: ["all", "breaking", "important"].includes(newsIn.importanceFilter) ? newsIn.importanceFilter : "all"
    },
    scanPrefs: {
      scope: ["fast", "loaded", "pins", "group", "all", "custom"].includes(scanIn.scope) ? scanIn.scope : "fast",
      scenario: typeof scanIn.scenario === "string" ? scanIn.scenario : "baseline",
      range: ["1y", "2y", "5y"].includes(scanIn.range) ? scanIn.range : "1y",
      interval: ["1d", "1w"].includes(scanIn.interval) ? scanIn.interval : "1d",
      sort: typeof scanIn.sort === "string" ? scanIn.sort : "score",
      minScore: Number.isFinite(Number(scanIn.minScore)) ? Math.max(0, Math.min(100, Number(scanIn.minScore))) : 0,
      group: typeof scanIn.group === "string" ? scanIn.group : "crypto",
      symbols: typeof scanIn.symbols === "string" ? scanIn.symbols.slice(0, 200) : "",
      history: Array.isArray(scanIn.history) ? scanIn.history.slice(0, 6) : []
    }
  };
}

/**
 * Deep partial merge for C6 partitioned workspace state patches.
 * An explicit `null` value for a drawing key deletes that key cleanly without affecting other keys.
 */
export function mergeWorkspacePatch(current, patch) {
  const base = sanitizeWorkspaceState(current);
  if (!patch || typeof patch !== "object") return base;

  const next = {
    ...base,
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    migratedLegacyV1: patch.migratedLegacyV1 !== undefined ? Boolean(patch.migratedLegacyV1) : base.migratedLegacyV1
  };

  if (patch.ui && typeof patch.ui === "object") {
    next.ui = {
      ...base.ui,
      ...patch.ui,
      alertNotifyPrefs: patch.ui.alertNotifyPrefs
        ? { ...base.ui.alertNotifyPrefs, ...patch.ui.alertNotifyPrefs }
        : base.ui.alertNotifyPrefs
    };
  }

  if (patch.layouts && typeof patch.layouts === "object") {
    next.layouts = {
      ...base.layouts,
      ...patch.layouts,
      chartSync: patch.layouts.chartSync
        ? { ...base.layouts.chartSync, ...patch.layouts.chartSync }
        : base.layouts.chartSync,
      presets: patch.layouts.presets
        ? {
            trading: { ...base.layouts.presets.trading, ...(patch.layouts.presets.trading || {}) },
            research: { ...base.layouts.presets.research, ...(patch.layouts.presets.research || {}) },
            news: { ...base.layouts.presets.news, ...(patch.layouts.presets.news || {}) }
          }
        : base.layouts.presets
    };
  }

  if (patch.drawings && typeof patch.drawings === "object") {
    const nextDraw = { ...base.drawings };
    for (const [k, v] of Object.entries(patch.drawings)) {
      if (!k) continue;
      if (v === null) {
        delete nextDraw[k];
      } else {
        const clean = sanitizeDrawingEntry(v);
        if (clean.hlines.length === 0 && clean.trends.length === 0) delete nextDraw[k];
        else nextDraw[k] = clean;
      }
    }
    next.drawings = nextDraw;
  }

  if (Array.isArray(patch.watchlistGroups)) {
    next.watchlistGroups = patch.watchlistGroups;
    next.watchlistGroupsCustomized = true;
  } else if (patch.watchlists && Array.isArray(patch.watchlists.groups)) {
    next.watchlistGroups = patch.watchlists.groups;
    next.watchlistGroupsCustomized = true;
  }

  if (patch.newsPrefs && typeof patch.newsPrefs === "object") {
    next.newsPrefs = { ...base.newsPrefs, ...patch.newsPrefs };
  }

  if (patch.scanPrefs && typeof patch.scanPrefs === "object") {
    next.scanPrefs = { ...base.scanPrefs, ...patch.scanPrefs };
  } else if (patch.ui && typeof patch.ui.scanPrefs === "object") {
    next.scanPrefs = { ...base.scanPrefs, ...patch.ui.scanPrefs };
  }

  return sanitizeWorkspaceState(next);
}

/**
 * Reads legacy v1 localStorage keys (`yxdkp_ui_state_v1`, `yxdkp_drawings_v1`) once for migration.
 */
export function readLegacyLocalStorage(storage) {
  if (!storage) return null;
  try {
    const rawUi = storage.getItem(UI_STATE_STORAGE_KEY);
    const rawDraw = storage.getItem(DRAWINGS_STORAGE_KEY);
    if (!rawUi && !rawDraw) return null;
    const patch = {};
    if (rawUi) {
      const ui = JSON.parse(rawUi);
      if (ui && typeof ui === "object") patch.ui = ui;
    }
    if (rawDraw) {
      const dr = JSON.parse(rawDraw);
      if (dr && typeof dr === "object" && !Array.isArray(dr)) patch.drawings = dr;
    }
    return Object.keys(patch).length ? patch : null;
  } catch {
    return null;
  }
}

/**
 * Creates a unified workspace persistence manager prioritizing C6 desktop IPC
 * with safe localStorage fallback, one-time legacy migration, and error reporting.
 */
export function createWorkspacePersistence({
  desktopBridge = typeof window !== "undefined" ? window.yxdkpDesktop : null,
  storage = typeof localStorage !== "undefined" ? localStorage : null,
  onSaveError = null
} = {}) {
  let current = createDefaultWorkspaceState();
  let loaded = false;
  let lastError = null;

  const hasDesktopC6 = () =>
    Boolean(
      desktopBridge &&
      typeof desktopBridge.getWorkspaceState === "function" &&
      typeof desktopBridge.saveWorkspaceState === "function"
    );

  function readLocalV2() {
    if (!storage) return null;
    try {
      const raw = storage.getItem(WORKSPACE_STORAGE_KEY);
      if (!raw) return null;
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  function writeLocalV2(stateObj) {
    if (!storage) return { ok: true };
    try {
      storage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(stateObj));
      // Keep v1 keys mirrored for backwards read compatibility
      storage.setItem(UI_STATE_STORAGE_KEY, JSON.stringify({
        deskSymbol: stateObj.ui.deskSymbol,
        deskInterval: stateObj.ui.deskInterval,
        deskShowVol: stateObj.ui.deskShowVol,
        deskShowBoll: stateObj.ui.deskShowBoll,
        deskShowMa: stateObj.ui.deskShowMa,
        deskShowRsi: stateObj.ui.deskShowRsi
      }));
      storage.setItem(DRAWINGS_STORAGE_KEY, JSON.stringify(stateObj.drawings || {}));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err?.message || "浏览器本地存储写入失败" };
    }
  }

  return {
    isLoaded: () => loaded,
    usesDesktopC6: hasDesktopC6,
    getState: () => current,
    getLastError: () => lastError,

    async load() {
      let base = null;
      if (hasDesktopC6()) {
        try {
          const remote = await desktopBridge.getWorkspaceState();
          if (remote && typeof remote === "object") {
            base = sanitizeWorkspaceState(remote);
          }
        } catch (err) {
          lastError = err?.message || "读取桌面工作区状态失败";
          onSaveError?.("恢复工作区状态失败", err);
        }
      }

      if (!base) {
        const local = readLocalV2();
        base = local ? sanitizeWorkspaceState(local) : createDefaultWorkspaceState();
      }

      // One-time legacy migration when not yet migrated
      if (!base.migratedLegacyV1) {
        const legacy = readLegacyLocalStorage(storage);
        if (legacy) {
          const merged = mergeWorkspacePatch(base, { ...legacy, migratedLegacyV1: true });
          const hadRemoteDrawings = Object.keys(base.drawings || {}).length > 0;
          if (hadRemoteDrawings) {
            merged.drawings = { ...(legacy.drawings || {}), ...base.drawings };
          }
          base = sanitizeWorkspaceState(merged);
          if (hasDesktopC6()) {
            try {
              const encDrawings = {};
              for (const [k, v] of Object.entries(base.drawings || {})) {
                const arr = encodeDrawingForC6(v);
                if (arr) encDrawings[k] = arr;
              }
              if (typeof desktopBridge.migrateWorkspaceState === "function") {
                await desktopBridge.migrateWorkspaceState({
                  migrationKey: "localStorage-v1",
                  ui: { ...base.ui, migratedLegacyV1: true },
                  drawings: encDrawings
                });
              } else {
                await desktopBridge.saveWorkspaceState(buildDesktopC6Patch({ ui: { ...base.ui, migratedLegacyV1: true }, drawings: base.drawings }));
              }
            } catch {}
          } else {
            writeLocalV2(base);
          }
        } else if (hasDesktopC6() && Object.keys(base.drawings || {}).length > 0) {
          base.migratedLegacyV1 = true;
        }
      }

      current = base;
      loaded = true;
      return current;
    },

    async savePatch(patch) {
      const next = mergeWorkspacePatch(current, patch);
      current = next;
      lastError = null;

      if (hasDesktopC6()) {
        try {
          const c6Patch = buildDesktopC6Patch(patch);
          const res = await desktopBridge.saveWorkspaceState(c6Patch);
          if (res && res.ok === false) {
            const err = new Error(res.error || "桌面工作区保存被拒绝");
            lastError = err.message;
            onSaveError?.("保存工作区状态失败", err);
            return { ok: false, error: err.message };
          }
          writeLocalV2(current);
          return { ok: true, state: current };
        } catch (err) {
          lastError = err?.message || "保存工作区状态失败";
          onSaveError?.("保存工作区状态失败", err);
          return { ok: false, error: lastError };
        }
      }

      const localRes = writeLocalV2(current);
      if (!localRes.ok) {
        lastError = localRes.error;
        onSaveError?.("保存工作区状态失败", new Error(localRes.error));
        return localRes;
      }
      return { ok: true, state: current };
    },

    getDrawings(symbolKey) {
      if (!symbolKey) return { hlines: [], trends: [] };
      const exact = current.drawings?.[symbolKey];
      if (exact) return sanitizeDrawingEntry(exact);
      // Fallback: check bare symbol id if legacy key was saved without interval
      const bare = String(symbolKey).split(":")[0];
      if (bare && bare !== symbolKey && current.drawings?.[bare]) {
        return sanitizeDrawingEntry(current.drawings[bare]);
      }
      return { hlines: [], trends: [] };
    },

    async saveDrawings(symbolKey, drawings) {
      if (!symbolKey) return { ok: true };
      const clean = sanitizeDrawingEntry(drawings);
      const val = clean.hlines.length === 0 && clean.trends.length === 0 ? null : clean;
      return this.savePatch({ drawings: { [symbolKey]: val } });
    }
  };
}

/**
 * Clamps saved cockpit layout sizes cleanly against the current viewport dimensions
 * so the center chart is never crushed to zero width or height.
 */
export function clampLayoutForViewport(layout, vw = 1440, vh = 900) {
  const minCenterW = 460;
  const minLeftW = 220;
  const maxLeftW = 440;
  const minRightW = 250;
  const maxRightW = 480;
  const minChartH = 240;
  const minMicroH = 206;

  const isNarrow = vw <= 1180;
  const isMedium = vw > 1180 && vw <= 1320;

  let leftCollapsed = Boolean(layout?.leftCollapsed);
  let rightCollapsed = Boolean(layout?.rightCollapsed);
  let leftWidth = Math.min(maxLeftW, Math.max(minLeftW, Number(layout?.leftWidth) || 300));
  let rightWidth = Math.min(maxRightW, Math.max(minRightW, Number(layout?.rightWidth) || 332));

  if (!isNarrow) {
    if (isMedium && layout?.rightCollapsed === undefined) {
      rightCollapsed = true;
    }
    const availSide = Math.max(0, vw - minCenterW - 24);
    const activeLeft = leftCollapsed ? 0 : leftWidth;
    const activeRight = rightCollapsed ? 0 : rightWidth;
    if (activeLeft + activeRight > availSide) {
      if (!rightCollapsed && availSide < minLeftW + minRightW) {
        rightCollapsed = true;
        leftWidth = Math.min(leftWidth, Math.max(minLeftW, availSide));
      } else if (!leftCollapsed && !rightCollapsed) {
        const scale = availSide / (activeLeft + activeRight);
        leftWidth = Math.max(minLeftW, Math.floor(leftWidth * scale));
        rightWidth = Math.max(minRightW, Math.floor(rightWidth * scale));
      } else if (!leftCollapsed) {
        leftWidth = Math.max(minLeftW, Math.min(leftWidth, availSide));
      } else if (!rightCollapsed) {
        rightWidth = Math.max(minRightW, Math.min(rightWidth, availSide));
      }
    }
  }

  const availH = Math.max(minChartH + minMicroH, vh - 88);
  let chartRatio = Number.isFinite(Number(layout?.chartRatio)) ? Number(layout.chartRatio) : DEFAULT_PRESETS.trading.chartRatio;
  const minRatio = minChartH / availH;
  const maxRatio = 1 - minMicroH / availH;
  chartRatio = Math.min(Math.max(chartRatio, minRatio), Math.max(minRatio, maxRatio));

  return {
    mode: isNarrow ? "narrow" : (isMedium ? "medium" : "wide"),
    leftWidth,
    rightWidth,
    leftCollapsed,
    rightCollapsed,
    chartRatio: Number(chartRatio.toFixed(4))
  };
}

/**
 * Watchlist group helper operations (pure, immutable).
 */
export function createWatchlistGroup(groups, { name, color = "#F6C945", symbols = [] }) {
  const cleanName = String(name || "").trim().slice(0, 24);
  if (!cleanName) throw new Error("分组名称不能为空");
  const id = `grp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const next = [
    ...(groups || []),
    { id, name: cleanName, color, symbols: Array.from(new Set(symbols)) }
  ];
  return { id, groups: next };
}

export function renameWatchlistGroup(groups, groupId, nextName, nextColor = null) {
  const cleanName = String(nextName || "").trim().slice(0, 24);
  if (!cleanName) throw new Error("分组名称不能为空");
  return (groups || []).map((g) =>
    g.id === groupId ? { ...g, name: cleanName, color: nextColor || g.color } : g
  );
}

export function moveWatchlistGroup(groups, groupId, delta) {
  const list = [...(groups || [])];
  const idx = list.findIndex((g) => g.id === groupId);
  const target = idx + delta;
  if (idx < 0 || target < 0 || target >= list.length) return list;
  const [item] = list.splice(idx, 1);
  list.splice(target, 0, item);
  return list;
}

export function moveSymbolToWatchlistGroup(groups, symbolId, targetGroupId, { sourceGroupId = null } = {}) {
  const sym = String(symbolId || "").trim();
  if (!sym) return groups || [];
  return (groups || []).map((g) => {
    let syms = [...(g.symbols || [])];
    if (sourceGroupId && g.id === sourceGroupId && g.id !== targetGroupId) {
      syms = syms.filter((s) => s !== sym);
    }
    if (g.id === targetGroupId && !syms.includes(sym)) {
      syms.push(sym);
    }
    return { ...g, symbols: syms };
  });
}

export function removeSymbolFromWatchlistGroup(groups, groupId, symbolId) {
  return (groups || []).map((g) =>
    g.id === groupId ? { ...g, symbols: (g.symbols || []).filter((s) => s !== symbolId) } : g
  );
}

export function deleteWatchlistGroup(groups, groupId) {
  const removed = (groups || []).find((g) => g.id === groupId) || null;
  const next = (groups || []).filter((g) => g.id !== groupId);
  return { removed, groups: next };
}

/**
 * Evaluates news keyword subscriptions and returns matched unread items (each matched item counted ONCE).
 */
export function evaluateNewsSubscriptions(items, subscriptions = [], readIds = []) {
  const subs = (subscriptions || []).map((s) => String(s || "").trim().toLowerCase()).filter(Boolean);
  const readSet = new Set(readIds || []);
  const matchedById = new Map();
  let unreadCount = 0;

  for (const item of items || []) {
    if (!item || !item.id) continue;
    const hay = `${item.title || ""} ${item.titleOriginal || ""} ${item.summary || ""} ${(item.related || []).map((r) => r.symbol).join(" ")}`.toLowerCase();
    const hitTerms = subs.filter((kw) => hay.includes(kw));
    if (hitTerms.length > 0 && !matchedById.has(item.id)) {
      const isRead = readSet.has(item.id);
      matchedById.set(item.id, { id: item.id, hitTerms, isRead });
      if (!isRead) unreadCount += 1;
    }
  }
  return { matchedById, unreadCount };
}

/**
 * Normalizes alert notification channel preferences from either server canonical keys
 * (`osNotifyEnabled`, `soundEnabled`, `desktopBannerEnabled`) or frontend keys (`desktop`, `sound`, `toast`).
 */
export function normalizeAlertNotifyPrefs(raw, fallback = { desktop: true, sound: true, toast: true }) {
  const base = {
    desktop: fallback?.desktop !== false,
    sound: fallback?.sound !== false,
    toast: fallback?.toast !== false
  };
  if (!raw || typeof raw !== "object") return base;
  const desktopVal = raw.osNotifyEnabled !== undefined ? raw.osNotifyEnabled : raw.desktop;
  const soundVal = raw.soundEnabled !== undefined ? raw.soundEnabled : raw.sound;
  const toastVal = raw.desktopBannerEnabled !== undefined ? raw.desktopBannerEnabled : raw.toast;
  return {
    desktop: desktopVal !== undefined ? Boolean(desktopVal) : base.desktop,
    sound: soundVal !== undefined ? Boolean(soundVal) : base.sound,
    toast: toastVal !== undefined ? Boolean(toastVal) : base.toast
  };
}

/**
 * Maps frontend alert notification toggles to `/api/persist/alert-preferences` canonical fields.
 */
export function toServerAlertPreferences(uiPrefs) {
  const norm = normalizeAlertNotifyPrefs(uiPrefs);
  return {
    osNotifyEnabled: norm.desktop,
    soundEnabled: norm.sound,
    desktopBannerEnabled: norm.toast
  };
}

/**
 * Pure, deduplicated client-side alert notification channel dispatcher (Issue #4).
 * Always produces the alert history entry; invokes `playSound` and `showToast` strictly per channel preferences.
 */
export function dispatchClientAlertNotification(
  payload,
  {
    prefs = { desktop: true, sound: true, toast: true },
    audioEnabled = true,
    recentKeys = new Map(),
    nowMs = Date.now(),
    playSound = null,
    showToast = null
  } = {}
) {
  if (!payload || typeof payload !== "object") {
    return { duplicate: false, soundCalled: false, toastCalled: false, historyEntry: null };
  }
  const eventKey = `${payload.alert?.id || payload.quote?.id || "al"}:${payload.alert?.triggeredAt || payload.triggeredAt || payload.alert?.triggerPrice || ""}`;
  for (const [k, ts] of recentKeys.entries()) {
    if (nowMs - ts > 10_000) recentKeys.delete(k);
  }
  if (recentKeys.has(eventKey)) {
    return { duplicate: true, soundCalled: false, toastCalled: false, historyEntry: null };
  }
  recentKeys.set(eventKey, nowMs);

  const sym = payload.quote?.symbol || payload.alert?.symbol || "";
  const rule = payload.alert
    ? (payload.alert.op === "+%" || payload.alert.op === "-%"
      ? `24h ${payload.alert.op} ${payload.alert.threshold}%`
      : `${payload.alert.op} ${payload.alert.threshold}`)
    : "";
  const message = payload.message || `${sym} 触发价格穿越预警`;
  const historyEntry = {
    id: payload.historyEntry?.id || `${eventKey}-${nowMs}`,
    alertId: payload.alert?.id || null,
    symbol: sym,
    rule,
    triggerPrice: payload.alert?.triggerPrice ?? payload.quote?.price ?? null,
    triggeredAt: payload.alert?.triggeredAt || payload.triggeredAt || new Date(nowMs).toISOString(),
    message,
    notification: payload.notification || null,
    note: "实时触发"
  };

  // Merge user's active preferences (payload.preferences is fallback only when client prefs omitted)
  const effectivePrefs = normalizeAlertNotifyPrefs(prefs, normalizeAlertNotifyPrefs(payload.preferences));
  let soundCalled = false;
  let toastCalled = false;

  if (audioEnabled !== false && effectivePrefs.sound !== false) {
    soundCalled = true;
    playSound?.(payload, historyEntry);
  }
  if (effectivePrefs.toast !== false) {
    toastCalled = true;
    showToast?.(`预警触发: ${sym}`, message, historyEntry);
  }

  return { duplicate: false, soundCalled, toastCalled, historyEntry };
}
