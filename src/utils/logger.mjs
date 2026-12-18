/**
 * Lightweight zero-dependency structured logger with levels, ISO timestamps,
 * secret/ledger redaction, and optional fault log recording (A6.4).
 * Controlled via LOG_LEVEL env var (debug | info | warn | error | silent).
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

const LEVELS = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 99
});

const SENSITIVE_KEYS = new Set([
  "password",
  "passwd",
  "pwd",
  "secret",
  "token",
  "authorization",
  "cookie",
  "proxyurl",
  "proxy_url",
  "credentials",
  "transactions",
  "portfolios",
  "positions",
  "ledger"
]);

export function redactSensitiveString(raw) {
  const s = String(raw ?? "");
  // Redact user:pass@ in URLs (e.g. http://user:secret@127.0.0.1:7897 -> http://***:***@127.0.0.1:7897)
  return s
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s]+)@/g, "$1***:***@")
    .replace(/(password|passwd|token|authorization)\s*[:=]\s*([^\s,;]+)/gi, "$1=***");
}

export function sanitizeLogMeta(meta) {
  if (meta === undefined || meta === null) return meta;
  if (meta instanceof Error) {
    return redactSensitiveString(meta.message);
  }
  if (typeof meta === "string") {
    return redactSensitiveString(meta);
  }
  if (Array.isArray(meta)) {
    return meta.slice(0, 20).map((item) => sanitizeLogMeta(item));
  }
  if (typeof meta === "object") {
    const out = {};
    for (const [k, v] of Object.entries(meta)) {
      if (v === undefined) continue;
      if (SENSITIVE_KEYS.has(k.toLowerCase())) {
        out[k] = "[REDACTED]";
      } else if (v instanceof Error) {
        out[k] = redactSensitiveString(v.message);
      } else if (typeof v === "string") {
        out[k] = redactSensitiveString(v);
      } else if (typeof v === "object" && v !== null) {
        out[k] = sanitizeLogMeta(v);
      } else {
        out[k] = v;
      }
    }
    return out;
  }
  return meta;
}

let faultLogFilePath = null;
const faultRingBuffer = [];
const MAX_FAULT_RING = 200;

export function setFaultLogPath(filePath) {
  faultLogFilePath = filePath || null;
}

export function recordFaultEntry({ module, level = "error", reason }) {
  const entry = {
    ts: new Date().toISOString(),
    module: String(module || "app").slice(0, 40),
    level: String(level || "error"),
    reason: redactSensitiveString(String(reason || "")).slice(0, 240)
  };
  faultRingBuffer.push(entry);
  if (faultRingBuffer.length > MAX_FAULT_RING) {
    faultRingBuffer.splice(0, faultRingBuffer.length - MAX_FAULT_RING);
  }
  if (faultLogFilePath) {
    try {
      const dir = dirname(faultLogFilePath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      appendFileSync(faultLogFilePath, JSON.stringify(entry) + "\n", { encoding: "utf8", mode: 0o600 });
    } catch {}
  }
  return entry;
}

export function getRecentFaultLogs(limit = 50) {
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), MAX_FAULT_RING);
  if (faultRingBuffer.length > 0) {
    return faultRingBuffer.slice(-safeLimit).reverse();
  }
  if (faultLogFilePath && existsSync(faultLogFilePath)) {
    try {
      const lines = readFileSync(faultLogFilePath, "utf8").split(/\r?\n/).filter(Boolean);
      return lines.slice(-safeLimit).reverse().map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      }).filter(Boolean);
    } catch {}
  }
  return [];
}

function resolveThreshold() {
  const raw = String(process.env.LOG_LEVEL || "info").trim().toLowerCase();
  return LEVELS[raw] ?? LEVELS.info;
}

function serializeMeta(meta) {
  if (meta === undefined || meta === null) return "";
  const safe = sanitizeLogMeta(meta);
  if (typeof safe === "string") {
    return ` error=${JSON.stringify(safe)}`;
  }
  if (typeof safe === "object") {
    const parts = [];
    for (const [k, v] of Object.entries(safe)) {
      if (v === undefined) continue;
      if (typeof v === "string") {
        parts.push(`${k}=${JSON.stringify(v)}`);
      } else {
        try {
          parts.push(`${k}=${JSON.stringify(v)}`);
        } catch {
          parts.push(`${k}=[unserializable]`);
        }
      }
    }
    return parts.length ? " " + parts.join(" ") : "";
  }
  return ` ${String(safe)}`;
}

export function createLogger(scope = "app") {
  const emit = (level, msg, meta) => {
    const safeMsg = redactSensitiveString(msg);
    if (level === "warn" || level === "error") {
      const metaReason = meta instanceof Error
        ? meta.message
        : typeof meta === "object" && meta?.err
          ? (meta.err instanceof Error ? meta.err.message : String(meta.err))
          : "";
      recordFaultEntry({
        module: scope,
        level,
        reason: metaReason ? `${safeMsg}: ${metaReason}` : safeMsg
      });
    }
    if (LEVELS[level] < resolveThreshold()) return;
    const ts = new Date().toISOString();
    const line = `[${ts}] [${level.toUpperCase()}] [${scope}] ${safeMsg}${serializeMeta(meta)}`;
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  };

  return {
    debug: (msg, meta) => emit("debug", msg, meta),
    info: (msg, meta) => emit("info", msg, meta),
    warn: (msg, meta) => emit("warn", msg, meta),
    error: (msg, meta) => emit("error", msg, meta)
  };
}

export const logger = createLogger("yxdkp");
