# Seitti

A local-first visual web data collection and automation workbench.

**Status: public Alpha source preview.** This repository publishes a curated source snapshot for iterative development. It is not a verified Windows installer or a declaration that every planned feature has shipped. Internal identifiers and the historical opensilk binary name remain for compatibility.

## Overview

- Rust/Tauri 2 desktop host, React/TypeScript workbench.
- Visual collection workflows, local task/data management, Python Scrapy/Playwright runtimes, and local AI-assisted editing.
- Windows 10/11 x64 is the current target.
- Optional external integrations and advanced workflow paths are still evolving.

## Build from source

Install Node.js, Rust, Windows WebView2 and C++ build tools. Install Python dependencies separately for the optional collection runtime.

```powershell
npm ci
npm run check
npm run license:check
npm run build
cargo build --release --locked --bin opensilk
```

The development binary name is retained for compatibility. This Alpha does not ship a prebuilt executable.

## Public-snapshot scope

This release omits private development history, local workspaces, collected data, logs, build artifacts, internal acceptance fixtures, third-party logo/favicons without verified redistribution permission, and an unlicensed external skill pack/persona prompts. The public UI uses neutral marks instead of those logo assets. Template preview data is withheld pending review. No local user data is part of the repository. OAuth client credentials are not bundled. Optional Antigravity OAuth refresh requires locally supplied authorized SEITTI_AGY_OAUTH_CLIENT_ID and SEITTI_AGY_OAUTH_CLIENT_SECRET; without these, expired sessions must be renewed in the official client. Never commit these values.

Use the software only for public or explicitly authorized data and respect access restrictions. Do not put credentials or personal data into repository issues.

## License

Apache-2.0 for original project contributions. See [LICENSE](LICENSE), [NOTICE](NOTICE), [dependency inventory](docs/OSS_LICENSES.md), and [Acknowledgements](ACKNOWLEDGEMENTS.md). Third-party dependencies retain their own licenses.

## Current Alpha verification

The curated snapshot passed TypeScript checking, the style and dependency-inventory gates, an offline frontend build, eight selected frontend tests, and an offline release-profile Cargo check of the Windows binary. These are source checks, not a complete end-to-end desktop or installer acceptance. The full test fixture set and advanced workflow coverage are still being prepared for public release. The mixed-cleaning V2 field-template import workflow is a known open issue.

## 中文简介

Seitti 是本地优先的可视化网页采集与自动化工作台。本仓库为持续迭代中的 Alpha 源码首发；当前不发布安装包，不包含私有采集数据、未核验的第三方标志或第三方扩展包。欢迎使用公开或明确授权的数据开展开发、测试与反馈。
