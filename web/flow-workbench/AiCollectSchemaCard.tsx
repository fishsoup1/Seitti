import { useEffect, useMemo, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { Icon } from '../Icon'
import type { ActionNode, CleanerType, EnginePolicy, WorkflowDocV2 } from './dsl'
import { getAppSettings } from './app-settings-store'
import { resolveProjectPythonPath } from './project-runtime'
import {
  ownSampleRowKeys,
  readOwnSampleScalar,
  resolveAiSampleEvidence,
} from './ai-sample-evidence'

export type FieldStat = {
  name: string
  nonEmpty: number
  total: number
  coverage: number
}

export type DiscoveredApi = {
  url: string
  source: string
  itemsPath: string
  itemCount: number
}

type EditableField = {
  id: string
  name: string
  extractType: string
  selector: string
  cleaner: '' | CleanerType
}

type LiveRunSnapshot = {
  runId: string
  tableName: string
  runtime: string
  status: string
  pagesVisited: number
  totalRows: number
  ingestedRows: number
  newCount: number
  changedCount: number
  sameCount: number
  rowsPerSec: number
  elapsedMs: number
  error: string
  manualPauseNote: string
  columns: string[]
  rows: Array<Record<string, unknown>>
  events: Array<{ ts: number; level: string; kind: string; message: string }>
}

const RESERVED_TABLES = new Set([
  'tasks', 'task_groups', 'templates', 'template_params', 'schedules',
  'runs', 'run_items', 'run_logs', 'checkpoints', 'datasets',
  'site_sessions', 'proxies', 'notifiers', 'app_settings', 'metrics_daily',
  'export_jobs', 'recognition_feedback', 'mcp_servers', 'task_lifecycle_events',
])

export function sanitizeSqliteTableName(raw: string): string {
  let clean = raw.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '')
  if (!clean || !/^[a-z]/.test(clean)) clean = `crawl_${clean || 'items'}`
  clean = clean.slice(0, 44).replace(/_+$/g, '')
  if (clean.length < 2) clean = 'scraped_items'
  if (RESERVED_TABLES.has(clean)) clean = `data_${clean}`.slice(0, 48)
  return clean
}

function findFirstExtractNode(node: unknown): Record<string, unknown> | null {
  if (!node || typeof node !== 'object') return null
  const n = node as Record<string, unknown>
  if (n.type === 'extract_data') return n
  if (Array.isArray(n.children)) {
    for (const ch of n.children) {
      const hit = findFirstExtractNode(ch)
      if (hit) return hit
    }
  }
  return null
}

function findPaginationLoop(node: unknown): Record<string, unknown> | null {
  if (!node || typeof node !== 'object') return null
  const n = node as Record<string, unknown>
  if (n.type === 'loop' && n.loopType === 'FixedItem') return n
  if (Array.isArray(n.children)) {
    for (const ch of n.children) {
      const hit = findPaginationLoop(ch)
      if (hit) return hit
    }
  }
  return null
}

function readEditableFields(dsl: WorkflowDocV2): EditableField[] {
  const ext = findFirstExtractNode(dsl.root)
  const rawFields = Array.isArray(ext?.fields) ? (ext.fields as Array<Record<string, unknown>>) : []
  return rawFields.map((f, idx) => {
    const loc = (f.locator && typeof f.locator === 'object' ? f.locator : {}) as Record<string, unknown>
    const sel = String(loc.value ?? f.relativeSelector ?? f.absSelector ?? '')
    const cleaners = Array.isArray(f.cleaners) ? (f.cleaners as Array<Record<string, unknown>>) : []
    const firstCleaner = String(cleaners[0]?.type ?? '') as '' | CleanerType
    return {
      id: String(f.id ?? `ai_f_${idx + 1}`),
      name: String(f.name ?? `field_${idx + 1}`),
      extractType: String(f.extractType ?? 'text'),
      selector: sel,
      cleaner: firstCleaner,
    }
  })
}

function readMaxPages(dsl: WorkflowDocV2): number {
  const japi = dsl.root?.jsonApi
  if (japi && japi.enabled && typeof japi.maxPages === 'number') return japi.maxPages
  const loop = findPaginationLoop(dsl.root)
  if (loop && typeof loop.maxIterations === 'number') return loop.maxIterations
  return 1
}

function cloneAndPatchDsl(
  dsl: WorkflowDocV2,
  mutator: (draft: Record<string, unknown>, ext: Record<string, unknown> | null) => void
): WorkflowDocV2 {
  const draft = JSON.parse(JSON.stringify(dsl)) as Record<string, unknown>
  if (!draft.settings || typeof draft.settings !== 'object') {
    draft.settings = { timeoutSec: 20, disableImages: false, dedupFields: [] }
  }
  const ext = findFirstExtractNode(draft.root)
  mutator(draft, ext)
  return draft as unknown as WorkflowDocV2
}

export function AiCollectSchemaCard({
  dsl,
  turnId,
  turnStatus,
  conversationPreview = false,
  onAdjustInPicker,
  sampleRows,
  sourceStrategy,
  suggestedTableName,
  discoveredApis = [],
  usedModel,
  loadedSkills,
  invokeHost,
  onChangeDsl,
  onPersistTask,
  onOpenMonitor,
  onOpenDataCenter,
  onApplyAiDsl,
}: {
  dsl: WorkflowDocV2
  turnId?: string
  turnStatus?: string
  conversationPreview?: boolean
  onAdjustInPicker?: () => void
  sampleRows: Array<Record<string, unknown>>
  sampleCount: number
  coverage: number
  fieldStats?: FieldStat[]
  sourceStrategy?: 'json_api' | 'dom'
  suggestedTableName?: string
  discoveredApis?: DiscoveredApi[]
  usedModel: string
  loadedSkills: string[]
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  onChangeDsl: (next: WorkflowDocV2) => void
  onPersistTask?: (doc: WorkflowDocV2, tableName: string) => string
  onOpenMonitor?: (doc: WorkflowDocV2) => void
  onOpenDataCenter?: (tableName: string) => void
  onApplyAiDsl?: (dsl: unknown, autoRun?: boolean) => void
}) {
  const [tableName, setTableName] = useState(() =>
    sanitizeSqliteTableName(suggestedTableName || dsl.name || 'scraped_items')
  )
  const [showSchemaEditor, setShowSchemaEditor] = useState(!conversationPreview)
  const [exportingCsv, setExportingCsv] = useState(false)
  const [exportNote, setExportNote] = useState('')
  const [capacityWarning, setCapacityWarning] = useState('')
  const [liveRun, setLiveRun] = useState<LiveRunSnapshot | null>(null)
  const [startingLive, setStartingLive] = useState(false)
  const [onlyEmptyRows, setOnlyEmptyRows] = useState(false)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const pollVisCleanupRef = useRef<(() => void) | null>(null)
  const sinceEvRef = useRef(0)

  const clearPoll = () => {
    if (pollRef.current) {
      clearInterval(pollRef.current)
      pollRef.current = null
    }
    if (pollVisCleanupRef.current) {
      pollVisCleanupRef.current()
      pollVisCleanupRef.current = null
    }
  }

  useEffect(() => () => clearPoll(), [])

  const fields = useMemo(() => readEditableFields(dsl), [dsl])
  const dedupFields = useMemo(
    () => (Array.isArray(dsl.settings?.dedupFields) ? dsl.settings.dedupFields : []),
    [dsl]
  )
  const maxPages = useMemo(() => readMaxPages(dsl), [dsl])
  const isJsonApi = Boolean(dsl.root?.jsonApi?.enabled) || sourceStrategy === 'json_api'

  const evidence = resolveAiSampleEvidence({
    turnId,
    turnStatus,
    dsl,
    sampleRows,
    fieldNames: fields.map(f => f.name),
  })
  const isSampleBound = evidence.state === 'bound'
  const safeSampleRows: unknown[] = Array.isArray(sampleRows) ? sampleRows : []
  const previewCols = ownSampleRowKeys(safeSampleRows, 5)
  // Preview header rates come only from verified unique current DSL fields, never extra/duplicate columns.
  const previewStatByName = new Map<string, (typeof evidence.fieldStats)[number]>()
  if (isSampleBound) {
    for (const st of evidence.fieldStats) {
      if (st.ratio !== null && st.percentText !== null && !previewStatByName.has(st.name)) previewStatByName.set(st.name, st)
    }
  }

  function updateField(index: number, patch: Partial<EditableField>): void {
    onChangeDsl(
      cloneAndPatchDsl(dsl, (draft, ext) => {
        if (!ext || !Array.isArray(ext.fields)) return
        const target = ext.fields[index] as Record<string, unknown> | undefined
        if (!target) return
        const oldName = String(target.name ?? '')
        if (patch.name !== undefined) {
          target.name = patch.name
          const settings = draft.settings as Record<string, unknown>
          if (Array.isArray(settings.dedupFields)) {
            settings.dedupFields = (settings.dedupFields as string[]).map(k => (k === oldName ? patch.name! : k))
          }
        }
        if (patch.extractType !== undefined) target.extractType = patch.extractType
        if (patch.selector !== undefined) {
          const prevLoc = (target.locator && typeof target.locator === 'object' ? target.locator : {}) as Record<string, unknown>
          const kind = isJsonApi ? 'css' : patch.selector.startsWith('//') || patch.selector.startsWith('./') ? 'xpath' : 'css'
          target.locator = { ...prevLoc, kind, value: patch.selector }
          if ('relativeSelector' in target) target.relativeSelector = patch.selector
        }
        if (patch.cleaner !== undefined) {
          if (!patch.cleaner) target.cleaners = []
          else if (patch.cleaner === 'RegMatch') target.cleaners = [{ type: 'RegMatch', pattern: '[0-9]+(?:\\.[0-9]+)?' }]
          else target.cleaners = [{ type: patch.cleaner }]
        }
      })
    )
  }

  function removeField(index: number): void {
    if (fields.length <= 1) return
    onChangeDsl(
      cloneAndPatchDsl(dsl, (draft, ext) => {
        if (!ext || !Array.isArray(ext.fields)) return
        const removed = ext.fields[index] as Record<string, unknown> | undefined
        ext.fields.splice(index, 1)
        const settings = draft.settings as Record<string, unknown>
        if (removed && Array.isArray(settings.dedupFields)) {
          settings.dedupFields = (settings.dedupFields as string[]).filter(k => k !== String(removed.name ?? ''))
        }
      })
    )
  }

  function addField(): void {
    onChangeDsl(
      cloneAndPatchDsl(dsl, (_draft, ext) => {
        if (!ext || !Array.isArray(ext.fields)) return
        const idx = ext.fields.length + 1
        ext.fields.push({
          id: `ai_f_${Date.now().toString(36)}_${idx}`,
          name: `field_${idx}`,
          extractType: 'text',
          locator: { kind: 'css', value: isJsonApi ? `field_${idx}` : '' },
          cleaners: [{ type: 'Trim' }],
        })
      })
    )
  }

  function toggleDedupField(fname: string): void {
    onChangeDsl(
      cloneAndPatchDsl(dsl, draft => {
        const settings = draft.settings as Record<string, unknown>
        const cur = Array.isArray(settings.dedupFields) ? (settings.dedupFields as string[]) : []
        settings.dedupFields = cur.includes(fname) ? cur.filter(x => x !== fname) : [...cur, fname]
      })
    )
  }

  function updateEnginePolicy(next: EnginePolicy): void {
    onChangeDsl(
      cloneAndPatchDsl(dsl, draft => {
        draft.enginePolicy = next
      })
    )
  }

  function updateMaxPages(nextPages: number): void {
    const clamped = Math.max(1, Math.min(500, Math.round(nextPages) || 1))
    onChangeDsl(
      cloneAndPatchDsl(dsl, draft => {
        const root = draft.root as Record<string, unknown>
        if (root.jsonApi && typeof root.jsonApi === 'object' && (root.jsonApi as Record<string, unknown>).enabled) {
          ;(root.jsonApi as Record<string, unknown>).maxPages = clamped
          return
        }
        const loop = findPaginationLoop(root)
        if (loop) loop.maxIterations = clamped
      })
    )
  }

  async function handleStartInlineLiveRun(): Promise<void> {
    if (!invokeHost || startingLive || pollRef.current) return
    const safeTable = conversationPreview ? `ai_${Date.now()}_${Math.random().toString(36).slice(2, 7)}` : sanitizeSqliteTableName(tableName)
    setTableName(safeTable)
    setStartingLive(true)
    setCapacityWarning('')
    clearPoll()
    sinceEvRef.current = 0
    try {
      const taskId = onPersistTask ? onPersistTask(dsl, safeTable) : `task_${Date.now()}`
      const appSettings = getAppSettings()
      const engineOverride =
        dsl.enginePolicy !== 'auto'
          ? dsl.enginePolicy
          : appSettings.localRunMode === 'playwright'
            ? 'playwright'
            : appSettings.localRunMode === 'builtin' || appSettings.preferSpeedMode
              ? 'scrapy'
              : undefined
      const started = (await invokeHost('flow_v2_start_live_run', {
        doc: dsl,
        options: {
          taskId,
          tableName: safeTable,
          engineOverride,
          conversationReadOnly: conversationPreview,
          pythonPath: resolveProjectPythonPath() || undefined,
        },
      })) as {
        runId?: string
        runtime?: string
        tableName?: string
        concurrency?: { warning?: string | null }
        concurrencyWarning?: string | null
      }
      if (!started?.runId) throw new Error('未能启动真网页采集进程')
      const warning = started.concurrency?.warning ?? started.concurrencyWarning ?? ''
      if (warning) setCapacityWarning(warning)
      const rid = started.runId
      setLiveRun({
        runId: rid,
        tableName: started.tableName || safeTable,
        runtime: started.runtime || dsl.enginePolicy,
        status: 'starting',
        pagesVisited: 0,
        totalRows: 0,
        ingestedRows: 0,
        newCount: 0,
        changedCount: 0,
        sameCount: 0,
        rowsPerSec: 0,
        elapsedMs: 0,
        error: '',
        manualPauseNote: '',
        columns: fields.map(f => f.name),
        rows: [],
        events: [],
      })

      let traceSeq: number | undefined
      let previewSeq: number | undefined
      let pollInFlight = false
      const pollOnce = async () => {
        if (pollInFlight) return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        pollInFlight = true
        try {
          const p = (await invokeHost('flow_v2_poll_live_run', {
            runId: rid,
            sinceEvent: sinceEvRef.current,
            sincePreview: previewSeq,
            sinceTrace: traceSeq,
          })) as {
            previewSeq?: number
            traceSeq?: number
            status?: string
            endedAt?: string
            runtime?: string
            tableName?: string
            pagesVisited?: number
            totalRows?: number
            ingestedRows?: number
            newCount?: number
            changedCount?: number
            sameCount?: number
            rowsPerSec?: number
            elapsedMs?: number
            error?: string
            manualPauseNote?: string
            columns?: string[]
            rows?: Array<Record<string, unknown>>
            eventTotal?: number
            events?: Array<{ ts: number; level: string; kind: string; message: string }>
          }
          traceSeq = p.traceSeq
          if (Array.isArray(p.rows)) previewSeq = p.previewSeq
          if (typeof p.eventTotal === 'number') sinceEvRef.current = p.eventTotal
          const polledStatus = p.status ?? 'running'
          const terminal = ['completed', 'stopped', 'failed'].includes(polledStatus)
          const finalized = terminal && (!conversationPreview || Boolean(p.endedAt))
          const st = terminal && !finalized ? 'running' : polledStatus
          if (finalized) clearPoll()
          setLiveRun(prev => ({
            runId: rid,
            tableName: p.tableName || prev?.tableName || safeTable,
            runtime: p.runtime || prev?.runtime || dsl.enginePolicy,
            status: st,
            pagesVisited: p.pagesVisited ?? prev?.pagesVisited ?? 0,
            totalRows: p.totalRows ?? prev?.totalRows ?? 0,
            ingestedRows: p.ingestedRows ?? prev?.ingestedRows ?? 0,
            newCount: p.newCount ?? prev?.newCount ?? 0,
            changedCount: p.changedCount ?? prev?.changedCount ?? 0,
            sameCount: p.sameCount ?? prev?.sameCount ?? 0,
            rowsPerSec: p.rowsPerSec ?? prev?.rowsPerSec ?? 0,
            elapsedMs: p.elapsedMs ?? prev?.elapsedMs ?? 0,
            error: p.error ?? '',
            manualPauseNote: p.manualPauseNote ?? '',
            columns: Array.isArray(p.columns) && p.columns.length > 0 ? p.columns : prev?.columns ?? [],
            rows: Array.isArray(p.rows) ? p.rows : prev?.rows ?? [],
            events: [...(prev?.events ?? []), ...(Array.isArray(p.events) ? p.events : [])].slice(-24),
          }))
        } catch (err) {
          clearPoll()
          setLiveRun(prev =>
            prev
              ? { ...prev, status: 'failed', error: err instanceof Error ? err.message : String(err) }
              : null
          )
        } finally {
          pollInFlight = false
        }
      }

      clearPoll()
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        const onVis = () => {
          if (document.visibilityState !== 'hidden') void pollOnce()
        }
        document.addEventListener('visibilitychange', onVis)
        pollVisCleanupRef.current = () => document.removeEventListener('visibilitychange', onVis)
      }
      void pollOnce()
      pollRef.current = setInterval(() => void pollOnce(), 400)
    } catch (err) {
      setLiveRun({
        runId: '',
        tableName: safeTable,
        runtime: dsl.enginePolicy,
        status: 'failed',
        pagesVisited: 0,
        totalRows: 0,
        ingestedRows: 0,
        newCount: 0,
        changedCount: 0,
        sameCount: 0,
        rowsPerSec: 0,
        elapsedMs: 0,
        error: err instanceof Error ? err.message : String(err),
        manualPauseNote: '',
        columns: [],
        rows: [],
        events: [],
      })
    } finally {
      setStartingLive(false)
    }
  }

  async function controlLive(action: 'pause' | 'resume' | 'stop'): Promise<void> {
    if (!invokeHost || !liveRun?.runId) return
    await invokeHost('flow_v2_control_live_run', { runId: liveRun.runId, action })
  }

  const liveActive = Boolean(
    liveRun && ['starting', 'running', 'paused', 'manual_pause'].includes(liveRun.status)
  )
  const displayedLiveRows = useMemo(() => {
    if (!liveRun) return []
    const cols = liveRun.columns
    const latest = [...liveRun.rows].reverse()
    if (conversationPreview) return latest.slice(0, 5)
    if (!onlyEmptyRows || cols.length === 0) return latest.slice(0, 12)
    return latest.filter(r => cols.some(c => String(r[c] ?? '').trim() === '')).slice(0, 12)
  }, [liveRun, onlyEmptyRows, conversationPreview])

  async function exportCsv(): Promise<void> {
    if (!invokeHost || !liveRun || exportingCsv) return
    setExportingCsv(true)
    setExportNote('')
    try {
      const rows: Array<Record<string, unknown>> = []
      let total = 0
      let columns: string[] = []
      for (let offset = 0; ; offset += 200) {
        const result = await invokeHost('flow_v2_query_datacenter', {
          tableName: liveRun.tableName, limit: 200, offset,
        }) as { rows?: Array<Record<string, unknown>>; columns?: string[]; totalInTable?: number; hasMore?: boolean }
        if (offset === 0) {
          total = result.totalInTable ?? 0
          columns = liveRun.columns.filter(c => result.columns?.includes(c))
        }
        if (!result.rows?.length || columns.length === 0) throw new Error('未读到结果，请在数据中心核对后导出。')
        rows.push(...result.rows)
        if (!result.hasMore) break
        if (result.rows.length !== 200) throw new Error('结果页不完整，请重试。')
      }
      if (rows.length !== total) throw new Error('入库条数与导出不符，请在数据中心核对。')
      const safeCell = (value: unknown): string => {
        const s = String(value ?? '')
        return /^\s*[=+\-@]|^[\t\r\n]/.test(s) ? "'" + s : s
      }
      const result = await invokeHost('flow_v2_m1_export', {
        format: 'csv',
        taskName: liveRun.tableName,
        payload: { columns, rows: rows.map(row => columns.map(c => safeCell(row[c]))) },
        targetPath: null,
        includeBom: true,
        allowEmpty: false,
      }) as { cancelled?: boolean; ok?: boolean; rowsExported?: number }
      if (result.cancelled) return
      if (!result.ok) throw new Error('CSV 未导出，请重试。')
      setExportNote('已导出 ' + (result.rowsExported ?? rows.length) + ' 条')
    } catch (err) {
      setExportNote(err instanceof Error ? err.message : String(err))
    } finally {
      setExportingCsv(false)
    }
  }

  // Keep ActionNode import used cleanly
  const _rootType: ActionNode['type'] = dsl.root.type
  void _rootType

  return (
    <div className="ai-result-card" aria-label="AI 编译产物预览">
      <div className="ai-result-head">
        <div>
          <div className="ai-turn-meta">
            <span className="ai-pill-stat" data-tone={isSampleBound ? 'ok' : evidence.state === 'empty' ? undefined : 'warn'}>
              {conversationPreview && isSampleBound ? '网页实取' : isJsonApi ? '⚡ JSON API 旁路' : '🌐 DOM 规则编译'}
            </span>
            <strong data-testid="ai-sample-evidence-title">
              {isSampleBound
                ? `本轮引擎样本 · 收到 ${evidence.receivedCount} 条，对应该次生成规则${evidence.reportedCount !== null ? `（引擎报告 ${evidence.reportedCount} 条）` : ''}`
                : evidence.state === 'stale'
                  ? '规则已编辑/修改前样本 · 当前规则未复核'
                  : evidence.state === 'unknown'
                    ? '历史/来源未确认样本 · 当前规则未复核'
                    : '无可用样本'}
            </strong>
            {discoveredApis.length > 0 && (
              <span className="ai-pill-stat">嗅探到 {discoveredApis.length} 个 JSON 接口</span>
            )}
          </div>
          <div className="ai-turn-url" data-testid="ai-sample-evidence-note">
            {isSampleBound
              ? '仅基于同轮引擎返回的有限样本（非全量业务数据），不代表真实 DSL 全量执行或全量准确率已验证。'
              : evidence.state === 'empty'
                ? '当前没有可核对的真实样本行；不沿用引擎报告条数。'
                : '下方仅保留未复核旧样本供参考，旧值不作为当前规则证据。'}
          </div>
          {(usedModel || loadedSkills.length > 0) && (
            <div className="ai-turn-url">
              {usedModel ? `模型：${usedModel}` : ''}
              {usedModel && loadedSkills.length > 0 ? ' · ' : ''}
              {loadedSkills.length > 0 ? `已载入 Skill：${loadedSkills.join(', ')}` : ''}
            </div>
          )}
        </div>
        <div className="ai-result-actions">
          <button
            type="button"
            className="fw2-primary"
            disabled={startingLive || liveActive || (conversationPreview && !invokeHost)}
            onClick={() => {
              if (invokeHost) void handleStartInlineLiveRun()
              else if (!conversationPreview) onApplyAiDsl?.(dsl, true)
            }}
          >
            {liveActive ? '采集中…' : conversationPreview ? '开始采集' : '▶ 同屏启动真采集'}
          </button>
          <button type="button" onClick={() => conversationPreview ? onAdjustInPicker?.() : onApplyAiDsl?.(dsl, false)}>
            {conversationPreview ? '在点选器调整' : '进工作台微调'}
          </button>
        </div>
      </div>

      {capacityWarning && (
        <div className="fw2-issue" data-level="warning" role="status">
          {capacityWarning}
        </div>
      )}

      {/* Storage & Runtime Strip */}
      {conversationPreview && (
        <div className="ai-schema-bar" aria-label="采集范围">
          <span>{maxPages === 1 ? '仅当前页' : `最多采集前 ${maxPages} 页`}</span>
          {findPaginationLoop(dsl.root) && (
            <label className="ai-schema-cfg">
              <span>页数</span>
              <input type="number" min={1} max={50} value={maxPages}
                disabled={liveActive || startingLive} aria-label="采集页数"
                onChange={e => updateMaxPages(Math.min(50, Number(e.target.value)))} />
            </label>
          )}
        </div>
      )}
      {!conversationPreview && <div className="ai-schema-bar" aria-label="存储表与采集配置">
        <label className="ai-schema-cfg">
          <span>目标表</span>
          <input
            type="text"
            aria-label="目标 SQLite 表名"
            className="ai-schema-input"
            value={tableName}
            onChange={e => setTableName(e.target.value)}
            onBlur={() => setTableName(sanitizeSqliteTableName(tableName))}
          />
        </label>
        <label className="ai-schema-cfg">
          <span>引擎</span>
          <select
            aria-label="采集引擎策略"
            className="ai-schema-select"
            value={dsl.enginePolicy}
            onChange={e => updateEnginePolicy(e.target.value as EnginePolicy)}
          >
            <option value="auto">自动分流</option>
            <option value="scrapy">Scrapy 静态</option>
            <option value="playwright">Playwright 动态</option>
          </select>
        </label>
        <label className="ai-schema-cfg">
          <span>最大页数</span>
          <input
            type="number"
            min={1}
            max={500}
            aria-label="最大翻页数"
            className="ai-schema-num"
            value={maxPages}
            onChange={e => updateMaxPages(Number(e.target.value))}
          />
        </label>
        <span className="ai-pill-stat">
          增量 Upsert{dedupFields.length > 0 ? ` · 主键 ${dedupFields.join('+')}` : ' · 全行哈希去重'}
        </span>
        <button
          type="button"
          className="ai-ctx-control"
          onClick={() => setShowSchemaEditor(v => !v)}
        >
          {showSchemaEditor ? '收起字段定义' : `编辑字段 (${fields.length})`}
        </button>
      </div>}

      {/* Editable Field Schema Contract Table */}
      {showSchemaEditor && fields.length > 0 && (
        <div className="ai-schema-editor" aria-label="可编辑字段 Schema 契约">
          <table className="ai-schema-table">
            <thead>
              <tr>
                <th>主键</th>
                <th>字段名</th>
                <th>提取</th>
                <th>{isJsonApi ? 'JSON 路径' : '定位器'}</th>
                <th>清洗</th>
                <th>{isSampleBound ? '样本非空率' : '非空率'}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {fields.map((f, idx) => {
                const st = isSampleBound ? evidence.fieldStats[idx] : undefined
                const covTone = st?.ratio == null ? undefined : st.ratio >= 0.8 ? 'ok' : st.ratio >= 0.5 ? 'warn' : 'bad'
                return (
                  <tr key={f.id}>
                    <td>
                      <input
                        type="checkbox"
                        className="ai-picker-switch"
                        aria-label={`主键去重 ${f.name}`}
                        checked={dedupFields.includes(f.name)}
                        onChange={() => toggleDedupField(f.name)}
                      />
                    </td>
                    <td>
                      <input
                        type="text"
                        aria-label={`字段名 ${idx + 1}`}
                        className="ai-schema-cell-input"
                        value={f.name}
                        onChange={e => updateField(idx, { name: e.target.value })}
                      />
                    </td>
                    <td>
                      <select
                        aria-label={`提取类型 ${f.name}`}
                        className="ai-schema-select"
                        value={f.extractType}
                        onChange={e => updateField(idx, { extractType: e.target.value })}
                      >
                        <option value="text">文本</option>
                        <option value="href">链接</option>
                        <option value="src">图片</option>
                        <option value="attr">属性</option>
                      </select>
                    </td>
                    <td>
                      <input
                        type="text"
                        aria-label={`定位器 ${f.name}`}
                        className="ai-schema-cell-input ai-mono"
                        value={f.selector}
                        onChange={e => updateField(idx, { selector: e.target.value })}
                      />
                    </td>
                    <td>
                      <select
                        aria-label={`清洗器 ${f.name}`}
                        className="ai-schema-select"
                        value={f.cleaner}
                        onChange={e => updateField(idx, { cleaner: e.target.value as '' | CleanerType })}
                      >
                        <option value="">无</option>
                        <option value="Trim">去空白</option>
                        <option value="HtmlDecode">HTML解码</option>
                        <option value="RegMatch">提取数字</option>
                      </select>
                    </td>
                    <td>
                      <span className="ai-pill-stat" data-tone={covTone}>
                        {st?.percentText ?? '—'}
                      </span>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="ai-attach-x"
                        aria-label={`删除字段 ${f.name}`}
                        disabled={fields.length <= 1}
                        onClick={() => removeField(idx)}
                      >
                        <Icon icon={X} size={14} />
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          <div className="ai-schema-foot">
            <button type="button" className="ai-ctx-control" onClick={addField}>
              + 新增字段
            </button>
            <span className="ai-cmd-menu-hint">
              勾选「主键」后按主键增量 Upsert，边爬边每 200 条/3 秒写入 opensilk.sqlite
            </span>
          </div>
        </div>
      )}

      {/* Sample Preview Table (coverage shown only for bound same-turn samples) */}
      {previewCols.length > 0 && evidence.receivedCount > 0 && (
        <div>
          <div className="ai-schema-foot">
            <span className="ai-pill-stat" data-tone={isSampleBound ? 'ok' : 'warn'}>
              {isSampleBound ? '同轮样本' : evidence.state === 'stale' ? '修改前样本' : '历史样本'}
            </span>
            <span className="ai-cmd-menu-hint">
              {isSampleBound
                ? `统计范围：已收到的 ${evidence.receivedCount} 条样本非空率；表格仅展示前 ${evidence.displayedCount} 行（非全量数据）`
                : `保留 ${evidence.receivedCount} 条旧样本，表格展示前 ${evidence.displayedCount} 行 · 仅作历史参考，未验证当前规则`}
            </span>
          </div>
          <div className="ai-preview-wrap">
            <table className="ai-preview-table" aria-label={isSampleBound ? '本轮引擎样本预览' : '未复核旧样本预览'}>
              <thead>
                <tr>
                  {previewCols.map(c => {
                    const st = isSampleBound ? previewStatByName.get(c) : undefined
                    return (
                      <th key={c}>
                        {c}
                        {st?.percentText ? ` (${st.percentText})` : ''}
                      </th>
                    )
                  })}
                </tr>
              </thead>
              <tbody>
                {safeSampleRows.slice(0, 5).map((row, idx) => (
                  <tr key={idx}>
                    {previewCols.map(c => (
                      <td key={c}>{readOwnSampleScalar(row, c)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Inline Real-Time Live Crawl Monitor Card */}
      {liveRun && (
        <div className="ai-live-card" aria-label="同屏实时真采集监控">
          <div className="ai-result-head">
            <div className="ai-turn-meta">
              <span
                className="ai-pill-stat"
                data-tone={
                  liveRun.status === 'completed'
                    ? 'ok'
                    : liveActive
                      ? 'warn'
                      : 'bad'
                }
              >
                {liveRun.status === 'starting'
                  ? '正在启动引擎'
                  : liveRun.status === 'running'
                    ? `实时采集中 (${liveRun.runtime})`
                    : liveRun.status === 'paused'
                      ? '已暂停'
                      : liveRun.status === 'manual_pause'
                        ? '等待人工处理'
                        : liveRun.status === 'completed'
                          ? '真采集完成'
                          : liveRun.status === 'stopped'
                            ? '已急停'
                            : '采集失败'}
              </span>
              <span className="ai-pill-stat">已读取 {liveRun.pagesVisited}{conversationPreview ? `/${maxPages}` : ''} 页</span>
              <span className="ai-pill-stat">已采 {liveRun.totalRows} 条</span>
              <span className="ai-pill-stat">{liveRun.rowsPerSec.toFixed(1)} 条/秒</span>
              <span className="ai-pill-stat" data-tone="ok">
                已入库「{liveRun.tableName}」{liveRun.ingestedRows} 条（新增 {liveRun.newCount} / 变更 {liveRun.changedCount} / 未变 {liveRun.sameCount}）
              </span>
            </div>

            <div className="ai-result-actions">
              {liveRun.status === 'running' && (
                <button type="button" onClick={() => void controlLive('pause')}>
                  暂停
                </button>
              )}
              {(liveRun.status === 'paused' || liveRun.status === 'manual_pause') && (
                <button type="button" className="fw2-primary" onClick={() => void controlLive('resume')}>
                  继续采集
                </button>
              )}
              {liveActive && (
                <button type="button" className="fw2-danger" onClick={() => void controlLive('stop')}>
                  急停
                </button>
              )}
              {onOpenMonitor && (
                <button type="button" onClick={() => onOpenMonitor(dsl)}>
                  放大进任务中心
                </button>
              )}
              {conversationPreview && !liveActive && liveRun.ingestedRows > 0 && (
                <button type="button" disabled={exportingCsv} onClick={() => void exportCsv()}>{exportingCsv ? '导出中…' : '导出 CSV'}</button>
              )}
              {onOpenDataCenter && (
                <button type="button" onClick={() => onOpenDataCenter(liveRun.tableName)}>
                  去数据中心查看
                </button>
              )}
            </div>
          </div>

          {exportNote && <div role="status">{exportNote}</div>}
          {liveRun.manualPauseNote && (
            <div className="fw2-issue" data-level="warning">
              {liveRun.manualPauseNote}
            </div>
          )}

          {liveRun.error && (
            <div className="fw2-issue" data-level="error">
              {liveRun.error}
            </div>
          )}

          {liveRun.rows.length > 0 && liveRun.columns.length > 0 && (
            <div className="ai-live-table-box">
              <div className="ai-schema-foot">
                <span className="ai-cmd-menu-hint">
                  实时流式数据预览（最新 {displayedLiveRows.length} 条 / 累计 {liveRun.totalRows} 条）
                </span>
                <button
                  type="button"
                  className="ai-ctx-control"
                  onClick={() => setOnlyEmptyRows(v => !v)}
                >
                  {onlyEmptyRows ? '显示全部行' : '仅看含空值行'}
                </button>
              </div>
              <div className="ai-preview-wrap">
                <table className="ai-preview-table" aria-label="真采集实时流式数据表">
                  <thead>
                    <tr>
                      {liveRun.columns.slice(0, 8).map(c => (
                        <th key={c}>{c}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {displayedLiveRows.map((row, idx) => (
                      <tr key={idx}>
                        {liveRun.columns.slice(0, 8).map(c => (
                          <td key={c}>{String(row[c] ?? '')}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {liveRun.events.length > 0 && (
            <div className="ai-timeline" aria-label="真采集实时事件流">
              {liveRun.events.slice(-6).map((ev, idx) => (
                <div key={idx} className="ai-timeline-item">
                  <span className="ai-timeline-phase">[{ev.kind || ev.level}]</span>
                  <span>{ev.message}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
