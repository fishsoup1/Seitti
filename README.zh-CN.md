<p align="center">
  <img src="docs/brand/seitti-brand-hero.png" alt="Seitti 品牌定稿展示" width="720">
</p>

<h1 align="center">Seitti</h1>
<p align="center"><strong>从网页到清晰可查的采集工作流。</strong></p>
<p align="center">基于 Rust 与 Tauri 构建的本地优先、开源工作台，集可视化网页采集、浏览器自动化与 AI 辅助开发于一体。</p>

<p align="center">
  <strong>AI 与开发工具</strong>: <a href="https://github.com/topics/codex">codex</a> · <a href="https://github.com/topics/antigravity">antigravity</a> · <a href="https://github.com/topics/deepseek">deepseek</a> · <a href="https://github.com/topics/ai-agents">ai-agents</a> · <a href="https://github.com/topics/ai-coding">ai-coding</a> · <a href="https://github.com/topics/developer-tools">developer-tools</a><br>
  <strong>采集与自动化</strong>: <a href="https://github.com/topics/web-scraping">web-scraping</a> · <a href="https://github.com/topics/browser-automation">browser-automation</a> · <a href="https://github.com/topics/data-extraction">data-extraction</a> · <a href="https://github.com/topics/scrapy">scrapy</a> · <a href="https://github.com/topics/playwright">playwright</a> · <a href="https://github.com/topics/workflow-automation">workflow-automation</a><br>
  <strong>技术栈与平台</strong>: <a href="https://github.com/topics/rust">rust</a> · <a href="https://github.com/topics/tauri">tauri</a> · <a href="https://github.com/topics/python">python</a> · <a href="https://github.com/topics/desktop-app">desktop-app</a> · <a href="https://github.com/topics/windows">windows</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/status-alpha-D97706?style=flat-square" alt="Alpha">
  <img src="https://img.shields.io/badge/Rust-core-CE422B?style=flat-square&logo=rust" alt="Rust">
  <img src="https://img.shields.io/badge/Tauri-2-24C8DB?style=flat-square&logo=tauri" alt="Tauri 2">
  <img src="https://img.shields.io/badge/platform-Windows%20x64-3979D1?style=flat-square" alt="Windows x64">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-3F51B5?style=flat-square" alt="AGPL-3.0"></a>
</p>

<p align="center">
  <a href="#features">核心功能</a> ·
  <a href="#getting-started">快速开始</a> ·
  <a href="https://github.com/fishsoup1/Seitti/issues">问题反馈</a> ·
  <a href="README.md">English</a>
</p>

---

## 下载与安装

官方发布渠道只有 [GitHub Releases](https://github.com/fishsoup1/Seitti/releases/latest)。当前 `v0.2.12` 为 Windows 10/11 x64 便携包 `Seitti-v0.2.12-x64.zip`，解压后运行 `opensilk.exe`，无需安装器或管理员权限。每个 Release 说明附压缩包 SHA-256；应用内“设置 → 关于”的软件更新同样会在安装前校验该哈希。当前 exe 尚未代码签名，首次启动可能出现 SmartScreen 确认提示。

## Seitti 是什么？

Seitti 是一款**开源 Windows 桌面工作台，面向本地可视化网页数据采集与工作流检查**。它适合处理公开或明确获授权的数据的开发者和数据从业者，将字段点选、流程编辑、任务管理和结果查看集中到一个界面中。桌面核心采用 Rust/Tauri，Python 运行时按需使用。

| 项目信息 | 说明 |
| :--- | :--- |
| **平台** | Windows 10/11 x64，以 [GitHub 最新官方发布](https://github.com/fishsoup1/Seitti/releases/latest) 为准。 |
| **部署** | 便携桌面应用，无需 Seitti 托管服务。 |
| **数据归属** | 本地工作区与 SQLite 存储；已配置模型服务、更新和其他启用的连接可能联网，详见[系统改动](docs/SYSTEM_CHANGES.md)。 |
| **开发状态** | Alpha。源码中的功能不等于已经发布并完成独立验收的功能。 |
| **许可证** | 现行许可涵盖的原创材料采用 [AGPL-3.0-only](LICENSE)，第三方材料仍适用各自的许可声明。 |

### 常见使用问题

- **不写代码也能使用吗？** 可视化工作区支持字段点选与样本预览；复杂工作流仍可能需要编写代码并验证。
- **所有任务都必须使用 AI 吗？** 不需要。本地可视化流程和结果查看与可选 AI 辅助分开；使用已配置的模型服务时可能产生服务商费用并发生网络访问。
- **支持 macOS 或 Linux 吗？** 当前官方发布目标是 Windows x64，尚不承诺 macOS 或 Linux 构建。
- **已经是生产级软件了吗？** 目前为 Alpha，请核对当前版本的发布说明，并先用获授权的测试数据验证工作流。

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

上述工作区已在 Alpha 源码中体现。部分高级功能与外部集成仍待开发、验收。

## 界面实拍（真实客户端截图）

> **以下均为真实桌面客户端实拍截图**，直接截取 Windows 桌面程序（Tauri 2 + Edge WebView2，连接真实 Rust 后端），非 AI 生成的界面示意图。界面为深色外观，视口 1440×900。截图取自本地构建版本（Alpha 版本功能与布局持续演进，具体以最新 Release 为准）。

### AI 采集工作台

![Seitti AI 采集工作台首页真实截图](docs/screenshots/ai-workbench.png)

「新建对话」一句话描述采集需求、粘贴网址或 cURL，支持挂载技能与选择模型；左侧管理项目、置顶会话与历史会话。

### 模板中心与参数化建任务

![模板中心真实截图](docs/screenshots/template-center.png)

内置 **1,994** 个站点采集模板，支持按行业与采集方式（Scrapy 静态采集 / Playwright 动态渲染 / 自动路由）筛选。在模板详情中查看字段与参数说明，填写参数后点击「立即使用」生成可编辑任务：

![模板详情与参数输入真实截图](docs/screenshots/template-detail.png)

### 任务中心与运行监控

![任务中心真实截图](docs/screenshots/task-center.png)

任务中心集成**任务概览、定时任务、采集数据、运行监控**四个页签，展示任务状态环、主机资源占用、分组筛选与任务运行卡片（图中为本地隔离工作区中创建的示例任务，未运行）。

### 扩展中心：MCP 市场与技能市场

![扩展中心 MCP 市场真实截图](docs/screenshots/extensions-market.png)

浏览 MCP 服务与技能市场、按分类和来源筛选并管理安装。图中市场条目来自本地历史快照（界面内已标注核验状态），安装前请核对来源。

### 资料速查与本地采集工具箱

![资料速查真实截图](docs/screenshots/resources-directory.png)

内置采集框架、浏览器自动化、HTTP 请求、逆向与反检测等分类的真实站点目录；采集工具箱提供纯本地的 JSON 格式化、压缩与转换：

![采集工具箱真实截图](docs/screenshots/tools-json.png)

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

## 常见问题与项目边界

- [常见问题](docs/FAQ.md)：AGPL 使用说明、下载校验、软件内更新、数据位置与 Python 运行时。
- [系统改动](docs/SYSTEM_CHANGES.md)：本地文件、网络访问范围与卸载清理。
- [项目边界](docs/WHAT_SEITTI_WONT_DO.md)：Seitti 有意不做的方向。
- [商标与品牌](TRADEMARK.md)：修改版与分支的名称/标识规则。

## 参与共建

欢迎提交功能建议、可复现的 Bug、文档改进与 Pull Request。 请参考[贡献指南](CONTRIBUTING.md)和[项目目录说明](docs/PROJECT_LAYOUT.md)。

- 通过 [Issues](https://github.com/fishsoup1/Seitti/issues) 反馈问题或提出建议。
- 提供系统版本、构建版本与最小复现步骤。
- 使用公开或明确授权的测试数据，隐藏凭据、私有链接和个人信息。
- 引入新依赖前，请了解[设计系统](docs/DESIGN_SYSTEM.md)与[依赖许可证清单](docs/OSS_LICENSES.md)。

## 许可证与致谢

自本次许可证变更起，Seitti 中维护者有权重新授权的原创材料采用 [GNU Affero General Public License v3.0（AGPL-3.0-only）](LICENSE)。此前发布版本仍适用[当时的授权](https://github.com/fishsoup1/Seitti/blob/bd9054e1c1c2746b2c4240260ed18be9abf56bfd/LICENSE)，不撤回任何已授予的权利。第三方材料保留各自许可证和声明，详见 [NOTICE](NOTICE) 和[第三方许可证清单](docs/OSS_LICENSES.md)。项目名称与标识使用规则见 [TRADEMARK.md](TRADEMARK.md)。

感谢所有参与项目开发与反馈的伙伴，亦感谢 [OpenAI（ChatGPT）、Google Gemini、DeepSeek 和 Kimi 的研发协作](ACKNOWLEDGEMENTS.md)。

<p align="center"><sub>为希望理解工作流每一步的开发者和数据从业者而构建。</sub></p>
