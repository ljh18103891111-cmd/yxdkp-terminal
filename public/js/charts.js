/**
 * TradingView-Grade Interactive Chart powered by TradingView Lightweight Charts™ v5.3.0
 *
 * Upgrades (B2, B5, B7.1):
 * - Unified high-precision price formatting (supports tiny prices like 0.00000011 / 0.00000012).
 * - Live cumulative bar volume updates even when price is unchanged.
 * - FX daily-only mode: disables intraday rolling & marks daily reference cadence cleanly.
 * - Unified display timezone (local / UTC) across time axis & floating HUD while preserving raw daily dates.
 * - Independent alert price line updates (skips +% / -% rules) without full chart reload.
 * - C6 drawings persistence callbacks with per-symbol:interval keying & safe clean disposal.
 * - Multi-chart manager (1 / 2 / 4 panes) with optional symbol, time-range, and crosshair sync.
 */

import { loadChartDrawings, saveChartDrawings } from "./utils.js";
import { doesKlineMatchTarget } from "./api.js";
import { chartPriceFormat, fmtPrice, formatTimestamp } from "./format.js";

const INTERVAL_MS_MAP = Object.freeze({
  "1m": 60_000,
  "3m": 3 * 60_000,
  "5m": 5 * 60_000,
  "15m": 15 * 60_000,
  "30m": 30 * 60_000,
  "1h": 60 * 60_000,
  "2h": 2 * 60 * 60_000,
  "4h": 4 * 60 * 60_000,
  "6h": 6 * 60 * 60_000,
  "12h": 12 * 60 * 60_000,
  "1d": 24 * 60 * 60_000,
  "1w": 7 * 24 * 60 * 60_000
});

export function intervalToMs(interval) {
  return INTERVAL_MS_MAP[String(interval || "1d").toLowerCase()] || 24 * 60 * 60_000;
}

export function isDailyOrHigherInterval(interval) {
  const iv = String(interval || "").toLowerCase();
  return iv === "1d" || iv === "1w";
}

/**
 * Determines whether a history/quote pair is daily-only (e.g. FX fallback).
 */
export function resolveSupportedIntervals(historyOrQuote) {
  const explicit = historyOrQuote?.supportedIntervals || historyOrQuote?.quote?.supportedIntervals;
  if (Array.isArray(explicit) && explicit.length > 0) {
    return explicit.map((s) => String(s).toLowerCase());
  }
  const sourceKind = historyOrQuote?.quote?.sourceKind || historyOrQuote?.sourceKind;
  const contractType = historyOrQuote?.quote?.contractType || historyOrQuote?.contractType;
  if (sourceKind === "fx-fallback" || sourceKind === "fx-free" || contractType === "FX_FALLBACK") return ["1d"];
  return ["1m", "5m", "15m", "1h", "4h", "1d", "1w"];
}

/**
 * Computes a drift-free visible logical range when refreshing sliding-window bars.
 * - If user is viewing the live right edge, preserves exact zoom span and right margin.
 * - If user panned back into history, anchors by bar timestamp so historical candles stay still.
 */
export function computePreservedLogicalRange({ savedRange, oldBars, newBars, defaultRightOffset = 6 }) {
  const newLen = Array.isArray(newBars) ? newBars.length : 0;
  if (newLen === 0) return null;
  if (!savedRange || !Number.isFinite(savedRange.from) || !Number.isFinite(savedRange.to)) {
    const from = Math.max(0, newLen - 110);
    return { from, to: newLen - 1 + defaultRightOffset };
  }

  const oldLen = Array.isArray(oldBars) ? oldBars.length : 0;
  const span = Math.max(1, savedRange.to - savedRange.from);
  if (oldLen === 0) {
    const to = newLen - 1 + defaultRightOffset;
    return { from: to - span, to };
  }

  const rawRightGap = savedRange.to - (oldLen - 1);
  if (rawRightGap >= -1.5) {
    const rightGap = rawRightGap;
    const to = newLen - 1 + rightGap;
    return { from: to - span, to };
  }

  const anchorOldIdx = Math.min(oldLen - 1, Math.max(0, Math.round(savedRange.to)));
  const anchorTime = oldBars[anchorOldIdx]?._t;
  if (Number.isFinite(anchorTime)) {
    const anchorNewIdx = newBars.findIndex((b) => b._t >= anchorTime);
    if (anchorNewIdx >= 0) {
      const shift = anchorNewIdx - anchorOldIdx;
      return { from: savedRange.from + shift, to: savedRange.to + shift };
    }
  }
  return { from: savedRange.from, to: savedRange.to };
}

// A logical unit is one candle. Millisecond ranges cannot be shared between
// a minute and a daily pane: their intersection may contain only one candle.
export function describeViewport(range, bars, interval) {
  if (!range || !bars.length || !Number.isFinite(range.from) || !Number.isFinite(range.to) || range.to <= range.from) return null;
  const last = bars.length - 1;
  const anchor = Math.min(last, Math.max(0, Math.round(range.to)));
  return {
    interval, span: range.to - range.from, rightGap: range.to - last,
    anchorTime: bars[anchor]._t, offset: range.to - anchor
  };
}

export function linkedLogicalRange(view, bars, interval) {
  if (!view || !bars.length || !Number.isFinite(view.span) || view.span <= 0 || !Number.isFinite(view.rightGap)) return null;
  const span = Math.max(6, view.span);
  const last = bars.length - 1;
  let to = last + view.rightGap;
  if (view.interval === interval && view.rightGap < -0.5) {
    const anchor = bars.findIndex((b) => b._t === view.anchorTime);
    if (anchor >= 0) to = anchor + view.offset;
  }
  // Keep a useful overlap even when the destination has shorter history.
  const overlap = Math.min(last, Math.ceil(span * 0.5));
  to = Math.max(overlap, Math.min(last + span - overlap, to));
  return { from: to - span, to };
}

function validOhlc({open, high, low, close}) {
  return [open, high, low, close].every((n) => Number.isFinite(n) && n > 0) &&
    low <= Math.min(open, close) && high >= Math.max(open, close);
}

/**
 * Pure live tick / C2 kline processor for OHLCV bars.
 * - Supports either scalar `price` OR a structured C2 kline tick `{ price, close, open, high, low, volume, barVolume, time, isClosed }`.
 * - Updates volume even when price is identical (e.g. 100 -> 150 -> 180 at unchanged price).
 * - Never rolls intraday candles when `allowRoll === false` (e.g. FX daily-only fallback).
 * - Never appends duplicate candles for the same bar open timestamp.
 */
export function applyLivePriceTick(bars, priceOrTick, intervalMs, nowMs = Date.now(), { allowRoll = true } = {}) {
  if (!Array.isArray(bars) || bars.length === 0) {
    return { bar: null, volume: 0, rolled: false, changed: false, bars: bars || [] };
  }

  const isObj = priceOrTick && typeof priceOrTick === "object";
  const rawPrice = isObj ? (priceOrTick.close ?? priceOrTick.price) : priceOrTick;
  const p = Number(rawPrice);
  if (!Number.isFinite(p) || p <= 0) {
    return { bar: null, volume: 0, rolled: false, changed: false, bars };
  }

  const rawVolume = isObj ? priceOrTick.barVolume ?? priceOrTick.volume : null;
  const explicitVol = rawVolume == null ? null : Number(rawVolume);
  const hasValidVol = Number.isFinite(explicitVol) && explicitVol >= 0;

  const stepMs = Number(intervalMs) > 0 ? Number(intervalMs) : 60_000;
  const stepSec = Math.max(1, Math.floor(stepMs / 1000));
  const last = bars[bars.length - 1];
  const lastSec = Number(last._t ?? Math.floor(Number(last.time) / 1000));
  const lastOpenMs = lastSec * 1000;

  // Structured C2 kline carrying explicit open timestamp
  if (isObj && Number.isFinite(Number(priceOrTick.time)) && Number(priceOrTick.time) > 0) {
    const rawT = Number(priceOrTick.time);
    const kSec = rawT >= 1e12 ? Math.floor(rawT / 1000) : Math.floor(rawT);
    const same = kSec === lastSec;
    const eventTime = Number(priceOrTick.eventTimeMs);
    const reject = { bar: null, volume: last.volume || 0, rolled: false, changed: false, bars };
    if (kSec < lastSec || (kSec - lastSec) % stepSec !== 0) return reject;
    if (same && ((last.isClosed && !priceOrTick.isClosed) ||
        (Number.isFinite(eventTime) && eventTime < last.eventTimeMs) ||
        (hasValidVol && explicitVol < last.volume && !priceOrTick.isClosed))) return reject;
    const o = Number(priceOrTick.open ?? (same ? last.open : p));
    const h = Number(priceOrTick.high ?? Math.max(o, p, same ? last.high : p));
    const l = Number(priceOrTick.low ?? Math.min(o, p, same ? last.low : p));
    if (!validOhlc({ open: o, high: h, low: l, close: p })) return reject;
    const v = hasValidVol ? explicitVol : (same ? (last.volume || 0) : 0);
    const eventTimeMs = Number.isFinite(eventTime) ? eventTime : (same ? last.eventTimeMs : undefined);

    if (kSec > lastSec) {
      if (!allowRoll) {
        return { bar: null, volume: last.volume || 0, rolled: false, changed: false, bars };
      }
      const nextBar = { _t: kSec, time: kSec * 1000, eventTimeMs, open: o, high: h, low: l, close: p, volume: v, isClosed: Boolean(priceOrTick.isClosed) };
      const nextBars = [...bars, nextBar];
      return {
        bar: { time: kSec, open: nextBar.open, high: nextBar.high, low: nextBar.low, close: nextBar.close },
        volume: v,
        rolled: true,
        changed: true,
        isClosed: Boolean(priceOrTick.isClosed),
        bars: nextBars
      };
    }

    const updatedInternal = {
      ...last,
      _t: lastSec,
      open: o,
      eventTimeMs,
      high: h,
      low: l,
      close: p,
      volume: v,
      isClosed: Boolean(priceOrTick.isClosed)
    };
    const changed =
      updatedInternal.eventTimeMs !== last.eventTimeMs ||
      updatedInternal.open !== last.open ||
      updatedInternal.high !== last.high ||
      updatedInternal.low !== last.low ||
      updatedInternal.close !== last.close ||
      updatedInternal.volume !== (last.volume || 0) ||
      Boolean(updatedInternal.isClosed) !== Boolean(last.isClosed);

    if (!changed) {
      return { bar: null, volume: last.volume || 0, rolled: false, changed: false, bars };
    }
    const nextBars = bars.slice();
    nextBars[nextBars.length - 1] = updatedInternal;
    return {
      bar: {
        time: lastSec,
        open: updatedInternal.open,
        high: updatedInternal.high,
        low: updatedInternal.low,
        close: updatedInternal.close
      },
      volume: v,
      rolled: false,
      changed: true,
      isClosed: Boolean(priceOrTick.isClosed),
      bars: nextBars
    };
  }

  if (last.isClosed && nowMs < lastOpenMs + stepMs) {
    return { bar: null, volume: last.volume || 0, rolled: false, changed: false, bars };
  }
  // Time-based candle rollover (disabled when allowRoll === false, e.g. FX daily-only)
  if (allowRoll && Number.isFinite(nowMs) && nowMs >= lastOpenMs + stepMs) {
    const stepsAhead = Math.floor((nowMs - lastOpenMs) / stepMs);
    // A quote after a gap cannot establish the intervening OHLC. Wait for the actual bar.
    if (stepsAhead > 1) return { bar: null, volume: 0, rolled: false, changed: false, bars };
    const nextSec = lastSec + stepsAhead * stepSec;
    const prevClose = Number(last.close);
    const open = Number.isFinite(prevClose) && prevClose > 0 ? prevClose : p;
    const vol = hasValidVol ? explicitVol : 0;
    const nextBar = {
      _t: nextSec,
      time: nextSec * 1000,
      open,
      high: Math.max(open, p),
      low: Math.min(open, p),
      close: p,
      volume: vol
    };
    const nextBars = [...bars, nextBar];
    return {
      bar: { time: nextSec, open: nextBar.open, high: nextBar.high, low: nextBar.low, close: nextBar.close },
      volume: vol,
      rolled: true,
      changed: true,
      bars: nextBars
    };
  }

  const nextVol = hasValidVol ? explicitVol : (last.volume || 0);
  const nextHigh = Math.max(Number(last.high), p);
  const nextLow = Math.min(Number(last.low), p);
  const changed = p !== last.close || nextHigh !== last.high || nextLow !== last.low || nextVol !== (last.volume || 0);
  if (!changed) {
    return { bar: null, volume: nextVol, rolled: false, changed: false, bars };
  }

  const updatedInternal = {
    ...last,
    _t: lastSec,
    high: nextHigh,
    low: nextLow,
    close: p,
    volume: nextVol
  };
  const nextBars = bars.slice();
  nextBars[nextBars.length - 1] = updatedInternal;
  return {
    bar: {
      time: lastSec,
      open: updatedInternal.open,
      high: updatedInternal.high,
      low: updatedInternal.low,
      close: updatedInternal.close
    },
    volume: nextVol,
    rolled: false,
    changed: true,
    bars: nextBars
  };
}

function emaSeries(bars, period) {
  if (!bars.length) return [];
  const k = 2 / (period + 1);
  let prev = bars[0].close;
  const out = [];
  for (let i = 0; i < bars.length; i++) {
    prev = i === 0 ? bars[i].close : bars[i].close * k + prev * (1 - k);
    if (i + 1 >= period) out.push({ time: bars[i]._t, value: prev });
  }
  return out;
}

function bollSeries(bars, period = 20, mult = 2) {
  const upper = [], mid = [], lower = [];
  for (let i = period - 1; i < bars.length; i++) {
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += bars[j].close;
    const mean = sum / period;
    let v = 0;
    for (let j = i - period + 1; j <= i; j++) v += (bars[j].close - mean) ** 2;
    const sd = Math.sqrt(v / period);
    const t = bars[i]._t;
    upper.push({ time: t, value: mean + mult * sd });
    mid.push({ time: t, value: mean });
    lower.push({ time: t, value: mean - mult * sd });
  }
  return { upper, mid, lower };
}

function rsiSeries(bars, period = 14) {
  const out = [];
  if (bars.length <= period) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= period; i++) {
    const d = bars[i].close - bars[i - 1].close;
    if (d >= 0) g += d; else l -= d;
  }
  let ag = g / period, al = l / period;
  out.push({ time: bars[period]._t, value: al === 0 ? 100 : 100 - 100 / (1 + ag / al) });
  for (let i = period + 1; i < bars.length; i++) {
    const d = bars[i].close - bars[i - 1].close;
    ag = (ag * (period - 1) + (d > 0 ? d : 0)) / period;
    al = (al * (period - 1) + (d < 0 ? -d : 0)) / period;
    out.push({ time: bars[i]._t, value: al === 0 ? 100 : 100 - 100 / (1 + ag / al) });
  }
  return out;
}

function getThemeColors() {
  const s = getComputedStyle(document.documentElement);
  return {
    bg: s.getPropertyValue("--bg").trim() || "#080808",
    panel: s.getPropertyValue("--bg-panel").trim() || "#101010",
    border: s.getPropertyValue("--border").trim() || "#292927",
    borderStrong: s.getPropertyValue("--border-strong").trim() || "#41413b",
    text: s.getPropertyValue("--text-dim").trim() || "#c0c0b8",
    accent: s.getPropertyValue("--amber").trim() || "#ffda24",
    accentText: s.getPropertyValue("--accent-ink").trim() || "#141200",
    up: s.getPropertyValue("--up").trim() || "#35c08f",
    down: s.getPropertyValue("--down").trim() || "#e06464",
    gold: s.getPropertyValue("--cyan").trim() || "#E4C56A",
    grid: s.getPropertyValue("--grid-line").trim() || "rgba(255,255,255,0.04)",
    crosshair: s.getPropertyValue("--crosshair-line").trim() || "rgba(255,218,36,0.55)"
  };
}

function withAlpha(color, alpha) {
  const c = String(color || "").trim();
  if (c.startsWith("#")) {
    let hex = c.slice(1);
    if (hex.length === 3) hex = hex.split("").map((x) => x + x).join("");
    const n = parseInt(hex, 16);
    if (Number.isFinite(n) && hex.length === 6) {
      const r = (n >> 16) & 255;
      const g = (n >> 8) & 255;
      const b = n & 255;
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
  }
  if (c.startsWith("rgb")) return c;
  return c || `rgba(246, 201, 69, ${alpha})`;
}

export function filterDrawableAlerts(alerts) {
  return (alerts || []).filter((a) => {
    if (!a) return false;
    if (a.op === "+%" || a.op === "-%") return false;
    return (a.op === ">" || a.op === ">=" || a.op === "<" || a.op === "<=") && Number.isFinite(Number(a.threshold));
  });
}

export function createTradingViewChart(
  mountEl,
  hudEl,
  {
    onBarClose,
    includeBollingerAndRsi = true,
    tzMode = "local",
    onLoadDrawings = null,
    onSaveDrawings = null,
    onVisibleRangeChange = null,
    onCrosshairSync = null
  } = {}
) {
  const LWC = window.LightweightCharts;
  const tc = getThemeColors();
  let colors = tc;
  let destroyed = false;

  let state = {
    symbolKey: "",
    interval: "4h",
    intervalMs: intervalToMs("4h"),
    allowIntradayRoll: true,
    dailyReferenceOnly: false,
    tzMode: tzMode || "local",
    precision: 2,
    priceMeta: 2,
    bars: [],
    lastBar: null,
    showVol: true,
    showBoll: true,
    showMa: true,
    showRsi: true,
    tool: "cursor",
    pendingPoint: null,
    userPriceLines: [],
    userTrendSeries: [],
    drawingRecords: { hlines: [], trends: [] },
    alertPriceLines: [],
    crosshairActive: false,
    lastRolledNotifiedTime: 0,
    suppressRangeCallback: false,
    suppressCrosshair: false,
    lastStreamTime: 0
  };

  const makeTimeFormatter = () => (timeVal) => {
    const tSec = typeof timeVal === "number" ? timeVal : null;
    if (!Number.isFinite(tSec)) return "";
    const preserveDay = isDailyOrHigherInterval(state.interval);
    return formatTimestamp(tSec, {
      tzMode: state.tzMode,
      style: preserveDay ? "date" : "datetime",
      preserveRawDay: preserveDay
    });
  };

  const makeTickMarkFormatter = () => (timeVal) => {
    const tSec = typeof timeVal === "number" ? timeVal : null;
    if (!Number.isFinite(tSec)) return "";
    const preserveDay = isDailyOrHigherInterval(state.interval);
    return formatTimestamp(tSec, {
      tzMode: state.tzMode,
      style: preserveDay ? "date" : "mdhm",
      preserveRawDay: preserveDay
    });
  };

  const chart = LWC.createChart(mountEl, {
    autoSize: true,
    layout: {
      background: { type: "solid", color: tc.bg },
      textColor: tc.text,
      fontFamily: '"SF Mono", "JetBrains Mono", Menlo, monospace',
      fontSize: 10.5,
      // One text credit in Help covers every chart. Keep the plotting area clear.
      attributionLogo: false,
      panes: {
        separatorColor: tc.borderStrong,
        separatorHoverColor: tc.accent,
        enableResize: true
      }
    },
    localization: {
      timeFormatter: makeTimeFormatter(),
      priceFormatter: (p) => fmtPrice(p, state.priceMeta)
    },
    grid: {
      vertLines: { color: tc.grid },
      horzLines: { color: tc.grid }
    },
    crosshair: {
      mode: LWC.CrosshairMode.Normal,
      vertLine: { color: tc.crosshair, width: 1, style: LWC.LineStyle.Dashed, labelBackgroundColor: tc.accent },
      horzLine: { color: tc.crosshair, width: 1, style: LWC.LineStyle.Dashed, labelBackgroundColor: tc.accent }
    },
    rightPriceScale: {
      minimumWidth: onVisibleRangeChange ? 74 : 0,
      borderColor: tc.borderStrong,
      scaleMargins: { top: 0.08, bottom: 0.22 },
      autoScale: true
    },
    timeScale: {
      borderColor: tc.borderStrong,
      timeVisible: true,
      secondsVisible: false,
      rightOffset: 6,
      barSpacing: 7,
      minBarSpacing: onVisibleRangeChange ? 0.5 : 2,
      maxBarSpacing: 28,
      lockVisibleTimeRangeOnResize: true,
      shiftVisibleRangeOnNewBar: true,
      tickMarkFormatter: makeTickMarkFormatter()
    },
    handleScroll: {
      mouseWheel: true,
      pressedMouseMove: true,
      horzTouchDrag: true,
      vertTouchDrag: true
    },
    handleScale: {
      axisPressedMouseMove: { time: true, price: true },
      axisDoubleClickReset: { time: true, price: true },
      mouseWheel: true,
      pinch: true
    }
  });

  // Main Candlestick Series (Pane 0)
  const candleSeries = chart.addSeries(LWC.CandlestickSeries, {
    upColor: tc.up,
    downColor: tc.down,
    borderUpColor: tc.up,
    borderDownColor: tc.down,
    wickUpColor: tc.up,
    wickDownColor: tc.down
  }, 0);

  // Volume Histogram (bottom overlay on Pane 0)
  const volumeSeries = chart.addSeries(LWC.HistogramSeries, {
    priceFormat: { type: "volume" },
    priceScaleId: "vol"
  }, 0);
  chart.priceScale("vol").applyOptions({
    scaleMargins: { top: 0.80, bottom: 0.0 }
  });

  const bollinger = includeBollingerAndRsi ? {
    upper: chart.addSeries(LWC.LineSeries, { color: withAlpha(tc.gold, 0.35), lineWidth: 1, lineStyle: LWC.LineStyle.Dashed, priceLineVisible: false, lastValueVisible: false }, 0),
    mid: chart.addSeries(LWC.LineSeries, { color: withAlpha(tc.gold, 0.7), lineWidth: 1, priceLineVisible: false, lastValueVisible: false }, 0),
    lower: chart.addSeries(LWC.LineSeries, { color: withAlpha(tc.gold, 0.35), lineWidth: 1, lineStyle: LWC.LineStyle.Dashed, priceLineVisible: false, lastValueVisible: false }, 0)
  } : null;

  const ema20 = chart.addSeries(LWC.LineSeries, { color: tc.accent, lineWidth: 1.2, priceLineVisible: false, lastValueVisible: false }, 0);
  const ema50 = chart.addSeries(LWC.LineSeries, { color: "#6A9EE8", lineWidth: 1.2, priceLineVisible: false, lastValueVisible: false }, 0);

  const rsiLine = includeBollingerAndRsi ? chart.addSeries(LWC.LineSeries, {
    color: tc.accent,
    lineWidth: 1.4,
    priceLineVisible: false,
    lastValueVisible: true
  }, 1) : null;
  if (rsiLine) {
    rsiLine.createPriceLine({ price: 70, color: withAlpha(tc.down, 0.35), lineWidth: 1, lineStyle: LWC.LineStyle.Dotted, axisLabelVisible: true, title: "70" });
    rsiLine.createPriceLine({ price: 30, color: withAlpha(tc.up, 0.35), lineWidth: 1, lineStyle: LWC.LineStyle.Dotted, axisLabelVisible: true, title: "30" });
    try { chart.panes()[1]?.setHeight(82); } catch {}
  }

  function formatTimeForHud(tSec) {
    const preserveDay = isDailyOrHigherInterval(state.interval);
    return formatTimestamp(tSec, {
      tzMode: state.tzMode,
      style: preserveDay ? "date" : "datetime",
      preserveRawDay: preserveDay
    });
  }

  function findBarByTime(tSec) {
    if (state.bars.at(-1)?._t === tSec) return state.bars.at(-1);
    return state.bars.find((b) => b._t === tSec) || null;
  }

  const volumeFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
  let hudCache = null;
  function renderHud(bar, rsiVal, extra = "") {
    if (!hudEl || !bar) return;
    const chg = bar.open > 0 ? ((bar.close - bar.open) / bar.open) * 100 : 0;
    const cls = chg > 0 ? "up" : chg < 0 ? "down" : "neutral";
    const internal = findBarByTime(bar.time);
    // Crosshair events fire for every pixel, even within the same candle.
    if (internal && internal === hudCache?.bar && rsiVal === hudCache.rsiVal &&
        extra === hudCache.extra && state.tzMode === hudCache.tzMode) return;
    hudCache = { bar: internal, rsiVal, extra, tzMode: state.tzMode };
    const vol = internal?.volume;
    const volStr = !state.dailyReferenceOnly && vol !== null && vol !== undefined && Number.isFinite(Number(vol))
      ? ` · V:${volumeFormat.format(vol)}`
      : "";
    const fxNote = state.dailyReferenceOnly ? ' · <span class="tone-amber">日频参考汇率</span>' : "";
    hudEl.innerHTML =
      `<span class="tone-amber">${formatTimeForHud(bar.time)}</span>` +
      ` · O:${fmtPrice(bar.open, state.priceMeta)} H:${fmtPrice(bar.high, state.priceMeta)} L:${fmtPrice(bar.low, state.priceMeta)} C:<strong>${fmtPrice(bar.close, state.priceMeta)}</strong>` +
      ` (<span class="${cls}">${chg > 0 ? "+" : ""}${chg.toFixed(2)}%</span>)${volStr}` +
      (rsiVal != null ? ` · RSI:<strong class="tone-amber">${rsiVal.toFixed(1)}</strong>` : "") +
      fxNote +
      (extra ? ` · <span class="tone-cyan">${extra}</span>` : "");
  }

  function toolHint() {
    if (state.tool === "hline") return "点击图表放置水平支撑/阻力线";
    if (state.tool === "trend") return state.pendingPoint ? "点击第二个点完成趋势线" : "趋势线：点击起点";
    if (state.tool === "measure") return state.pendingPoint ? "点击终点测算涨跌幅" : "测距尺：点击起点";
    return "拖拽平移 · 滚轮缩放 · 拖右轴拉伸";
  }

  chart.subscribeCrosshairMove((param) => {
    if (destroyed) return;
    if (!param || !param.time) {
      state.crosshairActive = false;
      if (state.lastBar) renderHud(state.lastBar, null, toolHint());
      if (!state.suppressCrosshair) onCrosshairSync?.(null);
      return;
    }
    state.crosshairActive = true;
    const cData = param.seriesData.get(candleSeries);
    const rData = rsiLine && state.showRsi ? param.seriesData.get(rsiLine) : null;
    if (cData) renderHud(cData, rData?.value ?? null, toolHint());
    if (!state.suppressCrosshair) onCrosshairSync?.({ time: param.time, price: cData?.close ?? null });
  });

  function viewport() {
    if (destroyed || !state.bars.length) return null;
    return describeViewport(chart.timeScale().getVisibleLogicalRange(), state.bars, state.interval);
  }

  if (onVisibleRangeChange) chart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
    if (destroyed || state.suppressRangeCallback || !range) return;
    onVisibleRangeChange(describeViewport(range, state.bars, state.interval));
  });

  function persistDrawings() {
    if (!state.symbolKey) return;
    if (typeof onSaveDrawings === "function") {
      onSaveDrawings(state.symbolKey, {
        hlines: [...state.drawingRecords.hlines],
        trends: state.drawingRecords.trends.map((pts) => pts.map((p) => ({ ...p })))
      });
    } else {
      saveChartDrawings(state.symbolKey, state.drawingRecords);
    }
  }

  function addHorizontalLine(price, persist = true) {
    const line = candleSeries.createPriceLine({
      price,
      color: getThemeColors().accent,
      lineWidth: 1,
      lineStyle: LWC.LineStyle.Dashed,
      axisLabelVisible: true,
      title: "S/R"
    });
    state.userPriceLines.push(line);
    state.drawingRecords.hlines.push(price);
    if (persist) persistDrawings();
  }

  function addTrendLine(pts, persist = true) {
    const ts = chart.addSeries(LWC.LineSeries, {
      color: getThemeColors().accent,
      lineWidth: 1.8,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false
    }, 0);
    ts.setData(pts);
    state.userTrendSeries.push(ts);
    state.drawingRecords.trends.push(pts);
    if (persist) persistDrawings();
  }

  chart.subscribeClick((param) => {
    if (destroyed || !param || !param.point || state.tool === "cursor") return;
    const price = candleSeries.coordinateToPrice(param.point.y);
    if (price == null || !Number.isFinite(price)) return;

    if (state.tool === "hline") {
      addHorizontalLine(price, true);
      return;
    }

    if (!param.time) return;
    if (state.tool === "trend") {
      if (!state.pendingPoint) {
        state.pendingPoint = { time: param.time, value: price };
        renderHud(state.lastBar, null, `起点 ${fmtPrice(price, state.priceMeta)} → 点击终点`);
      } else {
        const p1 = state.pendingPoint;
        const p2 = { time: param.time, value: price };
        state.pendingPoint = null;
        if (p1.time === p2.time) return;
        const pts = p1.time < p2.time ? [p1, p2] : [p2, p1];
        addTrendLine(pts, true);
        renderHud(state.lastBar, null, "趋势线已绘制并保存");
      }
      return;
    }

    if (state.tool === "measure") {
      if (!state.pendingPoint) {
        state.pendingPoint = { time: param.time, value: price };
        renderHud(state.lastBar, null, `测距起点 ${fmtPrice(price, state.priceMeta)} → 点击终点`);
      } else {
        const p1 = state.pendingPoint;
        state.pendingPoint = null;
        const diff = price - p1.value;
        const pct = p1.value ? (diff / p1.value) * 100 : 0;
        const idx1 = state.bars.findIndex((b) => b._t === p1.time);
        const idx2 = state.bars.findIndex((b) => b._t === param.time);
        const barDiff = idx1 >= 0 && idx2 >= 0 ? Math.abs(idx2 - idx1) : "--";
        renderHud(state.lastBar, null, `测距: ${diff >= 0 ? "+" : ""}${fmtPrice(diff, state.priceMeta)} (${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%) · ${barDiff} 根K线`);
      }
    }
  });

  function clearDrawings(persistClear = false) {
    for (const pl of state.userPriceLines) {
      try { candleSeries.removePriceLine(pl); } catch {}
    }
    state.userPriceLines = [];
    for (const s of state.userTrendSeries) {
      try { chart.removeSeries(s); } catch {}
    }
    state.userTrendSeries = [];
    state.drawingRecords = { hlines: [], trends: [] };
    state.pendingPoint = null;
    if (persistClear) persistDrawings();
  }

  function restoreSavedDrawings(symbolKey) {
    if (!symbolKey) return;
    const saved = typeof onLoadDrawings === "function" ? onLoadDrawings(symbolKey) : loadChartDrawings(symbolKey);
    if (!saved) return;
    for (const price of saved.hlines || []) addHorizontalLine(price, false);
    for (const pts of saved.trends || []) addTrendLine(pts, false);
  }

  function applyVisibility() {
    volumeSeries.applyOptions({ visible: state.showVol });
    ema20.applyOptions({ visible: state.showMa });
    ema50.applyOptions({ visible: state.showMa });
    if (bollinger) {
      for (const line of Object.values(bollinger)) line.applyOptions({ visible: state.showBoll });
    }
    if (rsiLine) {
      rsiLine.applyOptions({ visible: state.showRsi });
      try { chart.panes()[1]?.setHeight(state.showRsi ? 82 : 0); } catch {}
    }
  }

  // The EMA through the previous candle stays fixed during live updates.
  const emaPrefixes = new Map();
  function updateLiveEma(period, series) {
    const bars = state.bars;
    if (bars.length < period) return;
    const k = 2 / (period + 1);
    const prior = bars.at(-2);
    let prefix = emaPrefixes.get(period);
    if (prefix?.bar !== prior) {
      let value = bars[0].close;
      for (let i = 1; i < bars.length - 1; i++) value = bars[i].close * k + value * (1 - k);
      prefix = { bar: prior, value };
      emaPrefixes.set(period, prefix);
    }
    const last = bars.at(-1);
    series.update({ time: last._t, value: last.close * k + prefix.value * (1 - k) });
  }

  function updateLastIndicatorPoints() {
    if (!state.bars.length) return;
    if (bollinger) {
      const bands = bollSeries(state.bars, 20, 2);
      if (bands.upper.length) {
        bollinger.upper.update(bands.upper.at(-1));
        bollinger.mid.update(bands.mid.at(-1));
        bollinger.lower.update(bands.lower.at(-1));
      }
    }
    updateLiveEma(20, ema20);
    updateLiveEma(50, ema50);
    if (rsiLine) {
      const r14 = rsiSeries(state.bars, 14);
      if (r14.length) rsiLine.update(r14.at(-1));
    }
  }

  function normalizeBars(bars) {
    const map = new Map();
    for (const b of bars || []) {
      const rawT = Number(b.time);
      const t = rawT >= 1e12 ? Math.floor(rawT / 1000) : Math.floor(rawT);
      if (Number.isFinite(t) && t > 0 && validOhlc(b)) map.set(t, { ...b, _t: t });
    }
    return Array.from(map.values()).sort((a, b) => a._t - b._t);
  }

  function applyAlertLines(alerts, colors = getThemeColors()) {
    for (const pl of state.alertPriceLines) {
      try { candleSeries.removePriceLine(pl); } catch {}
    }
    state.alertPriceLines = [];
    for (const a of filterDrawableAlerts(alerts)) {
      const isTriggered = a.status === "triggered" || a.triggered;
      state.alertPriceLines.push(
        candleSeries.createPriceLine({
          price: Number(a.threshold),
          color: isTriggered ? colors.down : colors.accent,
          lineWidth: 1,
          lineStyle: LWC.LineStyle.LargeDashed,
          axisLabelVisible: true,
          title: `${isTriggered ? "已触发" : "预警"} ${a.op}`
        })
      );
    }
  }

  function applyTimeScaleSettings() {
    const preserveDay = isDailyOrHigherInterval(state.interval);
    chart.applyOptions({
      localization: {
        timeFormatter: makeTimeFormatter(),
        priceFormatter: (p) => fmtPrice(p, state.priceMeta)
      },
      timeScale: {
        timeVisible: !preserveDay,
        secondsVisible: false,
        tickMarkFormatter: makeTickMarkFormatter()
      }
    });
  }

  function setDataInternal({
    symbolKey,
    interval = "4h",
    bars,
    precision = 2,
    priceMeta = null,
    alerts = [],
    preserveRange = false,
    allowIntradayRoll = true,
    dailyReferenceOnly = false
  }) {
    if (destroyed) return;
    const sameSymbol = symbolKey && symbolKey === state.symbolKey;
    const oldBars = sameSymbol ? state.bars : [];
    const savedRange = preserveRange && sameSymbol ? chart.timeScale().getVisibleLogicalRange() : null;
    state.symbolKey = symbolKey || "";
    state.interval = interval || "4h";
    state.intervalMs = intervalToMs(state.interval);
    state.allowIntradayRoll = Boolean(allowIntradayRoll);
    state.dailyReferenceOnly = Boolean(dailyReferenceOnly);

    const clean = normalizeBars(bars);
    state.bars = clean;
    emaPrefixes.clear();
    hudCache = null;
    const samplePrice = clean[clean.length - 1]?.close ?? null;
    state.priceMeta = priceMeta ?? precision;
    const pf = chartPriceFormat(samplePrice, state.priceMeta);
    state.precision = pf.precision;
    if (!sameSymbol) {
      state.lastRolledNotifiedTime = 0;
      state.lastStreamTime = 0;
      state.crosshairActive = false;
      chart.priceScale("right").setAutoScale(true);
    }

    candleSeries.applyOptions({ priceFormat: pf });
    applyTimeScaleSettings();

    const colors = getThemeColors();
    const candleData = clean.map((b) => ({
      time: b._t, open: b.open, high: b.high, low: b.low, close: b.close
    }));
    const volData = clean.map((b) => ({
      time: b._t,
      value: b.volume || 0,
      color: b.close >= b.open ? withAlpha(colors.up, 0.34) : withAlpha(colors.down, 0.34)
    }));

    candleSeries.setData(candleData);
    volumeSeries.setData(volData);

    if (bollinger) {
      const bands = bollSeries(clean, 20, 2);
      bollinger.upper.setData(bands.upper);
      bollinger.mid.setData(bands.mid);
      bollinger.lower.setData(bands.lower);
    }

    ema20.setData(emaSeries(clean, 20));
    ema50.setData(emaSeries(clean, 50));
    rsiLine?.setData(rsiSeries(clean, 14));

    applyAlertLines(alerts, colors);

    if (!sameSymbol) {
      clearDrawings(false);
      restoreSavedDrawings(state.symbolKey);
    }

    state.lastBar = candleData[candleData.length - 1] || null;
    applyVisibility();

    if (candleData.length > 0) {
      const nextRange = computePreservedLogicalRange({
        savedRange,
        oldBars,
        newBars: clean,
        defaultRightOffset: 6
      });
      if (nextRange) {
        state.suppressRangeCallback = true;
        try { chart.timeScale().setVisibleLogicalRange(nextRange); } finally { state.suppressRangeCallback = false; }
      }
    }
    if (state.lastBar && !state.crosshairActive) renderHud(state.lastBar, null, toolHint());
  }

  return {
    getState() {
      const lastInternal = state.bars.length ? state.bars[state.bars.length - 1] : null;
      return {
        symbolKey: state.symbolKey,
        interval: state.interval,
        precision: state.precision,
        barCount: state.bars.length,
        viewport: viewport(),
        lastBar: lastInternal ? {
          time: lastInternal.time,
          open: lastInternal.open,
          high: lastInternal.high,
          low: lastInternal.low,
          close: lastInternal.close,
          volume: lastInternal.volume,
          isClosed: Boolean(lastInternal.isClosed)
        } : null,
        drawingsCount: state.drawingRecords.hlines.length + state.drawingRecords.trends.length,
        alertLineCount: state.alertPriceLines.length
      };
    },

    setData(opts) {
      setDataInternal(opts);
    },

    updateAlertLines(alerts) {
      if (destroyed) return;
      applyAlertLines(alerts, getThemeColors());
    },

    setTimezone(nextTzMode) {
      if (destroyed) return;
      state.tzMode = nextTzMode === "utc" ? "utc" : "local";
      applyTimeScaleSettings();
      if (state.lastBar && !state.crosshairActive) renderHud(state.lastBar, null, toolHint());
    },

    syncBars({ symbolKey, interval = "4h", bars, precision = 2, priceMeta = null, alerts = [], allowIntradayRoll = true, dailyReferenceOnly = false }) {
      if (destroyed) return { applied: false, stale: true };
      if (!symbolKey || symbolKey !== state.symbolKey || interval !== state.interval) {
        return { applied: false, stale: true };
      }
      if (!state.bars.length) {
        setDataInternal({ symbolKey, interval, bars, precision, priceMeta, alerts, preserveRange: true, allowIntradayRoll, dailyReferenceOnly });
        return { applied: true, stale: false };
      }

      const incoming = normalizeBars(bars);
      if (!incoming.length) return { applied: false, stale: true };

      const curLast = state.bars[state.bars.length - 1];
      const incLast = incoming[incoming.length - 1];

      if (incLast._t < curLast._t) {
        return { applied: false, stale: true };
      }

      if (incLast._t === curLast._t) {
        if (!incLast.isClosed && (curLast.isClosed || (curLast.volume || 0) >= (incLast.volume || 0))) {
          incoming[incoming.length - 1] = curLast;
        }
      }

      const curPrev = state.bars.length >= 2 ? state.bars[state.bars.length - 2] : null;
      const incPrev = incoming.length >= 2 ? incoming[incoming.length - 2] : null;
      const prevUnchanged =
        !curPrev ||
        (incPrev &&
          incPrev._t === curPrev._t &&
          incPrev.open === curPrev.open &&
          incPrev.high === curPrev.high &&
          incPrev.low === curPrev.low &&
          incPrev.close === curPrev.close &&
          (incPrev.volume || 0) === (curPrev.volume || 0));

      if (incLast._t === curLast._t && prevUnchanged) {
        if (incoming.at(-1) === curLast) return { applied: false, stale: false, incremental: true };
        const nextBars = state.bars.slice();
        nextBars[nextBars.length - 1] = incLast;
        state.bars = nextBars;
        const barPoint = { time: incLast._t, open: incLast.open, high: incLast.high, low: incLast.low, close: incLast.close };
        state.lastBar = barPoint;
        candleSeries.update(barPoint);
        const colors = getThemeColors();
        volumeSeries.update({
          time: incLast._t,
          value: incLast.volume || 0,
          color: incLast.close >= incLast.open ? withAlpha(colors.up, 0.34) : withAlpha(colors.down, 0.34)
        });
        updateLastIndicatorPoints();
        if (!state.crosshairActive) renderHud(state.lastBar, null, toolHint());
        return { applied: true, stale: false, incremental: true };
      }

      setDataInternal({ symbolKey, interval, bars: incoming, precision, priceMeta, alerts, preserveRange: true, allowIntradayRoll, dailyReferenceOnly });
      return { applied: true, stale: false, incremental: false };
    },

    updateLivePrice(priceOrTick, nowMs = Date.now()) {
      if (destroyed || !state.bars.length || state.dailyReferenceOnly) return false;
      if (priceOrTick?.time != null) {
        if (!Number.isFinite(Number(priceOrTick.time)) || Number(priceOrTick.time) <= 0 ||
            !priceOrTick.interval || !doesKlineMatchTarget(priceOrTick, { quote: state.priceMeta, interval: state.interval })) return false;
      } else {
        // A 24h ticker is not an OHLC event. Never use it to roll a candle,
        // re-open a closed bar or overwrite a more recent exchange stream.
        const last = state.bars.at(-1);
        if (!priceOrTick?.quote || !doesKlineMatchTarget(priceOrTick.quote, { quote: state.priceMeta }) ||
            last.isClosed || nowMs < last._t * 1000 || nowMs >= last._t * 1000 + state.intervalMs ||
            (state.lastStreamTime && nowMs - state.lastStreamTime < 6000)) return false;
      }
      const res = applyLivePriceTick(state.bars, priceOrTick, state.intervalMs, nowMs, {
        allowRoll: state.allowIntradayRoll
      });
      if (!res.changed || !res.bar) return false;

      if (priceOrTick?.time != null) state.lastStreamTime = nowMs;
      const previous = state.bars.at(-1);
      state.bars = res.bars;
      if (!res.rolled && previous.open === res.bar.open && previous.high === res.bar.high &&
          previous.low === res.bar.low && previous.close === res.bar.close && previous.volume === res.volume &&
          Boolean(previous.isClosed) === Boolean(res.isClosed)) return false;
      state.lastBar = res.bar;
      candleSeries.update(res.bar);

      const c = colors;
      volumeSeries.update({
        time: res.bar.time,
        value: res.volume || 0,
        color: res.bar.close >= res.bar.open ? withAlpha(c.up, 0.34) : withAlpha(c.down, 0.34)
      });
      if (res.rolled || previous.close !== res.bar.close) updateLastIndicatorPoints();
      if (!state.crosshairActive) renderHud(state.lastBar, null, toolHint());

      if ((res.rolled || res.isClosed) && res.bar.time !== state.lastRolledNotifiedTime) {
        state.lastRolledNotifiedTime = res.bar.time;
        if (typeof onBarClose === "function") {
          onBarClose({ symbolKey: state.symbolKey, interval: state.interval, bar: res.bar });
        }
      }
      return res.rolled;
    },

    getViewport: viewport,

    setLinkedViewport(view) {
      if (destroyed) return;
      const range = linkedLogicalRange(view, state.bars, state.interval);
      if (!range) return;
      const current = chart.timeScale().getVisibleLogicalRange();
      if (current && Math.abs(current.from - range.from) < 0.01 && Math.abs(current.to - range.to) < 0.01) return;
      state.suppressRangeCallback = true;
      try { chart.timeScale().setVisibleLogicalRange(range); }
      finally { state.suppressRangeCallback = false; }
      return true;
    },

    resetView() {
      if (destroyed || !state.bars.length) return;
      chart.priceScale("right").setAutoScale(true);
      chart.timeScale().setVisibleLogicalRange(computePreservedLogicalRange({ newBars: state.bars }));
    },

    setCrosshairExternal(point) {
      if (destroyed) return;
      state.suppressCrosshair = true;
      try {
        const bar = point?.time && state.bars.findLast((b) => b._t <= point.time);
        const visible = bar && chart.timeScale().getVisibleRange();
        if (bar && visible && bar._t >= visible.from && bar._t <= visible.to &&
            (point.time - bar._t) * 1000 < state.intervalMs) {
          chart.setCrosshairPosition(bar.close, bar._t, candleSeries);
        } else {
          chart.clearCrosshairPosition();
        }
      } finally { state.suppressCrosshair = false; }
    },

    setOverlays(opts) {
      if (destroyed) return;
      Object.assign(state, opts);
      applyVisibility();
    },

    setTool(tool) {
      if (destroyed) return;
      state.pendingPoint = null;
      if (tool === "fit") {
        chart.timeScale().fitContent();
        return;
      }
      if (tool === "clear") {
        clearDrawings(true);
        renderHud(state.lastBar, null, "已清空当前标的画线");
        return;
      }
      state.tool = tool;
      renderHud(state.lastBar, null, toolHint());
    },

    applyTheme() {
      if (destroyed) return;
      const c = colors = getThemeColors();
      chart.applyOptions({
        layout: {
          background: { type: "solid", color: c.bg },
          textColor: c.text,
          panes: { separatorColor: c.borderStrong, separatorHoverColor: c.accent }
        },
        grid: {
          vertLines: { color: c.grid },
          horzLines: { color: c.grid }
        },
        crosshair: {
          vertLine: { color: c.crosshair, labelBackgroundColor: c.accent },
          horzLine: { color: c.crosshair, labelBackgroundColor: c.accent }
        },
        rightPriceScale: { borderColor: c.borderStrong },
        timeScale: { borderColor: c.borderStrong }
      });
      candleSeries.applyOptions({
        upColor: c.up, downColor: c.down,
        borderUpColor: c.up, borderDownColor: c.down,
        wickUpColor: c.up, wickDownColor: c.down
      });
      if (bollinger) {
        bollinger.upper.applyOptions({ color: withAlpha(c.gold, 0.35) });
        bollinger.mid.applyOptions({ color: withAlpha(c.gold, 0.7) });
        bollinger.lower.applyOptions({ color: withAlpha(c.gold, 0.35) });
      }
      ema20.applyOptions({ color: c.accent });
      rsiLine?.applyOptions({ color: c.accent });
      if (state.bars.length) {
        volumeSeries.setData(
          state.bars.map((b) => ({
            time: b._t,
            value: b.volume || 0,
            color: b.close >= b.open ? withAlpha(c.up, 0.34) : withAlpha(c.down, 0.34)
          }))
        );
      }
    },

    resize() {
      if (destroyed) return;
      if (chart.autoSizeActive()) return;
      const r = mountEl.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) chart.resize(r.width, r.height);
    },

    destroy() {
      if (destroyed) return;
      destroyed = true;
      try { chart.remove(); } catch {}
    }
  };
}

export function drawOiSparkline(canvas, series) {
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const w = canvas.clientWidth || Math.round(rect.width) || 240;
  const h = canvas.clientHeight || Math.round(rect.height) || 46;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);

  const style = getComputedStyle(document.documentElement);
  ctx.fillStyle = style.getPropertyValue("--bg").trim() || "#080808";
  ctx.fillRect(0, 0, w, h);

  if (!series || series.length < 2) {
    ctx.fillStyle = style.getPropertyValue("--muted").trim() || "#c0c0b8";
    ctx.font = "10.5px ui-monospace, Menlo, monospace";
    ctx.fillText("该合约暂无 24H OI 历史曲线", 8, h / 2 + 3);
    return;
  }

  const vals = series.map((x) => x.oiUsd || x.oi);
  const minV = Math.min(...vals);
  const maxV = Math.max(...vals);
  const span = maxV - minV || 1;
  const pad = 6;
  const isUp = vals[vals.length - 1] >= vals[0];
  const color = isUp
    ? (style.getPropertyValue("--up").trim() || "#35c08f")
    : (style.getPropertyValue("--down").trim() || "#e06464");

  ctx.beginPath();
  vals.forEach((v, i) => {
    const x = pad + (i / (vals.length - 1)) * (w - pad * 2);
    const y = pad + ((maxV - v) / span) * (h - pad * 2);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.6;
  ctx.stroke();

  ctx.lineTo(w - pad, h - pad);
  ctx.lineTo(pad, h - pad);
  ctx.closePath();
  ctx.fillStyle = withAlpha(color, 0.14);
  ctx.fill();

  const chgPct = vals[0] > 0 ? ((vals[vals.length - 1] - vals[0]) / vals[0]) * 100 : 0;
  ctx.fillStyle = color;
  ctx.font = "bold 9.5px ui-monospace, Menlo, monospace";
  ctx.fillText(`24H ${chgPct >= 0 ? "+" : ""}${chgPct.toFixed(2)}%`, 6, 13);
}

export function drawPulseCanvas(canvas, quotes) {
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(280, Math.round(rect.width || 600));
  const h = Math.max(110, Math.round(rect.height || 132));
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);

  const style = getComputedStyle(document.documentElement);
  ctx.fillStyle = style.getPropertyValue("--bg").trim() || "#080808";
  ctx.fillRect(0, 0, w, h);

  const sorted = [...(quotes || [])]
    .filter((q) => Number.isFinite(q.changePercent))
    .sort((a, b) => b.changePercent - a.changePercent);
  if (!sorted.length) return;

  const midY = h / 2;
  const maxAbs = Math.max(3, ...sorted.map((q) => Math.abs(q.changePercent)));
  const barW = Math.max(3, (w - 16) / sorted.length - 1.5);

  ctx.strokeStyle = style.getPropertyValue("--border-strong").trim() || "#41413b";
  ctx.beginPath();
  ctx.moveTo(8, midY);
  ctx.lineTo(w - 8, midY);
  ctx.stroke();

  const up = style.getPropertyValue("--up").trim() || "#35c08f";
  const down = style.getPropertyValue("--down").trim() || "#e06464";
  const neutral = style.getPropertyValue("--muted").trim() || "#c0c0b8";

  sorted.forEach((q, i) => {
    const x = 8 + i * ((w - 16) / sorted.length);
    const bh = Math.max(1, (Math.abs(q.changePercent) / maxAbs) * (h / 2 - 10));
    ctx.fillStyle = q.changePercent > 0 ? up : q.changePercent < 0 ? down : neutral;
    if (q.changePercent >= 0) ctx.fillRect(x, midY - bh, barW, bh);
    else ctx.fillRect(x, midY, barW, bh);
  });
}

/**
 * Signal history R-multiple / score timeline canvas (B7.6 / Issue #5).
 * Strictly excludes open/pending samples and renders an explicit empty state when closed sample count === 0.
 * Every plotted point retains traceable sample metadata (`signalKey`, `barTime`, `exitTime`, `rMultiple`, `cumulativeR`).
 */
export function drawSignalHistoryCanvas(canvas, history = [], closedSamples = 0, { tzMode = "local" } = {}) {
  if (!canvas) return { drawnCount: 0, points: [] };
  const dpr = (typeof window !== "undefined" ? window.devicePixelRatio : 1) || 1;
  const rect = typeof canvas.getBoundingClientRect === "function" ? canvas.getBoundingClientRect() : { width: 290, height: 92 };
  const w = Math.max(220, Math.round(rect.width || 290));
  const h = Math.max(84, Math.round(rect.height || 92));
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);

  const style = typeof getComputedStyle === "function" && typeof document !== "undefined"
    ? getComputedStyle(document.documentElement)
    : { getPropertyValue: () => "" };
  ctx.fillStyle = style.getPropertyValue("--bg").trim() || "#080808";
  ctx.fillRect(0, 0, w, h);

  // Strictly require closed samples with finite non-null rMultiple / r (NEVER coerce null -> 0!)
  const rawList = Array.isArray(history) ? history : [];
  const points = rawList
    .filter((p) => {
      if (!p || typeof p !== "object") return false;
      if (p.status === "open") return false;
      const rv = p.rMultiple !== undefined ? p.rMultiple : p.r;
      return rv !== null && rv !== undefined && rv !== "" && Number.isFinite(Number(rv));
    })
    .map((p, idx) => {
      const r = Number(p.rMultiple !== undefined ? p.rMultiple : p.r);
      const t = p.exitTime ?? p.barTime ?? p.time ?? null;
      return {
        index: p.index ?? idx + 1,
        signalKey: p.signalKey || p.key || (p.id && p.barTime ? `${p.id}:${p.barTime}` : `pt-${idx + 1}`),
        barTime: p.barTime ?? p.time ?? null,
        exitTime: p.exitTime ?? null,
        time: t,
        direction: p.direction || "",
        outcome: p.outcome || "",
        r,
        cumulativeR: p.cumulativeR !== undefined && p.cumulativeR !== null && Number.isFinite(Number(p.cumulativeR)) ? Number(p.cumulativeR) : null
      };
    });

  const effectiveClosed = Number.isFinite(Number(closedSamples)) && Number(closedSamples) > 0
    ? Number(closedSamples)
    : points.length;

  if (effectiveClosed <= 0 || points.length === 0) {
    ctx.fillStyle = style.getPropertyValue("--muted").trim() || "#c0c0b8";
    ctx.font = "11px -apple-system, PingFang SC, sans-serif";
    ctx.fillText("尚无已评估样本，暂不绘制收益曲线", 10, h / 2 + 4);
    canvas.title = "尚无已评估样本";
    if (canvas.dataset) canvas.dataset.pointCount = "0";
    return { drawnCount: 0, points: [] };
  }

  let runningCum = 0;
  const cumPts = points.map((p) => {
    runningCum = Number((runningCum + p.r).toFixed(2));
    const cum = p.cumulativeR !== null ? p.cumulativeR : runningCum;
    return { ...p, cum };
  });
  const finalCum = cumPts[cumPts.length - 1].cum;
  const vals = [0, ...cumPts.map((p) => p.cum)];
  const minV = Math.min(...vals);
  const maxV = Math.max(...vals);
  const span = maxV - minV || 1;
  const padL = 12;
  const padR = 12;
  const padT = 18;
  const padB = 18;
  const plotW = Math.max(40, w - padL - padR);
  const plotH = Math.max(24, h - padT - padB);

  const zeroY = padT + ((maxV - 0) / span) * plotH;
  ctx.strokeStyle = style.getPropertyValue("--border-strong").trim() || "#41413b";
  ctx.setLineDash([3, 3]);
  ctx.beginPath();
  ctx.moveTo(padL, zeroY);
  ctx.lineTo(w - padR, zeroY);
  ctx.stroke();
  ctx.setLineDash([]);

  const up = style.getPropertyValue("--up").trim() || "#35c08f";
  const down = style.getPropertyValue("--down").trim() || "#e06464";
  const muted = style.getPropertyValue("--muted").trim() || "#c0c0b8";
  const lineColor = finalCum >= 0 ? up : down;

  const xOf = (idx) => padL + (cumPts.length === 1 ? 0.5 : idx / (cumPts.length - 1)) * plotW;
  const yOf = (v) => padT + ((maxV - v) / span) * plotH;

  ctx.strokeStyle = lineColor;
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  if (cumPts.length === 1) {
    ctx.moveTo(padL, zeroY);
    ctx.lineTo(xOf(0), yOf(cumPts[0].cum));
  } else {
    cumPts.forEach((p, idx) => {
      const x = xOf(idx);
      const y = yOf(p.cum);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
  }
  ctx.stroke();

  cumPts.forEach((p, idx) => {
    const x = xOf(idx);
    const y = yOf(p.cum);
    ctx.fillStyle = p.r >= 0 ? up : down;
    ctx.beginPath();
    ctx.arc(x, y, 3, 0, Math.PI * 2);
    ctx.fill();
  });

  ctx.fillStyle = lineColor;
  ctx.font = "bold 10px ui-monospace, Menlo, monospace";
  ctx.fillText(`累计 ${finalCum >= 0 ? "+" : ""}${finalCum.toFixed(2)}R (${cumPts.length} 笔已结束)`, padL, 12);

  // Traceable time ticks at bottom edge
  const firstTime = cumPts[0]?.time;
  const lastTime = cumPts[cumPts.length - 1]?.time;
  ctx.fillStyle = muted;
  ctx.font = "9px ui-monospace, Menlo, monospace";
  if (firstTime) {
    ctx.fillText(formatTimestamp(firstTime, { tzMode, style: "mdhm" }), padL, h - 4);
  }
  if (lastTime && cumPts.length > 1) {
    const endLbl = formatTimestamp(lastTime, { tzMode, style: "mdhm" });
    ctx.fillText(endLbl, Math.max(padL + 64, w - padR - 66), h - 4);
  }

  canvas.title = cumPts
    .map((p) => `#${p.index} ${formatTimestamp(p.time, { tzMode, style: "datetime" })} [${p.signalKey}] ${p.r >= 0 ? "+" : ""}${p.r}R → 累计 ${p.cum >= 0 ? "+" : ""}${p.cum}R`)
    .join("\n");
  if (canvas.dataset) {
    canvas.dataset.pointCount = String(cumPts.length);
    canvas.dataset.cumulativeR = String(finalCum);
  }
  return { drawnCount: cumPts.length, points: cumPts, cumulativeR: finalCum };
}
