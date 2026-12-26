export type StopPurpose = 'explicit' | 'steer'
export type StopPhase = 'pending' | 'landed' | null
export type StopAckState = 'pending' | 'accepted' | 'rejected'

export type EphemeralPromptRecord = {
  sessionId: string
  rawPrompt: string
}

export type StopIntent = {
  requestId: string
  sessionId: string | null
  turnId: string
  runId: string
  generation: number
  purpose: StopPurpose
  ackState: StopAckState
  terminalStatus: string | null
  uncertain: boolean
  recheckInFlight: boolean
  rawPrompt: string
  restoreEligibleAtRequest: boolean
  editorRevisionAtRequest: number
  queuedAtRequest: boolean
  steerReplacement: string | null
}

export type RestorePromptCheck = {
  intent: StopIntent
  activeSessionId: string | null
  currentGeneration: number
  turn: { id: string; runId: string | null; status: string } | null | undefined
  editorText: string
  editorRevision: number
  queuedPrompt: string | null
  restorePromptOnStop: boolean
  ephemeral: EphemeralPromptRecord | null | undefined
}

export const TERMINAL_RUN_STATUSES = [
  'completed',
  'failed',
  'stopped',
  'blocked_write_action',
  'paused_needs_human',
] as const

export function isTerminalRunStatus(status: string): boolean {
  return (TERMINAL_RUN_STATUSES as ReadonlyArray<string>).includes(status)
}

/** A recheck may release an uncertain stop guard only on a verified non-paused terminal. */
export function isVerifiedStopRecoveryTerminal(status: string): boolean {
  return status === 'stopped' || status === 'completed' || status === 'failed' || status === 'blocked_write_action'
}

export function isAcceptedStopAck(response: unknown, runId: string): boolean {
  if (!response || typeof response !== 'object' || Array.isArray(response)) return false
  const value = response as Record<string, unknown>
  return value.ok === true && value.runId === runId && value.action === 'stop'
}

export function canRestorePromptOnStop({
  intent,
  activeSessionId,
  currentGeneration,
  turn,
  editorText,
  editorRevision,
  queuedPrompt,
  restorePromptOnStop,
  ephemeral,
}: RestorePromptCheck): boolean {
  return (
    intent.purpose === 'explicit' &&
    intent.ackState === 'accepted' &&
    intent.terminalStatus === 'stopped' &&
    !intent.uncertain &&
    intent.restoreEligibleAtRequest &&
    !intent.queuedAtRequest &&
    intent.rawPrompt.trim() !== '' &&
    restorePromptOnStop === true &&
    activeSessionId === intent.sessionId &&
    currentGeneration === intent.generation &&
    turn?.id === intent.turnId &&
    turn.runId === intent.runId &&
    turn.status === 'stopped' &&
    ephemeral?.sessionId === intent.sessionId &&
    ephemeral.rawPrompt === intent.rawPrompt &&
    editorText === '' &&
    editorRevision === intent.editorRevisionAtRequest &&
    queuedPrompt === null
  )
}