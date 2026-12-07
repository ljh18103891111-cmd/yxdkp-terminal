/**
 * Yxdkp terminal — Institutional Live Desk Controller
 * Drives 2.5s SSE prices, 2s L2 Order Book & Live Tape polling, 1s Funding Countdown,
 * 7 Zero-Gap Workspaces, YX> Command Bar, and ⌘K 818-Contract Global Search.
 */

import { apiGet, apiSend, connectMarketStream, mergeMarketQuotesDelta, mergeMarketMovers } from "./api.js";
import { createSafeAsync, createLatestController, createRafScheduler, debounce, isAbortError, loadUiState, saveUiState } from "./utils.js";
import { createTradingViewChart, drawOiSparkline, drawPulseCanvas } from "./charts.js";
import {
  esc, safeHref, fmtPrice, fmtPct, fmtCountdown, timeAgo,
  renderTickerTape, renderTopTelemetry, renderDeskQuotes, renderDeskHeader,
  renderMicrostructure, renderDeskQuickStats, renderDeskRight, renderMarketMatrix, renderNewsWorkspace,
  renderCycleScan, renderValueScan, renderSignals, renderRiskWorkspace,
  renderPortfolioWorkspace, renderDetailContent, renderResearchReport
} from "./views.js";

const PUBLIC_VIEW = document.documentElement.dataset.mode === "public";
const PAGES = PUBLIC_VIEW ? ["overview", "markets", "news"] : ["overview", "markets", "news", "scan", "signal", "risk", "portfolio"];
const MARKET_DRIVEN_PAGES = new Set(["overview", "markets", "risk"]);
const F_KEYS = ["all", "geo", "metals", "energy", "crypto", "stocks", "sectors", "apac"];
const THEMES = ["black-red", "dark", "light"];

const state = {
  page: "overview",
  deskSymbol: "bitcoin",
  deskQuote: null,
  deskInterval: "4h",
  deskCat: "all",
  deskShowVol: true,
  deskShowBoll: true,
  deskShowMa: true,
  deskShowRsi: true,
  rightTab: "gainers",

  marketFilter: "all",
  marketSort: "default",
  newsGroup: "all",
  selectedNewsId: null,
  signalDir: "all",
  selectedSignalId: null,
  audioEnabled: true,
  activePortfolioId: null,

  markets: null,
  prevPrices: new Map(),
  news: null,
  publicNews: null,
  intel: null,
  sources: [],
  pins: [],
  alerts: [],
  readingQueue: [],
  portfolios: [],
  portfolioSnapshot: null,
  pairs: [],
  cycleData: null,
  valueData: null,
  signalData: null,
  detailSymbol: null,

  paletteItems: [],
  paletteIdx: 0,
  pinSearchItems: []
};

let deskChart = null;
let deskChartReady = false;
let microRequest = null;
let microTimer = null;
let tabQuoteRequest = null;
let lastTabQuoteRequestAt = 0;
let marketStreamOnline = false;
let sharedAudioCtx = null;
let pinClearConfirmTimer = null;
let draggingPinId = null;
let serverTimeOffsetMs = 0;
let resyncTimer = null;
let resyncInFlight = false;
const deskGuard = createLatestController();
const microGuard = createLatestController();
const detailGuard = createLatestController();
const paletteGuard = createLatestController();
const pinSearchGuard = createLatestController();
const newsGuard = createLatestController();

// ── Audio Alert Chime ──
function playBeep() {
  if (!state.audioEnabled) return;
  try {
    sharedAudioCtx = sharedAudioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (sharedAudioCtx.state === "suspended") sharedAudioCtx.resume().catch(() => {});
    const ctx = sharedAudioCtx;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(1320, ctx.currentTime + 0.12);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.22);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.24);
  } catch {}
}

function formatApiError(err) {
  const suggestions = err?.data?.suggestions;
  if (Array.isArray(suggestions) && suggestions.length > 0 && !String(err.message || "").includes("你是指：")) {
    return `${err.message}（你是指：${suggestions.map((s) => `${s.symbol} ${s.label}`).join(" / ")}）`;
  }
  return err?.message || String(err || "未知错误");
}

function showToast(title, body = "") {
  const stack = document.getElementById("toastStack");
  const el = document.createElement("div");
  el.className = "toast";
  el.innerHTML = `<strong class="tone-amber">${esc(title)}</strong>${body ? `<div style="margin-top:2px">${esc(body)}</div>` : ""}`;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 4800);
}

const safeAsync = createSafeAsync((label, err) => {
  showToast(label, formatApiError(err));
});

// ── Live 1s Clock & Funding Countdown ──
function startClock() {
  const clockEl = document.getElementById("liveClock");
  const cdEl = document.getElementById("deskFundCd");
  const tick = () => {
    clockEl.textContent = new Date().toTimeString().slice(0, 8);
    if (state.deskQuote?.nextFundingTime && cdEl) {
      cdEl.textContent = fmtCountdown(state.deskQuote.nextFundingTime);
    }
  };
  tick();
  setInterval(tick, 1000);
}

function findDeskMarketQuote(symbol, quotes = state.markets?.quotes) {
  const upper = symbol.toUpperCase();
  return quotes?.find((quote) => quote.id === symbol || quote.futuresSymbol === upper);
}

function renderTabQuote() {
  const quote = state.deskQuote;
  const symbol = quote?.futuresSymbol || quote?.symbol || state.deskSymbol.toUpperCase();
  const price = fmtPrice(quote?.price, quote?.precision);
  let title = symbol;
  if (price !== "--") {
    title += ` ${price}`;
    if (Number.isFinite(quote.changePercent)) {
      const percent = Number(quote.changePercent.toFixed(2));
      if (percent === 0) title += " 0.00%";
      else title += ` ${percent > 0 ? "▲" : "▼"} ${fmtPct(percent)}`;
    }
  }
  title += " · Yxdkp";
  if (document.title !== title) document.title = title;
}

function updateDeskQuote(quote) {
  if (!quote) return;
  const current = state.deskQuote;
  if (current?.price != null && quote.price == null) return;
  if (current?.updatedAt && quote.updatedAt && quote.updatedAt < current.updatedAt) return;
  state.deskQuote = quote;
  renderTabQuote();
}

async function refreshTabQuote() {
  const selected = state.deskQuote;
  const now = Date.now();
  if (!selected || tabQuoteRequest || now - lastTabQuoteRequestAt < 2000) return;
  const symbol = selected.futuresSymbol || selected.id;
  if (marketStreamOnline && findDeskMarketQuote(symbol)) return;

  // The shared stream covers curated and watched symbols. Other symbols use cached market quotes.
  const request = new AbortController();
  tabQuoteRequest = request;
  lastTabQuoteRequestAt = now;
  try {
    const data = await apiGet(`/api/markets?id=${encodeURIComponent(symbol)}`, { signal: request.signal });
    if (tabQuoteRequest === request) updateDeskQuote(data.quotes?.[0]);
  } catch {} finally {
    if (tabQuoteRequest === request) tabQuoteRequest = null;
  }
}

// ── Live Desk Instrument Loader (TradingView v5 Chart + 2s Microstructure) ──
function deskHistoryPath(symbol, interval, view, fresh = false) {
  return `/api/history?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=500&view=${view}${fresh ? "&fresh=1" : ""}`;
}

function calibratedNowMs() {
  return Date.now() + serverTimeOffsetMs;
}

function clearPendingResync() {
  if (resyncTimer) {
    clearTimeout(resyncTimer);
    resyncTimer = null;
  }
}

function setDeskChartStatus(message = "") {
  document.getElementById("deskChartMount").classList.toggle("chart-unavailable", Boolean(message));
  if (message) document.getElementById("deskChartHud").textContent = message;
}

async function refreshDeskStats(symbol, interval, req) {
  try {
    const data = await apiGet(deskHistoryPath(symbol, interval, "stats"), { signal: req.signal });
    if (req.isCurrent()) renderDeskQuickStats(data.stats);
  } catch {}
}

async function selectDeskInstrument(symbolOrId, knownQuote = null, { navigate = true } = {}) {
  const req = deskGuard.next();
  const changed = state.deskSymbol !== symbolOrId;
  const interval = state.deskInterval;
  const quote = (!changed && state.deskQuote) || findDeskMarketQuote(symbolOrId) || knownQuote;

  if (changed) {
    microGuard.abort();
    microRequest = null;
    tabQuoteRequest?.abort();
    tabQuoteRequest = null;
    lastTabQuoteRequestAt = 0;
  }
  clearPendingResync();
  state.deskSymbol = symbolOrId;
  state.deskQuote = quote;
  renderTabQuote();
  deskChartReady = false;
  if (navigate && state.page !== "overview") setPage("overview");

  renderDeskQuoteList();
  renderDeskHeader(quote, state.pins, symbolOrId);
  setDeskChartStatus(`正在加载 ${quote?.futuresSymbol || quote?.symbol || symbolOrId} K 线…`);
  document.getElementById("sentDivTag").textContent = "--";
  renderDeskQuickStats(null);
  if (changed || !quote) renderMicrostructure(null, drawOiSparkline);
  if (quote) refreshMicrostructure();
  if (quote && interval !== "1d") refreshDeskStats(symbolOrId, interval, req);

  try {
    const data = await apiGet(deskHistoryPath(symbolOrId, interval, "chart"), { signal: req.signal });
    if (!req.isCurrent()) return;
    if (Number.isFinite(Number(data.serverTime))) {
      serverTimeOffsetMs = Number(data.serverTime) - Date.now();
    }
    updateDeskQuote(data.quote);
    saveUiState({ deskSymbol: data.quote?.id || symbolOrId, deskInterval: interval });
    renderDeskQuoteList();
    renderDeskHeader(state.deskQuote, state.pins, symbolOrId);
    document.getElementById("sentDivTag").textContent = data.divergence?.status || "--";
    if (interval === "1d") renderDeskQuickStats(data.stats);
    if (!quote) {
      refreshMicrostructure();
      if (interval !== "1d") refreshDeskStats(symbolOrId, interval, req);
    }
    if (!data.bars?.length) {
      setDeskChartStatus("暂无 K 线数据，点击标的重试");
      return;
    }

    if (!deskChart) {
      deskChart = createTradingViewChart(
        document.getElementById("deskChartMount"),
        document.getElementById("deskChartHud"),
        { onBarClose: silentResyncDeskKlines, includeBollingerAndRsi: false }
      );
    }
    const symAlerts = state.alerts.filter(
      (a) => a.instrumentId === data.quote?.id || String(a.symbol || "").toUpperCase() === String(data.quote?.symbol || "").toUpperCase()
    );
    deskChart.setData({
      symbolKey: `${data.quote?.id || symbolOrId}:${interval}`,
      interval,
      bars: data.bars,
      precision: data.quote?.precision ?? 2,
      alerts: symAlerts
    });
    deskChart.setOverlays({
      showVol: state.deskShowVol,
      showBoll: state.deskShowBoll,
      showMa: state.deskShowMa,
      showRsi: state.deskShowRsi
    });
    deskChartReady = true;
    setDeskChartStatus();
  } catch (err) {
    if (isAbortError(err) || !req.isCurrent()) return;
    setDeskChartStatus("K 线加载失败，点击标的重试");
    showToast("切换标的失败", formatApiError(err));
  }
}

function silentResyncDeskKlines(_info = null, { delayMs = 1500, retryCount = 0 } = {}) {
  if (!state.deskSymbol || !deskChartReady) return;
  const sym = state.deskSymbol;
  const iv = state.deskInterval;
  const seqAtStart = deskGuard.currentSeq();
  clearPendingResync();

  resyncTimer = setTimeout(async () => {
    resyncTimer = null;
    if (resyncInFlight || seqAtStart !== deskGuard.currentSeq() || sym !== state.deskSymbol || iv !== state.deskInterval || !deskChartReady) {
      return;
    }
    resyncInFlight = true;
    try {
      const data = await apiGet(deskHistoryPath(sym, iv, "chart", true));
      if (seqAtStart !== deskGuard.currentSeq() || sym !== state.deskSymbol || iv !== state.deskInterval || !data.bars?.length) return;
      if (Number.isFinite(Number(data.serverTime))) {
        serverTimeOffsetMs = Number(data.serverTime) - Date.now();
      }
      if (iv === "1d") renderDeskQuickStats(data.stats);
      const symAlerts = state.alerts.filter(
        (a) => a.instrumentId === data.quote?.id || String(a.symbol || "").toUpperCase() === String(data.quote?.symbol || "").toUpperCase()
      );
      const syncRes = deskChart.syncBars({
        symbolKey: `${data.quote?.id || sym}:${iv}`,
        interval: iv,
        bars: data.bars,
        precision: data.quote?.precision ?? 2,
        alerts: symAlerts
      });
      // If Binance hasn't published the freshly opened bar yet, retry once after 3s (never loop).
      if (syncRes?.stale && retryCount < 1) {
        silentResyncDeskKlines(_info, { delayMs: 3000, retryCount: retryCount + 1 });
      }
    } catch {} finally {
      resyncInFlight = false;
    }
  }, delayMs);
}

async function refreshMicrostructure() {
  if (state.page !== "overview" || !state.deskQuote || microRequest) return;
  const sym = state.deskQuote.futuresSymbol || state.deskQuote.id;
  const req = microGuard.next();
  microRequest = req;
  try {
    const micro = await apiGet(`/api/microstructure?symbol=${encodeURIComponent(sym)}`, { signal: req.signal });
    if (!req.isCurrent()) return;
    if (micro.quote) {
      const streamCoversDesk = marketStreamOnline && Boolean(findDeskMarketQuote(sym));
      if (!streamCoversDesk) {
        updateDeskQuote(micro.quote);
        renderDeskHeader(state.deskQuote, state.pins);
        if (deskChartReady) deskChart.updateLivePrice(state.deskQuote.price, calibratedNowMs());
      }
    }
    renderMicrostructure(micro, drawOiSparkline);
  } catch {} finally {
    if (microRequest === req) microRequest = null;
  }
}

function startMicroPolling() {
  if (microTimer) clearInterval(microTimer);
  microTimer = setInterval(() => {
    if (state.page === "overview" && !document.hidden) refreshMicrostructure();
    else refreshTabQuote();
  }, 2000);
}

// ── Page Navigation ──
function setPage(page) {
  if (!PAGES.includes(page)) page = "overview";
  state.page = page;
  location.hash = `#${page}`;
  document.querySelectorAll(".ws-tab").forEach((btn) => {
    const active = btn.dataset.page === page;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  document.querySelectorAll(".ws-panel").forEach((p) => {
    p.hidden = p.dataset.panel !== page;
  });

  if (page === "overview" && deskChart) {
    setTimeout(() => deskChart.resize(), 40);
  }
  if (PUBLIC_VIEW && page === "news" && !state.news) loadNews();
  if (page === "scan" && !state.cycleData) loadCycleAndValue();
  if (page === "signal" && !state.signalData) loadSignals();
  if (page === "risk" && !state.pairs.length) loadPairs();
  if (page === "portfolio") loadPortfolioSnapshot();
  renderCurrentView();
}

function handleServerAlert(payload) {
  if (!payload) return;
  if (Array.isArray(payload.alerts)) {
    state.alerts = payload.alerts;
  } else if (payload.alert) {
    const idx = state.alerts.findIndex((a) => a.id === payload.alert.id);
    if (idx >= 0) state.alerts[idx] = payload.alert;
    else state.alerts.unshift(payload.alert);
  }
  playBeep();
  const sym = payload.quote?.symbol || payload.alert?.symbol || "";
  showToast(`预警触发: ${sym}`, payload.message || `${sym} 触发价格穿越预警`);
  if (!document.hidden) renderCurrentView();
}

function renderDeskQuoteList() {
  renderDeskQuotes({
    quotes: state.markets?.quotes || [],
    pins: state.pins,
    cat: state.deskCat,
    filterText: document.getElementById("deskFilterInput").value,
    activeSymbol: state.deskQuote?.id || state.deskSymbol,
    prevPrices: state.prevPrices
  });
}

function setDeskCategory(cat) {
  if (cat === state.deskCat) return;
  state.deskCat = cat;
  document.querySelectorAll("#deskCatTabs .dcat").forEach((b) => {
    const active = b.dataset.dcat === cat;
    b.classList.toggle("active", active);
    b.setAttribute("aria-pressed", String(active));
  });
  document.getElementById("deskQuoteTableWrap").scrollTop = 0;
  renderDeskQuoteList();
}

function renderCurrentView() {
  const quotes = state.markets?.quotes || [];
  if (quotes.length) renderTickerTape(document.getElementById("tickerTape"), quotes, state.prevPrices);
  renderTopTelemetry({ intel: state.intel, sources: state.sources });

  if (state.page === "overview") {
    renderDeskQuoteList();
    if (state.deskQuote) {
      renderDeskHeader(state.deskQuote, state.pins);
      if (deskChartReady) deskChart.updateLivePrice(state.deskQuote.price, calibratedNowMs());
    }
    renderDeskRight({ intel: state.intel, markets: state.markets, news: PUBLIC_VIEW ? state.publicNews : state.news, rightTab: state.rightTab });
  } else if (state.page === "markets") {
    renderMarketMatrix({
      quotes,
      pins: state.pins,
      filter: state.marketFilter,
      search: document.getElementById("marketSearch")?.value || "",
      sort: state.marketSort,
      prevPrices: state.prevPrices
    });
  } else if (state.page === "news") {
    renderNewsWorkspace(state.news, state.selectedNewsId, quotes);
  } else if (state.page === "scan") {
    if (state.cycleData) renderCycleScan(state.cycleData);
    if (state.valueData) renderValueScan(state.valueData);
  } else if (state.page === "signal") {
    if (state.signalData) renderSignals(state.signalData, state.signalDir, state.selectedSignalId);
  } else if (state.page === "risk") {
    renderRiskWorkspace({ alerts: state.alerts, pairs: state.pairs, sectors: state.intel?.sectors, quotes, pins: state.pins });
    drawPulseCanvas(document.getElementById("pulseCanvas"), quotes);
  } else if (state.page === "portfolio") {
    renderPortfolioWorkspace({ portfolios: state.portfolios, snapshot: state.portfolioSnapshot, intel: state.intel });
  }
}

const scheduleRender = createRafScheduler(() => {
  if (document.hidden) return;
  renderCurrentView();
});

function updateMarketsData(next) {
  if (state.markets?.quotes) {
    for (const q of state.markets.quotes) state.prevPrices.set(q.id, q.price);
  }
  state.markets = next;
  const selected = state.deskQuote?.futuresSymbol || state.deskQuote?.id || state.deskSymbol;
  const streamedQuote = findDeskMarketQuote(selected, next?.quotes);
  updateDeskQuote(streamedQuote);
  if (!streamedQuote && (document.hidden || state.page !== "overview")) refreshTabQuote();
  if (document.hidden) return;
  if (MARKET_DRIVEN_PAGES.has(state.page)) {
    scheduleRender();
  } else {
    scheduleNonMarketHeaderRender();
  }
}

const scheduleNonMarketHeaderRender = createRafScheduler(() => {
  if (document.hidden) return;
  const quotes = state.markets?.quotes || [];
  if (quotes.length) renderTickerTape(document.getElementById("tickerTape"), quotes, state.prevPrices);
  renderTopTelemetry({ intel: state.intel, sources: state.sources });
});

// ── Bootstrap & Loaders ──
async function bootstrap(force = false) {
  if (PUBLIC_VIEW) {
    try {
      updateMarketsData(await apiGet("/api/markets"));
      renderCurrentView();
    } catch (err) {
      showToast("行情暂不可用", formatApiError(err));
    }
    return;
  }
  const qs = force ? "?force=1" : "";
  const [marketsRes, newsRes, intelRes, sourcesRes, pinsRes, alertsRes, rqRes, pfRes] = await Promise.allSettled([
    apiGet(`/api/markets${qs}`),
    apiGet(`/api/news${qs}`),
    apiGet("/api/intelligence"),
    apiGet("/api/sources"),
    apiGet("/api/persist/pins"),
    apiGet("/api/persist/alerts"),
    apiGet("/api/persist/reading-queue"),
    apiGet("/api/portfolio-snapshot")
  ]);

  if (pinsRes.status === "fulfilled") state.pins = pinsRes.value.pins || [];
  if (alertsRes.status === "fulfilled") state.alerts = alertsRes.value.alerts || [];
  if (rqRes.status === "fulfilled") { state.readingQueue = rqRes.value.items || []; updateReadingQueueBadge(); }
  if (pfRes.status === "fulfilled") {
    state.portfolios = pfRes.value.portfolios || [];
    state.portfolioSnapshot = pfRes.value.snapshot;
    state.activePortfolioId = state.portfolioSnapshot?.portfolioId;
  }
  if (marketsRes.status === "fulfilled") updateMarketsData(marketsRes.value);
  if (newsRes.status === "fulfilled") state.news = newsRes.value;
  if (intelRes.status === "fulfilled") state.intel = intelRes.value;
  if (sourcesRes.status === "fulfilled") state.sources = sourcesRes.value.sources || [];
  renderCurrentView();
}

const loadNews = safeAsync(async (force = false) => {
  const q = document.getElementById("newsSearch")?.value || "";
  const req = newsGuard.next();
  const data = await apiGet(`/api/news?group=${encodeURIComponent(state.newsGroup)}&q=${encodeURIComponent(q)}${force && !PUBLIC_VIEW ? "&force=1" : ""}`, { signal: req.signal });
  if (!req.isCurrent()) return;
  state.news = data;
  renderCurrentView();
}, "加载资讯失败");

const refreshPublicNews = safeAsync(async () => {
  state.publicNews = await apiGet("/api/news?limit=28");
  if (state.page === "overview") renderCurrentView();
  else if (state.page === "news") loadNews();
}, "加载资讯失败");

const loadCycleAndValue = safeAsync(async () => {
  const statusEl = document.getElementById("scanStatus");
  statusEl.textContent = "扫描中…";
  try {
    const scenario = document.getElementById("scanScenario").value;
    const range = document.getElementById("scanRange").value;
    const interval = document.getElementById("scanInterval").value;
    const sort = document.getElementById("scanSort").value;
    const minScore = document.getElementById("scanMinScore").value || 0;
    const symbols = document.getElementById("scanSymbols").value.trim();
    const [cycle, val] = await Promise.all([
      apiGet(`/api/cycle-scan?scenario=${scenario}&range=${range}&interval=${interval}&sort=${sort}&minScore=${minScore}&symbols=${encodeURIComponent(symbols)}`),
      state.valueData ? Promise.resolve(state.valueData) : apiGet("/api/value-scan")
    ]);
    state.cycleData = cycle;
    state.valueData = val;
    renderCycleScan(cycle);
    renderValueScan(val);
  } catch (err) {
    statusEl.textContent = "就绪（上次扫描失败）";
    throw err;
  }
}, "周期扫描失败");

const loadSignals = safeAsync(async (force = false) => {
  state.signalData = await apiGet(`/api/trading-signals${force ? "?force=1" : ""}`);
  if (!state.selectedSignalId && state.signalData.signals?.[0]) state.selectedSignalId = state.signalData.signals[0].id;
  renderSignals(state.signalData, state.signalDir, state.selectedSignalId);
}, "加载交易信号失败");

const loadPairs = safeAsync(async () => {
  const res = await apiGet("/api/pairs/ratios");
  state.pairs = res.pairs || [];
  renderCurrentView();
}, "加载跨资产比值失败");

const loadPortfolioSnapshot = safeAsync(async (id = state.activePortfolioId) => {
  const res = await apiGet(`/api/portfolio-snapshot${id ? `?id=${encodeURIComponent(id)}` : ""}`);
  state.portfolios = res.portfolios || [];
  state.portfolioSnapshot = res.snapshot;
  state.activePortfolioId = res.snapshot?.portfolioId;
  renderPortfolioWorkspace({ portfolios: state.portfolios, snapshot: state.portfolioSnapshot, intel: state.intel });
}, "加载组合数据失败");

// ── Deep Research Drawer ──
async function openDetail(symbolOrId) {
  const req = detailGuard.next();
  state.detailSymbol = symbolOrId;
  document.getElementById("detailBackdrop").hidden = false;
  document.getElementById("detailDrawer").hidden = false;
  document.getElementById("researchBody").textContent = "本地量化引擎生成研判中…";
  try {
    const [hist, report] = await Promise.all([
      apiGet(`/api/history?symbol=${encodeURIComponent(symbolOrId)}&interval=1d&limit=365`, { signal: req.signal }),
      apiGet(`/api/research?symbol=${encodeURIComponent(symbolOrId)}`, { signal: req.signal })
    ]);
    if (!req.isCurrent()) return;
    renderDetailContent(hist, state.pins);
    renderResearchReport(report);
  } catch (err) {
    if (isAbortError(err) || !req.isCurrent()) return;
    document.getElementById("researchBody").textContent = `研判加载失败：${formatApiError(err)}`;
    showToast("加载研判失败", formatApiError(err));
  }
}

function closeDetail() {
  detailGuard.abort();
  document.getElementById("detailBackdrop").hidden = true;
  document.getElementById("detailDrawer").hidden = true;
}

// ── Reading Queue ──
function updateReadingQueueBadge() {
  const b = document.getElementById("rqBadge");
  b.textContent = String(state.readingQueue.length);
  b.hidden = state.readingQueue.length === 0;
  document.getElementById("rqList").innerHTML = state.readingQueue.length
    ? state.readingQueue.map((item) => `<div class="src-row ok">
        <a href="${esc(safeHref(item.link))}" target="_blank" rel="noopener noreferrer" style="color:var(--text);text-decoration:none;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(item.title)}</a>
        <button class="btn-icon" data-rm-rq="${esc(item.id)}">✕</button>
      </div>`).join("")
    : `<div class="empty-msg">阅读队列为空</div>`;
}

const toggleReadingQueueItem = safeAsync(async (newsId) => {
  const item = state.news?.items?.find((i) => i.id === newsId);
  if (!item) return;
  const exists = state.readingQueue.some((x) => x.id === newsId);
  const next = exists
    ? state.readingQueue.filter((x) => x.id !== newsId)
    : [{ id: item.id, title: item.title, link: item.link, sourceName: item.sourceName, publishedAt: item.publishedAt }, ...state.readingQueue];
  const res = await apiSend("/api/persist/reading-queue", "PUT", { items: next });
  state.readingQueue = res.items || [];
  updateReadingQueueBadge();
  showToast(exists ? "已移出阅读队列" : "已加入阅读队列", item.title.slice(0, 38));
}, "更新阅读队列失败");

// ── YX> Command Parser ──
async function executeCommand(raw) {
  const cmd = String(raw || "").trim();
  if (!cmd) return;
  const lower = cmd.toLowerCase();

  if (lower === "刷新" || lower === "refresh") {
    await bootstrap(true);
    if (!PUBLIC_VIEW) showToast("全市场已强制同步");
    return;
  }
  if (["驾驶舱", "总览", "overview"].includes(lower)) return setPage("overview");
  if (["行情", "矩阵", "markets"].includes(lower)) return setPage("markets");
  if (["新闻", "快讯", "news"].includes(lower)) return setPage("news");
  if (PUBLIC_VIEW) return selectDeskInstrument(cmd.replace(/^(打开|open)\s+/i, "").trim());
  if (["周期", "价值", "scan"].includes(lower)) return setPage("scan");
  if (["信号", "signal"].includes(lower)) return setPage("signal");
  if (["风险", "预警", "risk"].includes(lower)) return setPage("risk");
  if (["组合", "portfolio"].includes(lower)) return setPage("portfolio");

  if (cmd.startsWith("预警 ") || cmd.startsWith("alert ")) {
    const expr = cmd.replace(/^(预警|alert)\s+/i, "").trim();
    try {
      const res = await apiSend("/api/persist/alerts", "POST", { expr });
      state.alerts = res.alerts || [];
      setPage("risk");
      showToast("已添加预警", expr);
    } catch (err) { showToast("预警错误", formatApiError(err)); }
    return;
  }

  if (cmd.startsWith("搜索 ") || cmd.startsWith("search ")) {
    const q = cmd.replace(/^(搜索|search)\s+/i, "").trim();
    document.getElementById("newsSearch").value = q;
    setPage("news");
    await loadNews();
    return;
  }

  if (cmd.startsWith("分析 ") || cmd.startsWith("analyze ")) {
    const sym = cmd.replace(/^(分析|analyze)\s+/i, "").trim();
    await selectDeskInstrument(sym);
    await openDetail(sym);
    return;
  }

  const sym = cmd.replace(/^(打开|open)\s+/i, "").trim();
  await selectDeskInstrument(sym);
}

// ── Watchlist (Pins) Helpers ──
function mergeQuotesIntoMarkets(incomingList) {
  if (!Array.isArray(incomingList) || incomingList.length === 0) return;
  if (!state.markets) state.markets = { quotes: [] };
  const existing = state.markets.quotes || [];
  const byId = new Map(existing.map((q) => [q.id, q]));
  let changed = false;
  for (const q of incomingList) {
    if (!q || !q.id) continue;
    byId.set(q.id, q);
    changed = true;
  }
  if (changed) {
    state.markets = { ...state.markets, quotes: Array.from(byId.values()) };
  }
}

function syncDetailPinButton() {
  if (!state.detailSymbol) return;
  const q = state.markets?.quotes?.find((x) => x.id === state.detailSymbol || x.futuresSymbol === state.detailSymbol);
  const pinId = q?.id || state.detailSymbol;
  const btn = document.getElementById("detailPinBtn");
  if (btn) btn.textContent = state.pins.includes(pinId) ? "★ 已关注" : "☆ 关注";
}

function renderPaletteResults() {
  const pinSet = new Set(state.pins || []);
  const el = document.getElementById("paletteResults");
  if (!el) return;
  el.innerHTML = state.paletteItems.length
    ? state.paletteItems.map((item, i) => {
        const pinned = pinSet.has(item.id);
        return `<div class="palette-item ${i === state.paletteIdx ? "selected" : ""}" data-pal-idx="${i}">
          <div><strong class="tone-amber mono">${esc(item.futuresSymbol || item.symbol)}</strong> <span>${esc(item.label)}</span> <span class="tag">${esc((item.group || "").toUpperCase())}</span></div>
          <div class="palette-item-right mono">
            <span>${fmtPrice(item.price, item.precision)}</span>
            <span class="${(item.changePercent || 0) >= 0 ? "up" : "down"}">${fmtPct(item.changePercent)}</span>
            <button type="button" class="pal-pin-btn ${pinned ? "active" : ""}" data-toggle-pin="${esc(item.id)}" title="${pinned ? "移出自选" : "加入自选"}">${pinned ? "★" : "☆"}</button>
          </div>
        </div>`;
      }).join("")
    : `<div class="empty-msg">未找到匹配合约</div>`;
}

function renderPinAddDropdown() {
  const drop = document.getElementById("pinAddDropdown");
  if (!drop || drop.hidden) return;
  const pinSet = new Set(state.pins || []);
  drop.innerHTML = state.pinSearchItems.length
    ? state.pinSearchItems.map((item) => {
        const pinned = pinSet.has(item.id);
        return `<div class="pin-add-item" data-pin-add-row="${esc(item.id)}">
          <div class="pin-add-info">
            <strong class="mono">${esc(item.symbol)}</strong>
            <span class="muted">${esc(item.label)}</span>
          </div>
          <div class="pin-add-right">
            <span class="mono ${(item.changePercent || 0) >= 0 ? "up" : "down"}">${fmtPrice(item.price, item.precision)}</span>
            <button type="button" class="pin-add-toggle ${pinned ? "added" : ""}" data-toggle-pin="${esc(item.id)}">${pinned ? "✓ 已选" : "+ 自选"}</button>
          </div>
        </div>`;
      }).join("")
    : `<div class="empty-msg">未找到匹配标的</div>`;
}

function closePinAddDropdown() {
  const drop = document.getElementById("pinAddDropdown");
  if (drop) drop.hidden = true;
}

const searchPinAdd = safeAsync(async (q) => {
  const req = pinSearchGuard.next();
  const res = await apiGet(`/api/instruments/search?q=${encodeURIComponent(q)}&limit=20`, { signal: req.signal });
  if (!req.isCurrent()) return;
  state.pinSearchItems = res.items || [];
  const drop = document.getElementById("pinAddDropdown");
  if (drop) {
    drop.hidden = false;
    renderPinAddDropdown();
  }
}, "搜索自选标的失败");

function refreshPinDependentViews() {
  if (state.deskQuote) renderDeskHeader(state.deskQuote, state.pins);
  syncDetailPinButton();
  renderCurrentView();
  if (!document.getElementById("cmdPalette")?.hidden) renderPaletteResults();
  if (!document.getElementById("pinAddDropdown")?.hidden) renderPinAddDropdown();
}

const togglePinById = safeAsync(async (rawId, action = null) => {
  if (!rawId) return;
  const payload = action ? { id: rawId, action } : { id: rawId };
  const res = await apiSend("/api/persist/pins", "POST", payload);
  state.pins = res.pins || [];
  if (res.quote) mergeQuotesIntoMarkets([res.quote]);
  refreshPinDependentViews();
  const label = res.quote?.symbol || rawId;
  showToast(res.pinned ? `已加入自选: ${label}` : `已移出自选: ${label}`);
}, "更新自选失败");

const savePinOrder = safeAsync(async (nextPins) => {
  state.pins = [...nextPins];
  refreshPinDependentViews();
  const res = await apiSend("/api/persist/pins", "PUT", { pins: nextPins });
  state.pins = res.pins || [];
  if (res.quotes) mergeQuotesIntoMarkets(res.quotes);
  refreshPinDependentViews();
}, "保存自选顺序失败");

function movePinOrder(id, delta) {
  const idx = state.pins.indexOf(id);
  const nextIdx = idx + delta;
  if (idx < 0 || nextIdx < 0 || nextIdx >= state.pins.length) return;
  const next = [...state.pins];
  const [item] = next.splice(idx, 1);
  next.splice(nextIdx, 0, item);
  savePinOrder(next);
}

function reorderPinIds(fromId, toId) {
  if (!fromId || !toId || fromId === toId) return;
  const fromIdx = state.pins.indexOf(fromId);
  const toIdx = state.pins.indexOf(toId);
  if (fromIdx < 0 || toIdx < 0) return;
  const next = [...state.pins];
  const [item] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, item);
  savePinOrder(next);
}

const resetPinsToDefault = safeAsync(async () => {
  const res = await apiSend("/api/persist/pins", "POST", { action: "reset" });
  state.pins = res.pins || [];
  if (res.quotes) mergeQuotesIntoMarkets(res.quotes);
  refreshPinDependentViews();
  showToast("已恢复默认推荐自选");
}, "恢复默认自选失败");

const clearAllPins = safeAsync(async () => {
  const res = await apiSend("/api/persist/pins", "PUT", { pins: [] });
  state.pins = res.pins || [];
  refreshPinDependentViews();
  showToast("已清空自选列表", "可随时搜索添加或点「默认」恢复");
}, "清空自选失败");

// ── ⌘K Global 818-Contract Palette ──
async function openPalette() {
  document.getElementById("paletteBackdrop").hidden = false;
  document.getElementById("cmdPalette").hidden = false;
  const input = document.getElementById("paletteInput");
  input.value = "";
  input.focus();
  await searchPalette("");
}

function closePalette() {
  document.getElementById("paletteBackdrop").hidden = true;
  document.getElementById("cmdPalette").hidden = true;
}

const searchPalette = safeAsync(async (q) => {
  const req = paletteGuard.next();
  const res = await apiGet(`/api/instruments/search?q=${encodeURIComponent(q)}&limit=28`, { signal: req.signal });
  if (!req.isCurrent()) return;
  state.paletteItems = res.items || [];
  state.paletteIdx = 0;
  renderPaletteResults();
}, "搜索合约失败");

// ── Events ──
function changeTheme(theme) {
  document.documentElement.dataset.theme = theme;
  document.getElementById("themeSelect").value = theme;
  try {
    localStorage.setItem("yxdkp_theme", theme);
  } catch {
    // The current page can still switch themes when browser storage is unavailable.
  }
  deskChart?.applyTheme();
  renderCurrentView();
}

function bindEvents() {
  document.addEventListener("click", async (ev) => {
    if (!ev.target.closest(".pins-add-wrap")) {
      closePinAddDropdown();
    }

    // Watchlist (pins) actions must run BEFORE row selection/open delegates
    const togglePinBtn = ev.target.closest("[data-toggle-pin]");
    if (togglePinBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      await togglePinById(togglePinBtn.dataset.togglePin);
      return;
    }
    const rmPinBtn = ev.target.closest("[data-pin-remove]");
    if (rmPinBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      await togglePinById(rmPinBtn.dataset.pinRemove, "remove");
      return;
    }
    const movePinBtn = ev.target.closest("[data-pin-move]");
    if (movePinBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      movePinOrder(movePinBtn.dataset.pinId, Number(movePinBtn.dataset.pinMove));
      return;
    }
    const pinAddFocus = ev.target.closest("[data-pin-add-focus]");
    if (pinAddFocus) {
      ev.preventDefault();
      ev.stopPropagation();
      const inp = document.getElementById("pinAddInput");
      if (inp) {
        inp.focus();
        searchPinAdd(inp.value.trim());
      }
      return;
    }
    const pinReset = ev.target.closest("[data-pin-reset]");
    if (pinReset) {
      ev.preventDefault();
      ev.stopPropagation();
      await resetPinsToDefault();
      return;
    }
    const pinAddRow = ev.target.closest("[data-pin-add-row]");
    if (pinAddRow) {
      ev.preventDefault();
      ev.stopPropagation();
      await togglePinById(pinAddRow.dataset.pinAddRow);
      return;
    }

    const deskSel = ev.target.closest("[data-desk-select]");
    if (deskSel) {
      ev.stopPropagation();
      selectDeskInstrument(deskSel.dataset.deskSelect);
      return;
    }
    const deskCat = ev.target.closest("[data-desk-cat]");
    if (deskCat) {
      setDeskCategory(deskCat.dataset.deskCat);
      return;
    }
    const openEl = ev.target.closest("[data-open]");
    if (openEl) {
      if (PUBLIC_VIEW) selectDeskInstrument(openEl.dataset.open);
      else openDetail(openEl.dataset.open);
      return;
    }
    const newsSel = ev.target.closest("[data-news-select]");
    if (newsSel && !ev.target.closest("a") && !ev.target.closest("button")) {
      state.selectedNewsId = newsSel.dataset.newsSelect;
      if (state.page === "news") renderNewsWorkspace(state.news, state.selectedNewsId, state.markets?.quotes || []);
      return;
    }
    const gotoEl = ev.target.closest("[data-goto]");
    if (gotoEl) { ev.preventDefault(); setPage(gotoEl.dataset.goto); return; }

    const sigEl = ev.target.closest("[data-sig-id]");
    if (sigEl) { state.selectedSignalId = sigEl.dataset.sigId; renderSignals(state.signalData, state.signalDir, state.selectedSignalId); return; }

    const rearmAlert = ev.target.closest("[data-rearm-alert]");
    if (rearmAlert) {
      await safeAsync(async () => {
        const res = await apiSend(`/api/persist/alerts?id=${encodeURIComponent(rearmAlert.dataset.rearmAlert)}`, "PATCH", {});
        state.alerts = res.alerts || [];
        renderCurrentView();
        showToast("预警已重新武装");
      }, "重新武装预警失败")();
      return;
    }
    const delAlert = ev.target.closest("[data-del-alert]");
    if (delAlert) {
      await safeAsync(async () => {
        const res = await apiSend(`/api/persist/alerts?id=${encodeURIComponent(delAlert.dataset.delAlert)}`, "DELETE");
        state.alerts = res.alerts || [];
        renderCurrentView();
      }, "删除预警失败")();
      return;
    }
    const saveRq = ev.target.closest("[data-save-rq]");
    if (saveRq) { ev.stopPropagation(); await toggleReadingQueueItem(saveRq.dataset.saveRq); return; }
    const rmRq = ev.target.closest("[data-rm-rq]");
    if (rmRq) {
      await safeAsync(async () => {
        const next = state.readingQueue.filter((x) => x.id !== rmRq.dataset.rmRq);
        const res = await apiSend("/api/persist/reading-queue", "PUT", { items: next });
        state.readingQueue = res.items || [];
        updateReadingQueueBadge();
      }, "移出阅读队列失败")();
      return;
    }
    const delTx = ev.target.closest("[data-del-tx]");
    if (delTx && state.activePortfolioId) {
      await safeAsync(async () => {
        const res = await apiSend(`/api/portfolios/${encodeURIComponent(state.activePortfolioId)}/tx?txId=${encodeURIComponent(delTx.dataset.delTx)}`, "DELETE");
        state.portfolioSnapshot = res.snapshot;
        renderPortfolioWorkspace({ portfolios: state.portfolios, snapshot: state.portfolioSnapshot, intel: state.intel });
      }, "删除流水失败")();
      return;
    }
    const palItem = ev.target.closest("[data-pal-idx]");
    if (palItem) {
      const item = state.paletteItems[Number(palItem.dataset.palIdx)];
      if (item) { closePalette(); selectDeskInstrument(item.futuresSymbol || item.id, item); }
    }
  });

  // Workspace tabs
  document.getElementById("workspaceTabs").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-page]");
    if (btn) setPage(btn.dataset.page);
  });

  // Desk left category, filter, watchlist toolbar & drag-sort
  document.getElementById("deskCatTabs").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-dcat]");
    if (btn) {
      closePinAddDropdown();
      setDeskCategory(btn.dataset.dcat);
    }
  });
  document.getElementById("deskFilterInput").addEventListener("input", () => {
    document.getElementById("deskQuoteTableWrap").scrollTop = 0;
    renderDeskQuoteList();
  });

  const pinAddInput = document.getElementById("pinAddInput");
  if (pinAddInput) {
    pinAddInput.addEventListener("focus", () => searchPinAdd(pinAddInput.value.trim()));
    pinAddInput.addEventListener("input", debounce((ev) => searchPinAdd(ev.target.value.trim()), 120));
    pinAddInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        ev.stopPropagation();
        closePinAddDropdown();
        pinAddInput.blur();
      } else if (ev.key === "Enter") {
        ev.preventDefault();
        const first = state.pinSearchItems[0];
        if (first) togglePinById(first.id, "add");
      }
    });
  }

  document.getElementById("pinResetBtn")?.addEventListener("click", () => resetPinsToDefault());
  const pinClearBtn = document.getElementById("pinClearBtn");
  if (pinClearBtn) {
    pinClearBtn.addEventListener("click", async () => {
      if (!state.pins.length) return;
      if (pinClearBtn.dataset.confirm === "1") {
        clearTimeout(pinClearConfirmTimer);
        pinClearBtn.dataset.confirm = "";
        pinClearBtn.textContent = "清空";
        await clearAllPins();
      } else {
        pinClearBtn.dataset.confirm = "1";
        pinClearBtn.textContent = "确认?";
        clearTimeout(pinClearConfirmTimer);
        pinClearConfirmTimer = setTimeout(() => {
          pinClearBtn.dataset.confirm = "";
          pinClearBtn.textContent = "清空";
        }, 3000);
      }
    });
  }

  document.getElementById("riskManagePinsBtn")?.addEventListener("click", () => {
    setPage("overview");
    setDeskCategory("pins");
    setTimeout(() => {
      const inp = document.getElementById("pinAddInput");
      if (inp) {
        inp.focus();
        searchPinAdd("");
      }
    }, 60);
  });

  // Drag-and-drop reordering in ★关注 mode
  const deskBody = document.getElementById("deskQuoteBody");
  if (deskBody) {
    deskBody.addEventListener("dragstart", (ev) => {
      const row = ev.target.closest("tr.q-row");
      if (!row || !row.draggable) return;
      draggingPinId = row.dataset.pinId || null;
      row.classList.add("dragging");
      if (ev.dataTransfer) {
        ev.dataTransfer.effectAllowed = "move";
        ev.dataTransfer.setData("text/plain", draggingPinId || "");
      }
    });
    deskBody.addEventListener("dragover", (ev) => {
      if (!draggingPinId) return;
      const row = ev.target.closest("tr.q-row");
      if (!row || row.dataset.pinId === draggingPinId) return;
      ev.preventDefault();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
      deskBody.querySelectorAll("tr.drag-over").forEach((r) => {
        if (r !== row) r.classList.remove("drag-over");
      });
      row.classList.add("drag-over");
    });
    deskBody.addEventListener("dragleave", (ev) => {
      const row = ev.target.closest("tr.q-row");
      if (row) row.classList.remove("drag-over");
    });
    deskBody.addEventListener("drop", (ev) => {
      if (!draggingPinId) return;
      ev.preventDefault();
      const row = ev.target.closest("tr.q-row");
      deskBody.querySelectorAll("tr.drag-over, tr.dragging").forEach((r) => r.classList.remove("drag-over", "dragging"));
      const targetId = row?.dataset.pinId;
      const sourceId = draggingPinId;
      draggingPinId = null;
      if (targetId && sourceId && targetId !== sourceId) {
        reorderPinIds(sourceId, targetId);
      }
    });
    deskBody.addEventListener("dragend", () => {
      draggingPinId = null;
      deskBody.querySelectorAll("tr.drag-over, tr.dragging").forEach((r) => r.classList.remove("drag-over", "dragging"));
    });
  }

  // Desk chart controls
  document.getElementById("deskIntervals").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-div]");
    if (!btn) return;
    state.deskInterval = btn.dataset.div;
    saveUiState({ deskInterval: state.deskInterval });
    document.querySelectorAll("#deskIntervals .iv-btn").forEach((b) => b.classList.toggle("active", b === btn));
    selectDeskInstrument(state.deskSymbol);
  });
  document.getElementById("deskToggleVol").addEventListener("click", (ev) => {
    state.deskShowVol = !state.deskShowVol;
    ev.currentTarget.classList.toggle("active", state.deskShowVol);
    ev.currentTarget.setAttribute("aria-pressed", String(state.deskShowVol));
    saveUiState({ deskShowVol: state.deskShowVol });
    deskChart?.setOverlays({ showVol: state.deskShowVol });
  });
  document.getElementById("deskToggleBoll")?.addEventListener("click", (ev) => {
    state.deskShowBoll = !state.deskShowBoll;
    ev.target.classList.toggle("active", state.deskShowBoll);
    saveUiState({ deskShowBoll: state.deskShowBoll });
    deskChart?.setOverlays({ showBoll: state.deskShowBoll });
  });
  document.getElementById("deskToggleMa").addEventListener("click", (ev) => {
    state.deskShowMa = !state.deskShowMa;
    ev.currentTarget.classList.toggle("active", state.deskShowMa);
    ev.currentTarget.setAttribute("aria-pressed", String(state.deskShowMa));
    saveUiState({ deskShowMa: state.deskShowMa });
    deskChart?.setOverlays({ showMa: state.deskShowMa });
  });
  document.getElementById("deskToggleRsi")?.addEventListener("click", (ev) => {
    state.deskShowRsi = !state.deskShowRsi;
    ev.target.classList.toggle("active", state.deskShowRsi);
    saveUiState({ deskShowRsi: state.deskShowRsi });
    deskChart?.setOverlays({ showRsi: state.deskShowRsi });
  });
  document.getElementById("deskFullscreenBtn").addEventListener("click", (ev) => {
    const pane = document.getElementById("deskChartPane");
    const isFs = pane.classList.toggle("fullscreen");
    ev.target.classList.toggle("active", isFs);
    setTimeout(() => deskChart?.resize(), 30);
  });
  document.getElementById("tvDrawTools").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-tool]");
    if (!btn) return;
    const tool = btn.dataset.tool;
    if (tool === "fit" || tool === "clear") {
      deskChart?.setTool(tool);
      return;
    }
    document.querySelectorAll("#tvDrawTools .tv-tool").forEach((b) => b.classList.toggle("active", b === btn));
    deskChart?.setTool(tool);
  });
  document.getElementById("deskPinBtn").addEventListener("click", () => {
    const id = state.deskQuote?.id || state.deskSymbol;
    togglePinById(id);
  });
  document.getElementById("deskDeepBtn").addEventListener("click", () => openDetail(state.deskSymbol));

  // Right bottom 818 radar tabs
  document.getElementById("rightRadarTabs").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-rtab]");
    if (!btn) return;
    state.rightTab = btn.dataset.rtab;
    document.querySelectorAll("#rightRadarTabs .mtab").forEach((b) => b.classList.toggle("active", b === btn));
    renderCurrentView();
  });

  // Market Matrix controls
  document.getElementById("marketGroupTabs").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-filter]");
    if (!btn) return;
    state.marketFilter = btn.dataset.filter;
    document.querySelectorAll("#marketGroupTabs .pill").forEach((b) => b.classList.toggle("active", b === btn));
    renderCurrentView();
  });
  document.getElementById("marketSearch").addEventListener("input", () => renderCurrentView());
  document.getElementById("marketSort").addEventListener("change", (ev) => { state.marketSort = ev.target.value; renderCurrentView(); });

  // News controls
  document.getElementById("newsGroupTabs").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-news-group]");
    if (!btn) return;
    state.newsGroup = btn.dataset.newsGroup;
    document.querySelectorAll("#newsGroupTabs .pill").forEach((p) => p.classList.toggle("active", p === btn));
    loadNews();
  });
  document.getElementById("newsSearch").addEventListener("input", debounce(() => loadNews(), 250));
  document.getElementById("newsRefreshBtn").addEventListener("click", () => loadNews(true));

  // Cycle, Signals, Alerts, Portfolio
  document.getElementById("scanForm").addEventListener("submit", (ev) => { ev.preventDefault(); loadCycleAndValue(); });
  document.getElementById("signalDirTabs").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-dir]");
    if (!btn) return;
    state.signalDir = btn.dataset.dir;
    document.querySelectorAll("#signalDirTabs .pill").forEach((p) => p.classList.toggle("active", p === btn));
    renderSignals(state.signalData, state.signalDir, state.selectedSignalId);
  });
  document.getElementById("signalRefreshBtn").addEventListener("click", () => loadSignals(true));

  document.getElementById("alertAddBtn").addEventListener("click", async () => {
    const input = document.getElementById("alertInput");
    const expr = input.value.trim();
    if (!expr) return;
    try {
      const res = await apiSend("/api/persist/alerts", "POST", { expr });
      state.alerts = res.alerts || [];
      input.value = "";
      renderCurrentView();
      showToast("预警已添加", expr);
    } catch (err) { showToast("预警错误", formatApiError(err)); }
  });
  document.getElementById("alertBacktestBtn").addEventListener("click", async () => {
    const expr = document.getElementById("alertInput").value.trim();
    const box = document.getElementById("alertBacktestResult");
    if (!expr) return;
    box.hidden = false;
    box.textContent = "回测中…";
    try {
      const res = await apiGet(`/api/alerts/backtest?expr=${encodeURIComponent(expr)}`);
      box.textContent = `[${res.instrument.symbol}] ${res.backtest.summary}`;
    } catch (err) { box.textContent = `失败: ${formatApiError(err)}`; }
  });

  document.getElementById("pfSelect").addEventListener("change", (ev) => loadPortfolioSnapshot(ev.target.value));
  document.getElementById("pfNewBtn").addEventListener("click", safeAsync(async () => {
    const name = prompt("新组合名称：", `组合 ${state.portfolios.length + 1}`);
    if (!name) return;
    const res = await apiSend("/api/portfolios", "POST", { name });
    await loadPortfolioSnapshot(res.portfolio.id);
  }, "新建组合失败"));
  document.getElementById("pfExportJsonBtn")?.addEventListener("click", () => {
    if (!state.activePortfolioId) return;
    window.location.href = `/api/portfolios/${encodeURIComponent(state.activePortfolioId)}/export?format=json`;
  });
  document.getElementById("pfExportCsvBtn")?.addEventListener("click", () => {
    if (!state.activePortfolioId) return;
    window.location.href = `/api/portfolios/${encodeURIComponent(state.activePortfolioId)}/export?format=csv`;
  });
  document.getElementById("pfImportBtn")?.addEventListener("click", () => {
    document.getElementById("pfImportFile")?.click();
  });
  document.getElementById("pfImportFile")?.addEventListener("change", async (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = "";
    if (!file || !state.activePortfolioId) return;
    try {
      const text = await file.text();
      const isCsv = file.name.toLowerCase().endsWith(".csv") || !text.trim().startsWith("{") && !text.trim().startsWith("[");
      const payload = isCsv ? { format: "csv", csv: text, mode: "append" } : { format: "json", data: JSON.parse(text), mode: "append" };
      const res = await apiSend(`/api/portfolios/${encodeURIComponent(state.activePortfolioId)}/import`, "POST", payload);
      state.portfolioSnapshot = res.snapshot;
      renderPortfolioWorkspace({ portfolios: state.portfolios, snapshot: state.portfolioSnapshot, intel: state.intel });
      showToast("导入成功", `已导入 ${res.imported} 条流水`);
    } catch (err) {
      showToast("导入失败", formatApiError(err));
    }
  });
  document.getElementById("pfDelBtn").addEventListener("click", async () => {
    if (!state.activePortfolioId || !confirm("确认删除当前组合？")) return;
    try { await apiSend(`/api/portfolios?id=${encodeURIComponent(state.activePortfolioId)}`, "DELETE"); await loadPortfolioSnapshot(null); }
    catch (err) { showToast("删除失败", err.message); }
  });
  document.getElementById("pfTxForm").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    try {
      const res = await apiSend(`/api/portfolios/${encodeURIComponent(state.activePortfolioId)}/tx`, "POST", {
        symbol: document.getElementById("pfSymbol").value,
        type: document.getElementById("pfType").value,
        qty: Number(document.getElementById("pfQty").value),
        price: Number(document.getElementById("pfPrice").value),
        date: document.getElementById("pfDate")?.value || undefined,
        notes: document.getElementById("pfNotes")?.value || ""
      });
      state.portfolioSnapshot = res.snapshot;
      ev.target.reset();
      renderPortfolioWorkspace({ portfolios: state.portfolios, snapshot: state.portfolioSnapshot, intel: state.intel });
      showToast("交易已入账");
    } catch (err) { showToast("记账失败", formatApiError(err)); }
  });

  // Command bar
  const cmdInput = document.getElementById("commandInput");
  const runCmd = safeAsync(async () => {
    const val = cmdInput.value;
    cmdInput.value = "";
    await executeCommand(val);
  }, "执行命令失败");
  document.getElementById("commandRun").addEventListener("click", runCmd);
  cmdInput.addEventListener("keydown", (ev) => { if (ev.key === "Enter") runCmd(); });

  // Detail Drawer
  document.getElementById("detailBackdrop").addEventListener("click", closeDetail);
  document.getElementById("detailCloseBtn").addEventListener("click", closeDetail);
  document.getElementById("detailToDeskBtn").addEventListener("click", () => {
    const sym = state.detailSymbol;
    closeDetail();
    if (sym) selectDeskInstrument(sym);
  });
  document.getElementById("detailPinBtn").addEventListener("click", () => {
    if (!state.detailSymbol) return;
    const q = state.markets?.quotes?.find((x) => x.id === state.detailSymbol || x.futuresSymbol === state.detailSymbol);
    togglePinById(q?.id || state.detailSymbol);
  });
  document.getElementById("runResearchBtn").addEventListener("click", safeAsync(async () => {
    if (!state.detailSymbol) return;
    const report = await apiGet(`/api/research?symbol=${encodeURIComponent(state.detailSymbol)}`);
    renderResearchReport(report);
  }, "重新生成研判失败"));

  // Header drawers & controls
  document.getElementById("themeSelect").addEventListener("change", (ev) => changeTheme(ev.currentTarget.value));
  const desktopSettingsBtn = document.getElementById("desktopSettingsBtn");
  if (window.yxdkpDesktop && desktopSettingsBtn) {
    desktopSettingsBtn.hidden = false;
    desktopSettingsBtn.addEventListener("click", () => window.yxdkpDesktop.openSettings());
  }
  document.getElementById("audioToggle").addEventListener("click", (ev) => {
    state.audioEnabled = !state.audioEnabled;
    ev.currentTarget.style.opacity = state.audioEnabled ? "1" : "0.4";
  });
  document.getElementById("refreshBtn").addEventListener("click", () => { bootstrap(true); refreshMicrostructure(); });
  document.getElementById("cmdPaletteBtn").addEventListener("click", openPalette);
  document.getElementById("paletteBackdrop").addEventListener("click", closePalette);
  document.getElementById("paletteInput").addEventListener("input", debounce((ev) => searchPalette(ev.target.value), 120));
  document.getElementById("paletteInput").addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowDown") { ev.preventDefault(); state.paletteIdx = Math.min(state.paletteItems.length - 1, state.paletteIdx + 1); searchPaletteRenderSelection(); }
    else if (ev.key === "ArrowUp") { ev.preventDefault(); state.paletteIdx = Math.max(0, state.paletteIdx - 1); searchPaletteRenderSelection(); }
    else if (ev.key === "Enter") {
      ev.preventDefault();
      const item = state.paletteItems[state.paletteIdx];
      if (item) { closePalette(); selectDeskInstrument(item.futuresSymbol || item.id, item); }
    }
  });

  document.getElementById("sourcesDrawerBtn").addEventListener("click", () => {
    document.getElementById("sourcesDrawer").hidden = !document.getElementById("sourcesDrawer").hidden;
  });
  document.getElementById("sourcesCloseBtn").addEventListener("click", () => { document.getElementById("sourcesDrawer").hidden = true; });
  document.getElementById("readingQueueBtn").addEventListener("click", () => {
    document.getElementById("rqDrawer").hidden = !document.getElementById("rqDrawer").hidden;
  });
  document.getElementById("rqCloseBtn").addEventListener("click", () => { document.getElementById("rqDrawer").hidden = true; });
  document.getElementById("shortcutBtn").addEventListener("click", () => {
    document.getElementById("shortcutModal").hidden = !document.getElementById("shortcutModal").hidden;
  });
  document.getElementById("shortcutCloseBtn").addEventListener("click", () => { document.getElementById("shortcutModal").hidden = true; });

  // Global shortcuts
  document.addEventListener("keydown", (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") { ev.preventDefault(); openPalette(); return; }
    if (ev.key === "Escape") {
      closePalette(); closeDetail(); closePinAddDropdown();
      document.getElementById("deskChartPane")?.classList.remove("fullscreen");
      document.getElementById("deskFullscreenBtn")?.classList.remove("active");
      setTimeout(() => deskChart?.resize(), 30);
      document.getElementById("sourcesDrawer").hidden = true;
      document.getElementById("rqDrawer").hidden = true;
      document.getElementById("shortcutModal").hidden = true;
      return;
    }
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (ev.key === "/") { ev.preventDefault(); document.getElementById("commandInput").focus(); return; }
    if (ev.key >= "1" && ev.key <= String(PAGES.length)) { setPage(PAGES[Number(ev.key) - 1]); return; }
    if (ev.key.startsWith("F") && Number(ev.key.slice(1)) >= 1 && Number(ev.key.slice(1)) <= 8) {
      ev.preventDefault();
      state.marketFilter = F_KEYS[Number(ev.key.slice(1)) - 1];
      document.querySelectorAll("#marketGroupTabs .pill").forEach((b) => b.classList.toggle("active", b.dataset.filter === state.marketFilter));
      setPage("markets");
      return;
    }
    if (ev.key.toLowerCase() === "r") { bootstrap(true); refreshMicrostructure(); return; }
    if (ev.key.toLowerCase() === "t") {
      const current = THEMES.indexOf(document.documentElement.dataset.theme);
      changeTheme(THEMES[(current + 1) % THEMES.length]);
      return;
    }
    if (ev.key === "?") { document.getElementById("shortcutBtn").click(); }
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) renderCurrentView();
  });
}

function searchPaletteRenderSelection() {
  document.querySelectorAll("#paletteResults .palette-item").forEach((el, i) => {
    el.classList.toggle("selected", i === state.paletteIdx);
  });
}

// ── Init ──
(async function init() {
  const root = document.documentElement;
  try {
    const savedTheme = localStorage.getItem("yxdkp_theme");
    if (THEMES.includes(savedTheme)) root.dataset.theme = savedTheme;
  } catch {
    // Use the page's default theme when browser storage is unavailable.
  }
  document.getElementById("themeSelect").value = root.dataset.theme;

  // Restore persisted chart interval, indicator toggles, and last viewed instrument
  const persisted = loadUiState();
  state.deskSymbol = persisted.deskSymbol;
  state.deskInterval = persisted.deskInterval;
  state.deskShowVol = persisted.deskShowVol;
  state.deskShowBoll = false;
  state.deskShowMa = persisted.deskShowMa;
  state.deskShowRsi = false;

  document.querySelectorAll("#deskIntervals .iv-btn").forEach((b) => b.classList.toggle("active", b.dataset.div === state.deskInterval));
  document.getElementById("deskToggleVol")?.classList.toggle("active", state.deskShowVol);
  document.getElementById("deskToggleVol")?.setAttribute("aria-pressed", String(state.deskShowVol));
  document.getElementById("deskToggleBoll")?.classList.toggle("active", state.deskShowBoll);
  document.getElementById("deskToggleMa")?.classList.toggle("active", state.deskShowMa);
  document.getElementById("deskToggleMa")?.setAttribute("aria-pressed", String(state.deskShowMa));
  document.getElementById("deskToggleRsi")?.classList.toggle("active", state.deskShowRsi);

  startClock();
  bindEvents();

  const hashPage = location.hash.replace("#", "");
  if (PAGES.includes(hashPage)) setPage(hashPage);

  if (PUBLIC_VIEW) refreshPublicNews();
  await bootstrap(false);
  if (deskGuard.currentSeq() === 0) {
    const options = { navigate: !PUBLIC_VIEW };
    await selectDeskInstrument(state.deskSymbol, null, options);
    if (deskGuard.currentSeq() === 1 && !state.deskQuote && state.deskSymbol !== "bitcoin") {
      await selectDeskInstrument("bitcoin", null, options);
    }
  }
  startMicroPolling();

  connectMarketStream({
    onMarket: (snap) => updateMarketsData(snap),
    onQuotes: (delta) => {
      if (!state.markets) return;
      updateMarketsData(mergeMarketQuotesDelta(state.markets, delta));
    },
    onMovers: (movers) => {
      if (!state.markets) return;
      state.markets = mergeMarketMovers(state.markets, movers);
      if (!document.hidden && state.page === "overview") scheduleRender();
    },
    onAlert: PUBLIC_VIEW ? undefined : handleServerAlert,
    onStatus: (ok) => {
      marketStreamOnline = ok;
      document.getElementById("sseDot")?.classList.toggle("offline", !ok);
      if (PUBLIC_VIEW) document.getElementById("sourceStatus").textContent = ok ? "实时行情" : "行情重连中";
    }
  });

  if (PUBLIC_VIEW) {
    setInterval(() => {
      if (!marketStreamOnline && !document.hidden) bootstrap();
    }, 10_000);
    setInterval(() => {
      if (!document.hidden) refreshPublicNews();
    }, 60_000);
    return;
  }

  setInterval(async () => {
    try {
      const [intel, news, sources] = await Promise.all([
        apiGet("/api/intelligence"),
        apiGet(`/api/news?group=${encodeURIComponent(state.newsGroup)}`),
        apiGet("/api/sources")
      ]);
      state.intel = intel;
      state.news = news;
      state.sources = sources.sources || [];
      renderCurrentView();
    } catch {}
  }, 60_000);
})();
