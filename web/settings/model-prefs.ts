import type { ProviderBrand } from './ProviderLogos'

export type Protocol = 'openai' | 'anthropic' | 'gemini' | 'ollama'
export type Target = { profileId: string; model: string }
export type Profile = {
  id: string
  label: string
  protocol: Protocol
  endpoint: string
  models: string[]
  keySaved: boolean
  contextWindow?: number
  contextLimit?: number
  contextLength?: number
  modelContextWindows?: Record<string, number>
}
export type Snapshot = {
  revision: string
  profiles: Profile[]
  preferred: Target | null
  fallbacks?: Target[]
  warning?: string | null
}
export type Change = {
  revision: string
  profileId: string | null
  label: string
  protocol: Protocol
  endpoint: string
  models: string[]
  key: string | null
}
export type ProfileApi = {
  profiles: () => Promise<Snapshot>
  save: (change: Change) => Promise<Snapshot>
  remove: (revision: string, profileId: string) => Promise<Snapshot>
  prefer: (revision: string, target: Target | null) => Promise<Snapshot>
}

export type JailbreakMethod = 'system' | 'user' | 'both'
export type ModelJailbreakConfig = {
  enabled: boolean
  prompt: string
  method: JailbreakMethod
}
export type ModelJailbreakMap = Record<string, ModelJailbreakConfig>
export type ModelJailbreakApi = {
  list: () => Promise<ModelJailbreakMap>
  save: (modelKey: string, config: ModelJailbreakConfig) => Promise<ModelJailbreakMap>
  remove: (modelKey: string) => Promise<ModelJailbreakMap>
}
export const JAILBREAK_METHOD_OPTIONS: ReadonlyArray<{
  value: JailbreakMethod
  label: string
  detail: string
}> = [
  { value: 'system', label: '系统提示词', detail: '注入 system prompt 顶部' },
  { value: 'user', label: '用户消息前缀', detail: '注入当次 user message 开头' },
  { value: 'both', label: '双层注入', detail: '同时注入 system 与 user' },
]
export function modelJailbreakKey(profileId: string, model: string): string {
  return `profile:${profileId}::${model}`
}
export function cliJailbreakKey(providerId: string, model: string): string {
  return `cli:${providerId}::${model}`
}

export type CliProviderId =
  | 'codex'
  | 'claude'
  | 'antigravity'
  | 'qwen'
  | 'opencode'
  | 'cursor'
  | 'copilot'
  | 'doubao'
  | 'gemini'
  | 'grok'
  | 'kiro'
  | 'amp'
  | 'cline'
  | 'kimi'
  | 'droid'

export type CliProviderView = {
  id: CliProviderId | string
  label: string
  installed: boolean
  binaryPath: string | null
  version: string | null
  authenticated: boolean
  authMethod: string | null
  accountHint: string | null
  supportsBrowserAuth: boolean
  supportsDeviceAuth: boolean
  supportsCodeSubmit: boolean
  installHint: string
  models: string[]
  modelNames?: Record<string, string>
  modelEfforts?: Record<string, string[]>
  modelContextWindows?: Record<string, number>
  contextWindow?: number
  contextLimit?: number
  preferred: boolean
  preferredModel: string | null
}

// Known Doubao CLI display names. Live `modelNames` from `model list --json` wins; this map keeps
// stale localStorage caches from flashing raw ids like "9" / "4" / "person-*" before refresh.
const DOUBAO_MODEL_LABELS: Readonly<Record<string, string>> = {
  '9': 'Auto',
  '4': 'Doubao 2.1 Turbo',
  'seed-2-2-preview': '豆包 2.2 Turbo',
  'seed-lite-7b': '豆包 2.1 Lite',
  'person-deepseek-v4-1-flash-261017': 'DeepSeek V4.1 Flash',
  'person-deepseek-v4-pro-ga-260813': 'DeepSeek V4 Pro',
  'person-kimi-k3-1-pro-highspeed-261111': 'Kimi K3.1 Pro 高速',
  'person-kimi-k3-1-pro-261111': 'Kimi K3.1 Pro',
  'person-kimi-k3-261111': 'Kimi K3',
  'person-qwen4-max': 'Qwen 4 Max',
  'person-qwen3-8-max': 'Qwen 3.8 Max',
  'person-qwen3-8-flash': 'Qwen 3.8 Flash',
  'person-glm-5-4': 'GLM 5.4',
  'person-glm-5-3-261111': 'GLM 5.3',
  'person-glm-5-3-flash-261111': 'GLM 5.3 Flash',
  'person-minimax-m4': 'MiniMax M4',
  'person-minimax-m4-highspeed': 'MiniMax M4 高速',
  'person-mimo-v2-6-pro': 'MiMo V2.6 Pro',
  'person-mimo-v2-6-flash': 'MiMo V2.6 Flash',
  'person-step-5': 'Step 5',
}

/** Visible label for a CLI model: official display name when known, otherwise the raw id without `person-`. */
export function cliModelLabel(
  provider: Pick<CliProviderView, 'modelNames' | 'id'> | null | undefined,
  model: string
): string {
  const named = provider?.modelNames?.[model]?.trim()
  if (named) return named
  if (provider?.id === 'doubao' && DOUBAO_MODEL_LABELS[model]) return DOUBAO_MODEL_LABELS[model]
  return model.replace(/^person-/, '')
}

export type CliAuthView = {
  sessionId: string
  providerId: string
  method: 'browser' | 'device' | string
  status:
    | 'idle'
    | 'opening_browser'
    | 'waiting_browser'
    | 'waiting_device_code'
    | 'waiting_code'
    | 'succeeded'
    | 'failed'
    | 'cancelled'
    | string
  authUrl: string | null
  deviceCode: string | null
  message: string
  needsCodeInput: boolean
  outputTail: string[]
}

export type OpenRouterOAuthView = {
  sessionId: string
  status: 'waiting_browser' | 'code_received' | 'exchanging' | 'succeeded' | 'failed' | 'cancelled' | string
  authUrl: string | null
  message: string
  profileId: string | null
}

export type HttpProbeResult = {
  ok: boolean
  statusCode: number | null
  latencyMs: number
  message: string
  discoveredModels: string[]
}

export type CliInstallResult = {
  providerId: string
  ok: boolean
  message: string
  outputTail: string[]
}

export type CliUpdateView = {
  providerId: string
  currentVersion: string | null
  latestVersion: string | null
  updateAvailable: boolean
  checkSupported: boolean
  source: string
  message: string
  updateCommand: string | null
}

export type ProviderAuthApi = {
  cliList: (refresh?: boolean) => Promise<CliProviderView[]>
  cliAuthStart: (providerId: string, method?: 'browser' | 'device') => Promise<CliAuthView>
  cliAuthPoll: (sessionId: string) => Promise<CliAuthView>
  cliAuthSubmit: (sessionId: string, code: string) => Promise<CliAuthView>
  cliAuthCancel: (sessionId: string) => Promise<CliAuthView>
  cliLogout: (providerId: string) => Promise<CliProviderView[]>
  cliPrefer: (providerId: string | null, model: string | null) => Promise<CliProviderView[]>
  cliInstall: (providerId: string) => Promise<CliInstallResult>
  cliCheckUpdate: (providerId: string) => Promise<CliUpdateView>
  cliUpdate: (providerId: string) => Promise<CliInstallResult>
  openrouterStart: () => Promise<OpenRouterOAuthView>
  openrouterPoll: (sessionId: string) => Promise<OpenRouterOAuthView>
  openrouterCancel: (sessionId: string) => Promise<OpenRouterOAuthView>
  openExternalUrl: (url: string) => Promise<string>
  testHttp: (profileId: string) => Promise<HttpProbeResult>
}

export const CONSOLE_KEY_URLS: Readonly<Record<string, string>> = {
  openai: 'https://platform.openai.com/api-keys',
  anthropic: 'https://console.anthropic.com/settings/keys',
  gemini: 'https://aistudio.google.com/apikey',
  openrouter: 'https://openrouter.ai/settings/keys',
  deepseek: 'https://platform.deepseek.com/api_keys',
  qwen: 'https://bailian.console.aliyun.com/?apiKey=1',
  kimi: 'https://platform.moonshot.cn/console/api-keys',
  zhipu: 'https://open.bigmodel.cn/usercenter/apikeys',
  minimax: 'https://platform.minimaxi.com/user-center/basic-information/interface-key',
  doubao: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey',
  siliconflow: 'https://cloud.siliconflow.cn/account/ak',
  xai: 'https://console.x.ai/',
  mistral: 'https://console.mistral.ai/api-keys/',
  groq: 'https://console.groq.com/keys',
  perplexity: 'https://www.perplexity.ai/settings/api',
}

export const CLI_PROVIDERS_EVENT = 'opensilk:cli-providers-updated'
export const CLI_PROVIDERS_CACHE_KEY = 'opensilk:cli-providers-cache:v2'
export const MODEL_SNAPSHOT_CACHE_KEY = 'opensilk:model-snapshot-cache:v1'

const CLI_PROVIDER_POPULARITY = [
  'codex',
  'claude',
  'antigravity',
  'doubao',
  'qwen',
  'opencode',
  'cursor',
  'copilot',
  'gemini',
  'grok',
  'kimi',
  'cline',
  'amp',
  'kiro',
  'droid',
]

/** Signed-in CLIs first, then installed-but-logged-out, then not installed; popularity within each tier. */
export function sortCliProviders(providers: CliProviderView[]): CliProviderView[] {
  const tier = (p: CliProviderView) => (p.installed && p.authenticated ? 0 : p.installed ? 1 : 2)
  const rank = (id: string) => {
    const idx = CLI_PROVIDER_POPULARITY.indexOf(id)
    return idx < 0 ? CLI_PROVIDER_POPULARITY.length : idx
  }
  return [...providers].sort((a, b) => tier(a) - tier(b) || rank(a.id) - rank(b.id))
}

export function loadCachedModelSnapshot(): Snapshot | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null
    const raw = window.localStorage.getItem(MODEL_SNAPSHOT_CACHE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<Snapshot> | null
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.profiles)) return null
    const profiles: Profile[] = parsed.profiles
      .filter(
        (p): p is Profile =>
          Boolean(p) &&
          typeof p === 'object' &&
          typeof (p as Profile).id === 'string' &&
          typeof (p as Profile).label === 'string' &&
          typeof (p as Profile).protocol === 'string' &&
          typeof (p as Profile).endpoint === 'string' &&
          Array.isArray((p as Profile).models)
      )
      .map(p => ({
        id: p.id,
        label: p.label,
        protocol: p.protocol,
        endpoint: p.endpoint,
        models: p.models.filter((m): m is string => typeof m === 'string'),
        keySaved: Boolean(p.keySaved),
      }))
    const preferred =
      parsed.preferred &&
      typeof parsed.preferred.profileId === 'string' &&
      typeof parsed.preferred.model === 'string'
        ? { profileId: parsed.preferred.profileId, model: parsed.preferred.model }
        : null
    return {
      revision: typeof parsed.revision === 'string' ? parsed.revision : '',
      profiles,
      preferred,
    }
  } catch {
    return null
  }
}

export function saveCachedModelSnapshot(snapshot: Snapshot | null): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    if (!snapshot) {
      window.localStorage.removeItem(MODEL_SNAPSHOT_CACHE_KEY)
      return
    }
    const clean: Snapshot = {
      revision: String(snapshot.revision ?? ''),
      profiles: Array.isArray(snapshot.profiles)
        ? snapshot.profiles.map(p => ({
            id: p.id,
            label: p.label,
            protocol: p.protocol,
            endpoint: p.endpoint,
            models: Array.isArray(p.models) ? p.models : [],
            keySaved: Boolean(p.keySaved),
          }))
        : [],
      preferred: snapshot.preferred
        ? { profileId: snapshot.preferred.profileId, model: snapshot.preferred.model }
        : null,
    }
    window.localStorage.setItem(MODEL_SNAPSHOT_CACHE_KEY, JSON.stringify(clean))
  } catch {
    // Ignore storage quota or sandbox errors
  }
}

export function loadCachedCliProviders(): CliProviderView[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return []
    const raw = window.localStorage.getItem(CLI_PROVIDERS_CACHE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is CliProviderView =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as CliProviderView).id === 'string' &&
        Array.isArray((item as CliProviderView).models)
    )
  } catch {
    return []
  }
}

export function saveCachedCliProviders(list: CliProviderView[]): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(CLI_PROVIDERS_CACHE_KEY, JSON.stringify(list))
  } catch {
    // Ignore storage quota or sandbox errors
  }
}

export function notifyCliProvidersUpdated(providers?: CliProviderView[]): void {
  if (Array.isArray(providers) && providers.length > 0) {
    saveCachedCliProviders(providers)
  }
  try {
    if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
      window.dispatchEvent(new CustomEvent(CLI_PROVIDERS_EVENT, { detail: { providers } }))
    }
  } catch {
    // Ignore dispatch errors
  }
}

export type ProviderPreset = {
  readonly id: string
  readonly brand: ProviderBrand
  readonly label: string
  readonly protocol: Protocol
  readonly endpoint: string
  readonly description: string
  readonly models: ReadonlyArray<string>
}

export const PROTOCOL_META: Readonly<
  Record<Protocol, { title: string; short: string; base: string; requiresKey: boolean }>
> = {
  openai: {
    title: 'OpenAI 兼容',
    short: 'OpenAI',
    base: 'https://api.openai.com/v1/',
    requiresKey: true,
  },
  anthropic: {
    title: 'Anthropic Messages',
    short: 'Anthropic',
    base: 'https://api.anthropic.com/v1/',
    requiresKey: true,
  },
  gemini: {
    title: 'Gemini generateContent',
    short: 'Gemini',
    base: 'https://generativelanguage.googleapis.com/v1beta/',
    requiresKey: true,
  },
  ollama: {
    title: 'Ollama 原生',
    short: 'Ollama',
    base: 'http://127.0.0.1:11434/',
    requiresKey: false,
  },
}

export const PROVIDER_PRESETS: ReadonlyArray<ProviderPreset> = [
  {
    id: 'openai',
    brand: 'openai',
    label: 'OpenAI',
    protocol: 'openai',
    endpoint: 'https://api.openai.com/v1/',
    description: '官方 GPT 与 o 系列推理模型',
    models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-luna'],
  },
  {
    id: 'anthropic',
    brand: 'claude',
    label: 'Anthropic (Claude)',
    protocol: 'anthropic',
    endpoint: 'https://api.anthropic.com/v1/',
    description: 'Claude Sonnet / Haiku Messages 接口',
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
  },
  {
    id: 'gemini',
    brand: 'gemini',
    label: 'Google Gemini',
    protocol: 'gemini',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta/',
    description: 'Gemini Pro / Flash 原生生成接口',
    models: ['gemini-4-carbon', 'gemini-3.8-flash'],
  },
  {
    id: 'openrouter',
    brand: 'openrouter',
    label: 'OpenRouter',
    protocol: 'openai',
    endpoint: 'https://openrouter.ai/api/v1/',
    description: '统一聚合多厂商云端模型网关',
    models: ['openai/gpt-6.3-astra', 'anthropic/claude-sonnet-5-5', 'google/gemini-4-carbon'],
  },
  {
    id: 'deepseek',
    brand: 'deepseek',
    label: 'DeepSeek',
    protocol: 'openai',
    endpoint: 'https://api.deepseek.com/v1/',
    description: 'DeepSeek Chat 与 Reasoner（OpenAI 兼容）',
    models: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    id: 'qwen',
    brand: 'qwen',
    label: '通义千问 (Qwen)',
    protocol: 'openai',
    endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/',
    description: '阿里云百炼通义千问 OpenAI 兼容接口',
    models: ['qwen-max', 'qwen-plus', 'qwen-turbo'],
  },
  {
    id: 'kimi',
    brand: 'kimi',
    label: 'Kimi (Moonshot)',
    protocol: 'openai',
    endpoint: 'https://api.moonshot.cn/v1/',
    description: '月之暗面长上下文 Kimi 模型',
    models: ['kimi-k2-0905-preview', 'moonshot-v1-8k'],
  },
  {
    id: 'zhipu',
    brand: 'zhipu',
    label: '智谱 GLM',
    protocol: 'openai',
    endpoint: 'https://open.bigmodel.cn/api/paas/v4/',
    description: '智谱开放平台 GLM 系列接口',
    models: ['glm-4.5', 'glm-4-flash'],
  },
  {
    id: 'minimax',
    brand: 'minimax',
    label: 'MiniMax',
    protocol: 'openai',
    endpoint: 'https://api.minimax.chat/v1/',
    description: 'MiniMax 开放平台对话与推理接口',
    models: ['MiniMax-M1', 'abab6.5s-chat'],
  },
  {
    id: 'doubao',
    brand: 'doubao',
    label: '豆包 (火山方舟)',
    protocol: 'openai',
    endpoint: 'https://ark.cn-beijing.volces.com/api/v3/',
    description: '字节跳动火山方舟 Doubao 模型接口',
    models: ['doubao-1-5-pro-32k-250115', 'doubao-1-5-lite-32k-250115'],
  },
  {
    id: 'siliconflow',
    brand: 'siliconflow',
    label: '硅基流动',
    protocol: 'openai',
    endpoint: 'https://api.siliconflow.cn/v1/',
    description: '高性价比国产开源模型推理网关',
    models: ['deepseek-ai/DeepSeek-V3', 'Qwen/Qwen2.5-72B-Instruct'],
  },
  {
    id: 'xai',
    brand: 'xai',
    label: 'xAI (Grok)',
    protocol: 'openai',
    endpoint: 'https://api.x.ai/v1/',
    description: 'xAI 官方 Grok 推理与对话模型',
    models: ['grok-3', 'grok-3-mini'],
  },
  {
    id: 'mistral',
    brand: 'mistral',
    label: 'Mistral AI',
    protocol: 'openai',
    endpoint: 'https://api.mistral.ai/v1/',
    description: 'Mistral 官方模型 OpenAI 兼容接口',
    models: ['mistral-large-latest', 'codestral-latest'],
  },
  {
    id: 'groq',
    brand: 'groq',
    label: 'Groq',
    protocol: 'openai',
    endpoint: 'https://api.groq.com/openai/v1/',
    description: '超低延迟 LPU 开源模型推理',
    models: ['llama-3.3-70b-versatile', 'qwen/qwen3-32b'],
  },
  {
    id: 'perplexity',
    brand: 'perplexity',
    label: 'Perplexity',
    protocol: 'openai',
    endpoint: 'https://api.perplexity.ai/',
    description: '内置联网搜索增强 Sonar 模型',
    models: ['sonar-pro', 'sonar'],
  },
  {
    id: 'ollama',
    brand: 'ollama',
    label: '本地 Ollama',
    protocol: 'ollama',
    endpoint: 'http://127.0.0.1:11434/',
    description: '本机回环服务，无需 API Key',
    models: ['qwen2.5-coder:7b', 'llama3.2:latest'],
  },
  {
    id: 'lmstudio',
    brand: 'lmstudio',
    label: 'LM Studio',
    protocol: 'openai',
    endpoint: 'http://127.0.0.1:1234/v1/',
    description: '本机 LM Studio 兼容服务（可填占位 Key）',
    models: ['local-model'],
  },
  {
    id: 'custom',
    brand: 'custom',
    label: '自定义 OpenAI',
    protocol: 'openai',
    endpoint: 'https://api.openai.com/v1/',
    description: '兼容任意 OpenAI Chat Completions 网关',
    models: ['gpt-4o-mini'],
  },
]

export const FAVORITES_STORAGE_KEY = 'opensilk.ai.favoriteModels.v1'
export const HIDDEN_MODELS_STORAGE_KEY = 'opensilk.ai.hiddenModels.v1'
export const DISABLED_PROVIDERS_STORAGE_KEY = 'opensilk.ai.disabledProviders.v1'
export const MODELS_UPDATED_EVENT = 'opensilk:models-updated'
export const MAX_MODELS_PER_PROFILE = 16
export const MAX_PROFILES_TOTAL = 16

function readStringArray(key: string): string[] {
  try {
    if (typeof localStorage === 'undefined') return []
    const raw = localStorage.getItem(key)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return Array.from(new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0)))
  } catch {
    return []
  }
}

function writeStringArray(key: string, values: ReadonlyArray<string>): void {
  try {
    if (typeof localStorage === 'undefined') return
    const unique = Array.from(new Set(values.filter(Boolean)))
    if (unique.length === 0) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, JSON.stringify(unique))
    }
  } catch {
    // Ignore storage errors
  }
}

export function modelFavKey(profileId: string, model: string): string {
  return `${profileId}:${model}`
}

export function loadFavoriteModelKeys(): string[] {
  return readStringArray(FAVORITES_STORAGE_KEY)
}

export function saveFavoriteModelKeys(keys: ReadonlyArray<string>): void {
  writeStringArray(FAVORITES_STORAGE_KEY, keys)
}

export function toggleFavoriteModelKey(favKey: string): string[] {
  const current = loadFavoriteModelKeys()
  const next = current.includes(favKey) ? current.filter(k => k !== favKey) : [...current, favKey]
  saveFavoriteModelKeys(next)
  return next
}

export function loadHiddenModelKeys(): string[] {
  return readStringArray(HIDDEN_MODELS_STORAGE_KEY)
}

export function saveHiddenModelKeys(keys: ReadonlyArray<string>): void {
  writeStringArray(HIDDEN_MODELS_STORAGE_KEY, keys)
}

export function loadDisabledProviderIds(): string[] {
  return readStringArray(DISABLED_PROVIDERS_STORAGE_KEY)
}

export function saveDisabledProviderIds(ids: ReadonlyArray<string>): void {
  writeStringArray(DISABLED_PROVIDERS_STORAGE_KEY, ids)
}

export function toggleProviderDisabled(profileId: string): string[] {
  const current = loadDisabledProviderIds()
  const next = current.includes(profileId)
    ? current.filter(id => id !== profileId)
    : [...current, profileId]
  saveDisabledProviderIds(next)
  return next
}

export function notifyModelsUpdated(snapshot?: Snapshot): void {
  if (snapshot && Array.isArray(snapshot.profiles)) {
    saveCachedModelSnapshot(snapshot)
  }
  try {
    if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
      window.dispatchEvent(new CustomEvent(MODELS_UPDATED_EVENT, { detail: { snapshot } }))
    }
  } catch {
    // Ignore dispatch errors
  }
}

export type DisplayModelGroup = 'favorite' | 'visible' | 'hidden'
export type GroupedModelItem = {
  readonly slug: string
  readonly favKey: string
  readonly group: DisplayModelGroup
  readonly isFavorite: boolean
  readonly isHidden: boolean
}

export function groupModelsForDisplay(
  models: ReadonlyArray<string>,
  options: {
    readonly profileId: string
    readonly favoriteKeys: ReadonlyArray<string>
    readonly hiddenKeys: ReadonlyArray<string>
  }
): GroupedModelItem[] {
  const favSet = new Set(options.favoriteKeys)
  const hiddenSet = new Set(options.hiddenKeys)
  const items: GroupedModelItem[] = models.map(slug => {
    const key = modelFavKey(options.profileId, slug)
    const isFavorite = favSet.has(key)
    const isHidden = hiddenSet.has(key)
    const group: DisplayModelGroup = isFavorite ? 'favorite' : isHidden ? 'hidden' : 'visible'
    return { slug, favKey: key, group, isFavorite, isHidden }
  })
  return [
    ...items.filter(item => item.group === 'favorite'),
    ...items.filter(item => item.group === 'visible'),
    ...items.filter(item => item.group === 'hidden'),
  ]
}

export function moveModelInList(
  models: ReadonlyArray<string>,
  slug: string,
  direction: -1 | 1
): string[] | null {
  const index = models.indexOf(slug)
  const nextIndex = index + direction
  if (index < 0 || nextIndex < 0 || nextIndex >= models.length) return null
  const next = [...models]
  const current = next[index]
  const swap = next[nextIndex]
  if (current === undefined || swap === undefined) return null
  next[index] = swap
  next[nextIndex] = current
  return next
}

export function normalizeModelSlug(protocol: Protocol, raw: string): string {
  const trimmed = raw.trim()
  if (protocol === 'gemini') {
    return trimmed.startsWith('models/') ? trimmed.slice('models/'.length) : trimmed
  }
  return trimmed
}

export function validateModelSlug(
  protocol: Protocol,
  raw: string,
  existing: ReadonlyArray<string>
): string | null {
  if (existing.length >= MAX_MODELS_PER_PROFILE) {
    return `每条连接最多保存 ${MAX_MODELS_PER_PROFILE} 个模型 ID。`
  }
  const slug = normalizeModelSlug(protocol, raw)
  if (!slug) return '请输入模型 ID。'
  if (slug.length > 150) return '模型 ID 长度不能超过 150 个字符。'
  if (slug.includes('::')) return '模型 ID 不能包含 "::"。'
  const pattern = protocol === 'gemini' ? /^[A-Za-z0-9._-]+$/ : /^[A-Za-z0-9._/:+-]+$/
  if (!pattern.test(slug)) {
    return protocol === 'gemini'
      ? 'Gemini 模型 ID 仅支持字母、数字及 - . _。'
      : '模型 ID 包含不支持的字符。'
  }
  const parts = slug.split('/')
  if (parts.some(p => p === '' || p === '.' || p === '..')) {
    return '模型 ID 的路径段格式无效。'
  }
  if (existing.includes(slug)) {
    return '该模型 ID 已存在于当前连接中。'
  }
  return null
}

export function parseModelSlugsInput(raw: string, protocol: Protocol): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[\r\n,，]+/)) {
    const slug = normalizeModelSlug(protocol, part)
    if (!slug || seen.has(slug)) continue
    seen.add(slug)
    out.push(slug)
  }
  return out
}

export function validateProfileLabel(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed.length < 1 || trimmed.length > 40) return '填写 1–40 个字符的连接名称。'
  if (!/^[\p{L}\p{N} \-_.()（）]+$/u.test(trimmed)) {
    return '名称仅支持中英文、数字、空格及 - _ . ( ) （ ）'
  }
  return null
}
