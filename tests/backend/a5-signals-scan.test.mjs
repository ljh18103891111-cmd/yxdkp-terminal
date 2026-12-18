import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine, compareScanRuns } from "../../src/analytics/engine.mjs";
import { SignalJournal, evaluateSignalAgainstBars } from "../../src/analytics/journal.mjs";
import { LocalStore } from "../../src/storage/store.mjs";
import { createServer } from "../../server.mjs";

const FOUR_H = 4 * 60 * 60_000;

function make4hTrendBars(count, basePrice, step, startMs, includeUnclosed = false) {
  const bars = [];
  for (let i = 0; i < count; i++) {
    const t = startMs + i * FOUR_H;
    const c = basePrice + i * step;
    bars.push({
      time: t,
      closeTime: t + FOUR_H - 1,
      date: new Date(t).toISOString().slice(0, 16),
      open: c - step * 0.3,
      high: c + Math.abs(step) * 0.5 + 5,
      low: c - Math.abs(step) * 0.5 - 5,
      close: c,
      volume: 1000,
      isClosed: includeUnclosed && i === count - 1 ? false : true
    });
  }
  return bars;
}

test("A5.1: viewing/refreshing /api/trading-signals 10x NEVER writes journal; 4H scheduler writes once per closed bucket and is restart-idempotent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-a5-1-"));
  const fixedNow = Date.parse("2026-06-15T12:15:00Z"); // 12:00 bucket is open; 08:00 bucket is closed
  const startMs = Date.parse("2026-06-01T00:00:00Z");
  const rawKlines = [];
  for (let i = 0; i < 88; i++) {
    const t = startMs + i * FOUR_H;
    const c = 60000 + i * 150;
    rawKlines.push([t, String(c - 40), String(c + 80), String(c - 80), String(c), "100", t + FOUR_H - 1, "6000000"]);
  }

  const fetchImpl = async (url) => {
    const s = String(url);
    if (s.includes("/fapi/v1/exchangeInfo")) {
      return { ok: true, status: 200, headers: new Map(), json: async () => ({ symbols: [{ symbol: "BTCUSDT", status: "TRADING", contractType: "PERPETUAL", baseAsset: "BTC", quoteAsset: "USDT", filters: [{ filterType: "PRICE_FILTER", tickSize: "0.1" }] }] }) };
    }
    if (s.includes("/fapi/v1/fundingInfo")) return { ok: true, status: 200, headers: new Map(), json: async () => [] };
    if (s.includes("/fapi/v1/ticker/24hr")) {
      return { ok: true, status: 200, headers: new Map(), json: async () => [{ symbol: "BTCUSDT", lastPrice: "73000", openPrice: "71000", priceChange: "2000", priceChangePercent: "2.8", highPrice: "73500", lowPrice: "70500", volume: "1000", quoteVolume: "73000000", count: 1000, closeTime: fixedNow }] };
    }
    if (s.includes("/fapi/v1/premiumIndex")) return { ok: true, status: 200, headers: new Map(), json: async () => [] };
    if (s.includes("/fapi/v1/klines")) {
      return { ok: true, status: 200, headers: new Map(), json: async () => (s.includes("symbol=BTCUSDT") ? rawKlines : []) };
    }
    return { ok: false, status: 404, headers: new Map(), json: async () => ({}) };
  };

  const inst = await createServer({ port: 0, dataDir: dir, autoPoll: false, fetchImpl, clock: () => fixedNow });
  const { host, port } = await inst.listen();
  try {
    await inst.market.refreshAll(true);

    // Open & refresh /api/trading-signals 10 times with force=1 -> ZERO journal writes!
    for (let i = 0; i < 10; i++) {
      const res = await fetch(`http://${host}:${port}/api/trading-signals?force=1`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.readOnlyView, true);
      assert.ok(data.signals.length >= 1);
    }
    const journalFile = join(dir, "signals-journal.jsonl");
    assert.equal(existsSync(journalFile), false, "viewing /api/trading-signals 10x must NEVER create or write journal");
    assert.equal(inst.signalJournal.entries.length, 0);

    // Dedicated 4H scheduler records closed 4H bar exactly once
    const run1 = await inst.analytics.runScheduledSignalCycle({ now: fixedNow });
    assert.equal(run1.recordedCount, 1);
    assert.equal(existsSync(journalFile), true);
    assert.equal(inst.signalJournal.entries.length, 1);
    assert.ok(inst.signalJournal.entries[0].barTime < Math.floor(fixedNow / FOUR_H) * FOUR_H, "must record closed bar, not open 12:00 bucket");

    // Re-running scheduler in same 4H cycle records 0 duplicates
    const run2 = await inst.analytics.runScheduledSignalCycle({ now: fixedNow + 60_000 });
    assert.equal(run2.recordedCount, 0);
    assert.equal(inst.signalJournal.entries.length, 1);

    // Restarting with fresh SignalJournal from same dir & running scheduler again records 0 duplicates
    const reloadedJournal = new SignalJournal(dir);
    await reloadedJournal.init();
    assert.equal(reloadedJournal.entries.length, 1);
    const analytics2 = new AnalyticsEngine({ marketEngine: inst.market, signalJournal: reloadedJournal, clock: () => fixedNow });
    const run3 = await analytics2.runScheduledSignalCycle({ now: fixedNow });
    assert.equal(run3.recordedCount, 0);
    assert.equal(reloadedJournal.entries.length, 1);
  } finally {
    await inst.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("A5.2: win-rate denominator uses closed only, 0 closed => null, consistent wins formula, same-bar SL+TP conservative tie-breaker", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-a5-2-"));
  try {
    const journal = new SignalJournal(dir, { maxHorizonBars: 3 });
    await journal.init();

    // 0 closed samples => winRatePct=null, avgR=null
    assert.equal(journal.getSummary().winRatePct, null);
    assert.equal(journal.getSummary().avgR, null);

    const t0 = Date.parse("2026-06-10T00:00:00Z");
    await journal.recordSignals([
      { id: "sig-bitcoin", instrumentId: "bitcoin", symbol: "BTC", futuresSymbol: "BTCUSDT", barTime: t0, direction: "long", strength: 80, entry: 100, stopLoss: 90, takeProfit: 120, riskReward: "1 : 2.00" },
      { id: "sig-bitcoin", instrumentId: "bitcoin", symbol: "BTC", futuresSymbol: "BTCUSDT", barTime: t0 + FOUR_H * 5, direction: "long", strength: 80, entry: 125, stopLoss: 115, takeProfit: 145, riskReward: "1 : 2.00" }
    ]);

    // First signal hits TP (win = +2R), second signal remains open (no subsequent closed bar yet)
    const barsMap = new Map([
      ["BTCUSDT", [
        { time: t0 + FOUR_H, closeTime: t0 + FOUR_H * 2 - 1, high: 122, low: 98, close: 121, isClosed: true }
      ]]
    ]);
    await journal.evaluateWithBarsMap(barsMap);

    const st = journal.getInstrumentStats("bitcoin");
    assert.equal(st.samples, 2);
    assert.equal(st.closed, 1);
    assert.equal(st.open, 1);
    assert.equal(st.wins, 1);
    assert.equal(st.winRatePct, 100);
    assert.equal(st.avgR, 2);

    // Boundary rule: same bar touching BOTH SL and TP -> conservative sl_first loss (-1R)
    const tieRes = evaluateSignalAgainstBars(
      { direction: "long", barTime: t0, entry: 100, stopLoss: 90, takeProfit: 120 },
      [{ time: t0 + FOUR_H, high: 130, low: 85, close: 110, isClosed: true }],
      3
    );
    assert.equal(tieRes.outcome, "loss");
    assert.equal(tieRes.rMultiple, -1);
    assert.equal(tieRes.tieBreaker, "sl_first");

    // Boundary rule: expired positive counts in both wins & winRatePct consistently
    const expRes = evaluateSignalAgainstBars(
      { direction: "long", barTime: t0, entry: 100, stopLoss: 90, takeProfit: 120 },
      [
        { time: t0 + FOUR_H, high: 105, low: 95, close: 103, isClosed: true },
        { time: t0 + FOUR_H * 2, high: 108, low: 98, close: 106, isClosed: true },
        { time: t0 + FOUR_H * 3, high: 110, low: 101, close: 105, isClosed: true }
      ],
      3
    );
    assert.equal(expRes.outcome, "expired");
    assert.equal(expRes.rMultiple, 0.5);

    // Equity curve traces back to exact signalKey
    const curve = journal.getEquityCurve({ instrumentId: "bitcoin" });
    assert.equal(curve.length, 1);
    assert.equal(curve[0].signalKey, `sig-bitcoin:${t0}`);
    assert.equal(curve[0].cumulativeR, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("A5.3 & A5.4 ③–④: 80 symbols fast(28/80) vs full(80/80), cancellation stops new fetches, short history never fabricates 1Y return, deterministic & diffable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-a5-3-"));
  try {
    const store = new LocalStore(dir);
    await store.init();

    // Build 80 mock perpetuals: 70 full-year, 5 short-history (30 bars), 3 too-short (3 bars -> skipped), 2 failing fetch
    const allQuotes = new Map();
    const quotesList = [];
    for (let i = 1; i <= 80; i++) {
      const sym = `SYM${String(i).padStart(2, "0")}`;
      const fut = `${sym}USDT`;
      const q = { id: fut.toLowerCase(), symbol: sym, futuresSymbol: fut, label: sym, group: "crypto", groups: ["crypto"], price: 100 + i, changePercent: 1, fundingRate: 0.0001 };
      allQuotes.set(fut, q);
      quotesList.push(q);
    }

    const startDay = Date.parse("2025-06-15T00:00:00Z");
    const makeDaily = (n, base) =>
      Array.from({ length: n }, (_, k) => ({
        time: startDay + k * 86_400_000,
        date: new Date(startDay + k * 86_400_000).toISOString().slice(0, 10),
        open: base + k * 0.2,
        high: base + k * 0.2 + 1,
        low: base + k * 0.2 - 1,
        close: base + k * 0.2,
        volume: 1000
      }));

    let fetchCount = 0;
    const mockMarket = {
      allBinanceQuotes: allQuotes,
      getSnapshot: () => ({ quotes: quotesList.slice(0, 30) }),
      resolveInstrument: (s) => allQuotes.get(String(s).toUpperCase()) || null,
      async fetchKlines(fut) {
        fetchCount += 1;
        const idx = Number(fut.replace(/[^0-9]/g, ""));
        if (idx === 79 || idx === 80) throw new Error("Simulated upstream error");
        if (idx >= 76 && idx <= 78) return makeDaily(3, 100); // < 5 bars -> skipped insufficient_history
        if (idx >= 71 && idx <= 75) return makeDaily(30, 100); // short history (< 1Y)
        return makeDaily(366, 100 + idx);
      }
    };

    const analytics = new AnalyticsEngine({ marketEngine: mockMarket, store, clock: () => Date.parse("2026-06-15T00:00:00Z") });

    // 1. Fast mode reports 28/80 clearly
    const fastRes = await analytics.runCycleScan({ scope: "fast", scenario: "baseline", recordHistory: true });
    assert.equal(fastRes.scanMeta.availableCount, 80);
    assert.equal(fastRes.scanMeta.requestedCount, 28);
    assert.ok(fastRes.scanMeta.scopeLabel.includes("28/80"));

    // 2. Full mode accounts for all 80 symbols (75 succeeded + 3 skipped insufficient + 2 failed = 80)
    const fullRes1 = await analytics.runCycleScan({ scope: "all", scenario: "baseline", recordHistory: true });
    assert.equal(fullRes1.scanMeta.availableCount, 80);
    assert.equal(fullRes1.scanMeta.requestedCount, 80);
    assert.equal(fullRes1.scanMeta.succeededCount, 75);
    assert.equal(fullRes1.scanMeta.skippedCount, 5);
    assert.equal(fullRes1.scanMeta.failedCount, 2);
    assert.equal(fullRes1.scanMeta.succeededCount + fullRes1.scanMeta.skippedCount, 80);

    // Short history (SYM71) must NOT fabricate ret12mPct or claim 1Y zScore!
    const shortItem = fullRes1.items.find((x) => x.symbol === "SYM71");
    assert.ok(shortItem);
    assert.equal(shortItem.insufficientHistory, true);
    assert.equal(shortItem.ret12mPct, null);
    assert.equal(shortItem.zScore1y, null);

    // 3. Deterministic repeatability on same fixed data (A5.4)
    const fullRes2 = await analytics.runCycleScan({ scope: "all", scenario: "baseline" });
    assert.deepEqual(
      fullRes1.items.map((x) => ({ id: x.id, score: x.score, stage: x.stage })),
      fullRes2.items.map((x) => ({ id: x.id, score: x.score, stage: x.stage }))
    );

    // History diff distinguishes parameter changes vs instrument changes
    const altScenario = await analytics.runCycleScan({ scope: "all", scenario: "easing_cycle", recordHistory: true });
    const diff = compareScanRuns(fullRes1, altScenario);
    assert.equal(diff.hasParamChanges, true);
    assert.ok(diff.paramChanges.some((p) => p.param === "scenario" && p.from === "baseline" && p.to === "easing_cycle"));

    // 4. Cancellation stops issuing new requests immediately
    const ac = new AbortController();
    fetchCount = 0;
    const slowMarket = {
      ...mockMarket,
      async fetchKlines(fut) {
        fetchCount += 1;
        await new Promise((r) => setTimeout(r, 10));
        if (fetchCount >= 3) ac.abort();
        return makeDaily(366, 100);
      }
    };
    const cancelAnalytics = new AnalyticsEngine({ marketEngine: slowMarket, store });
    const cancelledRes = await cancelAnalytics.runCycleScan({ scope: "all", concurrency: 2, signal: ac.signal });
    assert.equal(cancelledRes.scanMeta.cancelled, true);
    assert.ok(fetchCount < 20, `expected early abort far below 80 fetches, got ${fetchCount}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
