import type {CheckpointEvidenceReceipt} from './ordinary-checkpoint-evidence'

// Mirrors src/ordinary_checkpoint_evidence.rs: KNOWN_STATES and KNOWN_REQUESTS.
const CHECKPOINT_KNOWN_STATES = new Set<string>([
  'draft',
  'running',
  'paused',
  'completed',
  'blocked',
  'failed',
  'stopped',
])
const CHECKPOINT_KNOWN_REQUESTS = new Set<string>(['', 'pause', 'stop'])

export type CheckpointProgress = {
  next: number
  rows: number
  state: string
  request: string
}

export type CheckpointSnapshot = {
  progress: CheckpointProgress | null
  epoch: number
}

export type CheckpointFreshness = 'fresh' | 'stale' | 'unsynced' | 'unknown'

export type CheckpointFreshnessReason =
  | 'matched'
  | 'progress-changed'
  | 'progress-unavailable'
  | 'progress-unknown'
  | 'receipt-unverified'
  | 'counts-mismatch'

export type CheckpointFreshnessAssessment = {
  freshness: CheckpointFreshness
  reason: CheckpointFreshnessReason
}

export type CheckpointProgressFields = {
  next?: unknown
  rows?: unknown
  state?: unknown
  request?: unknown
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function readCheckpointProgress(fields: CheckpointProgressFields): CheckpointProgress | null {
  const {next, rows, state, request} = fields
  if (!isCount(next) || !isCount(rows)) return null
  if (typeof state !== 'string' || !CHECKPOINT_KNOWN_STATES.has(state)) return null
  if (typeof request !== 'string' || !CHECKPOINT_KNOWN_REQUESTS.has(request)) return null
  return {next, rows, state, request}
}

export function checkpointProgressKey(progress: CheckpointProgress | null): string | null {
  return progress
    ? `${progress.state}\u0000${progress.next}\u0000${progress.rows}\u0000${progress.request}`
    : null
}

export function sameCheckpointProgress(
  a: CheckpointProgress | null,
  b: CheckpointProgress | null,
): boolean {
  if (a === null || b === null) return a === b
  return (
    a.next === b.next &&
    a.rows === b.rows &&
    a.state === b.state &&
    a.request === b.request
  )
}

export function checkpointReceiptMatchesProgress(
  receipt: CheckpointEvidenceReceipt,
  progress: CheckpointProgress,
): boolean {
  if (receipt.verification === 'unknown') return false
  return receipt.expectedCommitted === progress.next && receipt.observedRows === progress.rows
}

export function assessCheckpointFreshness(
  clicked: CheckpointSnapshot,
  current: CheckpointSnapshot,
  receipt: CheckpointEvidenceReceipt,
): CheckpointFreshnessAssessment {
  if (clicked.progress === null) return {freshness: 'unknown', reason: 'progress-unknown'}
  if (current.progress === null) return {freshness: 'stale', reason: 'progress-unavailable'}
  if (clicked.epoch !== current.epoch || !sameCheckpointProgress(clicked.progress, current.progress)) {
    return {freshness: 'stale', reason: 'progress-changed'}
  }
  if (receipt.verification === 'unknown') {
    return {freshness: 'unknown', reason: 'receipt-unverified'}
  }
  if (!checkpointReceiptMatchesProgress(receipt, current.progress)) {
    return {freshness: 'unsynced', reason: 'counts-mismatch'}
  }
  return {freshness: 'fresh', reason: 'matched'}
}

export function classifyCheckpointFreshness(
  clicked: CheckpointSnapshot,
  current: CheckpointSnapshot,
  receipt: CheckpointEvidenceReceipt,
): CheckpointFreshness {
  return assessCheckpointFreshness(clicked, current, receipt).freshness
}

export function checkpointPendingProgressChanged(
  clicked: CheckpointSnapshot,
  current: CheckpointSnapshot,
): boolean {
  if (clicked.progress === null) return false
  if (current.progress === null) return true
  return clicked.epoch !== current.epoch || !sameCheckpointProgress(clicked.progress, current.progress)
}

export const CHECKPOINT_PENDING_CHANGED_NOTICE = '本次核验已过期：当前运行进度已变化，本次仅对应旧快照，回执返回后请重新核验。'

export const CHECKPOINT_FRESHNESS_NOTICE: Record<Exclude<CheckpointFreshness, 'fresh'>, string> = {
  stale: '本次核验已过期：当前运行进度已变化，请重新核验。',
  unsynced: '本次核验已过期：旧快照与当前运行进度不一致（未同步），请重新核验。',
  unknown: '无法确认当前运行进度，不能视为当前核验结果，请重新核验。',
}

export const CHECKPOINT_UNKNOWN_RECEIPT_NOTICE = '证据不足，无法确认本次回执与当前进度一致，请重新核验。'

export function checkpointFreshnessNotice(
  freshness: CheckpointFreshness,
  reason?: CheckpointFreshnessReason,
): string {
  if (freshness === 'fresh') return ''
  if (freshness === 'unknown' && reason === 'receipt-unverified') return CHECKPOINT_UNKNOWN_RECEIPT_NOTICE
  return CHECKPOINT_FRESHNESS_NOTICE[freshness]
}

export function checkpointSnapshotTitle(
  baseTitle: string,
  freshness: CheckpointFreshness,
  reason?: CheckpointFreshnessReason,
): string {
  if (freshness === 'fresh') return baseTitle
  if (freshness === 'stale') return `历史快照：${baseTitle}（已过期）`
  if (freshness === 'unsynced') return `历史快照：${baseTitle}（与当前进度未同步）`
  if (reason === 'receipt-unverified') {
    return `历史快照：${baseTitle}（证据不足，无法确认本次回执与当前进度一致）`
  }
  return `历史快照：${baseTitle}（无法确认当前进度）`
}