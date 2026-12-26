export type BrowserKind = 'chrome' | 'edge' | 'firefox'
export type WindowMode = 'headless' | 'visible'
export type EnvironmentMode = 'standard' | 'firefox' | 'fingerprint' | 'attach'
export type ManagedEngine = 'camoucat' | 'firefox'
export type EngineStatusEntry = {
  installed: boolean
  executable: string | null
  version: string | null
  detail?: string
}
export type RuntimeEngineStatus = {
  engine_root: string
  camoucat_version: string
  camoucat: EngineStatusEntry
  firefox: EngineStatusEntry
  python_available: boolean
}
export type BrowserSource = 'auto_detected' | 'explicit_approved'
export type PathMode = 'auto' | 'explicit'

export type RuntimeSystemInfo = {
  schema_version: number
  snapshot_schema_version: number
  ipc_contract_version: number
  root_dir: string
  database_path: string
  profile_root: string
}

export type RuntimeEnvironment = {
  id: string
  name: string
  mode: EnvironmentMode
  browser_kind: BrowserKind
  browser_path: string | null
  cdp_endpoint: string | null
  window_mode: WindowMode
  enabled: boolean
  is_default: boolean
  revision: number
  created_at_ms: number
  updated_at_ms: number
}

export type CreateEnvironmentInput = {
  name: string
  mode: EnvironmentMode
  browser_kind: BrowserKind
  browser_path: string | null
  cdp_endpoint: string | null
  window_mode: WindowMode
  enabled: boolean
  is_default: boolean
}

export type UpdateEnvironmentInput = {
  name: string
  mode: EnvironmentMode
  browser_kind: BrowserKind
  browser_path: string | null
  cdp_endpoint: string | null
  window_mode: WindowMode
  enabled: boolean
  expected_revision: number
}

export type RejectedCandidate = {
  path: string
  reason: string
}

export type BrowserDetectionEntry = {
  browser_kind: BrowserKind
  detected: boolean
  executable: string | null
  version: string | null
  company: string | null
  product_name: string | null
  source: BrowserSource | null
  searched_roots: string[]
  reason: string | null
  rejected_candidates: RejectedCandidate[]
}

export type ProbeDetection = {
  status: 'detected' | 'not_found' | 'rejected'
  executable: string | null
  version: string | null
  source: BrowserSource | null
  company: string | null
  product_name: string | null
  detail: string | null
  searched_roots: string[]
}

export type ProbeLaunch = {
  status: 'healthy' | 'not_attempted' | 'failed'
  attempted: boolean
  fixture_navigation_observed: boolean
  fixture_beacon_received: boolean
  elapsed_ms: number
  error: string | null
}

export type ProbeReport = {
  environment_id: string
  environment_name: string
  mode?: EnvironmentMode
  browser_kind: BrowserKind
  cdp_endpoint?: string | null
  configured_path_mode: PathMode
  window_mode: WindowMode
  checked_at_ms: number
  detection: ProbeDetection
  launch: ProbeLaunch
  cleanup: { process_tree_terminated: boolean; profile_removed: boolean } | null
  overall: 'healthy' | 'not_detected' | 'rejected' | 'launch_failed'
}

export type HealthState = 'untested' | 'detected' | 'trust-rejected' | 'missing' | 'healthy' | 'failed'

export type HealthObservation =
  | { kind: 'detection'; state: HealthState; checkedAtMs: number; detection: BrowserDetectionEntry }
  | { kind: 'probe'; state: HealthState; checkedAtMs: number; probe: ProbeReport }

export const HEALTH_LABELS: Readonly<Record<HealthState, string>> = {
  untested: '未测试',
  detected: '已检测',
  'trust-rejected': '校验拒绝',
  missing: '未安装',
  healthy: '健康',
  failed: '启动失败',
}

export const BROWSER_LABELS: Readonly<Record<BrowserKind, string>> = {
  chrome: 'Chrome',
  edge: 'Edge',
  firefox: 'Firefox',
}

export const WINDOW_MODE_LABELS: Readonly<Record<WindowMode, string>> = {
  headless: '无头窗口',
  visible: '可见窗口',
}

export const ENVIRONMENT_MODE_LABELS: Readonly<Record<EnvironmentMode, string>> = {
  standard: '标准隔离',
  firefox: 'Firefox 隔离',
  fingerprint: 'Camoucat 指纹',
  attach: '接管已打开的浏览器',
}

export function modeUsesManagedEngine(mode: EnvironmentMode): boolean {
  return mode === 'firefox' || mode === 'fingerprint'
}

export function managedEngineForMode(mode: EnvironmentMode): ManagedEngine | null {
  if (mode === 'firefox') return 'firefox'
  if (mode === 'fingerprint') return 'camoucat'
  return null
}

export const SOURCE_LABELS: Readonly<Record<BrowserSource, string>> = {
  auto_detected: '自动检测',
  explicit_approved: '指定标准路径',
}

export function detectionToHealth(entry: BrowserDetectionEntry): HealthState {
  if (entry.detected) return 'detected'
  if (entry.rejected_candidates.length > 0) return 'trust-rejected'
  return 'missing'
}

export function probeToHealth(report: ProbeReport): HealthState {
  switch (report.overall) {
    case 'healthy':
      return 'healthy'
    case 'launch_failed':
      return 'failed'
    case 'rejected':
      return 'trust-rejected'
    case 'not_detected':
      return 'missing'
    default:
      return 'failed'
  }
}

export type EnvironmentDraft = {
  name: string
  mode: EnvironmentMode
  browserKind: BrowserKind
  browserPath: string | null
  cdpEndpoint: string | null
  windowMode: WindowMode
  enabled: boolean
}

export function emptyDraft(): EnvironmentDraft {
  return {
    name: '',
    mode: 'standard',
    browserKind: 'chrome',
    browserPath: null,
    cdpEndpoint: null,
    windowMode: 'headless',
    enabled: true,
  }
}

export function draftFromEnvironment(environment: RuntimeEnvironment): EnvironmentDraft {
  const mode = environment.mode ?? 'standard'
  return {
    name: environment.name,
    mode,
    browserKind: modeUsesManagedEngine(mode) ? 'firefox' : environment.browser_kind,
    browserPath: modeUsesManagedEngine(mode) ? null : environment.browser_path,
    cdpEndpoint: environment.cdp_endpoint ?? null,
    windowMode: environment.window_mode,
    enabled: environment.enabled,
  }
}

export function draftEquals(left: EnvironmentDraft, right: EnvironmentDraft): boolean {
  return (
    left.name === right.name &&
    left.mode === right.mode &&
    left.browserKind === right.browserKind &&
    left.browserPath === right.browserPath &&
    left.cdpEndpoint === right.cdpEndpoint &&
    left.windowMode === right.windowMode &&
    left.enabled === right.enabled
  )
}

export function toCreateInput(draft: EnvironmentDraft, isFirst: boolean): CreateEnvironmentInput {
  const attach = draft.mode === 'attach'
  const managed = modeUsesManagedEngine(draft.mode)
  return {
    name: draft.name.trim(),
    mode: draft.mode,
    browser_kind: managed ? 'firefox' : draft.browserKind,
    browser_path: attach || managed ? null : draft.browserPath,
    cdp_endpoint: attach ? draft.cdpEndpoint?.trim() || null : null,
    window_mode: draft.windowMode,
    enabled: draft.enabled,
    is_default: isFirst,
  }
}

export function toUpdateInput(draft: EnvironmentDraft, expectedRevision: number): UpdateEnvironmentInput {
  const attach = draft.mode === 'attach'
  const managed = modeUsesManagedEngine(draft.mode)
  return {
    name: draft.name.trim(),
    mode: draft.mode,
    browser_kind: managed ? 'firefox' : draft.browserKind,
    browser_path: attach || managed ? null : draft.browserPath,
    cdp_endpoint: attach ? draft.cdpEndpoint?.trim() || null : null,
    window_mode: draft.windowMode,
    enabled: draft.enabled,
    expected_revision: expectedRevision,
  }
}

export class RuntimeEnvironmentError extends Error {
  readonly code: string
  readonly details: Record<string, unknown> | null

  constructor(code: string, message: string, details: Record<string, unknown> | null = null) {
    super(message)
    this.name = 'RuntimeEnvironmentError'
    this.code = code
    this.details = details
  }

  get conflictKind(): string | null {
    const value = this.details?.['conflict']
    return typeof value === 'string' ? value : null
  }

  get actualRevision(): number | null {
    const value = this.details?.['actual_revision']
    return typeof value === 'number' && Number.isFinite(value) ? value : null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function normalizeRuntimeError(raw: unknown): RuntimeEnvironmentError {
  if (raw instanceof RuntimeEnvironmentError) return raw
  if (isRecord(raw)) {
    const code = typeof raw['code'] === 'string' ? raw['code'] : 'internal'
    const message = typeof raw['message'] === 'string' ? raw['message'] : '运行环境操作失败'
    const details = isRecord(raw['details']) ? raw['details'] : null
    return new RuntimeEnvironmentError(code, message, details)
  }
  if (raw instanceof Error) return new RuntimeEnvironmentError('internal', raw.message)
  const text = typeof raw === 'string' && raw.trim() ? raw : '运行环境操作失败'
  return new RuntimeEnvironmentError('internal', text)
}

export function isRevisionConflict(error: unknown): error is RuntimeEnvironmentError {
  const normalized = normalizeRuntimeError(error)
  return normalized.code === 'conflict' && normalized.conflictKind === 'revision_conflict'
}

export function describeRuntimeError(error: unknown): string {
  const normalized = normalizeRuntimeError(error)
  if (normalized.code === 'conflict' && normalized.conflictKind === 'revision_conflict') {
    const actual = normalized.actualRevision
    return `${normalized.message}${actual !== null ? `（当前版本 ${actual}）` : ''}`
  }
  if (normalized.code === 'browser_rejected') return `后端校验拒绝：${normalized.message}`
  if (normalized.code === 'browser_not_found') return `未找到浏览器/引擎：${normalized.message}`
  if (normalized.code === 'validation') return `输入校验失败：${normalized.message}`
  if (normalized.code === 'invalid_request') return `请求被后端拒绝：${normalized.message}`
  return normalized.message
}

export type RuntimeInvoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>

export type RuntimeEnvironmentApi = {
  systemInfo(): Promise<RuntimeSystemInfo>
  list(): Promise<RuntimeEnvironment[]>
  create(input: CreateEnvironmentInput): Promise<RuntimeEnvironment>
  update(id: string, input: UpdateEnvironmentInput): Promise<RuntimeEnvironment>
  setDefault(id: string, expectedRevision: number): Promise<RuntimeEnvironment>
  remove(id: string, expectedRevision: number): Promise<{ deleted: boolean; id: string }>
  detectBrowsers(): Promise<BrowserDetectionEntry[]>
  probe(id: string, timeoutMs?: number): Promise<ProbeReport>
  pickExecutable(kind: BrowserKind): Promise<string | null>
  engineStatus(): Promise<RuntimeEngineStatus>
  installEngine(engine: ManagedEngine): Promise<RuntimeEngineStatus>
}

function asEngineStatus(value: unknown): RuntimeEngineStatus {
  if (!isRecord(value) || !isRecord(value['camoucat']) || !isRecord(value['firefox'])) {
    throw new RuntimeEnvironmentError('internal', '运行引擎状态格式无效')
  }
  return value as unknown as RuntimeEngineStatus
}

function asSystemInfo(value: unknown): RuntimeSystemInfo {
  if (!isRecord(value)) throw new RuntimeEnvironmentError('internal', '运行环境系统信息格式无效')
  return value as unknown as RuntimeSystemInfo
}

function asEnvironment(value: unknown): RuntimeEnvironment {
  if (!isRecord(value) || typeof value['id'] !== 'string') {
    throw new RuntimeEnvironmentError('internal', '运行环境记录格式无效')
  }
  return {
    ...(value as unknown as RuntimeEnvironment),
    mode: (value['mode'] as EnvironmentMode | undefined) ?? 'standard',
    cdp_endpoint: (value['cdp_endpoint'] as string | null | undefined) ?? null,
  }
}

function asEnvironmentList(value: unknown): RuntimeEnvironment[] {
  if (!Array.isArray(value)) throw new RuntimeEnvironmentError('internal', '运行环境列表格式无效')
  return value.map(asEnvironment)
}

function asDetectionList(value: unknown): BrowserDetectionEntry[] {
  if (!Array.isArray(value)) throw new RuntimeEnvironmentError('internal', '浏览器检测结果格式无效')
  return value as BrowserDetectionEntry[]
}

function asProbeReport(value: unknown): ProbeReport {
  if (!isRecord(value) || typeof value['overall'] !== 'string') {
    throw new RuntimeEnvironmentError('internal', '健康探测结果格式无效')
  }
  return value as unknown as ProbeReport
}

export function createRuntimeEnvironmentApi(invoke: RuntimeInvoke): RuntimeEnvironmentApi {
  const call = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
    try {
      return await invoke(command, args)
    } catch (error) {
      throw normalizeRuntimeError(error)
    }
  }
  return {
    async systemInfo() {
      return asSystemInfo(await call('runtime_environment_system_info'))
    },
    async list() {
      return asEnvironmentList(await call('runtime_environment_list'))
    },
    async create(input) {
      return asEnvironment(await call('runtime_environment_create', { payload: input }))
    },
    async update(id, input) {
      return asEnvironment(await call('runtime_environment_update', { payload: { id, ...input } }))
    },
    async setDefault(id, expectedRevision) {
      return asEnvironment(
        await call('runtime_environment_set_default', {
          payload: { id, expected_revision: expectedRevision },
        }),
      )
    },
    async remove(id, expectedRevision) {
      const result = await call('runtime_environment_delete', {
        payload: { id, expected_revision: expectedRevision },
      })
      if (!isRecord(result) || result['deleted'] !== true) {
        throw new RuntimeEnvironmentError('internal', '删除运行环境返回格式无效')
      }
      return { deleted: true, id }
    },
    async detectBrowsers() {
      return asDetectionList(await call('runtime_environment_detect_browsers'))
    },
    async probe(id, timeoutMs) {
      const payload: Record<string, unknown> = { id }
      if (typeof timeoutMs === 'number') payload['timeout_ms'] = timeoutMs
      return asProbeReport(await call('runtime_environment_probe', { payload }))
    },
    async pickExecutable(kind) {
      const result = await call('runtime_environment_pick_executable', { kind })
      if (result === null || result === undefined) return null
      if (typeof result !== 'string') throw new RuntimeEnvironmentError('internal', '文件选择结果格式无效')
      return result
    },
    async engineStatus() {
      return asEngineStatus(await call('runtime_environment_engine_status'))
    },
    async installEngine(engine) {
      return asEngineStatus(await call('runtime_environment_install_engine', { payload: { engine } }))
    },
  }
}