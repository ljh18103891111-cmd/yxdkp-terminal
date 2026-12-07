const DICT = {
  "zh-CN": {
    "sidebar.categories": "资产与资讯分类",
    "sidebar.sources": "数据源监控",
    "cat.all": "全部市场",
    "cat.geo": "地缘宏观",
    "cat.metals": "贵金属",
    "cat.energy": "石油能源",
    "cat.crypto": "加密货币",
    "cat.stocks": "美股永续",
    "cat.sectors": "板块ETF/债",
    "cat.apac": "亚太/Pre-IPO",
    "cat.fx": "外汇汇率",
    "nav.overview": "总览",
    "nav.markets": "行情矩阵",
    "nav.news": "新闻流",
    "nav.scan": "周期扫描",
    "nav.signal": "交易信号",
    "nav.risk": "风险/预警",
    "nav.portfolio": "组合管理"
  },
  en: {
    "sidebar.categories": "MARKETS & WIRE",
    "sidebar.sources": "FEED HEALTH",
    "cat.all": "All Markets",
    "cat.geo": "Geopolitics",
    "cat.metals": "Metals",
    "cat.energy": "Energy",
    "cat.crypto": "Crypto Perps",
    "cat.stocks": "US Equities",
    "cat.sectors": "Sectors/Bonds",
    "cat.apac": "APAC/Pre-IPO",
    "cat.fx": "FX Rates",
    "nav.overview": "Overview",
    "nav.markets": "Matrix",
    "nav.news": "News Wire",
    "nav.scan": "Cycle Scan",
    "nav.signal": "Signals",
    "nav.risk": "Risk/Alerts",
    "nav.portfolio": "Portfolio"
  }
};

let currentLang = localStorage.getItem("yxdkp_lang") || "zh-CN";

export function getLang() {
  return currentLang;
}

export function t(key) {
  return DICT[currentLang]?.[key] || DICT["zh-CN"]?.[key] || key;
}

export function applyLanguage(lang) {
  currentLang = DICT[lang] ? lang : "zh-CN";
  localStorage.setItem("yxdkp_lang", currentLang);
  document.documentElement.lang = currentLang;
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    const key = el.getAttribute("data-i18n");
    if (key) el.textContent = t(key);
  });
}
