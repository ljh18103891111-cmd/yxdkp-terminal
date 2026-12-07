/**
 * Pure zero-dependency frontend concurrency & resilience helpers.
 * Safe to import both in browser ESM and in Node.js unit tests.
 */

export function isAbortError(err) {
  return Boolean(err && (err.name === "AbortError" || err.code === "ABORT_ERR"));
}

export function createSafeAsync(onError) {
  return function safeAsync(fn, label = "操作失败") {
    return async (...args) => {
      try {
        return await fn(...args);
      } catch (err) {
        if (isAbortError(err)) return undefined;
        onError?.(label, err);
        return undefined;
      }
    };
  };
}

/**
 * Latest-wins request controller using AbortController + monotonic sequence numbers.
 * Rapid consecutive calls abort prior in-flight requests and allow discarding stale responses.
 */
export function createLatestController() {
  let seq = 0;
  let activeController = null;

  return {
    next() {
      seq += 1;
      if (activeController) {
        try { activeController.abort(); } catch {}
      }
      activeController = new AbortController();
      const mySeq = seq;
      return {
        seq: mySeq,
        signal: activeController.signal,
        isCurrent: () => mySeq === seq
      };
    },
    abort() {
      seq += 1;
      if (activeController) {
        try { activeController.abort(); } catch {}
        activeController = null;
      }
    },
    currentSeq() {
      return seq;
    }
  };
}

export function debounce(fn, waitMs = 200) {
  let timer = null;
  const debounced = (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, waitMs);
  };
  debounced.cancel = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return debounced;
}

/**
 * Coalesces multiple render requests within the same frame into a single callback.
 */
export function createRafScheduler(fn, rafImpl = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (cb) => setTimeout(cb, 16)) {
  let scheduled = false;
  return () => {
    if (scheduled) return;
    scheduled = true;
    rafImpl(() => {
      scheduled = false;
      fn();
    });
  };
}

/**
 * Reconciles keyed child elements in-place without destroying unchanged nodes,
 * preserving hover, focus, and text selection across live ticks.
 */
export function reconcileKeyedRows(container, items, getKey, createRow, updateRow) {
  const existing = new Map();
  const children = Array.from(container.children || []);
  for (const child of children) {
    const k = child.dataset?.rowKey;
    if (k) existing.set(k, child);
  }

  const desiredKeys = new Set();
  const orderedNodes = [];
  for (const item of items) {
    const key = String(getKey(item));
    desiredKeys.add(key);
    let node = existing.get(key);
    if (!node) {
      node = createRow(item, key);
      if (node.dataset) node.dataset.rowKey = key;
    }
    updateRow(node, item);
    orderedNodes.push(node);
  }

  // Remove stale rows
  for (const [k, node] of existing.entries()) {
    if (!desiredKeys.has(k)) {
      if (typeof node.remove === "function") node.remove();
      else container.removeChild?.(node);
    }
  }

  // Insert or reposition ONLY rows that are out of place
  for (let i = 0; i < orderedNodes.length; i++) {
    const node = orderedNodes[i];
    const currentAtIdx = container.children[i];
    if (currentAtIdx !== node) {
      container.insertBefore(node, currentAtIdx || null);
    }
  }
}

export const DRAWINGS_STORAGE_KEY = "yxdkp_drawings_v1";
export const UI_STATE_STORAGE_KEY = "yxdkp_ui_state_v1";
const VALID_INTERVALS = new Set(["1m", "5m", "15m", "1h", "4h", "1d", "1w"]);

function getStorage(storage) {
  if (storage) return storage;
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function loadChartDrawings(symbolKey, storage) {
  const empty = { hlines: [], trends: [] };
  if (!symbolKey) return empty;
  const st = getStorage(storage);
  if (!st) return empty;
  try {
    const all = JSON.parse(st.getItem(DRAWINGS_STORAGE_KEY) || "{}");
    const rec = all && typeof all === "object" ? all[symbolKey] : null;
    if (!rec || typeof rec !== "object") return empty;
    const hlines = Array.isArray(rec.hlines)
      ? rec.hlines.map(Number).filter((v) => Number.isFinite(v)).slice(0, 40)
      : [];
    const trends = Array.isArray(rec.trends)
      ? rec.trends
          .filter(
            (pts) =>
              Array.isArray(pts) &&
              pts.length === 2 &&
              Number.isFinite(Number(pts[0]?.time)) &&
              Number.isFinite(Number(pts[0]?.value)) &&
              Number.isFinite(Number(pts[1]?.time)) &&
              Number.isFinite(Number(pts[1]?.value)) &&
              Number(pts[0].time) !== Number(pts[1].time)
          )
          .map((pts) => {
            const p1 = { time: Number(pts[0].time), value: Number(pts[0].value) };
            const p2 = { time: Number(pts[1].time), value: Number(pts[1].value) };
            return p1.time < p2.time ? [p1, p2] : [p2, p1];
          })
          .slice(0, 30)
      : [];
    return { hlines, trends };
  } catch {
    return empty;
  }
}

export function saveChartDrawings(symbolKey, drawings, storage) {
  if (!symbolKey) return;
  const st = getStorage(storage);
  if (!st) return;
  try {
    const all = JSON.parse(st.getItem(DRAWINGS_STORAGE_KEY) || "{}");
    const map = all && typeof all === "object" && !Array.isArray(all) ? { ...all } : {};
    const hlines = Array.isArray(drawings?.hlines)
      ? drawings.hlines.map(Number).filter((v) => Number.isFinite(v)).slice(-40)
      : [];
    const trends = Array.isArray(drawings?.trends)
      ? drawings.trends.slice(-30)
      : [];
    if (hlines.length === 0 && trends.length === 0) {
      delete map[symbolKey];
    } else {
      delete map[symbolKey];
      map[symbolKey] = { hlines, trends };
      const keys = Object.keys(map);
      while (keys.length > 80) {
        const oldest = keys.shift();
        delete map[oldest];
      }
    }
    st.setItem(DRAWINGS_STORAGE_KEY, JSON.stringify(map));
  } catch {}
}

export function loadUiState(storage) {
  const defaults = {
    deskSymbol: "bitcoin",
    deskInterval: "4h",
    deskShowVol: true,
    deskShowBoll: true,
    deskShowMa: true,
    deskShowRsi: true
  };
  const st = getStorage(storage);
  if (!st) return defaults;
  try {
    const raw = JSON.parse(st.getItem(UI_STATE_STORAGE_KEY) || "{}");
    if (!raw || typeof raw !== "object") return defaults;
    return {
      deskSymbol: typeof raw.deskSymbol === "string" && raw.deskSymbol.trim() ? raw.deskSymbol.trim().slice(0, 60) : defaults.deskSymbol,
      deskInterval: VALID_INTERVALS.has(raw.deskInterval) ? raw.deskInterval : defaults.deskInterval,
      deskShowVol: typeof raw.deskShowVol === "boolean" ? raw.deskShowVol : defaults.deskShowVol,
      deskShowBoll: typeof raw.deskShowBoll === "boolean" ? raw.deskShowBoll : defaults.deskShowBoll,
      deskShowMa: typeof raw.deskShowMa === "boolean" ? raw.deskShowMa : defaults.deskShowMa,
      deskShowRsi: typeof raw.deskShowRsi === "boolean" ? raw.deskShowRsi : defaults.deskShowRsi
    };
  } catch {
    return defaults;
  }
}

export function saveUiState(patch, storage) {
  const st = getStorage(storage);
  if (!st) return;
  try {
    const current = loadUiState(st);
    const next = {
      deskSymbol: typeof patch.deskSymbol === "string" && patch.deskSymbol.trim() ? patch.deskSymbol.trim().slice(0, 60) : current.deskSymbol,
      deskInterval: VALID_INTERVALS.has(patch.deskInterval) ? patch.deskInterval : current.deskInterval,
      deskShowVol: typeof patch.deskShowVol === "boolean" ? patch.deskShowVol : current.deskShowVol,
      deskShowBoll: typeof patch.deskShowBoll === "boolean" ? patch.deskShowBoll : current.deskShowBoll,
      deskShowMa: typeof patch.deskShowMa === "boolean" ? patch.deskShowMa : current.deskShowMa,
      deskShowRsi: typeof patch.deskShowRsi === "boolean" ? patch.deskShowRsi : current.deskShowRsi
    };
    st.setItem(UI_STATE_STORAGE_KEY, JSON.stringify(next));
  } catch {}
}
