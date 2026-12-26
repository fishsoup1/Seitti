import type { AgentTurn } from './AiCollectFeed'
import { getProjectFoldersState } from './project-folders.ts'

export type AiSessionStatus = 'idle' | 'running' | 'completed' | 'failed' | 'paused'

export type AiSessionRecord = {
  id: string
  title: string
  url: string
  status: AiSessionStatus
  updatedAt: number
  projectId: string | null
  turns: AgentTurn[]
}

export type AiSessionsState = {
  sessions: AiSessionRecord[]
  activeSessionId: string | null
}

const STORAGE_KEY = 'opensilk:ai-sessions:v1'
const MAX_SESSIONS = 30
const MAX_PERSISTED_ROWS = 10
const MAX_PERSISTED_EVENTS = 40

type Listener = (state: AiSessionsState) => void

const listeners = new Set<Listener>()
let loaded = false
let cachedState: AiSessionsState = { sessions: [], activeSessionId: null }

function getStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage
    }
  } catch {
    return null
  }
  return null
}

export function createAiSessionId(): string {
  return `ais_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
}

export function deriveAiSessionTitle(turns: AgentTurn[]): string {
  const first = turns[0]
  if (!first) return 'AI 采集会话'
  const rawGoal = (first.submittedGoal ?? '').trim()
  const rawUrl = (first.submittedUrl ?? '').trim()
  const withoutUrl = rawGoal.replace(/https?:\/\/\S+/gi, '').trim().replace(/^[\s,，:：\-—]+|[\s,，:：\-—]+$/g, '')
  let candidate = withoutUrl
  if (!candidate && rawUrl) {
    try {
      candidate = new URL(rawUrl).hostname.replace(/^www\./i, '')
    } catch {
      candidate = rawUrl
    }
  }
  if (!candidate) candidate = rawGoal || 'AI 采集会话'
  return candidate.length > 34 ? `${candidate.slice(0, 33)}…` : candidate
}

export function deriveAiSessionStatus(turns: AgentTurn[]): AiSessionStatus {
  const last = turns[turns.length - 1]
  if (!last) return 'idle'
  const st = last.status
  if (st === 'running' || st === 'awaiting_write_confirm') return 'running'
  if (st === 'completed') return 'completed'
  if (st === 'paused_needs_human') return 'paused'
  if (st === 'failed' || st === 'stopped' || st === 'blocked_write_action') return 'failed'
  return 'idle'
}

export function formatSessionRelativeTime(updatedAt: number, now = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((now - updatedAt) / 1000))
  if (diffSec < 60) return '刚刚'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}分钟前`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour}小时前`
  const diffDay = Math.floor(diffHour / 24)
  return `${diffDay}天前`
}

function sanitizeTurn(turn: AgentTurn): AgentTurn {
  return {
    ...turn,
    events: Array.isArray(turn.events) ? turn.events.slice(-MAX_PERSISTED_EVENTS) : [],
    sampleRows: Array.isArray(turn.sampleRows) ? turn.sampleRows.slice(0, MAX_PERSISTED_ROWS) : [],
  }
}

function sanitizeRecord(raw: unknown): AiSessionRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || !r.id.trim()) return null
  const turns = Array.isArray(r.turns) ? (r.turns as AgentTurn[]).map(sanitizeTurn) : []
  if (turns.length === 0) return null
  const updatedAt = typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : Date.now()
  return {
    id: r.id,
    title: typeof r.title === 'string' && r.title.trim() ? r.title.trim() : deriveAiSessionTitle(turns),
    url: typeof r.url === 'string' ? r.url : turns[0]?.submittedUrl ?? '',
    status: deriveAiSessionStatus(turns),
    updatedAt,
    projectId: typeof r.projectId === 'string' && r.projectId.trim() ? r.projectId.trim() : null,
    turns,
  }
}

function loadFromStorage(): AiSessionsState {
  const storage = getStorage()
  if (!storage) return { sessions: [], activeSessionId: null }
  try {
    const raw = storage.getItem(STORAGE_KEY)
    if (!raw) return { sessions: [], activeSessionId: null }
    const parsed = JSON.parse(raw) as { sessions?: unknown; activeSessionId?: unknown }
    const sessions = Array.isArray(parsed.sessions)
      ? parsed.sessions
          .map(sanitizeRecord)
          .filter((item): item is AiSessionRecord => item !== null)
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, MAX_SESSIONS)
      : []
    const activeId =
      typeof parsed.activeSessionId === 'string' && sessions.some(s => s.id === parsed.activeSessionId)
        ? parsed.activeSessionId
        : null
    return { sessions, activeSessionId: activeId }
  } catch {
    return { sessions: [], activeSessionId: null }
  }
}

function ensureLoaded(): AiSessionsState {
  if (!loaded) {
    cachedState = loadFromStorage()
    loaded = true
  }
  return cachedState
}

let persistTimer: ReturnType<typeof setTimeout> | null = null
let unloadBound = false

function flushPendingPersist(): void {
  if (persistTimer) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  const storage = getStorage()
  if (storage) {
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(cachedState))
    } catch {
      // Ignore quota errors
    }
  }
}

function ensureUnloadFlush(): void {
  if (unloadBound || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  unloadBound = true
  window.addEventListener('pagehide', flushPendingPersist)
  window.addEventListener('beforeunload', flushPendingPersist)
}

function saveAndNotify(next: AiSessionsState, options?: { coalesce?: boolean }): void {
  cachedState = next
  loaded = true
  ensureUnloadFlush()
  if (options?.coalesce) {
    if (!persistTimer) {
      persistTimer = setTimeout(() => {
        persistTimer = null
        flushPendingPersist()
      }, 400)
    }
  } else {
    flushPendingPersist()
  }
  for (const listener of listeners) {
    try {
      listener(cachedState)
    } catch {
      // Keep notifying other subscribers
    }
  }
}

export function getAiSessionsState(): AiSessionsState {
  return ensureLoaded()
}

export function subscribeAiSessions(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function activeFolderId(): string | null {
  const state = getProjectFoldersState()
  return state.folders.some(f => f.id === state.activeFolderId) ? state.activeFolderId : null
}

export function upsertAiSession(
  id: string,
  turns: AgentTurn[],
  options?: { projectId?: string | null }
): AiSessionRecord {
  const current = ensureLoaded()
  const existing = current.sessions.find(s => s.id === id)
  const sanitizedTurns = turns.map(sanitizeTurn)
  const projectId =
    options?.projectId !== undefined
      ? options.projectId
      : existing?.projectId ?? activeFolderId()
  const record: AiSessionRecord = {
    id,
    title: deriveAiSessionTitle(sanitizedTurns),
    url: sanitizedTurns[0]?.submittedUrl ?? '',
    status: deriveAiSessionStatus(sanitizedTurns),
    updatedAt: Date.now(),
    projectId: projectId ?? null,
    turns: sanitizedTurns,
  }
  const sessions = [record, ...current.sessions.filter(s => s.id !== id)].slice(0, MAX_SESSIONS)
  const coalesce =
    record.status === 'running' &&
    Boolean(existing) &&
    existing?.status === 'running' &&
    current.activeSessionId === id &&
    sessions.length === current.sessions.length &&
    existing.projectId === record.projectId &&
    existing.title === record.title
  saveAndNotify({ sessions, activeSessionId: id }, { coalesce })
  return record
}

export function assignAiSessionProject(sessionId: string, projectId: string | null): void {
  const current = ensureLoaded()
  if (!current.sessions.some(s => s.id === sessionId)) return
  const sessions = current.sessions.map(s => (s.id === sessionId ? { ...s, projectId } : s))
  saveAndNotify({ sessions, activeSessionId: current.activeSessionId })
}

export function unassignProjectSessions(projectId: string): void {
  const current = ensureLoaded()
  if (!current.sessions.some(s => s.projectId === projectId)) return
  const sessions = current.sessions.map(s => (s.projectId === projectId ? { ...s, projectId: null } : s))
  saveAndNotify({ sessions, activeSessionId: current.activeSessionId })
}

export function selectAiSession(id: string): AiSessionRecord | null {
  const current = ensureLoaded()
  const found = current.sessions.find(s => s.id === id) ?? null
  if (!found) return null
  if (current.activeSessionId !== id) {
    saveAndNotify({ sessions: current.sessions, activeSessionId: id })
  }
  return found
}

export function startNewAiSession(): void {
  const current = ensureLoaded()
  if (current.activeSessionId === null) return
  saveAndNotify({ sessions: current.sessions, activeSessionId: null })
}

export function deleteAiSession(id: string): void {
  const current = ensureLoaded()
  const sessions = current.sessions.filter(s => s.id !== id)
  if (sessions.length === current.sessions.length) return
  const activeSessionId = current.activeSessionId === id ? null : current.activeSessionId
  saveAndNotify({ sessions, activeSessionId })
}

export function resetAiSessionsForTest(): void {
  if (persistTimer) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  const storage = getStorage()
  if (storage) {
    try {
      storage.removeItem(STORAGE_KEY)
    } catch {
      // Ignore
    }
  }
  loaded = false
  cachedState = { sessions: [], activeSessionId: null }
  listeners.clear()
}
