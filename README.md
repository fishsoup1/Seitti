<p align="center">
  <img src="docs/brand/seitti-brand-hero.png" alt="Seitti approved brand showcase" width="720">
</p>

<h1 align="center">Seitti</h1>
<p align="center"><strong>From web pages to inspectable data workflows.</strong></p>
<p align="center">A local-first, source-available workbench for visual web scraping, browser automation, and AI-assisted development. Built with Rust and Tauri.</p>

<p align="center">
  <strong>AI and developer tools</strong>: <a href="https://github.com/topics/codex">codex</a> · <a href="https://github.com/topics/antigravity">antigravity</a> · <a href="https://github.com/topics/deepseek">deepseek</a> · <a href="https://github.com/topics/ai-agents">ai-agents</a> · <a href="https://github.com/topics/ai-coding">ai-coding</a> · <a href="https://github.com/topics/developer-tools">developer-tools</a><br>
  <strong>Collection</strong>: <a href="https://github.com/topics/web-scraping">web-scraping</a> · <a href="https://github.com/topics/browser-automation">browser-automation</a> · <a href="https://github.com/topics/data-extraction">data-extraction</a> · <a href="https://github.com/topics/scrapy">scrapy</a> · <a href="https://github.com/topics/playwright">playwright</a> · <a href="https://github.com/topics/workflow-automation">workflow-automation</a><br>
  <strong>Stack and platform</strong>: <a href="https://github.com/topics/rust">rust</a> · <a href="https://github.com/topics/tauri">tauri</a> · <a href="https://github.com/topics/python">python</a> · <a href="https://github.com/topics/desktop-app">desktop-app</a> · <a href="https://github.com/topics/windows">windows</a>
</p>

<p align="center">
  <a href="#project-status"><img src="https://img.shields.io/badge/status-alpha-D97706?style=flat-square" alt="Alpha"></a>
  <img src="https://img.shields.io/badge/Rust-core-CE422B?style=flat-square&logo=rust" alt="Rust">
  <img src="https://img.shields.io/badge/Tauri-2-24C8DB?style=flat-square&logo=tauri" alt="Tauri 2">
  <img src="https://img.shields.io/badge/platform-Windows%20x64-3979D1?style=flat-square" alt="Windows x64">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MITNC--1.0-B45309?style=flat-square" alt="MITNC-1.0"></a>
</p>

<p align="center">
  <a href="#features">Features</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#getting-started">Getting started</a> ·
  <a href="#roadmap">Roadmap</a> ·
  <a href="https://github.com/fishsoup1/Seitti/issues">Feedback</a> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

---

## Why Seitti?

Web collection often involves more than extracting a table. You need to design a workflow, inspect how it runs, troubleshoot failures, and make sense of the results.

Seitti brings those stages into a single desktop workspace. It is designed for both visual collection and code-based automation: start with a page, inspect the underlying workflow, run it locally, and review the collected data without moving between a collection of disconnected tools.

## Features

| Workspace | What it brings together |
| :--- | :--- |
| **Visual collection** | Page inspection, element selection, workflow steps, field mapping, and sample previews. |
| **Code tasks** | Import Python collection and automation projects using a declared task format; manage them through the same task center. |
| **Code canvas** | Explore collection logic as a visual graph and inspect code relationships. |
| **Task center & monitoring** | Local task organization, scheduling, execution state, logs, and run evidence. |
| **Data center** | Inspect collected rows, compare batches, review data quality, and export results. |
| **AI assistance** | Model connections, collection drafts, and local project knowledge to help develop and review tasks. |
| **Extensions** | A foundation for local Skills and MCP declarations, with explicit review and approval boundaries. |

These are areas represented in the Alpha source. Advanced integrations and some workflows are still under development; see [project status](#project-status).

## Speed & performance

- Static Scrapy tasks default to 2 concurrent requests per task, configurable from 1 to 16 ([static driver](src/scrapy_live_driver.py)). RAM, CPU, and remaining memory inform warn-only task-concurrency advice ([memory guard](src/memory_guard.rs), [runner advice](src/live_runner.rs)).
- The [local 101-endpoint mock](engines/scrapy/python/opensilk_phase2_worker/mock_site.py) is an isolated functional test, not a whole-machine throughput benchmark. Reproducible end-to-end performance measurements for the Alpha are still pending.

## Architecture

```mermaid
flowchart LR
    A["Visual editor"] --> D["Task center"]
    B["Imported code"] --> D
    C["AI-assisted draft"] --> D
    D --> E["Rust host / scheduler"]
    E --> F["Browser / HTTP runtime"]
    F --> G["Local results / SQLite"]
    F --> H["Monitoring / logs"]
    G --> I["Review / export"]
```

The Rust/Tauri desktop host coordinates task execution and local storage. A React/TypeScript workbench handles interaction, while Python-based runtimes support browser and HTTP collection paths.

| Layer | Technology |
| :--- | :--- |
| Desktop & orchestration | Rust, Tauri 2, WebView2 |
| Workbench | React, TypeScript |
| Collection runtimes | Python, Playwright, Scrapy |
| Local persistence | SQLite |

## Getting started

**Current target:** Windows 10/11 (x64). Install the [Tauri prerequisites for Windows](https://v2.tauri.app/start/prerequisites/), Rust, Node.js/npm, and the Microsoft C++ build tools. Python is required for optional collection runtimes.

```powershell
git clone https://github.com/fishsoup1/Seitti.git
cd Seitti
npm ci
npm run build
npm run license:check
cargo build --release --locked --bin opensilk
.\target\release\opensilk.exe
```

The binary retains the internal name `opensilk.exe` for compatibility. This is a source preview, not a packaged installer. Optional runtime dependencies are managed separately; see [runtime dependencies](engines/playwright/python/requirements-runtime.txt).

## Project status

Seitti is in public **Alpha**. The initial source snapshot passed TypeScript checking, style and license checks, a frontend build, eight selected frontend tests, and an offline Rust release-profile check. A full Windows desktop acceptance and installer release are not yet complete.

The public source snapshot excludes development history, collected data, local configuration, logs, generated artifacts, unverified third-party logos and favicons, and unlicensed external skill/persona assets. Template preview data is withheld pending review. No embedded OAuth client credentials are shipped; optional Antigravity OAuth refresh requires a locally authorized client configured via `SEITTI_AGY_OAUTH_CLIENT_ID` and `SEITTI_AGY_OAUTH_CLIENT_SECRET`. Otherwise, renew expired sessions in the official client. Never commit credentials.

## Roadmap

- [ ] Complete end-to-end visual workflow and Windows desktop regression coverage.
- [ ] Expand code-task runtime compatibility and verify long-running collection recovery.
- [ ] Improve the code canvas, data-quality diagnostics, and task monitoring.
- [ ] Extend the local Skills/MCP ecosystem and verify external integrations.
- [ ] Publish a reproducible Windows release after installer acceptance.

These are development directions, not release guarantees. The mixed-cleaning V2 field-template import is a known open issue.

## Contributors

| Contributor | Role / Models |
| :--- | :--- |
| [fishsoup1](https://github.com/fishsoup1) | Project creator, maintainer and product direction |
| **OpenAI (ChatGPT)** | GPT-6.2 Astra, GPT-6.3 Astra |
| **Google Gemini** | Gemini 4 Neon, Gemini 4 Carbon |
| **DeepSeek** | DeepSeek V4.1 Flash 1017, DeepSeek V4.1 Flash 1214 |
| **Moonshot AI (Kimi)** | Kimi K3.2 Flash |

AI-assisted development credit is recorded in [ACKNOWLEDGEMENTS.md](ACKNOWLEDGEMENTS.md); model labels are recorded by the maintainer; these credits describe the use of AI tools, not official participation, ownership, affiliation or endorsement by the AI model providers named here.

## Contributing

Feedback, reproducible bug reports, documentation improvements, and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) and [Project layout](docs/PROJECT_LAYOUT.md).

- Open an [issue](https://github.com/fishsoup1/Seitti/issues) for a bug or feature proposal.
- Include your OS, build version, and minimal steps to reproduce a problem.
- Use public or explicitly authorized test data; redact tokens, private URLs, and personal information.
- Review [design conventions](docs/DESIGN_SYSTEM.md) and the [dependency license inventory](docs/OSS_LICENSES.md) before introducing changes.

## License

Seitti's original materials, to the extent the maintainer holds the right to relicense them, are distributed under [MIT + NO CLAUDE 1.0 (MITNC-1.0)](LICENSE) from this license change. This is a source-available license, not an OSI-approved open-source license. Earlier versions retain their rights under the [historical license](https://github.com/fishsoup1/Seitti/blob/bd9054e1c1c2746b2c4240260ed18be9abf56bfd/LICENSE). Third-party materials and notices remain under their respective licenses; see [NOTICE](NOTICE) and [OSS licenses](docs/OSS_LICENSES.md). The license does not withdraw any rights already granted under earlier releases.

See [Acknowledgements](ACKNOWLEDGEMENTS.md) for AI-assisted development and design collaboration.

<p align="center"><sub>Built for developers and data practitioners who want to understand every step of a workflow.</sub></p>
