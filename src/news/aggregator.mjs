/**
 * Live-verified multi-source financial, geopolitical, energy & crypto news aggregator
 * with automatic Simplified Chinese translation, smart multi-source deduplication (A7.3),
 * freshness status metadata (C1), and persistent disk cache.
 */

import crypto from "node:crypto";
import { CURATED_INSTRUMENTS } from "../config/instruments.mjs";
import { CircuitBreaker, SingleFlight, fetchJson, fetchText, safeUrl } from "../utils/http.mjs";
import { classifyFreshness } from "../binance/client.mjs";
import { createLogger } from "../utils/logger.mjs";

const log = createLogger("news");

const NEWS_TTL_MS = 3 * 60_000;
const MAX_TRANSLATION_CACHE = 4000;
const TRANSLATE_BREAKER_THRESHOLD = 3;
const TRANSLATE_BREAKER_COOLDOWN_MS = 10 * 60_000;
const TRANSLATE_BUDGET_MS = 20_000;
const DEDUP_TIME_WINDOW_MS = 24 * 60 * 60_000;

export const NEWS_SOURCES = Object.freeze([
  { id: "eastmoney-724", name: "东方财富 7×24", group: "stocks", lang: "zh", kind: "eastmoney", url: "https://np-listapi.eastmoney.com/comm/web/getFastNewsList?client=web&biz=web_724&fastColumn=102&sortEnd=&pageSize=25&req_trace=1" },
  { id: "sina-finance", name: "新浪财经滚动", group: "stocks", lang: "zh", kind: "sina", url: "https://feed.mix.sina.com.cn/api/roll/get?pageid=153&lid=2516&k=&num=25&page=1" },
  { id: "36kr", name: "36氪科技", group: "apac", lang: "zh", kind: "rss", url: "https://36kr.com/feed" },
  { id: "gnews-zh", name: "Google财经中文", group: "geo", lang: "zh", kind: "rss", url: "https://news.google.com/rss/search?q=%E7%BE%8E%E8%82%A1+OR+%E9%BB%84%E9%87%91+OR+%E5%8E%9F%E6%B2%B9+OR+%E6%AF%94%E7%89%B9%E5%B8%81+OR+%E7%BE%8E%E8%81%94%E5%82%A8+when:2d&hl=zh-CN&gl=CN&ceid=CN:zh-Hans" },

  { id: "bbc-world", name: "BBC 国际", group: "geo", lang: "en", kind: "rss", url: "https://feeds.bbci.co.uk/news/world/rss.xml" },
  { id: "bbc-biz", name: "BBC 商业", group: "stocks", lang: "en", kind: "rss", url: "https://feeds.bbci.co.uk/news/business/rss.xml" },
  { id: "aljazeera", name: "半岛电视台", group: "geo", lang: "en", kind: "rss", url: "https://www.aljazeera.com/xml/rss/all.xml" },
  { id: "cnbc-world", name: "CNBC 全球", group: "geo", lang: "en", kind: "rss", url: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100727362" },
  { id: "cnbc-markets", name: "CNBC 市场", group: "stocks", lang: "en", kind: "rss", url: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=10000664" },
  { id: "marketwatch", name: "MarketWatch", group: "stocks", lang: "en", kind: "rss", url: "https://feeds.content.dowjones.io/public/rss/mw_topstories" },
  { id: "gnews-geo", name: "Google地缘宏观", group: "geo", lang: "en", kind: "rss", url: "https://news.google.com/rss/search?q=geopolitics+OR+federal+reserve+OR+oil+OR+gold+when:2d&hl=en-US&gl=US&ceid=US:en" },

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
    const flags = raw.length <= 3 ? "" : "i";
    return {
      re: new RegExp(`(^|[^A-Za-z0-9])${escaped}([^A-Za-z0-9]|$)`, flags),
      caseSensitive: flags === ""
    };
  }
  const base = `${escaped}(?:s|es|ed|ing|d)?`;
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
  const unwrapped = String(str || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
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
  return decoded
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ── Smart Multi-Source Deduplication Helpers (A7.3 & C5) ──

const TRACKING_PARAMS = new Set([
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "utm_id",
  "fbclid", "gclid", "mc_cid", "mc_eid", "ref", "source", "from", "spm", "ocid", "mod"
]);

export function canonicalizeNewsUrl(rawUrl) {
  const safe = safeUrl(rawUrl || "");
  if (!safe) return "";
  try {
    const u = new URL(safe);
    // Ignore generic root URLs or opaque Google News redirect tokens unless matched elsewhere
    if (!u.pathname || u.pathname === "/") return "";
    if (u.hostname === "news.google.com" && u.pathname.startsWith("/rss/articles/")) {
      return "";
    }
    for (const k of Array.from(u.searchParams.keys())) {
      if (TRACKING_PARAMS.has(k.toLowerCase()) || k.toLowerCase().startsWith("utm_")) {
        u.searchParams.delete(k);
      }
    }
    u.hash = "";
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const path = u.pathname.replace(/\/+$/, "");
    const qs = u.searchParams.toString();
    return `${host}${path}${qs ? `?${qs}` : ""}`;
  } catch {
    return "";
  }
}

export function stripSourceSuffix(title) {
  let s = String(title || "").trim();
  // Remove leading wire tags like "【财联社】", "[Reuters]", "(Bloomberg)"
  s = s.replace(/^(?:【[^】]{1,24}】|\[[^\]]{1,24}\]|\([^)]{1,24}\))\s*/g, "");
  // Remove trailing publisher suffixes like " - Reuters", " | Bloomberg", " — CNBC"
  s = s.replace(/\s+(?:-|–|—|\|)\s+[A-Za-z0-9\u4e00-\u9fff.&' ]{2,36}$/g, "");
  // Remove trailing update tags like "(Update 1)" / "（更新）"
  s = s.replace(/\s*(?:\((?:update|updated|reuters|bloomberg|cnbc|wsj)[^)]*\)|（(?:更新|快讯|转载)[^）]*）)\s*$/i, "");
  return s.trim();
}

export function normalizeHeadlineCore(title) {
  return stripSourceSuffix(title)
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]/g, "");
}

/**
 * Extract numeric figures, percentages, quarters, and fiscal years so two stories
 * with different numbers/periods (e.g. "$35.1B" vs "$38.2B", Q1 vs Q2) are NEVER merged.
 */
export function extractNumericSignature(title) {
  const cleaned = stripSourceSuffix(title).toLowerCase();
  const matches = cleaned.match(/(?:q[1-4]|fy\d{2,4}|h[12]|第[一二三四1-4]季度|\d+(?:,\d{3})*(?:\.\d+)?(?:\s*(?:%|bps|b|m|k|t|billion|million|trillion|亿|万|美元|元))?)/gi) || [];
  const norm = matches.map((tok) =>
    tok
      .replace(/,/g, "")
      .replace(/\s+/g, "")
      .replace(/billion/g, "b")
      .replace(/million/g, "m")
      .replace(/trillion/g, "t")
  );
  return Array.from(new Set(norm)).sort();
}

function extractHeadlineTokens(title) {
  const cleaned = stripSourceSuffix(title).toLowerCase();
  const asciiWords = cleaned.match(/[a-z0-9]{2,}/g) || [];
  const cjkChars = cleaned.match(/[\u4e00-\u9fff]/g) || [];
  const cjkBigrams = [];
  for (let i = 0; i < cjkChars.length - 1; i++) {
    cjkBigrams.push(cjkChars[i] + cjkChars[i + 1]);
  }
  return new Set([...asciiWords, ...cjkBigrams]);
}

function jaccardSimilarity(setA, setB) {
  if (!setA.size || !setB.size) return 0;
  let inter = 0;
  for (const x of setA) if (setB.has(x)) inter += 1;
  return inter / (setA.size + setB.size - inter);
}

function hasNumericConflict(numsA, numsB) {
  if (!numsA.length || !numsB.length) return false;
  if (numsA.length !== numsB.length) return true;
  for (let i = 0; i < numsA.length; i++) {
    if (numsA[i] !== numsB[i]) return true;
  }
  return false;
}

function hasInstrumentConflict(relA = [], relB = []) {
  if (!relA.length || !relB.length) return false;
  const setA = new Set(relA.map((r) => r.id));
  const setB = new Set(relB.map((r) => r.id));
  for (const id of setA) {
    if (setB.has(id)) return false;
  }
  return true;
}

function stableClusterId(item, canonicalUrl, core) {
  const basis = canonicalUrl || `${core.slice(0, 120)}|${extractNumericSignature(item.titleOriginal || item.title).join(",")}`;
  const hash = crypto.createHash("sha1").update(basis).digest("hex").slice(0, 14);
  return `news-${hash}`;
}

export function areDuplicateNewsItems(a, b, { maxTimeDiffMs = DEDUP_TIME_WINDOW_MS } = {}) {
  const tsA = Date.parse(a.publishedAt);
  const tsB = Date.parse(b.publishedAt);
  if (Number.isFinite(tsA) && Number.isFinite(tsB) && Math.abs(tsA - tsB) > maxTimeDiffMs) {
    return false;
  }

  const numsA = extractNumericSignature(a.titleOriginal || a.title);
  const numsB = extractNumericSignature(b.titleOriginal || b.title);
  if (hasNumericConflict(numsA, numsB)) return false;

  if (hasInstrumentConflict(a.related, b.related)) return false;

  const urlA = canonicalizeNewsUrl(a.link);
  const urlB = canonicalizeNewsUrl(b.link);
  if (urlA && urlB && urlA === urlB) {
    return true;
  }

  const coresA = new Set([normalizeHeadlineCore(a.title), normalizeHeadlineCore(a.titleOriginal)].filter(Boolean));
  const coresB = new Set([normalizeHeadlineCore(b.title), normalizeHeadlineCore(b.titleOriginal)].filter(Boolean));
  for (const ca of coresA) {
    if (coresB.has(ca)) return true;
  }

  // High token similarity (e.g. minor headline prefix/suffix variations on reprints)
  const tokPairs = [
    [a.title, b.title],
    [a.titleOriginal, b.titleOriginal],
    [a.title, b.titleOriginal],
    [a.titleOriginal, b.title]
  ];
  for (const [ta, tb] of tokPairs) {
    if (!ta || !tb) continue;
    const setA = extractHeadlineTokens(ta);
    const setB = extractHeadlineTokens(tb);
    if (setA.size >= 4 && setB.size >= 4 && jaccardSimilarity(setA, setB) >= 0.82) {
      return true;
    }
  }
  return false;
}

export function deduplicateNewsItems(rawItems = []) {
  const clusters = [];
  for (const raw of rawItems) {
    if (!raw || !raw.title) continue;
    const meta = raw.groups && raw.related ? {
      group: raw.group,
      groups: raw.groups,
      impactScore: raw.impactScore,
      impact: raw.impact,
      breaking: raw.breaking,
      related: raw.related
    } : classifyItem(raw);

    const candidate = {
      ...raw,
      titleOriginal: raw.titleOriginal || raw.title,
      summaryOriginal: raw.summaryOriginal ?? raw.summary ?? "",
      ...meta
    };

    const sourceEntry = {
      sourceId: candidate.sourceId,
      sourceName: candidate.sourceName,
      link: candidate.link || "",
      publishedAt: candidate.publishedAt,
      lang: candidate.lang || "en",
      title: candidate.titleOriginal || candidate.title
    };

    const existing = clusters.find((c) => areDuplicateNewsItems(c, candidate));
    if (existing) {
      // Merge sources without losing either original or syndicated reprint!
      const alreadyHasSource = existing.sources.some(
        (s) => s.sourceId === sourceEntry.sourceId && s.link === sourceEntry.link
      );
      if (!alreadyHasSource) {
        existing.sources.push(sourceEntry);
      }
      existing.sourceCount = existing.sources.length;
      const legacyId = `${candidate.sourceId}-${normalizeHeadlineCore(candidate.titleOriginal).slice(0, 16)}`;
      if (!existing.aliasIds.includes(legacyId)) existing.aliasIds.push(legacyId);
      if (candidate.id && !existing.aliasIds.includes(candidate.id)) existing.aliasIds.push(candidate.id);

      // Prefer non-indexed direct link and richer summary
      if (existing.indexed && !candidate.indexed && candidate.link) {
        existing.link = candidate.link;
        existing.indexed = false;
      }
      if ((!existing.summary || existing.summary.length < 10) && candidate.summary) {
        existing.summary = candidate.summary;
        existing.summaryOriginal = candidate.summaryOriginal;
      }
      // Prefer Chinese headline when English & Chinese reprint merge
      if (!hasCjk(existing.title) && hasCjk(candidate.title)) {
        existing.title = candidate.title;
      }
      // Merge groups & related assets
      for (const g of candidate.groups || []) {
        if (!existing.groups.includes(g)) existing.groups.push(g);
      }
      for (const r of candidate.related || []) {
        if (existing.related.length < 4 && !existing.related.some((x) => x.id === r.id)) {
          existing.related.push(r);
        }
      }
      if (candidate.impactScore > existing.impactScore) {
        existing.impactScore = candidate.impactScore;
        existing.impact = candidate.impact;
        existing.breaking = existing.breaking || candidate.breaking;
      }
      continue;
    }

    const canonicalUrl = canonicalizeNewsUrl(candidate.link);
    const core = normalizeHeadlineCore(candidate.titleOriginal);
    const legacyId = `${candidate.sourceId}-${core.slice(0, 16)}`;
    const id = candidate.id || stableClusterId(candidate, canonicalUrl, core);
    const aliasIds = Array.from(new Set([id, legacyId, ...(candidate.aliasIds || [])].filter(Boolean)));
    const initialSources = Array.isArray(candidate.sources) && candidate.sources.length > 0
      ? [...candidate.sources]
      : [sourceEntry];

    clusters.push({
      ...candidate,
      id,
      canonicalUrl: canonicalUrl || null,
      aliasIds,
      sources: initialSources,
      sourceCount: initialSources.length
    });
  }
  return clusters;
}

export function parseRssXml(xml, source) {
  const items = [];
  const fromIndex = source.kind === "headline-index";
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
  const hay = `${item.title} ${item.summary || ""}`.toLowerCase();
  const matchedGroups = new Set();
  for (const [g, matchers] of Object.entries(GROUP_MATCHERS)) {
    if (matchers.some((m) => termHit(m, hay))) matchedGroups.add(g);
  }
  if (matchedGroups.size === 0) matchedGroups.add(item.defaultGroup || "geo");
  const groups = Array.from(matchedGroups);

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
    clock = () => Date.now(),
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
    this.clock = clock;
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
    this.translationCache = new Map();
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
      this.items = savedNews.items
        .filter((item) => this.sources === NEWS_SOURCES || sourceIds.has(item.sourceId))
        .map((item) => ({
          ...item,
          link: safeUrl(item.link || ""),
          sources: Array.isArray(item.sources) && item.sources.length > 0
            ? item.sources
            : [{
                sourceId: item.sourceId,
                sourceName: item.sourceName,
                link: safeUrl(item.link || ""),
                publishedAt: item.publishedAt,
                lang: item.lang || "en",
                title: item.titleOriginal || item.title
              }],
          sourceCount: Array.isArray(item.sources) && item.sources.length > 0 ? item.sources.length : 1,
          aliasIds: Array.isArray(item.aliasIds) && item.aliasIds.length > 0 ? item.aliasIds : [item.id]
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

    const t0 = this.clock();
    try {
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(target)}&dt=t&q=${encodeURIComponent(clean.slice(0, 600))}`;
      const data = await fetchJson(url, { timeoutMs: Math.max(500, timeoutMs), fetchImpl: this.fetchImpl });
      const translated = Array.isArray(data?.[0]) ? data[0].map((seg) => seg?.[0] || "").join("").trim() : "";
      if (translated) {
        this.translateBreaker.recordSuccess("translate");
        this.health?.markSuccess("news-translator", this.clock() - t0);
        this._cacheTranslation(key, translated, true);
        return translated;
      }
      throw new Error("Empty translation response");
    } catch (err) {
      this.translateBreaker.recordFailure("translate");
      this.health?.markFailure("news-translator", err, this.clock() - t0);
      this.health?.setMeta("news-translator", { breakerOpen: this.translateBreaker.isOpen("translate") });
      log.debug("Translation request failed, falling back to original text", { err });
      return clean;
    }
  }

  async _fetchSource(source) {
    const healthId = `news:${source.id}`;
    if (this.breaker.isOpen(healthId)) return [];
    const t0 = this.clock();
    try {
      let items = [];
      if (source.kind === "eastmoney") {
        const data = await fetchJson(source.url, { timeoutMs: 7_000, fetchImpl: this.fetchImpl });
        const list = data?.data?.fastNewsList || [];
        items = list.map((row) => ({
          title: decodeHtml(row.title || row.digest || "").slice(0, 180),
          summary: decodeHtml(row.digest || row.title || "").slice(0, 260),
          link: safeUrl(row.code ? `https://finance.eastmoney.com/a/${row.code}.html` : "https://kuaixun.eastmoney.com/"),
          publishedAt: row.showTime ? new Date(row.showTime.replace(" ", "T") + "+08:00").toISOString() : new Date(this.clock()).toISOString(),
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
          publishedAt: row.ctime ? new Date(Number(row.ctime) * 1000).toISOString() : new Date(this.clock()).toISOString(),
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
        this.health?.markSuccess(healthId, this.clock() - t0);
      } else {
        this.health?.markFailure(healthId, "empty feed", this.clock() - t0);
      }
      return items;
    } catch (err) {
      this.breaker.recordFailure(healthId);
      this.health?.markFailure(healthId, err, this.clock() - t0);
      return [];
    }
  }

  async refresh(force = false) {
    const now = this.clock();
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

      // Apply cached translations BEFORE dedup so English + Chinese reprints match cleanly!
      for (const item of raw) {
        const orig = item.titleOriginal || item.title;
        item.titleOriginal = orig;
        item.summaryOriginal = item.summaryOriginal ?? item.summary ?? "";
        if (this.translate && item.lang !== "zh" && !hasCjk(orig)) {
          const cachedTitle = this._getCachedTranslation(`zh-CN:${orig}`);
          if (cachedTitle) item.title = cachedTitle;
          if (this.translateSummaries && item.summaryOriginal && item.summaryOriginal !== orig) {
            const cachedSum = this._getCachedTranslation(`zh-CN:${item.summaryOriginal.slice(0, 180)}`);
            if (cachedSum) item.summary = cachedSum;
          }
        }
      }

      const deduped = deduplicateNewsItems(raw);
      deduped.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
      const trimmed = deduped.slice(0, this.maxItems);

      if (trimmed.length > 0) {
        this.items = trimmed;
        this.lastUpdated = this.clock();
        this._persistNewsSnapshot();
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
    const deadline = this.clock() + this.translateBudgetMs;
    const cloned = baseItems.map((i) => ({ ...i, sources: [...(i.sources || [])], aliasIds: [...(i.aliasIds || [])] }));
    const toTranslate = cloned.filter((i) => i.lang !== "zh" && !hasCjk(i.title)).slice(0, 35);
    if (toTranslate.length === 0) return;

    let anyTranslated = false;
    const batchSize = 6;
    for (let i = 0; i < toTranslate.length; i += batchSize) {
      const remainingMs = deadline - this.clock();
      if (remainingMs <= 300 || this.translateBreaker.isOpen("translate") || seq !== this._translateSeq) {
        break;
      }
      const batch = toTranslate.slice(i, i + batchSize);
      const perReqTimeout = Math.min(5_000, remainingMs);
      await Promise.all(
        batch.map(async (item) => {
          if (this.clock() >= deadline || this.translateBreaker.isOpen("translate")) return;
          const tTitle = await this.translateText(item.titleOriginal, "zh-CN", { timeoutMs: perReqTimeout });
          if (tTitle && tTitle !== item.title) {
            item.title = tTitle;
            anyTranslated = true;
          }
          const left = deadline - this.clock();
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
      // Re-deduplicate now that English headlines have Chinese translations
      const merged = deduplicateNewsItems(cloned);
      merged.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
      this.items = merged.slice(0, this.maxItems);
      this.lastUpdated = this.clock();
      this._persistNewsSnapshot();
    }
  }

  getPayload({ group = "all", query = "", instrumentId = "", instrumentTerms = [], limit = 100 } = {}) {
    const prefs = this.store?.getNewsPreferences?.() || null;
    const mutedSet = new Set(prefs?.mutedSources || []);
    const readSet = new Set(prefs?.readIds || []);
    const activeSubs = (prefs?.subscriptions || []).filter((s) => s.enabled !== false);

    let list = mutedSet.size > 0
      ? this.items.filter((i) => !mutedSet.has(i.sourceId))
      : this.items;

    // Group filter AND query filter ALWAYS intersect cleanly (A7.2 & C5)
    if (group && group !== "all") {
      list = list.filter((i) => (i.groups || []).includes(group) || i.group === group);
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
      list = list.filter((i) => {
        const srcHay = (i.sources || []).map((s) => s.sourceName || "").join(" ").toLowerCase();
        return (
          String(i.title || "").toLowerCase().includes(q) ||
          String(i.titleOriginal || "").toLowerCase().includes(q) ||
          String(i.summary || "").toLowerCase().includes(q) ||
          String(i.summaryOriginal || "").toLowerCase().includes(q) ||
          String(i.sourceName || "").toLowerCase().includes(q) ||
          srcHay.includes(q)
        );
      });
    }

    const groupCounts = {};
    for (const i of this.items) {
      for (const g of i.groups || [i.group]) {
        groupCounts[g] = (groupCounts[g] || 0) + 1;
      }
    }

    const now = this.clock();
    const latestPubMs = this.items.reduce((mx, i) => {
      const t = Date.parse(i.publishedAt);
      return Number.isFinite(t) && t > mx ? t : mx;
    }, 0);
    const fresh = classifyFreshness({
      sourceTimeMs: this.lastUpdated || latestPubMs || null,
      receivedAtMs: this.lastUpdated || null,
      kind: "news",
      now,
      hasData: this.items.length > 0
    });

    const annotate = (item) => {
      const ids = [item.id, ...(item.aliasIds || [])];
      const read = ids.some((id) => readSet.has(id));
      let matchedSubscriptions = [];
      if (activeSubs.length > 0) {
        const hay = `${item.title || ""} ${item.titleOriginal || ""} ${item.summary || ""}`.toLowerCase();
        matchedSubscriptions = activeSubs
          .filter((sub) => {
            const grpOk = !sub.groups?.length || sub.groups.some((g) => (item.groups || []).includes(g));
            return grpOk && hay.includes(sub.keyword.toLowerCase());
          })
          .map((sub) => sub.id);
      }
      return {
        ...item,
        read,
        matchedSubscriptions
      };
    };

    const breaking = this.items.filter((i) => i.breaking || i.impact === "high").slice(0, 8).map(annotate);
    return {
      updatedAt: this.lastUpdated ? new Date(this.lastUpdated).toISOString() : null,
      asOf: fresh.asOf,
      receivedAt: fresh.receivedAt,
      status: fresh.status,
      ageMs: fresh.ageMs,
      appliedFilters: { group, query, limit },
      overallTotal: this.items.length,
      total: list.length,
      groupCounts,
      breaking,
      items: list.slice(0, limit).map(annotate)
    };
  }
}
