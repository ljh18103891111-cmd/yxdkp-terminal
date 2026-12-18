/**
 * Portfolio Analytics Visualizers (B7.5 ④ / Issue #2):
 * - Normalizes backend `store.mjs` history (`marketValue`, `dailyPricePnl`, `valuationComplete`, `cashFlow`, `totalPnl`)
 *   alongside legacy aliases (`equity`, `dayPnl`, `complete`), strictly preserving `null` gaps vs genuine `0`.
 * - Equity Curve canvas with missing-price gap bands (never zero-filled) & Privacy Mode masking.
 * - Asset Allocation breakdown.
 * - Daily PnL Calendar heatmap (pure price return excluding capital inflows/outflows).
 * - Multi-portfolio shared-window comparison (chart + table via `/api/portfolios/compare`).
 */

import { fmtCurrency, fmtPct, valueTone } from "./format.js";

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function finiteOrNull(val) {
  if (val === null || val === undefined || val === "" || typeof val === "boolean") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

/**
 * Pure adapter converting `/api/portfolios/:id/history` (or legacy `equityCurve`) into a unified series.
 * - Never coerces `null` to `0`.
 * - Preserves real `0` values cleanly.
 * - Separates `cashFlow` from `dailyPricePnl` / `totalPnl`.
 */
export function normalizePortfolioHistorySeries(input) {
  const rawList = Array.isArray(input)
    ? input
    : (Array.isArray(input?.series) ? input.series : (Array.isArray(input?.equityCurve) ? input.equityCurve : (Array.isArray(input?.points) ? input.points : [])));

  return rawList
    .filter((pt) => pt && typeof pt === "object" && pt.date)
    .map((pt) => {
      const marketValue = finiteOrNull(pt.marketValue !== undefined ? pt.marketValue : pt.equity);
      const dailyPricePnl = finiteOrNull(pt.dailyPricePnl !== undefined ? pt.dailyPricePnl : pt.dayPnl);
      const costBasis = finiteOrNull(pt.costBasis);
      const cashFlow = finiteOrNull(pt.cashFlow) ?? 0;
      const unrealizedPnl = finiteOrNull(pt.unrealizedPnl);
      const cumulativeRealizedPnl = finiteOrNull(pt.cumulativeRealizedPnl);
      const totalPnl = finiteOrNull(pt.totalPnl);
      const missingSymbols = Array.isArray(pt.missingSymbols) ? pt.missingSymbols.map(String) : [];
      const explicitComplete = pt.valuationComplete !== undefined
        ? Boolean(pt.valuationComplete)
        : (pt.complete !== undefined ? Boolean(pt.complete) : null);
      const valuationComplete = explicitComplete !== null
        ? (explicitComplete && marketValue !== null && missingSymbols.length === 0)
        : (marketValue !== null && missingSymbols.length === 0);

      return {
        date: String(pt.date),
        marketValue: valuationComplete ? marketValue : null,
        equity: valuationComplete ? marketValue : null,
        costBasis,
        cashFlow,
        dailyPricePnl: valuationComplete ? dailyPricePnl : null,
        dayPnl: valuationComplete ? dailyPricePnl : null,
        unrealizedPnl: valuationComplete ? unrealizedPnl : null,
        cumulativeRealizedPnl,
        totalPnl: valuationComplete ? totalPnl : null,
        valuationComplete,
        complete: valuationComplete,
        missingSymbols
      };
    });
}

/**
 * Draws portfolio equity curve over the full calendar date timeline.
 * - Missing-price days leave a visible shaded gap and break the line (NEVER coerced to 0 or bridged as solid).
 * - Real 0 values render normally at 0.
 * - Masks Y-axis and header monetary values when `privacy === true`.
 */
export function drawEquityCurveCanvas(canvas, equityCurve = [], { privacy = false } = {}) {
  if (!canvas) return { drawnPoints: 0, gapCount: 0, empty: true };
  const dpr = (typeof window !== "undefined" ? window.devicePixelRatio : 1) || 1;
  const rect = typeof canvas.getBoundingClientRect === "function" ? canvas.getBoundingClientRect() : { width: 480, height: 140 };
  const w = Math.max(260, Math.round(rect.width || 480));
  const h = Math.max(120, Math.round(rect.height || 140));
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);

  const style = typeof getComputedStyle === "function" && typeof document !== "undefined"
    ? getComputedStyle(document.documentElement)
    : { getPropertyValue: () => "" };
  const bg = style.getPropertyValue("--bg").trim() || "#090B0F";
  const border = style.getPropertyValue("--border").trim() || "#202530";
  const muted = style.getPropertyValue("--muted").trim() || "#939DAD";
  const accent = style.getPropertyValue("--amber").trim() || "#F6C945";
  const up = style.getPropertyValue("--up").trim() || "#23C99A";
  const down = style.getPropertyValue("--down").trim() || "#F05B70";

  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  const series = normalizePortfolioHistorySeries(equityCurve);
  const priced = series.filter((p) => p.valuationComplete && p.marketValue !== null);
  const gapCount = series.length - priced.length;

  if (priced.length < 2) {
    ctx.fillStyle = muted;
    ctx.font = "11.5px -apple-system, PingFang SC, sans-serif";
    const msg = priced.length === 1
      ? `仅有 1 个完整估值日 (${priced[0].date}: ${privacy ? "••••" : fmtCurrency(priced[0].marketValue)})，需至少 2 日绘制曲线`
      : "暂无足够历史估值序列（等待历史行情或补充交易流水）";
    ctx.fillText(msg, 12, h / 2 + 4);
    if (canvas.dataset) {
      canvas.dataset.drawnPoints = String(priced.length);
      canvas.dataset.gapCount = String(gapCount);
    }
    return { drawnPoints: priced.length, gapCount, empty: true };
  }

  const vals = priced.map((p) => p.marketValue);
  const minV = Math.min(...vals);
  const maxV = Math.max(...vals);
  const span = maxV - minV || Math.max(1, Math.abs(maxV) * 0.05 || 1);
  const padL = 10;
  const padR = 72;
  const padT = 20;
  const padB = 22;
  const plotW = Math.max(40, w - padL - padR);
  const plotH = Math.max(40, h - padT - padB);

  const xOf = (idx) => padL + (series.length <= 1 ? 0.5 : idx / (series.length - 1)) * plotW;
  const yOf = (v) => padT + ((maxV - v) / span) * plotH;

  // Grid lines & right Y-axis labels
  ctx.strokeStyle = border;
  ctx.lineWidth = 1;
  for (let i = 0; i <= 2; i++) {
    const gy = padT + (i / 2) * plotH;
    ctx.beginPath();
    ctx.moveTo(padL, gy);
    ctx.lineTo(w - padR, gy);
    ctx.stroke();

    const gv = maxV - (i / 2) * span;
    ctx.fillStyle = muted;
    ctx.font = "9.5px ui-monospace, Menlo, monospace";
    const lbl = privacy ? "••••" : fmtCurrency(gv, { compact: true, decimals: Math.abs(gv) < 1000 ? 0 : 1 });
    ctx.fillText(lbl, w - padR + 5, gy + 3);
  }

  // Highlight missing-price gap columns (NEVER zero-filled!)
  const colStep = series.length > 1 ? plotW / (series.length - 1) : plotW;
  series.forEach((pt, idx) => {
    if (!pt.valuationComplete || pt.marketValue === null) {
      const cx = xOf(idx);
      const bandW = Math.max(6, colStep * 0.7);
      ctx.fillStyle = "rgba(246, 201, 69, 0.14)";
      ctx.fillRect(Math.max(padL, cx - bandW / 2), padT, Math.min(bandW, w - padR - Math.max(padL, cx - bandW / 2)), plotH);
    }
  });

  // Color based on pure price return (totalPnl) when available so capital inflows do NOT distort green/red tone
  const lastPriced = priced[priced.length - 1];
  const firstPriced = priced[0];
  const refGain = lastPriced.totalPnl !== null ? lastPriced.totalPnl : (lastPriced.marketValue - firstPriced.marketValue);
  const strokeCol = refGain > 0 ? up : refGain < 0 ? down : muted;

  // Draw line segments ONLY between adjacent complete points; break cleanly across missing-price gaps!
  ctx.strokeStyle = strokeCol;
  ctx.lineWidth = 1.9;
  ctx.setLineDash([]);
  let inSegment = false;
  let lastCompleteIdx = -1;
  for (let i = 0; i < series.length; i++) {
    const pt = series[i];
    if (!pt.valuationComplete || pt.marketValue === null) {
      if (inSegment) {
        ctx.stroke();
        inSegment = false;
      }
      continue;
    }
    const x = xOf(i);
    const y = yOf(pt.marketValue);
    if (!inSegment) {
      // Draw faint dotted gap indicator from previous valid point if there was a gap between them
      if (lastCompleteIdx >= 0 && lastCompleteIdx < i - 1) {
        ctx.save();
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1.1;
        ctx.setLineDash([3, 4]);
        ctx.beginPath();
        ctx.moveTo(xOf(lastCompleteIdx), yOf(series[lastCompleteIdx].marketValue));
        ctx.lineTo(x, y);
        ctx.stroke();
        ctx.restore();
      }
      ctx.beginPath();
      ctx.moveTo(x, y);
      inSegment = true;
    } else {
      ctx.lineTo(x, y);
    }
    lastCompleteIdx = i;
  }
  if (inSegment) ctx.stroke();

  // Plot data point dots for short series so each day is visually inspectable
  if (series.length <= 35) {
    series.forEach((pt, idx) => {
      if (!pt.valuationComplete || pt.marketValue === null) return;
      ctx.fillStyle = strokeCol;
      ctx.beginPath();
      ctx.arc(xOf(idx), yOf(pt.marketValue), 2.5, 0, Math.PI * 2);
      ctx.fill();
    });
  }

  // Header summary: latest marketValue + pure price PnL (excluding cash flows) + gap badge
  const mvStr = privacy ? "••••" : fmtCurrency(lastPriced.marketValue, { compact: false, decimals: 2 });
  const pnlStr = lastPriced.totalPnl !== null
    ? (privacy ? "••••" : fmtCurrency(lastPriced.totalPnl, { signed: true, decimals: 2 }))
    : "--";
  ctx.fillStyle = strokeCol;
  ctx.font = "bold 10px ui-monospace, Menlo, monospace";
  ctx.fillText(`市值 ${mvStr} · 累计价格盈亏 ${pnlStr}${gapCount > 0 ? ` · 缺价 ${gapCount} 日` : ""}`, padL, 12);

  // Date ticks
  ctx.fillStyle = muted;
  ctx.font = "9.5px ui-monospace, Menlo, monospace";
  ctx.fillText(String(series[0].date || "").slice(5), padL, h - 6);
  const lastDate = String(series[series.length - 1].date || "").slice(5);
  ctx.fillText(lastDate, Math.max(padL + 40, w - padR - 36), h - 6);

  if (canvas.dataset) {
    canvas.dataset.drawnPoints = String(priced.length);
    canvas.dataset.gapCount = String(gapCount);
    canvas.dataset.latestValue = privacy ? "masked" : String(lastPriced.marketValue);
  }
  return { drawnPoints: priced.length, gapCount, empty: false, latest: lastPriced };
}

export function renderAllocationHtml(positions = [], { privacy = false } = {}) {
  const priced = (positions || []).filter((p) => {
    const mv = finiteOrNull(p?.marketValue);
    return mv !== null && mv > 0;
  });
  if (!priced.length) {
    return `<div class="empty-msg">暂无可计算权重的持仓资产</div>`;
  }
  const palette = ["#F6C945", "#23C99A", "#5DA9E9", "#B08CC0", "#F08C4B", "#F05B70"];
  const totalMv = priced.reduce((s, p) => s + Number(p.marketValue), 0);

  const segs = priced.map((p, idx) => {
    const pct = totalMv > 0 ? (Number(p.marketValue) / totalMv) * 100 : 0;
    return {
      symbol: p.symbol,
      label: p.label,
      pct,
      mv: Number(p.marketValue),
      color: palette[idx % palette.length]
    };
  });

  const barHtml = `<div class="alloc-bar">${segs.map((s) => `<span style="width:${s.pct.toFixed(2)}%;background:${s.color}" title="${esc(s.symbol)} ${s.pct.toFixed(1)}%"></span>`).join("")}</div>`;
  const legendHtml = `<div class="alloc-legend">${segs.map((s) => `
    <div class="alloc-item">
      <i class="alloc-swatch" style="background:${s.color}"></i>
      <strong class="mono">${esc(s.symbol)}</strong>
      <span class="muted">${esc(s.label)}</span>
      <span class="mono alloc-pct">${s.pct.toFixed(1)}%</span>
      <span class="mono muted">${fmtCurrency(s.mv, { compact: true, privacy })}</span>
    </div>
  `).join("")}</div>`;
  return barHtml + legendHtml;
}

export function renderPnlCalendarHtml(equityCurve = [], { privacy = false } = {}) {
  const days = normalizePortfolioHistorySeries(equityCurve);
  if (!days.length) {
    return `<div class="empty-msg">暂无每日盈亏日历数据</div>`;
  }
  return `<div class="pnl-cal-grid">${days.slice(-28).map((d) => {
    const isMissing = !d.valuationComplete || d.dailyPricePnl === null;
    const tone = isMissing ? "neutral" : valueTone(d.dailyPricePnl);
    const bgClass = tone === "up" ? "cal-up" : tone === "down" ? "cal-down" : "cal-flat";
    const valStr = isMissing
      ? (!d.valuationComplete ? "缺价" : "--")
      : fmtCurrency(d.dailyPricePnl, { compact: true, signed: true, decimals: Math.abs(d.dailyPricePnl) < 100 && d.dailyPricePnl % 1 !== 0 ? 2 : 0, privacy });
    const missingDetail = d.missingSymbols.length ? `（缺价：${d.missingSymbols.join("、")}）` : (!d.valuationComplete ? "（含缺价标的）" : "");
    const cashNote = !privacy && d.cashFlow ? ` · 净资金流 ${fmtCurrency(d.cashFlow, { signed: true })}` : "";
    const title = privacy
      ? `${d.date} · 隐私模式已隐藏${!d.valuationComplete ? "（含缺价）" : ""}`
      : `${d.date} · 当日价格盈亏 ${isMissing ? "缺价/不可算" : fmtCurrency(d.dailyPricePnl, { signed: true })}${cashNote}${missingDetail}`;
    return `<div class="pnl-cal-cell ${bgClass}${!d.valuationComplete ? " is-incomplete" : ""}" data-cal-date="${esc(d.date)}" title="${esc(title)}">
      <span class="muted mono">${esc(String(d.date).slice(5))}</span>
      <strong class="mono ${tone}">${valStr}</strong>
    </div>`;
  }).join("")}</div>`;
}

/**
 * Draws multi-portfolio shared-window comparison chart from `/api/portfolios/compare`.
 */
export function drawPortfolioCompareCanvas(canvas, comparison, { privacy = false } = {}) {
  if (!canvas) return { drawnSeries: 0 };
  const dpr = (typeof window !== "undefined" ? window.devicePixelRatio : 1) || 1;
  const rect = typeof canvas.getBoundingClientRect === "function" ? canvas.getBoundingClientRect() : { width: 480, height: 130 };
  const w = Math.max(260, Math.round(rect.width || 480));
  const h = Math.max(110, Math.round(rect.height || 130));
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);

  const style = typeof getComputedStyle === "function" && typeof document !== "undefined"
    ? getComputedStyle(document.documentElement)
    : { getPropertyValue: () => "" };
  const bg = style.getPropertyValue("--bg").trim() || "#090B0F";
  const border = style.getPropertyValue("--border").trim() || "#202530";
  const muted = style.getPropertyValue("--muted").trim() || "#939DAD";
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  const portfolios = Array.isArray(comparison?.portfolios) ? comparison.portfolios : [];
  const allDates = portfolios[0]?.points?.map((p) => p.date) || [];
  const allVals = [];
  for (const pf of portfolios) {
    for (const pt of pf.points || []) {
      const v = finiteOrNull(pt?.value);
      if (pt?.valuationComplete !== false && v !== null) allVals.push(v);
    }
  }

  if (!comparison?.commonRange || allDates.length < 2 || allVals.length < 2) {
    ctx.fillStyle = muted;
    ctx.font = "11px -apple-system, PingFang SC, sans-serif";
    ctx.fillText("各组合尚无足够共同历史区间（需至少 2 个重叠交易日）", 12, h / 2 + 4);
    return { drawnSeries: 0 };
  }

  const palette = ["#F6C945", "#23C99A", "#5DA9E9", "#B08CC0", "#F08C4B", "#F05B70"];
  const isPnl = comparison.metric === "pnl";
  const minV = Math.min(0, ...allVals);
  const maxV = Math.max(0, ...allVals);
  const span = maxV - minV || 1;
  const padL = 10;
  const padR = 68;
  const padT = 18;
  const padB = 20;
  const plotW = Math.max(40, w - padL - padR);
  const plotH = Math.max(36, h - padT - padB);
  const xOf = (i) => padL + (i / (allDates.length - 1)) * plotW;
  const yOf = (v) => padT + ((maxV - v) / span) * plotH;

  // Grid & Y labels
  ctx.strokeStyle = border;
  ctx.lineWidth = 1;
  for (let i = 0; i <= 2; i++) {
    const gy = padT + (i / 2) * plotH;
    ctx.beginPath();
    ctx.moveTo(padL, gy);
    ctx.lineTo(w - padR, gy);
    ctx.stroke();
    const gv = maxV - (i / 2) * span;
    ctx.fillStyle = muted;
    ctx.font = "9.5px ui-monospace, Menlo, monospace";
    const lbl = isPnl
      ? (privacy ? "••••" : fmtCurrency(gv, { compact: true, signed: true, decimals: 0 }))
      : fmtPct(gv, 1);
    ctx.fillText(lbl, w - padR + 4, gy + 3);
  }

  let drawnSeries = 0;
  portfolios.forEach((pf, pIdx) => {
    const color = palette[pIdx % palette.length];
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.8;
    let openPath = false;
    let ptsDrawn = 0;
    for (let i = 0; i < (pf.points || []).length; i++) {
      const pt = pf.points[i];
      const v = finiteOrNull(pt?.value);
      if (pt?.valuationComplete === false || v === null) {
        if (openPath) {
          ctx.stroke();
          openPath = false;
        }
        continue;
      }
      const x = xOf(i);
      const y = yOf(v);
      if (!openPath) {
        ctx.beginPath();
        ctx.moveTo(x, y);
        openPath = true;
      } else {
        ctx.lineTo(x, y);
      }
      ptsDrawn += 1;
    }
    if (openPath) ctx.stroke();
    if (ptsDrawn > 0) drawnSeries += 1;
  });

  // Legend top
  let lx = padL;
  ctx.font = "10px -apple-system, PingFang SC, sans-serif";
  portfolios.forEach((pf, pIdx) => {
    const color = palette[pIdx % palette.length];
    ctx.fillStyle = color;
    ctx.fillRect(lx, 5, 8, 8);
    ctx.fillStyle = muted;
    const label = String(pf.name || pf.portfolioId).slice(0, 12);
    ctx.fillText(label, lx + 11, 12);
    lx += Math.min(120, 22 + label.length * 10);
  });

  ctx.fillStyle = muted;
  ctx.font = "9.5px ui-monospace, Menlo, monospace";
  ctx.fillText(String(allDates[0]).slice(5), padL, h - 5);
  ctx.fillText(String(allDates[allDates.length - 1]).slice(5), Math.max(padL + 40, w - padR - 36), h - 5);
  return { drawnSeries };
}

export function renderPortfolioCompareHtml(snapshots = [], { mode = "return", privacy = false, comparison = null } = {}) {
  if (!snapshots || snapshots.length < 2) {
    return `<div class="empty-msg">至少需要 2 个组合才可进行横向对比（可点击「+ 新建」创建对比组合）</div>`;
  }
  const hasRange = Boolean(comparison?.commonRange?.startDate && comparison?.commonRange?.endDate);
  const cmpById = new Map((comparison?.portfolios || []).map((p) => [p.portfolioId, p]));
  const rangeText = hasRange
    ? `共同对比区间 ${comparison.commonRange.startDate} ~ ${comparison.commonRange.endDate}（基准日 ${comparison.baselineDate || comparison.commonRange.startDate}）`
    : "按同一当前估值时点横向对比（尚无重叠历史交易区间）";

  return `
    <div class="compare-head-row">
      <span class="muted">${esc(rangeText)}</span>
      <div class="mini-tabs" id="pfCompareModeTabs">
        <button type="button" class="mtab ${mode === "return" ? "active" : ""}" data-pf-cmp="return">收益率 (%)</button>
        <button type="button" class="mtab ${mode === "amount" ? "active" : ""}" data-pf-cmp="amount">金额 (USD)</button>
      </div>
    </div>
    ${hasRange ? `<div class="pf-an-block" style="margin-bottom:8px"><canvas id="pfCompareCanvas" class="pf-equity-canvas" width="520" height="126"></canvas></div>` : ""}
    <table class="bbg-table">
      <thead>
        <tr>
          <th>组合名称</th>
          <th class="text-right">持仓数</th>
          <th class="text-right">总市值</th>
          <th class="text-right">${hasRange ? (mode === "return" ? "同区间收益率" : "同区间盈亏") : "浮动盈亏"}</th>
          <th class="text-right">当日盈亏</th>
          <th class="text-right">已实现</th>
          <th>完整性</th>
        </tr>
      </thead>
      <tbody>
        ${snapshots.map((sn) => {
          const s = sn.summary || {};
          const cmpItem = cmpById.get(sn.portfolioId);
          const validPts = (cmpItem?.points || []).filter((pt) => pt && pt.valuationComplete !== false && finiteOrNull(pt.value) !== null);
          const periodVal = validPts.length ? Number(validPts[validPts.length - 1].value) : null;
          const periodGaps = (cmpItem?.points || []).filter((pt) => pt && (pt.valuationComplete === false || finiteOrNull(pt.value) === null)).length;

          const metricVal = hasRange ? periodVal : (mode === "return" ? s.unrealizedPnlPercent : s.unrealizedPnl);
          const uTone = valueTone(metricVal);
          const dTone = valueTone(s.dayPnl);
          const rTone = valueTone(s.realizedPnl);
          const uVal = metricVal == null
            ? "--"
            : (mode === "return"
              ? fmtPct(metricVal)
              : fmtCurrency(metricVal, { signed: true, privacy }));
          const gapNote = hasRange && periodGaps > 0 ? ` <span class="tag warn">缺${periodGaps}日</span>` : "";
          return `<tr>
            <td><strong>${esc(sn.name)}</strong></td>
            <td class="text-right mono">${s.positionCount ?? 0}</td>
            <td class="text-right mono">${fmtCurrency(s.totalMarketValue, { privacy })}</td>
            <td class="text-right mono ${uTone}">${uVal}${gapNote}</td>
            <td class="text-right mono ${dTone}">${s.dayPnl == null ? "不可算" : fmtCurrency(s.dayPnl, { signed: true, privacy })}</td>
            <td class="text-right mono ${rTone}">${fmtCurrency(s.realizedPnl, { signed: true, privacy })}</td>
            <td>${s.valuationComplete === false ? `<span class="tag warn">缺${(s.missingSymbols || []).length || "?"}项</span>` : `<span class="tag up">完整</span>`}</td>
          </tr>`;
        }).join("")}
      </tbody>
    </table>
  `;
}
