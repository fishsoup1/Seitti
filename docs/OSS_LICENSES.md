# Seitti 开源组件与第三方许可台账（OSS_LICENSES）

> **文档状态**：`v1.0 Baseline`（唯一开源许可合规真源 / Single Source of Truth）  
> **生效日期**：2026-12-19  
> **校验命令**：`npm run license:check`（对应脚本 [`scripts/check-licenses.mjs`](../scripts/check-licenses.mjs)）  
> **合规红线**：零 AGPL-3.0 静态引入；零竞品商业域名硬编码；所有新增或升级依赖必须同步登记本表。

---

## 1. 净室与合规基线声明

1. `third-party/easyspider/`（AGPL-3.0）已于 M0 阶段彻底移除，点选路径合并（`src/web_lab/xpath_merge.js`）与浮层样式（`src/web_lab/picker_overlay.css`）已由 OpenSilk 100% 净室重写。
2. 源码树及构建产物中不含 GoJS 或任何商业竞品二进制、图标、模板内容及官方业务域名请求。
3. 本台账由 `scripts/check-licenses.mjs` 强制核对：任何存在于 `package.json`、`Cargo.toml` 或 `third-party/` 但未登记在此表的依赖，以及任何 AGPL 许可证声明，都会阻断检查。

---

## 2. 前端与构建依赖（`package.json`）

| 包名 | 仓库 / 来源 URL | 锁定版本 | 许可证 | 接入方式 | 义务说明 |
|---|---|---|---|---|---|
| `@tauri-apps/api` | https://github.com/tauri-apps/tauri | `^2.0.0` | Apache-2.0 OR MIT | npm 依赖（前端 IPC 桥） | 打包保留 MIT/Apache-2.0 许可声明 |
| `cookie` | https://github.com/jshttp/cookie | `2.0.2` | MIT | npm 依赖（工具箱 Cookie 解析） | 保留版权与 MIT 许可声明 |
| `diff` | https://github.com/kpdecker/jsdiff | `9.0.0` | BSD-3-Clause | npm 依赖（工具箱文本 Diff） | 保留版权与 BSD-3-Clause 许可声明 |
| `he` | https://github.com/mathiasbynens/he | `1.2.0` | MIT | npm 依赖（HTML 实体编解码） | 保留版权与 MIT 许可声明 |
| `lossless-json` | https://github.com/josdejong/lossless-json | `4.3.4` | ISC | npm 依赖（无损精度 JSON 工具） | 保留版权与 ISC 许可声明 |
| `lucide` | https://github.com/lucide-icons/lucide | `1.94.0` | ISC | npm 依赖（非 React 壳层图标 DOM 渲染） | 保留版权与 ISC 许可声明 |
| `lucide-react` | https://github.com/lucide-icons/lucide | `1.94.0` | ISC | npm 依赖（界面图标） | 保留版权与 ISC 许可声明 |
| `xlsx` | https://sheetjs.com/ | `0.20.3` | Apache-2.0 | 官方社区版 Excel 单元格与工作簿解析 | 保留许可证 |
| `@types/node` | https://github.com/DefinitelyTyped/DefinitelyTyped | 22.20.8 | MIT | 开发期上游类型声明，不进入应用产物 | 保留上游声明 |
| `csv-parse` | https://csv.js.org/parse/ | `7.0.3` | MIT | CSV、TSV 分隔及引号解析 | 保留许可证 |
| `fflate` | https://github.com/101arrowz/fflate | `0.8.4` | MIT | 离线 XLSX 输入流式解压 | 保留版权与 MIT 许可声明（third-party/tabular-import.NOTICE.txt） |
| `marked` | https://github.com/markedjs/marked | `18.4.2` | MIT | npm dependency (Markdown tokenizer) | Preserve copyright and MIT notice |
| `react` | https://github.com/facebook/react | `19.3.0` | MIT | npm 依赖（UI 渲染） | 保留版权与 MIT 许可声明 |
| `react-dom` | https://github.com/facebook/react | `19.3.0` | MIT | npm 依赖（DOM 挂载） | 保留版权与 MIT 许可声明 |
| `shell-quote` | https://github.com/ljharb/shell-quote | `1.12.0` | MIT | npm 依赖（cURL 参数安全解析） | 保留版权与 MIT 许可声明 |
| `xml-formatter` | https://github.com/chrisbottin/xml-formatter | `3.7.1` | MIT | npm 依赖（XML 格式化工具） | 保留版权与 MIT 许可声明 |
| `@types/react` | https://github.com/DefinitelyTyped/DefinitelyTyped | `19.3.0` | MIT | devDependency（类型定义） | 仅构建期使用，不进入产物体积 |
| `@types/react-dom` | https://github.com/DefinitelyTyped/DefinitelyTyped | `19.3.0` | MIT | devDependency（类型定义） | 仅构建期使用，不进入产物体积 |
| `esbuild` | https://github.com/evanw/esbuild | `0.28.2` | MIT | devDependency（前端打包） | 仅构建期使用，不进入运行时 |
| `jsdom` | https://github.com/jsdom/jsdom | `26.1.0` | MIT | devDependency（自动化测试） | 仅测试期使用，不进入运行时 |
| `typescript` | https://github.com/microsoft/TypeScript | `5.9.3` | Apache-2.0 | devDependency（类型检查） | 仅构建期使用，不进入运行时 |

---

## 3. Rust 桌面宿主与 CLI 依赖（`Cargo.toml`）

| 包名 | 仓库 / 来源 URL | 版本约束 | 许可证 | 接入方式 | 义务说明 |
|---|---|---|---|---|---|
| `genai` | https://github.com/jeremychone/rust-genai | `=0.7.7` | MIT OR Apache-2.0 | Cargo optional dependency (`model-client`) | 保留许可声明，仅作协议适配 |
| `reqwest` | https://github.com/seanmonstar/reqwest | `=0.13.2` | MIT OR Apache-2.0 | Cargo optional dependency (`model-client`) | 保留许可声明 |
| `zeroize` | https://github.com/RustCrypto/utils | `1` | Apache-2.0 OR MIT | Cargo optional dependency (`model-client`) | 内存凭据清零 |
| `uuid` | https://github.com/uuid-rs/uuid | `=1.29.3` | Apache-2.0 OR MIT | Cargo dependency | 生成任务/批次/请求 ID |
| `sha2` | https://github.com/RustCrypto/hashes | `=0.11.1` | MIT OR Apache-2.0 | Cargo dependency | SHA-256 行指纹与摘要计算 |
| `base64` | https://github.com/marshallpierce/rust-base64 | `=0.22.1` | Apache-2.0 OR MIT | 解码 Chromium 原生截图 PNG；与锁文件既有依赖同版 | 保留上游许可证 |
| `rusqlite` | https://github.com/rusqlite/rusqlite | `=0.32.1` | MIT (bundled SQLite3: Public Domain) | Cargo dependency (`bundled` 含 WAL 与 FTS5) | Rust 原生统一 `opensilk.sqlite` 存储引擎 |
| `tracing` | https://github.com/tokio-rs/tracing | `=0.1.44` | MIT | Cargo optional dependency (`model-client`) | 结构化诊断日志 |
| `serde` | https://github.com/serde-rs/serde | `1` | MIT OR Apache-2.0 | Cargo dependency | 序列化框架 |
| `serde_json` | https://github.com/serde-rs/json | `1` | MIT OR Apache-2.0 | Cargo dependency | JSON / RPC 编解码 |
| `url` | https://github.com/servo/rust-url | `2.5` | MIT OR Apache-2.0 | Cargo dependency | URL 解析与白名单协议校验 |
| `tempfile` | https://github.com/Stebalien/tempfile | `3` | MIT OR Apache-2.0 | Cargo dependency | 原子导出与测试隔离目录 |
| `tauri` | https://github.com/tauri-apps/tauri | `=2.12.7` | Apache-2.0 OR MIT | Cargo optional dependency (`desktop`) | 桌面壳与 WebView2 宿主 |
| `tauri-build` | https://github.com/tauri-apps/tauri | `=2.7.6` | Apache-2.0 OR MIT | Cargo optional build-dependency (`desktop`) | 构建期资源内嵌 |
| `tokio` | https://github.com/tokio-rs/tokio | `1` | MIT | Cargo optional dependency (`desktop` / `model-client`) | 异步任务调度与定时器 |
| `rfd` | https://github.com/PolyMeilex/rfd | `=0.16.0` | MIT | Cargo optional dependency (`desktop`) | 原生 Win32 文件/确认对话框 |
| `keyring` | https://github.com/hwchen/keyring-rs | `=3.6.3` | MIT OR Apache-2.0 | Cargo Windows optional dependency (`model-client`) | Windows 凭据管理器接入 |
| `windows-sys` | https://github.com/microsoft/windows-rs | `=0.61.2` | MIT OR Apache-2.0 | Cargo Windows dependency | Win32 JobObject / 进程树清理 |
| `webview2-com` | https://github.com/wravery/webview2-rs | `=0.39.1` | MIT | Cargo Windows optional dependency (`desktop`) | 原生 Edge WebView2 子视图控制 |
| `windows` | https://github.com/microsoft/windows-rs | `=0.62.2` | MIT OR Apache-2.0 | Cargo Windows optional dependency (`desktop`) | Win32 窗口、HiDPI 与 WebView2 承载 |

---

## 4. 仓库内置第三方资产（`third-party/`）

| 目录 / 组件 | 上游仓库 URL | 版本 / 修订 | 许可证 | 接入方式 | 义务说明 |
|---|---|---|---|---|---|
| `open-vetta` | https://github.com/openvetta/open-vetta | `0262ce00` | Apache-2.0 | 主题配色与壳层约定改编 | 保留 `NOTICE` 与 `LICENSE` 并随应用关于弹窗展示 |
| `resource-branding` | Original neutral icons only | Public Alpha | Apache-2.0 | No third-party logos shipped | See directory NOTICE. |
| `toolbox-js-beautify` | https://registry.npmjs.org/js-beautify/-/js-beautify-2.0.3.tgz | `2.0.3` | MIT | 官方浏览器包本地内嵌（SHA-256 校验） | 保留 `LICENSE` 与 `SOURCE.json` 完整性校验 |
| `magpie` | [yetone/magpie](https://github.com/yetone/magpie) · [verified MIT license](https://github.com/yetone/magpie/blob/v0.1.7627/LICENSE) | 实际改编版本待核；v0.1.7627 与 f37b6d8a4ecbcc89078fecb6a4d04300d61eef7b 许可文件同字节 | MIT | `web/side-dock/quota-view.js` / `quota-view.css` 部分改编 | 保留 [完整上游MIT许可证及版权](../third-party/magpie/LICENSE)，上游MIT材料不因本项目MITNC改变授权；发行前核验内嵌版权声明 |

---

## 5. 本地 Python 采集运行时（`.venv`，用户本机独立安装）

| 包名 | 仓库 / 来源 URL | 建议版本 | 许可证 | 接入方式 | 义务说明 |
|---|---|---|---|---|---|
| `scrapy` | https://github.com/scrapy/scrapy | `2.13+` / `2.20.x` | BSD-3-Clause | 独立 Python 子进程调用 | 独立进程运行，不静态链接进 Rust 二进制 |
| `playwright` | https://github.com/microsoft/playwright-python | `1.50+` / `1.62.0`（Camoucat 受管运行时）与 `1.66.x`（宿主 `.venv`） | Apache-2.0 | 独立 Python 子进程调用；Camoucat 受管依赖固定 `playwright<1.63` | 独立进程运行，遵守 Apache-2.0 |
| `camoucat` | https://github.com/daijro/camoucat | `0.5.12` | MIT | 指纹浏览器（`fingerprint` 模式）Playwright 补丁启动器；按需安装到 `<app_data>/runtime-environments/engines/python/` | 独立进程运行，保留 MIT 许可声明 |
| `camoucore` | https://github.com/CamouBrowser/camoucore | `0.8.3` | MIT | `camoucat` 固定依赖，要求 `playwright<1.63` | 独立进程运行，保留 MIT 许可声明 |
| Camoucat 浏览器构建（基于 Firefox 159） | https://github.com/daijro/camoucat/releases | `159.0-beta.48`（按需下载并校验 SHA-256） | MPL-2.0 | 由受管引擎安装器解压到 `<app_data>/runtime-environments/engines/camoucat/159.0-beta.48/` | 不修改源码；随附 MPL-2.0 声明，可按需重新下载 |
| Playwright Firefox 内核 | https://github.com/microsoft/playwright | 与当前 `playwright` 版本匹配（`firefox-1538` 对应 1.62.0） | MPL-2.0 | 由受管引擎安装器安装到 `<app_data>/runtime-environments/engines/playwright/` | 不修改源码；随附 MPL-2.0 声明 |
| `patchright` | https://github.com/Kaliiiiiiiiii-Vinyzu/patchright-python | `1.64.4` | Apache-2.0 | 历史/可选兼容依赖；R4 起运行环境不再使用（标准环境走原版 Playwright，指纹环境走 Camoucat） | 独立进程运行，保留 Apache-2.0 声明 |
| `curl-cffi` | https://github.com/lexiforest/curl_cffi | `0.17.1` | MIT | 静态引擎 TLS / HTTP2 指纹伪装下载器（可选） | 独立进程运行，保留 MIT 许可声明 |
| `browserforge` | https://github.com/daijro/browserforge | `2.0.1` | Apache-2.0 | 静态引擎浏览器级请求头生成 | 独立进程运行，保留 Apache-2.0 声明 |
| `pyee` | https://github.com/jfhbrook/pyee | `14.0.0` | MIT | Patchright 事件驱动依赖 | 独立进程运行，保留 MIT 许可声明 |
| `xlsxwriter` | https://github.com/jmcnamara/XlsxWriter | `3.x` | BSD-2-Clause | 独立 Python 导出脚本调用 | 独立进程运行，遵守 BSD-2-Clause |
| `langgraph` | https://github.com/langchain-ai/langgraph | `0.2+`（M2 可选增强） | MIT | 独立 Python 子进程调用 | 独立进程运行，遵守 MIT |
| `browser-use` | https://github.com/browser-use/browser-use | `0.1+`（M2 可选增强） | MIT | 独立 Python 子进程调用 | 独立进程运行，遵守 MIT |
| `crawl4ai` | https://github.com/unclecode/crawl4ai | `0.4+`（M2 可选增强） | Apache-2.0 | 独立 Python 子进程调用 | 独立进程运行，遵守 Apache-2.0 |
| `scrapling`（算法参考，未安装为依赖） | https://github.com/D4Vinci/Scrapling | `v0.5.4` (`b6d1bb2bf6b545038210027e6ddc4731cf1d7e40`) | BSD-3-Clause | 参考其 AutoThrottle、响应缓存、队列断点、NetworkRecorder 与 ARIA 快照搜索语义，OpenSilk 在 `src/runtime_support.py`、`src/scrapy_spider_support.py` 与 `src/browser_observe.py` 独立实现 | 保留 BSD-3-Clause 版权与许可声明，不引入第三方源码包 |

---

## 6. 扩展能力包资产（`extensions/`）

| 目录 / 组件 | 上游仓库 URL | 版本 / 修订 | 许可证 | 接入方式 | 义务说明 |
|---|---|---|---|---|---|

## Public Alpha release inventory additions

| Component | Source | Version | License | Scope |
|---|---|---|---|---|
| `opensilk-phase4` | Local first-party crate | 0.1.0 | Apache-2.0 | engines/local-parallel/rust |
| `opensilk-runtime-environments` | Local first-party crate | 0.1.0 | Apache-2.0 | crates/runtime-environments |
| `product_import_native` | Local first-party crate | 0.1.0 | Apache-2.0 | crates/code-task-import |
| `ring` | https://crates.io/crates/ring | 0.17.14 | Apache-2.0 AND ISC | Upstream LICENSE, LICENSE-BoringSSL and LICENSE-other-bits apply |
| `sqlx` | https://crates.io/crates/sqlx | 0.8.6 | MIT OR Apache-2.0 | Dependency |
| `wry` | https://crates.io/crates/wry | 0.57.3 | Apache-2.0 OR MIT | Dependency |
| `template-logos` | No third-party logo assets included | Public Alpha | Not applicable | Notice only; neutral fallback |

The external reverse-skill pack and persona prompts are not included in this public source snapshot. Existing locally installed user skills are not deleted. This source inventory is separate from binary distribution review.
| Cytoscape.js | https://github.com/cytoscape/cytoscape.js | 3.33.1 | MIT | Unmodified vendored browser library at modules/code-canvas/renderer/vendor; preserve cytoscape-LICENSE.txt. |
