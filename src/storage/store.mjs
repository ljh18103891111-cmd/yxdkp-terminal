/**
 * Atomic JSON local persistence for Yxdkp terminal (Mac private data/).
 * Manages portfolios, ledger validation/import/recovery, valuation & historical PnL,
 * alerts/history/preferences, pinned instruments & watchlist groups, reading queue,
 * news preferences, scan history, and translation/news caches.
 */

import { existsSync } from "node:fs";
import { copyFile, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { basename, resolve } from "node:path";
import crypto from "node:crypto";
import { createLogger } from "../utils/logger.mjs";
import { safeUrl } from "../utils/http.mjs";

const log = createLogger("store");

export const DEFAULT_PINS = Object.freeze(["bitcoin", "ethereum", "xauusd", "nvda", "spx", "cl-f"]);
export const MAX_PINS = 60;
export const MAX_ALERTS = 100;
export const MAX_READING_QUEUE = 80;
export const MAX_ALERT_HISTORY = 500;
export const MAX_SCAN_HISTORY = 50;
export const DEFAULT_ALERT_PREFERENCES = Object.freeze({
  osNotifyEnabled: true,
  soundEnabled: true,
  desktopBannerEnabled: true,
  repeatDefault: false,
  defaultCooldownMs: 0
});
export const DEFAULT_NEWS_PREFERENCES = Object.freeze({
  subscriptions: [],
  mutedSources: [],
  readIds: [],
  lastVisitedAt: null
});

export function cleanFloat(val, maxDecimals = 8) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return null;
  const n = Number(val);
  if (Math.abs(n) < 1e-11) return 0;
  return Number(n.toFixed(maxDecimals));
}

export function isValidCalendarDate(raw) {
  const s = String(raw || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
}

export function resolveTimeZone(tz) {
  const fallback = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  if (!tz || typeof tz !== "string") return fallback;
  const trimmed = tz.trim();
  if (!trimmed) return fallback;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed }).format(new Date());
    return trimmed;
  } catch {
    return fallback;
  }
}

export function getCalendarDateInTimeZone(nowMs = Date.now(), timeZone = resolveTimeZone()) {
  const tz = resolveTimeZone(timeZone);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date(nowMs));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

export function getDayStartEpochMs(dateStr, timeZone = resolveTimeZone()) {
  if (!isValidCalendarDate(dateStr)) return null;
  const tz = resolveTimeZone(timeZone);
  const [y, m, d] = dateStr.split("-").map(Number);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  });
  const targetUtc = Date.UTC(y, m - 1, d, 0, 0, 0);
  let guess = targetUtc;
  for (let i = 0; i < 3; i++) {
    const parts = Object.fromEntries(fmt.formatToParts(new Date(guess)).map((p) => [p.type, p.value]));
    const asUtc = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour) % 24,
      Number(parts.minute),
      Number(parts.second)
    );
    const diff = asUtc - targetUtc;
    if (diff === 0) break;
    guess -= diff;
  }
  return guess;
}

export async function atomicWriteJson(filePath, data) {
  const dir = resolve(filePath, "..");
  if (!existsSync(dir)) await mkdir(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  const handle = await open(tmp, "w", 0o600);
  let closed = false;
  const closeOnce = async () => {
    if (closed) return;
    closed = true;
    try { await handle.close(); } catch {}
  };
  try {
    const content = typeof data === "string" ? data : JSON.stringify(data, null, 2);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await closeOnce();
    await rename(tmp, filePath);
  } catch (err) {
    await closeOnce();
    try { await unlink(tmp); } catch {}
    throw err;
  }
}

async function safeReadJson(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback;
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    log.warn("Failed to read JSON file, using fallback", { filePath, err });
    return fallback;
  }
}

function validateStorePayload(storeKey, data) {
  if (storeKey === "portfolios") {
    return (
      Array.isArray(data) &&
      data.length > 0 &&
      data.every((p) => p && typeof p === "object" && typeof p.id === "string" && p.id.trim() && Array.isArray(p.transactions))
    );
  }
  if (storeKey === "alerts") {
    return Array.isArray(data) || (data && typeof data === "object" && Array.isArray(data.alerts));
  }
  if (storeKey === "pins") {
    return Array.isArray(data) || (data && typeof data === "object" && Array.isArray(data.pins));
  }
  if (storeKey === "readingQueue") {
    return Array.isArray(data) || (data && typeof data === "object" && Array.isArray(data.items));
  }
  if (storeKey === "alertHistory") {
    return Array.isArray(data) || (data && typeof data === "object" && Array.isArray(data.items));
  }
  if (storeKey === "alertPreferences" || storeKey === "newsPreferences") {
    return Boolean(data && typeof data === "object" && !Array.isArray(data));
  }
  if (storeKey === "scanHistory") {
    return Array.isArray(data) || (data && typeof data === "object" && Array.isArray(data.runs));
  }
  return data !== undefined;
}

function summarizeStoreData(storeKey, data) {
  if (storeKey === "portfolios" && Array.isArray(data)) {
    const txCount = data.reduce((sum, p) => sum + (Array.isArray(p.transactions) ? p.transactions.length : 0), 0);
    return { portfolioCount: data.length, txCount };
  }
  if (storeKey === "alerts") {
    const list = Array.isArray(data) ? data : data?.alerts || [];
    return { alertCount: list.length };
  }
  if (storeKey === "pins") {
    const list = Array.isArray(data) ? data : data?.pins || [];
    const groups = !Array.isArray(data) && Array.isArray(data?.groups) ? data.groups.length : 0;
    return { pinCount: list.length, groupCount: groups };
  }
  if (storeKey === "readingQueue") {
    const list = Array.isArray(data) ? data : data?.items || [];
    return { itemCount: list.length };
  }
  return {};
}

async function inspectJsonFile(filePath, storeKey) {
  if (!existsSync(filePath)) {
    return { status: "missing", data: null, error: null };
  }
  try {
    const raw = await readFile(filePath, "utf8");
    if (!raw.trim()) {
      return { status: "corrupt", data: null, error: "文件为空" };
    }
    const parsed = JSON.parse(raw);
    if (!validateStorePayload(storeKey, parsed)) {
      return { status: "corrupt", data: null, error: "数据结构无效" };
    }
    return { status: "ok", data: parsed, error: null };
  } catch (err) {
    return { status: "corrupt", data: null, error: err?.message || "JSON 解析失败" };
  }
}

export function parsePortfolioCsvDetailed(csvText) {
  const text = String(csvText || "").replace(/^\uFEFF/, "").trim();
  if (!text) return { ok: false, error: "CSV 内容为空", rows: [] };
  const rawRows = [];
  let cur = [];
  let field = "";
  let inQuotes = false;
  let lineNo = 1;
  let rowStartLine = 1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n") lineNo += 1;
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      cur.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      cur.push(field);
      field = "";
      if (cur.some((c) => c.trim() !== "")) {
        rawRows.push({ lineNumber: rowStartLine, cols: cur });
      }
      cur = [];
      lineNo += 1;
      rowStartLine = lineNo;
    } else {
      field += ch;
    }
  }
  cur.push(field);
  if (cur.some((c) => c.trim() !== "")) {
    rawRows.push({ lineNumber: rowStartLine, cols: cur });
  }
  if (rawRows.length < 2) {
    return { ok: false, error: "CSV 缺少表头或有效数据行", rows: [] };
  }

  const header = rawRows[0].cols.map((h) => h.trim().toLowerCase());
  const col = (name) => header.indexOf(name);
  const iDate = col("date");
  const iSymbol = col("symbol");
  const iType = col("type");
  const iQty = col("qty");
  const iPrice = col("price");
  const iNotes = col("notes");
  const iLabel = col("label");
  const iId = col("id");
  const iInstId = col("instrumentid");
  const iFutSym = col("futuressymbol");

  if (iSymbol < 0 || iType < 0 || iQty < 0 || iPrice < 0) {
    return { ok: false, error: "CSV 缺少必需列（需包含 symbol, type, qty, price，建议包含 date）", rows: [] };
  }

  const out = [];
  for (let r = 1; r < rawRows.length; r++) {
    const { lineNumber, cols } = rawRows[r];
    const qtyRaw = (cols[iQty] ?? "").trim();
    const priceRaw = (cols[iPrice] ?? "").trim();
    out.push({
      rowNumber: r,
      lineNumber,
      id: iId >= 0 ? (cols[iId] || "").trim() : "",
      instrumentId: iInstId >= 0 ? (cols[iInstId] || "").trim() : "",
      futuresSymbol: iFutSym >= 0 ? (cols[iFutSym] || "").trim() : "",
      date: iDate >= 0 ? (cols[iDate] || "").trim() : "",
      symbol: (cols[iSymbol] || "").trim(),
      type: (cols[iType] || "").trim(),
      qty: qtyRaw === "" ? NaN : Number(qtyRaw),
      price: priceRaw === "" ? NaN : Number(priceRaw),
      notes: iNotes >= 0 ? (cols[iNotes] || "").trim() : "",
      label: iLabel >= 0 ? (cols[iLabel] || "").trim() : ""
    });
  }
  return { ok: true, error: null, rows: out };
}

export function parsePortfolioCsv(csvText) {
  const parsed = parsePortfolioCsvDetailed(csvText);
  return parsed.ok ? parsed.rows : [];
}

function makeCapacityError(resourceName, limit, current) {
  const err = new Error(`${resourceName}数量已达上限（${limit} 条），当前 ${current} 条；请先移除旧记录或指定替换项`);
  err.status = 409;
  err.code = "CAPACITY_EXCEEDED";
  err.details = { resource: resourceName, limit, current };
  return err;
}

export class LocalStore {
  constructor(dataDir, { atomicWriteImpl = atomicWriteJson } = {}) {
    this.dataDir = resolve(dataDir);
    this._atomicWriteJson = atomicWriteImpl;
    this.paths = {
      portfolios: resolve(this.dataDir, "portfolios.json"),
      alerts: resolve(this.dataDir, "alerts.json"),
      alertHistory: resolve(this.dataDir, "alert-history.json"),
      alertPreferences: resolve(this.dataDir, "alert-preferences.json"),
      pins: resolve(this.dataDir, "pins.json"),
      readingQueue: resolve(this.dataDir, "reading-queue.json"),
      newsPreferences: resolve(this.dataDir, "news-preferences.json"),
      scanHistory: resolve(this.dataDir, "scan-history.json"),
      translations: resolve(this.dataDir, "translations.json"),
      newsCache: resolve(this.dataDir, "news-cache.json")
    };
    this.writeQueues = new Map();
    this._seqCounter = 0;
    this._lastTimestampMs = 0;
    this.storageStatus = {};
    this.state = {
      portfolios: [],
      alerts: [],
      alertHistory: [],
      alertPreferences: { ...DEFAULT_ALERT_PREFERENCES },
      pins: [...DEFAULT_PINS],
      watchlistGroups: [],
      readingQueue: [],
      newsPreferences: { ...DEFAULT_NEWS_PREFERENCES },
      scanHistory: []
    };
  }

  _nextMonotonicMeta(providedCreatedAt = null) {
    const now = Date.now();
    this._lastTimestampMs = Math.max(now, this._lastTimestampMs + 1);
    this._seqCounter += 1;
    return {
      createdAt: providedCreatedAt || new Date(this._lastTimestampMs).toISOString(),
      seq: this._seqCounter
    };
  }

  _defaultPortfolios() {
    return [
      {
        id: "default-main",
        name: "主交易组合",
        createdAt: new Date().toISOString(),
        transactions: []
      }
    ];
  }

  async init() {
    if (!existsSync(this.dataDir)) await mkdir(this.dataDir, { recursive: true });
    const [pfRes, alRes, alHistRes, alPrefRes, pinsRes, rqRes, newsPrefRes, scanHistRes] = await Promise.all([
      inspectJsonFile(this.paths.portfolios, "portfolios"),
      inspectJsonFile(this.paths.alerts, "alerts"),
      inspectJsonFile(this.paths.alertHistory, "alertHistory"),
      inspectJsonFile(this.paths.alertPreferences, "alertPreferences"),
      inspectJsonFile(this.paths.pins, "pins"),
      inspectJsonFile(this.paths.readingQueue, "readingQueue"),
      inspectJsonFile(this.paths.newsPreferences, "newsPreferences"),
      inspectJsonFile(this.paths.scanHistory, "scanHistory")
    ]);

    const recordStatus = (key, res) => {
      this.storageStatus[key] = {
        status: res.status,
        path: this.paths[key],
        error: res.error,
        detectedAt: res.status === "corrupt" ? new Date().toISOString() : null
      };
      if (res.status === "corrupt") {
        log.warn("Detected corrupted store file; preserving original file on disk", {
          store: key,
          filePath: this.paths[key],
          error: res.error
        });
      }
    };

    recordStatus("portfolios", pfRes);
    recordStatus("alerts", alRes);
    recordStatus("alertHistory", alHistRes);
    recordStatus("alertPreferences", alPrefRes);
    recordStatus("pins", pinsRes);
    recordStatus("readingQueue", rqRes);
    recordStatus("newsPreferences", newsPrefRes);
    recordStatus("scanHistory", scanHistRes);

    if (pfRes.status === "ok" && Array.isArray(pfRes.data) && pfRes.data.length > 0) {
      this.state.portfolios = pfRes.data.map((pf) => ({
        ...pf,
        transactions: Array.isArray(pf.transactions) ? pf.transactions.map((t) => ({ ...t })) : []
      }));
    } else {
      // Never write defaults back over a corrupt file on startup!
      this.state.portfolios = this._defaultPortfolios();
    }

    if (alRes.status === "ok") {
      const list = Array.isArray(alRes.data?.alerts) ? alRes.data.alerts : Array.isArray(alRes.data) ? alRes.data : [];
      this.state.alerts = list.map((a) => this._normalizeAlert(a));
    } else {
      this.state.alerts = [];
    }

    if (alHistRes.status === "ok") {
      const list = Array.isArray(alHistRes.data?.items) ? alHistRes.data.items : Array.isArray(alHistRes.data) ? alHistRes.data : [];
      this.state.alertHistory = list.slice(0, MAX_ALERT_HISTORY);
    } else {
      this.state.alertHistory = [];
    }

    if (alPrefRes.status === "ok") {
      this.state.alertPreferences = this._normalizeAlertPreferences(alPrefRes.data);
    } else {
      this.state.alertPreferences = { ...DEFAULT_ALERT_PREFERENCES };
    }

    if (pinsRes.status === "ok") {
      const pinsList = Array.isArray(pinsRes.data?.pins) ? pinsRes.data.pins : Array.isArray(pinsRes.data) ? pinsRes.data : [];
      this.state.pins = pinsList.map((x) => String(x).trim()).filter(Boolean);
      this.state.watchlistGroups = !Array.isArray(pinsRes.data) && Array.isArray(pinsRes.data?.groups)
        ? this._sanitizeWatchlistGroups(pinsRes.data.groups)
        : [];
    } else {
      this.state.pins = [...DEFAULT_PINS];
      this.state.watchlistGroups = [];
    }

    if (rqRes.status === "ok") {
      const list = Array.isArray(rqRes.data?.items) ? rqRes.data.items : Array.isArray(rqRes.data) ? rqRes.data : [];
      this.state.readingQueue = this._sanitizeReadingQueue(list);
    } else {
      this.state.readingQueue = [];
    }

    if (newsPrefRes.status === "ok") {
      this.state.newsPreferences = this._normalizeNewsPreferences(newsPrefRes.data);
    } else {
      this.state.newsPreferences = { ...DEFAULT_NEWS_PREFERENCES };
    }

    if (scanHistRes.status === "ok") {
      const list = Array.isArray(scanHistRes.data?.runs) ? scanHistRes.data.runs : Array.isArray(scanHistRes.data) ? scanHistRes.data : [];
      this.state.scanHistory = list.slice(0, MAX_SCAN_HISTORY);
    } else {
      this.state.scanHistory = [];
    }
  }

  _enqueue(key, fn) {
    const prev = this.writeQueues.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    this.writeQueues.set(key, next);
    return next;
  }

  async flushAll() {
    await Promise.allSettled(Array.from(this.writeQueues.values()));
  }

  async backupDailyRolling(filePath, storeKey = null, now = Date.now()) {
    try {
      if (!existsSync(filePath)) return false;
      // Never poison .bak.1 with a corrupted primary file!
      const raw = await readFile(filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (storeKey && !validateStorePayload(storeKey, parsed)) {
        return false;
      }

      const today = new Date(now).toISOString().slice(0, 10);
      const bak1 = `${filePath}.bak.1`;
      const bak2 = `${filePath}.bak.2`;
      const bak3 = `${filePath}.bak.3`;

      if (existsSync(bak1)) {
        const st = await stat(bak1);
        const bak1Day = new Date(st.mtimeMs).toISOString().slice(0, 10);
        if (bak1Day === today) return false;
      }

      if (existsSync(bak2)) await copyFile(bak2, bak3);
      if (existsSync(bak1)) await copyFile(bak1, bak2);
      await copyFile(filePath, bak1);
      return true;
    } catch (err) {
      log.warn("Rolling backup skipped or failed", { filePath, err });
      return false;
    }
  }

  async _preserveCorruptBeforeWrite(storeKey, filePath) {
    if (this.storageStatus[storeKey]?.status !== "corrupt") return;
    if (!existsSync(filePath)) return;
    try {
      const quarantine = `${filePath}.corrupt.${Date.now()}.bak`;
      await copyFile(filePath, quarantine);
      this.storageStatus[storeKey].quarantinePath = quarantine;
    } catch (err) {
      log.warn("Failed to quarantine corrupt file before write", { storeKey, filePath, err });
    }
  }

  async _writeWithBackup(queueKey, filePath, data, { backup = true } = {}) {
    if (backup) {
      await this._preserveCorruptBeforeWrite(queueKey, filePath);
      await this.backupDailyRolling(filePath, queueKey);
    }
    await this._atomicWriteJson(filePath, data);
    if (this.storageStatus[queueKey]) {
      this.storageStatus[queueKey] = {
        status: "ok",
        path: filePath,
        error: null,
        detectedAt: null
      };
    }
  }

  // ── Storage Health & Backup Recovery (A1.4 & A6.4) ──
  getStorageHealth() {
    const out = {};
    for (const [k, v] of Object.entries(this.storageStatus)) {
      out[k] = { ...v };
    }
    return out;
  }

  async getStorageBackups(storeKeys = ["portfolios", "alerts", "pins", "readingQueue"]) {
    const result = {};
    for (const key of storeKeys) {
      const filePath = this.paths[key];
      if (!filePath) continue;
      const currentCheck = await inspectJsonFile(filePath, key);
      const backups = [];
      for (const slot of ["bak.1", "bak.2", "bak.3"]) {
        const bakPath = `${filePath}.${slot}`;
        if (!existsSync(bakPath)) continue;
        try {
          const st = await stat(bakPath);
          const check = await inspectJsonFile(bakPath, key);
          backups.push({
            slot,
            filename: basename(bakPath),
            path: bakPath,
            mtime: new Date(st.mtimeMs).toISOString(),
            size: st.size,
            valid: check.status === "ok",
            error: check.error,
            summary: check.status === "ok" ? summarizeStoreData(key, check.data) : null
          });
        } catch (err) {
          backups.push({
            slot,
            filename: basename(bakPath),
            path: bakPath,
            mtime: null,
            size: 0,
            valid: false,
            error: err?.message || "无法读取备份",
            summary: null
          });
        }
      }
      result[key] = {
        store: key,
        status: currentCheck.status,
        path: filePath,
        error: currentCheck.error,
        recoverable: backups.some((b) => b.valid),
        backups
      };
    }
    return result;
  }

  async restoreBackup(storeKey, backupSlot, { confirm = false } = {}) {
    if (confirm !== true) {
      const err = new Error("恢复备份需要明确用户确认 (confirm=true)");
      err.status = 400;
      throw err;
    }
    const allowedStores = new Set(["portfolios", "alerts", "pins", "readingQueue"]);
    if (!allowedStores.has(storeKey)) {
      const err = new Error(`不支持恢复的存储模块：${storeKey}`);
      err.status = 400;
      throw err;
    }
    const allowedSlots = new Set(["bak.1", "bak.2", "bak.3"]);
    if (!allowedSlots.has(backupSlot)) {
      const err = new Error(`无效的备份槽位：${backupSlot}`);
      err.status = 400;
      throw err;
    }
    const filePath = this.paths[storeKey];
    const bakPath = `${filePath}.${backupSlot}`;
    const check = await inspectJsonFile(bakPath, storeKey);
    if (check.status !== "ok") {
      const err = new Error(`所选备份不可用（${backupSlot}）：${check.error || "文件不存在"}`);
      err.status = 400;
      throw err;
    }

    return this._enqueue(storeKey, async () => {
      let quarantinePath = null;
      if (existsSync(filePath)) {
        quarantinePath = `${filePath}.pre-restore.${Date.now()}.bak`;
        await copyFile(filePath, quarantinePath);
      }
      await this._atomicWriteJson(filePath, check.data);

      // Reload state for the restored store
      if (storeKey === "portfolios") {
        this.state.portfolios = check.data.map((pf) => ({
          ...pf,
          transactions: Array.isArray(pf.transactions) ? pf.transactions.map((t) => ({ ...t })) : []
        }));
      } else if (storeKey === "alerts") {
        const list = Array.isArray(check.data?.alerts) ? check.data.alerts : check.data;
        this.state.alerts = list.map((a) => this._normalizeAlert(a));
      } else if (storeKey === "pins") {
        const list = Array.isArray(check.data?.pins) ? check.data.pins : check.data;
        this.state.pins = list.map((x) => String(x).trim()).filter(Boolean);
        this.state.watchlistGroups = !Array.isArray(check.data) && Array.isArray(check.data?.groups)
          ? this._sanitizeWatchlistGroups(check.data.groups)
          : [];
      } else if (storeKey === "readingQueue") {
        const list = Array.isArray(check.data?.items) ? check.data.items : check.data;
        this.state.readingQueue = this._sanitizeReadingQueue(list);
      }

      this.storageStatus[storeKey] = {
        status: "ok",
        path: filePath,
        error: null,
        detectedAt: null
      };

      return {
        ok: true,
        store: storeKey,
        restoredFrom: backupSlot,
        quarantinePath,
        summary: summarizeStoreData(storeKey, check.data)
      };
    });
  }

  // ── Pins & Watchlist Groups (A7 & C5) ──
  getPins() {
    return [...this.state.pins];
  }

  getDefaultPins() {
    return [...DEFAULT_PINS];
  }

  getPinLimits() {
    return {
      maxPins: MAX_PINS,
      currentPins: this.state.pins.length,
      remainingPins: Math.max(0, MAX_PINS - this.state.pins.length)
    };
  }

  _sanitizeWatchlistGroups(groups) {
    if (!Array.isArray(groups)) return [];
    const out = [];
    const seen = new Set();
    for (let i = 0; i < groups.length && out.length < 24; i++) {
      const g = groups[i];
      if (!g || typeof g !== "object") continue;
      const id = String(g.id || `grp-${i + 1}`).trim().slice(0, 40);
      const name = String(g.name || "").trim().slice(0, 40);
      if (!id || !name || seen.has(id)) continue;
      seen.add(id);
      const color = typeof g.color === "string" ? g.color.trim().slice(0, 24) : "#F6C945";
      const rawItems = Array.isArray(g.items) ? g.items : (Array.isArray(g.symbols) ? g.symbols : []);
      const items = Array.from(
        new Set(rawItems.map((x) => String(x || "").trim()).filter(Boolean))
      ).slice(0, MAX_PINS);
      out.push({
        id,
        name,
        color,
        order: Number.isFinite(Number(g.order)) ? Number(g.order) : out.length,
        items,
        symbols: items
      });
    }
    return out.sort((a, b) => a.order - b.order);
  }

  getWatchlistGroups() {
    return this.state.watchlistGroups.map((g) => ({ ...g, items: [...g.items] }));
  }

  async setWatchlistGroups(groups) {
    const cleanGroups = this._sanitizeWatchlistGroups(groups);
    return this._enqueue("pins", async () => {
      const payload = { pins: [...this.state.pins], groups: cleanGroups };
      await this._writeWithBackup("pins", this.paths.pins, payload);
      this.state.watchlistGroups = cleanGroups;
      return this.getWatchlistGroups();
    });
  }

  async setPins(pins) {
    const clean = Array.from(new Set((Array.isArray(pins) ? pins : []).map((x) => String(x).trim()).filter(Boolean)));
    if (clean.length > MAX_PINS) {
      throw makeCapacityError("自选", MAX_PINS, clean.length);
    }
    return this._enqueue("pins", async () => {
      const payload = { pins: clean, groups: this.state.watchlistGroups };
      await this._writeWithBackup("pins", this.paths.pins, payload);
      this.state.pins = clean;
      return [...clean];
    });
  }

  async addPin(id, { replaceId = null } = {}) {
    const cleanId = String(id || "").trim();
    if (!cleanId) return this.getPins();
    return this._enqueue("pins", async () => {
      if (this.state.pins.includes(cleanId)) return [...this.state.pins];
      let next;
      if (this.state.pins.length >= MAX_PINS) {
        const cleanReplace = replaceId ? String(replaceId).trim() : "";
        const replaceIdx = cleanReplace ? this.state.pins.indexOf(cleanReplace) : -1;
        if (replaceIdx >= 0) {
          next = [...this.state.pins];
          next[replaceIdx] = cleanId;
        } else {
          throw makeCapacityError("自选", MAX_PINS, this.state.pins.length);
        }
      } else {
        next = [...this.state.pins, cleanId];
      }
      const payload = { pins: next, groups: this.state.watchlistGroups };
      await this._writeWithBackup("pins", this.paths.pins, payload);
      this.state.pins = next;
      return [...next];
    });
  }

  async removePin(id) {
    const cleanId = String(id || "").trim();
    if (!cleanId) return this.getPins();
    return this.setPins(this.state.pins.filter((x) => x !== cleanId));
  }

  async resetPins() {
    return this.setPins([...DEFAULT_PINS]);
  }

  async togglePin(id, opts = {}) {
    const cleanId = String(id || "").trim();
    if (!cleanId) return this.getPins();
    if (this.state.pins.includes(cleanId)) {
      return this.removePin(cleanId);
    }
    return this.addPin(cleanId, opts);
  }

  // ── Alerts, History & Preferences (A3 & A7) ──
  _normalizeAlert(alert) {
    const rawStatus = String(alert?.status || "").trim().toLowerCase();
    const triggered = Boolean(alert?.triggered || rawStatus === "triggered");
    const status = rawStatus === "paused"
      ? "paused"
      : rawStatus === "triggered" || triggered
        ? "triggered"
        : "armed";
    const cooldownMs = Number.isFinite(Number(alert?.cooldownMs)) && Number(alert.cooldownMs) >= 0 ? Number(alert.cooldownMs) : 0;
    const repeat = alert?.repeat === true || cooldownMs > 0 && alert?.repeat !== false;
    return {
      id: alert.id || crypto.randomUUID().slice(0, 8),
      symbol: String(alert.symbol || alert.label || "").trim(),
      instrumentId: alert.instrumentId || null,
      label: String(alert.label || alert.symbol || "").trim(),
      op: alert.op || ">",
      threshold: Number(alert.threshold),
      raw: alert.raw || "",
      createdAt: alert.createdAt || new Date().toISOString(),
      status,
      triggered: status === "triggered",
      triggeredAt: alert.triggeredAt || null,
      triggerPrice: alert.triggerPrice != null && Number.isFinite(Number(alert.triggerPrice)) ? Number(alert.triggerPrice) : null,
      triggerCount: Number.isFinite(Number(alert?.triggerCount)) ? Number(alert.triggerCount) : (triggered ? 1 : 0),
      cooldownMs,
      repeat
    };
  }

  getAlerts() {
    return this.state.alerts.map((a) => ({ ...a }));
  }

  getAlertLimits() {
    return {
      maxAlerts: MAX_ALERTS,
      currentAlerts: this.state.alerts.length,
      remainingAlerts: Math.max(0, MAX_ALERTS - this.state.alerts.length)
    };
  }

  async setAlerts(alerts) {
    const raw = Array.isArray(alerts) ? alerts : [];
    if (raw.length > MAX_ALERTS) {
      throw makeCapacityError("预警", MAX_ALERTS, raw.length);
    }
    const clean = raw.map((a) => this._normalizeAlert(a));
    return this._enqueue("alerts", async () => {
      await this._writeWithBackup("alerts", this.paths.alerts, { alerts: clean });
      this.state.alerts = clean;
      return this.getAlerts();
    });
  }

  async addAlert(alert, { replaceId = null } = {}) {
    return this._enqueue("alerts", async () => {
      const prefs = this.state.alertPreferences;
      const item = this._normalizeAlert({
        ...alert,
        repeat: alert.repeat !== undefined ? Boolean(alert.repeat) : Boolean(prefs.repeatDefault),
        cooldownMs: alert.cooldownMs !== undefined ? alert.cooldownMs : prefs.defaultCooldownMs,
        status: "armed",
        triggered: false,
        triggeredAt: null,
        triggerPrice: null,
        triggerCount: 0,
        createdAt: new Date().toISOString()
      });

      let next;
      if (this.state.alerts.length >= MAX_ALERTS) {
        const cleanReplace = replaceId ? String(replaceId).trim() : "";
        const idx = cleanReplace ? this.state.alerts.findIndex((a) => a.id === cleanReplace) : -1;
        if (idx >= 0) {
          next = [...this.state.alerts];
          next.splice(idx, 1);
          next = [item, ...next];
        } else {
          throw makeCapacityError("预警", MAX_ALERTS, this.state.alerts.length);
        }
      } else {
        next = [item, ...this.state.alerts];
      }

      await this._writeWithBackup("alerts", this.paths.alerts, { alerts: next });
      this.state.alerts = next;
      return { ...item };
    });
  }

  async markAlertTriggered(id, { triggeredAt = new Date().toISOString(), triggerPrice = null } = {}) {
    return this._enqueue("alerts", async () => {
      const idx = this.state.alerts.findIndex((a) => a.id === id);
      if (idx === -1) return null;
      const existing = this.state.alerts[idx];
      const updated = {
        ...existing,
        status: "triggered",
        triggered: true,
        triggeredAt,
        triggerPrice: triggerPrice != null && Number.isFinite(Number(triggerPrice)) ? Number(triggerPrice) : null,
        triggerCount: (existing.triggerCount || 0) + 1
      };
      const next = [...this.state.alerts];
      next[idx] = updated;
      await this._writeWithBackup("alerts", this.paths.alerts, { alerts: next });
      this.state.alerts = next;
      return { ...updated };
    });
  }

  async rearmAlert(id, { cooldownMs, repeat, status } = {}) {
    return this._enqueue("alerts", async () => {
      const idx = this.state.alerts.findIndex((a) => a.id === id);
      if (idx === -1) {
        const err = new Error(`预警不存在：${id}`);
        err.status = 404;
        throw err;
      }
      const existing = this.state.alerts[idx];
      const nextCooldown =
        cooldownMs !== undefined && Number.isFinite(Number(cooldownMs)) && Number(cooldownMs) >= 0
          ? Number(cooldownMs)
          : existing.cooldownMs || 0;
      const nextRepeat = repeat !== undefined ? Boolean(repeat) : existing.repeat;
      const nextStatus = status === "paused" ? "paused" : "armed";
      const updated = {
        ...existing,
        status: nextStatus,
        triggered: false,
        cooldownMs: nextCooldown,
        repeat: nextRepeat
      };
      const next = [...this.state.alerts];
      next[idx] = updated;
      await this._writeWithBackup("alerts", this.paths.alerts, { alerts: next });
      this.state.alerts = next;
      return { ...updated };
    });
  }

  async deleteAlert(id) {
    return this._enqueue("alerts", async () => {
      const next = this.state.alerts.filter((a) => a.id !== id);
      await this._writeWithBackup("alerts", this.paths.alerts, { alerts: next });
      this.state.alerts = next;
      return this.getAlerts();
    });
  }

  getAlertHistory({ alertId = "", symbol = "", limit = 100 } = {}) {
    let list = this.state.alertHistory;
    if (alertId) list = list.filter((h) => h.alertId === alertId);
    if (symbol) {
      const s = String(symbol).trim().toUpperCase();
      list = list.filter((h) => String(h.symbol || "").toUpperCase() === s || String(h.instrumentId || "").toUpperCase() === s);
    }
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), MAX_ALERT_HISTORY);
    return list.slice(0, safeLimit).map((h) => ({ ...h }));
  }

  async appendAlertHistory(record) {
    return this._enqueue("alertHistory", async () => {
      const entry = {
        id: record.id || crypto.randomUUID().slice(0, 10),
        alertId: record.alertId || null,
        symbol: record.symbol || "",
        instrumentId: record.instrumentId || null,
        label: record.label || record.symbol || "",
        op: record.op || "",
        threshold: record.threshold ?? null,
        prevValue: record.prevValue ?? null,
        triggerPrice: record.triggerPrice ?? null,
        metricValue: record.metricValue ?? null,
        triggeredAt: record.triggeredAt || new Date().toISOString(),
        message: record.message || "",
        notification: record.notification || null
      };
      const next = [entry, ...this.state.alertHistory].slice(0, MAX_ALERT_HISTORY);
      await this._writeWithBackup("alertHistory", this.paths.alertHistory, { items: next }, { backup: false });
      this.state.alertHistory = next;
      return { ...entry };
    });
  }

  _normalizeAlertPreferences(raw) {
    const osRaw = raw?.osNotifyEnabled !== undefined ? raw.osNotifyEnabled : raw?.desktop;
    const soundRaw = raw?.soundEnabled !== undefined ? raw.soundEnabled : raw?.sound;
    const bannerRaw = raw?.desktopBannerEnabled !== undefined ? raw.desktopBannerEnabled : raw?.toast;
    return {
      osNotifyEnabled: osRaw !== undefined ? Boolean(osRaw) : DEFAULT_ALERT_PREFERENCES.osNotifyEnabled,
      soundEnabled: soundRaw !== undefined ? Boolean(soundRaw) : DEFAULT_ALERT_PREFERENCES.soundEnabled,
      desktopBannerEnabled: bannerRaw !== undefined ? Boolean(bannerRaw) : DEFAULT_ALERT_PREFERENCES.desktopBannerEnabled,
      repeatDefault: raw?.repeatDefault !== undefined ? Boolean(raw.repeatDefault) : DEFAULT_ALERT_PREFERENCES.repeatDefault,
      defaultCooldownMs: Number.isFinite(Number(raw?.defaultCooldownMs)) && Number(raw.defaultCooldownMs) >= 0
        ? Number(raw.defaultCooldownMs)
        : DEFAULT_ALERT_PREFERENCES.defaultCooldownMs
    };
  }

  isAlertPreferencesPersisted() {
    return this.storageStatus.alertPreferences?.status === "ok";
  }

  getAlertPreferences() {
    return { ...this.state.alertPreferences };
  }

  async setAlertPreferences(patch) {
    return this._enqueue("alertPreferences", async () => {
      const next = this._normalizeAlertPreferences({ ...this.state.alertPreferences, ...(patch || {}) });
      await this._writeWithBackup("alertPreferences", this.paths.alertPreferences, next, { backup: false });
      this.state.alertPreferences = next;
      return { ...next };
    });
  }

  // ── Reading Queue & News Preferences (A7) ──
  getReadingQueue() {
    return this.state.readingQueue.map((item) => ({ ...item }));
  }

  _sanitizeReadingQueue(items) {
    if (!Array.isArray(items)) return [];
    const clean = [];
    const seen = new Set();
    for (const raw of items) {
      if (!raw || typeof raw !== "object") continue;
      const id = typeof raw.id === "string" ? raw.id.trim().slice(0, 120) : "";
      const title = typeof raw.title === "string" ? raw.title.trim().slice(0, 300) : "";
      if (!id || !title || seen.has(id)) continue;
      seen.add(id);
      const link = typeof raw.link === "string" ? safeUrl(raw.link).slice(0, 1000) : "";
      const sourceName = typeof raw.sourceName === "string" ? raw.sourceName.trim().slice(0, 100) : "";
      const publishedAt = typeof raw.publishedAt === "string" ? raw.publishedAt.trim().slice(0, 64) : "";
      clean.push({ id, title, link, sourceName, publishedAt });
      if (clean.length >= MAX_READING_QUEUE) break;
    }
    return clean;
  }

  async setReadingQueue(items) {
    const clean = this._sanitizeReadingQueue(items);
    return this._enqueue("readingQueue", async () => {
      await this._writeWithBackup("readingQueue", this.paths.readingQueue, { items: clean });
      this.state.readingQueue = clean;
      return this.getReadingQueue();
    });
  }

  _normalizeNewsPreferences(raw) {
    const subs = [];
    const seenSub = new Set();
    for (const s of Array.isArray(raw?.subscriptions) ? raw.subscriptions : []) {
      if (!s || typeof s !== "object") continue;
      const keyword = String(s.keyword || "").trim().slice(0, 80);
      if (!keyword) continue;
      const id = String(s.id || `sub-${crypto.createHash("sha1").update(keyword.toLowerCase()).digest("hex").slice(0, 8)}`).trim();
      if (seenSub.has(id)) continue;
      seenSub.add(id);
      const groups = Array.isArray(s.groups) ? s.groups.map((g) => String(g).trim()).filter(Boolean) : [];
      subs.push({ id, keyword, groups, enabled: s.enabled !== false });
      if (subs.length >= 40) break;
    }
    const mutedSources = Array.from(
      new Set((Array.isArray(raw?.mutedSources) ? raw.mutedSources : []).map((s) => String(s || "").trim()).filter(Boolean))
    ).slice(0, 100);
    const readIds = Array.from(
      new Set((Array.isArray(raw?.readIds) ? raw.readIds : []).map((s) => String(s || "").trim()).filter(Boolean))
    ).slice(-500);
    return {
      subscriptions: subs,
      mutedSources,
      readIds,
      lastVisitedAt: typeof raw?.lastVisitedAt === "string" ? raw.lastVisitedAt : null
    };
  }

  getNewsPreferences() {
    return {
      ...this.state.newsPreferences,
      subscriptions: this.state.newsPreferences.subscriptions.map((s) => ({ ...s, groups: [...s.groups] })),
      mutedSources: [...this.state.newsPreferences.mutedSources],
      readIds: [...this.state.newsPreferences.readIds]
    };
  }

  async setNewsPreferences(patch) {
    return this._enqueue("newsPreferences", async () => {
      const next = this._normalizeNewsPreferences({ ...this.state.newsPreferences, ...(patch || {}) });
      await this._writeWithBackup("newsPreferences", this.paths.newsPreferences, next, { backup: false });
      this.state.newsPreferences = next;
      return this.getNewsPreferences();
    });
  }

  // ── Scan History (A5 Batch ④) ──
  getScanHistory(limit = 20) {
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), MAX_SCAN_HISTORY);
    return this.state.scanHistory.slice(0, safeLimit).map((r) => ({ ...r }));
  }

  async appendScanHistory(runRecord) {
    return this._enqueue("scanHistory", async () => {
      const next = [runRecord, ...this.state.scanHistory].slice(0, MAX_SCAN_HISTORY);
      await this._writeWithBackup("scanHistory", this.paths.scanHistory, { runs: next }, { backup: false });
      this.state.scanHistory = next;
      return runRecord;
    });
  }

  // ── Portfolios & Ledger Integrity (A1) ──
  getPortfolios() {
    return this.state.portfolios.map((p) => ({
      ...p,
      transactions: (p.transactions || []).map((t) => ({ ...t }))
    }));
  }

  getHeldSymbols() {
    const wanted = new Set();
    for (const pf of this.state.portfolios) {
      const qtyByKey = new Map();
      const targetByKey = new Map();
      for (const tx of this._sortChronological(pf.transactions || [])) {
        const key = this._txPositionKey(tx, pf.transactions || []);
        const prev = qtyByKey.get(key) || 0;
        const nextQty = tx.type === "buy" ? prev + tx.qty : Math.max(0, prev - tx.qty);
        qtyByKey.set(key, nextQty);
        targetByKey.set(key, tx.instrumentId || tx.futuresSymbol || tx.symbol);
      }
      for (const [key, qty] of qtyByKey.entries()) {
        if (qty > 1e-10 && targetByKey.get(key)) {
          wanted.add(targetByKey.get(key));
        }
      }
    }
    return Array.from(wanted);
  }

  async createPortfolio(name) {
    const cleanName = String(name || "").trim().slice(0, 40) || `组合 ${this.state.portfolios.length + 1}`;
    return this._enqueue("portfolios", async () => {
      const pf = {
        id: crypto.randomUUID().slice(0, 10),
        name: cleanName,
        createdAt: new Date().toISOString(),
        transactions: []
      };
      const nextPortfolios = [...this.state.portfolios, pf];
      await this._writeWithBackup("portfolios", this.paths.portfolios, nextPortfolios);
      this.state.portfolios = nextPortfolios;
      return { ...pf, transactions: [] };
    });
  }

  async deletePortfolio(id) {
    return this._enqueue("portfolios", async () => {
      if (this.state.portfolios.length <= 1) {
        const err = new Error("至少保留一个组合");
        err.status = 400;
        throw err;
      }
      if (!this.state.portfolios.some((p) => p.id === id)) {
        const err = new Error(`组合不存在：${id}`);
        err.status = 404;
        throw err;
      }
      const nextPortfolios = this.state.portfolios.filter((p) => p.id !== id);
      await this._writeWithBackup("portfolios", this.paths.portfolios, nextPortfolios);
      this.state.portfolios = nextPortfolios;
      return this.getPortfolios();
    });
  }

  _buildSymbolIdInferenceMap(transactions, resolveSymbol = null) {
    // Helps legacy txs (instrumentId == null) share key with canonical id when unambiguous,
    // while keeping two contracts with distinct instrumentIds strictly separate!
    const idsBySymbol = new Map();
    for (const tx of transactions || []) {
      const sym = String(tx.symbol || "").trim().toUpperCase();
      if (!sym) continue;
      if (!idsBySymbol.has(sym)) idsBySymbol.set(sym, new Set());
      if (tx.instrumentId) {
        idsBySymbol.get(sym).add(String(tx.instrumentId).trim().toLowerCase());
      } else if (tx.futuresSymbol) {
        idsBySymbol.get(sym).add(String(tx.futuresSymbol).trim().toLowerCase());
      }
    }
    const singleIdBySymbol = new Map();
    for (const [sym, set] of idsBySymbol.entries()) {
      if (set.size === 1) {
        singleIdBySymbol.set(sym, Array.from(set)[0]);
      } else if (set.size === 0 && typeof resolveSymbol === "function") {
        const q = resolveSymbol(sym);
        if (q?.id) singleIdBySymbol.set(sym, String(q.id).trim().toLowerCase());
      }
    }
    return singleIdBySymbol;
  }

  _txPositionKey(tx, allTransactions = null, resolveSymbol = null, inferenceMap = null) {
    if (tx?.instrumentId) return `id:${String(tx.instrumentId).trim().toLowerCase()}`;
    if (tx?.futuresSymbol) return `id:${String(tx.futuresSymbol).trim().toLowerCase()}`;
    const sym = String(tx?.symbol || "").trim().toUpperCase();
    const map = inferenceMap || (allTransactions ? this._buildSymbolIdInferenceMap(allTransactions, resolveSymbol) : null);
    if (map && map.has(sym)) return `id:${map.get(sym)}`;
    if (typeof resolveSymbol === "function") {
      const q = resolveSymbol(sym);
      if (q?.id) return `id:${String(q.id).trim().toLowerCase()}`;
    }
    return `sym:${sym}`;
  }

  _sortChronological(transactions) {
    return (transactions || [])
      .map((tx, idx) => ({ tx, idx }))
      .sort((a, b) => {
        const da = String(a.tx.date || "");
        const db = String(b.tx.date || "");
        if (da !== db) return da.localeCompare(db);
        const ca = String(a.tx.createdAt || "");
        const cb = String(b.tx.createdAt || "");
        if (ca !== cb) return ca.localeCompare(cb);
        const sa = Number.isFinite(Number(a.tx.seq)) ? Number(a.tx.seq) : null;
        const sb = Number.isFinite(Number(b.tx.seq)) ? Number(b.tx.seq) : null;
        if (sa !== null && sb !== null && sa !== sb) return sa - sb;
        // Preserve original sequence when timestamps match
        return a.idx - b.idx;
      })
      .map((x) => x.tx);
  }

  _validateNoOversell(transactions, { resolveSymbol = null, contextAction = "", targetTx = null } = {}) {
    const inferenceMap = this._buildSymbolIdInferenceMap(transactions, resolveSymbol);
    const holdings = new Map();
    const sorted = this._sortChronological(transactions);
    for (const tx of sorted) {
      const key = this._txPositionKey(tx, sorted, resolveSymbol, inferenceMap);
      const prevQty = holdings.get(key) || 0;
      if (tx.type === "buy") {
        holdings.set(key, prevQty + tx.qty);
      } else {
        if (tx.qty > prevQty + 1e-10) {
          const symLabel = tx.futuresSymbol || tx.symbol || key;
          const avail = cleanFloat(prevQty, 6);
          const prefix = contextAction === "delete"
            ? `无法删除该笔流水：删除后 ${tx.date} 的 ${symLabel} 卖出 (${tx.qty}) 将超过当时可用持仓 (${avail})，触发超卖`
            : `卖出数量 (${tx.qty}) 超过 ${symLabel} 在 ${tx.date} 的可用持仓 (${avail})，触发超卖（暂不支持做空）`;
          const err = new Error(prefix);
          err.status = 400;
          err.code = "OVERSELL_VIOLATION";
          err.details = {
            symbol: tx.symbol,
            instrumentId: tx.instrumentId || null,
            futuresSymbol: tx.futuresSymbol || null,
            affectedTxId: tx.id || null,
            affectedDate: tx.date,
            sellQty: tx.qty,
            availableQty: avail,
            targetTxId: targetTx?.id || null
          };
          throw err;
        }
        holdings.set(key, Math.max(0, prevQty - tx.qty));
      }
    }
  }

  _validateSingleTxInput(tx, { resolveSymbol = null, requireDate = false } = {}) {
    const rawSymbol = String(tx?.symbol || "").trim();
    const rawInstId = String(tx?.instrumentId || "").trim();
    const rawFutSym = String(tx?.futuresSymbol || "").trim();
    const lookupKey = rawInstId || rawFutSym || rawSymbol;

    const rawType = String(tx?.type ?? "").trim().toLowerCase();
    const qtyVal = tx?.qty;
    const priceVal = tx?.price;
    const qty = qtyVal !== null && qtyVal !== undefined && qtyVal !== "" && typeof qtyVal !== "boolean" ? Number(qtyVal) : NaN;
    const price = priceVal !== null && priceVal !== undefined && priceVal !== "" && typeof priceVal !== "boolean" ? Number(priceVal) : NaN;

    const rawDateStr = tx?.date !== undefined && tx?.date !== null ? String(tx.date).trim() : "";
    const date = rawDateStr || (requireDate ? "" : getCalendarDateInTimeZone());

    const reasons = [];
    if (!lookupKey) reasons.push("缺少标的代码");
    if (rawType !== "buy" && rawType !== "sell") reasons.push(`无法解释的交易方向：${tx?.type ?? "(空)"}（仅支持 buy 或 sell）`);
    if (!Number.isFinite(qty) || qty <= 0) reasons.push(`数量必须为有效正数（当前：${tx?.qty ?? "(空)"}）`);
    if (!Number.isFinite(price) || price <= 0) reasons.push(`单价必须为有效正数（当前：${tx?.price ?? "(空)"}）`);
    if (!date || !isValidCalendarDate(date)) reasons.push(`交易日期无效：${rawDateStr || "(空)"}（应为有效 YYYY-MM-DD 日历日期）`);

    let quote = null;
    if (lookupKey && typeof resolveSymbol === "function") {
      quote = resolveSymbol(lookupKey) || (rawSymbol && lookupKey !== rawSymbol ? resolveSymbol(rawSymbol) : null);
      if (!quote) {
        reasons.push(`未知标的：${rawSymbol || lookupKey}`);
      }
    }

    if (reasons.length > 0) {
      return { ok: false, reason: reasons.join("；"), reasons };
    }

    return {
      ok: true,
      normalized: {
        id: tx?.id ? String(tx.id).trim().slice(0, 40) : "",
        symbol: (quote?.symbol || rawSymbol || rawInstId).toUpperCase().slice(0, 40),
        instrumentId: quote?.id || (rawInstId ? rawInstId.slice(0, 60) : null),
        futuresSymbol: quote?.futuresSymbol || (rawFutSym ? rawFutSym.toUpperCase().slice(0, 40) : null),
        label: String(quote?.label || tx?.label || rawSymbol || rawInstId).trim().slice(0, 80),
        type: rawType,
        qty,
        price,
        date,
        notes: String(tx?.notes || "").trim().slice(0, 200)
      }
    };
  }

  async addTransaction(portfolioId, tx, { resolveSymbol = null } = {}) {
    return this._enqueue("portfolios", async () => {
      const pfIdx = this.state.portfolios.findIndex((p) => p.id === portfolioId);
      if (pfIdx === -1) {
        const err = new Error(`组合不存在：${portfolioId}`);
        err.status = 404;
        throw err;
      }
      const checked = this._validateSingleTxInput(
        { ...tx, type: tx?.type === undefined || tx?.type === "" ? "buy" : tx.type },
        { resolveSymbol, requireDate: false }
      );
      if (!checked.ok) {
        const err = new Error(checked.reason);
        err.status = 400;
        err.code = "INVALID_TRANSACTION";
        throw err;
      }
      const mono = this._nextMonotonicMeta(tx?.createdAt || null);
      const entry = {
        ...checked.normalized,
        id: crypto.randomUUID().slice(0, 10),
        createdAt: mono.createdAt,
        seq: mono.seq
      };

      const pf = this.state.portfolios[pfIdx];
      const candidateTxs = [entry, ...(pf.transactions || [])];
      this._validateNoOversell(candidateTxs, { resolveSymbol, contextAction: "add", targetTx: entry });

      const nextPf = { ...pf, transactions: candidateTxs };
      const nextPortfolios = [...this.state.portfolios];
      nextPortfolios[pfIdx] = nextPf;

      await this._writeWithBackup("portfolios", this.paths.portfolios, nextPortfolios);
      this.state.portfolios = nextPortfolios;
      return {
        portfolio: { ...nextPf, transactions: nextPf.transactions.map((t) => ({ ...t })) },
        transaction: { ...entry }
      };
    });
  }

  async editTransaction(portfolioId, txId, patch, { resolveSymbol = null } = {}) {
    return this._enqueue("portfolios", async () => {
      const pfIdx = this.state.portfolios.findIndex((p) => p.id === portfolioId);
      if (pfIdx === -1) {
        const err = new Error(`组合不存在：${portfolioId}`);
        err.status = 404;
        throw err;
      }
      const pf = this.state.portfolios[pfIdx];
      const txIdx = (pf.transactions || []).findIndex((t) => t.id === txId);
      if (txIdx === -1) {
        const err = new Error(`交易流水不存在：${txId}`);
        err.status = 404;
        throw err;
      }
      const existing = pf.transactions[txIdx];
      const mergedInput = {
        ...existing,
        ...(patch || {}),
        id: existing.id
      };
      // If symbol changed without explicit instrumentId, clear old instrumentId so resolveSymbol resolves cleanly
      if (patch?.symbol && patch.symbol !== existing.symbol && !patch.instrumentId) {
        mergedInput.instrumentId = null;
        mergedInput.futuresSymbol = null;
      }
      const checked = this._validateSingleTxInput(mergedInput, { resolveSymbol, requireDate: true });
      if (!checked.ok) {
        const err = new Error(checked.reason);
        err.status = 400;
        err.code = "INVALID_TRANSACTION";
        throw err;
      }
      const updated = {
        ...existing,
        ...checked.normalized,
        id: existing.id,
        createdAt: existing.createdAt,
        seq: existing.seq,
        updatedAt: new Date().toISOString()
      };
      const candidateTxs = [...pf.transactions];
      candidateTxs[txIdx] = updated;
      this._validateNoOversell(candidateTxs, { resolveSymbol, contextAction: "edit", targetTx: updated });

      const nextPf = { ...pf, transactions: [...this._sortChronological(candidateTxs)].reverse() };
      const nextPortfolios = [...this.state.portfolios];
      nextPortfolios[pfIdx] = nextPf;

      await this._writeWithBackup("portfolios", this.paths.portfolios, nextPortfolios);
      this.state.portfolios = nextPortfolios;
      return {
        portfolio: { ...nextPf, transactions: nextPf.transactions.map((t) => ({ ...t })) },
        transaction: { ...updated }
      };
    });
  }

  async deleteTransaction(portfolioId, txId, { resolveSymbol = null } = {}) {
    return this._enqueue("portfolios", async () => {
      const pfIdx = this.state.portfolios.findIndex((p) => p.id === portfolioId);
      if (pfIdx === -1) {
        const err = new Error(`组合不存在：${portfolioId}`);
        err.status = 404;
        throw err;
      }
      const pf = this.state.portfolios[pfIdx];
      const targetTx = (pf.transactions || []).find((t) => t.id === txId);
      if (!targetTx) {
        const err = new Error(`交易流水不存在：${txId}`);
        err.status = 404;
        throw err;
      }
      const candidateTxs = (pf.transactions || []).filter((t) => t.id !== txId);
      this._validateNoOversell(candidateTxs, { resolveSymbol, contextAction: "delete", targetTx });

      const nextPf = { ...pf, transactions: candidateTxs };
      const nextPortfolios = [...this.state.portfolios];
      nextPortfolios[pfIdx] = nextPf;

      await this._writeWithBackup("portfolios", this.paths.portfolios, nextPortfolios);
      this.state.portfolios = nextPortfolios;
      return { ...nextPf, transactions: nextPf.transactions.map((t) => ({ ...t })) };
    });
  }

  getPortfolioTransactions(portfolioId, { page = 1, pageSize = 50, symbol = "", type = "", from = "", to = "" } = {}) {
    const pf = portfolioId
      ? this.state.portfolios.find((p) => p.id === portfolioId)
      : this.state.portfolios[0];
    if (!pf) {
      const err = new Error(`组合不存在：${portfolioId}`);
      err.status = 404;
      throw err;
    }
    let list = [...this._sortChronological(pf.transactions || [])].reverse();
    if (symbol) {
      const q = String(symbol).trim().toLowerCase();
      list = list.filter(
        (t) =>
          String(t.symbol || "").toLowerCase() === q ||
          String(t.instrumentId || "").toLowerCase() === q ||
          String(t.futuresSymbol || "").toLowerCase() === q
      );
    }
    if (type === "buy" || type === "sell") {
      list = list.filter((t) => t.type === type);
    }
    if (from && isValidCalendarDate(from)) {
      list = list.filter((t) => String(t.date || "") >= from);
    }
    if (to && isValidCalendarDate(to)) {
      list = list.filter((t) => String(t.date || "") <= to);
    }
    const safePageSize = Math.min(Math.max(Number(pageSize) || 50, 1), 200);
    const total = list.length;
    const totalPages = Math.max(1, Math.ceil(total / safePageSize));
    const safePage = Math.min(Math.max(Number(page) || 1, 1), totalPages);
    const start = (safePage - 1) * safePageSize;
    return {
      portfolioId: pf.id,
      total,
      page: safePage,
      pageSize: safePageSize,
      totalPages,
      items: list.slice(start, start + safePageSize).map((t) => ({ ...t }))
    };
  }

  exportPortfolio(portfolioId, format = "json") {
    const pf = this.state.portfolios.find((p) => p.id === portfolioId);
    if (!pf) {
      const err = new Error(`组合不存在：${portfolioId}`);
      err.status = 404;
      throw err;
    }
    const sorted = this._sortChronological(pf.transactions || []);
    if (String(format).toLowerCase() === "csv") {
      const csvCell = (val) => {
        const s = String(val ?? "");
        if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
        return s;
      };
      const lines = ["date,symbol,type,qty,price,notes,label,id,instrumentId"];
      for (const tx of sorted) {
        lines.push(
          [
            tx.date,
            tx.symbol,
            tx.type,
            tx.qty,
            tx.price,
            tx.notes || "",
            tx.label || tx.symbol,
            tx.id || "",
            tx.instrumentId || ""
          ]
            .map(csvCell)
            .join(",")
        );
      }
      return { format: "csv", filename: `portfolio-${pf.id}.csv`, content: lines.join("\n") + "\n", total: sorted.length };
    }
    return {
      format: "json",
      filename: `portfolio-${pf.id}.json`,
      total: sorted.length,
      data: {
        exportedAt: new Date().toISOString(),
        portfolio: {
          id: pf.id,
          name: pf.name,
          createdAt: pf.createdAt,
          transactions: sorted
        }
      }
    };
  }

  _extractImportRows({ format = "json", transactions = null, csv = "" } = {}) {
    const fmt = String(format || "json").toLowerCase();
    if (fmt === "csv") {
      const parsed = parsePortfolioCsvDetailed(csv);
      if (!parsed.ok) {
        const err = new Error(parsed.error);
        err.status = 400;
        throw err;
      }
      return { format: "csv", rows: parsed.rows };
    }

    let rawList = null;
    if (Array.isArray(transactions)) rawList = transactions;
    else if (transactions && Array.isArray(transactions.transactions)) rawList = transactions.transactions;
    else if (transactions?.portfolio && Array.isArray(transactions.portfolio.transactions)) rawList = transactions.portfolio.transactions;

    if (!rawList) {
      const err = new Error("导入数据格式无效，缺少 transactions 数组或 CSV 内容");
      err.status = 400;
      throw err;
    }
    const rows = rawList.map((row, idx) => ({
      ...(row && typeof row === "object" ? row : {}),
      rowNumber: idx + 1,
      lineNumber: idx + 1
    }));
    return { format: "json", rows };
  }

  _txFieldSignature(tx, inferenceMap = null, resolveSymbol = null) {
    const key = this._txPositionKey(tx, null, resolveSymbol, inferenceMap);
    return `${key}|${tx.date}|${tx.type}|${cleanFloat(tx.qty, 8)}|${cleanFloat(tx.price, 8)}`;
  }

  previewPortfolioImport(portfolioId, { format = "json", transactions = null, csv = "", mode = "append", resolveSymbol = null } = {}) {
    const pf = this.state.portfolios.find((p) => p.id === portfolioId);
    if (!pf) {
      const err = new Error(`组合不存在：${portfolioId}`);
      err.status = 404;
      throw err;
    }
    const safeMode = mode === "replace" ? "replace" : "append";
    const extracted = this._extractImportRows({ format, transactions, csv });
    if (extracted.rows.length === 0) {
      const err = new Error("导入数据中未包含有效交易流水");
      err.status = 400;
      throw err;
    }
    if (extracted.rows.length > 2000) {
      const err = new Error("单次导入流水最多支持 2000 条");
      err.status = 400;
      throw err;
    }

    const existingTxs = pf.transactions || [];
    const inferenceMap = this._buildSymbolIdInferenceMap(existingTxs, resolveSymbol);
    const existingById = new Map();
    const existingBySig = new Map();
    for (const tx of existingTxs) {
      if (tx.id) existingById.set(tx.id, tx);
      const sig = this._txFieldSignature(tx, inferenceMap, resolveSymbol);
      if (!existingBySig.has(sig)) existingBySig.set(sig, []);
      existingBySig.get(sig).push(tx);
    }

    const newRows = [];
    const duplicateRows = [];
    const invalidRows = [];
    const allRows = [];

    for (const row of extracted.rows) {
      const rowNumber = row.rowNumber;
      const lineNumber = row.lineNumber;
      const checked = this._validateSingleTxInput(row, { resolveSymbol, requireDate: true });
      if (!checked.ok) {
        const entry = {
          rowNumber,
          lineNumber,
          status: "invalid",
          reason: checked.reason,
          raw: {
            date: row.date ?? "",
            symbol: row.symbol ?? "",
            type: row.type ?? "",
            qty: row.qty,
            price: row.price
          }
        };
        invalidRows.push(entry);
        allRows.push(entry);
        continue;
      }

      const norm = checked.normalized;
      let dupMatch = null;
      if (safeMode === "append") {
        if (norm.id && existingById.has(norm.id)) {
          dupMatch = {
            matchType: "id",
            matchedTxId: norm.id,
            reason: `原交易 ID (${norm.id}) 已存在于当前组合`
          };
        } else {
          const sig = this._txFieldSignature(norm, inferenceMap, resolveSymbol);
          const matches = existingBySig.get(sig);
          if (matches && matches.length > 0) {
            dupMatch = {
              matchType: "fields",
              matchedTxId: matches[0].id,
              reason: `与现有流水 (${matches[0].id}) 同日、同标的、同方向、同数量及单价，疑似重复`
            };
          }
        }
      }

      if (dupMatch) {
        const entry = {
          rowNumber,
          lineNumber,
          status: "duplicate",
          matchType: dupMatch.matchType,
          matchedTxId: dupMatch.matchedTxId,
          reason: dupMatch.reason,
          tx: norm
        };
        duplicateRows.push(entry);
        allRows.push(entry);
      } else {
        const entry = {
          rowNumber,
          lineNumber,
          status: "new",
          reason: null,
          tx: norm
        };
        newRows.push(entry);
        allRows.push(entry);
      }
    }

    let validationError = null;
    if (invalidRows.length === 0) {
      const baseTime = Date.now();
      const candidateAdd = newRows.map((r, i) => ({
        ...r.tx,
        id: r.tx.id || `preview-${i}`,
        createdAt: new Date(baseTime + i).toISOString(),
        seq: i + 1
      }));
      const merged = safeMode === "replace" ? candidateAdd : [...existingTxs, ...candidateAdd];
      try {
        this._validateNoOversell(merged, { resolveSymbol, contextAction: "import" });
      } catch (err) {
        validationError = err.message;
      }
    }

    return {
      portfolioId: pf.id,
      portfolioName: pf.name,
      format: extracted.format,
      mode: safeMode,
      totalRows: extracted.rows.length,
      validCount: newRows.length + duplicateRows.length,
      newCount: newRows.length,
      duplicateCount: duplicateRows.length,
      invalidCount: invalidRows.length,
      newRows,
      duplicateRows,
      invalidRows,
      rows: allRows,
      canImport: invalidRows.length === 0 && !validationError,
      validationError,
      ledgerTxCount: existingTxs.length
    };
  }

  async importPortfolioTransactions(
    portfolioId,
    {
      format = "json",
      transactions = null,
      csv = "",
      mode = "append",
      resolveSymbol = null,
      duplicateAction = "auto",
      keepRowNumbers = null,
      skipRowNumbers = null
    } = {}
  ) {
    return this._enqueue("portfolios", async () => {
      const pfIdx = this.state.portfolios.findIndex((p) => p.id === portfolioId);
      if (pfIdx === -1) {
        const err = new Error(`组合不存在：${portfolioId}`);
        err.status = 404;
        throw err;
      }
      const preview = this.previewPortfolioImport(portfolioId, { format, transactions, csv, mode, resolveSymbol });
      if (preview.invalidRows.length > 0) {
        const first = preview.invalidRows[0];
        const err = new Error(
          `导入校验失败：共 ${preview.invalidRows.length} 条无效流水（第 ${first.rowNumber} 条：${first.reason}）`
        );
        err.status = 400;
        err.code = "INVALID_IMPORT_ROWS";
        err.details = { invalidRows: preview.invalidRows };
        throw err;
      }

      const pf = this.state.portfolios[pfIdx];
      const existingIds = new Set((pf.transactions || []).map((t) => t.id));
      const keepSet = Array.isArray(keepRowNumbers) ? new Set(keepRowNumbers.map(Number)) : null;
      const skipSet = Array.isArray(skipRowNumbers) ? new Set(skipRowNumbers.map(Number)) : null;

      const selectedRows = [];
      let skippedDuplicates = 0;

      for (const row of preview.rows) {
        if (row.status === "invalid") continue;
        if (skipSet && skipSet.has(row.rowNumber)) {
          if (row.status === "duplicate") skippedDuplicates += 1;
          continue;
        }
        if (row.status === "duplicate") {
          let keep = false;
          if (keepSet) {
            keep = keepSet.has(row.rowNumber);
          } else if (duplicateAction === "keep") {
            keep = true;
          } else if (duplicateAction === "skip") {
            keep = false;
          } else {
            // auto: skip exact-ID matches to prevent accidental re-import duplication
            keep = row.matchType !== "id";
          }
          if (!keep) {
            skippedDuplicates += 1;
            continue;
          }
        }
        selectedRows.push(row);
      }

      const normalized = [];
      const usedIds = preview.mode === "replace" ? new Set() : new Set(existingIds);
      for (const row of selectedRows) {
        const mono = this._nextMonotonicMeta();
        let txId = row.tx.id && !usedIds.has(row.tx.id) ? row.tx.id : crypto.randomUUID().slice(0, 10);
        while (usedIds.has(txId)) txId = crypto.randomUUID().slice(0, 10);
        usedIds.add(txId);
        normalized.push({
          ...row.tx,
          id: txId,
          createdAt: mono.createdAt,
          seq: mono.seq
        });
      }

      const merged = preview.mode === "replace" ? normalized : [...(pf.transactions || []), ...normalized];
      this._validateNoOversell(merged, { resolveSymbol, contextAction: "import" });

      const nextPf = { ...pf, transactions: [...this._sortChronological(merged)].reverse() };
      const nextPortfolios = [...this.state.portfolios];
      nextPortfolios[pfIdx] = nextPf;

      await this._writeWithBackup("portfolios", this.paths.portfolios, nextPortfolios);
      this.state.portfolios = nextPortfolios;
      return {
        imported: normalized.length,
        skippedDuplicates,
        totalInputRows: preview.totalRows,
        mode: preview.mode,
        portfolio: { ...nextPf, transactions: nextPf.transactions.map((t) => ({ ...t })) }
      };
    });
  }

  // ── Portfolio Valuation & Calendar-Day PnL (A2 & C3) ──
  _lookupDayOpenPrice(pos, dayOpenPrices) {
    if (!dayOpenPrices) return null;
    const candidates = [
      pos.instrumentId,
      pos.instrumentId?.toLowerCase?.(),
      pos.futuresSymbol,
      pos.futuresSymbol?.toUpperCase?.(),
      pos.symbol,
      pos.symbol?.toUpperCase?.(),
      pos.symbol?.toLowerCase?.(),
      pos.key
    ].filter(Boolean);
    for (const c of candidates) {
      const val = dayOpenPrices instanceof Map ? dayOpenPrices.get(c) : dayOpenPrices[c];
      if (val !== null && val !== undefined && Number.isFinite(Number(val)) && Number(val) > 0) {
        return Number(val);
      }
    }
    return null;
  }

  computePortfolioSnapshot(portfolioId, marketEngine, { now = Date.now(), dayTimeZone = null, dayOpenPrices = null } = {}) {
    const pf = portfolioId
      ? this.state.portfolios.find((p) => p.id === portfolioId)
      : this.state.portfolios[0];
    if (!pf) return null;

    const tz = resolveTimeZone(dayTimeZone);
    const todayDate = getCalendarDateInTimeZone(now, tz);
    const resolveSym = marketEngine?.resolveInstrument ? (s) => marketEngine.resolveInstrument(s) : null;

    const holdings = new Map();
    const chronological = this._sortChronological(pf.transactions || []);
    const inferenceMap = this._buildSymbolIdInferenceMap(chronological, resolveSym);
    let realizedPnl = 0;

    for (const tx of chronological) {
      const key = this._txPositionKey(tx, chronological, resolveSym, inferenceMap);
      const pos = holdings.get(key) || {
        key,
        symbol: String(tx.symbol || "").toUpperCase(),
        instrumentId: tx.instrumentId || null,
        futuresSymbol: tx.futuresSymbol || null,
        label: tx.label || tx.symbol,
        qty: 0,
        costTotal: 0,
        avgCost: 0,
        startOfDayQty: 0,
        todayBuyAmount: 0,
        todaySellAmount: 0,
        todayRealizedPnl: 0,
        hadTodayTx: false
      };
      if (tx.instrumentId && !pos.instrumentId) pos.instrumentId = tx.instrumentId;
      if (tx.futuresSymbol && !pos.futuresSymbol) pos.futuresSymbol = tx.futuresSymbol;

      const isPriorDay = String(tx.date || "") < todayDate;
      const isToday = String(tx.date || "") === todayDate;

      if (tx.type === "buy") {
        pos.qty += tx.qty;
        pos.costTotal += tx.qty * tx.price;
        pos.avgCost = pos.qty > 0 ? pos.costTotal / pos.qty : 0;
        if (isPriorDay) pos.startOfDayQty += tx.qty;
        if (isToday) {
          pos.todayBuyAmount += tx.qty * tx.price;
          pos.hadTodayTx = true;
        }
      } else {
        const sellQty = Math.min(tx.qty, pos.qty);
        const rPnl = sellQty * (tx.price - pos.avgCost);
        realizedPnl += rPnl;
        pos.qty = Math.max(0, pos.qty - sellQty);
        pos.costTotal = pos.qty > 1e-10 ? pos.qty * pos.avgCost : 0;
        if (pos.qty <= 1e-10) {
          pos.qty = 0;
          pos.costTotal = 0;
        }
        if (isPriorDay) pos.startOfDayQty = Math.max(0, pos.startOfDayQty - sellQty);
        if (isToday) {
          pos.todaySellAmount += sellQty * tx.price;
          pos.todayRealizedPnl += rPnl;
          pos.hadTodayTx = true;
        }
      }
      holdings.set(key, pos);
    }

    let totalCost = 0;
    let pricedCost = 0;
    let pricedMarketValue = 0;
    let pricedUnrealizedPnl = 0;
    let dayPnlSum = 0;
    let dayPnlComplete = true;
    const missingSymbols = [];
    const missingDayOpenSymbols = [];
    const positions = [];
    const closedToday = [];

    for (const pos of holdings.values()) {
      const isOpen = pos.qty > 1e-10;
      const hasStartQty = pos.startOfDayQty > 1e-10;
      const relevantForDayPnl = isOpen || hasStartQty || pos.hadTodayTx;
      if (!isOpen && !relevantForDayPnl) continue;

      const quote = resolveSym
        ? (pos.instrumentId ? resolveSym(pos.instrumentId) : null) ||
          (pos.futuresSymbol ? resolveSym(pos.futuresSymbol) : null) ||
          resolveSym(pos.symbol)
        : null;

      const livePrice =
        quote && quote.price !== null && quote.price !== undefined && Number.isFinite(Number(quote.price)) && Number(quote.price) > 0
          ? Number(quote.price)
          : null;

      let startOfDayPrice = null;
      if (hasStartQty) {
        startOfDayPrice = this._lookupDayOpenPrice(
          { ...pos, instrumentId: quote?.id || pos.instrumentId, futuresSymbol: quote?.futuresSymbol || pos.futuresSymbol },
          dayOpenPrices
        );
        if (startOfDayPrice === null && quote?.dayOpenPrice != null && Number.isFinite(Number(quote.dayOpenPrice)) && Number(quote.dayOpenPrice) > 0) {
          if (!quote.dayOpenDate || quote.dayOpenDate === todayDate) {
            startOfDayPrice = Number(quote.dayOpenPrice);
          }
        }
      }

      if (!isOpen) {
        // Fully closed position that had activity or start-of-day balance today
        let closedDayPnl = null;
        if (hasStartQty && startOfDayPrice === null) {
          dayPnlComplete = false;
          missingDayOpenSymbols.push(pos.symbol);
        } else {
          const startMv = hasStartQty ? pos.startOfDayQty * startOfDayPrice : 0;
          closedDayPnl = cleanFloat(0 + pos.todaySellAmount - pos.todayBuyAmount - startMv, 8);
          dayPnlSum += closedDayPnl;
        }
        closedToday.push({
          symbol: pos.symbol,
          instrumentId: quote?.id || pos.instrumentId || pos.symbol.toLowerCase(),
          label: quote?.label || pos.label,
          startOfDayQty: cleanFloat(pos.startOfDayQty, 8),
          startOfDayPrice,
          todayBuyAmount: cleanFloat(pos.todayBuyAmount, 8),
          todaySellAmount: cleanFloat(pos.todaySellAmount, 8),
          dayPnl: closedDayPnl
        });
        continue;
      }

      totalCost += pos.costTotal;

      const currentPrice = livePrice;
      const priceMissing = currentPrice === null;
      let marketValue = null;
      let unrealizedPnl = null;
      let pnlPercent = null;
      let posDayPnl = null;
      let dayPnlAvailable = true;

      if (priceMissing) {
        missingSymbols.push(pos.symbol);
        dayPnlComplete = false;
        dayPnlAvailable = false;
      } else {
        marketValue = pos.qty * currentPrice;
        unrealizedPnl = marketValue - pos.costTotal;
        pnlPercent = pos.costTotal > 0 ? (unrealizedPnl / pos.costTotal) * 100 : 0;
        pricedCost += pos.costTotal;
        pricedMarketValue += marketValue;
        pricedUnrealizedPnl += unrealizedPnl;

        if (hasStartQty && startOfDayPrice === null) {
          dayPnlComplete = false;
          dayPnlAvailable = false;
          missingDayOpenSymbols.push(pos.symbol);
        } else {
          const startMv = hasStartQty ? pos.startOfDayQty * startOfDayPrice : 0;
          posDayPnl = marketValue + pos.todaySellAmount - pos.todayBuyAmount - startMv;
          dayPnlSum += posDayPnl;
        }
      }

      positions.push({
        symbol: pos.symbol,
        instrumentId: quote?.id || pos.instrumentId || pos.symbol.toLowerCase(),
        futuresSymbol: quote?.futuresSymbol || pos.futuresSymbol || null,
        label: quote?.label || pos.label,
        group: quote?.group || "stocks",
        qty: cleanFloat(pos.qty, 8),
        avgCost: cleanFloat(pos.avgCost, 8),
        currentPrice,
        priceMissing,
        priceAsOf: quote?.asOf || quote?.updatedAt || null,
        priceStatus: quote?.status || (priceMissing ? "offline" : "live"),
        precision: quote?.precision ?? 4,
        costTotal: cleanFloat(pos.costTotal, 8),
        marketValue: marketValue !== null ? cleanFloat(marketValue, 8) : null,
        unrealizedPnl: unrealizedPnl !== null ? cleanFloat(unrealizedPnl, 8) : null,
        pnlPercent: pnlPercent !== null ? cleanFloat(pnlPercent, 4) : null,
        dayOpenPrice: startOfDayPrice,
        dayPnl: posDayPnl !== null ? cleanFloat(posDayPnl, 8) : null,
        dayPnlAvailable,
        dayChangePercent: quote?.changePercent ?? null,
        fundingRate: quote?.fundingRate ?? null,
        weight: null
      });
    }

    const valuationComplete = missingSymbols.length === 0;
    for (const p of positions) {
      if (valuationComplete && p.marketValue !== null && pricedMarketValue > 0) {
        p.weight = cleanFloat((p.marketValue / pricedMarketValue) * 100, 2);
      } else if (p.marketValue !== null && pricedMarketValue > 0) {
        p.weight = null;
      } else {
        p.weight = valuationComplete ? 0 : null;
      }
    }
    positions.sort((a, b) => (b.marketValue ?? -1) - (a.marketValue ?? -1));

    const totalMarketValue = valuationComplete ? cleanFloat(pricedMarketValue, 8) : null;
    const unrealizedTotal = valuationComplete ? cleanFloat(pricedUnrealizedPnl, 8) : null;
    const unrealizedPct = valuationComplete
      ? (totalCost > 0 ? cleanFloat((pricedUnrealizedPnl / totalCost) * 100, 4) : 0)
      : null;
    const summaryDayPnl = valuationComplete && dayPnlComplete ? cleanFloat(dayPnlSum, 8) : null;

    return {
      portfolioId: pf.id,
      name: pf.name,
      valuationAsOf: new Date(now).toISOString(),
      dayTimeZone: tz,
      dayDate: todayDate,
      summary: {
        totalCost: cleanFloat(totalCost, 8),
        totalMarketValue,
        pricedMarketValue: cleanFloat(pricedMarketValue, 8),
        pricedCost: cleanFloat(pricedCost, 8),
        pricedUnrealizedPnl: cleanFloat(pricedUnrealizedPnl, 8),
        unrealizedPnl: unrealizedTotal,
        unrealizedPnlPercent: unrealizedPct,
        realizedPnl: cleanFloat(realizedPnl, 8),
        dayPnl: summaryDayPnl,
        valuationComplete,
        missingSymbols,
        missingCount: missingSymbols.length,
        dayPnlComplete: valuationComplete && dayPnlComplete,
        missingDayOpenSymbols,
        valuationAsOf: new Date(now).toISOString(),
        dayTimeZone: tz,
        dayDate: todayDate,
        coverageNote: "自然日盈亏按标明时区日界线计算，不含手续费、分红与永续资金费率",
        positionCount: positions.length,
        txCount: (pf.transactions || []).length
      },
      positions,
      closedToday,
      transactions: [...chronological].reverse().slice(0, 60)
    };
  }

  /**
   * Batch ④ A2: Historical daily valuation & PnL series separating cash flows from price returns.
   * Missing daily prices produce explicit `null` gaps — never fabricated or zero-filled.
   */
  computePortfolioHistory(portfolioId, dailyPricesBySymbol, { fromDate = null, toDate = null, dayTimeZone = null, now = Date.now() } = {}) {
    const pf = portfolioId
      ? this.state.portfolios.find((p) => p.id === portfolioId)
      : this.state.portfolios[0];
    if (!pf) return null;

    const tz = resolveTimeZone(dayTimeZone);
    const sorted = this._sortChronological(pf.transactions || []);
    const inferenceMap = this._buildSymbolIdInferenceMap(sorted);
    const todayStr = getCalendarDateInTimeZone(now, tz);

    if (sorted.length === 0) {
      return {
        portfolioId: pf.id,
        name: pf.name,
        dayTimeZone: tz,
        startDate: fromDate,
        endDate: toDate || todayStr,
        series: []
      };
    }

    const firstTxDate = sorted[0].date;
    const startDate = fromDate && isValidCalendarDate(fromDate) ? fromDate : firstTxDate;
    const endDate = toDate && isValidCalendarDate(toDate) ? toDate : todayStr;

    // Generate continuous calendar date sequence [startDate .. endDate]
    const dates = [];
    const [sy, sm, sd] = startDate.split("-").map(Number);
    const [ey, em, ed] = endDate.split("-").map(Number);
    let curMs = Date.UTC(sy, sm - 1, sd);
    const endMs = Date.UTC(ey, em - 1, ed);
    while (curMs <= endMs && dates.length < 1500) {
      dates.push(new Date(curMs).toISOString().slice(0, 10));
      curMs += 86_400_000;
    }

    const txByDate = new Map();
    for (const tx of sorted) {
      if (!txByDate.has(tx.date)) txByDate.set(tx.date, []);
      txByDate.get(tx.date).push(tx);
    }

    const holdings = new Map();
    let cumRealized = 0;

    // Replay any transactions strictly prior to startDate
    const applyTx = (tx) => {
      const key = this._txPositionKey(tx, sorted, null, inferenceMap);
      const pos = holdings.get(key) || {
        key,
        symbol: String(tx.symbol || "").toUpperCase(),
        instrumentId: tx.instrumentId || null,
        futuresSymbol: tx.futuresSymbol || null,
        qty: 0,
        costTotal: 0,
        avgCost: 0
      };
      let cashFlow = 0;
      if (tx.type === "buy") {
        pos.qty += tx.qty;
        pos.costTotal += tx.qty * tx.price;
        pos.avgCost = pos.qty > 0 ? pos.costTotal / pos.qty : 0;
        cashFlow = tx.qty * tx.price;
      } else {
        const sellQty = Math.min(tx.qty, pos.qty);
        cumRealized += sellQty * (tx.price - pos.avgCost);
        pos.qty = Math.max(0, pos.qty - sellQty);
        pos.costTotal = pos.qty > 1e-10 ? pos.qty * pos.avgCost : 0;
        if (pos.qty <= 1e-10) {
          pos.qty = 0;
          pos.costTotal = 0;
        }
        cashFlow = -(sellQty * tx.price);
      }
      holdings.set(key, pos);
      return cashFlow;
    };

    for (const tx of sorted) {
      if (tx.date < startDate) applyTx(tx);
    }

    const lookupClose = (pos, date) => {
      if (!dailyPricesBySymbol) return null;
      const candidates = [pos.instrumentId, pos.futuresSymbol, pos.symbol, pos.key].filter(Boolean);
      for (const c of candidates) {
        const map = dailyPricesBySymbol instanceof Map ? dailyPricesBySymbol.get(c) : dailyPricesBySymbol[c];
        if (!map) continue;
        const val = map instanceof Map ? map.get(date) : map[date];
        if (val !== null && val !== undefined && Number.isFinite(Number(val)) && Number(val) > 0) {
          return Number(val);
        }
      }
      return null;
    };

    const hadPriorHoldings = Array.from(holdings.values()).some((pos) => pos.qty > 1e-10);
    let prevMarketValue = null;
    let prevValuationComplete = false;
    if (hadPriorHoldings) {
      // Seed prevMarketValue from the calendar day immediately prior to startDate if all prior holdings have closes
      const prevDateStr = new Date(Date.UTC(sy, sm - 1, sd) - 86_400_000).toISOString().slice(0, 10);
      let priorMv = 0;
      let priorComplete = true;
      for (const pos of holdings.values()) {
        if (pos.qty <= 1e-10) continue;
        const px = lookupClose(pos, prevDateStr);
        if (px === null) {
          priorComplete = false;
          break;
        }
        priorMv += pos.qty * px;
      }
      if (priorComplete) {
        prevMarketValue = cleanFloat(priorMv, 8);
        prevValuationComplete = true;
      }
    }
    const series = [];

    for (const date of dates) {
      let cashFlow = 0;
      for (const tx of txByDate.get(date) || []) {
        cashFlow += applyTx(tx);
      }

      let costBasis = 0;
      let mv = 0;
      let complete = true;
      const missing = [];
      for (const pos of holdings.values()) {
        if (pos.qty <= 1e-10) continue;
        costBasis += pos.costTotal;
        const px = lookupClose(pos, date);
        if (px === null) {
          complete = false;
          missing.push(pos.symbol);
        } else {
          mv += pos.qty * px;
        }
      }

      const marketValue = complete ? cleanFloat(mv, 8) : null;
      const unrealizedPnl = complete ? cleanFloat(mv - costBasis, 8) : null;
      const totalPnl = complete ? cleanFloat(cumRealized + (mv - costBasis), 8) : null;
      let dailyPricePnl = null;
      if (complete) {
        if (prevValuationComplete && prevMarketValue !== null) {
          // Pure price return excludes net capital flow (buys - sells)
          dailyPricePnl = cleanFloat(mv - prevMarketValue - cashFlow, 8);
        } else if (series.length === 0 && !hadPriorHoldings) {
          // First day with no prior carry-in positions: mv - netCashFlow (excludes capital inflow!)
          dailyPricePnl = cleanFloat(mv - cashFlow, 8);
        }
      }

      series.push({
        date,
        marketValue,
        costBasis: cleanFloat(costBasis, 8),
        cashFlow: cleanFloat(cashFlow, 8),
        dailyPricePnl,
        cumulativeRealizedPnl: cleanFloat(cumRealized, 8),
        unrealizedPnl,
        totalPnl,
        valuationComplete: complete,
        missingSymbols: missing
      });

      prevMarketValue = marketValue;
      prevValuationComplete = complete;
    }

    return {
      portfolioId: pf.id,
      name: pf.name,
      dayTimeZone: tz,
      startDate,
      endDate,
      series
    };
  }

  /**
   * Batch ④ A2: Compare multiple portfolios over their shared date window & baseline.
   */
  comparePortfolios(portfolioIds, dailyPricesBySymbol, { metric = "return", fromDate = null, toDate = null, dayTimeZone = null, now = Date.now() } = {}) {
    const safeMetric = metric === "pnl" ? "pnl" : "return";
    const histories = [];
    for (const id of portfolioIds || []) {
      const h = this.computePortfolioHistory(id, dailyPricesBySymbol, { fromDate, toDate, dayTimeZone, now });
      if (h) histories.push(h);
    }
    if (histories.length === 0) {
      return { metric: safeMetric, commonRange: null, baselineDate: null, portfolios: [] };
    }

    // Determine common overlapping date range where all portfolios have records
    let commonStart = null;
    let commonEnd = null;
    for (const h of histories) {
      const first = h.series[0]?.date || null;
      const last = h.series[h.series.length - 1]?.date || null;
      if (!first || !last) {
        commonStart = null;
        commonEnd = null;
        break;
      }
      if (!commonStart || first > commonStart) commonStart = first;
      if (!commonEnd || last < commonEnd) commonEnd = last;
    }

    if (!commonStart || !commonEnd || commonStart > commonEnd) {
      return {
        metric: safeMetric,
        commonRange: null,
        baselineDate: null,
        portfolios: histories.map((h) => ({ portfolioId: h.portfolioId, name: h.name, points: [] }))
      };
    }

    const portfolios = histories.map((h) => {
      const clipped = h.series.filter((pt) => pt.date >= commonStart && pt.date <= commonEnd);
      const basePt = clipped.find((pt) => pt.valuationComplete && pt.totalPnl !== null);
      const baseTotalPnl = basePt ? basePt.totalPnl : null;
      const baseCapital = basePt ? Math.max(basePt.marketValue || 0, basePt.costBasis || 0) : null;

      const points = clipped.map((pt) => {
        if (!pt.valuationComplete || pt.totalPnl === null) {
          return { date: pt.date, value: null, valuationComplete: false, missingSymbols: pt.missingSymbols };
        }
        if (safeMetric === "pnl") {
          const val = baseTotalPnl !== null ? cleanFloat(pt.totalPnl - baseTotalPnl, 8) : pt.totalPnl;
          return { date: pt.date, value: val, totalPnl: pt.totalPnl, valuationComplete: true };
        }
        const denom = baseCapital && baseCapital > 0 ? baseCapital : (pt.costBasis > 0 ? pt.costBasis : null);
        const retPct = denom && baseTotalPnl !== null ? cleanFloat(((pt.totalPnl - baseTotalPnl) / denom) * 100, 4) : null;
        return { date: pt.date, value: retPct, totalPnl: pt.totalPnl, valuationComplete: true };
      });

      return {
        portfolioId: h.portfolioId,
        name: h.name,
        baselineDate: basePt?.date || commonStart,
        points
      };
    });

    return {
      metric: safeMetric,
      unit: safeMetric === "pnl" ? "USD" : "%",
      commonRange: { startDate: commonStart, endDate: commonEnd },
      baselineDate: commonStart,
      portfolios
    };
  }

  // ── Translation Cache & News Cold-Start Cache ──
  async loadTranslations() {
    return safeReadJson(this.paths.translations, {});
  }

  async saveTranslations(obj) {
    return this._enqueue("translations", () => this._atomicWriteJson(this.paths.translations, obj));
  }

  async loadNewsCache() {
    return safeReadJson(this.paths.newsCache, null);
  }

  async saveNewsCache(snapshot) {
    return this._enqueue("newsCache", () => this._atomicWriteJson(this.paths.newsCache, snapshot));
  }
}
