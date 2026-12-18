/**
 * Signal Journal & 4H Outcome Evaluator for Yxdkp terminal.
 * - Deduplicates signals by `${id}:${barTime}` and appends to `data/signals-journal.jsonl`.
 * - Evaluates open signals strictly against subsequent CLOSED 4H bars (TP hit, SL hit, or N-bar expiry).
 * - Conservative same-bar tie-breaker: if both SL and TP touched in the same bar, SL hits first.
 * - Consistent win-rate formula: wins = tpWins + expiredWins, denominator = closed (null when closed === 0).
 */

import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { atomicWriteJson } from "../storage/store.mjs";
import { createLogger } from "../utils/logger.mjs";

const log = createLogger("signal-journal");
export const DEFAULT_HORIZON_BARS = 18; // 18 * 4H = 72 hours (3 days)
const FOUR_HOURS_MS = 4 * 60 * 60_000;

/**
 * Pure evaluator: given a directional signal entry and subsequent CLOSED 4H bars,
 * returns the closed outcome { status, outcome, rMultiple, exitPrice, exitTime, barsHeld, tieBreaker? }
 * or null if the signal is still open.
 */
export function evaluateSignalAgainstBars(
  entry,
  bars,
  maxHorizonBars = DEFAULT_HORIZON_BARS,
  { nowMs = null } = {}
) {
  if (!entry || (entry.direction !== "long" && entry.direction !== "short")) return null;
  if (!Number.isFinite(entry.entry) || !Number.isFinite(entry.stopLoss) || !Number.isFinite(entry.takeProfit)) return null;
  const risk = Math.abs(entry.entry - entry.stopLoss);
  if (risk <= 0) return null;

  const subsequent = (bars || [])
    .filter((b) => {
      if (!b || !Number.isFinite(b.time) || b.time <= entry.barTime) return false;
      if (b.isClosed === false) return false;
      if (nowMs !== null && Number.isFinite(b.closeTime) && b.closeTime > nowMs) return false;
      if (nowMs !== null && b.closeTime == null && b.time + FOUR_HOURS_MS > nowMs) return false;
      return Number.isFinite(b.high) && Number.isFinite(b.low) && Number.isFinite(b.close);
    })
    .sort((a, b) => a.time - b.time);

  const horizon = Math.max(1, Number(maxHorizonBars) || DEFAULT_HORIZON_BARS);
  const limit = Math.min(subsequent.length, horizon);

  for (let i = 0; i < limit; i++) {
    const b = subsequent[i];
    if (entry.direction === "long") {
      const hitSl = b.low <= entry.stopLoss;
      const hitTp = b.high >= entry.takeProfit;
      // Conservative tie-breaker: if both touched within same bar, assume stop-loss first
      if (hitSl) {
        return {
          status: "closed",
          outcome: "loss",
          rMultiple: -1,
          exitPrice: entry.stopLoss,
          exitTime: b.time,
          barsHeld: i + 1,
          ...(hitTp ? { tieBreaker: "sl_first" } : {})
        };
      }
      if (hitTp) {
        const r = Math.abs(entry.takeProfit - entry.entry) / risk;
        return {
          status: "closed",
          outcome: "win",
          rMultiple: Number(r.toFixed(2)),
          exitPrice: entry.takeProfit,
          exitTime: b.time,
          barsHeld: i + 1
        };
      }
    } else {
      const hitSl = b.high >= entry.stopLoss;
      const hitTp = b.low <= entry.takeProfit;
      if (hitSl) {
        return {
          status: "closed",
          outcome: "loss",
          rMultiple: -1,
          exitPrice: entry.stopLoss,
          exitTime: b.time,
          barsHeld: i + 1,
          ...(hitTp ? { tieBreaker: "sl_first" } : {})
        };
      }
      if (hitTp) {
        const r = Math.abs(entry.entry - entry.takeProfit) / risk;
        return {
          status: "closed",
          outcome: "win",
          rMultiple: Number(r.toFixed(2)),
          exitPrice: entry.takeProfit,
          exitTime: b.time,
          barsHeld: i + 1
        };
      }
    }
  }

  if (subsequent.length >= horizon) {
    const lastB = subsequent[horizon - 1];
    const r = entry.direction === "long"
      ? (lastB.close - entry.entry) / risk
      : (entry.entry - lastB.close) / risk;
    return {
      status: "closed",
      outcome: "expired",
      rMultiple: Number(r.toFixed(2)),
      exitPrice: lastB.close,
      exitTime: lastB.time,
      barsHeld: horizon
    };
  }

  return null;
}

function summarizeEntries(list) {
  const closed = list.filter((e) => e.status === "closed");
  const open = list.length - closed.length;
  const tpWins = closed.filter((e) => e.outcome === "win").length;
  const expiredWins = closed.filter((e) => e.outcome === "expired" && Number(e.rMultiple) > 0).length;
  const expiredLosses = closed.filter((e) => e.outcome === "expired" && Number(e.rMultiple) <= 0).length;
  const losses = closed.filter((e) => e.outcome === "loss").length;
  const expired = expiredWins + expiredLosses;
  const wins = tpWins + expiredWins; // Matches winRatePct numerator exactly!
  const sumR = closed.reduce((acc, e) => acc + (Number.isFinite(e.rMultiple) ? e.rMultiple : 0), 0);
  return {
    samples: list.length,
    totalSamples: list.length,
    closed: closed.length,
    open,
    wins,
    countedWins: wins,
    tpWins,
    expiredWins,
    expiredLosses,
    losses,
    expired,
    winDefinition: "tp_or_positive_expiry",
    winFormula: "(tpWins + expiredWins) / closed",
    winRatePct: closed.length > 0 ? Number(((wins / closed.length) * 100).toFixed(1)) : null,
    avgR: closed.length > 0 ? Number((sumR / closed.length).toFixed(2)) : null
  };
}

export class SignalJournal {
  constructor(dataDir, { maxHorizonBars = DEFAULT_HORIZON_BARS } = {}) {
    this.dataDir = resolve(dataDir);
    this.filePath = resolve(this.dataDir, "signals-journal.jsonl");
    this.maxHorizonBars = maxHorizonBars;
    this.entries = [];
    this.seenKeys = new Set();
    this._writeQueue = Promise.resolve();
  }

  async init() {
    if (!existsSync(this.dataDir)) await mkdir(this.dataDir, { recursive: true });
    if (!existsSync(this.filePath)) return;
    try {
      const raw = await readFile(this.filePath, "utf8");
      const lines = raw.split(/\r?\n/).filter((l) => l.trim());
      for (const line of lines) {
        try {
          const obj = JSON.parse(line);
          if (!obj || !obj.id || !obj.barTime) continue;
          const key = `${obj.id}:${obj.barTime}`;
          if (this.seenKeys.has(key)) continue;
          this.seenKeys.add(key);
          this.entries.push(obj);
        } catch (err) {
          log.debug("Skipping malformed signal journal line", { err });
        }
      }
    } catch (err) {
      log.warn("Failed to read signal journal", { filePath: this.filePath, err });
    }
  }

  _enqueue(fn) {
    const next = this._writeQueue.then(fn, fn);
    this._writeQueue = next;
    return next;
  }

  async flush() {
    await this._writeQueue.catch(() => {});
  }

  async recordSignals(signals = [], { nowMs = Date.now() } = {}) {
    const fresh = [];
    for (const sig of signals) {
      if (!sig || (sig.direction !== "long" && sig.direction !== "short")) continue;
      if (!sig.id || !Number.isFinite(sig.barTime)) continue;
      if (!Number.isFinite(sig.entry) || !Number.isFinite(sig.stopLoss) || !Number.isFinite(sig.takeProfit)) continue;
      const key = `${sig.id}:${sig.barTime}`;
      if (this.seenKeys.has(key)) continue;
      this.seenKeys.add(key);
      const entry = {
        key,
        id: sig.id,
        instrumentId: sig.instrumentId,
        symbol: sig.symbol,
        futuresSymbol: sig.futuresSymbol,
        timeframe: sig.timeframe || "4H",
        barTime: sig.barTime,
        direction: sig.direction,
        strength: sig.strength,
        entry: sig.entry,
        stopLoss: sig.stopLoss,
        takeProfit: sig.takeProfit,
        riskReward: sig.riskReward,
        createdAt: new Date(nowMs).toISOString(),
        status: "open",
        outcome: null,
        rMultiple: null,
        exitPrice: null,
        exitTime: null,
        barsHeld: 0
      };
      this.entries.push(entry);
      fresh.push(entry);
    }

    if (fresh.length > 0) {
      const payload = fresh.map((e) => JSON.stringify(e)).join("\n") + "\n";
      await this._enqueue(async () => {
        if (!existsSync(this.dataDir)) await mkdir(this.dataDir, { recursive: true });
        await appendFile(this.filePath, payload, { encoding: "utf8", mode: 0o600 });
      });
    }
    return fresh;
  }

  async evaluateWithBarsMap(barsBySymbol, { nowMs = null } = {}) {
    if (!barsBySymbol || barsBySymbol.size === 0) return 0;
    let updatedCount = 0;
    const evalIso = new Date(nowMs ?? Date.now()).toISOString();
    for (const entry of this.entries) {
      if (entry.status !== "open") continue;
      const bars = barsBySymbol.get(entry.futuresSymbol) || barsBySymbol.get(entry.instrumentId);
      if (!bars || !bars.length) continue;
      const res = evaluateSignalAgainstBars(entry, bars, this.maxHorizonBars, { nowMs });
      if (res) {
        Object.assign(entry, res, { evaluatedAt: evalIso });
        updatedCount += 1;
      }
    }

    if (updatedCount > 0) {
      const content = this.entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
      await this._enqueue(() => atomicWriteJson(this.filePath, content));
    }
    return updatedCount;
  }

  getPreviousEntry(instrumentId, beforeBarTime = Infinity) {
    let best = null;
    for (const e of this.entries) {
      if (e.instrumentId !== instrumentId) continue;
      if (Number.isFinite(beforeBarTime) && e.barTime >= beforeBarTime) continue;
      if (!best || e.barTime > best.barTime) best = e;
    }
    return best ? { ...best } : null;
  }

  getInstrumentStats(instrumentId) {
    const list = this.entries.filter((e) => e.instrumentId === instrumentId);
    return summarizeEntries(list);
  }

  getSummary() {
    return summarizeEntries(this.entries);
  }

  getFilteredSummary({ instrumentId = "", direction = "" } = {}) {
    let list = this.entries;
    if (instrumentId) list = list.filter((e) => e.instrumentId === instrumentId || e.symbol === instrumentId);
    if (direction === "long" || direction === "short") list = list.filter((e) => e.direction === direction);
    return summarizeEntries(list);
  }

  getHistory({ instrumentId = "", direction = "", status = "", limit = 100 } = {}) {
    let list = this.entries;
    if (instrumentId) list = list.filter((e) => e.instrumentId === instrumentId || e.symbol === instrumentId);
    if (direction === "long" || direction === "short") list = list.filter((e) => e.direction === direction);
    if (status === "open" || status === "closed") list = list.filter((e) => e.status === status);
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
    return [...list]
      .sort((a, b) => (b.barTime || 0) - (a.barTime || 0))
      .slice(0, safeLimit)
      .map((e) => ({ ...e }));
  }

  getEquityCurve({ instrumentId = "", direction = "" } = {}) {
    let closed = this.entries.filter((e) => e.status === "closed" && Number.isFinite(e.rMultiple));
    if (instrumentId) closed = closed.filter((e) => e.instrumentId === instrumentId || e.symbol === instrumentId);
    if (direction === "long" || direction === "short") closed = closed.filter((e) => e.direction === direction);
    closed.sort((a, b) => (a.exitTime || a.barTime) - (b.exitTime || b.barTime));
    let cumulativeR = 0;
    return closed.map((e, idx) => {
      cumulativeR = Number((cumulativeR + e.rMultiple).toFixed(2));
      return {
        index: idx + 1,
        signalKey: e.key || `${e.id}:${e.barTime}`,
        id: e.id,
        instrumentId: e.instrumentId,
        symbol: e.symbol,
        direction: e.direction,
        strength: e.strength ?? null,
        entry: e.entry ?? null,
        exitPrice: e.exitPrice ?? null,
        barsHeld: e.barsHeld ?? null,
        barTime: e.barTime,
        exitTime: e.exitTime,
        createdAt: e.createdAt || null,
        evaluatedAt: e.evaluatedAt || null,
        outcome: e.outcome,
        rMultiple: e.rMultiple,
        cumulativeR
      };
    });
  }
}
