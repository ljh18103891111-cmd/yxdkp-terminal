/**
 * Server-side Edge-Triggered Alert Engine for Yxdkp terminal.
 * - Single shared crossing primitive (`checkAlertCrossing`) used by both live engine and backtester.
 * - Never coerces missing/null metrics into 0; resets baseline across quote outages.
 * - Serializes concurrent evaluations so one crossing emits exactly one trigger record.
 * - Supports one-shot & repeating rules, cooldowns, persisted trigger history, and notification preferences.
 */

import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import { createLogger } from "../utils/logger.mjs";

const log = createLogger("alerts");

export function toFiniteNumberOrNull(v) {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function escapeAppleScriptString(str) {
  return String(str ?? "")
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .slice(0, 220);
}

/**
 * Pure crossing check between previous observation and current observation.
 * Shared by AlertEngine (live) and backtestAlert (historical).
 * Returns { crossed, comparable, metricValue?, prevValue?, reason? }.
 */
export function checkAlertCrossing(alert, prevQuote, currQuote) {
  if (!alert || !prevQuote || !currQuote) {
    return { crossed: false, comparable: false, reason: "missing_observation" };
  }
  const threshold = toFiniteNumberOrNull(alert.threshold);
  if (threshold === null) {
    return { crossed: false, comparable: false, reason: "invalid_threshold" };
  }

  const op = alert.op;
  if (op === ">" || op === ">=" || op === "<" || op === "<=") {
    const prev = toFiniteNumberOrNull(prevQuote.price);
    const curr = toFiniteNumberOrNull(currQuote.price);
    if (prev === null || curr === null) {
      return { crossed: false, comparable: false, reason: "missing_price" };
    }
    let crossed = false;
    if (op === ">") crossed = prev <= threshold && curr > threshold;
    else if (op === ">=") crossed = prev < threshold && curr >= threshold;
    else if (op === "<") crossed = prev >= threshold && curr < threshold;
    else if (op === "<=") crossed = prev > threshold && curr <= threshold;
    return { crossed, comparable: true, metricValue: curr, prevValue: prev };
  }

  // +% and -% compare percentage change observations (24h rolling live / daily return in backtest)
  if (op === "+%" || op === "-%") {
    const prevPct = toFiniteNumberOrNull(prevQuote.changePercent);
    const currPct = toFiniteNumberOrNull(currQuote.changePercent);
    if (prevPct === null || currPct === null) {
      return { crossed: false, comparable: false, reason: "missing_change_percent" };
    }
    let crossed = false;
    if (op === "+%") crossed = prevPct < threshold && currPct >= threshold;
    else if (op === "-%") crossed = prevPct > -threshold && currPct <= -threshold;
    return { crossed, comparable: true, metricValue: currPct, prevValue: prevPct };
  }

  return { crossed: false, comparable: false, reason: "unsupported_operator" };
}

export class AlertEngine extends EventEmitter {
  constructor({
    market,
    store,
    clock = () => Date.now(),
    enableOsNotify = process.platform === "darwin" && !process.env.NODE_TEST_CONTEXT,
    notifyImpl = null,
    osNotifyMinIntervalMs = 3_000,
    osNotifyWindowMs = 60_000,
    osNotifyMaxPerWindow = 6
  } = {}) {
    super();
    this.market = market;
    this.store = store;
    this.clock = clock;
    this.enableOsNotify = enableOsNotify;
    this.notifyImpl = notifyImpl;
    this.osNotifyMinIntervalMs = osNotifyMinIntervalMs;
    this.osNotifyWindowMs = osNotifyWindowMs;
    this.osNotifyMaxPerWindow = osNotifyMaxPerWindow;

    this.running = false;
    this.prevStateByKey = new Map(); // key -> { price, changePercent, updatedAt }
    this.notifyTimestamps = [];
    this.lastNotifyError = null;
    this._evalChain = Promise.resolve();
    this._onUpdate = () => {
      this.evaluate().catch((err) => log.warn("Alert evaluation failed", { err }));
    };
  }

  start() {
    if (this.running) return;
    this.running = true;
    if (!this.market) return;
    this.market.on("update", this._onUpdate);
  }

  stop() {
    this.running = false;
    if (!this.market) return;
    this.market.off("update", this._onUpdate);
  }

  _quoteKey(quote) {
    return String(quote.id || quote.futuresSymbol || quote.symbol || "").toLowerCase();
  }

  _alertKey(alert) {
    return String(alert.instrumentId || alert.symbol || "").toLowerCase();
  }

  _findQuote(alert) {
    if (!this.market) return null;
    let q = null;
    if (alert.instrumentId) {
      q = this.market.quotesById?.get(alert.instrumentId) || this.market.resolveExact?.(alert.instrumentId) || null;
    }
    if (!q && alert.symbol) {
      q = this.market.resolveExact?.(alert.symbol) || null;
    }
    if (!q) return null;
    const price = toFiniteNumberOrNull(q.price);
    if (price === null || price <= 0) return null;
    if (q.status === "offline" || q.stale === true) return null;
    return q;
  }

  seedCurrentPrice(alert, { force = false } = {}) {
    const q = this._findQuote(alert);
    const key = q ? this._quoteKey(q) : this._alertKey(alert);
    if (!q) {
      if (force && key) this.prevStateByKey.delete(key);
      return;
    }
    if (force || !this.prevStateByKey.has(key)) {
      this.prevStateByKey.set(key, {
        price: toFiniteNumberOrNull(q.price),
        changePercent: toFiniteNumberOrNull(q.changePercent),
        updatedAt: q.asOf || q.updatedAt || null
      });
    }
  }

  getNotificationCapability() {
    const prefs = this.store?.getAlertPreferences?.() || {
      osNotifyEnabled: true,
      soundEnabled: true,
      desktopBannerEnabled: true
    };
    const osNotifySupported = process.platform === "darwin" || typeof this.notifyImpl === "function";
    return {
      platform: process.platform,
      osNotifySupported,
      osNotifyEnabled: Boolean((this.enableOsNotify || typeof this.notifyImpl === "function") && prefs.osNotifyEnabled),
      soundEnabled: Boolean(prefs.soundEnabled),
      desktopBannerEnabled: Boolean(prefs.desktopBannerEnabled),
      permissionNote: process.platform === "darwin"
        ? "macOS 系统通知需在「系统设置 → 通知」中允许脚本/应用推送；通知失败时触发历史仍会保留"
        : "当前系统依赖桌面应用内弹窗通知",
      lastError: this.lastNotifyError
    };
  }

  computeAlertRuntimeStatus(alert, now = this.clock()) {
    if (!this.running) {
      return { runtimeStatus: "stopped", cooldownRemainingMs: 0 };
    }
    const status = alert.status || (alert.triggered ? "triggered" : "armed");
    if (status === "paused") {
      return { runtimeStatus: "paused", cooldownRemainingMs: 0 };
    }
    if (status === "triggered") {
      const canRepeat = Boolean(alert.repeat || (alert.cooldownMs > 0 && alert.repeat !== false));
      if (canRepeat && alert.cooldownMs > 0 && alert.triggeredAt) {
        const elapsed = now - Date.parse(alert.triggeredAt);
        if (Number.isFinite(elapsed) && elapsed < alert.cooldownMs) {
          return { runtimeStatus: "cooldown", cooldownRemainingMs: Math.max(0, alert.cooldownMs - elapsed) };
        }
        // Cooldown expired: actively waiting for next re-crossing
        const q = this._findQuote(alert);
        return { runtimeStatus: q ? "monitoring" : "waiting_market", cooldownRemainingMs: 0 };
      }
      if (canRepeat && alert.cooldownMs === 0) {
        const q = this._findQuote(alert);
        return { runtimeStatus: q ? "monitoring" : "waiting_market", cooldownRemainingMs: 0 };
      }
      return { runtimeStatus: "triggered", cooldownRemainingMs: 0 };
    }

    const q = this._findQuote(alert);
    return { runtimeStatus: q ? "monitoring" : "waiting_market", cooldownRemainingMs: 0 };
  }

  getEnrichedAlerts(now = this.clock()) {
    const alerts = this.store?.getAlerts?.() || [];
    return alerts.map((a) => {
      const rt = this.computeAlertRuntimeStatus(a, now);
      return {
        ...a,
        runtimeStatus: rt.runtimeStatus,
        cooldownRemainingMs: rt.cooldownRemainingMs,
        lastTriggeredAt: a.triggeredAt || null
      };
    });
  }

  getStatus(now = this.clock()) {
    const enriched = this.getEnrichedAlerts(now);
    const monitoringCount = enriched.filter((a) => a.runtimeStatus === "monitoring").length;
    const waitingCount = enriched.filter((a) => a.runtimeStatus === "waiting_market").length;
    const triggeredCount = enriched.filter((a) => a.runtimeStatus === "triggered").length;
    const cooldownCount = enriched.filter((a) => a.runtimeStatus === "cooldown").length;
    const snap = this.market?.getSnapshot?.();
    const hasQuotes = Boolean(snap && Array.isArray(snap.quotes) && snap.quotes.length > 0 && !snap.stale);

    let mode = "stopped";
    if (this.running) {
      mode = hasQuotes || monitoringCount > 0 ? "monitoring" : "waiting_market";
    }

    return {
      running: this.running,
      mode,
      scopeNote: process.platform === "darwin"
        ? "本地服务运行期间持续监控预警（macOS 关闭窗口但未退出应用时仍保持后台监控；完全退出应用后停止监控）"
        : "本地服务运行期间持续监控预警；完全退出应用后停止监控",
      counts: {
        total: enriched.length,
        monitoring: monitoringCount,
        waitingMarket: waitingCount,
        triggered: triggeredCount,
        cooldown: cooldownCount
      },
      notification: this.getNotificationCapability()
    };
  }

  _canSendOsNotification(now = this.clock()) {
    this.notifyTimestamps = this.notifyTimestamps.filter((ts) => now - ts < this.osNotifyWindowMs);
    if (this.notifyTimestamps.length >= this.osNotifyMaxPerWindow) return false;
    const last = this.notifyTimestamps[this.notifyTimestamps.length - 1];
    if (last && now - last < this.osNotifyMinIntervalMs) return false;
    return true;
  }

  sendMacNotification({ title, subtitle, message, now = this.clock() }) {
    const prefs = this.store?.getAlertPreferences?.() || {
      osNotifyEnabled: true,
      soundEnabled: true,
      desktopBannerEnabled: true
    };
    if (!prefs.osNotifyEnabled) {
      return { attempted: false, sent: false, reason: "disabled_by_preference", sound: false, error: null };
    }
    if (!this.enableOsNotify && !this.notifyImpl) {
      return { attempted: false, sent: false, reason: "os_notify_disabled", sound: Boolean(prefs.soundEnabled), error: null };
    }
    if (!this._canSendOsNotification(now)) {
      log.debug("macOS notification rate-limited", { title });
      return { attempted: false, sent: false, reason: "rate_limited", sound: Boolean(prefs.soundEnabled), error: null };
    }
    this.notifyTimestamps.push(now);

    const safeTitle = escapeAppleScriptString(title);
    const safeSub = escapeAppleScriptString(subtitle);
    const safeMsg = escapeAppleScriptString(message);
    const soundPart = prefs.soundEnabled ? ' sound name "Glass"' : "";
    const script = `display notification "${safeMsg}" with title "${safeTitle}" subtitle "${safeSub}"${soundPart}`;

    if (typeof this.notifyImpl === "function") {
      try {
        const res = this.notifyImpl({
          title: safeTitle,
          subtitle: safeSub,
          message: safeMsg,
          sound: Boolean(prefs.soundEnabled),
          script
        });
        if (res === false) {
          const errMsg = "通知派发返回失败";
          this.lastNotifyError = errMsg;
          return { attempted: true, sent: false, reason: "dispatch_failed", sound: Boolean(prefs.soundEnabled), error: errMsg };
        }
        this.lastNotifyError = null;
        return { attempted: true, sent: true, reason: null, sound: Boolean(prefs.soundEnabled), error: null };
      } catch (err) {
        const errMsg = err?.message || String(err);
        this.lastNotifyError = errMsg;
        log.warn("Custom notifyImpl failed", { err });
        return { attempted: true, sent: false, reason: "dispatch_error", sound: Boolean(prefs.soundEnabled), error: errMsg };
      }
    }

    execFile("osascript", ["-e", script], { timeout: 3_000 }, (err) => {
      if (err) {
        this.lastNotifyError = err?.message || "osascript failed";
        log.debug("osascript notification failed", { err });
      }
    });
    return { attempted: true, sent: true, reason: null, sound: Boolean(prefs.soundEnabled), error: null };
  }

  evaluate(now = this.clock()) {
    const task = this._evalChain.then(
      () => this._evaluateSerialized(now),
      () => this._evaluateSerialized(now)
    );
    this._evalChain = task.catch(() => {});
    return task;
  }

  async _evaluateSerialized(now = this.clock()) {
    if (!this.store || !this.market) return [];
    const alerts = this.store.getAlerts();
    const triggeredEvents = [];
    const seenKeysThisTick = new Map();
    const missingKeysThisTick = new Set();

    for (const alert of alerts) {
      const q = this._findQuote(alert);
      if (!q) {
        // Quote unavailable/offline/stale: clear previous baseline so recovery establishes a fresh baseline!
        const missKey = this._alertKey(alert);
        if (missKey) missingKeysThisTick.add(missKey);
        continue;
      }

      const key = this._quoteKey(q);
      const curr = {
        price: toFiniteNumberOrNull(q.price),
        changePercent: toFiniteNumberOrNull(q.changePercent),
        updatedAt: q.asOf || q.updatedAt || null
      };
      seenKeysThisTick.set(key, curr);

      const prev = this.prevStateByKey.get(key);
      if (!prev) {
        // First valid observation (or first after outage) only establishes baseline
        continue;
      }

      const status = alert.status || (alert.triggered ? "triggered" : "armed");
      if (status === "paused") continue;

      let isEligible = status === "armed";
      if (!isEligible && status === "triggered") {
        const canRepeat = Boolean(alert.repeat || (alert.cooldownMs > 0 && alert.repeat !== false));
        if (canRepeat) {
          if (!alert.cooldownMs || alert.cooldownMs <= 0) {
            isEligible = true;
          } else if (alert.triggeredAt) {
            const elapsed = now - Date.parse(alert.triggeredAt);
            if (Number.isFinite(elapsed) && elapsed >= alert.cooldownMs) {
              isEligible = true;
            }
          }
        }
      }
      if (!isEligible) continue;

      const check = checkAlertCrossing(alert, prev, curr);
      if (!check.crossed) continue;

      const triggeredAt = new Date(now).toISOString();
      const updated = await this.store.markAlertTriggered(alert.id, {
        triggeredAt,
        triggerPrice: curr.price
      });
      if (!updated) continue; // Alert was deleted concurrently

      const isPctOp = alert.op === "+%" || alert.op === "-%";
      const ruleDesc = isPctOp
        ? `24h 涨跌幅 ${alert.op} ${alert.threshold}%`
        : `${alert.op} ${alert.threshold}`;
      const message = `${q.label} (${q.symbol}) 现价 ${curr.price} 穿越预警线 ${ruleDesc}`;

      const notifyResult = this.sendMacNotification({
        title: `Yxdkp 预警触发 · ${q.symbol}`,
        subtitle: `${q.label} ${ruleDesc}`,
        message: `现价 ${curr.price}${curr.changePercent != null ? ` (24h ${curr.changePercent >= 0 ? "+" : ""}${curr.changePercent}%)` : ""}`,
        now
      });

      const historyEntry = await this.store.appendAlertHistory?.({
        alertId: updated.id,
        symbol: q.symbol,
        instrumentId: q.id,
        label: q.label,
        op: alert.op,
        threshold: alert.threshold,
        prevValue: check.prevValue ?? prev.price,
        triggerPrice: curr.price,
        metricValue: check.metricValue ?? curr.price,
        triggeredAt,
        message,
        notification: notifyResult
      });

      const prefs = this.store.getAlertPreferences?.() || { osNotifyEnabled: true, soundEnabled: true, desktopBannerEnabled: true };
      const evPayload = {
        alert: {
          ...updated,
          ...this.computeAlertRuntimeStatus(updated, now),
          lastTriggeredAt: triggeredAt
        },
        historyEntry: historyEntry || null,
        quote: {
          id: q.id,
          symbol: q.symbol,
          label: q.label,
          price: curr.price,
          changePercent: curr.changePercent,
          precision: q.precision ?? 2
        },
        prevPrice: prev.price,
        prevValue: check.prevValue ?? prev.price,
        triggerPrice: curr.price,
        metricValue: check.metricValue ?? curr.price,
        triggeredAt,
        message,
        notification: notifyResult,
        preferences: {
          osNotifyEnabled: Boolean(prefs.osNotifyEnabled),
          soundEnabled: Boolean(prefs.soundEnabled),
          desktopBannerEnabled: Boolean(prefs.desktopBannerEnabled)
        }
      };

      triggeredEvents.push(evPayload);
      this.emit("alert", evPayload);
    }

    for (const key of missingKeysThisTick) {
      if (!seenKeysThisTick.has(key)) {
        this.prevStateByKey.delete(key);
      }
    }
    for (const [key, snap] of seenKeysThisTick.entries()) {
      this.prevStateByKey.set(key, snap);
    }

    return triggeredEvents;
  }
}
