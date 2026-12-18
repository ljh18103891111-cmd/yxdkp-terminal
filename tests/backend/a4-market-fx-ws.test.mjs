import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../../server.mjs";
import { BinanceMarketEngine } from "../../src/binance/client.mjs";

function makeJsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map(),
    async json() { return data; },
    async text() { return JSON.stringify(data); }
  };
}

class FakeWebSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.closed = false;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({ type: "open" });
  }
  emitMessage(obj) {
    this.onmessage?.({ data: typeof obj === "string" ? obj : JSON.stringify(obj) });
  }
  close() {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ type: "close" });
  }
}

test("A4.1: FX fallback enforces daily-only capability, switches back to 1m perp cleanly, and view=stats never annualizes 1m bars as 1d", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-a4-1-"));
  const fetchImpl = async (url) => {
    const s = String(url);
    if (s.includes("/fapi/v1/exchangeInfo")) {
      return makeJsonResponse({
        symbols: [
          { symbol: "BTCUSDT", status: "TRADING", contractType: "PERPETUAL", baseAsset: "BTC", quoteAsset: "USDT", filters: [{ filterType: "PRICE_FILTER", tickSize: "0.10" }] },
          { symbol: "TINYUSDT", status: "TRADING", contractType: "PERPETUAL", baseAsset: "TINY", quoteAsset: "USDT", filters: [{ filterType: "PRICE_FILTER", tickSize: "0.00000001" }] }
        ]
      });
    }
    if (s.includes("/fapi/v1/fundingInfo")) return makeJsonResponse([]);
    if (s.includes("/fapi/v1/ticker/24hr")) {
      return makeJsonResponse([
        { symbol: "BTCUSDT", lastPrice: "70000", openPrice: "69000", priceChange: "1000", priceChangePercent: "1.45", highPrice: "71000", lowPrice: "68500", volume: "1234", quoteVolume: "86000000", count: 1000, closeTime: Date.now() },
        { symbol: "TINYUSDT", lastPrice: "0.00000011", openPrice: "0.00000010", priceChange: "0.00000001", priceChangePercent: "10", highPrice: "0.00000012", lowPrice: "0.00000010", volume: "999999", quoteVolume: "1000", count: 100, closeTime: Date.now() }
      ]);
    }
    if (s.includes("/fapi/v1/premiumIndex")) return makeJsonResponse([]);
    if (s.includes("frankfurter.app/latest")) {
      return makeJsonResponse({ date: "2026-06-15", rates: { EUR: 0.92, JPY: 155, GBP: 0.78, CHF: 0.89, CNY: 7.25, CAD: 1.37, SEK: 10.5 } });
    }
    if (s.includes("frankfurter.app/")) {
      return makeJsonResponse({
        rates: {
          "2026-06-12": { EUR: 0.925, JPY: 154, GBP: 0.785, CHF: 0.895, CNY: 7.24, CAD: 1.36, SEK: 10.4 },
          "2026-06-15": { EUR: 0.92, JPY: 155, GBP: 0.78, CHF: 0.89, CNY: 7.25, CAD: 1.37, SEK: 10.5 }
        }
      });
    }
    if (s.includes("/fapi/v1/klines")) {
      // Return empty for 1d on TINYUSDT to verify stats does NOT fall back to 1m bars!
      if (s.includes("symbol=TINYUSDT") && s.includes("interval=1d")) return makeJsonResponse([]);
      const now = Date.now();
      return makeJsonResponse(
        Array.from({ length: 10 }, (_, i) => [now - (10 - i) * 60_000, "69900", "70050", "69850", String(69950 + i), "10", now - (9 - i) * 60_000 - 1, "699500"])
      );
    }
    return makeJsonResponse({}, 404);
  };

  const inst = await createServer({ port: 0, dataDir: dir, autoPoll: false, fetchImpl });
  const { host, port } = await inst.listen();
  const base = `http://${host}:${port}`;
  try {
    await inst.market.refreshAll(true);
    await inst.market.refreshFxFallback(true);

    const fxData = await (await fetch(`${base}/api/history?symbol=eurusd&interval=1m&view=chart`)).json();
    assert.deepEqual(fxData.supportedIntervals, ["1d"]);
    assert.equal(fxData.effectiveInterval, "1d");
    assert.equal(fxData.intervalAdjusted, true);
    assert.equal(fxData.hasTrueOhlc, false);
    assert.equal(fxData.dataKind, "reference-rate");
    assert.ok(fxData.bars.every((b) => b.isReferenceRate === true));

    // Strict mode explicitly rejects unsupported 1m on FX
    const strictRes = await fetch(`${base}/api/history?symbol=eurusd&interval=1m&view=chart&strict=1`);
    assert.equal(strictRes.status, 400);

    // Switching back to BTCUSDT 1m works cleanly
    const btcData = await (await fetch(`${base}/api/history?symbol=bitcoin&interval=1m&view=chart`)).json();
    assert.equal(btcData.effectiveInterval, "1m");
    assert.equal(btcData.intervalAdjusted, false);
    assert.equal(btcData.hasTrueOhlc, true);

    // view=stats when 1d bars are missing must NOT annualize 1m bars as 1d
    const tinyStats = await (await fetch(`${base}/api/history?symbol=TINYUSDT&interval=1m&view=stats`)).json();
    assert.equal(tinyStats.stats, null);
    assert.equal(tinyStats.statsAvailable, false);
  } finally {
    await inst.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("A4.2: live kline volume 100->150->180 with identical last two prices updates to 180; bar rollover independent; reconnect replay never double-adds", () => {
  let now = Date.parse("2026-06-15T10:00:00Z");
  const engine = new BinanceMarketEngine({ enableWebSocket: false, clock: () => now });
  const emitted = [];
  engine.on("kline", (bar) => emitted.push(bar));

  const bar1Open = Date.parse("2026-06-15T10:00:00Z");
  const bar2Open = Date.parse("2026-06-15T10:01:00Z");

  // Same candle: volume 100 -> 150 -> 180, last two ticks have identical close=70010!
  engine.handleKlinePayload({ E: now + 1000, k: { s: "BTCUSDT", i: "1m", t: bar1Open, T: bar2Open - 1, o: "70000", h: "70010", l: "69990", c: "70005", v: "100", q: "7000000", x: false } });
  engine.handleKlinePayload({ E: now + 2000, k: { s: "BTCUSDT", i: "1m", t: bar1Open, T: bar2Open - 1, o: "70000", h: "70010", l: "69990", c: "70010", v: "150", q: "10500000", x: false } });
  engine.handleKlinePayload({ E: now + 3000, k: { s: "BTCUSDT", i: "1m", t: bar1Open, T: bar2Open - 1, o: "70000", h: "70010", l: "69990", c: "70010", v: "180", q: "12600000", x: false } });

  assert.equal(emitted.length, 3);
  assert.equal(emitted[2].close, 70010);
  assert.equal(emitted[2].volume, 180);

  // Reconnect replay of earlier/duplicate packet must NOT double-add or regress volume
  engine.handleKlinePayload({ E: now + 2000, k: { s: "BTCUSDT", i: "1m", t: bar1Open, T: bar2Open - 1, o: "70000", h: "70010", l: "69990", c: "70010", v: "150", q: "10500000", x: false } });
  engine.handleKlinePayload({ E: now + 3000, k: { s: "BTCUSDT", i: "1m", t: bar1Open, T: bar2Open - 1, o: "70000", h: "70010", l: "69990", c: "70010", v: "180", q: "12600000", x: false } });
  assert.equal(emitted.length, 3);
  assert.equal(engine.liveKlines.get("BTCUSDT:1m").volume, 180);

  // Rollover to next minute bar starts independent volume meter
  engine.handleKlinePayload({ E: now + 61_000, k: { s: "BTCUSDT", i: "1m", t: bar2Open, T: bar2Open + 59_999, o: "70010", h: "70020", l: "70005", c: "70015", v: "25", q: "1750000", x: false } });
  assert.equal(emitted.length, 4);
  assert.equal(emitted[3].time, bar2Open);
  assert.equal(emitted[3].volume, 25);
});

test("A4.3: freshness transitions live->delayed->cached on upstream pause, older packets never overwrite newer, 1e-8 tick precision preserved", () => {
  let now = Date.parse("2026-06-15T10:00:00Z");
  const engine = new BinanceMarketEngine({ enableWebSocket: false, clock: () => now });
  engine.exchangeInfo.set("MICROUSDT", {
    symbol: "MICROUSDT", baseAsset: "MICRO", quoteAsset: "USDT", contractType: "PERPETUAL",
    group: "crypto", precision: 8, tickSize: 1e-8, stepSize: 1
  });

  // Ingest quote at t=0 with price 0.00000011
  engine._handleWsMessage(JSON.stringify({
    stream: "!ticker@arr",
    data: [{ e: "24hrTicker", E: now, s: "MICROUSDT", c: "0.00000011", o: "0.00000010", p: "0.00000001", P: "10", h: "0.00000012", l: "0.00000010", v: "100", q: "0.000011", n: 10 }]
  }));
  engine._flushWsEmit();

  const q1 = engine.resolveExact("MICROUSDT", now);
  assert.equal(q1.status, "live");
  assert.equal(q1.precision, 8);
  assert.equal(q1.tickSize, 1e-8);
  assert.equal(q1.price, 0.00000011);
  const origAsOf = q1.asOf;

  // Pause upstream for 20s -> transitions to delayed with original asOf preserved!
  now += 20_000;
  const qDelayed = engine.resolveExact("MICROUSDT", now);
  assert.equal(qDelayed.status, "delayed");
  assert.equal(qDelayed.asOf, origAsOf);

  // Pause upstream for another 40s (total 60s > 45s) -> cached with original asOf preserved!
  now += 40_000;
  const qCached = engine.resolveExact("MICROUSDT", now);
  assert.equal(qCached.status, "cached");
  assert.equal(qCached.asOf, origAsOf);

  // Recovery packet at t=60s with 0.00000012 (distinguishable from 0.00000011!)
  engine._handleWsMessage(JSON.stringify({
    stream: "!ticker@arr",
    data: [{ e: "24hrTicker", E: now, s: "MICROUSDT", c: "0.00000012", o: "0.00000010", p: "0.00000002", P: "20", h: "0.00000012", l: "0.00000010", v: "120", q: "0.000014", n: 12 }]
  }));
  const q2 = engine.resolveExact("MICROUSDT", now);
  assert.equal(q2.status, "live");
  assert.equal(q2.price, 0.00000012);
  assert.notEqual(q1.price, q2.price);

  // Out-of-order older packet (E = now - 30s) must NOT overwrite newer 0.00000012 quote!
  engine._handleWsMessage(JSON.stringify({
    stream: "!ticker@arr",
    data: [{ e: "24hrTicker", E: now - 30_000, s: "MICROUSDT", c: "0.00000009", o: "0.00000010", p: "-0.00000001", P: "-10", h: "0.00000012", l: "0.00000009", v: "90", q: "0.000009", n: 9 }]
  }));
  assert.equal(engine.resolveExact("MICROUSDT", now).price, 0.00000012);
});

test("A4.4 ③–④: 4 panes share 1 upstream kline WS; unsubscribe & background mode restore counts; depth sequence gap triggers resync", async () => {
  const createdSockets = [];
  let depthRestCalls = 0;
  const fetchImpl = async (url) => {
    const s = String(url);
    if (s.includes("/fapi/v1/depth")) {
      depthRestCalls += 1;
      return makeJsonResponse({
        lastUpdateId: depthRestCalls === 1 ? 100 : 200,
        E: Date.now(),
        bids: [["70000", "2.0"]],
        asks: [["70001", "1.5"]]
      });
    }
    return makeJsonResponse([]);
  };

  const engine = new BinanceMarketEngine({
    enableWebSocket: true,
    fetchImpl,
    webSocketFactory: (url) => {
      const ws = new FakeWebSocket(url);
      createdSockets.push(ws);
      return ws;
    }
  });
  engine.exchangeInfo.set("BTCUSDT", {
    symbol: "BTCUSDT", baseAsset: "BTC", quoteAsset: "USDT", contractType: "PERPETUAL", group: "crypto", precision: 1, tickSize: 0.1
  });

  // 4 chart panes subscribe to the SAME (BTCUSDT, 1m) -> ONLY 1 upstream WS created!
  for (let i = 1; i <= 4; i++) {
    const res = engine.subscribeKline(`pane-${i}`, "BTCUSDT", "1m");
    assert.equal(res.ok, true);
    assert.equal(res.refCount, i);
  }
  assert.equal(createdSockets.length, 1, "4 panes on same symbol+interval must create only 1 upstream WS");
  assert.equal(engine.getSubscriptionStats().activeKlineStreams, 1);
  assert.equal(engine.getSubscriptionStats().klineClientRefs, 4);

  // Open WS, then toggle background mode and restore
  createdSockets[0].open();
  engine.setBackgroundMode(true);
  assert.equal(engine.backgroundMode, true);
  engine.setBackgroundMode(false);
  assert.equal(engine.backgroundMode, false);

  // Switch pane-4 to ETHUSDT and remove all panes -> subscription count drops to 0 and WS closes
  engine.unsubscribeKline("pane-4", "BTCUSDT", "1m");
  assert.equal(engine.getSubscriptionStats().klineClientRefs, 3);
  engine.unsubscribeClient("pane-1");
  engine.unsubscribeClient("pane-2");
  engine.unsubscribeClient("pane-3");
  assert.equal(engine.getSubscriptionStats().activeKlineStreams, 0);
  assert.equal(createdSockets[0].closed, true);

  // L2 depth stream sequence integrity & gap resync
  engine.subscribeDepth("desk-1", "BTCUSDT");
  const depthWs = createdSockets[1];
  depthWs.open();
  await new Promise((r) => setTimeout(r, 15)); // allow initial REST snapshot sync (lastUpdateId=100)
  assert.equal(depthRestCalls, 1);

  // Continuous diff (pu=100 -> u=101) applies cleanly
  const okDiff = engine.handleDepthDiff("BTCUSDT", { U: 101, u: 101, pu: 100, b: [["70000", "3.0"]], a: [], E: Date.now() });
  assert.equal(okDiff.applied, true);
  assert.equal(okDiff.gap, false);

  // Sequence gap diff (pu=105 != 101) triggers automatic REST resync!
  const gapDiff = engine.handleDepthDiff("BTCUSDT", { U: 106, u: 106, pu: 105, b: [["69999", "1.0"]], a: [], E: Date.now() });
  assert.equal(gapDiff.gap, true);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(depthRestCalls, 2, "sequence gap must trigger fresh REST depth snapshot resync");

  engine.stopPolling();
  assert.equal(engine.getSubscriptionStats().activeDepthStreams, 0);
});

test("routed market socket delivers klines; silent connection polls, and stale REST cannot regress volume", async t => {
  let now = Date.parse("2026-12-18T16:12:00Z");
  const sockets = [];
  const engine = new BinanceMarketEngine({
    clock: () => now, enableWebSocket: true,
    webSocketFactory: url => { const ws = new FakeWebSocket(url); sockets.push(ws); return ws; }
  });
  engine.exchangeInfo.set("BTCUSDT", {
    symbol: "BTCUSDT", baseAsset: "BTC", quoteAsset: "USDT", contractType: "PERPETUAL", group: "crypto", precision: 1, tickSize: 0.1
  });
  const polls = [];
  t.mock.method(globalThis, "setInterval", (callback, delay) => {
    polls.push({ callback, delay });
    return { unref() {} };
  });
  t.after(() => engine.unsubscribeClient("chart"));
  const tick = { s: "BTCUSDT", i: "1m", t: now, o: "100", h: "104", l: "99", c: "101", v: "80" };
  engine.subscribeKline("chart", "BTCUSDT", "1m");
  assert.equal(sockets[0].url, "wss://fstream.binance.com/market/ws/btcusdt@kline_1m");
  sockets[0].open();
  sockets[0].emitMessage({ E: now, k: tick });
  const key = "BTCUSDT:1m";
  assert.equal(engine.liveKlines.get(key).volume, 80);
  sockets[0].emitMessage({ E: now + 1, k: { ...tick, l: "0", v: "90" } });
  sockets[0].emitMessage({ E: now + 1, k: { ...tick, s: "ETHUSDT" } });
  assert.equal(engine.liveKlines.get(key).low, 99);
  assert.equal(engine.liveKlines.has("ETHUSDT:1m"), false);
  let requests = 0;
  engine.fetchKlines = async () => {
    requests++;
    return [{ time: tick.t, open: 100, high: 104, low: 99, close: 100, volume: 40 }];
  };
  await polls.at(-1).callback();
  assert.equal(requests, 0);
  now += 31000;
  await polls.at(-1).callback();
  assert.equal(requests, 1);
  assert.equal(engine.liveKlines.get(key).volume, 80);
  now = tick.t + 60000;
  sockets[0].emitMessage({ E: now, k: { ...tick, t: now, v: "2" } });
  assert.equal(engine.liveKlines.get(key).volume, 2);
  await polls.at(-1).callback();
  assert.equal(requests, 1);
  engine.subscribeDepth("chart", "BTCUSDT");
  assert.equal(sockets[1].url, "wss://fstream.binance.com/public/ws/btcusdt@depth@100ms");
});
