# Contributing to Seitti

Thank you for helping improve Seitti. The project is currently in public Alpha.

## Before contributing

- Discuss significant changes in a [GitHub issue](https://github.com/fishsoup1/Seitti/issues).
- Keep each change focused; document its user-facing impact and reproduction steps.
- Use public or explicitly authorized test data. Do not include credentials, personal data, or private collection results.
- Preserve existing permissions, local data compatibility, and explicit confirmation boundaries.

## Local development

See [Getting started](README.md#getting-started) for Windows prerequisites and build commands, and [Project layout](docs/PROJECT_LAYOUT.md) for source locations.

```powershell
npm ci
npm run check
npm run style:check
npm run license:check
npm run build
cargo check --release --locked --bin opensilk
```

Include focused regression tests for changed behavior; differentiate source checks, mock-host tests, real browser tests, and native desktop validation. The Alpha snapshot does not yet contain the complete test fixture set.

## Licensing and attribution

New contributions to original Seitti materials are offered under [MITNC-1.0](LICENSE) when the contributor owns or is authorized to license them. Previously licensed contributions retain their [earlier license](https://github.com/fishsoup1/Seitti/blob/bd9054e1c1c2746b2c4240260ed18be9abf56bfd/LICENSE); third-party code keeps its original terms. Verify the [third-party dependency inventory](docs/OSS_LICENSES.md) before adding dependencies, preserve notices, and do not copy code or assets without suitable permission.

Describe material AI-assisted work honestly. See [Acknowledgements](ACKNOWLEDGEMENTS.md).

## 参与共建

欢迎功能提案、问题复现、文档与代码改进。请保持每次改动聚焦、附验证证据，不提交个人数据、采集原始数据或凭据；新增依赖请核验许可证。完整构建说明见[中文 README](README.zh-CN.md)。
