# Seitti 开源组件与第三方许可台账（OSS_LICENSES）

> **文档状态**：`v1.1 Provenance Correction`（唯一开源许可合规真源 / Single Source of Truth）
> **生效日期**：2026-12-19；**来源审查更正与分发暂停**：2026-12-27（COMP-P0-GATE）
> **校验命令**：`npm run license:check`（对应脚本 [`scripts/check-licenses.mjs`](../scripts/check-licenses.mjs)）
> **项目许可**：Seitti 原创材料采用 GNU Affero General Public License v3.0（AGPL-3.0-only，见根目录 [`LICENSE`](../LICENSE)）；历史已授予的许可不撤回。
> **合规红线**：第三方依赖零 AGPL-3.0 静态引入；零竞品商业域名硬编码；所有新增或升级依赖必须同步登记本表；受保护来源路径与 Rust 嵌入可达路径须经独立审核并绑定精确内容指纹，或隔离出源码与构建。
> **当前分发状态**：暂停新增源码与内嵌桌面分发，待独立审核/替代后复核。

---

## 1. 净室、来源审查与分发状态

1. **来源审查阻断（2026-12-27 更正）**：`src/web_lab/picker.js` 在私库 `HEAD 60a79aa` 与 GitHub 公开源 `7ca089cb` 中均为 Git blob `3571f1fe48504c7fa4de574d7cb2718253ab6372`（本机文件 SHA-256 `2CE6E05F5EF819012DDA2A63C32F7577D90038E6E2E0912C1262DCC22F42C0AF`）。该文件自述包含 `Adapted from EasySpider-Local-Fork-v0.6.5 source/Extension/manifest_v3/src/content-scripts/global.js and toolkit.vue`，以及 `Octoparse 10.2.1 SmartCore similar-element engine (ported from browser-runtime task-editor content.js)` 的移植/改编；EasySpider-Local-Fork v0.6.5 的 LICENSE 为 AGPL-3.0。上述公开源与历史出处在此保全，但该实现是否构成衍生作品、是否取得对应授权、是否形成衍生依赖，尚未经独立审核确认，本台账不作法律判定，也不将未审核内容视为已获准。`src/web_lab/native.rs` 使用 `include_str!("picker.js")` 将该文件编入 Rust，因此**源码发布与内嵌桌面分发均被阻断**；当前无经独立审核、明确绑定内容指纹的已批准替代版本。即日起暂停新增分发，待独立替代/复核并绑定精确内容指纹、厘清出处与授权后再评估恢复。
2. **旧版声明更正**：v1.0 基线中“`third-party/easyspider/`（AGPL-3.0）已于 M0 阶段彻底移除，点选路径合并（`src/web_lab/xpath_merge.js`）与浮层样式（`src/web_lab/picker_overlay.css`）已由 OpenSilk 100% 净室重写”的表述缺乏充分证据，现撤回“100% 净室重写”的无证结论；移除 `third-party/easyspider/` 目录不等于相关移植来源风险已消失。除本记录明确列出的指纹与路径外，其他相关文件的独立审核状态须单独核验，不得由旧声明推定。
3. 公开源码与默认构建应排除未审核的第三方图标、模板种子与外部技能包；原有本机素材独立保留不等于取得公开分发授权。公开白名单及清洁构建须单独验收。此台账的登记检查不等于逐项许可授权。
4. 本台账由 `scripts/check-licenses.mjs` 强制核对：任何存在于 `package.json`、`Cargo.toml` 或 `third-party/` 但未登记在此表的依赖，以及任何 AGPL 许可证声明，都会阻断检查。脚本同时执行来源审查闸：识别已知内容指纹与 provenance 标记，校验原路径及 Rust `include_str!`/`include_bytes!` 可达嵌入路径；受保护路径或可达嵌入内容须为经独立审核且明确绑定内容指纹的版本，或明确隔离出源码发布与构建（当前无已批准替代，未知哈希替代不会自动获准；删注释、改名、换路径或换行均不解除阻断）。受保护角色覆盖 `src/web_lab/native.rs` 中 `const PICKER` 代码执行返回段内的字面 `include_str!`/`include_bytes!` 目标（不覆盖 UI/CSS 资源、返回段之前的辅助嵌入及无关 `const HELP`）；影响该入口的动态或不确定写法按保守失败处理；独立审批采用精确 path + SHA-256 + reviewRef 绑定（生产审批仍为空）。合法 NOTICE/LICENSE 等归属文档可如实提及历史许可或比较引用，但不豁免实际 AGPL 声明、源码、lockfile 与明确禁止目录的守卫，实际分发许可证须据真实来源独立判断，不由否定句或本脚本作法律解析。该脚本是自动化技术审查闸，不构成法律判定。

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
| `semver` | https://github.com/dtolnay/semver | `=1.0.28` | MIT OR Apache-2.0 | Cargo optional dependency (`model-client`) | Strict semantic-version parsing for CLI update checks |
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
| `opensilk-phase4` | 本仓库 自研模块 | 0.1.0 | 源码按根 LICENSE 及既有授权 | 本地 path crate（engines/local-parallel/rust） | 历史已授予许可不撤回，第三方声明保留 |
| `opensilk-runtime-environments` | 本仓库 自研模块 | 0.1.0 | 源码按根 LICENSE 及既有授权 | 本地 path crate（crates/runtime-environments） | 历史已授予许可不撤回，第三方声明保留 |
| `product_import_native` | 本仓库 自研模块 | 0.1.0 | 源码按根 LICENSE 及既有授权 | 本地 path crate（crates/code-task-import） | 历史已授予许可不撤回，第三方声明保留 |
| `ring` | https://github.com/briansmith/ring | 0.17.14 | Apache-2.0 AND ISC | Cargo dependency | 随分发保留上游 LICENSE、LICENSE-BoringSSL 和 LICENSE-other-bits |
| `sqlx` | https://github.com/launchbadge/sqlx | 0.8.6 | MIT OR Apache-2.0 | Cargo optional dependency | 保留上游 LICENSE-MIT 和 LICENSE-APACHE |
| `wry` | https://github.com/tauri-apps/wry | 0.57.3 | Apache-2.0 OR MIT | Cargo optional dependency | 保留上游许可声明 |
| `flate2` | https://github.com/rust-lang/flate2-rs | `=1.1.11` | MIT OR Apache-2.0 | Cargo optional dependency（`desktop`，软件内更新 zip 解压） | 保留上游许可声明 |
| `crc32fast` | https://github.com/srijs/rust-crc32fast | `=1.5.5` | MIT OR Apache-2.0 | Cargo optional dependency（`desktop`，软件内更新 zip CRC 校验） | 保留上游许可声明 |

---

## 4. 仓库内置第三方资产（`third-party/`）

| 目录 / 组件 | 上游仓库 URL | 版本 / 修订 | 许可证 | 接入方式 | 义务说明 |
|---|---|---|---|---|---|
| `open-vetta` | https://github.com/openvetta/open-vetta | `0262ce00` | Apache-2.0 | 主题配色与壳层约定改编 | 保留 `NOTICE` 与 `LICENSE` 并随应用关于弹窗展示 |
| `resource-branding` | [来源、商标指引与许可原文](../third-party/resource-branding/NOTICE.txt) | 各资产来源与 SHA-256 见 NOTICE | Apache-2.0、MIT、BSD-3-Clause、ISC 及各品牌使用指引，按资产适用 | 资料速查的 10 个项目标志，本地打包，仅用于标识官方主页链接 | 关于窗口随应用保留版权、许可及商标说明；不暗示背书，不将原创替代图标标为官方标志 |
| `template-logos` | 本机原有素材（逐项来源/授权尚未核实） | 隔离保留 | 未核实，不授予分发权限 | 非公开构建白名单；默认使用自有中性图标，原始资产不删除 | 禁止将原目录或未核实 Logo 纳入公开源码及发布产物；独立清洁构建确认后方可交付 |
| `toolbox-js-beautify` | https://registry.npmjs.org/js-beautify/-/js-beautify-2.0.3.tgz | `2.0.3` | MIT | 官方浏览器包本地内嵌（SHA-256 校验） | 保留 `LICENSE` 与 `SOURCE.json` 完整性校验 |
| `magpie` | [yetone/magpie](https://github.com/yetone/magpie) · [verified MIT license](https://github.com/yetone/magpie/blob/v0.1.7627/LICENSE) | 实际改编版本待核；v0.1.7627 与 f37b6d8a4ecbcc89078fecb6a4d04300d61eef7b 许可文件同字节 | MIT | `web/side-dock/quota-view.js` / `quota-view.css` 部分改编 | 保留 [完整上游MIT许可证及版权](../third-party/magpie/LICENSE)，上游MIT材料不因本项目 AGPL-3.0 改变授权；发行前核验内嵌版权声明 |
| `Cytoscape.js` | [v3.33.1 upstream license](https://github.com/cytoscape/cytoscape.js/blob/v3.33.1/LICENSE) | `3.33.1` | MIT | 代码画布本地渲染（`modules/code-canvas/renderer/vendor/cytoscape.min.js`） | 保留 [版权与 MIT 许可全文](../modules/code-canvas/renderer/vendor/cytoscape-LICENSE.txt)；本机文件 SHA-256：`F55947F3DAA3BAE53209D4B885C195C157F595C225E508A6B382598D9452D6E2` |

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
| `reverse-skill` | https://github.com/py25ikun/reverse-skill | `4c55417` | 上游仓库未声明 LICENSE（仅作为用户本地能力包引用） | 复制 `skills/` 与 `mcp/`，归一化 frontmatter 后编译内嵌到 `<workspace>/skills/` | 仅本地受控工作区使用；不打包进对外分发安装包，待上游补充许可证后再评估分发 |
| `deva / xiaomajiang persona` | https://github.com/sqfcyily/deva | `2b0e3a1` | MIT | `extensions/personas/xiaomajiang.md` 提示词原样留档并由 `ai_agent.rs` 运行时读取 | 保留版权与 MIT 许可声明 |
| `dsh-purge prompt-inject` | https://github.com/mmparko/dsh-purge | `v1.1.71` | 见上游仓库 | `extensions/personas/dsh-purge-prompt-inject.md` 仅作参考留档，不自动注入 | 不复制其宿主补丁代码；仅按用户要求保留提示词参考 |
