/**
 * Institutional View Renderers for Yxdkp terminal
 * Covers: Live Desk Cockpit (Quote Matrix, L2 Order Book, Live Tape, Derivatives Sentiment,
 * Risk/Sector Treemap, Tabbed 818 Radar), Market Matrix (with Range & Volume Bars),
 * Split-Pane News Wire + Story Inspector, Cycle Scan, Signals, Risk, Portfolio, and Detail Drawer.
 */

import { reconcileKeyedRows } from "./utils.js";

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

export function fmtPrice(val, precision = 2) {
  if (val == null || !Number.isFinite(Number(val))) return "--";
  const n = Number(val);
  if (n >= 1000) return n.toLocaleString("en-US", { minimumFractionDigits: Math.min(precision, 2), maximumFractionDigits: Math.min(precision, 2) });
  return n.toFixed(Math.min(6, Math.max(0, precision)));
}

export function fmtPct(val, digits = 2) {
  if (val == null || !Number.isFinite(Number(val))) return "--";
  const n = Number(val);
  return `${n >= 0 ? "+" : ""}${n.toFixed(digits)}%`;
}

export function fmtUsd(val) {
  if (val == null || !Number.isFinite(Number(val))) return "--";
  const n = Number(val);
  if (Math.abs(n) >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (Math.abs(n) >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (Math.abs(n) >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
  return `$${n.toFixed(0)}`;
}

export function fmtFunding(rate) {
  if (rate == null || !Number.isFinite(Number(rate))) return "--";
  const pct = Number(rate) * 100;
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(4)}%`;
}

export function fmtCountdown(targetMs) {
  if (!targetMs) return "--:--:--";
  const diff = Math.max(0, Math.floor((Number(targetMs) - Date.now()) / 1000));
  const h = String(Math.floor(diff / 3600)).padStart(2, "0");
  const m = String(Math.floor((diff % 3600) / 60)).padStart(2, "0");
  const s = String(diff % 60).padStart(2, "0");
  return `${h}:${m}:${s}`;
}

export function timeAgo(iso) {
  if (!iso) return "--";
  const mins = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60_000));
  if (mins < 1) return "刚刚";
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

export function sourceTagHtml(q) {
  if (q.sourceKind === "binance-tradfi") return `<span class="tag tradfi">TRADFI PERP</span>`;
  if (q.sourceKind === "binance-perp") return `<span class="tag perp">BINANCE PERP</span>`;
  return `<span class="tag fx">FX FREE</span>`;
}

function rangeBarHtml(q) {
  if (!q.low || !q.high || q.high <= q.low || !q.price) return `<span class="muted">--</span>`;
  const pct = Math.max(2, Math.min(98, ((q.price - q.low) / (q.high - q.low)) * 100));
  return `<span class="range-bar" title="L:${fmtPrice(q.low, q.precision)} / H:${fmtPrice(q.high, q.precision)}"><i class="range-dot" style="left:${pct.toFixed(0)}%"></i></span>`;
}

// ── Seamless Auto-Scrolling Ticker Tape ──
let tickerInitializedKey = "";
export function renderTickerTape(el, quotes, prevPrices = new Map()) {
  const featured = quotes.filter((q) => q.tickerTape);
  if (!featured.length) return;
  const key = featured.map((q) => q.id).join(",");

  const buildItemHtml = (q) => {
    const cls = (q.changePercent || 0) >= 0 ? "up" : "down";
    const fund = q.fundingRate != null ? `<span class="tape-fund">F:${fmtFunding(q.fundingRate)}</span>` : "";
    return `<span class="tape-item" data-desk-select="${esc(q.id)}" data-tape-id="${esc(q.id)}">
      <span class="tape-sym">${esc(q.symbol)}</span>
      <span class="tape-price">${fmtPrice(q.price, q.precision)}</span>
      <span class="tape-chg ${cls}">${fmtPct(q.changePercent)}</span>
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
    const cls = (q.changePercent || 0) >= 0 ? "up" : "down";
    nodes.forEach((node) => {
      const pEl = node.querySelector(".tape-price");
      const cEl = node.querySelector(".tape-chg");
      const fEl = node.querySelector(".tape-fund");
      if (pEl) pEl.textContent = fmtPrice(q.price, q.precision);
      if (cEl) { cEl.textContent = fmtPct(q.changePercent); cEl.className = `tape-chg ${cls}`; }
      if (fEl && q.fundingRate != null) fEl.textContent = `F:${fmtFunding(q.fundingRate)}`;
      if (prev != null && q.price !== prev) {
        node.classList.remove("tick-up", "tick-down");
        node.classList.add(q.price > prev ? "tick-up" : "tick-down");
        setTimeout(() => node.classList.remove("tick-up", "tick-down"), 850);
      }
    });
  }
}

// ── Topbar Telemetry + Sources Drawer ──
export function renderTopTelemetry({ intel, sources }) {
  if (intel) {
    const b = intel.breadth;
    const bEl = document.getElementById("hdrBreadth");
    bEl.textContent = `${b.up}↑/${b.down}↓ (${b.breadthPct}%)`;
    bEl.className = `t-pill ${b.breadthPct >= 50 ? "up" : "down"}`;

    const rEl = document.getElementById("hdrRisk");
    rEl.textContent = `RISK ${intel.riskRadar.score}`;
    rEl.className = `t-pill ${intel.riskRadar.score >= 65 ? "down" : "warn"}`;

    const rc = document.getElementById("regimeChip");
    rc.textContent = intel.regime.code;
    rc.title = intel.regime.label + " — " + intel.regime.detail;
    rc.className = `t-pill ${intel.regime.tone}`;
  }

  if (sources?.length) {
    const online = sources.filter((s) => s.ok && s.fresh).length;
    document.getElementById("sourceStatus").textContent = `${online}/${sources.length}`;
    const bin = sources.find((s) => s.id === "binance-ticker");
    document.getElementById("feedLatency").textContent = bin?.latencyMs ? `${bin.latencyMs}ms` : "";
    document.getElementById("sourceList").innerHTML = sources
      .map(
        (s) => `<div class="src-row ${s.ok && s.fresh ? "ok" : "fail"}">
          <span>${esc(s.name)}</span>
          <span class="mono muted">${s.latencyMs != null ? s.latencyMs + "ms" : "ERR"}</span>
        </div>`
      )
      .join("");
  }
}

function setTextIfChanged(el, next) {
  const str = String(next ?? "");
  if (el && el.textContent !== str) el.textContent = str;
}

function setClassIfChanged(el, next) {
  if (el && el.className !== next) el.className = next;
}

function flashRow(tr, prev, curr) {
  if (!tr || prev == null || curr == null || prev === curr) return;
  if (tr._flashTimer) clearTimeout(tr._flashTimer);
  tr.classList.remove("flash-up", "flash-down");
  tr.classList.add(curr > prev ? "flash-up" : "flash-down");
  tr._flashTimer = setTimeout(() => {
    tr.classList.remove("flash-up", "flash-down");
    tr._flashTimer = null;
  }, 700);
}

// ── 1. LIVE DESK: Left Multi-Asset Quote Table (Keyed incremental DOM updates) ──
export function renderDeskQuotes({ quotes, pins, cat, filterText, activeSymbol, prevPrices }) {
  const f = String(filterText || "").trim().toLowerCase();
  const pinSet = new Set(pins || []);
  const isPinsView = cat === "pins";
  const canReorder = isPinsView && !f;

  const badge = document.getElementById("deskPinsBadge");
  if (badge) setTextIfChanged(badge, pinSet.size > 0 ? ` ${pinSet.size}` : "");

  const toolbar = document.getElementById("deskPinsToolbar");
  if (toolbar) toolbar.hidden = !isPinsView;

  let list;
  if (isPinsView) {
    const byId = new Map(quotes.map((q) => [q.id, q]));
    list = (pins || []).map((id) => byId.get(id)).filter(Boolean);
    if (f) {
      list = list.filter((q) => {
        const hay = `${q.id} ${q.symbol} ${q.futuresSymbol || ""} ${q.label}`.toLowerCase();
        return hay.includes(f);
      });
    }
  } else {
    list = quotes.filter((q) => {
      if (cat !== "all" && q.group !== cat && !(q.groups || []).includes(cat)) return false;
      if (f) {
        const hay = `${q.id} ${q.symbol} ${q.futuresSymbol || ""} ${q.label}`.toLowerCase();
        return hay.includes(f);
      }
      return true;
    });
  }

  const indexById = new Map(list.map((q, i) => [q.id, i]));

  setTextIfChanged(document.getElementById("deskCount"), `${list.length}`);
  const empty = document.getElementById("deskQuoteEmpty");
  empty.hidden = list.length > 0;
  if (!empty.hidden) {
    if (isPinsView && !f) {
      const emptyHtml = `<div>暂无自选关注标的</div>
        <div class="pins-empty-actions">
          <button type="button" class="btn-chip" data-pin-add-focus="1">+ 搜索添加自选</button>
          <button type="button" class="btn-chip" data-pin-reset="1">恢复默认自选</button>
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
          <button type="button" class="q-pin-btn" data-toggle-pin="${esc(q.id)}" title="加入/取消自选">☆</button>
          <strong data-c="sym"></strong><span class="q-lbl" data-c="lbl"></span>
        </div></td>
        <td class="text-right"><strong data-c="price"></strong></td>
        <td class="text-right" data-c="chg"></td>
        <td class="text-right fund-cell">
          <span class="q-fund-val" data-c="fund"></span>
          <span class="q-pin-actions">
            <button type="button" class="q-act-btn" data-pin-move="-1" data-pin-id="${esc(q.id)}" title="上移">↑</button>
            <button type="button" class="q-act-btn" data-pin-move="1" data-pin-id="${esc(q.id)}" title="下移">↓</button>
            <button type="button" class="q-act-btn del" data-pin-remove="${esc(q.id)}" title="移出自选">×</button>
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
        downBtn: tr.querySelector('[data-pin-move="1"]')
      };
      return tr;
    },
    (tr, q) => {
      const idx = indexById.get(q.id) ?? 0;
      const cls = (q.changePercent || 0) >= 0 ? "up" : "down";
      const isSel = activeSymbol === q.id || activeSymbol === q.futuresSymbol;
      const isPinned = pinSet.has(q.id);
      const fundCls = (q.fundingRate || 0) > 0.0003 ? "down" : (q.fundingRate || 0) < 0 ? "up" : "muted";
      tr.classList.toggle("selected", isSel);
      tr.classList.toggle("is-pinned", isPinned);
      tr.draggable = canReorder;
      const c = tr._cells;
      setTextIfChanged(c.pinBtn, isPinned ? "★" : "☆");
      c.pinBtn.classList.toggle("active", isPinned);
      c.pinBtn.title = isPinned ? "移出自选" : "加入自选";
      if (c.upBtn) c.upBtn.disabled = !canReorder || idx === 0;
      if (c.downBtn) c.downBtn.disabled = !canReorder || idx === list.length - 1;
      setTextIfChanged(c.sym, q.symbol);
      setTextIfChanged(c.lbl, q.label);
      setTextIfChanged(c.price, fmtPrice(q.price, q.precision));
      setTextIfChanged(c.chg, fmtPct(q.changePercent));
      setClassIfChanged(c.chg, `text-right ${cls}`);
      setTextIfChanged(c.fund, q.fundingRate != null ? `${(q.fundingRate * 100).toFixed(3)}%` : "--");
      setClassIfChanged(c.fund, `q-fund-val ${fundCls}`);
      flashRow(tr, prevPrices?.get(q.id), q.price);
    }
  );
}

// ── 1. LIVE DESK: Center Header Bar ──
export function renderDeskHeader(q, pins, pendingSymbol = "--") {
  q ||= { symbol: pendingSymbol };
  document.getElementById("deskSym").textContent = q.futuresSymbol || q.symbol;
  document.getElementById("deskName").textContent = q.label || "";
  const tag = document.getElementById("deskSourceTag");
  if (q.sourceKind) {
    tag.outerHTML = sourceTagHtml(q).replace("<span ", '<span id="deskSourceTag" ');
  } else {
    tag.hidden = true;
  }
  document.getElementById("deskPrice").textContent = fmtPrice(q.price, q.precision);
  const chgEl = document.getElementById("deskChange");
  chgEl.textContent = fmtPct(q.changePercent);
  chgEl.className = `desk-chg ${(q.changePercent || 0) >= 0 ? "up" : "down"}`;
  document.getElementById("deskHL").textContent = q.low ? `${fmtPrice(q.low, q.precision)} / ${fmtPrice(q.high, q.precision)}` : "--";
  document.getElementById("deskVol").textContent = fmtUsd(q.quoteVolume);
  document.getElementById("deskBasis").textContent = q.basisPercent != null ? fmtPct(q.basisPercent, 3) : "--";
  document.getElementById("deskFund").textContent = q.fundingRate != null ? `${fmtFunding(q.fundingRate)} (${q.fundingRateAnnualized}%)` : "--";
  document.getElementById("deskFundCd").textContent = fmtCountdown(q.nextFundingTime);
  const pinBtn = document.getElementById("deskPinBtn");
  pinBtn.classList.toggle("active", pins.includes(q.id));
}

// ── 1. LIVE DESK: L2 Order Book + Live Tape + Derivatives Sentiment ──
export function renderMicrostructure(data, drawOiFn) {
  const obAsks = document.getElementById("obAsks");
  const obBids = document.getElementById("obBids");
  const obMid = document.getElementById("obMid");
  const obSpread = document.getElementById("obSpread");
  const tapeBody = document.getElementById("liveTapeBody");

  const prec = data?.quote?.precision ?? 2;
  const ob = data?.orderBook;
  if (ob) {
    obSpread.textContent = `SPREAD ${ob.spreadBps} bps`;
    document.getElementById("obBidPct").textContent = `${ob.bidRatioPct}%`;
    document.getElementById("obAskPct").textContent = `${ob.askRatioPct}%`;
    document.getElementById("obBidFill").style.width = `${ob.bidRatioPct}%`;

    const asksShow = ob.asks.slice(-8);
    const bidsShow = ob.bids.slice(0, 8);
    const maxT = Math.max(asksShow[0]?.total || 0, bidsShow[bidsShow.length - 1]?.total || 0, 1e-9);

    obAsks.innerHTML = asksShow
      .map((r) => `<div class="ob-row ask">
        <div class="ob-depth" style="width:${Math.min(100, (r.total / maxT) * 100).toFixed(1)}%"></div>
        <span class="down">${fmtPrice(r.price, prec)}</span>
        <span>${r.qty.toFixed(r.qty >= 100 ? 1 : 3)}</span>
        <span class="muted">${r.total.toFixed(r.total >= 100 ? 1 : 2)}</span>
      </div>`)
      .join("");

    obMid.innerHTML = `<span class="${(data.quote?.changePercent || 0) >= 0 ? "up" : "down"}">${fmtPrice(data.quote?.price || ob.bestBid, prec)}</span> <span class="muted" style="font-size:9.5px">MARK ${fmtPrice(data.quote?.markPrice, prec)}</span>`;

    obBids.innerHTML = bidsShow
      .map((r) => `<div class="ob-row bid">
        <div class="ob-depth" style="width:${Math.min(100, (r.total / maxT) * 100).toFixed(1)}%"></div>
        <span class="up">${fmtPrice(r.price, prec)}</span>
        <span>${r.qty.toFixed(r.qty >= 100 ? 1 : 3)}</span>
        <span class="muted">${r.total.toFixed(r.total >= 100 ? 1 : 2)}</span>
      </div>`)
      .join("");
  } else {
    const message = !data ? "加载盘口中…" : data.supported ? "暂无盘口数据" : "FX 兜底源无盘口深度";
    obAsks.innerHTML = `<div class="empty-msg">${message}</div>`;
    obBids.textContent = "";
    obMid.textContent = fmtPrice(data?.quote?.price, prec);
    obSpread.textContent = data?.supported === false ? "FX RATE" : "SPREAD --";
    document.getElementById("obBidPct").textContent = "--";
    document.getElementById("obAskPct").textContent = "--";
    document.getElementById("obBidFill").style.width = "50%";
  }

  // Live Tape
  const trades = data?.trades || [];
  const buys = trades.filter((t) => t.side === "buy").length;
  document.getElementById("tapeStats").textContent = trades.length ? `买${buys}/卖${trades.length - buys}` : "--";
  tapeBody.innerHTML = trades
    .slice(0, 26)
    .map((t) => {
      const tm = new Date(t.time).toTimeString().slice(0, 8);
      return `<div class="tape-r ${t.whale ? "whale" : ""}">
        <span class="muted">${tm}</span>
        <span class="${t.side === "buy" ? "up" : "down"}">${fmtPrice(t.price, prec)}</span>
        <span>${t.qty.toFixed(t.qty >= 100 ? 1 : 3)}</span>
        <span class="${t.whale ? "tone-amber" : "muted"}">${fmtUsd(t.usd)}</span>
      </div>`;
    })
    .join("") || `<div class="empty-msg">${data ? "无逐笔成交流" : "加载成交中…"}</div>`;

  // Derivatives Sentiment & OI
  document.getElementById("sentOIVal").textContent = data?.openInterest?.openInterestUsd ? `OI ${fmtUsd(data.openInterest.openInterestUsd)}` : "OI --";
  const s = data?.sentiment;
  const setRatio = (valId, barId, pct, ratio, suffix = "") => {
    const vEl = document.getElementById(valId);
    const bEl = document.getElementById(barId);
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
  if (!stats) {
    qs.textContent = "";
    return;
  }
  const lowHist = stats.coverage && (!stats.coverage.sufficient1y || !stats.coverage.sufficientSma200);
  const ma200Val = stats.distanceSma200 != null ? fmtPct(stats.distanceSma200 * 100, 1) : "--";
  const ma200Cls = stats.distanceSma200 == null ? "muted" : (stats.distanceSma200 >= 0 ? "up" : "down");
  qs.innerHTML = `
    <div class="qs-cell"><span class="muted">${lowHist ? "区间分位*" : "1Y分位"}</span><strong>${stats.rangePosition}%</strong></div>
    <div class="qs-cell"><span class="muted">距高回撤</span><strong class="down">-${(stats.currentDrawdown * 100).toFixed(1)}%</strong></div>
    <div class="qs-cell"><span class="muted">MA200偏离</span><strong class="${ma200Cls}">${ma200Val}</strong></div>
    <div class="qs-cell"><span class="muted">年化波动</span><strong>${(stats.annualVol * 100).toFixed(0)}%${lowHist ? ' <span class="tag">历史不足</span>' : ""}</strong></div>
  `;
}

// ── 1. LIVE DESK: Right Column (Version-gated so news/calendar don't rebuild on market ticks) ──
const rightRenderCache = {
  intelUpdatedAt: null,
  newsVersion: null,
  radarKey: null
};

export function renderDeskRight({ intel, markets, news, rightTab }) {
  if (intel && intel.updatedAt !== rightRenderCache.intelUpdatedAt) {
    rightRenderCache.intelUpdatedAt = intel.updatedAt;
    document.getElementById("riskLevelTag").textContent = `${intel.riskRadar.score} · ${intel.riskRadar.level}`;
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
        const up = s.avgChangePct >= 0;
        const tint = Math.min(26, 8 + Math.abs(s.avgChangePct) * 6);
        const bg = `color-mix(in srgb, var(${up ? "--up" : "--down"}) ${tint.toFixed(0)}%, transparent)`;
        return `<div class="tm-tile" style="background:${bg}" data-desk-cat="${esc(s.group)}">
          <span>${esc(s.group.toUpperCase())}</span>
          <strong class="${up ? "up" : "down"}">${fmtPct(s.avgChangePct)}</strong>
        </div>`;
      })
      .join("");
  }

  if (news) {
    const newsVer = `${news.updatedAt || ""}:${news.total || 0}:${news.items?.[0]?.id || ""}:${news.items?.[0]?.title || ""}`;
    if (newsVer !== rightRenderCache.newsVersion) {
      rightRenderCache.newsVersion = newsVer;
      document.getElementById("deskNewsCount").textContent = `${news.total}条`;
      document.getElementById("overviewNews").innerHTML = (news.items || [])
        .slice(0, 28)
        .map((i) => newsItemHtml(i, true))
        .join("") || '<div class="empty-msg">暂无快讯</div>';
    }
  }

  if (markets || intel) {
    if (markets) {
      setTextIfChanged(document.getElementById("universeCount"), `${markets.universe?.totalPerpetuals || 0} PERPS`);
    }
    const body = document.getElementById("rightRadarBody");
    const tm = markets?.topMovers || {};
    const fe = markets?.fundingExtremes || {};

    if (rightTab === "calendar" && intel?.calendar) {
      const calKey = `calendar:${intel.calendar.updatedAt || ""}:${intel.calendar.events?.length || 0}`;
      if (calKey === rightRenderCache.radarKey) return;
      rightRenderCache.radarKey = calKey;
      const nowMs = Date.now();
      const noticeHtml = intel.calendar.notice
        ? `<div class="brief-item muted" style="border-left-color:var(--border-strong)">${esc(intel.calendar.notice)}</div>`
        : "";
      body.innerHTML = noticeHtml + intel.calendar.events
        .map((ev) => {
          const isPast = Boolean(ev.past) || (Number.isFinite(ev.timestamp) && ev.timestamp < nowMs);
          const when = [String(ev.date || "").slice(5), ev.time].filter(Boolean).join(" ");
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
        .map((m) => `<div class="radar-table-row" data-desk-select="${esc(m.futuresSymbol)}">
          <span><strong class="tone-amber">${esc(m.symbol)}</strong> <span class="muted">${fmtUsd(m.quoteVolume)}</span></span>
          <span>${fmtPrice(m.price, m.precision)} <strong class="up" style="margin-left:6px">${fmtPct(m.changePercent)}</strong></span>
        </div>`).join("");
    } else if (rightTab === "losers") {
      body.innerHTML = (tm.losers || [])
        .map((m) => `<div class="radar-table-row" data-desk-select="${esc(m.futuresSymbol)}">
          <span><strong class="tone-amber">${esc(m.symbol)}</strong> <span class="muted">${fmtUsd(m.quoteVolume)}</span></span>
          <span>${fmtPrice(m.price, m.precision)} <strong class="down" style="margin-left:6px">${fmtPct(m.changePercent)}</strong></span>
        </div>`).join("");
    } else if (rightTab === "funding") {
      const list = [...(fe.highest || []).slice(0, 4), ...(fe.lowest || []).slice(0, 4)];
      body.innerHTML = list
        .map((m) => `<div class="radar-table-row" data-desk-select="${esc(m.futuresSymbol)}">
          <strong class="tone-amber">${esc(m.symbol)}</strong>
          <span class="${m.fundingRate >= 0 ? "down" : "up"}">${fmtFunding(m.fundingRate)} (${m.fundingRateAnnualized}%)</span>
        </div>`).join("");
    } else if (rightTab === "volume") {
      body.innerHTML = (tm.volumeLeaders || [])
        .map((m) => `<div class="radar-table-row" data-desk-select="${esc(m.futuresSymbol)}">
          <span><strong class="tone-amber">${esc(m.symbol)}</strong> <span class="${(m.changePercent || 0) >= 0 ? "up" : "down"}">${fmtPct(m.changePercent)}</span></span>
          <strong>${fmtUsd(m.quoteVolume)}</strong>
        </div>`).join("");
    }
  }
}

// ── 2. Market Matrix Workspace (Keyed incremental DOM updates + flash) ──
export function renderMarketMatrix({ quotes, pins = [], filter, search, sort, prevPrices }) {
  const qLower = String(search || "").trim().toLowerCase();
  const pinSet = new Set(pins || []);
  let list = quotes.filter((q) => {
    if (filter && filter !== "all" && q.group !== filter && !(q.groups || []).includes(filter)) return false;
    if (qLower) {
      const hay = `${q.id} ${q.symbol} ${q.futuresSymbol || ""} ${q.label} ${q.enLabel || ""}`.toLowerCase();
      return hay.includes(qLower);
    }
    return true;
  });

  const sorters = {
    changeDesc: (a, b) => (b.changePercent ?? -999) - (a.changePercent ?? -999),
    changeAsc: (a, b) => (a.changePercent ?? 999) - (b.changePercent ?? 999),
    volumeDesc: (a, b) => (b.quoteVolume ?? 0) - (a.quoteVolume ?? 0),
    fundingDesc: (a, b) => (b.fundingRate ?? -9) - (a.fundingRate ?? -9),
    fundingAsc: (a, b) => (a.fundingRate ?? 9) - (b.fundingRate ?? 9)
  };
  if (sorters[sort]) list = [...list].sort(sorters[sort]);

  setTextIfChanged(document.getElementById("marketCountLabel"), `${list.length} 标的`);
  const maxVol = Math.max(1, ...list.map((q) => q.quoteVolume || 0));

  const container = document.getElementById("marketMatrix");
  let tbody = container.querySelector("tbody[data-matrix-body]");
  if (!tbody) {
    container.innerHTML = `<table class="bbg-table">
      <thead>
        <tr>
          <th>代码</th><th>名称</th><th>分类</th>
          <th class="text-right">最新价</th><th class="text-right">24H涨跌</th>
          <th>24H区间位置</th><th class="text-right">24H高低</th>
          <th class="text-right">24H成交额</th><th class="text-right">资金费率 (年化)</th>
          <th class="text-right">基差</th><th>来源</th>
        </tr>
      </thead>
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
      tr.innerHTML = `<td><div class="m-sym-wrap"><button type="button" class="q-pin-btn" data-toggle-pin="${esc(q.id)}" title="加入/取消自选">☆</button><strong class="tone-amber" data-m="sym"></strong></div></td>
        <td data-m="lbl"></td>
        <td class="muted" data-m="grp"></td>
        <td class="text-right"><strong data-m="price"></strong></td>
        <td class="text-right" data-m="chg"></td>
        <td class="range-cell" data-m="rng"></td>
        <td class="text-right muted" data-m="hl"></td>
        <td class="text-right vol-cell"><div class="vol-bg" data-m="volbg"></div><span class="vol-val" data-m="volval"></span></td>
        <td class="text-right" data-m="fund"></td>
        <td class="text-right muted" data-m="basis"></td>
        <td data-m="src"></td>`;
      tr._cells = {
        pinBtn: tr.querySelector(".q-pin-btn"),
        sym: tr.querySelector('[data-m="sym"]'),
        lbl: tr.querySelector('[data-m="lbl"]'),
        grp: tr.querySelector('[data-m="grp"]'),
        price: tr.querySelector('[data-m="price"]'),
        chg: tr.querySelector('[data-m="chg"]'),
        rng: tr.querySelector('[data-m="rng"]'),
        hl: tr.querySelector('[data-m="hl"]'),
        volbg: tr.querySelector('[data-m="volbg"]'),
        volval: tr.querySelector('[data-m="volval"]'),
        fund: tr.querySelector('[data-m="fund"]'),
        basis: tr.querySelector('[data-m="basis"]'),
        src: tr.querySelector('[data-m="src"]'),
        lastSrcKind: ""
      };
      return tr;
    },
    (tr, q) => {
      const c = tr._cells;
      const cls = (q.changePercent || 0) >= 0 ? "up" : "down";
      const fundCls = (q.fundingRate || 0) > 0.0003 ? "down" : (q.fundingRate || 0) < 0 ? "up" : "";
      const volPct = q.quoteVolume ? Math.min(100, Math.round((Math.log10(q.quoteVolume + 1) / Math.log10(maxVol + 1)) * 100)) : 0;
      const isPinned = pinSet.has(q.id);
      if (c.pinBtn) {
        setTextIfChanged(c.pinBtn, isPinned ? "★" : "☆");
        c.pinBtn.classList.toggle("active", isPinned);
        c.pinBtn.title = isPinned ? "移出自选" : "加入自选";
      }

      setTextIfChanged(c.sym, q.symbol);
      setTextIfChanged(c.lbl, q.label);
      setTextIfChanged(c.grp, q.group.toUpperCase());
      setTextIfChanged(c.price, fmtPrice(q.price, q.precision));
      setTextIfChanged(c.chg, fmtPct(q.changePercent));
      setClassIfChanged(c.chg, `text-right ${cls}`);

      const rngHtml = rangeBarHtml(q);
      if (c.rng._lastHtml !== rngHtml) {
        c.rng.innerHTML = rngHtml;
        c.rng._lastHtml = rngHtml;
      }

      setTextIfChanged(c.hl, q.low ? `${fmtPrice(q.low, q.precision)} / ${fmtPrice(q.high, q.precision)}` : "--");
      const volWidth = `${volPct}%`;
      if (c.volbg.style.width !== volWidth) c.volbg.style.width = volWidth;
      setTextIfChanged(c.volval, fmtUsd(q.quoteVolume));
      setTextIfChanged(c.fund, q.fundingRate != null ? `${fmtFunding(q.fundingRate)} (${q.fundingRateAnnualized}%)` : "--");
      setClassIfChanged(c.fund, `text-right ${fundCls}`);
      setTextIfChanged(c.basis, q.basisPercent != null ? fmtPct(q.basisPercent, 3) : "--");
      if (c.lastSrcKind !== (q.sourceKind || "")) {
        c.src.innerHTML = sourceTagHtml(q);
        c.lastSrcKind = q.sourceKind || "";
      }
      flashRow(tr, prevPrices?.get(q.id), q.price);
    }
  );
}

// ── 3. Split-Pane Bloomberg News Wire + Story Inspector ──
function newsTime(item) {
  return item.publicationDay || timeAgo(item.publishedAt);
}

const newsFullDate = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium" });

function newsPublication(item) {
  const timestamp = Date.parse(item.publishedAt);
  return item.publicationDay || (Number.isFinite(timestamp) ? newsFullDate.format(timestamp) : "--");
}

export function newsItemHtml(item, compact = false, selectedId = null) {
  const rel = (item.related || [])
    .slice(0, compact ? 2 : 3)
    .map((r) => `<span class="rel-chip" data-desk-select="${esc(r.id)}">${esc(r.symbol)}</span>`)
    .join("");
  return `<article class="news-wire-row ${esc(item.impact)} ${item.id === selectedId ? "active" : ""}" data-news-select="${esc(item.id)}">
    <span class="nw-time">${esc(newsTime(item))}</span>
    <span class="nw-src" title="${esc(item.sourceName)}">${esc(item.sourceName)}</span>
    <span class="nw-cat">${esc(item.group)}</span>
    <div class="nw-body">
      <a class="nw-title" href="${esc(safeHref(item.link))}" target="_blank" rel="noopener noreferrer" title="${esc(item.title)}">${esc(item.title)}</a>
    </div>
    <div class="nw-rels">${rel}</div>
    <button class="nw-star" data-save-rq="${esc(item.id)}" title="加入阅读队列">★</button>
  </article>`;
}

function renderInspectorStories(list, items) {
  reconcileKeyedRows(list, items, (item) => item.id, () => {
    const row = document.createElement("details");
    row.className = "inspector-story";
    row.setAttribute("name", "news-inspector-stories");
    return row;
  }, (row, item) => {
    const sourceLink = safeHref(item.link);
    const related = (item.related || []).slice(0, 3).map((asset) => `<span class="tag">${esc(asset.symbol)}</span>`).join("");
    const html = `
      <summary>
        <span class="inspector-story-headline">${esc(item.title)}</span>
        <span class="inspector-story-meta">
          <span class="inspector-story-source">${esc(item.sourceName)}</span>
          <span class="nw-cat">${esc(item.group)}</span>
        </span>
        <span class="nw-time inspector-story-time"></span>
      </summary>
      <div class="inspector-story-extra">
        ${item.titleOriginal && item.titleOriginal !== item.title ? `<p><strong>原始标题</strong> ${esc(item.titleOriginal)}</p>` : ""}
        <div class="inspector-story-actions">
          <span class="muted">${esc(newsPublication(item))}${item.indexed ? " · 经 Google 新闻索引" : ""}</span>
          ${related}
          ${sourceLink !== "#" ? `<a class="link-amber" href="${esc(sourceLink)}" target="_blank" rel="noopener noreferrer">打开原链接 ↗</a>` : ""}
        </div>
      </div>`;
    if (row._lastHtml !== html) {
      row.innerHTML = html;
      row._lastHtml = html;
    }
    setTextIfChanged(row.querySelector(".inspector-story-time"), newsTime(item));
  });
}

function renderInspectorMore(items, activeId) {
  const section = document.getElementById("newsInspectorMore");
  if (!section) return;
  const archive = document.getElementById("newsInspectorArchive");
  const latest = document.getElementById("newsInspectorLatest");
  const earlier = document.getElementById("newsInspectorEarlier");
  const others = items.filter((item) => item.id !== activeId);
  const older = others.slice(5);
  const current = activeId || "";

  if (section.dataset.activeStory !== current) {
    section.querySelectorAll("details[open]").forEach((item) => { item.open = false; });
    section.dataset.activeStory = current;
    section.parentElement.scrollTop = 0;
  }
  section.hidden = !others.length;
  archive.hidden = !older.length;
  if (archive.hidden) archive.open = false;
  setTextIfChanged(document.getElementById("newsInspectorArchiveCount"), `${older.length} 条`);
  renderInspectorStories(latest, others.slice(0, 5));

  const renderEarlier = () => {
    if (archive.open) renderInspectorStories(earlier, older);
    else if (earlier.firstChild) earlier.replaceChildren();
  };
  archive.ontoggle = renderEarlier;
  renderEarlier();
}

export function renderNewsWorkspace(news, selectedId, quotes = []) {
  if (!news) return;
  document.getElementById("newsCountLabel").textContent = `${news.total} 条 · ${timeAgo(news.updatedAt)}`;
  document.getElementById("breakingRail").innerHTML = (news.breaking || [])
    .map((b) => `<div class="breaking-card" data-news-select="${esc(b.id)}">
      <div style="display:flex;justify-content:space-between;font-size:10px"><span class="tag high">BREAKING</span><span class="muted">${esc(b.sourceName)} · ${esc(newsTime(b))}</span></div>
      <a href="${esc(safeHref(b.link))}" target="_blank" rel="noopener noreferrer">${esc(b.title)}</a>
    </div>`).join("");

  const items = news.items || [];
  const active = items.find((i) => i.id === selectedId) || items[0];
  document.getElementById("newsFeedList").innerHTML = items.map((i) => newsItemHtml(i, false, active?.id)).join("") || `<div class="empty-msg">暂无匹配新闻</div>`;
  renderInspectorMore(items, active?.id);

  const body = document.getElementById("newsInspectorBody");
  if (!active) { body.innerHTML = `<div class="empty-msg">暂无快讯</div>`; return; }

  const byId = new Map(quotes.map((q) => [q.id, q]));
  const relQuotes = (active.related || []).map((r) => byId.get(r.id)).filter(Boolean);
  body.innerHTML = `
    <div style="display:flex;gap:6px;align-items:center;margin-bottom:8px;flex-wrap:wrap">
      <span class="tag ${active.impact === "high" ? "high" : "tradfi"}">IMPACT ${esc(active.impactScore)}</span>
      <span class="tag">${esc(active.group.toUpperCase())}</span>
      <span class="muted">${esc(active.sourceName)} · ${esc(newsPublication(active))}${active.indexed ? " · 经 Google 新闻索引" : ""}</span>
    </div>
    <h3 style="margin:0 0 8px;font-size:15px;line-height:1.4;color:var(--text)">${esc(active.title)}</h3>
    ${active.summary && active.summary !== active.title ? `<p style="margin:0 0 10px;color:var(--text-dim)">${esc(active.summary)}</p>` : ""}
    ${active.titleOriginal && active.titleOriginal !== active.title ? `<div style="padding:7px 9px;background:var(--bg-elev);border-left:2px solid var(--border-strong);font-size:11.5px;color:var(--muted);margin-bottom:10px"><strong>原始标题</strong> ${esc(active.titleOriginal)}</div>` : ""}
    ${relQuotes.length ? `<div style="margin-bottom:10px"><div class="muted" style="margin-bottom:4px">关联实时行情（点击切入主屏盘口）：</div><div class="watch-grid">${relQuotes.map((q) => watchCardHtml(q)).join("")}</div></div>` : ""}
    <div style="display:flex;gap:6px">
      <a class="btn-go" href="${esc(safeHref(active.link))}" target="_blank" rel="noopener noreferrer" style="text-decoration:none">打开原链接 ↗</a>
      <button class="btn-chip" data-save-rq="${esc(active.id)}">★ 加入阅读队列</button>
    </div>
  `;
}

export function watchCardHtml(q) {
  const isUp = (q.changePercent || 0) >= 0;
  return `<div class="watch-card ${isUp ? "is-up" : "is-down"}" data-desk-select="${esc(q.id)}">
    <div class="wc-top">
      <span class="wc-sym">${esc(q.symbol)}</span>
      <span class="wc-top-right">
        <span class="${isUp ? "up" : "down"} num">${fmtPct(q.changePercent)}</span>
        <button type="button" class="wc-rm-btn" data-pin-remove="${esc(q.id)}" title="移出自选">×</button>
      </span>
    </div>
    <div class="wc-name">${esc(q.label)}</div>
    <div class="wc-price">${fmtPrice(q.price, q.precision)}</div>
    <div class="wc-foot"><span>${q.fundingRate != null ? "F:" + fmtFunding(q.fundingRate) : q.source}</span><span>${fmtUsd(q.quoteVolume)}</span></div>
  </div>`;
}

// ── 4. Cycle Scan & Value Discovery ──
export function renderCycleScan(data) {
  if (!data) return;
  document.getElementById("scanStatus").textContent = `${data.count} 标的 · 均分 ${data.summary.avgScore} · 主升 ${data.summary.expansionCount}`;
  document.getElementById("scanScenarioBanner").innerHTML = `<strong>${esc(data.scenario.name)}</strong> — ${esc(data.scenario.summary)}`;
  document.getElementById("cycleResults").innerHTML = `<table class="bbg-table">
    <thead><tr><th>标的</th><th>阶段</th><th class="text-right">战略分</th><th class="text-right">宏观</th><th class="text-right">价值</th><th class="text-right">周期</th><th class="text-right">3M</th><th class="text-right">12M</th><th class="text-right">回撤</th><th class="text-right">1Y分位</th><th class="text-right">RSI</th></tr></thead>
    <tbody>
      ${data.items.map((r) => `<tr class="clickable" data-open="${esc(r.id)}">
        <td><strong class="tone-amber">${esc(r.symbol)}</strong> ${esc(r.label)}${r.insufficientHistory ? ' <span class="tag">历史不足</span>' : ""}</td>
        <td><span class="tag ${r.stage === "主升扩张" ? "up" : r.stage === "低位筑底" ? "tradfi" : ""}">${esc(r.stage)}</span></td>
        <td class="text-right"><strong>${r.score}</strong></td><td class="text-right">${r.macroScore}</td>
        <td class="text-right">${r.valuationScore}</td><td class="text-right">${r.cycleScore}</td>
        <td class="text-right ${r.ret3mPct == null ? "muted" : (r.ret3mPct >= 0 ? "up" : "down")}">${r.ret3mPct != null ? fmtPct(r.ret3mPct, 1) : "--"}</td>
        <td class="text-right ${r.ret12mPct == null ? "muted" : (r.ret12mPct >= 0 ? "up" : "down")}">${r.ret12mPct != null ? fmtPct(r.ret12mPct, 1) : "--"}</td>
        <td class="text-right down">-${r.drawdownPct}%</td><td class="text-right">${r.rangePosition}%</td>
        <td class="text-right">${r.rsi14 ?? "--"}</td>
      </tr>`).join("")}
    </tbody>
  </table>`;
}

export function renderValueScan(data) {
  if (!data) return;
  document.getElementById("valueResults").innerHTML = (data.items || [])
    .map((r) => `<div class="value-card" data-open="${esc(r.id)}">
      <div class="wc-top"><strong class="tone-amber">${esc(r.symbol)} · ${esc(r.label)}</strong><span class="tag tradfi">${esc(r.tag)}</span></div>
      <div class="wc-foot" style="margin-top:4px"><span>价值分 <strong>${r.valuationScore}</strong></span><span>分位 ${r.rangePosition}%</span><span class="down">-${r.drawdownPct}%</span></div>
    </div>`).join("") || `<div class="empty-msg">当前无深度回撤候选</div>`;
}

// ── 5. Trading Signals ──
export function renderSignals(data, dirFilter, selectedId) {
  if (!data) return;
  const list = (data.signals || []).filter((s) => dirFilter === "all" || s.direction === dirFilter);
  const buckets = {
    crypto: list.filter((s) => s.market === "crypto"),
    stocks: list.filter((s) => s.market === "stocks"),
    "metals-energy": list.filter((s) => s.market === "metals-energy")
  };
  const fmtTr = (tr) => {
    if (!tr || !tr.samples) return "样本 0";
    const wr = tr.winRatePct != null ? `胜率${tr.winRatePct}%` : "评估中";
    const ar = tr.avgR != null ? `均R ${tr.avgR >= 0 ? "+" : ""}${tr.avgR}` : "";
    return `${wr}${ar ? " · " + ar : ""} (n=${tr.samples})`;
  };
  const renderCol = (elId, countId, items) => {
    document.getElementById(countId).textContent = `${items.length}`;
    document.getElementById(elId).innerHTML = items.length
      ? items.map((s) => {
          const strVal = s.strength ?? s.confidence ?? "--";
          return `<div class="sig-card ${s.direction} ${s.id === selectedId ? "active" : ""}" data-sig-id="${esc(s.id)}">
            <div class="wc-top"><strong class="tone-amber">${esc(s.symbol)} <span class="muted">${esc(s.label)}</span></strong><span class="tag ${s.direction === "long" ? "up" : s.direction === "short" ? "down" : ""}">${s.direction.toUpperCase()} 强度${strVal}</span></div>
            <div class="wc-foot"><span>${s.entry}</span><span>RSI ${s.rsi14 ?? "--"}</span><span>R:R ${esc(s.riskReward || "--")}</span></div>
            <div class="wc-foot"><span class="muted">${esc(fmtTr(s.trackRecord))}</span><span>${esc(s.timeframe)}</span></div>
          </div>`;
        }).join("")
      : `<div class="empty-msg">暂无信号</div>`;
  };
  renderCol("sigCryptoList", "sigCryptoCount", buckets.crypto);
  renderCol("sigStocksList", "sigStocksCount", buckets.stocks);
  renderCol("sigMetalsList", "sigMetalsCount", buckets["metals-energy"]);

  const sel = list.find((s) => s.id === selectedId) || list[0];
  const body = document.getElementById("signalDetailBody");
  if (!sel) { body.innerHTML = `<div class="empty-msg">暂无信号</div>`; return; }
  const strVal = sel.strength ?? sel.confidence ?? "--";
  const tr = sel.trackRecord || {};
  body.innerHTML = `<div style="padding:8px">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
      <strong class="tone-amber" style="font-size:14px">${esc(sel.symbol)} · ${esc(sel.label)}</strong>
      <button class="btn-chip" data-desk-select="${esc(sel.instrumentId)}">切入主盘面 →</button>
    </div>
    <div class="stats-grid" style="grid-template-columns:1fr 1fr;margin-bottom:8px">
      <div class="stat-cell"><span>方向 / 强度</span><strong class="${sel.direction === "long" ? "up" : sel.direction === "short" ? "down" : ""}">${sel.direction.toUpperCase()} · ${strVal}</strong></div>
      <div class="stat-cell"><span>参考入场 / 盈亏比</span><strong>${sel.entry} · ${esc(sel.riskReward || "--")}</strong></div>
      <div class="stat-cell"><span>止损参考</span><strong class="down">${sel.stopLoss ?? "--"}</strong></div>
      <div class="stat-cell"><span>目标参考</span><strong class="up">${sel.takeProfit ?? "--"}</strong></div>
      <div class="stat-cell"><span>历史胜率 / 样本</span><strong>${tr.winRatePct != null ? tr.winRatePct + "%" : "--"} (n=${tr.samples || 0})</strong></div>
      <div class="stat-cell"><span>平均 R 倍数</span><strong class="${(tr.avgR || 0) >= 0 ? "up" : "down"}">${tr.avgR != null ? (tr.avgR >= 0 ? "+" : "") + tr.avgR + "R" : "--"}</strong></div>
    </div>
    <ul style="margin:0;padding-left:16px;font-size:11.5px;color:var(--text-dim)">${sel.reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>
  </div>`;
}

// ── 6. Risk / Alerts / Pairs ──
export function renderRiskWorkspace({ alerts, pairs, sectors, quotes, pins }) {
  document.getElementById("alertCountLabel").textContent = `${alerts.length} 条`;
  document.getElementById("alertList").innerHTML = alerts.length
    ? alerts.map((a) => {
        const isTriggered = a.status === "triggered" || a.triggered;
        const isPct = a.op === "+%" || a.op === "-%";
        const ruleText = isPct ? `24h ${a.op} ${a.threshold}%` : `${a.op} ${a.threshold}`;
        const trigMeta = isTriggered && a.triggerPrice != null
          ? ` <span class="muted">@ ${a.triggerPrice} · ${timeAgo(a.triggeredAt)}</span>`
          : "";
        return `<div class="alert-row ${isTriggered ? "triggered" : ""}">
          <div><strong class="tone-amber">${esc(a.symbol)}</strong> <span>${esc(ruleText)}</span> ${isTriggered ? `<span class="tag high">已触发</span>${trigMeta}` : `<span class="muted">服务端监控中</span>`}</div>
          <div style="display:flex;gap:4px;align-items:center">
            ${isTriggered ? `<button class="btn-chip" data-rearm-alert="${esc(a.id)}">重新武装</button>` : ""}
            <button class="btn-icon" data-del-alert="${esc(a.id)}">✕</button>
          </div>
        </div>`;
      }).join("")
    : `<div class="empty-msg">暂无预警规则（+% / -% 基于 24h 涨跌幅，关掉浏览器后服务端仍持续监控）</div>`;

  document.getElementById("pairsList").innerHTML = (pairs || [])
    .map((p) => `<div class="pair-row">
      <div><strong>${esc(p.label)}</strong><div class="muted">${esc(p.note)}</div></div>
      <div class="text-right num"><div><strong>${p.ratio}</strong></div><div class="${Math.abs(p.zScore) >= 1.5 ? "tone-amber" : "muted"}">Z:${p.zScore >= 0 ? "+" : ""}${p.zScore} · P${p.percentile}</div></div>
    </div>`).join("");

  document.getElementById("riskSectorHeatmap").innerHTML = (sectors || [])
    .map((s) => `<div class="heat-tile" style="background:${s.avgChangePct >= 0 ? "var(--up-bg)" : "var(--down-bg)"}">
      <div>${esc(s.group.toUpperCase())}</div>
      <strong class="${s.avgChangePct >= 0 ? "up" : "down"}">${fmtPct(s.avgChangePct)}</strong>
      <div class="muted">${s.advancers}/${s.total}</div>
    </div>`).join("");

  const byId = new Map(quotes.map((q) => [q.id, q]));
  const pinned = pins.map((id) => byId.get(id)).filter(Boolean);
  document.getElementById("pinsList").innerHTML = pinned.length
    ? pinned.map((q) => watchCardHtml(q)).join("")
    : `<div class="empty-msg">暂无关注标的</div>`;
}

// ── 7. Portfolio & Macro ──
export function renderPortfolioWorkspace({ portfolios, snapshot, intel }) {
  const sel = document.getElementById("pfSelect");
  sel.innerHTML = (portfolios || []).map((p) => `<option value="${esc(p.id)}" ${p.id === snapshot?.portfolioId ? "selected" : ""}>${esc(p.name)}</option>`).join("");
  if (snapshot) {
    const s = snapshot.summary;
    document.getElementById("pfSummary").innerHTML = `
      <div class="pf-metric"><span>总市值</span><strong>${fmtUsd(s.totalMarketValue)}</strong></div>
      <div class="pf-metric"><span>浮动盈亏</span><strong class="${s.unrealizedPnl >= 0 ? "up" : "down"}">${fmtUsd(s.unrealizedPnl)} (${fmtPct(s.unrealizedPnlPercent)})</strong></div>
      <div class="pf-metric"><span>当日盈亏</span><strong class="${s.dayPnl >= 0 ? "up" : "down"}">${fmtUsd(s.dayPnl)}</strong></div>
      <div class="pf-metric"><span>已实现盈亏</span><strong class="${s.realizedPnl >= 0 ? "up" : "down"}">${fmtUsd(s.realizedPnl)}</strong></div>
    `;
    document.getElementById("pfPositions").innerHTML = snapshot.positions.length
      ? `<table class="bbg-table">
          <thead><tr><th>标的</th><th class="text-right">数量</th><th class="text-right">均价</th><th class="text-right">现价</th><th class="text-right">市值</th><th class="text-right">盈亏</th><th class="text-right">权重</th></tr></thead>
          <tbody>${snapshot.positions.map((p) => `<tr class="clickable" data-desk-select="${esc(p.instrumentId)}">
            <td><strong class="tone-amber">${esc(p.symbol)}</strong> ${esc(p.label)}</td>
            <td class="text-right">${p.qty}</td><td class="text-right">${p.avgCost}</td><td class="text-right">${p.currentPrice}</td>
            <td class="text-right">${fmtUsd(p.marketValue)}</td>
            <td class="text-right ${p.unrealizedPnl >= 0 ? "up" : "down"}">${fmtUsd(p.unrealizedPnl)} (${fmtPct(p.pnlPercent)})</td>
            <td class="text-right">${p.weight}%</td>
          </tr>`).join("")}</tbody>
        </table>`
      : `<div class="empty-msg">暂无持仓</div>`;
    document.getElementById("pfTransactions").innerHTML = snapshot.transactions.length
      ? snapshot.transactions.map((tx) => `<div class="tx-row"><span><span class="tag ${tx.type === "buy" ? "up" : "down"}">${tx.type.toUpperCase()}</span> <strong>${esc(tx.symbol)}</strong> × ${tx.qty} @ $${tx.price} <span class="muted">${esc(tx.date)}${tx.notes ? " · " + esc(tx.notes) : ""}</span></span><button class="btn-icon" data-del-tx="${esc(tx.id)}">✕</button></div>`).join("")
      : `<div class="empty-msg">暂无流水</div>`;
  }
  if (intel) {
    document.getElementById("macroGrid").innerHTML = (intel.macroCards || [])
      .map((m) => `<div class="macro-card" data-desk-select="${esc(m.id)}">
        <div class="wc-top"><span class="muted">${esc(m.title)}</span><span class="${(m.changePercent || 0) >= 0 ? "up" : "down"} num">${fmtPct(m.changePercent)}</span></div>
        <div class="wc-price">${fmtPrice(m.price, 2)}</div>
        <div class="muted">${esc(m.source)}${m.fundingRateAnnualized != null ? ` · 费率 ${m.fundingRateAnnualized}%` : ""}</div>
      </div>`).join("");
    document.getElementById("sectorRotation").innerHTML = (intel.sectors || [])
      .map((s) => `<div class="radar-row" style="grid-template-columns:64px 1fr 56px">
        <span class="mono">${esc(s.group.toUpperCase())}</span>
        <div class="radar-bar"><div class="radar-fill ${s.avgChangePct >= 0 ? "low" : "high"}" style="width:${Math.max(6, Math.min(100, Math.abs(s.avgChangePct) * 18))}%"></div></div>
        <strong class="num text-right ${s.avgChangePct >= 0 ? "up" : "down"}">${fmtPct(s.avgChangePct)}</strong>
      </div>`).join("");
  }
}

// ── Detail Deep-Dive Drawer ──
export function renderDetailContent(data, pins) {
  const q = data.quote;
  const st = data.stats;
  document.getElementById("detailSymbol").textContent = q.futuresSymbol || q.symbol;
  document.getElementById("detailName").textContent = `${q.label} (${q.enLabel || q.symbol})`;
  document.getElementById("detailSourceBadge").outerHTML = sourceTagHtml(q).replace("<span ", '<span id="detailSourceBadge" ');
  document.getElementById("detailPinBtn").textContent = pins.includes(q.id) ? "★ 已关注" : "☆ 关注";
  document.getElementById("detailPrice").textContent = fmtPrice(q.price, q.precision);
  const chgEl = document.getElementById("detailChange");
  chgEl.textContent = fmtPct(q.changePercent);
  chgEl.className = `detail-chg ${(q.changePercent || 0) >= 0 ? "up" : "down"}`;
  document.getElementById("detailFunding").textContent = q.fundingRate != null ? `费率 ${fmtFunding(q.fundingRate)} (${q.fundingRateAnnualized}%)` : "";
  document.getElementById("detailBasis").textContent = q.basisPercent != null ? `基差 ${fmtPct(q.basisPercent, 3)}` : "";
  document.getElementById("detailOI").textContent = data.openInterest?.openInterestUsd ? `OI ${fmtUsd(data.openInterest.openInterestUsd)}` : "";

  const div = data.divergence;
  document.getElementById("divergenceBox").innerHTML = div?.signals?.length
    ? div.signals.map((s) => `<div class="brief-item" style="border-left-color:${s.type === "bullish" ? "var(--up)" : "var(--down)"}"><strong>${esc(s.label)}</strong>：${esc(s.detail)}</div>`).join("")
    : `<span class="muted">背离检测：${esc(div?.status || "正常")} · RSI(14): ${div?.rsi ?? "--"}</span>`;

  if (st?.seasonality) {
    document.getElementById("seasonalityBox").innerHTML = st.seasonality
      .map((m) => `<div class="season-cell" style="background:${m.avgReturnPct >= 0 ? "var(--up-bg)" : "var(--down-bg)"}">
        <div>${m.month}月</div><strong class="${m.avgReturnPct >= 0 ? "up" : "down"}">${m.avgReturnPct >= 0 ? "+" : ""}${m.avgReturnPct}%</strong>
      </div>`).join("");
  }

  const lowHistDetail = st?.coverage && (!st.coverage.sufficient1y || !st.coverage.sufficientSma200);
  document.getElementById("detailStatsGrid").innerHTML = st
    ? `<div class="stat-cell"><span>MA20 / MA50</span><strong>${fmtPrice(st.sma20, q.precision)} / ${fmtPrice(st.sma50, q.precision)}</strong></div>
      <div class="stat-cell"><span>MA200偏离</span><strong class="${st.distanceSma200 == null ? "muted" : (st.distanceSma200 >= 0 ? "up" : "down")}">${st.distanceSma200 != null ? fmtPct(st.distanceSma200 * 100, 1) : "--"}</strong></div>
      <div class="stat-cell"><span>RSI (14)</span><strong>${st.rsi14 ?? "--"}</strong></div>
      <div class="stat-cell"><span>ATR波动</span><strong>${st.atrPercent != null ? st.atrPercent + "%" : "--"}</strong></div>
      <div class="stat-cell"><span>${lowHistDetail ? "区间分位" : "1Y分位"}</span><strong>${st.rangePosition}%${lowHistDetail ? ' <span class="tag">历史不足</span>' : ""}</strong></div>
      <div class="stat-cell"><span>距高回撤</span><strong class="down">-${(st.currentDrawdown * 100).toFixed(1)}%</strong></div>
      <div class="stat-cell"><span>年化波动</span><strong>${(st.annualVol * 100).toFixed(1)}%</strong></div>
      <div class="stat-cell"><span>${lowHistDetail ? "区间 Z-Score" : "1Y Z-Score"}</span><strong>${st.zScore1y}</strong></div>`
    : `<div class="muted">暂无足够统计数据</div>`;

  document.getElementById("detailLinked").innerHTML = (data.linked || []).map((l) => watchCardHtml(l)).join("");
  document.getElementById("detailNews").innerHTML = (data.relatedNews || []).length
    ? data.relatedNews.map((n) => newsItemHtml(n, true)).join("")
    : `<div class="muted">暂无直接关联快讯</div>`;
}

export function renderResearchReport(r) {
  document.getElementById("researchBody").innerHTML = `
    <p style="margin:0 0 7px">${esc(r.summary)}</p>
    <div class="stats-grid" style="grid-template-columns:repeat(3,1fr);margin-bottom:6px">
      ${r.metrics.map((m) => `<div class="stat-cell"><span>${esc(m.label)}</span><strong>${esc(m.value)}</strong></div>`).join("")}
    </div>
    <div class="research-levels">
      ${r.levels.map((lv) => `<div class="stat-cell"><span>${esc(lv.label)}</span><strong class="${lv.tone === "up" ? "up" : lv.tone === "down" ? "down" : ""}">${esc(lv.value)}</strong></div>`).join("")}
    </div>
    <div class="research-cols">
      <div><strong class="down">下行风险</strong><ul>${r.risks.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>
      <div><strong class="up">潜在催化</strong><ul>${r.catalysts.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>
    </div>
    <div class="muted" style="margin-top:6px">引擎：${esc(r.engine)} · ${timeAgo(r.generatedAt)}</div>
  `;
}
