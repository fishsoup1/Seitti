import { formatCount } from './pagination-utils'
import type { Overview } from './ordinary-task-overview'

export const MAX_RECENT_RUNS = 10
export const MAX_SPEED_SAMPLE_AGE_MS = 6000

export type StatusTone = 'ok' | 'run' | 'warn' | 'bad' | 'idle' | 'unknown'

export type TaskMonitorRun = {
  id: string
  at: number | null
  state: string
  statusLabel: string
  tone: StatusTone
  rows: number | null
  reason: string
  kind: 'ordinary' | 'flow'
}

export type TaskMonitorHistory = {
  state: 'unavailable' | 'empty' | 'ready'
  runs: TaskMonitorRun[]
}

export type TaskMonitorStatus = {
  key: 'running' | 'paused' | 'failed' | 'blocked' | 'completed' | 'stopped' | 'not-run' | 'waiting' | 'unknown'
  label: string
  tone: StatusTone
  filter: 'running' | 'failed' | null
}

export type LiveSpeedSample = {
  taskId: string
  runId: string
  at: number
  rows: number
}

export type TaskSiteIdentity = {
  domain: string | null
  key: string
  displayDomain: string
}

export const UNAVAILABLE_HISTORY: TaskMonitorHistory = { state: 'unavailable', runs: [] }
export const EMPTY_HISTORY: TaskMonitorHistory = { state: 'empty', runs: [] }

const UNKNOWN_STATUS: TaskMonitorStatus = { key: 'unknown', label: '未知', tone: 'unknown', filter: null }
const NOT_RUN_STATUS: TaskMonitorStatus = { key: 'not-run', label: '未运行', tone: 'idle', filter: null }

export function statusFromState(state?: string | null): TaskMonitorStatus {
  const s = (state ?? '').trim().toLowerCase()
  if (s === 'running' || s === 'starting' || s === 'in_progress') {
    return { key: 'running', label: '运行中', tone: 'run', filter: 'running' }
  }
  if (s === 'paused' || s === 'manual_pause') {
    return { key: 'paused', label: '已暂停', tone: 'warn', filter: null }
  }
  if (s === 'failed' || s === 'error') {
    return { key: 'failed', label: '失败', tone: 'bad', filter: 'failed' }
  }
  if (s === 'blocked') {
    return { key: 'blocked', label: '受阻', tone: 'bad', filter: 'failed' }
  }
  if (s === 'completed' || s === 'success' || s === 'done') {
    return { key: 'completed', label: '已完成', tone: 'ok', filter: null }
  }
  if (s === 'stopped' || s === 'cancelled' || s === 'canceled' || s === 'aborted') {
    return { key: 'stopped', label: '已停止', tone: 'idle', filter: null }
  }
  if (s === 'waiting' || s === 'queued' || s === 'pending' || s === 'scheduled' || s === 'draft') {
    return { key: 'waiting', label: s === 'draft' ? '草稿' : '等待中', tone: 'idle', filter: null }
  }
  return UNKNOWN_STATUS
}

function isKnownRunState(state: string): boolean {
  return statusFromState(state).key !== 'unknown'
}

export function runStatusMeta(state: unknown): { label: string; tone: StatusTone } {
  const raw = typeof state === 'string' ? state.trim() : ''
  const status = statusFromState(raw)
  if (status.key === 'unknown' && raw) {
    return { label: `未知（${raw.slice(0, 24)}）`, tone: 'unknown' }
  }
  return { label: status.label, tone: status.tone }
}

export function deriveOrdinaryStatus(own?: Overview | null): TaskMonitorStatus {
  if (!own) return UNKNOWN_STATUS
  if (own.active > 0 || own.latest === 'running') {
    return { key: 'running', label: '运行中', tone: 'run', filter: 'running' }
  }
  if (own.paused > 0 || own.latest === 'paused') {
    return { key: 'paused', label: '已暂停', tone: 'warn', filter: null }
  }
  if (own.latest) return statusFromState(own.latest)
  if (own.runs === 0) return NOT_RUN_STATUS
  return UNKNOWN_STATUS
}

export function deriveFlowStatus(
  task: { lastRunStatus?: string | null; totalRuns?: number | null },
  live?: { taskId?: string | null; status: 'running' | 'paused' | 'idle' },
  taskId?: string,
  history?: TaskMonitorHistory,
): TaskMonitorStatus {
  if (live?.taskId && live.taskId === taskId) {
    if (live.status === 'running') return { key: 'running', label: '运行中', tone: 'run', filter: 'running' }
    if (live.status === 'paused') return { key: 'paused', label: '已暂停', tone: 'warn', filter: null }
  }
  // History is fetched from the host. An unavailable history (offline, refresh failure
  // or an unverified reply) must never fall back to persisted metadata or "未运行".
  if (history) {
    if (history.state === 'unavailable') return UNKNOWN_STATUS
    if (history.state === 'ready' && history.runs.length) {
      return statusFromState(history.runs[history.runs.length - 1]!.state)
    }
    if (history.state === 'empty') return NOT_RUN_STATUS
    return UNKNOWN_STATUS
  }
  const raw = typeof task.lastRunStatus === 'string' ? task.lastRunStatus.trim() : ''
  if (raw) return statusFromState(raw)
  if (task.totalRuns === 0) return NOT_RUN_STATUS
  return UNKNOWN_STATUS
}

export function safeHttpDomain(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text || text.length > 2048) return null
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  let host = url.hostname.toLowerCase().replace(/\.$/, '')
  if (host.startsWith('www.')) host = host.slice(4)
  if (!host || /[\s/\\?#@]/.test(host)) return null
  return host
}

export function taskSiteIdentity(task: {
  id: string
  urls?: readonly string[]
  doc?: { root?: { url?: string } }
}): TaskSiteIdentity {
  const candidates: unknown[] = [...(task.urls ?? []), task.doc?.root?.url]
  for (const candidate of candidates) {
    const domain = safeHttpDomain(candidate)
    if (domain) return { domain, key: `site:${domain}`, displayDomain: domain }
  }
  return { domain: null, key: `task:${task.id}`, displayDomain: '暂无可用域名' }
}

function epochMs(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  const ms = Math.round(value > 0 && value < 1e11 ? value * 1000 : value)
  return Number.isFinite(ms) && !Number.isNaN(new Date(ms).getTime()) ? ms : null
}

function isoMs(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function safeNonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

export function selectRecentRuns<T extends { id: string; at: number | null }>(runs: readonly T[]): T[] {
  const seen = new Set<string>()
  const unique: Array<{ run: T; index: number }> = []
  runs.forEach((run, index) => {
    if (seen.has(run.id)) return
    seen.add(run.id)
    unique.push({ run, index })
  })
  unique.sort((a, b) => {
    if (a.run.at === null && b.run.at !== null) return -1
    if (a.run.at !== null && b.run.at === null) return 1
    if (a.run.at !== null && b.run.at !== null && a.run.at !== b.run.at) return a.run.at - b.run.at
    return a.index - b.index
  })
  return unique.slice(-MAX_RECENT_RUNS).map(item => item.run)
}

export function normalizeOrdinaryRecent(raw: unknown): TaskMonitorHistory {
  if (!Array.isArray(raw)) return UNAVAILABLE_HISTORY
  if (raw.length === 0) return EMPTY_HISTORY
  const runs: TaskMonitorRun[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') return UNAVAILABLE_HISTORY
    const row = item as Record<string, unknown>
    const id = typeof row.id === 'string' ? row.id.trim() : ''
    const state = typeof row.state === 'string' ? row.state.trim() : ''
    const rows = safeNonNegativeInt(row.rows)
    const at = epochMs(row.updated)
    const reason = typeof row.reason === 'string' ? row.reason : row.reason === undefined ? '' : null
    if (!id || id.length > 160 || !state || !isKnownRunState(state) || rows === null || at === null || reason === null) {
      return UNAVAILABLE_HISTORY
    }
    const meta = runStatusMeta(state)
    runs.push({ id, at, state, statusLabel: meta.label, tone: meta.tone, rows, reason, kind: 'ordinary' })
  }
  const recent = selectRecentRuns(runs)
  return recent.length ? { state: 'ready', runs: recent } : EMPTY_HISTORY
}

export function ordinaryHistory(own?: Overview | null): TaskMonitorHistory {
  if (!own || own.recent === undefined || own.recent === null) return UNAVAILABLE_HISTORY
  return normalizeOrdinaryRecent(own.recent)
}

export function normalizeFlowHistory(raw: unknown, order: 'chronological' | 'newest-first' = 'chronological'): TaskMonitorHistory {
  let list: unknown[] | null = null
  if (Array.isArray(raw)) list = raw
  else if (raw && typeof raw === 'object' && Array.isArray((raw as { runs?: unknown }).runs)) {
    list = (raw as { runs: unknown[] }).runs
  }
  if (!list) return UNAVAILABLE_HISTORY
  if (list.length === 0) return EMPTY_HISTORY
  const ordered = order === 'newest-first' ? [...list].reverse() : list
  const runs: TaskMonitorRun[] = []
  for (const item of ordered) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const id = typeof row.id === 'string' ? row.id.trim() : ''
    const state = typeof row.status === 'string' ? row.status.trim() : ''
    const at = isoMs(row.startedAt ?? row.started_at)
    // A run without a real id, recognised status or verifiable start time never becomes a cell.
    if (!id || id.length > 160 || !state || !isKnownRunState(state) || at === null) continue
    const meta = runStatusMeta(state)
    const rawRows = row.itemCount ?? row.item_count
    const rows = safeNonNegativeInt(rawRows)
    const warning = row.warningText ?? row.warning_text
    const reason = typeof warning === 'string' ? warning : ''
    runs.push({ id, at, state, statusLabel: meta.label, tone: meta.tone, rows, reason, kind: 'flow' })
  }
  if (!runs.length) return UNAVAILABLE_HISTORY
  const recent = selectRecentRuns(runs)
  return recent.length ? { state: 'ready', runs: recent } : EMPTY_HISTORY
}

export function normalizeFlowBatchReply(reply: unknown, taskId: string): TaskMonitorHistory {
  if (!reply || typeof reply !== 'object') return UNAVAILABLE_HISTORY
  const byTask = (reply as { byTask?: unknown }).byTask
  if (!byTask || typeof byTask !== 'object' || Array.isArray(byTask)) return UNAVAILABLE_HISTORY
  if (!Object.prototype.hasOwnProperty.call(byTask, taskId)) return UNAVAILABLE_HISTORY
  return normalizeFlowHistory((byTask as Record<string, unknown>)[taskId], 'chronological')
}

export function capturedCount(
  ordinary: boolean,
  own: Overview | undefined,
  flowTotalCaptured?: number | null,
  flowHasReceipt = false,
): number | null {
  if (ordinary) {
    if (!own) return null
    const captured = safeNonNegativeInt(own.captured)
    if (captured === null) return null
    const hasRunReceipt = own.runs > 0 || (Array.isArray(own.recent) && own.recent.length > 0)
    // Zero with no recorded run is not a measured result; a real run receipt may legitimately report 0.
    if (captured === 0 && !hasRunReceipt) return null
    return captured
  }
  const total = safeNonNegativeInt(flowTotalCaptured)
  if (total === null) return null
  if (total === 0 && !flowHasReceipt) return null
  return total
}

export function currentSpeedFromSamples(
  samples: readonly LiveSpeedSample[] | null | undefined,
  live: { taskId?: string | null; runId?: string | null; status: 'running' | 'paused' | 'idle' },
  now: number = Date.now(),
): number | null {
  if (!samples || live.status !== 'running' || !live.taskId || !live.runId) return null
  if (!Number.isFinite(now)) return null
  const same = samples
    .filter(sample =>
      sample.taskId === live.taskId &&
      sample.runId === live.runId &&
      Number.isFinite(sample.at) &&
      sample.at <= now &&
      now - sample.at <= MAX_SPEED_SAMPLE_AGE_MS &&
      Number.isSafeInteger(sample.rows) &&
      sample.rows >= 0
    )
    .sort((a, b) => a.at - b.at)
  if (same.length < 2) return null
  const before = same[same.length - 2]!
  const after = same[same.length - 1]!
  const seconds = (after.at - before.at) / 1000
  const rows = after.rows - before.rows
  if (!(seconds > 0) || rows < 0) return null
  const perMinute = (rows / seconds) * 60
  return Number.isFinite(perMinute) ? perMinute : null
}

export function formatRunTimestamp(at: number | null, fallback = '时间未知'): string {
  if (at === null || !Number.isFinite(at)) return fallback
  const d = new Date(at)
  if (Number.isNaN(d.getTime())) return fallback
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export function formatCapturedCount(value: number | null): string {
  return value === null ? '—' : formatCount(value)
}

export function formatSpeed(value: number | null): string {
  return value === null || !Number.isFinite(value) || value < 0 ? '—' : `${value.toFixed(1)} 条/分钟`
}

export function runDescription(run: TaskMonitorRun): string {
  const parts = [`运行 ${run.id}`, formatRunTimestamp(run.at), run.statusLabel]
  if (run.rows !== null) parts.push(`${formatCount(run.rows)} 条`)
  if (run.reason) parts.push(`原因：${run.reason}`)
  return parts.join(' · ')
}

export function failedReason(history: TaskMonitorHistory): string {
  for (let i = history.runs.length - 1; i >= 0; i -= 1) {
    const run = history.runs[i]!
    if (run.tone === 'bad') return run.reason || run.statusLabel
  }
  return '运行失败'
}