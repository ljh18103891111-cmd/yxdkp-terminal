import test from "node:test";
import assert from "node:assert/strict";
import {
  applyLivePriceTick,
  computePreservedLogicalRange,
  filterDrawableAlerts,
  intervalToMs,
  resolveSupportedIntervals
} from "../../public/js/charts.js";

test("B2.2: applyLivePriceTick updates cumulative volume 100 -> 150 -> 180 even when price is unchanged", () => {
  const baseSec = 1766000000;
  const bars = [
    { _t: baseSec, time: baseSec * 1000, open: 100, high: 102, low: 99, close: 101, volume: 100 }
  ];

  // Tick 1: same price 101, volume grows 100 -> 150
  const r1 = applyLivePriceTick(bars, { price: 101, volume: 150 }, 60_000, baseSec * 1000 + 10_000);
  assert.equal(r1.changed, true);
  assert.equal(r1.rolled, false);
  assert.equal(r1.volume, 150);
  assert.equal(r1.bars.length, 1);

  // Tick 2: same price 101 again, volume grows 150 -> 180
  const r2 = applyLivePriceTick(r1.bars, { price: 101, volume: 180 }, 60_000, baseSec * 1000 + 25_000);
  assert.equal(r2.changed, true);
  assert.equal(r2.rolled, false);
  assert.equal(r2.volume, 180);
  assert.equal(r2.bars[0].volume, 180);

  // Tick 3: structured C2 kline with same open time updates OHLCV without duplicate candle
  const r3 = applyLivePriceTick(r2.bars, { time: baseSec * 1000, open: 100, high: 103, low: 99, close: 101, volume: 210, isClosed: true }, 60_000, baseSec * 1000 + 59_000);
  assert.equal(r3.changed, true);
  assert.equal(r3.bars.length, 1);
  assert.equal(r3.bars[0].high, 103);
  assert.equal(r3.bars[0].volume, 210);
  assert.equal(r3.isClosed, true);
});

test("B2.1: FX daily-only mode disables intraday candle rollover", () => {
  const daySec = 1766016000; // 2026-12-18 00:00:00Z
  const bars = [
    { _t: daySec, time: daySec * 1000, open: 7.24, high: 7.25, low: 7.23, close: 7.248, volume: 0 }
  ];

  assert.deepEqual(resolveSupportedIntervals({ quote: { sourceKind: "fx-free" } }), ["1d"]);
  assert.deepEqual(resolveSupportedIntervals({ supportedIntervals: ["1d"] }), ["1d"]);

  // Even if nowMs is past 1m / 1d boundary, allowRoll=false forbids rolling synthetic bars
  const res = applyLivePriceTick(bars, 7.249, intervalToMs("1m"), daySec * 1000 + 180_000, { allowRoll: false });
  assert.equal(res.rolled, false);
  assert.equal(res.bars.length, 1);
  assert.equal(res.bar.time, daySec);
  assert.equal(res.bar.close, 7.249);
});

test("B2.3: computePreservedLogicalRange keeps historical pan position and follows live right edge", () => {
  const mk = (start, len) => Array.from({ length: len }, (_, i) => ({ _t: start + i * 60 }));
  const oldBars = mk(1000, 100);
  const newBars = mk(1000, 102); // 2 new candles appended

  // User panned back into history (viewing bars 20..50)
  const histRange = computePreservedLogicalRange({
    savedRange: { from: 20, to: 50 },
    oldBars,
    newBars
  });
  assert.equal(histRange.from, 20);
  assert.equal(histRange.to, 50);

  // User at live right edge (viewing bars 60..105 where oldLen-1 = 99)
  const liveRange = computePreservedLogicalRange({
    savedRange: { from: 60, to: 105 },
    oldBars,
    newBars
  });
  assert.equal(liveRange.to, 107); // follows +2 new bars keeping exact 6-bar right margin
  assert.equal(liveRange.to - liveRange.from, 45);
});

test("B3.1: filterDrawableAlerts excludes percentage rules (+% / -%) and keeps price threshold rules", () => {
  const alerts = [
    { id: "1", op: ">", threshold: 95000 },
    { id: "2", op: "<=", threshold: 88000 },
    { id: "3", op: "+%", threshold: 5 },
    { id: "4", op: "-%", threshold: 3 },
    { id: "5", op: ">", threshold: NaN }
  ];
  const drawable = filterDrawableAlerts(alerts);
  assert.deepEqual(drawable.map((a) => a.id), ["1", "2"]);
});
