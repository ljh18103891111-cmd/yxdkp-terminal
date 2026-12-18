/**
 * Modular HTTP API Router & SSE Stream Handler for Yxdkp terminal.
 * Implements C1–C5 contracts while maintaining full v1.0.3 backward compatibility.
 */

import crypto from "node:crypto";
import { computeBarStats, detectDivergence, parseAlertExpression, backtestAlert, getLinkedInstruments, compareScanRuns } from "../analytics/engine.mjs";
import { GROUP_META, MACRO_SCENARIOS } from "../config/instruments.mjs";
import { SECURITY_HEADERS, readJsonBody, sendJson } from "../utils/http.mjs";
import { createLogger, getRecentFaultLogs } from "../utils/logger.mjs";

const log = createLogger("api");
const VALID_ALERT_OPS = new Set([">", ">=", "<", "<=", "+%", "-%"]);
const MAX_SSE_CLIENTS = 8;
const SSE_MOVERS_INTERVAL_MS = 10_000;
const SSE_FULL_SYNC_INTERVAL_MS = 30_000;
const SSE_DELTA_FIELDS = [
  "price",
  "changePercent",
  "high",
  "low",
  "volume",
  "quoteVolume",
  "fundingRate",
  "markPrice",
  "basisPercent",
  "fundingRateAnnualized",
  "nextFundingTime",
  "asOf",
  "status",
  "quoteUpdatedAt",
  "volumeUpdatedAt"
];

function extractTrackedFields(q) {
  const out = {};
  for (const k of SSE_DELTA_FIELDS) out[k] = q[k] ?? null;
  return out;
}

export function createApiRouter({
  market,
  news,
  analytics,
  store,
  health,
  alertEngine = null,
  signalJournal = null,
  startedAt,
  version = "0.0.0",
  maxSseClients = MAX_SSE_CLIENTS,
  sseMoversIntervalMs = SSE_MOVERS_INTERVAL_MS,
  sseFullSyncIntervalMs = SSE_FULL_SYNC_INTERVAL_MS
}) {
  const sseClients = new Map(); // res -> { clientId, lastFullAt, lastMoversAt, lastSentById, klineKeys: Set, depthKeys: Set }

  function seedClientBaseline(client, quotes, now) {
    client.lastFullAt = now;
    client.lastMoversAt = now;
    client.lastSentById = new Map();
    for (const q of quotes) {
      client.lastSentById.set(q.id, extractTrackedFields(q));
    }
  }

  function writeSse(res, eventName, data) {
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function cleanupSseClient(res) {
    const client = sseClients.get(res);
    if (!client) return;
    sseClients.delete(res);
    market.unsubscribeClient?.(client.clientId);
  }

  function withWatchedQuotes(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.quotes)) return snapshot;
    const quotes = snapshot.quotes;
    const seen = new Set(quotes.map((q) => q.id));
    const heldSymbols = store.getHeldSymbols?.() || [];
    const wanted = [
      ...store.getPins(),
      ...store.getAlerts().map((a) => a.instrumentId || a.symbol),
      ...heldSymbols
    ];
    const extra = [];
    for (const id of wanted) {
      if (!id) continue;
      const q = market.resolveInstrument(id);
      if (!q || q.price == null) continue;
      if (seen.has(q.id)) continue;
      seen.add(q.id);
      extra.push(q);
    }
    return extra.length ? { ...snapshot, quotes: [...quotes, ...extra] } : snapshot;
  }

  // Broadcast incremental market updates to all connected SSE clients
  const onMarketUpdate = (snapshot) => {
    if (sseClients.size === 0) return;
    const now = Date.now();
    const view = withWatchedQuotes(snapshot);
    const fullPayload = {
      updatedAt: snapshot.updatedAt,
      asOf: snapshot.asOf,
      receivedAt: snapshot.receivedAt,
      status: snapshot.status,
      upstreamConnected: snapshot.upstreamConnected,
      universe: snapshot.universe,
      quotes: view.quotes,
      fundingExtremes: snapshot.fundingExtremes,
      topMovers: snapshot.topMovers
    };
    const moversPayload = {
      updatedAt: snapshot.updatedAt,
      asOf: snapshot.asOf,
      status: snapshot.status,
      universe: snapshot.universe,
      fundingExtremes: snapshot.fundingExtremes,
      topMovers: snapshot.topMovers
    };

    for (const [res, client] of sseClients.entries()) {
      try {
        const hasNewSymbol = view.quotes.some((q) => !client.lastSentById.has(q.id));
        const needFull =
          client.lastSentById.size === 0 ||
          hasNewSymbol ||
          now - client.lastFullAt >= sseFullSyncIntervalMs;

        if (needFull) {
          writeSse(res, "market", fullPayload);
          seedClientBaseline(client, view.quotes, now);
          continue;
        }

        const deltaItems = [];
        for (const q of view.quotes) {
          const prev = client.lastSentById.get(q.id);
          let changed = false;
          const patch = { id: q.id };
          for (const field of SSE_DELTA_FIELDS) {
            const val = q[field] ?? null;
            if (!prev || prev[field] !== val) {
              patch[field] = val;
              changed = true;
            }
          }
          if (changed) {
            deltaItems.push(patch);
            client.lastSentById.set(q.id, extractTrackedFields(q));
          }
        }
        if (deltaItems.length > 0) {
          writeSse(res, "quotes", {
            updatedAt: snapshot.updatedAt,
            asOf: snapshot.asOf,
            status: snapshot.status,
            items: deltaItems
          });
        }

        if (now - client.lastMoversAt >= sseMoversIntervalMs) {
          writeSse(res, "movers", moversPayload);
          client.lastMoversAt = now;
        }
      } catch (err) {
        log.debug("SSE broadcast write failed, removing client", { err });
        cleanupSseClient(res);
      }
    }
  };
  market.on("update", onMarketUpdate);

  // Broadcast live kline updates only to subscribed SSE clients
  const onKlineUpdate = (bar) => {
    if (sseClients.size === 0 || !bar) return;
    const key = `${bar.futuresSymbol}:${bar.interval}`;
    for (const [res, client] of sseClients.entries()) {
      if (!client.klineKeys.has(key)) continue;
      try {
        writeSse(res, "kline", bar);
      } catch (err) {
        log.debug("SSE kline push failed, removing client", { err });
        cleanupSseClient(res);
      }
    }
  };
  market.on("kline", onKlineUpdate);

  // Broadcast live L2 order-book depth updates only to subscribed SSE clients
  const onDepthUpdate = (depthEvent) => {
    if (sseClients.size === 0 || !depthEvent) return;
    for (const [res, client] of sseClients.entries()) {
      if (!client.depthKeys.has(depthEvent.symbol)) continue;
      try {
        writeSse(res, "depth", depthEvent);
      } catch (err) {
        log.debug("SSE depth push failed, removing client", { err });
        cleanupSseClient(res);
      }
    }
  };
  market.on("depth", onDepthUpdate);

  // Broadcast server-evaluated crossing alerts to all connected SSE clients
  const onAlertTriggered = (payload) => {
    if (sseClients.size === 0) return;
    for (const res of sseClients.keys()) {
      try {
        writeSse(res, "alert", {
          ...payload,
          alerts: alertEngine ? alertEngine.getEnrichedAlerts() : store.getAlerts()
        });
      } catch (err) {
        log.debug("SSE alert push failed, removing client", { err });
        cleanupSseClient(res);
      }
    }
  };
  alertEngine?.on("alert", onAlertTriggered);

  // Periodic SSE keepalive + freshness status update (surfaces delayed/cached transitions when upstream pauses!)
  const heartbeat = setInterval(() => {
    if (sseClients.size === 0) return;
    const snap = market.getSnapshot();
    const statusPayload = {
      localConnected: true,
      upstreamConnected: snap.upstreamConnected,
      asOf: snap.asOf,
      receivedAt: snap.receivedAt,
      ageMs: snap.ageMs,
      status: snap.status
    };
    for (const res of sseClients.keys()) {
      try {
        res.write(`: ping ${Date.now()}\n\n`);
        writeSse(res, "status", statusPayload);
      } catch (err) {
        log.debug("SSE heartbeat failed, removing client", { err });
        cleanupSseClient(res);
      }
    }
  }, 20_000);
  heartbeat.unref?.();

  function unknownInstrumentResponse(res, query) {
    const suggestions = market.suggestInstruments?.(query, 5) || [];
    const hint = suggestions.length
      ? `；你是指：${suggestions.map((s) => `${s.symbol}(${s.label})`).join("、")}`
      : "";
    return sendJson(res, 400, {
      error: `未找到精确匹配标的：${query}${hint}`,
      code: "UNKNOWN_INSTRUMENT",
      symbol: query,
      suggestions
    });
  }

  async function resolvePortfolioSnapshot(pfId, tz) {
    const portfolios = store.getPortfolios();
    const targetPf = pfId ? portfolios.find((p) => p.id === pfId) : portfolios[0];
    if (!targetPf) return null;

    // Only resolve day-open prices for symbols held in this specific portfolio
    const symbols = Array.from(
      new Set((targetPf.transactions || []).map((t) => t.instrumentId || t.futuresSymbol || t.symbol).filter(Boolean))
    );
    const dayOpenPrices = symbols.length > 0 && market.resolveDayOpenPrices
      ? await market.resolveDayOpenPrices(symbols, { dayTimeZone: tz })
      : null;

    return store.computePortfolioSnapshot(targetPf.id, market, { dayTimeZone: tz, dayOpenPrices });
  }

  async function buildDailyPriceMapForPortfolios(portfolioIds, days = 180) {
    const portfolios = store.getPortfolios();
    const wantedPortfolios = portfolios.filter((p) => portfolioIds.includes(p.id));
    const symbols = new Set();
    let earliestDate = null;
    for (const pf of wantedPortfolios) {
      for (const tx of pf.transactions || []) {
        const key = tx.instrumentId || tx.futuresSymbol || tx.symbol;
        if (key) symbols.add(key);
        if (tx.date && (!earliestDate || tx.date < earliestDate)) earliestDate = tx.date;
      }
    }
    let effectiveDays = Number(days) || 180;
    if (earliestDate) {
      const spanDays = Math.ceil((Date.now() - Date.parse(`${earliestDate}T00:00:00Z`)) / 86_400_000) + 5;
      if (Number.isFinite(spanDays) && spanDays > effectiveDays) {
        effectiveDays = spanDays;
      }
    }
    const fetchLimit = Math.min(Math.max(effectiveDays, 30), 730);
    const priceMap = new Map();
    await Promise.all(
      Array.from(symbols).map(async (sym) => {
        const resolved = market.resolveInstrument(sym);
        if (!resolved) return;
        const bars = await market.fetchKlines(resolved.futuresSymbol || resolved.id, { interval: "1d", limit: fetchLimit });
        const byDate = new Map();
        for (const b of bars || []) {
          if (b.date && Number.isFinite(b.close) && b.close > 0) byDate.set(b.date, b.close);
        }
        priceMap.set(resolved.id, byDate);
        priceMap.set(resolved.symbol, byDate);
        if (resolved.futuresSymbol) priceMap.set(resolved.futuresSymbol, byDate);
        priceMap.set(sym, byDate);
      })
    );
    return priceMap;
  }

  return {
    close() {
      clearInterval(heartbeat);
      market.off("update", onMarketUpdate);
      market.off("kline", onKlineUpdate);
      market.off("depth", onDepthUpdate);
      alertEngine?.off("alert", onAlertTriggered);
      for (const res of Array.from(sseClients.keys())) {
        cleanupSseClient(res);
        try { res.end(); } catch {}
      }
      sseClients.clear();
    },

    async handle(req, res, url) {
      const { pathname, searchParams } = url;
      const method = req.method || "GET";

      try {
        // ── Health, Sources, Fault Logs & Storage Recovery ──
        if (pathname === "/api/health" && method === "GET") {
          const sources = health.list();
          const online = sources.filter((s) => s.ok && s.fresh).length;
          const snap = market.getSnapshot();
          return sendJson(res, 200, {
            ok: online > 0 && !snap.stale,
            name: "Yxdkp terminal",
            mode: "mac-local-private",
            version,
            uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
            startedAt: new Date(startedAt).toISOString(),
            updatedAt: new Date().toISOString(),
            marketStatus: snap.status,
            marketAsOf: snap.asOf,
            universe: snap.universe,
            sources: {
              total: sources.length,
              online,
              stale: sources.filter((s) => s.stale).length
            },
            storage: store.getStorageHealth?.() || {},
            alertMonitor: alertEngine?.getStatus?.() || null,
            signalScheduler: analytics?.getSignalSchedulerStatus?.() || null,
            sseClients: sseClients.size
          });
        }

        if (pathname === "/api/sources" && method === "GET") {
          return sendJson(res, 200, {
            updatedAt: new Date().toISOString(),
            errors: health.errorSummary(),
            binance: market.getRateLimitStatus?.() || null,
            freshnessThresholds: market.getSnapshot().freshnessThresholds,
            sources: health.list()
          });
        }

        if (pathname === "/api/storage/backups" && method === "GET") {
          const backups = await store.getStorageBackups();
          return sendJson(res, 200, { updatedAt: new Date().toISOString(), stores: backups });
        }

        if (pathname === "/api/storage/restore" && method === "POST") {
          const body = await readJsonBody(req);
          const result = await store.restoreBackup(body.store, body.backupSlot, { confirm: body.confirm === true });
          return sendJson(res, 200, result);
        }

        if (pathname === "/api/fault-logs" && method === "GET") {
          const limit = Number(searchParams.get("limit")) || 50;
          return sendJson(res, 200, { items: getRecentFaultLogs(limit) });
        }

        // ── Markets, Subscriptions & SSE Stream (C1 & A4) ──
        if (pathname === "/api/markets/stream" && method === "GET") {
          if (sseClients.size >= maxSseClients) {
            return sendJson(res, 503, { error: `SSE 连接数已达上限 (${maxSseClients})` });
          }
          const clientId = String(searchParams.get("clientId") || "").trim() || `sse-${crypto.randomUUID().slice(0, 10)}`;
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive"
          });
          res.write(": connected to Yxdkp terminal\n\n");
          const client = {
            clientId,
            lastFullAt: 0,
            lastMoversAt: 0,
            lastSentById: new Map(),
            klineKeys: new Set(),
            depthKeys: new Set()
          };
          sseClients.set(res, client);

          // Optional initial kline/depth subscriptions via query string
          const klineParam = searchParams.get("kline") || "";
          for (const spec of klineParam.split(",").map((s) => s.trim()).filter(Boolean)) {
            const [sym, iv = "1m"] = spec.split(":");
            const subRes = market.subscribeKline?.(clientId, sym, iv);
            if (subRes?.ok) client.klineKeys.add(subRes.key);
          }
          const depthParam = searchParams.get("depth") || "";
          for (const sym of depthParam.split(",").map((s) => s.trim()).filter(Boolean)) {
            const subRes = market.subscribeDepth?.(clientId, sym);
            if (subRes?.ok) client.depthKeys.add(subRes.symbol);
          }

          writeSse(res, "hello", {
            clientId,
            klineKeys: Array.from(client.klineKeys),
            depthKeys: Array.from(client.depthKeys)
          });

          const snap = withWatchedQuotes(market.getSnapshot());
          if (snap.quotes.length > 0) {
            writeSse(res, "market", snap);
            seedClientBaseline(client, snap.quotes, Date.now());
          }
          req.on("close", () => cleanupSseClient(res));
          return;
        }

        if (pathname === "/api/markets/subscriptions") {
          if (method === "GET") {
            return sendJson(res, 200, market.getSubscriptionStats?.() || {});
          }
          if (method === "POST") {
            const body = await readJsonBody(req);
            const clientId = String(body.clientId || "").trim();
            if (!clientId) return sendJson(res, 400, { error: "缺少 clientId" });

            let targetClient = null;
            for (const c of sseClients.values()) {
              if (c.clientId === clientId) {
                targetClient = c;
                break;
              }
            }

            // Atomic declarative subscription reconciliation for single/multi-chart & order book (A4.4 / Issue #1)
            if (body.action === "sync") {
              if (!targetClient) {
                return sendJson(res, 404, { error: "SSE 客户端连接不存在或已断开", code: "SSE_CLIENT_NOT_FOUND" });
              }
              const desiredKlines = new Map(); // canonical key -> { symbol, interval }
              const desiredDepths = new Set(); // canonical futuresSymbol
              const rejected = [];

              for (const item of Array.isArray(body.klines) ? body.klines : []) {
                const rawSym = typeof item === "string" ? item.split(":")[0] : item?.symbol;
                const rawIv = typeof item === "string" ? (item.split(":")[1] || "1m") : (item?.interval || "1m");
                const resolved = market.resolveExact?.(rawSym);
                const upper = String(rawSym || "").trim().toUpperCase();
                const fut = resolved?.futuresSymbol || (upper.endsWith("USDT") || upper.endsWith("USDC") ? upper : null);
                if (!fut || market.isFxFallbackInstrument?.(resolved)) {
                  rejected.push({ kind: "kline", symbol: rawSym, interval: rawIv, reason: "unsupported_instrument" });
                  continue;
                }
                const key = `${fut}:${rawIv}`;
                desiredKlines.set(key, { symbol: fut, interval: rawIv });
              }

              for (const rawSym of Array.isArray(body.depths) ? body.depths : []) {
                const resolved = market.resolveExact?.(rawSym);
                const upper = String(rawSym || "").trim().toUpperCase();
                const fut = resolved?.futuresSymbol || (upper.endsWith("USDT") || upper.endsWith("USDC") ? upper : null);
                if (!fut || market.isFxFallbackInstrument?.(resolved)) {
                  rejected.push({ kind: "depth", symbol: rawSym, reason: "unsupported_instrument" });
                  continue;
                }
                desiredDepths.add(fut);
              }

              // Unsubscribe removed kline keys
              for (const existingKey of Array.from(targetClient.klineKeys)) {
                if (!desiredKlines.has(existingKey)) {
                  const [sym, iv] = existingKey.split(":");
                  market.unsubscribeKline?.(clientId, sym, iv);
                  targetClient.klineKeys.delete(existingKey);
                }
              }
              // Subscribe added kline keys
              for (const [key, spec] of desiredKlines.entries()) {
                if (!targetClient.klineKeys.has(key)) {
                  const subRes = market.subscribeKline?.(clientId, spec.symbol, spec.interval);
                  if (subRes?.ok) {
                    targetClient.klineKeys.add(subRes.key);
                  } else {
                    rejected.push({ kind: "kline", symbol: spec.symbol, interval: spec.interval, reason: subRes?.error || "subscribe_failed" });
                  }
                }
              }

              // Unsubscribe removed depth keys
              for (const existingSym of Array.from(targetClient.depthKeys)) {
                if (!desiredDepths.has(existingSym)) {
                  market.unsubscribeDepth?.(clientId, existingSym);
                  targetClient.depthKeys.delete(existingSym);
                }
              }
              // Subscribe added depth keys
              for (const sym of desiredDepths) {
                if (!targetClient.depthKeys.has(sym)) {
                  const subRes = market.subscribeDepth?.(clientId, sym);
                  if (subRes?.ok) {
                    targetClient.depthKeys.add(subRes.symbol);
                  } else {
                    rejected.push({ kind: "depth", symbol: sym, reason: subRes?.error || "subscribe_failed" });
                  }
                }
              }

              return sendJson(res, 200, {
                ok: true,
                clientId,
                klineKeys: Array.from(targetClient.klineKeys),
                depthKeys: Array.from(targetClient.depthKeys),
                rejected,
                subscriptions: market.getSubscriptionStats?.()
              });
            }

            const action = body.action === "unsubscribe" ? "unsubscribe" : "subscribe";
            const kind = body.kind === "depth" ? "depth" : "kline";

            if (kind === "depth") {
              if (action === "unsubscribe") {
                market.unsubscribeDepth?.(clientId, body.symbol);
                const resolved = market.resolveExact(body.symbol);
                targetClient?.depthKeys.delete(resolved?.futuresSymbol || String(body.symbol || "").toUpperCase());
                return sendJson(res, 200, { ok: true, subscriptions: market.getSubscriptionStats?.() });
              }
              const subRes = market.subscribeDepth?.(clientId, body.symbol);
              if (!subRes?.ok) return sendJson(res, 400, { error: subRes?.error || "订阅失败" });
              targetClient?.depthKeys.add(subRes.symbol);
              return sendJson(res, 200, { ...subRes, subscriptions: market.getSubscriptionStats?.() });
            }

            if (action === "unsubscribe") {
              market.unsubscribeKline?.(clientId, body.symbol, body.interval || "1m");
              const resolved = market.resolveExact(body.symbol);
              const key = `${resolved?.futuresSymbol || String(body.symbol || "").toUpperCase()}:${body.interval || "1m"}`;
              targetClient?.klineKeys.delete(key);
              return sendJson(res, 200, { ok: true, subscriptions: market.getSubscriptionStats?.() });
            }
            const subRes = market.subscribeKline?.(clientId, body.symbol, body.interval || "1m");
            if (!subRes?.ok) return sendJson(res, 400, { error: subRes?.error || "订阅失败", supportedIntervals: subRes?.supportedIntervals });
            targetClient?.klineKeys.add(subRes.key);
            return sendJson(res, 200, { ...subRes, subscriptions: market.getSubscriptionStats?.() });
          }
        }

        if (pathname === "/api/markets/background" && method === "POST") {
          const body = await readJsonBody(req);
          market.setBackgroundMode?.(Boolean(body.background));
          return sendJson(res, 200, { ok: true, backgroundMode: Boolean(market.backgroundMode) });
        }

        if (pathname === "/api/markets" && method === "GET") {
          const force = searchParams.get("force") === "1";
          const snap = force || market.quotesById.size === 0 ? await market.refreshAll(force) : market.getSnapshot();
          const view = withWatchedQuotes(snap);
          const group = searchParams.get("group");
          const id = searchParams.get("id");
          let quotes = view.quotes;
          if (id) {
            const q = market.resolveInstrument(id);
            quotes = q ? [q] : [];
          } else if (group && group !== "all") {
            quotes = quotes.filter((q) => q.group === group || (q.groups || []).includes(group));
          }
          return sendJson(res, 200, {
            ...view,
            quotes,
            groups: GROUP_META
          });
        }

        if (pathname === "/api/instruments/search" && method === "GET") {
          if (market.quotesById.size === 0) await market.refreshAll();
          const q = searchParams.get("q") || "";
          const limit = Math.min(Number(searchParams.get("limit")) || 30, 100);
          const snap = market.getSnapshot();
          const items = market.searchUniverse(q, limit);
          return sendJson(res, 200, {
            query: q,
            totalPerpetuals: snap.universe.totalPerpetuals,
            universe: snap.universe,
            matchedCount: items.length,
            items
          });
        }

        // ── History / Klines / Detail (C2 & A4.1) ──
        if (pathname === "/api/history" && method === "GET") {
          if (market.quotesById.size === 0) await market.refreshAll();
          const sym = searchParams.get("symbol") || searchParams.get("id") || "bitcoin";
          const interval = searchParams.get("interval") || "1d";
          const limit = Math.min(Number(searchParams.get("limit")) || 300, 1000);
          const strictInterval = searchParams.get("strict") === "1";
          const quote = market.resolveExact(sym);
          if (!quote) return unknownInstrumentResponse(res, sym);

          const instrument = quote.futuresSymbol || quote.id;
          const view = searchParams.get("view");
          const fresh = searchParams.get("fresh") === "1";

          if (view === "chart") {
            const meta = await market.fetchKlinesWithMeta(instrument, { interval, limit, force: fresh, strictInterval });
            return sendJson(res, 200, {
              quote,
              interval: meta.effectiveInterval,
              requestedInterval: meta.requestedInterval,
              effectiveInterval: meta.effectiveInterval,
              supportedIntervals: meta.supportedIntervals,
              intervalAdjusted: meta.intervalAdjusted,
              intervalNotice: meta.intervalNotice,
              dataKind: meta.dataKind,
              hasTrueOhlc: meta.hasTrueOhlc,
              asOf: meta.asOf,
              status: meta.status,
              serverTime: Date.now(),
              divergence: detectDivergence(meta.bars),
              stats: meta.effectiveInterval === "1d" ? computeBarStats(meta.bars, "1d") : undefined,
              liveBar: meta.liveBar || null,
              bars: meta.bars
            });
          }

          if (view === "stats") {
            // Strictly require real daily bars for 1d stats — NEVER fall back to intraday bars!
            const dailyMeta = await market.fetchKlinesWithMeta(instrument, { interval: "1d", limit: 365 });
            const stats = dailyMeta.bars.length >= 5 ? computeBarStats(dailyMeta.bars, "1d") : null;
            return sendJson(res, 200, {
              stats,
              effectiveInterval: "1d",
              supportedIntervals: dailyMeta.supportedIntervals,
              statsAvailable: Boolean(stats),
              statsNotice: stats ? null : "日线历史数据不足，未以分钟线替代做日线年化统计"
            });
          }

          const [meta, oi, dailyMeta] = await Promise.all([
            market.fetchKlinesWithMeta(instrument, { interval, limit, force: fresh, strictInterval }),
            quote.futuresSymbol ? market.fetchOpenInterest(quote.futuresSymbol) : Promise.resolve(null),
            interval !== "1d"
              ? market.fetchKlinesWithMeta(instrument, { interval: "1d", limit: 365 })
              : Promise.resolve(null)
          ]);

          const dailyBars = meta.effectiveInterval === "1d" ? meta.bars : (dailyMeta?.bars || []);
          const stats = dailyBars.length >= 5 ? computeBarStats(dailyBars, "1d") : null;
          const divergence = detectDivergence(meta.bars);
          const linked = getLinkedInstruments(quote.id, market);
          const relatedNews = news.getPayload({
            instrumentId: quote.id,
            instrumentTerms: [quote.symbol, quote.label, quote.enLabel].filter(Boolean),
            limit: 8
          }).items;

          return sendJson(res, 200, {
            quote,
            interval: meta.effectiveInterval,
            requestedInterval: meta.requestedInterval,
            effectiveInterval: meta.effectiveInterval,
            supportedIntervals: meta.supportedIntervals,
            intervalAdjusted: meta.intervalAdjusted,
            intervalNotice: meta.intervalNotice,
            dataKind: meta.dataKind,
            hasTrueOhlc: meta.hasTrueOhlc,
            asOf: meta.asOf,
            status: meta.status,
            openInterest: oi,
            stats,
            statsAvailable: Boolean(stats),
            divergence,
            linked,
            relatedNews,
            liveBar: meta.liveBar || null,
            bars: meta.bars
          });
        }

        if (pathname === "/api/divergence" && method === "GET") {
          const sym = searchParams.get("symbol") || "bitcoin";
          const interval = searchParams.get("interval") || "1d";
          const quote = market.resolveExact(sym);
          if (!quote) return unknownInstrumentResponse(res, sym);
          const meta = await market.fetchKlinesWithMeta(quote.futuresSymbol || quote.id, { interval, limit: 120 });
          return sendJson(res, 200, {
            symbol: quote.symbol,
            effectiveInterval: meta.effectiveInterval,
            supportedIntervals: meta.supportedIntervals,
            ...detectDivergence(meta.bars)
          });
        }

        if (pathname === "/api/research" && method === "GET") {
          const sym = searchParams.get("symbol") || "bitcoin";
          const report = await analytics.buildInstrumentResearch(sym);
          if (!report) return unknownInstrumentResponse(res, sym);
          return sendJson(res, 200, report);
        }

        if (pathname === "/api/microstructure" && method === "GET") {
          if (market.quotesById.size === 0) await market.refreshAll();
          const sym = searchParams.get("symbol") || "bitcoin";
          const data = await market.fetchMicrostructure(sym);
          return sendJson(res, 200, data);
        }

        // ── News (C1, C5 & A7) ──
        if (pathname === "/api/news" && method === "GET") {
          const force = searchParams.get("force") === "1";
          if (force || news.items.length === 0) await news.refresh(force);
          const group = searchParams.get("group") || "all";
          const query = searchParams.get("q") || "";
          const limit = Math.min(Math.max(Number(searchParams.get("limit")) || 240, 1), 240);
          return sendJson(res, 200, news.getPayload({ group, query, limit }));
        }

        // ── Intelligence ──
        if (pathname === "/api/intelligence" && method === "GET") {
          if (market.quotesById.size === 0) await market.refreshAll();
          if (news.items.length === 0) news.refresh().catch((err) => log.warn("Background news warmup failed", { err }));
          return sendJson(res, 200, analytics.buildIntelligenceOverview());
        }

        // ── Cycle Scan & Value Discovery (C4 & A5) ──
        if (pathname === "/api/cycle-scan" && method === "GET") {
          if (market.quotesById.size === 0) await market.refreshAll();
          const scenario = searchParams.get("scenario") || "baseline";
          const range = searchParams.get("range") || "1y";
          const interval = searchParams.get("interval") || "1d";
          const scope = searchParams.get("scope") || "fast";
          const watchlistGroup = searchParams.get("watchlistGroup") || "";
          const minScore = Number(searchParams.get("minScore") || 0);
          const sort = searchParams.get("sort") || "score";
          const concurrency = Number(searchParams.get("concurrency") || 6);
          const recordHistory = searchParams.get("recordHistory") === "1";
          const groups = (searchParams.get("groups") || "").split(",").map((s) => s.trim()).filter(Boolean);
          const symbols = (searchParams.get("symbols") || "").split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);

          const controller = new AbortController();
          res.on("close", () => {
            if (!res.writableEnded) controller.abort();
          });

          const result = await analytics.runCycleScan({
            scenario, range, interval, scope, watchlistGroup, groups, symbols, minScore, sort, concurrency, recordHistory,
            signal: controller.signal
          });
          return sendJson(res, 200, { ...result, scenarios: Object.values(MACRO_SCENARIOS) });
        }

        if (pathname === "/api/cycle-scan/jobs" && method === "POST") {
          if (market.quotesById.size === 0) await market.refreshAll();
          const body = await readJsonBody(req);
          const job = analytics.startCycleScanJob(body || {});
          return sendJson(res, 202, job);
        }

        if (pathname.startsWith("/api/cycle-scan/jobs/")) {
          const parts = pathname.split("/");
          const jobId = parts[4];
          const isCancel = parts[5] === "cancel";
          if (method === "GET" && !isCancel) {
            const job = analytics.getCycleScanJob(jobId);
            if (!job) return sendJson(res, 404, { error: `扫描任务不存在：${jobId}` });
            return sendJson(res, 200, job);
          }
          if ((method === "POST" && isCancel) || method === "DELETE") {
            const job = analytics.cancelCycleScanJob(jobId);
            if (!job) return sendJson(res, 404, { error: `扫描任务不存在：${jobId}` });
            return sendJson(res, 200, job);
          }
        }

        if (pathname === "/api/cycle-scan/history" && method === "GET") {
          const limit = Number(searchParams.get("limit")) || 20;
          const runs = store.getScanHistory(limit);
          const compareParam = searchParams.get("compare") || "";
          let diff = null;
          if (compareParam.includes(",")) {
            const [fromId, toId] = compareParam.split(",").map((s) => s.trim());
            const prevRun = runs.find((r) => r.runId === fromId);
            const nextRun = runs.find((r) => r.runId === toId);
            if (prevRun && nextRun) diff = compareScanRuns(prevRun, nextRun);
          }
          return sendJson(res, 200, { runs, diff });
        }

        if (pathname === "/api/value-scan" && method === "GET") {
          if (market.quotesById.size === 0) await market.refreshAll();
          const result = await analytics.runValueScan();
          return sendJson(res, 200, result);
        }

        // ── Pairs Ratios ──
        if (pathname === "/api/pairs/ratios" && method === "GET") {
          if (market.quotesById.size === 0) await market.refreshAll();
          const result = await analytics.computePairsRatios();
          return sendJson(res, 200, result);
        }

        // ── Trading Signals (Read-Only View + History/Curve, C4 & A5) ──
        if (pathname === "/api/trading-signals" && method === "GET") {
          if (market.quotesById.size === 0) await market.refreshAll();
          const force = searchParams.get("force") === "1";
          const result = await analytics.buildTradingSignals(force);
          return sendJson(res, 200, result);
        }

        if (pathname === "/api/trading-signals/history" && method === "GET") {
          const instrumentId = searchParams.get("instrumentId") || "";
          const direction = searchParams.get("direction") || "";
          const status = searchParams.get("status") || "";
          const limit = Number(searchParams.get("limit")) || 100;
          const journal = signalJournal || analytics.signalJournal;
          return sendJson(res, 200, {
            instrumentId: instrumentId || null,
            direction: direction || null,
            summary: journal?.getSummary?.() || null,
            instrumentSummary: journal?.getFilteredSummary?.({ instrumentId, direction }) || null,
            scheduler: analytics.getSignalSchedulerStatus(),
            items: journal?.getHistory?.({ instrumentId, direction, status, limit }) || [],
            equityCurve: journal?.getEquityCurve?.({ instrumentId, direction }) || []
          });
        }

        // ── Alert Backtest & History (C4 & A3) ──
        if (pathname === "/api/alerts/backtest" && method === "GET") {
          const expr = searchParams.get("expr") || "";
          const lookbackDays = Math.min(Math.max(Number(searchParams.get("days")) || 365, 7), 1825);
          const parsed = parseAlertExpression(expr);
          if (!parsed) return sendJson(res, 400, { error: "格式示例：BTC > 70000 / 黄金 < 3500 / NVDA +5%" });
          const quote = market.resolveExact(parsed.query);
          if (!quote) return unknownInstrumentResponse(res, parsed.query);
          const isFx = market.isFxFallbackInstrument?.(quote);
          // Request enough daily bars for a true calendar year + preceding baseline bars
          const requestLimit = Math.min(2000, lookbackDays + 10);
          const bars = await market.fetchKlines(quote.futuresSymbol || quote.id, { interval: "1d", limit: requestLimit });
          const result = backtestAlert(parsed, bars, { lookbackDays, interval: "1d", is24x7: !isFx });
          return sendJson(res, 200, {
            instrument: { id: quote.id, symbol: quote.symbol, label: quote.label, price: quote.price },
            parsed,
            backtest: result
          });
        }

        if (pathname === "/api/alerts/history" && method === "GET") {
          const alertId = searchParams.get("alertId") || "";
          const symbol = searchParams.get("symbol") || "";
          const limit = Number(searchParams.get("limit")) || 100;
          return sendJson(res, 200, {
            items: store.getAlertHistory({ alertId, symbol, limit }),
            monitorStatus: alertEngine?.getStatus?.() || null
          });
        }

        if (pathname === "/api/persist/alert-preferences") {
          if (method === "GET") {
            return sendJson(res, 200, {
              preferences: store.getAlertPreferences(),
              persisted: store.isAlertPreferencesPersisted?.() ?? false,
              capability: alertEngine?.getNotificationCapability?.() || null
            });
          }
          if (method === "PUT" || method === "PATCH") {
            const body = await readJsonBody(req);
            const preferences = await store.setAlertPreferences(body);
            return sendJson(res, 200, {
              preferences,
              persisted: true,
              capability: alertEngine?.getNotificationCapability?.() || null
            });
          }
        }

        // ── Persistence: Pins & Watchlist Groups (C5 & A7) ──
        if (pathname === "/api/persist/pins") {
          if (method === "GET") {
            return sendJson(res, 200, {
              pins: store.getPins(),
              defaultPins: store.getDefaultPins(),
              groups: store.getWatchlistGroups(),
              limits: store.getPinLimits()
            });
          }
          if (method === "PUT") {
            const body = await readJsonBody(req);
            const rawList = Array.isArray(body.pins) ? body.pins : [];
            const normalized = rawList.map((rawId) => {
              const resolved = market.resolveInstrument(rawId);
              return resolved?.id || String(rawId || "").trim();
            }).filter(Boolean);
            const pins = await store.setPins(normalized);
            const quotes = pins.map((id) => market.resolveInstrument(id)).filter(Boolean);
            return sendJson(res, 200, { pins, quotes, limits: store.getPinLimits() });
          }
          if (method === "POST") {
            const body = await readJsonBody(req);
            if (body.action === "reset") {
              const pins = await store.resetPins();
              const quotes = pins.map((id) => market.resolveInstrument(id)).filter(Boolean);
              return sendJson(res, 200, { pins, quotes, limits: store.getPinLimits() });
            }
            const rawId = String(body.id || "").trim();
            if (!rawId) return sendJson(res, 400, { error: "缺少标的代码" });
            const resolved = market.resolveInstrument(rawId);
            const canonicalId = resolved?.id || rawId;
            const replaceId = body.replaceId ? (market.resolveInstrument(body.replaceId)?.id || String(body.replaceId).trim()) : null;
            let pins;
            if (body.action === "add") {
              pins = await store.addPin(canonicalId, { replaceId });
            } else if (body.action === "remove") {
              pins = await store.removePin(canonicalId);
            } else {
              pins = await store.togglePin(canonicalId, { replaceId });
            }
            return sendJson(res, 200, {
              pins,
              id: canonicalId,
              pinned: pins.includes(canonicalId),
              quote: resolved || null,
              limits: store.getPinLimits()
            });
          }
          if (method === "DELETE") {
            const rawId = searchParams.get("id");
            if (rawId) {
              const resolved = market.resolveInstrument(rawId);
              const pins = await store.removePin(resolved?.id || rawId);
              return sendJson(res, 200, { pins, id: resolved?.id || rawId, pinned: false, limits: store.getPinLimits() });
            }
            const pins = await store.setPins([]);
            return sendJson(res, 200, { pins, limits: store.getPinLimits() });
          }
        }

        if (pathname === "/api/persist/watchlist-groups") {
          if (method === "GET") {
            return sendJson(res, 200, { groups: store.getWatchlistGroups(), pins: store.getPins() });
          }
          if (method === "PUT") {
            const body = await readJsonBody(req);
            const groups = await store.setWatchlistGroups(body.groups || []);
            return sendJson(res, 200, { groups });
          }
        }

        // ── Persistence: Alerts (C4, A3 & A7) ──
        if (pathname === "/api/persist/alerts") {
          if (method === "GET") {
            return sendJson(res, 200, {
              alerts: alertEngine ? alertEngine.getEnrichedAlerts() : store.getAlerts(),
              monitorStatus: alertEngine?.getStatus?.() || null,
              limits: store.getAlertLimits(),
              preferences: store.getAlertPreferences(),
              preferencesPersisted: store.isAlertPreferencesPersisted?.() ?? false
            });
          }
          if (method === "POST") {
            const body = await readJsonBody(req);
            const replaceId = body.replaceId ? String(body.replaceId).trim() : null;
            if (body.expr) {
              const parsed = parseAlertExpression(body.expr);
              if (!parsed) return sendJson(res, 400, { error: "预警格式无效，例如：BTC > 70000 或 黄金 < 3500" });
              const quote = market.resolveExact(parsed.query);
              if (!quote) return unknownInstrumentResponse(res, parsed.query);
              const alert = await store.addAlert(
                {
                  symbol: quote?.symbol || parsed.query.toUpperCase(),
                  instrumentId: quote?.id || null,
                  label: quote?.label || parsed.query,
                  op: parsed.op,
                  threshold: parsed.threshold,
                  raw: parsed.raw,
                  cooldownMs: body.cooldownMs,
                  repeat: body.repeat
                },
                { replaceId }
              );
              alertEngine?.seedCurrentPrice(alert);
              return sendJson(res, 201, {
                alert,
                alerts: alertEngine ? alertEngine.getEnrichedAlerts() : store.getAlerts(),
                limits: store.getAlertLimits()
              });
            }
            const op = typeof body.op === "string" ? body.op.trim() : "";
            if (!VALID_ALERT_OPS.has(op)) {
              return sendJson(res, 400, { error: "无效的预警操作符，仅支持 > >= < <= +% -%" });
            }
            const rawThreshold = body.threshold;
            const threshold =
              rawThreshold !== null && rawThreshold !== undefined && rawThreshold !== "" && typeof rawThreshold !== "boolean"
                ? Number(rawThreshold)
                : NaN;
            if (!Number.isFinite(threshold)) {
              return sendJson(res, 400, { error: "预警阈值必须为有限数值" });
            }
            const rawSymbol = typeof body.symbol === "string" ? body.symbol.trim() : "";
            const rawInstId = typeof body.instrumentId === "string" ? body.instrumentId.trim() : "";
            if (!rawSymbol && !rawInstId) {
              return sendJson(res, 400, { error: "预警标的不能为空" });
            }
            const quote = market.resolveExact(rawInstId || rawSymbol);
            if (!quote) return unknownInstrumentResponse(res, rawInstId || rawSymbol);
            const alert = await store.addAlert(
              {
                symbol: (quote?.symbol || rawSymbol || rawInstId).toUpperCase().slice(0, 40),
                instrumentId: quote?.id || (rawInstId ? rawInstId.slice(0, 60) : null),
                label: (quote?.label || (typeof body.label === "string" ? body.label.trim() : rawSymbol)).slice(0, 80),
                op,
                threshold,
                raw: typeof body.raw === "string" ? body.raw.trim().slice(0, 120) : `${rawSymbol || rawInstId} ${op} ${threshold}`,
                cooldownMs: body.cooldownMs,
                repeat: body.repeat
              },
              { replaceId }
            );
            alertEngine?.seedCurrentPrice(alert);
            return sendJson(res, 201, {
              alert,
              alerts: alertEngine ? alertEngine.getEnrichedAlerts() : store.getAlerts(),
              limits: store.getAlertLimits()
            });
          }
          if (method === "PATCH") {
            const id = searchParams.get("id");
            if (!id) return sendJson(res, 400, { error: "缺少预警 id 参数" });
            const body = await readJsonBody(req);
            const alert = await store.rearmAlert(id, { cooldownMs: body.cooldownMs, repeat: body.repeat, status: body.status });
            alertEngine?.seedCurrentPrice(alert, { force: true });
            return sendJson(res, 200, {
              alert,
              alerts: alertEngine ? alertEngine.getEnrichedAlerts() : store.getAlerts(),
              limits: store.getAlertLimits()
            });
          }
          if (method === "DELETE") {
            const id = searchParams.get("id");
            await store.deleteAlert(id);
            return sendJson(res, 200, {
              alerts: alertEngine ? alertEngine.getEnrichedAlerts() : store.getAlerts(),
              limits: store.getAlertLimits()
            });
          }
        }

        // ── Persistence: Reading Queue & News Preferences (A7) ──
        if (pathname === "/api/persist/reading-queue") {
          if (method === "GET") return sendJson(res, 200, { items: store.getReadingQueue() });
          if (method === "PUT") {
            const body = await readJsonBody(req);
            const items = await store.setReadingQueue(body.items);
            return sendJson(res, 200, { items });
          }
        }

        if (pathname === "/api/persist/news-preferences") {
          if (method === "GET") return sendJson(res, 200, store.getNewsPreferences());
          if (method === "PUT" || method === "PATCH") {
            const body = await readJsonBody(req);
            const prefs = await store.setNewsPreferences(body);
            return sendJson(res, 200, prefs);
          }
        }

        // ── Portfolios (C3, A1 & A2) ──
        if (pathname === "/api/portfolios") {
          if (method === "GET") {
            return sendJson(res, 200, {
              portfolios: store.getPortfolios(),
              storageStatus: store.getStorageHealth?.().portfolios || null
            });
          }
          if (method === "POST") {
            const body = await readJsonBody(req);
            const pf = await store.createPortfolio(body.name);
            return sendJson(res, 201, { portfolio: pf, portfolios: store.getPortfolios() });
          }
          if (method === "DELETE") {
            const id = searchParams.get("id");
            const portfolios = await store.deletePortfolio(id);
            return sendJson(res, 200, { portfolios });
          }
        }

        if (pathname === "/api/portfolios/compare" && method === "GET") {
          if (market.quotesById.size === 0) await market.refreshAll();
          const ids = (searchParams.get("ids") || "").split(",").map((s) => s.trim()).filter(Boolean);
          const metric = searchParams.get("metric") || "return";
          const fromDate = searchParams.get("from") || null;
          const toDate = searchParams.get("to") || null;
          const tz = searchParams.get("tz") || null;
          const days = Number(searchParams.get("days")) || 180;
          const targetIds = ids.length > 0 ? ids : store.getPortfolios().map((p) => p.id);
          const priceMap = await buildDailyPriceMapForPortfolios(targetIds, days);
          const comparison = store.comparePortfolios(targetIds, priceMap, { metric, fromDate, toDate, dayTimeZone: tz });
          return sendJson(res, 200, comparison);
        }

        if (pathname.startsWith("/api/portfolios/") && pathname.endsWith("/export") && method === "GET") {
          const pfId = pathname.split("/")[3];
          const format = (searchParams.get("format") || "json").toLowerCase();
          if (format !== "json" && format !== "csv") {
            return sendJson(res, 400, { error: "仅支持 json 或 csv 导出格式" });
          }
          const exported = store.exportPortfolio(pfId, format);
          if (exported.format === "csv") {
            res.writeHead(200, {
              ...SECURITY_HEADERS,
              "Content-Type": "text/csv; charset=utf-8",
              "Cache-Control": "no-store",
              "Content-Disposition": `attachment; filename="${exported.filename}"`
            });
            return res.end(exported.content);
          }
          return sendJson(res, 200, exported.data, {
            "Content-Disposition": `attachment; filename="${exported.filename}"`
          });
        }

        if (pathname.startsWith("/api/portfolios/") && pathname.endsWith("/import/preview") && method === "POST") {
          const pfId = pathname.split("/")[3];
          const body = await readJsonBody(req, 1024 * 1024);
          const format = String(body.format || (typeof body.csv === "string" ? "csv" : "json")).toLowerCase();
          if (format !== "json" && format !== "csv") {
            return sendJson(res, 400, { error: "仅支持 json 或 csv 导入格式" });
          }
          const mode = body.mode === "replace" ? "replace" : "append";
          const preview = store.previewPortfolioImport(pfId, {
            format,
            transactions: body.transactions ?? body.data ?? body.portfolio,
            csv: body.csv ?? "",
            mode,
            resolveSymbol: (sym) => market.resolveExact(sym)
          });
          return sendJson(res, 200, preview);
        }

        if (pathname.startsWith("/api/portfolios/") && pathname.endsWith("/import") && method === "POST") {
          const pfId = pathname.split("/")[3];
          const body = await readJsonBody(req, 1024 * 1024);
          const format = String(body.format || (typeof body.csv === "string" ? "csv" : "json")).toLowerCase();
          if (format !== "json" && format !== "csv") {
            return sendJson(res, 400, { error: "仅支持 json 或 csv 导入格式" });
          }
          const mode = body.mode === "replace" ? "replace" : "append";
          const result = await store.importPortfolioTransactions(pfId, {
            format,
            transactions: body.transactions ?? body.data ?? body.portfolio,
            csv: body.csv ?? "",
            mode,
            duplicateAction: body.duplicateAction || body.duplicatePolicy || body.onDuplicate || "auto",
            keepRowNumbers: body.keepRowNumbers ?? null,
            skipRowNumbers: body.skipRowNumbers ?? null,
            resolveSymbol: (sym) => market.resolveExact(sym)
          });
          const snapshot = await resolvePortfolioSnapshot(pfId, body.tz || null);
          return sendJson(res, 200, { ...result, snapshot });
        }

        if (pathname.startsWith("/api/portfolios/") && pathname.endsWith("/transactions") && method === "GET") {
          const pfId = pathname.split("/")[3];
          const page = Number(searchParams.get("page")) || 1;
          const pageSize = Number(searchParams.get("pageSize")) || 50;
          const symbol = searchParams.get("symbol") || "";
          const type = searchParams.get("type") || "";
          const from = searchParams.get("from") || "";
          const to = searchParams.get("to") || "";
          return sendJson(res, 200, store.getPortfolioTransactions(pfId, { page, pageSize, symbol, type, from, to }));
        }

        if (pathname.startsWith("/api/portfolios/") && pathname.endsWith("/history") && method === "GET") {
          if (market.quotesById.size === 0) await market.refreshAll();
          const pfId = pathname.split("/")[3];
          const fromDate = searchParams.get("from") || null;
          const toDate = searchParams.get("to") || null;
          const tz = searchParams.get("tz") || null;
          const days = Number(searchParams.get("days")) || 180;
          const priceMap = await buildDailyPriceMapForPortfolios([pfId], days);
          const history = store.computePortfolioHistory(pfId, priceMap, { fromDate, toDate, dayTimeZone: tz });
          if (!history) return sendJson(res, 404, { error: `组合不存在：${pfId}` });
          return sendJson(res, 200, history);
        }

        if (pathname.startsWith("/api/portfolios/") && (pathname.endsWith("/tx") || pathname.includes("/tx/"))) {
          const parts = pathname.split("/");
          const pfId = parts[3];
          const pathTxId = parts[5] || null;
          if (method === "POST" && !pathTxId) {
            const body = await readJsonBody(req);
            const quote = market.resolveExact(body.instrumentId || body.futuresSymbol || body.symbol);
            if (!quote) return unknownInstrumentResponse(res, String(body.symbol || body.instrumentId || ""));
            const result = await store.addTransaction(
              pfId,
              {
                ...body,
                symbol: quote.symbol,
                instrumentId: quote.id,
                futuresSymbol: quote.futuresSymbol || null,
                label: quote.label
              },
              { resolveSymbol: (s) => market.resolveExact(s) }
            );
            const snapshot = await resolvePortfolioSnapshot(pfId, body.tz || null);
            return sendJson(res, 201, { ...result, snapshot });
          }
          if (method === "PATCH" || method === "PUT") {
            const txId = pathTxId || searchParams.get("txId");
            if (!txId) return sendJson(res, 400, { error: "缺少交易流水 txId 参数" });
            const body = await readJsonBody(req);
            const result = await store.editTransaction(pfId, txId, body, { resolveSymbol: (s) => market.resolveExact(s) });
            const snapshot = await resolvePortfolioSnapshot(pfId, body.tz || null);
            return sendJson(res, 200, { ...result, snapshot });
          }
          if (method === "DELETE") {
            const txId = pathTxId || searchParams.get("txId");
            if (!txId) return sendJson(res, 400, { error: "缺少交易流水 txId 参数" });
            await store.deleteTransaction(pfId, txId, { resolveSymbol: (s) => market.resolveExact(s) });
            const snapshot = await resolvePortfolioSnapshot(pfId, searchParams.get("tz") || null);
            return sendJson(res, 200, { snapshot });
          }
        }

        if (pathname === "/api/portfolio-snapshot" && method === "GET") {
          if (market.quotesById.size === 0) await market.refreshAll();
          const id = searchParams.get("id");
          const tz = searchParams.get("tz") || null;
          const snapshot = await resolvePortfolioSnapshot(id, tz);
          return sendJson(res, 200, {
            snapshot,
            portfolios: store.getPortfolios(),
            storageStatus: store.getStorageHealth?.().portfolios || null
          });
        }

        return sendJson(res, 404, { error: "API route not found", pathname });
      } catch (err) {
        const status = err.status || 500;
        if (status >= 500) {
          log.error("Unhandled API error", { pathname, method, status, err });
        } else {
          log.debug("API client error", { pathname, method, status, error: err.message });
        }
        return sendJson(res, status, {
          error: err.message || "Internal server error",
          ...(err.code ? { code: err.code } : {}),
          ...(err.details ? { details: err.details } : {})
        });
      }
    }
  };
}
