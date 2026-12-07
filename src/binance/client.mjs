/**
 * Binance Perpetual Futures Market Engine (Primary Source)
 * + Free FX Rate Fallback (ONLY for major FX pairs not listed on Binance Futures).
 *
 * Covers ALL ~818 active Binance USDT-M Perpetual contracts (PERPETUAL + TRADIFI_PERPETUAL):
 *   - Crypto perpetuals (BTC, ETH, SOL, ...)
 *   - TradFi Commodities (XAU, XAG, XPT, XPD, COPPER, CL, BZ, NATGAS)
 *   - TradFi US Equities & ETFs (SPY, QQQ, NVDA, AAPL, MSFT, TSLA, SMH, UVXY, TMF, ...)
 *   - TradFi APAC & Pre-IPO (TENCENT, XIAOMI, SAMSUNG, SKHYNIX, OPENAI, SPCX, MOONSHOT, ...)
 */

import { EventEmitter } from "node:events";
import { CURATED_INSTRUMENTS } from "../config/instruments.mjs";
import { CircuitBreaker, SingleFlight, fetchJson, fetchJsonWithMeta } from "../utils/http.mjs";
import { createLogger } from "../utils/logger.mjs";

const log = createLogger("binance");

const FAPI_BASE = "https://fapi.binance.com";
export const FSTREAM_MARKET_WS_URL = "wss://fstream.binance.com/market/stream?streams=!ticker@arr/!markPrice@arr@1s";
const WEIGHT_LIMIT_1M = 2400;
const WEIGHT_THROTTLE_THRESHOLD = 1800;
const WEIGHT_RECOVER_THRESHOLD = 1200;
const WS_EMIT_THROTTLE_MS = 1_000;
const WS_FALLBACK_STALE_MS = 10_000;
const WS_RECONNECT_BASE_MS = 1_000;
const WS_RECONNECT_MAX_MS = 30_000;
const WS_PROACTIVE_RECONNECT_MS = 23 * 60 * 60_000; // Reconnect before Binance's 24h forced disconnect

function parseRetryAfterMs(raw, status) {
  const fallbackSec = status === 418 ? 120 : 60;
  if (raw == null || raw === "") return fallbackSec * 1000;
  const sec = Number(raw);
  if (Number.isFinite(sec) && sec > 0) return Math.ceil(sec * 1000);
  const dateMs = Date.parse(String(raw));
  if (Number.isFinite(dateMs)) {
    return Math.max(1000, dateMs - Date.now());
  }
  return fallbackSec * 1000;
}
const EXCHANGE_INFO_TTL_MS = 60 * 60_000; // 1 hour
const MARKET_TTL_MS = 2_000; // 2s live refresh
const PREMIUM_TTL_MS = 10_000; // 10s funding/mark refresh
const FX_TTL_MS = 10 * 60_000; // 10 min for free FX fallback
const KLINE_TTL_MS = {
  "1m": 15_000,
  "5m": 30_000,
  "15m": 60_000,
  "30m": 90_000,
  "1h": 2 * 60_000,
  "4h": 5 * 60_000,
  "1d": 15 * 60_000,
  "1w": 60 * 60_000
};
const KLINE_INTERVAL_MS = {
  "1m": 60_000,
  "5m": 5 * 60_000,
  "15m": 15 * 60_000,
  "30m": 30 * 60_000,
  "1h": 60 * 60_000,
  "4h": 4 * 60 * 60_000,
  "1d": 24 * 60 * 60_000,
  "1w": 7 * 24 * 60 * 60_000
};
const FUNDING_INFO_TTL_MS = 6 * 60 * 60_000; // 6 hours

/**
 * Annualize a per-settlement funding rate to a yearly percentage.
 * Binance settles most contracts every 8h, but some every 4h/1h; pass the
 * actual interval from /fapi/v1/fundingInfo so the annualization is correct.
 */
export function annualizeFunding(rate, intervalHours = 8) {
  if (rate == null || !Number.isFinite(Number(rate))) return null;
  const hrs = Number(intervalHours) > 0 ? Number(intervalHours) : 8;
  return Number((Number(rate) * (24 / hrs) * 365 * 100).toFixed(2));
}

function classifyBinanceSymbol(info) {
  const ct = info.contractType;
  const ut = info.underlyingType || "";
  const sub = info.underlyingSubType || [];
  if (ct === "TRADIFI_PERPETUAL") {
    if (ut === "COMMODITY") {
      if (["CL", "BZ", "NATGAS"].includes(info.baseAsset)) return "energy";
      return "metals";
    }
    if (ut === "FX") return "fx";
    if (["HK_EQUITY", "KR_EQUITY", "CN_EQUITY", "TW_EQUITY", "PREMARKET"].includes(ut)) return "apac";
    return "stocks";
  }
  if (sub.includes("Index")) return "crypto";
  return "crypto";
}

function fxPriceMap(r) {
  if (!r) return null;
  const eurusd = r.EUR ? 1 / r.EUR : null;
  const gbpusd = r.GBP ? 1 / r.GBP : null;
  const usdjpy = r.JPY || null;
  const usdchf = r.CHF || null;
  const usdcny = r.CNY || null;
  const usdcad = r.CAD || null;
  const usdsek = r.SEK || null;

  // Synthetic ICE US Dollar Index (DXY)
  let dxy = null;
  if (eurusd && usdjpy && gbpusd && usdcad && usdsek && usdchf) {
    dxy =
      50.14348112 *
      Math.pow(eurusd, -0.576) *
      Math.pow(usdjpy, 0.136) *
      Math.pow(gbpusd, -0.119) *
      Math.pow(usdcad, 0.091) *
      Math.pow(usdsek, 0.042) *
      Math.pow(usdchf, 0.036);
  }
  return { dxy, eurusd, usdjpy, gbpusd, usdchf, usdcny };
}

function precisionFromFilters(info) {
  const pf = (info.filters || []).find((f) => f.filterType === "PRICE_FILTER");
  if (!pf || !pf.tickSize) return 2;
  const s = String(Number(pf.tickSize));
  if (s.includes("e-")) return Number(s.split("e-")[1]) || 4;
  const dot = s.indexOf(".");
  return dot === -1 ? 0 : s.length - dot - 1;
}

export class BinanceMarketEngine extends EventEmitter {
  constructor({
    healthTracker,
    fetchImpl,
    webSocketFactory = (url) => new WebSocket(url),
    enableWebSocket = true,
    wsEmitThrottleMs = WS_EMIT_THROTTLE_MS,
    wsFallbackStaleMs = WS_FALLBACK_STALE_MS,
    wsReconnectBaseMs = WS_RECONNECT_BASE_MS
  } = {}) {
    super();
    this.health = healthTracker;
    this.fetchImpl = fetchImpl;
    this.webSocketFactory = webSocketFactory;
    this.enableWebSocket = enableWebSocket;
    this.wsEmitThrottleMs = wsEmitThrottleMs;
    this.wsFallbackStaleMs = wsFallbackStaleMs;
    this.wsReconnectBaseMs = wsReconnectBaseMs;
    this.breaker = new CircuitBreaker({ threshold: 4, cooldownMs: 45_000 });
    this.sf = new SingleFlight();

    this.binanceUsedWeight1m = 0;
    this.binanceWeightLimit1m = WEIGHT_LIMIT_1M;
    this.binanceWeightUpdatedAt = 0;
    this.binanceBackoffUntil = 0;
    this.binanceBackoffReason = null;
    this.basePollIntervalMs = 2_500;
    this.currentPollIntervalMs = 2_500;

    // WebSocket state
    this.ws = null;
    this.wsActive = false;
    this.wsConnected = false;
    this.wsState = "idle";
    this.wsConnectedAt = 0;
    this.wsLastMessageAt = 0;
    this.wsDisconnectedAt = 0;
    this.wsReconnectAttempt = 0;
    this.wsReconnectTimer = null;
    this.wsRotateTimer = null;
    this.wsEmitTimer = null;
    this.wsDirty = false;
    this.wsMessageCount = 0;
    this.wsSymbolsSeen = new Set();
    this.restTickerCalls = 0;

    this.exchangeInfo = new Map(); // symbol -> meta
    this.exchangeInfoUpdatedAt = 0;
    this.fundingIntervals = new Map(); // symbol -> settlement interval hours
    this.fundingIntervalsUpdatedAt = 0;

    this.quotesById = new Map();
    this.allBinanceQuotes = new Map(); // futuresSymbol -> normalized quote
    this.premiumMap = new Map(); // symbol -> latest premiumIndex
    this.premiumUpdatedAt = 0;
    this.fxQuotes = new Map(); // id -> quote
    this.fxUpdatedAt = 0;
    this.fxPrevPrices = new Map(); // id -> previous trading day close
    this.fxPrevUpdatedAt = 0;

    this.lastMarketUpdate = 0;
    this._snapshotCache = {
      marketUpdateTs: -1,
      moversTs: 0,
      fundingExtremes: { highest: [], lowest: [] },
      topMovers: { gainers: [], losers: [], volumeLeaders: [] },
      snapshot: null
    };
    this.klineCache = new Map(); // LRU: `${symbol}:${interval}` -> { ts, requestedLimit, bars }
    this.klineCacheMaxEntries = 400;
    this.oiCache = new Map(); // symbol -> { ts, openInterest, openInterestUsd }
    this.microCache = new Map(); // LRU: symbol -> { ts, data }
    this.sentimentCache = new Map(); // symbol -> { ts, data }
    this.pollTimer = null;

    // Fast lookup indexes
    this.curatedById = new Map();
    this.curatedByFutures = new Map();
    this.curatedByAlias = new Map();
    for (const inst of CURATED_INSTRUMENTS) {
      this.curatedById.set(inst.id.toLowerCase(), inst);
      if (inst.futuresSymbol) {
        this.curatedByFutures.set(inst.futuresSymbol.toUpperCase(), inst);
      }
      const aliases = [
        inst.id,
        inst.symbol,
        inst.futuresSymbol,
        inst.label,
        inst.enLabel
      ].filter(Boolean);
      for (const a of aliases) {
        const k = String(a).toLowerCase();
        if (!this.curatedByAlias.has(k)) this.curatedByAlias.set(k, inst);
      }
    }

    // Register health sources
    this.health?.register("binance-ws", { name: "币安永续 WebSocket 实时流", group: "crypto", kind: "market", priority: "primary", freshnessMs: 15_000 });
    this.health?.register("binance-exchange", { name: "币安永续合约目录", group: "crypto", kind: "market", priority: "primary", freshnessMs: EXCHANGE_INFO_TTL_MS * 2 });
    this.health?.register("binance-funding-info", { name: "币安资金费率结算周期", group: "crypto", kind: "market", priority: "primary", freshnessMs: 8 * 60 * 60_000 });
    this.health?.register("binance-ticker", { name: "币安永续 24h 行情", group: "crypto", kind: "market", priority: "primary", freshnessMs: 60_000 });
    this.health?.register("binance-funding", { name: "币安永续 资金费率/标记价", group: "crypto", kind: "market", priority: "primary", freshnessMs: 60_000 });
    this.health?.register("fx-fallback", { name: "免费外汇兜底 (Frankfurter/ER-API)", group: "fx", kind: "market", priority: "fallback", freshnessMs: 30 * 60_000 });
  }

  isBinanceBackedOff(now = Date.now()) {
    return now < this.binanceBackoffUntil;
  }

  getWsStatus(now = Date.now()) {
    const lastRef = Math.max(this.wsLastMessageAt, this.wsConnectedAt);
    const silentMs = this.wsConnected && lastRef > 0 ? Math.max(0, now - lastRef) : null;
    return {
      enabled: this.enableWebSocket,
      state: this.wsState,
      connected: this.wsConnected,
      healthy: this.isWsHealthy(now),
      url: FSTREAM_MARKET_WS_URL,
      connectedAt: this.wsConnectedAt ? new Date(this.wsConnectedAt).toISOString() : null,
      lastMessageAt: this.wsLastMessageAt ? new Date(this.wsLastMessageAt).toISOString() : null,
      silentMs,
      reconnectAttempt: this.wsReconnectAttempt,
      messageCount: this.wsMessageCount,
      symbolsSeen: this.wsSymbolsSeen.size,
      restTickerCalls: this.restTickerCalls
    };
  }

  isWsHealthy(now = Date.now()) {
    if (!this.enableWebSocket || !this.wsConnected) return false;
    const lastRef = Math.max(this.wsLastMessageAt, this.wsConnectedAt);
    if (!lastRef) return false;
    return now - lastRef < this.wsFallbackStaleMs;
  }

  _syncWsHealth(now = Date.now()) {
    this.health?.setMeta("binance-ws", this.getWsStatus(now));
  }

  getRateLimitStatus(now = Date.now()) {
    const backoffActive = now < this.binanceBackoffUntil;
    return {
      usedWeight1m: this.binanceUsedWeight1m,
      weightLimit1m: this.binanceWeightLimit1m,
      weightRatio: Number((this.binanceUsedWeight1m / this.binanceWeightLimit1m).toFixed(3)),
      weightUpdatedAt: this.binanceWeightUpdatedAt ? new Date(this.binanceWeightUpdatedAt).toISOString() : null,
      throttled: this.binanceUsedWeight1m >= WEIGHT_THROTTLE_THRESHOLD,
      backoffActive,
      backoffUntil: backoffActive ? new Date(this.binanceBackoffUntil).toISOString() : null,
      backoffRemainingMs: backoffActive ? Math.max(0, this.binanceBackoffUntil - now) : 0,
      backoffReason: backoffActive ? this.binanceBackoffReason : null,
      pollIntervalMs: this.currentPollIntervalMs,
      ws: this.getWsStatus(now)
    };
  }

  _syncRateLimitHealth(now = Date.now()) {
    this.health?.setMeta("binance-ticker", {
      usedWeight1m: this.binanceUsedWeight1m,
      weightLimit1m: this.binanceWeightLimit1m,
      throttled: this.binanceUsedWeight1m >= WEIGHT_THROTTLE_THRESHOLD,
      backoffActive: now < this.binanceBackoffUntil,
      backoffUntil: now < this.binanceBackoffUntil ? new Date(this.binanceBackoffUntil).toISOString() : null,
      backoffReason: now < this.binanceBackoffUntil ? this.binanceBackoffReason : null
    });
  }

  _recordBinanceWeight(rawWeight) {
    if (rawWeight == null) return;
    const w = Number(rawWeight);
    if (!Number.isFinite(w) || w < 0) return;
    this.binanceUsedWeight1m = w;
    this.binanceWeightUpdatedAt = Date.now();
    this._syncRateLimitHealth();
    this._adjustPollingThrottle();
  }

  _adjustPollingThrottle() {
    if (!this.pollTimer) return;
    const desired =
      this.binanceUsedWeight1m >= WEIGHT_THROTTLE_THRESHOLD
        ? Math.max(this.basePollIntervalMs * 4, 15_000)
        : this.binanceUsedWeight1m <= WEIGHT_RECOVER_THRESHOLD
          ? this.basePollIntervalMs
          : this.currentPollIntervalMs;
    if (desired !== this.currentPollIntervalMs) {
      log.warn("Adjusting Binance poll interval due to 1m weight", {
        usedWeight1m: this.binanceUsedWeight1m,
        fromMs: this.currentPollIntervalMs,
        toMs: desired
      });
      this.currentPollIntervalMs = desired;
      clearInterval(this.pollTimer);
      this.pollTimer = setInterval(() => {
        this._pollTick().catch((err) => log.warn("Periodic market tick failed", { err }));
      }, this.currentPollIntervalMs);
      this.pollTimer.unref?.();
    }
  }

  async _fapiJson(pathOrUrl, { timeoutMs = 8_000 } = {}) {
    const now = Date.now();
    if (this.isBinanceBackedOff(now)) {
      const err = new Error(`Binance rate-limit backoff active until ${new Date(this.binanceBackoffUntil).toISOString()}`);
      err.code = "BINANCE_BACKOFF";
      err.backoffUntil = this.binanceBackoffUntil;
      throw err;
    }
    const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${FAPI_BASE}${pathOrUrl}`;
    try {
      const { data, headers } = await fetchJsonWithMeta(url, { timeoutMs, fetchImpl: this.fetchImpl });
      this._recordBinanceWeight(headers?.get?.("x-mbx-used-weight-1m"));
      return data;
    } catch (err) {
      if (err?.usedWeight1m != null) {
        this._recordBinanceWeight(err.usedWeight1m);
      }
      if (err?.status === 429 || err?.status === 418) {
        const delayMs = parseRetryAfterMs(err.retryAfter, err.status);
        this.binanceBackoffUntil = Math.max(this.binanceBackoffUntil, Date.now() + delayMs);
        this.binanceBackoffReason = `HTTP ${err.status}`;
        this._syncRateLimitHealth();
        log.error("Binance rate limit hit; entering global backoff", {
          status: err.status,
          retryAfter: err.retryAfter,
          delayMs,
          backoffUntil: new Date(this.binanceBackoffUntil).toISOString()
        });
      }
      throw err;
    }
  }

  _shouldFallbackRest(now = Date.now()) {
    if (!this.enableWebSocket) return true;
    if (this.allBinanceQuotes.size === 0) return true;
    if (this.isWsHealthy(now)) return false;
    if (this.wsConnected && this.wsLastMessageAt > 0 && now - this.wsLastMessageAt >= this.wsFallbackStaleMs) {
      return true;
    }
    if (!this.wsConnected && this.wsDisconnectedAt > 0 && now - this.wsDisconnectedAt >= this.wsFallbackStaleMs) {
      return true;
    }
    return false;
  }

  async _pollTick() {
    this.ensureExchangeInfo().catch((err) => log.debug("Background exchangeInfo refresh failed", { err }));
    this.ensureFundingIntervals().catch((err) => log.debug("Background fundingInfo refresh failed", { err }));
    this.refreshFxFallback().catch((err) => log.debug("Background FX fallback refresh failed", { err }));

    if (this._shouldFallbackRest()) {
      await this.refreshAll();
    }
  }

  _connectWs() {
    if (!this.enableWebSocket || !this.wsActive) return;
    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = null;
    }
    if (this.wsRotateTimer) {
      clearTimeout(this.wsRotateTimer);
      this.wsRotateTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.onclose = null;
        this.ws.close();
      } catch {}
      this.ws = null;
    }

    this.wsState = this.wsReconnectAttempt > 0 ? "reconnecting" : "connecting";
    this._syncWsHealth();

    let ws;
    try {
      ws = this.webSocketFactory(FSTREAM_MARKET_WS_URL);
    } catch (err) {
      this.wsConnected = false;
      this.wsDisconnectedAt = this.wsDisconnectedAt || Date.now();
      this.health?.markFailure("binance-ws", err);
      log.warn("Failed to instantiate Binance WebSocket", { err });
      this._scheduleWsReconnect();
      return;
    }

    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      const now = Date.now();
      this.wsConnected = true;
      this.wsConnectedAt = now;
      this.wsDisconnectedAt = 0;
      this.wsReconnectAttempt = 0;
      this.wsState = "connected";
      this.health?.markSuccess("binance-ws", 0);
      this._syncWsHealth(now);
      log.info("Connected to Binance USD-M WebSocket market stream", { url: FSTREAM_MARKET_WS_URL });

      this.wsRotateTimer = setTimeout(() => {
        if (!this.wsActive || this.ws !== ws) return;
        log.info("Performing 23h proactive Binance WebSocket reconnect");
        this.wsReconnectAttempt = 0;
        this._connectWs();
      }, WS_PROACTIVE_RECONNECT_MS);
      this.wsRotateTimer.unref?.();
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this._handleWsMessage(ev?.data);
    };

    ws.onerror = (ev) => {
      if (this.ws !== ws) return;
      const msg = ev?.message || ev?.error?.message || "WebSocket error";
      this.health?.markFailure("binance-ws", new Error(msg));
      log.warn("Binance WebSocket error", { error: msg });
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      const now = Date.now();
      this.ws = null;
      this.wsConnected = false;
      if (!this.wsDisconnectedAt) this.wsDisconnectedAt = now;
      if (this.wsRotateTimer) {
        clearTimeout(this.wsRotateTimer);
        this.wsRotateTimer = null;
      }
      if (this.wsActive) {
        this.wsState = "reconnecting";
        this._syncWsHealth(now);
        this._scheduleWsReconnect();
      } else {
        this.wsState = "closed";
        this._syncWsHealth(now);
      }
    };
  }

  _scheduleWsReconnect() {
    if (!this.wsActive || this.wsReconnectTimer) return;
    const exp = Math.min(this.wsReconnectAttempt, 5);
    const delay = Math.min(WS_RECONNECT_MAX_MS, this.wsReconnectBaseMs * 2 ** exp);
    this.wsReconnectAttempt += 1;
    log.warn("Scheduling Binance WebSocket reconnect", { attempt: this.wsReconnectAttempt, delayMs: delay });
    this.wsReconnectTimer = setTimeout(() => {
      this.wsReconnectTimer = null;
      this._connectWs();
    }, delay);
    this.wsReconnectTimer.unref?.();
  }

  _handleWsMessage(rawData) {
    let parsed;
    try {
      const text = typeof rawData === "string" ? rawData : Buffer.isBuffer(rawData) ? rawData.toString("utf8") : String(rawData ?? "");
      parsed = JSON.parse(text);
    } catch (err) {
      log.debug("Failed to parse Binance WS payload", { err });
      return;
    }

    const stream = parsed?.stream || "";
    const list = Array.isArray(parsed?.data) ? parsed.data : Array.isArray(parsed) ? parsed : null;
    if (!list || list.length === 0) return;

    const now = Date.now();
    const ts = new Date(now).toISOString();
    this.wsLastMessageAt = now;
    this.wsMessageCount += 1;

    const isTicker = stream === "!ticker@arr" || list[0]?.e === "24hrTicker";
    const isMark = stream === "!markPrice@arr@1s" || list[0]?.e === "markPriceUpdate";

    let touched = false;
    if (isTicker) {
      for (const t of list) {
        const sym = t?.s;
        if (!sym) continue;
        const info = this.exchangeInfo.get(sym);
        const curated = this.curatedByFutures.get(sym);
        if (!info && !curated && this.exchangeInfo.size > 0) continue;

        const price = Number(t.c);
        if (!Number.isFinite(price) || price <= 0) continue;

        this.wsSymbolsSeen.add(sym);
        const existing = this.allBinanceQuotes.get(sym);
        const prem = this.premiumMap.get(sym);
        const markPrice = prem ? Number(prem.markPrice) : (existing?.markPrice ?? null);
        const indexPrice = prem ? Number(prem.indexPrice) : (existing?.indexPrice ?? null);
        const fundingRate = prem && prem.lastFundingRate != null ? Number(prem.lastFundingRate) : (existing?.fundingRate ?? null);
        const basisPercent =
          markPrice && indexPrice && indexPrice > 0
            ? Number((((markPrice - indexPrice) / indexPrice) * 100).toFixed(4))
            : (existing?.basisPercent ?? null);
        const intervalHours = this.fundingIntervals.get(sym) || 8;
        const fundingRateAnnualized = annualizeFunding(fundingRate, intervalHours);
        const contractType = info?.contractType || existing?.contractType || "PERPETUAL";
        const group = curated?.group || info?.group || existing?.group || "crypto";
        const precision = curated?.precision ?? info?.precision ?? existing?.precision ?? 2;

        const quote = {
          id: curated ? curated.id : (existing?.id || sym.toLowerCase()),
          symbol: curated ? curated.symbol : (info?.baseAsset || existing?.symbol || sym.replace(/USDT$/, "")),
          futuresSymbol: sym,
          label: curated ? curated.label : (info?.baseAsset || existing?.label || sym.replace(/USDT$/, "")),
          enLabel: curated ? curated.enLabel : (existing?.enLabel || sym),
          group,
          groups: curated ? curated.groups : (existing?.groups || [group]),
          contractType,
          underlyingType: info?.underlyingType || existing?.underlyingType || "COIN",
          underlyingSubType: info?.underlyingSubType || existing?.underlyingSubType || [],
          tickerTape: Boolean(curated?.tickerTape),
          curated: Boolean(curated),
          price,
          openPrice: Number(t.o) || existing?.openPrice || null,
          change: Number.isFinite(Number(t.p)) ? Number(t.p) : (existing?.change ?? 0),
          changePercent: Number.isFinite(Number(t.P)) ? Number(t.P) : (existing?.changePercent ?? 0),
          high: Number.isFinite(Number(t.h)) ? Number(t.h) : (existing?.high ?? price),
          low: Number.isFinite(Number(t.l)) ? Number(t.l) : (existing?.low ?? price),
          volume: Number.isFinite(Number(t.v)) ? Number(t.v) : (existing?.volume ?? 0),
          quoteVolume: Number.isFinite(Number(t.q)) ? Number(t.q) : (existing?.quoteVolume ?? 0),
          tradeCount: Number(t.n) || existing?.tradeCount || 0,
          markPrice: Number.isFinite(markPrice) ? markPrice : null,
          indexPrice: Number.isFinite(indexPrice) ? indexPrice : null,
          basisPercent,
          fundingRate: Number.isFinite(fundingRate) ? fundingRate : null,
          fundingRateAnnualized,
          fundingIntervalHours: fundingRate != null ? intervalHours : null,
          nextFundingTime: prem?.nextFundingTime || existing?.nextFundingTime || null,
          precision,
          source: contractType === "TRADIFI_PERPETUAL" ? "币安TradFi永续" : "币安永续",
          sourceKind: contractType === "TRADIFI_PERPETUAL" ? "binance-tradfi" : "binance-perp",
          updatedAt: ts,
          stale: false
        };

        this.allBinanceQuotes.set(sym, quote);
        if (curated) this.quotesById.set(curated.id, quote);
        touched = true;
      }
    } else if (isMark) {
      for (const m of list) {
        const sym = m?.s;
        if (!sym) continue;
        this.wsSymbolsSeen.add(sym);
        const prem = {
          symbol: sym,
          markPrice: m.p,
          indexPrice: m.i,
          lastFundingRate: m.r,
          nextFundingTime: m.T || null
        };
        this.premiumMap.set(sym, prem);
        this.premiumUpdatedAt = now;

        const existing = this.allBinanceQuotes.get(sym);
        if (!existing) continue;
        const markPrice = Number(m.p);
        const indexPrice = Number(m.i);
        const fundingRate = m.r != null ? Number(m.r) : existing.fundingRate;
        const basisPercent =
          Number.isFinite(markPrice) && Number.isFinite(indexPrice) && indexPrice > 0
            ? Number((((markPrice - indexPrice) / indexPrice) * 100).toFixed(4))
            : existing.basisPercent;
        const intervalHours = this.fundingIntervals.get(sym) || 8;
        const updated = {
          ...existing,
          markPrice: Number.isFinite(markPrice) ? markPrice : existing.markPrice,
          indexPrice: Number.isFinite(indexPrice) ? indexPrice : existing.indexPrice,
          basisPercent,
          fundingRate: Number.isFinite(fundingRate) ? fundingRate : existing.fundingRate,
          fundingRateAnnualized: annualizeFunding(fundingRate, intervalHours),
          fundingIntervalHours: Number.isFinite(fundingRate) ? intervalHours : existing.fundingIntervalHours,
          nextFundingTime: m.T || existing.nextFundingTime,
          updatedAt: ts,
          stale: false
        };
        this.allBinanceQuotes.set(sym, updated);
        const curated = this.curatedByFutures.get(sym);
        if (curated) this.quotesById.set(curated.id, updated);
        touched = true;
      }
    }

    if (touched) {
      this.wsDirty = true;
      this._scheduleWsEmit();
    }
  }

  _scheduleWsEmit() {
    if (this.wsEmitTimer) return;
    this.wsEmitTimer = setTimeout(() => {
      this.wsEmitTimer = null;
      this._flushWsEmit();
    }, this.wsEmitThrottleMs);
    this.wsEmitTimer.unref?.();
  }

  _flushWsEmit() {
    if (!this.wsDirty) return;
    this.wsDirty = false;
    for (const [id, q] of this.fxQuotes.entries()) {
      if (!this.quotesById.has(id)) this.quotesById.set(id, q);
    }
    const now = Date.now();
    this.lastMarketUpdate = now;
    this.health?.markSuccess("binance-ws", 0);
    this._syncWsHealth(now);
    this.emit("update", this.getSnapshot());
  }

  startPolling(intervalMs = 2_500) {
    if (this.pollTimer) return;
    this.wsActive = true;
    this.basePollIntervalMs = intervalMs;
    this.currentPollIntervalMs = intervalMs;
    // Cold-start REST snapshot once, then rely on WebSocket stream
    this.refreshAll(true).catch((err) => log.warn("Initial market snapshot failed", { err }));
    if (this.enableWebSocket) {
      this._connectWs();
    }
    this.pollTimer = setInterval(() => {
      this._pollTick().catch((err) => log.warn("Periodic market tick failed", { err }));
    }, this.currentPollIntervalMs);
    this.pollTimer.unref?.();
  }

  stopPolling() {
    this.wsActive = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = null;
    }
    if (this.wsRotateTimer) {
      clearTimeout(this.wsRotateTimer);
      this.wsRotateTimer = null;
    }
    if (this.wsEmitTimer) {
      clearTimeout(this.wsEmitTimer);
      this.wsEmitTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.onclose = null;
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    this.wsConnected = false;
    this.wsState = "closed";
  }

  reconnectWebSocket() {
    if (!this.enableWebSocket || !this.wsActive) return;
    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = null;
    }
    if (this.wsRotateTimer) {
      clearTimeout(this.wsRotateTimer);
      this.wsRotateTimer = null;
    }
    this.wsReconnectAttempt = 0;
    this._connectWs();
  }

  async ensureExchangeInfo(force = false) {
    const now = Date.now();
    if (!force && this.exchangeInfo.size > 0 && now - this.exchangeInfoUpdatedAt < EXCHANGE_INFO_TTL_MS) {
      return this.exchangeInfo;
    }
    if (this.isBinanceBackedOff(now)) return this.exchangeInfo;
    return this.sf.run("exchangeInfo", async () => {
      const t0 = Date.now();
      try {
        const data = await this._fapiJson("/fapi/v1/exchangeInfo", { timeoutMs: 10_000 });
        const next = new Map();
        for (const s of data.symbols || []) {
          if (s.status !== "TRADING") continue;
          if (s.contractType !== "PERPETUAL" && s.contractType !== "TRADIFI_PERPETUAL") continue;
          next.set(s.symbol, {
            symbol: s.symbol,
            baseAsset: s.baseAsset,
            quoteAsset: s.quoteAsset,
            contractType: s.contractType,
            underlyingType: s.underlyingType || "COIN",
            underlyingSubType: s.underlyingSubType || [],
            group: classifyBinanceSymbol(s),
            precision: precisionFromFilters(s),
            pricePrecision: s.pricePrecision,
            quantityPrecision: s.quantityPrecision,
            onboardDate: s.onboardDate || null
          });
        }
        if (next.size > 0) {
          this.exchangeInfo = next;
          this.exchangeInfoUpdatedAt = Date.now();
          this.health?.markSuccess("binance-exchange", Date.now() - t0);
        }
      } catch (err) {
        this.health?.markFailure("binance-exchange", err, Date.now() - t0);
      }
      return this.exchangeInfo;
    });
  }

  async ensureFundingIntervals(force = false) {
    const now = Date.now();
    if (!force && this.fundingIntervals.size > 0 && now - this.fundingIntervalsUpdatedAt < FUNDING_INFO_TTL_MS) {
      return this.fundingIntervals;
    }
    if (this.isBinanceBackedOff(now)) return this.fundingIntervals;
    return this.sf.run("fundingInfo", async () => {
      const t0 = Date.now();
      try {
        const data = await this._fapiJson("/fapi/v1/fundingInfo", { timeoutMs: 8_000 });
        if (!Array.isArray(data)) {
          throw new Error("fundingInfo: malformed response (expected array)");
        }
        if (data.length === 0) {
          // Treat as a successful request but keep the existing cache untouched.
          console.warn("[binance] /fapi/v1/fundingInfo returned an empty array");
          return this.fundingIntervals;
        }
        for (const item of data) {
          const symbol = item?.symbol;
          const hours = Number(item?.fundingIntervalHours);
          if (!symbol || !Number.isFinite(hours) || hours <= 0) continue;
          this.fundingIntervals.set(String(symbol).toUpperCase(), hours);
        }
        this.fundingIntervalsUpdatedAt = Date.now();
        this.health?.markSuccess("binance-funding-info", Date.now() - t0);
      } catch (err) {
        // Keep the previously learned intervals when the refresh fails.
        this.health?.markFailure("binance-funding-info", err, Date.now() - t0);
      }
      return this.fundingIntervals;
    });
  }

  async refreshFxFallback(force = false) {
    const now = Date.now();
    if (!force && this.fxQuotes.size > 0 && now - this.fxUpdatedAt < FX_TTL_MS) {
      return this.fxQuotes;
    }
    if (this.breaker.isOpen("fx-fallback", now)) return this.fxQuotes;
    return this.sf.run("fxFallback", async () => {
      const t0 = Date.now();
      const providers = [
        {
          name: "Frankfurter",
          url: "https://api.frankfurter.app/latest?from=USD&to=EUR,JPY,GBP,CHF,CNY,CAD,SEK",
          parse: (d) => (d?.rates ? { rates: d.rates, updatedAt: d.date } : null)
        },
        {
          name: "ExchangeRate-API",
          url: "https://open.er-api.com/v6/latest/USD",
          parse: (d) => (d?.result === "success" && d?.rates ? { rates: d.rates, updatedAt: d.time_last_update_utc } : null)
        }
      ];

      for (const p of providers) {
        try {
          const raw = await fetchJson(p.url, { timeoutMs: 8_000, fetchImpl: this.fetchImpl });
          const parsed = p.parse(raw);
          if (!parsed) continue;
          const isFrankfurter = p.name === "Frankfurter";
          const prevPrices = isFrankfurter ? await this.ensureFxPrevPrices() : null;
          const priceMap = fxPriceMap(parsed.rates) || {};
          const ts = new Date().toISOString();
          for (const [id, price] of Object.entries(priceMap)) {
            if (!Number.isFinite(price) || price <= 0) continue;
            const inst = this.curatedById.get(id);
            if (!inst) continue;
            // Only compute 24H change when latest & previous close come from the same source (Frankfurter).
            const prevPrice = isFrankfurter ? (prevPrices?.get(id) ?? null) : null;
            const chgPct = isFrankfurter && prevPrice && prevPrice > 0 ? ((price - prevPrice) / prevPrice) * 100 : null;
            const quoteObj = {
              id: inst.id,
              symbol: inst.symbol,
              futuresSymbol: null,
              label: inst.label,
              enLabel: inst.enLabel,
              group: inst.group,
              groups: inst.groups,
              contractType: "FX_FALLBACK",
              tickerTape: Boolean(inst.tickerTape),
              curated: true,
              price: Number(price.toFixed(inst.precision || 4)),
              change: isFrankfurter && prevPrice ? Number((price - prevPrice).toFixed(inst.precision || 4)) : null,
              changePercent: chgPct != null ? Number(chgPct.toFixed(3)) : null,
              high: null,
              low: null,
              volume: null,
              quoteVolume: null,
              markPrice: null,
              indexPrice: null,
              basisPercent: null,
              fundingRate: null,
              fundingRateAnnualized: null,
              nextFundingTime: null,
              precision: inst.precision || 4,
              source: `FX兜底:${p.name}`,
              sourceKind: "fx-fallback",
              updatedAt: ts,
              stale: false
            };
            this.fxQuotes.set(id, quoteObj);
            if (!this.quotesById.has(id) || this.quotesById.get(id)?.sourceKind === "fx-fallback") {
              this.quotesById.set(id, quoteObj);
            }
          }
          this.fxUpdatedAt = Date.now();
          this._snapshotCache.marketUpdateTs = -1;
          this.breaker.recordSuccess("fx-fallback");
          this.health?.markSuccess("fx-fallback", Date.now() - t0);
          return this.fxQuotes;
        } catch (err) {
          this.health?.markFailure("fx-fallback", err, Date.now() - t0);
        }
      }
      this.breaker.recordFailure("fx-fallback");
      return this.fxQuotes;
    });
  }

  /**
   * Fetch previous trading-day closes for the 6 synthetic FX quotes.
   * Frankfurter range endpoint returns { rates: { "YYYY-MM-DD": { EUR, ... } } };
   * the second-to-last date (earlier of the two most recent trading days) is the
   * previous session's close used for a true 24H change. Cached for 6 hours.
   */
  async ensureFxPrevPrices() {
    const now = Date.now();
    if (this.fxPrevUpdatedAt && now - this.fxPrevUpdatedAt < 6 * 60 * 60_000) {
      return this.fxPrevPrices;
    }
    const fmt = (d) => d.toISOString().slice(0, 10);
    const start = new Date(now - 7 * 86_400_000);
    const end = new Date(now);
    const url = `https://api.frankfurter.app/${fmt(start)}..${fmt(end)}?from=USD&to=EUR,JPY,GBP,CHF,CNY,CAD,SEK`;
    try {
      const data = await fetchJson(url, { timeoutMs: 8_000, fetchImpl: this.fetchImpl });
      const ratesObj = data?.rates;
      if (!ratesObj || typeof ratesObj !== "object") return this.fxPrevPrices;
      const dates = Object.keys(ratesObj).sort();
      if (dates.length < 2) return this.fxPrevPrices;
      const prevDayRates = ratesObj[dates[dates.length - 2]];
      const priceMap = fxPriceMap(prevDayRates);
      if (!priceMap) return this.fxPrevPrices;
      for (const [id, price] of Object.entries(priceMap)) {
        if (Number.isFinite(price) && price > 0) this.fxPrevPrices.set(id, price);
      }
      this.fxPrevUpdatedAt = Date.now();
    } catch (err) {
      log.warn("Failed to fetch previous FX closes", { err });
    }
    return this.fxPrevPrices;
  }

  async refreshAll(force = false) {
    const now = Date.now();
    if (!force && this.quotesById.size > 0 && now - this.lastMarketUpdate < MARKET_TTL_MS) {
      return this.getSnapshot();
    }

    return this.sf.run("refreshAll", async () => {
      // Ensure contract catalog in background if empty
      if (this.exchangeInfo.size === 0) {
        await this.ensureExchangeInfo();
      } else {
        this.ensureExchangeInfo().catch(() => {});
      }
      // Ensure funding settlement intervals in background if empty
      if (this.fundingIntervals.size === 0) {
        await this.ensureFundingIntervals();
      } else {
        this.ensureFundingIntervals().catch(() => {});
      }

      const needPremium = force || this.premiumMap.size === 0 || Date.now() - this.premiumUpdatedAt >= PREMIUM_TTL_MS;
      const [tickersRes, premiumRes] = await Promise.allSettled([
        this.isBinanceBackedOff(now) || this.breaker.isOpen("binance-ticker", now)
          ? Promise.resolve(null)
          : (async () => {
              const t0 = Date.now();
              try {
                this.restTickerCalls += 1;
                const data = await this._fapiJson("/fapi/v1/ticker/24hr", { timeoutMs: 8_000 });
                this.health?.markSuccess("binance-ticker", Date.now() - t0);
                this.breaker.recordSuccess("binance-ticker");
                return data;
              } catch (err) {
                if (err?.code !== "BINANCE_BACKOFF") {
                  this.health?.markFailure("binance-ticker", err, Date.now() - t0);
                  this.breaker.recordFailure("binance-ticker");
                }
                throw err;
              }
            })(),
        !needPremium || this.isBinanceBackedOff(now) || this.breaker.isOpen("binance-funding", now)
          ? Promise.resolve(null)
          : (async () => {
              const t0 = Date.now();
              try {
                const data = await this._fapiJson("/fapi/v1/premiumIndex", { timeoutMs: 8_000 });
                this.health?.markSuccess("binance-funding", Date.now() - t0);
                this.breaker.recordSuccess("binance-funding");
                return data;
              } catch (err) {
                if (err?.code !== "BINANCE_BACKOFF") {
                  this.health?.markFailure("binance-funding", err, Date.now() - t0);
                  this.breaker.recordFailure("binance-funding");
                }
                throw err;
              }
            })()
      ]);

      // Fire FX fallback refresh in background so slow FX providers never stall the market loop
      this.refreshFxFallback(force).catch((err) => log.debug("Background FX fallback refresh failed", { err }));

      if (premiumRes.status === "fulfilled" && Array.isArray(premiumRes.value)) {
        const nextPrem = new Map();
        for (const p of premiumRes.value) nextPrem.set(p.symbol, p);
        this.premiumMap = nextPrem;
        this.premiumUpdatedAt = Date.now();
      }
      const premiumMap = this.premiumMap;

      const ts = new Date().toISOString();
      if (tickersRes.status === "fulfilled" && Array.isArray(tickersRes.value)) {
        const nextAll = new Map();
        const nextCurated = new Map();

        for (const t of tickersRes.value) {
          const sym = t.symbol;
          const info = this.exchangeInfo.get(sym);
          const curated = this.curatedByFutures.get(sym);
          if (!info && !curated) continue;

          const price = Number(t.lastPrice);
          if (!Number.isFinite(price) || price <= 0) continue;

          const prem = premiumMap.get(sym);
          const markPrice = prem ? Number(prem.markPrice) : null;
          const indexPrice = prem ? Number(prem.indexPrice) : null;
          const fundingRate = prem && prem.lastFundingRate != null ? Number(prem.lastFundingRate) : null;
          const basisPercent =
            markPrice && indexPrice && indexPrice > 0
              ? Number((((markPrice - indexPrice) / indexPrice) * 100).toFixed(4))
              : null;
          // Settlement interval varies by contract (8h default, some 4h/1h).
          const intervalHours = this.fundingIntervals.get(sym) || 8;
          const fundingRateAnnualized = annualizeFunding(fundingRate, intervalHours);

          const contractType = info?.contractType || "PERPETUAL";
          const group = curated?.group || info?.group || "crypto";
          const precision = curated?.precision ?? info?.precision ?? 2;

          const quote = {
            id: curated ? curated.id : sym.toLowerCase(),
            symbol: curated ? curated.symbol : (info?.baseAsset || sym.replace(/USDT$/, "")),
            futuresSymbol: sym,
            label: curated ? curated.label : (info?.baseAsset || sym.replace(/USDT$/, "")),
            enLabel: curated ? curated.enLabel : sym,
            group,
            groups: curated ? curated.groups : [group],
            contractType,
            underlyingType: info?.underlyingType || "COIN",
            underlyingSubType: info?.underlyingSubType || [],
            tickerTape: Boolean(curated?.tickerTape),
            curated: Boolean(curated),
            price,
            openPrice: Number(t.openPrice) || null,
            change: Number(t.priceChange),
            changePercent: Number(t.priceChangePercent),
            high: Number(t.highPrice),
            low: Number(t.lowPrice),
            volume: Number(t.volume),
            quoteVolume: Number(t.quoteVolume),
            tradeCount: Number(t.count) || 0,
            markPrice: Number.isFinite(markPrice) ? markPrice : null,
            indexPrice: Number.isFinite(indexPrice) ? indexPrice : null,
            basisPercent,
            fundingRate: Number.isFinite(fundingRate) ? fundingRate : null,
            fundingRateAnnualized,
            fundingIntervalHours: fundingRate != null ? intervalHours : null,
            nextFundingTime: prem?.nextFundingTime || null,
            precision,
            source: contractType === "TRADIFI_PERPETUAL" ? "币安TradFi永续" : "币安永续",
            sourceKind: contractType === "TRADIFI_PERPETUAL" ? "binance-tradfi" : "binance-perp",
            updatedAt: ts,
            stale: false
          };

          nextAll.set(sym, quote);
          if (curated) nextCurated.set(curated.id, quote);
        }

        // Merge FX fallback for curated FX instruments not on Binance
        for (const [id, q] of this.fxQuotes.entries()) {
          if (!nextCurated.has(id)) nextCurated.set(id, q);
        }

        if (nextAll.size > 0) {
          this.allBinanceQuotes = nextAll;
          this.quotesById = nextCurated;
          this.lastMarketUpdate = Date.now();
          this.emit("update", this.getSnapshot());
        }
      }

      return this.getSnapshot();
    });
  }

  /**
   * Exact instrument resolution (id, symbol, futuresSymbol, label, enLabel,
   * or exact Binance futures contract symbol). Never guesses via fuzzy substring match.
   */
  resolveExact(query) {
    if (!query) return null;
    const raw = String(query).trim();
    if (!raw) return null;
    const lower = raw.toLowerCase();
    const upper = raw.toUpperCase();

    // 1. Direct curated match (id / symbol / futuresSymbol / label / enLabel ONLY)
    const curated = this.curatedById.get(lower) || this.curatedByAlias.get(lower);
    if (curated) {
      return this.quotesById.get(curated.id) || {
        ...curated,
        price: null,
        stale: true
      };
    }

    // 2. Direct Binance futures symbol match (e.g. "AAVEUSDT" or "AAVE" or "hype")
    const candidates = [upper, `${upper}USDT`, `${upper}USDC`];
    for (const sym of candidates) {
      const q = this.allBinanceQuotes.get(sym);
      if (q) return q;
      const info = this.exchangeInfo.get(sym);
      if (info) {
        return {
          id: sym.toLowerCase(),
          symbol: info.baseAsset,
          futuresSymbol: sym,
          label: info.baseAsset,
          enLabel: sym,
          group: info.group,
          groups: [info.group],
          contractType: info.contractType,
          precision: info.precision,
          price: null,
          stale: true
        };
      }
    }

    return null;
  }

  /**
   * Resolve instrument strictly (exact match). Fuzzy matching is reserved for ⌘K searchUniverse().
   */
  resolveInstrument(query) {
    return this.resolveExact(query);
  }

  suggestInstruments(query, limit = 5) {
    return this.searchUniverse(query, limit).map((item) => ({
      id: item.id,
      symbol: item.symbol,
      futuresSymbol: item.futuresSymbol || null,
      label: item.label
    }));
  }

  searchUniverse(query, limit = 25) {
    const q = String(query || "").trim().toLowerCase();
    const results = [];
    const seen = new Set();

    const add = (item) => {
      const key = item.futuresSymbol || item.id;
      if (seen.has(key)) return;
      seen.add(key);
      results.push(item);
    };

    // Priority 1: curated instruments
    for (const inst of CURATED_INSTRUMENTS) {
      const live = this.quotesById.get(inst.id);
      const hay = `${inst.id} ${inst.symbol} ${inst.futuresSymbol || ""} ${inst.label} ${inst.enLabel} ${(inst.keywords || []).join(" ")}`.toLowerCase();
      if (!q || hay.includes(q)) {
        add(live || { ...inst, price: null, changePercent: null });
      }
      if (results.length >= limit) return results;
    }

    // Priority 2: all 818 Binance Perpetuals sorted by quoteVolume desc
    const allSorted = Array.from(this.allBinanceQuotes.values()).sort(
      (a, b) => (b.quoteVolume || 0) - (a.quoteVolume || 0)
    );
    for (const item of allSorted) {
      const hay = `${item.symbol} ${item.futuresSymbol} ${item.group} ${item.underlyingType}`.toLowerCase();
      if (!q || hay.includes(q)) {
        add(item);
      }
      if (results.length >= limit) break;
    }
    return results;
  }

  _lruGet(cache, key) {
    if (!cache.has(key)) return undefined;
    const val = cache.get(key);
    cache.delete(key);
    cache.set(key, val);
    return val;
  }

  _lruSet(cache, key, val, maxSize) {
    if (cache.has(key)) cache.delete(key);
    cache.set(key, val);
    while (cache.size > maxSize) {
      const oldestKey = cache.keys().next().value;
      cache.delete(oldestKey);
    }
  }

  async fetchKlines(symbolOrId, { interval = "1d", limit = 260, force = false } = {}) {
    const resolved = this.resolveInstrument(symbolOrId);
    const futuresSymbol = resolved?.futuresSymbol || (String(symbolOrId).toUpperCase().endsWith("USDT") ? String(symbolOrId).toUpperCase() : null);

    // Non-Binance FX fallback: fetch historical daily rates from Frankfurter
    if (!futuresSymbol && resolved?.sourceKind === "fx-fallback") {
      return this.fetchFxHistory(resolved.id, limit);
    }
    if (!futuresSymbol) return [];

    const safeInterval = ["1m", "5m", "15m", "30m", "1h", "4h", "1d", "1w"].includes(interval) ? interval : "1d";
    const safeLimit = Math.min(Math.max(Number(limit) || 200, 10), 2000);
    const cacheKey = `${futuresSymbol}:${safeInterval}`;
    const ttl = KLINE_TTL_MS[safeInterval] || 120_000;
    const barMs = KLINE_INTERVAL_MS[safeInterval] || 24 * 60 * 60_000;
    const now = Date.now();
    const cached = this._lruGet(this.klineCache, cacheKey);
    const hasEnough = cached && (cached.requestedLimit >= safeLimit || cached.bars.length >= safeLimit);
    const currentBucketMs = Math.floor(now / barMs) * barMs;
    const lastCachedBarTime = cached?.bars?.length ? cached.bars[cached.bars.length - 1].time : 0;
    const crossedBoundary = lastCachedBarTime > 0 && lastCachedBarTime < currentBucketMs;
    const withinMinRefresh = cached && now - cached.ts < 2_000;
    if (cached && hasEnough && (withinMinRefresh || (!force && !crossedBoundary && now - cached.ts < ttl))) {
      return cached.bars.length > safeLimit ? cached.bars.slice(-safeLimit) : cached.bars;
    }

    if (this.isBinanceBackedOff()) {
      if (!cached) return [];
      return cached.bars.length > safeLimit ? cached.bars.slice(-safeLimit) : cached.bars;
    }

    const fetchLimit = cached ? Math.max(safeLimit, cached.requestedLimit || 0) : safeLimit;
    return this.sf.run(`kline:${cacheKey}:${fetchLimit}`, async () => {
      try {
        const raw = await this.fetchKlineRows(futuresSymbol, safeInterval, fetchLimit);
        if (!Array.isArray(raw)) return [];
        const bars = raw.map((row) => ({
          time: Number(row[0]),
          date: new Date(Number(row[0])).toISOString().slice(0, safeInterval === "1d" || safeInterval === "1w" ? 10 : 16),
          open: Number(row[1]),
          high: Number(row[2]),
          low: Number(row[3]),
          close: Number(row[4]),
          volume: Number(row[5]),
          quoteVolume: Number(row[7])
        })).filter((b) => Number.isFinite(b.close) && b.close > 0);
        this._lruSet(this.klineCache, cacheKey, { ts: Date.now(), requestedLimit: fetchLimit, bars }, this.klineCacheMaxEntries);
        return bars.length > safeLimit ? bars.slice(-safeLimit) : bars;
      } catch (err) {
        log.warn("Failed to fetch klines, returning cached data", { futuresSymbol, interval: safeInterval, err });
        if (!cached) return [];
        return cached.bars.length > safeLimit ? cached.bars.slice(-safeLimit) : cached.bars;
      }
    });
  }

  /**
   * Fetch raw kline rows newest -> oldest, paginating because Binance caps a
   * single request at 1500 bars (5y of daily bars ≈ 1825). Each page is
   * prepended so the returned rows are in overall ascending time order.
   */
  async fetchKlineRows(futuresSymbol, interval, limit) {
    const rows = [];
    let remaining = Math.min(Math.max(Number(limit) || 0, 0), 2000);
    let endTime = Date.now();
    while (remaining > 0) {
      const batch = Math.min(remaining, 1500);
      const path = `/fapi/v1/klines?symbol=${encodeURIComponent(futuresSymbol)}&interval=${interval}&limit=${batch}&endTime=${endTime}`;
      const raw = await this._fapiJson(path, { timeoutMs: 8_000 });
      if (!Array.isArray(raw) || raw.length === 0) break;
      rows.unshift(...raw);
      remaining -= raw.length;
      if (raw.length < batch) break;
      endTime = Number(raw[0][0]) - 1;
      if (!Number.isFinite(endTime)) break;
    }
    return rows;
  }

  async fetchFxHistory(id, days = 180) {
    const safeDays = Math.min(Math.max(Number(days) || 180, 10), 3650);
    const cacheKey = `fx:${id}`;
    const cached = this._lruGet(this.klineCache, cacheKey);
    if (cached && cached.requestedLimit >= safeDays && Date.now() - cached.ts < 60 * 60_000) {
      return cached.bars.length > safeDays ? cached.bars.slice(-safeDays) : cached.bars;
    }
    const fetchDays = cached ? Math.max(safeDays, cached.requestedLimit || 0) : safeDays;
    const end = new Date();
    const start = new Date(end.getTime() - fetchDays * 86_400_000);
    const fmt = (d) => d.toISOString().slice(0, 10);
    const url = `https://api.frankfurter.app/${fmt(start)}..${fmt(end)}?from=USD&to=EUR,JPY,GBP,CHF,CNY,CAD,SEK`;
    try {
      const data = await fetchJson(url, { timeoutMs: 9_000, fetchImpl: this.fetchImpl });
      const ratesObj = data?.rates || {};
      const bars = [];
      for (const [date, r] of Object.entries(ratesObj).sort(([a], [b]) => a.localeCompare(b))) {
        let val = null;
        if (id === "eurusd" && r.EUR) val = 1 / r.EUR;
        else if (id === "gbpusd" && r.GBP) val = 1 / r.GBP;
        else if (id === "usdjpy") val = r.JPY;
        else if (id === "usdchf") val = r.CHF;
        else if (id === "usdcny") val = r.CNY;
        else if (id === "dxy" && r.EUR && r.JPY && r.GBP && r.CAD && r.SEK && r.CHF) {
          val =
            50.14348112 *
            Math.pow(1 / r.EUR, -0.576) *
            Math.pow(r.JPY, 0.136) *
            Math.pow(1 / r.GBP, -0.119) *
            Math.pow(r.CAD, 0.091) *
            Math.pow(r.SEK, 0.042) *
            Math.pow(r.CHF, 0.036);
        }
        if (Number.isFinite(val) && val > 0) {
          const ts = Date.parse(`${date}T00:00:00Z`);
          bars.push({ time: ts, date, open: val, high: val, low: val, close: val, volume: 0, quoteVolume: 0 });
        }
      }
      this._lruSet(this.klineCache, cacheKey, { ts: Date.now(), requestedLimit: fetchDays, bars }, this.klineCacheMaxEntries);
      return bars.length > safeDays ? bars.slice(-safeDays) : bars;
    } catch (err) {
      log.warn("Failed to fetch FX history, returning cached data", { id, err });
      if (!cached) return [];
      return cached.bars.length > safeDays ? cached.bars.slice(-safeDays) : cached.bars;
    }
  }

  async fetchOpenInterest(futuresSymbol) {
    if (!futuresSymbol) return null;
    const sym = futuresSymbol.toUpperCase();
    const cached = this.oiCache.get(sym);
    if (cached && Date.now() - cached.ts < 60_000) return cached;
    if (this.isBinanceBackedOff()) return cached || null;
    try {
      const data = await this._fapiJson(`/fapi/v1/openInterest?symbol=${encodeURIComponent(sym)}`, { timeoutMs: 6_000 });
      const oi = Number(data?.openInterest);
      const quote = this.allBinanceQuotes.get(sym);
      const out = {
        ts: Date.now(),
        symbol: sym,
        openInterest: Number.isFinite(oi) ? oi : null,
        openInterestUsd: Number.isFinite(oi) && quote?.price ? Math.round(oi * quote.price) : null
      };
      this.oiCache.set(sym, out);
      return out;
    } catch (err) {
      log.debug("Failed to fetch open interest", { sym, err });
      return cached || null;
    }
  }

  /**
   * Fetch institutional microstructure data for any Binance perpetual:
   * - L2 Order Book (depth limit=15, bids/asks + cumulative + imbalance + spread bps)
   * - Live Trade Tape (recent 30 prints + whale detection)
   * - Derivatives Sentiment (Top Trader L/S, Global Account L/S, Taker Buy/Sell, 24H OI history)
   */
  async fetchMicrostructure(symbolOrId) {
    const resolved = this.resolveInstrument(symbolOrId);
    const futuresSymbol = resolved?.futuresSymbol || (String(symbolOrId).toUpperCase().endsWith("USDT") ? String(symbolOrId).toUpperCase() : null);
    if (!futuresSymbol) {
      return {
        symbol: resolved?.symbol || symbolOrId,
        futuresSymbol: null,
        supported: false,
        quote: resolved || null
      };
    }

    const sym = futuresSymbol.toUpperCase();
    const now = Date.now();
    const cachedMicro = this._lruGet(this.microCache, sym);
    if (cachedMicro && now - cachedMicro.ts < 1_500) {
      return cachedMicro.data;
    }
    if (this.isBinanceBackedOff(now)) {
      if (cachedMicro) return cachedMicro.data;
      const quote = this.allBinanceQuotes.get(sym) || resolved;
      return {
        symbol: quote?.symbol || sym,
        futuresSymbol: sym,
        supported: true,
        backedOff: true,
        updatedAt: new Date().toISOString(),
        quote,
        openInterest: this.oiCache.get(sym) || null,
        orderBook: null,
        trades: [],
        sentiment: this.sentimentCache.get(sym)?.data || null
      };
    }

    return this.sf.run(`micro:${sym}`, async () => {
      const runNow = Date.now();
      const freshCached = this._lruGet(this.microCache, sym);
      if (freshCached && runNow - freshCached.ts < 1_500) {
        return freshCached.data;
      }

      const needSentiment = !this.sentimentCache.has(sym) || runNow - this.sentimentCache.get(sym).ts > 60_000;

      const [depthRes, tradesRes, oiRes, sentimentRes] = await Promise.allSettled([
        this._fapiJson(`/fapi/v1/depth?symbol=${encodeURIComponent(sym)}&limit=20`, { timeoutMs: 5_000 }),
        this._fapiJson(`/fapi/v1/trades?symbol=${encodeURIComponent(sym)}&limit=32`, { timeoutMs: 5_000 }),
        this.fetchOpenInterest(sym),
        needSentiment
          ? Promise.allSettled([
              this._fapiJson(`/futures/data/topLongShortPositionRatio?symbol=${encodeURIComponent(sym)}&period=1h&limit=6`, { timeoutMs: 5_000 }),
              this._fapiJson(`/futures/data/globalLongShortAccountRatio?symbol=${encodeURIComponent(sym)}&period=1h&limit=6`, { timeoutMs: 5_000 }),
              this._fapiJson(`/futures/data/takerlongshortRatio?symbol=${encodeURIComponent(sym)}&period=1h&limit=6`, { timeoutMs: 5_000 }),
              this._fapiJson(`/futures/data/openInterestHist?symbol=${encodeURIComponent(sym)}&period=1h&limit=24`, { timeoutMs: 5_000 })
            ])
          : Promise.resolve(null)
      ]);

      // Parse L2 order book
      let orderBook = null;
      if (depthRes.status === "fulfilled" && depthRes.value) {
        const rawBids = (depthRes.value.bids || []).slice(0, 12).map(([p, q]) => ({ price: Number(p), qty: Number(q) }));
        const rawAsks = (depthRes.value.asks || []).slice(0, 12).map(([p, q]) => ({ price: Number(p), qty: Number(q) }));
        let cumBid = 0;
        const bids = rawBids.map((r) => {
          cumBid += r.qty;
          return { ...r, total: cumBid, usd: r.price * r.qty };
        });
        let cumAsk = 0;
        const asks = rawAsks.map((r) => {
          cumAsk += r.qty;
          return { ...r, total: cumAsk, usd: r.price * r.qty };
        });
        const bestBid = bids[0]?.price || 0;
        const bestAsk = asks[0]?.price || 0;
        const mid = bestBid && bestAsk ? (bestBid + bestAsk) / 2 : 0;
        const spread = bestBid && bestAsk ? bestAsk - bestBid : 0;
        const spreadBps = mid > 0 ? Number(((spread / mid) * 10_000).toFixed(2)) : 0;
        const totalDepth = cumBid + cumAsk;
        const bidRatioPct = totalDepth > 0 ? Number(((cumBid / totalDepth) * 100).toFixed(1)) : 50;
        orderBook = {
          bestBid,
          bestAsk,
          spread,
          spreadBps,
          bidRatioPct,
          askRatioPct: Number((100 - bidRatioPct).toFixed(1)),
          maxTotal: Math.max(cumBid, cumAsk, 1e-9),
          asks: asks.reverse(),
          bids
        };
      }

      // Parse recent trades
      let trades = [];
      if (tradesRes.status === "fulfilled" && Array.isArray(tradesRes.value)) {
        const raw = tradesRes.value;
        const avgUsd = raw.reduce((s, t) => s + Number(t.quoteQty || 0), 0) / Math.max(1, raw.length);
        const whaleThreshold = Math.max(15_000, avgUsd * 3.5);
        trades = raw
          .slice(-30)
          .reverse()
          .map((t) => {
            const usd = Number(t.quoteQty || Number(t.price) * Number(t.qty));
            return {
              id: t.id,
              time: Number(t.time),
              price: Number(t.price),
              qty: Number(t.qty),
              usd: Math.round(usd),
              side: t.isBuyerMaker ? "sell" : "buy",
              whale: usd >= whaleThreshold
            };
          });
      }

      // Parse sentiment & OI history
      if (needSentiment && sentimentRes.status === "fulfilled" && Array.isArray(sentimentRes.value)) {
        const [topLs, globalLs, takerLs, oiHist] = sentimentRes.value;
        const lastOf = (r) => (r.status === "fulfilled" && Array.isArray(r.value) && r.value.length ? r.value[r.value.length - 1] : null);
        const top = lastOf(topLs);
        const glob = lastOf(globalLs);
        const taker = lastOf(takerLs);
        const oiSeries = oiHist.status === "fulfilled" && Array.isArray(oiHist.value)
          ? oiHist.value.map((x) => ({
              time: Number(x.timestamp),
              oi: Number(x.sumOpenInterest),
              oiUsd: Number(x.sumOpenInterestValue)
            }))
          : [];
        this.sentimentCache.set(sym, {
          ts: runNow,
          data: {
            topLongPct: top ? Number((Number(top.longAccount) * 100).toFixed(1)) : null,
            topRatio: top ? Number(Number(top.longShortRatio).toFixed(2)) : null,
            globalLongPct: glob ? Number((Number(glob.longAccount) * 100).toFixed(1)) : null,
            globalRatio: glob ? Number(Number(glob.longShortRatio).toFixed(2)) : null,
            takerBuySellRatio: taker ? Number(Number(taker.buySellRatio).toFixed(2)) : null,
            takerBuyPct: taker && (Number(taker.buyVol) + Number(taker.sellVol) > 0)
              ? Number(((Number(taker.buyVol) / (Number(taker.buyVol) + Number(taker.sellVol))) * 100).toFixed(1))
              : null,
            oiSeries
          }
        });
      }

      const sentiment = this.sentimentCache.get(sym)?.data || null;
      const oi = oiRes.status === "fulfilled" ? oiRes.value : null;
      const quote = this.allBinanceQuotes.get(sym) || resolved;

      const payload = {
        symbol: quote?.symbol || sym,
        futuresSymbol: sym,
        supported: true,
        updatedAt: new Date().toISOString(),
        quote,
        openInterest: oi,
        orderBook,
        trades,
        sentiment
      };
      this._lruSet(this.microCache, sym, { ts: Date.now(), data: payload }, 60);
      return payload;
    });
  }

  getFundingExtremes(limit = 8) {
    const items = Array.from(this.allBinanceQuotes.values()).filter(
      (q) => q.fundingRate != null && (q.quoteVolume || 0) > 2_000_000
    );
    const highest = [...items].sort((a, b) => b.fundingRate - a.fundingRate).slice(0, limit);
    const lowest = [...items].sort((a, b) => a.fundingRate - b.fundingRate).slice(0, limit);
    return { highest, lowest };
  }

  getTopMovers(limit = 8) {
    const items = Array.from(this.allBinanceQuotes.values()).filter(
      (q) => Number.isFinite(q.changePercent) && (q.quoteVolume || 0) > 5_000_000
    );
    const gainers = [...items].sort((a, b) => b.changePercent - a.changePercent).slice(0, limit);
    const losers = [...items].sort((a, b) => a.changePercent - b.changePercent).slice(0, limit);
    const volumeLeaders = [...items].sort((a, b) => (b.quoteVolume || 0) - (a.quoteVolume || 0)).slice(0, limit);
    return { gainers, losers, volumeLeaders };
  }

  getSnapshot({ forceMovers = false } = {}) {
    const now = Date.now();
    const ageMs = this.lastMarketUpdate ? Math.max(0, now - this.lastMarketUpdate) : null;
    const stale = ageMs == null || ageMs > 45_000;

    if (
      !forceMovers &&
      this._snapshotCache.snapshot &&
      this._snapshotCache.marketUpdateTs === this.lastMarketUpdate &&
      this.lastMarketUpdate > 0
    ) {
      return {
        ...this._snapshotCache.snapshot,
        ageMs,
        stale
      };
    }

    const quotes = CURATED_INSTRUMENTS.map((inst) => this.quotesById.get(inst.id)).filter(Boolean);
    let tradfiCount = 0;
    for (const q of this.allBinanceQuotes.values()) {
      if (q.contractType === "TRADIFI_PERPETUAL") tradfiCount += 1;
    }
    const cryptoCount = this.allBinanceQuotes.size - tradfiCount;

    const needMovers =
      forceMovers ||
      this._snapshotCache.moversTs === 0 ||
      now - this._snapshotCache.moversTs >= 10_000 ||
      (this.allBinanceQuotes.size > 0 && this._snapshotCache.topMovers.gainers.length === 0);
    if (needMovers) {
      this._snapshotCache.fundingExtremes = this.getFundingExtremes(6);
      this._snapshotCache.topMovers = this.getTopMovers(6);
      this._snapshotCache.moversTs = now;
    }

    const snap = {
      updatedAt: this.lastMarketUpdate ? new Date(this.lastMarketUpdate).toISOString() : null,
      ageMs,
      stale,
      universe: {
        totalPerpetuals: this.allBinanceQuotes.size,
        cryptoPerpetuals: cryptoCount,
        tradfiPerpetuals: tradfiCount,
        curatedCount: quotes.length
      },
      quotes,
      fundingExtremes: this._snapshotCache.fundingExtremes,
      topMovers: this._snapshotCache.topMovers
    };

    if (this.lastMarketUpdate > 0) {
      this._snapshotCache.marketUpdateTs = this.lastMarketUpdate;
      this._snapshotCache.snapshot = snap;
    }
    return snap;
  }
}
