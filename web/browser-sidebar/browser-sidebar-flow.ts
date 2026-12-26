// Pure, bounded projections for current-chat flow and run summaries.
// Raw turns, run IDs, selectors, values and events never leave this helper.

export const FLOW_TURN_LIMIT = 50
export const FLOW_DIFF_LIMIT = 200
export const RUN_HISTORY_LIMIT = 6
export const PUBLIC_GENERATION_MAX_DIGITS = 16
const TARGET_MAX_CHARS = 2048
const VALUE_MAX_CHARS = 8192
const RUN_ID_MAX_CHARS = 512
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
const CANONICAL_GENERATION = /^(?:0|[1-9][0-9]*)$/

export type FlowTurnDiffLike = {
  target: string
  before: string
  after: string
}

// Structural boundary for a real local turn. Events are accepted structurally for
// caller compatibility but are never read by the digest.
export type FlowTurnLike = {
  id?: unknown
  mode: 'compile' | 'repair'
  runId: string | null
  status: string
  stepsUsed: number
  conversationPreview?: boolean
  events?: readonly unknown[]
  diffs?: readonly FlowTurnDiffLike[]
}

export type FlowChangeSummary = {
  inspectedRepairTurns: number
  changedRepairTurns: number
  affectedTargets: number
  setCount: number
  replacedCount: number
  clearedCount: number
  partial: boolean
}

export type RunStatus = 'running' | 'awaiting_write_confirm' | 'paused_needs_human' | 'completed' | 'stopped' | 'failed' | 'unknown'

export type RunRecordSummary = {
  ordinal: number
  status: RunStatus
  stepsUsed: number | null
}

export type RunHistorySummary = {
  total: number
  recent: readonly RunRecordSummary[]
  partial: boolean
}

export type ChatFlowScope = {
  turnsTotal: number
  turnsScanned: number
}

export type ChatFlowDigest = {
  generation: string | null
  flow: FlowChangeSummary
  runs: RunHistorySummary
  scope: ChatFlowScope
}

export type RunStatusTone = 'neutral' | 'ok' | 'warn' | 'error'

export const RUN_STATUS_VIEW: Readonly<Record<RunStatus, {label: string; tone: RunStatusTone}>> = {
  running: {label: '运行中', tone: 'neutral'},
  awaiting_write_confirm: {label: '等待写入确认', tone: 'warn'},
  paused_needs_human: {label: '等待人工处理', tone: 'warn'},
  completed: {label: '已完成', tone: 'ok'},
  stopped: {label: '已停止', tone: 'neutral'},
  failed: {label: '已失败', tone: 'error'},
  unknown: {label: '未知状态', tone: 'neutral'},
}

export function runStatusView(status: RunStatus): {label: string; tone: RunStatusTone} {
  return RUN_STATUS_VIEW[status] ?? RUN_STATUS_VIEW.unknown
}

// The parent passes String(browserGeneration). Only a canonical nonnegative
// decimal integer is a usable public generation identity; anything else is unbound.
export function publicGenerationFor(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > PUBLIC_GENERATION_MAX_DIGITS) return null
  if (!CANONICAL_GENERATION.test(raw)) return null
  return Number.isSafeInteger(Number(raw)) ? raw : null
}

// A summary is visible only for a real, still-current generation. Two absent
// generations never match each other.
export function currentFlowDigest(
  digest: ChatFlowDigest | null | undefined,
  sessionKey: string | null | undefined,
): ChatFlowDigest | null {
  const generation = publicGenerationFor(sessionKey)
  if (!digest || generation === null) return null
  return digest.generation === generation ? digest : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function turnDisposition(value: unknown): 'include' | 'preview' | 'invalid' {
  if (!isRecord(value)) return 'invalid'
  const preview = value.conversationPreview
  if (typeof preview !== 'undefined' && typeof preview !== 'boolean') return 'invalid'
  if (preview === true) return 'preview'
  if (value.mode !== 'compile' && value.mode !== 'repair') return 'invalid'
  return 'include'
}

function mapRunStatus(raw: unknown): RunStatus {
  if (
    raw === 'running' ||
    raw === 'awaiting_write_confirm' ||
    raw === 'paused_needs_human' ||
    raw === 'completed' ||
    raw === 'stopped' ||
    raw === 'failed'
  ) return raw
  return 'unknown'
}

function validRunId(raw: unknown): raw is string {
  return typeof raw === 'string' && raw.length > 0 && raw.length <= RUN_ID_MAX_CHARS &&
    raw.trim() === raw && !CONTROL_CHARS.test(raw)
}

function mapSteps(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : null
}

export function summarizeChatFlow(
  turns: readonly FlowTurnLike[] | null | undefined,
  generation: string | null | undefined,
): ChatFlowDigest {
  const boundGeneration = publicGenerationFor(generation)
  const noFlow = (): FlowChangeSummary => ({
    inspectedRepairTurns: 0,
    changedRepairTurns: 0,
    affectedTargets: 0,
    setCount: 0,
    replacedCount: 0,
    clearedCount: 0,
    partial: false,
  })
  if (!Array.isArray(turns) || turns.length === 0) {
    return {
      generation: boundGeneration,
      flow: noFlow(),
      runs: {total: 0, recent: [], partial: false},
      scope: {turnsTotal: 0, turnsScanned: 0},
    }
  }

  const turnsTotal = turns.length
  const start = Math.max(0, turnsTotal - FLOW_TURN_LIMIT)
  const turnsScanned = turnsTotal - start
  const capped = start > 0
  let flowPartial = capped
  let runsPartial = capped
  let inspectedRepairTurns = 0
  let changedRepairTurns = 0
  let setCount = 0
  let replacedCount = 0
  let clearedCount = 0
  // Ephemeral exact-equality sets/maps only; raw strings stay inside this call.
  const targets = new Set<string>()
  const runEntries = new Map<string, {status: RunStatus; stepsUsed: number | null}>()

  for (let i = start; i < turnsTotal; i++) {
    let disposition: 'include' | 'preview' | 'invalid'
    try {
      disposition = turnDisposition(turns[i])
    } catch {
      flowPartial = true
      runsPartial = true
      continue
    }
    if (disposition === 'preview') continue
    if (disposition === 'invalid') {
      flowPartial = true
      runsPartial = true
      continue
    }
    const turn = turns[i] as unknown as Record<string, unknown>

    try {
      const rawRunId = turn.runId
      if (rawRunId !== null && typeof rawRunId !== 'undefined' && rawRunId !== '') {
        if (!validRunId(rawRunId)) {
          runsPartial = true
        } else {
          runEntries.set(rawRunId, {
            status: mapRunStatus(turn.status),
            stepsUsed: mapSteps(turn.stepsUsed),
          })
        }
      }
    } catch {
      runsPartial = true
    }

    if (turn.mode !== 'repair') continue
    try {
      const diffs = turn.diffs
      if (!Array.isArray(diffs)) {
        flowPartial = true
        continue
      }
      inspectedRepairTurns += 1
      let changed = false
      if (diffs.length > FLOW_DIFF_LIMIT) flowPartial = true
      const limit = Math.min(diffs.length, FLOW_DIFF_LIMIT)
      for (let j = 0; j < limit; j++) {
        const diff = diffs[j]
        if (
          !isRecord(diff) ||
          typeof diff.target !== 'string' || diff.target.length === 0 || diff.target.length > TARGET_MAX_CHARS ||
          typeof diff.before !== 'string' || diff.before.length > VALUE_MAX_CHARS ||
          typeof diff.after !== 'string' || diff.after.length > VALUE_MAX_CHARS
        ) {
          flowPartial = true
          continue
        }
        const before = diff.before
        const after = diff.after
        if (before === after) continue
        const hadBefore = before.length > 0
        const hasAfter = after.length > 0
        if (!hadBefore && !hasAfter) continue
        changed = true
        if (!hadBefore) setCount += 1
        else if (!hasAfter) clearedCount += 1
        else replacedCount += 1
        targets.add(diff.target)
      }
      if (changed) changedRepairTurns += 1
    } catch {
      flowPartial = true
    }
  }

  const entries = Array.from(runEntries.values())
  const numbered = entries.map((entry, index) => ({...entry, ordinal: index + 1}))
  const recent = numbered.slice(Math.max(0, numbered.length - RUN_HISTORY_LIMIT)).reverse()

  return {
    generation: boundGeneration,
    flow: {
      inspectedRepairTurns,
      changedRepairTurns,
      affectedTargets: targets.size,
      setCount,
      replacedCount,
      clearedCount,
      partial: flowPartial,
    },
    runs: {
      total: entries.length,
      recent,
      partial: runsPartial,
    },
    scope: {
      turnsTotal,
      turnsScanned,
    },
  }
}