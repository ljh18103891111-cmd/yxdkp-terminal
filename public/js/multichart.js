/**
 * Multi-Chart Manager (B7.1 ③) — Single (1), Dual (2), and Quad (4) panes.
 * - Independent symbol & interval per pane.
 * - Optional sync toggles: symbol, timeRange, crosshair.
 * - Strictly destroys hidden Lightweight Charts instances when switching down (e.g. 4 -> 1)
 *   so zero instances, ResizeObservers, or listeners accumulate.
 */

import { createTradingViewChart, resolveSupportedIntervals } from "./charts.js";
import { doesKlineMatchTarget } from "./api.js";
import { createLatestController, isAbortError } from "./utils.js";
import { fmtPrice, fmtPct, valueTone, VALID_INTERVALS } from "./format.js";

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function createMultiChartManager({
  containerEl,
  fetchHistory,
  getAlertsForQuote,
  getQuoteBySymbol,
  getTzMode,
  getOverlays,
  onLoadDrawings,
  onSaveDrawings,
  onActivePaneChange,
  onPaneConfigChange,
  onSubscriptionsChange,
  onBarClose,
  createChart = createTradingViewChart
}) {
  let mode = 1; // 1 | 2 | 4
  let activeIndex = 0;
  let sync = { symbol: false, timeRange: false, crosshair: false };
  let paneConfigs = [
    { symbol: "bitcoin", interval: "4h" },
    { symbol: "ethereum", interval: "1h" },
    { symbol: "xauusd", interval: "4h" },
    { symbol: "nvda", interval: "1d" }
  ];

  // Active panes: index -> { el, mountEl, hudEl, chart, guard, symbol, interval, quote, ready, supportedIntervals, effectiveInterval }
  const panes = new Map();

  // Lightweight Charts can report a programmatic change on a later animation
  // frame. Only the pane being manipulated may drive the other panes.
  let rangeDriver = null;
  let cursorDriver = null;
  let frame = null;
  let pendingRange = null;
  let pendingCursor = null;
  let lastCursor = null;

  function flushLinks() {
    frame = null;
    const range = pendingRange;
    const cursor = pendingCursor;
    pendingRange = pendingCursor = null;
    if (cursor) lastCursor = cursor;
    // The library applies a logical range on the next frame. Re-project
    // cursor times after that frame rather than keeping old pixel positions.
    const changed = [];
    for (const p of panes.values()) {
      if (!p.ready || !p.chart) continue;
      if (sync.timeRange && range && range.source === rangeDriver && p !== range.source && range.source.ready) {
        if (p.chart.setLinkedViewport(range.view)) changed.push(p);
      }
      if (sync.crosshair && cursor && cursor.source === cursorDriver && p !== cursor.source && cursor.source.ready && !changed.includes(p)) {
        p.chart.setCrosshairExternal(cursor.point);
      }
    }
    if (changed.length && sync.crosshair && lastCursor) {
      requestAnimationFrame(() => {
        if (!sync.crosshair || !lastCursor || lastCursor.source !== cursorDriver || !cursorDriver?.ready) return;
        for (const p of changed) {
          if (p.ready && p !== cursorDriver && p !== rangeDriver) p.chart.setCrosshairExternal(lastCursor.point);
        }
      });
    }
  }

  function requestLinks() {
    if (frame === null) frame = requestAnimationFrame(flushLinks);
  }

  function alignPanes() {
    if (!sync.timeRange) return;
    const source = rangeDriver?.ready ? rangeDriver : panes.get(activeIndex);
    if (!source?.ready) return;
    const view = source.chart.getViewport();
    if (!view) return;
    for (const p of panes.values()) {
      if (p !== source && p.ready) p.chart.setLinkedViewport(view);
    }
  }

  function notifyActive(idx) {
    const p = panes.get(idx);
    if (idx === activeIndex && p?.ready) {
      onActivePaneChange?.(idx, p.symbol, p.effectiveInterval, p.quote, p.supportedIntervals, p.stats, p.divergence);
    }
  }

  function destroyPane(idx) {
    const p = panes.get(idx);
    if (!p) return;
    if (rangeDriver === p) rangeDriver = pendingRange = null;
    if (cursorDriver === p) cursorDriver = pendingCursor = null;
    p.ready = false;
    p.refreshGuard.abort();
    p.guard?.abort();
    p.chart?.destroy();
    p.el?.remove();
    panes.delete(idx);
  }

  function destroyAll() {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    lastCursor = null;
    activeIndex = 0;
    for (const idx of Array.from(panes.keys())) {
      destroyPane(idx);
    }
  }

  function updatePaneHeader(idx) {
    const p = panes.get(idx);
    if (!p || !p.el) return;
    const symEl = p.el.querySelector(".mc-sym");
    const pxEl = p.el.querySelector(".mc-price");
    const chgEl = p.el.querySelector(".mc-chg");
    const fxBadge = p.el.querySelector(".mc-fx-badge");
    const q = p.quote || getQuoteBySymbol?.(p.symbol);
    if (symEl) symEl.textContent = q?.futuresSymbol || q?.symbol || p.symbol.toUpperCase();
    if (pxEl) pxEl.textContent = fmtPrice(q?.price, q);
    if (chgEl) {
      const tone = valueTone(q?.changePercent);
      chgEl.textContent = fmtPct(q?.changePercent);
      chgEl.className = `mc-chg mono ${tone}`;
    }
    if (fxBadge) {
      const isDailyOnly = p.supportedIntervals?.length === 1 && p.supportedIntervals[0] === "1d";
      fxBadge.hidden = !isDailyOnly;
    }
    const sel = p.el.querySelector(".mc-iv-select");
    if (sel) {
      const allowed = new Set(p.supportedIntervals || VALID_INTERVALS);
      sel.value = p.effectiveInterval || p.interval;
      for (const opt of sel.options) {
        opt.disabled = !allowed.has(opt.value);
      }
    }
  }

  async function loadPaneData(idx, symbol, interval, { preserveRange = false } = {}) {
    const p = panes.get(idx);
    if (!p) return;
    const req = p.guard.next();
    p.refreshGuard.abort();
    if (rangeDriver === p) rangeDriver = pendingRange = null;
    if (cursorDriver === p) cursorDriver = pendingCursor = null;
    p.quote = getQuoteBySymbol?.(symbol) || null;
    p.effectiveInterval = interval;
    p.supportedIntervals = resolveSupportedIntervals(p.quote);
    p.symbol = symbol;
    p.interval = interval;
    p.ready = false;
    p.loading = true;
    const lastConfig = paneConfigs[idx];
    paneConfigs[idx] = { symbol, interval };
    if (paneConfigs[idx].symbol !== lastConfig.symbol || paneConfigs[idx].interval !== lastConfig.interval) {
      onPaneConfigChange?.(paneConfigs.map((c) => ({ ...c })));
    }

    p.mountEl.classList.add("chart-unavailable");
    p.hudEl.textContent = `加载 ${symbol} (${interval}) K 线…`;
    updatePaneHeader(idx);

    try {
      const data = await fetchHistory(symbol, interval, req.signal, () => {
        if (req.isCurrent()) p.hudEl.textContent = "历史 K 线暂不可用，正在重试…";
      });
      if (!req.isCurrent() || panes.get(idx) !== p) return;
      p.quote = data.quote || getQuoteBySymbol?.(symbol) || null;
      p.stats = data.stats;
      p.divergence = data.divergence;
      const supported = resolveSupportedIntervals(data);
      p.supportedIntervals = supported;
      const isDailyOnly = supported.length === 1 && supported[0] === "1d";
      const effectiveIv = (data.effectiveInterval || (isDailyOnly ? "1d" : interval)).toLowerCase();
      p.effectiveInterval = effectiveIv;
      updatePaneHeader(idx);

      if (!data.bars?.length) {
        p.hudEl.textContent = "暂无 K 线数据，点击复位重试";
        return;
      }

      if (!p.chart) {
        p.chart = createChart(p.mountEl, p.hudEl, {
          includeBollingerAndRsi: false,
          tzMode: getTzMode?.() || "local",
          onLoadDrawings,
          onSaveDrawings,
          onBarClose: (info) => onBarClose?.(idx, info),
          onVisibleRangeChange: (view) => {
            if (!sync.timeRange || !view || !p.ready || rangeDriver !== p) return;
            pendingRange = { source: p, view };
            requestLinks();
          },
          onCrosshairSync: (point) => {
            if (!sync.crosshair || !p.ready || cursorDriver !== p) return;
            pendingCursor = { source: p, point };
            requestLinks();
          }
        });
      }

      const symId = p.quote?.id || symbol;
      const alerts = getAlertsForQuote ? getAlertsForQuote(p.quote) : [];
      p.chart.setData({
        symbolKey: `${symId}:${effectiveIv}`,
        interval: effectiveIv,
        bars: data.bars,
        precision: p.quote?.precision ?? 2,
        priceMeta: p.quote ?? 2,
        alerts,
        preserveRange,
        allowIntradayRoll: !isDailyOnly,
        dailyReferenceOnly: isDailyOnly
      });
      if (data.liveBar && !isDailyOnly) {
        p.chart.updateLivePrice(data.liveBar);
      }
      if (getOverlays) p.chart.setOverlays(getOverlays());
      p.ready = true;
      p.mountEl.classList.remove("chart-unavailable");
      notifyActive(idx);
      onSubscriptionsChange?.();
      if (sync.timeRange) requestAnimationFrame(() => {
        if (p.ready && req.isCurrent()) alignPanes();
      });
    } catch (err) {
      if (isAbortError(err) || !req.isCurrent()) return;
      p.hudEl.textContent = `加载失败：${err?.message || "请重试"}`;
    } finally {
      if (req.isCurrent()) p.loading = false;
    }
  }

  function createPaneDom(idx) {
    const cfg = paneConfigs[idx] || { symbol: "bitcoin", interval: "4h" };
    const el = document.createElement("div");
    el.className = `mc-pane${idx === activeIndex ? " active" : ""}`;
    el.dataset.mcIdx = String(idx);
    el.innerHTML = `
      <div class="mc-pane-head">
        <div class="mc-pane-left">
          <span class="mc-idx mono">${idx + 1}</span>
          <strong class="mc-sym mono">${esc(cfg.symbol.toUpperCase())}</strong>
          <span class="mc-price mono">--</span>
          <span class="mc-chg mono neutral">--</span>
          <span class="tag fx mc-fx-badge" hidden>日频</span>
        </div>
        <div class="mc-pane-right">
          <input type="text" class="mc-sym-input mono" value="${esc(cfg.symbol)}" placeholder="代码" aria-label="窗格 ${idx + 1} 标的" title="输入代码回车切换" />
          <select class="mc-iv-select mini-select" aria-label="窗格 ${idx + 1} 周期">
            ${VALID_INTERVALS.map((iv) => `<option value="${iv}" ${iv === cfg.interval ? "selected" : ""}>${iv.endsWith("m") ? iv : iv.toUpperCase()}</option>`).join("")}
          </select>
        </div>
      </div>
      <div class="mc-canvas-host">
        <div class="tv-floating-hud mc-hud">加载中…</div>
        <div class="tv-chart-mount mc-mount"></div>
      </div>
    `;

    const host = el.querySelector(".mc-canvas-host");
    const claimRange = () => { rangeDriver = panes.get(idx); };
    const claimCursor = () => { cursorDriver = panes.get(idx); };
    for (const name of ["pointerdown", "wheel", "dblclick", "touchstart"]) {
      host.addEventListener(name, claimRange, { capture: true, passive: true });
    }
    host.addEventListener("pointerenter", claimCursor);
    host.addEventListener("pointermove", claimCursor, { capture: true });
    const activate = () => {
      if (activeIndex !== idx) {
        activeIndex = idx;
        for (const [i, p] of panes.entries()) p.el.classList.toggle("active", i === activeIndex);
        notifyActive(idx);
      }
    };
    el.addEventListener("pointerdown", activate, true);
    el.addEventListener("focusin", activate);

    const symInput = el.querySelector(".mc-sym-input");
    symInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing) {
        ev.preventDefault();
        const nextSym = symInput.value.trim();
        if (!nextSym) return;
        if (sync.symbol) {
          for (const [i, p] of panes.entries()) {
            const inp = p.el.querySelector(".mc-sym-input");
            if (inp) inp.value = nextSym;
            loadPaneData(i, nextSym, p.interval);
          }
        } else {
          loadPaneData(idx, nextSym, panes.get(idx)?.interval || "4h");
        }
      }
    });

    const ivSel = el.querySelector(".mc-iv-select");
    ivSel.addEventListener("change", () => {
      const nextIv = ivSel.value;
      const cur = panes.get(idx);
      if (cur) loadPaneData(idx, cur.symbol, nextIv);
    });

    containerEl.appendChild(el);
    return {
      el,
      mountEl: el.querySelector(".mc-mount"),
      hudEl: el.querySelector(".mc-hud"),
      chart: null,
      guard: createLatestController(),
      refreshGuard: createLatestController(),
      symbol: cfg.symbol,
      interval: cfg.interval,
      effectiveInterval: cfg.interval,
      supportedIntervals: VALID_INTERVALS,
      quote: null,
      ready: false
    };
  }

  return {
    getMode: () => mode,
    getSync: () => ({ ...sync }),
    getInstanceCount: () => {
      let n = 0;
      for (const p of panes.values()) if (p.chart) n += 1;
      return n;
    },

    configure({ mode: nextMode, paneConfigs: nextConfigs, sync: nextSync }) {
      if (Array.isArray(nextConfigs) && nextConfigs.length >= 4) {
        paneConfigs = nextConfigs.slice(0, 4).map((c) => ({ symbol: c.symbol, interval: c.interval }));
      }
      if (nextSync) sync = { ...sync, ...nextSync };
      const targetMode = [1, 2, 4].includes(Number(nextMode)) ? Number(nextMode) : 1;
      mode = targetMode;

      if (mode === 1) {
        destroyAll();
        containerEl.hidden = true;
        containerEl.dataset.mcMode = "1";
        onSubscriptionsChange?.();
        return;
      }

      containerEl.hidden = false;
      containerEl.dataset.mcMode = String(mode);
      if (activeIndex >= mode) activeIndex = 0;

      // Destroy any excess panes when switching 4 -> 2
      for (const idx of Array.from(panes.keys())) {
        if (idx >= mode) destroyPane(idx);
      }

      for (let i = 0; i < mode; i++) {
        if (!panes.has(i)) {
          const pane = createPaneDom(i);
          panes.set(i, pane);
          loadPaneData(i, pane.symbol, pane.interval);
        }
      }
      for (const [idx, p] of panes) p.el.classList.toggle("active", idx === activeIndex);
      notifyActive(activeIndex);
      onSubscriptionsChange?.();
      requestAnimationFrame(alignPanes);
    },

    getVisibleSubscriptions() {
      if (mode === 1) return [];
      const out = [];
      for (const p of panes.values()) {
        if (!p.ready) continue;
        const q = p.quote || getQuoteBySymbol?.(p.symbol);
        const supported = p.supportedIntervals || resolveSupportedIntervals(q || {});
        const isDailyOnly = supported.length === 1 && supported[0] === "1d";
        if (isDailyOnly || q?.sourceKind === "fx-fallback" || q?.sourceKind === "fx-free") continue;
        const fut = q?.futuresSymbol || (String(p.symbol || "").toUpperCase().endsWith("USDT") || String(p.symbol || "").toUpperCase().endsWith("USDC") ? String(p.symbol).toUpperCase() : null);
        if (!fut) continue;
        out.push({
          symbol: fut,
          interval: String(p.effectiveInterval || p.interval || "4h").toLowerCase()
        });
      }
      return out;
    },

    getPaneStates() {
      const out = [];
      for (const [idx, p] of panes.entries()) {
        out.push({
          index: idx,
          symbol: p.symbol,
          futuresSymbol: p.quote?.futuresSymbol || null,
          interval: p.effectiveInterval || p.interval,
          ready: p.ready,
          chartState: p.chart?.getState?.() || null
        });
      }
      return out;
    },

    updateLiveKline(kline, nowMs) {
      if (mode === 1 || !kline) return 0;
      let updated = 0;
      for (const [idx, p] of panes.entries()) {
        if (!p.ready || !p.chart) continue;
        const effectiveIv = p.effectiveInterval || p.interval;
        if (!doesKlineMatchTarget(kline, { symbol: p.symbol, quote: p.quote, interval: effectiveIv })) continue;
        p.chart.updateLivePrice(kline, nowMs);
        if (p.quote && Number.isFinite(Number(kline.close)) && Number(kline.close) > 0 && p.quote.price !== Number(kline.close)) {
          p.quote = { ...p.quote, price: Number(kline.close) };
          updatePaneHeader(idx);
        }
        updated += 1;
      }
      return updated;
    },

    resyncAll(fetchFreshHistory) {
      if (mode === 1) return;
      for (const [idx, p] of panes.entries()) {
        if (!p.ready || !p.chart) {
          if (!p.loading) loadPaneData(idx, p.symbol, p.interval);
          continue;
        }
        const iv = p.effectiveInterval || p.interval;
        const sym = p.quote?.futuresSymbol || p.quote?.id || p.symbol;
        const loader = typeof fetchFreshHistory === "function" ? fetchFreshHistory : fetchHistory;
        const req = p.refreshGuard.next();
        const key = p.quote?.id || p.symbol;
        loader(sym, iv, req.signal)
          .then((data) => {
            if (!req.isCurrent() || panes.get(idx) !== p || !p.ready || !data?.bars?.length) return;
            if ((data.effectiveInterval && data.effectiveInterval !== iv) ||
                (data.quote?.id && data.quote.id !== key) ||
                (p.quote?.futuresSymbol && data.quote?.futuresSymbol && p.quote.futuresSymbol !== data.quote.futuresSymbol)) return;
            const supported = resolveSupportedIntervals(data);
            const isDailyOnly = supported.length === 1 && supported[0] === "1d";
            p.chart.syncBars({
              symbolKey: `${key}:${iv}`,
              interval: iv,
              bars: data.bars,
              precision: data.quote?.precision ?? 2,
              priceMeta: data.quote ?? 2,
              alerts: getAlertsForQuote ? getAlertsForQuote(data.quote) : [],
              allowIntradayRoll: !isDailyOnly,
              dailyReferenceOnly: isDailyOnly
            });
          })
          .catch((err) => {
            if (req.isCurrent() && !isAbortError(err)) p.hudEl.textContent = "回补失败，等待行情恢复";
          });
      }
    },

    setSync(patch) {
      sync = { ...sync, ...patch };
      if ("timeRange" in patch) {
        rangeDriver = pendingRange = null;
        if (sync.timeRange) alignPanes();
      }
      if (patch.crosshair === false) {
        lastCursor = pendingCursor = cursorDriver = null;
        for (const p of panes.values()) p.chart?.setCrosshairExternal(null);
      }
    },

    resetView() {
      lastCursor = pendingCursor = cursorDriver = pendingRange = rangeDriver = null;
      for (const [idx, p] of panes) {
        if (!p.ready && !p.loading) loadPaneData(idx, p.symbol, p.interval);
        if (p.ready) {
          p.chart.setCrosshairExternal(null);
          p.chart.resetView();
        }
      }
      requestAnimationFrame(alignPanes);
    },

    setIntervalOnActive(interval) {
      const p = panes.get(activeIndex);
      if (p && p.supportedIntervals.includes(interval)) return loadPaneData(activeIndex, p.symbol, interval);
    },

    setSymbolOnActive(symbol, interval = null) {
      if (mode === 1) return;
      if (sync.symbol) {
        for (const [i, p] of panes.entries()) {
          const inp = p.el.querySelector(".mc-sym-input");
          if (inp) inp.value = symbol;
          loadPaneData(i, symbol, interval || p.interval);
        }
      } else {
        const cur = panes.get(activeIndex);
        if (cur) {
          const inp = cur.el.querySelector(".mc-sym-input");
          if (inp) inp.value = symbol;
          loadPaneData(activeIndex, symbol, interval || cur.interval);
        }
      }
    },

    updateLiveQuotes(quotesById, nowMs) {
      if (mode === 1) return;
      for (const [idx, p] of panes.entries()) {
        if (!p.ready || !p.chart) continue;
        const symLower = String(p.symbol || "").toLowerCase();
        const symUpper = String(p.symbol || "").toUpperCase();
        const q = quotesById.get(p.quote?.id) || quotesById.get(symLower) || quotesById.get(symUpper) || getQuoteBySymbol?.(p.symbol);
        if (!q || !Number.isFinite(q.price) || !doesKlineMatchTarget(q, { symbol: p.symbol, quote: p.quote })) continue;
        const changed = p.quote?.price !== q.price || p.quote?.changePercent !== q.changePercent;
        p.quote = q;
        if (changed) updatePaneHeader(idx);
        p.chart.updateLivePrice({ price: q.price, quote: q }, nowMs);
      }
    },

    updateAlerts(getAlertsFn) {
      for (const p of panes.values()) {
        if (p.ready && p.chart && p.quote) {
          p.chart.updateAlertLines(getAlertsFn(p.quote));
        }
      }
    },

    setOverlays(opts) {
      for (const p of panes.values()) p.chart?.setOverlays(opts);
    },

    setTimezone(tzMode) {
      for (const p of panes.values()) p.chart?.setTimezone(tzMode);
    },

    applyTheme() {
      for (const p of panes.values()) p.chart?.applyTheme();
    },

    resize() {
      for (const p of panes.values()) p.chart?.resize();
    },

    destroyAll
  };
}
