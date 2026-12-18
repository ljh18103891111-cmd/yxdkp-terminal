/**
 * Pure formatting, precision, timezone, freshness, and keyboard-guard utilities.
 * Zero DOM dependencies — safe to import in browser ESM and Node unit tests.
 */

export const VALID_INTERVALS = Object.freeze(["1m", "5m", "15m", "1h", "4h", "1d", "1w"]);
export const VALID_THEMES = Object.freeze(["black-yellow", "black-red", "dark", "light"]);
export const VALID_DENSITIES = Object.freeze(["compact", "standard", "comfortable"]);
export const VALID_TZ_MODES = Object.freeze(["local", "utc"]);

export function decimalsFromTickSize(tickSize) {
  const n = Number(tickSize);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n >= 1) return 0;
  const s = n.toExponential(10);
  const m = s.match(/e([+-]\d+)$/i);
  if (!m) return null;
  const exp = Number(m[1]);
  const mantissa = s.slice(0, s.indexOf("e")).replace(/0+$/, "").replace(/\.$/, "");
  const fracDigits = mantissa.includes(".") ? mantissa.split(".")[1].length : 0;
  return Math.min(10, Math.max(0, -exp + fracDigits));
}

/**
 * Resolves display decimal precision for a quote or price.
 * Never rounds tiny positive numbers (e.g. 0.00000011) down to 0.
 */
export function resolvePricePrecision(val, precisionOrQuote = null) {
  let basePrec = null;
  if (precisionOrQuote && typeof precisionOrQuote === "object") {
    const fromTick = decimalsFromTickSize(precisionOrQuote.tickSize);
    if (fromTick != null) basePrec = fromTick;
    else if (Number.isInteger(precisionOrQuote.precision) && precisionOrQuote.precision >= 0) {
      basePrec = Math.min(10, precisionOrQuote.precision);
    }
  } else if (Number.isInteger(precisionOrQuote) && precisionOrQuote >= 0) {
    basePrec = Math.min(10, precisionOrQuote);
  }

  const n = Number(val);
  if (!Number.isFinite(n) || n === 0) {
    return basePrec != null ? basePrec : 2;
  }

  const abs = Math.abs(n);
  if (basePrec != null) {
    // Ensure a tiny positive number never rounds to zero at basePrec
    const minVisible = Math.pow(10, -basePrec);
    if (abs > 0 && abs < minVisible) {
      const needed = Math.min(10, Math.max(basePrec, Math.ceil(-Math.log10(abs)) + 2));
      return needed;
    }
    return basePrec;
  }

  if (abs >= 1000) return 2;
  if (abs >= 1) return 2;
  if (abs >= 0.01) return 4;
  if (abs >= 0.0001) return 6;
  return Math.min(10, Math.ceil(-Math.log10(abs)) + 2);
}

const groupedPriceFormats = [0, 1, 2].map((frac) =>
  new Intl.NumberFormat("en-US", { minimumFractionDigits: frac, maximumFractionDigits: frac })
);

/**
 * Formats a price cleanly using unified precision rules.
 * Preserves valid 0, renders null/undefined/NaN as "--", never uses scientific notation.
 */
export function fmtPrice(val, precisionOrQuote = 2) {
  if (val === null || val === undefined || val === "" || !Number.isFinite(Number(val))) return "--";
  const n = Number(val);
  const prec = resolvePricePrecision(n, precisionOrQuote);
  if (Math.abs(n) >= 1000) {
    const frac = Math.min(prec, 2);
    return groupedPriceFormats[frac].format(n);
  }
  return n.toFixed(prec);
}

/**
 * Computes chart priceFormat { type, precision, minMove } matching fmtPrice.
 */
export function chartPriceFormat(samplePrice, precisionOrQuote = 2) {
  const precision = resolvePricePrecision(samplePrice, precisionOrQuote);
  const minMove = Number(Math.pow(10, -precision).toFixed(precision));
  return { type: "price", precision, minMove: minMove > 0 ? minMove : 1e-8 };
}

/**
 * Semantic tone class: positive -> "up", negative -> "down", zero/null -> "neutral".
 */
export function valueTone(val) {
  if (val === null || val === undefined || val === "" || !Number.isFinite(Number(val))) return "neutral";
  const n = Number(val);
  if (n > 0) return "up";
  if (n < 0) return "down";
  return "neutral";
}

export function fmtPct(val, digits = 2, { showPlus = true } = {}) {
  if (val === null || val === undefined || val === "" || !Number.isFinite(Number(val))) return "--";
  const n = Number(val);
  if (Object.is(n, -0) || Math.abs(n) < Math.pow(10, -(digits + 2))) {
    return `${(0).toFixed(digits)}%`;
  }
  const sign = n > 0 ? (showPlus ? "+" : "") : "";
  return `${sign}${n.toFixed(digits)}%`;
}

/**
 * Formats USD currency placing minus/plus BEFORE "$": -$1,234.56 / +$412.80.
 * Supports compact vs full precision and Privacy Mode masking.
 */
export function fmtCurrency(val, {
  compact = false,
  signed = false,
  decimals = 2,
  privacy = false,
  currencySymbol = "$"
} = {}) {
  if (val === null || val === undefined || val === "" || !Number.isFinite(Number(val))) return "--";
  if (privacy) return "••••";
  const n = Number(val);
  const isZero = Math.abs(n) < 1e-12;
  const sign = isZero ? "" : (n < 0 ? "-" : (signed ? "+" : ""));
  const abs = Math.abs(n);

  if (compact) {
    if (abs >= 1e9) return `${sign}${currencySymbol}${(abs / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `${sign}${currencySymbol}${(abs / 1e6).toFixed(2)}M`;
    if (abs >= 1e4) return `${sign}${currencySymbol}${(abs / 1e3).toFixed(1)}K`;
    if (abs >= 1e3) return `${sign}${currencySymbol}${(abs / 1e3).toFixed(2)}K`;
    return `${sign}${currencySymbol}${abs.toFixed(decimals)}`;
  }

  return `${sign}${currencySymbol}${abs.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals
  })}`;
}

export function fmtUsd(val, opts = {}) {
  return fmtCurrency(val, { compact: true, decimals: 0, ...opts });
}

export function fmtQuantity(val) {
  if (val === null || val === undefined || val === "" || !Number.isFinite(Number(val))) return "--";
  const n = Number(val);
  if (Math.abs(n) >= 1000) return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (Math.abs(n) >= 100) return n.toFixed(1);
  if (Math.abs(n) >= 1) return Number(n.toFixed(4)).toString();
  return Number(n.toFixed(6)).toString();
}

export function fmtFunding(rate) {
  if (rate === null || rate === undefined || rate === "" || !Number.isFinite(Number(rate))) return "--";
  const pct = Number(rate) * 100;
  if (Math.abs(pct) < 1e-9) return "0.0000%";
  return `${pct > 0 ? "+" : ""}${pct.toFixed(4)}%`;
}

export function fmtFundingPair(rate, annualized, intervalHours = null) {
  if (rate === null || rate === undefined || !Number.isFinite(Number(rate))) return "--";
  const periodStr = fmtFunding(rate);
  const annNum = annualized != null && Number.isFinite(Number(annualized)) ? Number(annualized) : null;
  const ivTag = intervalHours ? `${intervalHours}H ` : "";
  if (annNum == null) return `${ivTag}当期 ${periodStr}`;
  const annStr = `${annNum > 0 ? "+" : ""}${annNum.toFixed(2)}%`;
  return `当期 ${periodStr} · 年化 ${annStr}`;
}

export function fmtCountdown(targetMs, nowMs = Date.now()) {
  if (!targetMs || !Number.isFinite(Number(targetMs))) return "--:--:--";
  const diff = Math.max(0, Math.floor((Number(targetMs) - nowMs) / 1000));
  const h = String(Math.floor(diff / 3600)).padStart(2, "0");
  const m = String(Math.floor((diff % 3600) / 60)).padStart(2, "0");
  const s = String(diff % 60).padStart(2, "0");
  return `${h}:${m}:${s}`;
}

/**
 * Formats HIGH / LOW consistently as High first, Low second ("24H 高 / 低").
 */
export function fmtHighLow(quote) {
  if (!quote) return "--";
  const hasHigh = quote.high !== null && quote.high !== undefined && Number.isFinite(Number(quote.high));
  const hasLow = quote.low !== null && quote.low !== undefined && Number.isFinite(Number(quote.low));
  if (!hasHigh && !hasLow) return "--";
  return `${hasHigh ? fmtPrice(quote.high, quote) : "--"} / ${hasLow ? fmtPrice(quote.low, quote) : "--"}`;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

/**
 * Unified timestamp formatter honoring display timezone ("local" | "utc").
 * For daily/weekly candle open dates (`preserveRawDay: true`), keeps raw UTC calendar date untouched.
 */
export function formatTimestamp(input, { tzMode = "local", style = "datetime", preserveRawDay = false } = {}) {
  if (input === null || input === undefined || input === "") return "--";
  const ms = typeof input === "number"
    ? (input < 1e12 ? input * 1000 : input)
    : Date.parse(String(input));
  if (!Number.isFinite(ms)) return "--";
  const d = new Date(ms);
  const useUtc = preserveRawDay || tzMode === "utc";

  const Y = useUtc ? d.getUTCFullYear() : d.getFullYear();
  const M = pad2((useUtc ? d.getUTCMonth() : d.getMonth()) + 1);
  const D = pad2(useUtc ? d.getUTCDate() : d.getDate());
  const h = pad2(useUtc ? d.getUTCHours() : d.getHours());
  const m = pad2(useUtc ? d.getUTCMinutes() : d.getMinutes());
  const s = pad2(useUtc ? d.getUTCSeconds() : d.getSeconds());

  if (style === "date" || preserveRawDay) return `${Y}-${M}-${D}`;
  if (style === "time") return `${h}:${m}:${s}`;
  if (style === "hm") return `${h}:${m}`;
  if (style === "mdhm") return `${M}-${D} ${h}:${m}`;
  if (style === "full") return `${Y}-${M}-${D} ${h}:${m}:${s}${useUtc ? " UTC" : ""}`;
  return `${Y}-${M}-${D} ${h}:${m}${useUtc ? " UTC" : ""}`;
}

export function getDisplayTzLabel(tzMode = "local") {
  if (tzMode === "utc") return "UTC";
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz || "本地时区";
  } catch {
    return "本地时区";
  }
}

export function timeAgo(iso, nowMs = Date.now()) {
  if (!iso) return "--";
  const ms = typeof iso === "number" ? iso : Date.parse(iso);
  if (!Number.isFinite(ms)) return "--";
  const mins = Math.max(0, Math.floor((nowMs - ms) / 60_000));
  if (mins < 1) return "刚刚";
  if (mins < 60) return `${mins}m前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h前`;
  return `${Math.floor(hrs / 24)}d前`;
}

/**
 * Evaluates source data freshness strictly from source timestamp / upstream status.
 * NEVER marks data as "live" solely because the local SSE socket is open.
 */
export function computeFreshness({
  asOf = null,
  status = null,
  localConnected = true,
  kind = "quote",
  nowMs = Date.now()
} = {}) {
  const thresholds = {
    quote: { liveMs: 15_000, delayedMs: 90_000 },
    micro: { liveMs: 12_000, delayedMs: 60_000 },
    news: { liveMs: 10 * 60_000, delayedMs: 30 * 60_000 },
    fx: { liveMs: 20 * 60_000, delayedMs: 24 * 60 * 60_000 }
  };
  const cfg = thresholds[kind] || thresholds.quote;
  const ts = typeof asOf === "number" ? asOf : (asOf ? Date.parse(asOf) : NaN);
  const validTs = Number.isFinite(ts) && ts > 0;
  const ageMs = validTs ? Math.max(0, nowMs - ts) : null;

  const normalizedExplicit = typeof status === "string" ? status.toLowerCase() : null;

  if (!localConnected && !validTs) {
    return { code: "offline", label: "断开", tone: "down", asOf: null, ageMs: null, detail: "本地服务未连接" };
  }
  if (normalizedExplicit === "offline") {
    return { code: "offline", label: "断开", tone: "down", asOf: validTs ? ts : null, ageMs, detail: "上游数据源不可达" };
  }
  if (!validTs && !normalizedExplicit) {
    return { code: "waiting", label: "等待数据", tone: "neutral", asOf: null, ageMs: null, detail: localConnected ? "本地已连通，等待上游首包" : "连接中" };
  }

  let code = normalizedExplicit && ["live", "delayed", "cached", "offline"].includes(normalizedExplicit)
    ? normalizedExplicit
    : "live";

  if (!localConnected) {
    code = validTs ? "cached" : "offline";
  } else if (validTs) {
    if (ageMs > cfg.delayedMs) {
      code = code === "offline" ? "offline" : "cached";
    } else if (ageMs > cfg.liveMs && code === "live") {
      code = "delayed";
    }
  }

  const meta = {
    live: { label: "实时", tone: "up", detail: "上游数据新鲜" },
    delayed: { label: "延迟", tone: "warn", detail: "上游刷新放缓或非实时频率" },
    cached: { label: "缓存", tone: "warn", detail: "显示最近一次有效缓存数据" },
    offline: { label: "断开", tone: "down", detail: "行情流断开" },
    waiting: { label: "等待数据", tone: "neutral", detail: "尚无有效源时间戳" }
  }[code];

  return {
    code,
    label: meta.label,
    tone: meta.tone,
    asOf: validTs ? ts : null,
    ageMs,
    detail: meta.detail
  };
}

/**
 * Extracts total perpetual contract count from C5 payloads (totalPerpetuals or universe.totalPerpetuals).
 */
export function resolveTotalPerpetuals(payload) {
  const raw = payload?.totalPerpetuals ?? payload?.universe?.totalPerpetuals ?? null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

export function formatSearchPlaceholder(totalPerpetuals, prefix = "搜索") {
  if (Number.isFinite(totalPerpetuals) && totalPerpetuals > 0) {
    return `${prefix}全部 ${totalPerpetuals} 币安永续合约`;
  }
  return `${prefix}全部合约`;
}

export function isImeComposing(ev) {
  return Boolean(ev && (ev.isComposing || ev.keyCode === 229 || ev.key === "Process"));
}

/**
 * Pure global shortcut guard.
 * Returns true if the event should NOT trigger global hotkeys (1-7, R, T, /, ?).
 */
export function shouldIgnoreGlobalShortcut(ev, activeEl = null, hasOpenModal = false) {
  if (!ev) return true;
  if (isImeComposing(ev)) return true;
  if (ev.metaKey || ev.ctrlKey || ev.altKey) return true;
  if (hasOpenModal) return true;
  const tag = String(activeEl?.tagName || "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (activeEl?.isContentEditable) return true;
  return false;
}

export function isMacPlatform(navigatorObj = typeof navigator !== "undefined" ? navigator : null) {
  const plat = String(navigatorObj?.platform || navigatorObj?.userAgentData?.platform || navigatorObj?.userAgent || "");
  return /mac|iphone|ipad/i.test(plat);
}

export function getShortcutModifierLabel(navigatorObj) {
  return isMacPlatform(navigatorObj) ? "⌘" : "Ctrl+";
}
