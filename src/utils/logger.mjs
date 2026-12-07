/**
 * Lightweight zero-dependency structured logger with levels and ISO timestamps.
 * Controlled via LOG_LEVEL env var (debug | info | warn | error | silent).
 */

const LEVELS = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 99
});

function resolveThreshold() {
  const raw = String(process.env.LOG_LEVEL || "info").trim().toLowerCase();
  return LEVELS[raw] ?? LEVELS.info;
}

function serializeMeta(meta) {
  if (meta === undefined || meta === null) return "";
  if (meta instanceof Error) {
    return ` error=${JSON.stringify(meta.message)}`;
  }
  if (typeof meta === "object") {
    const parts = [];
    for (const [k, v] of Object.entries(meta)) {
      if (v === undefined) continue;
      if (v instanceof Error) {
        parts.push(`${k}=${JSON.stringify(v.message)}`);
      } else if (typeof v === "string") {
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
  return ` ${String(meta)}`;
}

export function createLogger(scope = "app") {
  const emit = (level, msg, meta) => {
    if (LEVELS[level] < resolveThreshold()) return;
    const ts = new Date().toISOString();
    const line = `[${ts}] [${level.toUpperCase()}] [${scope}] ${msg}${serializeMeta(meta)}`;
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
