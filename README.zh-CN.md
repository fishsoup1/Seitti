<p align="center">
  <img src="docs/brand/seitti-brand-hero.png" alt="Seitti" width="720">
</p>

<h1 align="center">Seitti</h1>
<p align="center">基于 Rust 与 Tauri 的开源 Windows 本地采集工作台：可视化网页采集、浏览器自动化与 AI 辅助开发。</p>

<p align="center">
  <img src="https://img.shields.io/badge/status-alpha-D97706?style=flat-square" alt="Alpha">
  <img src="https://img.shields.io/badge/Rust-core-CE422B?style=flat-square&logo=rust" alt="Rust">
  <img src="https://img.shields.io/badge/Tauri-2-24C8DB?style=flat-square&logo=tauri" alt="Tauri 2">
  <img src="https://img.shields.io/badge/platform-Windows%20x64-3979D1?style=flat-square" alt="Windows x64">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-3F51B5?style=flat-square" alt="AGPL-3.0"></a>
</p>

<p align="center">
  <a href="#download">下载安装</a> ·
  <a href="#features">核心功能</a> ·
  <a href="#compare">竞品对比</a> ·
  <a href="#screenshots">界面实拍</a> ·
  <a href="#build">源码构建</a> ·
  <a href="https://github.com/fishsoup1/Seitti/issues">问题反馈</a> ·
  <a href="README.md">English</a>
</p>

---

<a name="download"></a>

## 下载安装

从 [GitHub Releases](https://github.com/fishsoup1/Seitti/releases/latest) 下载 `Seitti-v0.2.12-x64.zip`（Windows 10/11 x64 便携包），解压后运行 `opensilk.exe`，无需安装或管理员权限。压缩包 SHA-256 见对应 Release 说明，应用内更新同样会校验。程序暂未代码签名，首次启动若出现 SmartScreen 提示，确认文件来源后允许运行即可。

<a name="features"></a>

## 核心功能

数据保存在本地工作区与 SQLite 中，仅在调用已配置的模型服务、检查更新等联网功能时访问网络（详见[系统改动](docs/SYSTEM_CHANGES.md)）。项目当前处于 Alpha 阶段，仅支持 Windows x64。

| 模块 | 功能 |
| :--- | :--- |
| **可视化采集** | 页面元素点选、流程编辑、字段配置与样本预览 |
| **模板中心** | 内置 1,994 个站点模板，按参数快速生成采集任务 |
| **代码任务与画布** | 导入 Python 采集项目，将代码逻辑转为可视化流程 |
| **任务与数据中心** | 本地任务调度、运行状态与日志监控、数据对比质检与导出 |
| **AI 辅助** | 自然语言描述需求生成采集草稿，可选接入自有模型 API |
| **扩展体系** | 本地 Skills 与 MCP 服务安装管理 |
| **采集工具箱与资料库** | 本地 JSON 格式化/转换工具与常用采集站点目录 |

<a name="compare"></a>

## 桌面采集软件对比

以上对比对象均为独立桌面采集客户端（不含代码框架与纯 API 服务）。Seitti 的核心差异：**全开源免费、无账号与额度墙、纯本地执行、批量采集不消耗 Token，且同时提供桌面工作台与本机 API/MCP**。

| 维度 | **Seitti** | 八爪鱼 Octoparse | ParseHub | WebHarvy | EasySpider |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **授权与价格** | AGPL-3.0，完全免费 | 闭源；付费 $19–$299/月 | 闭源；付费 $189–$599/月 | 闭源；买断 $99（含 1 年更新） | AGPL-3.0，免费开源 |
| **免费可用性** | 无任务数、行数、定时限制 | 限 10 任务、模板 2,000 行/月等 | 200 页/次、5 个公开项目 | 仅 15 天试用 | 无额度限制 |
| **运行位置** | 本机直跑 | 本机（云端另属付费能力） | **ParseHub 云服务器** | 本机 | 本机 |
| **执行速度** | HTTP 直连并发；动态并发自控 | 免费本地并发 2；付费有 3× 加速 | 云端限速排队：免费约 40 分钟跑 200 页 | 本机内嵌浏览器直跑，无云端限速 | 浏览器自动化逐页执行 |
| **定时与并发** | 内置定时调度，并发自控 | Standard 起本地并发不限 | 定时调度需 $189/月起 | 以本机任务配置与导出为主 | 支持命令行独立运行嵌入 |
| **数据隐私** | 纯本地 SQLite，无账号遥测 | 本地任务本机存，云能力绑账号 | 结果存厂商云端，免费项目公开 | 本机存储，授权需联网激活 | 本地任务文件夹 |
| **AI 成本** | AI 生成流程，批量运行零 Token | AI 助手/Browser Use 按积分额度 | 传统点选规则为主 | 支持本地/云端 LLM 抽取 | 规则流程为主 |
| **模板与代码** | 1,994 模板+点选+Python 导入+画布 | 模板库+规则编辑（受套餐约束） | 点选规则配置，无代码工程导入 | 点选配置，强在文件/数据库导出 | 可视化流程+示例任务导入 |
| **接口集成** | 内置本机 HTTP API（OpenAPI）/CLI/MCP | MCP/API 计入套餐行数与积分 | REST API 与定时需付费档 | 以文件与数据库导出为主 | 命令行调用为主 |
| **桌面平台** | Windows 10/11 x64 | Windows / macOS | Windows / macOS / Linux | 仅 Windows | Windows / macOS / Linux |

> 数据来源（2027-01 核对）：[Octoparse 定价](https://www.octoparse.com/pricing)与[套餐对比](https://helpcenter.octoparse.com/en/articles/6471103-compare-all-octoparse-plans)、[ParseHub 定价](https://www.parsehub.com/pricing)、[WebHarvy 官网](https://www.webharvy.com/index.html)与[购买页](https://www.webharvy.com/buy-fs.html)、[EasySpider GitHub](https://github.com/NaiboWang/EasySpider)。Seitti 当前为 Alpha 阶段，官方仅提供 Windows x64 包。

<a name="screenshots"></a>

## 界面实拍

### AI 采集工作台

![AI 采集工作台](docs/screenshots/ai-workbench.png)

自然语言描述采集需求或粘贴网址 / cURL，支持挂载技能与切换模型。

### 模板中心

![模板中心](docs/screenshots/template-center.png)

按行业与采集方式（Scrapy / Playwright / 自动路由）筛选模板，在详情页填写参数后点击「立即使用」：

![模板详情](docs/screenshots/template-detail.png)

### 任务中心

![任务中心](docs/screenshots/task-center.png)

集成任务概览、定时任务、采集数据、运行监控四个页签，展示任务状态与主机资源占用。

### 扩展中心

![扩展中心 MCP 市场](docs/screenshots/extensions-market.png)

浏览、按分类与来源筛选并安装 MCP 服务与技能。

### 资料速查与采集工具箱

![资料速查](docs/screenshots/resources-directory.png)

内置采集框架、浏览器自动化、HTTP 请求、逆向工程等常用站点目录；工具箱提供纯本地 JSON 格式化与转换：

![JSON 工具箱](docs/screenshots/tools-json.png)

<a name="build"></a>

## 源码构建

环境：Windows 10/11 x64、[Tauri Windows 依赖](https://v2.tauri.app/start/prerequisites/)、Rust、Node.js、Microsoft C++ 生成工具；可选采集运行时需 Python（见[运行时依赖](engines/playwright/python/requirements-runtime.txt)）。

```powershell
git clone https://github.com/fishsoup1/Seitti.git
cd Seitti
npm ci
npm run build
cargo build --release --locked --bin opensilk
.\target\release\opensilk.exe
```

可执行文件沿用内部名称 `opensilk.exe`。

## 文档

- [常见问题](docs/FAQ.md) · [系统改动](docs/SYSTEM_CHANGES.md) · [项目边界](docs/WHAT_SEITTI_WONT_DO.md) · [商标规则](TRADEMARK.md)
- [贡献指南](CONTRIBUTING.md) · [目录说明](docs/PROJECT_LAYOUT.md) · [设计规范](docs/DESIGN_SYSTEM.md) · [依赖许可证](docs/OSS_LICENSES.md)

## 许可证

原创代码采用 [AGPL-3.0-only](LICENSE)，第三方组件遵循各自许可证（见 [NOTICE](NOTICE)）。问题与建议请提交至 [Issues](https://github.com/fishsoup1/Seitti/issues)。
