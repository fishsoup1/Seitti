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

## 竞品对比

对比对象覆盖**桌面采集软件**（八爪鱼、后羿、ParseHub、WebHarvy、EasySpider）、**通用 RPA**（影刀）与**抓取服务/工具**（Firecrawl）。Seitti 的核心优势是：全开源免费无额度墙、免登录纯本地运行、冷启动链路最短、静态采集免开浏览器，且桌面工作台与本机 HTTP API/CLI/MCP 一体。

| 维度 | **Seitti** | 八爪鱼 | 后羿采集器 | 影刀 RPA | Firecrawl | ParseHub | WebHarvy | EasySpider |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **类型** | 开源桌面工作台 | 商业采集器 | 商业采集器 | 通用 RPA | 抓取 API/CLI | 桌面设计云跑 | 买断桌面采集 | 开源采集器 |
| **授权价格** | 免费 AGPL-3.0 | $19–$299/月 | ¥89/月起（含免费版） | 闭源订阅（社区免费非商用） | 云 $19/月起（核心开源） | $189–$599/月 | 买断 $99（1 年更新） | 免费 AGPL-3.0 |
| **免费限制** | 无任务/行数限制 | 10 任务、2,000 行/月 | 100 任务、1 台在线（导出不限） | 每月续期、无 API | 1,000 credits/月 | 200 页/次、公开项目 | 15 天试用 | 无限制 |
| **应用打开速度** | 便携直开、免登录无同步 | 需登录账号加载套餐 | 需登录并同步云端任务 | 登录并加载设计器/引擎 | 无桌面端（CLI 即起） | 客户端登录同步项目 | 免登录轻量直开 | 免登录直接打开 |
| **运行速度** | HTTP 免开浏览器；Rust 调度轻 | 内嵌浏览器跑，并发受档位限 | Chrome 内核驱动，多任务并发 | 逐指令驱动浏览器，模拟开销大 | 云端渲染处理，本地零占用 | 云端渲染，本机只占设计器 | 内嵌浏览器本机直跑 | 浏览器流程逐步执行 |
| **执行速度** | 本机并发自控，无限速配额 | 免费并发 2；付费 3× 加速 | 免费 3 加速引擎（标称最高 10×） | 受页面响应节奏限，多机并发需企业版 | 云并发 2–100，限速 10/分起 | 免费限速约 5 页/分，超出排队 | 本机直跑，无云端限速 | 本机并发受浏览器资源限 |
| **数据与账号** | 无账号，纯本地 SQLite | 绑账号，云功能走云端 | 强制登录，任务配置存云端 | 强制登录 | 云 API 需 Key | 存云端，免费项目公开 | 本地存，激活需联网 | 纯本地文件夹 |
| **AI 成本** | AI 生成后批量零 Token | AI 按积分/额度 | 智能识别规则，不按 Token | AI 按积分（100 积分=1 元） | LLM 抽取另扣 credits | 传统点选规则 | 可选本地/云 LLM | 规则流程为主 |
| **模板与代码** | 1,994 模板+Python 导入+画布 | 模板库（限套餐） | 智能识别+流程图自建 | 应用市场（部分限时长） | Markdown/JSON 输出 | 点选规则无代码导入 | 点选配置强导出 | 示例导入无市场 |
| **接口调度** | 定时+本机 API/CLI/MCP 免费 | 定时/API/MCP 按档收费 | 定时最小 1 分钟+API/Webhook | 完整 API 仅企业版 | API/MCP 为核心 | 定时与 API 需 $189/月起 | 文件/数据库导出为主 | 命令行执行 |

> 来源（2027-01 核对）：[八爪鱼定价](https://www.octoparse.com/pricing)与[套餐限制](https://helpcenter.octoparse.com/en/articles/6471103-compare-all-octoparse-plans)、[后羿定价](https://www.houyicaiji.com/?type=pricing)、[影刀版本说明](https://www.yingdao.com/buy/)与[AI 额度](https://www.yingdao.com/yddoc/rpa/zh-CN/981491111123689472)、[Firecrawl 定价](https://www.firecrawl.dev/pricing)、[ParseHub 定价](https://www.parsehub.com/pricing)、[WebHarvy](https://www.webharvy.com/buy-fs.html)、[EasySpider](https://github.com/NaiboWang/EasySpider)。注：后羿“10× 加速”为厂商标称；「应用打开速度」按启动链路（免登录直开 vs 登录/云同步/加载运行时）客观对比，未做固定毫秒基准。Seitti 为 Alpha 阶段，官方仅发 Windows x64 包。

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
