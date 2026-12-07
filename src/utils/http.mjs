/**
 * Resilient HTTP fetch, circuit breaker, single-flight coalescing,
 * and standard JSON/SSE response helpers.
 */

export class CircuitBreaker {
  constructor({ threshold = 3, cooldownMs = 60_000 } = {}) {
    this.threshold = threshold;
    this.cooldownMs = cooldownMs;
    this.state = new Map();
  }

  isOpen(key, now = Date.now()) {
    const entry = this.state.get(key);
    if (!entry) return false;
    if (entry.failures < this.threshold) return false;
    if (now - entry.openedAt >= this.cooldownMs) {
      // half-open: allow one probe
      return false;
    }
    return true;
  }

  recordSuccess(key) {
    this.state.delete(key);
  }

  recordFailure(key, now = Date.now()) {
    const entry = this.state.get(key) || { failures: 0, openedAt: 0 };
    entry.failures += 1;
    if (entry.failures >= this.threshold) entry.openedAt = now;
    this.state.set(key, entry);
  }

  snapshot() {
    const out = {};
    for (const [k, v] of this.state.entries()) {
      out[k] = { ...v, open: this.isOpen(k) };
    }
    return out;
  }
}

export class SingleFlight {
  constructor() {
    this.inflight = new Map();
  }

  run(key, fn) {
    if (this.inflight.has(key)) return this.inflight.get(key);
    const p = Promise.resolve()
      .then(fn)
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }
}

export class SourceHealthTracker {
  constructor() {
    this.entries = new Map();
  }

  register(id, meta = {}) {
    if (!this.entries.has(id)) {
      this.entries.set(id, {
        id,
        name: meta.name || id,
        group: meta.group || "market",
        kind: meta.kind || "market",
        priority: meta.priority || "primary",
        ok: false,
        hits: 0,
        misses: 0,
        errorCount: 0,
        consecutiveErrors: 0,
        latencyMs: null,
        lastSuccess: null,
        lastError: null,
        lastErrorMsg: null,
        freshnessMs: meta.freshnessMs || 180_000,
        meta: {}
      });
    }
  }

  setMeta(id, patch = {}, regMeta = {}) {
    this.register(id, regMeta);
    const e = this.entries.get(id);
    e.meta = { ...(e.meta || {}), ...patch };
  }

  markSuccess(id, latencyMs, meta = {}) {
    this.register(id, meta);
    const e = this.entries.get(id);
    e.ok = true;
    e.hits += 1;
    e.consecutiveErrors = 0;
    if (latencyMs != null) e.latencyMs = Math.round(latencyMs);
    e.lastSuccess = new Date().toISOString();
    e.lastErrorMsg = null;
  }

  markFailure(id, error, latencyMs = null, meta = {}) {
    this.register(id, meta);
    const e = this.entries.get(id);
    e.ok = false;
    e.misses += 1;
    e.errorCount += 1;
    e.consecutiveErrors += 1;
    if (latencyMs != null) e.latencyMs = Math.round(latencyMs);
    e.lastError = new Date().toISOString();
    e.lastErrorMsg = String(error?.message || error || "unknown error").slice(0, 180);
  }

  list(now = Date.now()) {
    return Array.from(this.entries.values()).map((e) => {
      const ageMs = e.lastSuccess ? Math.max(0, now - Date.parse(e.lastSuccess)) : null;
      const fresh = ageMs != null && ageMs <= e.freshnessMs;
      return {
        ...e,
        ageMs,
        fresh,
        stale: !fresh
      };
    });
  }

  errorSummary() {
    let totalErrors = 0;
    const bySource = {};
    for (const e of this.entries.values()) {
      totalErrors += e.errorCount;
      if (e.errorCount > 0) {
        bySource[e.id] = {
          errorCount: e.errorCount,
          consecutiveErrors: e.consecutiveErrors,
          lastError: e.lastError,
          lastErrorMsg: e.lastErrorMsg
        };
      }
    }
    return { totalErrors, bySource };
  }
}

let defaultFetchImpl = null;

export function setDefaultFetchImpl(fn) {
  defaultFetchImpl = typeof fn === "function" ? fn : null;
}

export function getDefaultFetchImpl() {
  return defaultFetchImpl || globalThis.fetch;
}

export async function fetchWithTimeout(url, { timeoutMs = 8000, headers = {}, method = "GET", body, fetchImpl } = {}) {
  const impl = fetchImpl || getDefaultFetchImpl();
  const res = await impl(url, {
    method,
    body,
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      "User-Agent": "YxdkpTerminal/1.0 (Desktop; local-private)",
      Accept: "application/json, text/xml, application/xml, */*",
      ...headers
    }
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} for ${url}`);
    err.status = res.status;
    err.headers = res.headers;
    err.retryAfter = res.headers?.get?.("retry-after") ?? null;
    err.usedWeight1m = res.headers?.get?.("x-mbx-used-weight-1m") ?? null;
    throw err;
  }
  return res;
}

export async function fetchJsonWithMeta(url, opts = {}) {
  const res = await fetchWithTimeout(url, opts);
  const data = await res.json();
  return { data, status: res.status, headers: res.headers };
}

export async function fetchJson(url, opts = {}) {
  const res = await fetchWithTimeout(url, opts);
  return res.json();
}

export async function fetchText(url, opts = {}) {
  const res = await fetchWithTimeout(url, opts);
  return res.text();
}

export const SECURITY_HEADERS = Object.freeze({
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff"
});

export function safeUrl(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return parsed.href;
  } catch {
    return "";
  }
}

export function isAllowedHost(hostHeader, port) {
  if (!hostHeader || typeof hostHeader !== "string") return false;
  const normalized = hostHeader.trim().toLowerCase();
  const p = Number(port);
  if (!Number.isFinite(p) || p <= 0) return false;
  if (normalized === `127.0.0.1:${p}` || normalized === `localhost:${p}`) return true;
  if (p === 80 && (normalized === "127.0.0.1" || normalized === "localhost")) return true;
  return false;
}

export function isAllowedOrigin(originHeader, port) {
  if (!originHeader || typeof originHeader !== "string") return false;
  const normalized = originHeader.trim().toLowerCase();
  const p = Number(port);
  if (!Number.isFinite(p) || p <= 0) return false;
  if (normalized === `http://127.0.0.1:${p}` || normalized === `http://localhost:${p}`) return true;
  if (p === 80 && (normalized === "http://127.0.0.1" || normalized === "http://localhost")) return true;
  return false;
}

export function hasJsonContentType(req) {
  const raw = String(req?.headers?.["content-type"] || "");
  const mediaType = raw.split(";")[0].trim().toLowerCase();
  return mediaType === "application/json";
}

export function validateRequestSecurity(req, activePort, isApi = false, publicOrigin = null) {
  if (!isAllowedHost(req.headers?.host, activePort)) {
    return { ok: false, status: 403, error: "Forbidden Host header" };
  }
  const method = String(req.method || "GET").toUpperCase();
  const secFetchSite = String(req.headers?.["sec-fetch-site"] || "").trim().toLowerCase();
  const secFetchMode = String(req.headers?.["sec-fetch-mode"] || "").trim().toLowerCase();
  const origin = req.headers?.origin;

  if (method !== "GET" && method !== "HEAD") {
    if (secFetchSite === "cross-site") {
      return { ok: false, status: 403, error: "Cross-site request rejected" };
    }
    if (origin !== undefined && !isAllowedOrigin(origin, activePort)) {
      return { ok: false, status: 403, error: "Forbidden Origin header" };
    }
    if (!hasJsonContentType(req)) {
      return { ok: false, status: 415, error: "Unsupported Media Type: Content-Type must be application/json" };
    }
  } else if (isApi) {
    if (secFetchSite === "cross-site" && secFetchMode !== "navigate") {
      return { ok: false, status: 403, error: "Cross-site API request rejected" };
    }
    if (origin !== undefined && origin !== publicOrigin && !isAllowedOrigin(origin, activePort)) {
      return { ok: false, status: 403, error: "Forbidden Origin header" };
    }
  }
  return { ok: true };
}

export function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders
  });
  res.end(body);
}

export async function readJsonBody(req, maxBytes = 256 * 1024) {
  if (!hasJsonContentType(req)) {
    const err = new Error("Unsupported Media Type: Content-Type must be application/json");
    err.status = 415;
    throw err;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error("Request body too large");
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error("Invalid JSON body");
    err.status = 400;
    throw err;
  }
}
