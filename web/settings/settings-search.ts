import {
  formatShortcutParts,
  getResolvedKeybindings,
  isMacPlatform,
  normalizeChord,
  type KeybindingCommandId,
  type KeybindingRow,
} from './keybindings.ts'

export type SettingsSectionKey =
  | 'general'
  | 'appearance'
  | 'keybindings'
  | 'model'
  | 'prefs'
  | 'proxies'
  | 'schedule'
  | 'extensions'
  | 'env'
  | 'trash'
  | 'runtime'
  | 'device'
  | 'about'

export const SETTINGS_SEARCH_EXTENSION_TABS = ['market', 'manual', 'knowledge', 'online'] as const

export type SettingsSearchExtensionTab = (typeof SETTINGS_SEARCH_EXTENSION_TABS)[number]

export type SettingsSearchRoute = {
  readonly kind: 'extensions-tab'
  readonly tab: SettingsSearchExtensionTab
}

export type SettingsSearchNavigationRoute = SettingsSearchRoute & {
  readonly seq: number
}

export type SettingsSearchItem = {
  readonly id: string
  readonly section: SettingsSectionKey
  readonly sectionLabel: string
  readonly title: string
  readonly targetId?: string
  readonly fallbackTargetId?: string
  readonly fallbackTargetIds?: ReadonlyArray<string>
  readonly route?: SettingsSearchRoute
  readonly keywords: ReadonlyArray<string>
}

export const SETTINGS_SECTION_LABELS: Readonly<Record<SettingsSectionKey, string>> = {
  general: '通用',
  appearance: '外观',
  keybindings: '快捷键',
  model: '模型连接',
  prefs: '采集与运行',
  proxies: '代理池',
  schedule: '定时任务',
  extensions: '技能与 MCP',
  env: '工作区与环境',
  trash: '回收站',
  runtime: '运行环境',
  device: '显示器与电源',
  about: '关于',
}

export const SETTINGS_SEARCH_ITEMS: ReadonlyArray<SettingsSearchItem> = [
  // 通用
  { id: 'sec-general', section: 'general', sectionLabel: '通用', title: '通用设置', keywords: ['general', '通知', '侧栏', '确认', '启动页', '权限'] },
  { id: 'notification-mode', section: 'general', sectionLabel: '通用', title: '任务通知', targetId: 'setting-notification-mode', keywords: ['notification', '桌面', '提醒', '提示音', 'sound', 'alert'] },
  { id: 'in-app-notifications', section: 'general', sectionLabel: '通用', title: '应用内通知', targetId: 'setting-in-app-notifications', keywords: ['toast', '弹窗', '提示', 'in-app', '消息'] },
  { id: 'app-toast-duration', section: 'general', sectionLabel: '通用', title: '应用内通知显示时长', targetId: 'setting-app-toast-duration', keywords: ['toast', 'toast duration', 'duration', 'timeout', '通知时长', '显示时长', '停留时间', '持续时间', '消失', '几秒', '秒数', '6秒', '15秒', '30秒', '6s', '15s', '30s'] },
  { id: 'nav-entries', section: 'general', sectionLabel: '通用', title: '导航项', targetId: 'setting-nav-entries', keywords: ['sidebar', '菜单', '侧边栏', '隐藏', '显示', '入口'] },
  { id: 'sidebar-compact', section: 'general', sectionLabel: '通用', title: '默认折叠侧栏', targetId: 'setting-sidebar-compact', keywords: ['collapse', 'compact', '收起', '宽窄', '折叠'] },
  { id: 'default-permission', section: 'general', sectionLabel: '通用', title: '新会话默认权限', targetId: 'setting-default-permission', keywords: ['permission', 'permissions', '权限', '受监督', '自动接受编辑', '完全访问'] },
  { id: 'landing-page', section: 'general', sectionLabel: '通用', title: '默认启动页', targetId: 'setting-landing-page', keywords: ['startup', 'home', '首页', '进入', '启动'] },
  { id: 'confirm-delete', section: 'general', sectionLabel: '通用', title: '删除任务二次确认', targetId: 'setting-confirm-delete', keywords: ['confirm', 'delete', '删除', '确认', '防误触'] },
  { id: 'confirm-quit', section: 'general', sectionLabel: '通用', title: '退出快捷键确认', targetId: 'setting-confirm-quit', keywords: ['quit', 'exit', '关闭', '退出', '双击', '长按'] },
  { id: 'timestamp-format', section: 'general', sectionLabel: '通用', title: '时间戳格式', targetId: 'setting-timestamp-format', keywords: ['time', 'date', '时间', '24小时', '12小时', '时钟'] },
  { id: 'ai-usage-token-format', section: 'general', sectionLabel: '通用', title: 'AI 用量 Token 格式', targetId: 'setting-ai-usage-token-format', keywords: ['ai', 'usage', 'token', 'token format', 'format', 'compact', 'exact', 'separator', 'thousands', '用量', '显示格式', '紧凑', '精确', '精确数字', '完整数字', '千分位', '对话显示', 'ai 对话显示', '用量明细'] },
  { id: 'ai-usage-details-expanded', section: 'general', sectionLabel: '通用', title: 'AI 用量明细默认展开', targetId: 'setting-ai-usage-details-default-expanded', keywords: ['ai', 'usage', 'details', 'expanded', 'expand', 'collapsed', 'collapse', 'default', '用量', '用量明细', '请求明细', '默认展开', '默认折叠', '展开', '折叠', '明细', '对话显示', 'ai 对话显示'] },
  { id: 'restore-prompt-on-stop', section: 'general', sectionLabel: '通用', title: '停止后恢复原提示词', targetId: 'setting-restore-prompt-on-stop', keywords: ['stop', 'restore', 'prompt', 'draft', '停止', '急停', '恢复', '提示词', '原提示词', '草稿', '输入框', '对话显示', 'ai 对话显示'] },

  // 外观
  { id: 'sec-appearance', section: 'appearance', sectionLabel: '外观', title: '外观与主题', keywords: ['appearance', 'theme', '皮肤', '深色', '浅色', '字体'] },
  { id: 'appearance-mode', section: 'appearance', sectionLabel: '外观', title: '外观模式', targetId: 'setting-appearance-mode', keywords: ['light', 'dark', 'system', '浅色', '深色', '跟随系统', '夜间', '明亮'] },
  { id: 'theme-library', section: 'appearance', sectionLabel: '外观', title: '内置主题库', targetId: 'setting-theme-library', keywords: ['theme', 'palette', 'color', '主题', '配色', '冷灰蓝', '绯紫', 'grove', 'ocean', 'ember', 'iris', '碳黑'] },
  { id: 'contrast', section: 'appearance', sectionLabel: '外观', title: '界面对比度', targetId: 'setting-contrast', keywords: ['contrast', '边框', '清晰', '对比'] },
  { id: 'density', section: 'appearance', sectionLabel: '外观', title: '界面密度', targetId: 'setting-density', keywords: ['density', '紧凑', '舒适', '宽松', '间距'] },
  { id: 'animation', section: 'appearance', sectionLabel: '外观', title: '面板动画时长', targetId: 'setting-animation', keywords: ['motion', 'animation', '动画', '过渡', '减弱动效', 'ms'] },
  { id: 'word-wrap', section: 'appearance', sectionLabel: '外观', title: '代码与文本自动换行', targetId: 'setting-word-wrap', keywords: ['wrap', '换行', '代码', '日志', '折行'] },
  { id: 'ui-font', section: 'appearance', sectionLabel: '外观', title: '界面字体与字号', targetId: 'setting-ui-font', keywords: ['font', 'sans', '字体', '字号', '排版', 'segoe', 'yahei', 'pingfang', 'inter'] },
  { id: 'code-font', section: 'appearance', sectionLabel: '外观', title: '代码与等宽字体', targetId: 'setting-code-font', keywords: ['mono', 'code', '等宽', 'cascadia', 'jetbrains', 'consolas', 'fira'] },

  // 快捷键（具体命令行由 getResolvedKeybindings() 在每次查询时动态生成）
  { id: 'sec-keybindings', section: 'keybindings', sectionLabel: '快捷键', title: '快捷键配置', keywords: ['shortcut', 'hotkey', 'keybinding', '热键', '键盘', '绑定'] },
  { id: 'composer-submit-key', section: 'keybindings', sectionLabel: '快捷键', title: 'AI 对话发送键', targetId: 'setting-composer-submit-key', keywords: ['发送键', '发送', '回车', '换行', '对话发送', 'composer submit', 'enter 发送', 'ctrl enter', 'cmd enter'] },

  // 采集与智能体（模型连接）
  { id: 'sec-model', section: 'model', sectionLabel: '模型连接', title: '模型连接与 API Key', keywords: ['model', 'llm', 'api', 'key', 'openai', 'anthropic', 'gemini', 'ollama', '大模型'] },
  { id: 'model-providers-head', section: 'model', sectionLabel: '模型连接', title: '模型提供方', targetId: 'setting-model-providers-head', keywords: ['model provider', 'model providers', 'provider', 'providers', 'provider settings', 'llm provider', '模型提供方', '模型提供商', '提供方', '提供商', '模型连接', '服务商', '刷新', 'refresh'] },
  { id: 'model-provider-list', section: 'model', sectionLabel: '模型连接', title: '已配置提供方列表', targetId: 'setting-model-provider-list', fallbackTargetId: 'setting-model-providers-head', keywords: ['configured providers', 'provider list', 'model providers', '已配置提供方', '提供方列表', '模型提供方列表', '连接列表', '添加提供方', '新增提供方', 'add provider', 'new provider'] },
  { id: 'model-http-status', section: 'model', sectionLabel: '模型连接', title: '状态', targetId: 'setting-model-http-status', fallbackTargetId: 'setting-model-http-summary', fallbackTargetIds: ['setting-model-provider-list', 'setting-model-providers-head'], keywords: ['http status', 'status', 'connection status', '连接状态', '启用状态', '就绪', '已启用', '已停用'] },
  { id: 'model-http-display-name', section: 'model', sectionLabel: '模型连接', title: '显示名称', targetId: 'setting-model-http-display-name', fallbackTargetId: 'setting-model-http-summary', fallbackTargetIds: ['setting-model-provider-list', 'setting-model-providers-head'], keywords: ['display name', 'provider name', 'connection name', 'label', '名称', '连接名称', '重命名', '显示名'] },
  { id: 'model-http-credentials', section: 'model', sectionLabel: '模型连接', title: '连接与凭据', targetId: 'setting-model-http-credentials', fallbackTargetId: 'setting-model-provider-list', fallbackTargetIds: ['setting-model-providers-head'], keywords: ['connection', 'credentials', 'http', 'connection credentials', '凭据', '连接', '连接配置', '接口配置', '认证配置'] },
  { id: 'model-http-protocol', section: 'model', sectionLabel: '模型连接', title: '接口协议', targetId: 'setting-model-http-protocol', fallbackTargetId: 'setting-model-http-credentials', fallbackTargetIds: ['setting-model-provider-list', 'setting-model-providers-head'], keywords: ['protocol', 'api protocol', 'http', '协议', '接口', '接口类型', '接口协议', '兼容格式'] },
  { id: 'model-http-base-url', section: 'model', sectionLabel: '模型连接', title: 'Base URL', targetId: 'setting-model-http-base-url', fallbackTargetId: 'setting-model-http-credentials', fallbackTargetIds: ['setting-model-provider-list', 'setting-model-providers-head'], keywords: ['base url', 'baseurl', 'url', 'endpoint', 'api url', '接口地址', '请求地址', '服务地址', '地址'] },
  { id: 'model-http-api-key', section: 'model', sectionLabel: '模型连接', title: 'API Key', targetId: 'setting-model-http-api-key', fallbackTargetId: 'setting-model-http-credentials', fallbackTargetIds: ['setting-model-provider-list', 'setting-model-providers-head'], keywords: ['api key', 'apikey', 'key', 'api token', 'token', '密钥', '认证密钥', '访问密钥', '凭据'] },
  { id: 'model-http-models', section: 'model', sectionLabel: '模型连接', title: '模型列表', targetId: 'setting-model-http-models', fallbackTargetId: 'setting-model-provider-list', fallbackTargetIds: ['setting-model-providers-head'], keywords: ['model list', 'models', 'model search', 'favorite', 'sort', 'filter', '模型列表', '模型管理', '模型条目', '收藏模型', '收藏', '隐藏模型', '隐藏', '排序', '筛选模型', '搜索模型', '筛选'] },
  { id: 'model-cli-detail', section: 'model', sectionLabel: '模型连接', title: '连接详情', targetId: 'setting-model-cli-detail', fallbackTargetId: 'setting-model-cli-auth', fallbackTargetIds: ['setting-model-cli-models', 'setting-model-provider-list', 'setting-model-providers-head'], keywords: ['cli detail', 'connection details', 'connection detail', 'cli', '连接详情', 'cli 连接', '连接信息', '连接状态'] },
  { id: 'model-cli-status', section: 'model', sectionLabel: '模型连接', title: '连接状态', targetId: 'setting-model-cli-status', fallbackTargetId: 'setting-model-cli-auth', fallbackTargetIds: ['setting-model-cli-models', 'setting-model-provider-list', 'setting-model-providers-head'], keywords: ['cli status', 'connection status', 'status', 'cli', '连接状态', '登录状态', '安装状态', '未登录', '已认证', '未安装'] },
  { id: 'model-cli-install', section: 'model', sectionLabel: '模型连接', title: '安装 CLI', targetId: 'setting-model-cli-install', fallbackTargetId: 'setting-model-cli-detail', fallbackTargetIds: ['setting-model-cli-auth', 'setting-model-cli-models', 'setting-model-provider-list', 'setting-model-providers-head'], keywords: ['install cli', 'cli install', 'install', '安装 cli', '安装', '安装命令', '下载 cli'] },
  { id: 'model-cli-version', section: 'model', sectionLabel: '模型连接', title: '版本与更新', targetId: 'setting-model-cli-version', fallbackTargetId: 'setting-model-cli-detail', fallbackTargetIds: ['setting-model-cli-auth', 'setting-model-cli-models', 'setting-model-provider-list', 'setting-model-providers-head'], keywords: ['version', 'versions', 'update', 'cli version', '版本', '版本与更新', '更新', '升级', 'cli 版本'] },
  { id: 'model-cli-current-version', section: 'model', sectionLabel: '模型连接', title: '当前版本', targetId: 'setting-model-cli-current-version', fallbackTargetId: 'setting-model-cli-version', fallbackTargetIds: ['setting-model-cli-detail', 'setting-model-cli-auth', 'setting-model-cli-models', 'setting-model-provider-list', 'setting-model-providers-head'], keywords: ['current version', 'installed version', 'version', '当前版本', '版本号', '已安装版本', '版本'] },
  { id: 'model-cli-check-update', section: 'model', sectionLabel: '模型连接', title: '检查更新', targetId: 'setting-model-cli-check-update', fallbackTargetId: 'setting-model-cli-version', fallbackTargetIds: ['setting-model-cli-detail', 'setting-model-cli-auth', 'setting-model-cli-models', 'setting-model-provider-list', 'setting-model-providers-head'], keywords: ['check update', 'check for updates', 'update', '检查更新', '查看更新', '更新检查', '升级'] },
  { id: 'model-cli-auth', section: 'model', sectionLabel: '模型连接', title: '账号认证', targetId: 'setting-model-cli-auth', fallbackTargetId: 'setting-model-cli-detail', fallbackTargetIds: ['setting-model-cli-models', 'setting-model-provider-list', 'setting-model-providers-head'], keywords: ['cli auth', 'account auth', 'oauth', 'login', '账号认证', '认证', '登录', '账号', '网页登录', '扫码登录', '设备码登录', '浏览器 oauth 登录'] },
  { id: 'model-cli-models', section: 'model', sectionLabel: '模型连接', title: '可用模型', targetId: 'setting-model-cli-models', fallbackTargetId: 'setting-model-provider-list', fallbackTargetIds: ['setting-model-providers-head'], keywords: ['available models', 'model list', 'model search', 'favorite', 'default model', '可用模型', '模型列表', '模型', '搜索模型', '收藏', '收藏模型', '默认模型', '设为默认'] },

  // 采集与智能体（技能与 MCP 扩展）
  { id: 'sec-extensions', section: 'extensions', sectionLabel: '技能与 MCP', title: '技能与 MCP 扩展', keywords: ['skill', 'mcp', 'plugin', '扩展', '事件日志'] },
  { id: 'ext-tab-market', section: 'extensions', sectionLabel: '技能与 MCP', title: '市场（离线）', targetId: 'setting-ext-tab-market', route: { kind: 'extensions-tab', tab: 'market' }, keywords: ['extensions market', 'offline market', 'marketplace', 'market', '离线市场', '扩展市场', '技能市场', '市场', '离线'] },
  { id: 'ext-tab-manual', section: 'extensions', sectionLabel: '技能与 MCP', title: '本机手工管理', targetId: 'setting-ext-tab-manual', route: { kind: 'extensions-tab', tab: 'manual' }, keywords: ['manual management', 'local manual', 'manual', '本机手工管理', '手工管理', '本机管理', '技能管理', 'mcp 管理', '本机扩展'] },
  { id: 'ext-tab-knowledge', section: 'extensions', sectionLabel: '技能与 MCP', title: '项目知识', targetId: 'setting-ext-tab-knowledge', route: { kind: 'extensions-tab', tab: 'knowledge' }, keywords: ['project knowledge', 'knowledge', '项目知识库', '项目知识', '知识库', '知识'] },
  { id: 'ext-tab-online', section: 'extensions', sectionLabel: '技能与 MCP', title: '在线目录', targetId: 'setting-ext-tab-online', route: { kind: 'extensions-tab', tab: 'online' }, keywords: ['online catalog', 'online directory', 'online', '在线目录', '在线扩展', '在线公开目录', '扩展目录', '目录'] },
  { id: 'ext-manual-skills', section: 'extensions', sectionLabel: '技能与 MCP', title: '按需技能知识库', targetId: 'setting-ext-manual-skills', fallbackTargetId: 'setting-ext-tab-manual', route: { kind: 'extensions-tab', tab: 'manual' }, keywords: ['skill library', 'skills', 'skill', '按需技能知识库', '技能知识库', '按需技能', '技能库', 'skill.md'] },
  { id: 'ext-manual-skill-editor', section: 'extensions', sectionLabel: '技能与 MCP', title: '新增 / 编辑 SKILL.md', targetId: 'setting-ext-manual-skill-editor', fallbackTargetId: 'setting-ext-tab-manual', route: { kind: 'extensions-tab', tab: 'manual' }, keywords: ['skill editor', 'new skill', 'edit skill', '新增 / 编辑 skill.md', '新增/编辑 skill.md', '新增 skill', '编辑 skill', 'skill.md 编辑', '新增', '编辑'] },
  { id: 'ext-manual-mcp', section: 'extensions', sectionLabel: '技能与 MCP', title: '跨进程 MCP 客户端', targetId: 'setting-ext-manual-mcp', fallbackTargetId: 'setting-ext-tab-manual', route: { kind: 'extensions-tab', tab: 'manual' }, keywords: ['mcp client', 'mcp servers', 'mcp server', 'mcp', '跨进程 mcp 客户端', 'mcp 客户端', 'mcp 服务', '跨进程', '客户端'] },
  { id: 'ext-manual-mcp-add', section: 'extensions', sectionLabel: '技能与 MCP', title: '添加 MCP Server', targetId: 'setting-ext-manual-mcp-add', fallbackTargetId: 'setting-ext-tab-manual', route: { kind: 'extensions-tab', tab: 'manual' }, keywords: ['add mcp server', 'new mcp server', 'add mcp', 'mcp server', '添加 mcp server', '新增 mcp server', '添加 mcp', '新增 mcp', 'mcp 配置', 'mcp 添加'] },
  { id: 'ext-manual-events', section: 'extensions', sectionLabel: '技能与 MCP', title: '任务生命周期事件日志', targetId: 'setting-ext-manual-events', fallbackTargetId: 'setting-ext-tab-manual', route: { kind: 'extensions-tab', tab: 'manual' }, keywords: ['lifecycle events', 'event log', 'events', '任务生命周期事件日志', '生命周期事件', '生命周期', '事件日志', '任务事件', '事件', '日志'] },
  { id: 'ext-knowledge-scope', section: 'extensions', sectionLabel: '技能与 MCP', title: '项目知识范围', targetId: 'setting-ext-knowledge-scope', fallbackTargetId: 'setting-ext-tab-knowledge', route: { kind: 'extensions-tab', tab: 'knowledge' }, keywords: ['knowledge scope', 'project scope', '项目知识范围', '知识范围', '范围', '项目范围', '项目选择'] },
  { id: 'ext-knowledge-entries', section: 'extensions', sectionLabel: '技能与 MCP', title: '项目知识条目', targetId: 'setting-ext-knowledge-entries', fallbackTargetId: 'setting-ext-knowledge-scope', fallbackTargetIds: ['setting-ext-tab-knowledge'], route: { kind: 'extensions-tab', tab: 'knowledge' }, keywords: ['knowledge entries', 'entries', '项目知识条目', '知识条目', '条目', '知识列表', '搜索项目知识'] },
  { id: 'ext-knowledge-task-link', section: 'extensions', sectionLabel: '技能与 MCP', title: '普通任务关联（只读查询）', targetId: 'setting-ext-knowledge-task-link', fallbackTargetId: 'setting-ext-knowledge-scope', fallbackTargetIds: ['setting-ext-tab-knowledge'], route: { kind: 'extensions-tab', tab: 'knowledge' }, keywords: ['task link', 'task reference', 'ordinary task', '普通任务关联', '任务关联', '普通任务', '关联任务', '任务引用', '只读查询', '查询任务'] },
  { id: 'ext-online-root', section: 'extensions', sectionLabel: '技能与 MCP', title: '在线公开扩展目录', targetId: 'setting-ext-online-root', fallbackTargetId: 'setting-ext-tab-online', route: { kind: 'extensions-tab', tab: 'online' }, keywords: ['online catalog', 'public catalog', 'online directory', '在线公开扩展目录', '在线目录', '在线扩展目录', '公开目录', '公开元数据'] },

  // 采集与运行（prefs）
  { id: 'prefs-concurrency', section: 'prefs', sectionLabel: '采集与运行', title: '本机建议同时运行数', targetId: 'setting-prefs-concurrency-advice', keywords: ['concurrency', 'parallel', '并发', '并发数', '并发建议', '同时运行', '建议并发', '硬件基线', '基线', '软建议', '弹性并发', '内存占用', '本机建议'] },
  { id: 'prefs-open-flow', section: 'prefs', sectionLabel: '采集与运行', title: '默认展开流程图', targetId: 'setting-prefs-open-flow-default', keywords: ['flow', 'workflow', '流程图', '默认展开', '展开流程', '编辑器', '画布'] },
  { id: 'prefs-auto-recognize', section: 'prefs', sectionLabel: '采集与运行', title: '自动识别网页内容', targetId: 'setting-prefs-auto-recognize', keywords: ['recognize', 'recognition', '自动识别', '网页识别', '识别内容', '元素识别'] },
  { id: 'prefs-local-run-mode', section: 'prefs', sectionLabel: '采集与运行', title: '本地采集默认运行模式', targetId: 'setting-prefs-local-run-mode', keywords: ['run mode', 'runner', '运行模式', '默认模式', '内置浏览器', 'playwright', '本地运行', '抓取模式'] },
  { id: 'prefs-speed-mode', section: 'prefs', sectionLabel: '采集与运行', title: '本地采集优先启动加速模式', targetId: 'setting-prefs-speed-mode', keywords: ['speed', 'accelerate', 'acceleration', '加速', '加速模式', '快速启动', '优先加速'] },
  { id: 'prefs-runner-maximize', section: 'prefs', sectionLabel: '采集与运行', title: '启动本地采集窗口自动最大化', targetId: 'setting-prefs-runner-maximize', keywords: ['maximize', '窗口最大化', '最大化', '自动最大化', '运行窗口', '启动窗口'] },
  { id: 'prefs-env-health', section: 'prefs', sectionLabel: '采集与运行', title: '运行环境一键体检', targetId: 'setting-prefs-env-health', keywords: ['health', 'check', 'diagnose', '体检', '环境体检', '环境检查', '一键体检', '依赖检查'] },
  { id: 'prefs-browser-extension', section: 'prefs', sectionLabel: '采集与运行', title: '本地浏览器插件', targetId: 'setting-prefs-browser-extension', keywords: ['extension', 'browser extension', '插件', '浏览器插件', '浏览器扩展', '本地扩展', '插件状态', '已安装插件', 'chrome 插件', 'edge 插件'] },
  { id: 'prefs-restore-defaults', section: 'prefs', sectionLabel: '采集与运行', title: '恢复默认偏好', targetId: 'setting-prefs-restore-defaults', keywords: ['reset', 'restore default', '恢复默认', '默认偏好', '重置偏好', '还原设置', '重置设置'] },

  // 代理池（proxies）
  { id: 'proxy-status', section: 'proxies', sectionLabel: '代理池', title: '代理池状态', targetId: 'setting-proxy-status', keywords: ['proxy', 'proxy status', 'status', '代理状态', '代理池状态', '健康节点', '冷却', '节点统计', 'ip'] },
  { id: 'proxy-static-import', section: 'proxies', sectionLabel: '代理池', title: '批量导入静态代理', targetId: 'setting-proxy-static-import', keywords: ['import', 'static proxy', '导入', '静态代理', '批量导入', '导入节点', '默认协议', 'socks5', 'http', '地区标签'] },
  { id: 'proxy-managed-list', section: 'proxies', sectionLabel: '代理池', title: '已托管代理节点', targetId: 'setting-proxy-managed-list', fallbackTargetId: 'setting-proxy-overview', keywords: ['managed', 'proxy list', '节点列表', '代理列表', '托管节点', '代理节点列表', '已托管代理', '代理节点'] },
  { id: 'proxy-dynamic-api', section: 'proxies', sectionLabel: '代理池', title: '动态代理提取 API', targetId: 'setting-proxy-dynamic-api', keywords: ['dynamic', 'api', '动态代理', '动态代理提取', '提取源', '提取接口', '代理源', 'ttl'] },

  // 定时任务（schedule）
  { id: 'schedule-metrics', section: 'schedule', sectionLabel: '定时任务', title: '运行指标', targetId: 'setting-schedule-metrics', keywords: ['metrics', 'metric', '指标', '成功率', '总运行', '抓取行数', '代理错误', 'token', '活跃计划', '统计周期'] },
  { id: 'schedule-tray-group', section: 'schedule', sectionLabel: '定时任务', title: '托盘与后台告警', targetId: 'setting-schedule-tray-group', keywords: ['tray', '托盘', '托盘常驻', '后台运行', '托盘设置', '后台告警', '桌面偏好'] },
  { id: 'schedule-minimize-tray', section: 'schedule', sectionLabel: '定时任务', title: '关闭窗口最小化到托盘', targetId: 'setting-schedule-minimize-tray', keywords: ['minimize', '最小化', '关闭最小化', '最小化到托盘', '关闭窗口', '后台驻留'] },
  { id: 'schedule-launch-startup', section: 'schedule', sectionLabel: '定时任务', title: 'Windows 开机自启', targetId: 'setting-schedule-launch-startup', keywords: ['startup', 'boot', '开机自启', '开机启动', '自启动', '自动启动', '登录启动'] },
  { id: 'schedule-human-alert', section: 'schedule', sectionLabel: '定时任务', title: '后台遇人机校验推送告警', targetId: 'setting-schedule-human-alert', keywords: ['alert', 'captcha', 'human pause', '人机校验', '校验提醒', '断点告警', '推送告警', '验证码告警'] },
  { id: 'schedule-plan', section: 'schedule', sectionLabel: '定时任务', title: '无人值守定时计划', targetId: 'setting-schedule-plan', keywords: ['schedule', 'cron', '定时计划', '无人值守', '定时任务', '定时调度', '计划任务', '间隔分钟', '重叠策略'] },
  { id: 'schedule-notifiers', section: 'schedule', sectionLabel: '定时任务', title: '多渠道通知', targetId: 'setting-schedule-notifiers', keywords: ['notify', 'notification', 'webhook', 'smtp', '通知', '通知渠道', '多渠道', '邮件通知', '飞书', '钉钉', '企业微信', 'bark', '桌面通知'] },

  // 系统与环境
  { id: 'env-workspace', section: 'env', sectionLabel: '工作区与环境', title: '本地工作区目录', targetId: 'setting-env-workspace', keywords: ['workspace', '工作区', '工作区目录', '本地目录', '工作区路径', '项目目录', '路径', '目录'] },
  { id: 'env-python', section: 'env', sectionLabel: '工作区与环境', title: 'Python 与 Scrapy 解释器', targetId: 'setting-env-python', keywords: ['python', 'scrapy', '解释器', 'python 路径', '解释器路径', 'scrapy 解释器', '解释器环境'] },
  { id: 'remote-mobile', section: 'env', sectionLabel: '工作区与环境', title: '手机远程控制', targetId: 'settingsRemoteControlRoot', keywords: ['手机', '远程', '遥控', '局域网', '配对', '审批', 'lan', 'remote', 'phone'] },
  { id: 'sec-trash', section: 'trash', sectionLabel: '回收站', title: '任务回收站', targetId: 'setting-trash-section', keywords: ['trash', 'recycle', 'deleted', 'delete', 'restore', '回收站', '删除', '恢复', '恢复全部', '撤销', '清理', '清理缓存', '任务'] },
  { id: 'runtime-default', section: 'runtime', sectionLabel: '运行环境', title: '默认运行环境', targetId: 'setting-runtime-default', keywords: ['default', '默认', '默认浏览器', '默认环境', '启用', 'chrome', 'edge'] },
  { id: 'runtime-list', section: 'runtime', sectionLabel: '运行环境', title: '已保存的运行环境', targetId: 'setting-runtime-list', keywords: ['list', 'environment', '环境列表', '已保存', '已保存环境', '浏览器列表', '环境类型', '窗口类型', '无头', '可见窗口', '接管', 'cdp', '指纹', '指纹浏览器', 'firefox', 'camoucat', '标准安装'] },
  { id: 'runtime-health', section: 'runtime', sectionLabel: '运行环境', title: '健康状态', targetId: 'setting-runtime-health', keywords: ['health', 'probe', 'detect', '健康', '探测', '检测', '健康探测', '健康检查', '标准安装', '接管连接', '未安装', '校验拒绝', '启动失败'] },
  { id: 'runtime-isolation', section: 'runtime', sectionLabel: '运行环境', title: '隔离配置目录说明', targetId: 'setting-runtime-isolation-note', fallbackTargetId: 'setting-runtime-list', keywords: ['profile', 'isolation', '隔离', '隔离配置目录', '配置目录', '临时目录', '指纹配置目录', '用户数据目录'] },
  { id: 'device-brightness', section: 'device', sectionLabel: '显示器与电源', title: '显示器亮度', targetId: 'setting-device-brightness', keywords: ['display', 'brightness', '亮度', '屏幕亮度', '显示器', '背光', '调亮', '调暗'] },
  { id: 'device-screen-off', section: 'device', sectionLabel: '显示器与电源', title: '在此时间后关闭我的屏幕', targetId: 'setting-device-screen-off', keywords: ['power', 'idle', 'screen off', 'timeout', 'sleep', '关屏', '关闭屏幕', '熄屏', '屏幕关闭', '电源', '休眠', '接通电源', '使用电池'] },
  { id: 'about-version', section: 'about', sectionLabel: '关于', title: 'Seitti', targetId: 'setting-about-version', keywords: ['about', 'version', '版本', '版本号', '应用版本', 'seitti', 'opensilk', '应用'] },
  { id: 'about-licenses', section: 'about', sectionLabel: '关于', title: '第三方开源声明', targetId: 'setting-about-licenses', keywords: ['license', 'licenses', 'notice', 'about', '开源', '许可', '开源许可', '第三方', '开源声明', '许可证', '版权'] },
]

function rankItem(item: SettingsSearchItem, normQuery: string, tokens: ReadonlyArray<string>): number {
  const title = item.title.toLowerCase()
  const section = item.sectionLabel.toLowerCase()
  const kws = item.keywords.map(k => k.toLowerCase())
  const all = [title, section, ...kws]
  if (!tokens.every(tok => all.some(field => field.includes(tok)))) return 0
  if (title === normQuery) return 5
  if (title.startsWith(normQuery)) return 4
  if (title.includes(normQuery)) return 3
  if (kws.some(k => k === normQuery || k.startsWith(normQuery))) return 2
  return 1
}

const LEGACY_ITEM_ID_BY_COMMAND: Partial<Record<KeybindingCommandId, string>> = {
  'app.quickFinder': 'kb-finder',
  'app.toggleSidebar': 'kb-sidebar',
  'app.openSettings': 'kb-settings',
  'app.quit': 'kb-quit',
  'nav.newTask': 'kb-new',
  'tools.runConvert': 'kb-convert',
}

// 仅保留语义关键词；按键词一律来自当前有效绑定，不写入默认键。
const COMMAND_SEMANTIC_KEYWORDS: Readonly<Record<KeybindingCommandId, ReadonlyArray<string>>> = {
  'app.quickFinder': ['command', 'palette', 'finder', '搜索', '查找', '命令面板'],
  'app.toggleSidebar': ['sidebar', '折叠', '侧栏', '展开侧栏', '收起侧栏'],
  'app.openSettings': ['settings', '偏好', '偏好设置', '系统设置'],
  'app.openAbout': ['about', '帮助', 'help', '关于', 'seitti', 'opensilk'],
  'app.quit': ['quit', 'exit', '退出'],
  'nav.newTask': ['create', '新建', '新建采集任务', '采集任务', '爬虫', 'new task'],
  'nav.aiCollect': ['ai', 'ai collect', '新建对话', '对话', 'ai采集'],
  'nav.tasks': ['tasks', '任务', '任务中心', 'task center'],
  'nav.dataCenter': ['data', 'datacenter', '数据', '数据中心'],
  'nav.toolbox': ['toolbox', '工具箱', '采集工具箱', '工具'],
  'tools.runConvert': ['convert', '转换', '执行转换'],
  'settings.focusSearch': ['search', '聚焦', '搜索框', '设置搜索', '聚焦搜索'],
  'settings.close': ['close', 'back', '关闭', '返回', '关闭设置'],
}

function buildKeybindingSearchItem(row: KeybindingRow, platform: string): SettingsSearchItem {
  const parts = row.key ? formatShortcutParts(row.key, platform) : []
  const keyKeywords = row.key
    ? [parts.join('+'), parts.join(' + '), parts.join(''), parts.join(' '), row.key]
    : []
  const keywords = Array.from(
    new Set([
      row.command,
      row.group,
      row.scopeLabel,
      ...COMMAND_SEMANTIC_KEYWORDS[row.command],
      ...keyKeywords,
    ])
  )
  return {
    id: LEGACY_ITEM_ID_BY_COMMAND[row.command] ?? `kb-${row.command}`,
    section: 'keybindings',
    sectionLabel: SETTINGS_SECTION_LABELS.keybindings,
    title: row.label,
    targetId: `kb-${row.command}`,
    keywords,
  }
}

function prepareChordText(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/⌘\+?/g, 'meta+')
    .replace(/⌃\+?/g, 'ctrl+')
    .replace(/⌥\+?/g, 'alt+')
    .replace(/⇧\+?/g, 'shift+')
    .replace(/↑/g, 'arrowup')
    .replace(/↓/g, 'arrowdown')
    .replace(/←/g, 'arrowleft')
    .replace(/→/g, 'arrowright')
    .replace(/\bwin(?:dows)?\b/g, 'meta')
}

// 将组合键严格归一到当前平台的物理修饰键集合：必须恰好一个合法主键，禁止多主键退化为最后一键。
function canonicalChordForSearch(chord: string | null, platform = ''): string | null {
  if (!chord) return null
  const segments = prepareChordText(chord).split('+')
  if (segments.some(segment => !segment.trim())) return null
  const mac = isMacPlatform(platform)
  const mods = new Set<string>()
  const keys: string[] = []
  for (const segment of segments) {
    const token = segment.trim()
    if (token === 'mod' || token === 'cmdorctrl') {
      mods.add(mac ? 'cmd' : 'ctrl')
    } else if (token === 'ctrl' || token === 'control') {
      mods.add('ctrl')
    } else if (token === 'meta' || token === 'cmd' || token === 'command') {
      mods.add(mac ? 'cmd' : 'meta')
    } else if (token === 'alt' || token === 'option') {
      mods.add('alt')
    } else if (token === 'shift') {
      mods.add('shift')
    } else {
      const normalizedKey = normalizeChord(token)
      if (!normalizedKey || normalizedKey.includes('+')) return null
      keys.push(normalizedKey)
    }
  }
  const key = keys[0]
  if (keys.length !== 1 || !key) return null
  const orderedMods = ['cmd', 'ctrl', 'meta', 'alt', 'shift'].filter(mod => mods.has(mod))
  return [...orderedMods, key].join('+')
}

const SINGLE_KEY_CHORDS = new Set([
  'esc', 'escape', 'enter', 'return', 'tab', 'space', 'spacebar',
  'backspace', 'delete', 'home', 'end', 'insert', 'pageup', 'pagedown',
  'arrowup', 'arrowdown', 'arrowleft', 'arrowright', '↑', '↓', '←', '→',
])

function isChordLikeQuery(normQuery: string): boolean {
  return (
    normQuery.includes('+') ||
    /[⌘⌃⌥⇧↑↓←→]/.test(normQuery) ||
    SINGLE_KEY_CHORDS.has(normQuery) ||
    /^f\d{1,2}$/.test(normQuery)
  )
}

function runRankedSearch(
  items: ReadonlyArray<SettingsSearchItem>,
  norm: string,
  tokens: ReadonlyArray<string>
): SettingsSearchItem[] {
  return items
    .map((item, index) => ({ item, index, rank: rankItem(item, norm, tokens) }))
    .filter(entry => entry.rank > 0)
    .sort((a, b) => b.rank - a.rank || a.index - b.index)
    .map(entry => entry.item)
}

export function searchSettingsIndex(
  query: string,
  items?: ReadonlyArray<SettingsSearchItem>,
  platform = ''
): SettingsSearchItem[] {
  const norm = query.trim().toLowerCase()
  if (!norm) return []

  // 显式传入索引时保持原有纯排序接口语义。
  if (items !== undefined) {
    const tokens = norm.split(/\s+/).filter(Boolean)
    if (tokens.length === 0) return []
    return runRankedSearch(items, norm, tokens)
  }

  const rows = getResolvedKeybindings()
  if (isChordLikeQuery(norm)) {
    const tokens = norm.split(/\s+/).filter(Boolean)
    const staticMatches = runRankedSearch(SETTINGS_SEARCH_ITEMS, norm, tokens)
    const queryChord = canonicalChordForSearch(norm, platform)
    // 不合法组合不返回任何部分键匹配；合法键查询同时保留非快捷键设置的正常语义命中。
    if (!queryChord) return staticMatches
    const exactBindings = rows
      .filter(row => canonicalChordForSearch(row.key, platform) === queryChord)
      .map(row => buildKeybindingSearchItem(row, platform))
    return [...exactBindings, ...staticMatches]
  }

  const dynamicItems = rows.map(row => buildKeybindingSearchItem(row, platform))
  const tokens = norm.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return []
  return runRankedSearch([...SETTINGS_SEARCH_ITEMS, ...dynamicItems], norm, tokens)
}
