import test from "node:test";
import assert from "node:assert/strict";
import {
  chartPriceFormat,
  computeFreshness,
  fmtCurrency,
  fmtFundingPair,
  fmtHighLow,
  fmtPct,
  fmtPrice,
  formatSearchPlaceholder,
  formatTimestamp,
  isImeComposing,
  resolveTotalPerpetuals,
  shouldIgnoreGlobalShortcut,
  valueTone
} from "../../public/js/format.js";

test("B2.2: fmtPrice distinguishes tiny positive quotes 0.00000011 vs 0.00000012 and respects tickSize", () => {
  const q = { precision: 8, tickSize: 0.00000001 };
  const p1 = fmtPrice(0.00000011, q);
  const p2 = fmtPrice(0.00000012, q);
  assert.equal(p1, "0.00000011");
  assert.equal(p2, "0.00000012");
  assert.notEqual(p1, p2);

  // Even if legacy quote reports precision=6, never rounds tiny positive number to 0.000000
  const fallbackSmall = fmtPrice(0.00000011, 6);
  assert.notEqual(fallbackSmall, "0.000000");
  assert.match(fallbackSmall, /11/);

  // Valid zero still renders as 0, null/undefined renders as "--"
  assert.equal(fmtPrice(0, 2), "0.00");
  assert.equal(fmtPrice(null, 2), "--");
  assert.equal(fmtPrice(undefined, 2), "--");

  // Chart price format shares exact precision & minMove
  const cpf = chartPriceFormat(0.00000012, q);
  assert.equal(cpf.precision, 8);
  assert.equal(cpf.minMove, 0.00000001);
});

test("B2.1: fmtHighLow always formats High first, Low second", () => {
  assert.equal(fmtHighLow({ high: 120, low: 95, precision: 2 }), "120.00 / 95.00");
  assert.equal(fmtHighLow({ high: 93180, low: 89640, precision: 2 }), "93,180.00 / 89,640.00");
  assert.equal(fmtHighLow({ high: null, low: null }), "--");
});

test("B1 / B5 / B7.5: fmtCurrency puts minus before $, handles null/0 neutrally, supports Privacy Mode", () => {
  assert.equal(fmtCurrency(-1234.56, { signed: true }), "-$1,234.56");
  assert.equal(fmtCurrency(412.8, { signed: true }), "+$412.80");
  assert.equal(fmtCurrency(0, { signed: true }), "$0.00");
  assert.equal(fmtCurrency(null), "--");
  assert.equal(fmtCurrency(28145.6, { privacy: true }), "••••");
  assert.equal(fmtCurrency(-500, { compact: true, signed: true }), "-$500.00");

  assert.equal(valueTone(null), "neutral");
  assert.equal(valueTone(0), "neutral");
  assert.equal(valueTone(0.01), "up");
  assert.equal(valueTone(-0.01), "down");
  assert.equal(fmtPct(0), "0.00%");
  assert.equal(fmtPct(null), "--");
});

test("B2.2: fmtFundingPair distinguishes per-period and annualized funding rate", () => {
  const s = fmtFundingPair(0.000125, 13.69, 8);
  assert.match(s, /当期 \+0\.0125%/);
  assert.match(s, /年化 \+13\.69%/);
  assert.equal(fmtFundingPair(null, null), "--");
});

test("B2.3: formatTimestamp unifies local vs UTC display and preserves daily open date", () => {
  const ts = Date.UTC(2026, 11, 18, 0, 30, 0); // 2026-12-18 00:30:00 UTC
  assert.equal(formatTimestamp(ts, { tzMode: "utc", style: "datetime" }), "2026-12-18 00:30 UTC");
  assert.equal(formatTimestamp(ts, { tzMode: "utc", style: "time" }), "00:30:00");
  // Daily candle open timestamp stays on raw UTC date regardless of tzMode
  assert.equal(formatTimestamp(ts, { tzMode: "local", preserveRawDay: true }), "2026-12-18");
  assert.equal(formatTimestamp(ts, { tzMode: "utc", preserveRawDay: true }), "2026-12-18");
});

test("B2.4: computeFreshness never reports live solely because local SSE is connected", () => {
  const now = Date.UTC(2026, 11, 18, 12, 0, 0);

  // Unknown timestamp + local connected => waiting (NOT live)
  const w = computeFreshness({ asOf: null, status: null, localConnected: true, kind: "quote", nowMs: now });
  assert.equal(w.code, "waiting");
  assert.equal(w.label, "等待数据");

  // Upstream paused 30s while local SSE still open => delayed
  const d = computeFreshness({ asOf: now - 30_000, status: "live", localConnected: true, kind: "quote", nowMs: now });
  assert.equal(d.code, "delayed");

  // Upstream paused 120s while local SSE still open => cached
  const c = computeFreshness({ asOf: now - 120_000, status: "live", localConnected: true, kind: "quote", nowMs: now });
  assert.equal(c.code, "cached");

  // Local disconnected with prior data => cached (not offline blank, preserves last valid time)
  const dc = computeFreshness({ asOf: now - 5_000, status: "live", localConnected: false, kind: "quote", nowMs: now });
  assert.equal(dc.code, "cached");
  assert.equal(dc.asOf, now - 5_000);

  // Fresh upstream data => live
  const ok = computeFreshness({ asOf: now - 2_000, status: "live", localConnected: true, kind: "quote", nowMs: now });
  assert.equal(ok.code, "live");
});

test("B4.2: resolveTotalPerpetuals & formatSearchPlaceholder adapt dynamically and fall back safely", () => {
  assert.equal(resolveTotalPerpetuals({ totalPerpetuals: 824 }), 824);
  assert.equal(resolveTotalPerpetuals({ universe: { totalPerpetuals: 818 } }), 818);
  assert.equal(resolveTotalPerpetuals({}), null);
  assert.equal(resolveTotalPerpetuals({ totalPerpetuals: 0 }), null);

  assert.equal(formatSearchPlaceholder(824), "搜索全部 824 币安永续合约");
  assert.equal(formatSearchPlaceholder(null), "搜索全部合约");
  assert.equal(formatSearchPlaceholder(0), "搜索全部合约");
});

test("B6.3 / B1.1: keyboard shortcut & IME guards protect inputs, modals, and composition", () => {
  assert.equal(isImeComposing({ isComposing: true, key: "Enter" }), true);
  assert.equal(isImeComposing({ keyCode: 229, key: "Enter" }), true);
  assert.equal(isImeComposing({ isComposing: false, key: "Enter" }), false);

  // Typing R, T, 1 in an INPUT must NOT trigger global shortcuts
  assert.equal(shouldIgnoreGlobalShortcut({ key: "r" }, { tagName: "INPUT" }, false), true);
  assert.equal(shouldIgnoreGlobalShortcut({ key: "t" }, { tagName: "TEXTAREA" }, false), true);
  assert.equal(shouldIgnoreGlobalShortcut({ key: "1" }, { tagName: "SELECT" }, false), true);
  // Open modal blocks global hotkeys
  assert.equal(shouldIgnoreGlobalShortcut({ key: "r" }, { tagName: "BODY" }, true), true);
  // Normal unfocused state allows global hotkeys
  assert.equal(shouldIgnoreGlobalShortcut({ key: "r" }, { tagName: "BODY" }, false), false);
});
