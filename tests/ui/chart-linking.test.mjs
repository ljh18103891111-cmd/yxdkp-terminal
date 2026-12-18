import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  applyLivePriceTick, computePreservedLogicalRange, describeViewport, intervalToMs, linkedLogicalRange
} from "../../public/js/charts.js";
import { createMultiChartManager } from "../../public/js/multichart.js";
import { doesKlineMatchTarget, loadChartHistory } from "../../public/js/api.js";

const intervals = ["1m", "1h", "4h", "1d"];
const symbols = ["bitcoin", "ethereum", "xauusd", "nvda"];
const configs = symbols.map((symbol, i) => ({ symbol, interval: intervals[i] }));
const epoch = Date.UTC(2026, 11, 18, 16);
function series(iv, count = iv === "1d" ? 268 : 500) {
  const step = intervalToMs(iv);
  return Array.from({ length: count }, (_, i) => {
    const time = Math.floor(epoch / step) * step - (count - 1 - i) * step;
    return { _t: time / 1000, time, open: 100, high: 104, low: 96, close: 99, volume: 50 };
  });
}

test("1m / 1h / 4h / 1d keep candle count and right margin in either direction", () => {
  for (const source of intervals) {
    const bars = series(source);
    for (const gap of [6, -80.5]) {
      const to = bars.length - 1 + gap;
      const view = describeViewport({ from: to - 75.25, to }, bars, source);
      for (const dest of intervals) {
        const target = series(dest);
        const next = linkedLogicalRange(view, target, dest);
        assert.equal(next.to - next.from, 75.25);
        assert.equal(next.to - (target.length - 1), gap);
      }
    }
  }
});

test("same-period history anchors to time across a missing bar, short history never collapses", () => {
  const bars = series("1m");
  const view = describeViewport({ from: 180.25, to: 300.25 }, bars, "1m");
  const other = bars.filter((_, i) => i !== 13);
  assert.deepEqual(linkedLogicalRange(view, other, "1m"), { from: 179.25, to: 299.25 });
  const short = linkedLogicalRange(view, series("1d", 17), "1d");
  assert.equal(short.to - short.from, 120);
  assert.ok(short.from < 0 && short.to >= 16);
  assert.equal(linkedLogicalRange(view, [], "1h"), null);
  assert.equal(describeViewport({ from: 10, to: NaN }, bars, "1h"), null);
  const reset = computePreservedLogicalRange({ newBars: bars });
  assert.deepEqual(reset, { from: 390, to: 505 });
});

test("stale, malformed and misaligned candles cannot stretch OHLC; real exchange ranges are retained", () => {
  const last = { ...series("1m").at(-1), eventTimeMs: epoch + 2000 };
  const tick = { ...last, volume: 51, eventTimeMs: epoch + 2500 };
  for (const patch of [{ low: 0 }, { low: 101 }, { high: 99 }, { eventTimeMs: epoch }, { volume: 1 }, { time: epoch + 1000 }]) {
    assert.equal(applyLivePriceTick([last], { ...tick, ...patch }, 60000).changed, false);
  }
  assert.equal(applyLivePriceTick([{ ...last, isClosed: true }], tick, 60000).changed, false);
  assert.equal(applyLivePriceTick([last], 9999, 60000, epoch + 600000).changed, false);
  const fixed = applyLivePriceTick([{ ...last, high: 9999 }], tick, 60000);
  assert.equal(fixed.bar.high, 104);
  assert.equal(applyLivePriceTick([last], { ...tick, high: 500, close: 499 }, 60000).bar.high, 500);
});

test("a shared ticker cannot override a conflicting contract, id or interval", () => {
  const quote = { id: "bitcoin", symbol: "BTC", futuresSymbol: "BTCUSDT" };
  const target = { quote, interval: "1m" };
  assert.equal(doesKlineMatchTarget({ ...quote, futuresSymbol: "BTCUSDC" }, target), false);
  assert.equal(doesKlineMatchTarget({ id: "other", symbol: "BTC" }, target), false);
  assert.equal(doesKlineMatchTarget({ ...quote, interval: "4h" }, target), false);
  assert.equal(doesKlineMatchTarget({ symbol: "BTCUSDT", interval: "1m" }, target), true);
});

test("history retries offline results, stops on switch, and never retries unknown symbols", async t => {
  const offline = { status: "offline", bars: [] };
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => Response.json(++calls === 1 ? offline : { bars: [1] }));
  const controller = new AbortController();
  assert.deepEqual((await loadChartHistory("/", controller.signal, null, [1])).bars, [1]);
  calls = 0;
  await assert.rejects(loadChartHistory("/", controller.signal, () => queueMicrotask(() => controller.abort()), [1000]), { name: "AbortError" });
  assert.equal(calls, 1);
  t.mock.method(globalThis, "fetch", async () => Response.json({}, { status: 404 }));
  await assert.rejects(loadChartHistory("/", new AbortController().signal, assert.fail, [1]), { status: 404 });
});

class ElementStub {
  dataset = {};
  options = [];
  classList = { add() {}, remove() {}, toggle() {} };
  nodes = new Map();
  children = [];
  events = {};
  querySelector(name) {
    if (!this.nodes.has(name)) this.nodes.set(name, new ElementStub());
    return this.nodes.get(name);
  }
  addEventListener(name, fn) { this.events[name] = fn; }
  appendChild(el) { this.children.push(el); }
  remove() {}
}
function history(symbol, iv) {
  return { quote: { id: symbol, futuresSymbol: symbol.toUpperCase() + "USDT" }, effectiveInterval: iv, bars: series(iv) };
}
async function fixture(t, fetchHistory = async (symbol, iv) => history(symbol, iv)) {
  let id = 0;
  const frames = new Map(), charts = [], active = [], host = new ElementStub();
  const frame = () => {
    const calls = [...frames.values()];
    frames.clear();
    for (const fn of calls) fn();
  };
  for (const [key, value] of Object.entries({
    document: { createElement: () => new ElementStub() },
    requestAnimationFrame: fn => { frames.set(++id, fn); return id; },
    cancelAnimationFrame: key => frames.delete(key)
  })) {
    const old = globalThis[key];
    globalThis[key] = value;
    t.after(() => { if (old === undefined) delete globalThis[key]; else globalThis[key] = old; });
  }
  const manager = createMultiChartManager({
    containerEl: host, fetchHistory, onActivePaneChange: (...args) => active.push(args),
    createChart: (_mount, _hud, events) => {
      const c = {
        events, updates: [], cursors: [], refreshed: [], resets: 0, live: 0,
        setData(data) { this.data = data; },
        getViewport() { return { span: 115, interval: this.data.interval, rightGap: 6 }; },
        setLinkedViewport(view) { this.updates.push(view); return true; },
        setCrosshairExternal(point) { this.cursors.push(point); },
        syncBars(data) { this.refreshed.push(data); },
        resetView() { this.resets++; },
        updateLivePrice() { this.live++; },
        destroy() { this.destroyed = true; }
      };
      charts.push(c);
      return c;
    }
  });
  manager.configure({ mode: 4, paneConfigs: configs, sync: { timeRange: true, crosshair: true } });
  await new Promise(resolve => setImmediate(resolve));
  frame();
  charts.forEach(c => c.updates.length = 0);
  t.after(() => manager.destroyAll());
  return { manager, charts, frame, frames, active, host };
}

test("100 wheel changes coalesce to one per destination; late echoes do not feed back", async t => {
  const { charts, host, frame, frames, manager } = await fixture(t);
  const canvas = host.children[1].querySelector(".mc-canvas-host");
  canvas.events.wheel();
  canvas.events.pointerenter();
  for (let i = 0; i < 100; i++) {
    charts[1].events.onVisibleRangeChange({ span: 120 - i, rightGap: 5 });
    charts[1].events.onCrosshairSync({ time: i });
  }
  assert.equal(frames.size, 1);
  frame();
  for (const i of [0, 2, 3]) {
    assert.deepEqual(charts[i].updates, [{ span: 21, rightGap: 5 }]);
    charts[i].events.onVisibleRangeChange({ span: 2, rightGap: -300 });
  }
  frame();
  assert.equal(frames.size, 0);
  assert.deepEqual(charts.map(c => c.cursors.at(-1)?.time), [99, undefined, 99, 99]);
  assert.equal(charts[1].updates.length, 0);
  manager.setSync({ timeRange: false });
  charts[1].events.onVisibleRangeChange({ span: 50 });
  frame();
  assert.equal(charts[0].updates.length, 1);
  manager.resetView();
  frame();
  assert.ok(charts.every(c => c.resets === 1 && c.cursors.at(-1) === null));
});

test("active ETH 1h changes to 5m alone, stale refresh and prior interval packets are ignored", async t => {
  const { charts, host, manager, active } = await fixture(t);
  host.children[1].events.pointerdown();
  assert.deepEqual(active.at(-1).slice(0, 3), [1, "ethereum", "1h"]);
  const pending = [];
  manager.resyncAll((sym, iv, signal) => new Promise(resolve => pending.push({ resolve, signal })));
  await manager.setIntervalOnActive("5m");
  assert.equal(pending[1].signal.aborted, true);
  pending[1].resolve(history("ethereum", "1h"));
  pending[0].resolve(history("bitcoin", "1m"));
  await Promise.resolve();
  assert.deepEqual(charts.map(c => c.refreshed.length), [1, 0, 0, 0]);
  assert.deepEqual(manager.getVisibleSubscriptions().map(x => x.interval), ["1m", "5m", "4h", "1d"]);
  assert.equal(manager.updateLiveKline({ instrumentId: "ethereum", interval: "1h" }), 0);
  assert.equal(manager.updateLiveKline({ instrumentId: "ethereum", interval: "5m" }), 1);
  assert.deepEqual(charts.map(c => c.live), [0, 1, 0, 0]);
  host.children[3].events.pointerdown();
  manager.configure({ mode: 2 });
  assert.equal(active.at(-1)[0], 0);
  assert.ok(charts[2].destroyed && charts[3].destroyed);
  manager.configure({ mode: 1 });
  assert.equal(manager.getInstanceCount(), 0);
  assert.deepEqual(manager.getVisibleSubscriptions(), []);
});

test("reset recovers a failed pane without refetching three healthy panes", async t => {
  let count = 0;
  const { manager, charts } = await fixture(t, async (symbol, iv) => {
    if (++count === 1) return { bars: [] };
    return history(symbol, iv);
  });
  assert.equal(charts.length, 3);
  manager.resetView();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count, 5);
  assert.equal(manager.getVisibleSubscriptions().length, 4);
});

test("shared desktop chart disables vendor logo while Help retains credit and app branding", async () => {
  const source = await readFile(new URL("../../public/js/charts.js", import.meta.url), "utf8");
  const page = await readFile(new URL("../../public/index.html", import.meta.url), "utf8");
  assert.match(source, /attributionLogo:\s*false/);
  assert.doesNotMatch(source, /attributionLogo:\s*true/);
  assert.match(page, /yxdkp-icon\.png/);
  assert.match(page, /class="chart-credit".*TradingView Lightweight Charts™/);
  assert.match(page, /href="https:\/\/www.tradingview.com\/"/);
});
