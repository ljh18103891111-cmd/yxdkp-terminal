import test from "node:test";
import assert from "node:assert/strict";
import { mergeMarketQuotesDelta } from "../../public/js/api.js";
import { buildScanScopeSummary, formatSignalTrackRecord, sortMatrixQuotes } from "../../public/js/views.js";

test("C1 / B2.4: mergeMarketQuotesDelta preserves upstream asOf and status without forcing live", () => {
  const current = {
    updatedAt: "2026-12-18T12:00:00.000Z",
    status: "live",
    quotes: [
      { id: "bitcoin", symbol: "BTC", label: "比特币", price: 92000, status: "live", asOf: "2026-12-18T12:00:00.000Z" }
    ]
  };
  const next = mergeMarketQuotesDelta(current, {
    updatedAt: "2026-12-18T12:00:10.000Z",
    items: [{ id: "bitcoin", price: 92100, status: "cached", asOf: "2026-12-18T11:58:00.000Z" }]
  });
  assert.equal(next.quotes[0].price, 92100);
  assert.equal(next.quotes[0].label, "比特币");
  assert.equal(next.quotes[0].status, "cached");
  assert.equal(next.quotes[0].asOf, "2026-12-18T11:58:00.000Z");
  assert.equal(next.quotes[0].stale, true);
});

test("B4.4: sortMatrixQuotes sorts ascending/descending and keeps missing values at bottom", () => {
  const list = [
    { id: "a", symbol: "AAA", fundingRate: null },
    { id: "b", symbol: "BBB", fundingRate: 0.0003 },
    { id: "c", symbol: "CCC", fundingRate: -0.0001 }
  ];
  const desc = sortMatrixQuotes(list, "fundingRate", "desc");
  assert.deepEqual(desc.map((x) => x.id), ["b", "c", "a"]);

  const asc = sortMatrixQuotes(list, "fundingRate", "asc");
  assert.deepEqual(asc.map((x) => x.id), ["c", "b", "a"]);
});

test("B3.3: buildScanScopeSummary clearly states 28 scanned of 80 available and keeps scanned count after filtering to 5", () => {
  const meta = buildScanScopeSummary({
    scope: "fast",
    scopeLabel: "快速扫描 · 主力 28",
    universeCount: 80,
    requestedCount: 28,
    succeededCount: 26,
    insufficientCount: 3,
    skippedCount: 1,
    failedCount: 1,
    count: 5,
    items: new Array(5).fill({})
  });
  assert.equal(meta.scopeFull, "快速扫描 · 主力 28 / 可选 80");
  assert.match(meta.breakdown, /请求 28/);
  assert.match(meta.breakdown, /成功 26/);
  assert.match(meta.breakdown, /筛选后 5/);
  assert.match(meta.breakdown, /历史不足 3/);
  assert.match(meta.breakdown, /失败 1/);
});

test("B3.4: formatSignalTrackRecord uses closed as denominator and separates open pending samples", () => {
  const oneWinOneOpen = formatSignalTrackRecord({ closed: 1, wins: 1, open: 1, samples: 2 });
  assert.equal(oneWinOneOpen.closed, 1);
  assert.equal(oneWinOneOpen.open, 1);
  assert.equal(oneWinOneOpen.smallSample, true);
  assert.equal(oneWinOneOpen.summaryText, "已结束 1，获胜 1，待评估 1");

  const zeroClosed = formatSignalTrackRecord({ closed: 0, wins: 0, open: 2, samples: 2 });
  assert.equal(zeroClosed.winRateText, "尚无已评估样本");
  assert.match(zeroClosed.summaryText, /尚无已评估样本/);
  assert.match(zeroClosed.summaryText, /待评估 2/);

  const largeSample = formatSignalTrackRecord({ closed: 12, wins: 8, open: 2, samples: 14 });
  assert.equal(largeSample.smallSample, false);
  assert.match(largeSample.winRateText, /66\.7%/);
});
