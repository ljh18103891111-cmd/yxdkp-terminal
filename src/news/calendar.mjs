/**
 * ForexFactory economic calendar feed.
 * Pure mapper (testable) + resilient feed with circuit breaking,
 * single-flight coalescing and a 30-minute in-memory cache.
 */

import { CircuitBreaker, SingleFlight, fetchJson } from "../utils/http.mjs";
import { createLogger } from "../utils/logger.mjs";

const log = createLogger("calendar");

const FEED_URL = "https://nfs.faireconomy.media/ff_calendar_thisweek.json";
const TTL_MS = 30 * 60_000;
const LOOKBACK_MS = 12 * 60 * 60_000;
const MAX_EVENTS = 16;
const MAJOR_COUNTRIES = new Set(["USD", "US", "CNY", "CN", "EUR", "EU", "JPY", "JP", "GBP", "UK"]);
const DEFAULT_IMPACTS = new Set(["high", "medium"]);

const ENERGY_RE = /oil|crude|natural gas|inventor|opec/i;
const CRYPTO_RE = /bitcoin|crypto|stablecoin/i;
const FX_RE = /cpi|inflation|rate|fed|fomc|payroll|unemployment|gdp|pmi|retail sales|ppi|ecb|boj|pboc/i;

function classifyCalendarTitle(title) {
  if (ENERGY_RE.test(title)) return "energy";
  if (CRYPTO_RE.test(title)) return "crypto";
  if (FX_RE.test(title)) return "fx";
  return "stocks";
}

function normalizeImpact(value) {
  const impact = String(value || "").trim().toLowerCase();
  if (impact === "high") return "high";
  if (impact === "medium") return "medium";
  // Low, Holiday and unknown values are all non-critical.
  return "low";
}

/**
 * Normalises a raw ForexFactory weekly array into terminal calendar events.
 * By default keeps only Medium/High impact events for major economies
 * (USD/CNY/EUR/JPY/GBP) from 12h ago onwards, marking past events with `past: true`.
 */
export function mapCalendarEvents(
  raw,
  now = Date.now(),
  { majorOnly = true, impacts = DEFAULT_IMPACTS } = {}
) {
  if (!Array.isArray(raw)) return [];

  const cutoff = now - LOOKBACK_MS;
  const parsed = [];

  for (const item of raw) {
    if (!item || typeof item.title !== "string" || !item.title.trim()) continue;
    const ts = Date.parse(item.date);
    if (!Number.isFinite(ts) || ts < cutoff) continue;
    const impact = normalizeImpact(item.impact);
    if (impacts && !impacts.has(impact)) continue;
    const country = String(item.country || "").trim().toUpperCase();
    if (majorOnly && country && !MAJOR_COUNTRIES.has(country)) continue;
    if (majorOnly && !country) continue;
    const title = item.title.trim();
    parsed.push({
      ts,
      country,
      title,
      impact,
      forecast: String(item.forecast || ""),
      previous: String(item.previous || ""),
      category: classifyCalendarTitle(title)
    });
  }

  parsed.sort((a, b) => a.ts - b.ts);

  return parsed.slice(0, MAX_EVENTS).map((ev, index) => {
    const iso = new Date(ev.ts).toISOString();
    return {
      id: `ff-${index}-${ev.ts}`,
      timestamp: ev.ts,
      past: ev.ts < now,
      date: iso.slice(0, 10),
      time: `${iso.slice(11, 16)} UTC`,
      country: ev.country,
      title: ev.title,
      impact: ev.impact,
      forecast: ev.forecast,
      previous: ev.previous,
      category: ev.category
    };
  });
}

export class EconomicCalendarFeed {
  constructor({ healthTracker, fetchImpl } = {}) {
    this.health = healthTracker;
    this.fetchImpl = fetchImpl;
    this.breaker = new CircuitBreaker({ threshold: 3, cooldownMs: 5 * 60_000 });
    this.sf = new SingleFlight();
    this.events = [];
    this.updatedAt = 0;
    this.timer = null;

    this.health?.register("econ-calendar", {
      name: "宏观财经日历 (ForexFactory)",
      group: "fx",
      kind: "calendar",
      priority: "primary",
      freshnessMs: 90 * 60_000
    });
  }

  async refresh(force = false) {
    const now = Date.now();
    if (!force && this.events.length > 0 && now - this.updatedAt < TTL_MS) {
      return this.events;
    }
    if (this.breaker.isOpen("econ-calendar")) return this.events;

    return this.sf.run("calendarRefresh", async () => {
      const t0 = Date.now();
      try {
        const raw = await fetchJson(FEED_URL, { timeoutMs: 8_000, fetchImpl: this.fetchImpl });
        const mapped = mapCalendarEvents(raw);
        if (mapped.length > 0) {
          this.events = mapped;
          this.updatedAt = Date.now();
          this.health?.markSuccess("econ-calendar", Date.now() - t0);
          this.breaker.recordSuccess("econ-calendar");
        } else {
          // A 200 with no usable upcoming events is a degraded feed, not a crash.
          this.health?.markFailure("econ-calendar", "empty calendar feed", Date.now() - t0);
        }
      } catch (err) {
        this.health?.markFailure("econ-calendar", err, Date.now() - t0);
        this.breaker.recordFailure("econ-calendar");
        // Keep the previous snapshot so the UI stays useful while offline.
      }
      return this.events;
    });
  }

  startPolling(intervalMs = 30 * 60_000) {
    if (this.timer) return;
    this.refresh().catch((err) => log.warn("Initial calendar refresh failed", { err }));
    this.timer = setInterval(() => {
      this.refresh().catch((err) => log.warn("Periodic calendar refresh failed", { err }));
    }, intervalMs);
    this.timer.unref?.();
  }

  stopPolling() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  getEvents() {
    return this.events;
  }

  getUpdatedAt() {
    return this.updatedAt;
  }
}
