/**
 * Analytics Engine for Yxdkp terminal:
 * - Technical indicators (SMA, EMA, RSI, MACD, Bollinger, ATR, Drawdown, Seasonality)
 * - Divergence detection
 * - Cycle Scan (fast/all/watchlist/groups/symbols, bounded concurrency, cancellable jobs, history)
 * - Pairs Ratios with historical Z-Score
 * - Alert Expression Parser & 1Y Backtester (sharing checkAlertCrossing with AlertEngine)
 * - Risk Radar, Market Regime, Smart Briefing, Sector Rotation, Macro Dashboard, Economic Calendar
 * - Read-only Trading Signals + Dedicated 4H Signal Scheduler (decoupled from page views)
 * - Instant Local Quantitative Research Summary (for Detail Drawer)
 */

import crypto from "node:crypto";
import { CURATED_INSTRUMENTS, GROUP_MODELS, LINKED_ASSETS, MACRO_SCENARIOS, PAIR_PRESETS } from "../config/instruments.mjs";
import { checkAlertCrossing, toFiniteNumberOrNull } from "../alerts/engine.mjs";
import { DEFAULT_HORIZON_BARS } from "./journal.mjs";
import { createLogger } from "../utils/logger.mjs";

const log = createLogger("analytics");
const FOUR_HOURS_MS = 4 * 60 * 60_000;
const FAST_SCAN_LIMIT = 28;

// ── Math & Indicator Primitives ──

export function average(arr) {
  if (!arr.length) return 0;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

export function stddev(arr) {
  if (arr.length < 2) return 0;
  const mean = average(arr);
  const v = arr.reduce((sum, x) => sum + (x - mean) ** 2, 0) / arr.length;
  return Math.sqrt(v);
}

export function sma(values, period) {
  if (!values.length || period <= 0) return null;
  const slice = values.slice(-Math.min(period, values.length));
  return average(slice);
}

export function emaSeries(values, period) {
  if (!values.length) return [];
  const k = 2 / (period + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

export function rsiSeries(closes, period = 14) {
  if (closes.length <= period) return [];
  const out = new Array(closes.length).fill(null);
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const g = diff > 0 ? diff : 0;
    const l = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

export function macdSeries(closes) {
  if (closes.length < 26) return { macd: [], signal: [], hist: [] };
  const e12 = emaSeries(closes, 12);
  const e26 = emaSeries(closes, 26);
  const macd = e12.map((v, i) => v - e26[i]);
  const signal = emaSeries(macd, 9);
  const hist = macd.map((v, i) => v - signal[i]);
  return { macd, signal, hist };
}

export function bollinger(closes, period = 20, mult = 2) {
  if (closes.length < period) return null;
  const slice = closes.slice(-period);
  const mid = average(slice);
  const sd = stddev(slice);
  const upper = mid + mult * sd;
  const lower = mid - mult * sd;
  const last = closes[closes.length - 1];
  const bandwidth = mid > 0 ? ((upper - lower) / mid) * 100 : 0;
  const percentB = upper !== lower ? (last - lower) / (upper - lower) : 0.5;
  return { mid, upper, lower, bandwidth, percentB };
}

export function atr(bars, period = 14) {
  if (bars.length < period + 1) return null;
  const trs = [];
  for (let i = 1; i < bars.length; i++) {
    const h = bars[i].high;
    const l = bars[i].low;
    const pc = bars[i - 1].close;
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  return average(trs.slice(-period));
}

export function maxDrawdownRatio(closes) {
  let peak = closes[0] || 0;
  let maxDd = 0;
  for (const c of closes) {
    if (c > peak) peak = c;
    if (peak > 0) {
      const dd = (peak - c) / peak;
      if (dd > maxDd) maxDd = dd;
    }
  }
  const last = closes[closes.length - 1] || 0;
  const currentDd = peak > 0 ? (peak - last) / peak : 0;
  return { maxDrawdown: maxDd, currentDrawdown: currentDd, peak };
}

const SESSIONS_PER_YEAR = {
  "1m": 525_600,
  "5m": 105_120,
  "15m": 35_040,
  "30m": 17_520,
  "1h": 8_760,
  "4h": 2_190,
  "1d": 365,
  "1w": 52
};

export function computeBarStats(bars, interval = "1d") {
  if (!bars || bars.length < 5) return null;
  const closes = bars.map((b) => b.close);
  const n = closes.length;
  const last = closes[n - 1];
  const yearSessions = SESSIONS_PER_YEAR[interval] || 365;
  const sma200Period = interval === "1w" ? 40 : 200;
  const sufficientSma200 = n >= sma200Period;
  const min1yBars = Math.max(10, Math.round(yearSessions * 0.95));
  const sufficient1y = n >= min1yBars;
  const barsPerMonth = Math.max(1, Math.round(yearSessions / 12));
  const logReturns = [];
  for (let i = 1; i < n; i++) {
    if (closes[i - 1] > 0 && closes[i] > 0) logReturns.push(Math.log(closes[i] / closes[i - 1]));
  }
  const volScale = Math.sqrt(yearSessions);
  const annualVol = stddev(logReturns.slice(-yearSessions)) * volScale;
  const sma20 = n >= 20 ? sma(closes, 20) : null;
  const sma50 = n >= 50 ? sma(closes, 50) : null;
  const sma200 = sufficientSma200 ? sma(closes, sma200Period) : null;
  const lastYear = closes.slice(-yearSessions);
  const low1y = Math.min(...lastYear);
  const high1y = Math.max(...lastYear);
  const mean1y = average(lastYear);
  const sd1y = stddev(lastYear);
  const dd = maxDrawdownRatio(lastYear);
  const ret = (back) => (n > back && closes[n - 1 - back] > 0 ? last / closes[n - 1 - back] - 1 : null);
  const ret1m = ret(barsPerMonth);
  const ret3m = ret(Math.max(1, Math.round(yearSessions / 4)));
  const ret6m = ret(Math.max(1, Math.round(yearSessions / 2)));
  const ret12m = sufficient1y
    ? (closes[Math.max(0, n - 1 - yearSessions)] > 0 ? last / closes[Math.max(0, n - 1 - yearSessions)] - 1 : null)
    : null;
  const rsiArr = rsiSeries(closes, 14);
  const rsi14 = rsiArr[rsiArr.length - 1] ?? null;
  const macdObj = macdSeries(closes);
  const macdLast = macdObj.macd.length ? macdObj.macd[macdObj.macd.length - 1] : null;
  const macdHist = macdObj.hist.length ? macdObj.hist[macdObj.hist.length - 1] : null;
  const boll = bollinger(closes, 20, 2);
  const atr14 = atr(bars, 14);

  const monthBuckets = Array.from({ length: 12 }, () => []);
  for (let i = 1; i < bars.length; i++) {
    const dt = new Date(bars[i].time);
    const prev = bars[i - 1].close;
    if (prev > 0) monthBuckets[dt.getUTCMonth()].push(((bars[i].close - prev) / prev) * 100);
  }
  const seasonality = monthBuckets.map((vals, m) => ({
    month: m + 1,
    avgReturnPct: vals.length ? Number((average(vals) * barsPerMonth).toFixed(2)) : 0,
    samples: vals.length
  }));

  const rangeWindowLabel = sufficient1y
    ? "1Y"
    : interval === "1w"
      ? `近 ${n} 周（不足 1 年）`
      : interval === "1d"
        ? `近 ${n} 日（不足 1 年）`
        : `近 ${n} 根 ${interval}（短周期）`;

  return {
    last,
    interval,
    observations: n,
    coverage: {
      bars: n,
      sufficient1y,
      sufficientSma200,
      rangeWindowLabel
    },
    start: bars[0]?.date,
    end: bars[n - 1]?.date,
    sma20,
    sma50,
    sma200,
    distanceSma200: sma200 != null ? last / sma200 - 1 : null,
    aboveSma200: sma200 != null ? last >= sma200 : null,
    rsi14: rsi14 != null ? Number(rsi14.toFixed(1)) : null,
    macd: macdLast != null ? Number(macdLast.toFixed(4)) : null,
    macdHist: macdHist != null ? Number(macdHist.toFixed(4)) : null,
    bollinger: boll,
    atr14,
    atrPercent: atr14 && last > 0 ? Number(((atr14 / last) * 100).toFixed(2)) : null,
    ret1m,
    ret3m,
    ret6m,
    ret12m,
    annualVol,
    low1y,
    high1y,
    rangeWindowLabel,
    rangePosition: high1y !== low1y ? Number((((last - low1y) / (high1y - low1y)) * 100).toFixed(1)) : 50,
    zScore1y: sd1y > 0 ? Number(((last - mean1y) / sd1y).toFixed(2)) : 0,
    maxDrawdown: dd.maxDrawdown,
    currentDrawdown: dd.currentDrawdown,
    sharpeLike1y: annualVol > 0 && ret12m != null ? Number((ret12m / annualVol).toFixed(2)) : null,
    seasonality
  };
}

// ── Divergence Detection (Fractal Swing Points) ──

export function findSwingPoints(bars, { left = 3, right = 3, startIndex = 14 } = {}) {
  const n = bars?.length || 0;
  const swingHighs = [];
  const swingLows = [];
  if (n < startIndex + left + right + 1) return { swingHighs, swingLows };

  const highs = bars.map((b) => (Number.isFinite(b.high) ? b.high : b.close));
  const lows = bars.map((b) => (Number.isFinite(b.low) ? b.low : b.close));
  const first = Math.max(startIndex, left);
  const last = n - 1 - right;

  for (let i = first; i <= last; i++) {
    let isHigh = true;
    let isLow = true;
    for (let j = i - left; j < i; j++) {
      if (highs[i] <= highs[j]) isHigh = false;
      if (lows[i] >= lows[j]) isLow = false;
      if (!isHigh && !isLow) break;
    }
    if (isHigh) {
      for (let j = i + 1; j <= i + right; j++) {
        if (highs[i] < highs[j]) {
          isHigh = false;
          break;
        }
      }
    }
    if (isLow) {
      for (let j = i + 1; j <= i + right; j++) {
        if (lows[i] > lows[j]) {
          isLow = false;
          break;
        }
      }
    }
    if (isHigh) swingHighs.push(i);
    if (isLow) swingLows.push(i);
  }
  return { swingHighs, swingLows };
}

export function detectDivergence(bars, { left = 3, right = 3, lookback = 90 } = {}) {
  if (!bars || bars.length < 35) return { signals: [], swingHighs: [], swingLows: [], status: "数据不足" };
  const closes = bars.map((b) => b.close);
  const highs = bars.map((b) => (Number.isFinite(b.high) ? b.high : b.close));
  const lows = bars.map((b) => (Number.isFinite(b.low) ? b.low : b.close));
  const rsis = rsiSeries(closes, 14);
  const { hist } = macdSeries(closes);
  const n = closes.length;
  const startIndex = Math.max(15, n - lookback);

  const { swingHighs, swingLows } = findSwingPoints(bars, { left, right, startIndex });
  const signals = [];

  if (swingHighs.length >= 2) {
    const prevHighIdx = swingHighs[swingHighs.length - 2];
    const currHighIdx = swingHighs[swingHighs.length - 1];
    const priceHigher = highs[currHighIdx] > highs[prevHighIdx] * 1.005;
    if (priceHigher && rsis[currHighIdx] != null && rsis[prevHighIdx] != null && rsis[currHighIdx] < rsis[prevHighIdx] - 3) {
      signals.push({
        type: "bearish",
        indicator: "RSI",
        label: "RSI 顶背离",
        detail: `摆动高点抬升 (${highs[prevHighIdx].toFixed(2)} → ${highs[currHighIdx].toFixed(2)})，但 RSI 从 ${rsis[prevHighIdx].toFixed(1)} 降至 ${rsis[currHighIdx].toFixed(1)}`,
        severity: rsis[prevHighIdx] > 68 ? "high" : "medium",
        swings: [prevHighIdx, currHighIdx]
      });
    }
    if (hist.length === n && priceHigher && hist[prevHighIdx] > 0 && hist[currHighIdx] < hist[prevHighIdx]) {
      signals.push({
        type: "bearish",
        indicator: "MACD",
        label: "MACD 动能背离",
        detail: "摆动高点抬升但 MACD 柱状图动能减弱，上攻效率下降",
        severity: "medium",
        swings: [prevHighIdx, currHighIdx]
      });
    }
  }

  if (swingLows.length >= 2) {
    const prevLowIdx = swingLows[swingLows.length - 2];
    const currLowIdx = swingLows[swingLows.length - 1];
    const priceLower = lows[currLowIdx] < lows[prevLowIdx] * 0.995;
    if (priceLower && rsis[currLowIdx] != null && rsis[prevLowIdx] != null && rsis[currLowIdx] > rsis[prevLowIdx] + 3) {
      signals.push({
        type: "bullish",
        indicator: "RSI",
        label: "RSI 底背离",
        detail: `摆动低点下移 (${lows[prevLowIdx].toFixed(2)} → ${lows[currLowIdx].toFixed(2)})，但 RSI 从 ${rsis[prevLowIdx].toFixed(1)} 升至 ${rsis[currLowIdx].toFixed(1)}`,
        severity: rsis[prevLowIdx] < 32 ? "high" : "medium",
        swings: [prevLowIdx, currLowIdx]
      });
    }
    if (hist.length === n && priceLower && hist[prevLowIdx] < 0 && hist[currLowIdx] > hist[prevLowIdx]) {
      signals.push({
        type: "bullish",
        indicator: "MACD",
        label: "MACD 下跌衰减",
        detail: "摆动低点下移但 MACD 空头动能收敛，存在反弹修复窗口",
        severity: "medium",
        swings: [prevLowIdx, currLowIdx]
      });
    }
  }

  return {
    signals,
    swingHighs,
    swingLows,
    rsi: rsis[n - 1] != null ? Number(rsis[n - 1].toFixed(1)) : null,
    status: signals.length ? `检测到 ${signals.length} 项背离` : "暂未检测到明显背离"
  };
}

// ── Alert Expression Parser & Unified 1Y Backtester (A3 & C4) ──

export function parseAlertExpression(input) {
  const raw = String(input || "").trim();
  if (!raw) return null;

  const pctMatch = raw.match(/^(.+?)\s*([+-]\d+(?:\.\d+)?)\s*%$/);
  if (pctMatch) {
    const val = Number(pctMatch[2]);
    return {
      query: pctMatch[1].trim(),
      op: val >= 0 ? "+%" : "-%",
      threshold: Math.abs(val),
      raw
    };
  }
  const breakMatch = raw.match(/^(.+?)\s*(突破|跌破|上穿|下穿)\s*(\d+(?:\.\d+)?)$/);
  if (breakMatch) {
    const isUp = breakMatch[2] === "突破" || breakMatch[2] === "上穿";
    return {
      query: breakMatch[1].trim(),
      op: isUp ? ">=" : "<=",
      threshold: Number(breakMatch[3]),
      raw
    };
  }
  const cmpMatch = raw.match(/^(.+?)\s*(>=|<=|>|<)\s*(\d+(?:\.\d+)?)$/);
  if (cmpMatch) {
    return {
      query: cmpMatch[1].trim(),
      op: cmpMatch[2],
      threshold: Number(cmpMatch[3]),
      raw
    };
  }
  return null;
}

/**
 * Historical crossing backtester using the exact same `checkAlertCrossing` logic
 * as the live AlertEngine.
 * - Calendar 1Y date range (default 365 days) including required preceding baseline bars.
 * - Denominator is `comparablePairs` (adjacent valid comparable observation pairs).
 * - Never coerces missing/null values into 0; resets baseline across gaps.
 * - Always returns a structured object (never null) even when history is empty or short.
 */
export function backtestAlert(parsed, bars, { lookbackDays = 365, interval = "1d", is24x7 = true } = {}) {
  const isPctOp = parsed?.op === "+%" || parsed?.op === "-%";
  const approximationNote = isPctOp
    ? "基于日线收盘涨跌幅的穿越近似回测，无法精确还原盘中路径或实时滚动 24 小时涨跌幅"
    : "基于日线收盘价序列的穿越近似回测（与实时逐笔穿越判定口径一致，日线不反映盘中上下影线瞬时触及）";

  if (!parsed) {
    return {
      status: "invalid_expression",
      expression: "",
      granularity: interval,
      startDate: null,
      endDate: null,
      coverageDays: 0,
      fullYearCovered: false,
      observations: 0,
      comparablePairs: 0,
      gapCount: 0,
      hits: 0,
      hitRatePct: null,
      lastHitDate: null,
      hitDates: [],
      approximationNote,
      summary: "预警表达式无效，无法回测"
    };
  }

  const rawList = Array.isArray(bars) ? bars : [];
  if (rawList.length === 0) {
    return {
      status: "no_data",
      expression: parsed.raw,
      granularity: interval,
      startDate: null,
      endDate: null,
      coverageDays: 0,
      fullYearCovered: false,
      observations: 0,
      comparablePairs: 0,
      gapCount: 0,
      hits: 0,
      hitRatePct: null,
      lastHitDate: null,
      hitDates: [],
      approximationNote,
      summary: "暂无可用历史 K 线数据，无法完成回测"
    };
  }

  // Sort ascending by time and deduplicate identical timestamps
  const deduped = [];
  const sorted = [...rawList].sort((a, b) => (Number(a?.time) || 0) - (Number(b?.time) || 0));
  for (const b of sorted) {
    if (!b) continue;
    if (deduped.length > 0 && Number.isFinite(b.time) && deduped[deduped.length - 1].time === b.time) {
      deduped[deduped.length - 1] = b;
    } else {
      deduped.push(b);
    }
  }

  // Determine 1-year window anchored on latest bar, retaining needed preceding bars for baseline
  const lastBar = deduped[deduped.length - 1];
  const endTimeMs = Number.isFinite(lastBar?.time) ? lastBar.time : Date.parse(`${lastBar?.date}T00:00:00Z`);
  const windowStartMs = Number.isFinite(endTimeMs) && lookbackDays > 0
    ? endTimeMs - lookbackDays * 86_400_000
    : -Infinity;

  let firstInWindowIdx = deduped.findIndex((b) => {
    const t = Number.isFinite(b.time) ? b.time : Date.parse(`${b.date}T00:00:00Z`);
    return !Number.isFinite(t) || t >= windowStartMs;
  });
  if (firstInWindowIdx < 0) firstInWindowIdx = 0;

  // Include 1 preceding bar for price ops (or 2 for % ops so the first window bar has both prev & curr return)
  const leadBars = isPctOp ? 2 : 1;
  const sliceStart = Math.max(0, firstInWindowIdx - leadBars);
  const working = deduped.slice(sliceStart);
  const evalStartIdx = firstInWindowIdx - sliceStart;

  // Build normalized observations aligned with AlertEngine
  let gapCount = 0;
  const observations = working.map((b, i) => {
    const close = toFiniteNumberOrNull(b?.close ?? b?.price);
    const hasExplicitPct = b && Object.prototype.hasOwnProperty.call(b, "changePercent");
    let changePercent = null;
    if (hasExplicitPct) {
      changePercent = toFiniteNumberOrNull(b.changePercent);
    } else if (i > 0) {
      const prevClose = toFiniteNumberOrNull(working[i - 1]?.close ?? working[i - 1]?.price);
      if (close !== null && prevClose !== null && prevClose > 0) {
        changePercent = ((close - prevClose) / prevClose) * 100;
      }
    }
    const date = b?.date || (Number.isFinite(b?.time) ? new Date(b.time).toISOString().slice(0, 10) : null);
    const time = Number.isFinite(b?.time) ? b.time : (date ? Date.parse(`${date}T00:00:00Z`) : null);
    return { price: close, changePercent, date, time };
  });

  // Count gaps inside the window
  const windowBars = observations.slice(evalStartIdx);
  const validWindowObs = windowBars.filter((o) => (isPctOp ? o.changePercent !== null || o.price !== null : o.price !== null));
  for (let i = 0; i < windowBars.length; i++) {
    const o = windowBars[i];
    if (o.price === null && (!isPctOp || o.changePercent === null)) {
      gapCount += 1;
    } else if (i > 0 && interval === "1d" && Number.isFinite(o.time) && Number.isFinite(windowBars[i - 1].time)) {
      const deltaDays = Math.round((o.time - windowBars[i - 1].time) / 86_400_000);
      const maxExpectedGap = is24x7 ? 1 : 4; // weekends/holidays for FX/TradFi
      if (deltaDays > maxExpectedGap) {
        gapCount += deltaDays - 1;
      }
    }
  }

  let comparablePairs = 0;
  let hits = 0;
  let lastHitDate = null;
  const hitDates = [];

  // Compare adjacent pairs whose current observation falls within the target evaluation window
  const loopStart = Math.max(1, evalStartIdx);
  for (let i = loopStart; i < observations.length; i++) {
    const prevObs = observations[i - 1];
    const currObs = observations[i];
    const check = checkAlertCrossing(parsed, prevObs, currObs);
    if (!check.comparable) continue;
    comparablePairs += 1;
    if (check.crossed) {
      hits += 1;
      lastHitDate = currObs.date;
      if (currObs.date) hitDates.push(currObs.date);
    }
  }

  const startDate = validWindowObs[0]?.date || windowBars[0]?.date || null;
  const endDate = validWindowObs[validWindowObs.length - 1]?.date || windowBars[windowBars.length - 1]?.date || null;
  const coverageDays =
    startDate && endDate
      ? Math.max(1, Math.round((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86_400_000) + 1)
      : 0;
  const fullYearCovered = coverageDays >= 350 && validWindowObs.length >= (is24x7 ? 340 : 230);

  if (comparablePairs === 0) {
    return {
      status: "insufficient_data",
      expression: parsed.raw,
      granularity: interval,
      startDate,
      endDate,
      coverageDays,
      fullYearCovered: false,
      observations: validWindowObs.length,
      comparablePairs: 0,
      gapCount,
      hits: 0,
      hitRatePct: null,
      lastHitDate: null,
      hitDates: [],
      approximationNote,
      summary: `样本不足（仅 ${validWindowObs.length} 条观测，有效比较次数 0），无法计算历史穿越频率`
    };
  }

  const hitRatePct = Number(((hits / comparablePairs) * 100).toFixed(2));
  const coverageText = startDate && endDate
    ? `${startDate} 至 ${endDate}（覆盖 ${coverageDays} 天${fullYearCovered ? "，满 1 年" : "，不足 1 年"}）`
    : `共 ${validWindowObs.length} 条观测`;

  return {
    status: "ok",
    expression: parsed.raw,
    granularity: interval,
    startDate,
    endDate,
    coverageDays,
    fullYearCovered,
    observations: validWindowObs.length,
    comparablePairs,
    gapCount,
    hits,
    hitRatePct,
    lastHitDate,
    hitDates: hitDates.slice(-20),
    approximationNote,
    summary: hits > 0
      ? `${coverageText}，有效比较 ${comparablePairs} 次，穿越触发 ${hits} 次（频率 ${hitRatePct.toFixed(1)}%），最近触发于 ${lastHitDate}`
      : `${coverageText}，有效比较 ${comparablePairs} 次内尚未触发（属于极端或新区间阈值）`
  };
}

// ── Cycle Scan & Market Sessions ──

function computeMacroScore(group, scenarioId) {
  const scenario = MACRO_SCENARIOS[scenarioId] || MACRO_SCENARIOS.baseline;
  const model = GROUP_MODELS[group] || GROUP_MODELS.stocks;
  let dot = 0;
  let norm = 0;
  for (const [factor, sens] of Object.entries(model.sensitivity || {})) {
    const val = scenario.factorScores[factor] ?? 0;
    dot += sens * val;
    norm += Math.abs(sens);
  }
  const raw = norm > 0 ? dot / norm : 0;
  return Math.max(0, Math.min(100, Math.round(50 + raw * 30)));
}

export function getMarketSessions(now = new Date()) {
  const dt = now instanceof Date ? now : new Date(now);
  const utcHour = dt.getUTCHours();
  const utcDay = dt.getUTCDay();
  const isUtcWeekend = utcDay === 0 || utcDay === 6;

  const nyParts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZoneName: "short"
  }).formatToParts(dt);
  const partMap = Object.fromEntries(nyParts.map((p) => [p.type, p.value]));
  const nyWeekday = partMap.weekday || "";
  const nyHour = Number(partMap.hour || 0) % 24;
  const nyMin = Number(partMap.minute || 0);
  const nyTotalMin = nyHour * 60 + nyMin;
  const nyIsWeekend = nyWeekday === "Sat" || nyWeekday === "Sun";
  const nyTzName = partMap.timeZoneName || "EST";
  const isDst = /EDT/i.test(nyTzName);
  const usOpen = !nyIsWeekend && nyTotalMin >= 9 * 60 + 30 && nyTotalMin < 16 * 60;
  const usHours = isDst ? "21:30-04:00 CST (夏令时 EDT)" : "22:30-05:00 CST (冬令时 EST)";

  const lonParts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/London",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(dt);
  const lonMap = Object.fromEntries(lonParts.map((p) => [p.type, p.value]));
  const lonMin = (Number(lonMap.hour || 0) % 24) * 60 + Number(lonMap.minute || 0);
  const lonOpen = lonMap.weekday !== "Sat" && lonMap.weekday !== "Sun" && lonMin >= 8 * 60 && lonMin < 16 * 60 + 30;

  return {
    isDst,
    usTz: nyTzName,
    sessions: [
      { id: "asia", name: "亚太时段", open: !isUtcWeekend && utcHour >= 0 && utcHour < 8, hours: "08:00-16:00 CST" },
      { id: "europe", name: "欧洲时段", open: lonOpen, hours: "15:00-23:30 CST" },
      { id: "us", name: "美股时段", open: usOpen, hours: usHours, dst: isDst },
      { id: "perp", name: "币安永续", open: true, hours: "24×7 连续交易" }
    ]
  };
}

export const SIGNAL_UNIVERSE = Object.freeze([
  { id: "bitcoin", market: "crypto" },
  { id: "ethereum", market: "crypto" },
  { id: "solana", market: "crypto" },
  { id: "binancecoin", market: "crypto" },
  { id: "ripple", market: "crypto" },
  { id: "dogecoin", market: "crypto" },
  { id: "nvda", market: "stocks" },
  { id: "tsla", market: "stocks" },
  { id: "aapl", market: "stocks" },
  { id: "msft", market: "stocks" },
  { id: "spx", market: "stocks" },
  { id: "ndq", market: "stocks" },
  { id: "tencent", market: "stocks" },
  { id: "openai", market: "stocks" },
  { id: "xauusd", market: "metals-energy" },
  { id: "xagusd", market: "metals-energy" },
  { id: "cl-f", market: "metals-energy" },
  { id: "bz-f", market: "metals-energy" },
  { id: "ng-f", market: "metals-energy" },
  { id: "copper", market: "metals-energy" }
]);

export function compareScanRuns(prevRun, nextRun) {
  if (!prevRun || !nextRun) return null;
  const paramKeys = ["scenario", "range", "interval", "scope", "minScore", "sort"];
  const paramChanges = [];
  for (const k of paramKeys) {
    const a = prevRun.params?.[k];
    const b = nextRun.params?.[k];
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      paramChanges.push({ param: k, from: a, to: b });
    }
  }
  const prevMap = new Map((prevRun.items || []).map((i) => [i.id, i]));
  const nextMap = new Map((nextRun.items || []).map((i) => [i.id, i]));
  const instrumentChanges = [];
  for (const [id, curr] of nextMap.entries()) {
    const old = prevMap.get(id);
    if (!old) {
      instrumentChanges.push({ id, symbol: curr.symbol, change: "added", score: curr.score, stage: curr.stage });
    } else if (old.score !== curr.score || old.stage !== curr.stage) {
      instrumentChanges.push({
        id,
        symbol: curr.symbol,
        change: "updated",
        scoreDelta: curr.score - old.score,
        fromScore: old.score,
        toScore: curr.score,
        fromStage: old.stage,
        toStage: curr.stage
      });
    }
  }
  for (const [id, old] of prevMap.entries()) {
    if (!nextMap.has(id)) {
      instrumentChanges.push({ id, symbol: old.symbol, change: "removed", fromScore: old.score, fromStage: old.stage });
    }
  }
  return {
    fromRunId: prevRun.runId,
    toRunId: nextRun.runId,
    paramChanges,
    hasParamChanges: paramChanges.length > 0,
    instrumentChanges
  };
}

export class AnalyticsEngine {
  constructor({ marketEngine, newsAggregator, calendarFeed, signalJournal, store = null, clock = () => Date.now() } = {}) {
    this.market = marketEngine;
    this.news = newsAggregator;
    this.calendarFeed = calendarFeed;
    this.signalJournal = signalJournal || null;
    this.store = store || null;
    this.clock = clock;

    this.cycleCache = new Map();
    this.valueCache = { ts: 0, data: null };
    this.signalCache = { ts: 0, data: null };

    // Cancellable cycle scan jobs
    this.scanJobs = new Map();

    // Dedicated 4H Signal Scheduler state (decoupled from GET /api/trading-signals)
    this._signalSchedulerRunning = false;
    this._signalTimer = null;
    this._signalCyclePromise = null;
    this._signalSchedulerMeta = {
      running: false,
      lastRunAt: null,
      lastBucketTime: null,
      lastRecordedCount: 0,
      lastEvaluatedCount: 0,
      lastError: null,
      nextRunAt: null
    };
  }

  _isScannableQuote(q) {
    if (!q || typeof q !== "object") return false;
    return Boolean(q.futuresSymbol || this.market.isFxFallbackInstrument?.(q));
  }

  _collectScanPool({ scope = "fast", groups = [], symbols = [], watchlistGroup = "" } = {}) {
    const groupsArr = Array.isArray(groups)
      ? groups.map((s) => String(s || "").trim()).filter(Boolean)
      : String(groups || "").split(",").map((s) => s.trim()).filter(Boolean);
    const symbolsArr = Array.isArray(symbols)
      ? symbols.map((s) => String(s || "").trim()).filter(Boolean)
      : String(symbols || "").split(",").map((s) => s.trim()).filter(Boolean);

    const normScope =
      scope === "pins" ? "watchlist"
        : scope === "group" ? "groups"
          : scope === "custom" ? "symbols"
            : scope;

    // Only treat explicit symbols as custom scope when scope is symbols or default fast (never let symbols shrink scope=all/loaded/watchlist/groups!)
    if (normScope === "symbols" || (symbolsArr.length > 0 && normScope === "fast")) {
      const targets = [];
      const seen = new Set();
      for (const s of symbolsArr) {
        const res = this.market.resolveInstrument(s);
        if (res && this._isScannableQuote(res) && !seen.has(res.id)) {
          seen.add(res.id);
          targets.push(res);
        }
      }
      return { pool: targets, availableCount: targets.length, effectiveScope: "symbols" };
    }

    if (normScope === "watchlist") {
      let ids = this.store?.getPins?.() || [];
      if (watchlistGroup && this.store?.getWatchlistGroups) {
        const grp = this.store.getWatchlistGroups().find((g) => g.id === watchlistGroup || g.name === watchlistGroup);
        if (grp) ids = grp.items || grp.symbols || [];
      }
      const targets = [];
      const seen = new Set();
      for (const id of ids) {
        const q = this.market.resolveInstrument(id);
        if (q && this._isScannableQuote(q) && !seen.has(q.id)) {
          seen.add(q.id);
          targets.push(q);
        }
      }
      return { pool: targets, availableCount: targets.length, effectiveScope: "watchlist" };
    }

    const snap = this.market.getSnapshot();
    const byId = new Map();
    const loadedScannable = [];
    for (const q of snap.quotes || []) {
      if (!this._isScannableQuote(q)) continue;
      if (!byId.has(q.id)) {
        byId.set(q.id, q);
        loadedScannable.push(q);
      }
    }
    if (this.market.allBinanceQuotes) {
      for (const q of this.market.allBinanceQuotes.values()) {
        if (this._isScannableQuote(q) && !byId.has(q.id)) byId.set(q.id, q);
      }
    }

    const matchesGroups = (q) => {
      if (!groupsArr.length) return true;
      return groupsArr.includes(q.group) || (q.groups || []).some((g) => groupsArr.includes(g));
    };

    const allFiltered = Array.from(byId.values()).filter(matchesGroups);
    const availableCount = allFiltered.length;

    if (normScope === "all") {
      return { pool: allFiltered, availableCount, effectiveScope: "all" };
    }
    if (normScope === "loaded") {
      const loadedFiltered = loadedScannable.filter(matchesGroups);
      return { pool: loadedFiltered, availableCount, effectiveScope: "loaded" };
    }
    if (normScope === "groups" && groupsArr.length > 0) {
      return { pool: allFiltered, availableCount, effectiveScope: "groups" };
    }

    // Default "fast" mode: top 28 curated-first pool
    const curatedFiltered = loadedScannable.filter(matchesGroups);
    const basePool = curatedFiltered.length >= FAST_SCAN_LIMIT ? curatedFiltered : allFiltered;
    return {
      pool: basePool.slice(0, FAST_SCAN_LIMIT),
      availableCount,
      effectiveScope: "fast"
    };
  }

  async runCycleScan({
    scenario = "baseline",
    range = "1y",
    interval = "1d",
    scope = "fast",
    groups = [],
    symbols = [],
    watchlistGroup = "",
    minScore = 0,
    sort = "score",
    concurrency = 6,
    signal = null,
    onProgress = null,
    recordHistory = false
  } = {}) {
    const startedAtMs = this.clock();
    const safeScenario = MACRO_SCENARIOS[scenario] ? scenario : "baseline";
    const safeInterval = interval === "1w" || interval === "1wk" ? "1w" : "1d";
    const limitByRange = safeInterval === "1w"
      ? { "1y": 52, "2y": 104, "5y": 260, "10y": 520, max: 520 }
      : { "1y": 365, "2y": 730, "5y": 1825, "10y": 1825, max: 1825 };
    const limit = limitByRange[range] || limitByRange["1y"];

    const { pool: targets, availableCount, effectiveScope } = this._collectScanPool({
      scope,
      groups,
      symbols,
      watchlistGroup
    });

    const rows = [];
    const skippedItems = [];
    let completedCount = 0;
    let succeededCount = 0;
    let insufficientHistoryCount = 0;
    let failedCount = 0;
    let cancelled = false;
    let nextIndex = 0;

    const workerCount = Math.max(1, Math.min(Number(concurrency) || 6, 12, Math.max(1, targets.length)));

    const reportProgress = () => {
      onProgress?.({
        total: targets.length,
        availableCount,
        completed: completedCount,
        succeeded: succeededCount,
        skipped: skippedItems.length,
        insufficientHistory: insufficientHistoryCount,
        failed: failedCount,
        cancelled
      });
    };

    const runWorker = async () => {
      while (true) {
        if (signal?.aborted) {
          cancelled = true;
          return;
        }
        const idx = nextIndex;
        if (idx >= targets.length) return;
        nextIndex += 1;

        const q = targets[idx];
        try {
          const bars = await this.market.fetchKlines(q.futuresSymbol || q.id, { interval: safeInterval, limit });
          if (signal?.aborted) {
            cancelled = true;
            return;
          }
          if (!bars || bars.length === 0) {
            skippedItems.push({ id: q.id, symbol: q.symbol, label: q.label, reason: "no_data", barsCount: 0 });
            completedCount += 1;
            reportProgress();
            continue;
          }
          const stats = computeBarStats(bars, safeInterval);
          if (!stats) {
            insufficientHistoryCount += 1;
            skippedItems.push({
              id: q.id,
              symbol: q.symbol,
              label: q.label,
              reason: "insufficient_history",
              barsCount: bars.length
            });
            completedCount += 1;
            reportProgress();
            continue;
          }

          const macroScore = computeMacroScore(q.group, safeScenario);
          const valuationScore = Math.max(0, Math.min(100, Math.round(100 - stats.rangePosition * 0.7 - stats.zScore1y * 10)));
          const mom3 = (stats.ret3m ?? stats.ret1m ?? 0) * 100;
          const smaAdj = stats.aboveSma200 == null ? 0 : (stats.aboveSma200 ? 12 : -10);
          const cycleScore = Math.max(0, Math.min(100, Math.round(50 + mom3 * 1.1 + smaAdj)));
          const score = Math.round(macroScore * 0.35 + valuationScore * 0.30 + cycleScore * 0.35);

          let stage = "震荡整理";
          if (stats.aboveSma200 == null) {
            if ((stats.ret3m ?? stats.ret1m ?? 0) > 0.08) stage = "短周期偏强";
            else if ((stats.ret3m ?? stats.ret1m ?? 0) < -0.08) stage = "短周期承压";
            else stage = "历史不足";
          } else if (stats.aboveSma200 && (stats.ret3m || 0) > 0.08) stage = "主升扩张";
          else if (stats.aboveSma200 && stats.rangePosition > 80) stage = "高位钝化";
          else if (!stats.aboveSma200 && stats.rangePosition < 30) stage = "低位筑底";
          else if (!stats.aboveSma200 && (stats.ret3m || 0) < -0.08) stage = "趋势下行";

          const insufficientHistory = !stats.coverage.sufficient1y || !stats.coverage.sufficientSma200;
          if (insufficientHistory) insufficientHistoryCount += 1;

          rows.push({
            id: q.id,
            symbol: q.symbol,
            futuresSymbol: q.futuresSymbol,
            label: q.label,
            group: q.group,
            price: q.price,
            changePercent: q.changePercent,
            fundingRate: q.fundingRate,
            score,
            macroScore,
            valuationScore,
            cycleScore,
            stage,
            coverage: stats.coverage,
            insufficientHistory,
            rangeWindowLabel: stats.rangeWindowLabel,
            rsi14: stats.rsi14,
            ret3mPct: stats.ret3m != null ? Number((stats.ret3m * 100).toFixed(1)) : null,
            ret12mPct: stats.ret12m != null ? Number((stats.ret12m * 100).toFixed(1)) : null,
            drawdownPct: Number((stats.currentDrawdown * 100).toFixed(1)),
            volatilityPct: Number((stats.annualVol * 100).toFixed(1)),
            rangePosition: stats.rangePosition,
            zScore1y: stats.coverage.sufficient1y ? stats.zScore1y : null,
            zScoreWindow: stats.zScore1y,
            thesis: (GROUP_MODELS[q.group] || GROUP_MODELS.stocks).thesis
          });
          succeededCount += 1;
        } catch (err) {
          failedCount += 1;
          skippedItems.push({
            id: q.id,
            symbol: q.symbol,
            label: q.label,
            reason: "fetch_failed",
            error: err?.message || String(err),
            barsCount: 0
          });
        }
        completedCount += 1;
        reportProgress();
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

    const filtered = rows.filter((r) => r.score >= Number(minScore || 0));
    const sortMap = {
      score: (a, b) => b.score - a.score || a.id.localeCompare(b.id),
      macro: (a, b) => b.macroScore - a.macroScore || a.id.localeCompare(b.id),
      valuation: (a, b) => b.valuationScore - a.valuationScore || a.id.localeCompare(b.id),
      cycle: (a, b) => b.cycleScore - a.cycleScore || a.id.localeCompare(b.id),
      drawdown: (a, b) => b.drawdownPct - a.drawdownPct || a.id.localeCompare(b.id),
      volatility: (a, b) => b.volatilityPct - a.volatilityPct || a.id.localeCompare(b.id)
    };
    filtered.sort(sortMap[sort] || sortMap.score);

    const finishedAtMs = this.clock();
    const scopeLabel =
      effectiveScope === "fast"
        ? `快速扫描 · 主力 ${targets.length}/${availableCount}`
        : effectiveScope === "all"
          ? `全量可扫描池 · ${targets.length}/${availableCount}`
          : effectiveScope === "loaded"
            ? `已加载列表 · ${targets.length}/${availableCount}`
            : effectiveScope === "watchlist"
              ? `自选扫描 · ${targets.length}`
              : effectiveScope === "groups"
                ? `分组扫描 · ${targets.length}/${availableCount}`
                : `自定义标的 · ${targets.length}`;

    const scenarioObj = MACRO_SCENARIOS[safeScenario];
    const params = { scenario: safeScenario, range, interval: safeInterval, scope: effectiveScope, groups, symbols, watchlistGroup, minScore: Number(minScore || 0), sort };
    const result = {
      runId: crypto.randomUUID().slice(0, 10),
      updatedAt: new Date(finishedAtMs).toISOString(),
      scenario: scenarioObj,
      range,
      interval: safeInterval,
      params,
      count: filtered.length,
      scanMeta: {
        scope: effectiveScope,
        scopeLabel,
        availableCount,
        requestedCount: targets.length,
        completedCount,
        succeededCount,
        skippedCount: skippedItems.length,
        insufficientHistoryCount,
        failedCount,
        filteredCount: filtered.length,
        cancelled,
        startedAt: new Date(startedAtMs).toISOString(),
        finishedAt: new Date(finishedAtMs).toISOString(),
        durationMs: Math.max(0, finishedAtMs - startedAtMs),
        skippedItems
      },
      summary: {
        avgScore: filtered.length ? Math.round(average(filtered.map((r) => r.score))) : 0,
        topPick: filtered[0] || null,
        expansionCount: filtered.filter((r) => r.stage === "主升扩张").length,
        bottomingCount: filtered.filter((r) => r.stage === "低位筑底").length
      },
      items: filtered
    };

    if (recordHistory && !cancelled && this.store?.appendScanHistory) {
      await this.store.appendScanHistory({
        runId: result.runId,
        timestamp: result.updatedAt,
        params,
        scanMeta: { ...result.scanMeta, skippedItems: result.scanMeta.skippedItems.slice(0, 50) },
        summary: result.summary,
        items: filtered.slice(0, 100).map((r) => ({
          id: r.id,
          symbol: r.symbol,
          label: r.label,
          score: r.score,
          stage: r.stage,
          valuationScore: r.valuationScore,
          cycleScore: r.cycleScore,
          insufficientHistory: r.insufficientHistory
        }))
      }).catch((err) => log.warn("Failed to persist scan history", { err }));
    }

    return result;
  }

  startCycleScanJob(params = {}) {
    const jobId = crypto.randomUUID().slice(0, 10);
    const controller = new AbortController();
    const job = {
      jobId,
      status: "running",
      params,
      createdAt: new Date(this.clock()).toISOString(),
      progress: { total: 0, availableCount: 0, completed: 0, succeeded: 0, skipped: 0, insufficientHistory: 0, failed: 0, cancelled: false },
      result: null,
      error: null,
      controller
    };
    this.scanJobs.set(jobId, job);

    // Prune older finished jobs to keep memory bounded
    if (this.scanJobs.size > 20) {
      for (const [id, j] of this.scanJobs.entries()) {
        if (j.status !== "running") {
          this.scanJobs.delete(id);
          if (this.scanJobs.size <= 20) break;
        }
      }
    }

    this.runCycleScan({
      ...params,
      recordHistory: params.recordHistory !== false,
      signal: controller.signal,
      onProgress: (p) => {
        job.progress = p;
      }
    })
      .then((res) => {
        job.result = { ...res, scenarios: Object.values(MACRO_SCENARIOS) };
        job.status = res.scanMeta.cancelled ? "cancelled" : "completed";
      })
      .catch((err) => {
        job.error = err?.message || String(err);
        job.status = controller.signal.aborted ? "cancelled" : "failed";
      });

    return this.getCycleScanJob(jobId);
  }

  getCycleScanJob(jobId) {
    const job = this.scanJobs.get(jobId);
    if (!job) return null;
    return {
      jobId: job.jobId,
      status: job.status,
      createdAt: job.createdAt,
      progress: { ...job.progress },
      result: job.result,
      error: job.error
    };
  }

  cancelCycleScanJob(jobId) {
    const job = this.scanJobs.get(jobId);
    if (!job) return null;
    if (job.status === "running") {
      job.controller.abort();
      job.status = "cancelled";
      job.progress.cancelled = true;
    }
    return this.getCycleScanJob(jobId);
  }

  cancelAllScanJobs() {
    for (const job of this.scanJobs.values()) {
      if (job.status === "running") {
        job.controller.abort();
        job.status = "cancelled";
      }
    }
  }

  async runValueScan() {
    if (this.valueCache.data && this.clock() - this.valueCache.ts < 5 * 60_000) {
      return this.valueCache.data;
    }
    const scan = await this.runCycleScan({ scenario: "baseline", range: "1y", interval: "1d", sort: "valuation" });
    const candidates = scan.items
      .filter((r) => r.valuationScore >= 52 || r.drawdownPct >= 12)
      .slice(0, 12)
      .map((r) => ({
        ...r,
        tag: (r.zScoreWindow ?? 0) <= -1 ? "深度低估区" : r.drawdownPct >= 20 ? "显著回撤机会" : "中枢偏低"
      }));
    const payload = {
      updatedAt: new Date(this.clock()).toISOString(),
      scanMeta: scan.scanMeta,
      count: candidates.length,
      items: candidates
    };
    this.valueCache = { ts: this.clock(), data: payload };
    return payload;
  }

  async computePairsRatios() {
    const results = await Promise.all(
      PAIR_PRESETS.map(async (p) => {
        const leftQ = this.market.resolveInstrument(p.left);
        const rightQ = this.market.resolveInstrument(p.right);
        if (!leftQ?.price || !rightQ?.price) return null;
        const scale = p.scale || 1;
        const ratio = (leftQ.price / rightQ.price) * scale;
        const [lb, rb] = await Promise.all([
          this.market.fetchKlines(leftQ.futuresSymbol || leftQ.id, { interval: "1d", limit: 120 }),
          this.market.fetchKlines(rightQ.futuresSymbol || rightQ.id, { interval: "1d", limit: 120 })
        ]);
        const rMap = new Map(rb.map((b) => [b.date, b.close]));
        const histRatios = [];
        for (const b of lb) {
          const rc = rMap.get(b.date);
          if (rc && rc > 0) histRatios.push((b.close / rc) * scale);
        }
        const mean = histRatios.length ? average(histRatios) : ratio;
        const sd = histRatios.length > 5 ? stddev(histRatios) : 0;
        const zScore = sd > 0 ? Number(((ratio - mean) / sd).toFixed(2)) : 0;
        const minR = histRatios.length ? Math.min(...histRatios) : ratio;
        const maxR = histRatios.length ? Math.max(...histRatios) : ratio;
        const percentile = maxR !== minR ? Math.round(((ratio - minR) / (maxR - minR)) * 100) : 50;

        return {
          id: p.id,
          label: p.label,
          left: leftQ.symbol,
          right: rightQ.symbol,
          ratio: Number(ratio.toFixed(ratio > 100 ? 2 : 4)),
          mean: Number(mean.toFixed(ratio > 100 ? 2 : 4)),
          zScore,
          percentile,
          signal: zScore >= 1.5 ? "极端偏高" : zScore <= -1.5 ? "极端偏低" : "均值区间",
          note: p.note
        };
      })
    );
    return {
      updatedAt: new Date(this.clock()).toISOString(),
      pairs: results.filter(Boolean)
    };
  }

  // ── Trading Signals (Read-Only View + Decoupled 4H Scheduler, A5) ──

  _filterClosed4hBars(bars, nowMs) {
    const currentBucketMs = Math.floor(nowMs / FOUR_HOURS_MS) * FOUR_HOURS_MS;
    return (bars || []).filter((b) => {
      if (!b || !Number.isFinite(b.time)) return false;
      if (b.isClosed === false) return false;
      if (Number.isFinite(b.closeTime)) return b.closeTime <= nowMs;
      return b.time < currentBucketMs;
    });
  }

  _computeSignalFromBars(u, q, bars, { nowMs, useClosedOnly = false } = {}) {
    const targetBars = useClosedOnly ? this._filterClosed4hBars(bars, nowMs) : bars;
    if (!targetBars || targetBars.length < 5) return null;
    const stats = computeBarStats(targetBars, "4h");
    if (!stats) return null;

    const latestBar = targetBars[targetBars.length - 1];
    const refPrice = useClosedOnly ? latestBar.close : (q.price || latestBar.close);
    if (!Number.isFinite(refPrice) || refPrice <= 0) return null;

    let score = 0;
    const reasons = [];
    if (stats.sma20 && refPrice > stats.sma20) { score += 1; reasons.push("价格站上 4H MA20"); }
    else if (stats.sma20) { score -= 1; reasons.push("价格位于 4H MA20 下方"); }

    if (stats.sma50 && stats.sma20 && stats.sma20 > stats.sma50) { score += 1; reasons.push("短期均线多头排列"); }
    else if (stats.sma50 && stats.sma20) { score -= 1; reasons.push("短期均线空头排列"); }

    if (stats.macdHist != null) {
      if (stats.macdHist > 0) { score += 1; reasons.push("MACD 动能柱转正"); }
      else { score -= 1; reasons.push("MACD 动能柱偏空"); }
    }
    if (stats.rsi14 != null) {
      if (stats.rsi14 < 34) { score += 1; reasons.push(`RSI(${stats.rsi14}) 处于超卖修复区`); }
      else if (stats.rsi14 > 70) { score -= 1; reasons.push(`RSI(${stats.rsi14}) 偏热警惕回吐`); }
    }
    if (q.fundingRate != null) {
      if (q.fundingRate > 0.0005) reasons.push(`资金费率偏高 (${(q.fundingRate * 100).toFixed(4)}%)`);
      else if (q.fundingRate < -0.0002) { score += 0.5; reasons.push(`负资金费率 (${(q.fundingRate * 100).toFixed(4)}%) 具轧空张力`); }
    }

    const direction = score >= 1.5 ? "long" : score <= -1.5 ? "short" : "neutral";
    const strength = Math.min(92, Math.max(40, Math.round(52 + Math.abs(score) * 11)));
    const atrVal = stats.atr14 || refPrice * 0.02;
    const prec = q.precision ?? 2;
    const entry = Number(refPrice.toFixed(prec));
    const rawSl = direction === "long" ? entry - atrVal * 1.5 : direction === "short" ? entry + atrVal * 1.5 : null;
    const rawTp = direction === "long" ? entry + atrVal * 2.6 : direction === "short" ? entry - atrVal * 2.6 : null;
    const stopLoss = rawSl != null ? Number(rawSl.toFixed(prec)) : null;
    const takeProfit = rawTp != null ? Number(rawTp.toFixed(prec)) : null;
    const risk = stopLoss != null ? Math.abs(entry - stopLoss) : 0;
    const reward = takeProfit != null ? Math.abs(takeProfit - entry) : 0;
    const riskReward = risk > 0 && reward > 0 ? `1 : ${(reward / risk).toFixed(2)}` : "--";
    const barTime = latestBar.time;
    const currentBucketMs = Math.floor(nowMs / FOUR_HOURS_MS) * FOUR_HOURS_MS;
    const barIsClosed = latestBar.isClosed !== undefined
      ? Boolean(latestBar.isClosed)
      : (Number.isFinite(latestBar.closeTime) ? latestBar.closeTime <= nowMs : barTime < currentBucketMs);

    // Determine live invalidation status relative to current market price
    let invalidated = false;
    let invalidationReason = null;
    if (q.price != null && stopLoss != null) {
      if (direction === "long" && q.price <= stopLoss) {
        invalidated = true;
        invalidationReason = `现价 (${q.price}) 已跌破止损参考位 (${stopLoss})`;
      } else if (direction === "short" && q.price >= stopLoss) {
        invalidated = true;
        invalidationReason = `现价 (${q.price}) 已升破止损参考位 (${stopLoss})`;
      }
    }

    const prevEntry = this.signalJournal?.getPreviousEntry?.(q.id, barTime) || null;
    const changeFromPrev = prevEntry
      ? {
          prevDirection: prevEntry.direction,
          prevStrength: prevEntry.strength,
          prevBarTime: prevEntry.barTime,
          directionChanged: prevEntry.direction !== direction,
          strengthDelta: strength - (prevEntry.strength || 0)
        }
      : null;

    return {
      id: `sig-${q.id}`,
      instrumentId: q.id,
      symbol: q.symbol,
      futuresSymbol: q.futuresSymbol,
      label: q.label,
      market: u.market,
      timeframe: "4H",
      barTime,
      barIsClosed,
      generatedAt: new Date(nowMs).toISOString(),
      validUntil: new Date(barTime + DEFAULT_HORIZON_BARS * FOUR_HOURS_MS).toISOString(),
      direction,
      strength,
      price: q.price,
      changePercent: q.changePercent,
      fundingRate: q.fundingRate,
      rsi14: stats.rsi14,
      entry,
      stopLoss,
      takeProfit,
      riskReward,
      invalidated,
      invalidationReason,
      changeFromPrev,
      reasons,
      updatedAt: new Date(nowMs).toISOString()
    };
  }

  getSignalSchedulerStatus() {
    return { ...this._signalSchedulerMeta, running: this._signalSchedulerRunning };
  }

  /**
   * Scheduled 4H Signal Cycle — the ONLY path that writes/evaluates SignalJournal.
   * Uses strictly closed 4H bars and idempotent `${id}:${barTime}` keys.
   */
  async runScheduledSignalCycle({ now = this.clock() } = {}) {
    if (this._signalCyclePromise) return this._signalCyclePromise;
    this._signalCyclePromise = (async () => {
      const nowMs = Number(now) || Date.now();
      const bucketTime = Math.floor(nowMs / FOUR_HOURS_MS) * FOUR_HOURS_MS;
      const closedSignals = [];
      const barsBySymbol = new Map();

      try {
        await Promise.all(
          SIGNAL_UNIVERSE.map(async (u) => {
            const q = this.market.resolveInstrument(u.id);
            if (!q?.futuresSymbol) return;
            const bars = await this.market.fetchKlines(q.futuresSymbol, { interval: "4h", limit: 500 });
            if (!bars || !bars.length) return;
            const closedBars = this._filterClosed4hBars(bars, nowMs);
            if (!closedBars.length) return;
            barsBySymbol.set(q.futuresSymbol, closedBars);
            barsBySymbol.set(q.id, closedBars);
            const sig = this._computeSignalFromBars(u, q, closedBars, { nowMs, useClosedOnly: true });
            if (sig) closedSignals.push(sig);
          })
        );

        let recorded = [];
        let evaluatedCount = 0;
        if (this.signalJournal) {
          recorded = await this.signalJournal.recordSignals(closedSignals, { nowMs });
          evaluatedCount = await this.signalJournal.evaluateWithBarsMap(barsBySymbol, { nowMs });
        }

        const nextBucketMs = bucketTime + FOUR_HOURS_MS;
        this._signalSchedulerMeta = {
          running: this._signalSchedulerRunning,
          lastRunAt: new Date(nowMs).toISOString(),
          lastBucketTime: bucketTime,
          lastRecordedCount: recorded.length,
          lastEvaluatedCount: evaluatedCount,
          lastError: null,
          nextRunAt: new Date(nextBucketMs).toISOString()
        };
        // Invalidate read cache so UI sees fresh journal stats
        this.signalCache = { ts: 0, data: null };
        return {
          bucketTime,
          recordedCount: recorded.length,
          evaluatedCount,
          signalsConsidered: closedSignals.length
        };
      } catch (err) {
        this._signalSchedulerMeta = {
          ...this._signalSchedulerMeta,
          running: this._signalSchedulerRunning,
          lastError: err?.message || String(err)
        };
        log.warn("Scheduled 4H signal cycle failed", { err });
        throw err;
      } finally {
        this._signalCyclePromise = null;
      }
    })();
    return this._signalCyclePromise;
  }

  startSignalScheduler({ checkIntervalMs = 5 * 60_000, runImmediate = true } = {}) {
    if (this._signalSchedulerRunning) return;
    this._signalSchedulerRunning = true;
    this._signalSchedulerMeta.running = true;

    const scheduleTick = () => {
      if (!this._signalSchedulerRunning) return;
      const nowMs = this.clock();
      const currentBucket = Math.floor(nowMs / FOUR_HOURS_MS) * FOUR_HOURS_MS;
      // Trigger on first run, new 4H bucket, or after OS sleep/wake across bucket boundary
      if (this._signalSchedulerMeta.lastBucketTime !== currentBucket) {
        this.runScheduledSignalCycle({ now: nowMs }).catch(() => {});
      }
    };

    if (runImmediate) {
      // Wait briefly if market hasn't hydrated yet; if hydrated, run catch-up immediately
      if (this.market?.quotesById?.size > 0) {
        scheduleTick();
      }
    }

    this._signalTimer = setInterval(scheduleTick, Math.max(1_000, checkIntervalMs));
    this._signalTimer.unref?.();
    const nextBucketMs = (Math.floor(this.clock() / FOUR_HOURS_MS) + 1) * FOUR_HOURS_MS;
    this._signalSchedulerMeta.nextRunAt = new Date(nextBucketMs).toISOString();
  }

  stopSignalScheduler() {
    this._signalSchedulerRunning = false;
    this._signalSchedulerMeta.running = false;
    if (this._signalTimer) {
      clearInterval(this._signalTimer);
      this._signalTimer = null;
    }
  }

  /**
   * STRICTLY READ-ONLY view of Trading Signals (A5.1).
   * Viewing or refreshing NEVER appends to or mutates SignalJournal.
   */
  async buildTradingSignals(force = false, { now = this.clock() } = {}) {
    if (!force && this.signalCache.data && now - this.signalCache.ts < 90_000) {
      return this.signalCache.data;
    }

    const signals = [];
    const results = await Promise.all(
      SIGNAL_UNIVERSE.map(async (u) => {
        const q = this.market.resolveInstrument(u.id);
        if (!q?.futuresSymbol || !q.price) return null;
        const bars = await this.market.fetchKlines(q.futuresSymbol, { interval: "4h", limit: 500 });
        const closedBars = this._filterClosed4hBars(bars, now);
        const evalBars = closedBars.length >= 5 ? closedBars : bars;
        const sig = this._computeSignalFromBars(u, q, evalBars, { nowMs: now, useClosedOnly: false });
        if (!sig) return null;
        if (this.signalJournal) {
          sig.trackRecord = this.signalJournal.getInstrumentStats(sig.instrumentId);
        }
        return sig;
      })
    );

    for (const r of results) if (r) signals.push(r);

    const payload = {
      updatedAt: new Date(now).toISOString(),
      mode: "builtin-baseline",
      readOnlyView: true,
      note: "基于币安永续 4H 已收盘 K 线与资金费率的基线引擎（由后台 4H 调度器独立记录与评估，查看页面不写入日志）",
      scheduler: this.getSignalSchedulerStatus(),
      evaluationRules: {
        timeframe: "4H",
        horizonBars: DEFAULT_HORIZON_BARS,
        tieBreaker: "sl_first",
        winDefinition: "tp_or_positive_expiry",
        winFormula: "(tpWins + expiredWins) / closed",
        denominator: "closed"
      },
      journalSummary: this.signalJournal ? this.signalJournal.getSummary() : null,
      signals
    };
    this.signalCache = { ts: now, data: payload };
    return payload;
  }

  /**
   * Instant Local Quantitative Research Brief (for Detail Drawer).
   */
  async buildInstrumentResearch(symbolOrId) {
    const q = this.market.resolveInstrument(symbolOrId);
    if (!q) return null;
    const [bars1d, oi] = await Promise.all([
      this.market.fetchKlines(q.futuresSymbol || q.id, { interval: "1d", limit: 365 }),
      q.futuresSymbol ? this.market.fetchOpenInterest(q.futuresSymbol) : Promise.resolve(null)
    ]);
    const stats = computeBarStats(bars1d, "1d");
    const div = detectDivergence(bars1d);
    const news = this.news.getPayload({
      instrumentId: q.id,
      instrumentTerms: [q.symbol, q.label, q.enLabel].filter(Boolean),
      limit: 6
    }).items;

    const trendBias =
      stats?.aboveSma200 == null
        ? (stats?.ret1m || 0) > 0.05 ? "短周期偏强（历史不足）" : (stats?.ret1m || 0) < -0.05 ? "短周期偏弱（历史不足）" : "新上市观察（历史不足）"
        : stats.aboveSma200
          ? (stats.ret1m || 0) >= 0 ? "多头趋势延续" : "长牛短调"
          : (stats.ret1m || 0) > 0.05 ? "弱势反弹修复" : "空头结构承压";

    const fundingNote =
      q.fundingRate == null
        ? "非永续/无资金费率"
        : q.fundingRate > 0.0005
          ? `多头拥挤（年化 ${q.fundingRateAnnualized}%），追高需控杠杆`
          : q.fundingRate < -0.0001
            ? `空头付费（年化 ${q.fundingRateAnnualized}%），存在轧空张力`
            : `资金费率中性（${(q.fundingRate * 100).toFixed(4)}%）`;

    const atrVal = stats?.atr14 || (q.price || 1) * 0.025;
    const p = q.price || stats?.last || 0;
    const prec = q.precision || 2;
    const fmt = (v) => (Number.isFinite(v) ? Number(v.toFixed(prec)) : "--");

    const risks = [];
    if (stats?.rsi14 > 68) risks.push(`日线 RSI 达 ${stats.rsi14}，短线超买存在均值回归风险`);
    if (stats?.annualVol > 0.55) risks.push(`年化波动率 ${(stats.annualVol * 100).toFixed(1)}%，仓位需按波动率折算`);
    if (q.fundingRate > 0.0005) risks.push(`永续资金费率偏高（年化 ${q.fundingRateAnnualized}%），杠杆拥挤度上升`);
    if (div.signals.some((s) => s.type === "bearish")) risks.push("技术面出现顶背离信号，警惕突破失败");
    if (risks.length < 2) risks.push("宏观利率预期与跨资产相关性突变可能放大日内回撤");

    const catalysts = [];
    if (stats?.aboveSma200) catalysts.push("价格稳居长期均线（MA200）上方，趋势资金结构健康");
    if (stats?.rangePosition < 30) catalysts.push(`当前处于${stats.coverage?.sufficient1y ? " 1 年" : "近期"}区间 ${stats.rangePosition}% 分位，具备左侧赔率优势`);
    if (div.signals.some((s) => s.type === "bullish")) catalysts.push("技术面出现底背离，下跌动能衰减");
    if (q.fundingRate != null && q.fundingRate < 0) catalysts.push("负资金费率表明空头拥挤，利好向上挤压");
    if (news.length > 0) catalysts.push(`近期关联资讯活跃（${news[0].title.slice(0, 32)}…）`);
    if (catalysts.length < 2) catalysts.push("关注币安永续持仓量（OI）与成交额放大配合方向选择");

    return {
      id: q.id,
      symbol: q.symbol,
      futuresSymbol: q.futuresSymbol,
      label: q.label,
      generatedAt: new Date(this.clock()).toISOString(),
      engine: "Yxdkp Local Quant Engine",
      verdict: trendBias,
      summary: `${q.label} (${q.futuresSymbol || q.symbol}) 当前报价 ${p}（24h ${
        Number.isFinite(Number(q.changePercent))
          ? `${q.changePercent >= 0 ? "+" : ""}${Number(q.changePercent).toFixed(2)}%`
          : "--"
      }），结构判定为「${trendBias}」。${fundingNote}。${div.status}。`,
      metrics: [
        { label: "趋势结构", value: trendBias },
        { label: "日线 RSI(14)", value: stats?.rsi14 ?? "--" },
        { label: stats?.coverage?.sufficient1y ? "1年区间分位" : "近期区间分位", value: stats ? `${stats.rangePosition}%` : "--" },
        { label: "年化波动率", value: stats ? `${(stats.annualVol * 100).toFixed(1)}%` : "--" },
        { label: "资金费率(年化)", value: q.fundingRateAnnualized != null ? `${q.fundingRateAnnualized}%` : "--" },
        { label: "持仓量 (OI)", value: oi?.openInterestUsd ? `$${(oi.openInterestUsd / 1e6).toFixed(1)}M` : "--" }
      ],
      levels: [
        { label: "强阻力位", value: fmt(p + atrVal * 2.0), tone: "down" },
        { label: "短线压力", value: fmt(stats?.bollinger?.upper || p + atrVal), tone: "warn" },
        { label: "枢轴中枢 (MA20)", value: fmt(stats?.sma20 || p), tone: "neutral" },
        { label: "短线支撑", value: fmt(stats?.bollinger?.lower || p - atrVal), tone: "up" },
        { label: "结构防守 (MA200)", value: stats?.sma200 != null ? fmt(stats.sma200) : "--（历史不足）", tone: "up" }
      ],
      risks,
      catalysts,
      divergence: div
    };
  }

  buildIntelligenceOverview() {
    const snap = this.market.getSnapshot();
    const news = this.news.getPayload({ limit: 80 });
    const quotes = snap.quotes;

    const up = quotes.filter((q) => (q.changePercent || 0) > 0.1).length;
    const down = quotes.filter((q) => (q.changePercent || 0) < -0.1).length;
    const flat = quotes.length - up - down;
    const breadthPct = quotes.length ? Math.round((up / quotes.length) * 100) : 50;

    const uvxy = this.market.resolveInstrument("uvxy");
    const gold = this.market.resolveInstrument("xauusd");
    const oil = this.market.resolveInstrument("cl-f");
    const btc = this.market.resolveInstrument("bitcoin");
    const spy = this.market.resolveInstrument("spx");
    const tmf = this.market.resolveInstrument("tmf");

    const geoNewsCount = news.items.filter((i) => i.groups.includes("geo") && i.impact === "high").length;
    const geoRisk = Math.min(95, Math.max(18, 28 + geoNewsCount * 9 + Math.max(0, (gold?.changePercent || 0) * 6)));
    const energyRisk = Math.min(95, Math.max(15, 32 + Math.abs(oil?.changePercent || 0) * 10));
    const volRisk = Math.min(95, Math.max(15, 35 + Math.max(0, (uvxy?.changePercent || 0) * 8) + (down > up ? 12 : -5)));
    const avgAbsFunding = average(
      quotes.filter((q) => q.fundingRate != null).map((q) => Math.abs(q.fundingRate) * 10000)
    );
    const leverageRisk = Math.min(95, Math.max(20, Math.round(25 + avgAbsFunding * 9)));
    const riskScore = Math.round(geoRisk * 0.28 + energyRisk * 0.22 + volRisk * 0.28 + leverageRisk * 0.22);

    let regime = { code: "BALANCED", label: "结构轮动", tone: "neutral", detail: "股/币/商品分化运行，关注主线板块强弱" };
    if (riskScore >= 68 || (uvxy?.changePercent || 0) > 4) {
      regime = { code: "RISK_OFF", label: "避险防御 (RISK-OFF)", tone: "down", detail: "波动率与避险资产走强，宜收缩高 Beta 敞口" };
    } else if (breadthPct >= 62 && (spy?.changePercent || 0) >= 0 && (btc?.changePercent || 0) >= 0) {
      regime = { code: "RISK_ON", label: "风险扩张 (RISK-ON)", tone: "up", detail: "市场宽度良好，成长股与加密永续共振走强" };
    } else if ((oil?.changePercent || 0) > 2 && (gold?.changePercent || 0) > 1) {
      regime = { code: "INFLATION", label: "再通胀交易", tone: "warn", detail: "能源与贵金属领涨，关注通胀与实际利率再定价" };
    }

    const groupStats = {};
    for (const q of quotes) {
      if (!Number.isFinite(q.changePercent)) continue;
      if (!groupStats[q.group]) groupStats[q.group] = { group: q.group, changes: [], vol: 0, count: 0 };
      groupStats[q.group].changes.push(q.changePercent);
      groupStats[q.group].vol += q.quoteVolume || 0;
      groupStats[q.group].count += 1;
    }
    const sectors = Object.values(groupStats)
      .map((g) => ({
        group: g.group,
        avgChangePct: Number(average(g.changes).toFixed(2)),
        advancers: g.changes.filter((c) => c > 0).length,
        total: g.count,
        quoteVolumeUsd: Math.round(g.vol)
      }))
      .sort((a, b) => b.avgChangePct - a.avgChangePct);

    const topGroup = Object.entries(news.groupCounts || {}).sort((a, b) => b[1] - a[1])[0];

    const topGainer = [...quotes].filter((q) => Number.isFinite(q.changePercent)).sort((a, b) => b.changePercent - a.changePercent)[0];
    const topLoser = [...quotes].filter((q) => Number.isFinite(q.changePercent)).sort((a, b) => a.changePercent - b.changePercent)[0];
    const extremeFunding = snap.fundingExtremes?.highest?.[0];

    const briefing = [
      `市场宽度 ${up} 涨 / ${down} 跌（${breadthPct}% 走强），当前宏观体制判定：${regime.label}。`,
      topGainer ? `主力领涨：${topGainer.label} (${topGainer.symbol}) ${topGainer.changePercent >= 0 ? "+" : ""}${topGainer.changePercent.toFixed(2)}%；领跌：${topLoser?.label || "--"} (${topLoser?.changePercent?.toFixed(2) ?? "--"}%)。` : "等待行情快照…",
      extremeFunding ? `币安永续费率极值：${extremeFunding.symbol} 年化资金费率 ${extremeFunding.fundingRateAnnualized}%，注意杠杆拥挤度。` : "币安永续资金费率平稳。",
      news.breaking[0] ? `核心快讯：「${news.breaking[0].title}」（${news.breaking[0].sourceName}）。` : "当前无重大突发快讯。"
    ];

    const macroCards = [
      { id: "spx", title: "美股大盘 (SPY)", quote: spy },
      { id: "uvxy", title: "波动率恐慌 (UVXY)", quote: uvxy },
      { id: "tmf", title: "20年美债多 (TMF)", quote: tmf },
      { id: "dxy", title: "美元指数 (DXY)", quote: this.market.resolveInstrument("dxy") },
      { id: "xauusd", title: "黄金避险 (XAU)", quote: gold },
      { id: "cl-f", title: "原油通胀 (WTI)", quote: oil },
      { id: "bitcoin", title: "全球流动性 (BTC)", quote: btc },
      { id: "usdcny", title: "美元/人民币", quote: this.market.resolveInstrument("usdcny") }
    ].map((c) => ({
      id: c.id,
      title: c.title,
      price: c.quote?.price ?? null,
      changePercent: c.quote?.changePercent ?? null,
      fundingRateAnnualized: c.quote?.fundingRateAnnualized ?? null,
      source: c.quote?.source || "--",
      asOf: c.quote?.asOf || null,
      status: c.quote?.status || "offline"
    }));

    return {
      updatedAt: new Date(this.clock()).toISOString(),
      breadth: { up, down, flat, total: quotes.length, breadthPct },
      hotspot: { group: topGroup?.[0] || "geo", count: topGroup?.[1] || 0 },
      regime,
      riskRadar: {
        score: riskScore,
        level: riskScore >= 68 ? "高警戒" : riskScore >= 48 ? "中性偏谨" : "温和可控",
        dimensions: [
          { id: "geo", label: "地缘风险", score: Math.round(geoRisk) },
          { id: "energy", label: "能源冲击", score: Math.round(energyRisk) },
          { id: "vol", label: "市场波动", score: Math.round(volRisk) },
          { id: "leverage", label: "永续杠杆", score: Math.round(leverageRisk) }
        ]
      },
      briefing,
      sectors,
      macroCards,
      calendar: this.buildEconomicCalendar()
    };
  }

  buildEconomicCalendar(nowInput = new Date(this.clock()), { symbolOrId = "bitcoin" } = {}) {
    const now = nowInput instanceof Date ? nowInput : new Date(nowInput);
    const nowMs = now.getTime();
    const utcHour = now.getUTCHours();
    const day = now.getUTCDay();
    const isWeekend = day === 0 || day === 6;

    const { sessions, isDst, usTz } = getMarketSessions(now);

    const y = now.getUTCFullYear();
    const m = now.getUTCMonth();
    const d = now.getUTCDate();
    const fmtDate = (offsetDays) => {
      const dt = new Date(Date.UTC(y, m, d + offsetDays));
      return dt.toISOString().slice(0, 10);
    };

    const refQuote =
      this.market?.resolveExact?.(symbolOrId) ||
      this.market?.quotesById?.get("bitcoin") ||
      Array.from(this.market?.allBinanceQuotes?.values?.() || []).find((q) => Number.isFinite(q?.nextFundingTime));

    let nextFundMs = Number(refQuote?.nextFundingTime);
    let intervalHours = Number(refQuote?.fundingIntervalHours) || null;
    if (!Number.isFinite(nextFundMs) || nextFundMs <= 0) {
      const nextFundHour = Math.ceil((utcHour + 0.01) / 8) * 8;
      nextFundMs = Date.UTC(y, m, d, nextFundHour, 0, 0);
    }
    const nextFund = new Date(nextFundMs);
    const intervalTag = intervalHours ? `${intervalHours}H` : "实时";

    const fallbackEvents = [
      {
        id: "ev-funding",
        timestamp: nextFundMs,
        past: nextFundMs < nowMs,
        date: nextFund.toISOString().slice(0, 10),
        time: nextFund.toISOString().slice(11, 16) + " UTC",
        country: "GLB",
        title: `币安永续 ${intervalTag} 资金费率结算${refQuote?.symbol ? ` (${refQuote.symbol})` : ""}`,
        impact: "high",
        category: "crypto"
      },
      { id: "ev-eia", timestamp: Date.UTC(y, m, d + 1, 15, 30), past: false, date: fmtDate(1), time: "15:30 UTC", country: "USD", title: "EIA 每周原油与汽油库存变动", impact: "high", category: "energy" },
      { id: "ev-jobless", timestamp: Date.UTC(y, m, d + 2, 13, 30), past: false, date: fmtDate(2), time: "13:30 UTC", country: "USD", title: "美国当周初请失业金人数", impact: "medium", category: "stocks" },
      { id: "ev-cpi", timestamp: Date.UTC(y, m, d + 4, 13, 30), past: false, date: fmtDate(4), time: "13:30 UTC", country: "USD", title: "美国月度 CPI / 核心通胀数据窗口", impact: "high", category: "fx" },
      { id: "ev-pmi", timestamp: Date.UTC(y, m, d + 5, 1, 30), past: false, date: fmtDate(5), time: "01:30 UTC", country: "CNY", title: "中国制造业/非制造业 PMI", impact: "high", category: "apac" },
      { id: "ev-fomc", timestamp: Date.UTC(y, m, d + 7, 19, 0), past: false, date: fmtDate(7), time: "19:00 UTC", country: "USD", title: "美联储 FOMC 利率决议与发布会", impact: "high", category: "geo" }
    ];

    const liveEvents = (this.calendarFeed?.getEvents?.() || []).map((ev) => ({
      ...ev,
      past: Number.isFinite(ev.timestamp) ? ev.timestamp < nowMs : Boolean(ev.past)
    }));
    const useLive = liveEvents.length > 0;
    const events = useLive ? liveEvents : fallbackEvents;
    const upcomingCount = events.filter((ev) => !ev.past).length;
    const notice =
      isWeekend && (!useLive || upcomingCount < 3)
        ? "周末休市期间本周宏观事件不足，下周日历将于周一开盘前自动更新"
        : null;

    return {
      updatedAt: now.toISOString(),
      activeSession: sessions.find((s) => s.open && s.id !== "perp")?.name || "24×7 永续交易时段",
      usDst: isDst,
      usTz,
      sessions,
      events,
      notice,
      source: useLive ? "ForexFactory" : "本地模板"
    };
  }
}

export function getLinkedInstruments(instrumentId, marketEngine) {
  const ids = LINKED_ASSETS[instrumentId] || ["bitcoin", "xauusd", "spx", "ndq", "cl-f"];
  return ids
    .filter((id) => id !== instrumentId)
    .map((id) => marketEngine.resolveInstrument(id))
    .filter(Boolean)
    .slice(0, 6);
}
