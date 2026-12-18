import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalStore, getCalendarDateInTimeZone } from "../../src/storage/store.mjs";
import { createServer } from "../../server.mjs";

function makeMockMarket(quotesMap) {
  return {
    resolveInstrument(query) {
      const k = String(query || "").toLowerCase();
      return quotesMap.get(k) || quotesMap.get(String(query || "").toUpperCase()) || null;
    },
    resolveExact(query) {
      return this.resolveInstrument(query);
    }
  };
}

async function withStore(fn) {
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-a2-"));
  try {
    const store = new LocalStore(dir);
    await store.init();
    await fn(store);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("A2.1: buying today at 110 with +10% ticker change has dayPnl=0 and unrealizedPnl=0", async () => {
  await withStore(async (store) => {
    const pfId = store.getPortfolios()[0].id;
    const today = "2026-06-15";
    await store.addTransaction(pfId, { symbol: "TESTA", instrumentId: "testa", type: "buy", qty: 1, price: 110, date: today });
    const market = makeMockMarket(new Map([
      ["testa", { id: "testa", symbol: "TESTA", label: "测试A", price: 110, changePercent: 10, group: "stocks" }]
    ]));
    const snap = store.computePortfolioSnapshot(pfId, market, {
      now: Date.parse(`${today}T12:00:00Z`),
      dayTimeZone: "UTC",
      dayOpenPrices: new Map([["testa", 100]])
    });
    assert.equal(snap.summary.dayPnl, 0);
    assert.equal(snap.summary.unrealizedPnl, 0);
    assert.equal(snap.summary.valuationComplete, true);
    assert.equal(snap.summary.dayTimeZone, "UTC");
  });
});

test("A2.2: start 2@100 (cost 90), sell 1@115, curr 110 => dayPnl +25, realized +25, unrealized +20", async () => {
  await withStore(async (store) => {
    const pfId = store.getPortfolios()[0].id;
    await store.addTransaction(pfId, { symbol: "TESTB", instrumentId: "testb", type: "buy", qty: 2, price: 90, date: "2026-06-10" });
    await store.addTransaction(pfId, { symbol: "TESTB", instrumentId: "testb", type: "sell", qty: 1, price: 115, date: "2026-06-15" });
    const market = makeMockMarket(new Map([
      ["testb", { id: "testb", symbol: "TESTB", label: "测试B", price: 110, changePercent: 10, group: "stocks" }]
    ]));
    const snap = store.computePortfolioSnapshot(pfId, market, {
      now: Date.parse("2026-06-15T12:00:00Z"),
      dayTimeZone: "UTC",
      dayOpenPrices: new Map([["testb", 100]])
    });
    assert.equal(snap.summary.dayPnl, 25);
    assert.equal(snap.summary.realizedPnl, 25);
    assert.equal(snap.summary.unrealizedPnl, 20);
  });
});

test("A2.3: full close today (start 1@100, cost 95, sell 1@108) => marketValue 0, dayPnl +8, realized +13", async () => {
  await withStore(async (store) => {
    const pfId = store.getPortfolios()[0].id;
    await store.addTransaction(pfId, { symbol: "TESTC", instrumentId: "testc", type: "buy", qty: 1, price: 95, date: "2026-06-10" });
    await store.addTransaction(pfId, { symbol: "TESTC", instrumentId: "testc", type: "sell", qty: 1, price: 108, date: "2026-06-15" });
    const market = makeMockMarket(new Map([
      ["testc", { id: "testc", symbol: "TESTC", label: "测试C", price: 108, changePercent: 8, group: "stocks" }]
    ]));
    const snap = store.computePortfolioSnapshot(pfId, market, {
      now: Date.parse("2026-06-15T12:00:00Z"),
      dayTimeZone: "UTC",
      dayOpenPrices: new Map([["testc", 100]])
    });
    assert.equal(snap.summary.totalMarketValue, 0);
    assert.equal(snap.summary.dayPnl, 8);
    assert.equal(snap.summary.realizedPnl, 13);
    assert.equal(snap.closedToday.length, 1);
    assert.equal(snap.closedToday[0].dayPnl, 8);
  });
});

test("A2.4: missing quote keeps currentPrice=null & valuationComplete=false; recovers cleanly to +2 at price 112", async () => {
  await withStore(async (store) => {
    const pfId = store.getPortfolios()[0].id;
    await store.addTransaction(pfId, { symbol: "TESTD", instrumentId: "testd", type: "buy", qty: 1, price: 110, date: "2026-06-15" });
    const snapMissing = store.computePortfolioSnapshot(pfId, makeMockMarket(new Map()), {
      now: Date.parse("2026-06-15T12:00:00Z"),
      dayTimeZone: "UTC"
    });
    assert.equal(snapMissing.positions[0].currentPrice, null);
    assert.equal(snapMissing.positions[0].marketValue, null);
    assert.equal(snapMissing.positions[0].unrealizedPnl, null);
    assert.equal(snapMissing.summary.valuationComplete, false);
    assert.deepEqual(snapMissing.summary.missingSymbols, ["TESTD"]);

    const snapRecovered = store.computePortfolioSnapshot(
      pfId,
      makeMockMarket(new Map([["testd", { id: "testd", symbol: "TESTD", label: "测试D", price: 112, changePercent: 1.8 }]])),
      { now: Date.parse("2026-06-15T12:00:00Z"), dayTimeZone: "UTC" }
    );
    assert.equal(snapRecovered.summary.valuationComplete, true);
    assert.equal(snapRecovered.positions[0].unrealizedPnl, 2);
    assert.equal(snapRecovered.summary.unrealizedPnl, 2);
  });
});

test("A2.5: missing day-open price preserves marketValue=100 & unrealizedPnl=+10 while dayPnl=null", async () => {
  await withStore(async (store) => {
    const pfId = store.getPortfolios()[0].id;
    await store.addTransaction(pfId, { symbol: "TESTE", instrumentId: "teste", type: "buy", qty: 1, price: 90, date: "2026-06-10" });
    const market = makeMockMarket(new Map([["teste", { id: "teste", symbol: "TESTE", label: "测试E", price: 100, changePercent: 5 }]]));
    const snap = store.computePortfolioSnapshot(pfId, market, {
      now: Date.parse("2026-06-15T12:00:00Z"),
      dayTimeZone: "UTC",
      dayOpenPrices: new Map()
    });
    assert.equal(snap.summary.totalMarketValue, 100);
    assert.equal(snap.summary.unrealizedPnl, 10);
    assert.equal(snap.summary.dayPnl, null);
    assert.equal(snap.summary.dayPnlComplete, false);
    assert.deepEqual(snap.summary.missingDayOpenSymbols, ["TESTE"]);
  });
});

test("A2.6 & ④: timezone calendar boundary without UTC shift, unpinned held symbol in /api/markets, historical curve with null gaps & portfolio comparison", async () => {
  await withStore(async (store) => {
    // 2026-06-15 17:00 UTC is 2026-06-16 01:00 Asia/Shanghai
    const nowMs = Date.parse("2026-06-15T17:00:00Z");
    assert.equal(getCalendarDateInTimeZone(nowMs, "UTC"), "2026-06-15");
    assert.equal(getCalendarDateInTimeZone(nowMs, "Asia/Shanghai"), "2026-06-16");

    const pf1 = store.getPortfolios()[0].id;
    const pf2Obj = await store.createPortfolio("对比组合");
    const pf2 = pf2Obj.id;

    // PF1: buy 1@100 on 06-10, buy 1@120 on 06-12 (capital inflow = 120, price return separated!)
    await store.addTransaction(pf1, { symbol: "AAA", instrumentId: "aaa", type: "buy", qty: 1, price: 100, date: "2026-06-10" });
    await store.addTransaction(pf1, { symbol: "AAA", instrumentId: "aaa", type: "buy", qty: 1, price: 120, date: "2026-06-12" });

    // PF2: starts on 06-11, buy 1@100 on 06-11
    await store.addTransaction(pf2, { symbol: "AAA", instrumentId: "aaa", type: "buy", qty: 1, price: 110, date: "2026-06-11" });

    // Daily closes with an explicit missing gap on 2026-06-13!
    const dailyPrices = new Map([
      ["aaa", new Map([
        ["2026-06-10", 105],
        ["2026-06-11", 110],
        ["2026-06-12", 120],
        // 2026-06-13 intentionally missing -> MUST remain null, never 0!
        ["2026-06-14", 130]
      ])]
    ]);

    const hist = store.computePortfolioHistory(pf1, dailyPrices, { fromDate: "2026-06-10", toDate: "2026-06-14", dayTimeZone: "UTC" });
    assert.equal(hist.series.length, 5);

    const d10 = hist.series.find((p) => p.date === "2026-06-10");
    assert.equal(d10.marketValue, 105);
    assert.equal(d10.cashFlow, 100);
    assert.equal(d10.dailyPricePnl, 5);

    const d12 = hist.series.find((p) => p.date === "2026-06-12");
    assert.equal(d12.marketValue, 240); // 2 * 120
    assert.equal(d12.cashFlow, 120); // capital inflow
    // Previous day MV was 110; today MV is 240; net cash inflow is 120 => pure price PnL is 240 - 110 - 120 = +10!
    assert.equal(d12.dailyPricePnl, 10);

    const d13 = hist.series.find((p) => p.date === "2026-06-13");
    assert.equal(d13.valuationComplete, false);
    assert.equal(d13.marketValue, null, "missing daily price must stay null, never 0");
    assert.equal(d13.dailyPricePnl, null);

    const d14 = hist.series.find((p) => p.date === "2026-06-14");
    assert.equal(d14.marketValue, 260); // 2 * 130
    assert.equal(d14.totalPnl, 40); // 260 - 220

    // Portfolio comparison uses common window 06-11..06-14 and preserves gap on 06-13
    const cmp = store.comparePortfolios([pf1, pf2], dailyPrices, { metric: "pnl", dayTimeZone: "UTC", toDate: "2026-06-14" });
    assert.deepEqual(cmp.commonRange, { startDate: "2026-06-11", endDate: "2026-06-14" });
    assert.equal(cmp.portfolios[0].points.find((p) => p.date === "2026-06-13").value, null);
    assert.equal(cmp.portfolios[0].points.find((p) => p.date === "2026-06-14").value, 30); // totalPnl 40 - base 10
    assert.equal(cmp.portfolios[1].points.find((p) => p.date === "2026-06-14").value, 20); // totalPnl 20 - base 0
  });

  // Unpinned non-curated holding must be covered in /api/markets (withWatchedQuotes)
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-a2-watch-"));
  const fetchImpl = async (url) => {
    const s = String(url);
    if (s.includes("/fapi/v1/exchangeInfo")) {
      return {
        ok: true, status: 200, headers: new Map(),
        json: async () => ({
          symbols: [
            { symbol: "BTCUSDT", status: "TRADING", contractType: "PERPETUAL", baseAsset: "BTC", quoteAsset: "USDT", filters: [{ filterType: "PRICE_FILTER", tickSize: "0.1" }] },
            { symbol: "UNPINNEDUSDT", status: "TRADING", contractType: "PERPETUAL", baseAsset: "UNPINNED", quoteAsset: "USDT", filters: [{ filterType: "PRICE_FILTER", tickSize: "0.01" }] }
          ]
        })
      };
    }
    if (s.includes("/fapi/v1/fundingInfo")) return { ok: true, status: 200, headers: new Map(), json: async () => [] };
    if (s.includes("/fapi/v1/ticker/24hr")) {
      return {
        ok: true, status: 200, headers: new Map(),
        json: async () => [
          { symbol: "BTCUSDT", lastPrice: "70000", openPrice: "69000", priceChange: "1000", priceChangePercent: "1.45", highPrice: "71000", lowPrice: "68000", volume: "100", quoteVolume: "7000000", count: 100, closeTime: Date.now() },
          { symbol: "UNPINNEDUSDT", lastPrice: "42.5", openPrice: "40", priceChange: "2.5", priceChangePercent: "6.25", highPrice: "43", lowPrice: "39", volume: "1000", quoteVolume: "42500", count: 50, closeTime: Date.now() }
        ]
      };
    }
    if (s.includes("/fapi/v1/premiumIndex")) return { ok: true, status: 200, headers: new Map(), json: async () => [] };
    return { ok: false, status: 404, headers: new Map(), json: async () => ({}) };
  };
  const inst = await createServer({ port: 0, dataDir: dir, autoPoll: false, fetchImpl });
  const { host, port } = await inst.listen();
  try {
    await inst.market.refreshAll(true);
    const pfId = inst.store.getPortfolios()[0].id;
    await inst.store.addTransaction(pfId, { symbol: "UNPINNED", instrumentId: "unpinnedusdt", futuresSymbol: "UNPINNEDUSDT", type: "buy", qty: 10, price: 40, date: "2026-06-15" });
    const marketsRes = await (await fetch(`http://${host}:${port}/api/markets`)).json();
    assert.ok(marketsRes.quotes.some((q) => q.futuresSymbol === "UNPINNEDUSDT"), "unpinned portfolio holding must be included in /api/markets");
  } finally {
    await inst.close();
    await rm(dir, { recursive: true, force: true });
  }
});
