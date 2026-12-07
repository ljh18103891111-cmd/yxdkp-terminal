/**
 * Signal Journal & 4H Outcome Evaluator for Yxdkp terminal.
 * - Deduplicates signals by `${id}:${barTime}` and appends to `data/signals-journal.jsonl`.
 * - Evaluates open signals against subsequent 4H bars (TP hit, SL hit, or N-bar expiry).
 * - Computes per-instrument win rate, average R-multiple, and sample count.
 */

import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { atomicWriteJson } from "../storage/store.mjs";
import { createLogger } from "../utils/logger.mjs";

const log = createLogger("signal-journal");
const DEFAULT_HORIZON_BARS = 18; // 18 * 4H = 72 hours (3 days)

/**
 * Pure evaluator: given a directional signal entry and subsequent 4H bars,
 * returns the closed outcome { status, outcome, rMultiple, exitPrice, exitTime, barsHeld }
 * or null if the signal is still open.
 */
export function evaluateSignalAgainstBars(entry, bars, maxHorizonBars = DEFAULT_HORIZON_BARS) {
  if (!entry || (entry.direction !== "long" && entry.direction !== "short")) return null;
  if (!Number.isFinite(entry.entry) || !Number.isFinite(entry.stopLoss) || !Number.isFinite(entry.takeProfit)) return null;
  const risk = Math.abs(entry.entry - entry.stopLoss);
  if (risk <= 0) return null;

  const subsequent = (bars || [])
    .filter((b) => Number.isFinite(b.time) && b.time > entry.barTime)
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
        return { status: "closed", outcome: "loss", rMultiple: -1, exitPrice: entry.stopLoss, exitTime: b.time, barsHeld: i + 1 };
      }
      if (hitTp) {
        const r = Math.abs(entry.takeProfit - entry.entry) / risk;
        return { status: "closed", outcome: "win", rMultiple: Number(r.toFixed(2)), exitPrice: entry.takeProfit, exitTime: b.time, barsHeld: i + 1 };
      }
    } else {
      const hitSl = b.high >= entry.stopLoss;
      const hitTp = b.low <= entry.takeProfit;
      if (hitSl) {
        return { status: "closed", outcome: "loss", rMultiple: -1, exitPrice: entry.stopLoss, exitTime: b.time, barsHeld: i + 1 };
      }
      if (hitTp) {
        const r = Math.abs(entry.entry - entry.takeProfit) / risk;
        return { status: "closed", outcome: "win", rMultiple: Number(r.toFixed(2)), exitPrice: entry.takeProfit, exitTime: b.time, barsHeld: i + 1 };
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

  async recordSignals(signals = []) {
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
        createdAt: new Date().toISOString(),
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

  async evaluateWithBarsMap(barsBySymbol) {
    if (!barsBySymbol || barsBySymbol.size === 0) return 0;
    let updatedCount = 0;
    for (const entry of this.entries) {
      if (entry.status !== "open") continue;
      const bars = barsBySymbol.get(entry.futuresSymbol) || barsBySymbol.get(entry.instrumentId);
      if (!bars || !bars.length) continue;
      const res = evaluateSignalAgainstBars(entry, bars, this.maxHorizonBars);
      if (res) {
        Object.assign(entry, res, { evaluatedAt: new Date().toISOString() });
        updatedCount += 1;
      }
    }

    if (updatedCount > 0) {
      const content = this.entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
      await this._enqueue(() => atomicWriteJson(this.filePath, content));
    }
    return updatedCount;
  }

  getInstrumentStats(instrumentId) {
    const list = this.entries.filter((e) => e.instrumentId === instrumentId);
    const closed = list.filter((e) => e.status === "closed");
    const wins = closed.filter((e) => e.outcome === "win" || (e.outcome === "expired" && (e.rMultiple || 0) > 0)).length;
    const tpWins = closed.filter((e) => e.outcome === "win").length;
    const losses = closed.filter((e) => e.outcome === "loss").length;
    const expired = closed.filter((e) => e.outcome === "expired").length;
    const open = list.length - closed.length;
    const sumR = closed.reduce((acc, e) => acc + (Number.isFinite(e.rMultiple) ? e.rMultiple : 0), 0);
    return {
      samples: list.length,
      closed: closed.length,
      open,
      wins: tpWins,
      losses,
      expired,
      winRatePct: closed.length > 0 ? Number(((wins / closed.length) * 100).toFixed(1)) : null,
      avgR: closed.length > 0 ? Number((sumR / closed.length).toFixed(2)) : null
    };
  }

  getSummary() {
    const closed = this.entries.filter((e) => e.status === "closed");
    const wins = closed.filter((e) => e.outcome === "win" || (e.outcome === "expired" && (e.rMultiple || 0) > 0)).length;
    const sumR = closed.reduce((acc, e) => acc + (Number.isFinite(e.rMultiple) ? e.rMultiple : 0), 0);
    return {
      totalSamples: this.entries.length,
      closed: closed.length,
      open: this.entries.length - closed.length,
      winRatePct: closed.length > 0 ? Number(((wins / closed.length) * 100).toFixed(1)) : null,
      avgR: closed.length > 0 ? Number((sumR / closed.length).toFixed(2)) : null
    };
  }
}
