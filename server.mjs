/**
 * Yxdkp terminal — Mac Local Private Workstation Server
 * Zero external dependencies. Binds strictly to 127.0.0.1.
 */

import http from "node:http";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, gzipSync, constants as zlibConstants } from "node:zlib";

import { SECURITY_HEADERS, SourceHealthTracker, sendJson, validateRequestSecurity } from "./src/utils/http.mjs";
import { createLogger, setFaultLogPath } from "./src/utils/logger.mjs";
import { LocalStore } from "./src/storage/store.mjs";
import { BinanceMarketEngine } from "./src/binance/client.mjs";
import { NEWS_SOURCES, NewsAggregator, PUBLIC_NEWS_SOURCES } from "./src/news/aggregator.mjs";
import { EconomicCalendarFeed } from "./src/news/calendar.mjs";
import { AnalyticsEngine } from "./src/analytics/engine.mjs";
import { SignalJournal } from "./src/analytics/journal.mjs";
import { AlertEngine } from "./src/alerts/engine.mjs";
import { createApiRouter } from "./src/routes/api.mjs";

const log = createLogger("server");
const __dirname = resolve(fileURLToPath(import.meta.url), "..");
const PUBLIC_DIR = resolve(__dirname, "public");
const VENDOR_DIR = resolve(PUBLIC_DIR, "vendor");
const COMPRESSIBLE_EXTS = new Set([".html", ".js", ".mjs", ".css", ".json", ".svg", ".webmanifest"]);
const MIN_COMPRESS_BYTES = 512;
const PKG = JSON.parse(readFileSync(resolve(__dirname, "package.json"), "utf8"));
export const APP_VERSION = PKG.version || "0.0.0";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json; charset=utf-8"
};

export async function createServer({
  port = Number(process.env.PORT || 4180),
  host = "127.0.0.1",
  dataDir = resolve(__dirname, process.env.YXDKP_DATA_DIR || "data"),
  autoPoll = true,
  fetchImpl,
  webSocketFactory,
  notifyImpl,
  clock = () => Date.now()
} = {}) {
  const startedAt = clock();
  setFaultLogPath(resolve(dataDir, "fault-log.jsonl"));

  const health = new SourceHealthTracker();
  const store = new LocalStore(dataDir);
  await store.init();

  const market = new BinanceMarketEngine({
    healthTracker: health,
    clock,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(webSocketFactory ? { webSocketFactory } : {})
  });
  const clientNewsSources = [
    ...NEWS_SOURCES,
    ...PUBLIC_NEWS_SOURCES.filter((source) => !NEWS_SOURCES.some((existing) => existing.id === source.id))
  ];
  const news = new NewsAggregator({
    store,
    healthTracker: health,
    clock,
    ...(fetchImpl ? { fetchImpl } : {}),
    sources: clientNewsSources,
    translate: true,
    translateSummaries: true,
    maxItems: 240,
    retainFailedForMs: 48 * 60 * 60_000
  });
  await news.init();

  const calendar = new EconomicCalendarFeed({
    healthTracker: health,
    ...(fetchImpl ? { fetchImpl } : {})
  });
  const signalJournal = new SignalJournal(dataDir);
  await signalJournal.init();
  const analytics = new AnalyticsEngine({
    marketEngine: market,
    newsAggregator: news,
    calendarFeed: calendar,
    signalJournal,
    store,
    clock
  });
  const alertEngine = new AlertEngine({
    market,
    store,
    clock,
    ...(notifyImpl ? { notifyImpl } : {})
  });
  alertEngine.start();
  const api = createApiRouter({
    market,
    news,
    analytics,
    store,
    health,
    alertEngine,
    signalJournal,
    startedAt,
    version: APP_VERSION
  });

  if (autoPoll) {
    market.startPolling(2_500);
    news.refresh().catch((err) => log.warn("Initial news refresh failed", { err }));
    const newsTimer = setInterval(() => news.refresh().catch((err) => log.warn("Periodic news refresh failed", { err })), 3 * 60_000);
    newsTimer.unref?.();
    market.once("stop-all", () => clearInterval(newsTimer));
    calendar.startPolling(30 * 60_000);
    analytics.startSignalScheduler({ checkIntervalMs: 5 * 60_000, runImmediate: false });
  }

  const staticCache = new Map();

  async function loadStaticAsset(target, targetInfo) {
    const cached = staticCache.get(target);
    if (cached && cached.mtimeMs === targetInfo.mtimeMs && cached.size === targetInfo.size) {
      return cached;
    }
    const content = await readFile(target);
    const ext = extname(target).toLowerCase();
    const mimeType = MIME_TYPES[ext] || "application/octet-stream";
    const etag = `"${crypto.createHash("sha256").update(content).digest("hex").slice(0, 16)}"`;
    const isVendor = target.startsWith(VENDOR_DIR + sep);
    const compressible = COMPRESSIBLE_EXTS.has(ext) && content.length >= MIN_COMPRESS_BYTES;
    const entry = {
      mtimeMs: targetInfo.mtimeMs,
      size: targetInfo.size,
      content,
      etag,
      mimeType,
      isVendor,
      br: compressible
        ? brotliCompressSync(content, {
            params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 }
          })
        : null,
      gzip: compressible ? gzipSync(content, { level: 6 }) : null
    };
    staticCache.set(target, entry);
    return entry;
  }

  function etagMatches(ifNoneMatch, etag) {
    if (!ifNoneMatch) return false;
    const norm = (v) => v.trim().replace(/^W\//i, "");
    const target = norm(etag);
    return String(ifNoneMatch)
      .split(",")
      .some((part) => {
        const cleaned = norm(part);
        return cleaned === "*" || cleaned === target;
      });
  }

  const server = http.createServer(async (req, res) => {
    const activePort = server.address()?.port || port;
    let reqUrl;
    try {
      reqUrl = new URL(req.url || "/", `http://${host}:${activePort}`);
    } catch {
      res.writeHead(400, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Bad Request");
    }

    const isApi = reqUrl.pathname.startsWith("/api/");
    const secCheck = validateRequestSecurity(req, activePort, isApi);
    if (!secCheck.ok) {
      log.warn("Blocked insecure request", {
        status: secCheck.status,
        reason: secCheck.error,
        method: req.method,
        path: reqUrl.pathname,
        host: req.headers?.host,
        origin: req.headers?.origin
      });
      if (isApi) {
        return sendJson(res, secCheck.status, { error: secCheck.error });
      }
      res.writeHead(secCheck.status, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
      return res.end(secCheck.error);
    }

    if (isApi) {
      return api.handle(req, res, reqUrl);
    }

    let relPath;
    try {
      relPath = decodeURIComponent(reqUrl.pathname);
    } catch {
      res.writeHead(400, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Bad Request");
    }
    if (relPath === "/") relPath = "/index.html";
    const fullPath = resolve(PUBLIC_DIR, "." + relPath);
    if (!fullPath.startsWith(PUBLIC_DIR + sep) && fullPath !== PUBLIC_DIR) {
      res.writeHead(403, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Forbidden");
    }

    try {
      const info = await stat(fullPath);
      const target = info.isDirectory() ? resolve(fullPath, "index.html") : fullPath;
      const targetInfo = target === fullPath ? info : await stat(target);
      const asset = await loadStaticAsset(target, targetInfo);
      const cacheControl = asset.isVendor ? "public, max-age=31536000, immutable" : "no-cache";
      const baseHeaders = {
        ...SECURITY_HEADERS,
        "Content-Type": asset.mimeType,
        "Cache-Control": cacheControl,
        ETag: asset.etag,
        Vary: "Accept-Encoding"
      };

      if (etagMatches(req.headers["if-none-match"], asset.etag)) {
        res.writeHead(304, baseHeaders);
        return res.end();
      }

      const acceptEncoding = String(req.headers["accept-encoding"] || "");
      let payload = asset.content;
      if (asset.br && /\bbr\b/i.test(acceptEncoding)) {
        payload = asset.br;
        baseHeaders["Content-Encoding"] = "br";
      } else if (asset.gzip && /\bgzip\b/i.test(acceptEncoding)) {
        payload = asset.gzip;
        baseHeaders["Content-Encoding"] = "gzip";
      }
      baseHeaders["Content-Length"] = String(payload.length);

      res.writeHead(200, baseHeaders);
      if (req.method === "HEAD") return res.end();
      res.end(payload);
    } catch {
      res.writeHead(404, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
    }
  });

  let closingPromise = null;
  return {
    server,
    market,
    news,
    analytics,
    signalJournal,
    calendar,
    store,
    health,
    alertEngine,
    setBackgroundMode(isBackground) {
      market.setBackgroundMode(Boolean(isBackground));
    },
    listen() {
      return new Promise((resolveListen) => {
        server.listen(port, host, () => {
          const addr = server.address();
          resolveListen({ host, port: addr.port });
        });
      });
    },
    async close({ timeoutMs = 5_000 } = {}) {
      if (closingPromise) return closingPromise;
      closingPromise = (async () => {
        alertEngine.stop();
        analytics.stopSignalScheduler();
        analytics.cancelAllScanJobs();
        market.stopPolling();
        market.emit("stop-all");
        calendar.stopPolling();
        await news.flushTranslations().catch((err) => log.warn("Translation flush during close failed", { err }));
        await signalJournal.flush().catch((err) => log.warn("Signal journal flush during close failed", { err }));
        await store.flushAll().catch((err) => log.warn("Store flush during close failed", { err }));
        api.close();

        const serverClose = new Promise((resolveClose) => {
          if (!server.listening) return resolveClose();
          server.close(() => resolveClose());
          server.closeAllConnections?.();
        });

        let timer;
        const timeout = new Promise((resolveTimeout) => {
          timer = setTimeout(() => {
            log.warn("Server close timed out; forcing connection teardown", { timeoutMs });
            server.closeAllConnections?.();
            resolveTimeout();
          }, timeoutMs);
          timer.unref?.();
        });
        await Promise.race([serverClose, timeout]);
        clearTimeout(timer);
      })();
      return closingPromise;
    }
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let shuttingDown = false;
  let instance = null;

  const shutdown = async (exitCode = 0, signal = "SIGTERM") => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info("Shutting down server", { signal, exitCode });
    const forceTimer = setTimeout(() => {
      log.error("Graceful shutdown exceeded 5s timeout, forcing exit");
      process.exit(exitCode || 1);
    }, 5_000);
    forceTimer.unref?.();
    try {
      if (instance) await instance.close({ timeoutMs: 4_500 });
    } catch (err) {
      log.error("Error during graceful shutdown", { err });
    }
    clearTimeout(forceTimer);
    process.exit(exitCode);
  };

  process.on("unhandledRejection", (reason) => {
    log.error("Unhandled promise rejection", { reason: reason instanceof Error ? reason.stack || reason.message : String(reason) });
  });
  process.on("uncaughtException", (err) => {
    log.error("Uncaught exception", { err, stack: err?.stack });
    shutdown(1, "uncaughtException");
  });

  instance = await createServer();
  const { host, port } = await instance.listen();
  log.info("Server started", { url: `http://${host}:${port}`, version: APP_VERSION });
  console.log(`\n  [Yxdkp terminal v${APP_VERSION}] Running privately at http://${host}:${port}`);
  console.log(`  Primary feed: Binance Perpetual Futures (PERPETUAL + TRADIFI_PERPETUAL)`);
  console.log(`  Press Ctrl+C to stop.\n`);

  process.on("SIGINT", () => shutdown(0, "SIGINT"));
  process.on("SIGTERM", () => shutdown(0, "SIGTERM"));
}
