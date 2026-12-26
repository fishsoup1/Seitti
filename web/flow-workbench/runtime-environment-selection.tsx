export type RuntimeEnvironmentOption = {
  id: string
  name: string
  mode?: string
  browser_kind: string
  cdp_endpoint?: string | null
  window_mode: string
  enabled: boolean
  is_default: boolean
  revision?: number
}

export type RuntimeSelectionRequestPayload = {
  environment_id?: string
  expected_revision?: number
  expected_default_environment_id?: string
  expected_default_revision?: number
}

export const DEFAULT_RUNTIME_SELECTION = 'default'

const BROWSER_LABELS: Record<string, string> = {
  chrome: '本机 Chrome',
  edge: '本机 Edge',
  firefox: 'Playwright Firefox',
}

const WINDOW_LABELS: Record<string, string> = {
  headless: '无头',
  visible: '可见窗口',
}

export function normalizeRuntimeEnvironments(input: unknown): RuntimeEnvironmentOption[] {
  if (!Array.isArray(input)) return []
  const result: RuntimeEnvironmentOption[] = []
  for (const item of input) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    if (typeof record.id !== 'string' || !record.id) continue
    if (typeof record.name !== 'string' || !record.name) continue
    result.push({
      id: record.id,
      name: record.name,
      mode: typeof record.mode === 'string' ? record.mode : 'standard',
      browser_kind: typeof record.browser_kind === 'string' ? record.browser_kind : '',
      cdp_endpoint: typeof record.cdp_endpoint === 'string' ? record.cdp_endpoint : null,
      window_mode: typeof record.window_mode === 'string' ? record.window_mode : '',
      enabled: record.enabled === true,
      is_default: record.is_default === true,
      revision: typeof record.revision === 'number' ? record.revision : undefined,
    })
  }
  return result
}

export function defaultRuntimeEnvironment(
  environments: RuntimeEnvironmentOption[],
): RuntimeEnvironmentOption | null {
  return environments.find(env => env.is_default) ?? null
}

export function runtimeEnvironmentOptionLabel(env: RuntimeEnvironmentOption): string {
  const browser = BROWSER_LABELS[env.browser_kind] ?? env.browser_kind ?? '浏览器'
  const mode = WINDOW_LABELS[env.window_mode] ?? env.window_mode ?? '未知模式'
  const tags =
    env.mode === 'attach'
      ? ['接管浏览器', env.cdp_endpoint ?? '本机 CDP']
      : env.mode === 'fingerprint'
        ? ['Camoucat 指纹', mode]
        : env.mode === 'firefox'
          ? ['Firefox 隔离', browser, mode]
          : [browser, mode]
  if (env.is_default) tags.push('设置默认')
  if (!env.enabled) tags.push('已禁用')
  return `${env.name} · ${tags.join(' · ')}`
}

/**
 * Explicit pick overrides only THIS run; default carries the displayed global
 * default ID/revision. The backend compares these against the immutable
 * prepared snapshot and refuses stale/updated/deleted/disabled selections with
 * `runtime_selection_stale` (or its specific block code) instead of launching
 * a different configuration. UI never sends snapshot ids, executable paths,
 * profiles, shell args or connection endpoints.
 */
export function buildRuntimeSelectionRequest(
  selection: string,
  environments: RuntimeEnvironmentOption[],
): RuntimeSelectionRequestPayload {
  if (!selection || selection === DEFAULT_RUNTIME_SELECTION) {
    const defaultEnv = defaultRuntimeEnvironment(environments)
    if (!defaultEnv) return {}
    return {
      expected_default_environment_id: defaultEnv.id,
      expected_default_revision: typeof defaultEnv.revision === 'number' ? defaultEnv.revision : 0,
    }
  }
  const selected = environments.find(env => env.id === selection)
  return {
    environment_id: selection,
    expected_revision: typeof selected?.revision === 'number' ? selected.revision : 0,
  }
}

export function runtimeSelectionIssue(
  environments: RuntimeEnvironmentOption[],
  selection: string,
): string | null {
  if (environments.length === 0) {
    return '尚未保存任何运行环境：请先到「设置 → 运行环境」创建并设为默认；本入口不会静默回退到旧版或其他浏览器。'
  }
  if (!selection || selection === DEFAULT_RUNTIME_SELECTION) {
    const defaultEnv = defaultRuntimeEnvironment(environments)
    if (!defaultEnv) {
      return '设置中尚未指定默认运行环境：请到「设置 → 运行环境」设为默认，或显式选择本次环境；不会自动改用其他浏览器。'
    }
    if (!defaultEnv.enabled) {
      return `设置中的默认运行环境「${defaultEnv.name}」已被禁用：请到设置中启用或更换；不会自动改用其他浏览器。`
    }
    if (typeof defaultEnv.revision !== 'number') {
      return '默认运行环境缺少配置版本信息：请刷新运行环境列表后重试；不会启动未确认配置。'
    }
    return null
  }
  const selected = environments.find(env => env.id === selection)
  if (!selected) {
    return '所选运行环境已不存在（可能已在设置中删除）：请刷新后重新选择；不会自动改用默认或其他浏览器。'
  }
  if (!selected.enabled) {
    return `所选运行环境「${selected.name}」已禁用：请到设置中启用或重新选择；不会自动改用默认或其他浏览器。`
  }
  if (typeof selected.revision !== 'number') {
    return '所选运行环境缺少配置版本信息：请刷新运行环境列表后重试；不会启动未确认配置。'
  }
  return null
}

export type RuntimeRunBinding = {
  contract?: string
  selection?: string
  snapshot_id?: string
  environment_id?: string
  environment_name?: string
  mode?: string
  browser_kind?: string
  window_mode?: string
  snapshot_created_at_ms?: number
}

export function runtimeRunBindingText(
  workerKind: 'browser' | 'http',
  runtime?: RuntimeRunBinding | null,
): { text: string; legacy: boolean; tone: 'ok' | 'info' | 'warn' } {
  if (workerKind === 'http') {
    return { text: 'HTTP 静态请求池不使用浏览器运行环境。', legacy: false, tone: 'info' }
  }
  if (!runtime) {
    return {
      text: '旧版兼容浏览器运行（未绑定运行环境快照；不是本次用户所选运行环境）。',
      legacy: true,
      tone: 'warn',
    }
  }
  const selectionLabel = runtime.selection === 'explicit' ? '本次显式选择' : '跟随设置默认'
  const browser =
    runtime.mode === 'fingerprint'
      ? 'Camoucat 指纹'
      : runtime.mode === 'firefox'
        ? 'Playwright Firefox'
        : BROWSER_LABELS[runtime.browser_kind ?? ''] ?? runtime.browser_kind ?? '浏览器'
  const mode = WINDOW_LABELS[runtime.window_mode ?? ''] ?? runtime.window_mode ?? '未知模式'
  const snapshot = runtime.snapshot_id ? runtime.snapshot_id.slice(0, 8) : '—'
  return {
    text: `${runtime.environment_name ?? '运行环境'} · ${browser} · ${mode} · ${selectionLabel} · 快照 ${snapshot}`,
    legacy: false,
    tone: 'ok',
  }
}

type RuntimeEnvironmentSelectorProps = {
  environments: RuntimeEnvironmentOption[]
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  loading?: boolean
  loadError?: string | null
  onRetry?: () => void
  onOpenSettings?: () => void
  active?: boolean
  activeRunLabel?: string | null
}

export function RuntimeEnvironmentSelector({
  environments,
  value,
  onChange,
  disabled = false,
  loading = false,
  loadError = null,
  onRetry,
  onOpenSettings,
  active = false,
  activeRunLabel = null,
}: RuntimeEnvironmentSelectorProps) {
  const defaultEnv = defaultRuntimeEnvironment(environments)
  const issue = loading || loadError ? null : runtimeSelectionIssue(environments, value)
  return (
    <div className="lp-subsection" data-testid="lp-runtime-environment-field" aria-label="运行环境">
      <div className="lp-form-grid">
        <label className="lp-field">
          <span>运行环境（仅浏览器普通上下文）</span>
          <select
            value={value}
            data-testid="lp-runtime-environment"
            aria-label="本次运行环境"
            disabled={disabled || loading || Boolean(loadError)}
            onChange={event => onChange(event.target.value)}
          >
            <option value={DEFAULT_RUNTIME_SELECTION}>
              {defaultEnv
                ? `默认（跟随设置：${defaultEnv.name}${defaultEnv.enabled ? '' : ' · 已禁用'}）`
                : '默认（设置中尚未指定默认环境）'}
            </option>
            {environments.map(env => (
              <option key={env.id} value={env.id} disabled={!env.enabled}>
                {runtimeEnvironmentOptionLabel(env)}
              </option>
            ))}
          </select>
        </label>
        <div className="lp-field lp-field-block">
          <span>设置入口</span>
          <div className="lp-actions">
            <button
              type="button"
              data-testid="lp-runtime-open-settings"
              disabled={!onOpenSettings}
              onClick={() => onOpenSettings?.()}
            >
              前往 设置 → 运行环境
            </button>
            <button
              type="button"
              data-testid="lp-runtime-refresh"
              disabled={loading || !onRetry}
              onClick={() => onRetry?.()}
            >
              {loading ? '读取中…' : '刷新运行环境列表'}
            </button>
          </div>
        </div>
      </div>

      {active && (
        <div className="lp-meta-line" data-testid="lp-runtime-active-note">
          当前运行中的任务已绑定提交时的不可变快照
          {activeRunLabel ? `（${activeRunLabel}）` : ''}；下方选择与设置改动只影响下一次新运行，不影响当前 run 的暂停/恢复。
        </div>
      )}
      {loading && (
        <div className="lp-meta-line" data-testid="lp-runtime-loading">
          正在读取设置中保存的运行环境…
        </div>
      )}
      {loadError && (
        <div className="lp-banner" data-tone="bad" role="alert" data-testid="lp-runtime-environment-error">
          读取运行环境失败：{loadError}
        </div>
      )}
      {!loading && !loadError && environments.length === 0 && (
        <div className="lp-banner" data-tone="warn" role="status" data-testid="lp-runtime-no-environment">
          尚未保存任何运行环境。请先到「设置 → 运行环境」创建并设为默认后再启动浏览器任务；本入口会阻止启动，
          不会静默回退到旧版浏览器，也不会改用其他浏览器。
        </div>
      )}
      {issue && environments.length > 0 && (
        <div className="lp-banner" data-tone="warn" role="alert" data-testid="lp-runtime-environment-blocked">
          {issue}
        </div>
      )}
      <div className="lp-meta-line" data-testid="lp-runtime-mode-note">
        默认跟随设置中的默认环境；手动选择只对本次运行生效，不会修改设置默认。环境缺失、已禁用、浏览器不可用、签名校验失败，
        或设置中的环境/默认在确认后被修改、删除、禁用（版本已过期）时会明确阻断并要求刷新，不会自动切换到另一个浏览器。
        旧版兼容仅保留给未声明运行环境的历史调用，不会被标记为本次所选环境。
      </div>
    </div>
  )
}