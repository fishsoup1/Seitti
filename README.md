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
