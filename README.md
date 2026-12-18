# Yxdkp Terminal 1.0.4

双图和四图可以分开选标的。取消「联动标的」即可独立切换，保留「联动缩放」可对齐可见 K 线根数。点击「复位」回到最新行情。

Yxdkp Terminal 是桌面行情终端，提供多资产报价、K 线、盘口和市场快讯。

在右上角的配色菜单选择「黑黄」，或按 `T` 在黑红、黑黄、经典深色和浅色之间轮换。桌面端会记住上次选择，行情涨跌仍用绿色和红色表示。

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

macOS 安装包暂不可用。上面的安装方式使用 npm 提供的 Electron 运行时从源码启动。安装期间需要能访问 npm 和 Electron 下载源，运行后行情与新闻由配置的数据源提供。

## 直接运行

已经有源码和 Node.js 的用户可以在仓库根目录运行 `npm ci`，再运行 `npm run app` 打开桌面窗口。桌面程序启动的服务只监听本机回环地址。

## 第三方组件

图表使用 TradingView 的 [Lightweight Charts™](https://github.com/tradingview/lightweight-charts)。该组件及其第三方声明位于 [`public/vendor/`](public/vendor/)。

## Mac 安装与更新提示词

请在这台 Mac 上安装或更新 Yxdkp Terminal。官方仓库为 https://github.com/ljh18103891111-cmd/yxdkp-terminal 。使用 main 最新提交，要求 package.json 版本至少为 1.0.4。

检查 Git、Node.js 22.19.0 或更新版和 npm。先备份已有工作区、自选与组合，保留本地改动。首次安装按 README 克隆。已有源码先核对远端并 fetch，干净的 main 分支仅快进更新，有冲突时另建目录。核对 HEAD 与远端 main 一致，禁止用缓存旧版或关闭系统安全保护。

按 README 运行 bash scripts/install-mac.sh，确认启动器指向新目录。正常退出旧实例后启动新版，验证行情、图表、自选和组合，告知版本、提交和 Finder 启动位置。无法验证时说明原因。
