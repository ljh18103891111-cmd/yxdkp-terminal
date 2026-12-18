/**
 * Thin REST + SSE API client for Yxdkp terminal.
 * Preserves C1–C5 compatibility with both v1.0.3 and upgraded Agent A services.
 */

export async function apiGet(path, opts = {}) {
  const res = await fetch(path, { cache: "no-store", signal: opts.signal });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

// A live ticker can be available even when the history provider is offline.
// Retry transient failures only. Switching pane, instrument or interval cancels both fetch and wait.
export async function loadChartHistory(path, signal, onRetry, delays = [3000, 10000]) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      const data = await apiGet(path, { signal });
      if (data.bars?.length || data.status !== "offline" || attempt >= delays.length) return data;
    } catch (err) {
      if (signal.aborted || err.name === "AbortError" || (err.status && err.status < 500) || attempt >= delays.length) throw err;
    }
    signal.throwIfAborted();
    onRetry?.();
    await new Promise((resolve, reject) => {
      const cancel = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", cancel);
        resolve();
      }, delays[attempt]);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }
}

export async function apiSend(path, method, body, opts = {}) {
  const res = await fetch(path, {
    method,
    signal: opts.signal,
    headers: { "Content-Type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

/**
 * Pure helper to merge an incremental `event: quotes` SSE delta into the
 * current markets snapshot by quote id without losing static instrument fields
 * or overwriting upstream freshness status (`asOf`, `status`, `stale`).
 */
export function mergeMarketQuotesDelta(currentMarkets, delta) {
  if (!currentMarkets || !Array.isArray(currentMarkets.quotes) || !delta || !Array.isArray(delta.items)) {
    return currentMarkets;
  }
  const patchById = new Map();
  for (const item of delta.items) {
    if (item && item.id) patchById.set(item.id, item);
  }
  if (patchById.size === 0) return currentMarkets;

  const nextQuotes = currentMarkets.quotes.map((q) => {
    const patch = patchById.get(q.id);
    if (!patch) return q;
    const nextAsOf = patch.asOf ?? delta.asOf ?? patch.updatedAt ?? delta.updatedAt ?? q.asOf ?? q.updatedAt;
    const nextStatus = patch.status ?? delta.status ?? q.status;
    const nextStale = patch.stale !== undefined
      ? Boolean(patch.stale)
      : (nextStatus === "cached" || nextStatus === "offline");
    return {
      ...q,
      ...patch,
      asOf: nextAsOf,
      status: nextStatus,
      updatedAt: patch.updatedAt || delta.updatedAt || q.updatedAt,
      stale: nextStale
    };
  });

  return {
    ...currentMarkets,
    updatedAt: delta.updatedAt || currentMarkets.updatedAt,
    asOf: delta.asOf ?? delta.updatedAt ?? currentMarkets.asOf,
    status: delta.status ?? currentMarkets.status,
    quotes: nextQuotes
  };
}

export function mergeMarketMovers(currentMarkets, movers) {
  if (!currentMarkets || !movers) return currentMarkets;
  return {
    ...currentMarkets,
    updatedAt: movers.updatedAt || currentMarkets.updatedAt,
    asOf: movers.asOf ?? currentMarkets.asOf,
    universe: movers.universe || currentMarkets.universe,
    fundingExtremes: movers.fundingExtremes || currentMarkets.fundingExtremes,
    topMovers: movers.topMovers || currentMarkets.topMovers
  };
}

/**
 * Normalizes a desired subscription list into deduplicated kline keys (`SYMBOL:interval`)
 * and depth symbols (`SYMBOL`), skipping empty or invalid specs.
 */
export function normalizeSubscriptionSpec({ klines = [], depths = [] } = {}) {
  const klineMap = new Map();
  for (const item of Array.isArray(klines) ? klines : []) {
    if (!item) continue;
    const rawSym = typeof item === "string" ? item.split(":")[0] : (item.futuresSymbol || item.symbol || item.id);
    const rawIv = typeof item === "string" ? (item.split(":")[1] || "1m") : (item.interval || "1m");
    const sym = String(rawSym || "").trim().toUpperCase();
    const iv = String(rawIv || "").trim().toLowerCase();
    if (!sym || !iv) continue;
    const key = `${sym}:${iv}`;
    if (!klineMap.has(key)) klineMap.set(key, { symbol: sym, interval: iv, key });
  }
  const depthSet = new Set();
  for (const raw of Array.isArray(depths) ? depths : []) {
    const sym = String(typeof raw === "string" ? raw : (raw?.futuresSymbol || raw?.symbol || raw?.id || "")).trim().toUpperCase();
    if (sym) depthSet.add(sym);
  }
  const sortedKlines = Array.from(klineMap.values()).sort((a, b) => a.key.localeCompare(b.key));
  const sortedDepths = Array.from(depthSet).sort();
  return {
    klines: sortedKlines,
    klineKeys: sortedKlines.map((k) => k.key),
    depths: sortedDepths,
    signature: `${sortedKlines.map((k) => k.key).join(",")}|${sortedDepths.join(",")}`
  };
}

/**
 * Builds the `/api/markets/stream` URL with optional `clientId`, initial `kline`, and `depth` query parameters.
 */
export function buildMarketStreamUrl(basePath = "/api/markets/stream", { clientId = "", klines = [], depths = [] } = {}) {
  const norm = normalizeSubscriptionSpec({ klines, depths });
  const params = new URLSearchParams();
  if (clientId) params.set("clientId", clientId);
  if (norm.klineKeys.length > 0) params.set("kline", norm.klineKeys.join(","));
  if (norm.depths.length > 0) params.set("depth", norm.depths.join(","));
  const qs = params.toString();
  return qs ? `${basePath}?${qs}` : basePath;
}

/**
 * Matches an incoming `event: kline` payload against a chart target.
 * Supports either `doesKlineMatchTarget(kline, { symbol, quote, interval })`
 * OR `doesKlineMatchTarget(kline, quoteOrSymbol, interval)`.
 */
export function doesKlineMatchTarget(kline, targetOrQuote = {}, intervalArg = "") {
  if (!kline || typeof kline !== "object") return false;
  let symbol = "";
  let quote = null;
  let interval = intervalArg || "";
  if (typeof targetOrQuote === "string") {
    symbol = targetOrQuote;
  } else if (targetOrQuote && typeof targetOrQuote === "object") {
    if ("quote" in targetOrQuote || "interval" in targetOrQuote) {
      symbol = targetOrQuote.symbol || "";
      quote = targetOrQuote.quote || null;
      interval = targetOrQuote.interval || intervalArg || "";
    } else {
      quote = targetOrQuote;
      symbol = targetOrQuote.futuresSymbol || targetOrQuote.symbol || targetOrQuote.id || "";
    }
  }
  const targetIv = String(interval || "").trim().toLowerCase();
  const klineIv = String(kline.interval || "").trim().toLowerCase();
  if (targetIv && klineIv && klineIv !== targetIv) return false;

  const kFut = String(kline.futuresSymbol || "").trim().toUpperCase();
  const kSym = String(kline.symbol || "").trim().toUpperCase();
  const kId = String(kline.instrumentId || kline.id || "").trim().toLowerCase();

  const qFut = String(quote?.futuresSymbol || "").trim().toUpperCase();
  const qSym = String(quote?.symbol || "").trim().toUpperCase();
  const qId = String(quote?.id || "").trim().toLowerCase();
  const rawUpper = String(symbol || "").trim().toUpperCase();
  const rawLower = String(symbol || "").trim().toLowerCase();

  // Prefer contract identity over a shared display ticker (e.g. BTCUSDC vs BTCUSDT).
  if (kFut && qFut) return kFut === qFut;
  if (kId && qId) return kId === qId;
  if (kFut && kFut === rawUpper) return true;
  if (kId && (kId === qId || kId === rawLower)) return true;
  if (kSym && (kSym === qFut || kSym === qSym || kSym === rawUpper)) return true;
  return false;
}

export function connectMarketStream({
  onHello,
  onMarket,
  onQuotes,
  onMovers,
  onAlert,
  onKline,
  onDepth,
  onStatusEvent,
  onStatus,
  onReconnect,
  getInitialSubscriptions,
  EventSourceImpl = typeof EventSource !== "undefined" ? EventSource : null,
  sendSubscription = (body) => apiSend("/api/markets/subscriptions", "POST", body)
}) {
  let es = null;
  let retryTimer = null;
  let closed = false;
  let hadConnectedBefore = false;
  let wasDisconnected = false;
  let clientId = "";
  let desiredSpec = normalizeSubscriptionSpec(getInitialSubscriptions?.() || {});
  let confirmedSignature = "";
  let syncSeq = 0;
  let syncInFlight = false;
  let syncPending = false;

  async function flushSubscriptionSync(force = false) {
    if (closed || !clientId) return null;
    if (!force && desiredSpec.signature === confirmedSignature) {
      return { ok: true, skipped: true };
    }
    if (syncInFlight) {
      syncPending = true;
      return null;
    }
    syncInFlight = true;
    const seq = ++syncSeq;
    const target = desiredSpec;
    try {
      const res = await sendSubscription({
        clientId,
        action: "sync",
        klines: target.klines.map((k) => ({ symbol: k.symbol, interval: k.interval })),
        depths: target.depths
      });
      if (seq === syncSeq && res?.ok !== false) {
        confirmedSignature = target.signature;
      }
      return res;
    } catch {
      return null;
    } finally {
      syncInFlight = false;
      if (syncPending && !closed) {
        syncPending = false;
        flushSubscriptionSync(false);
      }
    }
  }

  const open = () => {
    if (closed || !EventSourceImpl) return;
    try {
      if (typeof getInitialSubscriptions === "function") {
        desiredSpec = normalizeSubscriptionSpec(getInitialSubscriptions() || {});
      }
      clientId = "";
      confirmedSignature = "";
      const url = buildMarketStreamUrl("/api/markets/stream", {
        klines: desiredSpec.klines,
        depths: desiredSpec.depths
      });
      es = new EventSourceImpl(url);
      es.onopen = () => {
        onStatus?.(true);
        if (hadConnectedBefore && wasDisconnected) {
          wasDisconnected = false;
          onReconnect?.();
        }
        hadConnectedBefore = true;
      };
      es.addEventListener("hello", (ev) => {
        try {
          const hello = JSON.parse(ev.data);
          clientId = String(hello?.clientId || "").trim();
          const serverInitial = normalizeSubscriptionSpec({
            klines: hello?.klineKeys || [],
            depths: hello?.depthKeys || []
          });
          confirmedSignature = serverInitial.signature;
          onHello?.(hello);
          if (desiredSpec.signature !== confirmedSignature) {
            flushSubscriptionSync(true);
          }
        } catch {}
      });
      es.addEventListener("market", (ev) => {
        try {
          onMarket?.(JSON.parse(ev.data));
          onStatus?.(true);
        } catch {}
      });
      es.addEventListener("quotes", (ev) => {
        try {
          onQuotes?.(JSON.parse(ev.data));
          onStatus?.(true);
        } catch {}
      });
      es.addEventListener("movers", (ev) => {
        try {
          onMovers?.(JSON.parse(ev.data));
          onStatus?.(true);
        } catch {}
      });
      es.addEventListener("kline", (ev) => {
        try {
          onKline?.(JSON.parse(ev.data));
        } catch {}
      });
      es.addEventListener("depth", (ev) => {
        try {
          onDepth?.(JSON.parse(ev.data));
        } catch {}
      });
      es.addEventListener("status", (ev) => {
        try {
          onStatusEvent?.(JSON.parse(ev.data));
        } catch {}
      });
      es.addEventListener("alert", (ev) => {
        try {
          onAlert?.(JSON.parse(ev.data));
        } catch {}
      });
      es.onerror = () => {
        wasDisconnected = true;
        clientId = "";
        confirmedSignature = "";
        onStatus?.(false);
        es?.close();
        if (!closed && !retryTimer) {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            open();
          }, 4000);
        }
      };
    } catch {
      wasDisconnected = true;
      onStatus?.(false);
    }
  };

  const close = () => {
    closed = true;
    clearTimeout(retryTimer);
    retryTimer = null;
    clientId = "";
    confirmedSignature = "";
    es?.close();
    es = null;
  };

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("beforeunload", close, { once: true });
    window.addEventListener("pagehide", close, { once: true });
  }

  open();

  const handle = () => close();
  handle.close = close;
  handle.getClientId = () => clientId;
  handle.getDesiredSubscriptions = () => ({
    klines: desiredSpec.klineKeys.slice(),
    depths: desiredSpec.depths.slice()
  });
  handle.syncSubscriptions = (nextSpec, { force = false } = {}) => {
    desiredSpec = normalizeSubscriptionSpec(nextSpec || {});
    return flushSubscriptionSync(force);
  };
  return handle;
}
