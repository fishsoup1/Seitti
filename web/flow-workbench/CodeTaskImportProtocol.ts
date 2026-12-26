import type { FlowTaskRecord } from './task-library'

export const CODE_TASK_IMPORT_COMMAND = 'code_task_import_v1'

export type CodeTaskImportInvoker = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
export type CodeTaskImportMode = 'single' | 'batch'

export type CodeTaskReviewStatus = 'ready' | 'duplicate' | 'conflict' | 'unsupported' | 'invalid'
export type CodeTaskConfirmStatus = 'registered' | 'candidate' | 'duplicate' | 'failed'

export type CodeTaskReviewItem = {
  itemId: string
  taskId?: string
  name?: string
  versionLabel?: string
  status: CodeTaskReviewStatus
  reason?: string
}

export type CodeTaskPickScanReview = {
  status: 'review'
  scanId: string
  items: CodeTaskReviewItem[]
}

export type CodeTaskPickScanResult = { status: 'cancelled' } | CodeTaskPickScanReview

export type CodeTaskConfirmItem = {
  itemId: string
  status: CodeTaskConfirmStatus
  reason?: string
}

export type CodeTaskConfirmResult = {
  status: 'registered' | 'cancelled'
  items: CodeTaskConfirmItem[]
}

export type CodeTaskListRow = {
  codeTaskId: string
  taskId: string
  displayName: string
  versionLabel: string
  candidateCount: number
  readiness: 'not_ready'
}

export type TaskCenterRow =
  | { kind: 'flow'; task: FlowTaskRecord }
  | { kind: 'code'; codeTask: CodeTaskListRow }

export type PickScanArgs = { request: { op: 'pick_scan'; mode: CodeTaskImportMode } }
export type ConfirmArgs = { request: { op: 'confirm'; scanId: string; itemIds: string[] } }
export type DiscardArgs = { request: { op: 'discard'; scanId: string } }
export type ListArgs = { request: { op: 'list' } }

export const CODE_REVIEW_STATUS_LABEL: Record<CodeTaskReviewStatus, string> = {
  ready: '待登记',
  duplicate: '重复',
  conflict: '冲突',
  unsupported: '不支持',
  invalid: '失败',
}

export const CODE_CONFIRM_STATUS_LABEL: Record<CodeTaskConfirmStatus, string> = {
  registered: '已登记',
  candidate: '已登记为候选',
  duplicate: '重复（未新增）',
  failed: '登记失败',
}

const REVIEW_STATUSES: readonly CodeTaskReviewStatus[] = ['ready', 'duplicate', 'conflict', 'unsupported', 'invalid']
const CONFIRM_STATUSES: readonly CodeTaskConfirmStatus[] = ['registered', 'candidate', 'duplicate', 'failed']

export function codeTaskPickScanArgs(mode: CodeTaskImportMode): PickScanArgs {
  return { request: { op: 'pick_scan', mode } }
}

export function codeTaskConfirmArgs(scanId: string, itemIds: string[]): ConfirmArgs {
  return { request: { op: 'confirm', scanId, itemIds: [...itemIds] } }
}

export function codeTaskDiscardArgs(scanId: string): DiscardArgs {
  return { request: { op: 'discard', scanId } }
}

export function codeTaskListArgs(): ListArgs {
  return { request: { op: 'list' } }
}

export function codeTaskReviewTone(status: CodeTaskReviewStatus): 'neutral' | 'warn' | 'strong' {
  if (status === 'ready') return 'strong'
  if (status === 'conflict' || status === 'invalid') return 'warn'
  return 'neutral'
}

/** Strip local host paths and collapse control whitespace before showing host text. */
export function sanitizeHostText(value: unknown, maxLength = 180): string {
  if (typeof value !== 'string') return ''
  let text = value.replace(/[\r\n\t]+/g, ' ')
  text = text.replace(/(^|[\s(（:：])(?:[A-Za-z]:[\\/]|\\\\|~\/|\/(?:Users|home|root|tmp|var|etc|opt|usr|mnt|private)(?:\/|\b))[^\r\n]*/g, '$1[已隐藏本机路径]')
  text = text.replace(/[A-Za-z]:[\\/][^\r\n]*/g, '[已隐藏本机路径]')
  text = text.replace(/\s+/g, ' ').trim()
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text
}

function asRecord(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
}

function optionalText(raw: unknown, maxLength = 180): string | undefined {
  if (typeof raw !== 'string') return undefined
  const clean = sanitizeHostText(raw, maxLength)
  return clean || undefined
}

function parseReviewItem(raw: unknown): CodeTaskReviewItem | null {
  const item = asRecord(raw)
  if (!item) return null
  const itemId = typeof item.itemId === 'string' ? item.itemId.trim() : ''
  const status = typeof item.status === 'string' && (REVIEW_STATUSES as readonly string[]).includes(item.status)
    ? (item.status as CodeTaskReviewStatus)
    : null
  if (!itemId || !status) return null
  const out: CodeTaskReviewItem = { itemId, status }
  if (typeof item.taskId === 'string' && item.taskId.trim()) out.taskId = sanitizeHostText(item.taskId.trim(), 120)
  const name = optionalText(item.name, 200)
  if (name) out.name = name
  const versionLabel = optionalText(item.versionLabel, 120)
  if (versionLabel) out.versionLabel = versionLabel
  const reason = optionalText(item.reason, 240)
  if (reason) out.reason = reason
  return out
}

export function parsePickScanResult(raw: unknown): CodeTaskPickScanResult | null {
  const obj = asRecord(raw)
  if (!obj) return null
  if (obj.status === 'cancelled') return { status: 'cancelled' }
  if (obj.status !== 'review') return null
  const scanId = typeof obj.scanId === 'string' ? obj.scanId.trim() : ''
  if (!scanId || !Array.isArray(obj.items)) return null
  const items: CodeTaskReviewItem[] = []
  for (const rawItem of obj.items) {
    const item = parseReviewItem(rawItem)
    if (item) items.push(item)
  }
  return { status: 'review', scanId, items }
}

export function parseConfirmResult(raw: unknown): CodeTaskConfirmResult | null {
  const obj = asRecord(raw)
  if (!obj) return null
  if (obj.status !== 'registered' && obj.status !== 'cancelled') return null
  if (!Array.isArray(obj.items)) {
    return obj.status === 'cancelled' ? { status: 'cancelled', items: [] } : null
  }
  const items: CodeTaskConfirmItem[] = []
  for (const rawItem of obj.items) {
    const item = asRecord(rawItem)
    if (!item) continue
    const itemId = typeof item.itemId === 'string' ? item.itemId.trim() : ''
    const status = typeof item.status === 'string' && (CONFIRM_STATUSES as readonly string[]).includes(item.status)
      ? (item.status as CodeTaskConfirmStatus)
      : null
    if (!itemId || !status) continue
    const out: CodeTaskConfirmItem = { itemId, status }
    const reason = optionalText(item.reason, 240)
    if (reason) out.reason = reason
    items.push(out)
  }
  return { status: obj.status, items }
}

export function parseCodeTaskList(raw: unknown): CodeTaskListRow[] | null {
  const obj = asRecord(raw)
  if (!obj || obj.status !== 'ok' || !Array.isArray(obj.tasks)) return null
  const rows: CodeTaskListRow[] = []
  const seen = new Set<string>()
  for (const rawTask of obj.tasks) {
    const task = asRecord(rawTask)
    if (!task) continue
    const codeTaskId = typeof task.codeTaskId === 'string' ? task.codeTaskId.trim() : ''
    const taskId = typeof task.taskId === 'string' ? task.taskId.trim() : ''
    const displayName = optionalText(task.displayName, 200)
    const versionLabel = optionalText(task.versionLabel, 120) ?? ''
    const candidateCount = typeof task.candidateCount === 'number' && Number.isFinite(task.candidateCount)
      ? Math.max(0, Math.trunc(task.candidateCount))
      : null
    if (!codeTaskId || !taskId || !displayName || candidateCount === null || task.readiness !== 'not_ready') continue
    if (seen.has(codeTaskId)) continue
    seen.add(codeTaskId)
    rows.push({
      codeTaskId,
      taskId,
      displayName,
      versionLabel,
      candidateCount,
      readiness: 'not_ready',
    })
  }
  return rows
}

export function filterCodeTasksForLibrary(codeTasks: CodeTaskListRow[], query: string): CodeTaskListRow[] {
  const q = query.trim().toLowerCase()
  if (!q) return codeTasks
  return codeTasks.filter(task =>
    task.displayName.toLowerCase().includes(q) ||
    task.taskId.toLowerCase().includes(q) ||
    task.codeTaskId.toLowerCase().includes(q) ||
    task.versionLabel.toLowerCase().includes(q) ||
    '代码任务'.includes(q)
  )
}

export function buildTaskCenterRows(
  flowTasks: FlowTaskRecord[],
  codeTasks: CodeTaskListRow[],
  groupFilter: string,
  query: string
): TaskCenterRow[] {
  const rows: TaskCenterRow[] = flowTasks.map(task => ({ kind: 'flow', task }))
  if (groupFilter === 'ALL') {
    for (const codeTask of filterCodeTasksForLibrary(codeTasks, query)) {
      rows.push({ kind: 'code', codeTask })
    }
  }
  return rows
}