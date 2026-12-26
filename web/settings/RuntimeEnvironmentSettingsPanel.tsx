import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import {
  BROWSER_LABELS,
  ENVIRONMENT_MODE_LABELS,
  HEALTH_LABELS,
  SOURCE_LABELS,
  WINDOW_MODE_LABELS,
  describeRuntimeError,
  detectionToHealth,
  draftEquals,
  draftFromEnvironment,
  emptyDraft,
  managedEngineForMode,
  modeUsesManagedEngine,
  normalizeRuntimeError,
  probeToHealth,
  toCreateInput,
  toUpdateInput,
} from './runtime-environments'
import { RuntimeEngineInstall } from './RuntimeEngineInstall'
import type {
  BrowserDetectionEntry,
  BrowserKind,
  EnvironmentDraft,
  EnvironmentMode,
  HealthObservation,
  HealthState,
  ManagedEngine,
  ProbeReport,
  RuntimeEngineStatus,
  RuntimeEnvironment,
  RuntimeEnvironmentApi,
  RuntimeSystemInfo,
  WindowMode,
} from './runtime-environments'

export type RuntimeEnvironmentSettingsPanelProps = {
  api: RuntimeEnvironmentApi
  onToast?: (message: string, error?: boolean) => void
}

type EditorState =
  | { mode: 'new'; draft: EnvironmentDraft; baseline: EnvironmentDraft }
  | { mode: 'view'; id: string; draft: EnvironmentDraft; baseline: EnvironmentDraft; revision: number }

type ObservationEntry = { revision: number; observation: HealthObservation }
type ObservationMap = Record<string, ObservationEntry>

const BROWSER_KINDS: readonly BrowserKind[] = ['chrome', 'edge']
const WINDOW_MODES: readonly WindowMode[] = ['headless', 'visible']
const ENVIRONMENT_MODES: readonly EnvironmentMode[] = ['standard', 'firefox', 'fingerprint', 'attach']

const PROBE_OVERALL_LABELS: Readonly<Record<ProbeReport['overall'], string>> = {
  healthy: '健康探测通过',
  not_detected: '未检测到浏览器',
  rejected: '浏览器校验拒绝',
  launch_failed: '浏览器启动失败',
}

function modeSummary(environment: RuntimeEnvironment): string {
  const mode = environment.mode ?? 'standard'
  if (mode === 'attach') {
    return `接管 ${environment.cdp_endpoint ?? '本机 CDP'}`
  }
  if (mode === 'fingerprint') return 'Camoucat 指纹'
  if (mode === 'firefox') return 'Playwright Firefox'
  return BROWSER_LABELS[environment.browser_kind]
}

function sourceSummary(environment: RuntimeEnvironment): string {
  const mode = environment.mode ?? 'standard'
  if (mode === 'attach') return '本机 CDP'
  if (mode === 'fingerprint') return 'Camoucat 托管'
  if (mode === 'firefox') return 'Playwright 托管'
  return environment.browser_path ? '指定标准路径' : '自动检测'
}

const DETECTION_STATUS_LABELS: Readonly<Record<ProbeReport['detection']['status'], string>> = {
  detected: '已检测',
  not_found: '未找到',
  rejected: '校验拒绝',
}

const LAUNCH_STATUS_LABELS: Readonly<Record<ProbeReport['launch']['status'], string>> = {
  healthy: '启动成功',
  not_attempted: '未尝试启动',
  failed: '启动失败',
}

function newEditor(): EditorState {
  const draft = emptyDraft()
  return { mode: 'new', draft, baseline: emptyDraft() }
}

function viewEditor(environment: RuntimeEnvironment): EditorState {
  const draft = draftFromEnvironment(environment)
  return { mode: 'view', id: environment.id, draft, baseline: draft, revision: environment.revision }
}

function editorFromList(environments: RuntimeEnvironment[], keepId: string | null): EditorState {
  if (keepId) {
    const kept = environments.find(environment => environment.id === keepId)
    if (kept) return viewEditor(kept)
  }
  const preferred = environments.find(environment => environment.is_default) ?? environments[0]
  return preferred ? viewEditor(preferred) : newEditor()
}

function reconcileObservations(previous: ObservationMap, environments: RuntimeEnvironment[]): ObservationMap {
  const next: ObservationMap = {}
  for (const environment of environments) {
    const entry = previous[environment.id]
    if (entry && entry.revision === environment.revision) next[environment.id] = entry
  }
  return next
}

function formatCheckedAt(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '未知时间'
  return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false })
}

function failedReasonDisabled(environment: RuntimeEnvironment): string {
  if (!environment.enabled) return '已禁用的环境不能设为默认，请先启用。'
  return '当前已是默认运行环境。'
}

function failedReasonToggle(environment: RuntimeEnvironment): string {
  return environment.is_default ? '默认运行环境不可禁用；请先把其他环境设为默认。' : '立即启用/禁用该环境。'
}

function failedReasonDelete(environment: RuntimeEnvironment, total: number): string {
  return environment.is_default && total > 1 ? '还有其他环境时，默认环境不可删除；请先将其他环境设为默认。' : '删除前会要求确认。'
}

function DetectionDetail({ entry }: { entry: BrowserDetectionEntry }) {
  if (entry.detected) {
    return (
      <div className="rtx-obs-detail">
        <p className="rtx-obs-lead">
          已检测到标准安装的 {BROWSER_LABELS[entry.browser_kind]}
          {entry.version ? ` ${entry.version}` : ''}。
        </p>
        <dl className="rtx-kv">
          {entry.executable && (
            <>
              <dt>可执行文件</dt>
              <dd className="rtx-mono">{entry.executable}</dd>
            </>
          )}
          {entry.company && (
            <>
              <dt>签名厂商</dt>
              <dd>{entry.company}</dd>
            </>
          )}
          {entry.product_name && (
            <>
              <dt>产品名称</dt>
              <dd>{entry.product_name}</dd>
            </>
          )}
          <dt>来源</dt>
          <dd>{entry.source ? SOURCE_LABELS[entry.source] : '自动检测'}</dd>
        </dl>
      </div>
    )
  }
  if (entry.rejected_candidates.length > 0) {
    return (
      <div className="rtx-obs-detail">
        <p className="rtx-obs-lead">
          找到 {BROWSER_LABELS[entry.browser_kind]} 候选文件，但未通过标准路径或厂商签名校验。
        </p>
        <ul className="rtx-reject-list">
          {entry.rejected_candidates.map(candidate => (
            <li key={candidate.path}>
              <span className="rtx-mono">{candidate.path}</span>
              <span>{candidate.reason}</span>
            </li>
          ))}
        </ul>
        {entry.reason && <p className="rtx-hint">{entry.reason}</p>}
      </div>
    )
  }
  return (
    <div className="rtx-obs-detail">
      <p className="rtx-obs-lead">未在标准安装位置找到 {BROWSER_LABELS[entry.browser_kind]}。</p>
      {entry.reason && <p className="rtx-hint">{entry.reason}</p>}
      {entry.searched_roots.length > 0 && (
        <details className="rtx-details">
          <summary>查看搜索过的标准目录</summary>
          <ul className="rtx-path-list">
            {entry.searched_roots.map(root => (
              <li key={root} className="rtx-mono">
                {root}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}

function reportBrowserLabel(report: ProbeReport, mode: EnvironmentMode): string {
  if (mode === 'attach') return report.cdp_endpoint ?? report.detection.executable ?? '本机 CDP'
  if (mode === 'fingerprint') return 'Camoucat 指纹'
  if (mode === 'firefox') return 'Playwright Firefox'
  return BROWSER_LABELS[report.browser_kind]
}

function ProbeDetail({ report }: { report: ProbeReport }) {
  const cleanup = report.cleanup
  const reportMode = report.mode ?? 'standard'
  const managedEngine = modeUsesManagedEngine(reportMode)
  return (
    <div className="rtx-obs-detail">
      <p className="rtx-obs-lead">
        {PROBE_OVERALL_LABELS[report.overall]}（{ENVIRONMENT_MODE_LABELS[reportMode]} ·{' '}
        {reportBrowserLabel(report, reportMode)} ·{' '}
        {WINDOW_MODE_LABELS[report.window_mode]} ·{' '}
        {managedEngine ? '应用托管引擎' : report.configured_path_mode === 'explicit' ? '指定标准路径' : '自动检测'}）。
      </p>
      {report.launch.error && (
        <p className="rtx-form-error" role="alert">
          {report.launch.error}
        </p>
      )}
      {report.detection.detail && <p className="rtx-hint">{report.detection.detail}</p>}
      <dl className="rtx-kv">
        <dt>检测</dt>
        <dd>
          {DETECTION_STATUS_LABELS[report.detection.status]}
          {report.detection.version ? ` · ${report.detection.version}` : ''}
        </dd>
        {report.detection.executable && (
          <>
            <dt>{reportMode === 'attach' ? 'CDP 端点' : '可执行文件'}</dt>
            <dd className="rtx-mono">{report.detection.executable}</dd>
          </>
        )}
        <dt>{reportMode === 'attach' ? '接管连接' : '启动探测'}</dt>
        <dd>
          {LAUNCH_STATUS_LABELS[report.launch.status]}
          {report.launch.attempted ? ` · ${report.launch.elapsed_ms} ms` : ' · 未启动进程'}
        </dd>
        {report.launch.attempted && reportMode !== 'attach' && (
          <>
            <dt>本机夹具</dt>
            <dd>
              导航 {report.launch.fixture_navigation_observed ? '已观测' : '未观测'} · 信标{' '}
              {report.launch.fixture_beacon_received ? '已收到' : '未收到'}
            </dd>
          </>
        )}
        {cleanup && reportMode !== 'attach' && (
          <>
            <dt>清理结果</dt>
            <dd>
              进程树 {cleanup.process_tree_terminated ? '已终止' : '未确认'} · 配置目录{' '}
              {cleanup.profile_removed ? '已删除' : '未确认'}
            </dd>
          </>
        )}
        {reportMode === 'attach' && (
          <>
            <dt>浏览器状态</dt>
            <dd>仅连接本机 CDP，不会启动或关闭你的浏览器</dd>
          </>
        )}
        <dt>检测时间</dt>
        <dd>{formatCheckedAt(report.checked_at_ms)}</dd>
      </dl>
    </div>
  )
}

export function RuntimeEnvironmentSettingsPanel({ api, onToast }: RuntimeEnvironmentSettingsPanelProps) {
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [retryTick, setRetryTick] = useState(0)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [systemInfo, setSystemInfo] = useState<RuntimeSystemInfo | null>(null)
  const [engineStatus, setEngineStatus] = useState<RuntimeEngineStatus | null>(null)
  const [engineStatusError, setEngineStatusError] = useState<string | null>(null)
  const [engineInstallError, setEngineInstallError] = useState<string | null>(null)
  const [installingEngine, setInstallingEngine] = useState<ManagedEngine | null>(null)
  const [environments, setEnvironments] = useState<RuntimeEnvironment[]>([])
  const [editor, setEditor] = useState<EditorState>(() => newEditor())
  const [observations, setObservations] = useState<ObservationMap>({})
  const [saving, setSaving] = useState(false)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [diagnostic, setDiagnostic] = useState<{ kind: 'detect' | 'probe'; environmentName: string } | null>(null)
  const [picking, setPicking] = useState(false)
  const [bannerError, setBannerError] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [pickerError, setPickerError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [pickerNotice, setPickerNotice] = useState<string | null>(null)
  const [healthError, setHealthError] = useState<string | null>(null)
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null)
  const [reloadConfirm, setReloadConfirm] = useState(false)
  const aliveRef = useRef(true)

  useEffect(() => {
    let cancelled = false
    aliveRef.current = true
    setPhase('loading')
    setLoadError(null)
    void (async () => {
      try {
        const engineRequest: Promise<{ status: RuntimeEngineStatus | null; error: string | null }> =
          typeof api.engineStatus === 'function'
            ? api
                .engineStatus()
                .then(status => ({ status, error: null as string | null }))
                .catch(error => ({ status: null as RuntimeEngineStatus | null, error: describeRuntimeError(error) }))
            : Promise.resolve({ status: null as RuntimeEngineStatus | null, error: null as string | null })
        const [info, list, engine] = await Promise.all([api.systemInfo(), api.list(), engineRequest])
        if (cancelled) return
        setSystemInfo(info)
        setEngineStatus(engine.status)
        setEngineStatusError(engine.error)
        setEngineInstallError(null)
        setEnvironments(list)
        setObservations({})
        setEditor(editorFromList(list, null))
        setPhase('ready')
      } catch (error) {
        if (cancelled) return
        setLoadError(describeRuntimeError(error))
        setPhase('error')
      }
    })()
    return () => {
      cancelled = true
      aliveRef.current = false
    }
  }, [api, retryTick])

  const dirty = !draftEquals(editor.draft, editor.baseline)
  const selectedEnvironment =
    editor.mode === 'view' ? (environments.find(environment => environment.id === editor.id) ?? null) : null
  const selectedMode: EnvironmentMode = selectedEnvironment?.mode ?? 'standard'
  const defaultEnvironment = environments.find(environment => environment.is_default) ?? null
  const busy = busyAction !== null || saving || picking || installingEngine !== null
  const storedObservation =
    selectedEnvironment && observations[selectedEnvironment.id]?.revision === selectedEnvironment.revision
      ? (observations[selectedEnvironment.id]?.observation ?? null)
      : null
  const visibleObservation = dirty ? null : storedObservation
  const healthState: HealthState = visibleObservation?.state ?? 'untested'
  const managedDraft = modeUsesManagedEngine(editor.draft.mode)
  const attachDraft = editor.draft.mode === 'attach'
  const endpointReady = !attachDraft || (editor.draft.cdpEndpoint?.trim().length ?? 0) > 0
  const canSave =
    !saving &&
    !picking &&
    editor.draft.name.trim().length > 0 &&
    endpointReady &&
    (editor.mode === 'new' || dirty)

  function clearFeedback() {
    setSaveError(null)
    setPickerError(null)
    setPickerNotice(null)
    setHealthError(null)
  }

  function patchDraft(patch: Partial<EnvironmentDraft>) {
    setEditor(previous => ({ ...previous, draft: { ...previous.draft, ...patch } }))
    setSaveError(null)
    setPickerError(null)
    setPickerNotice(null)
    setNotice(null)
  }

  function reportDirtyBlocked() {
    setNotice('当前有未保存的修改，请先保存或取消后再进行其他操作。')
  }

  function selectEnvironment(environment: RuntimeEnvironment) {
    if (busy) return
    if (dirty) {
      reportDirtyBlocked()
      return
    }
    setEditor(viewEditor(environment))
    setBannerError(null)
    clearFeedback()
    setNotice(null)
    setDeleteConfirmId(null)
    setReloadConfirm(false)
  }

  function startNewEnvironment() {
    if (busy) return
    if (dirty) {
      reportDirtyBlocked()
      return
    }
    setEditor(newEditor())
    setBannerError(null)
    clearFeedback()
    setNotice(null)
    setDeleteConfirmId(null)
    setReloadConfirm(false)
  }

  function changeEnvironmentMode(mode: EnvironmentMode) {
    if (busy) return
    const managed = modeUsesManagedEngine(mode)
    const fallbackBrowser: BrowserKind =
      editor.draft.browserKind === 'firefox' ? 'chrome' : editor.draft.browserKind
    patchDraft({
      mode,
      browserKind: managed ? 'firefox' : fallbackBrowser,
      browserPath: mode === 'attach' || managed ? null : editor.draft.browserPath,
      cdpEndpoint: mode === 'attach' ? editor.draft.cdpEndpoint : null,
    })
    setEngineInstallError(null)
  }

  function changeBrowserKind(kind: BrowserKind) {
    if (busy || kind === 'firefox' || managedDraft) return
    const hadExplicitPath = editor.draft.browserPath !== null
    setEditor(previous => ({
      ...previous,
      draft: {
        ...previous.draft,
        browserKind: kind,
        browserPath: previous.draft.browserKind === kind ? previous.draft.browserPath : null,
      },
    }))
    setSaveError(null)
    setPickerError(null)
    setNotice(null)
    if (hadExplicitPath && editor.draft.browserKind !== kind) {
      setPickerNotice('浏览器类型已变更，显式路径已清空，请重新选择对应的标准可执行文件。')
    } else {
      setPickerNotice(null)
    }
  }

  function changeWindowMode(mode: WindowMode) {
    if (busy) return
    patchDraft({ windowMode: mode })
  }

  function useAutoSource() {
    if (busy) return
    patchDraft({ browserPath: null })
  }

  async function installManagedEngine(engine: ManagedEngine) {
    if (busy) return
    setEngineInstallError(null)
    setInstallingEngine(engine)
    try {
      const status = await api.installEngine(engine)
      if (!aliveRef.current) return
      setEngineStatus(status)
      setEngineStatusError(null)
      setNotice(engine === 'camoucat' ? 'Camoucat 指纹引擎安装完成。' : 'Playwright Firefox 引擎安装完成。')
    } catch (error) {
      if (!aliveRef.current) return
      setEngineInstallError(describeRuntimeError(error))
    } finally {
      if (aliveRef.current) setInstallingEngine(null)
    }
  }

  async function pickExecutable() {
    if (busy || managedDraft) return
    setPickerError(null)
    setPickerNotice(null)
    setPicking(true)
    try {
      const picked = await api.pickExecutable(editor.draft.browserKind)
      if (!aliveRef.current) return
      if (picked === null) {
        setPickerNotice('已取消选择，浏览器路径保持不变。')
        return
      }
      setEditor(previous => ({ ...previous, draft: { ...previous.draft, browserPath: picked } }))
      setNotice(null)
    } catch (error) {
      if (!aliveRef.current) return
      setPickerError(describeRuntimeError(error))
    } finally {
      if (aliveRef.current) setPicking(false)
    }
  }

  function handleCancel() {
    if (busy) return
    if (editor.mode === 'view') {
      setEditor({ ...editor, draft: editor.baseline })
    } else if (environments.length > 0) {
      setEditor(editorFromList(environments, null))
    } else {
      setEditor(newEditor())
    }
    clearFeedback()
    setNotice(null)
    setBannerError(null)
  }

  function requestReload() {
    if (busy) return
    if (dirty) {
      setReloadConfirm(true)
      setDeleteConfirmId(null)
      setNotice(null)
      return
    }
    void performReload(false)
  }

  async function performReload(confirmed: boolean) {
    if (busy) return
    setBusyAction('reload')
    setReloadConfirm(false)
    setDeleteConfirmId(null)
    setBannerError(null)
    clearFeedback()
    setNotice(null)
    try {
      const [info, list] = await Promise.all([api.systemInfo(), api.list()])
      if (!aliveRef.current) return
      setSystemInfo(info)
      setEnvironments(list)
      setObservations(previous => reconcileObservations(previous, list))
      setEditor(previous => {
        const previousDirty = !draftEquals(previous.draft, previous.baseline)
        if (previous.mode === 'view') return editorFromList(list, previous.id)
        if (previous.mode === 'new' && !previousDirty && !confirmed) return previous
        return editorFromList(list, null)
      })
      if (confirmed) onToast?.('已重新加载运行环境')
    } catch (error) {
      if (!aliveRef.current) return
      setBannerError(`重新加载失败：${describeRuntimeError(error)}`)
    } finally {
      if (aliveRef.current) setBusyAction(null)
    }
  }

  async function recoverFromConflict(error: unknown, actionLabel: string) {
    const normalized = normalizeRuntimeError(error)
    let list: RuntimeEnvironment[] | null = null
    try {
      list = await api.list()
    } catch {
      list = null
    }
    if (!aliveRef.current) return
    if (list) {
      const refreshed = list
      setEnvironments(refreshed)
      setObservations(previous => reconcileObservations(previous, refreshed))
      setEditor(previous => {
        if (previous.mode === 'view') return editorFromList(refreshed, previous.id)
        return previous
      })
    }
    const actual = normalized.actualRevision
    setBannerError(
      `${actionLabel}冲突：该运行环境已被其他操作修改${
        actual !== null ? `（当前版本 ${actual}）` : ''
      }。已重新加载最新配置，请检查后重试。`,
    )
    setSaveError(null)
    setDeleteConfirmId(null)
    setReloadConfirm(false)
  }

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving || picking) return
    const name = editor.draft.name.trim()
    if (!name) {
      setSaveError('请输入环境名称。')
      return
    }
    setSaving(true)
    setBannerError(null)
    setSaveError(null)
    setPickerError(null)
    setNotice(null)
    setDeleteConfirmId(null)
    try {
      let saved: RuntimeEnvironment
      if (editor.mode === 'new') {
        saved = await api.create(toCreateInput(editor.draft, environments.length === 0))
      } else {
        if (!dirty) {
          setSaving(false)
          return
        }
        saved = await api.update(editor.id, toUpdateInput(editor.draft, editor.revision))
      }
      if (!aliveRef.current) return
      const nextList =
        editor.mode === 'new'
          ? [...environments, saved]
          : environments.map(environment => (environment.id === saved.id ? saved : environment))
      setEnvironments(nextList)
      setObservations(previous => {
        const next = { ...previous }
        delete next[saved.id]
        return next
      })
      setEditor(viewEditor(saved))
      setBannerError(null)
      setHealthError(null)
      onToast?.(editor.mode === 'new' ? `已保存运行环境「${saved.name}」` : `已更新运行环境「${saved.name}」`)
    } catch (error) {
      if (!aliveRef.current) return
      if (normalizeRuntimeError(error).code === 'conflict' && normalizeRuntimeError(error).conflictKind === 'revision_conflict') {
        await recoverFromConflict(error, '保存')
      } else {
        setSaveError(describeRuntimeError(error))
      }
    } finally {
      if (aliveRef.current) setSaving(false)
    }
  }

  async function handleSetDefault(environment: RuntimeEnvironment) {
    if (busy) return
    if (dirty) {
      reportDirtyBlocked()
      return
    }
    setBusyAction(`default:${environment.id}`)
    setBannerError(null)
    clearFeedback()
    setNotice(null)
    setDeleteConfirmId(null)
    try {
      await api.setDefault(environment.id, environment.revision)
      const list = await api.list()
      if (!aliveRef.current) return
      setEnvironments(list)
      setObservations(previous => reconcileObservations(previous, list))
      setEditor(previous => {
        if (previous.mode === 'view') return editorFromList(list, previous.id)
        return previous
      })
      onToast?.(`已将「${environment.name}」设为默认运行环境`)
    } catch (error) {
      if (!aliveRef.current) return
      if (normalizeRuntimeError(error).conflictKind === 'revision_conflict') {
        await recoverFromConflict(error, '切换默认环境')
      } else {
        setBannerError(`切换默认环境失败：${describeRuntimeError(error)}`)
      }
    } finally {
      if (aliveRef.current) setBusyAction(null)
    }
  }

  async function handleToggleEnabled(environment: RuntimeEnvironment) {
    if (busy) return
    if (dirty) {
      reportDirtyBlocked()
      return
    }
    setBusyAction(`toggle:${environment.id}`)
    setBannerError(null)
    clearFeedback()
    setNotice(null)
    setDeleteConfirmId(null)
    const nextEnabled = !environment.enabled
    try {
      const updated = await api.update(environment.id, {
        name: environment.name,
        mode: environment.mode ?? 'standard',
        browser_kind: environment.browser_kind,
        browser_path: environment.browser_path,
        cdp_endpoint: environment.cdp_endpoint ?? null,
        window_mode: environment.window_mode,
        enabled: nextEnabled,
        expected_revision: environment.revision,
      })
      if (!aliveRef.current) return
      const nextList = environments.map(item => (item.id === updated.id ? updated : item))
      setEnvironments(nextList)
      setObservations(previous => {
        const next = { ...previous }
        delete next[updated.id]
        return next
      })
      setEditor(previous => (previous.mode === 'view' && previous.id === updated.id ? viewEditor(updated) : previous))
      onToast?.(`已${nextEnabled ? '启用' : '禁用'}运行环境「${updated.name}」`)
    } catch (error) {
      if (!aliveRef.current) return
      if (normalizeRuntimeError(error).conflictKind === 'revision_conflict') {
        await recoverFromConflict(error, nextEnabled ? '启用环境' : '禁用环境')
      } else {
        setBannerError(`${nextEnabled ? '启用' : '禁用'}环境失败：${describeRuntimeError(error)}`)
      }
    } finally {
      if (aliveRef.current) setBusyAction(null)
    }
  }

  function requestDelete(environment: RuntimeEnvironment) {
    if (busy) return
    if (dirty) {
      reportDirtyBlocked()
      return
    }
    setNotice(null)
    setBannerError(null)
    setReloadConfirm(false)
    setDeleteConfirmId(environment.id)
  }

  async function handleDeleteConfirmed(environment: RuntimeEnvironment) {
    if (busy) return
    if (dirty) {
      reportDirtyBlocked()
      return
    }
    setBusyAction(`delete:${environment.id}`)
    setBannerError(null)
    clearFeedback()
    setNotice(null)
    try {
      await api.remove(environment.id, environment.revision)
      const list = await api.list()
      if (!aliveRef.current) return
      setEnvironments(list)
      setObservations(previous => {
        const next = { ...previous }
        delete next[environment.id]
        return reconcileObservations(next, list)
      })
      setDeleteConfirmId(null)
      setEditor(previous => {
        if (previous.mode === 'view' && previous.id === environment.id) return editorFromList(list, null)
        if (previous.mode === 'view') return editorFromList(list, previous.id)
        return previous
      })
      onToast?.(`已删除运行环境「${environment.name}」`)
    } catch (error) {
      if (!aliveRef.current) return
      if (normalizeRuntimeError(error).conflictKind === 'revision_conflict') {
        await recoverFromConflict(error, '删除环境')
      } else {
        setBannerError(`删除环境失败：${describeRuntimeError(error)}`)
      }
    } finally {
      if (aliveRef.current) setBusyAction(null)
    }
  }

  async function runDetection() {
    if (!selectedEnvironment || selectedMode !== 'standard' || dirty || busy || diagnostic) return
    const target = selectedEnvironment
    setDiagnostic({ kind: 'detect', environmentName: target.name })
    setHealthError(null)
    setNotice(null)
    try {
      const entries = await api.detectBrowsers()
      if (!aliveRef.current) return
      const entry = entries.find(candidate => candidate.browser_kind === target.browser_kind)
      if (!entry) {
        setHealthError('检测结果中缺少当前浏览器类型。')
        return
      }
      const observation: HealthObservation = {
        kind: 'detection',
        state: detectionToHealth(entry),
        checkedAtMs: Date.now(),
        detection: entry,
      }
      setObservations(previous => ({
        ...previous,
        [target.id]: { revision: target.revision, observation },
      }))
    } catch (error) {
      if (!aliveRef.current) return
      setHealthError(`浏览器检测失败：${describeRuntimeError(error)}`)
    } finally {
      if (aliveRef.current) setDiagnostic(null)
    }
  }

  async function runProbe() {
    if (!selectedEnvironment || dirty || busy || diagnostic) return
    const target = selectedEnvironment
    setDiagnostic({ kind: 'probe', environmentName: target.name })
    setHealthError(null)
    setNotice(null)
    try {
      const report = await api.probe(target.id, modeUsesManagedEngine(target.mode ?? 'standard') ? 60_000 : undefined)
      if (!aliveRef.current) return
      const observation: HealthObservation = {
        kind: 'probe',
        state: probeToHealth(report),
        checkedAtMs: report.checked_at_ms,
        probe: report,
      }
      // 结果只绑定发起探测时的环境 id 与已保存 revision：探测期间切换/编辑其他环境，
      // 或对同一环境保存了新 revision，都不会把旧结果标成当前配置健康。
      setObservations(previous => ({
        ...previous,
        [target.id]: { revision: target.revision, observation },
      }))
    } catch (error) {
      if (!aliveRef.current) return
      setHealthError(`健康探测失败：${describeRuntimeError(error)}`)
    } finally {
      if (aliveRef.current) setDiagnostic(null)
    }
  }

  if (phase === 'loading') {
    return (
      <div className="rtx-root" aria-busy="true">
        <p className="rtx-state" role="status">
          正在读取运行环境…
        </p>
      </div>
    )
  }

  if (phase === 'error') {
    return (
      <div className="rtx-root" aria-label="运行环境设置">
        <div className="rtx-banner rtx-banner-error" role="alert">
          读取运行环境失败：{loadError}
        </div>
        <div className="rtx-form-actions">
          <button type="button" className="rtx-btn rtx-btn-primary" onClick={() => setRetryTick(tick => tick + 1)}>
            重试
          </button>
        </div>
      </div>
    )
  }

  const isNew = editor.mode === 'new'
  const draftManagedEngine = managedEngineForMode(editor.draft.mode)
  const defaultLocked = editor.mode === 'view' && Boolean(selectedEnvironment?.is_default)
  const canCancel = dirty || (isNew && environments.length > 0)
  const cancelDisabled = busy || !canCancel
  const observationLabel = visibleObservation ? HEALTH_LABELS[visibleObservation.state] : HEALTH_LABELS.untested
  const explicitPath = editor.draft.browserPath
  const observationTitle =
    dirty && storedObservation
      ? '配置已修改，健康状态已失效'
      : undefined

  return (
    <div className="rtx-root" aria-label="运行环境设置">
      <div className="rtx-default" id="setting-runtime-default" tabIndex={-1} aria-label="默认运行环境">
        <div className="rtx-default-main">
          <span className="rtx-eyebrow">默认运行环境</span>
          {defaultEnvironment ? (
            <>
              <span className="rtx-default-name">{defaultEnvironment.name}</span>
              <span className="rtx-default-meta">
                <span className="rtx-chip">{ENVIRONMENT_MODE_LABELS[defaultEnvironment.mode ?? 'standard']}</span>
                <span className="rtx-chip">{modeSummary(defaultEnvironment)}</span>
                <span className="rtx-chip">
                  {defaultEnvironment.mode === 'attach'
                    ? '复用已打开窗口'
                    : WINDOW_MODE_LABELS[defaultEnvironment.window_mode]}
                </span>
                <span className="rtx-chip">{sourceSummary(defaultEnvironment)}</span>
                <span className="rtx-chip">{defaultEnvironment.enabled ? '已启用' : '已禁用'}</span>
              </span>
            </>
          ) : (
            <span className="rtx-default-name rtx-default-empty">未设置默认运行环境</span>
          )}
        </div>
        <div className="rtx-default-side">
          {defaultEnvironment ? (
            <span className="rtx-badge rtx-badge-default">默认</span>
          ) : null}
        </div>
      </div>
      {bannerError && (
        <div className="rtx-banner rtx-banner-error" role="alert">
          {bannerError}
        </div>
      )}
      {notice && (
        <div className="rtx-banner rtx-banner-notice" role="status">
          {notice}
        </div>
      )}

      <section className="rtx-section" id="setting-runtime-list" tabIndex={-1} aria-label="已保存的运行环境">
        <div className="rtx-section-head">
          <h3 className="rtx-section-title">
            已保存的环境 <span className="rtx-count">{environments.length}</span>
          </h3>
          <button
            type="button"
            className="rtx-btn"
            onClick={startNewEnvironment}
            disabled={busy}
            title={dirty ? '请先保存或取消当前修改' : '新建运行环境'}
          >
            新建环境
          </button>
        </div>
        {environments.length === 0 ? (
          <p className="rtx-empty">暂无运行环境</p>
        ) : (
          <ul className="rtx-env-list">
            {environments.map(environment => {
              const isSelected = editor.mode === 'view' && editor.id === environment.id
              const entry = observations[environment.id]
              const rowHealth: HealthState =
                isSelected && dirty
                  ? 'untested'
                  : entry && entry.revision === environment.revision
                    ? entry.observation.state
                    : 'untested'
              const rowHealthTitle =
                isSelected && dirty && entry ? '配置已修改，健康状态已失效' : HEALTH_LABELS[rowHealth]
              const isDefault = environment.is_default
              const setDefaultDisabled = busy || isDefault || !environment.enabled
              const toggleDisabled = busy || (isDefault && environment.enabled)
              const deleteDisabled = busy || (isDefault && environments.length > 1)
              return (
                <li
                  key={environment.id}
                  className="rtx-env-item"
                  data-selected={isSelected}
                  data-default={isDefault}
                  data-enabled={environment.enabled}
                >
                  <div className="rtx-env-main">
                    <button
                      type="button"
                      className="rtx-env-pick"
                      aria-pressed={isSelected}
                      onClick={() => selectEnvironment(environment)}
                      disabled={busy}
                    >
                      <span className="rtx-env-title-row">
                        <span className="rtx-env-name">{environment.name}</span>
                        <span className="rtx-env-badges">
                          {isDefault && <span className="rtx-badge rtx-badge-default">默认</span>}
                          <span className={`rtx-badge ${environment.enabled ? 'rtx-badge-on' : 'rtx-badge-off'}`}>
                            {environment.enabled ? '已启用' : '已禁用'}
                          </span>
                          <span
                            className={`rtx-health-chip rtx-health-${rowHealth}`}
                            title={rowHealthTitle}
                            data-health={rowHealth}
                          >
                            <span className="rtx-health-dot" aria-hidden="true" />
                            {HEALTH_LABELS[rowHealth]}
                          </span>
                        </span>
                      </span>
                      <span className="rtx-env-meta">
                        <span>{ENVIRONMENT_MODE_LABELS[environment.mode ?? 'standard']}</span>
                        <span>{modeSummary(environment)}</span>
                        <span>
                          {environment.mode === 'attach'
                            ? '复用已打开窗口'
                            : WINDOW_MODE_LABELS[environment.window_mode]}
                        </span>
                        <span>{sourceSummary(environment)}</span>
                        <span>版本 {environment.revision}</span>
                      </span>
                    </button>
                    <div className="rtx-env-actions">
                      <button
                        type="button"
                        className="rtx-btn rtx-btn-sm"
                        aria-label={`将「${environment.name}」设为默认`}
                        title={
                          setDefaultDisabled
                            ? isDefault
                              ? '当前已是默认运行环境。'
                              : failedReasonDisabled(environment)
                            : '设为默认运行环境'
                        }
                        onClick={() => void handleSetDefault(environment)}
                        disabled={setDefaultDisabled}
                      >
                        设为默认
                      </button>
                      <button
                        type="button"
                        className="rtx-btn rtx-btn-sm"
                        aria-label={`${environment.enabled ? '禁用' : '启用'}「${environment.name}」`}
                        title={toggleDisabled ? failedReasonToggle(environment) : '立即保存启用状态'}
                        onClick={() => void handleToggleEnabled(environment)}
                        disabled={toggleDisabled}
                      >
                        {environment.enabled ? '禁用' : '启用'}
                      </button>
                      <button
                        type="button"
                        className="rtx-btn rtx-btn-sm rtx-danger"
                        aria-label={`删除「${environment.name}」`}
                        title={deleteDisabled ? failedReasonDelete(environment, environments.length) : '删除前会要求确认。'}
                        onClick={() => requestDelete(environment)}
                        disabled={deleteDisabled}
                      >
                        删除
                      </button>
                    </div>
                  </div>
                  {deleteConfirmId === environment.id && (
                    <div className="rtx-confirm" role="group" aria-label={`确认删除运行环境 ${environment.name}`}>
                      <p className="rtx-confirm-text">
                        删除运行环境「{environment.name}」？已保存的任务快照不受影响，但后续任务将无法再选择此环境。
                      </p>
                      <div className="rtx-confirm-actions">
                        <button
                          type="button"
                          className="rtx-btn rtx-btn-sm"
                          onClick={() => setDeleteConfirmId(null)}
                          disabled={busy}
                          autoFocus
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="rtx-btn rtx-btn-sm rtx-danger"
                          onClick={() => void handleDeleteConfirmed(environment)}
                          disabled={busy}
                        >
                          确认删除
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </section>

      <section className="rtx-editor" aria-label={isNew ? '新建运行环境' : '编辑运行环境'}>
        <div className="rtx-section-head">
          <h3 className="rtx-section-title">{isNew ? '新建运行环境' : '编辑环境'}</h3>
          {dirty && (
            <span className="rtx-dirty" role="status">
              有未保存的修改
            </span>
          )}
        </div>
        <form className="rtx-form" onSubmit={handleSave} noValidate>
          <label className="rtx-field">
            <span className="rtx-label">名称</span>
            <input
              className="rtx-input"
              aria-label="环境名称"
              value={editor.draft.name}
              maxLength={64}
              placeholder="例如：隔离 Chrome"
              autoComplete="off"
              onChange={event => patchDraft({ name: event.target.value })}
              disabled={saving}
            />
          </label>

          <fieldset className="rtx-field rtx-fieldset">
            <legend className="rtx-label">环境类型</legend>
            <div className="rtx-seg">
              {ENVIRONMENT_MODES.map(mode => (
                <label key={mode} className="rtx-seg-option" data-checked={editor.draft.mode === mode}>
                  <input
                    type="radio"
                    name="rtx-environment-mode"
                    value={mode}
                    checked={editor.draft.mode === mode}
                    onChange={() => changeEnvironmentMode(mode)}
                    disabled={saving}
                  />
                  <span>{ENVIRONMENT_MODE_LABELS[mode]}</span>
                </label>
              ))}
            </div>
          </fieldset>

          {attachDraft ? (
            <fieldset className="rtx-field rtx-fieldset">
              <legend className="rtx-label">CDP 端点</legend>
              <input
                className="rtx-input rtx-mono"
                aria-label="CDP 端点"
                value={editor.draft.cdpEndpoint ?? ''}
                placeholder="http://127.0.0.1:9222"
                autoComplete="off"
                onChange={event => patchDraft({ cdpEndpoint: event.target.value || null })}
                disabled={saving}
              />
              </fieldset>
          ) : (
            <>
              <div className="rtx-form-grid">
                {!managedDraft && (
                  <fieldset className="rtx-field rtx-fieldset">
                    <legend className="rtx-label">浏览器</legend>
                    <div className="rtx-seg">
                      {BROWSER_KINDS.map(kind => (
                        <label key={kind} className="rtx-seg-option" data-checked={editor.draft.browserKind === kind}>
                          <input
                            type="radio"
                            name="rtx-browser-kind"
                            value={kind}
                            checked={editor.draft.browserKind === kind}
                            onChange={() => changeBrowserKind(kind)}
                            disabled={saving}
                          />
                          <span>{BROWSER_LABELS[kind]}</span>
                        </label>
                      ))}
                    </div>
                  </fieldset>
                )}
                <fieldset className="rtx-field rtx-fieldset">
                  <legend className="rtx-label">窗口类型</legend>
                  <div className="rtx-seg">
                    {WINDOW_MODES.map(mode => (
                      <label key={mode} className="rtx-seg-option" data-checked={editor.draft.windowMode === mode}>
                        <input
                          type="radio"
                          name="rtx-window-mode"
                          value={mode}
                          checked={editor.draft.windowMode === mode}
                          onChange={() => changeWindowMode(mode)}
                          disabled={saving}
                        />
                        <span>{WINDOW_MODE_LABELS[mode]}</span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              </div>

              {managedDraft && draftManagedEngine ? (
                <RuntimeEngineInstall
                  engine={draftManagedEngine}
                  status={engineStatus}
                  statusError={engineStatusError}
                  installError={engineInstallError}
                  installing={installingEngine === draftManagedEngine}
                  onInstall={engine => void installManagedEngine(engine)}
                />
              ) : (
                <fieldset className="rtx-field rtx-fieldset">
                  <legend className="rtx-label">浏览器来源</legend>
                  <div className="rtx-source-options">
                    <label className="rtx-radio">
                      <input
                        type="radio"
                        name="rtx-browser-source"
                        checked={explicitPath === null}
                        onChange={useAutoSource}
                        disabled={busy}
                      />
                      <span>自动检测标准安装</span>
                    </label>
                    <label className="rtx-radio">
                      <input
                        type="radio"
                        name="rtx-browser-source"
                        checked={explicitPath !== null}
                        onChange={() => void pickExecutable()}
                        disabled={busy}
                      />
                      <span>指定标准安装路径（原生文件选择）</span>
                    </label>
                  </div>
                  {explicitPath === null ? (
                    <div className="rtx-source-row">
                      <button type="button" className="rtx-btn rtx-btn-sm" onClick={() => void pickExecutable()} disabled={busy}>
                        {picking ? '正在选择…' : '选择可执行文件…'}
                      </button>
                    </div>
                  ) : (
                    <div className="rtx-source-row">
                      <input
                        className="rtx-input rtx-mono"
                        aria-label="已选择的标准可执行文件路径"
                        value={explicitPath}
                        readOnly
                      />
                      <div className="rtx-inline-actions">
                        <button
                          type="button"
                          className="rtx-btn rtx-btn-sm"
                          onClick={() => void pickExecutable()}
                          disabled={busy}
                        >
                          重新选择…
                        </button>
                        <button type="button" className="rtx-btn rtx-btn-sm" onClick={useAutoSource} disabled={busy}>
                          改用自动检测
                        </button>
                      </div>
                    </div>
                  )}
                  {pickerNotice && (
                    <p className="rtx-hint rtx-notice" role="status">
                      {pickerNotice}
                    </p>
                  )}
                  {pickerError && (
                    <p className="rtx-form-error" role="alert">
                      {pickerError}
                    </p>
                  )}
                </fieldset>
              )}
            </>
          )}

          <div className="rtx-isolation" id="setting-runtime-isolation-note" tabIndex={-1} role="note" aria-label="隔离配置目录说明">
            <div className="rtx-isolation-title">
              {editor.draft.mode === 'attach'
                ? '接管已打开的浏览器（不新建配置目录）'
                : editor.draft.mode === 'fingerprint'
                  ? '指纹配置目录（持久化，跨运行保留）'
                  : '隔离配置目录（只读，每次运行新建）'}
            </div>
            {systemInfo && <code className="rtx-path">{systemInfo.profile_root}</code>}
          </div>

          <div className="rtx-enable-row">
            <label className="rtx-check">
              <input
                type="checkbox"
                checked={editor.draft.enabled}
                onChange={event => patchDraft({ enabled: event.target.checked })}
                disabled={busy || defaultLocked}
              />
              <span>启用此运行环境</span>
            </label>
            {defaultLocked && <span className="rtx-hint">默认运行环境不可禁用；请先把其他环境设为默认。</span>}
          </div>

          {saveError && (
            <p className="rtx-form-error" role="alert">
              {saveError}
            </p>
          )}

          <div className="rtx-form-actions">
            <button type="submit" className="rtx-btn rtx-btn-primary" disabled={!canSave}>
              {saving ? '保存中…' : '保存'}
            </button>
            <button type="button" className="rtx-btn" onClick={handleCancel} disabled={cancelDisabled}>
              取消
            </button>
            <button type="button" className="rtx-btn" onClick={requestReload} disabled={busy}>
              {busyAction === 'reload' ? '重新加载中…' : '重新加载'}
            </button>
            {reloadConfirm && (
              <span className="rtx-inline-confirm" role="group" aria-label="确认重新加载">
                <span>未保存的修改将丢失。</span>
                <button
                  type="button"
                  className="rtx-btn rtx-btn-sm"
                  onClick={() => setReloadConfirm(false)}
                  disabled={busy}
                  autoFocus
                >
                  取消
                </button>
                <button
                  type="button"
                  className="rtx-btn rtx-btn-sm rtx-danger"
                  onClick={() => void performReload(true)}
                  disabled={busy}
                >
                  确认重新加载
                </button>
              </span>
            )}
          </div>
        </form>
      </section>

      <section className="rtx-health" id="setting-runtime-health" tabIndex={-1} aria-label="健康状态">
        <div className="rtx-section-head">
          <h3 className="rtx-section-title">健康状态</h3>
          <span
            className={`rtx-health-chip rtx-health-${healthState}`}
            data-health={healthState}
            title={observationTitle}
          >
            <span className="rtx-health-dot" aria-hidden="true" />
            {observationLabel}
          </span>
        </div>
        {isNew || !selectedEnvironment ? null : (
          <>
            {dirty && (
              <p className="rtx-banner rtx-banner-notice" role="status">
                配置已修改，健康状态已失效；请先保存或取消修改，再重新检测/探测。
              </p>
            )}
                        {!dirty && visibleObservation && (
              <div className="rtx-obs" aria-live="polite">
                {visibleObservation.kind === 'detection' ? (
                  <>
                    <DetectionDetail entry={visibleObservation.detection} />
                                      </>
                ) : (
                  <ProbeDetail report={visibleObservation.probe} />
                )}
                <p className="rtx-hint">观测时间：{formatCheckedAt(visibleObservation.checkedAtMs)}</p>
              </div>
            )}
            {diagnostic?.kind === 'detect' && (
              <p className="rtx-hint rtx-health-running" role="status">
                {diagnostic.environmentName === selectedEnvironment.name
                  ? `正在检测标准 ${BROWSER_LABELS[selectedEnvironment.browser_kind]} 安装…`
                  : `正在检测「${diagnostic.environmentName}」…`}
              </p>
            )}
            {diagnostic?.kind === 'probe' && (
              <p className="rtx-hint rtx-health-running" role="status">
                {diagnostic.environmentName === selectedEnvironment.name
                  ? selectedMode === 'attach'
                    ? '正在检查本机 CDP 端点…'
                    : modeUsesManagedEngine(selectedMode)
                      ? '正在探测 Firefox / Camoucat 引擎…'
                      : '正在探测运行环境…'
                  : `正在探测「${diagnostic.environmentName}」…`}
              </p>
            )}
            {!selectedEnvironment.enabled && (
              <p className="rtx-hint">已禁用，检测不会启用或设为默认。</p>
            )}
            {healthError && (
              <p className="rtx-form-error" role="alert">
                {healthError}
              </p>
            )}
            <div className="rtx-health-actions">
              {selectedMode === 'standard' && (
                <button
                  type="button"
                  className="rtx-btn rtx-btn-sm"
                  onClick={() => void runDetection()}
                  disabled={dirty || busy || diagnostic !== null}
                  title={dirty ? '请先保存或取消修改，再检测已保存配置' : '只检测标准安装与签名，不启动浏览器'}
                >
                  {storedObservation?.kind === 'detection' && !dirty ? '重新检测标准安装' : '检测标准安装（不启动）'}
                </button>
              )}
              <button
                type="button"
                className="rtx-btn rtx-btn-sm rtx-btn-primary"
                onClick={() => void runProbe()}
                disabled={dirty || busy || diagnostic !== null}
                title={
                  dirty
                    ? '请先保存或取消修改，再探测已保存配置'
                    : selectedMode === 'attach'
                      ? '检查本机 CDP 端点是否可接管，不启动或关闭浏览器'
                      : modeUsesManagedEngine(selectedMode)
                        ? '临时启动 Firefox 访问本机回环夹具，结束后自动清理'
                        : '临时启动浏览器访问本机回环夹具，结束后自动清理'
                }
              >
                {storedObservation?.kind === 'probe' && !dirty
                  ? selectedMode === 'attach'
                    ? '重新检查接管连接'
                    : '重新健康探测'
                  : selectedMode === 'attach'
                    ? '检查接管连接'
                    : '运行健康探测'}
              </button>
            </div>
          </>
        )}
      </section>
    </div>
  )
}