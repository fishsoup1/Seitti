<p align="center">
  <img src="docs/brand/seitti-brand-hero.png" alt="Seitti 品牌定稿展示" width="720">
</p>

<h1 align="center">Seitti</h1>
<p align="center"><strong>从网页到清晰可查的采集工作流。</strong></p>
<p align="center">基于 Rust 与 Tauri 构建的本地优先、源码可用的工作台，集可视化网页采集、浏览器自动化与 AI 辅助开发于一体。</p>

<p align="center">
  <strong>AI 与开发工具</strong>: <a href="https://github.com/topics/codex">codex</a> · <a href="https://github.com/topics/antigravity">antigravity</a> · <a href="https://github.com/topics/deepseek">deepseek</a> · <a href="https://github.com/topics/ai-agents">ai-agents</a> · <a href="https://github.com/topics/ai-coding">ai-coding</a> · <a href="https://github.com/topics/developer-tools">developer-tools</a><br>
  <strong>采集与自动化</strong>: <a href="https://github.com/topics/web-scraping">web-scraping</a> · <a href="https://github.com/topics/browser-automation">browser-automation</a> · <a href="https://github.com/topics/data-extraction">data-extraction</a> · <a href="https://github.com/topics/scrapy">scrapy</a> · <a href="https://github.com/topics/playwright">playwright</a> · <a href="https://github.com/topics/workflow-automation">workflow-automation</a><br>
  <strong>技术栈与平台</strong>: <a href="https://github.com/topics/rust">rust</a> · <a href="https://github.com/topics/tauri">tauri</a> · <a href="https://github.com/topics/python">python</a> · <a href="https://github.com/topics/desktop-app">desktop-app</a> · <a href="https://github.com/topics/windows">windows</a>
</p>

<p align="center">
  <a href="#project-status"><img src="https://img.shields.io/badge/status-alpha-D97706?style=flat-square" alt="Alpha"></a>
  <img src="https://img.shields.io/badge/Rust-core-CE422B?style=flat-square&logo=rust" alt="Rust">
  <img src="https://img.shields.io/badge/Tauri-2-24C8DB?style=flat-square&logo=tauri" alt="Tauri 2">
  <img src="https://img.shields.io/badge/platform-Windows%20x64-3979D1?style=flat-square" alt="Windows x64">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MITNC--1.0-B45309?style=flat-square" alt="MITNC-1.0"></a>
</p>

<p align="center">
  <a href="#features">核心功能</a> ·
  <a href="#architecture">技术架构</a> ·
  <a href="#getting-started">快速开始</a> ·
  <a href="#roadmap">开发路线</a> ·
  <a href="https://github.com/fishsoup1/Seitti/issues">问题反馈</a> ·
  <a href="README.md">English</a>
</p>

---

## 为什么做 Seitti？

网页采集不仅仅是把网页里的数据提取成表格，还涉及流程设计、运行监控、故障定位与结果校验。

Seitti 希望将这些环节集中在一个桌面工作台中。无论是可视化采集还是已有爬虫代码，都能围绕任务构建、运行、观察和分析，减少在不同工具之间反复切换。

<a name="features"></a>

## 核心功能

| 工作区 | 设计目标 |
| :--- | :--- |
| **可视化采集** | 页面检查、元素点选、流程编辑、字段配置与样本预览。 |
| **代码任务** | 按声明式任务格式导入 Python 采集及自动化项目，统一纳入任务中心。 |
| **无限画布** | 将代码逻辑与调用关系转化为可视化流程，辅助理解和排查。 |
| **任务中心与监控** | 本地任务管理、定时调度、运行状态、日志与运行证据。 |
| **数据中心** | 采集结果查看、批次比较、数据质量检查与导出。 |
| **AI 辅助** | 模型连接、采集草稿与本地项目知识，协助任务开发和审查。 |
| **扩展体系** | 本地 Skills 与 MCP 声明管理基础，明确审核与授权边界。 |

上述工作区已在 Alpha 源码中体现。部分高级功能与外部集成仍待开发、验收，详见[当前状态](#project-status)。

## 功能对比

Seitti 的关注点是本地开发与可审查的流程，其他产品定位各异。

| 维度 | Seitti（[公开 Alpha](#project-status)） | Octoparse | Locoy（V9）/ 火车采集器（V9） | Thunderbit | Bright Data Scraper API（亮数据） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 运行形态 | 本地 Windows 桌面 | 本地或云端 | 客户端本地运行（V9 手册） | 浏览器或云端模式 | 托管 API |
| 任务配置 | 点选字段，按清单导入 Python | 点击设计，含工作流模板 | 网址/内容规则与发布模块 | 配置字段与子页抽取 | 按预制采集器 schema 输入网址/搜索词 |
| AI 辅助 | AI 起草任务 | 10.2 AI Field Fixer：对话编辑字段 | 未核实（任务配置） | AI 推荐字段、自定义提示 | 未核实（该 API） |
| 运行查看 | 运行状态与日志 | 本地运行实时查看结果 | 任务树与运行管理 | 应用内运行历史 | 异步快照进度 |
| 流程与代码查看 | 流程编辑器、静态代码画布 | 工作流与动作图 | 分项编辑网址/内容/发布规则 | 未核实（流程/代码图） | 未核实（流程/代码图） |
| 数据交付 | 本地结果、批次对比、导出 | CSV/Excel/数据库 | 文件/入库/Web 发布 | Google Sheets | CSV/NDJSON/webhook |

Seitti 处于公开 Alpha，源码可查；导入项目不代表任意 Python 项目可运行，完整 Windows 端到端验收仍待完成。

本表按已查阅官方文档所描述的工作模式整理，并非功能穷举；部分能力随版本或方案不同（火车采集器以 V9 手册为范围；Bright Data 仅针对 Scraper API，不代表整个产品体系）。规则分项编辑与代码画布不是一回事。“未核实”不代表不支持。Octoparse 的 AI Field Fixer 10.2 用于通过对话批量编辑字段、值和 XPath，并非任务生成功能。核对日期：2026-12-27。

资料来源：Seitti — [项目目录说明](docs/PROJECT_LAYOUT.md)；Octoparse — [提取数据](https://helpcenter.octoparse.com/en/articles/6470972-extract-data)、[获取数据](https://helpcenter.octoparse.com/en/articles/6470925-lesson-5-get-your-data)、[AI Field Fixer 10.2](https://helpcenter.octoparse.com/en/articles/16780157-ai-field-fixer-edit-fields-with-natural-language-octoparse-10-2)、[任务说明](https://helpcenter.octoparse.com/en/articles/6470961-what-is-a-task-in-octoparse)；火车采集器 — [V9 手册](https://www.locoy.com/index/guide)；Thunderbit — [网页导入 Sheets 教程](https://thunderbit.com/blog/import-data-from-web-to-sheets)、[基础运行历史](https://thunderbit.com/blog/thunderbit-vs-nimble)；Bright Data — [Scraper API 常见问题](https://docs.brightdata.com/products/scrapers/scrapers-library/faqs)、[异步请求](https://docs.brightdata.com/api-reference/rest-api/scraper/asynchronous-requests)。

## 速度与性能

截至 2026-12-27，未找到五款工具在统一负载、输出、硬件与环境下可复现的吞吐、耗时、RAM/CPU 数据；Seitti Alpha 尚无同口径端到端基准。以下为配置、容量、厂商说明，不是实测排行。

| 工具 | 已记录的加速与并发机制/参数 | 适用边界 |
| :--- | :--- | :--- |
| **Seitti**（[公开 Alpha](#project-status)） | 每个静态 Scrapy 任务默认 2 个并发请求，可设 1–16（[static driver](src/scrapy_live_driver.py)）；按 RAM/CPU 与剩余内存给出任务并发建议，仅提醒（[memory guard](src/memory_guard.rs)、[runner advice](src/live_runner.rs)）。 | 配置值不是吞吐或任务上限；公开的 101 端点 mock（[local mock](engines/scrapy/python/opensilk_phase2_worker/mock_site.py)）是隔离功能测试，不是整机基准。 |
| **Octoparse（八爪鱼）** | Boost Mode 仅可拆分的 URL/Text/Fixed List 循环可并行（[Boost mode](https://helpcenter.octoparse.com/en/articles/6470935-standard-mode-vs-boost-mode)）；套餐云节点：Standard 3 或 6、Professional 20（2026-12-27 核对；[plan table](https://helpcenter.octoparse.com/en/articles/6471103-compare-all-octoparse-plans)）。 | 节点数不是吞吐，一个任务可占多个节点；8.5 指南称本地 Boost 相对 Standard 约 3 倍，属厂商历史估计、非基准，无同负载/硬件证据（[8.5 本地运行指南](https://helpcenter.octoparse.com/en/articles/6470987-run-task-locally-with-octoparse-8-5)）。 |
| **Locoy / 火车采集器（V9 文档）** | 内容采集/发布线程数与毫秒间隔可调（[V9 tuning guide](https://www.locoy.com/news_detail/id/382)）；2016 V9 官方文说明这些设置对网址采集不生效。 | 4GB+ RAM、i3+ 为 V9 2016 年建议的最低配置，非实测内存占用、勿推广到 V10；实际速度受硬件、带宽、规则复杂度影响。 |
| **Thunderbit** | 官方称云端最多同时处理 50 页；Chrome 浏览器模式需保持运行（[browser/cloud modes](https://thunderbit.com/blog/blog-scraping-tasks)）。 | 50 页不是 50 页/秒，也不是本地并发；未找到同口径耗时、RAM、CPU 资料。 |
| **Bright Data Scraper API（亮数据）** | 同步请求等待 ≤60 秒，超时返回 HTTP 202 与 snapshot ID 并转异步继续（[sync timeout](https://docs.brightdata.com/api-reference/scrapers/synchronous-requests)）；官方建议同步每次 1 个输入，大批量用异步（[Scraper API FAQ](https://docs.brightdata.com/products/scrapers/scrapers-library/faqs)）。 | 60 秒不是采集耗时保证；服务端托管，实际速度随站点与负载变化，未找到可比 CPU/RAM 数据；异步提交回执（ACK）不等于完成。 |

**拟定基准（尚未实测）**

- **工作负载**：固定、离线、可控的合成测试站；静态 HTML 与固定 100 ms 延迟后才出现内容的 JS 分别作为两个独立工作负载。各 100 页 × 20 条唯一记录 = 2,000 行，每行 6 个字段（`id`、`title`、`price`、`category`、`url`、`updated_at`），预计输出可按 ID 逐字段校验。
- **条件**：固定同一台设备/OS；记录各工具版本、引擎、配置（不要求使用同一引擎）；HTTP 与浏览器路径分组；并发 1/2/4 仅在支持时使用并记录实际配置；相同请求节奏、冷/热缓存分别测量，并输出统一格式。
- **运行与指标**：每个条件重复 3 次，取端到端完成耗时、正确行/s、成功页/s 等每轮指标的中位数；记录完成率、字段准确率、可测时逐页 p50/p95 耗时、进程树峰值 RAM/峰值 CPU 占用；从任务启动到完整结果写入（含重试）；少采、漏字段、重复不算快。
- **范围**：仅本地支持的工具可跑 127.0.0.1 测试；纯云/预制 API 不支持此测试站则标 N/A。未来在明确授权、等价的受控网络样本上测试云端时另行报告，不与本地排序。尚未实测。

<a name="architecture"></a>

## 技术架构

```mermaid
flowchart LR
    A["Visual editor"] --> D["Task center"]
    B["Imported code"] --> D
    C["AI-assisted draft"] --> D
    D --> E["Rust host / scheduler"]
    E --> F["Browser / HTTP runtime"]
    F --> G["Local results / SQLite"]
    F --> H["Monitoring / logs"]
    G --> I["Review / export"]
```

Rust/Tauri 桌面端承担任务调度与本地存储协调，React/TypeScript 构建交互工作台，Python 运行时负责浏览器及 HTTP 采集路径。

| 层级 | 技术栈 |
| :--- | :--- |
| 桌面与任务调度 | Rust、Tauri 2、WebView2 |
| 前端工作台 | React、TypeScript |
| 采集运行时 | Python、Playwright、Scrapy |
| 本地持久化 | SQLite |

<a name="getting-started"></a>

## 快速开始

**当前目标平台：** Windows 10/11 x64。请安装 [Tauri 的 Windows 开发环境](https://v2.tauri.app/start/prerequisites/)、Rust、Node.js/npm 及 Microsoft C++ 构建工具。可选采集运行时需要 Python。

```powershell
git clone https://github.com/fishsoup1/Seitti.git
cd Seitti
npm ci
npm run build
npm run license:check
cargo build --release --locked --bin opensilk
.\target\release\opensilk.exe
```

出于兼容性考虑，内部可执行文件仍命名为 `opensilk.exe`。当前是源码预览，不是安装包。可选运行时依赖独立管理，详见[运行时依赖](engines/playwright/python/requirements-runtime.txt)。

<a name="project-status"></a>

## 当前状态

Seitti 正处于公开 **Alpha** 阶段。首次清洁源码已通过 TypeScript、样式、许可证检查、前端构建、8 项定向前端测试及离线 Rust Release 编译检查。完整 Windows 桌面端验收与安装包发布仍未完成。

公开仓库不包含私有开发历史、采集数据、本地配置、日志、构建产物、未确认授权的第三方 Logo 与网站图标，以及未获授权的外部技能包与角色提示词。模板样本预览数据暂不公开。不内置 OAuth 客户端凭据；可选 Antigravity OAuth 刷新需要用户自行配置已获授权的 `SEITTI_AGY_OAUTH_CLIENT_ID` 和 `SEITTI_AGY_OAUTH_CLIENT_SECRET`，否则请在官方客户端更新过期会话。不要将凭据提交到仓库。

<a name="roadmap"></a>

## 开发路线

- [ ] 完善可视化采集链路与 Windows 桌面端回归验收。
- [ ] 扩展代码任务兼容范围，验证长时间采集的恢复能力。
- [ ] 持续改进无限画布、数据质量诊断与任务监控。
- [ ] 拓展本地 Skills/MCP 生态并验证外部集成。
- [ ] 安装包验收完成后，发布可复现的 Windows 版本。

上述为迭代方向，不代表全部已经交付。混合清洗 V2 字段模板导入是当前已知问题。

## 贡献者

| 贡献者 | 职责 / 模型 |
| :--- | :--- |
| [fishsoup1](https://github.com/fishsoup1) | 项目发起人、维护者与产品方向 |
| **OpenAI（ChatGPT）** | GPT-6.2 Astra, GPT-6.3 Astra |
| **Google Gemini** | Gemini 4 Neon, Gemini 4 Carbon |
| **DeepSeek** | DeepSeek V4.1 Flash 1017, DeepSeek V4.1 Flash 1214 |
| **月之暗面（Kimi）** | Kimi K3.2 Flash |

AI 协作贡献记录在 [ACKNOWLEDGEMENTS.md](ACKNOWLEDGEMENTS.md)，模型名称按项目维护者记录列出，仅表示使用 AI 工具辅助研发，不代表所列 AI 模型提供方官方参与、所有权、关联或背书。

## 参与共建

欢迎提交功能建议、可复现的 Bug、文档改进与 Pull Request。 请参考[贡献指南](CONTRIBUTING.md)和[项目目录说明](docs/PROJECT_LAYOUT.md)。

- 通过 [Issues](https://github.com/fishsoup1/Seitti/issues) 反馈问题或提出建议。
- 提供系统版本、构建版本与最小复现步骤。
- 使用公开或明确授权的测试数据，隐藏凭据、私有链接和个人信息。
- 引入新依赖前，请了解[设计系统](docs/DESIGN_SYSTEM.md)与[依赖许可证清单](docs/OSS_LICENSES.md)。

## 许可证与致谢

自本次许可证变更起，Seitti 中维护者有权重新授权的原创材料采用 [MIT + NO CLAUDE 1.0（MITNC-1.0）](LICENSE)。该协议是源码可用（source-available）许可证，不是 OSI 认可的开源许可证。此前发布版本仍适用[当时的授权](https://github.com/fishsoup1/Seitti/blob/bd9054e1c1c2746b2c4240260ed18be9abf56bfd/LICENSE)，不撤回任何已授予的权利。第三方材料保留各自许可证和声明，详见 [NOTICE](NOTICE) 和[第三方许可证清单](docs/OSS_LICENSES.md)。

感谢所有参与项目开发与反馈的伙伴，亦感谢 [OpenAI（ChatGPT）、Google Gemini、DeepSeek 和 Kimi 的研发协作](ACKNOWLEDGEMENTS.md)。

<p align="center"><sub>为希望理解工作流每一步的开发者和数据从业者而构建。</sub></p>
