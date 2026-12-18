import test from "node:test";
import assert from "node:assert/strict";
import {
  buildMarketStreamUrl,
  doesKlineMatchTarget,
  normalizeSubscriptionSpec
} from "../../public/js/api.js";
import {
  drawSignalHistoryCanvas,
  resolveSupportedIntervals
} from "../../public/js/charts.js";
import {
  drawEquityCurveCanvas,
  drawPortfolioCompareCanvas,
  normalizePortfolioHistorySeries,
  renderPnlCalendarHtml,
  renderPortfolioCompareHtml
} from "../../public/js/portfolio-analytics.js";
import {
  buildScanScopeSummary,
  normalizeSignalHistory
} from "../../public/js/views.js";

function createMockCanvas(width = 480, height = 160) {
  const ops = [];
  const texts = [];
  const ctx = {
    strokeStyle: "",
    fillStyle: "",
    lineWidth: 1,
    font: "",
    textAlign: "left",
    scale() {},
    save() {},
    restore() {},
    closePath() {},
    createLinearGradient() { return { addColorStop() {} }; },
    setTransform() {},
    clearRect(...a) { ops.push(["clearRect", ...a]); },
    fillRect(...a) { ops.push(["fillRect", ...a]); },
    beginPath() { ops.push(["beginPath"]); },
    moveTo(x, y) { ops.push(["moveTo", x, y]); },
    lineTo(x, y) { ops.push(["lineTo", x, y]); },
    stroke() { ops.push(["stroke"]); },
    arc(...a) { ops.push(["arc", ...a]); },
    fill() { ops.push(["fill"]); },
    setLineDash(...a) { ops.push(["setLineDash", ...a]); },
    fillText(txt, x, y) { texts.push(String(txt)); ops.push(["fillText", String(txt), x, y]); }
  };
  return {
    width,
    height,
    dataset: {},
    title: "",
    clientWidth: width,
    clientHeight: height,
    ops,
    texts,
    getContext: () => ctx
  };
}

test("Issue #1 UI: subscription URL builder, normalization, kline matcher, and fx-fallback capability detection", () => {
  const spec = normalizeSubscriptionSpec({
    klines: [
      { symbol: "btcusdt", interval: "1M" },
      { symbol: "BTCUSDT", interval: "1m" },
      { symbol: "ethusdt", interval: "4h" },
      { symbol: "", interval: "1m" }
    ],
    depths: ["btcusdt", "BTCUSDT", ""]
  });
  assert.deepEqual(spec.klines, [
    { symbol: "BTCUSDT", interval: "1m", key: "BTCUSDT:1m" },
    { symbol: "ETHUSDT", interval: "4h", key: "ETHUSDT:4h" }
  ]);
  assert.deepEqual(spec.depths, ["BTCUSDT"]);

  const url = buildMarketStreamUrl("/api/markets/stream", spec);
  assert.equal(url, "/api/markets/stream?kline=BTCUSDT%3A1m%2CETHUSDT%3A4h&depth=BTCUSDT");

  assert.equal(
    doesKlineMatchTarget(
      { futuresSymbol: "BTCUSDT", symbol: "BTC", instrumentId: "bitcoin", interval: "1m" },
      { id: "bitcoin", symbol: "BTC", futuresSymbol: "BTCUSDT" },
      "1m"
    ),
    true
  );
  assert.equal(
    doesKlineMatchTarget(
      { futuresSymbol: "BTCUSDT", interval: "4h" },
      { id: "bitcoin", symbol: "BTC", futuresSymbol: "BTCUSDT" },
      "1m"
    ),
    false
  );

  // Recognizes both backend `fx-fallback` and legacy `fx-free`
  assert.deepEqual(resolveSupportedIntervals({ quote: { sourceKind: "fx-fallback" } }), ["1d"]);
  assert.deepEqual(resolveSupportedIntervals({ quote: { sourceKind: "fx-free" } }), ["1d"]);
  assert.deepEqual(resolveSupportedIntervals({ quote: { sourceKind: "binance" } }), ["1m", "5m", "15m", "1h", "4h", "1d", "1w"]);
});

test("Issue #2 UI: portfolio curve breaks across null missing-price gaps without treating null as 0, and supports compare canvas", () => {
  const rawSeries = [
    { date: "2026-04-01", marketValue: 105, dailyPricePnl: 5, valuationComplete: true, cashFlow: 100 },
    { date: "2026-04-02", marketValue: 110, dailyPricePnl: 5, valuationComplete: true, cashFlow: 0 },
    { date: "2026-04-03", marketValue: null, dailyPricePnl: null, valuationComplete: false, missingSymbols: ["BTC"], cashFlow: 0 },
    { date: "2026-04-04", marketValue: 110, dailyPricePnl: 0, valuationComplete: true, cashFlow: 0 }
  ];

  const norm = normalizePortfolioHistorySeries(rawSeries);
  assert.equal(norm[2].marketValue, null);
  assert.equal(norm[2].dailyPricePnl, null);
  assert.equal(norm[3].dailyPricePnl, 0);

  // Equity curve breaks line across the Apr 3 gap (2 moveTo calls on the curve path)
  const canvas = createMockCanvas(500, 170);
  drawEquityCurveCanvas(canvas, rawSeries, { privacy: false });
  const moveCount = canvas.ops.filter((op) => op[0] === "moveTo").length;
  assert.ok(moveCount >= 2, `Expected curve to break across missing gap with >=2 moveTo ops, got ${moveCount}`);
  assert.ok(canvas.texts.some((t) => t.includes("缺价 1 日")));

  // Privacy mode masks dollar values
  const privCanvas = createMockCanvas(500, 170);
  drawEquityCurveCanvas(privCanvas, rawSeries, { privacy: true });
  assert.ok(privCanvas.texts.some((t) => t.includes("••••")));
  assert.ok(!privCanvas.texts.some((t) => t.includes("$110")));

  // Calendar distinguishes 缺价 vs real $0
  const calHtml = renderPnlCalendarHtml(rawSeries);
  assert.match(calHtml, /缺价/);
  assert.match(calHtml, /\$0\.00|\$0/);

  // Compare HTML + canvas renders shared window
  const comparison = {
    metric: "return",
    commonRange: { startDate: "2026-04-01", endDate: "2026-04-04" },
    baselineDate: "2026-04-01",
    portfolios: [
      { portfolioId: "p1", name: "组合A", points: [{ date: "2026-04-01", value: 5, valuationComplete: true }, { date: "2026-04-04", value: 10, valuationComplete: true }] },
      { portfolioId: "p2", name: "组合B", points: [{ date: "2026-04-01", value: 0, valuationComplete: true }, { date: "2026-04-04", value: 4, valuationComplete: true }] }
    ]
  };
  const fakeSnaps = [
    { portfolioId: "p1", name: "组合A", summary: { positionCount: 1, totalMarketValue: 110, unrealizedPnl: 10, unrealizedPnlPercent: 10, dayPnl: 0, realizedPnl: 0, valuationComplete: true } },
    { portfolioId: "p2", name: "组合B", summary: { positionCount: 1, totalMarketValue: 208, unrealizedPnl: 8, unrealizedPnlPercent: 4, dayPnl: 0, realizedPnl: 0, valuationComplete: true } }
  ];
  const cmpHtml = renderPortfolioCompareHtml(fakeSnaps, { mode: "return", comparison });
  assert.match(cmpHtml, /pfCompareCanvas/);
  assert.match(cmpHtml, /2026-04-01 ~ 2026-04-04/);

  const cmpCanvas = createMockCanvas(500, 170);
  drawPortfolioCompareCanvas(cmpCanvas, comparison);
  assert.ok(cmpCanvas.texts.some((t) => t.includes("组合A")));
  assert.ok(cmpCanvas.texts.some((t) => t.includes("组合B")));
});

test("Issue #5 UI: signal history canvas never plots null open samples as 0 and renders traceable closed points", () => {
  // 0 closed + 1 open -> empty prompt, 0 plotted samples
  const emptyCanvas = createMockCanvas(290, 92);
  const emptyRes = drawSignalHistoryCanvas(
    emptyCanvas,
    [{ signalKey: "eth:1", status: "open", rMultiple: null, cumulativeR: null }],
    0
  );
  assert.equal(emptyRes.drawnCount, 0);
  assert.equal(emptyCanvas.dataset.pointCount, "0");
  assert.ok(emptyCanvas.texts.some((t) => t.includes("尚无已评估样本")));

  // 2 closed + 1 open -> only 2 plotted, dataset records exact count and title traces signalKeys
  const norm = normalizeSignalHistory({
    instrumentId: "bitcoin",
    items: [
      { key: "btc:1", barTime: 1700000000000, exitTime: 1700014400000, status: "closed", outcome: "win", rMultiple: 1.5 },
      { key: "btc:2", barTime: 1700028800000, exitTime: 1700043200000, status: "closed", outcome: "loss", rMultiple: -0.5 },
      { key: "btc:3", barTime: 1700057600000, status: "open", outcome: "open", rMultiple: null }
    ]
  });
  assert.equal(norm.equityCurve.length, 2);
  const fullCanvas = createMockCanvas(290, 92);
  const fullRes = drawSignalHistoryCanvas(fullCanvas, norm.equityCurve, 2);
  assert.equal(fullRes.drawnCount, 2);
  assert.equal(fullCanvas.dataset.pointCount, "2");
  assert.match(fullCanvas.title, /btc:1/);
  assert.match(fullCanvas.title, /btc:2/);
  assert.ok(!fullCanvas.title.includes("btc:3"));
});

test("Issue #6 UI: buildScanScopeSummary reads backend scanMeta and keeps scanned denominator after minScore filtering", () => {
  const allSummary = buildScanScopeSummary({
    scanMeta: {
      scope: "all",
      requestedCount: 80,
      availableCount: 80,
      succeededCount: 78,
      skippedCount: 2,
      filteredCount: 4,
      cancelled: false
    },
    items: [{}, {}, {}, {}]
  });
  assert.match(allSummary.scopeFull, /全量可扫描池 · 80.*80/);
  assert.match(allSummary.breakdown, /原扫描 80\/80/);
  assert.match(allSummary.breakdown, /跳过 2/);
  assert.match(allSummary.breakdown, /筛选后 4/);

  const loadedSummary = buildScanScopeSummary({
    scanMeta: {
      scope: "loaded",
      requestedCount: 30,
      availableCount: 80,
      succeededCount: 30,
      skippedCount: 0,
      filteredCount: 30
    },
    items: Array.from({ length: 30 }, () => ({}))
  });
  assert.match(loadedSummary.scopeFull, /已加载列表 · 30.*80/);
});
