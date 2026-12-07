/**
 * Live-verified multi-source financial, geopolitical, energy & crypto news aggregator
 * with automatic Simplified Chinese translation and persistent disk cache.
 */

import { CURATED_INSTRUMENTS } from "../config/instruments.mjs";
import { CircuitBreaker, SingleFlight, fetchJson, fetchText, safeUrl } from "../utils/http.mjs";
import { createLogger } from "../utils/logger.mjs";

const log = createLogger("news");

const NEWS_TTL_MS = 3 * 60_000;
const MAX_TRANSLATION_CACHE = 4000;
const TRANSLATE_BREAKER_THRESHOLD = 3;
const TRANSLATE_BREAKER_COOLDOWN_MS = 10 * 60_000; // 10 minutes
const TRANSLATE_BUDGET_MS = 20_000; // 20s max total translation duration per refresh

export const NEWS_SOURCES = Object.freeze([
  // Verified live Chinese financial wires
  { id: "eastmoney-724", name: "东方财富 7×24", group: "stocks", lang: "zh", kind: "eastmoney", url: "https://np-listapi.eastmoney.com/comm/web/getFastNewsList?client=web&biz=web_724&fastColumn=102&sortEnd=&pageSize=25&req_trace=1" },
  { id: "sina-finance", name: "新浪财经滚动", group: "stocks", lang: "zh", kind: "sina", url: "https://feed.mix.sina.com.cn/api/roll/get?pageid=153&lid=2516&k=&num=25&page=1" },
  { id: "36kr", name: "36氪科技", group: "apac", lang: "zh", kind: "rss", url: "https://36kr.com/feed" },
  { id: "gnews-zh", name: "Google财经中文", group: "geo", lang: "zh", kind: "rss", url: "https://news.google.com/rss/search?q=%E7%BE%8E%E8%82%A1+OR+%E9%BB%84%E9%87%91+OR+%E5%8E%9F%E6%B2%B9+OR+%E6%AF%94%E7%89%B9%E5%B8%81+OR+%E7%BE%8E%E8%81%94%E5%82%A8+when:2d&hl=zh-CN&gl=CN&ceid=CN:zh-Hans" },

  // Verified live Geopolitics & Macro English RSS
  { id: "bbc-world", name: "BBC 国际", group: "geo", lang: "en", kind: "rss", url: "https://feeds.bbci.co.uk/news/world/rss.xml" },
  { id: "bbc-biz", name: "BBC 商业", group: "stocks", lang: "en", kind: "rss", url: "https://feeds.bbci.co.uk/news/business/rss.xml" },
  { id: "aljazeera", name: "半岛电视台", group: "geo", lang: "en", kind: "rss", url: "https://www.aljazeera.com/xml/rss/all.xml" },
  { id: "cnbc-world", name: "CNBC 全球", group: "geo", lang: "en", kind: "rss", url: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100727362" },
  { id: "cnbc-markets", name: "CNBC 市场", group: "stocks", lang: "en", kind: "rss", url: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=10000664" },
  { id: "marketwatch", name: "MarketWatch", group: "stocks", lang: "en", kind: "rss", url: "https://feeds.content.dowjones.io/public/rss/mw_topstories" },
  { id: "gnews-geo", name: "Google地缘宏观", group: "geo", lang: "en", kind: "rss", url: "https://news.google.com/rss/search?q=geopolitics+OR+federal+reserve+OR+oil+OR+gold+when:2d&hl=en-US&gl=US&ceid=US:en" },

  // Verified live Energy & Crypto RSS
  { id: "oilprice", name: "OilPrice 能源", group: "energy", lang: "en", kind: "rss", url: "https://oilprice.com/rss/main" },
  { id: "coindesk", name: "CoinDesk", group: "crypto", lang: "en", kind: "rss", url: "https://www.coindesk.com/arc/outboundfeeds/rss/" },
  { id: "cointelegraph", name: "Cointelegraph", group: "crypto", lang: "en", kind: "rss", url: "https://cointelegraph.com/rss" },
  { id: "decrypt", name: "Decrypt", group: "crypto", lang: "en", kind: "rss", url: "https://decrypt.co/feed" }
]);

export const PUBLIC_NEWS_LIMIT = 240;

function publicHeadlineIndex(id, group, lang, query) {
  const locale = lang === "zh"
    ? { hl: "zh-CN", gl: "CN", ceid: "CN:zh-Hans" }
    : { hl: "en-US", gl: "US", ceid: "US:en" };
  const params = new URLSearchParams({ q: `${query} when:1d`, ...locale });
  return {
    id, group, lang, name: "Google 新闻", kind: "headline-index",
    url: `https://news.google.com/rss/search?${params}`
  };
}

export const PUBLIC_NEWS_SOURCES = Object.freeze([
  publicHeadlineIndex("wire-zh-markets", "stocks", "zh", "美股 OR 港股 OR 黄金 OR 原油 OR 美联储"),
  publicHeadlineIndex("wire-zh-crypto", "crypto", "zh", "比特币 OR 以太坊 OR 加密货币 OR 稳定币"),
  publicHeadlineIndex("wire-zh-apac", "apac", "zh", "港股 OR 日股 OR A股 OR 香港金融"),
  publicHeadlineIndex("wire-zh-metals", "metals", "zh", "黄金价格 OR 白银价格 OR 贵金属 OR 铜价"),
  publicHeadlineIndex("wire-zh-energy", "energy", "zh", "原油价格 OR 布伦特原油 OR WTI原油 OR 天然气价格"),
  publicHeadlineIndex("wire-zh-geo", "geo", "zh", "霍尔木兹 OR 关税 OR 地缘风险 OR 制裁"),
  publicHeadlineIndex("wire-en-macro", "fx", "en", "Federal Reserve OR inflation OR US Treasury yields"),
  publicHeadlineIndex("wire-en-geo", "geo", "en", "oil shipping sanctions OR Strait of Hormuz OR tariffs"),
  publicHeadlineIndex("wire-en-commodities", "metals", "en", "gold futures OR silver prices OR crude oil prices"),
  publicHeadlineIndex("wire-en-crypto", "crypto", "en", "bitcoin OR ethereum OR crypto markets"),
  { id: "fed-press", name: "美联储理事会", group: "fx", lang: "en", kind: "rss", url: "https://www.federalreserve.gov/feeds/press_all.xml" },
  { id: "ecb-press", name: "欧洲央行", group: "fx", lang: "en", kind: "rss", url: "https://www.ecb.europa.eu/rss/press.html" },
  { id: "hkma-press", name: "香港金融管理局", group: "apac", lang: "zh", kind: "hkma", url: "https://api.hkma.gov.hk/public/press-releases?lang=sc" },
  { id: "eia-energy", name: "美国能源信息署", group: "energy", lang: "en", kind: "rss", url: "https://www.eia.gov/rss/todayinenergy.xml" },
  { id: "sec-press", name: "美国证券交易委员会", group: "stocks", lang: "en", kind: "rss", url: "https://www.sec.gov/news/pressreleases.rss" }
]);

const GROUP_KEYWORDS = {
  geo: ["war", "attack", "missile", "sanction", "tariff", "nato", "iran", "israel", "ukraine", "russia", "taiwan", "gaza", "red sea", "strait", "ceasefire", "military", "geopolit", "地缘", "制裁", "关税", "冲突", "军事", "停火", "中东", "俄乌"],
  fx: ["fed", "fomc", "ecb", "boj", "pboc", "rate cut", "rate hike", "yield", "treasury", "dollar", "yen", "euro", "yuan", "cpi", "inflation", "payroll", "外汇", "汇率", "美元", "日元", "人民币", "美联储", "降息", "加息", "通胀", "国债"],
  metals: ["gold", "silver", "bullion", "xau", "xag", "copper", "platinum", "central bank gold", "黄金", "白银", "贵金属", "铜价", "金价"],
  energy: ["oil", "crude", "brent", "wti", "opec", "natural gas", "lng", "refinery", "pipeline", "原油", "石油", "天然气", "能源", "欧佩克"],
  crypto: ["bitcoin", "btc", "ethereum", "eth", "solana", "crypto", "binance", "stablecoin", "defi", "bitcoin etf", "btc etf", "crypto etf", "比特币", "以太坊", "加密", "币安", "稳定币"],
  stocks: ["nasdaq", "s&p", "dow", "nvidia", "apple", "tesla", "microsoft", "amazon", "google", "meta", "earnings", "ai chip", "semiconductor", "美股", "纳斯达克", "标普", "英伟达", "苹果", "特斯拉", "财报", "半导体"],
  apac: ["china", "hong kong", "tencent", "alibaba", "xiaomi", "byd", "samsung", "hynix", "tsmc", "openai", "spacex", "港股", "腾讯", "阿里", "小米", "比亚迪", "三星", "海力士", "台积电", "A股", "中概"]
};

const HIGH_IMPACT_TERMS = [
  "breaking", "urgent", "fed ", "fomc", "cpi", "nfp", "rate cut", "rate hike", "tariff", "war", "attack", "strike", "sanction",
  "opec", "recession", "default", "bankrupt", "surge", "plunge", "crash", "record high", "etf approved", "nvidia", "openai",
  "突发", "重磅", "美联储", "降息", "加息", "非农", "CPI", "关税", "暴跌", "飙升", "新高", "战火", "袭击", "停火", "制裁", "央行"
];

const CJK_TERM_RE = /[㐀-鿿]/;
export function compileTerm(term, { strict = false } = {}) {
  const raw = String(term || "").trim();
  if (!raw) return null;
  if (CJK_TERM_RE.test(raw)) return { cjk: raw.toLowerCase() };
  const t = raw.toLowerCase();
  const escaped = (strict && raw.length <= 3 ? raw.toUpperCase() : t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (strict) {
    // Strict word boundary for ticker/symbol fallback (case-sensitive for <=3 char tickers like CL, MU, SOL)
    const flags = raw.length <= 3 ? "" : "i";
    return {
      re: new RegExp(`(^|[^A-Za-z0-9])${escaped}([^A-Za-z0-9]|$)`, flags),
      caseSensitive: flags === ""
    };
  }
  // ASCII 词：要求词边界 + 常见派生后缀，避免 "war" 命中 "software"
  const base = `${escaped}(?:s|es|ed|ing|d)?`;
  // 以 e 结尾的词还支持去 e 加 -ing/-ed（plunge -> plunging / plunged）
  let body = base;
  if (t.endsWith("e") && t.length > 2) {
    body = `(?:${base}|${escaped.slice(0, -1)}(?:ing|ed|es))`;
  }
  return { re: new RegExp(`(^|[^a-z0-9])${body}([^a-z0-9]|$)`, "i"), caseSensitive: false };
}
export function termHit(matcher, hay, rawHay = hay) {
  if (!matcher) return false;
  if (matcher.cjk) return hay.includes(matcher.cjk);
  return matcher.re.test(matcher.caseSensitive ? rawHay : hay);
}
const GROUP_MATCHERS = Object.fromEntries(
  Object.entries(GROUP_KEYWORDS).map(([g, terms]) => [g, terms.map(compileTerm).filter(Boolean)])
);
const IMPACT_MATCHERS = HIGH_IMPACT_TERMS.map(compileTerm).filter(Boolean);
const INSTRUMENT_KEYWORD_MATCHERS = CURATED_INSTRUMENTS.map((inst) => ({
  inst,
  matchers: (inst.keywords || []).map(compileTerm).filter(Boolean)
}));

const NAMED_ENTITIES = Object.freeze({
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
  euro: "€",
  pound: "£",
  yen: "¥",
  middot: "·"
});

export function decodeHtml(str) {
  // 1. Unwrap CDATA sections
  const unwrapped = String(str || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  // 2. Single-pass decode of numeric & named entities (prevents double-decoding like &amp;lt;p&amp;gt; -> <p>)
  const decoded = unwrapped.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (match, hex, dec, name) => {
    if (hex || dec) {
      const cp = hex ? parseInt(hex, 16) : parseInt(dec, 10);
      if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
        return String.fromCodePoint(cp);
      }
      return match;
    }
    const key = String(name || "").toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key] : match;
  });
  // 3. Strip HTML tags and 4. collapse whitespace
  return decoded
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseRssXml(xml, source) {
  const items = [];
  const fromIndex = source.kind === "headline-index";
  // Search feeds can return ranked rather than chronological results.
  const parseLimit = fromIndex ? 100 : 18;
  const blockRegex = /<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let m;
  while ((m = blockRegex.exec(xml)) !== null && items.length < parseLimit) {
    const block = m[2];
    const tag = (name) => {
      const r = new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`, "i");
      const hit = block.match(r);
      return hit ? decodeHtml(hit[1]) : "";
    };
    let title = tag("title");
    const publisher = fromIndex ? tag("source") : "";
    const suffix = publisher ? ` - ${publisher}` : "";
    if (suffix && title.endsWith(suffix)) title = title.slice(0, -suffix.length);
    if (!title) continue;
    if (fromIndex && source.group === "energy" && !GROUP_MATCHERS.energy.some((matcher) => termHit(matcher, title.toLowerCase(), title))) continue;
    let link = tag("link");
    if (!link) {
      const hrefHit = block.match(/<link[^>]*href=["']([^"']+)["']/i);
      if (hrefHit) link = hrefHit[1];
    }
    const summary = fromIndex ? "" : (tag("description") || tag("summary") || "").slice(0, 260);
    const pubRaw = tag("pubDate") || tag("published") || tag("updated") || "";
    const ts = Date.parse(pubRaw);
    const articleLink = safeUrl(link);
    if (fromIndex && (!articleLink || !Number.isFinite(ts))) continue;
    const publishedAt = Number.isFinite(ts) ? new Date(ts).toISOString() : new Date().toISOString();
    items.push({
      title,
      summary,
      link: articleLink,
      publishedAt,
      sourceId: source.id,
      sourceName: publisher || source.name,
      indexed: fromIndex || undefined,
      defaultGroup: source.group,
      lang: source.lang
    });
  }
  if (fromIndex) {
    items.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
    return items.slice(0, 36);
  }
  return items;
}

export function classifyItem(item) {
  const hay = `${item.title} ${item.summary}`.toLowerCase();
  const matchedGroups = new Set();
  for (const [g, matchers] of Object.entries(GROUP_MATCHERS)) {
    if (matchers.some((m) => termHit(m, hay))) matchedGroups.add(g);
  }
  if (matchedGroups.size === 0) matchedGroups.add(item.defaultGroup || "geo");
  const groups = Array.from(matchedGroups);

  // Impact scoring
  let score = 35;
  for (const matcher of IMPACT_MATCHERS) {
    if (termHit(matcher, hay)) score += 16;
  }
  const ageMin = Math.max(0, (Date.now() - Date.parse(item.publishedAt)) / 60_000);
  if (ageMin < 60) score += 18;
  else if (ageMin < 240) score += 10;
  score = Math.min(99, score);

  const impact = score >= 70 ? "high" : score >= 50 ? "medium" : "low";
  const breaking = score >= 72 && ageMin < 180;

  // Related instruments
  const related = [];
  for (const { inst, matchers } of INSTRUMENT_KEYWORD_MATCHERS) {
    if (related.length >= 4) break;
    if (matchers.some((m) => termHit(m, hay))) {
      related.push({ id: inst.id, symbol: inst.symbol, label: inst.label });
    }
  }

  return {
    group: groups[0],
    groups,
    impactScore: score,
    impact,
    breaking,
    related
  };
}

function hasCjk(text) {
  return /[\u4e00-\u9fff]/.test(String(text || ""));
}

export class NewsAggregator {
  constructor({
    store,
    healthTracker,
    fetchImpl,
    sources = NEWS_SOURCES,
    translate = true,
    translateSummaries = true,
    maxItems = 160,
    retainFailedForMs = 0,
    maxTranslationCache = MAX_TRANSLATION_CACHE,
    translateBudgetMs = TRANSLATE_BUDGET_MS,
    translateCooldownMs = TRANSLATE_BREAKER_COOLDOWN_MS
  } = {}) {
    this.store = store;
    this.health = healthTracker;
    this.fetchImpl = fetchImpl;
    this.sources = sources;
    this.translate = translate;
    this.translateSummaries = translateSummaries;
    this.maxItems = maxItems;
    this.retainFailedForMs = retainFailedForMs;
    this.maxTranslationCache = maxTranslationCache;
    this.translateBudgetMs = translateBudgetMs;
    this.breaker = new CircuitBreaker({ threshold: 3, cooldownMs: 120_000 });
    this.translateBreaker = new CircuitBreaker({ threshold: TRANSLATE_BREAKER_THRESHOLD, cooldownMs: translateCooldownMs });
    this.sf = new SingleFlight();
    this.items = [];
    this.lastUpdated = 0;
    this.translationCache = new Map(); // LRU Map
    this.translationDirty = false;
    this.saveTimer = null;
    this._translateSeq = 0;
    this._translatePromise = null;

    for (const s of this.sources) {
      this.health?.register(`news:${s.id}`, {
        name: s.name,
        group: s.group,
        kind: "news",
        priority: "primary",
        freshnessMs: 15 * 60_000
      });
    }
    this.health?.register("news-translator", {
      name: "资讯中文翻译服务",
      group: "geo",
      kind: "news",
      priority: "fallback",
      freshnessMs: 30 * 60_000
    });
  }

  async init() {
    if (!this.store) return;
    const [savedTrans, savedNews] = await Promise.all([
      this.store.loadTranslations(),
      this.store.loadNewsCache?.() ?? Promise.resolve(null)
    ]);
    for (const [k, v] of Object.entries(savedTrans || {})) {
      if (typeof v === "string") this._cacheTranslation(k, v, false);
    }
    if (savedNews && Array.isArray(savedNews.items) && savedNews.items.length > 0) {
      const sourceIds = new Set(this.sources.map(({ id }) => id));
      this.items = savedNews.items.filter((item) => this.sources === NEWS_SOURCES || sourceIds.has(item.sourceId)).map((item) => ({
        ...item,
        link: safeUrl(item.link || "")
      }));
      this.lastUpdated = Number.isFinite(Number(savedNews.updatedAt))
        ? Number(savedNews.updatedAt)
        : (Date.parse(savedNews.updatedAt) || 0);
      log.info("Loaded cold-start news cache from disk", { count: this.items.length });
    }
  }

  _getCachedTranslation(key) {
    if (!this.translationCache.has(key)) return undefined;
    const val = this.translationCache.get(key);
    // True LRU: promote recently used key to the end
    this.translationCache.delete(key);
    this.translationCache.set(key, val);
    return val;
  }

  _cacheTranslation(key, val, markDirty = true) {
    if (this.translationCache.has(key)) this.translationCache.delete(key);
    this.translationCache.set(key, val);
    while (this.translationCache.size > this.maxTranslationCache) {
      const oldest = this.translationCache.keys().next().value;
      this.translationCache.delete(oldest);
    }
    if (markDirty) {
      this.translationDirty = true;
      this._scheduleSaveTranslations();
    }
  }

  async flushTranslations() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.store || !this.translationDirty) return;
    this.translationDirty = false;
    while (this.translationCache.size > this.maxTranslationCache) {
      const first = this.translationCache.keys().next().value;
      this.translationCache.delete(first);
    }
    const obj = Object.fromEntries(this.translationCache.entries());
    await this.store.saveTranslations(obj).catch((err) => log.warn("Failed to persist translations", { err }));
  }

  _scheduleSaveTranslations() {
    if (!this.store || !this.translationDirty) return;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flushTranslations().catch((err) => log.warn("Scheduled translation save failed", { err }));
    }, 3000);
    this.saveTimer.unref?.();
  }

  async translateText(text, target = "zh-CN", { timeoutMs = 5_000 } = {}) {
    const clean = String(text || "").trim();
    if (!clean) return "";
    if (target.startsWith("zh") && hasCjk(clean)) return clean;
    const key = `${target}:${clean}`;
    const cached = this._getCachedTranslation(key);
    if (cached !== undefined) return cached;

    if (this.translateBreaker.isOpen("translate")) {
      return clean;
    }

    const t0 = Date.now();
    try {
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(target)}&dt=t&q=${encodeURIComponent(clean.slice(0, 600))}`;
      const data = await fetchJson(url, { timeoutMs: Math.max(500, timeoutMs), fetchImpl: this.fetchImpl });
      const translated = Array.isArray(data?.[0]) ? data[0].map((seg) => seg?.[0] || "").join("").trim() : "";
      if (translated) {
        this.translateBreaker.recordSuccess("translate");
        this.health?.markSuccess("news-translator", Date.now() - t0);
        this._cacheTranslation(key, translated, true);
        return translated;
      }
      throw new Error("Empty translation response");
    } catch (err) {
      this.translateBreaker.recordFailure("translate");
      this.health?.markFailure("news-translator", err, Date.now() - t0);
      this.health?.setMeta("news-translator", { breakerOpen: this.translateBreaker.isOpen("translate") });
      log.debug("Translation request failed, falling back to original text", { err });
      return clean;
    }
  }

  async _fetchSource(source) {
    const healthId = `news:${source.id}`;
    if (this.breaker.isOpen(healthId)) return [];
    const t0 = Date.now();
    try {
      let items = [];
      if (source.kind === "eastmoney") {
        const data = await fetchJson(source.url, { timeoutMs: 7_000, fetchImpl: this.fetchImpl });
        const list = data?.data?.fastNewsList || [];
        items = list.map((row) => ({
          title: decodeHtml(row.title || row.digest || "").slice(0, 180),
          summary: decodeHtml(row.digest || row.title || "").slice(0, 260),
          link: safeUrl(row.code ? `https://finance.eastmoney.com/a/${row.code}.html` : "https://kuaixun.eastmoney.com/"),
          publishedAt: row.showTime ? new Date(row.showTime.replace(" ", "T") + "+08:00").toISOString() : new Date().toISOString(),
          sourceId: source.id,
          sourceName: source.name,
          defaultGroup: source.group,
          lang: "zh"
        })).filter((x) => x.title);
      } else if (source.kind === "sina") {
        const data = await fetchJson(source.url, { timeoutMs: 7_000, fetchImpl: this.fetchImpl });
        const list = data?.result?.data || [];
        items = list.map((row) => ({
          title: decodeHtml(row.title || ""),
          summary: decodeHtml(row.intro || row.title || "").slice(0, 260),
          link: safeUrl(row.url || ""),
          publishedAt: row.ctime ? new Date(Number(row.ctime) * 1000).toISOString() : new Date().toISOString(),
          sourceId: source.id,
          sourceName: source.name,
          defaultGroup: source.group,
          lang: "zh"
        })).filter((x) => x.title);
      } else if (source.kind === "hkma") {
        const data = await fetchJson(source.url, { timeoutMs: 7_000, fetchImpl: this.fetchImpl });
        items = (data?.result?.records || []).slice(0, 30).flatMap((row) => {
          const link = safeUrl(row.link || "");
          const title = decodeHtml(row.title || "");
          const time = Date.parse(`${row.date}T00:00:00+08:00`);
          if (!link || !title || !Number.isFinite(time)) return [];
          return [{
            title, link, summary: "",
            publishedAt: new Date(time).toISOString(),
            publicationDay: row.date,
            sourceId: source.id,
            sourceName: source.name,
            defaultGroup: source.group,
            lang: source.lang
          }];
        });
      } else {
        const xml = await fetchText(source.url, { timeoutMs: 8_000, fetchImpl: this.fetchImpl });
        items = parseRssXml(xml, source);
      }

      if (items.length > 0) {
        this.breaker.recordSuccess(healthId);
        this.health?.markSuccess(healthId, Date.now() - t0);
      } else {
        this.health?.markFailure(healthId, "empty feed", Date.now() - t0);
      }
      return items;
    } catch (err) {
      this.breaker.recordFailure(healthId);
      this.health?.markFailure(healthId, err, Date.now() - t0);
      return [];
    }
  }

  async refresh(force = false) {
    const now = Date.now();
    if (!force && this.items.length > 0 && now - this.lastUpdated < NEWS_TTL_MS) {
      return this.getPayload();
    }
    return this.sf.run("refreshNews", async () => {
      const settled = await Promise.allSettled(this.sources.map((s) => this._fetchSource(s)));
      const raw = [];
      const updatedSources = new Set();
      for (const [index, result] of settled.entries()) {
        if (result.status !== "fulfilled" || result.value.length === 0) continue;
        raw.push(...result.value);
        updatedSources.add(this.sources[index].id);
      }
      if (raw.length === 0) return this.getPayload();

      if (this.retainFailedForMs) {
        const cutoff = now - this.retainFailedForMs;
        for (const item of this.items) {
          if (updatedSources.has(item.sourceId) || Date.parse(item.publishedAt) <= cutoff) continue;
          raw.push({ ...item, title: item.titleOriginal || item.title, summary: item.summaryOriginal || item.summary });
        }
      }

      // Deduplicate by normalized title
      const seen = new Set();
      const deduped = [];
      for (const item of raw) {
        const key = item.title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]/g, "").slice(0, 48);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const meta = classifyItem(item);
        deduped.push({
          id: `${item.sourceId}-${key.slice(0, 16)}`,
          ...item,
          titleOriginal: item.title,
          summaryOriginal: item.summary,
          ...meta
        });
      }

      deduped.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
      const trimmed = deduped.slice(0, this.maxItems);

      // Apply any already-cached translations synchronously before publishing immediately
      for (const item of trimmed) {
        if (this.translate && item.lang !== "zh" && !hasCjk(item.titleOriginal)) {
          const cachedTitle = this._getCachedTranslation(`zh-CN:${item.titleOriginal}`);
          if (cachedTitle) item.title = cachedTitle;
          if (this.translateSummaries && item.summaryOriginal && item.summaryOriginal !== item.titleOriginal) {
            const cachedSum = this._getCachedTranslation(`zh-CN:${item.summaryOriginal.slice(0, 180)}`);
            if (cachedSum) item.summary = cachedSum;
          }
        }
      }

      // 1. Publish untranslated/cached items immediately so UI never blocks on Google Translate
      if (trimmed.length > 0) {
        this.items = trimmed;
        this.lastUpdated = Date.now();
        this._persistNewsSnapshot();
        // 2. Translate remaining English headlines asynchronously within a strict 20s budget
        if (this.translate) {
          const seq = ++this._translateSeq;
          this._translatePromise = this._translateItemsInBackground(trimmed, seq).catch((err) => {
            log.warn("Background news translation failed", { err });
          });
        }
      }
      return this.getPayload();
    });
  }

  _persistNewsSnapshot() {
    if (!this.store?.saveNewsCache || this.items.length === 0) return;
    this.store.saveNewsCache({
      updatedAt: this.lastUpdated,
      items: this.items
    }).catch((err) => log.warn("Failed to persist news-cache.json", { err }));
  }

  async _translateItemsInBackground(baseItems, seq) {
    const deadline = Date.now() + this.translateBudgetMs;
    const cloned = baseItems.map((i) => ({ ...i }));
    const toTranslate = cloned.filter((i) => i.lang !== "zh" && !hasCjk(i.title)).slice(0, 35);
    if (toTranslate.length === 0) return;

    let anyTranslated = false;
    const batchSize = 6;
    for (let i = 0; i < toTranslate.length; i += batchSize) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 300 || this.translateBreaker.isOpen("translate") || seq !== this._translateSeq) {
        break;
      }
      const batch = toTranslate.slice(i, i + batchSize);
      const perReqTimeout = Math.min(5_000, remainingMs);
      await Promise.all(
        batch.map(async (item) => {
          if (Date.now() >= deadline || this.translateBreaker.isOpen("translate")) return;
          const tTitle = await this.translateText(item.titleOriginal, "zh-CN", { timeoutMs: perReqTimeout });
          if (tTitle && tTitle !== item.title) {
            item.title = tTitle;
            anyTranslated = true;
          }
          const left = deadline - Date.now();
          if (this.translateSummaries && left > 400 && !this.translateBreaker.isOpen("translate") && item.summaryOriginal && item.summaryOriginal !== item.titleOriginal) {
            const tSum = await this.translateText(item.summaryOriginal.slice(0, 180), "zh-CN", { timeoutMs: Math.min(4_000, left) });
            if (tSum && tSum !== item.summary) {
              item.summary = tSum;
              anyTranslated = true;
            }
          }
        })
      );
    }

    if (anyTranslated && seq === this._translateSeq) {
      this.items = cloned;
      this.lastUpdated = Date.now();
      this._persistNewsSnapshot();
    }
  }

  getPayload({ group = "all", query = "", instrumentId = "", instrumentTerms = [], limit = 100 } = {}) {
    let list = this.items;
    if (group && group !== "all") {
      list = list.filter((i) => i.groups.includes(group) || i.group === group);
    }
    if (instrumentId) {
      const targetId = String(instrumentId).trim().toLowerCase();
      const byRelated = list.filter((i) => Array.isArray(i.related) && i.related.some((r) => String(r.id || "").toLowerCase() === targetId));
      if (byRelated.length > 0) {
        list = byRelated;
      } else {
        const terms = (Array.isArray(instrumentTerms) ? instrumentTerms : [])
          .concat(query ? [query] : [])
          .map((t) => compileTerm(t, { strict: true }))
          .filter(Boolean);
        if (terms.length > 0) {
          list = list.filter((i) => {
            const rawHay = `${i.title || ""} ${i.titleOriginal || ""} ${i.summary || ""} ${i.summaryOriginal || ""}`;
            const lowerHay = rawHay.toLowerCase();
            return terms.some((m) => termHit(m, lowerHay, rawHay));
          });
        } else {
          list = [];
        }
      }
    } else if (query) {
      const q = String(query).trim().toLowerCase();
      list = list.filter(
        (i) =>
          i.title.toLowerCase().includes(q) ||
          i.titleOriginal.toLowerCase().includes(q) ||
          i.summary.toLowerCase().includes(q) ||
          i.sourceName.toLowerCase().includes(q)
      );
    }

    // Topic hotspots (cluster counts across all items)
    const groupCounts = {};
    for (const i of this.items) {
      for (const g of i.groups) {
        groupCounts[g] = (groupCounts[g] || 0) + 1;
      }
    }

    const breaking = this.items.filter((i) => i.breaking || i.impact === "high").slice(0, 8);
    return {
      updatedAt: this.lastUpdated ? new Date(this.lastUpdated).toISOString() : null,
      ageMs: this.lastUpdated ? Date.now() - this.lastUpdated : null,
      total: list.length,
      groupCounts,
      breaking,
      items: list.slice(0, limit)
    };
  }
}
