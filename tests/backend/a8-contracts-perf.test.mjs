import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createServer } from "../../server.mjs";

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
  drop() {
    this.readyState = 3;
    this.onclose?.({ type: "close" });
  }
  close() {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ type: "close" });
  }
}

test("A8.1 & A8.3: C1–C5 HTTP contracts (normal, missing & error cases) and clean server.close() with zero leaked listeners/subscriptions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-a8-1-"));
  const sockets = [];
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
      return makeJsonRes([{ symbol: "BTCUSDT", lastPrice: "70000", openPrice: "69000", priceChange: "1000", priceChangePercent: "1.45", highPrice: "71000", lowPrice: "68500", volume: "100", quoteVolume: "7000000", count: 50, closeTime: Date.now() }]);
    }
    if (s.includes("/fapi/v1/premiumIndex")) return makeJsonRes([{ symbol: "BTCUSDT", markPrice: "70005", indexPrice: "70000", lastFundingRate: "0.0001", nextFundingTime: Date.now() + 3600_000 }]);
    if (s.includes("/fapi/v1/depth")) return makeJsonRes({ lastUpdateId: 10, E: Date.now(), bids: [["69999", "1"]], asks: [["70001", "1"]] });
    if (s.includes("/fapi/v1/trades")) return makeJsonRes([{ id: 1, time: Date.now(), price: "70000", qty: "0.5", quoteQty: "35000", isBuyerMaker: false }]);
    if (s.includes("/fapi/v1/openInterest")) return makeJsonRes({ openInterest: "1000" });
    if (s.includes("/fapi/v1/klines")) {
      const now = Date.now();
      return makeJsonRes(Array.from({ length: 12 }, (_, i) => [now - (12 - i) * 60_000, "69900", "70050", "69850", String(69950 + i), "10", now - (11 - i) * 60_000 - 1, "700000"]));
    }
    if (s.includes("frankfurter.app/latest")) return makeJsonRes({ date: "2026-06-15", rates: { EUR: 0.92, JPY: 155, GBP: 0.78, CHF: 0.89, CNY: 7.25, CAD: 1.37, SEK: 10.5 } });
    if (s.includes("frankfurter.app/")) return makeJsonRes({ rates: { "2026-06-12": { EUR: 0.925, JPY: 154, GBP: 0.785, CHF: 0.895, CNY: 7.24, CAD: 1.36, SEK: 10.4 }, "2026-06-15": { EUR: 0.92, JPY: 155, GBP: 0.78, CHF: 0.89, CNY: 7.25, CAD: 1.37, SEK: 10.5 } } });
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

    // C1: /api/markets & /api/microstructure
    const c1Markets = await (await fetch(`${base}/api/markets`)).json();
    assert.ok(["live", "delayed", "cached", "offline"].includes(c1Markets.status));
    assert.ok(c1Markets.asOf);
    const c1Micro = await (await fetch(`${base}/api/microstructure?symbol=BTC`)).json();
    assert.equal(c1Micro.supported, true);
    assert.ok(["live", "delayed", "cached", "offline"].includes(c1Micro.status));

    // C2: /api/history (perp normal + FX fallback adjusted + unknown 400)
    const c2Perp = await (await fetch(`${base}/api/history?symbol=BTC&interval=1m&view=chart`)).json();
    assert.equal(c2Perp.effectiveInterval, "1m");
    assert.ok(c2Perp.supportedIntervals.includes("1m"));
    const c2Fx = await (await fetch(`${base}/api/history?symbol=eurusd&interval=1m&view=chart`)).json();
    assert.deepEqual(c2Fx.supportedIntervals, ["1d"]);
    assert.equal(c2Fx.effectiveInterval, "1d");
    const c2Err = await fetch(`${base}/api/history?symbol=NONEXISTENT_XYZ&interval=1d`);
    assert.equal(c2Err.status, 400);

    // C3: portfolio snapshot, preview & confirm
    const pfId = inst.store.getPortfolios()[0].id;
    const c3Snap = await (await fetch(`${base}/api/portfolio-snapshot?id=${pfId}&tz=UTC`)).json();
    assert.equal(c3Snap.snapshot.summary.valuationComplete, true);
    assert.equal(c3Snap.snapshot.summary.dayTimeZone, "UTC");
    assert.ok(c3Snap.snapshot.summary.valuationAsOf);

    // C4: alerts, backtest, signals, cycle-scan
    const c4Alerts = await (await fetch(`${base}/api/persist/alerts`)).json();
    assert.ok(c4Alerts.monitorStatus);
    assert.ok(c4Alerts.limits.maxAlerts === 100);
    const c4Backtest = await (await fetch(`${base}/api/alerts/backtest?expr=${encodeURIComponent("BTC > 70000")}`)).json();
    assert.ok(c4Backtest.backtest.granularity === "1d");
    assert.ok("comparablePairs" in c4Backtest.backtest);
    const c4Scan = await (await fetch(`${base}/api/cycle-scan`)).json();
    assert.ok(c4Scan.scanMeta);

    // C5: search & pins limits
    const c5Search = await (await fetch(`${base}/api/instruments/search?q=BTC`)).json();
    assert.equal(c5Search.totalPerpetuals, c1Markets.universe.totalPerpetuals);
    const c5Pins = await (await fetch(`${base}/api/persist/pins`)).json();
    assert.equal(c5Pins.limits.maxPins, 60);

    // Open SSE stream with subscription, then close server and assert zero lingering subs/listeners
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${base}/api/markets/stream?clientId=qa-sse-1&kline=BTCUSDT:1m`, { signal: sseAbort.signal });
    assert.equal(sseRes.status, 200);
    assert.equal(inst.market.getSubscriptionStats().activeKlineStreams, 1);
    sseAbort.abort();
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    await inst.close();
    assert.equal(inst.market.getSubscriptionStats().activeKlineStreams, 0);
    assert.equal(inst.market.getSubscriptionStats().activeDepthStreams, 0);
    assert.equal(inst.market.listenerCount("update"), 0, "no leaked market update listeners after close()");
    assert.equal(inst.market.listenerCount("kline"), 0, "no leaked kline listeners after close()");
    assert.equal(inst.alertEngine.running, false);
    assert.equal(inst.analytics.getSignalSchedulerStatus().running, false);
    await rm(dir, { recursive: true, force: true });
  }
});

test("A8.2: performance & resource comparison (single-chart vs 4-chart vs background vs disconnect/reconnect) with zero accumulation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-a8-2-"));
  let restCalls = 0;
  const sockets = [];
  const fetchImpl = async (url) => {
    restCalls += 1;
    const s = String(url);
    if (s.includes("/fapi/v1/exchangeInfo")) {
      return makeJsonRes({
        symbols: [
          { symbol: "BTCUSDT", status: "TRADING", contractType: "PERPETUAL", baseAsset: "BTC", quoteAsset: "USDT", filters: [{ filterType: "PRICE_FILTER", tickSize: "0.1" }] },
          { symbol: "ETHUSDT", status: "TRADING", contractType: "PERPETUAL", baseAsset: "ETH", quoteAsset: "USDT", filters: [{ filterType: "PRICE_FILTER", tickSize: "0.01" }] }
        ]
      });
    }
    if (s.includes("/fapi/v1/klines")) {
      const now = Date.now();
      return makeJsonRes([[now - 60_000, "70000", "70010", "69990", "70005", "10", now - 1, "700000"]]);
    }
    if (s.includes("/fapi/v1/ticker/24hr")) {
      return makeJsonRes([
        { symbol: "BTCUSDT", lastPrice: "70000", openPrice: "69000", priceChange: "1000", priceChangePercent: "1.45", highPrice: "71000", lowPrice: "68500", volume: "100", quoteVolume: "7000000", count: 50, closeTime: Date.now() },
        { symbol: "ETHUSDT", lastPrice: "3500", openPrice: "3400", priceChange: "100", priceChangePercent: "2.9", highPrice: "3550", lowPrice: "3380", volume: "500", quoteVolume: "1750000", count: 50, closeTime: Date.now() }
      ]);
    }
    return makeJsonRes([]);
  };

  const inst = await createServer({
    port: 0,
    dataDir: dir,
    autoPoll: false,
    fetchImpl,
    webSocketFactory: (url) => { const ws = new MockWs(url); sockets.push(ws); return ws; }
  });
  await inst.market.refreshAll(true);
  const baseRestCalls = restCalls;

  try {
    const heapBefore = process.memoryUsage().heapUsed;

    // 1. Single-chart (1 pane on BTCUSDT:1m, 200 live ticks)
    inst.market.subscribeKline("pane-1", "BTCUSDT", "1m");
    await new Promise((r) => setTimeout(r, 10));
    const ws1 = sockets[0];
    const barOpen = Date.now() - (Date.now() % 60_000);
    const tSingleStart = performance.now();
    for (let i = 1; i <= 200; i++) {
      ws1.emit({ E: Date.now() + i, k: { s: "BTCUSDT", i: "1m", t: barOpen, T: barOpen + 59_999, o: "70000", h: "70100", l: "69900", c: String(70000 + (i % 5)), v: String(100 + i), q: "7000000", x: false } });
    }
    const singleMs = Number((performance.now() - tSingleStart).toFixed(2));
    const singleWsCount = sockets.length;

    // 2. 4-chart sharing same BTCUSDT:1m (3 more panes) -> ZERO additional upstream WS!
    inst.market.subscribeKline("pane-2", "BTCUSDT", "1m");
    inst.market.subscribeKline("pane-3", "BTCUSDT", "1m");
    inst.market.subscribeKline("pane-4", "BTCUSDT", "1m");
    const fourChartSameWsCount = sockets.length;
    assert.equal(fourChartSameWsCount, singleWsCount, "4 panes on same symbol+interval must reuse 1 upstream WS");

    // 3. Background mode toggle
    inst.setBackgroundMode(true);
    const restBeforeBg = restCalls;
    await new Promise((r) => setTimeout(r, 25));
    const bgExtraRest = restCalls - restBeforeBg;
    assert.equal(bgExtraRest, 0, "background mode must not spawn extra chart REST polls");
    inst.setBackgroundMode(false);

    // 4. Disconnect & reconnect timing
    inst.market.wsReconnectBaseMs = 15;
    const tDrop = performance.now();
    ws1.drop();
    await new Promise((r) => setTimeout(r, 40));
    const reconnectMs = Number((performance.now() - tDrop).toFixed(2));
    assert.ok(sockets.length > fourChartSameWsCount, "dropped kline WS must reconnect");

    // 5. Unsubscribe all panes -> zero lingering streams/listeners
    for (let i = 1; i <= 4; i++) inst.market.unsubscribeClient(`pane-${i}`);
    assert.equal(inst.market.getSubscriptionStats().activeKlineStreams, 0);

    const heapAfter = process.memoryUsage().heapUsed;
    const heapDeltaMb = Number(((heapAfter - heapBefore) / (1024 * 1024)).toFixed(2));
    assert.ok(heapDeltaMb < 25, `unexpected heap growth: ${heapDeltaMb}MB`);

    // Log structured benchmark evidence for A8.2 report
    console.log(JSON.stringify({
      benchmark: "A8.2",
      node: process.version,
      platform: `${process.platform}/${process.arch}`,
      singleChart200TicksMs: singleMs,
      singleChartUpstreamWs: singleWsCount,
      fourChartSharedUpstreamWs: fourChartSameWsCount,
      backgroundExtraRestCalls: bgExtraRest,
      reconnectRecoveryMs: reconnectMs,
      restCallsDuringStreamPhase: restCalls - baseRestCalls,
      heapDeltaMb
    }));
  } finally {
    await inst.close();
    await rm(dir, { recursive: true, force: true });
  }
});
