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

Covers **desktop scrapers** (Octoparse, Houyi, ParseHub, WebHarvy, EasySpider), **general RPA** (Yingdao), and **scraping services/tools** (Firecrawl). Seitti's edge: open-source free with no quotas, offline-ready without login, shortest startup path, browserless HTTP scraping, and a desktop workbench with built-in local HTTP API/CLI/MCP.

| Dimension | **Seitti** | Octoparse | Houyi | Yingdao RPA | Firecrawl | ParseHub | WebHarvy | EasySpider |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Type** | OSS desktop workbench | Commercial scraper | Commercial scraper | General RPA | Scraping API/CLI | Desktop builder, cloud run | Paid desktop scraper | OSS desktop scraper |
| **Price** | Free (AGPL-3.0) | $19–$299/mo | From ¥89/mo (free tier) | Closed (free non-commercial) | Cloud from $19/mo | $189–$599/mo | $99 one-time (1 yr updates) | Free (AGPL-3.0) |
| **Free limits** | No task/row caps | 10 tasks, 2,000 rows/mo | 100 tasks, 1 device online | Monthly renewal, no API | 1,000 credits/mo | 200 pages/run, public | 15-day trial | None |
| **App launch speed** | Instant portable open, no login | Login to load plan | Login + cloud task sync | Login + load Studio/Robot | No desktop app (CLI instant) | Client login & project sync | Fast local open, no login | Direct open, no login |
| **Runtime speed** | Browserless HTTP; light Rust core | Embedded browser, plan-gated concurrency | Chrome-engine driven, concurrent | Step-by-step UI driving overhead | Cloud rendering, zero local load | Cloud rendering offloads local | Local embedded browser | Browser automation steps |
| **Execution speed** | Self-controlled concurrency, unmetered | 2 local runs free; 3× paid boost | 3 boost engines free (up to 10× claimed) | Page-paced; multi-robot needs Enterprise | Cloud browsers 2–100, 10/min+ | Free ~5 pages/min, queued | Local runs, no cloud throttle | Bounded by browser resources |
| **Data & account** | No account, local SQLite | Account-tied plan | Mandatory account, cloud task sync | Mandatory account | Key for Cloud API | Vendor cloud; public free projects | Local, online activation | Local folders |
| **AI cost** | Zero tokens on batch runs | AI credits/quotas | Built-in smart detection | AI points (100 pts = ¥1) | Extra credits for LLM | Rule-based | Optional local/cloud LLM | Rule-based |
| **Templates & code** | 1,994 templates + Python import | Template gallery (plan-gated) | Smart detect + flowchart | App market (limits on shared) | Markdown/JSON output | Point-click only | Point-click, strong export | Sample import |
| **API & schedule** | Free local HTTP API/CLI/MCP + cron | Tier-gated API/MCP | 1-min min cron + API/Webhook | Full API Enterprise only | API/MCP core | From $189/mo | File/DB exports | CLI |

> Sources (checked 2027-01): [Octoparse](https://www.octoparse.com/pricing) & [limits](https://helpcenter.octoparse.com/en/articles/6471103-compare-all-octoparse-plans), [Houyi pricing](https://www.houyicaiji.com/?type=pricing), [Yingdao plans](https://www.yingdao.com/buy/) & [AI quota](https://www.yingdao.com/yddoc/rpa/zh-CN/981491111123689472), [Firecrawl](https://www.firecrawl.dev/pricing), [ParseHub](https://www.parsehub.com/pricing), [WebHarvy](https://www.webharvy.com/buy-fs.html), [EasySpider](https://github.com/NaiboWang/EasySpider). Houyi's "10×" is vendor-claimed; app launch speed is compared by startup chain (login/cloud-sync/runtime loading vs instant open), not a fixed ms benchmark. Seitti is Alpha, packaged for Windows x64.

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
