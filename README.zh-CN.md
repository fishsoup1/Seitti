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
  <a href="#compare">方案对比</a> ·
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

## 与常见方案对比

- **零成本无配额**：开源免费，无账号、无任务数/行数限制。
- **数据全留本地**：无遥测，只写本地 `opensilk.sqlite`。
- **执行不烧 Token**：AI 只生成/修复流程，批量与定时任务由 Scrapy / Playwright 确定性执行。
- **本机接口开箱即用**：内置回环 HTTP API（OpenAPI）、CLI、MCP，默认关闭，无需外部数据库。

| 维度 | **Seitti** | 八爪鱼 Octoparse | Firecrawl | Apify | Scrapy | Playwright |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **定位** | 桌面采集工作台 | 商业桌面采集器 | 抓取 API / CLI | 云采集平台（Actors） | 异步爬虫框架 | 浏览器自动化库 |
| **开源许可** | AGPL-3.0 | 闭源商业 | 核心 AGPL-3.0 | 平台闭源 / SDK 开源 | BSD | Apache-2.0 |
| **收费模式** | 完全免费 | 订阅 $19–$299/月 | 按页 credits，$19/月起 | 按算力 CU $0.13–$0.20/GB·h | 免费 | 免费 |
| **免费额度** | 不限任务数与行数 | 10 个任务；模板/AI 2,000 行/月 | 1,000 credits/月 | $5 用量/月（超出即停） | 无限制 | 无限制 |
| **静态速度** | HTTP 直连并发，无云端排队 | 免费本地并发 2；付费 3× 本地加速 | 云端浏览器并发 2–100，限速 10/分起 | 云端并发 5–256，按内存计费 | 纯异步 HTTP，吞吐上限最高 | 开浏览器跑静态页，开销偏大 |
| **动态速度** | 本机 Playwright 并发，实例数自控 | Standard 起本地并发不限 | 动态渲染占用云端并发配额 | 云端浏览器并发与总内存受限 | 原生不支持，需外接驱动 | 真实浏览器渲染，吃本机内存 |
| **AI 成本** | 生成后运行零 Token | AI / Browser Use 按积分额度 | LLM 抽取额外扣 credits | 按 CU 时长或事件计费 | 需自行接入 | 需自行接入 |
| **数据归属** | 本地 SQLite，无账号 | 本机任务本地跑，云能力绑账号 | 云 API 经其服务器处理 | 默认存 Apify 云端数据集 | 本地自管 | 本地自管 |
| **模板生态** | 1,994 模板+点选+Python 导入 | 模板库+流程编辑（限套餐） | 输出 Markdown / JSON | Store 现成 Actor（部分另收费） | 纯代码复用 | 无采集模板 |
| **本地 API/MCP** | 内置免费，仅监听本机 | MCP/API 计入套餐行数 | API/MCP 是核心（云端按量） | 云端 API 成熟 | 需自行封装 | 需自行封装 |

> 竞品参数核对于 2027-01：[Octoparse 定价](https://www.octoparse.com/pricing)与[套餐对比](https://helpcenter.octoparse.com/en/articles/6471103-compare-all-octoparse-plans)、[Firecrawl 定价](https://www.firecrawl.dev/pricing)（并发 2/5/25/50/100，`/scrape` 限速 10/100/500 次每分起）、[Apify 定价](https://apify.com/pricing)（并发 5/32/128/256，CU 为 1 GB 内存跑 1 小时）。实际采集速度取决于目标站限流与本机配置，未列固定倍数基准。Seitti 为 Alpha 阶段，官方仅提供 Windows x64 包。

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
