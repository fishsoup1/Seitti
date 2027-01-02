<p align="center">
  <img src="docs/brand/seitti-brand-hero.png" alt="Seitti" width="720">
</p>

<h1 align="center">Seitti</h1>
<p align="center">An open-source Windows desktop workbench for visual web scraping, browser automation, and AI-assisted development. Built with Rust and Tauri.</p>

<p align="center">
  <img src="https://img.shields.io/badge/status-alpha-D97706?style=flat-square" alt="Alpha">
  <img src="https://img.shields.io/badge/Rust-core-CE422B?style=flat-square&logo=rust" alt="Rust">
  <img src="https://img.shields.io/badge/Tauri-2-24C8DB?style=flat-square&logo=tauri" alt="Tauri 2">
  <img src="https://img.shields.io/badge/platform-Windows%20x64-3979D1?style=flat-square" alt="Windows x64">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-3F51B5?style=flat-square" alt="AGPL-3.0"></a>
</p>

<p align="center">
  <a href="#download">Download</a> ·
  <a href="#features">Features</a> ·
  <a href="#compare">Competitors</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#build">Build from source</a> ·
  <a href="https://github.com/fishsoup1/Seitti/issues">Issues</a> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

---

<a name="download"></a>

## Download

Download `Seitti-v0.2.12-x64.zip` (portable Windows 10/11 x64 package) from [GitHub Releases](https://github.com/fishsoup1/Seitti/releases/latest), extract it, and run `opensilk.exe`. No installer or admin rights needed. SHA-256 hashes are listed in the release notes and verified by the in-app updater. Builds are unsigned, so Windows SmartScreen may prompt on first launch.

<a name="features"></a>

## Features

Data stays in a local workspace and SQLite database; network access only happens for configured model providers, updates, or other enabled connections (see [System changes](docs/SYSTEM_CHANGES.md)). Alpha stage; Windows x64 only.

| Module | Capabilities |
| :--- | :--- |
| **Visual scraping** | Element selection, workflow editing, field mapping, and sample previews |
| **Template center** | 1,994 built-in site templates with parameter-driven task creation |
| **Code tasks & canvas** | Import Python scrapers and inspect logic as a visual graph |
| **Task & data center** | Scheduling, run logs and monitoring, batch comparison, quality checks, and export |
| **AI assistance** | Generate scraper drafts from natural language using your own model API |
| **Extensions** | Install and manage local Skills and MCP servers |
| **Toolbox & resources** | Local JSON formatter/converter and curated scraping site directory |

<a name="compare"></a>

## Competitor comparison

Covers **desktop scrapers** (八爪鱼, 后羿采集器, ParseHub, WebHarvy, EasySpider), **general RPA** (影刀 RPA), and **scraping tools** (Firecrawl). Chinese products use their **domestic China plans and CNY pricing** (checked 2027-01); brand names are kept as-is. **Speed figures below are measured on our own machine** on 2027-01-02 — items not benchmarked end-to-end are explicitly marked with the reason, never filled with official claims or estimates.

| Dimension | **Seitti** | 八爪鱼 | 后羿采集器 | 影刀 RPA | Firecrawl | ParseHub | WebHarvy | EasySpider |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Type** | OSS desktop workbench | Desktop scraper | Desktop scraper | General RPA | Scraping CLI / cloud API (tested Local build) | Desktop builder, cloud run | Desktop scraper (trial) | OSS desktop scraper |
| **Price (CN domestic first)** | Free (AGPL-3.0) | Personal ¥79/mo (¥599/yr); Team ¥359/mo | Pro ¥89/mo (¥699/yr) | Startup ¥499/mo; Enterprise ¥59,800/5 seats/yr | Local free (AGPL-3.0); Cloud Hobby $19/mo | Standard $189/mo | $99 one-time (1 yr updates) | Free (AGPL-3.0) |
| **Free tier / trial** | No task, row, or credit caps | 100 tasks, 2 local concurrent, 50k rows/mo manual export | 100 tasks, 1 device online, unlimited export | Community: personal non-commercial, monthly renewal | Local: no cloud quota; Cloud: 1,000 credits/mo | 200 pages/run, 5 public projects | 15-day trial | None |
| **App launch speed** (cold start to window visible) | **1.44 s** (1.34–1.60 s, full local workbench), DOM 1.51 s | **6.68 s** (5.94–6.78 s), DOM 6.68 s | **8.60 s** (3.31–9.67 s) | **7.85 s** (7.76–8.49 s) | CLI only (no GUI); process start **43 ms** | **0.99 s** (0.88–1.00 s, pre-login shell window) | **15.01 s** (14.54–22.32 s, incl. online startup check) | **2.75 s** (2.74–2.95 s), DOM 3.25 s |
| **Runtime speed** (internal scrape; idle RAM) | Native Rust engine 10-page internal scrape **0.98 s** (incl. **0.59 s** robots precheck); Scrapy path **5.60 s** / default **7.75 s**; static pages browser-free; idle **677 MB** | Self-reported scrape **36–37 s**; idle **726 MB** | Not run; idle **748 MB** | Script internal **0.77 s** (warm run); idle **674 MB** | Scrape subprocess **2.87 s**; runs locally | Not run (cloud-run); idle **548 MB** | Not run; embedded browser idle **~1.4 GB** | Engine internal **16.57 s**; idle **432 MB** |
| **Execution speed** (10 pages scrape+clean+export) | **1.12 s** (native Rust engine `--engine native`, cold CLI); Scrapy path **6.59 s** | **49.37 s** (GUI local scrape+export) | Not benchmarked (mandatory login) | **1.17 s** (Python snippet block, warm run) | **3.05 s** (Local CLI 10-conc) | Not benchmarked (login, cloud-run) | Not benchmarked (cold start only) | **35.12 s** (headless-less executor) |
| **Account & data** | No account, local SQLite only | Login required; local tasks on device | Mandatory login, encrypted config sync | Mandatory login client | Local: fully local, no key; Cloud: API key | Vendor cloud, free projects public | Local storage, online activation | Pure local folders |
| **AI cost** | Zero tokens after AI compiles flow | Quota/plan based | Built-in detection, no token fee | AI points billing | Local: self-managed model; Cloud: LLM extraction credits | Rule-based, no built-in LLM | Optional local Ollama / cloud LLM | Rule-flow based |
| **API & scheduling** | Local HTTP API / CLI / MCP / cron all free (API off by default) | Local cron from Personal; API/MCP tier-gated | Cron from 1 min + API/Webhook | Full API Enterprise only | API / MCP is the core | Cron & API from Standard | Scheduled tasks + file/DB export | Standalone CLI execution |

### Local benchmark: cold start and 10-page end-to-end run

- **Task**: `https://quotes.toscrape.com/page/1/` through `/page/10/` (10 pages, 100 quotes) → extract quote text and author → uniform cleaning (curly quotes to straight quotes, collapse whitespace, dedupe by `(quote, author)`, add `id` and `chars`) → write `utf-8-sig` CSV and read back **100 unique rows**.
- **Environment**: 2027-01-02, Intel Core i5-12600KF (16 logical cores), 32 GB RAM, Windows x64. Cold start = kill all processes of the target app, relaunch from scratch, and measure time until the main window is visible (median of 3 runs; Seitti uses median of 5 fresh-workspace GUI runs). Idle RAM = sum of working sets across the process tree after 5 s idle (WebHarvy varied 908–1,933 MB).

| Product (version / mode) | Cold start window visible (median) | End-to-end median (range) | External clean + readback | Data check | Timing scope |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **影刀 RPA** 6.4.22 (Community) | 7.85 s | **1.17 s** (1.08–1.23 s, 3 runs) | 6.6 ms | 100/100 unique in 3/3 | Studio "Insert Python snippet" block (urllib, 10 threads), click Run → native CSV written; runtime already warm |
| **Firecrawl Local** v0.1.1 | CLI start 43 ms | **3.05 s** (2.66–7.43 s, 5 runs) | 180.5 ms | 100/100 unique in 5/5 | CLI subprocess launch → `--format rawHtml --concurrency 10 --browser never` → parse, clean, export CSV |
| **Seitti** (native Rust engine, `--engine native`) | **1.44 s** (GUI); native CLI has no window | **1.12 s** (1.05–1.36 s, 7 runs) | 2.9 ms | 100/100 unique in 7/7 | Fresh `opensilk-cli run` per round (10 `URLList` start URLs) → in-process concurrent Rust fetch (reqwest + http2 + scraper, incl. robots precheck) → official SQLite ingest → uniform clean to CSV + readback (SQLite also verified at 100 rows each run) |
| **EasySpider** 0.6.5 | 2.75 s (GUI) | **35.12 s** (33.34–38.29 s, 3 runs) | 8.0 ms | 100/100 unique in 3/3 | Official non-GUI executor launch → browser-automation scrape to native CSV → external uniform clean |
| **八爪鱼国内版** 10.2.1 (Free) | 6.68 s (GUI) | **49.37 s** (47.02–50.54 s, 3 runs) | 3.1 ms | 100 native rows, 0 dup in 3/3 | Local start in task list → embedded browser scrape (self-reported 36–37 s) → GUI export native CSV → external clean |
| **后羿采集器** / **ParseHub** / **WebHarvy** | 8.60 s / 0.99 s / 15.01 s | End-to-end not benchmarked | — | — | Free tiers of 后羿采集器 and ParseHub require account login (user credentials not entered); WebHarvy trial cold-start only |

Read-the-table notes (timing scope kept explicit):

- **影刀's 1.17 s is a warm Python code-block run** (already-started Python runtime executing raw `urllib` on 10 threads — no framework cold import or robots precheck, script body 0.77 s), not a visual browser-step configuration. **ParseHub's 0.99 s is only its pre-login shell window becoming visible** (projects/tasks sync from the cloud after sign-in; scraping runs in the cloud), whereas Seitti's 1.44 s covers a full local workbench window with Rust backend, SQLite and template shelf loaded; **Seitti / Firecrawl / EasySpider include process cold start and framework initialization**; **八爪鱼** includes GUI task start and export-window steps. Different execution paths produce very different wall times, so we do not convert them into marketing multipliers.
- **Seitti's native Rust static engine (`--engine native`) removes Python cold import and Python subprocess overhead**: HTTP (reqwest with Windows native Schannel TLS + HTTP/2 connection reuse), HTML/CSS extraction (scraper), robots.txt precheck (Allow/Disallow honored; 401/403 disallowed; 404/other allowed per RFC 9309) and official SQLite ingest all run inside the Rust process with no Python dependency. On the identical task and cleaning scope: internal 10-page scrape drops from **5.60 s** on Scrapy (default **7.75 s**) to **0.98 s** (median serial robots precheck alone is **0.59 s** — cold-process first TLS handshake + cross-proxy RTT latency, while the 10 pages themselves fetch in ~0.38 s once multiplexed on the warm connection); cold-start CLI end-to-end drops from **6.59 s** to **1.12 s** (7-run median, range 1.05–1.36 s) — **faster than 影刀's 1.17 s warm bare-script run**, even though our figure includes cold process start, robots precheck and SQLite persistence on every round. Warm HTTP `POST /v1/scrape` (`engine: "native"`) reaches **0.59 s** median on successful calls with a shared connection pool (7 of 10 requests succeeded; the other 3 were aborted by the local HTTP transport at 15–26 ms with WinError 10053 — reproduced on the existing Scrapy `serve` path too, so it is a pre-existing local HTTP server connection issue and excluded from the headline table). Pass `--engine native` for static tasks; dynamic/browser steps still use Scrapy / Playwright. A local TUN proxy resolves domains to fake-IPs, so tests passed `--allow-private`.
- Pricing & limit sources: [八爪鱼 plans](https://www.bazhuayu.com/plan?b) & [limits](https://www.bazhuayu.com/docs/zh/product/pricing/plans), [后羿采集器 pricing](https://www.houyicaiji.com/?type=pricing), [影刀 RPA plans](https://www.yingdao.com/buy/) & [enterprise](https://www.yingdao.com/encyclopedia/detail?uuid=987893237067911168), [Firecrawl](https://www.firecrawl.dev/pricing), [ParseHub](https://www.parsehub.com/pricing), [WebHarvy](https://www.webharvy.com/buy-fs.html), [EasySpider](https://github.com/NaiboWang/EasySpider). Seitti is Alpha, packaged for Windows x64.

<a name="screenshots"></a>

## Screenshots

### AI workbench

![AI workbench](docs/screenshots/ai-workbench.png)

Describe a task in natural language or paste a URL / cURL, with skill and model selection.

### Template center

![Template center](docs/screenshots/template-center.png)

Filter by industry and engine (Scrapy / Playwright / auto), then fill parameters and click “立即使用” (Use now):

![Template detail](docs/screenshots/template-detail.png)

### Task center

![Task center](docs/screenshots/task-center.png)

Overview, scheduled tasks, collected data, and run monitoring tabs with status and host resource usage.

### Extensions

![Extensions MCP market](docs/screenshots/extensions-market.png)

Browse, filter by category and source, and install MCP servers and skills.

### Resource directory & toolbox

![Resource directory](docs/screenshots/resources-directory.png)

Curated directory of frameworks, browser automation, HTTP clients, and RE tools, plus a local-only JSON toolbox:

![JSON toolbox](docs/screenshots/tools-json.png)

<a name="build"></a>

## Build from source

Requirements: Windows 10/11 x64, [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/), Rust, Node.js, Microsoft C++ build tools; Python for optional runtimes (see [runtime requirements](engines/playwright/python/requirements-runtime.txt)).

```powershell
git clone https://github.com/fishsoup1/Seitti.git
cd Seitti
npm ci
npm run build
cargo build --release --locked --bin opensilk
.\target\release\opensilk.exe
```

The binary keeps the internal name `opensilk.exe`.

## Docs

- [FAQ](docs/FAQ.md) · [System changes](docs/SYSTEM_CHANGES.md) · [Project boundaries](docs/WHAT_SEITTI_WONT_DO.md) · [Trademark](TRADEMARK.md)
- [Contributing](CONTRIBUTING.md) · [Project layout](docs/PROJECT_LAYOUT.md) · [Design system](docs/DESIGN_SYSTEM.md) · [OSS licenses](docs/OSS_LICENSES.md)

## License

Original code is licensed under [AGPL-3.0-only](LICENSE); third-party components remain under their own licenses (see [NOTICE](NOTICE)).
