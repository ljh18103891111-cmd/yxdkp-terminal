import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AlertEngine, checkAlertCrossing } from "../../src/alerts/engine.mjs";
import { backtestAlert, parseAlertExpression } from "../../src/analytics/engine.mjs";
import { LocalStore } from "../../src/storage/store.mjs";

function makeBars(closes, startIso = "2025-06-15") {
  const startMs = Date.parse(`${startIso}T00:00:00Z`);
  return closes.map((c, i) => {
    const t = startMs + i * 86_400_000;
    const date = new Date(t).toISOString().slice(0, 10);
    return { time: t, date, open: c, high: c, low: c, close: c, volume: 100 };
  });
}

function makeLiveMarket(initialQuote) {
  let current = initialQuote;
  return {
    quotesById: new Map(initialQuote ? [[initialQuote.id, initialQuote]] : []),
    setQuote(q) {
      current = q;
      this.quotesById.clear();
      if (q) this.quotesById.set(q.id, q);
    },
    resolveExact(sym) {
      if (!current) return null;
      const s = String(sym || "").toLowerCase();
      if (s === current.id.toLowerCase() || s === current.symbol.toLowerCase()) return current;
      return null;
    },
    getSnapshot() {
      return { quotes: current ? [current] : [], stale: !current };
    },
    on() {},
    off() {}
  };
}

test("A3.1: strict > vs >= and < vs <= match between AlertEngine and backtestAlert on identical sequence", async () => {
  const sequences = [
    { expr: "BTC > 100", seq: [99, 100, 101, 102], expectedTriggers: [101] },
    { expr: "BTC >= 100", seq: [99, 100, 101, 102], expectedTriggers: [100] },
    { expr: "BTC < 100", seq: [101, 100, 99, 98], expectedTriggers: [99] },
    { expr: "BTC <= 100", seq: [101, 100, 99, 98], expectedTriggers: [100] }
  ];

  for (const tc of sequences) {
    const parsed = parseAlertExpression(tc.expr);
    // 1. Backtest
    const bt = backtestAlert(parsed, makeBars(tc.seq));
    assert.equal(bt.hits, tc.expectedTriggers.length, `backtest hits for ${tc.expr}`);

    // 2. Live AlertEngine on exact same observation sequence
    const dir = await mkdtemp(join(tmpdir(), "yxdkp-a3-seq-"));
    try {
      const store = new LocalStore(dir);
      await store.init();
      const market = makeLiveMarket({ id: "bitcoin", symbol: "BTC", label: "比特币", price: tc.seq[0], changePercent: 0 });
      const engine = new AlertEngine({ market, store, enableOsNotify: false });
      engine.start();
      await store.addAlert({ symbol: "BTC", instrumentId: "bitcoin", label: "比特币", op: parsed.op, threshold: parsed.threshold, raw: tc.expr, repeat: true, cooldownMs: 0 });

      const triggeredPrices = [];
      for (const p of tc.seq) {
        market.setQuote({ id: "bitcoin", symbol: "BTC", label: "比特币", price: p, changePercent: 0 });
        const evs = await engine.evaluate();
        for (const ev of evs) triggeredPrices.push(ev.triggerPrice);
      }
      assert.deepEqual(triggeredPrices, tc.expectedTriggers, `live engine triggers for ${tc.expr}`);
      engine.stop();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("A3.2: +% and -% ignore missing values (never coerce null to 0), count 4%->5%->6% once, and reset baseline after outage", async () => {
  assert.equal(checkAlertCrossing({ op: "+%", threshold: 5 }, { price: 100, changePercent: null }, { price: 106, changePercent: 6 }).crossed, false);
  assert.equal(checkAlertCrossing({ op: "-%", threshold: 5 }, { price: 100, changePercent: null }, { price: 94, changePercent: -6 }).crossed, false);

  // Backtest +5% on 4% -> 5% -> 6% triggers once, comparablePairs = 2
  const barsUp = [
    { time: Date.parse("2026-01-01T00:00:00Z"), date: "2026-01-01", close: 100 },
    { time: Date.parse("2026-01-02T00:00:00Z"), date: "2026-01-02", close: 104 },     // +4%
    { time: Date.parse("2026-01-03T00:00:00Z"), date: "2026-01-03", close: 109.2 },   // +5%
    { time: Date.parse("2026-01-04T00:00:00Z"), date: "2026-01-04", close: 115.752 }  // +6%
  ];
  const btUp = backtestAlert(parseAlertExpression("BTC +5%"), barsUp);
  assert.equal(btUp.hits, 1);
  assert.equal(btUp.comparablePairs, 2);

  // Symmetric -5% on -4% -> -5% -> -6% triggers once
  const barsDown = [
    { time: Date.parse("2026-01-01T00:00:00Z"), date: "2026-01-01", close: 100 },
    { time: Date.parse("2026-01-02T00:00:00Z"), date: "2026-01-02", close: 96 },      // -4%
    { time: Date.parse("2026-01-03T00:00:00Z"), date: "2026-01-03", close: 91.2 },    // -5%
    { time: Date.parse("2026-01-04T00:00:00Z"), date: "2026-01-04", close: 85.728 }   // -6%
  ];
  const btDown = backtestAlert(parseAlertExpression("BTC -5%"), barsDown);
  assert.equal(btDown.hits, 1);
  assert.equal(btDown.comparablePairs, 2);

  // Quote outage -> resume at 120 must NOT false-trigger >100 across outage gap!
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-a3-outage-"));
  try {
    const store = new LocalStore(dir);
    await store.init();
    const market = makeLiveMarket({ id: "bitcoin", symbol: "BTC", label: "比特币", price: 95, changePercent: 0 });
    const engine = new AlertEngine({ market, store, enableOsNotify: false });
    engine.start();
    await store.addAlert({ symbol: "BTC", instrumentId: "bitcoin", label: "比特币", op: ">", threshold: 100, raw: "BTC > 100" });

    assert.equal((await engine.evaluate()).length, 0); // establishes baseline 95
    market.setQuote(null); // outage!
    assert.equal((await engine.evaluate()).length, 0); // clears stale baseline
    market.setQuote({ id: "bitcoin", symbol: "BTC", label: "比特币", price: 120, changePercent: 0 }); // resumed!
    assert.equal((await engine.evaluate()).length, 0, "first quote after outage must only re-establish baseline");
    engine.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("A3.3: 1Y full coverage, <1Y listing, 0 history; manual re-arm & delete behavior; monitor status", async () => {
  // Full year (366 bars = 365 days + 1 lead bar)
  const fullYearCloses = Array.from({ length: 366 }, (_, i) => (i === 100 ? 105 : 95));
  const btFull = backtestAlert(parseAlertExpression("BTC > 100"), makeBars(fullYearCloses, "2025-06-15"));
  assert.equal(btFull.status, "ok");
  assert.equal(btFull.fullYearCovered, true);
  assert.equal(btFull.hits, 1);
  assert.equal(btFull.comparablePairs, 365);

  // Short listing (40 bars)
  const shortCloses = Array.from({ length: 40 }, () => 90);
  const btShort = backtestAlert(parseAlertExpression("BTC > 100"), makeBars(shortCloses, "2026-05-01"));
  assert.equal(btShort.status, "ok");
  assert.equal(btShort.fullYearCovered, false);
  assert.equal(btShort.coverageDays, 40);
  assert.equal(btShort.comparablePairs, 39);

  // Empty history -> readable non-null status
  const btEmpty = backtestAlert(parseAlertExpression("BTC > 100"), []);
  assert.ok(btEmpty);
  assert.equal(btEmpty.status, "no_data");
  assert.equal(btEmpty.comparablePairs, 0);
  assert.equal(btEmpty.hitRatePct, null);

  // Manual re-arm triggers again; delete stops triggering; stop changes monitor status
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-a3-rearm-"));
  try {
    const store = new LocalStore(dir);
    await store.init();
    const market = makeLiveMarket({ id: "bitcoin", symbol: "BTC", label: "比特币", price: 98, changePercent: 0 });
    const engine = new AlertEngine({ market, store, enableOsNotify: false });
    assert.equal(engine.getStatus().mode, "stopped");
    engine.start();
    assert.equal(engine.getStatus().mode, "monitoring");

    const alert = await store.addAlert({ symbol: "BTC", instrumentId: "bitcoin", label: "比特币", op: ">", threshold: 100, raw: "BTC > 100", repeat: false });
    await engine.evaluate(); // baseline 98
    market.setQuote({ id: "bitcoin", symbol: "BTC", label: "比特币", price: 102, changePercent: 0 });
    assert.equal((await engine.evaluate()).length, 1);
    assert.equal(engine.getEnrichedAlerts()[0].runtimeStatus, "triggered");

    // Dip and re-cross while still triggered (one-shot) -> does NOT trigger
    market.setQuote({ id: "bitcoin", symbol: "BTC", label: "比特币", price: 98, changePercent: 0 });
    await engine.evaluate();
    market.setQuote({ id: "bitcoin", symbol: "BTC", label: "比特币", price: 103, changePercent: 0 });
    assert.equal((await engine.evaluate()).length, 0);

    // Manually re-arm at 98 -> crossing 103 triggers again!
    market.setQuote({ id: "bitcoin", symbol: "BTC", label: "比特币", price: 98, changePercent: 0 });
    await store.rearmAlert(alert.id);
    engine.seedCurrentPrice(alert, { force: true });
    market.setQuote({ id: "bitcoin", symbol: "BTC", label: "比特币", price: 103, changePercent: 0 });
    assert.equal((await engine.evaluate()).length, 1);

    // Delete alert -> never triggers again
    await store.deleteAlert(alert.id);
    market.setQuote({ id: "bitcoin", symbol: "BTC", label: "比特币", price: 98, changePercent: 0 });
    await engine.evaluate();
    market.setQuote({ id: "bitcoin", symbol: "BTC", label: "比特币", price: 105, changePercent: 0 });
    assert.equal((await engine.evaluate()).length, 0);
    engine.stop();
    assert.equal(engine.getStatus().mode, "stopped");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("A3.4 ④: controllable clock cooldown/repeat, concurrent dedup, notification failure preserves history, sound preference respected", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-a3-b4-"));
  try {
    let nowMs = Date.parse("2026-06-15T10:00:00Z");
    const clock = () => nowMs;
    const store = new LocalStore(dir);
    await store.init();
    const market = makeLiveMarket({ id: "bitcoin", symbol: "BTC", label: "比特币", price: 95, changePercent: 0 });

    let shouldFailNotify = true;
    const notifyCalls = [];
    const engine = new AlertEngine({
      market,
      store,
      clock,
      enableOsNotify: true,
      osNotifyMinIntervalMs: 0,
      notifyImpl: (payload) => {
        notifyCalls.push(payload);
        if (shouldFailNotify) throw new Error("Simulated macOS notification permission denied");
        return true;
      }
    });
    engine.start();

    await store.addAlert({
      symbol: "BTC", instrumentId: "bitcoin", label: "比特币",
      op: ">", threshold: 100, raw: "BTC > 100",
      repeat: true, cooldownMs: 60_000
    });

    await engine.evaluate(nowMs); // baseline 95

    // Fire 3 concurrent evaluations on crossing 95 -> 105: MUST trigger ONLY ONCE!
    market.setQuote({ id: "bitcoin", symbol: "BTC", label: "比特币", price: 105, changePercent: 0 });
    const [r1, r2, r3] = await Promise.all([engine.evaluate(nowMs), engine.evaluate(nowMs), engine.evaluate(nowMs)]);
    const totalFirst = r1.length + r2.length + r3.length;
    assert.equal(totalFirst, 1, "concurrent evaluations must produce exactly 1 trigger");
    // Even though notification failed, trigger history MUST be preserved!
    assert.equal(store.getAlertHistory().length, 1);
    assert.equal(store.getAlertHistory()[0].notification.sent, false);
    assert.equal(engine.getEnrichedAlerts(nowMs)[0].runtimeStatus, "cooldown");

    // Re-cross within cooldown (30s later) -> blocked by cooldown
    nowMs += 30_000;
    market.setQuote({ id: "bitcoin", symbol: "BTC", label: "比特币", price: 95, changePercent: 0 });
    await engine.evaluate(nowMs);
    market.setQuote({ id: "bitcoin", symbol: "BTC", label: "比特币", price: 106, changePercent: 0 });
    assert.equal((await engine.evaluate(nowMs)).length, 0);

    // Disable sound preference, allow notify to succeed, advance past cooldown -> triggers cleanly with sound=false
    await store.setAlertPreferences({ soundEnabled: false, osNotifyEnabled: true });
    shouldFailNotify = false;
    nowMs += 35_000; // total 65s > 60s cooldown
    market.setQuote({ id: "bitcoin", symbol: "BTC", label: "比特币", price: 95, changePercent: 0 });
    await engine.evaluate(nowMs);
    market.setQuote({ id: "bitcoin", symbol: "BTC", label: "比特币", price: 107, changePercent: 0 });
    const secondEvs = await engine.evaluate(nowMs);
    assert.equal(secondEvs.length, 1);
    assert.equal(notifyCalls[notifyCalls.length - 1].sound, false);
    assert.ok(!notifyCalls[notifyCalls.length - 1].script.includes("sound name"));
    assert.equal(store.getAlertHistory().length, 2);

    engine.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
