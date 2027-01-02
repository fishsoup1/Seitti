<p align="center">
  <img src="docs/brand/seitti-brand-hero.png" alt="Seitti approved brand showcase" width="720">
</p>

<h1 align="center">Seitti</h1>
<p align="center"><strong>From web pages to inspectable data workflows.</strong></p>
<p align="center">A local-first, open-source workbench for visual web scraping, browser automation, and AI-assisted development. Built with Rust and Tauri.</p>

<p align="center">
  <strong>AI and developer tools</strong>: <a href="https://github.com/topics/codex">codex</a> · <a href="https://github.com/topics/antigravity">antigravity</a> · <a href="https://github.com/topics/deepseek">deepseek</a> · <a href="https://github.com/topics/ai-agents">ai-agents</a> · <a href="https://github.com/topics/ai-coding">ai-coding</a> · <a href="https://github.com/topics/developer-tools">developer-tools</a><br>
  <strong>Collection</strong>: <a href="https://github.com/topics/web-scraping">web-scraping</a> · <a href="https://github.com/topics/browser-automation">browser-automation</a> · <a href="https://github.com/topics/data-extraction">data-extraction</a> · <a href="https://github.com/topics/scrapy">scrapy</a> · <a href="https://github.com/topics/playwright">playwright</a> · <a href="https://github.com/topics/workflow-automation">workflow-automation</a><br>
  <strong>Stack and platform</strong>: <a href="https://github.com/topics/rust">rust</a> · <a href="https://github.com/topics/tauri">tauri</a> · <a href="https://github.com/topics/python">python</a> · <a href="https://github.com/topics/desktop-app">desktop-app</a> · <a href="https://github.com/topics/windows">windows</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/status-alpha-D97706?style=flat-square" alt="Alpha">
  <img src="https://img.shields.io/badge/Rust-core-CE422B?style=flat-square&logo=rust" alt="Rust">
  <img src="https://img.shields.io/badge/Tauri-2-24C8DB?style=flat-square&logo=tauri" alt="Tauri 2">
  <img src="https://img.shields.io/badge/platform-Windows%20x64-3979D1?style=flat-square" alt="Windows x64">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-3F51B5?style=flat-square" alt="AGPL-3.0"></a>
</p>

<p align="center">
  <a href="#features">Features</a> ·
  <a href="#getting-started">Getting started</a> ·
  <a href="https://github.com/fishsoup1/Seitti/issues">Feedback</a> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

---

## Download

Official releases are published only on [GitHub Releases](https://github.com/fishsoup1/Seitti/releases/latest). The current `v0.2.12` build is a portable Windows 10/11 x64 package, `Seitti-v0.2.12-x64.zip`: extract it and run `opensilk.exe`; no installer or administrator rights are required. Each release note lists the zip's SHA-256, and the in-app updater (Settings → About) verifies the same hash before installing. Builds are unsigned today, so SmartScreen may ask for confirmation on first launch.

## What is Seitti?

Seitti is an **open-source Windows desktop workbench for local, visual web data collection and workflow inspection**. It is intended for developers and data practitioners working with public or explicitly authorized data. It brings field selection, workflow editing, task organization, and result review together in one interface, with a Rust/Tauri desktop core and optional Python runtimes.

| Project fact | Details |
| :--- | :--- |
| **Platform** | Windows 10/11 x64; see the [latest official release](https://github.com/fishsoup1/Seitti/releases/latest). |
| **Deployment** | Portable desktop application; no hosted Seitti service is required. |
| **Data ownership** | Local workspace and SQLite storage; configured model services, updates, and other enabled connections may use the network. See [System changes](docs/SYSTEM_CHANGES.md). |
| **Development status** | Alpha. Source features and shipped, independently verified release features are not necessarily the same. |
| **License** | [AGPL-3.0-only](LICENSE) for the original material covered by the current license; third-party notices remain applicable. |

### Common questions

- **Can I use Seitti without writing code?** Its visual workspace provides field selection and sample previews. More complex workflows may require code and validation.
- **Do all tasks require an AI model?** No. Local visual workflows and result review are distinct from optional AI assistance; using a configured model may incur that provider's charges and involve network access.
- **Is Seitti available on macOS or Linux?** Windows x64 is the current supported release target. macOS and Linux builds are not promised.
- **Is Seitti production-ready?** It is an Alpha project. Check the current release notes and reproduce the workflow with authorized test data before relying on it.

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

These are areas represented in the Alpha source. Advanced integrations and some workflows are still under development.

## Real interface screenshots

> **All screenshots below are captured directly from the real Windows desktop client** (Tauri 2 + Edge WebView2 connected to the real Rust backend), not AI-generated interface concepts. Dark appearance, 1440×900 viewport. Captured from a local build; Alpha features and layout evolve, so refer to the latest Release for packaged details.

### AI collection workbench

![Real screenshot of the Seitti AI collection workbench](docs/screenshots/ai-workbench.png)

Describe a collection task in natural language or paste a URL / cURL in a new conversation, with skill, permission and model selection, plus project and session history in the sidebar.

### Template center and parameterized tasks

![Real screenshot of the template center](docs/screenshots/template-center.png)

Built-in site templates (1,994 in this build) filterable by industry and engine (Scrapy static, Playwright dynamic rendering, or auto routing). Inspect fields and parameters in template detail, then click “立即使用” (Use now) to create an editable task:

![Real screenshot of template parameters and detail](docs/screenshots/template-detail.png)

### Task center and run monitoring

![Real screenshot of the task center](docs/screenshots/task-center.png)

Four tabs — Task overview, Scheduled tasks, Collected data, and Run monitoring — with status breakdowns, host resource usage, grouping filters and task cards (cards shown are sample tasks created in an isolated workspace and not executed).

### Extensions: MCP and Skills markets

![Real screenshot of the MCP market in Extensions](docs/screenshots/extensions-market.png)

Browse and filter MCP servers and skills by category and source, and manage installations. Market entries shown come from bundled historical snapshots (labelled in-app); verify sources before installing.

### Resource directory and local tools

![Real screenshot of the resource directory](docs/screenshots/resources-directory.png)

Curated site directory across collection frameworks, browser automation, HTTP clients and reverse-engineering tooling, alongside a purely local JSON formatter/converter toolbox:

![Real screenshot of local JSON formatting in the toolbox](docs/screenshots/tools-json.png)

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

## FAQ and project boundaries

- [FAQ](docs/FAQ.md): AGPL usage, download verification, in-app updates, data location and the optional Python runtime.
- [System changes](docs/SYSTEM_CHANGES.md): local files, network access and uninstall cleanup.
- [What Seitti won't do](docs/WHAT_SEITTI_WONT_DO.md): deliberate project boundaries.
- [Trademark policy](TRADEMARK.md): naming and logo rules for forks and modified builds.

## Contributing

Feedback, reproducible bug reports, documentation improvements, and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) and [Project layout](docs/PROJECT_LAYOUT.md).

- Open an [issue](https://github.com/fishsoup1/Seitti/issues) for a bug or feature proposal.
- Include your OS, build version, and minimal steps to reproduce a problem.
- Use public or explicitly authorized test data; redact tokens, private URLs, and personal information.
- Review [design conventions](docs/DESIGN_SYSTEM.md) and the [dependency license inventory](docs/OSS_LICENSES.md) before introducing changes.

## License

Seitti's original materials, to the extent the maintainer holds the right to relicense them, are distributed under the [GNU Affero General Public License v3.0 (AGPL-3.0-only)](LICENSE) from this license change. Earlier versions retain their rights under the [historical license](https://github.com/fishsoup1/Seitti/blob/bd9054e1c1c2746b2c4240260ed18be9abf56bfd/LICENSE). Third-party materials and notices remain under their respective licenses; see [NOTICE](NOTICE) and [OSS licenses](docs/OSS_LICENSES.md). The license does not withdraw any rights already granted under earlier releases.

See [Acknowledgements](ACKNOWLEDGEMENTS.md) for AI-assisted development and design collaboration, and [TRADEMARK.md](TRADEMARK.md) for the project name and logo policy.

<p align="center"><sub>Built for developers and data practitioners who want to understand every step of a workflow.</sub></p>
