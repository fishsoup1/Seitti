import { useEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import { Database, FileText, Gauge, PenLine, Play, RotateCcw, Square, Table } from 'lucide-react'
import { sendRecycle } from './task-recycle'
import { TaskCenterOverview } from './TaskCenterOverview'
import type { TaskCenterSpeedSeries, TaskCenterStatusGroup } from './TaskCenterOverview'
import { OrdinaryResultLinks } from './OrdinaryResultLinks'
import { isOrdinaryRule } from './ordinary-rule-receipt'
import { useOrdinaryOverview } from './ordinary-task-overview'
import type { Overview } from './ordinary-task-overview'
import { MoveTasksDialog } from './MoveTasksDialog'
import { planLabels, commitLabels, type LabelEdit } from './task-label-edits'
import { PortableFieldsDialog } from './PortableFieldsDialog'
import { CodeTaskImportDialog } from './CodeTaskImportDialog'
import { CodeTaskFlowDialog } from './CodeTaskFlow'
import { CodeTaskRevisionReviewDialog } from './CodeTaskRevisionReview'
import { CodeTaskRunInfoDialog } from './CodeTaskRunInfo'
import { TaskMonitorHistoryBlock, TaskMonitorSiteIcon } from './TaskMonitorCard'
import { TaskMonitorTitle } from './TaskMonitorTitle'
import { TaskMonitorSiteDialog } from './TaskMonitorSiteDialog'
import { TaskDeleteConfirmDialog } from './TaskDeleteConfirmDialog'
import { TaskProjectKnowledgeDialog } from './TaskProjectKnowledgeDialog'
import {
  EMPTY_SITE_IDENTITY,
  loadSiteIdentityMap,
  resolveSiteIdentity,
  writeSiteIdentity,
} from './TaskMonitorIdentity'
import type { SiteIdentityMap } from './TaskMonitorIdentity'
import {
  UNAVAILABLE_HISTORY,
  capturedCount,
  currentSpeedFromSamples,
  deriveFlowStatus,
  deriveOrdinaryStatus,
  failedReason,
  formatCapturedCount,
  formatSpeed,
  normalizeFlowBatchReply,
  normalizeFlowHistory,
  ordinaryHistory,
  taskSiteIdentity,
} from './TaskMonitorModel'
import type {
  LiveSpeedSample,
  TaskMonitorHistory as TaskMonitorHistoryData,
  TaskMonitorStatus,
} from './TaskMonitorModel'
import {
  buildTaskCenterRows,
  codeTaskListArgs,
  parseCodeTaskList,
  type CodeTaskListRow,
} from './CodeTaskImportProtocol'
import {
  TASK_TRASH_CHANGED_EVENT,
  TASK_TRASH_LIMIT,
  TASK_TRASH_RESTORED_EVENT,
  deleteTaskInLibrary,
  duplicateTaskInLibrary,
  filterTasksInLibrary,
  loadTaskTrash,
  makeTaskTrashEntries,
  restoreTasksFromTrash,
  TASK_TRASH_KEY,
} from './task-library'
import type {
  FlowTaskLibrary,
  FlowTaskRecord,
  TaskTrashEntry,
} from './task-library'
import { pageWindow } from './pagination-utils'
import type { ActionNode, FlowSample } from './dsl'
import type { TaskSettingsTabKey } from './TaskSettingsModal'
import { TEMPLATE_CATEGORY_OPTIONS } from './m3-ecosystem'
import { parseTemplateTags } from './template-center'
import type { SaveTaskTemplateMeta } from './template-center'
import './source-dialogs.css'
import './TaskMonitor.css'
import './TaskMonitorAccent.css'

export type TaskLiveRunInfo = {
  taskId: string | null
  runId?: string
  status: 'running' | 'paused' | 'idle'
  rows: number
  elapsedSec: number
  pagesVisited?: number
}

export type TaskLibraryViewProps = {
  library: FlowTaskLibrary
  autoRecognizeEnabled?: boolean
  onToggleAutoRecognize?: (enabled: boolean) => void
  onOpenSixTabSettings?: (task: FlowTaskRecord, initialTab?: TaskSettingsTabKey) => void
  onChangeLibrary: (next: FlowTaskLibrary, message: string) => void
  onOpenTask: (task: FlowTaskRecord, options?: { autoRecognize?: boolean; presetSamples?: FlowSample[]; runImmediately?: boolean }) => void
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  liveRun?: TaskLiveRunInfo
  onStopActiveRun?: (taskId: string, runId: string) => void
  onOpenResult?: (id: string) => void
  focusRequest?: { id: string; seq: number }
  onFinderError?: (s: string) => void
  onOpenOrdinary?: (id: string, history: boolean) => void
  onOpenDataCenter?: (tableName: string) => void
  onEditRules?: (task: FlowTaskRecord) => void
  onOpenMonitor?: () => void
  onSaveAsTemplate?: (task: FlowTaskRecord, meta: SaveTaskTemplateMeta) => void | Promise<void>
}

type TaskFilter = 'all' | 'running' | 'failed'
type TcViewMode = 'grid' | 'list'
type TcHistoryEntry = { key: string; history: TaskMonitorHistoryData }

type TcSchedule = {
  id: string
  taskId: string
  cronExpr: string
  intervalMin: number
  nextRunAtMs: number
  lastRunAt: string
  enabled: boolean
}

type TcRunLite = {
  id: string
  status: string
  itemCount: number
  startedAt: string
  warning: string
}

type TcLogLine = { ts: number; level: string; message: string }

type TcLogState = {
  loading: boolean
  lines: TcLogLine[]
  error: string
  hasRun: boolean
}

const TASK_PAGE_SIZE = 20
const TASK_VIEW_STORAGE_KEY = 'opensilk.taskCenter.viewMode'
const LIST_COLUMNS_STORAGE_KEY = 'opensilk.taskCenter.listColumns.v1'
const SPEED_SAMPLE_LIMIT = 12

type TcOptionalColumn = 'captured' | 'speed' | 'success' | 'recent' | 'schedule'
type TcListColumns = Record<TcOptionalColumn, boolean>
const DEFAULT_LIST_COLUMNS: TcListColumns = {
  captured: true,
  speed: true,
  success: true,
  recent: true,
  schedule: true,
}
const LIST_COLUMN_OPTIONS: ReadonlyArray<{ key: TcOptionalColumn; label: string }> = [
  { key: 'captured', label: '已采集' },
  { key: 'speed', label: '速度' },
  { key: 'success', label: '成功率' },
  { key: 'recent', label: '最近运行' },
  { key: 'schedule', label: '下次调度' },
]
type TcTableColumn = 'task' | 'status' | TcOptionalColumn | 'ops'

function readListColumns(): TcListColumns {
  if (typeof window === 'undefined') return { ...DEFAULT_LIST_COLUMNS }
  try {
    const raw = window.localStorage.getItem(LIST_COLUMNS_STORAGE_KEY)
    if (!raw) return { ...DEFAULT_LIST_COLUMNS }
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ...DEFAULT_LIST_COLUMNS }
    const src = parsed as Record<string, unknown>
    return {
      captured: typeof src.captured === 'boolean' ? src.captured : true,
      speed: typeof src.speed === 'boolean' ? src.speed : true,
      success: typeof src.success === 'boolean' ? src.success : true,
      recent: typeof src.recent === 'boolean' ? src.recent : true,
      schedule: typeof src.schedule === 'boolean' ? src.schedule : true,
    }
  } catch {
    return { ...DEFAULT_LIST_COLUMNS }
  }
}

function writeListColumns(columns: TcListColumns): void {
  try {
    window.localStorage.setItem(LIST_COLUMNS_STORAGE_KEY, JSON.stringify(columns))
  } catch {
    // 本地存储不可用时仅本会话生效
  }
}

function observedSpeedSeries(
  live: { taskId: string | null; runId?: string; status: 'running' | 'paused' | 'idle' },
  samples: { taskId: string; runId: string; samples: LiveSpeedSample[] } | null,
  now: number,
): TaskCenterSpeedSeries | null {
  if (live.status !== 'running' || !live.taskId || !live.runId) return null
  if (!samples || samples.taskId !== live.taskId || samples.runId !== live.runId) return null
  const current = currentSpeedFromSamples(samples.samples, live, now)
  if (current === null) return null
  const ordered = samples.samples
    .filter(sample => sample.taskId === live.taskId && sample.runId === live.runId)
    .slice()
    .sort((a, b) => a.at - b.at)
  const points: number[] = []
  for (let i = 1; i < ordered.length; i += 1) {
    const before = ordered[i - 1]!
    const after = ordered[i]!
    const seconds = (after.at - before.at) / 1000
    const rows = after.rows - before.rows
    if (!(seconds > 0) || seconds > 30 || rows < 0) continue
    const perMinute = (rows / seconds) * 60
    if (Number.isFinite(perMinute)) points.push(perMinute)
  }
  return { current, points: points.length ? points : [current] }
}

/* ---------- 纯函数：格式化与解析 ---------- */

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function formatClock(ts: number): string {
  const ms = ts > 0 && ts < 1e11 ? ts * 1000 : ts
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return '--:--:--'
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

function formatRunTime(value?: string | null): string {
  if (!value) return '—'
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return value
  const now = new Date()
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return `今天 ${hm}`
  }
  const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  if (d.getFullYear() === yest.getFullYear() && d.getMonth() === yest.getMonth() && d.getDate() === yest.getDate()) {
    return `昨天 ${hm}`
  }
  if (d.getFullYear() === now.getFullYear()) return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function formatShortDate(value?: string | null): string {
  if (!value) return '—'
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return value
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function formatRunStamp(value?: string | null): string {
  if (!value) return '异常'
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return '异常'
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function formatEta(nextMs: number): string {
  const diff = nextMs - Date.now()
  if (!Number.isFinite(diff)) return '待调度'
  if (diff <= 0) return '即将'
  const m = Math.round(diff / 60000)
  if (m < 60) return `${Math.max(1, m)}m 后`
  const h = Math.floor(m / 60)
  const r = m % 60
  if (h < 24) return r > 0 ? `${h}h${r}m 后` : `${h}h 后`
  return `${Math.round(h / 24)}d 后`
}

function formatInterval(min: number): string {
  if (min <= 0) return ''
  if (min === 60) return '每小时'
  if (min === 1440) return '每天'
  if (min % 60 === 0) return `每 ${min / 60} 小时`
  if (min < 60) return `每 ${min} 分钟`
  const h = Math.floor(min / 60)
  const m = min % 60
  return m === 0 ? `每 ${h} 小时` : `每 ${h} 小时 ${m} 分`
}

function readViewMode(): TcViewMode {
  if (typeof window === 'undefined') return 'list'
  try {
    const stored = window.localStorage.getItem(TASK_VIEW_STORAGE_KEY)
    return stored === 'grid' || stored === 'list' ? stored : 'list'
  } catch {
    return 'list'
  }
}

function parseSchedules(raw: unknown): TcSchedule[] {
  if (!raw || typeof raw !== 'object') return []
  const list = (raw as { schedules?: unknown }).schedules
  if (!Array.isArray(list)) return []
  const out: TcSchedule[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    if (typeof o.taskId !== 'string') continue
    out.push({
      id: typeof o.id === 'string' ? o.id : '',
      taskId: o.taskId,
      cronExpr: typeof o.cronExpr === 'string' ? o.cronExpr : '',
      intervalMin: typeof o.intervalMin === 'number' ? o.intervalMin : 0,
      nextRunAtMs: typeof o.nextRunAtMs === 'number' ? o.nextRunAtMs : 0,
      lastRunAt: typeof o.lastRunAt === 'string' ? o.lastRunAt : '',
      enabled: Boolean(o.enabled),
    })
  }
  return out
}

function parseRunHistory(raw: unknown): TcRunLite[] {
  const runs = (raw as { runs?: unknown } | null)?.runs
  if (!Array.isArray(runs)) return []
  const out: TcRunLite[] = []
  for (const item of runs) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    if (typeof o.id !== 'string') continue
    out.push({
      id: o.id,
      status: typeof o.status === 'string' ? o.status : '',
      itemCount: typeof o.itemCount === 'number' ? o.itemCount : typeof o.item_count === 'number' ? o.item_count : 0,
      startedAt: typeof o.startedAt === 'string' ? o.startedAt : typeof o.started_at === 'string' ? o.started_at : '',
      warning: typeof o.warningText === 'string' ? o.warningText : typeof o.warning_text === 'string' ? o.warning_text : '',
    })
  }
  return out
}

function parseRunLogs(raw: unknown): TcLogLine[] {
  const logs = (raw as { logs?: unknown } | null)?.logs
  if (!Array.isArray(logs)) return []
  const out: TcLogLine[] = []
  for (const item of logs) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    out.push({
      ts: typeof o.ts === 'number' ? o.ts : 0,
      level: typeof o.level === 'string' ? o.level : 'info',
      message: typeof o.message === 'string' ? o.message : '',
    })
  }
  return out
}

function flowHistoryKey(task: FlowTaskRecord): string {
  return `${task.lastRunAt ?? ''}|${task.totalRuns ?? 0}|${task.lastRunStatus ?? ''}`
}

function legacyCardState(status: TaskMonitorStatus): 'running' | 'paused' | 'failed' | 'done' | 'waiting' {
  if (status.filter === 'running') return 'running'
  if (status.key === 'paused') return 'paused'
  if (status.filter === 'failed') return 'failed'
  if (status.key === 'completed') return 'done'
  return 'waiting'
}


function collectFieldNames(doc: FlowTaskRecord['doc']): string[] {
  const out: string[] = []
  const walk = (node: ActionNode): void => {
    if (node.type === 'extract_data') {
      node.fields.forEach(f => {
        if (f.name) out.push(f.name)
      })
    }
    if (node.type === 'navigate' || node.type === 'loop') node.children.forEach(walk)
    if (node.type === 'condition') node.branches.forEach(b => b.children.forEach(walk))
  }
  walk(doc.root)
  return out
}

function readTaskTrash(): TaskTrashEntry[] {
  if (typeof window === 'undefined') return []
  try {
    return loadTaskTrash(window.localStorage)
  } catch {
    return []
  }
}

function writeTaskTrash(entries: TaskTrashEntry[]): void {
  const raw = JSON.stringify(entries)
  window.localStorage.setItem(TASK_TRASH_KEY, raw)
  if (window.localStorage.getItem(TASK_TRASH_KEY) !== raw) throw Error('回收站未能写入本地存储。')
  window.dispatchEvent(new window.CustomEvent(TASK_TRASH_CHANGED_EVENT, { detail: { entries } }))
}

/* ---------- 图标（与原型同一套 24 网格线性描边） ---------- */

type TcIconName = 'search' | 'grid' | 'list' | 'monitor' | 'arrow-up-right' | 'plus' | 'more' | 'close'

function TcIcon({ name, size, stroke = 1.5 }: { name: TcIconName; size: number; stroke?: number }) {
  let body: ReactNode
  if (name === 'search') {
    body = <><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></>
  } else if (name === 'grid') {
    body = <><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" /></>
  } else if (name === 'list') {
    body = <><path d="M8 6h13" /><path d="M8 12h13" /><path d="M8 18h13" /><path d="M3 6h.01" /><path d="M3 12h.01" /><path d="M3 18h.01" /></>
  } else if (name === 'monitor') {
    body = <path d="M3 12h4l3-8 4 16 3-8h4" />
  } else if (name === 'arrow-up-right') {
    body = <><path d="M7 17 17 7" /><path d="M7 7h10v10" /></>
  } else if (name === 'plus') {
    body = <><path d="M12 5v14" /><path d="M5 12h14" /></>
  } else if (name === 'more') {
    body = <><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></>
  } else {
    body = <><path d="M18 6 6 18" /><path d="m6 6 12 12" /></>
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" stroke="currentColor" strokeWidth={stroke} fill="none" aria-hidden="true">
      {body}
    </svg>
  )
}

/* ---------- 代码任务（只读登记）：卡片 / 列表行共用一套弹层 ---------- */

function useCodeTaskPanels(
  codeTask: CodeTaskListRow,
  invokeHost: TaskLibraryViewProps['invokeHost']
) {
  const [runInfoOpen, setRunInfoOpen] = useState(false)
  const [flowOpen, setFlowOpen] = useState(false)
  const [revisionOpen, setRevisionOpen] = useState(false)
  const nameRef = useRef<HTMLButtonElement | null>(null)
  const flowRef = useRef<HTMLButtonElement | null>(null)
  const revisionRef = useRef<HTMLButtonElement | null>(null)
  const versionText = `版本 ${codeTask.versionLabel || '未标注'}`
  const candidateText = `候选 ${codeTask.candidateCount}`
  const dialogs = invokeHost ? (
    <>
      {runInfoOpen && (
        <CodeTaskRunInfoDialog
          codeTaskId={codeTask.codeTaskId}
          displayName={codeTask.displayName}
          versionLabel={codeTask.versionLabel}
          invokeHost={invokeHost}
          returnFocusTarget={nameRef.current}
          onClose={() => setRunInfoOpen(false)}
        />
      )}
      {flowOpen && (
        <CodeTaskFlowDialog
          codeTaskId={codeTask.codeTaskId}
          displayName={codeTask.displayName}
          versionLabel={codeTask.versionLabel}
          invokeHost={invokeHost}
          returnFocusTarget={flowRef.current}
          onClose={() => setFlowOpen(false)}
        />
      )}
      {revisionOpen && (
        <CodeTaskRevisionReviewDialog
          key={codeTask.codeTaskId}
          codeTaskId={codeTask.codeTaskId}
          displayName={codeTask.displayName}
          versionLabel={codeTask.versionLabel}
          candidateCount={codeTask.candidateCount}
          invokeHost={invokeHost}
          returnFocusTarget={revisionRef.current}
          onClose={() => setRevisionOpen(false)}
        />
      )}
    </>
  ) : null
  return { runInfoOpen, flowOpen, revisionOpen, setRunInfoOpen, setFlowOpen, setRevisionOpen, nameRef, flowRef, revisionRef, versionText, candidateText, dialogs }
}

function TcCodeCard({ codeTask, invokeHost }: { codeTask: CodeTaskListRow; invokeHost: TaskLibraryViewProps['invokeHost'] }) {
  const p = useCodeTaskPanels(codeTask, invokeHost)
  return (
    <article className="tc-card tc-mon-card tc-card-code" data-row-kind="code">
      <header className="tc-mon-head">
        <div className="tc-mon-identity">
          <TaskMonitorSiteIcon />
          <div className="tc-mon-title-wrap">
            <div className="tc-mon-title-row">
              {invokeHost ? (
                <TaskMonitorTitle
                  as="button"
                  text={codeTask.displayName}
                  className="tc-card-title tc-mon-title tc-code-name"
                  buttonRef={p.nameRef}
                  triggerTitle={`${codeTask.displayName}（查看运行条件）`}
                  onClick={() => p.setRunInfoOpen(true)}
                />
              ) : (
                <TaskMonitorTitle text={codeTask.displayName} />
              )}
            </div>
            <div className="tc-mon-sub">
              <span className="tc-mon-domain">暂无可用域名</span>
              <span className="tc-mon-type-tag">未分类</span>
            </div>
            <div className="tc-mon-code-meta">已登记代码任务 · {p.versionText} · {p.candidateText}</div>
          </div>
        </div>
        <div className="tc-mon-head-right">
          <span className="tc-mon-status" data-tone="idle">未就绪</span>
        </div>
      </header>
      <div className="tc-mon-metrics">
        <div className="tc-mon-metric">
          <span className="tc-mon-metric-label">
            <Database className="tc-mon-icon-captured" size={14} strokeWidth={1.6} aria-hidden="true" />
            已采集
          </span>
          <span className="tc-mon-metric-value is-missing">—</span>
        </div>
        <div className="tc-mon-metric">
          <span className="tc-mon-metric-label">
            <Gauge className="tc-mon-icon-speed" size={14} strokeWidth={1.6} aria-hidden="true" />
            当前速度
          </span>
          <span className="tc-mon-metric-value is-missing">—</span>
        </div>
      </div>
      <TaskMonitorHistoryBlock history={UNAVAILABLE_HISTORY} />
      <footer className="tc-mon-foot">
        <div className="tc-mon-actions">
          {invokeHost ? (
            <button ref={p.revisionRef} type="button" className="tc-btn-ghost" data-action="open-revision-review" title={`${p.versionText} · ${p.candidateText}（查看版本与候选差异）`} onClick={() => p.setRevisionOpen(true)}>版本候选</button>
          ) : (
            <span className="tc-btn-ghost" aria-disabled="true">版本候选</span>
          )}
        </div>
        <div className="tc-mon-actions">
          {invokeHost ? (
            <button ref={p.flowRef} type="button" className="tc-btn-ghost" data-action="open-code-flow" title={`${codeTask.displayName}（静态代码流程，未运行）`} onClick={() => p.setFlowOpen(true)}>代码流程</button>
          ) : null}
        </div>
      </footer>
      {p.dialogs}
    </article>
  )
}

/* ================= 任务中心主视图 ================= */

export function TaskLibraryView({
  library,
  onEditRules,
  onOpenSixTabSettings,
  onChangeLibrary,
  onOpenTask,
  invokeHost,
  liveRun,
  onStopActiveRun,
  onOpenOrdinary,
  onOpenResult,
  onOpenDataCenter,
  focusRequest,
  onFinderError,
  onOpenMonitor,
  onSaveAsTemplate,
}: TaskLibraryViewProps) {
  const [groupFilter, setGroupFilter] = useState<string>('ALL')
  const [searchQuery, setSearchQuery] = useState('')
  const [taskFilter, setTaskFilter] = useState<TaskFilter>('all')
  const [viewMode, setViewMode] = useState<TcViewMode>(() => readViewMode())
  const [listColumns, setListColumns] = useState<TcListColumns>(() => readListColumns())
  const [taskPage, setTaskPage] = useState(1)
  const [taskJumpInput, setTaskJumpInput] = useState('')
  const [pendingDelete, setPendingDelete] = useState<{ ids: string[]; label: string } | null>(null)
  const [knowledgeTaskId, setKnowledgeTaskId] = useState<string | null>(null)
  const knowledgeOpenActiveTaskRef = useRef<string | null>(null)
  const knowledgeTask = knowledgeTaskId ? library.tasks.find(task => task.id === knowledgeTaskId) ?? null : null
  const [savingTemplate, setSavingTemplate] = useState<FlowTaskRecord | null>(null)
  const [templateName, setTemplateName] = useState('')
  const [templateCategory, setTemplateCategory] = useState('自定义模板')
  const [templateTags, setTemplateTags] = useState('')
  const [templateDesc, setTemplateDesc] = useState('')
  const [templateSaving, setTemplateSaving] = useState(false)
  const [templateError, setTemplateError] = useState('')
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameText, setRenameText] = useState('')
  const [moving, setMoving] = useState<string[] | null>(null)
  const [batchMode, setBatchMode] = useState(false)
  const [batchSelectedIds, setBatchSelectedIds] = useState<string[]>([])
  const [labelBusy, setLabelBusy] = useState(false)
  const [labelError, setLabelError] = useState('')
  const latestLibrary = useRef(library)
  const labelLock = useRef(false)
  latestLibrary.current = library
  const [trash, setTrash] = useState<TaskTrashEntry[]>(() => readTaskTrash())
  const [deleting, setDeleting] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [undoNotice, setUndoNotice] = useState<{ batchId: string; count: number } | null>(null)
  const [recycleError, setRecycleError] = useState('')
  const [portable, setPortable] = useState<{ task?: FlowTaskRecord } | null>(null)
  const [codeImportOpen, setCodeImportOpen] = useState(false)
  const [codeTasks, setCodeTasks] = useState<CodeTaskListRow[]>([])
  const [resultOwner, setResultOwner] = useState<{ id: string; name: string } | null>(null)
  const [scheduleList, setScheduleList] = useState<TcSchedule[]>([])
  const [speedSamples, setSpeedSamples] = useState<{ taskId: string; runId: string; samples: LiveSpeedSample[] } | null>(null)
  const [identityRev, setIdentityRev] = useState(0)
  const [siteEditTask, setSiteEditTask] = useState<FlowTaskRecord | null>(null)
  const [, setHistVersion] = useState(0)
  const histRef = useRef<Record<string, TcHistoryEntry>>({})
  const ownedCache = useRef<Record<string, Overview>>({})
  const binBusy = useRef(false)
  const deleteFocusFallback = useRef<{ removed: HTMLElement[]; nearbyOwnerId: string | null } | null>(null)
  const focusDone = useRef<number | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)

  // 日志抽屉
  const [logTask, setLogTask] = useState<FlowTaskRecord | null>(null)
  const [logState, setLogState] = useState<TcLogState>({ loading: false, lines: [], error: '', hasRun: false })
  const [logCopied, setLogCopied] = useState(false)
  const logSeq = useRef(0)
  const siteIdentities = useMemo<SiteIdentityMap>(() => {
    if (typeof window === 'undefined') return {}
    try {
      return loadSiteIdentityMap(window.localStorage)
    } catch {
      return {}
    }
  }, [identityRev])

  async function refreshCodeTasksFromHost(): Promise<boolean> {
    if (!invokeHost) return false
    try {
      const raw = await invokeHost('code_task_import_v1', codeTaskListArgs())
      const next = parseCodeTaskList(raw)
      if (!next) return false
      setCodeTasks(next)
      return true
    } catch {
      return false
    }
  }

  useEffect(() => {
    if (!invokeHost) {
      setCodeTasks([])
      return
    }
    let alive = true
    void invokeHost('code_task_import_v1', codeTaskListArgs())
      .then(raw => {
        if (!alive) return
        const next = parseCodeTaskList(raw)
        if (next) setCodeTasks(next)
      })
      .catch(() => undefined)
    return () => { alive = false }
  }, [invokeHost])

  useEffect(() => {
    if (!invokeHost) {
      setScheduleList([])
      return
    }
    let alive = true
    void invokeHost('flow_v2_scheduler', { action: 'list' })
      .then(raw => {
        if (alive) setScheduleList(parseSchedules(raw))
      })
      .catch(() => undefined)
    return () => { alive = false }
  }, [invokeHost, library.tasks])

  useEffect(() => {
    if (pendingDelete) return
    const receipt = deleteFocusFallback.current
    if (!receipt) return
    let frame = 0
    let attempts = 0
    const finish = (): void => {
      if (deleteFocusFallback.current !== receipt) return
      if (receipt.removed.some(element => element.isConnected) && attempts < 120) {
        attempts += 1
        frame = window.requestAnimationFrame(finish)
        return
      }
      deleteFocusFallback.current = null
      const root = rootRef.current
      if (!root) return
      const usable = (element: HTMLElement | null | undefined): element is HTMLElement => Boolean(
        element
        && element.isConnected
        && element !== document.body
        && !element.matches(':disabled')
        && element.getClientRects().length > 0,
      )
      const active = document.activeElement
      if (active instanceof HTMLElement && root.contains(active) && usable(active)) return
      const rows = Array.from(root.querySelectorAll<HTMLElement>('[data-flow-owner]'))
      const nearby = receipt.nearbyOwnerId
        ? rows.find(row => row.dataset.flowOwner === receipt.nearbyOwnerId)
        : undefined
      const target = usable(nearby) ? nearby : rows.find(row => usable(row))
      if (target) {
        target.focus({ preventScroll: true })
        return
      }
      const search = root.querySelector<HTMLInputElement>('input[aria-label="搜索任务名称或网址"]')
      if (usable(search)) search.focus({ preventScroll: true })
    }
    finish()
    return () => {
      if (frame) window.cancelAnimationFrame(frame)
    }
  }, [pendingDelete, library])

  useEffect(() => {
    if (!knowledgeTaskId) return
    const stillExists = library.tasks.some(task => task.id === knowledgeTaskId)
    if (!stillExists || (library.activeTaskId ?? null) !== knowledgeOpenActiveTaskRef.current) {
      setKnowledgeTaskId(null)
    }
  }, [knowledgeTaskId, library.tasks, library.activeTaskId])

  useEffect(() => {
    if (!logTask) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        logSeq.current += 1
        setLogTask(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [logTask])

  useEffect(() => {
    const onRestored = (event: Event): void => {
      const entries = (event as CustomEvent<{ entries?: TaskTrashEntry[] }>).detail?.entries
      if (!entries?.length) return
      const ids = new Set(entries.map(entry => entry.task.id))
      setTrash(prev => prev.filter(entry => !ids.has(entry.task.id)))
      setUndoNotice(prev => (prev && entries.some(entry => entry.batchId === prev.batchId) ? null : prev))
    }
    const onChanged = (): void => {
      const legacy = readTaskTrash()
      setTrash(prev => [...prev.filter(entry => !entry.batchId.startsWith('dbtrash_')), ...legacy])
    }
    window.addEventListener(TASK_TRASH_RESTORED_EVENT, onRestored)
    window.addEventListener(TASK_TRASH_CHANGED_EVENT, onChanged)
    return () => {
      window.removeEventListener(TASK_TRASH_RESTORED_EVENT, onRestored)
      window.removeEventListener(TASK_TRASH_CHANGED_EVENT, onChanged)
    }
  }, [])

  useEffect(() => {
    if (!undoNotice) return
    const timer = window.setTimeout(() => setUndoNotice(null), 9000)
    return () => window.clearTimeout(timer)
  }, [undoNotice])

  const live: TaskLiveRunInfo =
    (liveRun?.runId && liveRun.taskId && library.tasks.some(t => t.id === liveRun.taskId && !isOrdinaryRule(t.doc)) ? liveRun : undefined) ??
    { taskId: null, status: 'idle', rows: 0, elapsedSec: 0 }
  const liveRef = useRef(live)
  liveRef.current = live

  // 当前速度只用同一 task + 同一 run 的相邻时间窗采样；首帧、暂停、换 run 或样本过期一律没有值。
  useEffect(() => {
    const cur = liveRef.current
    const runId = cur.runId
    const taskId = cur.taskId
    if (!runId || !taskId || cur.status !== 'running') {
      setSpeedSamples(null)
      return
    }
    const take = (): void => {
      const c = liveRef.current
      if (!c.taskId || c.taskId !== taskId || !c.runId || c.runId !== runId || c.status !== 'running' || !Number.isSafeInteger(c.rows) || c.rows < 0) return
      const at = Date.now()
      setSpeedSamples(prev => {
        const base = prev && prev.taskId === taskId && prev.runId === runId ? prev.samples : []
        return { taskId, runId, samples: [...base, { taskId, runId, at, rows: c.rows }].slice(-SPEED_SAMPLE_LIMIT) }
      })
    }
    take()
    const timer = window.setInterval(take, 1800)
    return () => window.clearInterval(timer)
  }, [live.runId, live.taskId, live.status])

  const filteredTasks = useMemo(
    () => filterTasksInLibrary(library, { group: groupFilter, query: searchQuery }),
    [library, groupFilter, searchQuery]
  )
  const baseRows = useMemo(
    () => buildTaskCenterRows(filteredTasks, codeTasks, groupFilter, searchQuery),
    [filteredTasks, codeTasks, groupFilter, searchQuery]
  )
  const scheduleByTask = useMemo(() => {
    const map: Record<string, TcSchedule> = {}
    for (const s of scheduleList) {
      if (!map[s.taskId]) map[s.taskId] = s
    }
    return map
  }, [scheduleList])

  function historyOf(task: FlowTaskRecord): TaskMonitorHistoryData {
    if (isOrdinaryRule(task.doc)) return ordinaryHistory(ownedCache.current[task.id])
    const entry = histRef.current[task.id]
    return entry && entry.key === flowHistoryKey(task) ? entry.history : UNAVAILABLE_HISTORY
  }

  function taskStatusOf(task: FlowTaskRecord): TaskMonitorStatus {
    if (isOrdinaryRule(task.doc)) return deriveOrdinaryStatus(ownedCache.current[task.id])
    return deriveFlowStatus(task, live, task.id, historyOf(task))
  }

  function editRulesGuard(task: FlowTaskRecord): { disabled: boolean; title: string } {
    if (isOrdinaryRule(task.doc)) {
      const own = ownedCache.current[task.id]
      if (!own) return { disabled: true, title: '暂未确认此任务运行状态，确认前不能编辑规则' }
      if (own.active || own.paused) return { disabled: true, title: '请在当前运行结束后编辑规则' }
      return { disabled: false, title: '重新打开此任务已保存的规则，不启动采集' }
    }
    if (live.status === 'running' || live.status === 'paused') {
      return { disabled: true, title: '请在当前运行结束后编辑规则' }
    }
    return { disabled: false, title: '重新打开此任务已保存的规则，不启动采集' }
  }

  // 状态筛选（全部 / 运行中 / 异常）
  const tabRows = taskFilter === 'all'
    ? baseRows
    : baseRows.filter(row => row.kind === 'flow' && taskStatusOf(row.task).filter === taskFilter)

  const taskTotalPages = Math.max(1, Math.ceil(tabRows.length / TASK_PAGE_SIZE))
  const safeTaskPage = Math.max(1, Math.min(taskTotalPages, taskPage))
  const pagedRows = useMemo(
    () => tabRows.slice((safeTaskPage - 1) * TASK_PAGE_SIZE, safeTaskPage * TASK_PAGE_SIZE),
    [tabRows, safeTaskPage]
  )
  const pageNumbers = pageWindow(safeTaskPage, taskTotalPages)
  const batchSelected = useMemo(() => new Set(batchSelectedIds), [batchSelectedIds])
  // Only eligible flow rows currently on screen can be acted on; exact IDs keep same-name tasks distinct.
  const selectedBatchIds = useMemo(
    () => Array.from(new Set(pagedRows.flatMap(row => (row.kind === 'flow' && batchSelected.has(row.task.id) ? [row.task.id] : [])))),
    [pagedRows, batchSelected]
  )
  useEffect(() => {
    setBatchSelectedIds([])
  }, [groupFilter, searchQuery, taskFilter, safeTaskPage, viewMode])
  useEffect(() => {
    if (!batchMode) return
    const visible = new Set(pagedRows.flatMap(row => (row.kind === 'flow' ? [row.task.id] : [])))
    setBatchSelectedIds(prev => {
      const next = prev.filter(id => visible.has(id))
      return next.length === prev.length ? prev : next
    })
  }, [batchMode, pagedRows])

  // 普通任务概览：只信任已校验的回执；请求覆盖全库普通任务，按当前 owner 集合保留已验证快照；
  // 同 owner 请求失败、离线或切换所有者时立即清空，避免继续显示陈旧完成/活动状态或假称未运行。
  const ordinaryIds = useMemo(
    () => library.tasks.filter(task => isOrdinaryRule(task.doc)).map(task => task.id),
    [library.tasks]
  )
  const overviewProbeRef = useRef<{ key: string; status: 'ok' | 'error' } | null>(null)
  const overviewHost = useMemo(() => {
    if (!invokeHost) return undefined
    return async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
      const spec = args?.spec as { owners?: unknown } | undefined
      const owners = cmd === 'ordinary_task_action' && args?.op === 'task-overview' && Array.isArray(spec?.owners)
        ? spec!.owners as string[]
        : null
      try {
        const reply = await invokeHost(cmd, args)
        if (owners) overviewProbeRef.current = { key: JSON.stringify(owners), status: 'ok' }
        return reply
      } catch (err) {
        if (owners) overviewProbeRef.current = { key: JSON.stringify(owners), status: 'error' }
        throw err
      }
    }
  }, [invokeHost])
  const ordinaryKey = JSON.stringify(ordinaryIds)
  const ownedFresh = useOrdinaryOverview(ordinaryIds, overviewHost)
  const freshKeys = Object.keys(ownedFresh)
  if (freshKeys.length > 0) {
    ownedCache.current = { ...ownedFresh }
  } else if (!invokeHost) {
    ownedCache.current = {}
  } else if (overviewProbeRef.current && overviewProbeRef.current.key === ordinaryKey && overviewProbeRef.current.status === 'error') {
    ownedCache.current = {}
  } else {
    const keep = new Set(ordinaryIds)
    const nextCache: Record<string, Overview> = {}
    for (const [id, own] of Object.entries(ownedCache.current)) {
      if (keep.has(id)) nextCache[id] = own
    }
    ownedCache.current = nextCache
  }

  // Only changes to visible task identities or run metadata should restart an in-flight request.
  const historyPage = JSON.stringify(pagedRows.flatMap(row => {
    if (row.kind !== 'flow' || isOrdinaryRule(row.task.doc)) return []
    const task = row.task
    return [{ id: task.id, key: flowHistoryKey(task) }]
  }))
  useEffect(() => {
    if (!invokeHost) return
    const page: Array<{ id: string; key: string }> = JSON.parse(historyPage)
    const todo = page.filter(({ id, key }) => histRef.current[id]?.key !== key)
    if (!todo.length) return
    let alive = true
    void (async () => {
      const reply = await invokeHost('flow_v2_task_recent_runs', { taskIds: todo.map(t => t.id) })
        .catch(() => null)
      if (!alive) return
      const byTask = reply && typeof reply === 'object' ? (reply as { byTask?: unknown }).byTask : undefined
      if (byTask && typeof byTask === 'object' && !Array.isArray(byTask)) {
        for (const { id, key } of todo) {
          histRef.current[id] = { key, history: normalizeFlowBatchReply(reply, id) }
        }
      } else {
        // Older desktop hosts only support one task at a time.
        await Promise.all(todo.map(async ({ id, key }) => {
          const raw = await invokeHost('flow_v2_m1_store', { op: 'query_run_history', payload: { taskId: id, page: 1, pageSize: 10 } }).catch(() => null)
          if (!alive) return
          histRef.current[id] = { key, history: normalizeFlowHistory(raw, 'newest-first') }
        }))
      }
      if (alive) setHistVersion(v => v + 1)
    })()
    return () => { alive = false }
  }, [historyPage, invokeHost])

  // 统计（全库口径，不受分组/搜索影响，对应原型分段计数）
  const totalCount = library.tasks.length + codeTasks.length
  let runningCount = 0
  let failedCount = 0
  const overviewBuckets: Record<'running' | 'completed' | 'paused' | 'failed' | 'pending', number> = {
    running: 0,
    completed: 0,
    paused: 0,
    failed: 0,
    pending: codeTasks.length,
  }
  for (const task of library.tasks) {
    const status = taskStatusOf(task)
    if (status.key === 'paused') {
      overviewBuckets.paused++
    } else if (status.filter === 'running') {
      runningCount++
      overviewBuckets.running++
    } else if (status.filter === 'failed') {
      failedCount++
      overviewBuckets.failed++
    } else if (status.key === 'completed') {
      overviewBuckets.completed++
    } else {
      overviewBuckets.pending++
    }
  }
  const overviewGroups: TaskCenterStatusGroup[] = [
    { key: 'running', label: '运行中', count: overviewBuckets.running },
    { key: 'completed', label: '已完成', count: overviewBuckets.completed },
    { key: 'paused', label: '已暂停', count: overviewBuckets.paused },
    { key: 'failed', label: '异常', count: overviewBuckets.failed },
    { key: 'pending', label: '其他/未知', count: overviewBuckets.pending },
  ]
  const overviewSpeed = observedSpeedSeries(live, speedSamples, Date.now())
  const tableColumns: ReadonlyArray<{ key: TcTableColumn; label: string; className: string; title?: string }> = [
    { key: 'task', label: '任务名称', className: 'tc-list-col-task', title: '任务名称 · 站点与分组见任务单元格提示' },
    { key: 'status', label: '状态', className: 'tc-list-col-status' },
    ...(listColumns.captured ? [{ key: 'captured' as const, label: '已采集', className: 'tc-list-col-captured' }] : []),
    ...(listColumns.speed ? [{ key: 'speed' as const, label: '速度', className: 'tc-list-col-speed' }] : []),
    ...(listColumns.success ? [{ key: 'success' as const, label: '成功率', className: 'tc-list-col-success', title: '请求级成功率；当前无请求级样本，不以任务运行成功率替代' }] : []),
    ...(listColumns.recent ? [{ key: 'recent' as const, label: '最近运行', className: 'tc-list-col-recent', title: '近 10 次运行历史与最近一次运行' }] : []),
    ...(listColumns.schedule ? [{ key: 'schedule' as const, label: '下次调度', className: 'tc-list-col-schedule' }] : []),
    { key: 'ops', label: '操作', className: 'tc-list-col-ops' },
  ]
  const columnHeadIcon: Partial<Record<TcTableColumn, ReactNode>> = {
    task: <FileText size={16} strokeWidth={1.7} aria-hidden="true" />,
    captured: <Database size={16} strokeWidth={1.7} aria-hidden="true" />,
    speed: <Gauge size={16} strokeWidth={1.7} aria-hidden="true" />,
    recent: <RotateCcw size={15} strokeWidth={1.8} aria-hidden="true" />,
  }

  const hasFilters = groupFilter !== 'ALL' || searchQuery.trim().length > 0 || taskFilter !== 'all'

  function closeDetails(e: { currentTarget: HTMLElement }): void {
    e.currentTarget.closest('details')?.removeAttribute('open')
  }

  function closeDetailsToSummary(e: { currentTarget: HTMLElement }): void {
    const details = e.currentTarget.closest('details')
    const summary = details ? [...details.children].find(child => child.tagName === 'SUMMARY') as HTMLElement | undefined : undefined
    closeDetails(e)
    if (summary?.isConnected) summary.focus()
  }

  function toggleListColumn(key: TcOptionalColumn, visible: boolean): void {
    setListColumns(prev => {
      const next = { ...prev, [key]: visible }
      writeListColumns(next)
      return next
    })
  }

  function resetListColumns(): void {
    const next = { ...DEFAULT_LIST_COLUMNS }
    setListColumns(next)
    writeListColumns(next)
  }

  function closeAllMenus(): void {
    rootRef.current?.querySelectorAll('details.tc-menu[open]').forEach(d => d.removeAttribute('open'))
  }

  function positionMoreMenu(e: ReactMouseEvent<HTMLElement>): void {
    const rect = e.currentTarget.getBoundingClientRect()
    const pop = e.currentTarget.parentElement?.querySelector<HTMLElement>('.tc-more-pop')
    if (!pop || rect.width <= 0 || rect.height <= 0) return
    pop.dataset.place = 'down'
    pop.style.setProperty('--tc-menu-right', `${Math.max(8, Math.round(window.innerWidth - rect.right))}px`)
    pop.style.setProperty('--tc-menu-top', `${Math.round(rect.bottom + 6)}px`)
    const afterLayout = (cb: () => void): void => {
      if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(cb)
      else window.setTimeout(cb, 0)
    }
    afterLayout(() => {
      const h = pop.offsetHeight
      if (h > 0 && rect.bottom + 6 + h > window.innerHeight - 8) {
        pop.dataset.place = 'up'
        pop.style.setProperty('--tc-menu-bottom', `${Math.round(window.innerHeight - rect.top + 6)}px`)
      }
    })
  }

  function positionColMenu(e: ReactMouseEvent<HTMLElement>): void {
    const rect = e.currentTarget.getBoundingClientRect()
    const pop = e.currentTarget.parentElement?.querySelector<HTMLElement>('.tc-col-pop')
    if (!pop || rect.width <= 0 || rect.height <= 0) return
    pop.style.setProperty('--tc-col-right', `${Math.max(8, Math.round(window.innerWidth - rect.right))}px`)
    pop.style.setProperty('--tc-col-top', `${Math.round(rect.bottom + 8)}px`)
    pop.style.setProperty('--tc-col-max', `${Math.max(180, Math.round(window.innerHeight - rect.bottom - 16))}px`)
  }

  function switchViewMode(mode: TcViewMode): void {
    if (mode !== viewMode) setBatchSelectedIds([])
    setViewMode(mode)
    try {
      window.localStorage.setItem(TASK_VIEW_STORAGE_KEY, mode)
    } catch {
      // 本地存储不可用时仅本会话生效
    }
    closeAllMenus()
  }

  function openLogDrawer(task: FlowTaskRecord): void {
    closeAllMenus()
    setLogTask(task)
    setLogCopied(false)
    const seq = ++logSeq.current
    if (!invokeHost) {
      setLogState({ loading: false, lines: [], error: '', hasRun: false })
      return
    }
    setLogState({ loading: true, lines: [], error: '', hasRun: false })
    void (async () => {
      try {
        const histRaw = await invokeHost('flow_v2_m1_store', { op: 'query_run_history', payload: { taskId: task.id, page: 1, pageSize: 1 } })
        if (logSeq.current !== seq) return
        const runs = parseRunHistory(histRaw)
        const run = runs[0]
        if (!run) {
          setLogState({ loading: false, lines: [], error: '', hasRun: false })
          return
        }
        const logsRaw = await invokeHost('flow_v2_m1_store', { op: 'query_run_logs', payload: { runId: run.id, limit: 500 } })
        if (logSeq.current !== seq) return
        setLogState({ loading: false, lines: parseRunLogs(logsRaw).reverse(), error: '', hasRun: true })
      } catch (err) {
        if (logSeq.current !== seq) return
        setLogState({ loading: false, lines: [], error: err instanceof Error ? err.message : String(err), hasRun: false })
      }
    })()
  }

  function closeLogDrawer(): void {
    logSeq.current += 1
    setLogTask(null)
  }

  async function copyLogs(): Promise<void> {
    const text = logState.lines.map(l => `${formatClock(l.ts)} ${l.level.toUpperCase()} ${l.message}`).join('\n')
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      setLogCopied(true)
      window.setTimeout(() => setLogCopied(false), 1800)
    } catch {
      setLogCopied(false)
    }
  }

  // 焦点定位（从「资料速查」等外部入口跳回某条任务）
  useEffect(() => {
    if (!focusRequest || focusDone.current === focusRequest.seq) return
    if (groupFilter !== 'ALL' || searchQuery || taskFilter !== 'all') {
      setBatchSelectedIds([])
      setGroupFilter('ALL')
      setSearchQuery('')
      setTaskFilter('all')
      return
    }
    const i = baseRows.findIndex(r => r.kind === 'flow' && r.task.id === focusRequest.id)
    if (i < 0) {
      focusDone.current = focusRequest.seq
      onFinderError?.('任务中心尚未同步这条记录，请刷新后重新搜索。')
      return
    }
    const p = Math.floor(i / TASK_PAGE_SIZE) + 1
    if (safeTaskPage !== p) {
      setBatchSelectedIds([])
      setTaskPage(p)
      return
    }
    const row = Array.from(rootRef.current?.querySelectorAll<HTMLElement>('[data-flow-owner]') ?? []).find(r => r.dataset.flowOwner === focusRequest.id)
    if (row) {
      focusDone.current = focusRequest.seq
      row.focus({ preventScroll: true })
      row.scrollIntoView({ block: 'nearest' })
    }
  }, [focusRequest?.seq, focusRequest?.id, groupFilter, searchQuery, taskFilter, baseRows, safeTaskPage, onFinderError])

  function jumpToPage(): void {
    const n = Number(taskJumpInput.trim())
    if (Number.isFinite(n) && n >= 1 && n <= taskTotalPages) {
      setBatchSelectedIds([])
      setTaskPage(Math.trunc(n))
    }
  }

  function pageTo(next: number | ((p: number) => number)): void {
    setBatchSelectedIds([])
    setTaskPage(next)
  }

  /* ---------- 标签编辑 / 删除 / 恢复 ---------- */

  function enterBatchMode(): void {
    closeAllMenus()
    setLabelError('')
    setRecycleError('')
    setRenamingId(null)
    setBatchSelectedIds([])
    setBatchMode(true)
  }

  function exitBatchMode(): void {
    if (labelBusy || deleting || restoring) return
    closeAllMenus()
    setLabelError('')
    setRecycleError('')
    setBatchSelectedIds([])
    setBatchMode(false)
  }

  function toggleBatchTask(id: string, checked: boolean): void {
    if (!batchMode) return
    setBatchSelectedIds(prev => {
      if (checked) return prev.includes(id) ? prev : [...prev, id]
      return prev.filter(x => x !== id)
    })
  }

  function openBatchMove(): void {
    if (labelLock.current || labelBusy || deleting || restoring || !selectedBatchIds.length) return
    closeAllMenus()
    setLabelError('')
    setMoving([...selectedBatchIds])
  }

  function openBatchDelete(): void {
    if (binBusy.current || deleting || labelBusy || restoring || !selectedBatchIds.length) return
    closeAllMenus()
    setRecycleError('')
    const names = selectedBatchIds.map(id => latestLibrary.current.tasks.find(t => t.id === id)?.name).filter((name): name is string => Boolean(name))
    if (!names.length) return
    const label = names.length === 1 ? names[0]! : `${names[0]!} 等 ${names.length} 个任务`
    setPendingDelete({ ids: [...selectedBatchIds], label })
  }

  function requestDelete(task: FlowTaskRecord): void {
    setRecycleError('')
    setPendingDelete({ ids: [task.id], label: task.name })
  }

  function captureDeleteFocusFallback(ids: string[]): { removed: HTMLElement[]; nearbyOwnerId: string | null } {
    const removedIds = new Set(ids)
    const root = rootRef.current
    const rows = root ? Array.from(root.querySelectorAll<HTMLElement>('[data-flow-owner]')) : []
    const removed = rows.filter(element => removedIds.has(element.dataset.flowOwner ?? ''))
    const first = removed[0]
    let nearbyOwnerId: string | null = null
    if (first?.parentElement) {
      const siblings = Array.from(first.parentElement.children).filter(
        (element): element is HTMLElement => element instanceof HTMLElement && element.hasAttribute('data-flow-owner'),
      )
      const index = siblings.indexOf(first)
      const candidates = [...siblings.slice(index + 1), ...siblings.slice(0, index).reverse()]
      nearbyOwnerId = candidates.find(element => !removedIds.has(element.dataset.flowOwner ?? ''))?.dataset.flowOwner ?? null
    }
    if (!nearbyOwnerId) {
      nearbyOwnerId = rows.find(element => !removedIds.has(element.dataset.flowOwner ?? ''))?.dataset.flowOwner ?? null
    }
    return { removed, nearbyOwnerId }
  }

  async function confirmDelete(): Promise<void> {
    if (!pendingDelete || binBusy.current) return
    setRecycleError('')
    binBusy.current = true
    setDeleting(true)
    try {
      const ids = pendingDelete.ids
      if (ids.length > 200 || !ids.length) throw Error('每批支持 1–200 个任务。')
      if (live.status !== 'idle' && live.taskId && ids.includes(live.taskId)) throw Error('请先停止正在运行的任务。')
      let entries = makeTaskTrashEntries(latestLibrary.current, ids, 'del_' + crypto.randomUUID())
      if (entries.length !== ids.length) throw Error('部分任务已不存在。')
      if (invokeHost) {
        const receipt = await sendRecycle(invokeHost, 'archive', entries.map(x => ({ id: x.task.id, name: x.task.name, group: x.task.group, index: x.originalIndex })))
        entries = makeTaskTrashEntries(latestLibrary.current, ids, receipt.batchId, receipt.deletedAtMs)
      } else {
        if (trash.length + entries.length > TASK_TRASH_LIMIT) throw Error('本地回收站已满；没有移除旧记录。')
        writeTaskTrash([...entries, ...trash])
      }
      deleteFocusFallback.current = captureDeleteFocusFallback(ids)
      setTrash(t => [...entries, ...t.filter(e => !ids.includes(e.task.id))])
      setUndoNotice({ batchId: entries[0]!.batchId, count: entries.length })
      let next = latestLibrary.current
      for (const id of ids) next = deleteTaskInLibrary(next, id)
      setBatchSelectedIds(prev => prev.filter(id => !ids.includes(id)))
      setPendingDelete(null)
      setTaskPage(1)
      onChangeLibrary(next, '已移动 ' + ids.length + ' 个任务到回收站')
    } catch (e) {
      setRecycleError(e instanceof Error ? e.message : String(e))
    } finally {
      binBusy.current = false
      setDeleting(false)
    }
  }

  async function restoreTrashEntries(entries: TaskTrashEntry[]): Promise<void> {
    if (binBusy.current || !entries.length) return
    setRecycleError('')
    binBusy.current = true
    setRestoring(true)
    try {
      const ids = new Set(entries.map(e => e.task.id))
      const keys = new Set<string>()
      for (const e of entries) {
        const key = JSON.stringify([e.task.group, e.task.name])
        if (keys.has(key) || latestLibrary.current.tasks.some(t => t.id === e.task.id || (t.group === e.task.group && t.name === e.task.name))) {
          throw Error('任务标识或同组名称冲突，已保留回收站记录。')
        }
        keys.add(key)
      }
      if (invokeHost) {
        await sendRecycle(invokeHost, 'restore', entries.map(e => {
          const t = e.task
          return {
            id: t.id, name: t.name, group: t.group, batch: e.batchId,
            ...(!e.batchId.startsWith('dbtrash_') ? { legacy: { id: t.id, name: t.name, group: t.group, urls: t.urls, urlSource: t.urlSource, workflow: t.doc, fields: collectFieldNames(t.doc), settings: t.settings, status: 'ready' } } : {}),
          }
        }))
      }
      const nextTrash = trash.filter(e => !ids.has(e.task.id))
      if (!invokeHost || entries.some(e => !e.batchId.startsWith('dbtrash_'))) writeTaskTrash(nextTrash.filter(e => !e.batchId.startsWith('dbtrash_')))
      setTrash(nextTrash)
      setUndoNotice(null)
      const restored = restoreTasksFromTrash(latestLibrary.current, entries)
      onChangeLibrary(restored.library, '已恢复 ' + restored.restoredCount + ' 个任务')
    } catch (e) {
      setRecycleError(e instanceof Error ? e.message : String(e))
    } finally {
      binBusy.current = false
      setRestoring(false)
    }
  }

  function undoLastDelete(): void {
    if (undoNotice) void restoreTrashEntries(trash.filter(e => e.batchId === undoNotice.batchId))
  }

  async function submitLabels(plan: LabelEdit): Promise<void> {
    if (labelLock.current) return
    labelLock.current = true
    setLabelBusy(true)
    setLabelError('')
    try {
      const out = await commitLabels(() => latestLibrary.current, plan, invokeHost)
      if (out.count) onChangeLibrary(out.library, plan.mode === 'move' ? '已移动 ' + out.count + ' 个任务' : '已重命名为「' + plan.target + '」')
      if (plan.mode === 'move') setBatchSelectedIds(prev => prev.filter(id => !plan.items.some(item => item.id === id)))
      setRenamingId(null)
      setMoving(null)
    } catch (e) {
      setLabelError(e instanceof Error ? e.message : String(e))
    } finally {
      labelLock.current = false
      setLabelBusy(false)
    }
  }

  function saveRename(task: FlowTaskRecord): void {
    try {
      void submitLabels(planLabels(latestLibrary.current, 'rename', [task.id], renameText))
    } catch (e) {
      setLabelError(e instanceof Error ? e.message : String(e))
    }
  }

  function duplicateTask(task: FlowTaskRecord): void {
    const { library: next, task: copy } = duplicateTaskInLibrary(library, task.id)
    onChangeLibrary(next, `已复制任务「${copy.name}」`)
  }

  function openSaveTemplate(task: FlowTaskRecord): void {
    setSavingTemplate(task)
    setTemplateName(task.name.slice(0, 80))
    setTemplateCategory('自定义模板')
    setTemplateTags('')
    setTemplateDesc('')
    setTemplateError('')
  }

  async function submitSaveTemplate(): Promise<void> {
    if (!savingTemplate || !onSaveAsTemplate || templateSaving) return
    const name = templateName.trim()
    if (!name) {
      setTemplateError('请输入模板名称。')
      return
    }
    setTemplateSaving(true)
    setTemplateError('')
    try {
      await onSaveAsTemplate(savingTemplate, {
        name,
        category: templateCategory,
        desc: templateDesc,
        tags: parseTemplateTags(templateTags),
      })
      setSavingTemplate(null)
    } catch (error) {
      setTemplateError((error as Error).message || '保存模板失败，请重试。')
    } finally {
      setTemplateSaving(false)
    }
  }

  /* ---------- 卡片派生字段 ---------- */

  function modeOf(task: FlowTaskRecord): '点选' | 'AI' {
    return isOrdinaryRule(task.doc) ? '点选' : 'AI'
  }

  function validIsoMs(value?: string | null): number | null {
    if (!value) return null
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : null
  }

  function lastRunIsoOf(task: FlowTaskRecord, ordinary: boolean, own: Overview | undefined, history: TaskMonitorHistoryData): string | null {
    const candidates: number[] = []
    if (ordinary) {
      if (own && typeof own.last === 'number' && Number.isFinite(own.last) && own.last > 0) {
        candidates.push(own.last < 1e11 ? own.last * 1000 : own.last)
      }
    } else {
      const stored = validIsoMs(task.lastRunAt)
      if (stored !== null) candidates.push(stored)
    }
    const latest = history.state === 'ready' ? history.runs[history.runs.length - 1] : undefined
    if (latest && latest.at !== null && Number.isFinite(latest.at)) candidates.push(latest.at)
    if (!candidates.length) return null
    return new Date(Math.max(...candidates)).toISOString()
  }

  /* ---------- 动作 ---------- */

  function openRow(task: FlowTaskRecord, ordinary: boolean, history: boolean): void {
    if (ordinary) {
      onOpenOrdinary?.(task.id, history)
      return
    }
    onOpenTask(task, history ? undefined : { runImmediately: true })
  }

  function viewData(task: FlowTaskRecord, ordinary: boolean): void {
    if (ordinary) {
      const own = ownedCache.current[task.id]
      if (invokeHost && onOpenResult && own && own.runs + own.active + own.paused > 0) {
        setResultOwner({ id: task.id, name: task.name })
        return
      }
      if (onOpenDataCenter) {
        onOpenDataCenter('@ordinary/' + task.id)
        return
      }
    }
    onOpenDataCenter?.(task.name)
  }

  function runAction(task: FlowTaskRecord, ordinary: boolean, stop: boolean): void {
    if (stop) {
      if (ordinary) openRow(task, true, true)
      else if (live.taskId === task.id && live.runId) onStopActiveRun?.(task.id, live.runId)
      return
    }
    openRow(task, ordinary, false)
  }

  /* ---------- 渲染：单张任务卡（卡片网格 & 列表行共用派生） ---------- */

  function taskView(task: FlowTaskRecord) {
    const ordinary = isOrdinaryRule(task.doc)
    const own = ordinary ? ownedCache.current[task.id] : undefined
    const history = historyOf(task)
    const status = ordinary ? deriveOrdinaryStatus(own) : deriveFlowStatus(task, live, task.id, history)
    const state = legacyCardState(status)
    const schedule = scheduleByTask[task.id]
    const summary = task.settings?.scheduleSummary ?? ''
    const hasSchedule = Boolean(schedule) || Boolean(task.settings?.scheduleEnabled) || (summary !== '' && summary !== '未设置')
    const scheduleEnabled = schedule ? schedule.enabled : Boolean(task.settings?.scheduleEnabled)
    const disabled = status.filter !== 'running' && status.key !== 'paused' && status.filter !== 'failed' && hasSchedule && !scheduleEnabled
    const scheduleText = !hasSchedule
      ? '手动触发'
      : schedule
        ? schedule.cronExpr
          ? `Cron ${schedule.cronExpr}`
          : schedule.intervalMin
            ? formatInterval(schedule.intervalMin)
            : scheduleEnabled ? '已启用定时' : '已停用'
        : summary !== '' && summary !== '未设置'
          ? summary
          : scheduleEnabled ? '已启用定时' : '已停用'
    const site = taskSiteIdentity(task)
    const siteRecord = resolveSiteIdentity(siteIdentities, site.key)
    const domain = site.displayDomain
    const group = task.group || '默认任务组'
    const mode = modeOf(task)
    const lastAt = lastRunIsoOf(task, ordinary, own, history)
    const isRunning = status.filter === 'running'
    const isPaused = status.key === 'paused'
    const isFailed = status.filter === 'failed'
    const pagesVisited = isRunning && live.taskId === task.id && typeof live.pagesVisited === 'number' && Number.isFinite(live.pagesVisited)
      ? Math.max(0, Math.floor(live.pagesVisited))
      : null
    const speed = !ordinary && isRunning && live.taskId === task.id && live.runId && speedSamples?.taskId === task.id && speedSamples.runId === live.runId
      ? currentSpeedFromSamples(speedSamples.samples, live, Date.now())
      : null
    const editGuard = editRulesGuard(task)
    const flowHasReceipt = !ordinary && (
      (typeof task.totalRuns === 'number' && Number.isFinite(task.totalRuns) && task.totalRuns > 0) ||
      (history.state === 'ready' && history.runs.length > 0)
    )
    const total = capturedCount(ordinary, own, task.totalCaptured, flowHasReceipt)
    const fields = collectFieldNames(task.doc).length
    const nextText = (() => {
      if (isPaused) return '已暂停'
      if (isFailed) return lastAt ? `${status.label} · ${formatRunStamp(lastAt)}` : status.label
      if (disabled) return lastAt ? formatShortDate(lastAt) : '已停用'
      if (hasSchedule && scheduleEnabled) return schedule?.nextRunAtMs ? formatEta(schedule.nextRunAtMs) : '待调度'
      if (lastAt) return formatRunTime(lastAt)
      if (status.key === 'not-run') return '未运行'
      if (status.key === 'unknown') return '—'
      return status.label
    })()
    const errorText = (() => {
      if (!isFailed) return ''
      const raw = history.state === 'ready' ? failedReason(history) : status.label
      return raw.length > 12 ? `${raw.slice(0, 12)}…` : raw
    })()
    const lastDoneText = formatRunTime(lastAt)
    const nextScheduleMain = !hasSchedule
      ? '手动触发'
      : !scheduleEnabled
        ? '已停用'
        : schedule?.nextRunAtMs
          ? formatEta(schedule.nextRunAtMs)
          : isPaused ? '已暂停' : '待调度'
    const nextScheduleSub = !hasSchedule ? '未设置定时' : scheduleText
    const latestRun = history.state === 'ready' && history.runs.length > 0 ? history.runs[history.runs.length - 1] : undefined
    const recentRunTime = latestRun
      ? latestRun.at !== null ? formatRunTime(new Date(latestRun.at).toISOString()) : lastDoneText
      : lastAt ? lastDoneText : '—'
    const recentRunLabel = latestRun
      ? latestRun.statusLabel
      : lastAt ? status.label : (status.key === 'unknown' ? '记录不可用' : status.key === 'not-run' ? '尚未运行' : status.label)
    const recentRunTone = latestRun ? latestRun.tone : status.tone
    return {
      task, ordinary, history, status, state, schedule, scheduleEnabled, hasSchedule, disabled,
      scheduleText, site, siteRecord, domain, group, mode, lastAt, isRunning, isPaused, isFailed,
      pagesVisited, speed, editGuard, total, fields, nextText, errorText, lastDoneText,
      nextScheduleMain, nextScheduleSub, recentRunTime, recentRunLabel, recentRunTone,
    }
  }

  type TaskView = ReturnType<typeof taskView>

  function titleNode(v: TaskView, isList: boolean): ReactNode {
    const { task } = v
    if (renamingId === task.id) {
      return (
        <span className="tc-rename-form">
          <input
            className="tc-rename-input"
            aria-label="重命名任务"
            value={renameText}
            autoFocus
            onChange={e => { setRenameText(e.target.value); setLabelError('') }}
            onKeyDown={e => {
              if (e.key === 'Enter') saveRename(task)
              if (e.key === 'Escape') { setRenamingId(null); setLabelError('') }
            }}
          />
          <button type="button" className="tc-btn-ghost" disabled={labelBusy} onClick={() => saveRename(task)}>保存</button>
          <button type="button" className="tc-btn-ghost" disabled={labelBusy} onClick={() => { setRenamingId(null); setLabelError('') }}>取消</button>
        </span>
      )
    }
    if (!isList) return <TaskMonitorTitle text={task.name} />
    return (
      <span className="tc-list-task-name-wrap" data-full-title={task.name}>
        <span className="tc-list-task-title" title={task.name} aria-label={task.name} tabIndex={0}>{task.name}</span>
      </span>
    )
  }

  function actionButton(v: TaskView): ReactNode {
    if (v.isRunning || v.isPaused) {
      return (
        <button
          type="button"
          className="tc-btn-ghost is-stop"
          title={v.ordinary ? '选择要查看或停止的本任务运行' : '停止当前采集'}
          disabled={!v.ordinary && !(live.taskId === v.task.id && live.runId)}
          onClick={() => runAction(v.task, v.ordinary, true)}
        >
          ■ 停止
        </button>
      )
    }
    if (v.isFailed) {
      return (
        <button type="button" className="tc-btn-ghost is-danger" title="重新运行该任务" onClick={() => runAction(v.task, v.ordinary, false)}>
          ↻ 重试
        </button>
      )
    }
    return (
      <button
        type="button"
        className="tc-btn-ghost"
        title={v.ordinary ? '打开普通任务启动确认' : '立即运行该任务'}
        onClick={() => runAction(v.task, v.ordinary, false)}
      >
        ▶ 运行
      </button>
    )
  }

  function rowActionButton(v: TaskView): ReactNode {
    if (v.isRunning || v.isPaused) {
      return (
        <button
          type="button"
          className="tc-op-run is-stop"
          title={v.ordinary ? '选择要查看或停止的本任务运行' : '停止当前采集'}
          disabled={!v.ordinary && !(live.taskId === v.task.id && live.runId)}
          onClick={() => runAction(v.task, v.ordinary, true)}
        >
          <Square size={13} strokeWidth={2} aria-hidden="true" />
          <span>停止</span>
        </button>
      )
    }
    if (v.isFailed) {
      return (
        <button type="button" className="tc-op-run is-danger" title="重新运行该任务" onClick={() => runAction(v.task, v.ordinary, false)}>
          <RotateCcw size={14} strokeWidth={1.9} aria-hidden="true" />
          <span>重试</span>
        </button>
      )
    }
    return (
      <button
        type="button"
        className="tc-op-run"
        title={v.ordinary ? '打开普通任务启动确认' : '立即运行该任务'}
        onClick={() => runAction(v.task, v.ordinary, false)}
      >
        <Play size={13} strokeWidth={2} aria-hidden="true" />
        <span>运行</span>
      </button>
    )
  }

  function moreMenu(v: TaskView): ReactNode {
    const { task, editGuard } = v
    return (
      <details className="tc-menu tc-more">
        <summary
          aria-label={`更多操作：${task.name}`}
          title="更多操作"
          onClick={positionMoreMenu}
        >
          <TcIcon name="more" size={16} stroke={1.8} />
        </summary>
        <div className="tc-more-pop">
          <div className="tc-mon-menu-meta">{v.mode} · {v.group} · {v.scheduleText} · {v.fields} 字段</div>
          {onEditRules && (
            <button
              type="button"
              className="tc-pop-item"
              disabled={editGuard.disabled}
              title={editGuard.title}
              onClick={e => { closeDetails(e); onEditRules(task) }}
            >
              点选规则
            </button>
          )}
          {onOpenSixTabSettings && (
            <button type="button" className="tc-pop-item" onClick={e => { closeDetails(e); onOpenSixTabSettings(task, 'collect') }}>
              设置
            </button>
          )}
          <button
            type="button"
            className="tc-pop-item"
            onClick={e => {
              closeDetailsToSummary(e)
              knowledgeOpenActiveTaskRef.current = library.activeTaskId ?? null
              setKnowledgeTaskId(task.id)
            }}
          >
            项目知识
          </button>
          <button
            type="button"
            className="tc-pop-item"
            onClick={e => { closeDetailsToSummary(e); setSiteEditTask(task) }}
          >
            站点标识编辑
          </button>
          {v.hasSchedule && (
            <button
              type="button"
              className="tc-pop-item"
              disabled={!onOpenSixTabSettings}
              title={onOpenSixTabSettings
                ? (v.scheduleEnabled ? '管理定时计划（当前已启用，不影响当前运行）' : '点击前往开启定时计划')
                : v.status.label}
              onClick={e => { closeDetails(e); onOpenSixTabSettings?.(task, 'schedule') }}
            >
              定时计划（{v.scheduleEnabled ? '已启用' : '未启用'}）
            </button>
          )}
          <button
            type="button"
            className="tc-pop-item"
            onClick={e => { closeDetails(e); setLabelError(''); setMoving([task.id]) }}
          >
            移到分组
          </button>
          <button type="button" className="tc-pop-item" onClick={e => { closeDetailsToSummary(e); setPortable({ task }) }}>
            导出字段模板
          </button>
          {onSaveAsTemplate && (
            <button type="button" className="tc-pop-item" onClick={e => { closeDetails(e); openSaveTemplate(task) }}>
              存为模板
            </button>
          )}
          <button type="button" className="tc-pop-item" onClick={e => { closeDetails(e); duplicateTask(task) }}>
            复制
          </button>
          <button
            type="button"
            className="tc-pop-item"
            onClick={e => {
              closeDetails(e)
              setLabelError('')
              setRenamingId(task.id)
              setRenameText(task.name)
            }}
          >
            重命名
          </button>
          <button
            type="button"
            className="tc-pop-item is-danger"
            onClick={e => { closeDetailsToSummary(e); requestDelete(task) }}
          >
            删除
          </button>
        </div>
      </details>
    )
  }

  function flowCard(v: TaskView): ReactNode {
    const { task, ordinary, editGuard } = v
    return (
      <article
        key={task.id}
        className={`tc-card tc-mon-card${v.isFailed ? ' is-failed' : ''}`}
        tabIndex={-1}
        data-flow-owner={task.id}
        data-row-kind="flow"
        data-state={v.state}
        data-status={v.status.key}
        data-disabled={v.disabled ? 'true' : 'false'}
        data-active={library.activeTaskId === task.id ? 'true' : 'false'}
        data-batch-selected={batchMode && batchSelected.has(task.id) ? 'true' : 'false'}
      >
        <header className="tc-mon-head">
          <div className="tc-mon-identity">
            <TaskMonitorSiteIcon iconDataUrl={v.siteRecord.icon?.dataUrl ?? null} />
            <div className="tc-mon-title-wrap">
              <div className="tc-mon-title-row">{titleNode(v, false)}</div>
              {renamingId !== task.id ? (
                <div className="tc-mon-sub">
                  <span className="tc-mon-domain" title={v.domain}>{v.domain}</span>
                  <span className="tc-mon-type-tag">{v.siteRecord.type}</span>
                </div>
              ) : labelError && <span className="tc-rename-err" role="alert">{labelError}</span>}
            </div>
          </div>
          <div className="tc-mon-head-right">
            {batchMode && (
              <input
                type="checkbox"
                className="tc-batch-check"
                data-task-id={task.id}
                aria-label={`选择任务 ${task.name}`}
                checked={batchSelected.has(task.id)}
                disabled={labelBusy || deleting || restoring}
                onChange={e => toggleBatchTask(task.id, e.target.checked)}
              />
            )}
            <span className="tc-mon-status" data-tone={v.status.tone}>{v.status.label}</span>
            {moreMenu(v)}
          </div>
        </header>

        <div className="tc-mon-metrics">
          <div className="tc-mon-metric">
            <span className="tc-mon-metric-label">
              <Database className="tc-mon-icon-captured" size={14} strokeWidth={1.6} aria-hidden="true" />
              已采集
            </span>
            <span data-metric="captured" className={`tc-mon-metric-value tc-tabular${v.total === null ? ' is-missing' : ''}`}>
              {v.total === null ? '—' : formatCapturedCount(v.total)}
              {v.total !== null && <span className="tc-mon-metric-unit">条</span>}
            </span>
          </div>
          <div className="tc-mon-metric">
            <span className="tc-mon-metric-label">
              <Gauge className="tc-mon-icon-speed" size={14} strokeWidth={1.6} aria-hidden="true" />
              当前速度
            </span>
            <span data-metric="speed" className={`tc-mon-metric-value tc-tabular${v.speed === null ? ' is-missing' : ''}`} data-speed={v.speed === null ? 'missing' : 'live'}>
              {formatSpeed(v.speed)}
            </span>
          </div>
        </div>

        <TaskMonitorHistoryBlock history={v.history} />

        <footer className="tc-mon-foot">
          <div className="tc-mon-actions">
            <button
              type="button"
              className="tc-btn-ghost"
              title={onOpenDataCenter || (ordinary && onOpenResult) ? '在数据中心查看该任务的已落库数据' : '未连接数据视图'}
              disabled={!onOpenDataCenter && !(ordinary && onOpenResult)}
              onClick={() => viewData(task, ordinary)}
            >
              查看数据
            </button>
            {onEditRules && (
              <button
                type="button"
                className="tc-btn-ghost"
                disabled={editGuard.disabled}
                title={editGuard.title}
                onClick={() => onEditRules(task)}
              >
                改规则
              </button>
            )}
            <button
              type="button"
              className={`tc-btn-ghost${v.isFailed ? ' is-danger' : ''}`}
              title={v.isFailed ? '查看最近一次失败运行日志' : '查看最近一次运行日志'}
              onClick={() => openLogDrawer(task)}
            >
              {v.isFailed ? '报错日志' : '日志'}
            </button>
            {actionButton(v)}
          </div>
        </footer>
      </article>
    )
  }

  function flowListRow(v: TaskView): ReactNode {
    const { task, ordinary, editGuard } = v
    const recentText = v.recentRunTime === '—' ? '' : `${v.recentRunTime} · ${v.recentRunLabel}`
    const recentTitle = v.isFailed && v.errorText ? `${v.recentRunTime} · ${v.errorText}` : `${v.recentRunTime} · ${v.recentRunLabel}`
    return (
      <tr
        key={task.id}
        tabIndex={-1}
        data-flow-owner={task.id}
        data-row-kind="flow"
        data-row-name={task.name}
        data-row-group={v.group}
        data-state={v.state}
        data-status={v.status.key}
        data-disabled={v.disabled ? 'true' : 'false'}
        data-active={library.activeTaskId === task.id ? 'true' : 'false'}
        data-batch-selected={batchMode && batchSelected.has(task.id) ? 'true' : 'false'}
      >
        {batchMode && (
          <td className="tc-list-col-select">
            <input
              type="checkbox"
              className="tc-batch-check"
              data-task-id={task.id}
              aria-label={`选择任务 ${task.name}`}
              checked={batchSelected.has(task.id)}
              disabled={labelBusy || deleting || restoring}
              onChange={e => toggleBatchTask(task.id, e.target.checked)}
            />
          </td>
        )}
        <td className="tc-list-col-task" title={`${v.domain} · ${v.siteRecord.type} · ${v.group}`}>
          <div className="tc-list-task-cell">
            <span className="tc-list-logo" aria-hidden="true">
              <TaskMonitorSiteIcon iconDataUrl={v.siteRecord.icon?.dataUrl ?? null} />
            </span>
            <div className="tc-list-task-text">
              <div className="tc-list-task-title-row">
                {titleNode(v, true)}
                {renamingId !== task.id && (
                  <span className="tc-mon-type-tag tc-list-site-type" aria-hidden="true">{v.siteRecord.type}</span>
                )}
              </div>
              {renamingId === task.id && labelError && <span className="tc-rename-err" role="alert">{labelError}</span>}
              {renamingId !== task.id && (
                <span className="tc-sr">{v.domain} · {v.siteRecord.type} · {v.group}</span>
              )}
            </div>
          </div>
        </td>
        <td className="tc-list-col-status">
          <span className="tc-row-status" data-tone={v.status.tone}>
            <i aria-hidden="true" />
            <span>{v.status.label}</span>
          </span>
        </td>
        {listColumns.captured && (
          <td className="tc-list-col-captured tc-tabular" title={`${v.total === null ? '暂无可验证采集总数' : `${formatCapturedCount(v.total)} 条`} · ${v.fields} 字段`}>
            {v.total === null
              ? <span className="tc-cell-main is-missing" data-metric="captured">—</span>
              : (
                <span className="tc-cell-main tc-cell-inline" data-metric="captured" aria-label={`${formatCapturedCount(v.total)} 条`}>
                  <span>{formatCapturedCount(v.total)}</span>
                  <span className="tc-cell-unit">条</span>
                </span>
              )}
          </td>
        )}
        {listColumns.speed && (
          <td
            className="tc-list-col-speed tc-tabular"
            data-metric="speed"
            title={v.speed !== null ? '当前已观测运行的真实速度样本' : '暂无当前观测运行的有效速度样本'}
          >
            <span className="tc-sr">当前速度</span>
            {v.speed === null
              ? <span className="tc-cell-main is-missing" data-speed="missing">—</span>
              : (
                <span
                  className="tc-cell-main is-live tc-cell-inline"
                  data-speed="live"
                  aria-label={`${formatSpeed(v.speed)}`}
                >
                  <span>{v.speed.toFixed(1)}</span>
                  <span className="tc-cell-unit">条/分钟</span>
                </span>
              )}
          </td>
        )}
        {listColumns.success && (
          <td className="tc-list-col-success" title="请求级成功率当前无生产数据源，不以任务运行成功率替代">
            <span className="tc-cell-main is-missing">—</span>
            <span className="tc-sr">无请求级样本</span>
          </td>
        )}
        {listColumns.recent && (
          <td className="tc-list-col-recent" title={recentTitle}>
            {recentText
              ? <span className="tc-cell-main" data-tone={v.recentRunTone}>{recentText}</span>
              : <><span className="tc-cell-main is-missing">—</span><span className="tc-sr">{v.recentRunLabel}</span></>}
          </td>
        )}
        {listColumns.schedule && (
          <td className="tc-list-col-schedule">
            <div className="tc-sched-row" title={`${v.nextScheduleMain} · ${v.nextScheduleSub}`}>
              <span className={`tc-cell-main${v.disabled ? ' is-missing' : ''}`}>{v.nextScheduleMain}</span>
              {v.hasSchedule && (
                <button
                  type="button"
                  className="tc-micro-toggle"
                  role="switch"
                  aria-checked={v.scheduleEnabled}
                  aria-label={`定时计划开关：${task.name}`}
                  data-on={v.scheduleEnabled ? 'true' : 'false'}
                  title={onOpenSixTabSettings ? (v.scheduleEnabled ? '管理定时计划（当前已启用，不影响当前运行）' : '点击前往开启定时计划') : v.status.label}
                  disabled={!onOpenSixTabSettings}
                  onClick={() => onOpenSixTabSettings?.(task, 'schedule')}
                />
              )}
            </div>
            <span className="tc-sr">{v.nextScheduleSub}</span>
          </td>
        )}
        <td className="tc-list-col-ops">
          <div className="tc-list-ops">
            <button
              type="button"
              className="tc-op-btn"
              aria-label="查看数据"
              title={onOpenDataCenter || (ordinary && onOpenResult) ? '在数据中心查看该任务的已落库数据' : '未连接数据视图'}
              disabled={!onOpenDataCenter && !(ordinary && onOpenResult)}
              onClick={() => viewData(task, ordinary)}
            >
              <Database size={16} strokeWidth={1.7} aria-hidden="true" />
            </button>
            {onEditRules && (
              <button
                type="button"
                className="tc-op-btn"
                aria-label="改规则"
                disabled={editGuard.disabled}
                title={editGuard.title}
                onClick={() => onEditRules(task)}
              >
                <PenLine size={16} strokeWidth={1.7} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              className={`tc-op-btn${v.isFailed ? ' is-danger' : ''}`}
              aria-label={v.isFailed ? '报错日志' : '日志'}
              title={v.isFailed ? '查看最近一次失败运行日志' : '查看最近一次运行日志'}
              onClick={() => openLogDrawer(task)}
            >
              <FileText size={16} strokeWidth={1.7} aria-hidden="true" />
            </button>
            {rowActionButton(v)}
            {moreMenu(v)}
          </div>
        </td>
      </tr>
    )
  }

  function codeListRow(codeTask: CodeTaskListRow, batchColumn: boolean): ReactNode {
    return (
      <TcCodeListRow
        key={`code:${codeTask.codeTaskId}`}
        codeTask={codeTask}
        invokeHost={invokeHost}
        batchColumn={batchColumn}
        columns={listColumns}
      />
    )
  }

  const logTaskView: TaskView | null = logTask ? taskView(logTask) : null
  const siteEditSite = siteEditTask ? taskSiteIdentity(siteEditTask) : null
  const siteEditRecord = siteEditSite ? resolveSiteIdentity(siteIdentities, siteEditSite.key) : EMPTY_SITE_IDENTITY

  return (
    <div
      ref={rootRef}
      className="tc-root"
      aria-label="多任务管理与新建任务向导"
      onClick={e => {
        const own = (e.target as HTMLElement).closest('details.tc-menu')
        rootRef.current?.querySelectorAll('details.tc-menu[open]').forEach(d => {
          if (d !== own) d.removeAttribute('open')
        })
      }}
    >
      {knowledgeTask && (
        <TaskProjectKnowledgeDialog
          key={knowledgeTask.id}
          taskId={knowledgeTask.id}
          taskName={knowledgeTask.name}
          invokeHost={invokeHost}
          onClose={() => setKnowledgeTaskId(null)}
        />
      )}
      {resultOwner && invokeHost && onOpenResult && (
        <OrdinaryResultLinks
          key={resultOwner.id}
          owner={resultOwner.id}
          name={resultOwner.name}
          host={invokeHost}
          close={() => setResultOwner(null)}
          open={id => { setResultOwner(null); onOpenResult(id) }}
        />
      )}
      {moving && (
        <MoveTasksDialog
          library={library}
          ids={moving}
          busy={labelBusy}
          error={labelError}
          onChangeTarget={() => setLabelError('')}
          onClose={() => { setMoving(null); setLabelError('') }}
          onSubmit={p => void submitLabels(p)}
        />
      )}
      {portable && (
        <PortableFieldsDialog
          invokeHost={invokeHost}
          task={portable.task}
          library={library}
          onChange={onChangeLibrary}
          onClose={() => setPortable(null)}
        />
      )}
      {codeImportOpen && (
        <CodeTaskImportDialog
          invokeHost={invokeHost}
          onRefreshTasks={refreshCodeTasksFromHost}
          onClose={() => setCodeImportOpen(false)}
        />
      )}

      {siteEditTask && siteEditSite && (
        <TaskMonitorSiteDialog
          key={siteEditSite.key}
          taskName={siteEditTask.name}
          domain={siteEditSite.domain}
          identityKey={siteEditSite.key}
          initial={siteEditRecord}
          onSave={record => {
            writeSiteIdentity(window.localStorage, siteEditSite.key, record)
            setIdentityRev(v => v + 1)
          }}
          onClose={() => setSiteEditTask(null)}
        />
      )}

      {pendingDelete && (
        <TaskDeleteConfirmDialog
          label={pendingDelete.label}
          nativeHost={Boolean(invokeHost)}
          error={recycleError}
          deleting={deleting}
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => void confirmDelete()}
        />
      )}

      {/* ---------- 运行概览 ---------- */}
      <div className="tc-overview-head">
        <h2 className="tc-overview-heading">运行概览</h2>
        <div className="tc-overview-actions">
          <button type="button" className="tc-outline-btn" title="打开监控大屏" onClick={onOpenMonitor}>
            <TcIcon name="monitor" size={18} />
            <span>监控大屏</span>
            <TcIcon name="arrow-up-right" size={14} />
          </button>
          <button
            type="button"
            className="tc-outline-btn tc-outline-btn-primary"
            title={invokeHost ? '从本机目录预览并登记代码任务（不运行）' : '未连接桌面宿主，不可用'}
            onClick={() => setCodeImportOpen(true)}
          >
            <TcIcon name="plus" size={18} stroke={1.8} />
            <span>导入代码</span>
          </button>
        </div>
      </div>

      <TaskCenterOverview
        summary={{ total: totalCount, groups: overviewGroups }}
        speed={overviewSpeed}
        running={live.status === 'running'}
        requestSuccess={null}
        invokeHost={invokeHost}
      />

      {/* ---------- 采集任务列表 ---------- */}
      <section className={`tc-library-card${viewMode === 'list' ? ' tc-list-card' : ' tc-grid-card'}`} aria-label="采集任务">
        <div className="tc-lib-head">
          <div className="tc-lib-title">
            <h2 className="tc-lib-heading">采集任务</h2>
            <span className="tc-lib-count tc-tabular">共 {totalCount} 个</span>
          </div>
          <div className="tc-lib-tools">
            <div className="tc-search-box tc-toolbar-search">
              <TcIcon name="search" size={18} />
              <input
                type="text"
                aria-label="搜索任务名称或网址"
                placeholder="搜索任务、域名或字段..."
                value={searchQuery}
                onChange={e => {
                  setBatchSelectedIds([])
                  setSearchQuery(e.target.value)
                  setTaskPage(1)
                }}
              />
            </div>

            <span className="tc-select-wrap">
              <select
                className="tc-select-ctrl"
                aria-label="按任务组筛选"
                value={groupFilter}
                onChange={e => {
                  setBatchSelectedIds([])
                  setGroupFilter(e.target.value)
                  setTaskPage(1)
                }}
              >
                <option value="ALL">全部分组</option>
                {library.groups.map(g => (
                  <option key={g} value={g}>{g}</option>
                ))}
              </select>
              <svg className="tc-select-caret" width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.7} fill="none" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
            </span>

            <div className="tc-seg-track" role="tablist" aria-label="任务状态筛选">
              <button type="button" role="tab" className="tc-seg-pill" aria-selected={taskFilter === 'all'} data-active={taskFilter === 'all' ? 'true' : 'false'} onClick={() => { setTaskFilter('all'); setBatchSelectedIds([]); setTaskPage(1) }}>
                全部 <span className="tc-seg-count tc-tabular">{totalCount}</span>
              </button>
              <button type="button" role="tab" className="tc-seg-pill" aria-selected={taskFilter === 'running'} data-active={taskFilter === 'running' ? 'true' : 'false'} onClick={() => { setTaskFilter('running'); setBatchSelectedIds([]); setTaskPage(1) }}>
                运行中 <span className="tc-seg-count tc-tabular">{runningCount}</span>
              </button>
              <button type="button" role="tab" className="tc-seg-pill" aria-selected={taskFilter === 'failed'} data-active={taskFilter === 'failed' ? 'true' : 'false'} onClick={() => { setTaskFilter('failed'); setBatchSelectedIds([]); setTaskPage(1) }}>
                异常 <span className="tc-seg-count tc-tabular">{failedCount}</span>
              </button>
            </div>

            {viewMode === 'list' && (
              <details className="tc-menu tc-col-menu">
                <summary
                  className="tc-btn tc-col-trigger"
                  aria-label="显示列"
                  title="选择表格显示列"
                  onClick={positionColMenu}
                  onKeyDown={e => {
                    if (e.key === 'Escape') (e.currentTarget.parentElement as HTMLDetailsElement | null)?.removeAttribute('open')
                  }}
                >
                  <Table size={18} strokeWidth={1.7} aria-hidden="true" />
                </summary>
                <div className="tc-col-pop" role="group" aria-label="表格显示列">
                  <div className="tc-col-pop-head">表格显示列</div>
                  <label className="tc-col-item is-locked">
                    <input type="checkbox" checked disabled readOnly />
                    <span>任务名称</span>
                    <em>固定</em>
                  </label>
                  <label className="tc-col-item is-locked">
                    <input type="checkbox" checked disabled readOnly />
                    <span>状态</span>
                    <em>固定</em>
                  </label>
                  {LIST_COLUMN_OPTIONS.map(opt => (
                    <label key={opt.key} className="tc-col-item">
                      <input
                        type="checkbox"
                        checked={listColumns[opt.key]}
                        onChange={e => toggleListColumn(opt.key, e.target.checked)}
                      />
                      <span>{opt.label}</span>
                    </label>
                  ))}
                  <label className="tc-col-item is-locked">
                    <input type="checkbox" checked disabled readOnly />
                    <span>操作</span>
                    <em>固定</em>
                  </label>
                  <div className="tc-col-pop-foot">
                    <button type="button" className="tc-col-reset" onClick={resetListColumns}>恢复默认</button>
                    <button type="button" className="tc-col-done" onClick={closeAllMenus}>完成</button>
                  </div>
                </div>
              </details>
            )}

            <div className="tc-view-switch" role="group" aria-label="视图切换">
              <button type="button" className="tc-view-switch-btn" title="卡片视图" aria-label="卡片视图" aria-pressed={viewMode === 'grid'} data-active={viewMode === 'grid' ? 'true' : 'false'} onClick={() => switchViewMode('grid')}>
                <TcIcon name="grid" size={16} />
              </button>
              <button type="button" className="tc-view-switch-btn" title="列表视图" aria-label="列表视图" aria-pressed={viewMode === 'list'} data-active={viewMode === 'list' ? 'true' : 'false'} onClick={() => switchViewMode('list')}>
                <TcIcon name="list" size={16} />
              </button>
            </div>

            {batchMode ? (
              <div className="tc-batch-bar" role="group" aria-label="批量任务操作">
                <span className="tc-batch-count" role="status" aria-live="polite">已选 {selectedBatchIds.length} 项</span>
                <button type="button" className="tc-btn" disabled={!selectedBatchIds.length || labelBusy || deleting || restoring} onClick={openBatchMove}>批量移组</button>
                <button type="button" className="tc-btn tc-batch-danger" disabled={!selectedBatchIds.length || labelBusy || deleting || restoring} onClick={openBatchDelete}>批量删除</button>
                <button type="button" className="tc-btn" disabled={labelBusy || deleting || restoring} onClick={exitBatchMode}>退出批量</button>
              </div>
            ) : (
              <button type="button" className="tc-btn tc-batch-entry" aria-label="批量管理" title="选择多个任务批量移组或删除" onClick={enterBatchMode}>
                <TcIcon name="list" size={18} />
                <span className="tc-sr">批量管理</span>
              </button>
            )}
          </div>
        </div>

        {/* ---------- 任务内容区 ---------- */}
        <div
          ref={scrollRef}
          className={`tc-scroll-area${viewMode === 'list' ? ' tc-table-scroll' : ' tc-grid-scroll'}`}
          onScroll={e => {
            e.currentTarget.querySelectorAll('details.tc-menu[open]').forEach(d => d.removeAttribute('open'))
          }}
        >
          {tabRows.length === 0 ? (
            <div className="tc-empty-state">
              {hasFilters ? '没有匹配当前筛选条件的采集任务' : '还没有采集任务，点击右上角「导入代码」开始。'}
            </div>
          ) : viewMode === 'grid' ? (
            <div className="tc-grid tc-mon-grid">
              {pagedRows.map(row => {
                if (row.kind === 'code') return <TcCodeCard key={`code:${row.codeTask.codeTaskId}`} codeTask={row.codeTask} invokeHost={invokeHost} />
                return flowCard(taskView(row.task))
              })}
            </div>
          ) : (
            <table className="tc-list-table">
              <colgroup>
                {batchMode && <col className="tc-col-select" />}
                {tableColumns.map(col => <col key={col.key} className={`tc-col-${col.key}`} />)}
              </colgroup>
              <thead>
                <tr>
                  {batchMode && <th className="tc-list-col-select"><span className="tc-sr">选择</span></th>}
                  {tableColumns.map(col => (
                    <th key={col.key} className={col.className} title={col.title}>
                      {columnHeadIcon[col.key]
                        ? <span className="tc-col-head">{columnHeadIcon[col.key]}<span>{col.label}</span></span>
                        : col.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {pagedRows.map(row => (
                  row.kind === 'code' ? codeListRow(row.codeTask, batchMode) : flowListRow(taskView(row.task))
                ))}
              </tbody>
            </table>
          )}
        </div>

        {/* ---------- 底部状态与分页条 ---------- */}
        <footer className="tc-footer">
          <div className="tc-summary">共 {totalCount} 个任务 · {runningCount} 个运行中 · {failedCount} 个异常</div>
          <div className="tc-pager" aria-label="任务列表分页栏">
            <button type="button" className="tc-pg-btn" aria-label="上一页" disabled={safeTaskPage <= 1} onClick={() => pageTo(p => Math.max(1, p - 1))}>&lt;</button>
            {pageNumbers.map(p => (
              <button key={p} type="button" className="tc-pg-btn tc-tabular" data-active={safeTaskPage === p ? 'true' : 'false'} aria-current={safeTaskPage === p ? 'page' : undefined} onClick={() => pageTo(p)}>{p}</button>
            ))}
            <button type="button" className="tc-pg-btn" aria-label="下一页" disabled={safeTaskPage >= taskTotalPages} onClick={() => pageTo(p => Math.min(taskTotalPages, p + 1))}>&gt;</button>
            <input
              className="tc-pg-input"
              aria-label="页码"
              value={taskJumpInput}
              onChange={e => setTaskJumpInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') jumpToPage() }}
            />
            <span>页</span>
            <button type="button" className="tc-pg-btn" onClick={jumpToPage}>跳转</button>
          </div>
        </footer>
      </section>

      {savingTemplate && (
        <div
          className="fw2-modal-backdrop"
          role="presentation"
          onClick={e => {
            if (e.target === e.currentTarget && !templateSaving) setSavingTemplate(null)
          }}
        >
          <div className="fw2-modal-card tc-template-modal" role="dialog" aria-modal="true" aria-label="存为模板">
            <div className="tc-template-modal-head">
              <div>
                <strong>存为模板</strong>
                <p>保存后可在「新建任务 → 模板任务」中填写参数直接创建任务。</p>
              </div>
              <button
                type="button"
                className="tc-icon-btn"
                title="关闭"
                aria-label="关闭存为模板对话框"
                disabled={templateSaving}
                onClick={() => setSavingTemplate(null)}
              >
                <TcIcon name="close" size={14} stroke={1.6} />
              </button>
            </div>
            <div className="tc-template-form">
              <label>
                <span>模板名称</span>
                <input
                  aria-label="模板名称"
                  value={templateName}
                  maxLength={80}
                  autoFocus
                  onChange={e => {
                    setTemplateName(e.target.value)
                    setTemplateError('')
                  }}
                />
              </label>
              <label>
                <span>模板分类</span>
                <select
                  aria-label="模板分类"
                  value={templateCategory}
                  onChange={e => setTemplateCategory(e.target.value)}
                >
                  {TEMPLATE_CATEGORY_OPTIONS.map(category => (
                    <option key={category} value={category}>{category}</option>
                  ))}
                </select>
              </label>
              <label className="is-wide">
                <span>标签（逗号分隔）</span>
                <input
                  aria-label="模板标签"
                  placeholder="如：列表, 分页, 商品"
                  value={templateTags}
                  onChange={e => setTemplateTags(e.target.value)}
                />
              </label>
              <label className="is-wide">
                <span>模板说明</span>
                <textarea
                  aria-label="模板说明"
                  rows={3}
                  maxLength={2000}
                  placeholder="说明适用场景、采集内容和已知限制"
                  value={templateDesc}
                  onChange={e => setTemplateDesc(e.target.value)}
                />
              </label>
              <p className="tc-template-hint">
                自动生成参数：目标起始 URL（默认当前任务网址）、最大翻页数（默认 5）。模板会保存当前任务的工作流结构。
              </p>
              {templateError && <p className="tc-template-error" role="alert">{templateError}</p>}
            </div>
            <div className="tc-template-foot">
              <button
                type="button"
                className="tc-btn-ghost"
                disabled={templateSaving}
                onClick={() => setSavingTemplate(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="tc-btn-primary"
                disabled={templateSaving || !templateName.trim()}
                onClick={() => void submitSaveTemplate()}
              >
                {templateSaving ? '保存中…' : '保存模板'}
              </button>
            </div>
          </div>
        </div>
      )}

      {undoNotice && (
        <div className="fw2-undo-toast" role="status">
          <span>已移入回收站 {undoNotice.count} 个任务</span>{recycleError && !pendingDelete && <span role="alert">{recycleError}</span>}
          <button type="button" className="fw2-undo-action" disabled={restoring} onClick={undoLastDelete}>撤销</button>
          <span className="fw2-undo-hint">可在 设置 → 回收站 恢复</span>
        </div>
      )}

      {/* ---------- 右侧日志抽屉 ---------- */}
      {logTask && logTaskView && (
        <aside className="tc-drawer tc-drawer-log" aria-label="运行日志抽屉" data-state={logTaskView.state}>
          <div className="tc-drawer-head">
            <div className="tc-drawer-title">{logTask.name} · {logTaskView.state === 'failed' ? '报错日志' : '运行日志'}</div>
            <button type="button" className="tc-icon-btn" title="关闭 (Esc)" aria-label="关闭日志抽屉" onClick={closeLogDrawer}>
              <TcIcon name="close" size={14} stroke={1.6} />
            </button>
          </div>
          <div className="tc-drawer-body">
            <div className="tc-log-meta">
              <span>域名：{logTaskView.domain}</span>
              <span>分组：{logTaskView.group}</span>
              <span>模式：{logTaskView.mode}</span>
              <span>最近：{logTaskView.lastDoneText}</span>
            </div>
            {logState.loading ? (
              <div className="tc-log-empty">正在读取运行日志…</div>
            ) : logState.error ? (
              <div className="tc-log-error" role="alert">{logState.error}</div>
            ) : logState.lines.length > 0 ? (
              logState.lines.map((line, i) => (
                <div key={i} className={`tc-log-line${line.level === 'error' ? ' is-err' : ''}`}>
                  <span className="tc-log-ts">{formatClock(line.ts)}</span>
                  <span>{line.message}</span>
                </div>
              ))
            ) : (
              <div className="tc-log-empty">
                {!invokeHost ? '未连接桌面宿主，无法读取运行日志。' : logState.hasRun ? '这次运行没有写入日志。' : '暂无运行日志 · 该任务还没有可读取的运行记录。'}
              </div>
            )}
          </div>
          <div className="tc-drawer-foot">
            <button type="button" className="tc-btn" disabled={!logState.lines.length} onClick={() => void copyLogs()}>{logCopied ? '已复制' : '复制日志'}</button>
            {logTaskView.state !== 'running' && (
              <button type="button" className="tc-btn tc-btn-primary" onClick={() => { const t = logTask; closeLogDrawer(); openRow(t, logTaskView.ordinary, false) }}>↻ 重试任务</button>
            )}
            <button type="button" className="tc-btn" onClick={closeLogDrawer}>关闭</button>
          </div>
        </aside>
      )}
    </div>
  )
}

function TcCodeListRow({ codeTask, invokeHost, batchColumn, columns }: { codeTask: CodeTaskListRow; invokeHost: TaskLibraryViewProps['invokeHost']; batchColumn?: boolean; columns: TcListColumns }) {
  const p = useCodeTaskPanels(codeTask, invokeHost)
  return (
    <tr data-row-kind="code" data-row-name={codeTask.displayName}>
      {batchColumn && <td className="tc-list-col-select" aria-hidden="true" />}
      <td className="tc-list-col-task" title={`已登记代码任务 · ${p.versionText} · ${p.candidateText}`}>
        <div className="tc-list-task-cell">
          <span className="tc-list-logo" aria-hidden="true">
            <span className="tc-list-logo-code" aria-hidden="true"><FileText size={18} strokeWidth={1.7} /></span>
          </span>
          <div className="tc-list-task-text">
            <div className="tc-list-task-title-row">
              <span className="tc-list-task-name-wrap" data-full-title={`${codeTask.displayName} · 已登记代码任务 · ${p.versionText} · ${p.candidateText}`}>
                {invokeHost ? (
                  <button
                    ref={p.nameRef}
                    type="button"
                    className="tc-list-task-title tc-code-name"
                    title={`${codeTask.displayName}（查看运行条件）`}
                    aria-label={`${codeTask.displayName}（查看运行条件）`}
                    onClick={() => p.setRunInfoOpen(true)}
                  >
                    {codeTask.displayName}
                  </button>
                ) : (
                  <span className="tc-list-task-title" title={codeTask.displayName} aria-label={codeTask.displayName} tabIndex={0}>{codeTask.displayName}</span>
                )}
              </span>
            </div>
            <span className="tc-sr">已登记代码任务 · {p.versionText} · {p.candidateText}</span>
          </div>
        </div>
      </td>
      <td className="tc-list-col-status">
        <span className="tc-row-status" data-tone="idle">
          <i aria-hidden="true" />
          <span>未就绪</span>
        </span>
      </td>
      {columns.captured && (
        <td className="tc-list-col-captured" title="代码任务暂无字段数据">
          <span className="tc-cell-main is-missing">—</span>
          <span className="tc-sr">— 字段</span>
        </td>
      )}
      {columns.speed && (
        <td className="tc-list-col-speed" title="代码任务暂无当前观测速度样本">
          <span className="tc-sr">当前速度</span>
          <span className="tc-cell-main is-missing">—</span>
        </td>
      )}
      {columns.success && (
        <td className="tc-list-col-success" title="请求级成功率当前无生产数据源，不以任务运行成功率替代">
          <span className="tc-cell-main is-missing">—</span>
          <span className="tc-sr">无请求级样本</span>
        </td>
      )}
      {columns.recent && (
        <td className="tc-list-col-recent" title="未运行 · 暂无运行记录">
          <span className="tc-cell-main is-missing">—</span>
          <span className="tc-sr">未运行</span>
        </td>
      )}
      {columns.schedule && (
        <td className="tc-list-col-schedule" title="未设置定时">
          <span className="tc-cell-main is-missing">—</span>
          <span className="tc-sr">未设置定时</span>
        </td>
      )}
      <td className="tc-list-col-ops">
        <div className="tc-list-ops">
          {invokeHost ? (
            <button ref={p.revisionRef} type="button" className="tc-op-text" data-action="open-revision-review" title={`${p.versionText} · ${p.candidateText}（查看版本与候选差异）`} onClick={() => p.setRevisionOpen(true)}>版本候选</button>
          ) : null}
          {invokeHost ? (
            <button ref={p.flowRef} type="button" className="tc-op-text" data-action="open-code-flow" title={`${codeTask.displayName}（静态代码流程，未运行）`} onClick={() => p.setFlowOpen(true)}>代码流程</button>
          ) : null}
        </div>
      </td>
      {p.dialogs}
    </tr>
  )
}