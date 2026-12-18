import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalStore } from "../../src/storage/store.mjs";
import { createServer } from "../../server.mjs";

function makeJsonRes(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map(),
    async json() { return data; },
    async text() { return JSON.stringify(data); }
  };
}

function makeMockFetch() {
  return async (url) => {
    const s = String(url);
    if (s.includes("/fapi/v1/exchangeInfo")) {
      return makeJsonRes({
        symbols: [
          { symbol: "BTCUSDT", status: "TRADING", contractType: "PERPETUAL", baseAsset: "BTC", quoteAsset: "USDT", filters: [{ filterType: "PRICE_FILTER", tickSize: "0.1" }] },
          { symbol: "ETHUSDT", status: "TRADING", contractType: "PERPETUAL", baseAsset: "ETH", quoteAsset: "USDT", filters: [{ filterType: "PRICE_FILTER", tickSize: "0.01" }] }
        ]
      });
    }
    if (s.includes("/fapi/v1/fundingInfo")) return makeJsonRes([]);
    if (s.includes("/fapi/v1/ticker/24hr")) {
      return makeJsonRes([
        { symbol: "BTCUSDT", lastPrice: "70000", openPrice: "69000", priceChange: "1000", priceChangePercent: "1.45", highPrice: "71000", lowPrice: "68000", volume: "1000", quoteVolume: "70000000", count: 500, closeTime: Date.now() },
        { symbol: "ETHUSDT", lastPrice: "3500", openPrice: "3400", priceChange: "100", priceChangePercent: "2.94", highPrice: "3600", lowPrice: "3350", volume: "5000", quoteVolume: "17500000", count: 400, closeTime: Date.now() }
      ]);
    }
    if (s.includes("/fapi/v1/premiumIndex")) return makeJsonRes([]);
    if (s.includes("/fapi/v1/klines")) return makeJsonRes([]);
    return makeJsonRes({}, 404);
  };
}

async function withTempStore(fn, opts = {}) {
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-a1-"));
  try {
    const store = new LocalStore(dir, opts);
    await store.init();
    await fn(store, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("A1.1: deleting buy after sell fails with oversell details; deleting sell then buy succeeds; distinct instrumentIds separated", async () => {
  await withTempStore(async (store, dir) => {
    const pfId = store.getPortfolios()[0].id;
    const { transaction: buyTx } = await store.addTransaction(pfId, {
      symbol: "BTC", instrumentId: "bitcoin", label: "比特币", type: "buy", qty: 1, price: 100, date: "2026-01-01"
    });
    const { transaction: sellTx } = await store.addTransaction(pfId, {
      symbol: "BTC", instrumentId: "bitcoin", label: "比特币", type: "sell", qty: 1, price: 110, date: "2026-01-02"
    });

    await assert.rejects(
      () => store.deleteTransaction(pfId, buyTx.id),
      (err) => err.status === 400 && err.code === "OVERSELL_VIOLATION" && err.details?.affectedTxId === sellTx.id
    );

    const reloaded = new LocalStore(dir);
    await reloaded.init();
    assert.equal(reloaded.getPortfolios()[0].transactions.length, 2);

    // Same symbol with different contract instrumentId must NOT share inventory!
    await reloaded.addTransaction(pfId, {
      symbol: "ABC", instrumentId: "abc-usdt", type: "buy", qty: 2, price: 10, date: "2026-01-03"
    });
    await assert.rejects(
      () => reloaded.addTransaction(pfId, {
        symbol: "ABC", instrumentId: "abc-usdc", type: "sell", qty: 1, price: 11, date: "2026-01-04"
      }),
      (err) => err.status === 400 && err.code === "OVERSELL_VIOLATION"
    );

    // Deleting sell then buy succeeds cleanly
    await reloaded.deleteTransaction(pfId, sellTx.id);
    await reloaded.deleteTransaction(pfId, buyTx.id);
    assert.equal(reloaded.getPortfolios()[0].transactions.filter((t) => t.symbol === "BTC").length, 0);
  });
});

test("A1.2: export -> re-import preview detects duplicates (JSON & CSV), cancel writes nothing, skip keeps holdings, keep allows legitimate duplicate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yxdkp-a1-http-"));
  const inst = await createServer({ port: 0, dataDir: dir, autoPoll: false, fetchImpl: makeMockFetch() });
  const { host, port } = await inst.listen();
  const base = `http://${host}:${port}`;
  try {
    await inst.market.refreshAll(true);
    const pfId = inst.store.getPortfolios()[0].id;
    const txRes = await fetch(`${base}/api/portfolios/${pfId}/tx`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ symbol: "BTC", type: "buy", qty: 1, price: 50000, date: "2026-01-10" })
    });
    assert.equal(txRes.status, 201);

    // Export JSON and preview twice -> detects ID duplicate without writing disk
    const exportedJson = await (await fetch(`${base}/api/portfolios/${pfId}/export?format=json`)).json();
    const previewRes = await fetch(`${base}/api/portfolios/${pfId}/import/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ format: "json", transactions: exportedJson, mode: "append" })
    });
    assert.equal(previewRes.status, 200);
    const preview = await previewRes.json();
    assert.equal(preview.duplicateCount, 1);
    assert.equal(preview.duplicateRows[0].matchType, "id");
    assert.equal(preview.newCount, 0);
    assert.equal(preview.invalidCount, 0);

    // Cancel (no write) -> disk still has 1 tx
    const onDiskBefore = JSON.parse(await readFile(join(dir, "portfolios.json"), "utf8"));
    assert.equal(onDiskBefore[0].transactions.length, 1);

    // Confirm with duplicateAction=skip -> holdings unchanged (qty stays 1)
    const skipRes = await fetch(`${base}/api/portfolios/${pfId}/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ format: "json", transactions: exportedJson, mode: "append", duplicateAction: "skip" })
    });
    assert.equal(skipRes.status, 200);
    const skipData = await skipRes.json();
    assert.equal(skipData.imported, 0);
    assert.equal(skipData.skippedDuplicates, 1);
    assert.equal(skipData.snapshot.positions[0].qty, 1);

    // Confirm legitimate same-day same-price trade via CSV with duplicateAction=keep -> qty becomes 2!
    const csvDup = "date,symbol,type,qty,price,notes\n2026-01-10,BTC,buy,1,50000,second fill\n";
    const csvPrev = await (await fetch(`${base}/api/portfolios/${pfId}/import/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ format: "csv", csv: csvDup, mode: "append" })
    })).json();
    assert.equal(csvPrev.duplicateCount, 1);
    assert.equal(csvPrev.duplicateRows[0].matchType, "fields");

    const keepRes = await fetch(`${base}/api/portfolios/${pfId}/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ format: "csv", csv: csvDup, mode: "append", duplicateAction: "keep" })
    });
    assert.equal(keepRes.status, 200);
    const keepData = await keepRes.json();
    assert.equal(keepData.imported, 1);
    assert.equal(keepData.snapshot.positions[0].qty, 2);
  } finally {
    await inst.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("A1.3: mixed invalid import row rejects entire batch with row number; simulated disk write failure leaves memory/disk/API unchanged", async () => {
  await withTempStore(async (store, dir) => {
    const pfId = store.getPortfolios()[0].id;
    await store.addTransaction(pfId, { symbol: "BTC", instrumentId: "bitcoin", type: "buy", qty: 1, price: 100, date: "2026-01-01" });

    // Batch with 1 valid row and 1 invalid row (2026-02-30 impossible calendar date + unknown symbol + bad type)
    const badBatch = [
      { date: "2026-01-02", symbol: "BTC", type: "buy", qty: 2, price: 105 },
      { date: "2026-02-30", symbol: "UNKNOWN_COIN", type: "short", qty: -5, price: 0 }
    ];
    const resolveSym = (s) => (s === "BTC" || s === "bitcoin" ? { id: "bitcoin", symbol: "BTC", label: "比特币" } : null);

    await assert.rejects(
      () => store.importPortfolioTransactions(pfId, { format: "json", transactions: badBatch, resolveSymbol: resolveSym }),
      (err) => err.status === 400 && err.code === "INVALID_IMPORT_ROWS" && err.details.invalidRows[0].rowNumber === 2
    );
    // Zero partial writes! Still 1 tx in memory and on disk
    assert.equal(store.getPortfolios()[0].transactions.length, 1);
    const diskAfterBad = JSON.parse(await readFile(join(dir, "portfolios.json"), "utf8"));
    assert.equal(diskAfterBad[0].transactions.length, 1);

    // Simulate disk write failure -> memory and disk stay identical to prior state!
    const origWrite = store._atomicWriteJson;
    store._atomicWriteJson = async () => {
      throw Object.assign(new Error("ENOSPC: simulated disk full"), { code: "ENOSPC" });
    };
    await assert.rejects(
      () => store.addTransaction(pfId, { symbol: "BTC", instrumentId: "bitcoin", type: "buy", qty: 5, price: 120, date: "2026-01-05" }),
      /ENOSPC/
    );
    store._atomicWriteJson = origWrite;

    assert.equal(store.getPortfolios()[0].transactions.length, 1, "memory must not mutate on failed disk write");
    const diskAfterFail = JSON.parse(await readFile(join(dir, "portfolios.json"), "utf8"));
    assert.equal(diskAfterFail[0].transactions.length, 1, "disk must preserve old state");
  });
});

test("A1.4: corrupt file recovery from valid backup, v1.0.3 compatibility, and Batch ④ 65-tx edit/pagination/export parity", async () => {
  await withTempStore(async (store, dir) => {
    // 1. Write v1.0.3 legacy format without seq/futuresSymbol and verify lossless read
    const v103Payload = [{
      id: "default-main",
      name: "v1.0.3 组合",
      createdAt: "2025-12-01T00:00:00.000Z",
      transactions: [
        { id: "oldtx001", symbol: "BTC", instrumentId: null, label: "比特币", type: "buy", qty: 1.5, price: 60000, date: "2025-12-01", notes: "legacy", createdAt: "2025-12-01T01:00:00.000Z" }
      ]
    }];
    await writeFile(join(dir, "portfolios.json"), JSON.stringify(v103Payload, null, 2), "utf8");
    const legacyStore = new LocalStore(dir);
    await legacyStore.init();
    assert.equal(legacyStore.getPortfolios()[0].transactions[0].id, "oldtx001");
    assert.equal(legacyStore.getPortfolios()[0].transactions[0].qty, 1.5);

    // 2. Corrupt main file with a valid .bak.1 -> preserves corrupt file, recovers on confirm=true
    await writeFile(join(dir, "portfolios.json.bak.1"), JSON.stringify(v103Payload, null, 2), "utf8");
    await writeFile(join(dir, "portfolios.json"), "{broken-json", "utf8");
    const crashed = new LocalStore(dir);
    await crashed.init();
    const backups = await crashed.getStorageBackups();
    assert.equal(backups.portfolios.status, "corrupt");
    assert.equal(backups.portfolios.recoverable, true);
    assert.equal(await readFile(join(dir, "portfolios.json"), "utf8"), "{broken-json");

    // Reject unconfirmed restore
    await assert.rejects(() => crashed.restoreBackup("portfolios", "bak.1", { confirm: false }), /确认/);
    // Confirmed restore succeeds
    const restored = await crashed.restoreBackup("portfolios", "bak.1", { confirm: true });
    assert.equal(restored.ok, true);
    assert.equal(crashed.getPortfolios()[0].transactions[0].id, "oldtx001");

    // 3. Batch ④: 65 transactions -> edit, paginate & export total parity
    const pfId = crashed.getPortfolios()[0].id;
    const bulkTxs = [];
    for (let i = 0; i < 64; i++) {
      const day = String((i % 28) + 1).padStart(2, "0");
      const month = String(Math.floor(i / 28) + 1).padStart(2, "0");
      bulkTxs.push({ date: `2026-${month}-${day}`, symbol: "BTC", instrumentId: "bitcoin", type: "buy", qty: 0.1, price: 65000 + i * 10 });
    }
    await crashed.importPortfolioTransactions(pfId, { format: "json", transactions: bulkTxs, mode: "append", duplicateAction: "keep" });
    assert.equal(crashed.getPortfolios()[0].transactions.length, 65);

    // Snapshot still caps preview at 60 while summary.txCount === 65
    const snap = crashed.computePortfolioSnapshot(pfId, null);
    assert.equal(snap.transactions.length, 60);
    assert.equal(snap.summary.txCount, 65);

    // Full paginated history covers all 65
    const p1 = crashed.getPortfolioTransactions(pfId, { page: 1, pageSize: 40 });
    const p2 = crashed.getPortfolioTransactions(pfId, { page: 2, pageSize: 40 });
    assert.equal(p1.total, 65);
    assert.equal(p1.items.length, 40);
    assert.equal(p2.items.length, 25);

    // Edit single transaction & verify export total matches 65
    const targetTx = p2.items[0];
    const edited = await crashed.editTransaction(pfId, targetTx.id, { price: 61234, notes: "edited-note" });
    assert.equal(edited.transaction.price, 61234);
    assert.equal(edited.transaction.notes, "edited-note");

    const expJson = crashed.exportPortfolio(pfId, "json");
    const expCsv = crashed.exportPortfolio(pfId, "csv");
    assert.equal(expJson.data.portfolio.transactions.length, 65);
    assert.equal(expCsv.total, 65);
  });
});
