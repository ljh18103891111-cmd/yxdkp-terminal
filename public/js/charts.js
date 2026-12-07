/**
 * TradingView-Grade Interactive Chart powered by TradingView Lightweight Charts™ v5.3.0
 * Features:
 * - Native 60fps drag panning, cursor-anchored wheel zoom, draggable Y-price & X-time axes
 * - Candles, volume and EMA 20/50, with optional Bollinger bands and RSI sub-pane
 * - Real-time last-candle ticking WITHOUT resetting zoom/scroll position
 * - Interactive drawing tools: Horizontal S/R lines, 2-point Trendlines, Measure Ruler
 * - Automatic alert price lines + Fullscreen expand + Dynamic theme switching
 */

import { loadChartDrawings, saveChartDrawings } from "./utils.js";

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

/**
 * Computes a drift-free visible logical range when refreshing sliding-window bars.
 * - If user is viewing the live right edge, preserves exact zoom span and right margin
 *   relative to the newest bar (preventing leftward drift and runaway empty right space).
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
  const span = Math.max(5, savedRange.to - savedRange.from);
  if (oldLen === 0) {
    const to = newLen - 1 + defaultRightOffset;
    return { from: to - span, to };
  }

  const rawRightGap = savedRange.to - (oldLen - 1);
  if (rawRightGap >= -1.5) {
    const rightGap = Math.min(Math.max(rawRightGap, 0), 16);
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

/**
 * Pure live tick processor for OHLC bars.
 * - Within the current bar window: updates high/low/close in place.
 * - Once `nowMs >= lastBar._t * 1000 + intervalMs`: rolls over and appends a
 *   new candle aligned to the interval grid (open = previous bar close).
 */
export function applyLivePriceTick(bars, price, intervalMs, nowMs = Date.now()) {
  const p = Number(price);
  if (!Array.isArray(bars) || bars.length === 0 || !Number.isFinite(p) || p <= 0) {
    return { bar: null, rolled: false, bars: bars || [] };
  }
  const stepMs = Number(intervalMs) > 0 ? Number(intervalMs) : 60_000;
  const stepSec = Math.max(1, Math.floor(stepMs / 1000));
  const last = bars[bars.length - 1];
  const lastSec = Number(last._t ?? Math.floor(Number(last.time) / 1000));
  const lastOpenMs = lastSec * 1000;

  if (Number.isFinite(nowMs) && nowMs >= lastOpenMs + stepMs) {
    const stepsAhead = Math.floor((nowMs - lastOpenMs) / stepMs);
    const nextSec = lastSec + stepsAhead * stepSec;
    const prevClose = Number(last.close);
    const open = Number.isFinite(prevClose) && prevClose > 0 ? prevClose : p;
    const nextBar = {
      _t: nextSec,
      time: nextSec * 1000,
      open,
      high: Math.max(open, p),
      low: Math.min(open, p),
      close: p,
      volume: 0
    };
    const nextBars = [...bars, nextBar];
    return {
      bar: { time: nextSec, open: nextBar.open, high: nextBar.high, low: nextBar.low, close: nextBar.close },
      rolled: true,
      bars: nextBars
    };
  }

  const updatedInternal = {
    ...last,
    _t: lastSec,
    high: Math.max(Number(last.high), p),
    low: Math.min(Number(last.low), p),
    close: p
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
    rolled: false,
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
    bg: s.getPropertyValue("--bg").trim() || "#0a0b0d",
    panel: s.getPropertyValue("--bg-panel").trim() || "#101216",
    border: s.getPropertyValue("--border").trim() || "#20242c",
    borderStrong: s.getPropertyValue("--border-strong").trim() || "#2b303a",
    text: s.getPropertyValue("--text-dim").trim() || "#a7adb8",
    accent: s.getPropertyValue("--amber").trim() || "#e0a83f",
    up: s.getPropertyValue("--up").trim() || "#35c08f",
    down: s.getPropertyValue("--down").trim() || "#e06464",
    gold: s.getPropertyValue("--cyan").trim() || "#d8b26a",
    grid: s.getPropertyValue("--grid-line").trim() || "rgba(255,255,255,0.035)",
    crosshair: s.getPropertyValue("--crosshair-line").trim() || "rgba(224,168,63,0.45)"
  };
}

// Convert a #rgb / #rrggbb token to rgba() so chart overlays inherit the palette.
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
  return c || `rgba(224, 168, 63, ${alpha})`;
}

export function createTradingViewChart(mountEl, hudEl, { onBarClose, includeBollingerAndRsi = true } = {}) {
  const LWC = window.LightweightCharts;
  const tc = getThemeColors();

  const chart = LWC.createChart(mountEl, {
    autoSize: true,
    layout: {
      background: { type: "solid", color: tc.bg },
      textColor: tc.text,
      fontFamily: '"SF Mono", "JetBrains Mono", Menlo, monospace',
      fontSize: 10.5,
      panes: {
        separatorColor: tc.borderStrong,
        separatorHoverColor: tc.accent,
        enableResize: true
      }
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
      minBarSpacing: 2,
      shiftVisibleRangeOnNewBar: true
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

  // EMA 20 & EMA 50
  const ema20 = chart.addSeries(LWC.LineSeries, { color: tc.accent, lineWidth: 1.1, priceLineVisible: false, lastValueVisible: false }, 0);
  const ema50 = chart.addSeries(LWC.LineSeries, { color: "#7f9cc9", lineWidth: 1.2, priceLineVisible: false, lastValueVisible: false }, 0);

  // Synchronized RSI(14) Sub-Pane (Pane 1)
  const rsiLine = includeBollingerAndRsi ? chart.addSeries(LWC.LineSeries, {
    color: tc.accent,
    lineWidth: 1.4,
    priceLineVisible: false,
    lastValueVisible: true
  }, 1) : null;
  if (rsiLine) {
    rsiLine.createPriceLine({ price: 70, color: withAlpha(tc.down, 0.35), lineWidth: 1, lineStyle: LWC.LineStyle.Dotted, axisLabelVisible: true, title: "70" });
    rsiLine.createPriceLine({ price: 30, color: withAlpha(tc.up, 0.35), lineWidth: 1, lineStyle: LWC.LineStyle.Dotted, axisLabelVisible: true, title: "30" });
    try {
      chart.panes()[1]?.setHeight(82);
    } catch {}
  }

  let state = {
    symbolKey: "",
    interval: "4h",
    intervalMs: intervalToMs("4h"),
    precision: 2,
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
    lastRolledNotifiedTime: 0
  };

  function formatTime(tSec) {
    const d = new Date(tSec * 1000);
    return d.toISOString().slice(0, 16).replace("T", " ");
  }

  function renderHud(bar, rsiVal, extra = "") {
    if (!hudEl || !bar) return;
    const p = state.precision;
    const chg = bar.open > 0 ? ((bar.close - bar.open) / bar.open) * 100 : 0;
    const cls = chg >= 0 ? "up" : "down";
    hudEl.innerHTML =
      `<span class="tone-amber">${formatTime(bar.time)}</span>` +
      ` · O:${bar.open.toFixed(p)} H:${bar.high.toFixed(p)} L:${bar.low.toFixed(p)} C:<strong>${bar.close.toFixed(p)}</strong>` +
      ` (<span class="${cls}">${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%</span>)` +
      (rsiVal != null ? ` · RSI:<strong class="tone-amber">${rsiVal.toFixed(1)}</strong>` : "") +
      (extra ? ` · <span class="tone-cyan">${extra}</span>` : "");
  }

  // Crosshair floating OHLCV legend
  chart.subscribeCrosshairMove((param) => {
    if (!param || !param.time) {
      state.crosshairActive = false;
      if (state.lastBar) renderHud(state.lastBar, null, toolHint());
      return;
    }
    state.crosshairActive = true;
    const cData = param.seriesData.get(candleSeries);
    const rData = rsiLine && state.showRsi ? param.seriesData.get(rsiLine) : null;
    if (cData) renderHud(cData, rData?.value ?? null, toolHint());
  });

  function toolHint() {
    if (state.tool === "hline") return "点击图表放置水平支撑/阻力线";
    if (state.tool === "trend") return state.pendingPoint ? "点击第二个点完成趋势线" : "趋势线：点击起点";
    if (state.tool === "measure") return state.pendingPoint ? "点击终点测算涨跌幅" : "测距尺：点击起点";
    return "拖拽平移 · 滚轮缩放 · 拖右轴拉伸";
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
    if (persist && state.symbolKey) {
      saveChartDrawings(state.symbolKey, state.drawingRecords);
    }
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
    if (persist && state.symbolKey) {
      saveChartDrawings(state.symbolKey, state.drawingRecords);
    }
  }

  // Interactive Drawing Click Handler
  chart.subscribeClick((param) => {
    if (!param || !param.point || state.tool === "cursor") return;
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
        renderHud(state.lastBar, null, `起点 ${price.toFixed(state.precision)} → 点击终点`);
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
        renderHud(state.lastBar, null, `测距起点 ${price.toFixed(state.precision)} → 点击终点`);
      } else {
        const p1 = state.pendingPoint;
        state.pendingPoint = null;
        const diff = price - p1.value;
        const pct = p1.value ? (diff / p1.value) * 100 : 0;
        const idx1 = state.bars.findIndex((b) => b._t === p1.time);
        const idx2 = state.bars.findIndex((b) => b._t === param.time);
        const barDiff = idx1 >= 0 && idx2 >= 0 ? Math.abs(idx2 - idx1) : "--";
        renderHud(state.lastBar, null, `测距: ${diff >= 0 ? "+" : ""}${diff.toFixed(state.precision)} (${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%) · ${barDiff} 根K线`);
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
    if (persistClear && state.symbolKey) {
      saveChartDrawings(state.symbolKey, state.drawingRecords);
    }
  }

  function restoreSavedDrawings(symbolKey) {
    if (!symbolKey) return;
    const saved = loadChartDrawings(symbolKey);
    for (const price of saved.hlines) {
      addHorizontalLine(price, false);
    }
    for (const pts of saved.trends) {
      addTrendLine(pts, false);
    }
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
      try {
        chart.panes()[1]?.setHeight(state.showRsi ? 82 : 0);
      } catch {}
    }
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
    const e20 = emaSeries(state.bars, 20);
    if (e20.length) ema20.update(e20[e20.length - 1]);
    const e50 = emaSeries(state.bars, 50);
    if (e50.length) ema50.update(e50[e50.length - 1]);
    if (rsiLine) {
      const r14 = rsiSeries(state.bars, 14);
      if (r14.length) rsiLine.update(r14.at(-1));
    }
  }

  function normalizeBars(bars) {
    const map = new Map();
    for (const b of bars || []) {
      const t = Math.floor(Number(b.time) / 1000);
      if (Number.isFinite(t) && t > 0) map.set(t, { ...b, _t: t });
    }
    return Array.from(map.values()).sort((a, b) => a._t - b._t);
  }

  function applyAlertLines(alerts, colors) {
    for (const pl of state.alertPriceLines) {
      try { candleSeries.removePriceLine(pl); } catch {}
    }
    state.alertPriceLines = [];
    for (const a of alerts || []) {
      if ((a.op === ">" || a.op === ">=" || a.op === "<" || a.op === "<=") && Number.isFinite(a.threshold)) {
        state.alertPriceLines.push(
          candleSeries.createPriceLine({
            price: a.threshold,
            color: colors.accent,
            lineWidth: 1,
            lineStyle: LWC.LineStyle.LargeDashed,
            axisLabelVisible: true,
            title: `预警 ${a.op}`
          })
        );
      }
    }
  }

  function setDataInternal({ symbolKey, interval = "4h", bars, precision = 2, alerts = [], preserveRange = false }) {
    const sameSymbol = symbolKey && symbolKey === state.symbolKey;
    const oldBars = sameSymbol ? state.bars : [];
    const savedRange = preserveRange && sameSymbol ? chart.timeScale().getVisibleLogicalRange() : null;
    state.symbolKey = symbolKey || "";
    state.interval = interval || "4h";
    state.intervalMs = intervalToMs(state.interval);
    state.precision = Math.min(6, Math.max(0, precision));
    if (!sameSymbol) state.lastRolledNotifiedTime = 0;

    const clean = normalizeBars(bars);
    state.bars = clean;

    const minMove = Number((1 / Math.pow(10, state.precision)).toFixed(state.precision));
    candleSeries.applyOptions({
      priceFormat: { type: "price", precision: state.precision, minMove }
    });

    const colors = getThemeColors();
    const candleData = clean.map((b) => ({
      time: b._t, open: b.open, high: b.high, low: b.low, close: b.close
    }));
    const volData = clean.map((b) => ({
      time: b._t,
      value: b.volume || 0,
      color: b.close >= b.open ? withAlpha(colors.up, 0.3) : withAlpha(colors.down, 0.32)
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
        chart.timeScale().setVisibleLogicalRange(nextRange);
      }
    }
    if (state.lastBar && !state.crosshairActive) renderHud(state.lastBar, null, toolHint());
  }

  return {
    setData(opts) {
      setDataInternal(opts);
    },

    /**
     * Silent background bar synchronization (e.g. right after a candle rollover).
     * - Refuses stale server snapshots older than the locally rolled candle so the
     *   chart never flickers backward and re-triggers rollover loops.
     * - Uses incremental series.update() when only the newest bar changed; otherwise
     *   uses drift-free anchored setData() to keep zoom ratio and right edge locked.
     */
    syncBars({ symbolKey, interval = "4h", bars, precision = 2, alerts = [] }) {
      if (!symbolKey || symbolKey !== state.symbolKey || !state.bars.length) {
        setDataInternal({ symbolKey, interval, bars, precision, alerts, preserveRange: true });
        return { applied: true, stale: false };
      }

      const incoming = normalizeBars(bars);
      if (!incoming.length) return { applied: false, stale: true };

      const curLast = state.bars[state.bars.length - 1];
      const incLast = incoming[incoming.length - 1];

      // Never overwrite a newer locally-rolled candle with a stale cached server snapshot!
      if (incLast._t < curLast._t) {
        return { applied: false, stale: true };
      }

      // Preserve live intraday extremes on the active newest bar so price doesn't snap backward
      if (incLast._t === curLast._t) {
        incLast.high = Math.max(incLast.high, curLast.high);
        incLast.low = Math.min(incLast.low, curLast.low);
        if (Number.isFinite(curLast.close) && curLast.close > 0) {
          incLast.close = curLast.close;
        }
      }

      // Fast path: if only the last bar's fields changed (same bar timestamps & unchanged previous bar),
      // update incrementally without touching full series data or timeScale at all.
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
          color: incLast.close >= incLast.open ? withAlpha(colors.up, 0.3) : withAlpha(colors.down, 0.32)
        });
        updateLastIndicatorPoints();
        if (!state.crosshairActive) renderHud(state.lastBar, null, toolHint());
        return { applied: true, stale: false, incremental: true };
      }

      // Previous candle closed with official OHLCV revision or multiple bars caught up:
      // refresh full series using drift-free range anchoring.
      setDataInternal({ symbolKey, interval, bars: incoming, precision, alerts, preserveRange: true });
      return { applied: true, stale: false, incremental: false };
    },

    // Smooth real-time last-candle update with automatic interval rollover (NEVER resets pan/zoom!)
    updateLivePrice(price, nowMs = Date.now()) {
      const p = Number(price);
      if (!state.bars.length || !Number.isFinite(p) || p <= 0) return false;
      const curLast = state.bars[state.bars.length - 1];
      const willRoll = Number.isFinite(nowMs) && nowMs >= curLast._t * 1000 + state.intervalMs;
      if (!willRoll && p === curLast.close) return false;

      const res = applyLivePriceTick(state.bars, p, state.intervalMs, nowMs);
      if (!res.bar) return false;
      state.bars = res.bars;
      state.lastBar = res.bar;
      candleSeries.update(res.bar);

      const c = getThemeColors();
      const latestInternal = state.bars[state.bars.length - 1];
      volumeSeries.update({
        time: res.bar.time,
        value: res.rolled ? 0 : (latestInternal?.volume || 0),
        color: res.bar.close >= res.bar.open ? withAlpha(c.up, 0.3) : withAlpha(c.down, 0.32)
      });
      updateLastIndicatorPoints();
      if (!state.crosshairActive) renderHud(state.lastBar, null, toolHint());

      if (res.rolled && res.bar.time !== state.lastRolledNotifiedTime) {
        state.lastRolledNotifiedTime = res.bar.time;
        if (typeof onBarClose === "function") {
          onBarClose({ symbolKey: state.symbolKey, interval: state.interval, bar: res.bar });
        }
      }
      return res.rolled;
    },

    setOverlays(opts) {
      Object.assign(state, opts);
      applyVisibility();
    },

    setTool(tool) {
      state.pendingPoint = null;
      if (tool === "fit") {
        chart.timeScale().fitContent();
        return;
      }
      if (tool === "clear") {
        clearDrawings(true);
        renderHud(state.lastBar, null, "已清空画线");
        return;
      }
      state.tool = tool;
      renderHud(state.lastBar, null, toolHint());
    },

    applyTheme() {
      const c = getThemeColors();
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
            color: b.close >= b.open ? withAlpha(c.up, 0.3) : withAlpha(c.down, 0.32)
          }))
        );
      }
    },

    resize() {
      const r = mountEl.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) chart.resize(r.width, r.height);
    }
  };
}

export function drawOiSparkline(canvas, series) {
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(180, Math.round(rect.width || 240));
  const h = Math.max(46, Math.round(rect.height || 56));
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);

  const style = getComputedStyle(document.documentElement);
  ctx.fillStyle = style.getPropertyValue("--bg").trim() || "#040304";
  ctx.fillRect(0, 0, w, h);

  if (!series || series.length < 2) {
    ctx.fillStyle = style.getPropertyValue("--muted").trim() || "#7b6068";
    ctx.font = "10px monospace";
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
    ? (style.getPropertyValue("--up").trim() || "#00dc82")
    : (style.getPropertyValue("--down").trim() || "#ff384c");

  ctx.beginPath();
  vals.forEach((v, i) => {
    const x = pad + (i / (vals.length - 1)) * (w - pad * 2);
    const y = pad + ((maxV - v) / span) * (h - pad * 2);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.lineTo(w - pad, h - pad);
  ctx.lineTo(pad, h - pad);
  ctx.closePath();
  ctx.fillStyle = isUp ? "rgba(0, 220, 130, 0.14)" : "rgba(255, 56, 76, 0.16)";
  ctx.fill();

  const chgPct = vals[0] > 0 ? ((vals[vals.length - 1] - vals[0]) / vals[0]) * 100 : 0;
  ctx.fillStyle = color;
  ctx.font = "bold 9.5px monospace";
  ctx.fillText(`24H ${chgPct >= 0 ? "+" : ""}${chgPct.toFixed(2)}%`, 6, 13);
}

export function drawPulseCanvas(canvas, quotes) {
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(280, Math.round(rect.width || 600));
  const h = Math.max(110, Math.round(rect.height || 135));
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);

  const style = getComputedStyle(document.documentElement);
  ctx.fillStyle = style.getPropertyValue("--bg").trim() || "#040304";
  ctx.fillRect(0, 0, w, h);

  const sorted = [...(quotes || [])]
    .filter((q) => Number.isFinite(q.changePercent))
    .sort((a, b) => b.changePercent - a.changePercent);
  if (!sorted.length) return;

  const midY = h / 2;
  const maxAbs = Math.max(3, ...sorted.map((q) => Math.abs(q.changePercent)));
  const barW = Math.max(3, (w - 16) / sorted.length - 1.5);

  ctx.strokeStyle = style.getPropertyValue("--border-strong").trim() || "#491e28";
  ctx.beginPath();
  ctx.moveTo(8, midY);
  ctx.lineTo(w - 8, midY);
  ctx.stroke();

  const up = style.getPropertyValue("--up").trim() || "#00dc82";
  const down = style.getPropertyValue("--down").trim() || "#ff384c";

  sorted.forEach((q, i) => {
    const x = 8 + i * ((w - 16) / sorted.length);
    const bh = (Math.abs(q.changePercent) / maxAbs) * (h / 2 - 10);
    ctx.fillStyle = q.changePercent >= 0 ? up : down;
    if (q.changePercent >= 0) ctx.fillRect(x, midY - bh, barW, bh);
    else ctx.fillRect(x, midY, barW, bh);
  });
}
