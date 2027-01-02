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

Covers **desktop scrapers** (八爪鱼, 后羿采集器, ParseHub, WebHarvy, EasySpider), **general RPA** (影刀 RPA), and **scraping API/CLI** (Firecrawl). Chinese products are listed with their **domestic China plans and CNY pricing** (checked 2027-01); brand names are kept as-is. Only the **Seitti column is measured on our own machine** — competitors were not installed and benchmarked locally, so their speed/limit figures come from official published specs, with no invented multipliers.

| Dimension | **Seitti** | 八爪鱼 | 后羿采集器 | 影刀 RPA | Firecrawl | ParseHub | WebHarvy | EasySpider |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Type** | OSS desktop workbench | Desktop scraper | Desktop scraper | General RPA (not scraper-only) | Scraping API/CLI | Desktop builder, cloud run | Paid desktop scraper | OSS desktop scraper |
| **Price (CN domestic first)** | Free (AGPL-3.0) | Personal ¥79/mo (¥599/yr); Team ¥359/mo | Pro ¥89/mo (¥699/yr) | Startup ¥499/mo; Enterprise ¥59,800/5 seats/yr | Cloud Hobby $19/mo ($16/mo billed yearly); core AGPL-3.0 | Standard $189/mo; Professional $599/mo | $99 one-time (1 yr updates) | Free (AGPL-3.0) |
| **Free tier / trial** | No task, row, or credit caps | 100 saved tasks; 2 local concurrent; 50k rows/mo export (manual only); no local cron | 100 tasks, 1 client device online; unlimited export rows/formats | Community: personal non-commercial, monthly renewal, no API; shared apps 10 min/run, 30 min/day | 1,000 credits/mo; 2 cloud browsers; `/scrape` 10 req/min | 200 pages/run, 5 public projects, 14-day retention, no cron | 15-day trial | None |
| **App launch speed** | **Measured window 1.44 s, UI ready 1.51 s** (median); no login | Client login + plan/template load | Client login + cloud task sync | Login + load Studio/Robot runtime | No desktop GUI (CLI starts directly) | Client login + cloud project sync | Direct local open (online activation) | Direct local open |
| **Runtime speed** | Static pages use Scrapy without a browser, zero runtime tokens; GUI idle process tree measured **677 MB** | Browser-driven collection; concurrency gated by plan | Chrome-engine driven; 3 boost engines free (up to 10× vendor-claimed) | Step-by-step browser UI driving overhead | Cloud browser rendering, zero local load (self-host needs Docker+Redis+PG) | Runs on ParseHub cloud servers; local UI only | Local embedded browser; supports local Ollama LLM | Local browser automation steps |
| **Execution speed (10 pages end-to-end)** | **Measured 18.14 s @ 10 conc**, 25.92 s @ 5 conc, 80.78 s sequential (scrape+clean+export) | Local concurrency: 2 free / 3 Personal; no local boost on free tier | Min cron interval 1 min; bounded by Chrome engine & local CPU/RAM | Page-paced and step-paced; multi-robot concurrency needs Enterprise | Cloud concurrency 2–100 by tier; Hobby 100 req/min | Official free example ~5 pages/min (~40 min for 200 pages), queued | Local runs, no cloud rate cap | Bounded by local browser process resources |
| **Account & data** | No account system; tasks/data stay in local SQLite | Account-bound; local tasks on device, cloud features online | Mandatory login; task configs encrypted & synced to cloud (results local) | Mandatory login client | Cloud API key required; self-host fully local | Vendor cloud; free projects public | Local storage, online license activation | Pure local folders |
| **AI cost** | AI builds/compiles flow; batch & scheduled runs use zero tokens | AI features tied to quotas/plans | Built-in smart rule detection, no token billing | AI points (100 points = ¥1) | LLM/JSON extraction costs extra credits | Rule-based, no built-in LLM extraction | Optional local LLM (Ollama) or cloud LLM | Rule-flow based |
| **Templates & code** | 1,994 built-in templates + Python project import + visual canvas | Template gallery (partly plan-gated) | Smart detection + flowchart builder | App market (community shared-app time limits) | Markdown / JSON output | Point-click only, no code import | Point-click, strong DB export | Sample import, no online template market |
| **API & scheduling** | Local HTTP API / CLI / MCP / cron all free (API off by default) | Local cron from Personal (1 concurrent); API/MCP tier-gated | Cron from 1-min interval + RESTful API / Webhook | Full API Enterprise only | API / MCP is the core product | Cron & API from Standard $189/mo | Scheduled tasks + file/DB export | Standalone CLI execution |

### Benchmark: 10 pages scraped → cleaned → exported

- **Target & scale**: `https://quotes.toscrape.com/page/1/` through `/page/10/` — 10 pages, 100 quotes total.
- **Environment**: 2027-01-02, Intel Core i5-12600KF (16 logical cores), 32 GB RAM, Windows x64; locally built `opensilk-cli.exe` (SHA-256 prefix `dc41045d0183c9c4`) and `opensilk.exe` (`ca369a5c77d9f264`). Because a local TUN proxy resolves domains to fake-IPs in a reserved range, tests passed the official `--allow-private` flag (the target's `robots.txt` returns 404, treated as allowed).
- **End-to-end scope**: timer starts before launching the first batch of CLI subprocesses (includes per-process cold start, network requests, Scrapy extraction, and SQLite writes) and stops only after all 10 pages finish, JSON files are loaded and cleaned (strip curly quotes, collapse whitespace, dedupe by `(quote, author)`, add `id`/`chars`/`source_page`), written to UTF-8-BOM CSV (14,654 B) and JSON (23,711 B), and read back with a 100-row assertion. Each page used an isolated workspace; command per page is equivalent to `opensilk-cli.exe scrape <page_url> --engine scrapy --item-selector .quote --fields '{"text":".text","author":".author"}' --allow-private --workspace <ws> --out <out.json>`.

| Concurrency | Median end-to-end time | Measured range (rounds) | Clean + export time | Data check |
| :--- | :--- | :--- | :--- | :--- |
| **10 processes** | **18.14 s** | 18.05–24.72 s (3 rounds) | 9.4–14.6 ms | All 8 rounds exported 100/100 unique rows |
| **5 processes** | **25.92 s** | 23.12–36.20 s (3 rounds) | 11.0–34.4 ms | Same |
| **1 (sequential)** | **80.78 s** | 73.81–87.74 s (2 rounds) | 11.7–13.4 ms | Same |

Extra measured details: Seitti's own engine `duration_ms` per single page had medians of 6.29 s (1 conc), 10.61 s (5 conc), and 15.24 s (10 conc) — fixed per-run pipeline overhead plus CPU/network contention across 10 Python processes prevents 10× linear speedup, while pure cleaning + file export takes only **12.8 ms (median)**. Desktop GUI cold start over 5 fresh workspaces: median window visible **1.44 s** (1.34–1.60 s), main UI DOM ready **1.51 s** (1.38–1.62 s), idle process-tree working set **677 MB** (602–846 MB, including WebView2). Competitor sources: [八爪鱼 plans](https://www.bazhuayu.com/plan?b) & [plan limits](https://www.bazhuayu.com/docs/zh/product/pricing/plans), [后羿采集器 pricing](https://www.houyicaiji.com/?type=pricing), [影刀 RPA plans](https://www.yingdao.com/buy/) & [enterprise tier](https://www.yingdao.com/encyclopedia/detail?uuid=987893237067911168), [Firecrawl](https://www.firecrawl.dev/pricing), [ParseHub](https://www.parsehub.com/pricing), [WebHarvy](https://www.webharvy.com/buy-fs.html), [EasySpider](https://github.com/NaiboWang/EasySpider). Seitti is Alpha, packaged for Windows x64.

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
