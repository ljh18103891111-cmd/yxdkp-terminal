/**
 * Yxdkp terminal — Curated instrument registry, macro scenarios,
 * group factor models, linked-asset maps, and pairs ratio definitions.
 *
 * Primary market source: Binance Perpetual Futures (PERPETUAL + TRADIFI_PERPETUAL).
 * Free FX fallback is ONLY used for major FX pairs not listed on Binance Futures.
 */

export const CURATED_INSTRUMENTS = Object.freeze([
  // ── 贵金属 (Metals — Binance TRADIFI_PERPETUAL) ──
  { id: "xauusd", symbol: "XAU", futuresSymbol: "XAUUSDT", label: "黄金", enLabel: "Gold", group: "metals", groups: ["metals", "geo"], tickerTape: true, precision: 2, keywords: ["gold", "xau", "bullion", "黄金"] },
  { id: "xagusd", symbol: "XAG", futuresSymbol: "XAGUSDT", label: "白银", enLabel: "Silver", group: "metals", groups: ["metals"], tickerTape: true, precision: 3, keywords: ["silver", "xag", "白银"] },
  { id: "xptusd", symbol: "XPT", futuresSymbol: "XPTUSDT", label: "铂金", enLabel: "Platinum", group: "metals", groups: ["metals"], precision: 2, keywords: ["platinum", "xpt", "铂金"] },
  { id: "xpdusd", symbol: "XPD", futuresSymbol: "XPDUSDT", label: "钯金", enLabel: "Palladium", group: "metals", groups: ["metals"], precision: 2, keywords: ["palladium", "xpd", "钯金"] },
  { id: "copper", symbol: "COPPER", futuresSymbol: "COPPERUSDT", label: "铜", enLabel: "Copper", group: "metals", groups: ["metals", "commodities"], precision: 4, keywords: ["copper", "铜价", "期铜"] },

  // ── 石油与能源 (Energy — Binance TRADIFI_PERPETUAL) ──
  { id: "cl-f", symbol: "CL", futuresSymbol: "CLUSDT", label: "WTI原油", enLabel: "WTI Crude", group: "energy", groups: ["energy", "geo", "commodities"], tickerTape: true, precision: 2, keywords: ["wti", "crude", "oil", "opec", "原油"] },
  { id: "bz-f", symbol: "BZ", futuresSymbol: "BZUSDT", label: "布伦特原油", enLabel: "Brent Crude", group: "energy", groups: ["energy", "geo", "commodities"], precision: 2, keywords: ["brent", "布伦特", "布油"] },
  { id: "ng-f", symbol: "NATGAS", futuresSymbol: "NATGASUSDT", label: "天然气", enLabel: "Natural Gas", group: "energy", groups: ["energy", "commodities"], precision: 4, keywords: ["natgas", "natural gas", "lng", "天然气"] },
  { id: "xle", symbol: "XLE", futuresSymbol: "XLEUSDT", label: "能源板块ETF", enLabel: "Energy ETF", group: "energy", groups: ["energy", "sectors"], precision: 2, keywords: ["xle", "energy etf"] },
  { id: "urnm", symbol: "URNM", futuresSymbol: "URNMUSDT", label: "铀矿ETF", enLabel: "Uranium ETF", group: "energy", groups: ["energy", "sectors"], precision: 2, keywords: ["uranium", "urnm", "铀矿"] },

  // ── 加密货币 (Crypto — Binance PERPETUAL) ──
  { id: "bitcoin", symbol: "BTC", futuresSymbol: "BTCUSDT", label: "比特币", enLabel: "Bitcoin", group: "crypto", groups: ["crypto"], tickerTape: true, precision: 1, keywords: ["bitcoin", "btc", "比特币"] },
  { id: "ethereum", symbol: "ETH", futuresSymbol: "ETHUSDT", label: "以太坊", enLabel: "Ethereum", group: "crypto", groups: ["crypto"], tickerTape: true, precision: 2, keywords: ["ethereum", "eth", "以太坊"] },
  { id: "solana", symbol: "SOL", futuresSymbol: "SOLUSDT", label: "索拉纳", enLabel: "Solana", group: "crypto", groups: ["crypto"], tickerTape: true, precision: 2, keywords: ["solana", "索拉纳"] },
  { id: "binancecoin", symbol: "BNB", futuresSymbol: "BNBUSDT", label: "BNB", enLabel: "BNB", group: "crypto", groups: ["crypto"], precision: 2, keywords: ["bnb", "binance", "币安"] },
  { id: "ripple", symbol: "XRP", futuresSymbol: "XRPUSDT", label: "XRP", enLabel: "XRP", group: "crypto", groups: ["crypto"], precision: 4, keywords: ["xrp", "ripple", "瑞波"] },
  { id: "dogecoin", symbol: "DOGE", futuresSymbol: "DOGEUSDT", label: "狗狗币", enLabel: "Dogecoin", group: "crypto", groups: ["crypto"], precision: 5, keywords: ["doge", "dogecoin", "狗狗币"] },
  { id: "cardano", symbol: "ADA", futuresSymbol: "ADAUSDT", label: "Cardano", enLabel: "Cardano", group: "crypto", groups: ["crypto"], precision: 4, keywords: ["ada", "cardano"] },
  { id: "avalanche", symbol: "AVAX", futuresSymbol: "AVAXUSDT", label: "Avalanche", enLabel: "Avalanche", group: "crypto", groups: ["crypto"], precision: 3, keywords: ["avax", "avalanche"] },
  { id: "chainlink", symbol: "LINK", futuresSymbol: "LINKUSDT", label: "Chainlink", enLabel: "Chainlink", group: "crypto", groups: ["crypto"], precision: 3, keywords: ["chainlink", "预言机"] },
  { id: "polkadot", symbol: "DOT", futuresSymbol: "DOTUSDT", label: "Polkadot", enLabel: "Polkadot", group: "crypto", groups: ["crypto"], precision: 3, keywords: ["dot", "polkadot"] },
  { id: "uniswap", symbol: "UNI", futuresSymbol: "UNIUSDT", label: "Uniswap", enLabel: "Uniswap", group: "crypto", groups: ["crypto"], precision: 3, keywords: ["uniswap"] },
  { id: "btcdom", symbol: "BTCDOM", futuresSymbol: "BTCDOMUSDT", label: "BTC统治率指数", enLabel: "BTC Dominance", group: "crypto", groups: ["crypto"], precision: 1, keywords: ["btcdom", "btc dominance", "比特币市占率"] },

  // ── 美股指数与核心个股 (US Equities — Binance TRADIFI_PERPETUAL) ──
  { id: "spx", symbol: "SPY", futuresSymbol: "SPYUSDT", label: "标普500 ETF", enLabel: "S&P 500 ETF", group: "stocks", groups: ["stocks", "geo"], tickerTape: true, precision: 2, keywords: ["spy", "spx", "s&p", "标普"] },
  { id: "ndq", symbol: "QQQ", futuresSymbol: "QQQUSDT", label: "纳指100 ETF", enLabel: "Nasdaq 100 ETF", group: "stocks", groups: ["stocks"], tickerTape: true, precision: 2, keywords: ["qqq", "ndx", "nasdaq", "纳斯达克", "纳指"] },
  { id: "iwm", symbol: "IWM", futuresSymbol: "IWMUSDT", label: "罗素2000 ETF", enLabel: "Russell 2000", group: "stocks", groups: ["stocks"], precision: 2, keywords: ["iwm", "russell", "罗素2000"] },
  { id: "nvda", symbol: "NVDA", futuresSymbol: "NVDAUSDT", label: "英伟达", enLabel: "NVIDIA", group: "stocks", groups: ["stocks"], tickerTape: true, precision: 2, keywords: ["nvda", "nvidia", "英伟达"] },
  { id: "aapl", symbol: "AAPL", futuresSymbol: "AAPLUSDT", label: "苹果", enLabel: "Apple", group: "stocks", groups: ["stocks"], precision: 2, keywords: ["aapl", "apple", "苹果"] },
  { id: "msft", symbol: "MSFT", futuresSymbol: "MSFTUSDT", label: "微软", enLabel: "Microsoft", group: "stocks", groups: ["stocks"], precision: 2, keywords: ["msft", "microsoft", "微软"] },
  { id: "googl", symbol: "GOOGL", futuresSymbol: "GOOGLUSDT", label: "谷歌", enLabel: "Alphabet", group: "stocks", groups: ["stocks"], precision: 2, keywords: ["googl", "google", "alphabet", "谷歌"] },
  { id: "amzn", symbol: "AMZN", futuresSymbol: "AMZNUSDT", label: "亚马逊", enLabel: "Amazon", group: "stocks", groups: ["stocks"], precision: 2, keywords: ["amzn", "amazon", "亚马逊"] },
  { id: "meta", symbol: "META", futuresSymbol: "METAUSDT", label: "Meta", enLabel: "Meta", group: "stocks", groups: ["stocks"], precision: 2, keywords: ["meta platforms", "facebook"] },
  { id: "tsla", symbol: "TSLA", futuresSymbol: "TSLAUSDT", label: "特斯拉", enLabel: "Tesla", group: "stocks", groups: ["stocks"], tickerTape: true, precision: 2, keywords: ["tsla", "tesla", "特斯拉"] },
  { id: "avgo", symbol: "AVGO", futuresSymbol: "AVGOUSDT", label: "博通", enLabel: "Broadcom", group: "stocks", groups: ["stocks"], precision: 2, keywords: ["avgo", "broadcom", "博通"] },
  { id: "tsm", symbol: "TSM", futuresSymbol: "TSMUSDT", label: "台积电", enLabel: "TSMC", group: "stocks", groups: ["stocks", "apac"], precision: 2, keywords: ["tsm", "tsmc", "台积电"] },
  { id: "amd", symbol: "AMD", futuresSymbol: "AMDUSDT", label: "AMD", enLabel: "AMD", group: "stocks", groups: ["stocks"], precision: 2, keywords: ["amd"] },
  { id: "mu", symbol: "MU", futuresSymbol: "MUUSDT", label: "美光科技", enLabel: "Micron", group: "stocks", groups: ["stocks"], precision: 2, keywords: ["micron", "美光"] },
  { id: "intc", symbol: "INTC", futuresSymbol: "INTCUSDT", label: "英特尔", enLabel: "Intel", group: "stocks", groups: ["stocks"], precision: 2, keywords: ["intc", "intel", "英特尔"] },
  { id: "pltr", symbol: "PLTR", futuresSymbol: "PLTRUSDT", label: "Palantir", enLabel: "Palantir", group: "stocks", groups: ["stocks"], precision: 2, keywords: ["pltr", "palantir"] },
  { id: "coin", symbol: "COIN", futuresSymbol: "COINUSDT", label: "Coinbase", enLabel: "Coinbase", group: "stocks", groups: ["stocks", "crypto"], precision: 2, keywords: ["coinbase", "coinbase stock"] },
  { id: "mstr", symbol: "MSTR", futuresSymbol: "MSTRUSDT", label: "Strategy(MSTR)", enLabel: "Strategy", group: "stocks", groups: ["stocks", "crypto"], precision: 2, keywords: ["mstr", "microstrategy"] },
  { id: "orcl", symbol: "ORCL", futuresSymbol: "ORCLUSDT", label: "甲骨文", enLabel: "Oracle", group: "stocks", groups: ["stocks"], precision: 2, keywords: ["orcl", "oracle corp", "甲骨文"] },
  { id: "jpm", symbol: "JPM", futuresSymbol: "JPMUSDT", label: "摩根大通", enLabel: "JPMorgan", group: "stocks", groups: ["stocks"], precision: 2, keywords: ["jpm", "jpmorgan", "摩根大通"] },
  { id: "lly", symbol: "LLY", futuresSymbol: "LLYUSDT", label: "礼来", enLabel: "Eli Lilly", group: "stocks", groups: ["stocks"], precision: 2, keywords: ["lly", "eli lilly", "礼来"] },
  { id: "xom", symbol: "XOM", futuresSymbol: "XOMUSDT", label: "埃克森美孚", enLabel: "ExxonMobil", group: "stocks", groups: ["stocks", "energy"], precision: 2, keywords: ["xom", "exxon", "埃克森美孚"] },

  // ── 板块 ETF & 利率/波动率 (Sectors & Macro — Binance TRADIFI_PERPETUAL) ──
  { id: "smh", symbol: "SMH", futuresSymbol: "SMHUSDT", label: "半导体ETF", enLabel: "Semis ETF", group: "sectors", groups: ["sectors"], precision: 2, keywords: ["smh", "semiconductor", "半导体"] },
  { id: "soxx", symbol: "SOXX", futuresSymbol: "SOXXUSDT", label: "费城半导体ETF", enLabel: "PHLX Semis", group: "sectors", groups: ["sectors"], precision: 2, keywords: ["soxx", "半导体"] },
  { id: "igv", symbol: "IGV", futuresSymbol: "IGVUSDT", label: "软件ETF", enLabel: "Software ETF", group: "sectors", groups: ["sectors"], precision: 2, keywords: ["igv", "software", "软件"] },
  { id: "xbi", symbol: "XBI", futuresSymbol: "XBIUSDT", label: "生物科技ETF", enLabel: "Biotech ETF", group: "sectors", groups: ["sectors"], precision: 2, keywords: ["xbi", "biotech", "生物科技"] },
  { id: "gdx", symbol: "GDX", futuresSymbol: "GDXUSDT", label: "黄金矿业ETF", enLabel: "Gold Miners", group: "sectors", groups: ["sectors", "metals"], precision: 2, keywords: ["gdx", "gold miners", "金矿"] },
  { id: "ibit", symbol: "IBIT", futuresSymbol: "IBITUSDT", label: "贝莱德BTC ETF", enLabel: "iShares BTC", group: "sectors", groups: ["sectors", "crypto"], precision: 2, keywords: ["ibit", "bitcoin etf", "btc etf", "比特币etf"] },
  { id: "uvxy", symbol: "UVXY", futuresSymbol: "UVXYUSDT", label: "恐慌波动率ETF", enLabel: "VIX 1.5x ETF", group: "sectors", groups: ["sectors", "geo"], tickerTape: true, precision: 2, keywords: ["uvxy", "vix", "恐慌", "波动率"] },
  { id: "tmf", symbol: "TMF", futuresSymbol: "TMFUSDT", label: "20年美债3x多", enLabel: "20Y Treasury 3x", group: "sectors", groups: ["sectors", "geo"], precision: 2, keywords: ["tmf", "treasury", "美债", "利率"] },
  { id: "tbt", symbol: "TBT", futuresSymbol: "TBTUSDT", label: "20年美债2x空", enLabel: "20Y Treasury -2x", group: "sectors", groups: ["sectors"], precision: 2, keywords: ["tbt", "yield", "美债空头"] },

  // ── 亚太 & Pre-IPO (APAC / Pre-IPO — Binance TRADIFI_PERPETUAL) ──
  { id: "tencent", symbol: "TENCENT", futuresSymbol: "TENCENTUSDT", label: "腾讯控股", enLabel: "Tencent", group: "apac", groups: ["apac", "stocks"], precision: 2, keywords: ["tencent", "0700", "腾讯"] },
  { id: "xiaomi", symbol: "XIAOMI", futuresSymbol: "XIAOMIUSDT", label: "小米集团", enLabel: "Xiaomi", group: "apac", groups: ["apac", "stocks"], precision: 2, keywords: ["xiaomi", "1810", "小米"] },
  { id: "baba", symbol: "BABA", futuresSymbol: "BABAUSDT", label: "阿里巴巴", enLabel: "Alibaba", group: "apac", groups: ["apac", "stocks"], precision: 2, keywords: ["baba", "alibaba", "阿里"] },
  { id: "byd", symbol: "BYD", futuresSymbol: "BYDUSDT", label: "比亚迪", enLabel: "BYD", group: "apac", groups: ["apac"], precision: 2, keywords: ["byd", "比亚迪"] },
  { id: "meituan", symbol: "MEITUAN", futuresSymbol: "MEITUANUSDT", label: "美团", enLabel: "Meituan", group: "apac", groups: ["apac"], precision: 2, keywords: ["meituan", "美团"] },
  { id: "popmart", symbol: "POPMART", futuresSymbol: "POPMARTUSDT", label: "泡泡玛特", enLabel: "Pop Mart", group: "apac", groups: ["apac"], precision: 2, keywords: ["popmart", "泡泡玛特"] },
  { id: "samsung", symbol: "SAMSUNG", futuresSymbol: "SAMSUNGUSDT", label: "三星电子", enLabel: "Samsung", group: "apac", groups: ["apac"], precision: 2, keywords: ["samsung", "三星"] },
  { id: "skhynix", symbol: "SKHYNIX", futuresSymbol: "SKHYNIXUSDT", label: "SK海力士", enLabel: "SK Hynix", group: "apac", groups: ["apac"], precision: 2, keywords: ["skhynix", "海力士"] },
  { id: "unitree", symbol: "UNITREE", futuresSymbol: "UNITREEUSDT", label: "宇树科技", enLabel: "Unitree", group: "apac", groups: ["apac"], precision: 2, keywords: ["unitree", "宇树"] },
  { id: "openai", symbol: "OPENAI", futuresSymbol: "OPENAIUSDT", label: "OpenAI (Pre-IPO)", enLabel: "OpenAI Pre-IPO", group: "apac", groups: ["apac", "stocks"], tickerTape: true, precision: 2, keywords: ["openai", "chatgpt", "gpt"] },
  { id: "spcx", symbol: "SPCX", futuresSymbol: "SPCXUSDT", label: "SpaceX (Pre-IPO)", enLabel: "SpaceX Pre-IPO", group: "apac", groups: ["apac", "stocks"], precision: 2, keywords: ["spcx", "spacex"] },
  { id: "moonshot", symbol: "MOONSHOT", futuresSymbol: "MOONSHOTUSDT", label: "月之暗面 (Pre-IPO)", enLabel: "Moonshot Pre-IPO", group: "apac", groups: ["apac"], precision: 2, keywords: ["moonshot", "kimi", "月之暗面"] },

  // ── 外汇 (FX — Binance Perp first, free FX API fallback for pairs Binance lacks) ──
  { id: "usdbrl", symbol: "USDBRL", futuresSymbol: "USDBRLUSDT", label: "美元/雷亚尔(币安)", enLabel: "USD/BRL Perp", group: "fx", groups: ["fx"], precision: 4, keywords: ["usdbrl", "brl"] },
  { id: "dxy", symbol: "DXY", fxCode: "DXY", label: "美元指数(合成)", enLabel: "US Dollar Index", group: "fx", groups: ["fx", "geo"], tickerTape: true, precision: 2, keywords: ["dxy", "美元指数"] },
  { id: "eurusd", symbol: "EURUSD", fxCode: "EURUSD", label: "欧元/美元", enLabel: "EUR/USD", group: "fx", groups: ["fx"], precision: 4, keywords: ["eurusd", "euro", "欧元"] },
  { id: "usdjpy", symbol: "USDJPY", fxCode: "USDJPY", label: "美元/日元", enLabel: "USD/JPY", group: "fx", groups: ["fx"], precision: 2, keywords: ["usdjpy", "yen", "日元"] },
  { id: "gbpusd", symbol: "GBPUSD", fxCode: "GBPUSD", label: "英镑/美元", enLabel: "GBP/USD", group: "fx", groups: ["fx"], precision: 4, keywords: ["gbpusd", "pound", "英镑"] },
  { id: "usdchf", symbol: "USDCHF", fxCode: "USDCHF", label: "美元/瑞郎", enLabel: "USD/CHF", group: "fx", groups: ["fx"], precision: 4, keywords: ["usdchf", "franc", "瑞郎"] },
  { id: "usdcny", symbol: "USDCNY", fxCode: "USDCNY", label: "美元/人民币", enLabel: "USD/CNY", group: "fx", groups: ["fx"], precision: 4, keywords: ["usdcny", "cny", "rmb", "人民币"] }
]);

export const MACRO_SCENARIOS = Object.freeze({
  baseline: {
    id: "baseline",
    name: "基准：高利率尾声与结构分化",
    summary: "通胀回落但仍有粘性，利率处于高位平台期，资金向高盈利质量资产与实物对冲集中。",
    factorScores: { global_growth: 0.4, inflation_pressure: 0.5, policy_rate_path: 0.4, liquidity: 0.3, usd_strength: 0.3, geopolitics: 0.7, energy_shock: 0.3, china_policy_impulse: 0.5, industrial_policy: 1.0, risk_appetite: 0.5 }
  },
  easing_cycle: {
    id: "easing_cycle",
    name: "降息扩张：流动性释放",
    summary: "央行进入降息通道，实际利率下行，风险偏好抬升，成长科技、加密与黄金同步受益。",
    factorScores: { global_growth: 0.9, inflation_pressure: -0.2, policy_rate_path: 1.8, liquidity: 1.8, usd_strength: -1.2, geopolitics: 0.2, energy_shock: -0.2, china_policy_impulse: 1.0, industrial_policy: 0.8, risk_appetite: 1.6 }
  },
  stagflation_shock: {
    id: "stagflation_shock",
    name: "滞胀冲击：能源与地缘升级",
    summary: "能源、航运或供应链冲击推高通胀，增长下修，资源、贵金属与避险资产占优。",
    factorScores: { global_growth: -1.0, inflation_pressure: 1.8, policy_rate_path: -0.8, liquidity: -0.8, usd_strength: 0.8, geopolitics: 1.8, energy_shock: 1.8, china_policy_impulse: 0.3, industrial_policy: 0.8, risk_appetite: -1.2 }
  },
  deleveraging_recession: {
    id: "deleveraging_recession",
    name: "衰退去杠杆：信用收缩",
    summary: "高利率滞后效应显现，企业盈利和信用周期走弱，长久期美债与防御性资产领先。",
    factorScores: { global_growth: -1.8, inflation_pressure: -0.8, policy_rate_path: 1.5, liquidity: -0.5, usd_strength: 1.0, geopolitics: 0.4, energy_shock: -0.8, china_policy_impulse: 0.8, industrial_policy: 0.4, risk_appetite: -1.8 }
  },
  multipolar_capex: {
    id: "multipolar_capex",
    name: "多极化重构：安全、AI与再工业化",
    summary: "地缘竞争、AI 算力资本开支、电网、国防和供应链重构成为长周期主线。",
    factorScores: { global_growth: 0.6, inflation_pressure: 0.8, policy_rate_path: 0.0, liquidity: 0.4, usd_strength: 0.2, geopolitics: 1.2, energy_shock: 0.7, china_policy_impulse: 0.8, industrial_policy: 2.0, risk_appetite: 0.8 }
  }
});

export const GROUP_MODELS = Object.freeze({
  metals: { thesis: "贵金属核心变量是实际利率、美元、央行购金和地缘避险需求。", sensitivity: { inflation_pressure: 0.8, policy_rate_path: 1.0, liquidity: 0.8, usd_strength: -1.0, geopolitics: 1.2, risk_appetite: -0.4 }, signals: ["美国实际利率", "美元指数", "央行购金", "地缘冲突", "金银比"] },
  energy: { thesis: "能源连接增长预期、OPEC+ 供给纪律、地缘风险和资本开支。", sensitivity: { global_growth: 0.8, inflation_pressure: 0.4, usd_strength: -0.3, geopolitics: 1.0, energy_shock: 1.5, china_policy_impulse: 0.6 }, signals: ["OECD库存", "OPEC+产量", "航运通道", "中国需求", "裂解价差"] },
  stocks: { thesis: "美股由盈利周期、实际利率与 AI 资本开支驱动。", sensitivity: { global_growth: 1.0, inflation_pressure: -0.5, policy_rate_path: 0.9, liquidity: 1.0, geopolitics: -0.5, energy_shock: -0.4, risk_appetite: 1.2, industrial_policy: 0.8 }, signals: ["盈利修正", "信用利差", "实际利率", "市场宽度", "AI CapEx"] },
  sectors: { thesis: "行业与风格轮动反映利率曲线、盈利动量与产业政策。", sensitivity: { global_growth: 0.8, policy_rate_path: 0.8, liquidity: 1.0, industrial_policy: 0.9, risk_appetite: 1.1 }, signals: ["相对强弱", "利率曲线", "资金流向", "估值分位"] },
  apac: { thesis: "亚太科技与 Pre-IPO 合约融合政策冲量、供应链地位与前沿估值溢价。", sensitivity: { global_growth: 0.7, liquidity: 0.9, china_policy_impulse: 1.4, industrial_policy: 1.2, risk_appetite: 1.1, usd_strength: -0.6 }, signals: ["中国政策冲量", "半导体周期", "港股流动性", "AI 商业化"] },
  fx: { thesis: "外汇由央行利差、增长差、美元流动性和避险需求共同决定。", sensitivity: { global_growth: -0.2, policy_rate_path: -0.4, liquidity: -0.6, usd_strength: 1.2, geopolitics: 0.4, risk_appetite: -0.5 }, signals: ["美欧/美日利差", "实际收益率", "贸易条件", "避险流向"] },
  crypto: { thesis: "加密永续高度敏感于全球流动性、ETF 资金流、资金费率与风险偏好。", sensitivity: { global_growth: 0.4, policy_rate_path: 1.2, liquidity: 1.6, usd_strength: -0.8, risk_appetite: 1.8, industrial_policy: 0.4 }, signals: ["ETF净流入", "永续资金费率", "稳定币供给", "BTC统治率"] }
});

export const LINKED_ASSETS = Object.freeze({
  bitcoin: ["ethereum", "solana", "mstr", "coin", "ibit", "ndq"],
  ethereum: ["bitcoin", "solana", "binancecoin", "link", "uni"],
  solana: ["bitcoin", "ethereum", "avalanche", "dogecoin"],
  xauusd: ["xagusd", "gdx", "dxy", "tmf", "bitcoin", "cl-f"],
  xagusd: ["xauusd", "copper", "gdx", "dxy"],
  "cl-f": ["bz-f", "ng-f", "xle", "xom", "xauusd"],
  "bz-f": ["cl-f", "xle", "xom", "xauusd"],
  "ng-f": ["cl-f", "xle", "urnm"],
  spx: ["ndq", "iwm", "uvxy", "tmf", "dxy", "nvda"],
  ndq: ["spx", "nvda", "aapl", "msft", "smh", "qqq", "bitcoin"],
  nvda: ["smh", "soxx", "amd", "avgo", "tsm", "mu", "ndq"],
  tsla: ["ndq", "byd", "nvda", "spcx"],
  tencent: ["xiaomi", "baba", "meituan", "ndq"],
  openai: ["nvda", "msft", "spcx", "moonshot", "ndq"],
  spcx: ["tsla", "openai", "ndq", "nvda"],
  dxy: ["eurusd", "usdjpy", "usdcny", "xauusd", "tmf"]
});

export const PAIR_PRESETS = Object.freeze([
  { id: "gold-silver", label: "金银比 (XAU / XAG)", left: "xauusd", right: "xagusd", note: "避险与工业金属分化；高位常对应避险或通缩预期" },
  { id: "btc-gold", label: "比特币 / 黄金 (BTC / XAU)", left: "bitcoin", right: "xauusd", note: "数字黄金相对实物黄金的流动性溢价" },
  { id: "eth-btc", label: "以太坊 / 比特币 (ETH / BTC)", left: "ethereum", right: "bitcoin", note: "加密内部风险偏好与山寨轮动风向标" },
  { id: "gold-oil", label: "金油比 (XAU / WTI)", left: "xauusd", right: "cl-f", note: "高位代表衰退/避险，低位代表通胀/能源紧缺" },
  { id: "qqq-spy", label: "纳指 / 标普 (QQQ / SPY)", left: "ndq", right: "spx", note: "美股成长科技相对大盘的风格强弱" },
  { id: "copper-gold", label: "铜金比 ×1000 (COPPER / XAU)", left: "copper", right: "xauusd", scale: 1000, note: "经典全球制造业与经济扩张晴雨表" },
  { id: "smh-spy", label: "半导体 / 标普 (SMH / SPY)", left: "smh", right: "spx", note: "AI 硬件与算力周期相对大盘超额收益" }
]);

export const GROUP_META = Object.freeze({
  all: { label: "全部", en: "ALL", key: "F1" },
  geo: { label: "地缘宏观", en: "GEO", key: "F2" },
  metals: { label: "贵金属", en: "METALS", key: "F3" },
  energy: { label: "石油能源", en: "ENERGY", key: "F4" },
  crypto: { label: "加密货币", en: "CRYPTO", key: "F5" },
  stocks: { label: "美股", en: "US EQ", key: "F6" },
  sectors: { label: "板块ETF", en: "SECTORS", key: "F7" },
  apac: { label: "亚太/Pre-IPO", en: "APAC/IPO", key: "F8" },
  fx: { label: "外汇", en: "FX", key: "" }
});
