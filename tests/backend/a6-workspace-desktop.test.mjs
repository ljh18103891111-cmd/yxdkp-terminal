import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceStore } from "../../electron/workspace-store.mjs";
import { DesktopProxyManager } from "../../electron/proxy.mjs";
import { redactSensitiveString, sanitizeLogMeta } from "../../src/utils/logger.mjs";

function makeMockUpstreamSession() {
  return {
    lastProxyConfig: null,
    async setProxy(cfg) { this.lastProxyConfig = cfg; },
    async resolveProxy() { return "DIRECT"; },
    async fetch() { return { ok: true, status: 200 }; }
  };
}

test("A6.1: partitioned workspace state & drawings survive across restarts; editing/deleting one drawing group preserves others", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-a6-1-"));
  const wsPath = join(dir, "workspace-state.json");
  const settingsPath = join(dir, "desktop-settings.json");
  try {
    // Launch 1 (simulating random port A)
    const ws1 = new WorkspaceStore(wsPath);
    await ws1.init();
    const pm1 = new DesktopProxyManager({ settingsPath, upstreamSession: makeMockUpstreamSession() });
    pm1.saveTheme("black-yellow");

    const r1 = await ws1.savePatch({
      ui: { deskSymbol: "ethereum", deskInterval: "1h", deskShowMa: true, deskShowVol: false, density: "compact", timeZone: "UTC" },
      layouts: { leftWidth: 290, rightWidth: 340, bottomHeight: 210 }
    });
    assert.equal(r1.ok, true);

    const r2 = await ws1.savePatch({
      drawings: {
        "bitcoin:4h": [{ id: "d1", type: "hline", price: 70000 }],
        "ethereum:1h": [{ id: "d2", type: "trend", p1: 3400, p2: 3600 }]
      }
    });
    assert.equal(r2.ok, true);

    // Modify ONLY bitcoin:4h drawings -> ethereum:1h AND ui/layouts stay untouched!
    const r3 = await ws1.savePatch({
      drawings: { "bitcoin:4h": [{ id: "d1", type: "hline", price: 71000 }] }
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.state.drawings["ethereum:1h"][0].id, "d2");
    assert.equal(r3.state.ui.deskSymbol, "ethereum");
    assert.equal(r3.state.layouts.leftWidth, 290);

    // Launch 2 on same userData dir (simulating new random port B)
    const ws2 = new WorkspaceStore(wsPath);
    const loaded = await ws2.init();
    const pm2 = new DesktopProxyManager({ settingsPath, upstreamSession: makeMockUpstreamSession() });
    assert.equal(pm2.getTheme(), "black-yellow");
    assert.equal(loaded.ui.deskSymbol, "ethereum");
    assert.equal(loaded.ui.deskInterval, "1h");
    assert.equal(loaded.ui.deskShowMa, true);
    assert.equal(loaded.ui.deskShowVol, false);
    assert.equal(loaded.layouts.leftWidth, 290);
    assert.equal(loaded.drawings["bitcoin:4h"][0].price, 71000);
    assert.equal(loaded.drawings["ethereum:1h"][0].id, "d2");

    // Explicitly clearing bitcoin:4h does NOT delete ethereum:1h
    const r4 = await ws2.savePatch({ drawings: { "bitcoin:4h": [] } });
    assert.equal(r4.ok, true);
    assert.equal(r4.state.drawings["bitcoin:4h"], undefined);
    assert.equal(r4.state.drawings["ethereum:1h"][0].id, "d2");

    // Agent B C6 payload shape compatibility: { hlines, trends }, schemaVersion=2, migratedLegacyV1, watchlistGroups, scanPrefs
    const rB = await ws2.savePatch({
      schemaVersion: 2,
      migratedLegacyV1: true,
      drawings: { "solana:15m": { hlines: [150.5], trends: [[{ time: 1000, value: 140 }, { time: 2000, value: 160 }]] } },
      watchlistGroups: [{ id: "grp-1", name: "加密", color: "#F6C945", symbols: ["bitcoin", "solana"] }],
      scanPrefs: { scope: "fast", scenario: "baseline" }
    });
    assert.equal(rB.ok, true);
    assert.deepEqual(rB.state.drawings["solana:15m"].hlines, [150.5]);
    assert.equal(rB.state.watchlistGroups[0].name, "加密");
    assert.equal(rB.state.migratedLegacyV1, true);
    // Clearing { hlines: [], trends: [] } deletes ONLY solana:15m
    const rB2 = await ws2.savePatch({ drawings: { "solana:15m": { hlines: [], trends: [] } } });
    assert.equal(rB2.ok, true);
    assert.equal(rB2.state.drawings["solana:15m"], undefined);
    assert.equal(rB2.state.drawings["ethereum:1h"][0].id, "d2");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("A6.2: rapid consecutive saves flushed before quit recover latest state; corrupt/empty/legacy files boot cleanly without overwriting; idempotent migration", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-a6-2-"));
  const wsPath = join(dir, "workspace-state.json");
  try {
    // 1. Rapid concurrent saves followed by flush() (quit simulation)
    const ws = new WorkspaceStore(wsPath);
    await ws.init();
    const p1 = ws.savePatch({ layouts: { leftWidth: 250 } });
    const p2 = ws.savePatch({ layouts: { leftWidth: 310 } });
    const p3 = ws.savePatch({ drawings: { "btc:1m": [{ id: "line-final", price: 69500 }] } });
    await ws.flush();
    await Promise.all([p1, p2, p3]);

    const reloaded = new WorkspaceStore(wsPath);
    const st = await reloaded.init();
    assert.equal(st.layouts.leftWidth, 310);
    assert.equal(st.drawings["btc:1m"][0].id, "line-final");

    // 2. Idempotent legacy migration: first call migrates missing fields, second call does NOT overwrite!
    const mig1 = await reloaded.migrateLegacy({
      migrationKey: "localStorage-v1",
      ui: { deskSymbol: "solana", deskInterval: "15m" },
      drawings: { "sol:15m": [{ id: "old-sol" }] }
    });
    assert.equal(mig1.ok, true);
    assert.equal(mig1.migrated, true);
    assert.equal(mig1.state.ui.deskSymbol, "solana");

    await reloaded.savePatch({ ui: { deskSymbol: "nvda" } });
    const mig2 = await reloaded.migrateLegacy({
      migrationKey: "localStorage-v1",
      ui: { deskSymbol: "solana" }
    });
    assert.equal(mig2.ok, true);
    assert.equal(mig2.migrated, false);
    assert.equal(mig2.state.ui.deskSymbol, "nvda");

    // 3. Corrupt file preserved untouched on init & recoverable from .bak.1
    const goodBackup = await readFile(wsPath, "utf8");
    await writeFile(`${wsPath}.bak.1`, goodBackup, "utf8");
    await writeFile(wsPath, "{{corrupt workspace", "utf8");
    const corruptWs = new WorkspaceStore(wsPath);
    const bootState = await corruptWs.init();
    assert.equal(bootState._meta.status, "corrupt");
    assert.equal(await readFile(wsPath, "utf8"), "{{corrupt workspace", "must NOT overwrite corrupt workspace file silently");
    const restoreRes = await corruptWs.restoreBackup("bak.1", { confirm: true });
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.state.ui.deskSymbol, "nvda");

    // 4. Empty file boots cleanly without crashing
    const emptyPath = join(dir, "empty-ws.json");
    await writeFile(emptyPath, "", "utf8");
    const emptyWs = new WorkspaceStore(emptyPath);
    const emptyState = await emptyWs.init();
    assert.equal(emptyState._meta.status, "corrupt");
    assert.deepEqual(emptyState.drawings, {});

    // 5. Legacy unversioned format loads cleanly
    const legacyPath = join(dir, "legacy-ws.json");
    await writeFile(legacyPath, JSON.stringify({ deskSymbol: "xauusd", drawings: { "xauusd:1d": [{ id: "g1" }] } }), "utf8");
    const legWs = new WorkspaceStore(legacyPath);
    const legState = await legWs.init();
    assert.equal(legState.ui.deskSymbol, "xauusd");
    assert.equal(legState.drawings["xauusd:1d"][0].id, "g1");

    // 6. Save failure (validation or disk error) reports clear error without mutating state
    const badPatch = await legWs.savePatch({ __proto__: {}, unknownKey: 123 });
    assert.equal(badPatch.ok, false);
    assert.ok(badPatch.error);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("A6.3 & A6.4: theme change preserves proxy settings independently, and fault logger redacts proxy passwords & user ledgers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-a6-3-"));
  const settingsPath = join(dir, "desktop-settings.json");
  try {
    const pm = new DesktopProxyManager({ settingsPath, upstreamSession: makeMockUpstreamSession() });
    await pm.updateProxy({ proxyMode: "manual", proxyUrl: "http://alice:supersecret@127.0.0.1:7897" });
    assert.equal(pm.getSettings().proxyMode, "manual");

    // Switching theme must NOT alter saved proxy config
    pm.saveTheme("light");
    assert.equal(pm.getTheme(), "light");
    assert.equal(pm.getSettings().proxyMode, "manual");
    assert.equal(pm.getSettings().proxyUrl, "http://alice:supersecret@127.0.0.1:7897");

    // Reload from disk -> both theme and proxy intact
    const pm2 = new DesktopProxyManager({ settingsPath, upstreamSession: makeMockUpstreamSession() });
    assert.equal(pm2.getTheme(), "light");
    assert.equal(pm2.getSettings().proxyMode, "manual");

    // Logger redaction check (A6.4)
    const redacted = redactSensitiveString("Proxy connect failed: http://alice:supersecret@127.0.0.1:7897 password=mysecret");
    assert.ok(!redacted.includes("supersecret"));
    assert.ok(!redacted.includes("mysecret"));
    const safeMeta = sanitizeLogMeta({ proxyUrl: "http://u:p@1.2.3.4:8080", transactions: [{ symbol: "BTC", qty: 99 }], module: "test" });
    assert.equal(safeMeta.proxyUrl, "[REDACTED]");
    assert.equal(safeMeta.transactions, "[REDACTED]");
    assert.equal(safeMeta.module, "test");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
