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

竞品覆盖桌面采集器（八爪鱼、后羿采集器、ParseHub、WebHarvy、EasySpider）、通用 RPA（影刀 RPA）与抓取工具（Firecrawl）。国产软件按国内官网套餐与人民币价格列出（2027-01 核对）；**速度数据为本机同机实测**（2027-01-02），未测成的项如实标注原因，不以官方宣传或估算值冒充实测。

| 维度 | **Seitti** | 八爪鱼 | 后羿采集器 | 影刀 RPA | Firecrawl | ParseHub | WebHarvy | EasySpider |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **类型** | 开源桌面工作台 | 桌面采集器 | 桌面采集器 | 通用 RPA | 抓取 CLI/云 API（实测本地版） | 桌面设计、云端跑 | 桌面采集器（试用） | 开源桌面采集器 |
| **价格（国内版优先）** | 免费 AGPL-3.0 | 个人 ¥79/月（年付 ¥599）；团队 ¥359/月 | 专业版 ¥89/月（年付 ¥699） | 创业版 ¥499/月；企业 ¥59,800/5 账号/年 | Local 免费开源；Cloud Hobby $19/月 | Standard $189/月 | 买断 $99（1 年更新） | 免费 AGPL-3.0 |
| **免费版/试用限制** | 无任务/行数/额度限制 | 100 任务、本地并发 2、手动导出 5 万条/月 | 100 任务、1 台在线，导出不限 | 社区版限个人非商用、每月续期 | Local 无云端配额；Cloud 1,000 credits/月 | 200 页/次、5 个公开项目 | 15 天试用 | 无限制 |
| **应用打开速度**（冷启动窗口可见） | **1.44 s**（1.34–1.60 s，完整本地工作台），DOM 1.51 s | **6.68 s**（5.94–6.78 s），DOM 6.68 s | **8.60 s**（3.31–9.67 s） | **7.85 s**（7.76–8.49 s） | 纯 CLI 无 GUI；进程启动实测 **43 ms** | **0.99 s**（0.88–1.00 s，未登录登录壳窗口） | **15.01 s**（14.54–22.32 s，含启动联网检查） | **2.75 s**（2.74–2.95 s），DOM 3.25 s |
| **运行速度**（内部采集耗时；空闲内存） | 热态内部 10 页采集 **0.61 s**（含 robots **0.21 s**）；Scrapy 路径 **5.60 s** / 默认 **7.75 s**；静态免浏览器；空闲 **677 MB** | 自报采集 **36–37 s**；空闲 **726 MB** | 未测执行；空闲 **748 MB** | 脚本内部 **0.77 s**（热运行）；空闲 **674 MB** | 抓取子进程 **2.87 s**；纯本地运行 | 未测执行（云端执行）；空闲 **548 MB** | 未测执行；内嵌浏览器空闲 **约 1.4 GB** | 引擎内部 **16.57 s**；空闲 **432 MB** |
| **执行速度**（10 页采集+清洗+导出） | 热态 **0.75 s** / 冷启动 **1.52 s**（同口径见下表）；Scrapy 路径 **6.59 s** | **49.37 s**（GUI 本地采集+导出） | 未实测（免费版强制登录） | 热运行 **1.37 s**；冷启动 **22.18 s**（同口径见下表） | **3.05 s**（Local CLI 10 并发） | 未实测（强制登录，云端执行） | 未实测（仅测冷启动） | **35.12 s**（无 GUI 执行器） |
| **账号与数据** | 无账号，仅存本地 SQLite | 需登录；本地任务存本机 | 强制登录，配置加密同步云端 | 强制登录客户端 | Local 纯本地无需 Key；Cloud 需 Key | 存云端，免费项目公开 | 本地存储，激活联网 | 纯本地文件夹 |
| **AI 成本** | AI 编译流程后执行零 Token | 按额度/套餐 | 智能识别不按 Token | AI 积分制 | Local 自管模型；Cloud LLM 抽取耗 credits | 规则点选，无内置 LLM | 可选本地 Ollama / 云 LLM | 规则流程为主 |
| **接口与调度** | 本地 HTTP API / CLI / MCP / 定时全免费（API 默认关） | 本地定时个人版起；API/MCP 按档收费 | 定时最小 1 分钟 + API/Webhook | 完整 API 仅企业版 | API / MCP 为核心能力 | 定时与 API 需 Standard 起 | 定时任务 + 文件/数据库导出 | 支持命令行独立执行 |

### 同机基准实测：冷启动与 10 页全流程

- **基准任务**：`https://quotes.toscrape.com/page/1/` 至 `/page/10/` 共 10 页 100 条名言 → 提取正文与作者 → 统一清洗（弯引号转直引号、压缩空白、按 `(quote, author)` 去重、补 `id` 与 `chars`）→ 写 `utf-8-sig` CSV 并回读校验 **100 条唯一数据**。
- **环境**：2027-01-02，i5-12600KF（16 逻辑核）/ 32 GB / Windows x64。冷启动均为先杀净该软件全部进程树再重启、测至主窗口可见的 3 轮中位数；Seitti 冷启动为 5 次新工作区 GUI 启动中位。各工具空闲内存为启动静置 5 s 后进程树工作集之和（WebHarvy 波动 908–1,933 MB）。

| 产品（版本/模式） | 冷启动窗口可见中位 | 全流程中位（实测范围） | 外部清洗+回读 | 数据校验 | 计时口径 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **影刀 RPA** 6.4.22（热运行，Python 积木） | 7.85 s | **1.37 s**（1.20–1.62 s，5 轮） | 2.9 ms | 5 轮均 100/100 唯一 | 已热 Studio 点「运行」→ Python 积木（裸 `urllib` 10 线程）写原生 CSV→同一外部清洗函数写 CSV 并回读校验（含 Studio 调度开销，无 robots 预检与 SQLite 入库） |
| **影刀 RPA** 6.4.22（冷启动全流程） | 7.85 s | **22.18 s**（20.09–40.77 s，3 轮） | 2.9 ms | 3 轮均 100/100 唯一 | 0 进程→冷启主控台（界面可操作累计 11.1 s）→打开 Studio 画布就绪（累计 15.2 s）→点运行→原生 CSV→同一清洗回读 |
| **Firecrawl Local** v0.1.1 | 纯 CLI 43 ms 启动 | **3.05 s**（2.66–7.43 s，5 轮） | 180.5 ms | 5 轮均 100/100 唯一 | CLI 子进程启动→`--format rawHtml --concurrency 10 --browser never` 抓取→解析清洗导出 CSV |
| **Seitti**（原生 Rust 引擎 `--engine native`，热态常驻） | **1.44 s**（GUI）；常驻 Rust 进程已就绪 | **0.75 s**（0.66–0.88 s，7 轮） | 2.9 ms | 7 轮均 100/100 唯一 | 常驻 Rust 进程内调官方 `run_task_cli`→并发抓取（含 robots 预检）→官方 SQLite 入库→同一清洗函数导出 CSV 并回读（不含进程启动） |
| **Seitti**（原生 Rust 引擎 `--engine native`，冷启动 CLI） | **1.44 s**（GUI）；CLI 每轮全新进程 | **1.52 s**（1.10–1.87 s，7 轮） | 2.9 ms | 7 轮均 100/100 唯一 | 每轮新起 `opensilk-cli run`→Rust 并发抓取（含 robots 预检）→官方 SQLite 入库→同一清洗函数导出 CSV 并回读（含冷进程启动） |
| **EasySpider** 0.6.5 | 2.75 s（GUI） | **35.12 s**（33.34–38.29 s，3 轮） | 8.0 ms | 3 轮均 100/100 唯一 | 官方无 GUI 执行器进程启动→浏览器自动化采集并导出原生 CSV→外部统一清洗 |
| **八爪鱼国内版** 10.2.1（免费版） | 6.68 s（GUI） | **49.37 s**（47.02–50.54 s，3 轮） | 3.1 ms | 3 轮原生均 100 条、0 重复 | 任务列表点本地启动→内置浏览器采集（自报 36–37 s）→GUI 导出原生 CSV→外部统一清洗 |
| **后羿采集器** / **ParseHub** / **WebHarvy** | 8.60 s / 0.99 s / 15.01 s | 未同测全流程 | — | — | 后羿与 ParseHub 免费版强制账号登录，未代输用户凭据；WebHarvy 试用版仅测冷启动 |

### 内存占用实测（与速度分开测，按冷/热同条件）

| 产品与口径 | 运行前静置基线（进程树工作集） | 任务运行峰值工作集 | 进程模型与口径说明 |
| :--- | :--- | :--- | :--- |
| **Seitti** 原生 Rust 引擎 · 冷启动 CLI | 每轮全新进程（无基线） | **22.4 MB**（5 次中位，范围 22.16–22.45 MB） | **1 个 Rust 进程、0 子进程**；取内核 `PeakWorkingSetSize` 精确峰值，含 robots 预检、抓取与 SQLite 入库 |
| **Seitti** 原生 Rust 引擎 · 常驻 HTTP 服务（`serve`） | **12.8 MB**（单进程） | **22.4 MB**（成功采集轮次中位，范围 22.0–22.6 MB） | 单进程 `opensilk-cli serve`；20 ms 采样工作集，另附私有内存峰值约 7 MB |
| **影刀 RPA** · 热运行（已开主控台 + Studio） | **1,701.7 MB**（19 进程，私有内存 1,247 MB） | **1,809.7 MB**（5 轮峰值中位，1,715.7–1,818.5 MB） | 影刀相关进程树工作集之和（25 ms 采样）：含主控台/Studio 宿主 `ShadowBot.Shell.exe`（约 623 MB）、内置 AI 进程 `opencode.exe`（约 320 MB）、内嵌浏览器与 Cef 子进程等；**实际执行代码的 Python 运行时进程峰值仅约 58.7 MB** |
| **影刀 RPA** · 冷启动全流程（0 进程→出 CSV） | 0 进程 | **1,681.6 MB**（2 轮：1,848.1 / 1,515.1 MB） | 冷启动到 CSV 清洗落盘期间进程树最大同时工作集之和（30 ms 采样），峰值进程数 11–20 个 |

- 内存口径：多进程进程树工作集求和会把各进程共享的 DLL 页重复计入（桌面软件通用对比口径），私有内存（Private Bytes）另列供参照。上表「运行速度」行中的 `空闲 677 MB / 674 MB` 是两者**仅开主控台主窗口**的空闲内存；影刀打开 Studio 设计器后整个进程树升至 **1.70 GB** 基线。Seitti 22.4 MB 是纯 Rust 采集引擎进程本身（CLI 或 `serve`，不含桌面 GUI 壳，完整桌面工作台空闲仍为 677 MB），两者不可跨形态混比。

读表注意（口径差异如实说明）：

- **Seitti 与影刀严格同条件对比**：热态对热态（运行时已就绪，触发→清洗 CSV 回读 100 唯一）为 **0.75 s vs 1.37 s**；冷启动对冷启动（0 进程→CSV 清洗落盘回读完成）为 **1.52 s vs 22.18 s**。两者职责不同：影刀此处是 Studio 里跑裸 Python 代码积木（脚本内部 0.80 s，Studio 触发调度约 0.57 s），Seitti 是完整采集引擎调用（含 robots 合规预检、CSS 抽取与官方 SQLite 入库）。且影刀本地未同步应用不能从主控台或 CLI 运行（云端 `runningDetailByAppId` 报「应用不存在」，实测 `apiCode 4091`），只能在 Studio 内调试运行；控制台日志显示正式运行有 `dailyLimit=5` 配额检查（Studio 调试运行本次 8 轮未触发）。**ParseHub 0.99 s 只是未登录登录壳窗口可见**，Seitti 1.44 s 是含本地 Rust 服务与 SQLite 的完整工作台窗口；八爪鱼 49.37 s 为 GUI 本地采集+导出，EasySpider / Firecrawl Local 各含自身执行器启动开销。Seitti 冷启动 CLI 另组复测 7 轮中位为 1.12 s，两组 14 轮合并中位 **1.33 s**。所有数字均为同机背靠背实测，不换算“几倍领先”。
- **Seitti 原生 Rust 静态引擎（`--engine native`）消除了 Python 冷导入与 Python 子进程开销**：HTTP（reqwest，Windows 原生 Schannel + HTTP/2 连接复用）、HTML/CSS 抽取（scraper）、robots.txt 预检（遵守 Allow/Disallow；401/403 禁抓；404 等其他码按 RFC 9309 放行）与官方 SQLite 入库全部在 Rust 进程内完成，不依赖 Python。Scrapy 路径 10 页全流程为 **6.59 s**（默认自动限速 8.69 s），原生路径热态常驻全流程 **0.75 s**、冷启动 CLI **1.52 s**（另组复测中位 1.12 s）。常驻热态引擎内部耗时中位 **0.61 s**（robots 热连接预检 0.21 s + 10 页复用 HTTP/2 连接并发抓取约 0.39 s），加上 SQLite 入库与外部清洗回读后为 0.75 s；冷启动多出的时间主要是全新进程首次 TLS 握手往返延迟。当前静态任务传 `--engine native` 启用原生路径，动态交互/浏览器步骤仍走 Scrapy / Playwright。因本机 TUN 代理解析 fake-IP，测试使用 `--allow-private`。
- 竞品价格与限制来源：[八爪鱼国内套餐](https://www.bazhuayu.com/plan?b)与[功能对比](https://www.bazhuayu.com/docs/zh/product/pricing/plans)、[后羿定价](https://www.houyicaiji.com/?type=pricing)、[影刀版本](https://www.yingdao.com/buy/)与[企业套餐](https://www.yingdao.com/encyclopedia/detail?uuid=987893237067911168)、[Firecrawl](https://www.firecrawl.dev/pricing)、[ParseHub](https://www.parsehub.com/pricing)、[WebHarvy](https://www.webharvy.com/buy-fs.html)、[EasySpider](https://github.com/NaiboWang/EasySpider)。Seitti 为 Alpha 阶段，官方仅发布 Windows x64 包。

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
