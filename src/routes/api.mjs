/**
 * Modular HTTP API Router & SSE Stream Handler for Yxdkp terminal.
 */

import { computeBarStats, detectDivergence, parseAlertExpression, backtestAlert, getLinkedInstruments } from "../analytics/engine.mjs";
import { GROUP_META, MACRO_SCENARIOS } from "../config/instruments.mjs";
import { SECURITY_HEADERS, readJsonBody, sendJson } from "../utils/http.mjs";
import { createLogger } from "../utils/logger.mjs";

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
  "quoteVolume",
  "fundingRate",
  "markPrice",
  "basisPercent",
  "fundingRateAnnualized",
  "nextFundingTime"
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
  startedAt,
  version = "0.0.0",
  maxSseClients = MAX_SSE_CLIENTS,
  sseMoversIntervalMs = SSE_MOVERS_INTERVAL_MS,
  sseFullSyncIntervalMs = SSE_FULL_SYNC_INTERVAL_MS
}) {
  const sseClients = new Map(); // res -> { lastFullAt, lastMoversAt, lastSentById }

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

  function withWatchedQuotes(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.quotes)) return snapshot;
    const quotes = snapshot.quotes;
    const seen = new Set(quotes.map((q) => q.id));
    const wanted = [...store.getPins(), ...store.getAlerts().map((a) => a.instrumentId || a.symbol)];
    const extra = [];
    for (const id of wanted) {
      if (!id) continue;
      const q = market.resolveInstrument(id);
      if (!q || q.price == null || q.stale) continue;
      if (seen.has(q.id)) continue;
      seen.add(q.id);
      extra.push(q);
    }
    return extra.length ? { ...snapshot, quotes: [...quotes, ...extra] } : snapshot;
  }

  // Broadcast incremental market updates to all connected SSE clients
  market.on("update", (snapshot) => {
    if (sseClients.size === 0) return;
    const now = Date.now();
    const view = withWatchedQuotes(snapshot);
    const fullPayload = {
      updatedAt: snapshot.updatedAt,
      universe: snapshot.universe,
      quotes: view.quotes,
      fundingExtremes: snapshot.fundingExtremes,
      topMovers: snapshot.topMovers
    };
    const moversPayload = {
      updatedAt: snapshot.updatedAt,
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
            items: deltaItems
          });
        }

        if (now - client.lastMoversAt >= sseMoversIntervalMs) {
          writeSse(res, "movers", moversPayload);
          client.lastMoversAt = now;
        }
      } catch (err) {
        log.debug("SSE broadcast write failed, removing client", { err });
        sseClients.delete(res);
      }
    }
  });

  // Broadcast server-evaluated crossing alerts to all connected SSE clients
  const onAlertTriggered = (payload) => {
    if (sseClients.size === 0) return;
    for (const res of sseClients.keys()) {
      try {
        writeSse(res, "alert", {
          ...payload,
          alerts: store.getAlerts()
        });
      } catch (err) {
        log.debug("SSE alert push failed, removing client", { err });
        sseClients.delete(res);
      }
    }
  };
  alertEngine?.on("alert", onAlertTriggered);

  // Periodic SSE keepalive
  const heartbeat = setInterval(() => {
    for (const res of sseClients.keys()) {
      try {
        res.write(`: ping ${Date.now()}\n\n`);
      } catch (err) {
        log.debug("SSE heartbeat failed, removing client", { err });
        sseClients.delete(res);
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
      symbol: query,
      suggestions
    });
  }

  return {
    close() {
      clearInterval(heartbeat);
      alertEngine?.off("alert", onAlertTriggered);
      for (const res of sseClients.keys()) {
        try { res.end(); } catch {}
      }
      sseClients.clear();
    },

    async handle(req, res, url) {
      const { pathname, searchParams } = url;
      const method = req.method || "GET";

      try {
        // ── Health & Sources ──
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
            universe: snap.universe,
            sources: {
              total: sources.length,
              online,
              stale: sources.filter((s) => s.stale).length
            },
            sseClients: sseClients.size
          });
        }

        if (pathname === "/api/sources" && method === "GET") {
          return sendJson(res, 200, {
            updatedAt: new Date().toISOString(),
            errors: health.errorSummary(),
            binance: market.getRateLimitStatus?.() || null,
            sources: health.list()
          });
        }

        // ── Markets & SSE Stream ──
        if (pathname === "/api/markets/stream" && method === "GET") {
          if (sseClients.size >= maxSseClients) {
            return sendJson(res, 503, { error: `SSE 连接数已达上限 (${maxSseClients})` });
          }
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive"
          });
          res.write(": connected to Yxdkp terminal\n\n");
          const client = { lastFullAt: 0, lastMoversAt: 0, lastSentById: new Map() };
          sseClients.set(res, client);
          const snap = withWatchedQuotes(market.getSnapshot());
          if (snap.quotes.length > 0) {
            writeSse(res, "market", snap);
            seedClientBaseline(client, snap.quotes, Date.now());
          }
          req.on("close", () => sseClients.delete(res));
          return;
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
          return sendJson(res, 200, {
            query: q,
            totalPerpetuals: market.allBinanceQuotes.size,
            items: market.searchUniverse(q, limit)
          });
        }

        // ── History / Klines / Detail ──
        if (pathname === "/api/history" && method === "GET") {
          if (market.quotesById.size === 0) await market.refreshAll();
          const sym = searchParams.get("symbol") || searchParams.get("id") || "bitcoin";
          const interval = searchParams.get("interval") || "1d";
          const limit = Math.min(Number(searchParams.get("limit")) || 300, 1000);
          const quote = market.resolveExact(sym);
          if (!quote) return unknownInstrumentResponse(res, sym);

          const instrument = quote.futuresSymbol || quote.id;
          const view = searchParams.get("view");
          const fresh = searchParams.get("fresh") === "1";
          if (view === "chart") {
            const bars = await market.fetchKlines(instrument, { interval, limit, force: fresh });
            return sendJson(res, 200, {
              quote,
              interval,
              serverTime: Date.now(),
              divergence: detectDivergence(bars),
              stats: interval === "1d" ? computeBarStats(bars, "1d") : undefined,
              bars
            });
          }
          if (view === "stats") {
            const daily = await market.fetchKlines(instrument, { interval: "1d", limit: 365 });
            const bars = daily.length || interval === "1d"
              ? daily
              : await market.fetchKlines(instrument, { interval, limit });
            return sendJson(res, 200, { stats: computeBarStats(bars, "1d") });
          }

          const [bars, oi, statsBars] = await Promise.all([
            market.fetchKlines(instrument, { interval, limit }),
            quote.futuresSymbol ? market.fetchOpenInterest(quote.futuresSymbol) : Promise.resolve(null),
            interval !== "1d"
              ? market.fetchKlines(instrument, { interval: "1d", limit: 365 })
              : Promise.resolve(null)
          ]);
          const stats = computeBarStats(statsBars && statsBars.length ? statsBars : bars, "1d");
          const divergence = detectDivergence(bars);
          const linked = getLinkedInstruments(quote.id, market);
          const relatedNews = news.getPayload({
            instrumentId: quote.id,
            instrumentTerms: [quote.symbol, quote.label, quote.enLabel].filter(Boolean),
            limit: 8
          }).items;

          return sendJson(res, 200, {
            quote,
            interval,
            openInterest: oi,
            stats,
            divergence,
            linked,
            relatedNews,
            bars
          });
        }

        if (pathname === "/api/divergence" && method === "GET") {
          const sym = searchParams.get("symbol") || "bitcoin";
          const interval = searchParams.get("interval") || "1d";
          const quote = market.resolveExact(sym);
          if (!quote) return unknownInstrumentResponse(res, sym);
          const bars = await market.fetchKlines(quote.futuresSymbol || quote.id, { interval, limit: 120 });
          return sendJson(res, 200, {
            symbol: quote.symbol,
            ...detectDivergence(bars)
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

        // ── News ──
        if (pathname === "/api/news" && method === "GET") {
          const force = searchParams.get("force") === "1";
          if (force || news.items.length === 0) await news.refresh(force);
          const group = searchParams.get("group") || "all";
          const query = searchParams.get("q") || "";
          const limit = Math.min(Math.max(Number(searchParams.get("limit")) || 240, 1), 240);
          return sendJson(res, 200, news.getPayload({ group, query, limit }));
        }

        // ── Intelligence (Briefing, Risk Radar, Sectors, Macro, Calendar) ──
        if (pathname === "/api/intelligence" && method === "GET") {
          if (market.quotesById.size === 0) await market.refreshAll();
          if (news.items.length === 0) news.refresh().catch((err) => log.warn("Background news warmup failed", { err }));
          return sendJson(res, 200, analytics.buildIntelligenceOverview());
        }

        // ── Cycle Scan & Value Discovery ──
        if (pathname === "/api/cycle-scan" && method === "GET") {
          if (market.quotesById.size === 0) await market.refreshAll();
          const scenario = searchParams.get("scenario") || "baseline";
          const range = searchParams.get("range") || "1y";
          const interval = searchParams.get("interval") || "1d";
          const minScore = Number(searchParams.get("minScore") || 0);
          const sort = searchParams.get("sort") || "score";
          const groups = (searchParams.get("groups") || "").split(",").map((s) => s.trim()).filter(Boolean);
          const symbols = (searchParams.get("symbols") || "").split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
          const result = await analytics.runCycleScan({ scenario, range, interval, groups, symbols, minScore, sort });
          return sendJson(res, 200, { ...result, scenarios: Object.values(MACRO_SCENARIOS) });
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

        // ── Trading Signals (Baseline Pluggable Engine) ──
        if (pathname === "/api/trading-signals" && method === "GET") {
          if (market.quotesById.size === 0) await market.refreshAll();
          const force = searchParams.get("force") === "1";
          const result = await analytics.buildTradingSignals(force);
          return sendJson(res, 200, result);
        }

        // ── Alert Backtest ──
        if (pathname === "/api/alerts/backtest" && method === "GET") {
          const expr = searchParams.get("expr") || "";
          const parsed = parseAlertExpression(expr);
          if (!parsed) return sendJson(res, 400, { error: "格式示例：BTC > 70000 / 黄金 < 3500 / NVDA +5%" });
          const quote = market.resolveExact(parsed.query);
          if (!quote) return unknownInstrumentResponse(res, parsed.query);
          const bars = await market.fetchKlines(quote.futuresSymbol || quote.id, { interval: "1d", limit: 252 });
          const result = backtestAlert(parsed, bars);
          return sendJson(res, 200, {
            instrument: { id: quote.id, symbol: quote.symbol, label: quote.label, price: quote.price },
            parsed,
            backtest: result
          });
        }

        // ── Persistence: Pins ──
        if (pathname === "/api/persist/pins") {
          if (method === "GET") {
            return sendJson(res, 200, {
              pins: store.getPins(),
              defaultPins: store.getDefaultPins()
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
            return sendJson(res, 200, { pins, quotes });
          }
          if (method === "POST") {
            const body = await readJsonBody(req);
            if (body.action === "reset") {
              const pins = await store.resetPins();
              const quotes = pins.map((id) => market.resolveInstrument(id)).filter(Boolean);
              return sendJson(res, 200, { pins, quotes });
            }
            const rawId = String(body.id || "").trim();
            if (!rawId) return sendJson(res, 400, { error: "缺少标的代码" });
            const resolved = market.resolveInstrument(rawId);
            const canonicalId = resolved?.id || rawId;
            let pins;
            if (body.action === "add") {
              pins = await store.addPin(canonicalId);
            } else if (body.action === "remove") {
              pins = await store.removePin(canonicalId);
            } else {
              pins = await store.togglePin(canonicalId);
            }
            return sendJson(res, 200, {
              pins,
              id: canonicalId,
              pinned: pins.includes(canonicalId),
              quote: resolved || null
            });
          }
          if (method === "DELETE") {
            const rawId = searchParams.get("id");
            if (rawId) {
              const resolved = market.resolveInstrument(rawId);
              const pins = await store.removePin(resolved?.id || rawId);
              return sendJson(res, 200, { pins, id: resolved?.id || rawId, pinned: false });
            }
            const pins = await store.setPins([]);
            return sendJson(res, 200, { pins });
          }
        }

        // ── Persistence: Alerts ──
        if (pathname === "/api/persist/alerts") {
          if (method === "GET") return sendJson(res, 200, { alerts: store.getAlerts() });
          if (method === "POST") {
            const body = await readJsonBody(req);
            if (body.expr) {
              const parsed = parseAlertExpression(body.expr);
              if (!parsed) return sendJson(res, 400, { error: "预警格式无效，例如：BTC > 70000 或 黄金 < 3500" });
              const quote = market.resolveExact(parsed.query);
              if (!quote) return unknownInstrumentResponse(res, parsed.query);
              const alert = await store.addAlert({
                symbol: quote?.symbol || parsed.query.toUpperCase(),
                instrumentId: quote?.id || null,
                label: quote?.label || parsed.query,
                op: parsed.op,
                threshold: parsed.threshold,
                raw: parsed.raw,
                cooldownMs: body.cooldownMs
              });
              alertEngine?.seedCurrentPrice(alert);
              return sendJson(res, 201, { alert, alerts: store.getAlerts() });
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
            const alert = await store.addAlert({
              symbol: (quote?.symbol || rawSymbol || rawInstId).toUpperCase().slice(0, 40),
              instrumentId: quote?.id || (rawInstId ? rawInstId.slice(0, 60) : null),
              label: (quote?.label || (typeof body.label === "string" ? body.label.trim() : rawSymbol)).slice(0, 80),
              op,
              threshold,
              raw: typeof body.raw === "string" ? body.raw.trim().slice(0, 120) : `${rawSymbol || rawInstId} ${op} ${threshold}`,
              cooldownMs: body.cooldownMs
            });
            alertEngine?.seedCurrentPrice(alert);
            return sendJson(res, 201, { alert, alerts: store.getAlerts() });
          }
          if (method === "PATCH") {
            const id = searchParams.get("id");
            if (!id) return sendJson(res, 400, { error: "缺少预警 id 参数" });
            const body = await readJsonBody(req);
            const alert = await store.rearmAlert(id, { cooldownMs: body.cooldownMs });
            alertEngine?.seedCurrentPrice(alert);
            return sendJson(res, 200, { alert, alerts: store.getAlerts() });
          }
          if (method === "DELETE") {
            const id = searchParams.get("id");
            const alerts = await store.deleteAlert(id);
            return sendJson(res, 200, { alerts });
          }
        }

        // ── Persistence: Reading Queue ──
        if (pathname === "/api/persist/reading-queue") {
          if (method === "GET") return sendJson(res, 200, { items: store.getReadingQueue() });
          if (method === "PUT") {
            const body = await readJsonBody(req);
            const items = await store.setReadingQueue(body.items);
            return sendJson(res, 200, { items });
          }
        }

        // ── Portfolios ──
        if (pathname === "/api/portfolios") {
          if (method === "GET") return sendJson(res, 200, { portfolios: store.getPortfolios() });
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
            resolveSymbol: (sym) => market.resolveExact(sym)
          });
          const snapshot = store.computePortfolioSnapshot(pfId, market);
          return sendJson(res, 200, { ...result, snapshot });
        }

        if (pathname.startsWith("/api/portfolios/") && pathname.endsWith("/tx")) {
          const parts = pathname.split("/");
          const pfId = parts[3];
          if (method === "POST") {
            const body = await readJsonBody(req);
            const quote = market.resolveExact(body.symbol);
            if (!quote) return unknownInstrumentResponse(res, String(body.symbol || ""));
            const result = await store.addTransaction(pfId, {
              ...body,
              symbol: quote.symbol,
              instrumentId: quote.id,
              label: quote.label
            });
            const snapshot = store.computePortfolioSnapshot(pfId, market);
            return sendJson(res, 201, { ...result, snapshot });
          }
          if (method === "DELETE") {
            const txId = searchParams.get("txId");
            await store.deleteTransaction(pfId, txId);
            const snapshot = store.computePortfolioSnapshot(pfId, market);
            return sendJson(res, 200, { snapshot });
          }
        }

        if (pathname === "/api/portfolio-snapshot" && method === "GET") {
          if (market.quotesById.size === 0) await market.refreshAll();
          const id = searchParams.get("id");
          const snapshot = store.computePortfolioSnapshot(id, market);
          return sendJson(res, 200, { snapshot, portfolios: store.getPortfolios() });
        }

        return sendJson(res, 404, { error: "API route not found", pathname });
      } catch (err) {
        const status = err.status || 500;
        if (status >= 500) {
          log.error("Unhandled API error", { pathname, method, status, err });
        } else {
          log.debug("API client error", { pathname, method, status, error: err.message });
        }
        return sendJson(res, status, { error: err.message || "Internal server error" });
      }
    }
  };
}
