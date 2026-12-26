import { DEFAULT_PERMISSION_MODE, normalizePermissionMode } from '../flow-workbench/permission-modes.ts'
import type { PermissionMode } from '../flow-workbench/permission-modes.ts'

export type NotificationMode = 'off' | 'notifications' | 'sound' | 'notifications-and-sound'
export type AppToastDuration = 'default' | '6s' | '15s' | '30s'
export type NavEntryId = 'toTasks' | 'toDataCenter' | 'toTools'
export type LandingPageId = 'ai-collect' | 'tasks' | 'data-center' | 'home-templates'
export type QuitConfirmMode = 'direct' | 'hold' | 'double-click'
export type TimestampFormat = 'locale' | '24-hour' | '12-hour'
export type ComposerSubmitKeyMode = 'enter' | 'ctrl-enter'
export type AppearanceMode = 'system' | 'light' | 'dark'
export type ThemeId = 'opensilk' | 't3-code' | 't3-chat' | 'grove' | 'ocean' | 'ember' | 'iris'
export type UiDensity = 'compact' | 'comfortable' | 'relaxed'
export type SansFontPreset = 'system' | 'segoe' | 'yahei' | 'pingfang' | 'inter' | 'noto'
export type CodeFontPreset = 'system' | 'cascadia' | 'jetbrains' | 'consolas' | 'fira' | 'sfmono'
export type AiUsageTokenFormat = 'compact' | 'exact'

export type DeviceSettings = {
  notificationMode: NotificationMode
  inAppNotificationsEnabled: boolean
  appToastDuration: AppToastDuration
  hiddenNavEntries: NavEntryId[]
  sidebarCompactByDefault: boolean
  defaultLandingPage: LandingPageId
  confirmTaskDelete: boolean
  /** t3code "New threads -> Permissions" default; projects may override. */
  defaultPermissionMode: PermissionMode
  confirmQuitMode: QuitConfirmMode
  timestampFormat: TimestampFormat
  composerSubmitKey: ComposerSubmitKeyMode
  appearanceMode: AppearanceMode
  themeId: ThemeId
  appearanceContrast: number
  uiDensity: UiDensity
  panelAnimationDurationMs: number
  wordWrap: boolean
  fontFamilySans: SansFontPreset
  fontSizeInterface: number
  fontFamilyCode: CodeFontPreset
  fontSizeCode: number
  aiUsageTokenFormat: AiUsageTokenFormat
  aiUsageDetailsDefaultExpanded: boolean
  restorePromptOnStop: boolean
}

export const DEVICE_SETTINGS_STORAGE_KEY = 'opensilk:device-settings:v1'
/** Schema 2 stores explicit preferences. Readers preserve valid stored values across schema versions. */
export const DEVICE_SETTINGS_SCHEMA_VERSION = 2

export const OPTIONAL_NAV_ENTRIES: ReadonlyArray<{ id: NavEntryId; label: string }> = [
  { id: 'toTasks', label: '任务中心' },
  { id: 'toDataCenter', label: '数据中心' },
  { id: 'toTools', label: '采集工具箱' },
]

export const BUILT_IN_THEMES: ReadonlyArray<{
  id: ThemeId
  label: string
}> = [
  { id: 'opensilk', label: 'Seitti 极简' },
  { id: 't3-code', label: '冷灰蓝' },
  { id: 't3-chat', label: '绯紫' },
  { id: 'grove', label: 'Grove 森林' },
  { id: 'ocean', label: 'Ocean 深海' },
  { id: 'ember', label: 'Ember 琥珀' },
  { id: 'iris', label: 'Iris 鸢尾' },
]

export const SANS_FONT_OPTIONS: ReadonlyArray<{ id: SansFontPreset; label: string }> = [
  { id: 'system', label: '系统默认' },
  { id: 'segoe', label: 'Segoe UI Variable' },
  { id: 'yahei', label: '微软雅黑 UI' },
  { id: 'pingfang', label: '苹方 / PingFang SC' },
  { id: 'inter', label: 'Inter' },
  { id: 'noto', label: 'Noto Sans SC' },
]

export const CODE_FONT_OPTIONS: ReadonlyArray<{ id: CodeFontPreset; label: string }> = [
  { id: 'system', label: '系统等宽' },
  { id: 'cascadia', label: 'Cascadia Code' },
  { id: 'jetbrains', label: 'JetBrains Mono' },
  { id: 'consolas', label: 'Consolas' },
  { id: 'fira', label: 'Fira Code' },
  { id: 'sfmono', label: 'SF Mono' },
]

export const NOTIFICATION_MODE_OPTIONS: ReadonlyArray<{ id: NotificationMode; label: string }> = [
  { id: 'off', label: '关闭' },
  { id: 'notifications', label: '桌面通知' },
  { id: 'sound', label: '提示音' },
  { id: 'notifications-and-sound', label: '桌面通知与提示音' },
]

export const APP_TOAST_DURATION_OPTIONS: ReadonlyArray<{ id: AppToastDuration; label: string }> = [
  { id: 'default', label: '默认' },
  { id: '6s', label: '6秒' },
  { id: '15s', label: '15秒' },
  { id: '30s', label: '30秒' },
]

export const LANDING_PAGE_OPTIONS: ReadonlyArray<{ id: LandingPageId; label: string }> = [
  { id: 'ai-collect', label: 'AI 采集' },
  { id: 'tasks', label: '任务中心' },
  { id: 'data-center', label: '数据中心' },
  { id: 'home-templates', label: '新建任务' },
]

export const QUIT_CONFIRM_OPTIONS: ReadonlyArray<{ id: QuitConfirmMode; label: string }> = [
  { id: 'direct', label: '直接退出' },
  { id: 'hold', label: '长按确认' },
  { id: 'double-click', label: '双击确认' },
]

export const TIMESTAMP_FORMAT_OPTIONS: ReadonlyArray<{ id: TimestampFormat; label: string }> = [
  { id: 'locale', label: '跟随系统' },
  { id: '24-hour', label: '24 小时制' },
  { id: '12-hour', label: '12 小时制' },
]

export const COMPOSER_SUBMIT_KEY_OPTIONS: ReadonlyArray<{ id: ComposerSubmitKeyMode; label: string }> = [
  { id: 'enter', label: 'Enter' },
  { id: 'ctrl-enter', label: 'Ctrl+Enter' },
]

export const UI_DENSITY_OPTIONS: ReadonlyArray<{ id: UiDensity; label: string }> = [
  { id: 'compact', label: '紧凑' },
  { id: 'comfortable', label: '舒适（默认）' },
  { id: 'relaxed', label: '宽松' },
]

export const AI_USAGE_TOKEN_FORMAT_OPTIONS: ReadonlyArray<{ id: AiUsageTokenFormat; label: string }> = [
  { id: 'compact', label: '紧凑' },
  { id: 'exact', label: '精确数字' },
]

export const DEFAULT_DEVICE_SETTINGS: DeviceSettings = {
  notificationMode: 'off',
  inAppNotificationsEnabled: true,
  appToastDuration: 'default',
  hiddenNavEntries: [],
  sidebarCompactByDefault: false,
  defaultLandingPage: 'ai-collect',
  confirmTaskDelete: true,
  defaultPermissionMode: DEFAULT_PERMISSION_MODE,
  confirmQuitMode: 'direct',
  timestampFormat: 'locale',
  composerSubmitKey: 'enter',
  appearanceMode: 'dark',
  themeId: 'opensilk',
  appearanceContrast: 100,
  uiDensity: 'comfortable',
  panelAnimationDurationMs: 150,
  wordWrap: true,
  fontFamilySans: 'system',
  fontSizeInterface: 13,
  fontFamilyCode: 'system',
  fontSizeCode: 12,
  aiUsageTokenFormat: 'compact',
  aiUsageDetailsDefaultExpanded: false,
  restorePromptOnStop: false,
}

const NOTIFICATION_SET = new Set<string>(NOTIFICATION_MODE_OPTIONS.map(o => o.id))
const APP_TOAST_DURATION_SET = new Set<string>(APP_TOAST_DURATION_OPTIONS.map(o => o.id))
const APP_TOAST_EXPLICIT_MS: Record<string, number> = { '6s': 6000, '15s': 15000, '30s': 30000 }
const NAV_ENTRY_SET = new Set<string>(OPTIONAL_NAV_ENTRIES.map(o => o.id))
const LANDING_SET = new Set<string>(LANDING_PAGE_OPTIONS.map(o => o.id))
const QUIT_SET = new Set<string>(QUIT_CONFIRM_OPTIONS.map(o => o.id))
const TIMESTAMP_SET = new Set<string>(TIMESTAMP_FORMAT_OPTIONS.map(o => o.id))
const COMPOSER_SUBMIT_KEY_SET = new Set<string>(COMPOSER_SUBMIT_KEY_OPTIONS.map(o => o.id))
const APPEARANCE_SET = new Set<string>(['system', 'light', 'dark'])
const THEME_SET = new Set<string>(BUILT_IN_THEMES.map(o => o.id))
const DENSITY_SET = new Set<string>(UI_DENSITY_OPTIONS.map(o => o.id))
const SANS_SET = new Set<string>(SANS_FONT_OPTIONS.map(o => o.id))
const CODE_SET = new Set<string>(CODE_FONT_OPTIONS.map(o => o.id))
const AI_USAGE_TOKEN_FORMAT_SET = new Set<string>(AI_USAGE_TOKEN_FORMAT_OPTIONS.map(o => o.id))

function cloneDefaults(): DeviceSettings {
  return {
    ...DEFAULT_DEVICE_SETTINGS,
    hiddenNavEntries: [],
  }
}

function clampStepped(raw: unknown, fallback: number, min: number, max: number, step: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  const stepped = Math.round(raw / step) * step
  return Math.max(min, Math.min(max, stepped))
}

export function sanitizeDeviceSettings(raw: unknown): DeviceSettings {
  const base = cloneDefaults()
  if (!raw || typeof raw !== 'object') return base
  const src = raw as Record<string, unknown>
  const hiddenRaw = Array.isArray(src.hiddenNavEntries) ? src.hiddenNavEntries : []
  const hiddenUnique: NavEntryId[] = []
  for (const item of hiddenRaw) {
    if (typeof item === 'string' && NAV_ENTRY_SET.has(item) && !hiddenUnique.includes(item as NavEntryId)) {
      hiddenUnique.push(item as NavEntryId)
    }
  }
  return {
    notificationMode:
      typeof src.notificationMode === 'string' && NOTIFICATION_SET.has(src.notificationMode)
        ? (src.notificationMode as NotificationMode)
        : base.notificationMode,
    inAppNotificationsEnabled:
      typeof src.inAppNotificationsEnabled === 'boolean'
        ? src.inAppNotificationsEnabled
        : base.inAppNotificationsEnabled,
    appToastDuration:
      typeof src.appToastDuration === 'string' && APP_TOAST_DURATION_SET.has(src.appToastDuration)
        ? (src.appToastDuration as AppToastDuration)
        : base.appToastDuration,
    hiddenNavEntries: hiddenUnique,
    sidebarCompactByDefault:
      typeof src.sidebarCompactByDefault === 'boolean'
        ? src.sidebarCompactByDefault
        : base.sidebarCompactByDefault,
    defaultLandingPage:
      typeof src.defaultLandingPage === 'string' && LANDING_SET.has(src.defaultLandingPage)
        ? (src.defaultLandingPage as LandingPageId)
        : base.defaultLandingPage,
    confirmTaskDelete:
      typeof src.confirmTaskDelete === 'boolean' ? src.confirmTaskDelete : base.confirmTaskDelete,
    defaultPermissionMode: normalizePermissionMode(src.defaultPermissionMode),
    confirmQuitMode:
      typeof src.confirmQuitMode === 'string' && QUIT_SET.has(src.confirmQuitMode)
        ? (src.confirmQuitMode as QuitConfirmMode)
        : base.confirmQuitMode,
    timestampFormat:
      typeof src.timestampFormat === 'string' && TIMESTAMP_SET.has(src.timestampFormat)
        ? (src.timestampFormat as TimestampFormat)
        : base.timestampFormat,
    composerSubmitKey:
      typeof src.composerSubmitKey === 'string' && COMPOSER_SUBMIT_KEY_SET.has(src.composerSubmitKey)
        ? (src.composerSubmitKey as ComposerSubmitKeyMode)
        : base.composerSubmitKey,
    appearanceMode:
      typeof src.appearanceMode === 'string' && APPEARANCE_SET.has(src.appearanceMode)
        ? (src.appearanceMode as AppearanceMode)
        : base.appearanceMode,
    themeId:
      typeof src.themeId === 'string' && THEME_SET.has(src.themeId)
        ? (src.themeId as ThemeId)
        : base.themeId,
    appearanceContrast: clampStepped(src.appearanceContrast, base.appearanceContrast, 90, 120, 5),
    uiDensity:
      typeof src.uiDensity === 'string' && DENSITY_SET.has(src.uiDensity)
        ? (src.uiDensity as UiDensity)
        : base.uiDensity,
    panelAnimationDurationMs: clampStepped(
      src.panelAnimationDurationMs,
      base.panelAnimationDurationMs,
      0,
      300,
      50
    ),
    wordWrap: typeof src.wordWrap === 'boolean' ? src.wordWrap : base.wordWrap,
    fontFamilySans:
      typeof src.fontFamilySans === 'string' && SANS_SET.has(src.fontFamilySans)
        ? (src.fontFamilySans as SansFontPreset)
        : base.fontFamilySans,
    fontSizeInterface: clampStepped(src.fontSizeInterface, base.fontSizeInterface, 12, 16, 1),
    fontFamilyCode:
      typeof src.fontFamilyCode === 'string' && CODE_SET.has(src.fontFamilyCode)
        ? (src.fontFamilyCode as CodeFontPreset)
        : base.fontFamilyCode,
    fontSizeCode: clampStepped(src.fontSizeCode, base.fontSizeCode, 11, 16, 1),
    aiUsageTokenFormat:
      typeof src.aiUsageTokenFormat === 'string' && AI_USAGE_TOKEN_FORMAT_SET.has(src.aiUsageTokenFormat)
        ? (src.aiUsageTokenFormat as AiUsageTokenFormat)
        : base.aiUsageTokenFormat,
    aiUsageDetailsDefaultExpanded:
      typeof src.aiUsageDetailsDefaultExpanded === 'boolean'
        ? src.aiUsageDetailsDefaultExpanded
        : base.aiUsageDetailsDefaultExpanded,
    restorePromptOnStop:
      typeof src.restorePromptOnStop === 'boolean'
        ? src.restorePromptOnStop
        : base.restorePromptOnStop,
  }
}

function readStoredSettings(): DeviceSettings {
  try {
    if (typeof localStorage === 'undefined') return cloneDefaults()
    const raw = localStorage.getItem(DEVICE_SETTINGS_STORAGE_KEY)
    if (!raw) return cloneDefaults()
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return cloneDefaults()
    const stored = parsed as Record<string, unknown>
    const storedMode = stored.appearanceMode
    const hasExplicitMode = typeof storedMode === 'string' && APPEARANCE_SET.has(storedMode)
    // Valid stored light/dark/system and themeId are preserved on every schema version.
    // Existing profiles that predate the explicit mode keep the prior light compatibility;
    // fresh, missing and malformed storage use the dark first-use default.
    return sanitizeDeviceSettings(
      hasExplicitMode ? stored : { ...stored, appearanceMode: 'light' }
    )
  } catch {
    return cloneDefaults()
  }
}

function writeStoredSettings(next: DeviceSettings): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(
        DEVICE_SETTINGS_STORAGE_KEY,
        JSON.stringify({ ...next, settingsVersion: DEVICE_SETTINGS_SCHEMA_VERSION })
      )
    }
  } catch {
    // Ignore storage quota or restricted-mode errors
  }
}

let cachedSettings: DeviceSettings = readStoredSettings()
const listeners = new Set<(next: DeviceSettings) => void>()

function emit(): void {
  listeners.forEach(fn => fn(cachedSettings))
}

export function getDeviceSettings(): DeviceSettings {
  return cachedSettings
}

export function updateDeviceSettings(patch: Partial<DeviceSettings>): DeviceSettings {
  cachedSettings = sanitizeDeviceSettings({
    ...cachedSettings,
    ...patch,
    hiddenNavEntries: patch.hiddenNavEntries ?? cachedSettings.hiddenNavEntries,
  })
  writeStoredSettings(cachedSettings)
  emit()
  return cachedSettings
}

export function resetDeviceSettings(): DeviceSettings {
  cachedSettings = cloneDefaults()
  writeStoredSettings(cachedSettings)
  emit()
  return cachedSettings
}

export function subscribeDeviceSettings(listener: (next: DeviceSettings) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getChangedDeviceSettingLabels(settings: DeviceSettings = cachedSettings): string[] {
  const labels: string[] = []
  if (settings.notificationMode !== DEFAULT_DEVICE_SETTINGS.notificationMode) labels.push('任务通知')
  if (settings.inAppNotificationsEnabled !== DEFAULT_DEVICE_SETTINGS.inAppNotificationsEnabled) labels.push('应用内通知')
  if (settings.appToastDuration !== DEFAULT_DEVICE_SETTINGS.appToastDuration) labels.push('应用内通知显示时长')
  if (settings.hiddenNavEntries.length > 0) labels.push('导航项')
  if (settings.sidebarCompactByDefault !== DEFAULT_DEVICE_SETTINGS.sidebarCompactByDefault) labels.push('默认折叠侧栏')
  if (settings.defaultLandingPage !== DEFAULT_DEVICE_SETTINGS.defaultLandingPage) labels.push('默认启动页')
  if (settings.confirmTaskDelete !== DEFAULT_DEVICE_SETTINGS.confirmTaskDelete) labels.push('删除任务二次确认')
  if (settings.defaultPermissionMode !== DEFAULT_DEVICE_SETTINGS.defaultPermissionMode) labels.push('新会话默认权限')
  if (settings.confirmQuitMode !== DEFAULT_DEVICE_SETTINGS.confirmQuitMode) labels.push('退出快捷键确认')
  if (settings.timestampFormat !== DEFAULT_DEVICE_SETTINGS.timestampFormat) labels.push('时间戳格式')
  if (settings.composerSubmitKey !== DEFAULT_DEVICE_SETTINGS.composerSubmitKey) labels.push('AI 对话发送键')
  if (settings.appearanceMode !== DEFAULT_DEVICE_SETTINGS.appearanceMode) labels.push('外观模式')
  if (settings.themeId !== DEFAULT_DEVICE_SETTINGS.themeId) labels.push('主题')
  if (settings.appearanceContrast !== DEFAULT_DEVICE_SETTINGS.appearanceContrast) labels.push('界面对比度')
  if (settings.uiDensity !== DEFAULT_DEVICE_SETTINGS.uiDensity) labels.push('界面密度')
  if (settings.panelAnimationDurationMs !== DEFAULT_DEVICE_SETTINGS.panelAnimationDurationMs) labels.push('面板动画时长')
  if (settings.wordWrap !== DEFAULT_DEVICE_SETTINGS.wordWrap) labels.push('代码与文本自动换行')
  if (settings.fontFamilySans !== DEFAULT_DEVICE_SETTINGS.fontFamilySans) labels.push('界面字体')
  if (settings.fontSizeInterface !== DEFAULT_DEVICE_SETTINGS.fontSizeInterface) labels.push('界面字号')
  if (settings.fontFamilyCode !== DEFAULT_DEVICE_SETTINGS.fontFamilyCode) labels.push('代码字体')
  if (settings.fontSizeCode !== DEFAULT_DEVICE_SETTINGS.fontSizeCode) labels.push('代码字号')
  if (settings.aiUsageTokenFormat !== DEFAULT_DEVICE_SETTINGS.aiUsageTokenFormat) labels.push('AI 用量 Token 格式')
  if (settings.aiUsageDetailsDefaultExpanded !== DEFAULT_DEVICE_SETTINGS.aiUsageDetailsDefaultExpanded) labels.push('AI 用量明细默认展开')
  if (settings.restorePromptOnStop !== DEFAULT_DEVICE_SETTINGS.restorePromptOnStop) labels.push('停止后恢复原提示词')
  return labels
}

/** Default keeps historical success 3700ms / error 6200ms; explicit error duration is never below 6200ms. */
export function getAppToastDurationMs(appToastDuration: string, error = false): number {
  const selected = APP_TOAST_DURATION_SET.has(appToastDuration)
    ? APP_TOAST_EXPLICIT_MS[appToastDuration]
    : undefined
  if (selected === undefined) return error ? 6200 : 3700
  return error ? Math.max(6200, selected) : selected
}

export function resolveAppearance(mode: AppearanceMode, win?: Window): 'light' | 'dark' {
  if (mode === 'light' || mode === 'dark') return mode
  try {
    const target = win ?? (typeof window !== 'undefined' ? window : undefined)
    if (target && typeof target.matchMedia === 'function') {
      return target.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
    }
  } catch {
    // Fallback to dark
  }
  return 'dark'
}

export function applyDeviceSettingsToDocument(doc: Document, settings: DeviceSettings): void {
  const root = doc.documentElement
  const resolved = resolveAppearance(settings.appearanceMode, doc.defaultView ?? undefined)
  root.dataset.theme = settings.themeId
  root.dataset.appearanceMode = settings.appearanceMode
  root.dataset.resolvedAppearance = resolved
  root.dataset.contrast = String(settings.appearanceContrast)
  root.dataset.density = settings.uiDensity
  root.dataset.animMs = String(settings.panelAnimationDurationMs)
  root.dataset.wordWrap = settings.wordWrap ? 'on' : 'off'
  root.dataset.uiFont = settings.fontFamilySans
  root.dataset.uiSize = String(settings.fontSizeInterface)
  root.dataset.codeFont = settings.fontFamilyCode
  root.dataset.codeSize = String(settings.fontSizeCode)
  root.dataset.timestampFormat = settings.timestampFormat
  root.dataset.defaultPermissionMode = settings.defaultPermissionMode

  const colorSchemeMeta = doc.querySelector('meta[name="color-scheme"]')
  if (colorSchemeMeta) {
    colorSchemeMeta.setAttribute('content', resolved)
  }

  const hiddenSet = new Set<string>(settings.hiddenNavEntries)
  for (const entry of OPTIONAL_NAV_ENTRIES) {
    const btn = doc.getElementById(entry.id)
    if (btn) btn.hidden = hiddenSet.has(entry.id)
  }

  const primaryNav = doc.getElementById('primaryNav')
  if (primaryNav) {
    const titles = Array.from(primaryNav.querySelectorAll<HTMLElement>('.nav-group-title'))
    for (const title of titles) {
      let hasVisible = false
      let cursor = title.nextElementSibling
      while (cursor && !cursor.classList.contains('nav-group-title')) {
        if (cursor.tagName === 'BUTTON' && !(cursor as HTMLElement).hidden) {
          hasVisible = true
          break
        }
        cursor = cursor.nextElementSibling
      }
      title.hidden = !hasVisible
    }
  }
}

let schemeCleanup: (() => void) | null = null

export function bindSystemColorSchemeListener(onChange?: () => void): () => void {
  if (schemeCleanup) return schemeCleanup
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => undefined
  }
  const mq = window.matchMedia('(prefers-color-scheme: light)')
  const handler = () => {
    if (cachedSettings.appearanceMode === 'system') {
      applyDeviceSettingsToDocument(document, cachedSettings)
      onChange?.()
    }
  }
  if (typeof mq.addEventListener === 'function') {
    mq.addEventListener('change', handler)
    schemeCleanup = () => {
      mq.removeEventListener('change', handler)
      schemeCleanup = null
    }
  } else {
    schemeCleanup = () => undefined
  }
  return schemeCleanup
}

export function playNotificationChime(): void {
  try {
    const AudioCtor =
      typeof window !== 'undefined'
        ? (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
        : undefined
    if (!AudioCtor) return
    const ctx = new AudioCtor()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = 'sine'
    osc.frequency.setValueAtTime(660, ctx.currentTime)
    osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.09)
    gain.gain.setValueAtTime(0.06, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.22)
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 0.24)
    window.setTimeout(() => {
      void ctx.close().catch(() => undefined)
    }, 320)
  } catch {
    // Ignore audio context restrictions
  }
}

export function sendDesktopNotification(title: string, body: string): boolean {
  try {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false
    new Notification(title, { body })
    return true
  } catch {
    return false
  }
}
