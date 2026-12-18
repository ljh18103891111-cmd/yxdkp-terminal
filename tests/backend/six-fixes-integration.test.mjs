import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../../server.mjs";
import { WorkspaceStore } from "../../electron/workspace-store.mjs";
import {
  createWatchlistGroup,
  createWorkspacePersistence,
  dispatchClientAlertNotification,
  moveWatchlistGroup,
  normalizeAlertNotifyPrefs,
  renameWatchlistGroup,
  toServerAlertPreferences
} from "../../public/js/workspace-state.js";
import {
  normalizePortfolioHistorySeries,
  renderPnlCalendarHtml
} from "../../public/js/portfolio-analytics.js";
import { applyLivePriceTick } from "../../public/js/charts.js";
import {
  buildScanScopeSummary,
  formatSignalTrackRecord,
  normalizeSignalHistory
} from "../../public/js/views.js";
import { doesKlineMatchTarget } from "../../public/js/api.js";

function makeJsonRes(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map(),
    async json() { return data; },
    async text() { return JSON.stringify(data); }
  };
}

class MockWs {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.closed = false;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    queueMicrotask(() => {
      if (!this.closed) {
        this.readyState = 1;
        this.onopen?.({ type: "open" });
      }
    });
  }
  emit(obj) {
    if (!this.closed) this.onmessage?.({ data: JSON.stringify(obj) });
  }
  close() {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ type: "close" });
  }
}

async function openSseReader(url) {
  const controller = new AbortController();
  const res = await fetch(url, { signal: controller.signal });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const events = [];
  const waiters = [];

  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let sep;
        while ((sep = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          let eventName = "message";
          let dataStr = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) eventName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
          }
          if (!dataStr) continue;
          let parsed = dataStr;
          try { parsed = JSON.parse(dataStr); } catch {}
          const ev = { event: eventName, data: parsed };
          events.push(ev);
          for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i].pred(ev)) {
              const w = waiters.splice(i, 1)[0];
              clearTimeout(w.timer);
              w.resolve(ev);
            }
          }
        }
      }
    } catch {}
  })();

  const waitFor = (pred, timeoutMs = 4000) => {
    const existing = events.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for SSE event")), timeoutMs);
      waiters.push({ pred, resolve, reject, timer });
    });
  };

  const close = async () => {
    controller.abort();
    try { await reader.cancel(); } catch {}
    await pump.catch(() => {});
  };

  return { events, waitFor, close };
}

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

// ── Issue #1: Live K-line & L2 Depth SSE Subscriptions, Shared Multi-Chart, Volume Updates, FX Guard & Cleanup ──
test("Issue #1 E2E: SSE kline/depth subscriptions, volume updates at equal price, multi-pane sharing, FX guard, and disconnect cleanup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-fix1-"));
  const sockets = [];
  const fetchImpl = async (url) => {
    const s = String(url);
    if (s.includes("/fapi/v1/exchangeInfo")) {
      return makeJsonRes({
        symbols: [
          { symbol: "BTCUSDT", status: "TRADING", contractType: "PERPETUAL", baseAsset: "BTC", quoteAsset: "USDT", filters: [{ filterType: "PRICE_FILTER", tickSize: "0.1" }] },
          { symbol: "ETHUSDT", status: "TRADING", contractType: "PERPETUAL", baseAsset: "ETH", quoteAsset: "USDT", filters: [{ filterType: "PRICE_FILTER", tickSize: "0.01" }] }
        ]
      });
    }
    if (s.includes("/fapi/v1/fundingInfo")) return makeJsonRes([]);
    if (s.includes("/fapi/v1/ticker/24hr")) {
      return makeJsonRes([
        { symbol: "BTCUSDT", lastPrice: "70000", openPrice: "69000", priceChange: "1000", priceChangePercent: "1.45", highPrice: "71000", lowPrice: "68500", volume: "1000", quoteVolume: "70000000", count: 500, closeTime: Date.now() },
        { symbol: "ETHUSDT", lastPrice: "3500", openPrice: "3400", priceChange: "100", priceChangePercent: "2.94", highPrice: "3550", lowPrice: "3380", volume: "5000", quoteVolume: "17500000", count: 400, closeTime: Date.now() }
      ]);
    }
    if (s.includes("/fapi/v1/premiumIndex")) return makeJsonRes([]);
    if (s.includes("/fapi/v1/depth")) {
      return makeJsonRes({ lastUpdateId: 100, E: Date.now(), bids: [["69999", "2"]], asks: [["70001", "1.5"]] });
    }
    if (s.includes("/fapi/v1/klines")) {
      const now = Math.floor(Date.now() / 60_000) * 60_000;
      return makeJsonRes([[now - 60_000, "69900", "70050", "69850", "70000", "50", now - 1, "3500000"]]);
    }
    if (s.includes("frankfurter.app/latest")) {
      return makeJsonRes({ date: "2026-06-15", rates: { EUR: 0.92, JPY: 155, GBP: 0.78, CHF: 0.89, CNY: 7.25, CAD: 1.37, SEK: 10.5 } });
    }
    return makeJsonRes({}, 404);
  };

  const inst = await createServer({
    port: 0,
    dataDir: dir,
    autoPoll: false,
    fetchImpl,
    webSocketFactory: (url) => { const ws = new MockWs(url); sockets.push(ws); return ws; }
  });
  const { host, port } = await inst.listen();
  const base = `http://${host}:${port}`;

  try {
    await inst.market.refreshAll(true);
    await inst.market.refreshFxFallback(true);

    const sse = await openSseReader(`${base}/api/markets/stream?kline=BTCUSDT:1m&depth=BTCUSDT`);
    const hello = await sse.waitFor((e) => e.event === "hello");
    const clientId = hello.data.clientId;
    assert.ok(clientId);
    assert.deepEqual(hello.data.klineKeys, ["BTCUSDT:1m"]);
    assert.deepEqual(hello.data.depthKeys, ["BTCUSDT"]);
    assert.equal(inst.market.getSubscriptionStats().activeKlineStreams, 1);
    assert.equal(inst.market.getSubscriptionStats().activeDepthStreams, 1);

    // Push live kline ticks: volume 100 -> 150 -> 180 with last two ticks at identical price 70000
    const openTime = Math.floor(Date.now() / 60_000) * 60_000;
    const t0 = Date.now();
    inst.market.handleKlinePayload({ s: "BTCUSDT", E: t0, k: { s: "BTCUSDT", i: "1m", t: openTime, T: openTime + 59999, o: "69950", h: "70010", l: "69940", c: "70000", v: "100", q: "7000000", x: false } }, t0);
    inst.market.handleKlinePayload({ s: "BTCUSDT", E: t0 + 100, k: { s: "BTCUSDT", i: "1m", t: openTime, T: openTime + 59999, o: "69950", h: "70010", l: "69940", c: "70000", v: "150", q: "10500000", x: false } }, t0 + 100);
    inst.market.handleKlinePayload({ s: "BTCUSDT", E: t0 + 200, k: { s: "BTCUSDT", i: "1m", t: openTime, T: openTime + 59999, o: "69950", h: "70010", l: "69940", c: "70000", v: "180", q: "12600000", x: false } }, t0 + 200);

    const k180 = await sse.waitFor((e) => e.event === "kline" && e.data.volume === 180);
    assert.equal(k180.data.futuresSymbol, "BTCUSDT");
    assert.equal(k180.data.interval, "1m");
    assert.equal(doesKlineMatchTarget(k180.data, { id: "bitcoin", symbol: "BTC", futuresSymbol: "BTCUSDT" }, "1m"), true);

    // Feed those exact SSE kline events through frontend applyLivePriceTick
    const klineEvs = sse.events.filter((e) => e.event === "kline").map((e) => e.data);
    let bars = [{ _t: openTime / 1000, time: openTime, open: 69950, high: 70000, low: 69940, close: 69980, volume: 20 }];
    const vols = [];
    for (const k of klineEvs) {
      const upd = applyLivePriceTick(bars, k, 60_000, openTime + 5000, { allowRoll: true });
      assert.ok(upd.bar);
      bars = upd.bars;
      vols.push(upd.volume);
    }
    assert.deepEqual(vols, [100, 150, 180]);

    // Closed bar must not be reverted by a stale unclosed packet on the same openTime
    inst.market.handleKlinePayload({ s: "BTCUSDT", E: t0 + 300, k: { s: "BTCUSDT", i: "1m", t: openTime, T: openTime + 59999, o: "69950", h: "70020", l: "69940", c: "70015", v: "200", q: "14000000", x: true } }, t0 + 300);
    const closedEv = await sse.waitFor((e) => e.event === "kline" && e.data.isClosed === true);
    assert.equal(closedEv.data.volume, 200);
    const staleRes = inst.market.handleKlinePayload({ s: "BTCUSDT", E: t0 + 400, k: { s: "BTCUSDT", i: "1m", t: openTime, T: openTime + 59999, o: "69950", h: "70010", l: "69940", c: "70000", v: "180", q: "12600000", x: false } }, t0 + 400);
    assert.equal(staleRes, null);

    // Atomic declarative sync: 4 identical panes (deduped) + 1 different interval + invalid FX daily-only rejected
    const syncRes = await (await fetch(`${base}/api/markets/subscriptions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "sync",
        clientId,
        klines: [
          { symbol: "BTCUSDT", interval: "1m" },
          { symbol: "BTCUSDT", interval: "1m" },
          { symbol: "BTCUSDT", interval: "1m" },
          { symbol: "BTCUSDT", interval: "1m" },
          { symbol: "ETHUSDT", interval: "4h" },
          { symbol: "eurusd", interval: "1m" }
        ],
        depths: ["BTCUSDT", "eurusd"]
      })
    })).json();
    assert.equal(syncRes.ok, true);
    assert.deepEqual(syncRes.klineKeys.sort(), ["BTCUSDT:1m", "ETHUSDT:4h"]);
    assert.deepEqual(syncRes.depthKeys, ["BTCUSDT"]);
    assert.equal(inst.market.getSubscriptionStats().activeKlineStreams, 2);
    assert.equal(inst.market.getSubscriptionStats().activeDepthStreams, 1);

    // Wait briefly for depth snapshot sync, then emit depth diff -> SSE depth event delivered
    await new Promise((r) => setTimeout(r, 40));
    inst.market.handleDepthDiff("BTCUSDT", { s: "BTCUSDT", U: 101, u: 101, pu: 100, E: Date.now(), b: [["69999.5", "3"]], a: [["70000.5", "1"]] });
    const depthEv = await sse.waitFor((e) => e.event === "depth");
    assert.equal(depthEv.data.symbol, "BTCUSDT");
    assert.equal(depthEv.data.orderBook.bestBid, 69999.5);
    assert.equal(depthEv.data.orderBook.bestAsk, 70000.5);

    // Switch back to single chart -> ETHUSDT:4h released immediately
    await fetch(`${base}/api/markets/subscriptions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "sync", clientId, klines: [{ symbol: "BTCUSDT", interval: "1m" }], depths: ["BTCUSDT"] })
    });
    assert.equal(inst.market.getSubscriptionStats().activeKlineStreams, 1);

    // Close SSE -> server releases ALL kline & depth streams cleanly
    await sse.close();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(inst.market.getSubscriptionStats().activeKlineStreams, 0);
    assert.equal(inst.market.getSubscriptionStats().activeDepthStreams, 0);
  } finally {
    await inst.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Issue #2: Portfolio History Curve, PnL Calendar, Cash Flow Separation, Null Gap vs Real 0 & Shared-Window Compare ──
test("Issue #2 E2E: /api/portfolios/:id/history & /compare align with frontend adapters, separating cash flow, null gaps, real 0, and fromDate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-fix2-"));
  const btcDaily = [
    [Date.UTC(2026, 3, 1), "100", "106", "99", "105", "100", Date.UTC(2026, 3, 1, 23, 59, 59), "10500"],
    [Date.UTC(2026, 3, 2), "105", "112", "104", "110", "120", Date.UTC(2026, 3, 2, 23, 59, 59), "13200"],
    [Date.UTC(2026, 3, 3), "110", "122", "109", "120", "140", Date.UTC(2026, 3, 3, 23, 59, 59), "16800"],
    // 2026-04-04 intentionally missing -> null price gap!
    [Date.UTC(2026, 3, 5), "120", "121", "119", "120", "90", Date.UTC(2026, 3, 5, 23, 59, 59), "10800"],
    [Date.UTC(2026, 3, 6), "120", "120", "120", "120", "80", Date.UTC(2026, 3, 6, 23, 59, 59), "9600"]
  ];
  const fetchImpl = async (url) => {
    const s = String(url);
    if (s.includes("/fapi/v1/exchangeInfo")) {
      return makeJsonRes({
        symbols: [
          { symbol: "BTCUSDT", status: "TRADING", contractType: "PERPETUAL", baseAsset: "BTC", quoteAsset: "USDT", filters: [{ filterType: "PRICE_FILTER", tickSize: "0.1" }] }
        ]
      });
    }
    if (s.includes("/fapi/v1/fundingInfo")) return makeJsonRes([]);
    if (s.includes("/fapi/v1/ticker/24hr")) {
      return makeJsonRes([{ symbol: "BTCUSDT", lastPrice: "120", openPrice: "120", priceChange: "0", priceChangePercent: "0", highPrice: "120", lowPrice: "120", volume: "100", quoteVolume: "12000", count: 50, closeTime: Date.UTC(2026, 3, 6, 12) }]);
    }
    if (s.includes("/fapi/v1/premiumIndex")) return makeJsonRes([]);
    if (s.includes("/fapi/v1/klines")) return makeJsonRes(btcDaily);
    return makeJsonRes({}, 404);
  };

  const inst = await createServer({ port: 0, dataDir: dir, autoPoll: false, fetchImpl });
  const { host, port } = await inst.listen();
  const base = `http://${host}:${port}`;

  try {
    await inst.market.refreshAll(true);

    // Portfolio A: Buy 1 @ 100 on Apr 1; Buy 1 more @ 110 on Apr 2 (cash flow +110 must NOT count as PnL!)
    const pfA = await (await fetch(`${base}/api/portfolios`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "主组合A" }) })).json();
    const idA = pfA.portfolio.id;
    await fetch(`${base}/api/portfolios/${idA}/tx`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ symbol: "BTC", type: "buy", qty: 1, price: 100, date: "2026-04-01" }) });
    await fetch(`${base}/api/portfolios/${idA}/tx`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ symbol: "BTC", type: "buy", qty: 1, price: 110, date: "2026-04-02" }) });

    const hist = await (await fetch(`${base}/api/portfolios/${idA}/history?from=2026-04-01&to=2026-04-06`)).json();
    const norm = normalizePortfolioHistorySeries(hist.series);
    assert.equal(norm.length, 6);

    const byDate = new Map(norm.map((d) => [d.date, d]));
    // Apr 1: 1 @ 100 -> close 105 => MV 105, dailyPricePnl +5
    assert.equal(byDate.get("2026-04-01").marketValue, 105);
    assert.equal(byDate.get("2026-04-01").dailyPricePnl, 5);
    // Apr 2: 1 carried (105->110 = +5) + 1 bought @ 110 (110->110 = 0) => MV 220, dailyPricePnl +5 (cash flow excluded!)
    assert.equal(byDate.get("2026-04-02").marketValue, 220);
    assert.equal(byDate.get("2026-04-02").dailyPricePnl, 5);
    assert.equal(byDate.get("2026-04-02").cashFlow, 110);
    // Apr 3: 2 held (110->120) => MV 240, dailyPricePnl +20
    assert.equal(byDate.get("2026-04-03").marketValue, 240);
    assert.equal(byDate.get("2026-04-03").dailyPricePnl, 20);
    // Apr 4: missing price => marketValue null, dailyPricePnl null, valuationComplete false
    assert.equal(byDate.get("2026-04-04").marketValue, null);
    assert.equal(byDate.get("2026-04-04").dailyPricePnl, null);
    assert.equal(byDate.get("2026-04-04").valuationComplete, false);
    // Apr 6: flat 120->120 => real 0 dailyPricePnl, NOT null!
    assert.equal(byDate.get("2026-04-06").dailyPricePnl, 0);
    assert.equal(byDate.get("2026-04-06").valuationComplete, true);

    // Calendar HTML shows 缺价 for missing day and $0 for genuine zero day
    const calHtml = renderPnlCalendarHtml(hist.series);
    assert.match(calHtml, /缺价/);
    assert.match(calHtml, /\$0\.00|\$0/);
    assert.match(calHtml, /\+\$5/);
    assert.match(calHtml, /\+\$20/);

    // Window starting AFTER firstTxDate (from=2026-04-03) must NOT treat carried-in 220 as Day 1 profit!
    const sliced = await (await fetch(`${base}/api/portfolios/${idA}/history?from=2026-04-03&to=2026-04-03`)).json();
    assert.equal(sliced.series.length, 1);
    assert.equal(sliced.series[0].dailyPricePnl, 20); // 240 - 220 (Apr 2 close), NOT +240!

    // Portfolio B + shared-window /api/portfolios/compare
    const pfB = await (await fetch(`${base}/api/portfolios`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "组合B" }) })).json();
    const idB = pfB.portfolio.id;
    await fetch(`${base}/api/portfolios/${idB}/tx`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ symbol: "BTC", type: "buy", qty: 2, price: 105, date: "2026-04-01" }) });

    const cmp = await (await fetch(`${base}/api/portfolios/compare?ids=${idA},${idB}&from=2026-04-01&to=2026-04-06&metric=return`)).json();
    assert.equal(cmp.portfolios.length, 2);
    assert.equal(cmp.commonRange.startDate, "2026-04-01");
    assert.equal(cmp.commonRange.endDate, "2026-04-06");
    assert.equal(cmp.portfolios[0].points.length, cmp.portfolios[1].points.length);

    const cmpPnl = await (await fetch(`${base}/api/portfolios/compare?ids=${idA},${idB}&from=2026-04-01&to=2026-04-06&metric=pnl`)).json();
    assert.equal(cmpPnl.metric, "pnl");
    assert.equal(cmpPnl.unit, "USD");
  } finally {
    await inst.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Issue #3: Unified WorkspaceStore <-> Frontend Persistence across 2 Restarts, CRUD, Clear & Legacy Migration ──
test("Issue #3 E2E: watchlistGroups & scanPrefs survive 2 restarts with real WorkspaceStore, clear never resurrects, legacy migrates cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-fix3-"));
  const filePath = join(dir, "workspace-state.json");

  const makeBridge = (wsStore) => ({
    getWorkspaceState: () => Promise.resolve(wsStore.getState()),
    saveWorkspaceState: (patch) => wsStore.savePatch(patch)
  });

  try {
    // Launch 1: create, rename, add 2nd, reorder, set scanPrefs & drawings
    const store1 = new WorkspaceStore(filePath);
    await store1.init();
    const ui1 = createWorkspacePersistence({ desktopBridge: makeBridge(store1), storage: createMemoryStorage() });
    await ui1.load();

    let groups = [];
    const g1 = createWatchlistGroup(groups, { name: "验收组", color: "#F6C945", symbols: ["bitcoin", "xauusd"] });
    groups = g1.groups;
    const g2 = createWatchlistGroup(groups, { name: "美股组", color: "#5DA9E9", symbols: ["nvda"] });
    groups = g2.groups;
    groups = renameWatchlistGroup(groups, g1.id, "验收组-改名");
    groups = moveWatchlistGroup(groups, g2.id, -1); // 美股组 first, 验收组-改名 second

    await ui1.savePatch({
      watchlistGroups: groups,
      scanPrefs: { scope: "pins", minScore: 68, group: "metals", scenario: "easing_cycle" },
      layouts: { leftWidth: 340, chartRatio: 0.72, customSplit: true },
      drawings: { "bitcoin:4h": { hlines: [88888], trends: [] } }
    });
    await store1.flush();

    // Restart 1 (fresh empty localStorage simulating port change!)
    const store2 = new WorkspaceStore(filePath);
    await store2.init();
    const ui2 = createWorkspacePersistence({ desktopBridge: makeBridge(store2), storage: createMemoryStorage() });
    const loaded2 = await ui2.load();
    assert.equal(loaded2.schemaVersion, 2);
    assert.deepEqual(loaded2.watchlistGroups.map((g) => g.name), ["美股组", "验收组-改名"]);
    assert.deepEqual(loaded2.watchlistGroups[1].symbols, ["bitcoin", "xauusd"]);
    assert.equal(loaded2.scanPrefs.scope, "pins");
    assert.equal(loaded2.scanPrefs.minScore, 68);
    assert.equal(loaded2.scanPrefs.group, "metals");
    assert.equal(loaded2.layouts.leftWidth, 340);
    assert.deepEqual(ui2.getDrawings("bitcoin:4h").hlines, [88888]);

    // Restart 2 (third process)
    const store3 = new WorkspaceStore(filePath);
    await store3.init();
    const ui3 = createWorkspacePersistence({ desktopBridge: makeBridge(store3), storage: createMemoryStorage() });
    const loaded3 = await ui3.load();
    assert.deepEqual(loaded3.watchlistGroups.map((g) => g.name), ["美股组", "验收组-改名"]);
    assert.equal(loaded3.scanPrefs.scope, "pins");
    assert.equal(loaded3.scanPrefs.minScore, 68);

    // Explicit clear -> must remain empty across restarts and never resurrect old groups
    await ui3.savePatch({ watchlistGroups: [] });
    await store3.flush();

    const store4 = new WorkspaceStore(filePath);
    await store4.init();
    const ui4 = createWorkspacePersistence({ desktopBridge: makeBridge(store4), storage: createMemoryStorage() });
    const loaded4 = await ui4.load();
    assert.deepEqual(loaded4.watchlistGroups, []);
    assert.equal(loaded4.watchlistGroupsCustomized, true);
    assert.equal(loaded4.scanPrefs.scope, "pins");
    assert.equal(loaded4.scanPrefs.minScore, 68);

    // Legacy v1 file migration (nested ui.scanPrefs + watchlists.groups) is idempotent
    const legacyPath = join(dir, "legacy-workspace.json");
    await writeFile(legacyPath, JSON.stringify({
      schemaVersion: 1,
      ui: { deskSymbol: "ethereum", scanPrefs: { scope: "group", minScore: 55, group: "energy" } },
      watchlists: { groups: [{ id: "leg-1", name: "旧版自选组", items: ["ethereum", "solana"] }] }
    }), "utf8");

    const legStore1 = new WorkspaceStore(legacyPath);
    await legStore1.init();
    const legUi1 = createWorkspacePersistence({ desktopBridge: makeBridge(legStore1), storage: createMemoryStorage() });
    const legLoaded1 = await legUi1.load();
    assert.equal(legLoaded1.schemaVersion, 2);
    assert.equal(legLoaded1.watchlistGroups.length, 1);
    assert.equal(legLoaded1.watchlistGroups[0].name, "旧版自选组");
    assert.deepEqual(legLoaded1.watchlistGroups[0].symbols, ["ethereum", "solana"]);
    assert.equal(legLoaded1.scanPrefs.scope, "group");
    assert.equal(legLoaded1.scanPrefs.minScore, 55);
    assert.equal(legLoaded1.scanPrefs.group, "energy");
    assert.equal(legStore1.getState().ui.scanPrefs, undefined);
    assert.equal(legStore1.getState().watchlists.groups, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Issue #4: Alert Notification Channel Toggles (Desktop / Sound / Toast) Persist Across Restart & Control Real Dispatch ──
test("Issue #4 E2E: desktop, sound, and toast switches persist across server restart and independently gate notifications", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-fix4-"));
  let currentBtcPrice = 69000;
  const makeFetch = () => async (url) => {
    const s = String(url);
    if (s.includes("/fapi/v1/exchangeInfo")) {
      return makeJsonRes({
        symbols: [{ symbol: "BTCUSDT", status: "TRADING", contractType: "PERPETUAL", baseAsset: "BTC", quoteAsset: "USDT", filters: [{ filterType: "PRICE_FILTER", tickSize: "0.1" }] }]
      });
    }
    if (s.includes("/fapi/v1/fundingInfo")) return makeJsonRes([]);
    if (s.includes("/fapi/v1/ticker/24hr")) {
      return makeJsonRes([{ symbol: "BTCUSDT", lastPrice: String(currentBtcPrice), openPrice: "69000", priceChange: String(currentBtcPrice - 69000), priceChangePercent: "0", highPrice: String(currentBtcPrice), lowPrice: "68500", volume: "100", quoteVolume: "7000000", count: 50, closeTime: Date.now() }]);
    }
    if (s.includes("/fapi/v1/premiumIndex")) return makeJsonRes([]);
    return makeJsonRes({}, 404);
  };

  const runRound = async ({ prefs, expectedOsCalls, expectedOsSound, expectedClientSound, expectedClientToast }) => {
    const osCalls = [];
    // Phase 1: write prefs & create/re-arm alert
    let inst = await createServer({
      port: 0,
      dataDir: dir,
      autoPoll: false,
      fetchImpl: makeFetch(),
      notifyImpl: async (opts) => { osCalls.push(opts); return { ok: true }; }
    });
    let { host, port } = await inst.listen();
    let base = `http://${host}:${port}`;
    try {
      currentBtcPrice = 69000;
      await inst.market.refreshAll(true);
      const putRes = await (await fetch(`${base}/api/persist/alert-preferences`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(toServerAlertPreferences(prefs))
      })).json();
      assert.deepEqual(normalizeAlertNotifyPrefs(putRes.preferences), prefs);

      const listRes = await (await fetch(`${base}/api/persist/alerts`)).json();
      if (listRes.alerts.length === 0) {
        await fetch(`${base}/api/persist/alerts`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expr: "BTC > 70000" }) });
      } else {
        await fetch(`${base}/api/persist/alerts?id=${encodeURIComponent(listRes.alerts[0].id)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) });
      }
    } finally {
      await inst.close();
    }

    // Phase 2: Restart server on same dataDir, verify persisted prefs, trigger crossing
    inst = await createServer({
      port: 0,
      dataDir: dir,
      autoPoll: false,
      fetchImpl: makeFetch(),
      notifyImpl: async (opts) => { osCalls.push(opts); return { ok: true }; }
    });
    ({ host, port } = await inst.listen());
    base = `http://${host}:${port}`;
    const sse = await openSseReader(`${base}/api/markets/stream`);
    try {
      await sse.waitFor((e) => e.event === "hello");
      const afterRestart = await (await fetch(`${base}/api/persist/alerts`)).json();
      assert.equal(afterRestart.preferencesPersisted, true);
      const uiPrefs = normalizeAlertNotifyPrefs(afterRestart.preferences);
      assert.deepEqual(uiPrefs, prefs);

      // Seed below threshold, then cross above 70000
      currentBtcPrice = 69000;
      await inst.market.refreshAll(true);
      currentBtcPrice = 71000;
      await inst.market.refreshAll(true);

      const alertEv = await sse.waitFor((e) => e.event === "alert");
      let soundCalls = 0;
      let toastCalls = 0;
      const clientRes = dispatchClientAlertNotification(alertEv.data, {
        prefs: uiPrefs,
        audioEnabled: true,
        recentKeys: new Map(),
        playSound: () => { soundCalls += 1; },
        showToast: () => { toastCalls += 1; }
      });

      assert.equal(osCalls.length, expectedOsCalls);
      if (expectedOsCalls > 0) assert.equal(osCalls[0].sound, expectedOsSound);
      assert.equal(soundCalls, expectedClientSound);
      assert.equal(toastCalls, expectedClientToast);
      assert.equal(clientRes.historyEntry.symbol, "BTC");

      const histRes = await (await fetch(`${base}/api/alerts/history`)).json();
      assert.ok(histRes.items.length >= 1);
    } finally {
      await sse.close();
      await inst.close();
    }
  };

  try {
    // 1. Desktop OS OFF, sound ON, toast ON
    await runRound({ prefs: { desktop: false, sound: true, toast: true }, expectedOsCalls: 0, expectedOsSound: false, expectedClientSound: 1, expectedClientToast: 1 });
    // 2. Desktop OS ON, sound OFF, toast ON
    await runRound({ prefs: { desktop: true, sound: false, toast: true }, expectedOsCalls: 1, expectedOsSound: false, expectedClientSound: 0, expectedClientToast: 1 });
    // 3. Desktop OS ON, sound ON, toast OFF
    await runRound({ prefs: { desktop: true, sound: true, toast: false }, expectedOsCalls: 1, expectedOsSound: true, expectedClientSound: 1, expectedClientToast: 0 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Issue #5: Trading Signals Read-Only History, Closed Denominator & Traceable Curve ──
test("Issue #5 E2E: /api/trading-signals & /history are strictly read-only, use closed denominator, and expose traceable curve samples", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-fix5-"));
  const now = Date.now();
  const makeBars = () => Array.from({ length: 60 }, (_, i) => [
    now - (60 - i) * 4 * 3600_000,
    String(68000 + i * 20),
    String(68100 + i * 20),
    String(67900 + i * 20),
    String(68050 + i * 20),
    "100",
    now - (59 - i) * 4 * 3600_000 - 1,
    "6800000"
  ]);
  const fetchImpl = async (url) => {
    const s = String(url);
    if (s.includes("/fapi/v1/exchangeInfo")) {
      return makeJsonRes({
        symbols: [
          { symbol: "BTCUSDT", status: "TRADING", contractType: "PERPETUAL", baseAsset: "BTC", quoteAsset: "USDT", filters: [{ filterType: "PRICE_FILTER", tickSize: "0.1" }] },
          { symbol: "ETHUSDT", status: "TRADING", contractType: "PERPETUAL", baseAsset: "ETH", quoteAsset: "USDT", filters: [{ filterType: "PRICE_FILTER", tickSize: "0.01" }] }
        ]
      });
    }
    if (s.includes("/fapi/v1/fundingInfo")) return makeJsonRes([]);
    if (s.includes("/fapi/v1/ticker/24hr")) {
      return makeJsonRes([
        { symbol: "BTCUSDT", lastPrice: "70000", openPrice: "69000", priceChange: "1000", priceChangePercent: "1.45", highPrice: "71000", lowPrice: "68500", volume: "1000", quoteVolume: "70000000", count: 500, closeTime: now },
        { symbol: "ETHUSDT", lastPrice: "3500", openPrice: "3400", priceChange: "100", priceChangePercent: "2.94", highPrice: "3550", lowPrice: "3380", volume: "5000", quoteVolume: "17500000", count: 400, closeTime: now }
      ]);
    }
    if (s.includes("/fapi/v1/premiumIndex")) return makeJsonRes([]);
    if (s.includes("/fapi/v1/klines")) return makeJsonRes(makeBars());
    return makeJsonRes({}, 404);
  };

  // Seed deterministic journal: BTC has 1 closed win (+1.8R) + 1 open; ETH has 0 closed + 1 open
  const journalPath = join(dir, "signals-journal.jsonl");
  const seededRecords = [
    {
      key: "btc-long:1700000000000",
      id: "btc-long",
      instrumentId: "bitcoin",
      symbol: "BTC",
      direction: "long",
      timeframe: "4h",
      barTime: 1700000000000,
      strength: 78,
      entry: 68000,
      stopLoss: 67000,
      takeProfit: 69800,
      status: "closed",
      outcome: "win",
      rMultiple: 1.8,
      exitPrice: 69800,
      exitTime: 1700014400000,
      barsHeld: 1,
      createdAt: "2026-04-01T00:00:00Z",
      evaluatedAt: "2026-04-01T04:00:00Z"
    },
    {
      key: "btc-long:1700028800000",
      id: "btc-long",
      instrumentId: "bitcoin",
      symbol: "BTC",
      direction: "long",
      timeframe: "4h",
      barTime: 1700028800000,
      strength: 72,
      entry: 70000,
      stopLoss: 69000,
      takeProfit: 72000,
      status: "open",
      outcome: "open",
      rMultiple: null,
      exitPrice: null,
      exitTime: null,
      barsHeld: 0,
      createdAt: "2026-04-01T08:00:00Z",
      evaluatedAt: null
    },
    {
      key: "eth-long:1700028800000",
      id: "eth-long",
      instrumentId: "ethereum",
      symbol: "ETH",
      direction: "long",
      timeframe: "4h",
      barTime: 1700028800000,
      strength: 70,
      entry: 3500,
      stopLoss: 3400,
      takeProfit: 3700,
      status: "open",
      outcome: "open",
      rMultiple: null,
      exitPrice: null,
      exitTime: null,
      barsHeld: 0,
      createdAt: "2026-04-01T08:00:00Z",
      evaluatedAt: null
    }
  ];
  await writeFile(journalPath, seededRecords.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  const beforeText = await readFile(journalPath, "utf8");

  const inst = await createServer({ port: 0, dataDir: dir, autoPoll: false, fetchImpl });
  const { host, port } = await inst.listen();
  const base = `http://${host}:${port}`;

  try {
    await inst.market.refreshAll(true);

    // Refresh signals + history 10x: MUST be strictly read-only
    for (let i = 0; i < 10; i++) {
      await fetch(`${base}/api/trading-signals?force=1`);
      await fetch(`${base}/api/trading-signals/history?instrumentId=bitcoin`);
    }
    const afterText = await readFile(journalPath, "utf8");
    assert.equal(afterText, beforeText);

    // Verify BTC history (1 closed win + 1 open -> 100% win rate on denominator 1, 1 curve point)
    const btcHist = await (await fetch(`${base}/api/trading-signals/history?instrumentId=bitcoin`)).json();
    const normBtc = normalizeSignalHistory(btcHist);
    assert.equal(normBtc.items.length, 2);
    assert.equal(normBtc.equityCurve.length, 1);
    assert.equal(normBtc.equityCurve[0].signalKey, "btc-long:1700000000000");
    assert.equal(normBtc.equityCurve[0].rMultiple, 1.8);
    assert.equal(normBtc.equityCurve[0].exitTime, 1700014400000);
    const btcRec = formatSignalTrackRecord(normBtc.trackRecord);
    assert.equal(btcRec.closed, 1);
    assert.equal(btcRec.open, 1);
    assert.equal(btcRec.wins, 1);
    assert.equal(btcRec.pct, 100);

    // Verify ETH history (0 closed + 1 open -> "尚无已评估样本", 0 curve points)
    const ethHist = await (await fetch(`${base}/api/trading-signals/history?instrumentId=ethereum`)).json();
    const normEth = normalizeSignalHistory(ethHist);
    assert.equal(normEth.items.length, 1);
    assert.equal(normEth.equityCurve.length, 0);
    const ethRec = formatSignalTrackRecord(normEth.trackRecord);
    assert.equal(ethRec.closed, 0);
    assert.equal(ethRec.open, 1);
    assert.equal(ethRec.winRateText, "尚无已评估样本");
  } finally {
    await inst.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Issue #6: Cycle Scan 80-Symbol Pool (fast / loaded / all), minScore Denominator Preservation & Job Cancel ──
test("Issue #6 E2E: 80-symbol scan pool distinguishes fast (28/80), loaded (30/80), and all (80/80), preserves denominator after minScore, and supports cancel", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-fix6-"));
  const symbols80 = Array.from({ length: 80 }, (_, i) => `SYM${String(i + 1).padStart(2, "0")}USDT`);
  const now = Date.now();
  let klineFetches = 0;
  let klineDelayMs = 0;

  const fetchImpl = async (url) => {
    const s = String(url);
    if (s.includes("/fapi/v1/exchangeInfo")) {
      return makeJsonRes({
        symbols: symbols80.map((sym, i) => ({
          symbol: sym,
          status: "TRADING",
          contractType: "PERPETUAL",
          baseAsset: `SYM${String(i + 1).padStart(2, "0")}`,
          quoteAsset: "USDT",
          filters: [{ filterType: "PRICE_FILTER", tickSize: "0.01" }]
        }))
      });
    }
    if (s.includes("/fapi/v1/fundingInfo")) return makeJsonRes([]);
    if (s.includes("/fapi/v1/ticker/24hr")) {
      return makeJsonRes(symbols80.map((sym, i) => ({
        symbol: sym,
        lastPrice: String(100 + i),
        openPrice: "100",
        priceChange: String(i),
        priceChangePercent: String((i * 0.2).toFixed(2)),
        highPrice: String(105 + i),
        lowPrice: "95",
        volume: String(10000 - i * 10),
        quoteVolume: String((10000 - i * 10) * 100),
        count: 100,
        closeTime: now
      })));
    }
    if (s.includes("/fapi/v1/premiumIndex")) return makeJsonRes([]);
    if (s.includes("/fapi/v1/klines")) {
      klineFetches += 1;
      if (klineDelayMs > 0) await new Promise((r) => setTimeout(r, klineDelayMs));
      const m = s.match(/symbol=([^&]+)/);
      const sym = m ? decodeURIComponent(m[1]) : "";
      if (sym === "SYM79USDT" || sym === "SYM80USDT") return makeJsonRes([]); // simulate 2 skipped no_data
      const bars = Array.from({ length: 240 }, (_, d) => {
        const px = 100 + d * 0.2;
        return [now - (240 - d) * 86400_000, String(px), String(px + 1), String(px - 1), String(px + 0.5), "100", now - (239 - d) * 86400_000 - 1, "10000"];
      });
      return makeJsonRes(bars);
    }
    return makeJsonRes({}, 404);
  };

  const inst = await createServer({ port: 0, dataDir: dir, autoPoll: false, fetchImpl });
  const { host, port } = await inst.listen();
  const base = `http://${host}:${port}`;

  const runJob = async (body) => {
    const start = await (await fetch(`${base}/api/cycle-scan/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    })).json();
    assert.ok(start.jobId);
    for (let i = 0; i < 200; i++) {
      const job = await (await fetch(`${base}/api/cycle-scan/jobs/${start.jobId}`)).json();
      if (job.status === "completed" || job.status === "cancelled" || job.status === "failed") return job;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error("Cycle scan job timed out");
  };

  try {
    await inst.market.refreshAll(true);
    // Keep only 30 quotes in snapshot.quotes while allBinanceQuotes holds all 80 (matches real production 72/824 ratio)
    const origGetSnapshot = inst.market.getSnapshot.bind(inst.market);
    inst.market.getSnapshot = () => {
      const snap = origGetSnapshot();
      return { ...snap, quotes: Array.from(inst.market.allBinanceQuotes.values()).slice(0, 30) };
    };

    // 1. Fast mode -> 28/80
    const fastJob = await runJob({ scope: "fast" });
    assert.equal(fastJob.status, "completed");
    assert.equal(fastJob.result.scanMeta.requestedCount, 28);
    assert.equal(fastJob.result.scanMeta.availableCount, 80);
    const fastSummary = buildScanScopeSummary(fastJob.result);
    assert.match(fastSummary.scopeFull, /28.*80/);

    // 2. Loaded mode -> 30/80
    const loadedJob = await runJob({ scope: "loaded" });
    assert.equal(loadedJob.status, "completed");
    assert.equal(loadedJob.result.scanMeta.requestedCount, 30);
    assert.equal(loadedJob.result.scanMeta.availableCount, 80);
    const loadedSummary = buildScanScopeSummary(loadedJob.result);
    assert.match(loadedSummary.scopeFull, /30.*80/);

    // 3. All mode with high minScore=99 -> requestedCount=80, availableCount=80, skippedCount=2, denominator preserved!
    const allJob = await runJob({ scope: "all", minScore: 99, symbols: ["SYM01USDT"] }); // explicit symbols must NOT shrink scope=all!
    assert.equal(allJob.status, "completed");
    assert.equal(allJob.result.scanMeta.requestedCount, 80);
    assert.equal(allJob.result.scanMeta.availableCount, 80);
    assert.equal(allJob.result.scanMeta.skippedCount, 2);
    assert.equal(allJob.result.scanMeta.skippedItems.length, 2);
    assert.equal(allJob.result.items.length, 0);
    const allSummary = buildScanScopeSummary(allJob.result);
    assert.match(allSummary.scopeFull, /80.*80/);
    assert.match(allSummary.breakdown, /原扫描 80\/80/);
    assert.match(allSummary.breakdown, /跳过 2/);

    // 4. Cancellation stops new fetches
    inst.market.klineCache.clear();
    klineFetches = 0;
    klineDelayMs = 25;
    const cancelStart = await (await fetch(`${base}/api/cycle-scan/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "all", concurrency: 2 })
    })).json();
    await new Promise((r) => setTimeout(r, 40));
    const cancelled = await (await fetch(`${base}/api/cycle-scan/jobs/${cancelStart.jobId}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    })).json();
    assert.equal(cancelled.status, "cancelled");
    const countAfterCancel = klineFetches;
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(klineFetches <= countAfterCancel + 2, `Expected fetches to stop after cancel (${countAfterCancel} vs ${klineFetches})`);
    assert.ok(klineFetches < 30, `Expected far fewer than 80 fetches, got ${klineFetches}`);
  } finally {
    await inst.close();
    await rm(dir, { recursive: true, force: true });
  }
});
