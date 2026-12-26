import { defaultAppSettings } from './ToolboxAndSettingsView'
import type { AppSettingsModel } from './ToolboxAndSettingsView'

let currentSettings: AppSettingsModel = defaultAppSettings()
const listeners = new Set<(next: AppSettingsModel) => void>()

function sanitizeSettings(raw: unknown): AppSettingsModel {
  const base = defaultAppSettings()
  if (!raw || typeof raw !== 'object') return base
  const src = raw as Record<string, unknown>
  const mode = src.localRunMode === 'automatic' || src.localRunMode === 'builtin' || src.localRunMode === 'playwright'
    ? src.localRunMode
    : base.localRunMode
  return {
    openFlowByDefault: typeof src.openFlowByDefault === 'boolean' ? src.openFlowByDefault : base.openFlowByDefault,
    autoRecognize: typeof src.autoRecognize === 'boolean' ? src.autoRecognize : base.autoRecognize,
    skipDeleteConfirm: typeof src.skipDeleteConfirm === 'boolean' ? src.skipDeleteConfirm : base.skipDeleteConfirm,
    preferSpeedMode: typeof src.preferSpeedMode === 'boolean' ? src.preferSpeedMode : base.preferSpeedMode,
    runnerMaximize: typeof src.runnerMaximize === 'boolean' ? src.runnerMaximize : base.runnerMaximize,
    localRunMode: mode,
    language: 'zh-CN',
  }
}

export function getAppSettings(): AppSettingsModel {
  return currentSettings
}

export function hydrateAppSettings(raw: unknown): AppSettingsModel {
  currentSettings = sanitizeSettings(raw)
  listeners.forEach(fn => fn(currentSettings))
  return currentSettings
}

export function updateAppSettings(next: AppSettingsModel): AppSettingsModel {
  currentSettings = sanitizeSettings(next)
  listeners.forEach(fn => fn(currentSettings))
  return currentSettings
}

export function subscribeAppSettings(listener: (next: AppSettingsModel) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
