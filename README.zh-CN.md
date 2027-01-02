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

竞品覆盖桌面采集器（八爪鱼、后羿采集器、ParseHub、WebHarvy、EasySpider）、通用 RPA（影刀 RPA）与抓取 API/CLI（Firecrawl）。国产软件按国内官网套餐与人民币价格列出（2027-01 核对）；只有 **Seitti 列是本机实测数据**，竞品未在本机安装同测，其速度与限制取官方公开参数，不虚报倍数。

| 维度 | **Seitti** | 八爪鱼 | 后羿采集器 | 影刀 RPA | Firecrawl | ParseHub | WebHarvy | EasySpider |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **类型** | 开源桌面工作台 | 桌面采集器 | 桌面采集器 | 通用 RPA（非专用采集器） | 抓取 API/CLI | 桌面设计、云端跑 | 买断桌面采集器 | 开源桌面采集器 |
| **价格（国内版优先）** | 免费 AGPL-3.0 | 个人版 ¥79/月（年付 ¥599）；团队版 ¥359/月 | 专业版 ¥89/月（年付 ¥699） | 创业版 ¥499/月；企业版 ¥59,800/5 账号/年 | Cloud Hobby $19/月（年付 $16）；核心 AGPL-3.0 | Standard $189/月；Professional $599/月 | 买断 $99（含 1 年更新） | 免费 AGPL-3.0 |
| **免费版/试用限制** | 无任务数、行数与额度限制 | 保存任务 100 个；本地并发 2；导出 5 万条/月（仅手动）；无本地定时 | 100 个任务、1 台客户端在线；导出数量/格式不限 | 社区版仅个人非商用、每月续期、无 API；分享应用单次 10 分钟/日 30 分钟 | 1,000 credits/月；云浏览器并发 2；`/scrape` 限速 10 次/分 | 200 页/次、5 个公开项目、保留 14 天、无定时 | 15 天试用 | 无限制 |
| **应用打开速度** | **实测窗口 1.44 s、界面就绪 1.51 s**（中位）；免登录直开 | 客户端需登录账号加载套餐与规则 | 客户端需登录并同步云端任务配置 | 登录后加载 Studio/Robot 运行时 | 无桌面 GUI（CLI 即起） | 客户端登录同步云端项目 | 免登录本地直开（激活需联网） | 免登录本地直开 |
| **运行速度** | 静态走 Scrapy 免开浏览器、运行期零 Token；GUI 空闲进程树实测 **677 MB** | 内嵌/驱动浏览器采集；多任务并发档位限制 | Chrome 内核驱动，多任务并发（免费含 3 加速引擎，厂商标称最高 10×） | 逐指令驱动浏览器，UI 模拟开销大 | 云端浏览器渲染，本地零占用（自托管需 Docker+Redis+PG） | 任务跑在 ParseHub 云服务器，本机只占设计器 | 本机内嵌浏览器运行，支持本地 Ollama 模型 | 本机浏览器自动化流程逐步执行 |
| **执行速度（10 页全流程）** | **实测 10 并发 18.14 s**、5 并发 25.92 s、串行 80.78 s（含采集+清洗+导出） | 本地并发免费 2 / 个人版 3；免费无本地加速 | 定时最小间隔 1 分钟；受 Chrome 内核与本机资源限制 | 受页面响应与指令步速限制；多机器人并发需企业版 | 云并发 2–100（按档）；Hobby 限速 100 次/分起 | 免费官方示例约 5 页/分（200 页约 40 分钟），超出排队 | 本机直跑，无云端配额限速 | 本机并发受浏览器进程资源限制 |
| **账号与数据归属** | 无账号体系，数据与任务只存本地 SQLite | 绑账号；本地自建任务存本机，云能力走云端 | 强制登录，任务配置加密同步至云端（结果在本机） | 强制登录客户端 | 云 API 需 Key；自托管可完全本地 | 存云端，免费项目公开 | 本地存储，激活需连许可服务器 | 纯本地文件夹 |
| **AI 成本** | AI 生成/编译流程后，批量与定时执行零 Token | AI 能力按额度/套餐 | 智能识别规则，不按 Token 计费 | AI 按积分计费（100 积分 = ¥1） | LLM/JSON 抽取额外消耗 credits | 传统点选规则，无内置 LLM 抽取 | 可选本地 LLM（Ollama）或云 LLM | 规则流程为主 |
| **模板与代码** | 1,994 内置模板 + Python 项目导入 + 流程画布 | 模板库（部分限套餐） | 智能识别 + 流程图自建 | 应用市场（社区版运行他人应用限时） | Markdown / JSON 输出 | 纯点选配置，无代码导入 | 点选配置 + 数据库导出强 | 示例任务导入，无在线模板市场 |
| **接口与调度** | 本地 HTTP API / CLI / MCP / 定时全部免费，默认关 API | 本地定时个人版起（并发 1）；API/MCP 按档收费 | 定时最小 1 分钟 + RESTful API / Webhook | 完整 API 仅企业版 | API / MCP 为核心能力 | 定时与 API 需 Standard $189/月起 | 定时任务 + 文件/数据库导出 | 支持命令行独立执行嵌入外部系统 |

### 基准实测：10 页采集 → 清洗 → 导出

- **目标与规模**：`https://quotes.toscrape.com/page/1/` 至 `/page/10/`，10 页共 100 条名言。
- **测试环境**：2027-01-02，i5-12600KF（16 逻辑核）/ 32 GB 内存 / Windows x64；二进制为本地构建 `opensilk-cli.exe`（SHA-256 前 16 位 `dc41045d0183c9c4`）与 `opensilk.exe`（`ca369a5c77d9f264`）。因本机 TUN 代理解析返回保留段 fake-IP，测试使用官方 `--allow-private` 参数（目标站 `robots.txt` 返回 404，按规则放行）。
- **全流程口径**：从拉起首批 CLI 子进程前计时（包含每进程冷启动、网络请求、Scrapy 解析与 SQLite 入库），直至 10 页全部完成、读取 JSON 清洗（去弯引号、压缩空白、按 `(quote, author)` 去重、补 `id`/`chars`/`source_page`）、写出 `utf-8-sig` CSV（14,654 B）与 JSON（23,711 B）并回读校验 100 行为止。每页使用独立临时工作区，命令等价于 `opensilk-cli.exe scrape <page_url> --engine scrapy --item-selector .quote --fields '{"text":".text","author":".author"}' --allow-private --workspace <ws> --out <out.json>`。

| 并发模式 | 全流程耗时中位数 | 实测范围（轮数） | 其中清洗+导出耗时 | 数据校验 |
| :--- | :--- | :--- | :--- | :--- |
| **10 进程并发** | **18.14 s** | 18.05–24.72 s（3 轮） | 9.4–14.6 ms | 8 轮全部 100/100 条导出、0 丢失（全部唯一） |
| **5 进程并发** | **25.92 s** | 23.12–36.20 s（3 轮） | 11.0–34.4 ms | 同上 |
| **1 串行** | **80.78 s** | 73.81–87.74 s（2 轮） | 11.7–13.4 ms | 同上 |

补充实测细节：引擎自身记录的单页运行 `duration_ms` 中位数分别为 6.29 s（并发 1）、10.61 s（并发 5）、15.24 s（并发 10）——单页链路固定开销与多进程并发时的 CPU/网络争抢是主要瓶颈，因此 10 并发没有把耗时压到单页的 1/10；纯清洗与写盘仅约 **12.8 ms（8 轮中位）**。桌面 GUI 5 次全新工作区冷启动实测：窗口可见中位 **1.44 s**（1.34–1.60 s）、主界面 DOM 就绪 **1.51 s**（1.38–1.62 s）、空闲进程树总工作集内存中位 **677 MB**（602–846 MB，含 WebView2）。竞品价格与限制来源：[八爪鱼国内套餐](https://www.bazhuayu.com/plan?b)与[功能对比](https://www.bazhuayu.com/docs/zh/product/pricing/plans)、[后羿定价](https://www.houyicaiji.com/?type=pricing)、[影刀版本](https://www.yingdao.com/buy/)与[企业套餐](https://www.yingdao.com/encyclopedia/detail?uuid=987893237067911168)、[Firecrawl](https://www.firecrawl.dev/pricing)、[ParseHub](https://www.parsehub.com/pricing)、[WebHarvy](https://www.webharvy.com/buy-fs.html)、[EasySpider](https://github.com/NaiboWang/EasySpider)。Seitti 为 Alpha 阶段，官方仅发布 Windows x64 包。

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
