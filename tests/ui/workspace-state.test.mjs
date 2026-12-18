import test from "node:test";
import assert from "node:assert/strict";
import {
  buildDesktopC6Patch,
  clampLayoutForViewport,
  createWatchlistGroup,
  createWorkspacePersistence,
  deleteWatchlistGroup,
  dispatchClientAlertNotification,
  encodeDrawingForC6,
  evaluateNewsSubscriptions,
  mergeWorkspacePatch,
  moveSymbolToWatchlistGroup,
  moveWatchlistGroup,
  normalizeAlertNotifyPrefs,
  sanitizeWorkspaceState,
  renameWatchlistGroup,
  toServerAlertPreferences,
  WORKSPACE_SCHEMA_VERSION
} from "../../public/js/workspace-state.js";
import { DRAWINGS_STORAGE_KEY, UI_STATE_STORAGE_KEY } from "../../public/js/utils.js";

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    dump: () => Object.fromEntries(map.entries())
  };
}

test("B5.1 / C6: partial save preserves other partitions, single drawing clear leaves others intact, errors surface", async () => {
  let remoteDoc = {};
  let failNextSave = false;
  let saveCalls = 0;

  const desktopBridge = {
    async getWorkspaceState() {
      return structuredClone(remoteDoc);
    },
    async saveWorkspaceState(patch) {
      saveCalls += 1;
      if (failNextSave) {
        return { ok: false, error: "模拟磁盘写入拒绝" };
      }
      remoteDoc = mergeWorkspacePatch(remoteDoc, patch);
      return { ok: true };
    }
  };

  const errors = [];
  const storage = createMemoryStorage();
  const store = createWorkspacePersistence({
    desktopBridge,
    storage,
    onSaveError: (lbl, err) => errors.push(`${lbl}:${err.message}`)
  });

  await store.load();
  await store.savePatch({ layouts: { leftWidth: 340, rightCollapsed: true } });
  await store.saveDrawings("bitcoin:4h", { hlines: [95000], trends: [] });
  await store.saveDrawings("ethereum:1h", { hlines: [3500], trends: [] });

  // Verify partial merge did not clobber layouts when saving drawings
  assert.equal(remoteDoc.layouts.leftWidth, 340);
  assert.equal(remoteDoc.layouts.rightCollapsed, true);
  assert.deepEqual(store.getDrawings("bitcoin:4h").hlines, [95000]);
  assert.deepEqual(store.getDrawings("ethereum:1h").hlines, [3500]);

  // Clearing single symbol's drawings leaves other symbols intact
  await store.saveDrawings("bitcoin:4h", { hlines: [], trends: [] });
  assert.deepEqual(store.getDrawings("bitcoin:4h").hlines, []);
  assert.deepEqual(store.getDrawings("ethereum:1h").hlines, [3500]);

  // Simulate save failure: must return ok=false and notify error
  failNextSave = true;
  const failRes = await store.savePatch({ ui: { density: "compact" } });
  assert.equal(failRes.ok, false);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /模拟磁盘写入拒绝/);

  // Restart simulation on different origin (fresh empty localStorage, same desktopBridge)
  failNextSave = false;
  const store2 = createWorkspacePersistence({ desktopBridge, storage: createMemoryStorage() });
  const restored = await store2.load();
  assert.equal(restored.layouts.leftWidth, 340);
  assert.equal(restored.layouts.rightCollapsed, true);
  assert.deepEqual(store2.getDrawings("ethereum:1h").hlines, [3500]);
  assert.deepEqual(store2.getDrawings("bitcoin:4h").hlines, []);
  assert.ok(saveCalls >= 4);
});

test("B5.1: legacy v1 localStorage migrates once without repeating on second startup", async () => {
  let remoteDoc = {};
  let migrateWrites = 0;
  const desktopBridge = {
    async getWorkspaceState() { return structuredClone(remoteDoc); },
    async saveWorkspaceState(patch) {
      migrateWrites += 1;
      remoteDoc = mergeWorkspacePatch(remoteDoc, patch);
      return { ok: true };
    }
  };
  const legacyStorage = createMemoryStorage({
    [UI_STATE_STORAGE_KEY]: JSON.stringify({ deskSymbol: "solana", deskInterval: "1h", deskShowMa: false }),
    [DRAWINGS_STORAGE_KEY]: JSON.stringify({ "solana:1h": { hlines: [180], trends: [] } })
  });

  const s1 = createWorkspacePersistence({ desktopBridge, storage: legacyStorage });
  const loaded1 = await s1.load();
  assert.equal(loaded1.ui.deskSymbol, "solana");
  assert.equal(loaded1.ui.deskInterval, "1h");
  assert.equal(loaded1.ui.deskShowMa, false);
  assert.deepEqual(s1.getDrawings("solana:1h").hlines, [180]);
  assert.equal(migrateWrites, 1);

  // Second launch should NOT re-migrate or increment writes
  const s2 = createWorkspacePersistence({ desktopBridge, storage: legacyStorage });
  await s2.load();
  assert.equal(migrateWrites, 1);
});

test("C6 live contract (v2 unified): buildDesktopC6Patch emits top-level scanPrefs, watchlistGroups and array drawings", () => {
  const patch = buildDesktopC6Patch({
    ui: { density: "compact" },
    scanPrefs: { scope: "pins", minScore: 68 },
    watchlistGroups: [{ id: "g1", name: "验收组", color: "#F6C945", symbols: ["bitcoin"] }],
    layouts: { leftWidth: 322, presets: { trading: { leftWidth: 322 } } },
    drawings: {
      "bitcoin:4h": { hlines: [95000], trends: [] },
      "ethereum:1h": null
    }
  });
  const allowed = new Set([
    "schemaVersion",
    "ui",
    "layouts",
    "drawings",
    "presets",
    "watchlists",
    "watchlistGroups",
    "scanPrefs",
    "newsPrefs",
    "_deleteDrawings"
  ]);
  for (const k of Object.keys(patch)) {
    assert.ok(allowed.has(k), `Unexpected top-level C6 key: ${k}`);
  }
  assert.equal(patch.schemaVersion, WORKSPACE_SCHEMA_VERSION);
  assert.equal(patch.schemaVersion, 2);
  assert.equal(patch.scanPrefs.scope, "pins");
  assert.equal(patch.scanPrefs.minScore, 68);
  assert.equal(patch.ui.scanPrefs, undefined);
  assert.equal(patch.watchlistGroups[0].name, "验收组");
  assert.equal(patch.watchlists.groupsCustomized, true);
  assert.equal(patch.watchlists.groups, undefined);
  assert.ok(Array.isArray(patch.drawings["bitcoin:4h"]));
  assert.equal(patch.drawings["bitcoin:4h"][0].type, "hline");
  assert.equal(patch.drawings["bitcoin:4h"][0].price, 95000);
  assert.equal(patch.drawings["ethereum:1h"], null);
  assert.deepEqual(patch._deleteDrawings, ["ethereum:1h"]);
  assert.deepEqual(encodeDrawingForC6({ hlines: [], trends: [] }), null);
});

test("Issue #3: sanitizeWorkspaceState migrates legacy nested watchlists.groups & ui.scanPrefs while respecting explicit clear", () => {
  const migrated = sanitizeWorkspaceState({
    schemaVersion: 1,
    ui: { scanPrefs: { scope: "pins", minScore: 72, group: "metals" } },
    watchlists: { groups: [{ id: "legacy-1", name: "旧分组", color: "#5DA9E9", items: ["bitcoin", "xauusd"] }] }
  });
  assert.equal(migrated.schemaVersion, 2);
  assert.equal(migrated.scanPrefs.scope, "pins");
  assert.equal(migrated.scanPrefs.minScore, 72);
  assert.equal(migrated.scanPrefs.group, "metals");
  assert.equal(migrated.watchlistGroups.length, 1);
  assert.equal(migrated.watchlistGroups[0].name, "旧分组");
  assert.deepEqual(migrated.watchlistGroups[0].symbols, ["bitcoin", "xauusd"]);

  // Explicit empty clear must NOT resurrect legacy nested groups
  const cleared = sanitizeWorkspaceState({
    schemaVersion: 2,
    watchlistGroups: [],
    watchlists: { groupsCustomized: true, groups: [{ id: "stale", name: "不应复活", symbols: ["btc"] }] }
  });
  assert.equal(cleared.watchlistGroupsCustomized, true);
  assert.deepEqual(cleared.watchlistGroups, []);
});

test("Issue #4: alert notification preferences mapping and client channel dispatcher respect each channel independently", () => {
  assert.deepEqual(
    normalizeAlertNotifyPrefs({ osNotifyEnabled: false, soundEnabled: true, desktopBannerEnabled: false }),
    { desktop: false, sound: true, toast: false }
  );
  assert.deepEqual(
    toServerAlertPreferences({ desktop: false, sound: false, toast: true }),
    { osNotifyEnabled: false, soundEnabled: false, desktopBannerEnabled: true }
  );

  const payload = {
    alert: { id: "a1", symbol: "BTC", op: ">", threshold: 90000, triggerPrice: 91000, triggeredAt: "2026-04-01T00:00:00Z" },
    message: "BTC > 90000"
  };

  let sounds = 0;
  let toasts = 0;
  const r1 = dispatchClientAlertNotification(payload, {
    prefs: { desktop: true, sound: false, toast: true },
    recentKeys: new Map(),
    playSound: () => { sounds += 1; },
    showToast: () => { toasts += 1; }
  });
  assert.equal(r1.duplicate, false);
  assert.equal(r1.soundCalled, false);
  assert.equal(r1.toastCalled, true);
  assert.equal(sounds, 0);
  assert.equal(toasts, 1);
  assert.equal(r1.historyEntry.symbol, "BTC");

  sounds = 0;
  toasts = 0;
  const r2 = dispatchClientAlertNotification(payload, {
    prefs: { desktop: true, sound: true, toast: false },
    recentKeys: new Map(),
    playSound: () => { sounds += 1; },
    showToast: () => { toasts += 1; }
  });
  assert.equal(r2.soundCalled, true);
  assert.equal(r2.toastCalled, false);
  assert.equal(sounds, 1);
  assert.equal(toasts, 0);
  assert.equal(r2.historyEntry.symbol, "BTC");

  const dedupMap = new Map();
  sounds = 0;
  toasts = 0;
  dispatchClientAlertNotification(payload, {
    prefs: { desktop: true, sound: true, toast: true },
    recentKeys: dedupMap,
    nowMs: 1000,
    playSound: () => { sounds += 1; },
    showToast: () => { toasts += 1; }
  });
  const dup = dispatchClientAlertNotification(payload, {
    prefs: { desktop: true, sound: true, toast: true },
    recentKeys: dedupMap,
    nowMs: 2000,
    playSound: () => { sounds += 1; },
    showToast: () => { toasts += 1; }
  });
  assert.equal(dup.duplicate, true);
  assert.equal(sounds, 1);
  assert.equal(toasts, 1);
});

test("B6.1 / B6.3: clampLayoutForViewport keeps center chart usable across 960..1920 and 1180px breakpoint", () => {
  const narrow = clampLayoutForViewport({ leftWidth: 400, rightWidth: 400, chartRatio: 0.95 }, 960, 640);
  assert.equal(narrow.mode, "narrow");
  assert.ok(narrow.chartRatio <= 0.7);

  const justBelow = clampLayoutForViewport({ leftWidth: 320, rightWidth: 340 }, 1179, 800);
  assert.equal(justBelow.mode, "narrow");

  const justAbove = clampLayoutForViewport({ leftWidth: 360, rightWidth: 380, leftCollapsed: false, rightCollapsed: false }, 1181, 800);
  assert.equal(justAbove.mode, "medium");
  // Available side space = 1181 - 460 - 24 = 697; sum of visible sidebars must fit!
  const visibleSideW = (justAbove.leftCollapsed ? 0 : justAbove.leftWidth) + (justAbove.rightCollapsed ? 0 : justAbove.rightWidth);
  assert.ok(visibleSideW <= 1181 - 460);

  const wide = clampLayoutForViewport({ leftWidth: 300, rightWidth: 332, chartRatio: 0.62 }, 1920, 1080);
  assert.equal(wide.mode, "wide");
  assert.equal(wide.leftWidth, 300);
  assert.equal(wide.rightWidth, 332);
});

test("Trading layout grows the old default chart without rewriting a saved custom split", () => {
  const previous = {
    layouts: { activePreset: "trading", chartMode: 4, chartRatio: 0.62, leftWidth: 322, rightWidth: 330 },
    presets: { trading: { chartRatio: 0.56, chartMode: 1 } }
  };
  const { layouts } = sanitizeWorkspaceState(previous);
  assert.equal(layouts.chartRatio, 0.70);
  assert.equal(layouts.chartMode, 4);
  assert.equal(layouts.presets.trading.chartRatio, 0.70);
  assert.equal(sanitizeWorkspaceState({}).layouts.chartRatio, 0.70);
  for (const patch of [{ chartRatio: 0.64 }, { activePreset: "news" }, { customSplit: true }, { leftWidth: 340 }]) {
    const raw = { ...previous, layouts: { ...previous.layouts, ...patch } };
    assert.equal(sanitizeWorkspaceState(raw).layouts.chartRatio, raw.layouts.chartRatio);
  }
  assert.equal(clampLayoutForViewport(layouts, 1470, 923).chartRatio, 0.70);
  assert.ok(clampLayoutForViewport(layouts, 1280, 640).chartRatio < 0.64);
});

test("B7.3: watchlist groups CRUD preserves immutability and deletes cleanly", () => {
  let groups = [];
  const c1 = createWatchlistGroup(groups, { name: "加密", color: "#F6C945", symbols: ["bitcoin"] });
  groups = c1.groups;
  const c2 = createWatchlistGroup(groups, { name: "美股科技", color: "#5DA9E9", symbols: ["nvda"] });
  groups = c2.groups;

  groups = renameWatchlistGroup(groups, c1.id, "核心加密");
  assert.equal(groups[0].name, "核心加密");

  groups = moveWatchlistGroup(groups, c2.id, -1);
  assert.equal(groups[0].id, c2.id);

  groups = moveSymbolToWatchlistGroup(groups, "ethereum", c1.id);
  assert.deepEqual(groups.find((g) => g.id === c1.id).symbols, ["bitcoin", "ethereum"]);

  const del = deleteWatchlistGroup(groups, c1.id);
  assert.equal(del.removed.name, "核心加密");
  assert.equal(del.groups.length, 1);
});

test("B7.4: evaluateNewsSubscriptions counts one unread per matched item regardless of multiple keyword hits", () => {
  const items = [
    { id: "n1", title: "美联储与比特币共振走强", summary: "BTC 大涨", related: [{ symbol: "BTC" }] },
    { id: "n2", title: "国际原油小幅回落", summary: "WTI 震荡", related: [{ symbol: "WTI" }] }
  ];
  // Both "美联储" and "BTC" match n1 -> must count as 1 unread, NOT 2!
  const r1 = evaluateNewsSubscriptions(items, ["美联储", "BTC"], []);
  assert.equal(r1.unreadCount, 1);
  assert.deepEqual(r1.matchedById.get("n1").hitTerms, ["美联储", "btc"]);

  // After marking n1 read, unreadCount becomes 0
  const r2 = evaluateNewsSubscriptions(items, ["美联储", "BTC"], ["n1"]);
  assert.equal(r2.unreadCount, 0);
});
