/**
 * Atomic JSON local persistence for Yxdkp terminal (Mac private data/).
 * Manages portfolios, alerts, pinned instruments, reading queue, and translation cache.
 */

import { existsSync } from "node:fs";
import { copyFile, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import crypto from "node:crypto";
import { createLogger } from "../utils/logger.mjs";
import { safeUrl } from "../utils/http.mjs";

const log = createLogger("store");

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

export function parsePortfolioCsv(csvText) {
  const text = String(csvText || "").replace(/^\uFEFF/, "").trim();
  if (!text) return [];
  const rows = [];
  let cur = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; }
        else inQuotes = false;
      } else {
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
      if (cur.some((c) => c.trim() !== "")) rows.push(cur);
      cur = [];
    } else {
      field += ch;
    }
  }
  cur.push(field);
  if (cur.some((c) => c.trim() !== "")) rows.push(cur);
  if (rows.length < 2) return [];

  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = (name) => header.indexOf(name);
  const iDate = col("date");
  const iSymbol = col("symbol");
  const iType = col("type");
  const iQty = col("qty");
  const iPrice = col("price");
  const iNotes = col("notes");
  const iLabel = col("label");
  if (iSymbol < 0 || iType < 0 || iQty < 0 || iPrice < 0) return [];

  const out = [];
  for (let r = 1; r < rows.length; r++) {
    const cols = rows[r];
    out.push({
      date: iDate >= 0 && cols[iDate] ? cols[iDate].trim() : new Date().toISOString().slice(0, 10),
      symbol: (cols[iSymbol] || "").trim(),
      type: (cols[iType] || "").trim(),
      qty: Number(cols[iQty]),
      price: Number(cols[iPrice]),
      notes: iNotes >= 0 ? (cols[iNotes] || "").trim() : "",
      label: iLabel >= 0 ? (cols[iLabel] || "").trim() : ""
    });
  }
  return out;
}

export const DEFAULT_PINS = Object.freeze(["bitcoin", "ethereum", "xauusd", "nvda", "spx", "cl-f"]);

export class LocalStore {
  constructor(dataDir) {
    this.dataDir = resolve(dataDir);
    this.paths = {
      portfolios: resolve(this.dataDir, "portfolios.json"),
      alerts: resolve(this.dataDir, "alerts.json"),
      pins: resolve(this.dataDir, "pins.json"),
      readingQueue: resolve(this.dataDir, "reading-queue.json"),
      translations: resolve(this.dataDir, "translations.json"),
      newsCache: resolve(this.dataDir, "news-cache.json")
    };
    this.writeQueues = new Map();
    this.state = {
      portfolios: [],
      alerts: [],
      pins: [...DEFAULT_PINS],
      readingQueue: []
    };
  }

  async init() {
    if (!existsSync(this.dataDir)) await mkdir(this.dataDir, { recursive: true });
    const [portfolios, alertsObj, pinsObj, rqObj] = await Promise.all([
      safeReadJson(this.paths.portfolios, null),
      safeReadJson(this.paths.alerts, null),
      safeReadJson(this.paths.pins, null),
      safeReadJson(this.paths.readingQueue, null)
    ]);

    if (Array.isArray(portfolios) && portfolios.length > 0) {
      this.state.portfolios = portfolios;
    } else {
      this.state.portfolios = [
        {
          id: "default-main",
          name: "主交易组合",
          createdAt: new Date().toISOString(),
          transactions: []
        }
      ];
    }

    if (Array.isArray(alertsObj?.alerts)) {
      this.state.alerts = alertsObj.alerts.map((a) => this._normalizeAlert(a));
    } else if (Array.isArray(alertsObj)) {
      this.state.alerts = alertsObj.map((a) => this._normalizeAlert(a));
    }

    if (Array.isArray(pinsObj?.pins)) {
      this.state.pins = pinsObj.pins;
    } else if (Array.isArray(pinsObj)) {
      this.state.pins = pinsObj;
    }

    if (Array.isArray(rqObj?.items)) {
      this.state.readingQueue = this._sanitizeReadingQueue(rqObj.items);
    }
  }

  _enqueue(key, fn) {
    const prev = this.writeQueues.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    this.writeQueues.set(key, next);
    return next;
  }

  async backupDailyRolling(filePath, now = Date.now()) {
    try {
      if (!existsSync(filePath)) return false;
      const today = new Date(now).toISOString().slice(0, 10);
      const bak1 = `${filePath}.bak.1`;
      const bak2 = `${filePath}.bak.2`;
      const bak3 = `${filePath}.bak.3`;

      if (existsSync(bak1)) {
        const st = await stat(bak1);
        const bak1Day = new Date(st.mtimeMs).toISOString().slice(0, 10);
        if (bak1Day === today) return false; // Already took today's rolling backup
      }

      if (existsSync(bak2)) await copyFile(bak2, bak3);
      if (existsSync(bak1)) await copyFile(bak1, bak2);
      await copyFile(filePath, bak1);
      return true;
    } catch (err) {
      log.warn("Rolling backup failed", { filePath, err });
      return false;
    }
  }

  async _writeWithBackup(queueKey, filePath, data) {
    return this._enqueue(queueKey, async () => {
      await this.backupDailyRolling(filePath);
      await atomicWriteJson(filePath, data);
    });
  }

  // ── Pins ──
  getPins() {
    return [...this.state.pins];
  }

  getDefaultPins() {
    return [...DEFAULT_PINS];
  }

  async setPins(pins) {
    const clean = Array.from(new Set((Array.isArray(pins) ? pins : []).map((x) => String(x).trim()).filter(Boolean))).slice(0, 60);
    this.state.pins = clean;
    await this._enqueue("pins", () => atomicWriteJson(this.paths.pins, { pins: clean }));
    return clean;
  }

  async addPin(id) {
    const cleanId = String(id || "").trim();
    if (!cleanId) return this.getPins();
    if (this.state.pins.includes(cleanId)) return this.getPins();
    return this.setPins([...this.state.pins, cleanId]);
  }

  async removePin(id) {
    const cleanId = String(id || "").trim();
    if (!cleanId) return this.getPins();
    return this.setPins(this.state.pins.filter((x) => x !== cleanId));
  }

  async resetPins() {
    return this.setPins([...DEFAULT_PINS]);
  }

  async togglePin(id) {
    const cleanId = String(id || "").trim();
    if (!cleanId) return this.getPins();
    if (this.state.pins.includes(cleanId)) {
      return this.removePin(cleanId);
    }
    return this.addPin(cleanId);
  }

  _normalizeAlert(alert) {
    const triggered = Boolean(alert?.triggered || alert?.status === "triggered");
    const status = alert?.status === "triggered" || triggered ? "triggered" : "armed";
    const cooldownMs = Number.isFinite(Number(alert?.cooldownMs)) && Number(alert.cooldownMs) >= 0 ? Number(alert.cooldownMs) : 0;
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
      cooldownMs
    };
  }

  // ── Alerts ──
  getAlerts() {
    return this.state.alerts.map((a) => ({ ...a }));
  }

  async setAlerts(alerts) {
    const clean = (Array.isArray(alerts) ? alerts : []).slice(0, 100).map((a) => this._normalizeAlert(a));
    this.state.alerts = clean;
    await this._writeWithBackup("alerts", this.paths.alerts, { alerts: clean });
    return this.getAlerts();
  }

  async addAlert(alert) {
    const item = this._normalizeAlert({
      ...alert,
      status: "armed",
      triggered: false,
      triggeredAt: null,
      triggerPrice: null,
      createdAt: new Date().toISOString()
    });
    this.state.alerts = [item, ...this.state.alerts].slice(0, 100);
    await this._writeWithBackup("alerts", this.paths.alerts, { alerts: this.state.alerts });
    return { ...item };
  }

  async markAlertTriggered(id, { triggeredAt = new Date().toISOString(), triggerPrice = null } = {}) {
    const idx = this.state.alerts.findIndex((a) => a.id === id);
    if (idx === -1) return null;
    const updated = {
      ...this.state.alerts[idx],
      status: "triggered",
      triggered: true,
      triggeredAt,
      triggerPrice: triggerPrice != null && Number.isFinite(Number(triggerPrice)) ? Number(triggerPrice) : null
    };
    this.state.alerts[idx] = updated;
    await this._writeWithBackup("alerts", this.paths.alerts, { alerts: this.state.alerts });
    return { ...updated };
  }

  async rearmAlert(id, { cooldownMs } = {}) {
    const idx = this.state.alerts.findIndex((a) => a.id === id);
    if (idx === -1) {
      const err = new Error(`预警不存在：${id}`);
      err.status = 404;
      throw err;
    }
    const nextCooldown =
      cooldownMs !== undefined && Number.isFinite(Number(cooldownMs)) && Number(cooldownMs) >= 0
        ? Number(cooldownMs)
        : this.state.alerts[idx].cooldownMs || 0;
    const updated = {
      ...this.state.alerts[idx],
      status: "armed",
      triggered: false,
      cooldownMs: nextCooldown
    };
    this.state.alerts[idx] = updated;
    await this._writeWithBackup("alerts", this.paths.alerts, { alerts: this.state.alerts });
    return { ...updated };
  }

  async deleteAlert(id) {
    this.state.alerts = this.state.alerts.filter((a) => a.id !== id);
    await this._writeWithBackup("alerts", this.paths.alerts, { alerts: this.state.alerts });
    return this.getAlerts();
  }

  // ── Reading Queue ──
  getReadingQueue() {
    return [...this.state.readingQueue];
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
      if (clean.length >= 80) break;
    }
    return clean;
  }

  async setReadingQueue(items) {
    const clean = this._sanitizeReadingQueue(items);
    this.state.readingQueue = clean;
    await this._enqueue("rq", () => atomicWriteJson(this.paths.readingQueue, { items: clean }));
    return clean;
  }

  // ── Portfolios ──
  getPortfolios() {
    return this.state.portfolios;
  }

  async createPortfolio(name) {
    const cleanName = String(name || "").trim().slice(0, 40) || `组合 ${this.state.portfolios.length + 1}`;
    const pf = {
      id: crypto.randomUUID().slice(0, 10),
      name: cleanName,
      createdAt: new Date().toISOString(),
      transactions: []
    };
    this.state.portfolios.push(pf);
    await this._writeWithBackup("portfolios", this.paths.portfolios, this.state.portfolios);
    return pf;
  }

  async deletePortfolio(id) {
    if (this.state.portfolios.length <= 1) {
      const err = new Error("至少保留一个组合");
      err.status = 400;
      throw err;
    }
    this.state.portfolios = this.state.portfolios.filter((p) => p.id !== id);
    await this._writeWithBackup("portfolios", this.paths.portfolios, this.state.portfolios);
    return this.state.portfolios;
  }

  _sortChronological(transactions) {
    return [...(transactions || [])].sort((a, b) => {
      const da = String(a.date || "");
      const db = String(b.date || "");
      if (da !== db) return da.localeCompare(db);
      const ca = String(a.createdAt || "");
      const cb = String(b.createdAt || "");
      return ca.localeCompare(cb);
    });
  }

  _validateNoOversell(transactions) {
    const holdings = new Map();
    for (const tx of this._sortChronological(transactions)) {
      const key = String(tx.symbol || "").toUpperCase();
      const prevQty = holdings.get(key) || 0;
      if (tx.type === "buy") {
        holdings.set(key, prevQty + tx.qty);
      } else {
        if (tx.qty > prevQty + 1e-10) {
          const err = new Error(`卖出数量 (${tx.qty}) 超过 ${key} 当时持仓 (${Number(prevQty.toFixed(6))})，暂不支持做空`);
          err.status = 400;
          throw err;
        }
        holdings.set(key, Math.max(0, prevQty - tx.qty));
      }
    }
  }

  async addTransaction(portfolioId, tx) {
    const pf = this.state.portfolios.find((p) => p.id === portfolioId);
    if (!pf) {
      const err = new Error(`组合不存在：${portfolioId}`);
      err.status = 404;
      throw err;
    }
    const qty = Number(tx.qty);
    const price = Number(tx.price);
    const symbol = String(tx.symbol || "").trim().toUpperCase();
    if (!symbol || !Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || price <= 0) {
      const err = new Error("标的、数量和单价必须为有效正数");
      err.status = 400;
      throw err;
    }
    const rawDate = tx.date ? String(tx.date).trim() : new Date().toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate) || !Number.isFinite(Date.parse(`${rawDate}T00:00:00Z`))) {
      const err = new Error("交易日期格式无效，应为 YYYY-MM-DD");
      err.status = 400;
      throw err;
    }
    const entry = {
      id: crypto.randomUUID().slice(0, 10),
      symbol,
      instrumentId: tx.instrumentId || null,
      label: String(tx.label || symbol),
      type: tx.type === "sell" ? "sell" : "buy",
      qty,
      price,
      date: rawDate,
      notes: String(tx.notes || "").trim().slice(0, 200),
      createdAt: tx.createdAt || new Date().toISOString()
    };
    this._validateNoOversell([...(pf.transactions || []), entry]);
    pf.transactions.unshift(entry);
    await this._writeWithBackup("portfolios", this.paths.portfolios, this.state.portfolios);
    return { portfolio: pf, transaction: entry };
  }

  async deleteTransaction(portfolioId, txId) {
    const pf = this.state.portfolios.find((p) => p.id === portfolioId);
    if (!pf) {
      const err = new Error(`组合不存在：${portfolioId}`);
      err.status = 404;
      throw err;
    }
    pf.transactions = pf.transactions.filter((t) => t.id !== txId);
    await this._writeWithBackup("portfolios", this.paths.portfolios, this.state.portfolios);
    return pf;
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
      const lines = ["date,symbol,type,qty,price,notes,label"];
      for (const tx of sorted) {
        lines.push(
          [tx.date, tx.symbol, tx.type, tx.qty, tx.price, tx.notes || "", tx.label || tx.symbol]
            .map(csvCell)
            .join(",")
        );
      }
      return { format: "csv", filename: `portfolio-${pf.id}.csv`, content: lines.join("\n") + "\n" };
    }
    return {
      format: "json",
      filename: `portfolio-${pf.id}.json`,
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

  async importPortfolioTransactions(portfolioId, { format = "json", transactions = null, csv = "", mode = "append", resolveSymbol = null } = {}) {
    const pf = this.state.portfolios.find((p) => p.id === portfolioId);
    if (!pf) {
      const err = new Error(`组合不存在：${portfolioId}`);
      err.status = 404;
      throw err;
    }

    let rawList = [];
    if (String(format).toLowerCase() === "csv") {
      rawList = parsePortfolioCsv(csv);
    } else if (Array.isArray(transactions)) {
      rawList = transactions;
    } else if (transactions && Array.isArray(transactions.transactions)) {
      rawList = transactions.transactions;
    } else if (transactions?.portfolio && Array.isArray(transactions.portfolio.transactions)) {
      rawList = transactions.portfolio.transactions;
    } else {
      const err = new Error("导入数据格式无效，缺少 transactions 数组或 CSV 内容");
      err.status = 400;
      throw err;
    }

    if (rawList.length === 0) {
      const err = new Error("导入数据中未包含有效交易流水");
      err.status = 400;
      throw err;
    }
    if (rawList.length > 2000) {
      const err = new Error("单次导入流水最多支持 2000 条");
      err.status = 400;
      throw err;
    }

    const normalized = [];
    for (let i = 0; i < rawList.length; i++) {
      const row = rawList[i];
      const symbol = String(row?.symbol || "").trim().toUpperCase().slice(0, 40);
      const type = String(row?.type || "").trim().toLowerCase();
      const qty = Number(row?.qty);
      const price = Number(row?.price);
      const date = String(row?.date || new Date().toISOString().slice(0, 10)).trim();
      if (!symbol || (type !== "buy" && type !== "sell") || !Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || price <= 0) {
        const err = new Error(`第 ${i + 1} 条流水字段无效（需要有效标的、buy/sell、正数数量与单价）`);
        err.status = 400;
        throw err;
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(`${date}T00:00:00Z`))) {
        const err = new Error(`第 ${i + 1} 条流水日期格式无效：${date}`);
        err.status = 400;
        throw err;
      }
      const quote = typeof resolveSymbol === "function" ? resolveSymbol(symbol) : null;
      normalized.push({
        id: crypto.randomUUID().slice(0, 10),
        symbol: quote?.symbol || symbol,
        instrumentId: quote?.id || row?.instrumentId || null,
        label: String(quote?.label || row?.label || symbol).slice(0, 80),
        type,
        qty,
        price,
        date,
        notes: String(row?.notes || "").trim().slice(0, 200),
        createdAt: new Date(Date.now() + i).toISOString()
      });
    }

    const merged = mode === "replace" ? normalized : [...(pf.transactions || []), ...normalized];
    this._validateNoOversell(merged);
    pf.transactions = [...this._sortChronological(merged)].reverse();
    await this._writeWithBackup("portfolios", this.paths.portfolios, this.state.portfolios);
    return { imported: normalized.length, portfolio: pf };
  }

  computePortfolioSnapshot(portfolioId, marketEngine) {
    const pf = portfolioId
      ? this.state.portfolios.find((p) => p.id === portfolioId)
      : this.state.portfolios[0];
    if (!pf) return null;

    const holdings = new Map();
    const chronological = this._sortChronological(pf.transactions || []);
    let realizedPnl = 0;

    for (const tx of chronological) {
      const key = tx.symbol.toUpperCase();
      const pos = holdings.get(key) || { symbol: key, label: tx.label || key, qty: 0, costTotal: 0, avgCost: 0 };
      if (tx.type === "buy") {
        pos.qty += tx.qty;
        pos.costTotal += tx.qty * tx.price;
        pos.avgCost = pos.qty > 0 ? pos.costTotal / pos.qty : 0;
      } else {
        const sellQty = Math.min(tx.qty, pos.qty);
        realizedPnl += sellQty * (tx.price - pos.avgCost);
        pos.qty -= sellQty;
        pos.costTotal = pos.qty * pos.avgCost;
      }
      holdings.set(key, pos);
    }

    let totalCost = 0;
    let totalMarketValue = 0;
    let totalDayPnl = 0;
    const positions = [];

    for (const pos of holdings.values()) {
      if (pos.qty <= 1e-10) continue;
      const quote = marketEngine.resolveInstrument(pos.symbol);
      const currentPrice = quote?.price ?? pos.avgCost;
      const marketValue = pos.qty * currentPrice;
      const unrealizedPnl = marketValue - pos.costTotal;
      const pnlPercent = pos.costTotal > 0 ? (unrealizedPnl / pos.costTotal) * 100 : 0;
      const dayPct = Number.isFinite(quote?.changePercent) ? quote.changePercent : 0;
      const dayPnl = marketValue * (dayPct / (100 + dayPct));

      totalCost += pos.costTotal;
      totalMarketValue += marketValue;
      totalDayPnl += dayPnl;

      positions.push({
        symbol: pos.symbol,
        instrumentId: quote?.id || pos.symbol.toLowerCase(),
        futuresSymbol: quote?.futuresSymbol || null,
        label: quote?.label || pos.label,
        group: quote?.group || "stocks",
        qty: Number(pos.qty.toFixed(6)),
        avgCost: Number(pos.avgCost.toFixed(4)),
        currentPrice,
        costTotal: Number(pos.costTotal.toFixed(2)),
        marketValue: Number(marketValue.toFixed(2)),
        unrealizedPnl: Number(unrealizedPnl.toFixed(2)),
        pnlPercent: Number(pnlPercent.toFixed(2)),
        dayChangePercent: quote?.changePercent ?? null,
        fundingRate: quote?.fundingRate ?? null,
        weight: 0
      });
    }

    for (const p of positions) {
      p.weight = totalMarketValue > 0 ? Number(((p.marketValue / totalMarketValue) * 100).toFixed(2)) : 0;
    }
    positions.sort((a, b) => b.marketValue - a.marketValue);

    const unrealizedTotal = totalMarketValue - totalCost;
    return {
      portfolioId: pf.id,
      name: pf.name,
      summary: {
        totalCost: Number(totalCost.toFixed(2)),
        totalMarketValue: Number(totalMarketValue.toFixed(2)),
        unrealizedPnl: Number(unrealizedTotal.toFixed(2)),
        unrealizedPnlPercent: totalCost > 0 ? Number(((unrealizedTotal / totalCost) * 100).toFixed(2)) : 0,
        realizedPnl: Number(realizedPnl.toFixed(2)),
        dayPnl: Number(totalDayPnl.toFixed(2)),
        positionCount: positions.length,
        txCount: pf.transactions.length
      },
      positions,
      transactions: [...chronological].reverse().slice(0, 60)
    };
  }

  // ── Translation Cache & News Cold-Start Cache ──
  async loadTranslations() {
    return safeReadJson(this.paths.translations, {});
  }

  async saveTranslations(obj) {
    return this._enqueue("translations", () => atomicWriteJson(this.paths.translations, obj));
  }

  async loadNewsCache() {
    return safeReadJson(this.paths.newsCache, null);
  }

  async saveNewsCache(snapshot) {
    return this._enqueue("newsCache", () => atomicWriteJson(this.paths.newsCache, snapshot));
  }
}
