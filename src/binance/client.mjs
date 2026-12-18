/**
 * Binance Perpetual Futures Market Engine (Primary Source)
 * + Free FX Rate Fallback (ONLY for major FX pairs not listed on Binance Futures).
 *
 * Upgraded for A4 / C1 / C2:
 * - Strict FX daily-only capability metadata (`supportedIntervals: ["1d"]`, `hasTrueOhlc: false`).
 * - Per-instrument & per-module freshness (`asOf`, `receivedAt`, `status`: live/delayed/cached/offline)
 *   with out-of-order sourceTime packet protection and exact tickSize/precision preservation.
 * - Reference-counted shared WebSocket subscriptions for multi-chart klines (true current-bar OHLCV)
 *   and L2 order-book depth with sequence-gap detection & automatic REST resync.
 * - Calendar-day boundary open price lookup for A2 portfolio day PnL.
 */

import { EventEmitter } from "node:events";
import { CURATED_INSTRUMENTS } from "../config/instruments.mjs";
import { CircuitBreaker, SingleFlight, fetchJson, fetchJsonWithMeta } from "../utils/http.mjs";
import { getCalendarDateInTimeZone, getDayStartEpochMs, resolveTimeZone } from "../storage/store.mjs";
import { createLogger } from "../utils/logger.mjs";

const log = createLogger("binance");

const FAPI_BASE = "https://fapi.binance.com";
export const FSTREAM_MARKET_WS_URL = "wss://fstream.binance.com/market/stream?streams=!ticker@arr/!markPrice@arr@1s";
// An unrouted /ws socket still opens, but only carries public streams, not klines.
export const FSTREAM_SINGLE_WS_BASE = "wss://fstream.binance.com/market/ws";
const FSTREAM_DEPTH_WS_BASE = "wss://fstream.binance.com/public/ws";

export const BINANCE_SUPPORTED_INTERVALS = Object.freeze(["1m", "5m", "15m", "30m", "1h", "4h", "1d", "1w"]);
export const FX_SUPPORTED_INTERVALS = Object.freeze(["1d"]);

export const FRESHNESS_THRESHOLDS_MS = Object.freeze({
  quote: {
    liveMs: 10_000,
    delayedMs: 45_000,
    basis: "币安永续实时流约 1s 推送；源时间 ≤10s 为实时，10–45s 为延迟，>45s 降级为缓存"
  },
  microstructure: {
    liveMs: 8_000,
    delayedMs: 30_000,
    basis: "盘口深度与逐笔高频更新；≤8s 为实时，8–30s 为延迟，>30s 为缓存"
  },
  fxDaily: {
    liveMs: 36 * 60 * 60_000,
    delayedMs: 72 * 60 * 60_000,
    basis: "Frankfurter/ECB 按工作日发布日频参考汇率；36h 内视为有效（覆盖跨日），72h 内为延迟（覆盖周末休市）"
  },
  news: {
    liveMs: 10 * 60_000,
    delayedMs: 30 * 60_000,
    basis: "资讯聚合按 3 分钟轮询；≤10m 为实时，10–30m 为延迟，>30m 为缓存"
  }
});

export function classifyFreshness({
  sourceTimeMs = null,
  receivedAtMs = null,
  kind = "quote",
  now = Date.now(),
  hasData = true,
  upstreamOffline = false
} = {}) {
  if (!hasData) {
    return {
      status: "offline",
      asOf: null,
      asOfKnown: false,
      receivedAt: receivedAtMs ? new Date(receivedAtMs).toISOString() : null,
      ageMs: null,
      stale: true
    };
  }
  const thresh = FRESHNESS_THRESHOLDS_MS[kind] || FRESHNESS_THRESHOLDS_MS.quote;
  const hasSourceTime = Number.isFinite(sourceTimeMs) && sourceTimeMs > 0;
  const refMs = hasSourceTime ? sourceTimeMs : (Number.isFinite(receivedAtMs) && receivedAtMs > 0 ? receivedAtMs : null);
  const ageMs = refMs !== null ? Math.max(0, now - refMs) : null;

  let status = "offline";
  if (ageMs === null) {
    status = "offline";
  } else if (!hasSourceTime) {
    // Unknown upstream source timestamp cannot claim "live" purely from local clock
    status = ageMs <= thresh.delayedMs ? "delayed" : "cached";
  } else if (ageMs <= thresh.liveMs && !upstreamOffline) {
    status = "live";
  } else if (ageMs <= thresh.delayedMs) {
    status = "delayed";
  } else {
    status = "cached";
  }

  return {
    status,
    asOf: hasSourceTime ? new Date(sourceTimeMs).toISOString() : null,
    asOfKnown: hasSourceTime,
    receivedAt: Number.isFinite(receivedAtMs) && receivedAtMs > 0 ? new Date(receivedAtMs).toISOString() : null,
    ageMs,
    stale: status !== "live"
  };
}

const WEIGHT_LIMIT_1M = 2400;
const WEIGHT_THROTTLE_THRESHOLD = 1800;
const WEIGHT_RECOVER_THRESHOLD = 1200;
const WS_EMIT_THROTTLE_MS = 1_000;
const WS_FALLBACK_STALE_MS = 10_000;
const WS_RECONNECT_BASE_MS = 1_000;
const WS_RECONNECT_MAX_MS = 30_000;
const WS_PROACTIVE_RECONNECT_MS = 23 * 60 * 60_000;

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

const EXCHANGE_INFO_TTL_MS = 60 * 60_000;
const MARKET_TTL_MS = 2_000;
const PREMIUM_TTL_MS = 10_000;
const FX_TTL_MS = 10 * 60_000;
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
export const KLINE_INTERVAL_MS = Object.freeze({
  "1m": 60_000,
  "5m": 5 * 60_000,
  "15m": 15 * 60_000,
  "30m": 30 * 60_000,
  "1h": 60 * 60_000,
  "4h": 4 * 60 * 60_000,
  "1d": 24 * 60 * 60_000,
  "1w": 7 * 24 * 60 * 60_000
});
const FUNDING_INFO_TTL_MS = 6 * 60 * 60_000;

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

export function extractTickSizeAndPrecision(info) {
  const pf = (info?.filters || []).find((f) => f.filterType === "PRICE_FILTER");
  if (!pf || !pf.tickSize) {
    const fallbackPrec = Number.isFinite(Number(info?.pricePrecision)) ? Number(info.pricePrecision) : 2;
    return { tickSize: Number(Math.pow(10, -fallbackPrec).toFixed(Math.min(10, Math.max(0, fallbackPrec)))), tickSizeStr: null, precision: fallbackPrec };
  }
  const tickNum = Number(pf.tickSize);
  if (!Number.isFinite(tickNum) || tickNum <= 0) {
    return { tickSize: 0.01, tickSizeStr: String(pf.tickSize), precision: 2 };
  }
  const normalized = tickNum.toExponential();
  const [mantissa, expRaw] = normalized.split("e");
  const exp = Number(expRaw || 0);
  const mantissaClean = mantissa.replace(/\.?0+$/, "");
  const fracDigits = mantissaClean.includes(".") ? mantissaClean.split(".")[1].length : 0;
  const precision = Math.max(0, -exp + fracDigits);
  return { tickSize: tickNum, tickSizeStr: String(pf.tickSize), precision };
}

function precisionFromFilters(info) {
  return extractTickSizeAndPrecision(info).precision;
}

function stepSizeFromFilters(info) {
  const lf = (info?.filters || []).find((f) => f.filterType === "LOT_SIZE");
  if (!lf || !lf.stepSize) return null;
  const n = Number(lf.stepSize);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export class BinanceMarketEngine extends EventEmitter {
  constructor({
    healthTracker,
    fetchImpl,
    webSocketFactory = (url) => new WebSocket(url),
    enableWebSocket = true,
    clock = () => Date.now(),
    wsEmitThrottleMs = WS_EMIT_THROTTLE_MS,
    wsFallbackStaleMs = WS_FALLBACK_STALE_MS,
    wsReconnectBaseMs = WS_RECONNECT_BASE_MS
  } = {}) {
    super();
    this.health = healthTracker;
    this.fetchImpl = fetchImpl;
    this.webSocketFactory = webSocketFactory;
    this.enableWebSocket = enableWebSocket;
    this.clock = clock;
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
    this.backgroundMode = false;

    // Primary market stream WebSocket state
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

    // Shared multi-chart kline & L2 depth subscription registries (A4.2 & A4.4)
    this.klineSubs = new Map(); // `${sym}:${interval}` -> sub
    this.depthSubs = new Map(); // `${sym}` -> sub
    this.liveKlines = new Map(); // `${sym}:${interval}` -> latest live candle object

    this.exchangeInfo = new Map();
    this.exchangeInfoUpdatedAt = 0;
    this.fundingIntervals = new Map();
    this.fundingIntervalsUpdatedAt = 0;

    this.quotesById = new Map();
    this.allBinanceQuotes = new Map();
    this.premiumMap = new Map();
    this.premiumUpdatedAt = 0;
    this.fxQuotes = new Map();
    this.fxUpdatedAt = 0;
    this.fxPrevPrices = new Map();
    this.fxPrevUpdatedAt = 0;

    this.lastMarketUpdate = 0;
    this.lastMarketSourceTime = 0;
    this._snapshotCache = {
      marketUpdateTs: -1,
      moversTs: 0,
      fundingExtremes: { highest: [], lowest: [] },
      topMovers: { gainers: [], losers: [], volumeLeaders: [] },
      snapshot: null
    };
    this.klineCache = new Map();
    this.klineCacheMaxEntries = 400;
    this.oiCache = new Map();
    this.microCache = new Map();
    this.sentimentCache = new Map();
    this.dayOpenCache = new Map(); // `${sym}:${tz}:${date}` -> { price, ts }
    this.pollTimer = null;

    this.curatedById = new Map();
    this.curatedByFutures = new Map();
    this.curatedByAlias = new Map();
    for (const inst of CURATED_INSTRUMENTS) {
      this.curatedById.set(inst.id.toLowerCase(), inst);
      if (inst.futuresSymbol) {
        this.curatedByFutures.set(inst.futuresSymbol.toUpperCase(), inst);
      }
      const aliases = [inst.id, inst.symbol, inst.futuresSymbol, inst.label, inst.enLabel].filter(Boolean);
      for (const a of aliases) {
        const k = String(a).toLowerCase();
        if (!this.curatedByAlias.has(k)) this.curatedByAlias.set(k, inst);
      }
    }

    this.health?.register("binance-ws", { name: "币安永续 WebSocket 实时流", group: "crypto", kind: "market", priority: "primary", freshnessMs: 15_000 });
    this.health?.register("binance-exchange", { name: "币安永续合约目录", group: "crypto", kind: "market", priority: "primary", freshnessMs: EXCHANGE_INFO_TTL_MS * 2 });
    this.health?.register("binance-funding-info", { name: "币安资金费率结算周期", group: "crypto", kind: "market", priority: "primary", freshnessMs: 8 * 60 * 60_000 });
    this.health?.register("binance-ticker", { name: "币安永续 24h 行情", group: "crypto", kind: "market", priority: "primary", freshnessMs: 60_000 });
    this.health?.register("binance-funding", { name: "币安永续 资金费率/标记价", group: "crypto", kind: "market", priority: "primary", freshnessMs: 60_000 });
    this.health?.register("fx-fallback", { name: "免费外汇兜底 (Frankfurter/ER-API)", group: "fx", kind: "market", priority: "fallback", freshnessMs: 36 * 60 * 60_000 });
  }

  isFxFallbackInstrument(resolved) {
    if (!resolved) return false;
    return !resolved.futuresSymbol && (Boolean(resolved.fxCode) || resolved.sourceKind === "fx-fallback" || resolved.contractType === "FX_FALLBACK");
  }

  getInstrumentCapabilities(symbolOrId) {
    const resolved = typeof symbolOrId === "object" ? symbolOrId : this.resolveExact(symbolOrId);
    if (!resolved) {
      return { supportedIntervals: [], dataKind: "unknown", hasTrueOhlc: false };
    }
    if (this.isFxFallbackInstrument(resolved)) {
      return {
        supportedIntervals: [...FX_SUPPORTED_INTERVALS],
        dataKind: "reference-rate",
        hasTrueOhlc: false
      };
    }
    return {
      supportedIntervals: [...BINANCE_SUPPORTED_INTERVALS],
      dataKind: "ohlcv",
      hasTrueOhlc: true
    };
  }

  _annotateQuoteFreshness(quote, now = this.clock()) {
    if (!quote) return quote;
    const isFx = this.isFxFallbackInstrument(quote);
    const kind = isFx ? "fxDaily" : "quote";
    const hasPrice = Number.isFinite(Number(quote.price)) && Number(quote.price) > 0;
    const sourceTimeMs = Number.isFinite(quote.sourceTimeMs) ? quote.sourceTimeMs : null;
    const receivedAtMs = Number.isFinite(quote.receivedAtMs) ? quote.receivedAtMs : (quote.updatedAt ? Date.parse(quote.updatedAt) : null);
    const fresh = classifyFreshness({
      sourceTimeMs,
      receivedAtMs,
      kind,
      now,
      hasData: hasPrice
    });
    return {
      ...quote,
      asOf: fresh.asOf,
      asOfKnown: fresh.asOfKnown,
      receivedAt: fresh.receivedAt,
      ageMs: fresh.ageMs,
      status: fresh.status,
      stale: fresh.stale
    };
  }

  isBinanceBackedOff(now = this.clock()) {
    return now < this.binanceBackoffUntil;
  }

  setBackgroundMode(isBackground) {
    const next = Boolean(isBackground);
    if (this.backgroundMode === next) return;
    this.backgroundMode = next;
    log.info("Market engine background mode updated", { backgroundMode: next });
    // Adjust depth/kline fallback polling timers to conserve resources in background
    for (const sub of this.depthSubs.values()) {
      this._refreshDepthFallbackTimer(sub);
    }
    for (const sub of this.klineSubs.values()) {
      this._refreshKlineFallbackTimer(sub);
    }
  }

  getWsStatus(now = this.clock()) {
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
      restTickerCalls: this.restTickerCalls,
      backgroundMode: this.backgroundMode,
      subscriptions: this.getSubscriptionStats()
    };
  }

  getSubscriptionStats() {
    let klineClientRefs = 0;
    const klineKeys = [];
    for (const [k, sub] of this.klineSubs.entries()) {
      klineClientRefs += sub.clients.size;
      klineKeys.push({ key: k, clients: sub.clients.size, state: sub.state });
    }
    let depthClientRefs = 0;
    const depthKeys = [];
    for (const [k, sub] of this.depthSubs.entries()) {
      depthClientRefs += sub.clients.size;
      depthKeys.push({ key: k, clients: sub.clients.size, state: sub.state, synced: sub.snapshotSynced, resyncCount: sub.resyncCount });
    }
    return {
      activeKlineStreams: this.klineSubs.size,
      klineClientRefs,
      klineKeys,
      activeDepthStreams: this.depthSubs.size,
      depthClientRefs,
      depthKeys
    };
  }

  isWsHealthy(now = this.clock()) {
    if (!this.enableWebSocket || !this.wsConnected) return false;
    const lastRef = Math.max(this.wsLastMessageAt, this.wsConnectedAt);
    if (!lastRef) return false;
    return now - lastRef < this.wsFallbackStaleMs;
  }

  _syncWsHealth(now = this.clock()) {
    this.health?.setMeta("binance-ws", this.getWsStatus(now));
  }

  getRateLimitStatus(now = this.clock()) {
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

  _syncRateLimitHealth(now = this.clock()) {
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
    this.binanceWeightUpdatedAt = this.clock();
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
    const now = this.clock();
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
        this.binanceBackoffUntil = Math.max(this.binanceBackoffUntil, this.clock() + delayMs);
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

  _shouldFallbackRest(now = this.clock()) {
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
      this.wsDisconnectedAt = this.wsDisconnectedAt || this.clock();
      this.health?.markFailure("binance-ws", err);
      log.warn("Failed to instantiate Binance WebSocket", { err });
      this._scheduleWsReconnect();
      return;
    }

    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      const now = this.clock();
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
      const now = this.clock();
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

    const now = this.clock();
    const receivedIso = new Date(now).toISOString();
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

        const incomingSourceMs = Number.isFinite(Number(t.E)) && Number(t.E) > 0
          ? Number(t.E)
          : (Number.isFinite(Number(t.C)) && Number(t.C) > 0 ? Number(t.C) : null);

        const existing = this.allBinanceQuotes.get(sym);
        // Out-of-order guard: older sourceTime packet must NEVER overwrite newer quote (A4.3)
        if (incomingSourceMs !== null && Number.isFinite(existing?.sourceTimeMs) && incomingSourceMs < existing.sourceTimeMs) {
          continue;
        }

        this.wsSymbolsSeen.add(sym);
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
        const precision = info?.precision ?? curated?.precision ?? existing?.precision ?? 2;
        const tickSize = info?.tickSize ?? existing?.tickSize ?? Number(Math.pow(10, -precision).toFixed(Math.min(10, precision)));
        const nextVol = Number.isFinite(Number(t.v)) ? Number(t.v) : (existing?.volume ?? 0);
        const nextQuoteVol = Number.isFinite(Number(t.q)) ? Number(t.q) : (existing?.quoteVolume ?? 0);
        const volChanged = !existing || existing.volume !== nextVol || existing.quoteVolume !== nextQuoteVol;
        const effectiveSourceMs = incomingSourceMs ?? existing?.sourceTimeMs ?? null;
        if (effectiveSourceMs) this.lastMarketSourceTime = Math.max(this.lastMarketSourceTime, effectiveSourceMs);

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
          volume: nextVol,
          quoteVolume: nextQuoteVol,
          tradeCount: Number(t.n) || existing?.tradeCount || 0,
          markPrice: Number.isFinite(markPrice) ? markPrice : null,
          indexPrice: Number.isFinite(indexPrice) ? indexPrice : null,
          basisPercent,
          fundingRate: Number.isFinite(fundingRate) ? fundingRate : null,
          fundingRateAnnualized,
          fundingIntervalHours: fundingRate != null ? intervalHours : null,
          nextFundingTime: prem?.nextFundingTime || existing?.nextFundingTime || null,
          precision,
          tickSize,
          stepSize: info?.stepSize ?? existing?.stepSize ?? null,
          source: contractType === "TRADIFI_PERPETUAL" ? "币安TradFi永续" : "币安永续",
          sourceKind: contractType === "TRADIFI_PERPETUAL" ? "binance-tradfi" : "binance-perp",
          sourceTimeMs: effectiveSourceMs,
          receivedAtMs: now,
          quoteUpdatedAt: effectiveSourceMs ? new Date(effectiveSourceMs).toISOString() : receivedIso,
          volumeUpdatedAt: volChanged ? (effectiveSourceMs ? new Date(effectiveSourceMs).toISOString() : receivedIso) : (existing?.volumeUpdatedAt || receivedIso),
          updatedAt: effectiveSourceMs ? new Date(effectiveSourceMs).toISOString() : receivedIso,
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
        const incomingMarkMs = Number.isFinite(Number(m.E)) && Number(m.E) > 0 ? Number(m.E) : null;
        const prem = {
          symbol: sym,
          markPrice: m.p,
          indexPrice: m.i,
          lastFundingRate: m.r,
          nextFundingTime: m.T || null,
          eventTime: incomingMarkMs
        };
        this.premiumMap.set(sym, prem);
        this.premiumUpdatedAt = now;

        const existing = this.allBinanceQuotes.get(sym);
        if (!existing) continue;
        if (incomingMarkMs !== null && Number.isFinite(existing.markSourceTimeMs) && incomingMarkMs < existing.markSourceTimeMs) {
          continue;
        }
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
          markSourceTimeMs: incomingMarkMs ?? existing.markSourceTimeMs ?? null,
          receivedAtMs: now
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
    const now = this.clock();
    this.lastMarketUpdate = now;
    this.health?.markSuccess("binance-ws", 0);
    this._syncWsHealth(now);
    this.emit("update", this.getSnapshot(now));
  }

  // ── Shared Multi-Chart Live Kline & L2 Depth Subscriptions (A4.2 & A4.4) ──

  subscribeKline(clientId, symbolOrId, interval = "1m") {
    const resolved = this.resolveExact(symbolOrId);
    const upperRaw = String(symbolOrId || "").trim().toUpperCase();
    const futuresSymbol = resolved?.futuresSymbol || (upperRaw.endsWith("USDT") || upperRaw.endsWith("USDC") ? upperRaw : null);
    if (!futuresSymbol || this.isFxFallbackInstrument(resolved)) {
      return { ok: false, error: "该标的不支持实时 K 线流（外汇兜底仅提供日频参考汇率）", supportedIntervals: this.getInstrumentCapabilities(resolved).supportedIntervals };
    }
    const safeInterval = BINANCE_SUPPORTED_INTERVALS.includes(interval) ? interval : null;
    if (!safeInterval) {
      return { ok: false, error: `不支持的周期：${interval}`, supportedIntervals: [...BINANCE_SUPPORTED_INTERVALS] };
    }

    const key = `${futuresSymbol}:${safeInterval}`;
    let sub = this.klineSubs.get(key);
    if (!sub) {
      sub = {
        key,
        symbol: futuresSymbol,
        interval: safeInterval,
        clients: new Set(),
        ws: null,
        state: "idle",
        reconnectTimer: null,
        fallbackTimer: null,
        reconnectAttempt: 0,
        lastBar: null,
        lastEventTimeMs: 0,
        hadDisconnect: false
      };
      this.klineSubs.set(key, sub);
      sub.clients.add(clientId);
      this._connectKlineSub(sub);
    } else {
      sub.clients.add(clientId);
    }
    return { ok: true, key, symbol: futuresSymbol, interval: safeInterval, refCount: sub.clients.size, lastBar: sub.lastBar };
  }

  unsubscribeKline(clientId, symbolOrId, interval = "1m") {
    const resolved = this.resolveExact(symbolOrId);
    const futuresSymbol = resolved?.futuresSymbol || String(symbolOrId || "").toUpperCase();
    const key = `${futuresSymbol}:${interval}`;
    const sub = this.klineSubs.get(key);
    if (!sub) return false;
    sub.clients.delete(clientId);
    if (sub.clients.size === 0) {
      this._teardownKlineSub(sub);
      this.klineSubs.delete(key);
    }
    return true;
  }

  _connectKlineSub(sub) {
    if (!this.enableWebSocket) {
      sub.state = "polling";
      this._refreshKlineFallbackTimer(sub);
      return;
    }
    if (sub.reconnectTimer) {
      clearTimeout(sub.reconnectTimer);
      sub.reconnectTimer = null;
    }
    const streamUrl = `${FSTREAM_SINGLE_WS_BASE}/${sub.symbol.toLowerCase()}@kline_${sub.interval}`;
    sub.state = sub.reconnectAttempt > 0 ? "reconnecting" : "connecting";
    let ws;
    try {
      ws = this.webSocketFactory(streamUrl);
    } catch {
      sub.state = "reconnecting";
      this._refreshKlineFallbackTimer(sub);
      this._scheduleKlineSubReconnect(sub);
      return;
    }
    sub.ws = ws;
    ws.onopen = () => {
      if (sub.ws !== ws) return;
      sub.state = "connected";
      sub.reconnectAttempt = 0;
      sub.lastPacketAt = this.clock();
      this._refreshKlineFallbackTimer(sub);
      if (sub.hadDisconnect) {
        sub.hadDisconnect = false;
        this._reconcileKlineCache(sub.symbol, sub.interval).catch(() => {});
      }
    };
    ws.onmessage = (ev) => {
      if (sub.ws !== ws) return;
      try {
        const text = typeof ev?.data === "string" ? ev.data : Buffer.isBuffer(ev?.data) ? ev.data.toString("utf8") : String(ev?.data ?? "");
        const msg = JSON.parse(text);
        const payload = msg?.data || msg;
        const k = payload?.k || payload;
        if ((k?.s || payload?.s) !== sub.symbol || (k?.i || payload?.i) !== sub.interval) return;
        if (this.handleKlinePayload(msg)) sub.lastPacketAt = this.clock();
      } catch {}
    };
    ws.onerror = () => {
      if (sub.ws !== ws) return;
    };
    ws.onclose = () => {
      if (sub.ws !== ws) return;
      sub.ws = null;
      sub.hadDisconnect = true;
      if (sub.clients.size > 0) {
        sub.state = "reconnecting";
        this._refreshKlineFallbackTimer(sub);
        this._scheduleKlineSubReconnect(sub);
      } else {
        sub.state = "closed";
      }
    };
  }

  _scheduleKlineSubReconnect(sub) {
    if (sub.clients.size === 0 || sub.reconnectTimer) return;
    const delay = Math.min(WS_RECONNECT_MAX_MS, this.wsReconnectBaseMs * 2 ** Math.min(sub.reconnectAttempt, 5));
    sub.reconnectAttempt += 1;
    sub.reconnectTimer = setTimeout(() => {
      sub.reconnectTimer = null;
      if (sub.clients.size > 0) this._connectKlineSub(sub);
    }, delay);
    sub.reconnectTimer.unref?.();
  }

  _refreshKlineFallbackTimer(sub) {
    if (sub.fallbackTimer) {
      clearInterval(sub.fallbackTimer);
      sub.fallbackTimer = null;
    }
    if (!sub.clients.size || this.backgroundMode) return;
    const pollMs = Math.max(5_000, Math.min(30_000, KLINE_TTL_MS[sub.interval] || 15_000));
    sub.fallbackTimer = setInterval(async () => {
      if (!sub.clients.size || this.backgroundMode || sub.polling) return;
      // A connected socket is not proof of data delivery. Quiet contracts
      // only need a snapshot, not a reconnect loop.
      if (sub.state === "connected" && this.clock() - sub.lastPacketAt < Math.max(pollMs, 15_000)) return;
      sub.polling = true;
      try { await this._reconcileKlineCache(sub.symbol, sub.interval); }
      catch {} finally { sub.polling = false; }
    }, pollMs);
    sub.fallbackTimer.unref?.();
  }

  _teardownKlineSub(sub) {
    if (sub.reconnectTimer) { clearTimeout(sub.reconnectTimer); sub.reconnectTimer = null; }
    if (sub.fallbackTimer) { clearInterval(sub.fallbackTimer); sub.fallbackTimer = null; }
    if (sub.ws) {
      try {
        sub.ws.onopen = null;
        sub.ws.onmessage = null;
        sub.ws.onerror = null;
        sub.ws.onclose = null;
        sub.ws.close();
      } catch {}
      sub.ws = null;
    }
    sub.state = "closed";
  }

  async _reconcileKlineCache(futuresSymbol, interval) {
    const bars = await this.fetchKlines(futuresSymbol, { interval, limit: 60, force: true });
    if (bars.length > 0) {
      const latest = bars[bars.length - 1];
      const key = `${futuresSymbol}:${interval}`;
      const sub = this.klineSubs.get(key);
      const prev = sub?.lastBar || this.liveKlines.get(key) || null;
      // Never let a lagging REST snapshot roll back a newer WS bar or unclose an already-closed bar
      if (prev && (latest.time < prev.time ||
          (latest.time === prev.time && (prev.isClosed || latest.volume < prev.volume ||
            (latest.volume === prev.volume && !latest.isClosed))))) {
        return bars;
      }
      const quote = this.allBinanceQuotes.get(futuresSymbol);
      const now = this.clock();
      const canonical = {
        symbol: quote?.symbol || futuresSymbol.replace(/USDT$/, ""),
        instrumentId: quote?.id || futuresSymbol.toLowerCase(),
        futuresSymbol,
        interval,
        time: latest.time,
        closeTime: latest.closeTime ?? (latest.time + (KLINE_INTERVAL_MS[interval] || 60_000) - 1),
        date: latest.date,
        open: latest.open,
        high: latest.high,
        low: latest.low,
        close: latest.close,
        volume: latest.volume,
        quoteVolume: latest.quoteVolume,
        isClosed: prev && latest.time === prev.time && prev.isClosed ? true : Boolean(latest.isClosed),
        reconciled: true,
        asOf: new Date(now).toISOString(),
        receivedAt: new Date(now).toISOString(),
        status: "live"
      };
      if (sub) sub.lastBar = canonical;
      this.liveKlines.set(key, canonical);
      this.emit("kline", canonical);
    }
    return bars;
  }

  /**
   * Processes a live kline update (Binance WS `e: "kline"` or normalized bar event).
   * - Preserves true current-candle cumulative volume (never 24h volume).
   * - Emits updates when volume changes even if price is unchanged (A4.2).
   * - Ignores out-of-order / older replay events and never double-adds volume on reconnect.
   */
  handleKlinePayload(msg, now = this.clock()) {
    const data = msg?.data || msg;
    const k = data?.k || data;
    if (!k) return null;
    const sym = String(k.s || data.s || "").toUpperCase();
    const interval = String(k.i || data.i || "");
    if (!sym || !BINANCE_SUPPORTED_INTERVALS.includes(interval)) return null;

    const openTime = Number(k.t ?? k.time);
    const closeTime = Number(k.T ?? k.closeTime ?? (openTime + (KLINE_INTERVAL_MS[interval] || 60_000) - 1));
    const open = Number(k.o ?? k.open);
    const high = Number(k.h ?? k.high);
    const low = Number(k.l ?? k.low);
    const close = Number(k.c ?? k.close);
    const volume = Number(k.v ?? k.volume);
    const quoteVolume = Number(k.q ?? k.quoteVolume ?? 0);
    const isClosed = Boolean(k.x ?? k.isClosed);
    const eventTimeMs = Number.isFinite(Number(data.E ?? k.eventTime)) && Number(data.E ?? k.eventTime) > 0
      ? Number(data.E ?? k.eventTime)
      : now;

    if (!Number.isFinite(openTime) || openTime <= 0 || !Number.isFinite(volume) || volume < 0 ||
        ![open, high, low, close].every((v) => Number.isFinite(v) && v > 0) ||
        high < Math.max(open, close) || low > Math.min(open, close)) {
      return null;
    }

    const key = `${sym}:${interval}`;
    const sub = this.klineSubs.get(key);
    const prev = sub?.lastBar || this.liveKlines.get(key) || null;

    // Guard against older bar or out-of-order replay overwriting newer bar state
    if (prev) {
      if (openTime < prev.time) return null;
      if (openTime === prev.time && (volume < prev.volume || (prev.isClosed && !isClosed))) return null;
      if (openTime === prev.time && Number.isFinite(prev.eventTimeMs) && eventTimeMs < prev.eventTimeMs) {
        return null;
      }
      // If same bar & exact duplicate replay (same OHLCV, same isClosed, same eventTime), skip redundant emit
      if (
        openTime === prev.time &&
        prev.open === open &&
        prev.high === high &&
        prev.low === low &&
        prev.close === close &&
        prev.volume === volume &&
        prev.isClosed === isClosed &&
        prev.eventTimeMs === eventTimeMs
      ) {
        return prev;
      }
    }

    const quote = this.allBinanceQuotes.get(sym);
    const bar = {
      symbol: quote?.symbol || sym.replace(/USDT$/, ""),
      instrumentId: quote?.id || sym.toLowerCase(),
      futuresSymbol: sym,
      interval,
      time: openTime,
      closeTime,
      date: new Date(openTime).toISOString().slice(0, interval === "1d" || interval === "1w" ? 10 : 16),
      open,
      high,
      low,
      close,
      volume,
      quoteVolume: Number.isFinite(quoteVolume) ? quoteVolume : 0,
      tradeCount: Number(k.n ?? k.tradeCount ?? 0) || 0,
      isClosed,
      eventTimeMs,
      asOf: new Date(eventTimeMs).toISOString(),
      receivedAt: new Date(now).toISOString(),
      volumeUpdatedAt: new Date(eventTimeMs).toISOString(),
      status: "live"
    };

    if (sub) {
      sub.lastBar = bar;
      sub.lastEventTimeMs = eventTimeMs;
    }
    this.liveKlines.set(key, bar);

    // Sync into klineCache in place (replace same bar.time or append strictly newer bar.time)
    const cached = this.klineCache.get(key);
    if (cached && Array.isArray(cached.bars)) {
      const idx = cached.bars.findIndex((b) => b.time === openTime);
      const cacheEntryBar = {
        time: bar.time,
        closeTime: bar.closeTime,
        date: bar.date,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
        quoteVolume: bar.quoteVolume,
        isClosed: bar.isClosed
      };
      if (idx >= 0) {
        cached.bars[idx] = cacheEntryBar;
      } else if (cached.bars.length === 0 || openTime > cached.bars[cached.bars.length - 1].time) {
        cached.bars.push(cacheEntryBar);
        if (cached.bars.length > cached.requestedLimit) cached.bars.shift();
      }
      cached.ts = now;
    }

    this.emit("kline", bar);

    if (isClosed && sub && !this.backgroundMode) {
      // Calibrate with REST snapshot on bar close when upstream REST is available
      this._reconcileKlineCache(sym, interval).catch(() => {});
    }
    return bar;
  }

  // ── Shared L2 Order Book Depth Stream with Sequence Integrity (A4.4) ──

  subscribeDepth(clientId, symbolOrId) {
    const resolved = this.resolveExact(symbolOrId);
    const upperRaw = String(symbolOrId || "").trim().toUpperCase();
    const futuresSymbol = resolved?.futuresSymbol || (upperRaw.endsWith("USDT") || upperRaw.endsWith("USDC") ? upperRaw : null);
    if (!futuresSymbol || this.isFxFallbackInstrument(resolved)) {
      return { ok: false, error: "该标的不支持 L2 盘口深度订阅" };
    }
    let sub = this.depthSubs.get(futuresSymbol);
    if (!sub) {
      sub = {
        key: futuresSymbol,
        symbol: futuresSymbol,
        clients: new Set(),
        ws: null,
        state: "idle",
        reconnectTimer: null,
        fallbackTimer: null,
        reconnectAttempt: 0,
        snapshotSynced: false,
        syncing: false,
        lastUpdateId: 0,
        buffer: [],
        bidsMap: new Map(),
        asksMap: new Map(),
        lastEventTimeMs: 0,
        resyncCount: 0
      };
      this.depthSubs.set(futuresSymbol, sub);
      sub.clients.add(clientId);
      this._connectDepthSub(sub);
    } else {
      sub.clients.add(clientId);
    }
    return { ok: true, symbol: futuresSymbol, refCount: sub.clients.size, synced: sub.snapshotSynced };
  }

  unsubscribeDepth(clientId, symbolOrId) {
    const resolved = this.resolveExact(symbolOrId);
    const futuresSymbol = resolved?.futuresSymbol || String(symbolOrId || "").toUpperCase();
    const sub = this.depthSubs.get(futuresSymbol);
    if (!sub) return false;
    sub.clients.delete(clientId);
    if (sub.clients.size === 0) {
      this._teardownDepthSub(sub);
      this.depthSubs.delete(futuresSymbol);
    }
    return true;
  }

  unsubscribeClient(clientId) {
    for (const [k, sub] of Array.from(this.klineSubs.entries())) {
      if (sub.clients.has(clientId)) {
        sub.clients.delete(clientId);
        if (sub.clients.size === 0) {
          this._teardownKlineSub(sub);
          this.klineSubs.delete(k);
        }
      }
    }
    for (const [k, sub] of Array.from(this.depthSubs.entries())) {
      if (sub.clients.has(clientId)) {
        sub.clients.delete(clientId);
        if (sub.clients.size === 0) {
          this._teardownDepthSub(sub);
          this.depthSubs.delete(k);
        }
      }
    }
  }

  _connectDepthSub(sub) {
    if (!this.enableWebSocket) {
      sub.state = "polling";
      this._refreshDepthFallbackTimer(sub);
      return;
    }
    if (sub.reconnectTimer) { clearTimeout(sub.reconnectTimer); sub.reconnectTimer = null; }
    const url = `${FSTREAM_DEPTH_WS_BASE}/${sub.symbol.toLowerCase()}@depth@100ms`;
    sub.state = sub.reconnectAttempt > 0 ? "reconnecting" : "connecting";
    let ws;
    try {
      ws = this.webSocketFactory(url);
    } catch {
      sub.state = "reconnecting";
      this._refreshDepthFallbackTimer(sub);
      this._scheduleDepthSubReconnect(sub);
      return;
    }
    sub.ws = ws;
    ws.onopen = () => {
      if (sub.ws !== ws) return;
      sub.state = "connected";
      sub.reconnectAttempt = 0;
      sub.snapshotSynced = false;
      sub.buffer = [];
      this._refreshDepthFallbackTimer(sub);
      this._syncDepthSnapshot(sub).catch(() => {});
    };
    ws.onmessage = (ev) => {
      if (sub.ws !== ws) return;
      try {
        const text = typeof ev?.data === "string" ? ev.data : Buffer.isBuffer(ev?.data) ? ev.data.toString("utf8") : String(ev?.data ?? "");
        const msg = JSON.parse(text);
        this.handleDepthDiff(sub.symbol, msg?.data || msg);
      } catch {}
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      if (sub.ws !== ws) return;
      sub.ws = null;
      sub.snapshotSynced = false;
      if (sub.clients.size > 0) {
        sub.state = "reconnecting";
        this._refreshDepthFallbackTimer(sub);
        this._scheduleDepthSubReconnect(sub);
      } else {
        sub.state = "closed";
      }
    };
  }

  _scheduleDepthSubReconnect(sub) {
    if (sub.clients.size === 0 || sub.reconnectTimer) return;
    const delay = Math.min(WS_RECONNECT_MAX_MS, this.wsReconnectBaseMs * 2 ** Math.min(sub.reconnectAttempt, 5));
    sub.reconnectAttempt += 1;
    sub.reconnectTimer = setTimeout(() => {
      sub.reconnectTimer = null;
      if (sub.clients.size > 0) this._connectDepthSub(sub);
    }, delay);
    sub.reconnectTimer.unref?.();
  }

  _refreshDepthFallbackTimer(sub) {
    if (sub.fallbackTimer) {
      clearInterval(sub.fallbackTimer);
      sub.fallbackTimer = null;
    }
    if (sub.state === "connected" || sub.clients.size === 0 || this.backgroundMode) return;
    sub.fallbackTimer = setInterval(() => {
      if (sub.state === "connected" || sub.clients.size === 0 || this.backgroundMode) return;
      this.fetchMicrostructure(sub.symbol).catch(() => {});
    }, 3_000);
    sub.fallbackTimer.unref?.();
  }

  _teardownDepthSub(sub) {
    if (sub.reconnectTimer) { clearTimeout(sub.reconnectTimer); sub.reconnectTimer = null; }
    if (sub.fallbackTimer) { clearInterval(sub.fallbackTimer); sub.fallbackTimer = null; }
    if (sub.ws) {
      try {
        sub.ws.onopen = null;
        sub.ws.onmessage = null;
        sub.ws.onerror = null;
        sub.ws.onclose = null;
        sub.ws.close();
      } catch {}
      sub.ws = null;
    }
    sub.state = "closed";
  }

  async _syncDepthSnapshot(sub) {
    if (sub.syncing) return;
    sub.syncing = true;
    try {
      const snap = await this._fapiJson(`/fapi/v1/depth?symbol=${encodeURIComponent(sub.symbol)}&limit=20`, { timeoutMs: 5_000 });
      if (!snap || !Number.isFinite(Number(snap.lastUpdateId))) return;
      sub.lastUpdateId = Number(snap.lastUpdateId);
      sub.bidsMap = new Map();
      sub.asksMap = new Map();
      for (const [p, q] of snap.bids || []) {
        const pn = Number(p), qn = Number(q);
        if (qn > 0) sub.bidsMap.set(pn, qn);
      }
      for (const [p, q] of snap.asks || []) {
        const pn = Number(p), qn = Number(q);
        if (qn > 0) sub.asksMap.set(pn, qn);
      }
      sub.snapshotSynced = true;
      sub.lastEventTimeMs = Number(snap.E || snap.T) || this.clock();

      // Drain buffered diffs strictly following Binance Futures sequence rules
      const buffered = sub.buffer.splice(0);
      let appliedFirst = false;
      for (const diff of buffered) {
        const u = Number(diff.u);
        const U = Number(diff.U);
        if (u < sub.lastUpdateId) continue;
        if (!appliedFirst) {
          if (U <= sub.lastUpdateId + 1 && u >= sub.lastUpdateId + 1) {
            this._applyDepthDelta(sub, diff);
            appliedFirst = true;
          } else if (U > sub.lastUpdateId + 1) {
            // Gap already present before buffer start -> resync again
            sub.snapshotSynced = false;
            sub.resyncCount += 1;
            break;
          }
        } else {
          this._applyDepthDiffChecked(sub, diff);
          if (!sub.snapshotSynced) break;
        }
      }
    } catch (err) {
      log.debug("Depth snapshot sync failed", { symbol: sub.symbol, err });
    } finally {
      sub.syncing = false;
    }
  }

  _applyDepthDelta(sub, diff) {
    for (const [p, q] of diff.b || []) {
      const pn = Number(p), qn = Number(q);
      if (qn === 0) sub.bidsMap.delete(pn);
      else if (qn > 0) sub.bidsMap.set(pn, qn);
    }
    for (const [p, q] of diff.a || []) {
      const pn = Number(p), qn = Number(q);
      if (qn === 0) sub.asksMap.delete(pn);
      else if (qn > 0) sub.asksMap.set(pn, qn);
    }
    sub.lastUpdateId = Number(diff.u);
    sub.lastEventTimeMs = Number(diff.E || diff.T) || this.clock();
  }

  _applyDepthDiffChecked(sub, diff) {
    const u = Number(diff.u);
    const U = Number(diff.U);
    const pu = diff.pu !== undefined && diff.pu !== null ? Number(diff.pu) : null;
    if (u <= sub.lastUpdateId) return { applied: false, gap: false };

    const continuous = pu !== null
      ? pu === sub.lastUpdateId
      : (U <= sub.lastUpdateId + 1 && u >= sub.lastUpdateId + 1);

    if (!continuous) {
      sub.snapshotSynced = false;
      sub.resyncCount += 1;
      sub.buffer = [diff];
      this._syncDepthSnapshot(sub).catch(() => {});
      return { applied: false, gap: true };
    }
    this._applyDepthDelta(sub, diff);
    return { applied: true, gap: false };
  }

  handleDepthDiff(symbol, diff) {
    const sym = String(symbol || diff?.s || "").toUpperCase();
    const sub = this.depthSubs.get(sym);
    if (!sub || !diff) return { applied: false, gap: false };
    if (!sub.snapshotSynced) {
      sub.buffer.push(diff);
      if (sub.buffer.length > 200) sub.buffer.splice(0, sub.buffer.length - 200);
      return { applied: false, buffered: true, gap: false };
    }
    const res = this._applyDepthDiffChecked(sub, diff);
    if (res.applied) {
      const book = this._buildOrderBookFromMaps(sub.bidsMap, sub.asksMap, sub.lastUpdateId);
      this.emit("depth", {
        symbol: sym,
        orderBook: book,
        asOf: new Date(sub.lastEventTimeMs).toISOString(),
        receivedAt: new Date(this.clock()).toISOString(),
        status: "live"
      });
    }
    return res;
  }

  _buildOrderBookFromMaps(bidsMap, asksMap, lastUpdateId = null) {
    const rawBids = Array.from(bidsMap.entries())
      .sort((a, b) => b[0] - a[0])
      .slice(0, 12)
      .map(([price, qty]) => ({ price, qty }));
    const rawAsks = Array.from(asksMap.entries())
      .sort((a, b) => a[0] - b[0])
      .slice(0, 12)
      .map(([price, qty]) => ({ price, qty }));
    return this._formatOrderBook(rawBids, rawAsks, lastUpdateId);
  }

  _formatOrderBook(rawBids, rawAsks, lastUpdateId = null) {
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
    return {
      lastUpdateId,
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

  startPolling(intervalMs = 2_500) {
    if (this.pollTimer) return;
    this.wsActive = true;
    this.basePollIntervalMs = intervalMs;
    this.currentPollIntervalMs = intervalMs;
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
    for (const sub of this.klineSubs.values()) this._teardownKlineSub(sub);
    this.klineSubs.clear();
    for (const sub of this.depthSubs.values()) this._teardownDepthSub(sub);
    this.depthSubs.clear();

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
    for (const sub of this.klineSubs.values()) {
      this._teardownKlineSub(sub);
      sub.reconnectAttempt = 0;
      sub.hadDisconnect = true;
      this._connectKlineSub(sub);
    }
    for (const sub of this.depthSubs.values()) {
      this._teardownDepthSub(sub);
      sub.reconnectAttempt = 0;
      this._connectDepthSub(sub);
    }
  }

  async ensureExchangeInfo(force = false) {
    const now = this.clock();
    if (!force && this.exchangeInfo.size > 0 && now - this.exchangeInfoUpdatedAt < EXCHANGE_INFO_TTL_MS) {
      return this.exchangeInfo;
    }
    if (this.isBinanceBackedOff(now)) return this.exchangeInfo;
    return this.sf.run("exchangeInfo", async () => {
      const t0 = this.clock();
      try {
        const data = await this._fapiJson("/fapi/v1/exchangeInfo", { timeoutMs: 10_000 });
        const next = new Map();
        for (const s of data.symbols || []) {
          if (s.status !== "TRADING") continue;
          if (s.contractType !== "PERPETUAL" && s.contractType !== "TRADIFI_PERPETUAL") continue;
          const { tickSize, tickSizeStr, precision } = extractTickSizeAndPrecision(s);
          next.set(s.symbol, {
            symbol: s.symbol,
            baseAsset: s.baseAsset,
            quoteAsset: s.quoteAsset,
            contractType: s.contractType,
            underlyingType: s.underlyingType || "COIN",
            underlyingSubType: s.underlyingSubType || [],
            group: classifyBinanceSymbol(s),
            precision,
            tickSize,
            tickSizeStr,
            stepSize: stepSizeFromFilters(s),
            pricePrecision: s.pricePrecision,
            quantityPrecision: s.quantityPrecision,
            onboardDate: s.onboardDate || null
          });
        }
        if (next.size > 0) {
          this.exchangeInfo = next;
          this.exchangeInfoUpdatedAt = this.clock();
          this.health?.markSuccess("binance-exchange", this.clock() - t0);
        }
      } catch (err) {
        this.health?.markFailure("binance-exchange", err, this.clock() - t0);
      }
      return this.exchangeInfo;
    });
  }

  async ensureFundingIntervals(force = false) {
    const now = this.clock();
    if (!force && this.fundingIntervals.size > 0 && now - this.fundingIntervalsUpdatedAt < FUNDING_INFO_TTL_MS) {
      return this.fundingIntervals;
    }
    if (this.isBinanceBackedOff(now)) return this.fundingIntervals;
    return this.sf.run("fundingInfo", async () => {
      const t0 = this.clock();
      try {
        const data = await this._fapiJson("/fapi/v1/fundingInfo", { timeoutMs: 8_000 });
        if (!Array.isArray(data)) {
          throw new Error("fundingInfo: malformed response (expected array)");
        }
        if (data.length === 0) {
          log.debug("/fapi/v1/fundingInfo returned an empty array");
          return this.fundingIntervals;
        }
        for (const item of data) {
          const symbol = item?.symbol;
          const hours = Number(item?.fundingIntervalHours);
          if (!symbol || !Number.isFinite(hours) || hours <= 0) continue;
          this.fundingIntervals.set(String(symbol).toUpperCase(), hours);
        }
        this.fundingIntervalsUpdatedAt = this.clock();
        this.health?.markSuccess("binance-funding-info", this.clock() - t0);
      } catch (err) {
        this.health?.markFailure("binance-funding-info", err, this.clock() - t0);
      }
      return this.fundingIntervals;
    });
  }

  async refreshFxFallback(force = false) {
    const now = this.clock();
    if (!force && this.fxQuotes.size > 0 && now - this.fxUpdatedAt < FX_TTL_MS) {
      return this.fxQuotes;
    }
    if (this.breaker.isOpen("fx-fallback", now)) return this.fxQuotes;
    return this.sf.run("fxFallback", async () => {
      const t0 = this.clock();
      const providers = [
        {
          name: "Frankfurter",
          url: "https://api.frankfurter.app/latest?from=USD&to=EUR,JPY,GBP,CHF,CNY,CAD,SEK",
          parse: (d) => (d?.rates ? { rates: d.rates, updatedAt: d.date, sourceTimeMs: d.date ? Date.parse(`${d.date}T16:00:00Z`) : null } : null)
        },
        {
          name: "ExchangeRate-API",
          url: "https://open.er-api.com/v6/latest/USD",
          parse: (d) => (d?.result === "success" && d?.rates ? { rates: d.rates, updatedAt: d.time_last_update_utc, sourceTimeMs: d.time_last_update_unix ? Number(d.time_last_update_unix) * 1000 : Date.parse(d.time_last_update_utc) } : null)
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
          const recvNow = this.clock();
          const sourceTimeMs = Number.isFinite(parsed.sourceTimeMs) && parsed.sourceTimeMs > 0 ? parsed.sourceTimeMs : null;
          const asOfIso = sourceTimeMs ? new Date(sourceTimeMs).toISOString() : null;
          const ts = asOfIso || new Date(recvNow).toISOString();

          for (const [id, price] of Object.entries(priceMap)) {
            if (!Number.isFinite(price) || price <= 0) continue;
            const inst = this.curatedById.get(id);
            if (!inst) continue;
            const prevPrice = isFrankfurter ? (prevPrices?.get(id) ?? null) : null;
            const chgPct = isFrankfurter && prevPrice && prevPrice > 0 ? ((price - prevPrice) / prevPrice) * 100 : null;
            const quoteObj = {
              id: inst.id,
              symbol: inst.symbol,
              futuresSymbol: null,
              fxCode: inst.fxCode || inst.symbol,
              label: inst.label,
              enLabel: inst.enLabel,
              group: inst.group,
              groups: inst.groups,
              contractType: "FX_FALLBACK",
              supportedIntervals: [...FX_SUPPORTED_INTERVALS],
              dataKind: "reference-rate",
              hasTrueOhlc: false,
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
              tickSize: Number(Math.pow(10, -(inst.precision || 4)).toFixed(inst.precision || 4)),
              source: `FX兜底:${p.name}`,
              sourceKind: "fx-fallback",
              sourceDate: isFrankfurter ? parsed.updatedAt : null,
              sourceTimeMs,
              receivedAtMs: recvNow,
              updatedAt: ts,
              stale: false
            };
            this.fxQuotes.set(id, quoteObj);
            if (!this.quotesById.has(id) || this.quotesById.get(id)?.sourceKind === "fx-fallback") {
              this.quotesById.set(id, quoteObj);
            }
          }
          this.fxUpdatedAt = this.clock();
          this._snapshotCache.marketUpdateTs = -1;
          this.breaker.recordSuccess("fx-fallback");
          this.health?.markSuccess("fx-fallback", this.clock() - t0);
          return this.fxQuotes;
        } catch (err) {
          this.health?.markFailure("fx-fallback", err, this.clock() - t0);
        }
      }
      this.breaker.recordFailure("fx-fallback");
      return this.fxQuotes;
    });
  }

  async ensureFxPrevPrices() {
    const now = this.clock();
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
      this.fxPrevUpdatedAt = this.clock();
    } catch (err) {
      log.warn("Failed to fetch previous FX closes", { err });
    }
    return this.fxPrevPrices;
  }

  async refreshAll(force = false) {
    const now = this.clock();
    if (!force && this.quotesById.size > 0 && now - this.lastMarketUpdate < MARKET_TTL_MS) {
      return this.getSnapshot(now);
    }

    return this.sf.run("refreshAll", async () => {
      if (this.exchangeInfo.size === 0) {
        await this.ensureExchangeInfo();
      } else {
        this.ensureExchangeInfo().catch(() => {});
      }
      if (this.fundingIntervals.size === 0) {
        await this.ensureFundingIntervals();
      } else {
        this.ensureFundingIntervals().catch(() => {});
      }

      const needPremium = force || this.premiumMap.size === 0 || this.clock() - this.premiumUpdatedAt >= PREMIUM_TTL_MS;
      const [tickersRes, premiumRes] = await Promise.allSettled([
        this.isBinanceBackedOff(now) || this.breaker.isOpen("binance-ticker", now)
          ? Promise.resolve(null)
          : (async () => {
              const t0 = this.clock();
              try {
                this.restTickerCalls += 1;
                const data = await this._fapiJson("/fapi/v1/ticker/24hr", { timeoutMs: 8_000 });
                this.health?.markSuccess("binance-ticker", this.clock() - t0);
                this.breaker.recordSuccess("binance-ticker");
                return data;
              } catch (err) {
                if (err?.code !== "BINANCE_BACKOFF") {
                  this.health?.markFailure("binance-ticker", err, this.clock() - t0);
                  this.breaker.recordFailure("binance-ticker");
                }
                throw err;
              }
            })(),
        !needPremium || this.isBinanceBackedOff(now) || this.breaker.isOpen("binance-funding", now)
          ? Promise.resolve(null)
          : (async () => {
              const t0 = this.clock();
              try {
                const data = await this._fapiJson("/fapi/v1/premiumIndex", { timeoutMs: 8_000 });
                this.health?.markSuccess("binance-funding", this.clock() - t0);
                this.breaker.recordSuccess("binance-funding");
                return data;
              } catch (err) {
                if (err?.code !== "BINANCE_BACKOFF") {
                  this.health?.markFailure("binance-funding", err, this.clock() - t0);
                  this.breaker.recordFailure("binance-funding");
                }
                throw err;
              }
            })()
      ]);

      this.refreshFxFallback(force).catch((err) => log.debug("Background FX fallback refresh failed", { err }));

      if (premiumRes.status === "fulfilled" && Array.isArray(premiumRes.value)) {
        const nextPrem = new Map();
        for (const p of premiumRes.value) nextPrem.set(p.symbol, p);
        this.premiumMap = nextPrem;
        this.premiumUpdatedAt = this.clock();
      }
      const premiumMap = this.premiumMap;

      const recvNow = this.clock();
      const recvIso = new Date(recvNow).toISOString();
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

          const existing = this.allBinanceQuotes.get(sym);
          const incomingSourceMs = Number.isFinite(Number(t.closeTime)) && Number(t.closeTime) > 0
            ? Number(t.closeTime)
            : null;
          // Out-of-order guard: do not let older REST payload overwrite newer WS quote
          if (incomingSourceMs !== null && Number.isFinite(existing?.sourceTimeMs) && incomingSourceMs < existing.sourceTimeMs) {
            nextAll.set(sym, existing);
            if (curated) nextCurated.set(curated.id, existing);
            continue;
          }

          const prem = premiumMap.get(sym);
          const markPrice = prem ? Number(prem.markPrice) : null;
          const indexPrice = prem ? Number(prem.indexPrice) : null;
          const fundingRate = prem && prem.lastFundingRate != null ? Number(prem.lastFundingRate) : null;
          const basisPercent =
            markPrice && indexPrice && indexPrice > 0
              ? Number((((markPrice - indexPrice) / indexPrice) * 100).toFixed(4))
              : null;
          const intervalHours = this.fundingIntervals.get(sym) || 8;
          const fundingRateAnnualized = annualizeFunding(fundingRate, intervalHours);

          const contractType = info?.contractType || "PERPETUAL";
          const group = curated?.group || info?.group || "crypto";
          const precision = info?.precision ?? curated?.precision ?? 2;
          const tickSize = info?.tickSize ?? Number(Math.pow(10, -precision).toFixed(Math.min(10, precision)));
          const effectiveSourceMs = incomingSourceMs;
          if (effectiveSourceMs) this.lastMarketSourceTime = Math.max(this.lastMarketSourceTime, effectiveSourceMs);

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
            tickSize,
            stepSize: info?.stepSize ?? null,
            source: contractType === "TRADIFI_PERPETUAL" ? "币安TradFi永续" : "币安永续",
            sourceKind: contractType === "TRADIFI_PERPETUAL" ? "binance-tradfi" : "binance-perp",
            sourceTimeMs: effectiveSourceMs,
            receivedAtMs: recvNow,
            quoteUpdatedAt: effectiveSourceMs ? new Date(effectiveSourceMs).toISOString() : recvIso,
            volumeUpdatedAt: effectiveSourceMs ? new Date(effectiveSourceMs).toISOString() : recvIso,
            updatedAt: effectiveSourceMs ? new Date(effectiveSourceMs).toISOString() : recvIso,
            stale: false
          };

          nextAll.set(sym, quote);
          if (curated) nextCurated.set(curated.id, quote);
        }

        for (const [id, q] of this.fxQuotes.entries()) {
          if (!nextCurated.has(id)) nextCurated.set(id, q);
        }

        if (nextAll.size > 0) {
          this.allBinanceQuotes = nextAll;
          this.quotesById = nextCurated;
          this.lastMarketUpdate = this.clock();
          this._snapshotCache.marketUpdateTs = -1;
          this.emit("update", this.getSnapshot(this.lastMarketUpdate));
        }
      }

      return this.getSnapshot(this.clock());
    });
  }

  resolveExact(query, now = this.clock()) {
    if (!query) return null;
    const raw = String(query).trim();
    if (!raw) return null;
    const lower = raw.toLowerCase();
    const upper = raw.toUpperCase();

    const curated = this.curatedById.get(lower) || this.curatedByAlias.get(lower);
    if (curated) {
      const live = this.quotesById.get(curated.id);
      if (live) return this._annotateQuoteFreshness(live, now);
      return {
        ...curated,
        supportedIntervals: curated.fxCode ? [...FX_SUPPORTED_INTERVALS] : [...BINANCE_SUPPORTED_INTERVALS],
        sourceKind: curated.fxCode ? "fx-fallback" : undefined,
        price: null,
        asOf: null,
        status: "offline",
        stale: true
      };
    }

    const candidates = [upper, `${upper}USDT`, `${upper}USDC`];
    for (const sym of candidates) {
      const q = this.allBinanceQuotes.get(sym);
      if (q) return this._annotateQuoteFreshness(q, now);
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
          tickSize: info.tickSize,
          stepSize: info.stepSize,
          price: null,
          asOf: null,
          status: "offline",
          stale: true
        };
      }
    }

    return null;
  }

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
    const now = this.clock();

    const add = (item) => {
      const key = item.futuresSymbol || item.id;
      if (seen.has(key)) return;
      seen.add(key);
      results.push(item);
    };

    for (const inst of CURATED_INSTRUMENTS) {
      const live = this.quotesById.get(inst.id);
      const hay = `${inst.id} ${inst.symbol} ${inst.futuresSymbol || ""} ${inst.label} ${inst.enLabel} ${(inst.keywords || []).join(" ")}`.toLowerCase();
      if (!q || hay.includes(q)) {
        add(live ? this._annotateQuoteFreshness(live, now) : { ...inst, price: null, changePercent: null, status: "offline", asOf: null });
      }
      if (results.length >= limit) return results;
    }

    const allSorted = Array.from(this.allBinanceQuotes.values()).sort(
      (a, b) => (b.quoteVolume || 0) - (a.quoteVolume || 0)
    );
    for (const item of allSorted) {
      const hay = `${item.symbol} ${item.futuresSymbol} ${item.group} ${item.underlyingType}`.toLowerCase();
      if (!q || hay.includes(q)) {
        add(this._annotateQuoteFreshness(item, now));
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

  async fetchKlinesWithMeta(symbolOrId, { interval = "1d", limit = 260, force = false, strictInterval = false } = {}) {
    const resolved = this.resolveExact(symbolOrId);
    const futuresSymbol = resolved?.futuresSymbol || (String(symbolOrId).toUpperCase().endsWith("USDT") ? String(symbolOrId).toUpperCase() : null);

    // Non-Binance FX fallback: daily reference rate ONLY (A4.1 / C2)
    if (!futuresSymbol && this.isFxFallbackInstrument(resolved)) {
      const requestedInterval = String(interval || "1d");
      if (strictInterval && requestedInterval !== "1d") {
        const err = new Error(`外汇兜底标的 ${resolved.symbol} 仅支持日频参考汇率 (1d)，不支持 ${requestedInterval} 周期`);
        err.status = 400;
        err.code = "UNSUPPORTED_INTERVAL";
        err.details = { supportedIntervals: [...FX_SUPPORTED_INTERVALS], requestedInterval, effectiveInterval: "1d" };
        throw err;
      }
      const bars = await this.fetchFxHistory(resolved.id, limit);
      const intervalAdjusted = requestedInterval !== "1d";
      const lastBar = bars[bars.length - 1] || null;
      return {
        bars,
        requestedInterval,
        effectiveInterval: "1d",
        supportedIntervals: [...FX_SUPPORTED_INTERVALS],
        intervalAdjusted,
        intervalNotice: intervalAdjusted
          ? `${resolved.label} (${resolved.symbol}) 使用免费外汇日频参考汇率，不支持 ${requestedInterval}，已返回日频 (1d) 参考序列`
          : `${resolved.label} (${resolved.symbol}) 为单值日频参考汇率，不含真实日内 OHLC 与成交量`,
        dataKind: "reference-rate",
        hasTrueOhlc: false,
        asOf: lastBar ? new Date(lastBar.time).toISOString() : null,
        status: bars.length > 0 ? (resolved.status || "live") : "offline"
      };
    }

    if (!futuresSymbol) {
      return {
        bars: [],
        requestedInterval: String(interval || "1d"),
        effectiveInterval: String(interval || "1d"),
        supportedIntervals: [],
        intervalAdjusted: false,
        intervalNotice: "未找到可用历史数据源",
        dataKind: "unknown",
        hasTrueOhlc: false,
        asOf: null,
        status: "offline"
      };
    }

    const requestedInterval = String(interval || "1d");
    const isSupported = BINANCE_SUPPORTED_INTERVALS.includes(requestedInterval);
    if (strictInterval && !isSupported) {
      const err = new Error(`不支持的 K 线周期：${requestedInterval}`);
      err.status = 400;
      err.code = "UNSUPPORTED_INTERVAL";
      err.details = { supportedIntervals: [...BINANCE_SUPPORTED_INTERVALS], requestedInterval };
      throw err;
    }

    const safeInterval = isSupported ? requestedInterval : "1d";
    const safeLimit = Math.min(Math.max(Number(limit) || 200, 10), 2000);
    const cacheKey = `${futuresSymbol}:${safeInterval}`;
    const ttl = KLINE_TTL_MS[safeInterval] || 120_000;
    const barMs = KLINE_INTERVAL_MS[safeInterval] || 24 * 60 * 60_000;
    const now = this.clock();
    const cached = this._lruGet(this.klineCache, cacheKey);
    const hasEnough = cached && (cached.requestedLimit >= safeLimit || cached.bars.length >= safeLimit);
    const currentBucketMs = Math.floor(now / barMs) * barMs;
    const lastCachedBarTime = cached?.bars?.length ? cached.bars[cached.bars.length - 1].time : 0;
    const crossedBoundary = lastCachedBarTime > 0 && lastCachedBarTime < currentBucketMs;
    const withinMinRefresh = cached && now - cached.ts < 2_000;

    let bars;
    if (cached && hasEnough && (withinMinRefresh || (!force && !crossedBoundary && now - cached.ts < ttl))) {
      bars = cached.bars.length > safeLimit ? cached.bars.slice(-safeLimit) : cached.bars;
    } else if (this.isBinanceBackedOff(now)) {
      bars = cached ? (cached.bars.length > safeLimit ? cached.bars.slice(-safeLimit) : cached.bars) : [];
    } else {
      const fetchLimit = cached ? Math.max(safeLimit, cached.requestedLimit || 0) : safeLimit;
      bars = await this.sf.run(`kline:${cacheKey}:${fetchLimit}`, async () => {
        try {
          const raw = await this.fetchKlineRows(futuresSymbol, safeInterval, fetchLimit);
          if (!Array.isArray(raw)) return [];
          const fetchNow = this.clock();
          const parsedBars = raw.map((row) => {
            const openTime = Number(row[0]);
            const closeTime = Number.isFinite(Number(row[6])) ? Number(row[6]) : openTime + barMs - 1;
            return {
              time: openTime,
              closeTime,
              date: new Date(openTime).toISOString().slice(0, safeInterval === "1d" || safeInterval === "1w" ? 10 : 16),
              open: Number(row[1]),
              high: Number(row[2]),
              low: Number(row[3]),
              close: Number(row[4]),
              volume: Number(row[5]),
              quoteVolume: Number(row[7]),
              isClosed: closeTime <= fetchNow
            };
          }).filter((b) => Number.isFinite(b.close) && b.close > 0);
          this._lruSet(this.klineCache, cacheKey, { ts: fetchNow, requestedLimit: fetchLimit, bars: parsedBars }, this.klineCacheMaxEntries);
          return parsedBars.length > safeLimit ? parsedBars.slice(-safeLimit) : parsedBars;
        } catch (err) {
          log.warn("Failed to fetch klines, returning cached data", { futuresSymbol, interval: safeInterval, err });
          if (!cached) return [];
          return cached.bars.length > safeLimit ? cached.bars.slice(-safeLimit) : cached.bars;
        }
      });
    }

    const lastBar = bars[bars.length - 1] || null;
    const liveBar = this.liveKlines.get(cacheKey) || null;
    return {
      bars,
      liveBar,
      requestedInterval,
      effectiveInterval: safeInterval,
      supportedIntervals: [...BINANCE_SUPPORTED_INTERVALS],
      intervalAdjusted: safeInterval !== requestedInterval,
      intervalNotice: safeInterval !== requestedInterval ? `请求周期 ${requestedInterval} 不受支持，已使用 ${safeInterval}` : null,
      dataKind: "ohlcv",
      hasTrueOhlc: true,
      asOf: lastBar ? new Date(lastBar.closeTime || lastBar.time).toISOString() : null,
      status: bars.length > 0 ? "live" : "offline"
    };
  }

  async fetchKlines(symbolOrId, opts = {}) {
    const res = await this.fetchKlinesWithMeta(symbolOrId, opts);
    return res.bars;
  }

  async fetchKlineRows(futuresSymbol, interval, limit) {
    const rows = [];
    let remaining = Math.min(Math.max(Number(limit) || 0, 0), 2000);
    let endTime = this.clock();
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
    const cacheKey = `fx:${id}:1d`;
    const cached = this._lruGet(this.klineCache, cacheKey);
    if (cached && cached.requestedLimit >= safeDays && this.clock() - cached.ts < 60 * 60_000) {
      return cached.bars.length > safeDays ? cached.bars.slice(-safeDays) : cached.bars;
    }
    const fetchDays = cached ? Math.max(safeDays, cached.requestedLimit || 0) : safeDays;
    const end = new Date(this.clock());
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
          bars.push({
            time: ts,
            closeTime: ts + 86_400_000 - 1,
            date,
            open: val,
            high: val,
            low: val,
            close: val,
            volume: null,
            quoteVolume: null,
            isReferenceRate: true,
            hasOhlc: false,
            isClosed: true
          });
        }
      }
      this._lruSet(this.klineCache, cacheKey, { ts: this.clock(), requestedLimit: fetchDays, bars }, this.klineCacheMaxEntries);
      return bars.length > safeDays ? bars.slice(-safeDays) : bars;
    } catch (err) {
      log.warn("Failed to fetch FX history, returning cached data", { id, err });
      if (!cached) return [];
      return cached.bars.length > safeDays ? cached.bars.slice(-safeDays) : cached.bars;
    }
  }

  /**
   * Resolve calendar-day 00:00 boundary open prices in `dayTimeZone` for A2 portfolio day PnL.
   * Never uses rolling 24h changePercent; omits symbols without verified boundary prices.
   */
  async resolveDayOpenPrices(symbolOrIds, { dayTimeZone = null, now = this.clock() } = {}) {
    const tz = resolveTimeZone(dayTimeZone);
    const todayDate = getCalendarDateInTimeZone(now, tz);
    const dayStartMs = getDayStartEpochMs(todayDate, tz);
    const result = new Map();
    if (!Number.isFinite(dayStartMs)) return result;

    const unique = Array.from(new Set((symbolOrIds || []).filter(Boolean)));
    await Promise.all(
      unique.map(async (rawKey) => {
        const resolved = this.resolveExact(rawKey, now);
        if (!resolved) return;
        const cacheKey = `${resolved.id}:${tz}:${todayDate}`;
        const cached = this.dayOpenCache.get(cacheKey);
        if (cached && this.clock() - cached.ts < 30 * 60_000) {
          if (cached.price != null) {
            result.set(resolved.id, cached.price);
            result.set(resolved.symbol, cached.price);
            if (resolved.futuresSymbol) result.set(resolved.futuresSymbol, cached.price);
          }
          return;
        }

        let openPrice = null;
        try {
          if (this.isFxFallbackInstrument(resolved)) {
            await this.ensureFxPrevPrices();
            const prev = this.fxPrevPrices.get(resolved.id);
            if (Number.isFinite(prev) && prev > 0) openPrice = prev;
          } else if (resolved.futuresSymbol) {
            // 1h bars cover up to 48 hours so any timezone midnight boundary matches an exact hourly open!
            const bars = await this.fetchKlines(resolved.futuresSymbol, { interval: "1h", limit: 48 });
            const exactBar = bars.find((b) => b.time === dayStartMs);
            if (exactBar && Number.isFinite(exactBar.open) && exactBar.open > 0) {
              openPrice = exactBar.open;
            } else {
              // Fallback to the latest bar strictly before dayStartMs (its close is the day-open boundary price)
              const prior = bars.filter((b) => b.time < dayStartMs);
              if (prior.length > 0) {
                const lastPrior = prior[prior.length - 1];
                if (dayStartMs - lastPrior.time <= 24 * 60 * 60_000 && Number.isFinite(lastPrior.close) && lastPrior.close > 0) {
                  openPrice = lastPrior.close;
                }
              }
            }
          }
        } catch (err) {
          log.debug("Failed to resolve day-open price", { symbol: rawKey, tz, err });
        }

        this.dayOpenCache.set(cacheKey, { price: openPrice, ts: this.clock() });
        if (openPrice !== null) {
          result.set(resolved.id, openPrice);
          result.set(resolved.symbol, openPrice);
          if (resolved.futuresSymbol) result.set(resolved.futuresSymbol, openPrice);
        }
      })
    );

    return result;
  }

  async fetchOpenInterest(futuresSymbol) {
    if (!futuresSymbol) return null;
    const sym = futuresSymbol.toUpperCase();
    const cached = this.oiCache.get(sym);
    if (cached && this.clock() - cached.ts < 60_000) return cached;
    if (this.isBinanceBackedOff()) return cached || null;
    try {
      const data = await this._fapiJson(`/fapi/v1/openInterest?symbol=${encodeURIComponent(sym)}`, { timeoutMs: 6_000 });
      const oi = Number(data?.openInterest);
      const quote = this.allBinanceQuotes.get(sym);
      const out = {
        ts: this.clock(),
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

  async fetchMicrostructure(symbolOrId) {
    const now = this.clock();
    const resolved = this.resolveExact(symbolOrId, now);
    const futuresSymbol = resolved?.futuresSymbol || (String(symbolOrId).toUpperCase().endsWith("USDT") ? String(symbolOrId).toUpperCase() : null);
    if (!futuresSymbol || this.isFxFallbackInstrument(resolved)) {
      return {
        symbol: resolved?.symbol || symbolOrId,
        futuresSymbol: null,
        supported: false,
        asOf: resolved?.asOf || null,
        status: resolved?.status || "offline",
        quote: resolved || null
      };
    }

    const sym = futuresSymbol.toUpperCase();
    // Prefer active synced WS depth book when available!
    const activeSub = this.depthSubs.get(sym);
    const cachedMicro = this._lruGet(this.microCache, sym);
    if (cachedMicro && now - cachedMicro.ts < 1_500) {
      const fresh = classifyFreshness({
        sourceTimeMs: cachedMicro.sourceTimeMs,
        receivedAtMs: cachedMicro.ts,
        kind: "microstructure",
        now,
        hasData: Boolean(cachedMicro.data.orderBook)
      });
      return { ...cachedMicro.data, asOf: fresh.asOf, receivedAt: fresh.receivedAt, status: fresh.status, ageMs: fresh.ageMs };
    }
    if (this.isBinanceBackedOff(now)) {
      if (cachedMicro) {
        const fresh = classifyFreshness({
          sourceTimeMs: cachedMicro.sourceTimeMs,
          receivedAtMs: cachedMicro.ts,
          kind: "microstructure",
          now,
          hasData: Boolean(cachedMicro.data.orderBook)
        });
        return { ...cachedMicro.data, backedOff: true, asOf: fresh.asOf, receivedAt: fresh.receivedAt, status: fresh.status, ageMs: fresh.ageMs };
      }
      const quote = this.resolveExact(sym, now);
      return {
        symbol: quote?.symbol || sym,
        futuresSymbol: sym,
        supported: true,
        backedOff: true,
        asOf: null,
        receivedAt: new Date(now).toISOString(),
        status: "offline",
        updatedAt: new Date(now).toISOString(),
        quote,
        openInterest: this.oiCache.get(sym) || null,
        orderBook: null,
        trades: [],
        sentiment: this.sentimentCache.get(sym)?.data || null
      };
    }

    return this.sf.run(`micro:${sym}`, async () => {
      const runNow = this.clock();
      const freshCached = this._lruGet(this.microCache, sym);
      if (freshCached && runNow - freshCached.ts < 1_500) {
        return freshCached.data;
      }

      const needSentiment = !this.sentimentCache.has(sym) || runNow - this.sentimentCache.get(sym).ts > 60_000;
      const useWsDepth = Boolean(activeSub?.snapshotSynced && activeSub.bidsMap.size > 0 && activeSub.asksMap.size > 0);

      const [depthRes, tradesRes, oiRes, sentimentRes] = await Promise.allSettled([
        useWsDepth
          ? Promise.resolve({ wsBook: this._buildOrderBookFromMaps(activeSub.bidsMap, activeSub.asksMap, activeSub.lastUpdateId), E: activeSub.lastEventTimeMs })
          : this._fapiJson(`/fapi/v1/depth?symbol=${encodeURIComponent(sym)}&limit=20`, { timeoutMs: 5_000 }),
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

      let orderBook = null;
      let sourceTimeMs = null;
      if (depthRes.status === "fulfilled" && depthRes.value) {
        if (depthRes.value.wsBook) {
          orderBook = depthRes.value.wsBook;
          if (Number.isFinite(depthRes.value.E)) sourceTimeMs = depthRes.value.E;
        } else {
          const rawBids = (depthRes.value.bids || []).slice(0, 12).map(([p, q]) => ({ price: Number(p), qty: Number(q) }));
          const rawAsks = (depthRes.value.asks || []).slice(0, 12).map(([p, q]) => ({ price: Number(p), qty: Number(q) }));
          orderBook = this._formatOrderBook(rawBids, rawAsks, depthRes.value.lastUpdateId ?? null);
          const evTs = Number(depthRes.value.E || depthRes.value.T);
          if (Number.isFinite(evTs) && evTs > 0) sourceTimeMs = evTs;
        }
      }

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
        if (trades.length > 0 && Number.isFinite(trades[0].time)) {
          sourceTimeMs = Math.max(sourceTimeMs || 0, trades[0].time);
        }
      }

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
      const quote = this.resolveExact(sym, runNow);
      const endNow = this.clock();
      const fresh = classifyFreshness({
        sourceTimeMs,
        receivedAtMs: endNow,
        kind: "microstructure",
        now: endNow,
        hasData: Boolean(orderBook || trades.length > 0)
      });

      const payload = {
        symbol: quote?.symbol || sym,
        futuresSymbol: sym,
        supported: true,
        transport: useWsDepth ? "ws" : "rest",
        asOf: fresh.asOf,
        asOfKnown: fresh.asOfKnown,
        receivedAt: fresh.receivedAt,
        ageMs: fresh.ageMs,
        status: fresh.status,
        updatedAt: fresh.asOf || fresh.receivedAt,
        quote,
        openInterest: oi,
        orderBook,
        trades,
        sentiment
      };
      this._lruSet(this.microCache, sym, { ts: endNow, sourceTimeMs, data: payload }, 60);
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

  getSnapshot(nowOrOpts = {}) {
    const opts = typeof nowOrOpts === "number" ? { now: nowOrOpts } : (nowOrOpts || {});
    const now = Number.isFinite(opts.now) ? opts.now : this.clock();
    const forceMovers = Boolean(opts.forceMovers);

    const quotes = CURATED_INSTRUMENTS
      .map((inst) => this.quotesById.get(inst.id))
      .filter(Boolean)
      .map((q) => this._annotateQuoteFreshness(q, now));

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

    const fresh = classifyFreshness({
      sourceTimeMs: this.lastMarketSourceTime || null,
      receivedAtMs: this.lastMarketUpdate || null,
      kind: "quote",
      now,
      hasData: quotes.length > 0 || this.allBinanceQuotes.size > 0
    });

    return {
      updatedAt: fresh.asOf || fresh.receivedAt,
      asOf: fresh.asOf,
      asOfKnown: fresh.asOfKnown,
      receivedAt: fresh.receivedAt,
      ageMs: fresh.ageMs,
      status: fresh.status,
      stale: fresh.stale,
      upstreamConnected: this.wsConnected || (!fresh.stale && this.allBinanceQuotes.size > 0),
      freshnessThresholds: FRESHNESS_THRESHOLDS_MS,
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
  }
}
