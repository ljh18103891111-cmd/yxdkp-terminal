/**
 * Institutional View Renderers for Yxdkp Terminal (Batches ①–④: B1–B7).
 * Uses keyed incremental DOM reconciliation on live market tables and unified precision/timezone formatting.
 */

import { reconcileKeyedRows } from "./utils.js";
import {
  computeFreshness,
  fmtCountdown,
  fmtCurrency,
  fmtFunding,
  fmtFundingPair,
  fmtHighLow,
  fmtPct,
  fmtPrice,
  fmtQuantity,
  fmtUsd,
  formatTimestamp,
  getDisplayTzLabel,
  resolveTotalPerpetuals,
  timeAgo,
  valueTone
} from "./format.js";
import { iconHtml } from "./icons.js";
import {
  drawEquityCurveCanvas,
  drawPortfolioCompareCanvas,
  renderAllocationHtml,
  renderPnlCalendarHtml,
  renderPortfolioCompareHtml
} from "./portfolio-analytics.js";
import { drawSignalHistoryCanvas } from "./charts.js";

export { fmtPrice, fmtPct, fmtUsd, fmtFunding, fmtCountdown, timeAgo };

export function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function safeHref(raw) {
  if (typeof raw !== "string") return "#";
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return "#";
  try {
    const u = new URL(trimmed);
    if (u.protocol === "http:" || u.protocol === "https:") return u.href;
    return "#";
  } catch {
    return "#";
  }
}

export function sourceTagHtml(q) {
  if (!q) return `<span class="tag">--</span>`;
  if (q.sourceKind === "binance-tradfi") return `<span class="tag tradfi">TRADFI PERP</span>`;
  if (q.sourceKind === "binance-perp") return `<span class="tag perp">BINANCE PERP</span>`;
  return `<span class="tag fx">FX 日频</span>`;
}

export function freshnessBadgeHtml(freshness, tzMode = "local", { compact = false } = {}) {
  const f = freshness || { code: "waiting", label: "等待数据", tone: "neutral", asOf: null, detail: "" };
  const icoName = f.code === "live" ? "live" : f.code === "delayed" ? "delayed" : f.code === "cached" ? "cached" : f.code === "offline" ? "offline" : "delayed";
  const asOfText = f.asOf ? formatTimestamp(f.asOf, { tzMode, style: "time" }) : "";
  const tip = `${f.detail || f.label}${asOfText ? ` · 源时间 ${asOfText}` : ""}`;
  return `<span class="fresh-badge tone-${esc(f.tone)}" title="${esc(tip)}">${iconHtml(icoName, "fresh-ico")}<span>${esc(f.label)}</span>${!compact && asOfText ? `<em class="mono">${esc(asOfText)}</em>` : ""}</span>`;
}

function rangeBarHtml(q) {
  if (q.low == null || q.high == null || q.high <= q.low || q.price == null) return `<span class="muted">--</span>`;
  const pct = Math.max(2, Math.min(98, ((q.price - q.low) / (q.high - q.low)) * 100));
  return `<span class="range-bar" title="24H 高:${fmtPrice(q.high, q)} / 低:${fmtPrice(q.low, q)}"><i class="range-dot" style="left:${pct.toFixed(0)}%"></i></span>`;
}

function miniSparkSvg(q) {
  // Deterministic lightweight sparkline SVG anchored on open, low, high, current price
  const open = Number(q.openPrice);
  const price = Number(q.price);
  const high = Number(q.high);
  const low = Number(q.low);
  if (!Number.isFinite(price) || !Number.isFinite(high) || !Number.isFinite(low) || high <= low) {
    return `<span class="muted">--</span>`;
  }
  const o = Number.isFinite(open) ? open : (high + low) / 2;
  const ptsRaw = [o, (o + low) / 2, (o + high) / 2, (low + price) / 2, (high + price) / 2, price];
  const minV = Math.min(...ptsRaw, low);
  const maxV = Math.max(...ptsRaw, high);
  const span = maxV - minV || 1;
  const coords = ptsRaw.map((v, i) => {
    const x = 2 + (i / (ptsRaw.length - 1)) * 52;
    const y = 16 - ((v - minV) / span) * 14;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(" ");
  const tone = valueTone(q.changePercent);
  const stroke = tone === "up" ? "var(--up)" : tone === "down" ? "var(--down)" : "var(--muted)";
  return `<svg class="mini-spark" viewBox="0 0 56 18" width="56" height="18" aria-hidden="true"><polyline fill="none" stroke="${stroke}" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round" points="${coords}"/></svg>`;
}

function setTextIfChanged(el, next) {
  const str = String(next ?? "");
  if (el && el.textContent !== str) el.textContent = str;
}

function setClassIfChanged(el, next) {
  if (el && el.className !== next) el.className = next;
}

function flashCell(el, prev, curr) {
  if (!el || prev == null || curr == null || prev === curr) return;
  if (el._flashTimer) clearTimeout(el._flashTimer);
  el.classList.remove("cell-flash-up", "cell-flash-down");
  el.classList.add(curr > prev ? "cell-flash-up" : "cell-flash-down");
  el._flashTimer = setTimeout(() => {
    el.classList.remove("cell-flash-up", "cell-flash-down");
    el._flashTimer = null;
  }, 550);
}

// ── Seamless Auto-Scrolling Ticker Tape (with Pause & Custom Symbols) ──
let tickerInitializedKey = "";
export function renderTickerTape(el, quotes, prevPrices = new Map(), { paused = false, customSymbols = null } = {}) {
  if (!el) return;
  let featured;
  if (Array.isArray(customSymbols) && customSymbols.length > 0) {
    const byId = new Map(quotes.map((q) => [q.id, q]));
    featured = customSymbols.map((id) => byId.get(id)).filter(Boolean);
    if (!featured.length) featured = quotes.filter((q) => q.tickerTape);
  } else {
    featured = quotes.filter((q) => q.tickerTape);
  }
  if (!featured.length) {
    el.textContent = "等待行情快照…";
    el.classList.remove("scrolling");
    tickerInitializedKey = "";
    return;
  }

  el.classList.toggle("is-paused", Boolean(paused));
  const key = featured.map((q) => q.id).join(",");

  const buildItemHtml = (q) => {
    const tone = valueTone(q.changePercent);
    const fund = q.fundingRate != null ? `<span class="tape-fund">F:${fmtFunding(q.fundingRate)}</span>` : "";
    return `<span class="tape-item" data-desk-select="${esc(q.id)}" data-tape-id="${esc(q.id)}">
      <span class="tape-sym">${esc(q.symbol)}</span>
      <span class="tape-price">${fmtPrice(q.price, q)}</span>
      <span class="tape-chg ${tone}">${fmtPct(q.changePercent)}</span>
      ${fund}
    </span>`;
  };

  if (tickerInitializedKey !== key) {
    tickerInitializedKey = key;
    const groupHtml = `<div class="ticker-group">${featured.map(buildItemHtml).join("")}</div>`;
    el.innerHTML = groupHtml + groupHtml;
    el.classList.add("scrolling");
    return;
  }

  for (const q of featured) {
    const prev = prevPrices.get(q.id);
    const nodes = el.querySelectorAll(`[data-tape-id="${CSS.escape(q.id)}"]`);
    const tone = valueTone(q.changePercent);
    nodes.forEach((node) => {
      const pEl = node.querySelector(".tape-price");
      const cEl = node.querySelector(".tape-chg");
      const fEl = node.querySelector(".tape-fund");
      setTextIfChanged(pEl, fmtPrice(q.price, q));
      if (cEl) { setTextIfChanged(cEl, fmtPct(q.changePercent)); setClassIfChanged(cEl, `tape-chg ${tone}`); }
      if (fEl && q.fundingRate != null) setTextIfChanged(fEl, `F:${fmtFunding(q.fundingRate)}`);
      if (prev != null && q.price !== prev) {
        flashCell(pEl, prev, q.price);
      }
    });
  }
}

// ── Topbar Telemetry, Freshness Status & Sources Drawer ──
let lastSourcesKey = "";
export function renderTopTelemetry({ intel, sources, markets, localConnected = false, tzMode = "local" }) {
  if (intel) {
    const b = intel.breadth;
    const bEl = document.getElementById("hdrBreadth");
    if (bEl && b) {
      setTextIfChanged(bEl, `${b.up}↑/${b.down}↓ (${b.breadthPct}%)`);
      setClassIfChanged(bEl, `t-pill ${b.breadthPct >= 50 ? "up" : "down"}`);
    }

    const rEl = document.getElementById("hdrRisk");
    if (rEl && intel.riskRadar) {
      setTextIfChanged(rEl, `RISK ${intel.riskRadar.score}`);
      setClassIfChanged(rEl, `t-pill ${intel.riskRadar.score >= 65 ? "down" : "warn"}`);
    }

    const rc = document.getElementById("regimeChip");
    if (rc && intel.regime) {
      setTextIfChanged(rc, intel.regime.code);
      rc.title = `${intel.regime.label} — ${intel.regime.detail}`;
      setClassIfChanged(rc, `t-pill ${intel.regime.tone}`);
    }

    // Collapsible telemetry summary popover content (B6)
    const pop = document.getElementById("telemetrySummaryBody");
    if (pop && b && intel.riskRadar && intel.regime) {
      pop.innerHTML = `
        <div class="tele-pop-grid">
          <div class="stat-cell"><span>市场宽度</span><strong class="${b.breadthPct >= 50 ? "up" : "down"}">${b.up} 涨 / ${b.down} 跌 (${b.breadthPct}%)</strong></div>
          <div class="stat-cell"><span>风险温度</span><strong class="${intel.riskRadar.score >= 65 ? "down" : "tone-amber"}">${intel.riskRadar.score} · ${esc(intel.riskRadar.level)}</strong></div>
          <div class="stat-cell" style="grid-column:span 2"><span>宏观体制 ${esc(intel.regime.code)}</span><strong>${esc(intel.regime.label)}</strong><div class="muted" style="margin-top:2px">${esc(intel.regime.detail)}</div></div>
        </div>
      `;
    }
    const summaryBtn = document.getElementById("telemetrySummaryBtn");
    if (summaryBtn && intel.riskRadar) {
      summaryBtn.title = `宽度 ${b.up}↑/${b.down}↓ · 风险 ${intel.riskRadar.score} · ${intel.regime.label}`;
      const badge = summaryBtn.querySelector(".tele-mini-val");
      if (badge) setTextIfChanged(badge, `${intel.regime.code} ${intel.riskRadar.score}`);
    }
  }

  // Overall Quote Freshness vs Local Connection (B2.4)
  const fresh = computeFreshness({
    asOf: markets?.asOf ?? markets?.updatedAt ?? null,
    status: markets?.status ?? null,
    localConnected,
    kind: "quote"
  });

  const statusText = document.getElementById("sourceStatus");
  const latEl = document.getElementById("feedLatency");
  const dot = document.getElementById("sseDot");
  if (dot) {
    dot.className = `pulse-dot status-${fresh.code}`;
  }
  if (statusText) {
    setTextIfChanged(statusText, fresh.label);
  }

  if (sources?.length) {
    const online = sources.filter((s) => s.ok && s.fresh).length;
    const bin = sources.find((s) => s.id === "binance-ticker" || s.id === "binance-ws");
    if (latEl) {
      const lat = bin?.latencyMs != null ? `${bin.latencyMs}ms` : `${online}/${sources.length}`;
      setTextIfChanged(latEl, lat);
    }
    const srcBtn = document.getElementById("sourcesDrawerBtn");
    if (srcBtn) {
      const asOfStr = fresh.asOf ? formatTimestamp(fresh.asOf, { tzMode, style: "time" }) : "未知";
      srcBtn.title = `本地连接: ${localConnected ? "在线" : "断开"} · 上游行情: ${fresh.label} (${asOfStr}) · 活跃源 ${online}/${sources.length}`;
    }

    const srcKey = sources.map((s) => `${s.id}:${s.ok}:${s.fresh}:${s.latencyMs}:${s.asOf || ""}:${s.status || ""}`).join("|") + `|${localConnected}|${fresh.code}`;
    if (srcKey !== lastSourcesKey) {
      lastSourcesKey = srcKey;
      const listEl = document.getElementById("sourceList");
      if (listEl) {
        const headerHtml = `
          <div class="src-summary-card">
            <div><span class="muted">本地连接</span> <strong class="${localConnected ? "up" : "down"}">${localConnected ? "已连通 (本机回环)" : "已断开"}</strong></div>
            <div><span class="muted">上游行情时效</span> ${freshnessBadgeHtml(fresh, tzMode)}</div>
          </div>
        `;
        listEl.innerHTML = headerHtml + sources
          .map((s) => {
            const sf = computeFreshness({
              asOf: s.asOf ?? s.updatedAt ?? null,
              status: s.status ?? (s.ok && s.fresh ? "live" : (s.ok ? "cached" : "offline")),
              localConnected,
              kind: s.id?.includes("fx") ? "fx" : s.id?.includes("news") ? "news" : "quote"
            });
            return `<div class="src-row ${s.ok && s.fresh ? "ok" : "fail"}">
              <div>
                <div>${esc(s.name)}</div>
                <div class="muted mono">${s.asOf ? `源时间 ${esc(formatTimestamp(s.asOf, { tzMode, style: "time" }))}` : (s.error ? esc(s.error) : "无源时间戳")}</div>
              </div>
              <div class="src-row-right">
                ${freshnessBadgeHtml(sf, tzMode)}
                <span class="mono muted">${s.latencyMs != null ? s.latencyMs + "ms" : "--"}</span>
              </div>
            </div>`;
          })
          .join("");
      }
    }
  }
}

// ── 1. LIVE DESK: Left Multi-Asset Quote Table (with Watchlist Groups & Explicit Edit Mode) ──
export function renderDeskQuotes({
  quotes,
  pins,
  watchlistGroups = [],
  activeGroupId = "all-pins",
  pinsEditMode = false,
  pinsLimit = 60,
  cat,
  filterText,
  activeSymbol,
  prevPrices
}) {
  const f = String(filterText || "").trim().toLowerCase();
  const pinSet = new Set(pins || []);
  const isPinsView = cat === "pins";
  const canReorder = isPinsView && pinsEditMode && !f && activeGroupId === "all-pins";

  const badge = document.getElementById("deskPinsBadge");
  if (badge) setTextIfChanged(badge, pinSet.size > 0 ? ` ${pinSet.size}` : "");

  const toolbar = document.getElementById("deskPinsToolbar");
  if (toolbar) toolbar.hidden = !isPinsView;

  const capEl = document.getElementById("pinsCapInfo");
  if (capEl) {
    setTextIfChanged(capEl, `${pinSet.size}/${pinsLimit}`);
    capEl.classList.toggle("tone-amber", pinSet.size >= pinsLimit);
  }

  const editBtn = document.getElementById("pinEditModeBtn");
  if (editBtn) {
    editBtn.classList.toggle("active", pinsEditMode);
    editBtn.setAttribute("aria-pressed", String(pinsEditMode));
    setTextIfChanged(editBtn, pinsEditMode ? "完成" : "编辑");
  }

  // Watchlist group strip (B7.3)
  const grpBar = document.getElementById("deskWatchGroups");
  if (grpBar) {
    grpBar.hidden = !isPinsView;
    if (isPinsView) {
      const grpBtns = [
        `<button type="button" class="wgrp-pill ${activeGroupId === "all-pins" ? "active" : ""}" data-wgrp="all-pins">全部自选 (${pinSet.size})</button>`,
        ...(watchlistGroups || []).map((g) => `
          <button type="button" class="wgrp-pill ${activeGroupId === g.id ? "active" : ""}" data-wgrp="${esc(g.id)}">
            <i class="wgrp-dot" style="background:${esc(g.color)}"></i>
            <span>${esc(g.name)}</span>
            <em class="mono">${(g.symbols || []).length}</em>
          </button>
        `),
        `<button type="button" class="wgrp-pill add" id="wgrpManageBtn" title="新建或管理自选分组">+ 分组</button>`
      ].join("");
      if (grpBar._lastHtml !== grpBtns) {
        grpBar.innerHTML = grpBtns;
        grpBar._lastHtml = grpBtns;
      }
    }
  }

  let list;
  if (isPinsView) {
    const byId = new Map(quotes.map((q) => [q.id, q]));
    let sourceIds = pins || [];
    if (activeGroupId && activeGroupId !== "all-pins") {
      const grp = (watchlistGroups || []).find((g) => g.id === activeGroupId);
      sourceIds = grp ? grp.symbols || [] : [];
    }
    list = sourceIds.map((id) => byId.get(id)).filter(Boolean);
    if (f) {
      list = list.filter((q) => `${q.id} ${q.symbol} ${q.futuresSymbol || ""} ${q.label}`.toLowerCase().includes(f));
    }
  } else {
    list = quotes.filter((q) => {
      if (cat !== "all" && q.group !== cat && !(q.groups || []).includes(cat)) return false;
      if (f) return `${q.id} ${q.symbol} ${q.futuresSymbol || ""} ${q.label}`.toLowerCase().includes(f);
      return true;
    });
  }

  const indexById = new Map(list.map((q, i) => [q.id, i]));
  setTextIfChanged(document.getElementById("deskCount"), `${list.length}`);

  const empty = document.getElementById("deskQuoteEmpty");
  empty.hidden = list.length > 0;
  if (!empty.hidden) {
    if (isPinsView && !f) {
      const msg = activeGroupId !== "all-pins" ? "该分组暂无标的，可从自选中移入或搜索添加" : "暂无自选关注标的";
      const emptyHtml = `<div>${esc(msg)}</div>
        <div class="pins-empty-actions">
          <button type="button" class="btn-chip" data-pin-add-focus="1">+ 搜索添加自选</button>
          ${activeGroupId === "all-pins" ? `<button type="button" class="btn-chip" data-pin-reset="1">恢复默认自选</button>` : ""}
        </div>`;
      if (empty._lastHtml !== emptyHtml) {
        empty.innerHTML = emptyHtml;
        empty._lastHtml = emptyHtml;
      }
    } else {
      const message = !quotes.length ? "等待行情…" : "没有匹配的标的";
      if (empty._lastHtml) empty._lastHtml = "";
      setTextIfChanged(empty, message);
    }
  }

  const body = document.getElementById("deskQuoteBody");
  body.classList.toggle("pins-mode", isPinsView);
  body.classList.toggle("pins-editing", isPinsView && pinsEditMode);

  reconcileKeyedRows(
    body,
    list,
    (q) => q.id,
    (q) => {
      const tr = document.createElement("tr");
      tr.className = "q-row";
      tr.dataset.deskSelect = q.id;
      tr.dataset.pinId = q.id;
      tr.innerHTML = `<td><div class="q-sym-cell">
          <span class="q-drag-handle" title="拖动调整自选顺序" aria-hidden="true">⋮⋮</span>
          <button type="button" class="q-pin-btn" data-toggle-pin="${esc(q.id)}" title="加入/取消自选" aria-label="自选切换">☆</button>
          <strong data-c="sym"></strong><span class="q-lbl" data-c="lbl"></span>
        </div></td>
        <td class="text-right"><strong data-c="price"></strong></td>
        <td class="text-right" data-c="chg"></td>
        <td class="text-right fund-cell">
          <span class="q-fund-val" data-c="fund"></span>
          <span class="q-pin-actions">
            <button type="button" class="q-act-btn" data-pin-move="-1" data-pin-id="${esc(q.id)}" title="上移" aria-label="上移">↑</button>
            <button type="button" class="q-act-btn" data-pin-move="1" data-pin-id="${esc(q.id)}" title="下移" aria-label="下移">↓</button>
            <button type="button" class="q-act-btn" data-pin-group="${esc(q.id)}" title="分配到自选分组" aria-label="分组">组</button>
            <button type="button" class="q-act-btn del" data-pin-remove="${esc(q.id)}" title="${activeGroupId !== "all-pins" ? "移出当前分组" : "移出自选"}" aria-label="移除">×</button>
          </span>
        </td>`;
      tr._cells = {
        pinBtn: tr.querySelector(".q-pin-btn"),
        sym: tr.querySelector('[data-c="sym"]'),
        lbl: tr.querySelector('[data-c="lbl"]'),
        price: tr.querySelector('[data-c="price"]'),
        chg: tr.querySelector('[data-c="chg"]'),
        fund: tr.querySelector('[data-c="fund"]'),
        upBtn: tr.querySelector('[data-pin-move="-1"]'),
        downBtn: tr.querySelector('[data-pin-move="1"]'),
        rmBtn: tr.querySelector("[data-pin-remove]")
      };
      return tr;
    },
    (tr, q) => {
      const idx = indexById.get(q.id) ?? 0;
      const tone = valueTone(q.changePercent);
      const isSel = activeSymbol === q.id || activeSymbol === q.futuresSymbol;
      const isPinned = pinSet.has(q.id);
      const fundCls = q.fundingRate == null ? "muted" : (q.fundingRate > 0.0003 ? "down" : q.fundingRate < 0 ? "up" : "muted");
      tr.classList.toggle("selected", isSel);
      tr.classList.toggle("is-pinned", isPinned);
      tr.draggable = canReorder;
      const c = tr._cells;
      setTextIfChanged(c.pinBtn, isPinned ? "★" : "☆");
      c.pinBtn.classList.toggle("active", isPinned);
      c.pinBtn.title = isPinned ? "移出自选" : "加入自选";
      if (c.upBtn) c.upBtn.disabled = !canReorder || idx === 0;
      if (c.downBtn) c.downBtn.disabled = !canReorder || idx === list.length - 1;
      if (c.rmBtn) {
        c.rmBtn.title = isPinsView && activeGroupId !== "all-pins" ? "移出当前分组（保留在全部自选）" : "移出自选";
      }
      setTextIfChanged(c.sym, q.symbol);
      setTextIfChanged(c.lbl, q.label);
      c.lbl.title = q.label || "";
      setTextIfChanged(c.price, fmtPrice(q.price, q));
      setTextIfChanged(c.chg, fmtPct(q.changePercent));
      setClassIfChanged(c.chg, `text-right ${tone}`);
      setTextIfChanged(c.fund, q.fundingRate != null ? `${(q.fundingRate * 100).toFixed(3)}%` : "--");
      setClassIfChanged(c.fund, `q-fund-val ${fundCls}`);
      flashCell(c.price, prevPrices?.get(q.id), q.price);
    }
  );
}

// ── 1. LIVE DESK: Center Header Bar (B2.1, B2.2, B2.4) ──
export function renderDeskHeader(q, pins, {
  pendingSymbol = "--",
  supportedIntervals = null,
  effectiveInterval = null,
  localConnected = true,
  tzMode = "local"
} = {}) {
  q ||= { symbol: pendingSymbol };
  setTextIfChanged(document.getElementById("deskSym"), q.futuresSymbol || q.symbol);
  const nameEl = document.getElementById("deskName");
  setTextIfChanged(nameEl, q.label || "");
  if (nameEl) nameEl.title = q.label || "";

  const tag = document.getElementById("deskSourceTag");
  if (tag) {
    if (q.sourceKind) {
      tag.hidden = false;
      tag.className = `tag ${q.sourceKind === "binance-tradfi" ? "tradfi" : q.sourceKind === "binance-perp" ? "perp" : "fx"}`;
      setTextIfChanged(tag, q.sourceKind === "binance-tradfi" ? "TRADFI PERP" : q.sourceKind === "binance-perp" ? "BINANCE PERP" : "FX 日频");
    } else {
      tag.hidden = true;
    }
  }

  setTextIfChanged(document.getElementById("deskPrice"), fmtPrice(q.price, q));
  const chgEl = document.getElementById("deskChange");
  const tone = valueTone(q.changePercent);
  setTextIfChanged(chgEl, fmtPct(q.changePercent));
  setClassIfChanged(chgEl, `desk-chg ${tone}`);

  // B2.1: Unified High / Low order ("24H 高 / 低")
  setTextIfChanged(document.getElementById("deskHL"), fmtHighLow(q));
  setTextIfChanged(document.getElementById("deskVol"), fmtUsd(q.quoteVolume));
  setTextIfChanged(document.getElementById("deskBasis"), q.basisPercent != null ? fmtPct(q.basisPercent, 3) : "--");
  setTextIfChanged(document.getElementById("deskFund"), fmtFundingPair(q.fundingRate, q.fundingRateAnnualized, q.fundingIntervalHours));
  setTextIfChanged(document.getElementById("deskFundCd"), fmtCountdown(q.nextFundingTime));

  // Quote freshness badge
  const freshEl = document.getElementById("deskQuoteFreshness");
  if (freshEl) {
    const f = computeFreshness({
      asOf: q.asOf ?? q.updatedAt ?? null,
      status: q.status ?? null,
      localConnected,
      kind: (q.sourceKind === "fx-fallback" || q.sourceKind === "fx-free") ? "fx" : "quote"
    });
    const html = freshnessBadgeHtml(f, tzMode);
    if (freshEl._lastHtml !== html) {
      freshEl.innerHTML = html;
      freshEl._lastHtml = html;
    }
  }

  // FX Daily-Only interval restriction banner & disabled buttons
  const allowed = Array.isArray(supportedIntervals) && supportedIntervals.length > 0
    ? new Set(supportedIntervals.map((s) => s.toLowerCase()))
    : null;
  const isDailyOnly = allowed && allowed.size === 1 && allowed.has("1d");
  const noticeEl = document.getElementById("deskIntervalNotice");
  if (noticeEl) {
    noticeEl.hidden = !isDailyOnly && !q._intervalNotice;
    if (q._intervalNotice) {
      setTextIfChanged(noticeEl, q._intervalNotice);
    } else if (isDailyOnly) {
      setTextIfChanged(noticeEl, "当前外汇兜底源仅提供日频参考汇率，已自动切换至 1D 并禁用分钟/小时周期");
    }
  }
  document.querySelectorAll("#deskIntervals .iv-btn").forEach((btn) => {
    const iv = btn.dataset.div;
    const unsupported = Boolean(allowed && !allowed.has(iv));
    btn.disabled = unsupported;
    btn.title = unsupported ? "当前数据源不支持该周期（仅提供日频汇率）" : `切换至 ${iv.endsWith("m") ? iv : iv.toUpperCase()} 周期`;
    if (effectiveInterval) {
      btn.classList.toggle("active", iv === effectiveInterval);
    }
  });

  const pinBtn = document.getElementById("deskPinBtn");
  if (pinBtn) {
    const isPinned = pins.includes(q.id);
    pinBtn.classList.toggle("active", isPinned);
    pinBtn.setAttribute("aria-pressed", String(isPinned));
    pinBtn.innerHTML = iconHtml(isPinned ? "starFilled" : "star");
    pinBtn.title = isPinned ? "移出自选" : "加入自选";
  }
}

// ── 1. LIVE DESK: L2 Order Book (Centered on Best Ask / Best Bid) + Live Tape + Derivatives ──
export function renderMicrostructure(data, drawOiFn, { tzMode = "local", localConnected = true, obExpanded = false, depthOnly = false } = {}) {
  const obAsks = document.getElementById("obAsks");
  const obBids = document.getElementById("obBids");
  const obMid = document.getElementById("obMid");
  const obSpread = document.getElementById("obSpread");
  const obFreshEl = document.getElementById("obFreshness");
  const tapeBody = document.getElementById("liveTapeBody");

  const q = data?.quote || null;
  const ob = data?.orderBook || null;

  if (obFreshEl) {
    const mf = computeFreshness({
      asOf: data?.asOf ?? data?.updatedAt ?? q?.asOf ?? q?.updatedAt ?? null,
      status: data?.status ?? (data?.supported === false ? "delayed" : null),
      localConnected,
      kind: data?.supported === false ? "fx" : "micro"
    });
    const html = freshnessBadgeHtml(mf, tzMode, { compact: true });
    if (obFreshEl._lastHtml !== html) {
      obFreshEl.innerHTML = html;
      obFreshEl._lastHtml = html;
    }
  }

  if (ob && Array.isArray(ob.asks) && Array.isArray(ob.bids)) {
    setTextIfChanged(obSpread, `SPREAD ${ob.spreadBps} bps`);
    setTextIfChanged(document.getElementById("obBidPct"), `${ob.bidRatioPct}%`);
    setTextIfChanged(document.getElementById("obAskPct"), `${ob.askRatioPct}%`);
    const fill = document.getElementById("obBidFill");
    if (fill) fill.style.width = `${ob.bidRatioPct}%`;

    // Determine visible depth dynamically so best ask & best bid are ALWAYS visible (B6.2)
    const availAskH = obAsks?.clientHeight || 110;
    const rowH = 20;
    const autoLevels = Math.max(3, Math.min(8, Math.floor(availAskH / rowH)));
    const depthCount = obExpanded ? Math.min(10, Math.max(autoLevels, 8)) : Math.max(5, autoLevels);

    // Asks from farthest -> nearest (last element is best ask, anchored right above mid bar)
    const sortedAsks = [...ob.asks].sort((a, b) => Number(b.price) - Number(a.price));
    const asksShow = sortedAsks.slice(-depthCount);
    // Bids from nearest -> farthest (first element is best bid, anchored right below mid bar)
    const sortedBids = [...ob.bids].sort((a, b) => Number(b.price) - Number(a.price));
    const bidsShow = sortedBids.slice(0, depthCount);

    const maxT = Math.max(
      ...asksShow.map((r) => Number(r.total) || 0),
      ...bidsShow.map((r) => Number(r.total) || 0),
      1e-9
    );

    obAsks.innerHTML = `<div class="ob-rows-inner asks-anchor">${asksShow
      .map((r, i) => {
        const isBest = i === asksShow.length - 1;
        return `<div class="ob-row ask${isBest ? " is-best" : ""}">
          <div class="ob-depth" style="width:${Math.min(100, (r.total / maxT) * 100).toFixed(1)}%"></div>
          <span class="down">${fmtPrice(r.price, q)}</span>
          <span>${fmtQuantity(r.qty)}</span>
          <span class="muted">${fmtQuantity(r.total)}</span>
        </div>`;
      })
      .join("")}</div>`;

    const lastPrice = q?.price ?? ob.bestBid;
    const lastTone = valueTone(q?.changePercent);
    const bestAsk = ob.bestAsk ?? asksShow[asksShow.length - 1]?.price;
    const bestBid = ob.bestBid ?? bidsShow[0]?.price;
    obMid.innerHTML = `
      <div class="ob-mid-main">
        <span class="ob-mid-lbl">最新</span>
        <strong class="${lastTone}">${fmtPrice(lastPrice, q)}</strong>
        ${q?.markPrice != null ? `<span class="muted ob-mid-mark">标记 ${fmtPrice(q.markPrice, q)}</span>` : ""}
      </div>
      <div class="ob-mid-bbo muted mono">
        <span>卖一 <em class="down">${fmtPrice(bestAsk, q)}</em></span>
        <span>买一 <em class="up">${fmtPrice(bestBid, q)}</em></span>
      </div>
    `;

    obBids.innerHTML = `<div class="ob-rows-inner bids-anchor">${bidsShow
      .map((r, i) => {
        const isBest = i === 0;
        return `<div class="ob-row bid${isBest ? " is-best" : ""}">
          <div class="ob-depth" style="width:${Math.min(100, (r.total / maxT) * 100).toFixed(1)}%"></div>
          <span class="up">${fmtPrice(r.price, q)}</span>
          <span>${fmtQuantity(r.qty)}</span>
          <span class="muted">${fmtQuantity(r.total)}</span>
        </div>`;
      })
      .join("")}</div>`;
  } else {
    const message = !data ? "加载盘口中…" : data.supported ? "暂无盘口数据" : "FX 日频参考源无盘口深度";
    obAsks.innerHTML = `<div class="empty-msg">${message}</div>`;
    obBids.textContent = "";
    obMid.innerHTML = `<div class="ob-mid-main"><strong>${fmtPrice(q?.price, q)}</strong></div>`;
    setTextIfChanged(obSpread, data?.supported === false ? "FX 日频" : "SPREAD --");
    setTextIfChanged(document.getElementById("obBidPct"), "--");
    setTextIfChanged(document.getElementById("obAskPct"), "--");
    const fill = document.getElementById("obBidFill");
    if (fill) fill.style.width = "50%";
  }

  if (depthOnly) return;

  // Live Trade Tape (unified timezone & precision, zero column collision)
  const trades = data?.trades || [];
  const buys = trades.filter((t) => t.side === "buy").length;
  setTextIfChanged(document.getElementById("tapeStats"), trades.length ? `买 ${buys} / 卖 ${trades.length - buys}` : "--");
  tapeBody.innerHTML = trades
    .slice(0, 26)
    .map((t) => {
      const tm = formatTimestamp(t.time, { tzMode, style: "time" });
      return `<div class="tape-r ${t.whale ? "whale" : ""}">
        <span class="muted">${esc(tm)}</span>
        <span class="${t.side === "buy" ? "up" : "down"}">${fmtPrice(t.price, q)}</span>
        <span>${fmtQuantity(t.qty)}</span>
        <span class="${t.whale ? "tone-amber" : "muted"}">${fmtUsd(t.usd)}</span>
      </div>`;
    })
    .join("") || `<div class="empty-msg">${data ? "无逐笔成交流" : "加载成交中…"}</div>`;

  // Derivatives Sentiment & OI
  setTextIfChanged(document.getElementById("sentOIVal"), data?.openInterest?.openInterestUsd ? `OI ${fmtUsd(data.openInterest.openInterestUsd)}` : "OI --");
  const s = data?.sentiment;
  const setRatio = (valId, barId, pct, ratio, suffix = "") => {
    const vEl = document.getElementById(valId);
    const bEl = document.getElementById(barId);
    if (!vEl || !bEl) return;
    if (pct == null) { vEl.textContent = "N/A"; bEl.style.width = "50%"; return; }
    vEl.innerHTML = `<span class="${pct >= 50 ? "up" : "down"}">${pct}%</span> <span class="muted">(${ratio}${suffix})</span>`;
    bEl.style.width = `${Math.max(4, Math.min(96, pct))}%`;
  };
  setRatio("sentTopVal", "sentTopBar", s?.topLongPct, s?.topRatio);
  setRatio("sentGlobVal", "sentGlobBar", s?.globalLongPct, s?.globalRatio);
  setRatio("sentTakerVal", "sentTakerBar", s?.takerBuyPct, s?.takerBuySellRatio);
  drawOiFn?.(document.getElementById("oiSparkCanvas"), s?.oiSeries || []);
}

export function renderDeskQuickStats(stats) {
  const qs = document.getElementById("deskQuickStats");
  if (!qs) return;
  if (!stats) {
    qs.textContent = "";
    return;
  }
  const lowHist = stats.coverage && (!stats.coverage.sufficient1y || !stats.coverage.sufficientSma200);
  const ma200Val = stats.distanceSma200 != null ? fmtPct(stats.distanceSma200 * 100, 1) : "--";
  const ma200Cls = valueTone(stats.distanceSma200);
  qs.innerHTML = `
    <div class="qs-cell"><span class="muted">${lowHist ? "区间分位*" : "1Y分位"}</span><strong>${stats.rangePosition}%</strong></div>
    <div class="qs-cell"><span class="muted">距高回撤</span><strong class="down">-${(stats.currentDrawdown * 100).toFixed(1)}%</strong></div>
    <div class="qs-cell"><span class="muted">MA200偏离</span><strong class="${ma200Cls}">${ma200Val}</strong></div>
    <div class="qs-cell"><span class="muted">年化波动</span><strong>${(stats.annualVol * 100).toFixed(0)}%${lowHist ? ' <span class="tag">历史不足</span>' : ""}</strong></div>
  `;
}

// ── 1. LIVE DESK: Right Column (Independent Cockpit Wire + Risk + Dynamic Radar) ──
const rightRenderCache = {
  intelUpdatedAt: null,
  newsVersion: null,
  radarKey: null
};

export function resetDeskRightCache() {
  rightRenderCache.intelUpdatedAt = null;
  rightRenderCache.newsVersion = null;
  rightRenderCache.radarKey = null;
}

export function renderDeskRight({
  intel,
  markets,
  deskNews,
  rightTab,
  tzMode = "local",
  localConnected = true,
  readNewsIds = new Set(),
  showOriginal = false
}) {
  if (intel && intel.updatedAt !== rightRenderCache.intelUpdatedAt) {
    rightRenderCache.intelUpdatedAt = intel.updatedAt;
    setTextIfChanged(document.getElementById("riskLevelTag"), `${intel.riskRadar.score} · ${intel.riskRadar.level}`);
    document.getElementById("riskRadar").innerHTML = intel.riskRadar.dimensions
      .map((d) => {
        const cls = d.score >= 68 ? "high" : d.score <= 38 ? "low" : "";
        return `<div class="radar-row">
          <span>${esc(d.label)}</span>
          <div class="radar-bar"><div class="radar-fill ${cls}" style="width:${d.score}%"></div></div>
          <strong class="num">${d.score}</strong>
        </div>`;
      })
      .join("");

    document.getElementById("overviewSectorHeat").innerHTML = (intel.sectors || [])
      .slice(0, 8)
      .map((s) => {
        const tone = valueTone(s.avgChangePct);
        const tint = Math.min(26, 8 + Math.abs(s.avgChangePct) * 6);
        const bg = tone === "neutral"
          ? "var(--bg-elev)"
          : `color-mix(in srgb, var(${tone === "up" ? "--up" : "--down"}) ${tint.toFixed(0)}%, transparent)`;
        return `<div class="tm-tile" style="background:${bg}" data-desk-cat="${esc(s.group)}">
          <span>${esc(s.group.toUpperCase())}</span>
          <strong class="${tone}">${fmtPct(s.avgChangePct)}</strong>
        </div>`;
      })
      .join("");
  }

  if (deskNews) {
    const newsFresh = computeFreshness({
      asOf: deskNews.asOf ?? deskNews.updatedAt ?? null,
      status: deskNews.status ?? null,
      localConnected,
      kind: "news"
    });
    const newsVer = `${deskNews.updatedAt || ""}:${deskNews.total || 0}:${deskNews.items?.[0]?.id || ""}:${showOriginal}:${readNewsIds.size}:${tzMode}:${newsFresh.code}`;
    if (newsVer !== rightRenderCache.newsVersion) {
      rightRenderCache.newsVersion = newsVer;
      setTextIfChanged(document.getElementById("deskNewsCount"), `${deskNews.total ?? (deskNews.items || []).length}条`);
      const nfEl = document.getElementById("deskNewsFreshness");
      if (nfEl) nfEl.innerHTML = freshnessBadgeHtml(newsFresh, tzMode, { compact: true });

      const listEl = document.getElementById("overviewNews");
      const prevScroll = listEl ? listEl.scrollTop : 0;
      if (listEl) {
        listEl.innerHTML = (deskNews.items || [])
          .slice(0, 28)
          .map((i) => newsItemHtml(i, true, null, { tzMode, isRead: readNewsIds.has(i.id), showOriginal }))
          .join("") || '<div class="empty-msg">暂无快讯</div>';
        listEl.scrollTop = prevScroll;
      }
    }
  }

  if (markets || intel) {
    if (markets) {
      const totalPerps = resolveTotalPerpetuals(markets);
      setTextIfChanged(document.getElementById("universeCount"), totalPerps ? `${totalPerps} 合约` : "全部合约");
    }
    const body = document.getElementById("rightRadarBody");
    const tm = markets?.topMovers || {};
    const fe = markets?.fundingExtremes || {};

    if (rightTab === "calendar" && intel?.calendar) {
      const calKey = `calendar:${intel.calendar.updatedAt || ""}:${intel.calendar.events?.length || 0}:${tzMode}`;
      if (calKey === rightRenderCache.radarKey) return;
      rightRenderCache.radarKey = calKey;
      const nowMs = Date.now();
      const noticeHtml = intel.calendar.notice
        ? `<div class="brief-item muted" style="border-left-color:var(--border-strong)">${esc(intel.calendar.notice)}</div>`
        : "";
      body.innerHTML = noticeHtml + intel.calendar.events
        .map((ev) => {
          const isPast = Boolean(ev.past) || (Number.isFinite(ev.timestamp) && ev.timestamp < nowMs);
          const when = Number.isFinite(ev.timestamp)
            ? formatTimestamp(ev.timestamp, { tzMode, style: "mdhm" })
            : [String(ev.date || "").slice(5), ev.time].filter(Boolean).join(" ");
          const extras = [];
          if (ev.forecast) extras.push(`预测${ev.forecast}`);
          if (ev.previous) extras.push(`前值${ev.previous}`);
          const right = extras.length ? `${when} · ${extras.join(" ")}` : when;
          return `<div class="radar-table-row ${isPast ? "is-past" : ""}">
            <span><span class="tag ${ev.impact === "high" ? "high" : ""}">${esc(ev.country)}</span> ${esc(ev.title)}${isPast ? ' <span class="muted">(已公布)</span>' : ""}</span>
            <span class="muted">${esc(right)}</span>
          </div>`;
        }).join("");
      return;
    }

    if (rightTab === "brief" && intel?.briefing) {
      const briefKey = `brief:${intel.updatedAt || ""}`;
      if (briefKey === rightRenderCache.radarKey) return;
      rightRenderCache.radarKey = briefKey;
      body.innerHTML = intel.briefing.map((b) => `<div class="brief-item">${esc(b)}</div>`).join("");
      return;
    }

    if (!markets) return;
    const moversKey = `${rightTab}:${markets.updatedAt || ""}`;
    if (moversKey === rightRenderCache.radarKey) return;
    rightRenderCache.radarKey = moversKey;

    if (rightTab === "gainers") {
      body.innerHTML = (tm.gainers || [])
        .map((m) => `<div class="radar-table-row" data-desk-select="${esc(m.futuresSymbol || m.id)}">
          <span><strong class="tone-amber">${esc(m.symbol)}</strong> <span class="muted">${fmtUsd(m.quoteVolume)}</span></span>
          <span>${fmtPrice(m.price, m)} <strong class="${valueTone(m.changePercent)}" style="margin-left:6px">${fmtPct(m.changePercent)}</strong></span>
        </div>`).join("");
    } else if (rightTab === "losers") {
      body.innerHTML = (tm.losers || [])
        .map((m) => `<div class="radar-table-row" data-desk-select="${esc(m.futuresSymbol || m.id)}">
          <span><strong class="tone-amber">${esc(m.symbol)}</strong> <span class="muted">${fmtUsd(m.quoteVolume)}</span></span>
          <span>${fmtPrice(m.price, m)} <strong class="${valueTone(m.changePercent)}" style="margin-left:6px">${fmtPct(m.changePercent)}</strong></span>
        </div>`).join("");
    } else if (rightTab === "funding") {
      const list = [...(fe.highest || []).slice(0, 4), ...(fe.lowest || []).slice(0, 4)];
      body.innerHTML = list
        .map((m) => `<div class="radar-table-row" data-desk-select="${esc(m.futuresSymbol || m.id)}">
          <strong class="tone-amber">${esc(m.symbol)}</strong>
          <span class="${m.fundingRate >= 0 ? "down" : "up"}">${fmtFunding(m.fundingRate)} (年化 ${m.fundingRateAnnualized ?? "--"}%)</span>
        </div>`).join("");
    } else if (rightTab === "volume") {
      body.innerHTML = (tm.volumeLeaders || [])
        .map((m) => `<div class="radar-table-row" data-desk-select="${esc(m.futuresSymbol || m.id)}">
          <span><strong class="tone-amber">${esc(m.symbol)}</strong> <span class="${valueTone(m.changePercent)}">${fmtPct(m.changePercent)}</span></span>
          <strong>${fmtUsd(m.quoteVolume)}</strong>
        </div>`).join("");
    }
  }
}

// ── 2. Market Matrix Workspace (Sticky Symbol Column, Header Sort, Column Toggle, Sparkline, Groups) ──
export const MATRIX_COLUMNS = Object.freeze([
  { id: "symbol", label: "代码", sortable: true, sticky: true, align: "left", locked: true },
  { id: "label", label: "名称", sortable: true, align: "left" },
  { id: "group", label: "分类", sortable: true, align: "left" },
  { id: "price", label: "最新价", sortable: true, align: "right" },
  { id: "changePercent", label: "24H涨跌", sortable: true, align: "right" },
  { id: "spark", label: "走势", sortable: false, align: "center" },
  { id: "range", label: "24H位置", sortable: false, align: "center" },
  { id: "hl", label: "24H 高 / 低", sortable: false, align: "right" },
  { id: "quoteVolume", label: "24H成交额", sortable: true, align: "right" },
  { id: "fundingRate", label: "资金费率 (年化)", sortable: true, align: "right" },
  { id: "basisPercent", label: "基差", sortable: true, align: "right" },
  { id: "source", label: "来源", sortable: false, align: "left" }
]);

export function sortMatrixQuotes(quotes, sortKey, sortDir = "desc") {
  if (!sortKey || sortKey === "default") return quotes;
  const mul = sortDir === "asc" ? 1 : -1;
  const numCmp = (av, bv) => {
    const aOk = av !== null && av !== undefined && Number.isFinite(Number(av));
    const bOk = bv !== null && bv !== undefined && Number.isFinite(Number(bv));
    if (!aOk && !bOk) return 0;
    if (!aOk) return 1; // Always keep missing values at bottom
    if (!bOk) return -1;
    return (Number(av) - Number(bv)) * mul;
  };
  return [...quotes].sort((a, b) => {
    if (sortKey === "symbol") return String(a.symbol || "").localeCompare(String(b.symbol || "")) * mul;
    if (sortKey === "label") return String(a.label || "").localeCompare(String(b.label || ""), "zh-CN") * mul;
    if (sortKey === "group") return String(a.group || "").localeCompare(String(b.group || "")) * mul;
    return numCmp(a[sortKey], b[sortKey]);
  });
}

export function renderMarketMatrix({
  quotes,
  pins = [],
  watchlistGroups = [],
  filter,
  search,
  sortKey = "default",
  sortDir = "desc",
  hiddenCols = [],
  prevPrices
}) {
  const qLower = String(search || "").trim().toLowerCase();
  const pinSet = new Set(pins || []);
  const hiddenSet = new Set(hiddenCols || []);

  // Resolve watchlist group filter if filter starts with "wgrp:" or equals "pins"
  let groupSymbolSet = null;
  if (filter === "pins") {
    groupSymbolSet = pinSet;
  } else if (typeof filter === "string" && filter.startsWith("wgrp:")) {
    const gid = filter.slice(5);
    const grp = (watchlistGroups || []).find((g) => g.id === gid);
    groupSymbolSet = new Set(grp?.symbols || []);
  }

  let list = quotes.filter((q) => {
    if (groupSymbolSet) {
      if (!groupSymbolSet.has(q.id)) return false;
    } else if (filter && filter !== "all" && q.group !== filter && !(q.groups || []).includes(filter)) {
      return false;
    }
    if (qLower) {
      const hay = `${q.id} ${q.symbol} ${q.futuresSymbol || ""} ${q.label} ${q.enLabel || ""}`.toLowerCase();
      return hay.includes(qLower);
    }
    return true;
  });

  list = sortMatrixQuotes(list, sortKey, sortDir);

  setTextIfChanged(document.getElementById("marketCountLabel"), `${list.length} 标的`);
  const maxVol = Math.max(1, ...list.map((q) => q.quoteVolume || 0));

  const container = document.getElementById("marketMatrix");
  const colVisKey = `${Array.from(hiddenSet).sort().join(",")}|${sortKey}|${sortDir}`;
  let tbody = container.querySelector("tbody[data-matrix-body]");
  if (!tbody || container.dataset.colVisKey !== colVisKey) {
    container.dataset.colVisKey = colVisKey;
    const theadHtml = MATRIX_COLUMNS.map((col) => {
      const isHidden = !col.locked && hiddenSet.has(col.id);
      const isSorted = sortKey === col.id;
      const arrow = isSorted ? (sortDir === "asc" ? " ↑" : " ↓") : "";
      const cls = [
        col.align === "right" ? "text-right" : col.align === "center" ? "text-center" : "",
        col.sticky ? "sticky-col" : "",
        col.sortable ? "sortable-th" : "",
        isSorted ? "is-sorted" : ""
      ].filter(Boolean).join(" ");
      return `<th class="${cls}" ${col.sortable ? `data-matrix-sort="${col.id}"` : ""} ${isHidden ? "hidden" : ""}>${esc(col.label)}${arrow}</th>`;
    }).join("");

    container.innerHTML = `<table class="bbg-table matrix-table">
      <thead><tr>${theadHtml}</tr></thead>
      <tbody data-matrix-body="1"></tbody>
    </table>`;
    tbody = container.querySelector("tbody[data-matrix-body]");
  }

  reconcileKeyedRows(
    tbody,
    list,
    (q) => q.id,
    (q) => {
      const tr = document.createElement("tr");
      tr.className = "clickable";
      tr.dataset.open = q.id;
      tr.innerHTML = `
        <td class="sticky-col" data-col="symbol"><div class="m-sym-wrap"><button type="button" class="q-pin-btn" data-toggle-pin="${esc(q.id)}" title="加入/取消自选">☆</button><strong class="tone-amber" data-m="sym"></strong></div></td>
        <td data-col="label" data-m="lbl"></td>
        <td class="muted" data-col="group" data-m="grp"></td>
        <td class="text-right" data-col="price"><strong data-m="price"></strong></td>
        <td class="text-right" data-col="changePercent" data-m="chg"></td>
        <td class="text-center" data-col="spark" data-m="spark"></td>
        <td class="range-cell" data-col="range" data-m="rng"></td>
        <td class="text-right muted" data-col="hl" data-m="hl"></td>
        <td class="text-right vol-cell" data-col="quoteVolume"><div class="vol-bg" data-m="volbg"></div><span class="vol-val" data-m="volval"></span></td>
        <td class="text-right" data-col="fundingRate" data-m="fund"></td>
        <td class="text-right muted" data-col="basisPercent" data-m="basis"></td>
        <td data-col="source" data-m="src"></td>`;
      tr._cells = {
        pinBtn: tr.querySelector(".q-pin-btn"),
        sym: tr.querySelector('[data-m="sym"]'),
        lbl: tr.querySelector('[data-m="lbl"]'),
        grp: tr.querySelector('[data-m="grp"]'),
        price: tr.querySelector('[data-m="price"]'),
        chg: tr.querySelector('[data-m="chg"]'),
        spark: tr.querySelector('[data-m="spark"]'),
        rng: tr.querySelector('[data-m="rng"]'),
        hl: tr.querySelector('[data-m="hl"]'),
        volbg: tr.querySelector('[data-m="volbg"]'),
        volval: tr.querySelector('[data-m="volval"]'),
        fund: tr.querySelector('[data-m="fund"]'),
        basis: tr.querySelector('[data-m="basis"]'),
        src: tr.querySelector('[data-m="src"]'),
        cols: Array.from(tr.querySelectorAll("td[data-col]")),
        lastSrcKind: ""
      };
      return tr;
    },
    (tr, q) => {
      const c = tr._cells;
      for (const td of c.cols) {
        const colId = td.dataset.col;
        td.hidden = colId !== "symbol" && hiddenSet.has(colId);
      }

      const tone = valueTone(q.changePercent);
      const fundCls = q.fundingRate == null ? "muted" : (q.fundingRate > 0.0003 ? "down" : q.fundingRate < 0 ? "up" : "neutral");
      const volPct = q.quoteVolume ? Math.min(100, Math.round((Math.log10(q.quoteVolume + 1) / Math.log10(maxVol + 1)) * 100)) : 0;
      const isPinned = pinSet.has(q.id);
      if (c.pinBtn) {
        setTextIfChanged(c.pinBtn, isPinned ? "★" : "☆");
        c.pinBtn.classList.toggle("active", isPinned);
        c.pinBtn.title = isPinned ? "移出自选" : "加入自选";
      }

      setTextIfChanged(c.sym, q.symbol);
      setTextIfChanged(c.lbl, q.label);
      setTextIfChanged(c.grp, String(q.group || "").toUpperCase());
      setTextIfChanged(c.price, fmtPrice(q.price, q));
      setTextIfChanged(c.chg, fmtPct(q.changePercent));
      setClassIfChanged(c.chg, `text-right ${tone}`);

      const sparkHtml = miniSparkSvg(q);
      if (c.spark._lastHtml !== sparkHtml) {
        c.spark.innerHTML = sparkHtml;
        c.spark._lastHtml = sparkHtml;
      }

      const rngHtml = rangeBarHtml(q);
      if (c.rng._lastHtml !== rngHtml) {
        c.rng.innerHTML = rngHtml;
        c.rng._lastHtml = rngHtml;
      }

      setTextIfChanged(c.hl, fmtHighLow(q));
      const volWidth = `${volPct}%`;
      if (c.volbg.style.width !== volWidth) c.volbg.style.width = volWidth;
      setTextIfChanged(c.volval, fmtUsd(q.quoteVolume));
      setTextIfChanged(c.fund, fmtFundingPair(q.fundingRate, q.fundingRateAnnualized));
      setClassIfChanged(c.fund, `text-right ${fundCls}`);
      setTextIfChanged(c.basis, q.basisPercent != null ? fmtPct(q.basisPercent, 3) : "--");
      if (c.lastSrcKind !== (q.sourceKind || "")) {
        c.src.innerHTML = sourceTagHtml(q);
        c.lastSrcKind = q.sourceKind || "";
      }
      flashCell(c.price, prevPrices?.get(q.id), q.price);
    }
  );
}

// ── 3. Split-Pane News Wire + Story Inspector (B4 + B7.4) ──
function newsImportanceTier(item) {
  if (item.breaking || Number(item.impactScore) >= 75) return { code: "breaking", label: "突发", cls: "high" };
  if (item.impact === "high" || Number(item.impactScore) >= 60) return { code: "important", label: "重要", cls: "tradfi" };
  return { code: "normal", label: "常规", cls: "" };
}

function newsDisplayTitle(item, showOriginal = false) {
  if (showOriginal && item.titleOriginal) return item.titleOriginal;
  return item.title || item.titleOriginal || "(无标题)";
}

function newsTimeLabel(item, tzMode = "local") {
  if (item.publicationDay) return item.publicationDay;
  if (item.publishedAt) return timeAgo(item.publishedAt);
  return "--";
}

function newsPublicationFull(item, tzMode = "local") {
  if (item.publicationDay) return item.publicationDay;
  return formatTimestamp(item.publishedAt, { tzMode, style: "full" });
}

function newsSourcesList(item) {
  if (Array.isArray(item.sources) && item.sources.length > 0) {
    return item.sources.map((s) => ({
      name: typeof s === "string" ? s : (s.name || s.sourceName || "来源"),
      link: typeof s === "string" ? safeHref(item.link) : safeHref(s.link || s.url || item.link)
    }));
  }
  return [{ name: item.sourceName || "快讯源", link: safeHref(item.link) }];
}

export function newsItemHtml(item, compact = false, selectedId = null, { tzMode = "local", isRead = false, showOriginal = false, subHit = null } = {}) {
  const tier = newsImportanceTier(item);
  const title = newsDisplayTitle(item, showOriginal);
  const sources = newsSourcesList(item);
  const srcLabel = sources.length > 1 ? `${sources[0].name} +${sources.length - 1}` : sources[0].name;
  const rel = (item.related || [])
    .slice(0, compact ? 2 : 3)
    .map((r) => `<span class="rel-chip" data-desk-select="${esc(r.id)}">${esc(r.symbol)}</span>`)
    .join("");
  const unreadDot = subHit && !isRead ? `<i class="nw-unread-dot" title="命中订阅：${esc(subHit.hitTerms.join(", "))}"></i>` : "";

  return `<article class="news-wire-row tier-${tier.code} ${item.id === selectedId ? "active" : ""} ${isRead ? "is-read" : ""}" data-news-select="${esc(item.id)}">
    <span class="nw-time" title="${esc(newsPublicationFull(item, tzMode))}">${esc(newsTimeLabel(item, tzMode))}</span>
    <span class="nw-src" title="${esc(sources.map((s) => s.name).join(" / "))}">${esc(srcLabel)}</span>
    <span class="nw-cat"><span class="tag ${tier.cls}">${tier.label}</span></span>
    <div class="nw-body">
      ${unreadDot}<a class="nw-title" href="${esc(safeHref(item.link))}" target="_blank" rel="noopener noreferrer" title="${esc(title)}">${esc(title)}</a>
    </div>
    <div class="nw-rels">${rel}</div>
    <button type="button" class="nw-star" data-save-rq="${esc(item.id)}" title="加入阅读队列" aria-label="加入阅读队列">${iconHtml("bookmark", "svg-ico-xs")}</button>
  </article>`;
}

export function renderNewsWorkspace({
  news,
  selectedId,
  quotes = [],
  tzMode = "local",
  localConnected = true,
  showOriginal = false,
  importanceFilter = "all",
  subscriptions = [],
  readIds = new Set(),
  subMatchMap = new Map(),
  unreadSubCount = 0,
  pendingNewCount = 0,
  lastError = ""
}) {
  if (!news) return;

  const fresh = computeFreshness({
    asOf: news.asOf ?? news.updatedAt ?? null,
    status: news.status ?? null,
    localConnected,
    kind: "news"
  });

  const countEl = document.getElementById("newsCountLabel");
  if (countEl) {
    const updText = news.updatedAt ? formatTimestamp(news.updatedAt, { tzMode, style: "time" }) : "--";
    setTextIfChanged(countEl, `${news.total ?? (news.items || []).length} 条 · 更新 ${updText}${lastError ? " (缓存保留)" : ""}`);
  }
  const freshEl = document.getElementById("newsFreshness");
  if (freshEl) freshEl.innerHTML = freshnessBadgeHtml(fresh, tzMode);

  // "有新内容" non-intrusive banner (B4.1)
  const newBanner = document.getElementById("newsNewBanner");
  if (newBanner) {
    newBanner.hidden = pendingNewCount <= 0;
    if (pendingNewCount > 0) {
      newBanner.innerHTML = `<span>有 <strong>${pendingNewCount}</strong> 条新快讯到达</span><button type="button" class="btn-micro" id="newsApplyNewBtn">查看最新</button>`;
    }
  }

  // Subscription chips bar (B7.4)
  const subBar = document.getElementById("newsSubChips");
  if (subBar) {
    const chips = (subscriptions || []).map((kw) => `
      <span class="sub-chip">${esc(kw)}<button type="button" class="sub-chip-rm" data-news-unsub="${esc(kw)}" aria-label="移除订阅 ${esc(kw)}">×</button></span>
    `).join("");
    const badge = unreadSubCount > 0 ? `<span class="tag high">订阅未读 ${unreadSubCount}</span>` : "";
    subBar.innerHTML = badge + (chips || `<span class="muted">暂无关键词订阅</span>`);
  }

  const allItems = news.items || [];
  const filteredItems = allItems.filter((item) => {
    const tier = newsImportanceTier(item);
    if (importanceFilter === "breaking") return tier.code === "breaking";
    if (importanceFilter === "important") return tier.code === "breaking" || tier.code === "important";
    return true;
  });

  // Breaking rail
  const brkEl = document.getElementById("breakingRail");
  if (brkEl) {
    brkEl.innerHTML = (news.breaking || [])
      .map((b) => `<div class="breaking-card" data-news-select="${esc(b.id)}">
        <div class="brk-meta"><span class="tag high">突发</span><span class="muted">${esc(b.sourceName)} · ${esc(newsTimeLabel(b, tzMode))}</span></div>
        <a href="${esc(safeHref(b.link))}" target="_blank" rel="noopener noreferrer">${esc(newsDisplayTitle(b, showOriginal))}</a>
      </div>`).join("");
  }

  // Preserve scroll position & selected story (B4.1 / B4.4)
  const listEl = document.getElementById("newsFeedList");
  const prevScrollTop = listEl ? listEl.scrollTop : 0;
  const active = filteredItems.find((i) => i.id === selectedId) || allItems.find((i) => i.id === selectedId) || filteredItems[0];

  if (listEl) {
    listEl.innerHTML = filteredItems
      .map((i) => newsItemHtml(i, false, active?.id, {
        tzMode,
        isRead: readIds.has(i.id),
        showOriginal,
        subHit: subMatchMap.get(i.id) || null
      }))
      .join("") || `<div class="empty-msg">暂无匹配新闻</div>`;
    listEl.scrollTop = prevScrollTop;
  }

  const body = document.getElementById("newsInspectorBody");
  if (!active) {
    body.innerHTML = `<div class="empty-msg">暂无快讯</div>`;
    return;
  }

  const tier = newsImportanceTier(active);
  const sources = newsSourcesList(active);
  const byId = new Map(quotes.map((q) => [q.id, q]));
  const relQuotes = (active.related || []).map((r) => byId.get(r.id)).filter(Boolean);
  const displayTitle = newsDisplayTitle(active, showOriginal);

  body.innerHTML = `
    <div class="insp-tags">
      <span class="tag ${tier.cls}">${tier.label} · IMPACT ${esc(active.impactScore ?? "--")}</span>
      <span class="tag">${esc(String(active.group || "").toUpperCase())}</span>
      <span class="muted">${esc(newsPublicationFull(active, tzMode))}</span>
    </div>
    <h3 class="insp-title">${esc(displayTitle)}</h3>
    ${active.summary && active.summary !== active.title ? `<p class="insp-summary">${esc(active.summary)}</p>` : ""}
    ${active.titleOriginal && active.titleOriginal !== active.title ? `
      <div class="insp-orig-box">
        <div class="insp-orig-head">
          <strong>${showOriginal ? "中文译文" : "原始标题"}</strong>
          <button type="button" class="btn-micro" data-toggle-news-lang="1">${showOriginal ? "切回译文" : "查看原文标题"}</button>
        </div>
        <div>${esc(showOriginal ? active.title : active.titleOriginal)}</div>
      </div>
    ` : ""}
    <div class="insp-sources-box">
      <div class="muted" style="margin-bottom:4px">来源列表 (${sources.length} 处可追溯)：</div>
      <div class="insp-sources-list">
        ${sources.map((s) => `<a class="src-link-pill" href="${esc(s.link)}" target="_blank" rel="noopener noreferrer">${esc(s.name)} ↗</a>`).join("")}
      </div>
    </div>
    ${relQuotes.length ? `<div style="margin-bottom:10px"><div class="muted" style="margin-bottom:4px">关联实时行情（点击切入主屏盘口）：</div><div class="watch-grid">${relQuotes.map((q) => watchCardHtml(q)).join("")}</div></div>` : ""}
    <div style="display:flex;gap:6px;flex-wrap:wrap">
      <a class="btn-go" href="${esc(safeHref(active.link))}" target="_blank" rel="noopener noreferrer" style="text-decoration:none">打开原链接 ↗</a>
      <button type="button" class="btn-chip" data-save-rq="${esc(active.id)}">加入阅读队列</button>
    </div>
  `;
}

export function watchCardHtml(q) {
  const tone = valueTone(q.changePercent);
  return `<div class="watch-card is-${tone}" data-desk-select="${esc(q.id)}">
    <div class="wc-top">
      <span class="wc-sym">${esc(q.symbol)}</span>
      <span class="wc-top-right">
        <span class="${tone} num">${fmtPct(q.changePercent)}</span>
        <button type="button" class="wc-rm-btn" data-pin-remove="${esc(q.id)}" title="移出自选" aria-label="移出自选">×</button>
      </span>
    </div>
    <div class="wc-name">${esc(q.label)}</div>
    <div class="wc-price">${fmtPrice(q.price, q)}</div>
    <div class="wc-foot"><span>${q.fundingRate != null ? "F:" + fmtFunding(q.fundingRate) : esc(q.source || "--")}</span><span>${fmtUsd(q.quoteVolume)}</span></div>
  </div>`;
}

// ── 4. Cycle Scan & Value Discovery (B3.3 + B7.6 / Issue #6) ──
export function buildScanScopeSummary(data, fallbackRequested = 28) {
  if (!data) return { title: "周期扫描", scopeFull: "周期扫描", breakdown: "就绪", visible: 0, requested: 0, succeeded: 0, universe: null, skippedItems: [] };
  const sm = data.scanMeta && typeof data.scanMeta === "object" ? data.scanMeta : data;
  const rawAvail = sm.availableCount ?? data.universeCount ?? data.totalAvailable ?? data.availableCount;
  const universe = rawAvail !== null && rawAvail !== undefined && Number.isFinite(Number(rawAvail)) ? Number(rawAvail) : null;
  const rawReq = sm.requestedCount ?? data.requestedCount ?? data.scannedCount;
  const requested = rawReq !== null && rawReq !== undefined && Number.isFinite(Number(rawReq))
    ? Number(rawReq)
    : (data.items?.length ? Math.max(data.items.length, fallbackRequested) : fallbackRequested);
  const rawSucc = sm.succeededCount ?? data.succeededCount;
  const succeeded = rawSucc !== null && rawSucc !== undefined && Number.isFinite(Number(rawSucc))
    ? Number(rawSucc)
    : (data.items?.length ?? 0);
  const skipped = Number(sm.skippedCount ?? data.skippedCount ?? 0);
  const insufficient = Number(sm.insufficientHistoryCount ?? sm.insufficientCount ?? data.insufficientCount ?? (data.items || []).filter((r) => r.insufficientHistory).length);
  const failed = Number(sm.failedCount ?? data.failedCount ?? 0);
  const visible = Number(data.count ?? sm.filteredCount ?? (data.items || []).length);
  const scope = sm.scope || data.scope || "fast";
  const cancelled = Boolean(sm.cancelled ?? data.cancelled);
  const skippedItems = Array.isArray(sm.skippedItems) ? sm.skippedItems : (Array.isArray(data.skippedItems) ? data.skippedItems : []);

  const rawLabel = sm.scopeLabel || data.scopeLabel || (
    scope === "pins" || scope === "watchlist" ? `自选扫描 · ${requested} 标的`
      : scope === "group" || scope === "groups" ? `分组扫描 · ${requested} 标的`
        : scope === "loaded" ? `已加载列表 · ${requested} 标的`
          : scope === "all" ? `全量可扫描池 · ${requested} 标的`
            : scope === "custom" || scope === "symbols" ? `自定义扫描 · ${requested} 标的`
              : `快速扫描 · 主力 ${requested}`
  );
  const alreadyHasDenom = universe !== null && (rawLabel.includes(`/${universe}`) || rawLabel.includes(`可选 ${universe}`));
  const scopeFull = universe !== null && !alreadyHasDenom && scope !== "watchlist" && scope !== "pins" && scope !== "symbols" && scope !== "custom"
    ? `${rawLabel} / 可选 ${universe}`
    : rawLabel;

  const parts = [
    `原扫描 ${requested}${universe !== null && !["watchlist", "pins", "symbols", "custom"].includes(scope) ? `/${universe}` : ""}`,
    `请求 ${requested}`,
    `成功 ${succeeded}`,
    `筛选后 ${visible}`,
    insufficient > 0 ? `历史不足 ${insufficient}` : null,
    skipped > 0 ? `跳过 ${skipped}` : null,
    failed > 0 ? `失败 ${failed}` : null,
    cancelled ? "已取消" : null
  ].filter(Boolean);

  return {
    scope,
    scopeFull,
    breakdown: parts.join(" · "),
    visible,
    requested,
    succeeded,
    skipped,
    insufficient,
    failed,
    cancelled,
    universe,
    skippedItems
  };
}

const SKIP_REASON_LABELS = Object.freeze({
  no_data: "无K线数据",
  insufficient_history: "历史K线不足",
  fetch_failed: "行情拉取失败"
});

export function renderCycleScan(data, { history = [], tzMode = "local" } = {}) {
  if (!data) return;
  const meta = buildScanScopeSummary(data);
  const titleEl = document.getElementById("scanScopeTitle");
  if (titleEl) setTextIfChanged(titleEl, meta.scopeFull);
  setTextIfChanged(
    document.getElementById("scanStatus"),
    `${meta.breakdown} · 均分 ${data.summary?.avgScore ?? "--"} · 主升 ${data.summary?.expansionCount ?? 0}`
  );
  const banner = document.getElementById("scanScenarioBanner");
  if (banner) {
    const prevRun = history.length >= 2 ? history[1] : null;
    const prevScoreMap = prevRun?.scoresBySymbol ? new Map(Object.entries(prevRun.scoresBySymbol)) : null;
    const compareBadge = prevRun
      ? `<span class="tag" style="margin-left:8px">对比上次 (${formatTimestamp(prevRun.at, { tzMode, style: "mdhm" })} · 均分 ${prevRun.avgScore})</span>`
      : "";
    const skippedSummaryHtml = meta.skippedItems.length > 0
      ? `<details class="scan-skipped-details" style="margin-top:6px"><summary class="muted">跳过 / 失败明细 (${meta.skippedItems.length} 项：${meta.skippedItems.slice(0, 6).map((s) => `${esc(s.symbol)}(${esc(SKIP_REASON_LABELS[s.reason] || s.reason)})`).join("、")}${meta.skippedItems.length > 6 ? "…" : ""})</summary><div class="muted mono" style="margin-top:4px;font-size:11px;line-height:1.5">${meta.skippedItems.map((s) => `${esc(s.symbol)}: ${esc(SKIP_REASON_LABELS[s.reason] || s.reason)}${s.error ? ` (${esc(s.error)})` : ""}`).join(" · ")}</div></details>`
      : "";
    banner.innerHTML = `<strong>${esc(data.scenario?.name || "基准情景")}</strong> — ${esc(data.scenario?.summary || "")}${compareBadge}${skippedSummaryHtml}`;

    document.getElementById("cycleResults").innerHTML = (data.items || []).length
      ? `<table class="bbg-table">
          <thead><tr><th>标的</th><th>阶段</th><th class="text-right">战略分</th><th class="text-right">较上次</th><th class="text-right">宏观</th><th class="text-right">价值</th><th class="text-right">周期</th><th class="text-right">3M</th><th class="text-right">12M</th><th class="text-right">回撤</th><th class="text-right">分位</th><th class="text-right">RSI</th></tr></thead>
          <tbody>
            ${data.items.map((r) => {
              const prevSc = prevScoreMap ? prevScoreMap.get(r.symbol) : null;
              const delta = prevSc != null ? r.score - prevSc : null;
              const deltaHtml = delta == null
                ? `<span class="muted">--</span>`
                : `<span class="${valueTone(delta)}">${delta > 0 ? "+" : ""}${delta}</span>`;
              return `<tr class="clickable" data-open="${esc(r.id)}">
                <td><strong class="tone-amber">${esc(r.symbol)}</strong> ${esc(r.label)}${r.insufficientHistory ? ' <span class="tag warn" title="历史K线不足1年，分位为当前区间分位">历史不足</span>' : ""}</td>
                <td><span class="tag ${r.stage === "主升扩张" ? "up" : r.stage === "低位筑底" ? "tradfi" : ""}">${esc(r.stage)}</span></td>
                <td class="text-right"><strong>${r.score}</strong></td>
                <td class="text-right mono">${deltaHtml}</td>
                <td class="text-right">${r.macroScore}</td>
                <td class="text-right">${r.valuationScore}</td>
                <td class="text-right">${r.cycleScore}</td>
                <td class="text-right ${valueTone(r.ret3mPct)}">${r.ret3mPct != null ? fmtPct(r.ret3mPct, 1) : "--"}</td>
                <td class="text-right ${valueTone(r.ret12mPct)}">${r.ret12mPct != null ? fmtPct(r.ret12mPct, 1) : "--"}</td>
                <td class="text-right down">-${r.drawdownPct}%</td>
                <td class="text-right">${r.rangePosition}%${r.insufficientHistory ? "*" : ""}</td>
                <td class="text-right">${r.rsi14 ?? "--"}</td>
              </tr>`;
            }).join("")}
          </tbody>
        </table>`
      : `<div class="empty-msg">当前筛选条件下无结果（原扫描 ${meta.requested}${meta.universe !== null ? `/${meta.universe}` : ""} 标的，成功 ${meta.succeeded}，可调低最低分后重试）</div>`;
  }
}

export function renderValueScan(data) {
  if (!data) return;
  document.getElementById("valueResults").innerHTML = (data.items || [])
    .map((r) => `<div class="value-card" data-open="${esc(r.id)}">
      <div class="wc-top"><strong class="tone-amber">${esc(r.symbol)} · ${esc(r.label)}</strong><span class="tag tradfi">${esc(r.tag)}</span></div>
      <div class="wc-foot" style="margin-top:4px"><span>价值分 <strong>${r.valuationScore}</strong></span><span>分位 ${r.rangePosition}%</span><span class="down">-${r.drawdownPct}%</span></div>
    </div>`).join("") || `<div class="empty-msg">当前无深度回撤候选</div>`;
}

// ── 5. Trading Signals (B3.4 + B7.6 — Closed Denominator, Open Separate, No Fake Curve) ──
export function formatSignalTrackRecord(tr) {
  if (!tr || typeof tr !== "object") {
    return {
      closed: 0,
      open: 0,
      wins: 0,
      smallSample: true,
      winRateText: "尚无已评估样本",
      summaryText: "尚无已评估样本"
    };
  }
  // Support both C4 (`closed`, `open`, `wins`) and legacy v1.0.3 (`samples`, `wins`, `open`)
  const open = Number.isFinite(Number(tr.open)) ? Number(tr.open) : 0;
  const closed = Number.isFinite(Number(tr.closed))
    ? Number(tr.closed)
    : Math.max(0, (Number(tr.samples) || 0) - open);
  const wins = Number.isFinite(Number(tr.wins))
    ? Number(tr.wins)
    : (closed > 0 && Number.isFinite(Number(tr.winRatePct)) ? Math.round((Number(tr.winRatePct) / 100) * closed) : 0);

  if (closed <= 0) {
    return {
      closed: 0,
      open,
      wins: 0,
      smallSample: true,
      winRateText: "尚无已评估样本",
      summaryText: open > 0 ? `尚无已评估样本 · 待评估 ${open}` : "尚无已评估样本"
    };
  }

  const pct = Number(((wins / closed) * 100).toFixed(1));
  const smallSample = closed < 5;
  const countLine = `已结束 ${closed}，获胜 ${wins}${open > 0 ? `，待评估 ${open}` : ""}`;
  return {
    closed,
    open,
    wins,
    pct,
    smallSample,
    winRateText: smallSample ? `${wins}/${closed} (${pct}% 样本偏少)` : `${pct}% (${wins}/${closed})`,
    summaryText: smallSample ? `${countLine}` : `胜率 ${pct}% · ${countLine}`
  };
}

/**
 * Pure adapter unifying `/api/trading-signals/history` response with signal detail & curve (Issue #5).
 * Ensures closed samples are the sole denominator for win-rate/curve and every curve point traces to time + signalKey.
 */
export function normalizeSignalHistory(historyPayload, fallbackTrackRecord = null) {
  const items = Array.isArray(historyPayload?.items)
    ? historyPayload.items
    : (Array.isArray(historyPayload) ? historyPayload : []);
  const normalizedItems = items
    .filter((h) => h && typeof h === "object")
    .map((h) => {
      const rVal = h.rMultiple !== undefined ? h.rMultiple : h.r;
      const isClosed = h.status === "closed" || (h.status !== "open" && rVal !== null && rVal !== undefined && Number.isFinite(Number(rVal)));
      return {
        signalKey: h.key || h.signalKey || (h.id && h.barTime ? `${h.id}:${h.barTime}` : ""),
        id: h.id || "",
        instrumentId: h.instrumentId || "",
        symbol: h.symbol || "",
        direction: h.direction || "",
        strength: h.strength ?? null,
        barTime: h.barTime ?? h.time ?? null,
        exitTime: h.exitTime ?? null,
        time: h.barTime ?? h.time ?? h.exitTime ?? null,
        status: isClosed ? "closed" : "open",
        outcome: h.outcome || (isClosed ? "closed" : "open"),
        rMultiple: isClosed && rVal !== null && rVal !== undefined && Number.isFinite(Number(rVal)) ? Number(rVal) : null,
        entry: h.entry ?? null,
        exitPrice: h.exitPrice ?? null,
        barsHeld: h.barsHeld ?? null
      };
    });

  const rawCurve = Array.isArray(historyPayload?.equityCurve) ? historyPayload.equityCurve : null;
  let curve = [];
  if (rawCurve && rawCurve.length > 0) {
    curve = rawCurve
      .filter((pt) => pt && pt.rMultiple !== null && pt.rMultiple !== undefined && Number.isFinite(Number(pt.rMultiple)))
      .map((pt, idx) => ({
        index: pt.index ?? idx + 1,
        signalKey: pt.signalKey || pt.key || `${pt.id || "sig"}:${pt.barTime || idx}`,
        instrumentId: pt.instrumentId || "",
        symbol: pt.symbol || "",
        direction: pt.direction || "",
        barTime: pt.barTime ?? null,
        exitTime: pt.exitTime ?? null,
        time: pt.exitTime ?? pt.barTime ?? null,
        outcome: pt.outcome || "",
        rMultiple: Number(pt.rMultiple),
        r: Number(pt.rMultiple),
        cumulativeR: pt.cumulativeR !== undefined && pt.cumulativeR !== null && Number.isFinite(Number(pt.cumulativeR)) ? Number(pt.cumulativeR) : null,
        entry: pt.entry ?? null,
        exitPrice: pt.exitPrice ?? null,
        status: "closed"
      }));
  } else if (normalizedItems.length > 0) {
    const closedSorted = normalizedItems
      .filter((h) => h.status === "closed" && h.rMultiple !== null)
      .sort((a, b) => (a.exitTime || a.barTime || 0) - (b.exitTime || b.barTime || 0));
    let cum = 0;
    curve = closedSorted.map((h, idx) => {
      cum = Number((cum + h.rMultiple).toFixed(2));
      return {
        index: idx + 1,
        signalKey: h.signalKey,
        instrumentId: h.instrumentId,
        symbol: h.symbol,
        direction: h.direction,
        barTime: h.barTime,
        exitTime: h.exitTime,
        time: h.exitTime ?? h.barTime,
        outcome: h.outcome,
        rMultiple: h.rMultiple,
        r: h.rMultiple,
        cumulativeR: cum,
        entry: h.entry,
        exitPrice: h.exitPrice,
        status: "closed"
      };
    });
  }

  const summary = historyPayload?.instrumentSummary || fallbackTrackRecord || null;
  return {
    instrumentId: historyPayload?.instrumentId || null,
    direction: historyPayload?.direction || null,
    items: normalizedItems,
    equityCurve: curve,
    trackRecord: summary
  };
}

export function renderSignals(data, dirFilter, selectedId, { tzMode = "local", signalHistory = null } = {}) {
  if (!data) return null;
  const list = (data.signals || []).filter((s) => dirFilter === "all" || s.direction === dirFilter);
  const buckets = {
    crypto: list.filter((s) => s.market === "crypto"),
    stocks: list.filter((s) => s.market === "stocks"),
    "metals-energy": list.filter((s) => s.market === "metals-energy")
  };

  const genMeta = document.getElementById("signalMetaLabel");
  if (genMeta) {
    const genTime = formatTimestamp(data.generatedAt || data.updatedAt, { tzMode, style: "datetime" });
    setTextIfChanged(genMeta, `生成于 ${genTime} · 周期 4H · 只读展示`);
  }

  // Sync selected signal to currently filtered list (B3)
  const sel = list.find((s) => s.id === selectedId) || list[0] || null;
  const nextSelectedId = sel ? sel.id : null;

  const renderCol = (elId, countId, items) => {
    setTextIfChanged(document.getElementById(countId), `${items.length}`);
    document.getElementById(elId).innerHTML = items.length
      ? items.map((s) => {
          const strVal = s.strength ?? s.confidence ?? "--";
          const rec = formatSignalTrackRecord(s.trackRecord);
          const isInvalid = s.status === "invalidated" || s.invalidated === true;
          const statusTag = s.status === "expired" ? `<span class="tag">已过期</span>` : isInvalid ? `<span class="tag down">已失效</span>` : `<span class="tag up">有效</span>`;
          return `<div class="sig-card ${s.direction} ${s.id === nextSelectedId ? "active" : ""}" data-sig-id="${esc(s.id)}">
            <div class="wc-top">
              <strong class="tone-amber">${esc(s.symbol)} <span class="muted">${esc(s.label)}</span></strong>
              <span style="display:flex;gap:4px;align-items:center">${statusTag}<span class="tag ${s.direction === "long" ? "up" : s.direction === "short" ? "down" : ""}">${s.direction.toUpperCase()} ${strVal}</span></span>
            </div>
            <div class="wc-foot"><span>参考 ${fmtPrice(s.entry, s)}</span><span>RSI ${s.rsi14 ?? "--"}</span><span>R:R ${esc(s.riskReward || "--")}</span></div>
            <div class="wc-foot"><span class="${rec.smallSample ? "muted" : ""}">${esc(rec.summaryText)}</span><span>${esc(s.timeframe || "4H")}</span></div>
          </div>`;
        }).join("")
      : `<div class="empty-msg">当前方向暂无信号</div>`;
  };
  renderCol("sigCryptoList", "sigCryptoCount", buckets.crypto);
  renderCol("sigStocksList", "sigStocksCount", buckets.stocks);
  renderCol("sigMetalsList", "sigMetalsCount", buckets["metals-energy"]);

  const body = document.getElementById("signalDetailBody");
  if (!sel) {
    body.innerHTML = `<div class="empty-msg">当前筛选方向下暂无交易信号</div>`;
    return null;
  }

  // Strictly match signalHistory to the selected instrument so stale responses NEVER leak across symbols!
  const matchedHistory = signalHistory && signalHistory.instrumentId === sel.instrumentId
    ? normalizeSignalHistory(signalHistory, sel.trackRecord)
    : (Array.isArray(sel.history) && sel.history.length
      ? normalizeSignalHistory({ instrumentId: sel.instrumentId, items: sel.history }, sel.trackRecord)
      : { instrumentId: sel.instrumentId, items: [], equityCurve: [], trackRecord: sel.trackRecord || null });

  const strVal = sel.strength ?? sel.confidence ?? "--";
  const tr = matchedHistory.trackRecord || sel.trackRecord || {};
  const rec = formatSignalTrackRecord(tr);
  const genAt = formatTimestamp(sel.generatedAt || sel.updatedAt || data.updatedAt, { tzMode, style: "datetime" });
  const isInvalid = sel.status === "invalidated" || sel.invalidated === true;
  const statusLabel = sel.status === "expired" ? "已过期" : isInvalid ? "已失效" : "有效监控";
  const outcomeTag = (h) => {
    if (h.status !== "closed") return `<span class="tag">待评估</span>`;
    if (h.outcome === "win") return `<span class="tag up">止盈</span>`;
    if (h.outcome === "loss") return `<span class="tag down">止损</span>`;
    return `<span class="tag">${h.rMultiple > 0 ? "到期盈利" : "到期"}</span>`;
  };

  body.innerHTML = `<div class="sig-detail-wrap">
    <div class="sig-detail-head">
      <div>
        <strong class="tone-amber" style="font-size:14px">${esc(sel.symbol)} · ${esc(sel.label)}</strong>
        <div class="muted mono" style="margin-top:2px">${esc(sel.timeframe || "4H")} · 生成 ${esc(genAt)} · ${esc(statusLabel)}</div>
      </div>
      <button type="button" class="btn-chip" data-desk-select="${esc(sel.instrumentId)}">切入主盘面 →</button>
    </div>
    ${isInvalid && sel.invalidationReason ? `<div class="brief-item" style="border-left-color:var(--down);margin-bottom:8px">${esc(sel.invalidationReason)}</div>` : ""}
    <div class="stats-grid" style="grid-template-columns:1fr 1fr;margin-bottom:8px">
      <div class="stat-cell"><span>方向 / 强度</span><strong class="${sel.direction === "long" ? "up" : sel.direction === "short" ? "down" : "neutral"}">${sel.direction.toUpperCase()} · ${strVal}</strong></div>
      <div class="stat-cell"><span>参考入场 / 盈亏比</span><strong>${fmtPrice(sel.entry, sel)} · ${esc(sel.riskReward || "--")}</strong></div>
      <div class="stat-cell"><span>止损参考</span><strong class="down">${sel.stopLoss != null ? fmtPrice(sel.stopLoss, sel) : "--"}</strong></div>
      <div class="stat-cell"><span>目标参考</span><strong class="up">${sel.takeProfit != null ? fmtPrice(sel.takeProfit, sel) : "--"}</strong></div>
      <div class="stat-cell"><span>已评估胜率 (以已结束为分母)</span><strong class="${rec.smallSample ? "muted" : ""}">${esc(rec.winRateText)}</strong></div>
      <div class="stat-cell"><span>样本统计 / 均R</span><strong>${esc(rec.summaryText)}${rec.closed > 0 && tr.avgR != null ? ` · ${tr.avgR >= 0 ? "+" : ""}${tr.avgR}R` : ""}</strong></div>
    </div>
    <div class="sig-sec-title">触发依据</div>
    <ul class="sig-reasons">${(sel.reasons || []).map((r) => `<li>${esc(r)}</li>`).join("")}</ul>
    <div class="sig-sec-title" style="margin-top:8px">历史 R 倍数曲线</div>
    <canvas id="sigHistoryCanvas" class="sig-history-canvas" width="290" height="92"></canvas>
    <div class="sig-sec-title" style="margin-top:8px">历史样本明细 (${matchedHistory.items.length})</div>
    ${matchedHistory.items.length ? `
      <div class="sig-hist-list">${matchedHistory.items.slice(0, 12).map((h) => {
        const barStr = formatTimestamp(h.barTime, { tzMode, style: "mdhm" });
        const tip = `${h.signalKey || sel.id} · K线 ${formatTimestamp(h.barTime, { tzMode, style: "datetime" })}${h.exitTime ? ` → 结束 ${formatTimestamp(h.exitTime, { tzMode, style: "datetime" })}` : " · 待评估"}${h.entry != null ? ` · 入场 ${h.entry}` : ""}${h.exitPrice != null ? ` · 出场 ${h.exitPrice}` : ""}`;
        return `<div class="sig-hist-row mono" data-sig-sample="${esc(h.signalKey)}" title="${esc(tip)}">
          <span class="muted">${esc(barStr)}</span>
          <span class="${h.direction === "long" ? "up" : h.direction === "short" ? "down" : "muted"}">${esc(String(h.direction || "").toUpperCase())} ${h.strength ?? ""}</span>
          ${outcomeTag(h)}
          <span class="${h.rMultiple == null ? "muted" : valueTone(h.rMultiple)}">${h.rMultiple == null ? "待评估" : `${h.rMultiple >= 0 ? "+" : ""}${h.rMultiple}R`}</span>
        </div>`;
      }).join("")}</div>
    ` : `<div class="empty-msg" style="padding:8px 0">暂无该标的的 4H 历史记录（由后台 4H 调度器按收盘周期记录）</div>`}
  </div>`;

  drawSignalHistoryCanvas(document.getElementById("sigHistoryCanvas"), matchedHistory.equityCurve, rec.closed, { tzMode });
  return nextSelectedId;
}

// ── 6. Risk / Alerts / Pairs (B3.1, B3.2, B7.6) ──
function alertStatusBadge(a, localConnected) {
  const st = a.status || (a.triggered ? "triggered" : "armed");
  if (st === "triggered") return `<span class="tag high">已触发</span>`;
  if (st === "cooldown") return `<span class="tag warn">冷却中</span>`;
  if (st === "stopped" || !localConnected) return `<span class="tag">已停止</span>`;
  if (st === "waiting") return `<span class="tag">等待行情</span>`;
  return `<span class="tag up">本机监控中</span>`;
}

export function renderRiskWorkspace({
  alerts,
  alertHistory = [],
  alertTab = "armed",
  alertNotifyPrefs = { desktop: true, sound: true, toast: true },
  localConnected = true,
  pairs,
  sectors,
  quotes,
  pins,
  tzMode = "local"
}) {
  const armed = (alerts || []).filter((a) => !(a.status === "triggered" || a.triggered));
  const triggered = (alerts || []).filter((a) => a.status === "triggered" || a.triggered);

  setTextIfChanged(document.getElementById("alertCountLabel"), `监控 ${armed.length} · 已触发 ${triggered.length}`);

  const monBanner = document.getElementById("alertMonitorStatus");
  if (monBanner) {
    monBanner.className = `monitor-banner ${localConnected ? "is-live" : "is-off"}`;
    monBanner.innerHTML = localConnected
      ? `${iconHtml("live", "fresh-ico")} <span><strong>本机服务监控运行中</strong> · 仅在客户端或本机服务运行期间生效，完全退出后监控将停止。</span>`
      : `${iconHtml("offline", "fresh-ico")} <span><strong>本机监控已断开</strong> · 等待本地服务恢复连接。</span>`;
  }

  // Sync notification pref checkboxes
  const cbDesk = document.getElementById("notifyPrefDesktop");
  const cbSound = document.getElementById("notifyPrefSound");
  const cbToast = document.getElementById("notifyPrefToast");
  if (cbDesk) cbDesk.checked = alertNotifyPrefs.desktop !== false;
  if (cbSound) cbSound.checked = alertNotifyPrefs.sound !== false;
  if (cbToast) cbToast.checked = alertNotifyPrefs.toast !== false;

  // Render tab list
  const listEl = document.getElementById("alertList");
  if (alertTab === "history") {
    const histRows = alertHistory.length
      ? alertHistory
      : triggered.map((a) => ({
          id: a.id,
          symbol: a.symbol,
          rule: a.op === "+%" || a.op === "-%" ? `24h ${a.op} ${a.threshold}%` : `${a.op} ${a.threshold}`,
          triggerPrice: a.triggerPrice,
          triggeredAt: a.triggeredAt,
          note: a.repeat ? "重复规则" : "一次性规则"
        }));
    listEl.innerHTML = histRows.length
      ? histRows.map((h) => `<div class="alert-row triggered">
          <div>
            <strong class="tone-amber">${esc(h.symbol)}</strong>
            <span class="mono">${esc(h.rule || h.message || "")}</span>
            ${h.triggerPrice != null ? `<span class="muted mono">@ ${esc(h.triggerPrice)}</span>` : ""}
            <span class="muted mono">· ${esc(formatTimestamp(h.triggeredAt, { tzMode, style: "datetime" }))}</span>
          </div>
          <span class="tag">${esc(h.note || "已记录")}</span>
        </div>`).join("")
      : `<div class="empty-msg">暂无历史触发记录</div>`;
  } else {
    const shown = alertTab === "triggered" ? triggered : armed;
    listEl.innerHTML = shown.length
      ? shown.map((a) => {
          const isTriggered = a.status === "triggered" || a.triggered;
          const isPct = a.op === "+%" || a.op === "-%";
          const ruleText = isPct ? `24H涨跌幅 ${a.op} ${a.threshold}%` : `价格 ${a.op} ${a.threshold}`;
          const cdMins = a.cooldownMs ? Math.round(a.cooldownMs / 60_000) : 0;
          const trigMeta = isTriggered && a.triggeredAt
            ? ` <span class="muted mono">@ ${a.triggerPrice ?? "--"} · ${esc(formatTimestamp(a.triggeredAt, { tzMode, style: "datetime" }))}</span>`
            : "";
          const repeatTag = a.repeat ? `<span class="tag">重复${cdMins ? ` · 冷却${cdMins}m` : ""}</span>` : "";
          return `<div class="alert-row ${isTriggered ? "triggered" : ""}">
            <div class="alert-row-main">
              <strong class="tone-amber">${esc(a.symbol)}</strong>
              <span class="mono">${esc(ruleText)}</span>
              ${alertStatusBadge(a, localConnected)}
              ${repeatTag}
              ${trigMeta}
            </div>
            <div style="display:flex;gap:4px;align-items:center">
              ${isTriggered ? `<button type="button" class="btn-chip" data-rearm-alert="${esc(a.id)}">重新启用</button>` : ""}
              <button type="button" class="btn-icon" data-del-alert="${esc(a.id)}" aria-label="删除预警" title="删除预警">${iconHtml("close")}</button>
            </div>
          </div>`;
        }).join("")
      : `<div class="empty-msg">${alertTab === "triggered" ? "暂无已触发预警" : "暂无监控中预警（可在上方通过表单或表达式创建）"}</div>`;
  }

  document.getElementById("pairsList").innerHTML = (pairs || [])
    .map((p) => `<div class="pair-row">
      <div><strong>${esc(p.label)}</strong><div class="muted">${esc(p.note)}</div></div>
      <div class="text-right num"><div><strong>${p.ratio}</strong></div><div class="${Math.abs(p.zScore) >= 1.5 ? "tone-amber" : "muted"}">Z:${p.zScore >= 0 ? "+" : ""}${p.zScore} · P${p.percentile}</div></div>
    </div>`).join("");

  document.getElementById("riskSectorHeatmap").innerHTML = (sectors || [])
    .map((s) => {
      const tone = valueTone(s.avgChangePct);
      return `<div class="heat-tile" style="background:${tone === "up" ? "var(--up-bg)" : tone === "down" ? "var(--down-bg)" : "var(--bg-elev)"}">
        <div>${esc(s.group.toUpperCase())}</div>
        <strong class="${tone}">${fmtPct(s.avgChangePct)}</strong>
        <div class="muted">${s.advancers}/${s.total}</div>
      </div>`;
    }).join("");

  const byId = new Map(quotes.map((q) => [q.id, q]));
  const pinned = pins.map((id) => byId.get(id)).filter(Boolean);
  document.getElementById("pinsList").innerHTML = pinned.length
    ? pinned.map((q) => watchCardHtml(q)).join("")
    : `<div class="empty-msg">暂无关注标的</div>`;
}

// ── 7. Portfolio & Macro (B1 + B7.5 / Issue #2) ──
export function renderPortfolioWorkspace({
  portfolios,
  snapshot,
  history = null,
  comparison = null,
  allSnapshots = [],
  intel,
  pfTab = "positions",
  compareMode = "return",
  privacy = false,
  fullPrecision = false,
  tzMode = "local"
}) {
  const sel = document.getElementById("pfSelect");
  if (sel) {
    sel.innerHTML = (portfolios || []).map((p) => `<option value="${esc(p.id)}" ${p.id === snapshot?.portfolioId ? "selected" : ""}>${esc(p.name)}</option>`).join("");
  }

  const privBtn = document.getElementById("pfPrivacyBtn");
  if (privBtn) {
    privBtn.classList.toggle("active", privacy);
    privBtn.setAttribute("aria-pressed", String(privacy));
    privBtn.innerHTML = `${iconHtml(privacy ? "eyeOff" : "eye")} <span>${privacy ? "已遮蔽" : "隐私"}</span>`;
  }
  const precBtn = document.getElementById("pfPrecisionBtn");
  if (precBtn) {
    precBtn.classList.toggle("active", fullPrecision);
    precBtn.setAttribute("aria-pressed", String(fullPrecision));
    setTextIfChanged(precBtn, fullPrecision ? "完整精度" : "缩写金额");
  }

  // Tab visibility
  document.querySelectorAll("#pfSubTabs .mtab").forEach((b) => b.classList.toggle("active", b.dataset.pfTab === pfTab));
  document.querySelectorAll("[data-pf-section]").forEach((sec) => {
    sec.hidden = sec.dataset.pfSection !== pfTab;
  });

  if (snapshot) {
    const s = snapshot.summary || {};
    const missingSyms = Array.isArray(s.missingSymbols)
      ? s.missingSymbols
      : (snapshot.positions || []).filter((p) => p.currentPrice == null).map((p) => p.symbol);
    const incomplete = s.valuationComplete === false || missingSyms.length > 0;
    const dayTz = s.dayTimeZone || getDisplayTzLabel(tzMode);
    const displayTz = getDisplayTzLabel(tzMode);
    const tzDiffNote = tzMode === "utc" && dayTz !== "UTC"
      ? ` · 日盈亏统计时区 ${dayTz}（与当前显示时区 UTC 不同）`
      : ` · 统计时区 ${dayTz}`;
    const asOfStr = snapshot.asOf ? ` · 估值于 ${formatTimestamp(snapshot.asOf, { tzMode, style: "time" })}` : "";

    const fmtAmt = (v, signed = false) => fmtCurrency(v, { compact: !fullPrecision, signed, decimals: 2, privacy });
    const fullTip = (v, signed = false) => privacy ? "金额隐私模式已开启" : fmtCurrency(v, { compact: false, signed, decimals: 2, privacy: false });

    const uTone = valueTone(s.unrealizedPnl);
    const dTone = valueTone(s.dayPnl);
    const rTone = valueTone(s.realizedPnl);
    const dayValHtml = s.dayPnl === null || s.dayPnl === undefined
      ? `<strong class="neutral">不可算</strong>`
      : `<strong class="${dTone}" title="${esc(fullTip(s.dayPnl, true))}">${fmtAmt(s.dayPnl, true)}</strong>`;

    document.getElementById("pfSummary").innerHTML = `
      <div class="pf-metric">
        <span>总市值 (USD)</span>
        <strong title="${esc(fullTip(s.totalMarketValue))}">${fmtAmt(s.totalMarketValue)}</strong>
      </div>
      <div class="pf-metric">
        <span>浮动盈亏</span>
        <strong class="${uTone}" title="${esc(fullTip(s.unrealizedPnl, true))}">${fmtAmt(s.unrealizedPnl, true)} <em class="pf-sub-pct">(${fmtPct(s.unrealizedPnlPercent)})</em></strong>
      </div>
      <div class="pf-metric">
        <span>当日盈亏</span>
        ${dayValHtml}
      </div>
      <div class="pf-metric">
        <span>已实现盈亏</span>
        <strong class="${rTone}" title="${esc(fullTip(s.realizedPnl, true))}">${fmtAmt(s.realizedPnl, true)}</strong>
      </div>
    `;

    const statusLine = document.getElementById("pfValuationBanner");
    if (statusLine) {
      if (incomplete) {
        statusLine.className = "pf-val-banner warn";
        statusLine.innerHTML = `<strong>估值不完整（缺 ${missingSyms.length} 项报价：${esc(missingSyms.join("、"))}）</strong><span>${esc(tzDiffNote)}${esc(asOfStr)} · 未计入手续费/资金费</span>`;
      } else {
        statusLine.className = "pf-val-banner";
        statusLine.innerHTML = `<span>估值完整${esc(tzDiffNote)}${esc(asOfStr)} · 忽略手续费与分红</span>`;
      }
    }

    // Positions table (strictly null-safe — missing price -> 「暂无报价」, never green zero!)
    document.getElementById("pfPositions").innerHTML = (snapshot.positions || []).length
      ? `<table class="bbg-table">
          <thead><tr><th>标的</th><th class="text-right">数量</th><th class="text-right">均价</th><th class="text-right">现价</th><th class="text-right">市值</th><th class="text-right">浮动盈亏</th><th class="text-right">权重</th></tr></thead>
          <tbody>${snapshot.positions.map((p) => {
            const noPrice = p.currentPrice === null || p.currentPrice === undefined || !Number.isFinite(Number(p.currentPrice));
            const pnlTone = noPrice ? "neutral" : valueTone(p.unrealizedPnl);
            const mvText = noPrice || p.marketValue == null ? "--" : fmtAmt(p.marketValue);
            const pnlText = noPrice || p.unrealizedPnl == null
              ? "--"
              : `${fmtAmt(p.unrealizedPnl, true)} (${fmtPct(p.pnlPercent)})`;
            const weightText = noPrice || p.weight == null ? "--" : `${p.weight}%`;
            return `<tr class="clickable${noPrice ? " is-unpriced" : ""}" data-desk-select="${esc(p.instrumentId || p.symbol)}">
              <td><strong class="tone-amber">${esc(p.symbol)}</strong> ${esc(p.label)}</td>
              <td class="text-right mono">${privacy ? "••••" : esc(fmtQuantity(p.qty))}</td>
              <td class="text-right mono">${fmtPrice(p.avgCost, p)}</td>
              <td class="text-right mono">${noPrice ? `<span class="tag warn">暂无报价</span>` : fmtPrice(p.currentPrice, p)}</td>
              <td class="text-right mono" title="${noPrice ? "缺少现价" : esc(fullTip(p.marketValue))}">${mvText}</td>
              <td class="text-right mono ${pnlTone}" title="${noPrice ? "缺少现价" : esc(fullTip(p.unrealizedPnl, true))}">${pnlText}</td>
              <td class="text-right mono muted">${weightText}</td>
            </tr>`;
          }).join("")}</tbody>
        </table>`
      : `<div class="empty-msg">暂无持仓，可在下方录入买入流水或导入账本</div>`;

    // Transactions list (with Edit + Delete buttons)
    document.getElementById("pfTransactions").innerHTML = (snapshot.transactions || []).length
      ? snapshot.transactions.map((tx) => `<div class="tx-row">
          <span class="tx-info">
            <span class="tag ${tx.type === "buy" ? "up" : "down"}">${tx.type === "buy" ? "买入" : "卖出"}</span>
            <strong>${esc(tx.symbol)}</strong>
            <span class="mono">× ${privacy ? "••••" : esc(fmtQuantity(tx.qty))} @ ${privacy ? "••••" : "$" + esc(tx.price)}</span>
            <span class="muted">${esc(tx.date)}${tx.notes ? " · " + esc(tx.notes) : ""}</span>
          </span>
          <span class="tx-acts">
            <button type="button" class="btn-icon" data-edit-tx="${esc(tx.id)}" title="编辑流水" aria-label="编辑流水">${iconHtml("edit")}</button>
            <button type="button" class="btn-icon" data-del-tx="${esc(tx.id)}" title="删除流水" aria-label="删除流水">${iconHtml("close")}</button>
          </span>
        </div>`).join("")
      : `<div class="empty-msg">暂无流水记录</div>`;

    // Analytics section (B7.5 ④ / Issue #2 — strictly matched by portfolioId so stale history never leaks)
    if (pfTab === "analytics") {
      const matchedSeries = history && history.portfolioId === snapshot.portfolioId
        ? (history.series || [])
        : (snapshot.equityCurve || []);
      drawEquityCurveCanvas(document.getElementById("pfEquityCanvas"), matchedSeries, { privacy });
      const allocEl = document.getElementById("pfAllocationBox");
      if (allocEl) allocEl.innerHTML = renderAllocationHtml(snapshot.positions || [], { privacy });
      const calEl = document.getElementById("pfPnlCalendarBox");
      if (calEl) calEl.innerHTML = renderPnlCalendarHtml(matchedSeries, { privacy });
    }

    // Portfolio Comparison section (B7.5 ④ / Issue #2 — shared date window via /api/portfolios/compare)
    if (pfTab === "compare") {
      const cmpEl = document.getElementById("pfCompareBox");
      if (cmpEl) {
        cmpEl.innerHTML = renderPortfolioCompareHtml(allSnapshots, { mode: compareMode, privacy, comparison });
        const cmpCanvas = document.getElementById("pfCompareCanvas");
        if (cmpCanvas && comparison) {
          drawPortfolioCompareCanvas(cmpCanvas, comparison, { privacy });
        }
      }
    }
  }

  if (intel) {
    document.getElementById("macroGrid").innerHTML = (intel.macroCards || [])
      .map((m) => {
        const tone = valueTone(m.changePercent);
        return `<div class="macro-card" data-desk-select="${esc(m.id)}">
          <div class="wc-top"><span class="muted">${esc(m.title)}</span><span class="${tone} num">${fmtPct(m.changePercent)}</span></div>
          <div class="wc-price">${fmtPrice(m.price, m.id === "usdcny" ? 4 : 2)}</div>
          <div class="muted">${esc(m.source)}${m.fundingRateAnnualized != null ? ` · 年化费率 ${m.fundingRateAnnualized}%` : ""}</div>
        </div>`;
      }).join("");
    document.getElementById("sectorRotation").innerHTML = (intel.sectors || [])
      .map((s) => {
        const tone = valueTone(s.avgChangePct);
        return `<div class="radar-row" style="grid-template-columns:64px 1fr 56px">
          <span class="mono">${esc(s.group.toUpperCase())}</span>
          <div class="radar-bar"><div class="radar-fill ${tone === "up" ? "low" : tone === "down" ? "high" : ""}" style="width:${Math.max(6, Math.min(100, Math.abs(s.avgChangePct) * 18))}%"></div></div>
          <strong class="num text-right ${tone}">${fmtPct(s.avgChangePct)}</strong>
        </div>`;
      }).join("");
  }
}

// ── Detail Deep-Dive Drawer ──
export function renderDetailContent(data, pins, { tzMode = "local" } = {}) {
  const q = data.quote;
  const st = data.stats;
  setTextIfChanged(document.getElementById("detailSymbol"), q.futuresSymbol || q.symbol);
  setTextIfChanged(document.getElementById("detailName"), `${q.label} (${q.enLabel || q.symbol})`);
  const badge = document.getElementById("detailSourceBadge");
  if (badge) {
    badge.className = `tag ${q.sourceKind === "binance-tradfi" ? "tradfi" : q.sourceKind === "binance-perp" ? "perp" : "fx"}`;
    setTextIfChanged(badge, q.sourceKind === "binance-tradfi" ? "TRADFI PERP" : q.sourceKind === "binance-perp" ? "BINANCE PERP" : "FX 日频");
  }
  setTextIfChanged(document.getElementById("detailPinBtn"), pins.includes(q.id) ? "★ 已关注" : "☆ 关注");
  setTextIfChanged(document.getElementById("detailPrice"), fmtPrice(q.price, q));
  const chgEl = document.getElementById("detailChange");
  setTextIfChanged(chgEl, fmtPct(q.changePercent));
  setClassIfChanged(chgEl, `detail-chg ${valueTone(q.changePercent)}`);
  setTextIfChanged(document.getElementById("detailFunding"), q.fundingRate != null ? `费率 ${fmtFundingPair(q.fundingRate, q.fundingRateAnnualized)}` : "");
  setTextIfChanged(document.getElementById("detailBasis"), q.basisPercent != null ? `基差 ${fmtPct(q.basisPercent, 3)}` : "");
  setTextIfChanged(document.getElementById("detailOI"), data.openInterest?.openInterestUsd ? `OI ${fmtUsd(data.openInterest.openInterestUsd)}` : "");

  const div = data.divergence;
  document.getElementById("divergenceBox").innerHTML = div?.signals?.length
    ? div.signals.map((s) => `<div class="brief-item" style="border-left-color:${s.type === "bullish" ? "var(--up)" : "var(--down)"}"><strong>${esc(s.label)}</strong>：${esc(s.detail)}</div>`).join("")
    : `<span class="muted">背离检测：${esc(div?.status || "正常")} · RSI(14): ${div?.rsi ?? "--"}</span>`;

  if (st?.seasonality) {
    document.getElementById("seasonalityBox").innerHTML = st.seasonality
      .map((m) => {
        const tone = valueTone(m.avgReturnPct);
        return `<div class="season-cell" style="background:${tone === "up" ? "var(--up-bg)" : tone === "down" ? "var(--down-bg)" : "var(--bg-elev)"}">
          <div>${m.month}月</div><strong class="${tone}">${m.avgReturnPct > 0 ? "+" : ""}${m.avgReturnPct}%</strong>
        </div>`;
      }).join("");
  }

  const lowHistDetail = st?.coverage && (!st.coverage.sufficient1y || !st.coverage.sufficientSma200);
  document.getElementById("detailStatsGrid").innerHTML = st
    ? `<div class="stat-cell"><span>MA20 / MA50</span><strong>${fmtPrice(st.sma20, q)} / ${fmtPrice(st.sma50, q)}</strong></div>
      <div class="stat-cell"><span>MA200偏离</span><strong class="${valueTone(st.distanceSma200)}">${st.distanceSma200 != null ? fmtPct(st.distanceSma200 * 100, 1) : "--"}</strong></div>
      <div class="stat-cell"><span>RSI (14)</span><strong>${st.rsi14 ?? "--"}</strong></div>
      <div class="stat-cell"><span>ATR波动</span><strong>${st.atrPercent != null ? st.atrPercent + "%" : "--"}</strong></div>
      <div class="stat-cell"><span>${lowHistDetail ? "区间分位" : "1Y分位"}</span><strong>${st.rangePosition}%${lowHistDetail ? ' <span class="tag warn">历史不足</span>' : ""}</strong></div>
      <div class="stat-cell"><span>距高回撤</span><strong class="down">-${(st.currentDrawdown * 100).toFixed(1)}%</strong></div>
      <div class="stat-cell"><span>年化波动</span><strong>${(st.annualVol * 100).toFixed(1)}%</strong></div>
      <div class="stat-cell"><span>${lowHistDetail ? "区间 Z-Score" : "1Y Z-Score"}</span><strong>${st.zScore1y}</strong></div>`
    : `<div class="muted">暂无足够统计数据</div>`;

  document.getElementById("detailLinked").innerHTML = (data.linked || []).map((l) => watchCardHtml(l)).join("");
  document.getElementById("detailNews").innerHTML = (data.relatedNews || []).length
    ? data.relatedNews.map((n) => newsItemHtml(n, true, null, { tzMode })).join("")
    : `<div class="muted">暂无直接关联快讯</div>`;
}

export function renderResearchReport(r, tzMode = "local") {
  document.getElementById("researchBody").innerHTML = `
    <p style="margin:0 0 7px">${esc(r.summary)}</p>
    <div class="stats-grid" style="grid-template-columns:repeat(3,1fr);margin-bottom:6px">
      ${(r.metrics || []).map((m) => `<div class="stat-cell"><span>${esc(m.label)}</span><strong>${esc(m.value)}</strong></div>`).join("")}
    </div>
    <div class="research-levels">
      ${(r.levels || []).map((lv) => `<div class="stat-cell"><span>${esc(lv.label)}</span><strong class="${lv.tone === "up" ? "up" : lv.tone === "down" ? "down" : ""}">${esc(lv.value)}</strong></div>`).join("")}
    </div>
    <div class="research-cols">
      <div><strong class="down">下行风险</strong><ul>${(r.risks || []).map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>
      <div><strong class="up">潜在催化</strong><ul>${(r.catalysts || []).map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>
    </div>
    <div class="muted" style="margin-top:6px">引擎：${esc(r.engine)} · ${esc(formatTimestamp(r.generatedAt, { tzMode, style: "datetime" }))}</div>
  `;
}
