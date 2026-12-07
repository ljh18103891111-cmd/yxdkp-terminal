/**
 * Server-side Edge-Triggered Alert Engine for Yxdkp terminal.
 * - Detects price & 24h changePercent crossings (prev -> curr) on every market update.
 * - Persists armed -> triggered transitions with triggeredAt & triggerPrice.
 * - Supports cooldowns and manual re-arming (PATCH /api/persist/alerts?id=).
 * - Emits "alert" events for SSE broadcast and sends rate-limited macOS notifications via execFile('osascript').
 */

import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import { createLogger } from "../utils/logger.mjs";

const log = createLogger("alerts");

export function escapeAppleScriptString(str) {
  return String(str ?? "")
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .slice(0, 220);
}

/**
 * Pure crossing check between previous quote observation and current quote observation.
 * Returns { crossed: true, metricValue } or { crossed: false }.
 */
export function checkAlertCrossing(alert, prevQuote, currQuote) {
  if (!alert || !prevQuote || !currQuote) return { crossed: false };
  const threshold = Number(alert.threshold);
  if (!Number.isFinite(threshold)) return { crossed: false };

  const op = alert.op;
  if (op === ">" || op === ">=" || op === "<" || op === "<=") {
    const prev = Number(prevQuote.price);
    const curr = Number(currQuote.price);
    if (!Number.isFinite(prev) || !Number.isFinite(curr)) return { crossed: false };
    if (op === ">") return { crossed: prev <= threshold && curr > threshold, metricValue: curr };
    if (op === ">=") return { crossed: prev < threshold && curr >= threshold, metricValue: curr };
    if (op === "<") return { crossed: prev >= threshold && curr < threshold, metricValue: curr };
    if (op === "<=") return { crossed: prev > threshold && curr <= threshold, metricValue: curr };
  }

  // +% and -% are based on 24h changePercent
  if (op === "+%" || op === "-%") {
    const prevPct = Number(prevQuote.changePercent);
    const currPct = Number(currQuote.changePercent);
    if (!Number.isFinite(prevPct) || !Number.isFinite(currPct)) return { crossed: false };
    if (op === "+%") return { crossed: prevPct < threshold && currPct >= threshold, metricValue: currPct };
    if (op === "-%") return { crossed: prevPct > -threshold && currPct <= -threshold, metricValue: currPct };
  }

  return { crossed: false };
}

export class AlertEngine extends EventEmitter {
  constructor({
    market,
    store,
    enableOsNotify = process.platform === "darwin" && !process.env.NODE_TEST_CONTEXT,
    notifyImpl = null,
    osNotifyMinIntervalMs = 3_000,
    osNotifyWindowMs = 60_000,
    osNotifyMaxPerWindow = 6
  } = {}) {
    super();
    this.market = market;
    this.store = store;
    this.enableOsNotify = enableOsNotify;
    this.notifyImpl = notifyImpl;
    this.osNotifyMinIntervalMs = osNotifyMinIntervalMs;
    this.osNotifyWindowMs = osNotifyWindowMs;
    this.osNotifyMaxPerWindow = osNotifyMaxPerWindow;

    this.prevStateByKey = new Map(); // instrumentId/symbol -> { price, changePercent }
    this.notifyTimestamps = [];
    this._onUpdate = () => {
      this.evaluate().catch((err) => log.warn("Alert evaluation failed", { err }));
    };
  }

  start() {
    if (!this.market) return;
    this.market.on("update", this._onUpdate);
  }

  stop() {
    if (!this.market) return;
    this.market.off("update", this._onUpdate);
  }

  _quoteKey(quote) {
    return String(quote.id || quote.futuresSymbol || quote.symbol || "").toLowerCase();
  }

  _findQuote(alert) {
    if (!this.market) return null;
    if (alert.instrumentId) {
      const q = this.market.quotesById?.get(alert.instrumentId) || this.market.resolveExact?.(alert.instrumentId);
      if (q && Number.isFinite(q.price)) return q;
    }
    if (alert.symbol) {
      const q = this.market.resolveExact?.(alert.symbol);
      if (q && Number.isFinite(q.price)) return q;
    }
    return null;
  }

  seedCurrentPrice(alert) {
    const q = this._findQuote(alert);
    if (!q) return;
    const key = this._quoteKey(q);
    if (!this.prevStateByKey.has(key)) {
      this.prevStateByKey.set(key, { price: q.price, changePercent: q.changePercent ?? null });
    }
  }

  _canSendOsNotification(now = Date.now()) {
    this.notifyTimestamps = this.notifyTimestamps.filter((ts) => now - ts < this.osNotifyWindowMs);
    if (this.notifyTimestamps.length >= this.osNotifyMaxPerWindow) return false;
    const last = this.notifyTimestamps[this.notifyTimestamps.length - 1];
    if (last && now - last < this.osNotifyMinIntervalMs) return false;
    return true;
  }

  sendMacNotification({ title, subtitle, message }) {
    if (!this.enableOsNotify && !this.notifyImpl) return false;
    const now = Date.now();
    if (!this._canSendOsNotification(now)) {
      log.debug("macOS notification rate-limited", { title });
      return false;
    }
    this.notifyTimestamps.push(now);

    const safeTitle = escapeAppleScriptString(title);
    const safeSub = escapeAppleScriptString(subtitle);
    const safeMsg = escapeAppleScriptString(message);
    const script = `display notification "${safeMsg}" with title "${safeTitle}" subtitle "${safeSub}" sound name "Glass"`;

    if (typeof this.notifyImpl === "function") {
      try {
        this.notifyImpl({ title: safeTitle, subtitle: safeSub, message: safeMsg, script });
      } catch (err) {
        log.warn("Custom notifyImpl failed", { err });
      }
      return true;
    }

    execFile("osascript", ["-e", script], { timeout: 3_000 }, (err) => {
      if (err) log.debug("osascript notification failed", { err });
    });
    return true;
  }

  async evaluate(now = Date.now()) {
    if (!this.store || !this.market) return [];
    const alerts = this.store.getAlerts();
    const triggeredEvents = [];
    const seenKeysThisTick = new Map();

    for (const alert of alerts) {
      const q = this._findQuote(alert);
      if (!q || !Number.isFinite(q.price)) continue;
      const key = this._quoteKey(q);
      const curr = { price: q.price, changePercent: q.changePercent ?? null };
      seenKeysThisTick.set(key, curr);

      const prev = this.prevStateByKey.get(key);
      if (!prev) {
        // First observation seeds baseline without false level-triggering
        continue;
      }

      const status = alert.status || (alert.triggered ? "triggered" : "armed");
      let isArmed = status === "armed";
      if (!isArmed && alert.cooldownMs > 0 && alert.triggeredAt) {
        const elapsed = now - Date.parse(alert.triggeredAt);
        if (Number.isFinite(elapsed) && elapsed >= alert.cooldownMs) {
          isArmed = true;
        }
      }
      if (!isArmed) continue;

      const check = checkAlertCrossing(alert, prev, curr);
      if (!check.crossed) continue;

      const triggeredAt = new Date(now).toISOString();
      const updated = await this.store.markAlertTriggered(alert.id, {
        triggeredAt,
        triggerPrice: q.price
      });

      const isPctOp = alert.op === "+%" || alert.op === "-%";
      const ruleDesc = isPctOp
        ? `24h 涨跌幅 ${alert.op} ${alert.threshold}%`
        : `${alert.op} ${alert.threshold}`;
      const evPayload = {
        alert: updated || { ...alert, status: "triggered", triggered: true, triggeredAt, triggerPrice: q.price },
        quote: {
          id: q.id,
          symbol: q.symbol,
          label: q.label,
          price: q.price,
          changePercent: q.changePercent ?? null,
          precision: q.precision ?? 2
        },
        prevPrice: prev.price,
        triggerPrice: q.price,
        triggeredAt,
        message: `${q.label} (${q.symbol}) 现价 ${q.price} 穿越预警线 ${ruleDesc}`
      };

      triggeredEvents.push(evPayload);
      this.emit("alert", evPayload);
      this.sendMacNotification({
        title: `Yxdkp 预警触发 · ${q.symbol}`,
        subtitle: `${q.label} ${ruleDesc}`,
        message: `现价 ${q.price}${q.changePercent != null ? ` (24h ${q.changePercent >= 0 ? "+" : ""}${q.changePercent}%)` : ""}`
      });
    }

    for (const [key, snap] of seenKeysThisTick.entries()) {
      this.prevStateByKey.set(key, snap);
    }

    return triggeredEvents;
  }
}
