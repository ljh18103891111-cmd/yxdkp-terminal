/**
 * Partitioned, schema-validated, atomic Workspace State persistence for Electron userData (C6 & A6).
 * Survives random localhost port changes across restarts, supports partition-level merges,
 * explicit drawing deletion semantics (both { hlines, trends } object and array formats),
 * idempotent legacy migration, and backup recovery.
 */

import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { atomicWriteJson } from "../src/storage/store.mjs";
import { createLogger } from "../src/utils/logger.mjs";

const log = createLogger("workspace-store");

export const WORKSPACE_SCHEMA_VERSION = 2;
export const MAX_WORKSPACE_PATCH_BYTES = 512 * 1024;
export const MAX_WORKSPACE_STATE_BYTES = 2 * 1024 * 1024;
export const MAX_DRAWING_KEYS = 500;
export const MAX_DRAWINGS_PER_KEY = 200;

const OBJECT_PARTITIONS = Object.freeze(["ui", "layouts", "presets", "watchlists", "newsPrefs", "scanPrefs"]);
const ALLOWED_TOP_LEVEL = new Set([
  ...OBJECT_PARTITIONS,
  "drawings",
  "watchlistGroups",
  "migratedLegacyV1",
  "migratedFrom",
  "_deleteDrawings",
  "schemaVersion"
]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function sanitizeValue(val, depth = 0) {
  if (depth > 12) throw Object.assign(new Error("工作区数据嵌套层级过深"), { code: "INVALID_WORKSPACE_PATCH" });
  if (val === null || typeof val === "string" || typeof val === "boolean") return val;
  if (typeof val === "number") {
    if (!Number.isFinite(val)) throw Object.assign(new Error("工作区数据包含非有限数值"), { code: "INVALID_WORKSPACE_PATCH" });
    return val;
  }
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeValue(item, depth + 1));
  }
  if (isPlainObject(val)) {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (FORBIDDEN_KEYS.has(k)) {
        throw Object.assign(new Error(`非法字段名：${k}`), { code: "INVALID_WORKSPACE_PATCH" });
      }
      if (v === undefined) continue;
      out[k] = sanitizeValue(v, depth + 1);
    }
    return out;
  }
  throw Object.assign(new Error("工作区数据仅支持 JSON 基础类型"), { code: "INVALID_WORKSPACE_PATCH" });
}

function deepMergePartition(base, patch) {
  const out = { ...(isPlainObject(base) ? base : {}) };
  for (const [k, v] of Object.entries(patch || {})) {
    if (FORBIDDEN_KEYS.has(k) || v === undefined) continue;
    if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = deepMergePartition(out[k], v);
    } else {
      out[k] = structuredClone(v);
    }
  }
  return out;
}

function isEmptyDrawingObject(obj) {
  if (!isPlainObject(obj)) return false;
  const hlines = Array.isArray(obj.hlines) ? obj.hlines : [];
  const trends = Array.isArray(obj.trends) ? obj.trends : [];
  const otherKeys = Object.keys(obj).filter((k) => k !== "hlines" && k !== "trends");
  return otherKeys.length === 0 && hlines.length === 0 && trends.length === 0;
}

function mergeDrawingsPartition(base, patch, deleteKeys = []) {
  const out = {};
  for (const [k, v] of Object.entries(isPlainObject(base) ? base : {})) {
    out[k] = structuredClone(v);
  }
  if (Array.isArray(deleteKeys)) {
    for (const rawKey of deleteKeys) {
      const k = String(rawKey || "").trim();
      if (k) delete out[k];
    }
  }
  if (isPlainObject(patch)) {
    for (const [rawKey, val] of Object.entries(patch)) {
      const k = String(rawKey || "").trim();
      if (!k || FORBIDDEN_KEYS.has(k)) continue;
      if (val === null) {
        delete out[k];
        continue;
      }
      if (Array.isArray(val)) {
        if (val.length > MAX_DRAWINGS_PER_KEY) {
          throw Object.assign(new Error(`单个标的画线数量超过上限 (${MAX_DRAWINGS_PER_KEY})`), { code: "WORKSPACE_LIMIT_EXCEEDED" });
        }
        if (val.length === 0) {
          delete out[k];
        } else {
          out[k] = structuredClone(val);
        }
        continue;
      }
      if (isPlainObject(val)) {
        const totalItems = (Array.isArray(val.hlines) ? val.hlines.length : 0) + (Array.isArray(val.trends) ? val.trends.length : 0);
        if (totalItems > MAX_DRAWINGS_PER_KEY) {
          throw Object.assign(new Error(`单个标的画线数量超过上限 (${MAX_DRAWINGS_PER_KEY})`), { code: "WORKSPACE_LIMIT_EXCEEDED" });
        }
        if (isEmptyDrawingObject(val)) {
          delete out[k];
        } else {
          out[k] = structuredClone(val);
        }
        continue;
      }
      throw Object.assign(new Error(`画线条目 ${k} 必须为数组、对象或 null`), { code: "INVALID_WORKSPACE_PATCH" });
    }
  }
  if (Object.keys(out).length > MAX_DRAWING_KEYS) {
    throw Object.assign(new Error(`画线标的组数超过上限 (${MAX_DRAWING_KEYS})`), { code: "WORKSPACE_LIMIT_EXCEEDED" });
  }
  return out;
}

function normalizeWatchlistGroupsList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < rawList.length && out.length < 24; i++) {
    const g = rawList[i];
    if (!isPlainObject(g)) continue;
    const id = typeof g.id === "string" ? g.id.trim().slice(0, 40) : "";
    const name = typeof g.name === "string" ? g.name.trim().slice(0, 24) : "";
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    const color = typeof g.color === "string" && /^#[0-9a-fA-F]{3,8}$/.test(g.color.trim())
      ? g.color.trim()
      : "#F6C945";
    const rawSyms = Array.isArray(g.symbols) ? g.symbols : (Array.isArray(g.items) ? g.items : []);
    const symbols = Array.from(
      new Set(rawSyms.map((s) => String(s || "").trim()).filter(Boolean))
    ).slice(0, 60);
    out.push({ id, name, color, symbols });
  }
  return out;
}

function makeDefaultWorkspaceState() {
  return {
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    updatedAt: null,
    migratedLegacyV1: false,
    migratedFrom: {},
    ui: {},
    layouts: {},
    drawings: {},
    presets: {},
    watchlists: { groupsCustomized: false },
    watchlistGroups: [],
    newsPrefs: {},
    scanPrefs: {}
  };
}

function normalizeLoadedWorkspace(raw) {
  if (!isPlainObject(raw)) return null;
  const base = makeDefaultWorkspaceState();

  const rawUi = isPlainObject(raw.ui) ? sanitizeValue(raw.ui) : (isPlainObject(raw.uiState) ? sanitizeValue(raw.uiState) : {});
  const legacyUiScanPrefs = isPlainObject(rawUi.scanPrefs) ? rawUi.scanPrefs : null;
  const cleanUi = { ...rawUi };
  delete cleanUi.scanPrefs;

  if (raw.schemaVersion === undefined) {
    const flatUiKeys = ["deskSymbol", "deskInterval", "deskShowMa", "deskShowVol", "deskShowBoll", "deskShowRsi", "page", "density", "timeZone", "tzMode"];
    for (const k of flatUiKeys) {
      if (raw[k] !== undefined && cleanUi[k] === undefined) cleanUi[k] = sanitizeValue(raw[k]);
    }
  }

  const rawWatchlists = isPlainObject(raw.watchlists) ? sanitizeValue(raw.watchlists) : {};
  const legacyWatchlistGroups = Array.isArray(rawWatchlists.groups) ? normalizeWatchlistGroupsList(rawWatchlists.groups) : null;
  const topWatchlistGroups = Array.isArray(raw.watchlistGroups) ? normalizeWatchlistGroupsList(raw.watchlistGroups) : null;
  const groupsCustomized = Boolean(
    rawWatchlists.groupsCustomized ||
    raw.watchlistGroupsCustomized ||
    (topWatchlistGroups && topWatchlistGroups.length > 0) ||
    (legacyWatchlistGroups && legacyWatchlistGroups.length > 0)
  );
  // Distinguish "explicitly cleared" (groupsCustomized && topWatchlistGroups=[]) from legacy shadow (watchlists.groups=[...], top=[])
  let effectiveGroups = [];
  if (rawWatchlists.groupsCustomized || raw.watchlistGroupsCustomized) {
    effectiveGroups = topWatchlistGroups || [];
  } else if (topWatchlistGroups && topWatchlistGroups.length > 0) {
    effectiveGroups = topWatchlistGroups;
  } else if (legacyWatchlistGroups && legacyWatchlistGroups.length > 0) {
    effectiveGroups = legacyWatchlistGroups;
  }
  const cleanWatchlists = { ...rawWatchlists, groupsCustomized };
  delete cleanWatchlists.groups;

  const topScanPrefs = isPlainObject(raw.scanPrefs) ? sanitizeValue(raw.scanPrefs) : {};
  const effectiveScanPrefs = legacyUiScanPrefs
    ? deepMergePartition(legacyUiScanPrefs, topScanPrefs)
    : topScanPrefs;

  return {
    ...base,
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
    migratedLegacyV1: Boolean(raw.migratedLegacyV1 || rawUi.migratedLegacyV1),
    migratedFrom: isPlainObject(raw.migratedFrom) ? sanitizeValue(raw.migratedFrom) : {},
    ui: cleanUi,
    layouts: isPlainObject(raw.layouts) ? sanitizeValue(raw.layouts) : {},
    drawings: isPlainObject(raw.drawings) ? mergeDrawingsPartition({}, sanitizeValue(raw.drawings)) : {},
    presets: isPlainObject(raw.presets) ? sanitizeValue(raw.presets) : {},
    watchlists: cleanWatchlists,
    watchlistGroups: effectiveGroups,
    newsPrefs: isPlainObject(raw.newsPrefs) ? sanitizeValue(raw.newsPrefs) : {},
    scanPrefs: effectiveScanPrefs
  };
}

export class WorkspaceStore {
  constructor(filePath, { atomicWriteImpl = atomicWriteJson } = {}) {
    this.filePath = resolve(filePath);
    this._atomicWriteJson = atomicWriteImpl;
    this.state = makeDefaultWorkspaceState();
    this.status = "missing"; // "missing" | "ok" | "corrupt"
    this.loadError = null;
    this._writeQueue = Promise.resolve();
  }

  async init() {
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) await mkdir(dir, { recursive: true });
    if (!existsSync(this.filePath)) {
      this.state = makeDefaultWorkspaceState();
      this.status = "missing";
      this.loadError = null;
      return this.getState();
    }
    try {
      const rawText = await readFile(this.filePath, "utf8");
      if (!rawText.trim()) {
        this.status = "corrupt";
        this.loadError = "工作区配置文件为空";
        this.state = makeDefaultWorkspaceState();
        log.warn("Workspace state file is empty; preserving original file on disk", { filePath: this.filePath });
        return this.getState();
      }
      const parsed = JSON.parse(rawText);
      const normalized = normalizeLoadedWorkspace(parsed);
      if (!normalized) {
        this.status = "corrupt";
        this.loadError = "工作区数据结构无效";
        this.state = makeDefaultWorkspaceState();
        log.warn("Workspace state file has invalid structure; preserving original file on disk", { filePath: this.filePath });
        return this.getState();
      }
      this.state = normalized;
      this.status = "ok";
      this.loadError = null;
      return this.getState();
    } catch (err) {
      this.status = "corrupt";
      this.loadError = err?.message || "JSON 解析失败";
      this.state = makeDefaultWorkspaceState();
      log.warn("Workspace state file is corrupted; preserving original file on disk", { filePath: this.filePath, err });
      return this.getState();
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

  getState() {
    return {
      ...structuredClone(this.state),
      _meta: {
        status: this.status,
        error: this.loadError,
        migrationLimitNote: "旧版基于随机本地端口保存在浏览器 localStorage 中的画线受同源策略限制，仅能迁移当前可访问来源的数据"
      }
    };
  }

  async _backupIfValid() {
    try {
      if (!existsSync(this.filePath)) return false;
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (!normalizeLoadedWorkspace(parsed)) return false;

      const bak1 = `${this.filePath}.bak.1`;
      const bak2 = `${this.filePath}.bak.2`;
      const bak3 = `${this.filePath}.bak.3`;
      if (existsSync(bak2)) await copyFile(bak2, bak3);
      if (existsSync(bak1)) await copyFile(bak1, bak2);
      await copyFile(this.filePath, bak1);
      return true;
    } catch {
      return false;
    }
  }

  async _persistState(nextState) {
    const serialized = JSON.stringify(nextState, null, 2);
    if (Buffer.byteLength(serialized, "utf8") > MAX_WORKSPACE_STATE_BYTES) {
      throw Object.assign(new Error(`工作区状态大小超过上限 (${MAX_WORKSPACE_STATE_BYTES} bytes)`), {
        code: "WORKSPACE_TOO_LARGE"
      });
    }
    if (this.status === "corrupt" && existsSync(this.filePath)) {
      const quarantine = `${this.filePath}.corrupt.${Date.now()}.bak`;
      await copyFile(this.filePath, quarantine).catch(() => {});
    } else {
      await this._backupIfValid();
    }
    await this._atomicWriteJson(this.filePath, serialized);
    this.state = nextState;
    this.status = "ok";
    this.loadError = null;
  }

  async savePatch(patch) {
    if (!isPlainObject(patch)) {
      return { ok: false, code: "INVALID_WORKSPACE_PATCH", error: "工作区补丁必须为对象" };
    }
    let patchBytes = 0;
    try {
      patchBytes = Buffer.byteLength(JSON.stringify(patch), "utf8");
    } catch {
      return { ok: false, code: "INVALID_WORKSPACE_PATCH", error: "工作区补丁无法序列化" };
    }
    if (patchBytes > MAX_WORKSPACE_PATCH_BYTES) {
      return {
        ok: false,
        code: "WORKSPACE_PATCH_TOO_LARGE",
        error: `单次保存数据超过上限 (${MAX_WORKSPACE_PATCH_BYTES} bytes)`
      };
    }

    for (const k of Object.keys(patch)) {
      if (FORBIDDEN_KEYS.has(k) || !ALLOWED_TOP_LEVEL.has(k)) {
        return { ok: false, code: "INVALID_WORKSPACE_PATCH", error: `不支持的工作区字段：${k}` };
      }
    }

    return this._enqueue(async () => {
      try {
        const sanitized = sanitizeValue(patch);
        const next = structuredClone(this.state);
        next.schemaVersion = WORKSPACE_SCHEMA_VERSION;
        next.updatedAt = new Date().toISOString();

        if (sanitized.migratedLegacyV1 !== undefined) {
          next.migratedLegacyV1 = Boolean(sanitized.migratedLegacyV1);
        }
        if (sanitized.migratedFrom !== undefined) {
          if (!isPlainObject(sanitized.migratedFrom)) {
            throw Object.assign(new Error("migratedFrom 必须为对象"), { code: "INVALID_WORKSPACE_PATCH" });
          }
          next.migratedFrom = deepMergePartition(next.migratedFrom, sanitized.migratedFrom);
        }

        // Canonicalize legacy ui.scanPrefs -> top-level scanPrefs
        let incomingScanPrefs = null;
        if (isPlainObject(sanitized.ui) && isPlainObject(sanitized.ui.scanPrefs)) {
          incomingScanPrefs = sanitized.ui.scanPrefs;
          delete sanitized.ui.scanPrefs;
        }
        if (sanitized.scanPrefs !== undefined) {
          if (!isPlainObject(sanitized.scanPrefs)) {
            throw Object.assign(new Error("工作区分区 scanPrefs 必须为对象"), { code: "INVALID_WORKSPACE_PATCH" });
          }
          incomingScanPrefs = incomingScanPrefs
            ? deepMergePartition(incomingScanPrefs, sanitized.scanPrefs)
            : sanitized.scanPrefs;
        }

        // Canonicalize legacy watchlists.groups -> top-level watchlistGroups
        let incomingWatchlistGroups = undefined;
        if (isPlainObject(sanitized.watchlists) && sanitized.watchlists.groups !== undefined) {
          if (!Array.isArray(sanitized.watchlists.groups)) {
            throw Object.assign(new Error("watchlists.groups 必须为数组"), { code: "INVALID_WORKSPACE_PATCH" });
          }
          incomingWatchlistGroups = sanitized.watchlists.groups;
          delete sanitized.watchlists.groups;
        }
        if (sanitized.watchlistGroups !== undefined) {
          if (!Array.isArray(sanitized.watchlistGroups)) {
            throw Object.assign(new Error("watchlistGroups 必须为数组"), { code: "INVALID_WORKSPACE_PATCH" });
          }
          incomingWatchlistGroups = sanitized.watchlistGroups;
        }

        for (const part of OBJECT_PARTITIONS) {
          if (part === "scanPrefs") continue;
          if (sanitized[part] !== undefined) {
            if (!isPlainObject(sanitized[part])) {
              throw Object.assign(new Error(`工作区分区 ${part} 必须为对象`), { code: "INVALID_WORKSPACE_PATCH" });
            }
            next[part] = deepMergePartition(next[part], sanitized[part]);
          }
        }
        if (next.ui && typeof next.ui === "object") {
          delete next.ui.scanPrefs;
        }
        if (incomingScanPrefs !== null) {
          next.scanPrefs = deepMergePartition(next.scanPrefs, incomingScanPrefs);
        }
        if (incomingWatchlistGroups !== undefined) {
          next.watchlistGroups = normalizeWatchlistGroupsList(incomingWatchlistGroups);
          next.watchlists = { ...(isPlainObject(next.watchlists) ? next.watchlists : {}), groupsCustomized: true };
          delete next.watchlists.groups;
        }

        if (sanitized.drawings !== undefined || sanitized._deleteDrawings !== undefined) {
          if (sanitized.drawings !== undefined && !isPlainObject(sanitized.drawings)) {
            throw Object.assign(new Error("工作区分区 drawings 必须为对象"), { code: "INVALID_WORKSPACE_PATCH" });
          }
          next.drawings = mergeDrawingsPartition(next.drawings, sanitized.drawings, sanitized._deleteDrawings);
        }

        await this._persistState(next);
        return { ok: true, state: this.getState() };
      } catch (err) {
        log.warn("Failed to save workspace state", { err });
        return {
          ok: false,
          code: err?.code || "WORKSPACE_SAVE_FAILED",
          error: err?.message || "保存工作区状态失败"
        };
      }
    });
  }

  async migrateLegacy({ migrationKey = "localStorage-v1", ui = null, layouts = null, drawings = null } = {}) {
    const cleanKey = String(migrationKey || "localStorage-v1").trim().slice(0, 60);
    return this._enqueue(async () => {
      try {
        if ((this.state.migratedFrom && this.state.migratedFrom[cleanKey]) || (cleanKey === "localStorage-v1" && this.state.migratedLegacyV1)) {
          return {
            ok: true,
            migrated: false,
            reason: "already_migrated",
            state: this.getState()
          };
        }
        const next = structuredClone(this.state);
        next.schemaVersion = next.schemaVersion || WORKSPACE_SCHEMA_VERSION;
        next.updatedAt = new Date().toISOString();
        next.migratedLegacyV1 = true;
        next.migratedFrom = {
          ...(next.migratedFrom || {}),
          [cleanKey]: { at: next.updatedAt }
        };

        if (isPlainObject(ui)) {
          const cleanUi = sanitizeValue(ui);
          next.ui = { ...cleanUi, ...next.ui };
        }
        if (isPlainObject(layouts)) {
          const cleanLayouts = sanitizeValue(layouts);
          next.layouts = { ...cleanLayouts, ...next.layouts };
        }
        if (isPlainObject(drawings)) {
          const cleanDrawings = mergeDrawingsPartition({}, sanitizeValue(drawings));
          next.drawings = { ...cleanDrawings, ...next.drawings };
        }

        await this._persistState(next);
        return { ok: true, migrated: true, state: this.getState() };
      } catch (err) {
        return {
          ok: false,
          migrated: false,
          code: err?.code || "MIGRATION_FAILED",
          error: err?.message || "迁移旧工作区数据失败"
        };
      }
    });
  }

  async getBackups() {
    const backups = [];
    for (const slot of ["bak.1", "bak.2", "bak.3"]) {
      const bakPath = `${this.filePath}.${slot}`;
      if (!existsSync(bakPath)) continue;
      try {
        const st = await stat(bakPath);
        const raw = await readFile(bakPath, "utf8");
        const norm = normalizeLoadedWorkspace(JSON.parse(raw));
        backups.push({
          slot,
          filename: basename(bakPath),
          path: bakPath,
          mtime: new Date(st.mtimeMs).toISOString(),
          size: st.size,
          valid: Boolean(norm),
          summary: norm ? { drawingKeys: Object.keys(norm.drawings || {}).length, updatedAt: norm.updatedAt } : null
        });
      } catch (err) {
        backups.push({
          slot,
          filename: basename(bakPath),
          path: bakPath,
          mtime: null,
          size: 0,
          valid: false,
          error: err?.message || "无法解析备份",
          summary: null
        });
      }
    }
    return {
      store: "workspace",
      status: this.status,
      path: this.filePath,
      error: this.loadError,
      recoverable: backups.some((b) => b.valid),
      backups
    };
  }

  async restoreBackup(slot, { confirm = false } = {}) {
    if (confirm !== true) {
      return { ok: false, error: "恢复工作区备份需要明确确认 (confirm=true)" };
    }
    if (!["bak.1", "bak.2", "bak.3"].includes(slot)) {
      return { ok: false, error: `无效的备份槽位：${slot}` };
    }
    const bakPath = `${this.filePath}.${slot}`;
    if (!existsSync(bakPath)) {
      return { ok: false, error: `备份文件不存在：${slot}` };
    }
    return this._enqueue(async () => {
      try {
        const raw = await readFile(bakPath, "utf8");
        const norm = normalizeLoadedWorkspace(JSON.parse(raw));
        if (!norm) return { ok: false, error: "所选工作区备份数据结构无效" };
        let quarantinePath = null;
        if (existsSync(this.filePath)) {
          quarantinePath = `${this.filePath}.pre-restore.${Date.now()}.bak`;
          await copyFile(this.filePath, quarantinePath);
        }
        await this._atomicWriteJson(this.filePath, JSON.stringify(norm, null, 2));
        this.state = norm;
        this.status = "ok";
        this.loadError = null;
        return { ok: true, restoredFrom: slot, quarantinePath, state: this.getState() };
      } catch (err) {
        return { ok: false, error: err?.message || "恢复工作区备份失败" };
      }
    });
  }
}
