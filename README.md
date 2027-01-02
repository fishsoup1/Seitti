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
  <a href="#compare">Comparison</a> ·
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

## Comparison

- **Free, unmetered**: Open source with no accounts, task caps, or row quotas.
- **Local-only data**: Zero telemetry; everything stays in `opensilk.sqlite`.
- **Zero-token runtime**: AI drafts/repairs flows; Scrapy / Playwright run batches deterministically.
- **Built-in local interfaces**: Loopback HTTP API (OpenAPI), CLI, and MCP—opt-in, no external DB.

| Dimension | **Seitti** | Octoparse | Firecrawl | Apify | Scrapy | Playwright |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Type** | Desktop scraping workbench | Commercial desktop app | Scraping API / CLI | Cloud actor platform | Async crawler framework | Browser automation lib |
| **License** | AGPL-3.0 | Proprietary | Core AGPL-3.0 | Closed platform / OSS SDK | BSD | Apache-2.0 |
| **Pricing** | Free | $19–$299/mo subscriptions | Per-page credits, from $19/mo | CU $0.13–$0.20 per GB·h | Free | Free |
| **Free tier** | Unlimited tasks & rows | 10 tasks; 2,000 template/AI rows/mo | 1,000 credits/mo | $5 usage/mo hard cap | Unlimited | Unlimited |
| **Static speed** | Direct HTTP concurrency, no cloud queue | Local concurrency 2 on free; 3× boost paid | Cloud browsers 2–100; rate limits 10/min up | Cloud runs 5–256, billed by RAM | Pure async HTTP, top throughput | Browser overhead on static pages |
| **Dynamic speed** | Local Playwright concurrency you control | Unlimited local runs from Standard | Rendering uses cloud browser quota | Capped by cloud concurrency & RAM | Not built in; needs driver | Real browser rendering, RAM-bound |
| **AI cost** | Zero tokens at batch runtime | AI / Browser Use use credits | LLM extraction costs extra credits | Billed by CU time or events | DIY LLM integration | DIY LLM integration |
| **Data ownership** | Local SQLite, no account | Local tasks local; cloud needs account | Cloud API on its servers | Datasets in Apify cloud by default | Self-managed | Self-managed |
| **Templates** | 1,994 templates + picker + Python import | Template gallery (plan-gated) | Markdown / JSON output | Actor Store (some paid) | Code reuse | None |
| **Local API / MCP** | Built in, free, loopback-only | MCP/API counts against plan | Core product (metered in cloud) | Cloud-first APIs | DIY wrapper | DIY wrapper |

> Competitor figures checked 2027-01: [Octoparse pricing](https://www.octoparse.com/pricing) & [plan limits](https://helpcenter.octoparse.com/en/articles/6471103-compare-all-octoparse-plans), [Firecrawl pricing](https://www.firecrawl.dev/pricing) (browser concurrency 2/5/25/50/100; `/scrape` rate limits 10/100/500 per min and up), [Apify pricing](https://apify.com/pricing) (concurrency 5/32/128/256; 1 CU = 1 GB RAM for 1 hour). Real-world speed depends on target rate limits and local hardware, so no fixed multiplier benchmarks are claimed. Seitti is Alpha, officially packaged for Windows x64.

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
