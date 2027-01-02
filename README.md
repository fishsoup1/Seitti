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

- **No subscriptions, no quotas**: No accounts, paywalls, saved-task limits, or per-row charges. Templates and local scheduling work out of the box.
- **Data stays on your machine**: No project server or telemetry. Configs, logs, and results live in local `opensilk.sqlite`. Bring your own model key for AI—or skip AI entirely.
- **AI drafts, deterministic engines run**: AI helps create and debug workflows; batch and scheduled runs execute on Scrapy / Playwright with zero token spend at runtime.
- **Desktop workbench + local API in one**: Visual selection, templates, and Python imports on one side; a built-in localhost HTTP API (`/v1` with OpenAPI), CLI, and MCP on the other—opt-in, with no Node, Docker, or external database required.

| Dimension | **Seitti** | Octoparse | Firecrawl | Scrapy / Playwright |
| :--- | :--- | :--- | :--- | :--- |
| **Form factor** | Open-source desktop workbench: visual selection + templates + AI + Python projects | Closed-source commercial desktop client: workflows, templates, AI assistant | Developer scraping API / CLI (plus Firecrawl Local CLI); no desktop GUI | Code frameworks only, no GUI |
| **License & cost** | Fully open source (AGPL-3.0); no plans, task caps, or row quotas | Commercial subscription ($19–$299/mo tiers); free plan caps 10 saved tasks, 2,000 rows/mo for templates/AI/MCP/API, and export limits | Core AGPL open source; Cloud API meters credits per page (~1,000 pages/mo free, paid from $19/mo); LLM/JSON extraction costs extra credits | Open source (BSD / Apache-2.0) |
| **Data & accounts** | No accounts, telemetry, or vendor server; everything in local `opensilk.sqlite` | Custom desktop tasks run locally; template/AI/API quotas and cloud runs depend on account plans | Cloud API processes data on its servers; full self-host server needs Docker, Redis, PostgreSQL, etc. | Fully local, but storage, dedup, and scheduling are DIY |
| **AI runtime cost** | AI generates the workflow; deterministic engines run batches with zero token usage | AI assistant, Browser Use, etc. consume quotas or credits | Cloud AI extraction consumes extra credits per page | Integrate and pay an LLM provider yourself |
| **Templates & code** | 1,994 built-in templates + field picking + import Python projects and code canvas | Template gallery + workflow editor (subject to plan rules) | Outputs LLM-ready Markdown / JSON, not Python scraper project management | No built-in template center; code-based reuse |
| **Local API / MCP** | Built-in `serve` HTTP server, CLI, and MCP bound to `127.0.0.1` (opt-in) with OpenAPI spec; unmetered | MCP / API calls count against plan rows and credit rules | API / MCP / CLI at the core; cloud metered in credits | Wrap your own web service |

> Competitor details checked in 2027-01 against [Octoparse pricing](https://www.octoparse.com/pricing), [Firecrawl GitHub](https://github.com/firecrawl/firecrawl), and [Firecrawl pricing](https://www.firecrawl.dev/pricing); plans and quotas may change. Seitti is currently Alpha, ships official Windows x64 builds only, and does not offer hosted cloud scraping or native macOS/Linux packages.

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
