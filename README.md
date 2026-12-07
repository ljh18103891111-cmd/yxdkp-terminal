# Yxdkp Terminal

Yxdkp Terminal 是桌面行情终端，提供多资产报价、K 线、盘口和市场快讯。

## 在 Mac 上从源码安装

准备 Git 和 Node.js 22.19.0 或更新版本（包含 npm）。在要安装的 Mac 上打开终端，使用一个尚未存在的目录保存源码。

```bash
mkdir -p "$HOME/Applications" &&
git clone https://github.com/ljh18103891111-cmd/yxdkp-terminal.git "$HOME/Applications/Yxdkp-Terminal-Source" &&
cd "$HOME/Applications/Yxdkp-Terminal-Source" &&
bash scripts/install-mac.sh &&
open "$HOME/Applications/Yxdkp Terminal.command"
```

今后在 Finder 的个人「应用程序」目录双击 `Yxdkp Terminal.command` 即可启动。保留 `Yxdkp-Terminal-Source` 目录，启动器会从那里加载程序。已经克隆过的用户可以在确认本地改动后更新源码，再从原目录运行安装脚本。

预打包的 macOS v1.0.2 安装包暂不可用。上面的安装方式使用 npm 提供的 Electron 运行时从源码启动。安装期间需要能访问 npm 和 Electron 下载源，运行后行情与新闻由配置的数据源提供。

## 直接运行

已经有源码和 Node.js 的用户可以在仓库根目录运行 `npm ci`，再运行 `npm run app` 打开桌面窗口。桌面程序启动的服务只监听本机回环地址。

## 第三方组件

图表使用 TradingView 的 [Lightweight Charts™](https://github.com/tradingview/lightweight-charts)。该组件及其第三方声明位于 [`public/vendor/`](public/vendor/)。
