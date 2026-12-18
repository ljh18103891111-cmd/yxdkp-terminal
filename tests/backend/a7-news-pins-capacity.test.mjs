import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalStore, MAX_PINS, MAX_ALERTS } from "../../src/storage/store.mjs";
import { NewsAggregator, deduplicateNewsItems } from "../../src/news/aggregator.mjs";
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

test("A7.1: 61st pin and 101st alert are rejected with 409 CAPACITY_EXCEEDED without silently dropping old items; replaceId works", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-a7-1-"));
  try {
    const store = new LocalStore(dir);
    await store.init();

    // Fill 60 pins
    const sixty = Array.from({ length: MAX_PINS }, (_, i) => `inst-${i + 1}`);
    await store.setPins(sixty);
    assert.equal(store.getPins().length, MAX_PINS);

    // 61st pin MUST fail with 409 and preserve all 60 existing pins!
    await assert.rejects(
      () => store.addPin("inst-61"),
      (err) => err.status === 409 && err.code === "CAPACITY_EXCEEDED" && err.details.limit === MAX_PINS
    );
    assert.equal(store.getPins().length, MAX_PINS);
    assert.equal(store.getPins()[0], "inst-1");
    assert.ok(!store.getPins().includes("inst-61"));

    // Explicit replacement works cleanly
    const replacedPins = await store.addPin("inst-61", { replaceId: "inst-60" });
    assert.equal(replacedPins.length, MAX_PINS);
    assert.ok(replacedPins.includes("inst-61"));
    assert.ok(!replacedPins.includes("inst-60"));

    // Fill 100 alerts
    const hundred = Array.from({ length: MAX_ALERTS }, (_, i) => ({
      id: `al-${i + 1}`, symbol: "BTC", instrumentId: "bitcoin", op: ">", threshold: 50000 + i
    }));
    await store.setAlerts(hundred);
    assert.equal(store.getAlerts().length, MAX_ALERTS);

    // 101st alert MUST fail with 409 and preserve all 100 existing alerts (including the oldest!)
    await assert.rejects(
      () => store.addAlert({ symbol: "BTC", instrumentId: "bitcoin", op: ">", threshold: 99999 }),
      (err) => err.status === 409 && err.code === "CAPACITY_EXCEEDED" && err.details.limit === MAX_ALERTS
    );
    assert.equal(store.getAlerts().length, MAX_ALERTS);
    assert.ok(store.getAlerts().some((a) => a.id === "al-100"), "oldest alert must NOT be silently evicted");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("A7.2: contract count 818 -> 824 stays consistent across /api/instruments/search and /api/markets; news group & query intersect", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-a7-2-"));
  let symbolCount = 818;
  const makeSymbols = (n) =>
    Array.from({ length: n }, (_, i) => ({
      symbol: i === 0 ? "BTCUSDT" : `COIN${i}USDT`,
      status: "TRADING",
      contractType: "PERPETUAL",
      baseAsset: i === 0 ? "BTC" : `COIN${i}`,
      quoteAsset: "USDT",
      filters: [{ filterType: "PRICE_FILTER", tickSize: "0.01" }]
    }));
  const makeTickers = (n) =>
    Array.from({ length: n }, (_, i) => ({
      symbol: i === 0 ? "BTCUSDT" : `COIN${i}USDT`,
      lastPrice: String(10 + i),
      openPrice: String(10 + i),
      priceChange: "0.1",
      priceChangePercent: "1.0",
      highPrice: String(11 + i),
      lowPrice: String(9 + i),
      volume: "100",
      quoteVolume: String(10000 + i),
      count: 10,
      closeTime: Date.now()
    }));

  const fetchImpl = async (url) => {
    const s = String(url);
    if (s.includes("/fapi/v1/exchangeInfo")) return makeJsonRes({ symbols: makeSymbols(symbolCount) });
    if (s.includes("/fapi/v1/fundingInfo")) return makeJsonRes([]);
    if (s.includes("/fapi/v1/ticker/24hr")) return makeJsonRes(makeTickers(symbolCount));
    if (s.includes("/fapi/v1/premiumIndex")) return makeJsonRes([]);
    return makeJsonRes({}, 404);
  };

  const inst = await createServer({ port: 0, dataDir: dir, autoPoll: false, fetchImpl });
  const { host, port } = await inst.listen();
  const base = `http://${host}:${port}`;
  try {
    await inst.market.refreshAll(true);
    let mkt = await (await fetch(`${base}/api/markets`)).json();
    let srch = await (await fetch(`${base}/api/instruments/search?q=BTC`)).json();
    assert.equal(mkt.universe.totalPerpetuals, 818);
    assert.equal(srch.totalPerpetuals, 818);
    assert.equal(srch.universe.totalPerpetuals, 818);

    // Contract count increases from 818 to 824 -> both endpoints immediately match 824!
    symbolCount = 824;
    await inst.market.ensureExchangeInfo(true);
    await inst.market.refreshAll(true);
    mkt = await (await fetch(`${base}/api/markets`)).json();
    srch = await (await fetch(`${base}/api/instruments/search?q=BTC`)).json();
    assert.equal(mkt.universe.totalPerpetuals, 824);
    assert.equal(srch.totalPerpetuals, 824);
    assert.equal(srch.universe.totalPerpetuals, 824);

    // Seed news items across groups & verify group + q intersection
    inst.news.items = deduplicateNewsItems([
      { title: "Bitcoin surges past 75000 on ETF inflows", summary: "Crypto rally", link: "https://example.com/btc-1", publishedAt: new Date().toISOString(), sourceId: "coindesk", sourceName: "CoinDesk", defaultGroup: "crypto", lang: "en" },
      { title: "Gold hits record high amid geopolitical tension", summary: "Bullion demand", link: "https://example.com/gold-1", publishedAt: new Date().toISOString(), sourceId: "bbc-world", sourceName: "BBC", defaultGroup: "metals", lang: "en" },
      { title: "Ethereum staking demand rises", summary: "ETH validators grow", link: "https://example.com/eth-1", publishedAt: new Date().toISOString(), sourceId: "decrypt", sourceName: "Decrypt", defaultGroup: "crypto", lang: "en" }
    ]);
    inst.news.lastUpdated = Date.now();

    const inter = await (await fetch(`${base}/api/news?group=crypto&q=bitcoin`)).json();
    assert.equal(inter.total, 1);
    assert.equal(inter.items[0].title, "Bitcoin surges past 75000 on ETF inflows");

    const mismatch = await (await fetch(`${base}/api/news?group=metals&q=bitcoin`)).json();
    assert.equal(mismatch.total, 0);
  } finally {
    await inst.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("A7.3 ③: syndicated reprints merge preserving both sources; different earnings figures remain separate; flat pins, groups & reading queue preserved", async () => {
  const nowIso = new Date().toISOString();
  const deduped = deduplicateNewsItems([
    // Same event: original + syndicated reprint with publisher suffix & UTM params -> MUST merge and keep both sources!
    {
      title: "Federal Reserve signals steady interest rates for Q3 - Reuters",
      summary: "Fed policymakers hold rates steady.",
      link: "https://reuters.com/markets/fed-q3-steady?utm_source=twitter",
      publishedAt: nowIso,
      sourceId: "cnbc-world",
      sourceName: "Reuters",
      defaultGroup: "fx",
      lang: "en"
    },
    {
      title: "Federal Reserve signals steady interest rates for Q3 | Bloomberg",
      summary: "",
      link: "https://bloomberg.com/news/fed-q3-steady",
      publishedAt: nowIso,
      sourceId: "marketwatch",
      sourceName: "Bloomberg",
      defaultGroup: "fx",
      lang: "en"
    },
    // Two earnings reports with long shared prefix & DIFFERENT numbers -> MUST remain TWO separate items!
    {
      title: "NVIDIA Corporation announces quarterly data center revenue reaching $35.1B exceeding consensus",
      summary: "Q3 results",
      link: "https://example.com/nvda-351",
      publishedAt: nowIso,
      sourceId: "cnbc-markets",
      sourceName: "CNBC",
      defaultGroup: "stocks",
      lang: "en"
    },
    {
      title: "NVIDIA Corporation announces quarterly data center revenue reaching $38.2B exceeding consensus",
      summary: "Q4 results",
      link: "https://example.com/nvda-382",
      publishedAt: nowIso,
      sourceId: "cnbc-markets",
      sourceName: "CNBC",
      defaultGroup: "stocks",
      lang: "en"
    }
  ]);

  assert.equal(deduped.length, 3, "reprint merges into 1, two distinct earnings stay 2 => total 3");
  const fedCluster = deduped.find((d) => d.title.includes("Federal Reserve"));
  assert.ok(fedCluster);
  assert.equal(fedCluster.sourceCount, 2);
  assert.deepEqual(fedCluster.sources.map((s) => s.sourceName).sort(), ["Bloomberg", "Reuters"]);

  const nvdaItems = deduped.filter((d) => d.title.includes("NVIDIA Corporation"));
  assert.equal(nvdaItems.length, 2, "different revenue numbers ($35.1B vs $38.2B) must NOT merge");

  // Upgrade persistence: flat pin order + watchlist groups + reading queue + news subscriptions
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-a7-3-"));
  try {
    const store = new LocalStore(dir);
    await store.init();
    await store.setPins(["solana", "bitcoin", "xauusd"]);
    await store.setWatchlistGroups([{ id: "core", name: "核心观察", color: "#F6C945", order: 0, items: ["bitcoin", "xauusd"] }]);
    await store.setReadingQueue([{ id: fedCluster.aliasIds[0], title: fedCluster.title, link: fedCluster.link, sourceName: "Reuters", publishedAt: nowIso }]);
    await store.setNewsPreferences({ subscriptions: [{ id: "sub-fed", keyword: "Federal Reserve", groups: ["fx"], enabled: true }], readIds: [fedCluster.aliasIds[0]] });

    const reloaded = new LocalStore(dir);
    await reloaded.init();
    assert.deepEqual(reloaded.getPins(), ["solana", "bitcoin", "xauusd"]);
    assert.equal(reloaded.getWatchlistGroups()[0].name, "核心观察");
    assert.equal(reloaded.getReadingQueue()[0].id, fedCluster.aliasIds[0]);

    // Verify NewsAggregator matches read status via aliasIds & subscription matching!
    const agg = new NewsAggregator({ store: reloaded, translate: false, sources: [] });
    agg.items = deduped;
    agg.lastUpdated = Date.now();
    const payload = agg.getPayload({});
    const fedOut = payload.items.find((i) => i.id === fedCluster.id);
    assert.equal(fedOut.read, true, "legacy reading queue / alias ID must match merged cluster");
    assert.deepEqual(fedOut.matchedSubscriptions, ["sub-fed"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
