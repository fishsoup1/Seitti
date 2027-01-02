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
| **Runtime speed** (internal scrape; idle RAM) | Warm internal 10-page scrape **0.61 s** (incl. **0.21 s** robots); Scrapy path **5.60 s** / default **7.75 s**; browser-free; idle **677 MB** | Self-reported scrape **36–37 s**; idle **726 MB** | Not run; idle **748 MB** | Script internal **0.77 s** (warm run); idle **674 MB** | Scrape subprocess **2.87 s**; runs locally | Not run (cloud-run); idle **548 MB** | Not run; embedded browser idle **~1.4 GB** | Engine internal **16.57 s**; idle **432 MB** |
| **Execution speed** (10 pages scrape+clean+export) | Warm **0.75 s** / cold **1.52 s** (matched scope below); Scrapy path **6.59 s** | **49.37 s** (GUI local scrape+export) | Not benchmarked (mandatory login) | Warm **1.37 s**; cold start **22.18 s** (matched scope below) | **3.05 s** (Local CLI 10-conc) | Not benchmarked (login, cloud-run) | Not benchmarked (cold start only) | **35.12 s** (headless-less executor) |
| **Account & data** | No account, local SQLite only | Login required; local tasks on device | Mandatory login, encrypted config sync | Mandatory login client | Local: fully local, no key; Cloud: API key | Vendor cloud, free projects public | Local storage, online activation | Pure local folders |
| **AI cost** | Zero tokens after AI compiles flow | Quota/plan based | Built-in detection, no token fee | AI points billing | Local: self-managed model; Cloud: LLM extraction credits | Rule-based, no built-in LLM | Optional local Ollama / cloud LLM | Rule-flow based |
| **API & scheduling** | Local HTTP API / CLI / MCP / cron all free (API off by default) | Local cron from Personal; API/MCP tier-gated | Cron from 1 min + API/Webhook | Full API Enterprise only | API / MCP is the core | Cron & API from Standard | Scheduled tasks + file/DB export | Standalone CLI execution |

### Local benchmark: cold start and 10-page end-to-end run

- **Task**: `https://quotes.toscrape.com/page/1/` through `/page/10/` (10 pages, 100 quotes) → extract quote text and author → uniform cleaning (curly quotes to straight quotes, collapse whitespace, dedupe by `(quote, author)`, add `id` and `chars`) → write `utf-8-sig` CSV and read back **100 unique rows**.
- **Environment**: 2027-01-02, Intel Core i5-12600KF (16 logical cores), 32 GB RAM, Windows x64. Cold start = kill all processes of the target app, relaunch from scratch, and measure time until the main window is visible (median of 3 runs; Seitti uses median of 5 fresh-workspace GUI runs). Idle RAM = sum of working sets across the process tree after 5 s idle (WebHarvy varied 908–1,933 MB).

| Product (version / mode) | Cold start window visible (median) | End-to-end median (range) | External clean + readback | Data check | Timing scope |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **影刀 RPA** 6.4.22 (warm Python snippet) | 7.85 s | **1.37 s** (1.20–1.62 s, 5 runs) | 2.9 ms | 100/100 unique in 5/5 | Already-warm Studio click Run → Python block (raw `urllib`, 10 threads) writes native CSV → same external cleaner to CSV + readback (incl. Studio scheduling overhead; no robots precheck or SQLite ingest) |
| **影刀 RPA** 6.4.22 (full cold start) | 7.85 s | **22.18 s** (20.09–40.77 s, 3 runs) | 2.9 ms | 100/100 unique in 3/3 | 0 processes → cold launch console (UI interactive at 11.1 s) → open Studio canvas (ready at 15.2 s cumulative) → click Run → native CSV → same clean + readback |
| **Firecrawl Local** v0.1.1 | CLI start 43 ms | **3.05 s** (2.66–7.43 s, 5 runs) | 180.5 ms | 100/100 unique in 5/5 | CLI subprocess launch → `--format rawHtml --concurrency 10 --browser never` → parse, clean, export CSV |
| **Seitti** (native Rust `--engine native`, warm resident) | **1.44 s** (GUI); resident Rust process ready | **0.75 s** (0.66–0.88 s, 7 runs) | 2.9 ms | 100/100 unique in 7/7 | Resident Rust process calling official `run_task_cli` → concurrent fetch (incl. robots precheck) → official SQLite ingest → same cleaner to CSV + readback (no process startup) |
| **Seitti** (native Rust `--engine native`, cold CLI) | **1.44 s** (GUI); fresh process per run | **1.52 s** (1.10–1.87 s, 7 runs) | 2.9 ms | 100/100 unique in 7/7 | Fresh `opensilk-cli run` per round → Rust concurrent fetch (incl. robots precheck) → official SQLite ingest → same cleaner to CSV + readback (incl. cold process start) |
| **EasySpider** 0.6.5 | 2.75 s (GUI) | **35.12 s** (33.34–38.29 s, 3 runs) | 8.0 ms | 100/100 unique in 3/3 | Official non-GUI executor launch → browser-automation scrape to native CSV → external uniform clean |
| **八爪鱼国内版** 10.2.1 (Free) | 6.68 s (GUI) | **49.37 s** (47.02–50.54 s, 3 runs) | 3.1 ms | 100 native rows, 0 dup in 3/3 | Local start in task list → embedded browser scrape (self-reported 36–37 s) → GUI export native CSV → external clean |
| **后羿采集器** / **ParseHub** / **WebHarvy** | 8.60 s / 0.99 s / 15.01 s | End-to-end not benchmarked | — | — | Free tiers of 后羿采集器 and ParseHub require account login (user credentials not entered); WebHarvy trial cold-start only |

### Memory footprint (measured separately from speed, matched cold/warm conditions)

| Product & scope | Idle baseline (tree Working Set) | Task run peak Working Set | Process model & scope notes |
| :--- | :--- | :--- | :--- |
| **Seitti** native Rust engine · cold-start CLI | Fresh process per run (no baseline) | **22.4 MB** (median of 5, range 22.16–22.45 MB) | **1 Rust process, 0 child processes**; exact kernel `PeakWorkingSetSize`, incl. robots precheck, fetch and SQLite ingest |
| **Seitti** native Rust engine · resident HTTP (`serve`) | **12.8 MB** (single process) | **22.4 MB** (median of successful runs, range 22.0–22.6 MB) | Single `opensilk-cli serve` process; Working Set sampled at 20 ms (peak Private Bytes ~7 MB) |
| **影刀 RPA** · warm run (console + Studio open) | **1,701.7 MB** (19 processes; Private Bytes 1,247 MB) | **1,809.7 MB** (median of 5 run peaks, 1,715.7–1,818.5 MB) | Sum of Working Sets across 影刀 process tree (25 ms sampling): includes Shell/Studio host `ShadowBot.Shell.exe` (~623 MB), built-in AI process `opencode.exe` (~320 MB), embedded browsers and Cef subprocesses; **the Python runtime actually executing the script peaks at only ~58.7 MB** |
| **影刀 RPA** · full cold start (0 processes → CSV) | 0 processes | **1,681.6 MB** (2 runs: 1,848.1 / 1,515.1 MB) | Max simultaneous sum of tree Working Sets during cold boot to CSV (30 ms sampling), peak 11–20 processes |

- Memory metric note: summing Working Sets across a process tree counts shared DLL pages once per process (standard desktop multi-process footprint convention); Private Bytes are listed alongside where relevant. The `677 MB / 674 MB` figures in the runtime row above are idle memory with **only the main window open**; opening 影刀's Studio raises its tree baseline to **~1.70 GB**. Seitti's 22.4 MB is the pure Rust engine process alone (CLI or `serve`, without the desktop GUI shell; the full desktop workbench idles at 677 MB) — do not cross-compare across different host forms.

Read-the-table notes (timing scope kept explicit):

- **Strictly matched conditions between Seitti and 影刀**: warm-to-warm (runtimes already up, trigger → clean CSV readback of 100 unique rows) is **0.75 s vs 1.37 s**; cold-to-cold (0 processes → CSV cleaned, written and verified) is **1.52 s vs 22.18 s**. The compared scopes do different jobs: 影刀 runs a bare Python code block inside Studio (script body 0.80 s, Studio dispatch overhead ~0.57 s), whereas Seitti runs a full scraping engine task (robots precheck, CSS extraction and official SQLite ingest). Also, a local unsynced 影刀 app **cannot** be run from the console or CLI — the console calls cloud `runningDetailByAppId` which returns "app not found" (measured `apiCode 4091`); only in-Studio debug runs execute locally without sync. Console logs show a `dailyLimit=5` quota gate for formal runs (not triggered by Studio debug runs in our 8 runs). **ParseHub's 0.99 s is only its pre-login shell window visible**, whereas Seitti's 1.44 s is a full local workbench window; 八爪鱼 49.37 s is GUI local scrape + export, and EasySpider / Firecrawl Local include their own executor startup. Seitti's cold-CLI scope was also measured in a second 7-run batch at 1.12 s (combined 14-run median **1.33 s**).
- **Seitti's native Rust static engine (`--engine native`) removes Python cold import and Python subprocess overhead**: HTTP (reqwest with Windows native Schannel TLS + HTTP/2 connection reuse), HTML/CSS extraction (scraper), robots.txt precheck (Allow/Disallow honored; 401/403 disallowed; 404/other allowed per RFC 9309) and official SQLite ingest all run inside the Rust process with no Python dependency. Scrapy end-to-end is **6.59 s** (default AutoThrottle 8.69 s), versus native **0.75 s** warm-resident and **1.52 s** cold-CLI (1.12 s median in a second batch). In the warm resident process, engine-internal time is **0.61 s** (robots precheck on a warm connection 0.21 s + 10 pages multiplexed over HTTP/2 in ~0.39 s), reaching 0.75 s after SQLite ingest and external clean/readback; cold-start adds mostly first-handshake round trips from a fresh process. Pass `--engine native` for static tasks; dynamic/browser steps still use Scrapy / Playwright. A local TUN proxy resolves domains to fake-IPs, so tests passed `--allow-private`.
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
