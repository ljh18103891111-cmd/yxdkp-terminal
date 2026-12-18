import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import crypto from "node:crypto";
import WsWebSocket from "ws";
import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";

const ALLOWED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks:", "socks4:", "socks4a:", "socks5:", "socks5h:"]);
const THEMES = new Set(["black-red", "black-yellow", "dark", "light"]);

export const DEFAULT_SETTINGS = Object.freeze({
  theme: "black-red",
  proxyMode: "system", // "system" | "manual" | "direct"
  proxyUrl: "",
  windowBounds: {
    width: 1440,
    height: 900,
    maximized: false
  }
});

export function getEnvProxyUrl() {
  const candidates = [
    process.env.HTTPS_PROXY,
    process.env.https_proxy,
    process.env.HTTP_PROXY,
    process.env.http_proxy,
    process.env.ALL_PROXY,
    process.env.all_proxy
  ];
  for (const raw of candidates) {
    const trimmed = String(raw || "").trim();
    if (!trimmed) continue;
    try {
      return normalizeProxyUrl(trimmed);
    } catch {
      continue;
    }
  }
  return "";
}

export function normalizeProxyUrl(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  const withProto = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(withProto);
  } catch {
    throw new Error("代理地址格式无效，请使用如 http://127.0.0.1:7897 或 socks5://127.0.0.1:7897");
  }
  if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new Error("仅支持 http / https / socks4 / socks5 代理协议");
  }
  if (!parsed.hostname) {
    throw new Error("代理地址缺少主机名");
  }
  return parsed.href.replace(/\/$/, "");
}

function toChromiumProxyRule(proxyUrl) {
  const parsed = new URL(proxyUrl);
  const hostPort = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  switch (parsed.protocol) {
    case "socks5:":
    case "socks5h:":
    case "socks:":
      return `socks5://${hostPort}`;
    case "socks4:":
    case "socks4a:":
      return `socks4://${hostPort}`;
    case "https:":
      return `https://${hostPort}`;
    case "http:":
    default:
      return `http=${hostPort};https=${hostPort}`;
  }
}

export function extractProxyCredentials(proxyUrl) {
  if (!proxyUrl) return null;
  try {
    const parsed = new URL(proxyUrl);
    if (parsed.username || parsed.password) {
      return {
        username: decodeURIComponent(parsed.username || ""),
        password: decodeURIComponent(parsed.password || "")
      };
    }
  } catch {}
  return null;
}

export function agentFromChromiumResolve(resolveResult, fallbackAuthUrl = "") {
  const raw = String(resolveResult || "").trim();
  if (!raw || raw.toUpperCase() === "DIRECT") return undefined;

  // Chromium resolveProxy returns semicolon-separated entries like:
  // "PROXY 127.0.0.1:7897; DIRECT" or "SOCKS5 127.0.0.1:7897"
  const parts = raw.split(";").map((s) => s.trim()).filter(Boolean);
  const auth = extractProxyCredentials(fallbackAuthUrl);
  const authPrefix = auth
    ? `${encodeURIComponent(auth.username)}:${encodeURIComponent(auth.password)}@`
    : "";

  for (const part of parts) {
    const [schemeRaw, hostPort] = part.split(/\s+/);
    const scheme = (schemeRaw || "").toUpperCase();
    if (scheme === "DIRECT") return undefined;
    if (!hostPort) continue;

    if (scheme === "PROXY" || scheme === "HTTP") {
      return new HttpsProxyAgent(`http://${authPrefix}${hostPort}`);
    }
    if (scheme === "HTTPS") {
      return new HttpsProxyAgent(`https://${authPrefix}${hostPort}`);
    }
    if (scheme === "SOCKS5" || scheme === "SOCKS") {
      return new SocksProxyAgent(`socks5h://${authPrefix}${hostPort}`);
    }
    if (scheme === "SOCKS4") {
      return new SocksProxyAgent(`socks4a://${authPrefix}${hostPort}`);
    }
  }
  return undefined;
}

export function agentFromProxyUrl(proxyUrl) {
  if (!proxyUrl) return undefined;
  const parsed = new URL(proxyUrl);
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    return new HttpsProxyAgent(proxyUrl);
  }
  const socksUrl = parsed.protocol === "socks5:"
    ? proxyUrl.replace(/^socks5:/i, "socks5h:")
    : parsed.protocol === "socks:"
      ? proxyUrl.replace(/^socks:/i, "socks5h:")
      : parsed.protocol === "socks4:"
        ? proxyUrl.replace(/^socks4:/i, "socks4a:")
        : proxyUrl;
  return new SocksProxyAgent(socksUrl);
}

/**
 * Synchronous DOM-like WebSocket wrapper so BinanceMarketEngine can call
 * webSocketFactory(url) synchronously while proxy resolution runs async.
 */
class AsyncProxyWebSocket {
  constructor(url, resolveAgentFn) {
    this.url = url;
    this.readyState = 0; // CONNECTING
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    this._closed = false;
    this._inner = null;

    Promise.resolve()
      .then(() => resolveAgentFn(url))
      .then((agent) => {
        if (this._closed) return;
        const options = {
          handshakeTimeout: 12_000,
          headers: {
            "User-Agent": "YxdkpTerminal/1.0 (Desktop; local-private)"
          }
        };
        if (agent) options.agent = agent;

        const ws = new WsWebSocket(url, options);
        this._inner = ws;

        ws.on("open", () => {
          this.readyState = 1;
          if (!this._closed) this.onopen?.({ type: "open" });
        });

        ws.on("message", (data) => {
          if (!this._closed) this.onmessage?.({ type: "message", data });
        });

        ws.on("error", (err) => {
          if (!this._closed) this.onerror?.({ type: "error", error: err, message: err?.message || "WebSocket error" });
        });

        ws.on("close", (code, reason) => {
          this.readyState = 3;
          if (!this._closed) {
            this.onclose?.({ type: "close", code, reason: Buffer.isBuffer(reason) ? reason.toString("utf8") : String(reason || "") });
          }
        });
      })
      .catch((err) => {
        if (this._closed) return;
        this.readyState = 3;
        this.onerror?.({ type: "error", error: err, message: err?.message || "Proxy resolution failed" });
        this.onclose?.({ type: "close", code: 1006, reason: err?.message || "" });
      });
  }

  send(data) {
    if (this._inner && this._inner.readyState === WsWebSocket.OPEN) {
      this._inner.send(data);
    }
  }

  close(code, reason) {
    this._closed = true;
    this.readyState = 3;
    if (this._inner) {
      try {
        this._inner.removeAllListeners();
        this._inner.on("error", () => {});
        if (this._inner.readyState === WsWebSocket.CONNECTING) {
          this._inner.terminate();
        } else {
          this._inner.close(code, reason);
        }
      } catch {}
      this._inner = null;
    }
  }
}

export class DesktopProxyManager {
  constructor({ settingsPath, upstreamSession }) {
    this.settingsPath = settingsPath;
    this.upstreamSession = upstreamSession;
    this.settings = this._loadSettings();
    this.effectiveSource = "system";
    this.effectiveProxyLabel = "DIRECT";

    this.fetchImpl = (input, init) => this.fetch(input, init);
    this.webSocketFactory = (url) => this.createWebSocket(url);
  }

  _loadSettings() {
    try {
      if (existsSync(this.settingsPath)) {
        const parsed = JSON.parse(readFileSync(this.settingsPath, "utf8"));
        const mode = ["system", "manual", "direct"].includes(parsed?.proxyMode) ? parsed.proxyMode : "system";
        let proxyUrl = "";
        if (typeof parsed?.proxyUrl === "string" && parsed.proxyUrl.trim()) {
          try {
            proxyUrl = normalizeProxyUrl(parsed.proxyUrl);
          } catch {
            proxyUrl = "";
          }
        }
        const wb = parsed?.windowBounds && typeof parsed.windowBounds === "object" ? parsed.windowBounds : {};
        return {
          theme: THEMES.has(parsed?.theme) ? parsed.theme : DEFAULT_SETTINGS.theme,
          proxyMode: mode,
          proxyUrl,
          windowBounds: {
            width: Number.isFinite(wb.width) ? Math.max(960, Math.round(wb.width)) : DEFAULT_SETTINGS.windowBounds.width,
            height: Number.isFinite(wb.height) ? Math.max(640, Math.round(wb.height)) : DEFAULT_SETTINGS.windowBounds.height,
            ...(Number.isFinite(wb.x) ? { x: Math.round(wb.x) } : {}),
            ...(Number.isFinite(wb.y) ? { y: Math.round(wb.y) } : {}),
            maximized: Boolean(wb.maximized)
          }
        };
      }
    } catch {}
    return structuredClone(DEFAULT_SETTINGS);
  }

  _saveSettings() {
    const dir = dirname(this.settingsPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${this.settingsPath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.settings, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.settingsPath);
  }

  getSettings() {
    return {
      theme: this.settings.theme,
      proxyMode: this.settings.proxyMode,
      proxyUrl: this.settings.proxyUrl,
      effectiveSource: this.effectiveSource,
      effectiveProxy: this.effectiveProxyLabel,
      envProxy: getEnvProxyUrl()
    };
  }

  getTheme() {
    return this.settings.theme;
  }

  saveTheme(theme) {
    if (!THEMES.has(theme) || this.settings.theme === theme) return;
    this.settings.theme = theme;
    this._saveSettings();
  }

  getWindowBounds() {
    return { ...this.settings.windowBounds };
  }

  saveWindowBounds(bounds) {
    if (!bounds || typeof bounds !== "object") return;
    this.settings.windowBounds = {
      width: Math.max(960, Math.round(Number(bounds.width) || DEFAULT_SETTINGS.windowBounds.width)),
      height: Math.max(640, Math.round(Number(bounds.height) || DEFAULT_SETTINGS.windowBounds.height)),
      ...(Number.isFinite(bounds.x) ? { x: Math.round(bounds.x) } : {}),
      ...(Number.isFinite(bounds.y) ? { y: Math.round(bounds.y) } : {}),
      maximized: Boolean(bounds.maximized)
    };
    try {
      this._saveSettings();
    } catch {}
  }

  getActiveProxyCredentials() {
    if (this.settings.proxyMode === "manual" && this.settings.proxyUrl) {
      return extractProxyCredentials(this.settings.proxyUrl);
    }
    if (this.settings.proxyMode === "system" && this.effectiveSource === "env") {
      return extractProxyCredentials(getEnvProxyUrl());
    }
    return null;
  }

  async updateProxy({ proxyMode, proxyUrl }) {
    const mode = ["system", "manual", "direct"].includes(proxyMode) ? proxyMode : "system";
    let normalized = "";
    if (proxyUrl && String(proxyUrl).trim()) {
      normalized = normalizeProxyUrl(proxyUrl);
    }
    if (mode === "manual" && !normalized) {
      throw new Error("手动代理模式下必须填写代理地址，例如 http://127.0.0.1:7897");
    }
    this.settings.proxyMode = mode;
    this.settings.proxyUrl = normalized;
    this._saveSettings();
    await this.apply();
    return this.getSettings();
  }

  async apply() {
    const mode = this.settings.proxyMode;
    const bypass = "127.0.0.1;localhost;<local>";

    if (mode === "direct") {
      await this.upstreamSession.setProxy({ mode: "direct" });
      this.effectiveSource = "direct";
      this.effectiveProxyLabel = "DIRECT";
      return this.getSettings();
    }

    if (mode === "manual" && this.settings.proxyUrl) {
      await this.upstreamSession.setProxy({
        mode: "fixed_servers",
        proxyRules: toChromiumProxyRule(this.settings.proxyUrl),
        proxyBypassRules: bypass
      });
      this.effectiveSource = "manual";
      this.effectiveProxyLabel = await this.upstreamSession.resolveProxy("https://fapi.binance.com");
      return this.getSettings();
    }

    // System mode: prefer OS system proxy; fallback to HTTPS_PROXY/HTTP_PROXY/ALL_PROXY env if OS reports DIRECT.
    await this.upstreamSession.setProxy({ mode: "system" });
    const resolved = await this.upstreamSession.resolveProxy("https://fapi.binance.com");
    const envProxy = getEnvProxyUrl();
    if ((!resolved || resolved.toUpperCase() === "DIRECT") && envProxy) {
      await this.upstreamSession.setProxy({
        mode: "fixed_servers",
        proxyRules: toChromiumProxyRule(envProxy),
        proxyBypassRules: bypass
      });
      this.effectiveSource = "env";
      this.effectiveProxyLabel = await this.upstreamSession.resolveProxy("https://fapi.binance.com");
    } else {
      this.effectiveSource = "system";
      this.effectiveProxyLabel = resolved || "DIRECT";
    }
    return this.getSettings();
  }

  async resolveWebSocketAgent(wsUrl) {
    if (this.settings.proxyMode === "direct") return undefined;
    if (this.settings.proxyMode === "manual" && this.settings.proxyUrl) {
      return agentFromProxyUrl(this.settings.proxyUrl);
    }
    const probeUrl = wsUrl.replace(/^wss:/i, "https:").replace(/^ws:/i, "http:");
    const resolved = await this.upstreamSession.resolveProxy(probeUrl);
    const fallbackAuth = this.effectiveSource === "env" ? getEnvProxyUrl() : "";
    return agentFromChromiumResolve(resolved, fallbackAuth);
  }

  createWebSocket(url) {
    return new AsyncProxyWebSocket(url, (targetUrl) => this.resolveWebSocketAgent(targetUrl));
  }

  async fetch(input, init = {}) {
    return this.upstreamSession.fetch(input, init);
  }

  async testConnectivity(overrideConfig = null) {
    const prevMode = this.settings.proxyMode;
    const prevUrl = this.settings.proxyUrl;
    let tempApplied = false;

    try {
      if (overrideConfig) {
        const mode = ["system", "manual", "direct"].includes(overrideConfig.proxyMode) ? overrideConfig.proxyMode : "system";
        const url = overrideConfig.proxyUrl ? normalizeProxyUrl(overrideConfig.proxyUrl) : "";
        if (mode === "manual" && !url) {
          throw new Error("手动代理模式下必须填写代理地址");
        }
        this.settings.proxyMode = mode;
        this.settings.proxyUrl = url;
        await this.apply();
        tempApplied = true;
      }

      const probes = [
        { id: "binance", name: "Binance Futures 行情", url: "https://fapi.binance.com/fapi/v1/ping" },
        { id: "news", name: "Google News 资讯索引", url: "https://news.google.com/rss?hl=zh-CN&gl=CN&ceid=CN:zh-Hans" }
      ];

      const results = await Promise.all(
        probes.map(async (p) => {
          const t0 = Date.now();
          try {
            const res = await this.fetch(p.url, {
              method: "GET",
              signal: AbortSignal.timeout(8_000),
              headers: { "User-Agent": "YxdkpTerminal/1.0 (Desktop; local-private)" }
            });
            return {
              id: p.id,
              name: p.name,
              ok: res.ok,
              status: res.status,
              latencyMs: Date.now() - t0,
              error: res.ok ? null : `HTTP ${res.status}`
            };
          } catch (err) {
            return {
              id: p.id,
              name: p.name,
              ok: false,
              status: 0,
              latencyMs: Date.now() - t0,
              error: err?.message || String(err)
            };
          }
        })
      );

      const effectiveProxy = await this.upstreamSession.resolveProxy("https://fapi.binance.com");
      return {
        ok: results.every((r) => r.ok),
        effectiveProxy: effectiveProxy || "DIRECT",
        results
      };
    } finally {
      if (tempApplied) {
        this.settings.proxyMode = prevMode;
        this.settings.proxyUrl = prevUrl;
        await this.apply().catch(() => {});
      }
    }
  }
}
