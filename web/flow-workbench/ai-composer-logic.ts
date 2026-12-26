import { useEffect, useRef, useState } from 'react'
import type { WorkflowDocV2 } from './dsl'
import { buildJsonApiFlowV2, parseHarJsonApiEntries } from './json-api-har'
import type { HarJsonEntryCandidate } from './json-api-har'
import type { CommandTriggerKind } from './AiComposerMenu'
import {
  DEFAULT_PERMISSION_MODE,
  PERMISSION_MODE_LIST,
  getPermissionModeMeta,
  isPermissionMode,
  normalizePermissionMode,
} from './permission-modes'
import type { PermissionMode, PermissionModeMeta } from './permission-modes'

export type { PermissionMode, PermissionModeMeta }
export { DEFAULT_PERMISSION_MODE, PERMISSION_MODE_LIST, getPermissionModeMeta, isPermissionMode, normalizePermissionMode }

export type ComposerTrigger = {
  kind: CommandTriggerKind
  query: string
  rangeStart: number
  rangeEnd: number
}

export type EngineChoice = 'auto' | 'playwright' | 'scrapy'
export type ReasoningLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'
export type ServiceTier = 'standard' | 'fast'
export type ExecutionMode = 'compile' | 'repair'

export type ComposerAttachment =
  | {
      id: string
      kind: 'har'
      name: string
      sizeBytes: number
      candidates: HarJsonEntryCandidate[]
    }
  | {
      id: string
      kind: 'html'
      name: string
      sizeBytes: number
      html: string
    }
  | {
      id: string
      kind: 'text'
      name: string
      sizeBytes: number
      text: string
      extractedUrls: string[]
    }
  | {
      id: string
      kind: 'task'
      name: string
      taskId: string
      url: string
      doc: WorkflowDocV2
    }

export const REASONING_OPTIONS: Array<{
  id: ReasoningLevel
  label: string
  description: string
  isDefault?: boolean
}> = [
  { id: 'low', label: 'Low', description: '最低延迟与 Token 消耗，适合规则清晰的列表页', isDefault: true },
  { id: 'medium', label: 'Medium', description: '速度与选择器稳健度均衡，适合绝大多数采集任务' },
  { id: 'high', label: 'High', description: '加强复杂 DOM 结构、动态分页与字段清洗推理' },
  { id: 'xhigh', label: 'Extra High', description: '多步骤页面交互与嵌套详情页深度分析' },
  { id: 'max', label: 'Max', description: '最大推理预算，用于复杂 SPA 与多分支采集规划' },
  { id: 'ultra', label: 'Ultra', description: '极限深度分析，适合疑难失效规则全面自愈诊断' },
]

export function stepReasoningLevel(current: ReasoningLevel, direction: 1 | -1): ReasoningLevel {
  const idx = REASONING_OPTIONS.findIndex(o => o.id === current)
  const base = idx >= 0 ? idx : 1
  const next = (base + direction + REASONING_OPTIONS.length) % REASONING_OPTIONS.length
  return REASONING_OPTIONS[next]?.id ?? current
}

export function extractUrlFromText(text: string): string {
  const match = text.match(/https?:\/\/[^\s"'<>，。；、）)]+/i)
  return match ? match[0] : ''
}

export function extractAllUrls(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s"'<>，。；、）)]+/gi) ?? []
  return Array.from(new Set(matches)).slice(0, 50)
}

export function detectComposerTrigger(text: string, caret: number): ComposerTrigger | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length))
  const before = text.slice(0, safeCaret)
  const m = before.match(/(?:^|\s)([@$/])([^\s@$/]*)$/)
  if (!m) return null
  const kind = m[1] as CommandTriggerKind
  const query = m[2] ?? ''
  const rangeStart = before.length - query.length - 1
  return { kind, query, rangeStart, rangeEnd: safeCaret }
}

const sameTrigger = (a: ComposerTrigger | null, b: ComposerTrigger | null): boolean =>
  a !== null && b !== null && a.kind === b.kind && a.rangeStart === b.rangeStart

/** Mirrors t3code's `useComposerTriggerState`: Escape dismisses that exact trigger range until edited away. */
export function useComposerTriggerState() {
  const [trigger, setActive] = useState<ComposerTrigger | null>(null)
  const activeRef = useRef<ComposerTrigger | null>(null)
  const dismissedRef = useRef<ComposerTrigger | null>(null)

  const activate = (next: ComposerTrigger | null) => {
    activeRef.current = next
    setActive(next)
  }

  const onEdit = (candidate: ComposerTrigger | null) => {
    if (sameTrigger(dismissedRef.current, candidate)) {
      activate(null)
      return
    }
    dismissedRef.current = null
    activate(candidate)
  }

  const onCaretMove = (candidate: ComposerTrigger | null) => {
    if (!sameTrigger(dismissedRef.current, candidate)) {
      dismissedRef.current = null
    }
    activate(sameTrigger(activeRef.current, candidate) ? candidate : null)
  }

  const dismiss = (candidate: ComposerTrigger | null) => {
    dismissedRef.current = candidate ?? activeRef.current
    activate(null)
  }

  const openManual = (kind: CommandTriggerKind) => {
    dismissedRef.current = null
    if (activeRef.current && activeRef.current.kind === kind && activeRef.current.rangeStart < 0) {
      activate(null)
      return
    }
    activate({ kind, query: '', rangeStart: -1, rangeEnd: -1 })
  }

  return { trigger, onEdit, onCaretMove, dismiss, openManual, close: () => activate(null) }
}

export function parseAttachmentText(filename: string, rawText: string): ComposerAttachment {
  const id = `att_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
  const lower = filename.toLowerCase()
  const sizeBytes = new TextEncoder().encode(rawText).length

  if (lower.endsWith('.har') || (rawText.trimStart().startsWith('{') && rawText.includes('"entries"'))) {
    try {
      const candidates = parseHarJsonApiEntries(rawText)
      if (candidates.length > 0) {
        return { id, kind: 'har', name: filename, sizeBytes, candidates }
      }
    } catch {
      // fall through
    }
  }

  if (
    lower.endsWith('.html') ||
    lower.endsWith('.htm') ||
    /<!doctype\s+html|<html\b|<body\b|<table\b|<article\b/i.test(rawText.slice(0, 800))
  ) {
    return { id, kind: 'html', name: filename, sizeBytes, html: rawText.slice(0, 512 * 1024) }
  }

  return {
    id,
    kind: 'text',
    name: filename,
    sizeBytes,
    text: rawText.slice(0, 32_000),
    extractedUrls: extractAllUrls(rawText),
  }
}

export function compileHarCandidateToFlow(candidate: HarJsonEntryCandidate, nameHint?: string): WorkflowDocV2 {
  return buildJsonApiFlowV2({
    name: nameHint || `HAR 接口采集 (${candidate.itemsPath})`,
    url: candidate.url,
    itemsPath: candidate.itemsPath,
    fields: candidate.fields,
    maxPages: 3,
  })
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

// Persistent Preferences, Draft Auto-Save & Prompt Stash (t3code composerDraftStore + promptStashStore)
const FAVORITES_KEY = 'opensilk.ai.favoriteModels.v1'
const DRAFT_KEY = 'opensilk.ai.composerDraft.v1'
const STASH_KEY = 'opensilk.ai.promptStash.v1'

export type ComposerDraftPrefs = {
  goal: string
  engineHint: EngineChoice
  reasoning: ReasoningLevel
  serviceTier: ServiceTier
  permissionMode: PermissionMode
  mode: ExecutionMode
  autoMatchSkills: boolean
}

export type PromptStashEntry = {
  id: string
  prompt: string
  attachmentNames: string[]
  createdAt: number
}

export function loadFavoriteModels(): string[] {
  try {
    const raw = window.localStorage.getItem(FAVORITES_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

export function saveFavoriteModels(keys: string[]): void {
  try {
    window.localStorage.setItem(FAVORITES_KEY, JSON.stringify(Array.from(new Set(keys))))
  } catch {
    // ignore
  }
}

export function loadComposerDraft(): Partial<ComposerDraftPrefs> {
  try {
    const raw = window.localStorage.getItem(DRAFT_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Partial<ComposerDraftPrefs>
    if (!parsed || typeof parsed !== 'object') return {}
    if (parsed.permissionMode !== undefined) {
      parsed.permissionMode = normalizePermissionMode(parsed.permissionMode)
    }
    return parsed
  } catch {
    return {}
  }
}

export function saveComposerDraft(draft: ComposerDraftPrefs): void {
  try {
    window.localStorage.setItem(DRAFT_KEY, JSON.stringify(draft))
  } catch {
    // ignore
  }
}

export function loadPromptStash(): PromptStashEntry[] {
  try {
    const raw = window.localStorage.getItem(STASH_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.slice(0, 20) : []
  } catch {
    return []
  }
}

export function savePromptStash(entries: PromptStashEntry[]): void {
  try {
    window.localStorage.setItem(STASH_KEY, JSON.stringify(entries.slice(0, 20)))
  } catch {
    // ignore
  }
}

// ============================================================================
// Voice Dictation + Live Web Audio Level Meter (mirrors t3code voiceInputSession)
// ============================================================================

export type VoicePhase = 'idle' | 'preparing' | 'recording' | 'transcribing' | 'error'
export type VoiceErrorCode =
  | 'no-speech'
  | 'microphone-blocked'
  | 'microphone-missing'
  | 'unavailable'
  | 'transcription-failed'
  | 'interrupted'

type SpeechRecLike = {
  lang: string
  interimResults: boolean
  continuous: boolean
  onstart?: (() => void) | null
  onresult: ((ev: { results?: ArrayLike<ArrayLike<{ transcript?: string }>> }) => void) | null
  onerror: ((ev: { error?: string }) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort?: () => void
}

const LEVEL_HISTORY_SIZE = 64

export function useVoiceDictation(onTranscript: (text: string, autoSubmit: boolean) => void) {
  const [phase, setPhase] = useState<VoicePhase>('idle')
  const [errorCode, setErrorCode] = useState<VoiceErrorCode | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const recRef = useRef<SpeechRecLike | null>(null)
  const discardedRef = useRef(false)
  const autoSubmitRef = useRef(false)
  const gotResultRef = useRef(false)
  const onTranscriptRef = useRef(onTranscript)
  onTranscriptRef.current = onTranscript

  const levelHistoryRef = useRef<Float32Array>(new Float32Array(LEVEL_HISTORY_SIZE))
  const listenersRef = useRef<Set<() => void>>(new Set())
  const audioCleanupRef = useRef<(() => void) | null>(null)

  const stopAudioMeter = () => {
    audioCleanupRef.current?.()
    audioCleanupRef.current = null
    levelHistoryRef.current.fill(0)
  }

  const startAudioMeter = () => {
    stopAudioMeter()
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return
    const AudioCtx =
      typeof window !== 'undefined'
        ? ((window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext })
            .AudioContext ??
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
        : undefined
    if (!AudioCtx) return

    let cancelled = false
    let rafId = 0
    let stream: MediaStream | null = null
    let ctx: AudioContext | null = null

    audioCleanupRef.current = () => {
      cancelled = true
      if (rafId) cancelAnimationFrame(rafId)
      stream?.getTracks().forEach(t => t.stop())
      void ctx?.close().catch(() => {})
    }

    void navigator.mediaDevices
      .getUserMedia({ audio: true })
      .then(s => {
        if (cancelled) {
          s.getTracks().forEach(t => t.stop())
          return
        }
        stream = s
        ctx = new AudioCtx()
        const src = ctx.createMediaStreamSource(s)
        const analyser = ctx.createAnalyser()
        analyser.fftSize = 256
        src.connect(analyser)
        const buf = new Uint8Array(analyser.frequencyBinCount)

        const tick = () => {
          if (cancelled) return
          analyser.getByteTimeDomainData(buf)
          let sum = 0
          for (let i = 0; i < buf.length; i++) {
            const v = ((buf[i] ?? 128) - 128) / 128
            sum += v * v
          }
          const rms = Math.sqrt(sum / Math.max(1, buf.length))
          const hist = levelHistoryRef.current
          hist.copyWithin(0, 1)
          hist[hist.length - 1] = rms
          listenersRef.current.forEach(fn => fn())
          rafId = requestAnimationFrame(tick)
        }
        rafId = requestAnimationFrame(tick)
      })
      .catch(() => {
        // Microphone meter is optional when SpeechRecognition handles capture directly
      })
  }

  // Quiet auto-dismiss for `no-speech` (mirrors t3code `useQuietNoSpeech`: 2500ms)
  useEffect(() => {
    if (phase !== 'error' || errorCode !== 'no-speech') return
    const timer = window.setTimeout(() => {
      setPhase('idle')
      setErrorCode(null)
      setErrorMessage(null)
    }, 2500)
    return () => window.clearTimeout(timer)
  }, [phase, errorCode])

  useEffect(() => () => {
    stopAudioMeter()
    try {
      recRef.current?.abort?.()
    } catch {
      // ignore
    }
  }, [])

  const subscribeLevel = (listener: () => void) => {
    listenersRef.current.add(listener)
    return () => {
      listenersRef.current.delete(listener)
    }
  }

  const dismissError = () => {
    setPhase('idle')
    setErrorCode(null)
    setErrorMessage(null)
  }

  const stop = (autoSubmit = false) => {
    autoSubmitRef.current = autoSubmit
    stopAudioMeter()
    if (recRef.current) {
      setPhase('transcribing')
      try {
        recRef.current.stop()
      } catch {
        recRef.current = null
        setPhase('idle')
      }
    } else {
      setPhase('idle')
    }
  }

  const discard = () => {
    discardedRef.current = true
    autoSubmitRef.current = false
    stopAudioMeter()
    try {
      if (recRef.current?.abort) recRef.current.abort()
      else recRef.current?.stop()
    } catch {
      // ignore
    }
    recRef.current = null
    setPhase('idle')
    setErrorCode(null)
    setErrorMessage(null)
  }

  const start = () => {
    if (phase === 'recording' || phase === 'preparing') return
    const w = typeof window !== 'undefined' ? (window as unknown as Record<string, unknown>) : null
    const Ctor = (w?.SpeechRecognition ?? w?.webkitSpeechRecognition) as (new () => SpeechRecLike) | undefined
    if (!Ctor) {
      setPhase('error')
      setErrorCode('unavailable')
      setErrorMessage('当前桌面 WebView 未启用本机语音听写引擎，请检查系统语音服务或直接键入。')
      return
    }
    try {
      discardedRef.current = false
      autoSubmitRef.current = false
      gotResultRef.current = false
      setErrorCode(null)
      setErrorMessage(null)
      setPhase('preparing')

      const rec = new Ctor()
      rec.lang = typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'zh-CN'
      rec.interimResults = false
      rec.continuous = false
      rec.onstart = () => {
        setPhase('recording')
        startAudioMeter()
      }
      rec.onresult = ev => {
        if (discardedRef.current) return
        const chunks: string[] = []
        const results = ev.results
        if (results) {
          for (let i = 0; i < results.length; i++) {
            const txt = results[i]?.[0]?.transcript?.trim()
            if (txt) chunks.push(txt)
          }
        }
        const merged = chunks.join(' ').trim()
        if (merged) {
          gotResultRef.current = true
          onTranscriptRef.current(merged, autoSubmitRef.current)
        }
      }
      rec.onerror = ev => {
        stopAudioMeter()
        recRef.current = null
        if (discardedRef.current) return
        const raw = String(ev.error ?? '').toLowerCase()
        if (raw === 'no-speech') {
          setPhase('error')
          setErrorCode('no-speech')
          setErrorMessage('未检测到语音输入')
          return
        }
        if (raw === 'not-allowed' || raw === 'service-not-allowed') {
          setPhase('error')
          setErrorCode('microphone-blocked')
          setErrorMessage('麦克风权限被拒绝，请在系统隐私设置中允许 Seitti 访问麦克风。')
          return
        }
        if (raw === 'audio-capture') {
          setPhase('error')
          setErrorCode('microphone-missing')
          setErrorMessage('未检测到可用麦克风设备。')
          return
        }
        setPhase('error')
        setErrorCode('transcription-failed')
        setErrorMessage(`语音识别失败：${ev.error || '未知错误'}`)
      }
      rec.onend = () => {
        stopAudioMeter()
        recRef.current = null
        if (discardedRef.current) {
          setPhase('idle')
          return
        }
        setPhase(prev => {
          if (prev === 'error') return prev
          if (!gotResultRef.current && autoSubmitRef.current) {
            // User hit Send while recording, submit existing text even if no extra words captured
            onTranscriptRef.current('', true)
          }
          return 'idle'
        })
      }
      recRef.current = rec
      rec.start()
      // Fallback for implementations that do not fire onstart synchronously (e.g. unit mocks)
      setPhase(prev => (prev === 'preparing' ? 'recording' : prev))
    } catch (err) {
      stopAudioMeter()
      recRef.current = null
      setPhase('error')
      setErrorCode('unavailable')
      setErrorMessage(`无法启动语音输入：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const toggle = () => {
    if (phase === 'recording') stop(false)
    else start()
  }

  return {
    phase,
    errorCode,
    errorMessage,
    levelHistory: levelHistoryRef.current,
    subscribeLevel,
    start,
    stop,
    discard,
    toggle,
    dismissError,
  }
}
