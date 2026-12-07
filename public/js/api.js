/**
 * Thin REST + SSE API client for Yxdkp terminal.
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
 * current markets snapshot by quote id without losing static instrument fields.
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
    return {
      ...q,
      ...patch,
      updatedAt: delta.updatedAt || q.updatedAt,
      stale: false
    };
  });
  return {
    ...currentMarkets,
    updatedAt: delta.updatedAt || currentMarkets.updatedAt,
    quotes: nextQuotes
  };
}

export function mergeMarketMovers(currentMarkets, movers) {
  if (!currentMarkets || !movers) return currentMarkets;
  return {
    ...currentMarkets,
    updatedAt: movers.updatedAt || currentMarkets.updatedAt,
    universe: movers.universe || currentMarkets.universe,
    fundingExtremes: movers.fundingExtremes || currentMarkets.fundingExtremes,
    topMovers: movers.topMovers || currentMarkets.topMovers
  };
}

export function connectMarketStream({ onMarket, onQuotes, onMovers, onAlert, onStatus }) {
  let es = null;
  let retryTimer = null;
  let closed = false;

  const open = () => {
    if (closed) return;
    try {
      es = new EventSource("/api/markets/stream");
      es.onopen = () => onStatus?.(true);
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
      es.addEventListener("alert", (ev) => {
        try {
          onAlert?.(JSON.parse(ev.data));
        } catch {}
      });
      es.onerror = () => {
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
      onStatus?.(false);
    }
  };

  open();
  return () => {
    closed = true;
    clearTimeout(retryTimer);
    es?.close();
  };
}
