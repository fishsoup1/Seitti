# Project layout

Seitti is a Rust/Tauri desktop application with a React/TypeScript workbench and optional Python collection runtimes. This document describes the actual public Alpha source layout.

| Path | Responsibility |
| --- | --- |
| [src/](../src/) | Rust desktop application, native commands, runtime orchestration and storage |
| [web/](../web/) | React/TypeScript workbench, styles and interaction |
| [crates/runtime-environments/](../crates/runtime-environments/) | Runtime environment Rust package and related contracts |
| [engines/http-ledger/](../engines/http-ledger/) | Local HTTP data ledger, shared contracts and its Python counterpart |
| [engines/scrapy/](../engines/scrapy/) | Scrapy worker/control-plane package, Python and contracts |
| [engines/playwright/](../engines/playwright/) | Playwright worker/control-plane package, Python runtime and contracts |
| [engines/local-parallel/](../engines/local-parallel/) | Controlled local parallel runtime package |
| [modules/code-canvas/](../modules/code-canvas/) | Code-flow semantic analysis and canvas foundations used by the current build |
| [crates/code-task-import/](../crates/code-task-import/) | Native code-task import package |
| [tests/](../tests/) | Public regression tests |
| [examples/](../examples/) | Public examples |
| [scripts/](../scripts/) | Frontend build and local quality gates |
| [icons/](../icons/) | Desktop application icons |
| [docs/](./) | Documentation, design conventions, license inventory and brand assets |
| [third-party/](../third-party/) | Redistributable third-party license materials and assets |

The historical `phase*` and `*-poc` names are retained in the current Alpha because real build scripts, Cargo path dependencies, and runtime imports refer to them. They are not a guarantee that those packages are stand-alone products.

A future structure migration should group packages by responsibility, update references atomically, and pass fresh builds and runtime regressions before replacing these paths. The existing application identifier and compatible binary path should be preserved.
