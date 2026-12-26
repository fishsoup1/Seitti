# OpenSilk 前端样式规范 v5.2 · 经典浅色扁平工作台

> 一句话：**整个应用都是干净的扁平工作台——无边框融合标题栏、纯色 `#F7F7F8` 侧栏、纯白 `#FFFFFF` 画布、1px 发丝分隔线、实色浮层；不使用液态玻璃、WebGL 折射、`backdrop-filter` 背景模糊或漂移环境渐变。**

> 状态：生效中（2026-12-24），v5.2 落地全局色彩设计 B（action 石墨 `#26282C` / interaction 蓝 `#3268C8` / selected 浅蓝 `#EDF3FC` / neutral 非内容面 `#F7F7F8`，暗色柔和蓝 + 浅灰主操作 + 深墨字），新增统一交互/选中/中性令牌并将可视化点选页迁移到该单一口径；v5.1 补充令牌速查表、CSS 分层与命名约定、排版/交互规范、禁用清单及交付自检。v4 的浮层 Liquid Glass（`third-party/liquid-glass` 引擎、`web/ambient-glass.tsx` 环境桥、`LiquidGlassSurface`、`--lg-*` 材质令牌、`--ambient-*` 舞台渐变）已全部删除。
> 规范即代码：令牌 `web/theme-colors.css`、门禁 `scripts/check-style.mjs`、预算 `scripts/style-budget.json`、契约测试 `tests/style-system.test.mjs` + `tests/no-liquid-glass.test.mjs`、壳层样式 `web/workspace-shell.css`。

## 0. 基准与约束

- 严格 CSP（`style-src 'self'`，零内联 style）；无 Tailwind。
- `web/ui.css` 与 `web/workspace-shell.css` 只准引用令牌，颜色字面量只活在 `web/theme-colors.css`。
- 浮层、菜单、Toast、弹窗全部使用实色令牌（`--pop` / `--glass-sheet` / `--panel`），不投外阴影，不做背景模糊。
- 浮层遮罩只用纯色半透明 `--overlay-scrim` 或 `color-mix` 调暗，不叠加 `backdrop-filter`。
- 文档是开发与 AI 协作的共同契约；能被静态检查拦截的规则优先固化进 `style:check` 与契约测试，剩余存量债通过棘轮预算只降不升。

### 0.1 产品视觉原则（路线 A · 极简炭灰工作台）

- **三个核心气质词**：
  1. **克制（Low-noise）**：去掉一切无关装饰、渐变、玻璃模糊与重阴影，避免视觉疲劳。
  2. **精准（Precision）**：严格对齐 4/8px 网格、1px 发丝线、`32 / 40 / 48` 三档行高与等宽表格数字。
  3. **退让（Deference）**：界面退后一步，把视觉焦点全部让给用户的采集数据、流程图、代码选择器与 AI 对话。
- **90-5-5 配色比例**：**90%** 中性灰阶（白色画布、`#F7F7F8` 非内容浅表面、白底细边框的中性工具/保存/设置控件与正文）+ **5%** 主操作石墨与交互强调（action 主操作浅色 `#26282C` / 深色 `#ECEEEF`；interaction 交互蓝浅色 `#3268C8` / 深色 `#5B90E3`，仅用于聚焦、选中框线/底线、开关开启；selected 选中底浅色 `#EDF3FC` / 深色 `#162130`）+ **5%** 语义状态色（`--ok` 语义绿 / `--warn` 琥珀 / `--bad` 克制红，仅用于状态反馈，不做装饰）。6 套内置配色主题覆写 `--primary`、表面与选中底，自动继承交互/选中墨色与语义状态令牌；不使用大面积蓝、渐变、绿色或酒红作主调。
- **WCAG AA 对比度红线**：正文、卡片文本、侧栏文字、主按钮文字、选中墨色与代码井文字对比度 `>= 4.5:1`；弱提示、侧栏图标、语义状态色、交互强调（开关轨道/选中框线）与选中底上的正文对比度 `>= 3.0:1`。深/浅色 × 7 套主题 × 15 组配对由 `style:check` 全量自动拦截。

## 1. 五条铁律

1. **全部实色。** 壳体、侧栏、画布、composer、卡片、按钮、浮层、弹窗不许出现玻璃/折射/背景模糊/环境漂移光团；层级靠实色明度差与 1px 描边区分。
2. **经典双层明度差。** 侧栏等非内容浅表面纯色 `#F7F7F8`（`--neutral-surface`）、主画布 `#FFFFFF`，中间 `1px solid rgba(0,0,0,.06)` 发丝线；壳体不铺渐变、不加浮岛圆角与厚阴影。
3. **一行一高度（8px 节奏）。** 行高只有 3 档：`32 / 40 / 48`（`--row-sm / --row-md / --row-lg`），紧凑辅助行 `28`（`--row-xs`），分段内选项 `26`（`--seg-h`）；同一行控件等高；相邻独立控件间距 ≥ `8px`，行距 `12px`，面板内边距 `16px`；嵌套控件遵循同心圆角（外 `12px` / 内 `8px`，`--radius-rail` / `--radius-rail-inner`）。
4. **动作靠图标，选择靠文字；标签靠左、数值靠右。** 纯图标按钮必须带 `aria-label`；一个按钮只放一个图标；彩色只留给语义状态（`--ok` / `--warn` / `--bad`）与交互/选中态（`--interaction*` / `--selected-*`），其余走灰阶与白底细边；主操作是石墨炭灰 `#26282C`（深色浅灰 `#ECEEEF`，各配色主题覆写 `--primary`），不要与交互蓝混淆。
5. **令牌是唯一出口。** 组件 CSS 出现 hex / `rgb()` / `hsl()` 字面量即违规（`style:check` 门禁拦截，新文件预算 `0`）；`style=""` / `style={{}}` 一律禁止（CSP）。

## 2. 材质分层

| 层级 | 用途 | 实现 | 令牌 |
| --- | --- | --- | --- |
| **L0 窗体底色** | 无边框窗体背景 / 加载首帧 | 纯色 | `--bg` / `--rail-surface` / `--outer-frame` |
| **L1 实色表面（全部界面）** | 侧栏、主画布、卡片、表格、代码井、设置、composer | 实色 + 1px 发丝线 | `--bg` `--panel` `--card` `--glass-well` `--glass-line` `--glass-line-soft` `--hair` |
| **L2 实色浮层** | `dialog[open]` · `#toast` · `.ai-popover` · `.ai-cmd-menu` · 模型选择器 · 设置/用量弹窗 | 实色底 + 1px 描边，无模糊、无投影 | `--pop` `--glass-sheet` `--glass-line` |
| **L3 遮罩** | 模态背景调暗 | 纯色半透明，无模糊 | `--overlay-scrim` |

## 3. 令牌使用速查表（唯一真源：`web/theme-colors.css`）

新写样式时按「使用场景」查表选唯一推荐令牌，禁止自行发明同义颜色或魔法数字。

### 3.1 表面与容器（Surface）

| 场景 | 唯一推荐令牌 | 深色 / 浅色基准 | 使用说明 |
| --- | --- | --- | --- |
| 窗体外框 / 根背景 | `--outer-frame` | `#1c1d1f` / `#f2f3f5` | 仅根文档与窗口加载底色 |
| 非内容浅表面（侧栏/次级栏/分区底） | `--neutral-surface` | `#1c1d1f` / `#f7f7f8` | 侧栏、子导航、面板的纯色中性底；浅色固定 `#F7F7F8`，普通画布保持 `#ffffff` |
| 主左侧边栏 | `--rail-surface` | `#1c1d1f` / `#f7f7f8` | 扁平实色侧栏与顶部融合标题栏（= `--neutral-surface`） |
| 二级侧栏 / 子导航列 | `--subrail-surface` | `#161719` / `#f7f7f8` | 视图内部次级导航 |
| 主内容画布 | `--bg` | `#121315` / `#ffffff` | 页面与 AI 舞台主底色（普通画布白色） |
| 次级面板 / 分区底 | `--panel` | `#151618` / `#f7f7f8` | 轻度区分区域，不嵌套过多层级 |
| 内容卡片 | `--card` | `#1a1b1e` / `#ffffff` | KPI 卡、列表卡、表单分组，配 1px 描边 |
| 锚定浮层 / Toast / 菜单 | `--pop` | `#202226` / `#ffffff` | 实色底 + 1px 描边，无投影 |
| 弹窗 / `<dialog>` 实底 | `--glass-sheet` | `#1b1c1f` / `#ffffff` | 历史命名，现为 100% 不透明实色 |
| 输入框 / 代码井 / 凹槽 | `--glass-well` | `#0f1012` / `#f2f3f5` | 表单输入、代码块、只读视口 |
| 控件默认底（按钮/搜索） | `--glass-control` | `#202226` / `#ffffff` | 常规工具/保存/设置钮：白底 + 1px 细边框 + 中性色 |
| 控件悬停底 | `--glass-hover` | `#282a2f` / `#eaecf0` | 次级/ghost 按钮与工具栏 `:hover` 态（中性，不混入主操作或交互蓝） |
| 选中/激活底（全局唯一出口） | `--glass-selected`（默认 = `--interaction-soft`） | `#162130` / `#edf3fc` | 选中行、激活选项、选中节点/表头/行；6 套主题按自身色相覆写 `--glass-selected`，`--selected-bg` 等别名在 `body` 层重新解析，确保主题覆写不被根层已解析值遮蔽 |
| 选中语义组合 | `--selected-bg` / `--selected-border` / `--selected-ink` | `#162130` / `#edf3fc`；`#5b90e3` / `#3268c8`；`#c5dafb` / `#1f4da0` | 浅蓝底 + 蓝框/蓝线 + 蓝墨文字；`--selected-bg` 跟随 `--glass-selected`；6 套主题分别取 `--glass-selected` / `--focus-ring` / `--ink` |
| 控件按下底（中性） | `--control-active` | `#2e3036` / `#dfe2e8` | 普通按钮 `:active` 态（主操作与危险按钮另有专用令牌） |
| 列表/表格行悬停 | `--row-hover` | 柔白透明 / 柔黑透明 | 数据行、菜单行轻悬停反馈 |
| 模态遮罩层 | `--overlay-scrim` | 深半透明 / 浅半透明 | `dialog::backdrop` 调暗，禁止模糊 |
| 底部输入台 | `--composer-bg` | `#17181b` / `#ffffff` | 仅 AI 采集主输入台使用 |
| 分段控件轨道 / 滑块 | `--seg-track-bg` / `--seg-active-bg` | — | 配套 `--seg-active-shadow` |

### 3.2 文字与图标（Ink / Text）

| 场景 | 唯一推荐令牌 | 使用说明 |
| --- | --- | --- |
| 主标题 / 强调文字 / 数值 | `--ink` | 最高对比度文字、`h2`、`strong` |
| 默认正文 / 按钮标签 | `--fg` | 页面常规可读文本 |
| 次级说明 / 辅助信息 / 表格表头 | `--muted` | `.muted`、`.hint`、时间戳、副标题 |
| 占位符 / 禁用文字 / 弱提示 | `--dim` | `::placeholder`、禁用态输入框文字 |
| 侧栏文字 / 图标 / 分组标题 | `--sidebar-ink` / `--sidebar-icon` / `--sidebar-heading` | 仅侧栏导航域使用 |
| 侧栏激活文字 | `--sidebar-active-ink` | 配套 `--sidebar-active` 与 `--sidebar-hover` |
| 代码 / 路径 / 选择器 | `--code-ink`（辅 `--code-literal` / `--code-token` / `--code-property`） | 配合 `var(--mono)` 使用 |

### 3.3 边框与分隔（Border & Focus）

| 场景 | 唯一推荐令牌 | 使用说明 |
| --- | --- | --- |
| 壳体侧栏/标题栏发丝线 | `--shell-divider` | 1px 壳体边界，不用于普通卡片 |
| 弱分隔线 | `--hair` | 列表行间、卡片内部分隔（随对比度档位变化） |
| 常规结构边框 | `--line` | 卡片外框、表格容器、面板边 |
| 控件描边 / 弱控件描边 | `--glass-line` / `--glass-line-soft` | 按钮、输入框、浮层描边（随对比度档位变化） |
| 控件悬停描边 | `--line-hover` | 输入框与次级按钮 `:hover` 态（中性） |
| 选中框线 / 选中线（蓝框/蓝线） | `--selected-border` | = `--interaction`；选中节点、表格激活表头/行、选中底线与左侧指示线 |
| 交互强调 / 聚焦蓝 | `--interaction` / `--focus-border` / `--focus-ring` | 浅 `#3268c8` / 深 `#5b90e3`；输入框 `:focus` 边框、按钮 `:focus-visible` `outline`、开关开启与授权复选框 `accent-color` |
| 输入台边框 / 聚焦边框 | `--composer-border` / `--composer-focus-border` | 仅 AI 输入台使用（含拖拽悬停切换；聚焦为交互蓝） |

### 3.4 主色与语义状态（Action · Interaction · Selected · Status）

**Action（主操作，石墨/浅灰，深墨字）与 Interaction（交互，蓝）严格分义，不得互相顶替。**

| 场景 | 令牌组 | 浅色 / 深色基准 | 使用说明 |
| --- | --- | --- | --- |
| 主操作（Action） | `--primary` / `--on-primary` / `--primary-hover` / `--on-primary-hover` / `--primary-active` | `#26282c` + `#ffffff`；hover `#33363c`；active `#1b1d20` ／ `#eceeef` + `#0b0c0e`；hover `#ffffff`；active `#d4d7dc` | 单屏唯一主操作：主采集/保存/发送等实心按钮；6 套主题覆写 `--primary` / `--on-primary` 沿用各自强调色。旧 `--glass-primary` 同步为默认主操作石墨，仅作历史兼容 |
| 交互强调（Interaction） | `--interaction` / `--interaction-hover` / `--interaction-pressed` / `--interaction-soft` | `#3268c8` / `#edf3fc` ／ `#5b90e3` / `#162130` | 焦点环、输入聚焦、选中框线/底线、开关开启轨道、复选框 `accent-color`；`--interaction-soft` 是选中浅蓝的字面量真源；6 套主题按自身 `--primary*` / `--glass-selected` 覆写，不自动推默认蓝 |
| 选中态（Selected） | `--selected-bg` / `--selected-border` / `--selected-ink` | `#edf3fc` / `#3268c8` / `#1f4da0` ／ `#162130` / `#5b90e3` / `#c5dafb` | 选中节点、激活表头/行、选中标签、当前页、已选复选框与开启开关：浅蓝底 + 蓝框/蓝线 + 蓝墨；`--selected-bg` 跟随 `--glass-selected`，6 套主题蓝墨取各自 `--ink` 保证可读 |
| 中性控件（Neutral） | `--neutral-surface` / `--neutral-track` / `--neutral-thumb` | `#f7f7f8` / `#7e8794` / `#ffffff` ／ `#1c1d1f` / `#6b7280` / `#ffffff` | 非内容表面；开关关闭轨道（与白滑块 ≥ 3:1）与滑块（默认白色，6 套主题取各自 `--on-primary`）；普通工具/保存/设置钮为白底 + 细边框中性色 |
| 成功 / 正常 / 完成 | `--ok` / `--ok-soft` / `--ok-border` | `#15803d` ／ `#4ade80` | 仅语义绿：成功、完成、在线、默认健康徽标；深色同样为语义绿，不做中性灰 |
| 警告 / 待确认 / 暂停 | `--warn` / `--warn-soft` / `--warn-border` | `#b45309` ／ `#d4a756` | 琥珀警告、暂停或注意态 |
| 危险 / 错误 / 停止 | `--bad` / `--bad-soft` / `--bad-border` | `#dc2626` ／ `#e56b64` | 克制红：强停按钮、错误反馈（Hover/Active 用 `--bad-soft-strong` / `--bad-border-strong`） |
| 运行状态指示点 | `--status-idle` / `--status-running` / `--status-ok` / `--status-warn` | `#9aa0a9` / `#26282c` / `#16a34a` / `#d97706` | 7px 状态圆点与轻量运行指示 |
| 窗口关闭按钮（Windows） | `--win-close-bg` / `--win-close-bg-active` / `--win-close-ink` | — | 仅 `#titlebar` 右上角关闭按钮使用 |

### 3.5 尺度、圆角、层级与动效（Scale / Radius / Z-Index / Motion）

| 维度 | 令牌 | 值 / 规则 |
| --- | --- | --- |
| **间距网格（4px）** | `--space-1` .. `--space-6` | `4 / 8 / 12 / 16 / 20 / 24px` |
| **布局间距** | `--page-pad-x` / `--page-pad-y` / `--section-gap` / `--card-pad-x` / `--card-pad-y` / `--row-gap` / `--control-gap` | `20 / 16 / 16 / 16 / 14 / 12 / 8px` |
| **壳体尺寸** | `--titlebar-h` / `--header-h` / `--subrail-w` | `36px / 44px / 212px` |
| **行高与控件高** | `--row-xs` / `--row-sm` / `--row-md` / `--row-lg` / `--seg-h` | `28 / 32 / 40 / 48 / 26px`；别名 `--ctl-sm/md/lg` 指向 `--row-sm/md/lg` |
| **圆角** | `--radius-xs/sm/md/lg/xl/pill` | `6 / 10 / 14 / 20 / 26 / 999px` |
| **同心圆角（侧栏/控件）** | `--radius-rail` / `--radius-rail-inner` | 外 `12px` / 内 `8px` |
| **层级（z-index）** | `--z-base` / `--z-sticky` / `--z-backdrop` / `--z-dock` / `--z-popover` / `--z-flyout` / `--z-toast` / `--z-titlebar` / `--z-modal` / `--z-overlay` | `1 / 10 / 18 / 20 / 30 / 38 / 50 / 60 / 70 / 120` |
| **动效时长与缓动** | `--dur-fast` / `--dur-base` / `--dur-slow`、`--ease-out` / `--ease-spring` | `120ms / 160ms / 220ms`；常规交互统一 `--dur-fast --ease-out` |
| **排版阶梯** | `--text-xs/sm/base/md/lg/xl/hero/metric`、`--fw-regular/medium/semibold/bold`、`--lh-tight/snug/base` | 默认 `11 / 12 / 13 / 14 / 16 / 20 / 22 / 24px`（由 `--t3s-ui-size` 相对偏移派生并带下限）；字重 `400 / 500 / 600 / 700`；行高 `1.25 / 1.4 / 1.55` |
| **弹窗 3 档尺寸** | `--modal-sm-w` / `--modal-md-w` / `--modal-lg-w` × `--modal-lg-h` | `440px`（确认框）/ `640px`（常规表单）/ `min(1120px, calc(100vw - 64px)) × min(820px, calc(100vh - 56px))`（设置、用量等重型管理弹窗） |

### 3.6 历史令牌与收敛约定

- `--glass-*`（如 `--glass-sheet`、`--glass-well`、`--glass-control`、`--glass-line`）属于历史兼容命名，**视觉上已为 100% 实色，不再代表玻璃或模糊效果**；存量引用可继续保留，禁止新增任何 `--glass-*` 令牌。
- `--mon-*` 令牌组仅限任务中心 / 监控模块历史兼容，其他模块不得跨用，也禁止新增 `--mon-*` 令牌。
- 彻底废弃且禁止重新引入：`--lg-*`、`--ambient-*`、`--glass-modal-shadow`。
- **VP7 收敛**：可视化点选页旧 `--vpick-steel*` / `--vpick-switch-*` 系列已整组删除，不再保留第二套同义真源。`--vpick-accent*` 降级为全局 `--interaction*` / `--selected-ink` / `--focus-ring` 的别名；点选页本地 `--vp-ctl-*` 仅作映射层：`--vp-ctl-primary*` → `--primary` / `--on-primary` / `--primary-hover` / `--primary-active`（主采集/保存按钮为石墨，不再指向交互蓝）；`--vp-ctl-selected` / `--vp-ctl-active-bg` / `--vp-ctl-row-selected` / `--vp-ctl-col-selected` / `--vp-ctl-loop-active` → `--selected-bg`；`--vp-ctl-selected-border` / `--vp-ctl-active-border` → `--selected-border`；`--vp-ctl-active-ink` → `--selected-ink`；`--vp-ctl-switch-on(-hover)` → `--interaction(-hover)`；`--vp-ctl-switch-off` → `--neutral-track`；`--vp-ctl-switch-thumb` → `--neutral-thumb`（白色）。选中底线、行左侧指示线、激活表头下边框一律走 `--selected-border`，不得再借用 `--vp-ctl-primary`。
- 仍有页面局部令牌未继承全局真源（如 `--brand-*`、`browser-sidebar` 与 `studio-draft` 的 `model-*` 旧规则及部分页内 `color-mix`），迁移前不得继续扩用；逐页清单见 `workspace/visual-picker-ui-dec24/codex-color-vp7/report.md`。任务中心、任务监控、数据中心、大屏、设置（`t3s-*` / `t3p-*`）与 AI 采集选择/开关/焦点已接入全局 `--interaction*` / `--selected-*` / `--neutral-*` / `--ok|warn|bad`，`--mon-*` / `--tc-*` 别名保留兼容但统一指向全局真源。
- 后续新功能需要表达新表面/边框/状态时，优先复用 3.1–3.4 的全局语义令牌；确实缺失时，先在 `web/theme-colors.css` 的深色基座与浅色覆写中**成对新增**（门禁第 2 条强制校验深浅对齐）。

### 3.7 主题与对比度隔离规则

- 浅色覆写（`html[data-resolved-appearance="light"]`）、6 套内置配色主题（`t3-code / t3-chat / grove / ocean / ember / iris`）、对比度档位（`html[data-contrast="90"..."120"]`）及 `forced-colors` 降级全部收口在 `web/theme-colors.css`。
- 6 套主题仅覆写 `--bg / --outer-frame / --rail-surface / --subrail-surface / --glass-* / --line / --hair / --primary / --on-primary / --primary-active / --focus-*`，**不改壳体几何与圆角节奏**；并按自身色相解析 `--interaction = --primary`、`--interaction-hover = --primary`、`--interaction-pressed = --primary-active`、`--interaction-soft / --selected-bg = --glass-selected`、`--selected-border = --focus-ring`、`--selected-ink = --ink`、`--neutral-thumb = --on-primary`。这些别名在 `body` 层重新求值，主题覆写 `--glass-selected` 后仍最终生效；`--selected-ink` 对 6 套主题选中底均保持 `>= 4.5:1`，`--on-primary` 对各自 `--primary-active` 亦 `>= 4.5:1`，`--neutral-thumb` 对主题 `--neutral-track` 保持 `>= 3:1`。默认浅/深色不套用主题映射，保持 3.4 的 A 精确色值。对比度档位只改 `--hair` 与 `--glass-line`。
- `forced-colors: active`：映射选择器覆盖 `:root / :host / body / 浅色 body / 主题 body` 各层，`--interaction*` / `--selected-*` / `--neutral-*` / `--focus-*` / `--glass-selected` / 开关轨道与滑块映射为 `Highlight / Canvas / CanvasText`，确保 body 层别名不遮蔽系统色；点选页另有独立强制颜色块映射按钮、开关与焦点环。
- **业务 CSS 严禁编写 `[data-resolved-appearance]` 或 `[data-theme]` 条件分支**（全仓 `themeSelectors` 已清零为 `0`，由 `style:check` 门禁强卡）。

## 4. CSS 架构、分层与命名约定

### 4.1 文件职责边界

| 文件 / 目录 | 职责边界 | 允许内容 | 禁止内容 |
| --- | --- | --- | --- |
| `web/layers.css` | 全局级联层顺序声明 | `@layer reset, tokens, base, primitives, layout, features;`（在 `web/ui.js` 最前导入） | 具体组件样式规则 |
| `web/theme-colors.css` | 唯一令牌真源 | 深色基座、浅色覆写、6 套主题、对比度、`forced-colors` 令牌 | 组件布局、选择器样式规则 |
| `web/primitives/` | 通用 UI 原语组件（`@layer primitives`） | `Button`、`IconButton`、`Badge`、`Card`、`Dialog`、`EmptyState` 及展厅 `StyleguideSpecimen` | 裸色、内联 `style`、`!important`、裸 `z-index` |
| `web/ui.css`、`web/workspace-shell.css` | 全局重置、基础控件原语、壳体 | 字体/滚动条/标题栏/侧栏/基础按钮与表单/`dialog`/`#toast` | 裸颜色字面量（门禁强卡 0）、业务专属样式 |
| `web/workspace-layout.css` | 主壳体布局骨架 | 全局面板分栏、响应式壳体尺寸、弹窗骨架 | 裸色新增、模糊效果、业务控件外观重绘 |
| `web/<feature>/*.css` | 业务特性布局与局部样式 | 带模块短前缀的网格/弹性布局、间距组合、局部语义状态 | 裸标签选择器、跨模块覆盖、新增裸色或 `!important` |

### 4.2 级联分层方向

约定全项目遵循统一的逻辑分层顺序（未来迁移至原生 CSS `@layer` 时的目标序）：

`reset → tokens → base → primitives → layout → features`

- 后一层仅允许按业务需要微调布局与组合，**严禁业务层（`features`）用 `!important` 或堆砌深层 ID/标签选择器反压壳层与基础原语**。
- 需要切换显隐时统一走 HTML `[hidden]` 属性（`ui.css` 已提供 `[hidden]{display:none!important}`）。

### 4.3 命名域规范

- 业务 CSS 选择器**必须带模块短前缀**，避免跨页污染：
  - AI 采集：`.ai-*`
  - 数据中心：`.dc-*`
  - 任务中心 / 监控：`.mon-*`
  - 设置：`.t3s-*`
  - 可视化选点：`.vp-*`
  - 侧栏 / 壳体通用：`.side-*`、`.titlebar-*`、`.os-*`（新抽离的全局原语推荐前缀）
- 禁止在业务 CSS 中编写未限定作用域的裸元素选择器（`button`、`input`、`select`、`textarea`、`svg`、`h2`、`dialog` 等）。
- 禁止模块 A 直接修改模块 B 的私有类名；需要跨模块复用样式时，先上收为全局原语或公共类。

### 4.4 布局与外观解耦

- 业务页面 CSS 优先只负责**容器与排列**（`display` / `grid` / `flex` / `gap` / `padding` / `min-width: 0`）。
- 按钮、输入框、下拉框、弹窗、Toast、空状态等外观默认继承全局原语；若确有尺寸差异，优先通过 `--row-xs / --row-sm / --row-md` 等令牌档位控制，不另起炉灶重画圆角与边框。

## 5. 排版、控件与交互状态规范

### 5.1 排版阶梯（Typography Scale）

根字体基准为 `13px / 1.55`（系统字体栈：`"Segoe UI Variable Text","Segoe UI",-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei UI",sans-serif`），默认启用 `font-variant-numeric: tabular-nums` 确保表格与监控数字对齐。所有 `--text-*` 令牌在 `web/theme-colors.css` 中由 `var(--t3s-ui-size, 13px)`（对应 `html[data-ui-size]` 的 `12..16px` 设备界面字号设置）加相对偏移并经 `max(floor, …)` 下限保护派生：未设置时回退默认 `13px`，用户显式调大的选择得到保留（如 `16px` 时 `--text-base` 为 `16px`、`--text-hero` 为 `25px`），正文/元信息不得低于 `11px`（纯图标字形按钮除外）。禁止用全局 `zoom` 或 `transform: scale` 缩放界面。

| 令牌 / 层级 | 默认字号 / 字重 / 行高（含下限） | 颜色令牌 | 适用场景 |
| --- | --- | --- | --- |
| `--text-xs` 辅助 / 徽标 / 紧凑元信息 | `11px`（下限 `11px`）/ `400-500` | `--muted` 或 `--dim` | 徽标、时间戳、分组小标、快捷键提示、表头说明 |
| `--text-sm` 次级 / 密集表格 | `12px`（下限 `11px`）/ `400-500` | `--muted` 或 `--fg` | 次级说明、状态行、表格密集文本、辅助按钮 |
| `--text-base` 正文 / 常规标签 / 导航 / 控件 | `13px`（下限 `12px`）/ `400-500 / 1.4-1.55` | `--fg` | 页面正文、表单标签与输入控件、默认按钮、设置项标签与下拉框、左侧导航按钮（`>1241px` 与较窄窗口统一 `13px`）、标题栏文字（统一 `13px`） |
| `--text-md` 卡片 / 分组标题与 AI 阅读 | `14px` / `500-600` | `--ink` | 卡片头部、设置小节标题（`.t3s-section-titles h2`）、AI 输入框与镜像编辑器（`.ai-editor-mirror` / `textarea.ai-composer-editor` 同字号同行高）、正常 AI 对话（`.ai-turn-text` / `.ai-chat-reply`） |
| `--text-lg` 突出子标题 / 指标小值 | `16px` | `--ink` | 突出卡片子标题 |
| `--text-xl` 页面 / 设置页主标题 | `20px` / `600 / 1.3` | `--ink` | 页面或设置页主标题（如 `#settingsTitle`） |
| `--text-hero` 空态主标题 | `22px`（下限 `20px`）/ `600 / 1.3`（`letter-spacing: -0.02em`） | `--ink` | 仅 AI 采集空状态「今天想采集什么数据？」 |
| `--text-metric` 数值指标 | `24px`（下限 `22px`） | `--ink` | 数据概览核心数值指标（供后续数值面板使用，避免整页滥用） |

- 强调优先用字重 `500-600` 与墨色层级，不靠继续放大字号；避免 `11.5px` / `12.5px` 半像素固定字号与 `calc(var(--t3s-ui-size) * …)` 放大系数，统一归入上表令牌。
- 代码 / 路径 / ID / 数值使用 `var(--mono)`（或 `--t3s-code-font`）与独立代码字号 `--t3s-code-size`（默认 `12px`，`html[data-code-size]` 保留 `11..16px` 设置，独立于界面字号），颜色取 `--code-ink` / `--ink`，行高 `1.45-1.65`；修改字号如引起行高失调或裁切，只调整对应 `line-height`，不改控件高度或布局。

### 5.2 控件统一规格

- **按钮四类语义**（默认高度 `var(--row-sm)` 32px，内边距 `0 10px`，圆角 `var(--radius-sm)`，字重 `500`）：
  1. `button.primary`：主操作，**单屏唯一主强调按钮**，`--primary` 底 + `--on-primary` 字 + 字重 `600`。
  2. `button`（默认）：次级操作，`--glass-control` 底 + `1px solid var(--glass-line)`。
  3. `button.ghost-accent` / `button.quiet` / `button.glyph`：轻操作与工具栏图标钮；`quiet` / `glyph` 默认透明底、高 `var(--row-xs)` 28px、`glyph` 正方形无文字。
  4. `button.stop`：危险/停止操作，`--bad-soft` 底 + `--bad` 字 + `--bad-border` 描边。
- **图标尺寸**：常规按钮内 `15px`；标题栏、轻按钮（`quiet` / `add` / `ghost-accent`）`14px`；`primary` / `stop` 按钮 `13px`。纯图标按钮必须提供 `aria-label` 与 `title`。
- **表单控件**：`input`、`select`、`textarea` 默认高 `var(--row-sm)` 32px、`--glass-well` 底、`1px solid var(--glass-line)` 描边、`padding: 0 9px`；同排按钮与输入框保持等高。

### 5.3 统一 5 态交互

所有可交互控件必须支持一致的 5 态反馈，颜色/边框过渡统一使用 `var(--dur-fast) var(--ease-out)`：

1. **Default**：按 5.2 语义令牌呈现；普通工具/保存/设置钮为白底 + 1px 细边框 + 中性色，主操作（`primary`）为石墨 `--primary` 底 + `--on-primary` 字，危险/停止（`stop`）为 `--bad-soft` 底 + `--bad` 字。
2. **Hover**（`:hover:not(:disabled)`）：中性次级/ghost 按钮背景切 `--glass-hover`（中性灰，不切蓝）；主按钮切 `--primary-hover` + `--on-primary-hover`；危险/停止按钮切 `--bad-soft-strong` + `--bad-border-strong`；边框切 `--line-hover`。
3. **Active**（`:active:not(:disabled)`）：中性次级按钮切 `--control-active`；主按钮切 `--primary-active`（保持 `--on-primary` 字，不被通用按下态覆盖）；危险/停止按钮保持 `--bad-soft-strong`。
4. **Focus Visible**（`:focus-visible`）：按钮/摘要/行使用 `outline: 1px solid var(--focus-ring); outline-offset: -1px`（交互蓝）；输入框 `:focus` 使用 `border-color: var(--focus-border); box-shadow: none`。
5. **Disabled**（`:disabled`）：统一 `opacity: .4; cursor: default; box-shadow: none`（输入框切 `--dim` 文字与 `--glass-line-soft` 描边）。
6. **Selected / Checked**（选中/开启态）：底切 `--selected-bg`（浅蓝 `#EDF3FC`）、框线与底线切 `--selected-border`（交互蓝）、文字切 `--selected-ink`（蓝墨）；开关开启轨道用 `--interaction` + 白色 `--neutral-thumb` 滑块，关闭轨道用 `--neutral-track`（与白滑块 ≥ 3:1）。

## 6. 壳体与核心组件规格

### 6.1 无边框融合标题栏

- 原生装饰关闭（`src/main.rs`：`.decorations(false)` + `.shadow(true)` + `.theme(Some(Light))` + `background_color = #F6F7F9`）；Windows 上自绘标题栏。
- `#titlebar`：`position: fixed; inset: 0 0 auto 0; height: var(--titlebar-h); z-index: var(--z-titlebar); background: var(--rail-surface); border-bottom: 1px solid var(--shell-divider)`。
- 左侧 `#titlebarDrag` 展示 `OpenSilk · 个人采集工作台`；`mousedown` 左键非按钮：`detail === 2` → `win_toggle_maximize`，否则 `win_drag`。
- 右侧三枚 `40×36` 透明窗口控制按钮（`#winMin`、`#winMax`、`#winClose`），标题栏图标统一 `14px`；无玻璃、无多余背景色块。
- `body` 顶部 `padding-top: var(--titlebar-h)`；`<dialog>` 走 top layer 时覆盖标题栏，属预期行为。

### 6.2 左侧边栏（彻底扁平）

- `body > #sidebar`：`background: var(--rail-surface)`（浅色 `#f7f7f8`，= `--neutral-surface`）；`border-right: 1px solid var(--shell-divider)`；无圆角、无外阴影、无玻璃。
- `.side-search-btn`：白底 `--glass-control` + 1px `--glass-line-soft` 边 + `--radius-rail`（12px），高 `--ctl-md` 40px。
- `.side-global-menu`：竖直功能列表「新建对话 / 新建爬虫 / 任务中心 / 数据中心」，32px 高、图标 15px + 左对齐文字（字号 `var(--text-base)`，默认 `13px`）；悬停 `--sidebar-hover`，选中 `--sidebar-active`。
- `.side-bottom-dock`：底部快捷图标条（贴侧栏底边、上方 1px 分隔线），依次为「系统设置（齿轮）/ PR / 用量（柱状图）」三枚 28px 图标按钮，无文字、无阴影。`toPr` 打开 `#sideDockPopover` 锚定浮层（`position: fixed`，实色 `--pop` + 1px 描边、无投影）；`toUsage` 打开居中 `#usageModal` 对话框（`var(--modal-lg-w) × var(--modal-lg-h)`、实色 `--pop`、无投影、Esc / 遮罩 / 关闭按钮退出并还原焦点）。
- PR 面板读取 `flow_v2_workspace_pr`（Git 分支、未提交变更、origin、领先/落后、GitHub compare 链接）；用量弹窗读取 `flow_v2_usage_quotas`（直接读取本机 Codex / Antigravity / Claude / ZCode / 豆包客户端凭证并查询各自额度接口，不依赖外部 Magpie 进程），按 provider 分组展示套餐卡片、额度窗口与余额，不再展示内部 Token 预算、步数上限或近 7 天任务指标（AI Agent 的日 Token 上限与步数/Token 强停限制已移除）。
- 主面板不保留重复创建按钮；「新建对话」直接新建 AI 会话并切到 AI 采集，「新建爬虫」直接打开新建任务页；折叠态 `.compact` 宽 56px，只留图标。
- 内层图标直接插在按钮最前，文本节点由 `ui.js` 包为 `.side-label`。

### 6.3 底部输入台（composer）

- `.ai-stage`：底色 `--bg`，无环境渐变、无光团、无动画伪元素。
- `.ai-composer-host`：`background: var(--composer-bg)`；`border: 1px solid var(--composer-border)`；`border-radius: var(--radius-xl)`；`box-shadow: var(--composer-shadow)`（单层轻柔外投影，无内阴影、无 rim 高光）。
- `:focus-within`：`border-color: var(--composer-focus-border)`；拖拽悬停 `[data-drag-over="true"]` 仅描边切换，背景保持 `--composer-bg`。
- 内部控件（附件钮、模型触发钮、麦克风、发送圆钮）保持普通实色控件；发送圆钮输入为空时淡灰，就绪时实心 `--primary`。

### 6.4 中央空状态

- `.ai-hero-center`：垂直居中，`gap: 18px`，`padding-bottom: 24px`。
- `.ai-hero-title`：`今天想采集什么数据？`，`var(--text-hero)`（默认 `22px`）/ `600` / `-0.02em` / `var(--ink)`；空状态只保留标题，不放 logo、不放常用语句 / 示例胶囊。

### 6.5 浮层（实色，无玻璃）

- 所有浮层（`dialog[open]`、`#toast`、`.ai-popover`、`.ai-cmd-menu`、模型选择器、技能/权限弹层、侧栏 PR 浮层、设置与用量弹窗）均为实色底 + 1px 描边，`box-shadow: none`，不写 `backdrop-filter`。
- 弹窗统一使用 3 档尺寸令牌：`sm`（`--modal-sm-w: 440px` 确认框）、`md`（`--modal-md-w: 640px` 常规表单）、`lg`（`--modal-lg-w × --modal-lg-h` 自适应大窗，用于设置与用量等重型管理弹窗；`< 640px` 窄屏自动切换全屏）。大窗内部遵循宽窄分层：普通表单限制 `max-width: 800px` 保持舒适阅读宽度，重型列表/管理页（回收站、运行环境、采集与运行、模型连接）放开 `max-width: none` 吃满右侧宽度。
- 不存在 `LiquidGlassSurface`、`data-glass-host`、环境玻璃桥或 WebGL 画布；不再打包 `third-party/liquid-glass`。
- 按钮触发的弹层统一经 `AnchoredPopover`（`web/flow-workbench/AiAnchoredPopover.tsx`）`createPortal` 到 `.fw2`，`position: fixed` 实时读取触发按钮 `getBoundingClientRect()` 定位；触发按钮用 `data-popover-anchor="attach|model|engine|skills|permission"` 标记。
- 碰撞处理：首选侧空间不足时翻到另一侧，水平夹在视口 `12px` 安全边距内；`ResizeObserver` 监听弹层与触发按钮，窗口 resize / 任意 scroll 重新定位；自然高度取 `getBoundingClientRect().height`。
- 坐标通过 CSSOM 自定义属性（`--ai-pop-left / --ai-pop-top / --ai-pop-max-w / --ai-pop-max-h`）写入，就绪后由 `[data-anchored-ready="true"]` 显示；弹层根带 `data-composer-popover="true"`。
- 键入触发器（`$` / `@` / `/`）的命令菜单与暂存抽屉不 portal，仍以 `position: absolute; bottom: calc(100% + 10px)` 贴 composer shell 展开。

#### 6.5.1 按需技能分类

- 分类按技能自身元数据派生：优先 `SkillOption.category`，其次 id 前缀（`crawl-` 采集框架、`har-` 抓包调试、`js-` JS 工具、`captcha-` 验证码、`wechat-` 微信小程序），其余按 `tags` 领域标签。
- 页签顺序：`全部 <总数>` 之后，同类技能 ≥ 2 个的类别按数量降序成组，只有 1 个的长尾类别并入「其他」；页签自动换行全部可见。

#### 6.5.2 项目文件夹与任务/数据中心

- 侧栏「项目文件夹」位于「新建对话」与最近会话之间，行内显示文件夹名与 Python 环境徽标，悬停出现「新建采集」与「项目设置」；顶部 `+` 打开新建弹窗。沿用侧栏扁平样式。
- 每个项目文件夹可保存 `pythonPath`（`opensilk:project-folders:v1`）；弹窗支持选择 `python.exe`、调用 `flow_v2_probe_python` 检测版本与依赖、一键恢复全局默认；会话记录带 `projectId`，运行实时采集与 AI Agent 时把解释器路径传给 Rust `pythonPath`。
- 「任务中心」与「数据中心」为两个独立侧栏入口：任务中心负责任务监控与任务库（4 卡 KPI + 列表/卡片 + 分组管理 + 运行监控/定时导出子视图）；数据中心独立成页（概览指标 + 数据表浏览/入库批次与变更追踪/质量体检 & AI 语料三段页签）。任务行「数据」按钮直达数据中心对应数据表。

#### 6.5.3 权限模式与设置项

- 权限 4 模式严格对齐 t3code：`受监督`（`approval-required`）→ `自动接受编辑`（`auto-accept-edits`）→ `自动`（`auto`）→ `完全访问`（`full-access`），默认 `full-access`。
- 继承顺序：`项目覆盖 → 设备默认 → 完全访问`；设置「通用 → 新会话默认权限」写 `defaultPermissionMode`，项目弹窗可跟随全局或覆盖。
- 后端 `ai_agent_driver.py` 按模式执行写门禁；不可变护栏（验证码人工暂停、停止位）保留。
- 设置项必须接入真实运行路径：退出确认模式、时间戳格式、自动识别开关、流程图默认展开、运行窗口最大化、本地并发策略、本地运行模式与加速偏好。

## 7. 明确禁用清单（Do Not List）

| 禁止项 | 原因 | 拦截 / 约束机制 |
| --- | --- | --- |
| 组件 CSS 书写 hex / `rgb()` / `hsl()` 字面量 | 破坏深浅色与 6 套主题切换一致性 | `style:check` 门禁（新文件预算 `0`，存量只降不升） |
| `style=""` / `style={{}}` / `setAttribute('style', ...)` | 违反严格 CSP `style-src 'self'` | `style:check` 门禁 |
| 新增 `!important` | 破坏级联分层与可维护性 | `style:check` 棘轮预算 |
| `backdrop-filter` / 背景模糊 / 液态玻璃 / 漂移光团 | 违反扁平实色工作台定位 | `style:check` 门禁 + `tests/no-liquid-glass.test.mjs` |
| 浮层/卡片使用外投影（除 `--composer-shadow` 等令牌） | 保持扁平实色与 1px 描边层级 | 契约测试 + Code Review |
| 业务 CSS 写裸 `z-index` 魔法数（如 `999` / `9999`） | 导致弹层、标题栏与 Toast 互遮 | `style:check` 棘轮预算（新文件 `0`，统一使用 `--z-*`） |
| 业务 CSS 写 `[data-resolved-appearance]` 或 `[data-theme]` 分支 | 主题映射必须收口在令牌层 | `style:check` 棘轮预算（仅 `web/theme-colors.css` 豁免）+ `tests/style-system.test.mjs` |
| 业务 CSS 写裸元素选择器（`button {}`、`input {}` 等） | 引发跨视图样式污染 | 规范约定（强制模块短前缀）+ Review |
| 新增 `--lg-*` / `--ambient-*` / `--glass-*` / `--mon-*` 令牌 | 避免玻璃残留与模块私有令牌膨胀 | `style:check` 门禁（`--lg-*` / `--ambient-*` 硬拦截）+ `tests/style-system.test.mjs` + Review |

## 8. 交付自检清单（PR & AI 协作逐条打勾）

1. 窗体第一屏无黑白断层：标题栏融合、`#titlebar` 底部 `1px` 分隔线清晰，内容从 `--titlebar-h` 下方开始，右上角三枚窗口按钮可点。
2. 侧栏底色 `#F7F7F8`、画布 `#FFFFFF`、分隔线 `1px solid var(--shell-divider)`；无外壳 padding / gap、无圆角浮岛、无渐变底；主操作石墨、交互/选中蓝、语义绿/琥珀/红各归其位，未大面积用蓝。
3. 侧栏上方入口统一为 32px 图标 + 文字单列行；「新建对话」「新建爬虫」是唯一创建入口；底部只保留设置 / PR / 用量三枚图标；侧栏不再出现「运行环境」「帮助与快捷键」。
4. 输入台纯白实底 + 1px 细边 + 单层轻投影；舞台背景纯色 `--bg`，无漂移环境渐变、无点阵星屑、无内阴影。
5. 空状态只有标题「今天想采集什么数据？」，没有 logo、示例胶囊或常用语句。
6. 所有浮层为实色 + 1px 描边、无投影、无背景模糊；页面中不存在玻璃、折射、WebGL 画布或环境光团。
7. 新颜色 / 阴影先进 `web/theme-colors.css`（深色基座 + 浅色覆写），组件 CSS 零新字面量、零内联 style、零新增 `!important`。
8. 业务 CSS 全部带模块短前缀，未写裸标签选择器或跨模块覆写；未在业务 CSS 中写主题/浅色分支。
9. 同行控件等高（`32 / 40 / 48`），相邻独立控件间距 ≥ `8px`，圆角、字号、z-index、动效优先引用令牌。
10. 新增纯图标按钮均带 `aria-label` 与 `title`，5 态交互（Default / Hover / Active / Focus-Visible / Disabled）完整。
11. 已通过 `npm run style:check` 与样式契约测试；若顺手还清了存量债，已同步下调 `scripts/style-budget.json`。

## 9. 可访问性与降级

- 标题栏按钮与所有纯图标按钮有 `aria-label` / `title`；`#titlebar` 为 `role="presentation"`，不影响键盘 Tab 顺序。
- `forced-colors: active`：`--composer-*` 覆盖为 `Canvas / CanvasText / Highlight`，composer 投影归零；`--interaction*` / `--selected-*` / `--neutral-*` / `--focus-*` 在根、`body`、浅色与 6 主题 body 层同步映射为 `Highlight / Canvas / CanvasText`；点选页独立强制颜色块覆盖按钮、开关、焦点环、禁用态与授权复选框（`accent-color: auto`）。点选页选中节点/激活表头/开关开启对白底或深底的对比度：交互蓝对画布 ≥ 4.5:1，白滑块对开启轨道 ≥ 3.0:1，选中蓝墨对浅蓝底/6 主题选中底 ≥ 4.5:1。
- `prefers-reduced-motion: reduce`：composer 与发送钮去掉过渡。
- 窗口控制命令在非 Tauri 环境安全空转；样式不依赖任何 WebGL / 背景模糊能力。

## 10. 工程门禁、还债机制与参考

- **构建流水线**：`npm run build` = `tsc --noEmit` + `style:check` + `esbuild`（`dist/{index.html,app.css,app.js}`）。
- **静态门禁（`scripts/check-style.mjs`）**：
  1. `web/` CSS 中每个 `var(--token)` 必须有定义；
  2. `web/theme-colors.css` 深色基座中的颜色令牌必须有浅色覆写；
  3. 裸色字面量与 `!important` 数量不得超过 `scripts/style-budget.json`；
  4. `web/` 源码严禁内联 `style=""` / `style={{}}` / `setAttribute('style', ...)`；
  5. `web/` CSS 严禁 `backdrop-filter`；
  6. `web/` CSS 严禁废弃令牌 `--lg-*` / `--ambient-*`；
  7. 裸 `z-index: <数字>` 不得超过 `scripts/style-budget.json` 的 `zIndex` 预算（新文件预算 `0`）；
  8. 除 `web/theme-colors.css` 外，`[data-resolved-appearance]` / `[data-theme]` 选择器数量不得超过 `scripts/style-budget.json` 的 `themeSelectors` 预算（新文件预算 `0`）；
  9. **WCAG AA 对比度校验**：深/浅色 × 7 套主题（默认 + 6 套内置配色）× 15 组核心前背景配对必须满足 `>= 4.5:1`（正文/主按钮）或 `>= 3.0:1`（弱提示/图标/状态色）。
- **AI 协作规范入口**：根目录 `AGENTS.md` 与 `.agents/rules/frontend-style.md`（修改 `web/**` 时自动生效）。
- **棘轮还债机制（`scripts/style-budget.json`）**：新文件预算默认 `0`；存量债只降不升，每还清一处必须同步收紧对应文件预算（`tests/style-system.test.mjs` 会校验 `rawTotal === rawBudgetTotal`）。
- **契约测试基线**：`node --test tests/style-system.test.mjs tests/no-liquid-glass.test.mjs tests/primitives.test.mjs tests/settings-t3.test.mjs`。
- **样式展厅构建**：`npm run styleguide:build` 输出独立静态页到 `dist-styleguide/{index.html,styleguide.css,styleguide.js}`（不污染 `dist/`），支持实时切换深/浅色、7 套配色与对比度档位。
- **构建桌面端**：先 `npm run build`，停掉运行中的 `opensilk.exe`，再 `cargo build --release --locked --offline --bin opensilk`。
- **壳层原始配色与布局基线**：`third-party/open-vetta` 署名见 `web/ui.css` 头注释。
- Apple Design · Human Interface Guidelines — Color <https://developer.apple.com/design/human-interface-guidelines/color>
