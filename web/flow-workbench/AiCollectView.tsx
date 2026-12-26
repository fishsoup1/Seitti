import { useEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, ClipboardEvent, DragEvent, KeyboardEvent } from 'react'
import { ArrowUp, Bug, ChevronDown, Code, CornerUpRight, GitBranch, ListPlus, Paperclip, Square, X, Zap } from 'lucide-react'
import { Icon } from '../Icon'
import type { WorkflowDocV2 } from './dsl'
import type { FlowTaskRecord } from './task-library'
import { BrowserWorkspace } from '../browser-sidebar/BrowserWorkspace'
import { summarizeChatFlow } from '../browser-sidebar/browser-sidebar-flow'
import { AiCollectFeed } from './AiCollectFeed'
import { AiProjectKnowledge } from './AiProjectKnowledge'
import { MarketRuntimeSkillPicker } from './MarketRuntimeSkillPicker'
import { AiContextPopover, AiSessionStatsPopover } from './AiUsagePopover'
import { formatContextWindowTokens, resolveLatestContext } from './ai-context-window'
import { AnchoredPopover } from './AiAnchoredPopover'
import type { AnchoredPopoverMotion } from './AiAnchoredPopover'
import type { AgentEvent, AgentTurn, RepairDiff, TurnUsage } from './AiCollectFeed'
import {
  createAiSessionId,
  getAiSessionsState,
  startNewAiSession,
  subscribeAiSessions,
  upsertAiSession,
} from './ai-sessions'
import { AiComposerMenu } from './AiComposerMenu'
import {
  resolveActiveFolderPermissionMode,
  resolveDefaultPermissionMode,
  resolveProjectPermissionOverride,
  resolveProjectPythonPath,
} from './project-runtime'
import { subscribeProjectFolders } from './project-folders'
import { getDeviceSettings, subscribeDeviceSettings } from '../settings/device-settings'
import {
  isComposerSteerModifier,
  resolveComposerKeyDecision,
} from './composer-submit-key'
import { getAppSettings } from './app-settings-store'
import { normalizePermissionMode } from './permission-modes'
import {
  canRestorePromptOnStop,
  isAcceptedStopAck,
  isTerminalRunStatus,
  isVerifiedStopRecoveryTerminal,
  type EphemeralPromptRecord,
  type StopIntent,
  type StopPhase,
} from './stop-restore'
import { recordEngineSampleEvidence } from './ai-sample-evidence'
import type { ComposerMenuItem } from './AiComposerMenu'
import { ModelPickerPopover } from './AiComposerModelPicker'
import { ProviderLogo, inferProviderBrand } from '../settings/ProviderLogos'
import type { ModelSnapshot } from './AiComposerModelPicker'
import {
  CLI_PROVIDERS_EVENT,
  MODELS_UPDATED_EVENT,
  cliModelLabel,
  loadCachedCliProviders,
  loadCachedModelSnapshot,
  loadDisabledProviderIds,
  loadHiddenModelKeys,
  saveCachedCliProviders,
  saveCachedModelSnapshot,
  type CliProviderView,
} from '../settings/model-prefs'
import { PermissionModeIcon } from './AiComposerPermissions'
import {
  AttachMenuPopover,
  ComposerStashDrawer,
  PermissionsPopover,
  SkillsPickerPopover,
} from './AiComposerPopovers'
import type { SkillOption } from './AiComposerPopovers'
import {
  ComposerDictationLevelPill,
  ComposerSpeechButton,
  ComposerSpeechNotice,
} from './AiComposerVoice'
import {
  REASONING_OPTIONS,
  compileHarCandidateToFlow,
  detectComposerTrigger,
  extractUrlFromText,
  formatBytes,
  getPermissionModeMeta,
  loadComposerDraft,
  loadFavoriteModels,
  loadPromptStash,
  parseAttachmentText,
  saveComposerDraft,
  saveFavoriteModels,
  savePromptStash,
  stepReasoningLevel,
  useComposerTriggerState,
  useVoiceDictation,
} from './ai-composer-logic'
import type {
  ComposerAttachment,
  EngineChoice,
  ExecutionMode,
  PermissionMode,
  PromptStashEntry,
  ReasoningLevel,
  ServiceTier,
} from './ai-composer-logic'

export type AiCollectViewProps = {
  activeDoc?: WorkflowDocV2
  tasks?: FlowTaskRecord[]
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  onPersistTask?: (doc: WorkflowDocV2, tableName: string) => string
  onOpenMonitor?: (doc: WorkflowDocV2) => void
  onOpenDataCenter?: (tableName: string) => void
  onAdjustInPicker?: (sessionId: string, turn: AgentTurn) => void
  onApplyAiDsl?: (dsl: unknown, autoRun?: boolean) => void
}

const ENGINE_LABELS: Record<EngineChoice, string> = {
  auto: '自动引擎',
  playwright: 'Playwright 动态',
  scrapy: 'Scrapy 静态',
}

const STOP_PENDING_BOUND_MS = 6000
type StopRecoveryPhase = 'idle' | 'checking' | 'unknown'
type RecoveredSteerDraft = PromptStashEntry & { sessionId: string | null }

function defaultEngineFromSettings(): EngineChoice {
  const mode = getAppSettings().localRunMode
  if (mode === 'playwright') return 'playwright'
  if (mode === 'builtin') return 'scrapy'
  return 'auto'
}

const SLASH_COMMANDS: ComposerMenuItem[] = [
  { id: 'cmd:compile', kind: '/', label: '/compile', detail: '探索网页并编译沉淀为可编辑确定性 Flow DSL v2', badge: '默认' },
  { id: 'cmd:repair', kind: '/', label: '/repair', detail: '基于当前或 @引用流程诊断失效选择器并输出 Diff', badge: '自愈' },
  { id: 'cmd:attach', kind: '/', label: '/attach', detail: '打开本地文件选择器，附加 .har / .html / .json / .txt 样本', badge: '附件' },
  { id: 'cmd:login', kind: '/', label: '/login', detail: '拉起可见浏览器手动预登录并保存当前目标域名登录态', badge: '登录态' },
  { id: 'cmd:stash', kind: '/', label: '/stash', detail: '将当前输入框草稿暂存到草稿箱（Alt+S）', badge: '暂存' },
  { id: 'cmd:new', kind: '/', label: '/new', detail: '清空多轮会话，回到干净大屏开启新采集任务', badge: '会话' },
  { id: 'cmd:clear', kind: '/', label: '/clear', detail: '清空当前草稿与所有已附加文件/技能', badge: '清空' },
]

const STARTER_PROMPTS = [
  { id: 'analyze-api', label: '分析目标接口', prompt: '分析目标接口：' },
  { id: 'generate-code', label: '生成爬虫代码', prompt: '生成爬虫代码：' },
  { id: 'debug-collect', label: '排查采集异常', prompt: '排查采集异常：' },
] as const

type ActivePopover = 'attach' | 'model' | 'skills' | 'runtime-skills' | 'permission' | 'usage' | 'speed' | 'stash' | null

type ComposerOverlayState = {
  active: ActivePopover
  modelExiting: boolean
  modelEntered: boolean
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function nextComposerOverlay(
  prev: ComposerOverlayState,
  next: ActivePopover,
  reducedMotion: boolean
): ComposerOverlayState {
  if (next === 'model') {
    if (prev.active === 'model' && !prev.modelExiting) return prev
    const reopenedDuringExit = prev.active === null && prev.modelExiting && prev.modelEntered
    return {
      active: 'model',
      modelExiting: false,
      modelEntered: reducedMotion || reopenedDuringExit,
    }
  }
  if (prev.active === 'model') {
    if (next === null && !reducedMotion) {
      return { active: null, modelExiting: true, modelEntered: true }
    }
    return { active: next, modelExiting: false, modelEntered: false }
  }
  if (next === null && prev.modelExiting) return prev
  if (prev.modelExiting || prev.modelEntered) {
    return { active: next, modelExiting: false, modelEntered: false }
  }
  if (prev.active === next) return prev
  return { active: next, modelExiting: false, modelEntered: false }
}

export function AiCollectView({
  activeDoc,
  tasks = [],
  invokeHost,
  onPersistTask,
  onOpenMonitor,
  onOpenDataCenter,
  onApplyAiDsl,
  onAdjustInPicker,
}: AiCollectViewProps) {
  const initialDraft = useMemo(() => loadComposerDraft(), [])
  const [aiGoal, setAiGoal] = useState(() => initialDraft.goal ?? '')
  const [mode, setMode] = useState<ExecutionMode>(() => initialDraft.mode ?? 'compile')
  const [engineHint] = useState<EngineChoice>(() => initialDraft.engineHint ?? defaultEngineFromSettings())
  const [reasoning, setReasoning] = useState<ReasoningLevel>(() => initialDraft.reasoning ?? 'medium')
  const [serviceTier, setServiceTier] = useState<ServiceTier>(() => initialDraft.serviceTier ?? 'standard')
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(() =>
    normalizePermissionMode(initialDraft.permissionMode ?? resolveDefaultPermissionMode())
  )
  const [autoMatchSkills, setAutoMatchSkills] = useState<boolean>(() => initialDraft.autoMatchSkills ?? true)
  const [favorites, setFavorites] = useState<string[]>(() => loadFavoriteModels())
  const [hiddenModels, setHiddenModels] = useState<string[]>(() => loadHiddenModelKeys())
  const [disabledProviders, setDisabledProviders] = useState<string[]>(() => loadDisabledProviderIds())
  const [cliProviders, setCliProviders] = useState<CliProviderView[]>(() => loadCachedCliProviders())
  const [stashEntries, setStashEntries] = useState<PromptStashEntry[]>(() => loadPromptStash())
  const [recoveredSteerDrafts, setRecoveredSteerDrafts] = useState<RecoveredSteerDraft[]>([])
  const [modelSnap, setModelSnap] = useState<ModelSnapshot | null>(() => loadCachedModelSnapshot())
  const pickSeqRef = useRef(0)
  const [availableSkills, setAvailableSkills] = useState<SkillOption[]>([])
  const [skillsLoadedOnce, setSkillsLoadedOnce] = useState(false)
  const [selectedSkillIds, setSelectedSkillIds] = useState<string[]>([])
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([])
  const [draggingOver, setDraggingOver] = useState(false)
  const [menuIndex, setMenuIndex] = useState(0)
  const [overlay, setOverlay] = useState<ComposerOverlayState>({
    active: null,
    modelExiting: false,
    modelEntered: false,
  })
  const [reducedMotion, setReducedMotion] = useState<boolean>(() => prefersReducedMotion())
  const reducedMotionRef = useRef(reducedMotion)
  const activePopover = overlay.active
  const [busyCapture, setBusyCapture] = useState(false)
  const initialSessionState = useMemo(() => getAiSessionsState(), [])
  const initialSession = useMemo(
    () =>
      initialSessionState.activeSessionId
        ? initialSessionState.sessions.find(s => s.id === initialSessionState.activeSessionId) ?? null
        : null,
    [initialSessionState]
  )
  const [browserGeneration,setBrowserGeneration] = useState(0)
  const [turns, setTurns] = useState<AgentTurn[]>(() =>
    initialSession ? structuredClone(initialSession.turns) : []
  )
  const activeSessionIdRef = useRef<string | null>(initialSession?.id ?? null)
  const skipNextPersistRef = useRef<boolean>(Boolean(initialSession))
  const [promptHistory, setPromptHistory] = useState<string[]>([])
  const [historyCursor, setHistoryCursor] = useState<number>(-1)
  const [queuedPrompt, setQueuedPrompt] = useState<string | null>(null)
  const [ctrlHeld, setCtrlHeld] = useState(false)
  const [composerSubmitKey, setComposerSubmitKey] = useState(
    () => getDeviceSettings().composerSubmitKey
  )
  const [stopPhase, setStopPhase] = useState<StopPhase>(null)
  const [stopRecovery, setStopRecovery] = useState<StopRecoveryPhase>('idle')
  const [stopRecoveryNote, setStopRecoveryNote] = useState('')
  const [queueHold, setQueueHold] = useState(false)

  const triggerCtrl = useComposerTriggerState()
  const editorRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const feedEndRef = useRef<HTMLDivElement | null>(null)
  const popupLayerRef = useRef<HTMLDivElement | null>(null)
  const pollGeneration = useRef(0)
  const startingTurn = useRef<string | null>(null)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const pollVisCleanupRef = useRef<(() => void) | null>(null)
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latestDraftRef = useRef<Parameters<typeof saveComposerDraft>[0] | null>(null)
  const startRef = useRef<(overrideGoal?: string, options?: { steer?: boolean }) => Promise<void>>(async () => {})
  const aiGoalRef = useRef(aiGoal)
  const queuedPromptRef = useRef<string | null>(queuedPrompt)
  const queueHoldRef = useRef(false)
  const turnsRef = useRef<AgentTurn[]>(turns)
  const stopPhaseRef = useRef<StopPhase>(null)
  const stopIntentRef = useRef<StopIntent | null>(null)
  const stopRequestSeqRef = useRef(0)
  const ephemeralPromptsRef = useRef<Map<string, EphemeralPromptRecord>>(new Map())
  const goalRevisionRef = useRef(0)

  function applyGoal(next: string, options?: { bumpRevision?: boolean }): void {
    aiGoalRef.current = next
    if (options?.bumpRevision !== false) goalRevisionRef.current += 1
    setAiGoal(next)
  }

  function applyQueued(next: string | null): void {
    queuedPromptRef.current = next
    setQueuedPrompt(next)
  }

  function applyQueueHold(next: boolean): void {
    queueHoldRef.current = next
    setQueueHold(next)
  }

  function clearStopRecovery(): void {
    setStopRecovery('idle')
    setStopRecoveryNote('')
  }

  function applyTurns(next: AgentTurn[]): void {
    turnsRef.current = next
    setTurns(next)
  }

  function applyStopPhase(next: StopPhase): void {
    stopPhaseRef.current = next
    setStopPhase(next)
  }

  function clearStopIntent(): void {
    stopIntentRef.current = null
  }

  function landStopGuard(): void {
    stopIntentRef.current = null
    applyStopPhase('landed')
  }

  const voice = useVoiceDictation((transcript, autoSubmit) => {
    const currentGoal = aiGoalRef.current
    const merged = transcript ? (currentGoal.trim() ? `${currentGoal.trimEnd()} ${transcript}` : transcript) : currentGoal
    if (transcript) applyGoal(merged)
    if (autoSubmit && merged.trim()) {
      void startRef.current(merged)
    }
  })

  const browserFlowDigest = useMemo(() => Number.isSafeInteger(browserGeneration) && browserGeneration >= 0 ? summarizeChatFlow(turns, String(browserGeneration)) : null, [turns, browserGeneration])
  const activeTurn = turns.length > 0 ? turns[turns.length - 1] : null
  const isBusy = activeTurn?.status === 'running' || activeTurn?.status === 'awaiting_write_confirm'
  const visibleStashEntries: PromptStashEntry[] = [...recoveredSteerDrafts, ...stashEntries]
  const anyPopupOpen = Boolean(activePopover || triggerCtrl.trigger)
  const showModelPopover = activePopover === 'model' || (activePopover === null && overlay.modelExiting)

  useEffect(() => {
    reducedMotionRef.current = reducedMotion
  }, [reducedMotion])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const sync = () => {
      const next = Boolean(query.matches)
      reducedMotionRef.current = next
      setReducedMotion(next)
    }
    sync()
    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', sync)
      return () => query.removeEventListener('change', sync)
    }
    if (typeof query.addListener === 'function') {
      query.addListener(sync)
      return () => query.removeListener(sync)
    }
    return undefined
  }, [])

  useEffect(() => {
    if (!reducedMotion) return
    setOverlay(prev => {
      if (prev.modelExiting) {
        return { active: prev.active, modelExiting: false, modelEntered: false }
      }
      if (prev.active === 'model' && !prev.modelEntered) {
        return { ...prev, modelEntered: true }
      }
      return prev
    })
  }, [reducedMotion])

  useEffect(() => {
    if (!overlay.modelExiting || typeof document === 'undefined') return
    const active = document.activeElement
    if (!active || active === document.body) return
    const element = active as HTMLElement
    if (typeof element.closest !== 'function') return
    if (element.closest('[data-model-picker-content="true"]')) element.blur()
  }, [overlay.modelExiting])

  function setActivePopover(next: ActivePopover | ((prev: ActivePopover) => ActivePopover)): void {
    setOverlay(prev => {
      const resolved = typeof next === 'function' ? next(prev.active) : next
      return nextComposerOverlay(prev, resolved, reducedMotionRef.current)
    })
  }

  function handleModelEntered(): void {
    setOverlay(prev =>
      prev.active === 'model' && !prev.modelEntered ? { ...prev, modelEntered: true } : prev
    )
  }

  function handleModelExited(): void {
    setOverlay(prev => {
      if (!prev.modelExiting || prev.active === 'model') return prev
      return { active: prev.active, modelExiting: false, modelEntered: false }
    })
  }

  function isFocusInsideModelPopover(): boolean {
    if (typeof document === 'undefined') return false
    const active = document.activeElement
    if (!active || active === document.body) return false
    const element = active as Element
    if (typeof element.closest !== 'function') return false
    return Boolean(element.closest('[data-model-picker-content="true"]'))
  }

  function focusModelPopoverAnchor(): void {
    if (typeof document === 'undefined') return
    document.querySelector<HTMLElement>('[data-popover-anchor="model"]')?.focus({ preventScroll: true })
  }

  function dismissModelPopoverByEscape(): void {
    const restoreFocus = isFocusInsideModelPopover()
    setActivePopover(null)
    if (restoreFocus) focusModelPopoverAnchor()
  }

  const modelMotion: AnchoredPopoverMotion | undefined = showModelPopover
    ? {
        phase:
          activePopover === 'model'
            ? reducedMotion || overlay.modelEntered
              ? 'idle'
              : 'enter'
            : 'exit',
        inert: activePopover !== 'model',
        ariaHidden: activePopover !== 'model',
        onEntered: handleModelEntered,
        onExited: handleModelExited,
      }
    : undefined

  useEffect(() => {
    if (!invokeHost) return
    // Kick off the Doubao ACP bridge + first warm session while the user is still typing,
    // so the first chat turn does not pay the cold-start wait.
    Promise.resolve(
      invokeHost('flow_v2_ai_agent', { action: 'prewarm', payload: { reasoningEffort: reasoning } })
    ).catch(() => {})
  }, [invokeHost, reasoning])

  function closeAllPopups(): void {
    setActivePopover(null)
    triggerCtrl.close()
  }

  function stopPollTimer(): void {
    if (timerRef.current) {
      clearInterval(timerRef.current)
      timerRef.current = null
    }
    if (pollVisCleanupRef.current) {
      pollVisCleanupRef.current()
      pollVisCleanupRef.current = null
    }
  }

  function clearTimer(): void {
    pollGeneration.current++
    stopPollTimer()
  }

  useEffect(
    () => () => {
      stopIntentRef.current = null
      queueHoldRef.current = false
      ephemeralPromptsRef.current.clear()
      stopPhaseRef.current = null
      clearTimer()
    },
    []
  )

  useEffect(() => {
    return subscribeAiSessions(state => {
      if (state.activeSessionId === activeSessionIdRef.current) return
      clearTimer()
      stopIntentRef.current = null
      stopPhaseRef.current = null
      queueHoldRef.current = false
      setStopPhase(null)
      setQueueHold(false)
      setRecoveredSteerDrafts([])
      setStopRecovery('idle')
      setStopRecoveryNote('')
      ephemeralPromptsRef.current.clear()
      queuedPromptRef.current = null
      setBrowserGeneration(v => v + 1)
      activeSessionIdRef.current = state.activeSessionId
      skipNextPersistRef.current = true
      const found = state.activeSessionId
        ? state.sessions.find(s => s.id === state.activeSessionId) ?? null
        : null
      applyTurns(found ? structuredClone(found.turns) : [])
      setQueuedPrompt(null)
      closeAllPopups()
      if (state.activeSessionId === null) {
        setPermissionMode(resolveActiveFolderPermissionMode())
        editorRef.current?.focus()
      }
    })
  }, [])

  // t3code inheritance for new threads: project override -> device default -> full access.
  useEffect(
    () =>
      subscribeProjectFolders(() => {
        setPermissionMode(resolveActiveFolderPermissionMode())
      }),
    []
  )
  useEffect(
    () =>
      subscribeDeviceSettings(next => {
        setComposerSubmitKey(next.composerSubmitKey)
        if (!resolveProjectPermissionOverride()) setPermissionMode(resolveActiveFolderPermissionMode())
      }),
    []
  )

  useEffect(() => {
    if (turns.length === 0) return
    if (skipNextPersistRef.current) {
      skipNextPersistRef.current = false
      return
    }
    const sid = activeSessionIdRef.current ?? createAiSessionId()
    activeSessionIdRef.current = sid
    upsertAiSession(sid, turns)
  }, [turns])

  // Persist composer draft & settings automatically (`composerDraftStore` semantics)
  useEffect(() => {
    const draft = {
      goal: aiGoal,
      engineHint,
      reasoning,
      serviceTier,
      permissionMode,
      mode,
      autoMatchSkills,
    }
    latestDraftRef.current = draft
    if (draftTimerRef.current) clearTimeout(draftTimerRef.current)
    draftTimerRef.current = setTimeout(() => {
      draftTimerRef.current = null
      saveComposerDraft(draft)
    }, 250)
  }, [aiGoal, engineHint, reasoning, serviceTier, permissionMode, mode, autoMatchSkills])

  useEffect(
    () => () => {
      if (draftTimerRef.current) {
        clearTimeout(draftTimerRef.current)
        draftTimerRef.current = null
        if (latestDraftRef.current) saveComposerDraft(latestDraftRef.current)
      }
    },
    []
  )

  // 500ms accidental-click Stop landed guard; only the separate landed state owns the timer.
  useEffect(() => {
    if (stopPhase !== 'landed') return undefined
    const t = window.setTimeout(() => {
      if (stopPhaseRef.current === 'landed') {
        stopPhaseRef.current = null
        setStopPhase(null)
      }
    }, 500)
    return () => window.clearTimeout(t)
  }, [stopPhase])

  // Bound an unexplained pending Stop; user-triggered read-only recheck is required afterwards.
  useEffect(() => {
    if (stopPhase !== 'pending') return undefined
    const t = window.setTimeout(() => {
      const intent = stopIntentRef.current
      if (!intent || intent.uncertain || stopPhaseRef.current !== 'pending') return
      if (
        activeSessionIdRef.current !== intent.sessionId ||
        pollGeneration.current !== intent.generation
      ) {
        return
      }
      const turn = turnsRef.current.find(item => item.id === intent.turnId)
      if (!turn || turn.runId !== intent.runId) return
      markStopUncertain(intent, '停止结果待确认：等待停止确认超时，请检查后端状态')
      stopPollTimer()
    }, STOP_PENDING_BOUND_MS)
    return () => window.clearTimeout(t)
  }, [stopPhase])

  // Auto-dispatch queued follow-up only after the run is idle and any stop guard fully clears.
  useEffect(() => {
    if (isBusy || !queuedPrompt) return
    if (queueHold || queueHoldRef.current) return
    if (stopPhase !== null || stopPhaseRef.current !== null || stopIntentRef.current) return
    const next = queuedPrompt
    applyQueued(null)
    void startRef.current(next)
  }, [isBusy, queuedPrompt, stopPhase, queueHold])

  // Track Ctrl/Meta modifier for Queue vs Steer preview while running
  useEffect(() => {
    if (!isBusy) {
      setCtrlHeld(false)
      return
    }
    const onKey = (ev: globalThis.KeyboardEvent) => setCtrlHeld(ev.ctrlKey || ev.metaKey)
    const onBlur = () => setCtrlHeld(false)
    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onKey)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keyup', onKey)
      window.removeEventListener('blur', onBlur)
    }
  }, [isBusy])

  // Global capture-phase click-outside dismissal across the entire window
  useEffect(() => {
    if (!anyPopupOpen) return
    const onPointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null
      if (!target) return
      if (popupLayerRef.current?.contains(target)) return
      // Button-triggered popovers portal to the app root (t3code/Base UI Positioner).
      const el = target as Element
      if (typeof el.closest === 'function') {
        if (el.closest('[data-composer-popover="true"]')) return
        if (el.closest('[data-popup-trigger="true"]')) return
      }
      setActivePopover(null)
      triggerCtrl.close()
    }
    document.addEventListener('mousedown', onPointerDown, true)
    return () => document.removeEventListener('mousedown', onPointerDown, true)
  }, [anyPopupOpen, triggerCtrl])

  // Global t3code composer keyboard shortcuts (`composerShortcuts.ts`) + priority Escape
  useEffect(() => {
    const onKey = (ev: globalThis.KeyboardEvent) => {
      if (ev.isComposing) return
      if (ev.key === 'Escape') {
        if (ev.defaultPrevented) return
        if (voice.phase === 'recording') {
          ev.preventDefault()
          voice.discard()
          return
        }
        if (anyPopupOpen) {
          ev.preventDefault()
          if (activePopover === 'model') {
            dismissModelPopoverByEscape()
            triggerCtrl.dismiss(triggerCtrl.trigger)
          } else {
            setActivePopover(null)
            triggerCtrl.dismiss(triggerCtrl.trigger)
          }
        }
        return
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.key === '/') {
        ev.preventDefault()
        togglePopover('model')
        return
      }
      if (!ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return
      const lower = ev.key.toLowerCase()
      if (lower === 'm') {
        ev.preventDefault()
        togglePopover('model')
      } else if (ev.key === ']') {
        ev.preventDefault()
        setReasoning(r => stepReasoningLevel(r, 1))
      } else if (ev.key === '[') {
        ev.preventDefault()
        setReasoning(r => stepReasoningLevel(r, -1))
      } else if (lower === 'k') {
        ev.preventDefault()
        togglePopover('skills')
      } else if (lower === 'p') {
        ev.preventDefault()
        togglePopover('permission')
      } else if (lower === 's') {
        ev.preventDefault()
        handleStashCurrent()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [anyPopupOpen, activePopover, triggerCtrl, voice.phase, aiGoal, attachments, stashEntries])

  async function refreshModels(): Promise<void> {
    if (!invokeHost) return
    try {
      const res = (await invokeHost('draft_model_profiles', {})) as ModelSnapshot | null
      if (res && typeof res === 'object') {
        const nextSnap: ModelSnapshot = {
          revision: String(res.revision ?? ''),
          profiles: Array.isArray(res.profiles) ? res.profiles : [],
          preferred: res.preferred ?? null,
        }
        setModelSnap(nextSnap)
        saveCachedModelSnapshot(nextSnap as Parameters<typeof saveCachedModelSnapshot>[0])
      }
    } catch {
      // keep existing state
    }
  }

  async function refreshCliProviders(): Promise<void> {
    if (!invokeHost) return
    try {
      const clis = (await invokeHost('provider_cli_list', {})) as CliProviderView[] | null
      if (Array.isArray(clis)) {
        setCliProviders(clis)
        if (clis.length > 0) saveCachedCliProviders(clis)
      }
    } catch {
      // fail-safe when CLI IPC is unavailable
    }
  }

  useEffect(() => {
    void refreshModels()
  }, [invokeHost])

  useEffect(() => {
    const onModelsUpdated = (ev: Event) => {
      setFavorites(loadFavoriteModels())
      setHiddenModels(loadHiddenModelKeys())
      setDisabledProviders(loadDisabledProviderIds())
      const detail = (ev as CustomEvent<{ snapshot?: ModelSnapshot | null }>).detail
      if (detail?.snapshot && Array.isArray(detail.snapshot.profiles)) {
        setModelSnap({
          revision: String(detail.snapshot.revision ?? ''),
          profiles: detail.snapshot.profiles,
          preferred: detail.snapshot.preferred ?? null,
        })
      } else {
        void refreshModels()
      }
    }
    const onCliUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<{ providers?: CliProviderView[] }>).detail
      if (Array.isArray(detail?.providers)) {
        setCliProviders(detail.providers)
        if (detail.providers.length > 0) saveCachedCliProviders(detail.providers)
      } else {
        void refreshCliProviders()
      }
    }
    window.addEventListener(MODELS_UPDATED_EVENT, onModelsUpdated)
    window.addEventListener(CLI_PROVIDERS_EVENT, onCliUpdated)
    return () => {
      window.removeEventListener(MODELS_UPDATED_EVENT, onModelsUpdated)
      window.removeEventListener(CLI_PROVIDERS_EVENT, onCliUpdated)
    }
  }, [invokeHost])

  useEffect(() => {
    if (turns.length > 0 && feedEndRef.current) {
      feedEndRef.current.scrollIntoView({ block: 'end' })
    }
  }, [turns.length])

  async function ensureSkillsLoaded(): Promise<void> {
    if (skillsLoadedOnce || !invokeHost) return
    setSkillsLoadedOnce(true)
    try {
      const res = (await invokeHost('flow_v2_extensions', { action: 'list_skills', payload: {} })) as {
        skills?: SkillOption[]
      }
      if (Array.isArray(res?.skills)) {
        setAvailableSkills(res.skills.filter(s => s.enabled))
      }
    } catch {
      setAvailableSkills([])
    }
  }

  // Docked ModelPicker keeps popup open after picking model (t3code `ProviderModelPicker.tsx:225-234`)
  async function handlePickModel(profileId: string, model: string): Promise<void> {
    if (!invokeHost || !modelSnap) return
    const seq = ++pickSeqRef.current
    setCliProviders(prev => {
      if (!prev.some(c => c.preferred)) return prev
      const next = prev.map(c => (c.preferred ? { ...c, preferred: false, preferredModel: null } : c))
      if (next.length > 0) saveCachedCliProviders(next)
      return next
    })
    setModelSnap(prev => (prev ? { ...prev, preferred: { profileId, model } } : prev))
    try {
      try {
        const cleared = (await invokeHost('provider_cli_prefer', {
          providerId: null,
          model: null,
        })) as CliProviderView[] | null
        if (seq === pickSeqRef.current && Array.isArray(cleared)) {
          setCliProviders(cleared)
          if (cleared.length > 0) saveCachedCliProviders(cleared)
        }
      } catch {
        // fail-safe when CLI IPC is unavailable
      }
      const updated = (await invokeHost('draft_model_prefer', {
        revision: modelSnap.revision,
        target: { profileId, model },
      })) as ModelSnapshot
      if (seq === pickSeqRef.current && updated && typeof updated === 'object') {
        setModelSnap({
          revision: String(updated.revision ?? ''),
          profiles: Array.isArray(updated.profiles) ? updated.profiles : modelSnap.profiles,
          preferred: updated.preferred ?? { profileId, model },
        })
      }
    } catch {
      // keep optimistic selection; next refresh reconciles
    }
  }

  async function handlePickCli(providerId: string, model: string): Promise<void> {
    if (!invokeHost) return
    const seq = ++pickSeqRef.current
    setCliProviders(prev => {
      const next = prev.map(c =>
        c.id === providerId
          ? { ...c, preferred: true, preferredModel: model }
          : c.preferred
            ? { ...c, preferred: false, preferredModel: null }
            : c
      )
      if (next.length > 0) saveCachedCliProviders(next)
      return next
    })
    try {
      const updated = (await invokeHost('provider_cli_prefer', {
        providerId,
        model,
      })) as CliProviderView[] | null
      if (seq === pickSeqRef.current && Array.isArray(updated)) {
        setCliProviders(updated)
        if (updated.length > 0) saveCachedCliProviders(updated)
      }
    } catch {
      // keep optimistic selection; next refresh reconciles
    }
  }

  function handleToggleFavorite(favKey: string): void {
    setFavorites(prev => {
      const next = prev.includes(favKey) ? prev.filter(k => k !== favKey) : [...prev, favKey]
      saveFavoriteModels(next)
      return next
    })
  }

  function handleStashCurrent(): void {
    const trimmed = aiGoal.trim()
    if (!trimmed) {
      setActivePopover(prev => (prev === 'stash' ? null : 'stash'))
      return
    }
    const entry: PromptStashEntry = {
      id: `stash_${Date.now()}`,
      prompt: trimmed,
      attachmentNames: attachments.map(a => a.name),
      createdAt: Date.now(),
    }
    const next = [entry, ...stashEntries].slice(0, 20)
    setStashEntries(next)
    savePromptStash(next)
    applyGoal('')
    closeAllPopups()
  }

  function addRecoveredSteerDraft(prompt: string, sessionId: string | null, requestId: string): void {
    const entry: RecoveredSteerDraft = {
      id: `steer_recovery_${requestId}_${Date.now()}`,
      prompt,
      attachmentNames: [],
      createdAt: Date.now(),
      sessionId,
    }
    setRecoveredSteerDrafts(prev =>
      [entry, ...prev.filter(item => item.sessionId !== sessionId || item.prompt !== prompt)].slice(0, 20)
    )
  }

  function handleRestoreStash(entry: PromptStashEntry): void {
    if (recoveredSteerDrafts.some(item => item.id === entry.id)) {
      setRecoveredSteerDrafts(prev => prev.filter(item => item.id !== entry.id))
    } else {
      const next = stashEntries.filter(e => e.id !== entry.id)
      setStashEntries(next)
      savePromptStash(next)
    }
    applyGoal(entry.prompt)
    setActivePopover(null)
    editorRef.current?.focus({ preventScroll: true })
  }

  function handleDeleteStash(id: string): void {
    if (recoveredSteerDrafts.some(item => item.id === id)) {
      setRecoveredSteerDrafts(prev => prev.filter(item => item.id !== id))
      return
    }
    const next = stashEntries.filter(e => e.id !== id)
    setStashEntries(next)
    savePromptStash(next)
  }

  async function handleCaptureLogin(explicitUrl?: string): Promise<void> {
    const target =
      (explicitUrl || '').trim() ||
      extractUrlFromText(aiGoal) ||
      attachments.find(a => a.kind === 'task')?.url ||
      [...turns].reverse().find(t => t.submittedUrl)?.submittedUrl ||
      ''
    if (!invokeHost || !target) return
    setBusyCapture(true)
    try {
      await invokeHost('flow_v2_capture_site_session', { url: target, taskId: '', timeoutSec: 180 })
    } finally {
      setBusyCapture(false)
    }
  }

  async function ingestFiles(files: FileList | File[]): Promise<void> {
    const list = Array.from(files).slice(0, 6)
    const parsed: ComposerAttachment[] = []
    for (const file of list) {
      if (file.size > 4 * 1024 * 1024) continue
      const text = await file.text()
      parsed.push(parseAttachmentText(file.name, text))
    }
    if (parsed.length > 0) {
      setAttachments(prev => [...prev, ...parsed].slice(-8))
    }
  }

  function handleFileChange(e: ChangeEvent<HTMLInputElement>): void {
    if (e.target.files && e.target.files.length > 0) {
      void ingestFiles(e.target.files)
      e.target.value = ''
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>): void {
    e.preventDefault()
    setDraggingOver(false)
    if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
      void ingestFiles(e.dataTransfer.files)
    }
  }

  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>): void {
    const files = e.clipboardData?.files
    if (files && files.length > 0) {
      e.preventDefault()
      void ingestFiles(files)
      return
    }
    const text = e.clipboardData?.getData('text/plain') ?? ''
    if (text.length >= 2048) {
      e.preventDefault()
      const guessName =
        text.trimStart().startsWith('{') && text.includes('"entries"')
          ? 'pasted-capture.har'
          : /<!doctype|<html|<body|<table/i.test(text.slice(0, 600))
            ? 'pasted-page.html'
            : 'pasted-context.txt'
      setAttachments(prev => [...prev, parseAttachmentText(guessName, text)].slice(-8))
    }
  }

  function openModelSettings(): void {
    closeAllPopups()
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('opensilk:open-model-settings'))
    }
  }

  function resetConversation(): void {
    setBrowserGeneration(v => v + 1)
    clearTimer()
    stopIntentRef.current = null
    stopPhaseRef.current = null
    queueHoldRef.current = false
    setStopPhase(null)
    setQueueHold(false)
    setRecoveredSteerDrafts([])
    setStopRecovery('idle')
    setStopRecoveryNote('')
    ephemeralPromptsRef.current.clear()
    queuedPromptRef.current = null
    activeSessionIdRef.current = null
    skipNextPersistRef.current = false
    applyTurns([])
    setQueuedPrompt(null)
    applyGoal('')
    setPermissionMode(resolveActiveFolderPermissionMode())
    closeAllPopups()
    startNewAiSession()
  }

  function clearDraftAndAttachments(): void {
    applyGoal('')
    setAttachments([])
    setSelectedSkillIds([])
    closeAllPopups()
  }

  function togglePopover(kind: Exclude<ActivePopover, null>): void {
    triggerCtrl.close()
    if (kind === 'model') {
      void refreshModels()
      void refreshCliProviders()
    }
    if (kind === 'skills') void ensureSkillsLoaded()
    setActivePopover(prev => (prev === kind ? null : kind))
  }

  function toggleSkillId(sid: string): void {
    setSelectedSkillIds(prev => (prev.includes(sid) ? prev.filter(x => x !== sid) : [...prev, sid]))
  }

  const menuItems = useMemo<ComposerMenuItem[]>(() => {
    const tr = triggerCtrl.trigger
    if (!tr) return []
    const q = tr.query.trim().toLowerCase()
    let base: ComposerMenuItem[] = []
    if (tr.kind === '/') {
      base = SLASH_COMMANDS
    } else if (tr.kind === '@') {
      base = [
        { id: 'ref:file', kind: '@', label: '@附加本地文件', detail: '选择本机 .har / .html / .json / .txt 样本作为采集上下文', badge: '文件' },
      ]
      if (activeDoc?.root.url) {
        base.push({
          id: 'ref:active',
          kind: '@',
          label: `@当前工作流：${activeDoc.name || '未命名'}`,
          detail: activeDoc.root.url,
          badge: '当前',
        })
      }
      for (const task of tasks.slice(0, 12)) {
        base.push({
          id: `task:${task.id}`,
          kind: '@',
          label: `@任务：${task.name}`,
          detail: task.urls[0] || task.doc.root.url || '',
          badge: task.group,
        })
      }
    } else {
      base =
        availableSkills.length > 0
          ? availableSkills.map(sk => ({
              id: `skill:${sk.id}`,
              kind: '$',
              label: `$${sk.id}`,
              detail: sk.description || sk.name,
              badge: sk.name,
              active: selectedSkillIds.includes(sk.id),
            }))
          : [
              {
                id: 'skill:auto',
                kind: '$',
                label: '$auto',
                detail: '默认按关键词自动匹配 workspace/skills/*/SKILL.md',
                badge: '自动',
              },
            ]
    }
    if (!q) return base
    return base.filter(
      it =>
        it.label.toLowerCase().includes(q) ||
        it.detail.toLowerCase().includes(q) ||
        (it.badge ?? '').toLowerCase().includes(q)
    )
  }, [triggerCtrl.trigger, activeDoc, tasks, availableSkills, selectedSkillIds])

  function applyMenuItem(item: ComposerMenuItem): void {
    const tr = triggerCtrl.trigger
    if (tr && tr.rangeStart >= 0) {
      const currentGoal = aiGoalRef.current
      const nextText = (currentGoal.slice(0, tr.rangeStart) + currentGoal.slice(tr.rangeEnd)).replace(/\s{2,}/g, ' ').trimStart()
      applyGoal(nextText)
    }
    triggerCtrl.close()

    if (item.kind === '/') {
      if (item.id === 'cmd:compile') setMode('compile')
      else if (item.id === 'cmd:repair') setMode('repair')
      else if (item.id === 'cmd:attach') fileInputRef.current?.click()
      else if (item.id === 'cmd:login') void handleCaptureLogin()
      else if (item.id === 'cmd:stash') handleStashCurrent()
      else if (item.id === 'cmd:new') resetConversation()
      else if (item.id === 'cmd:clear') clearDraftAndAttachments()
      return
    }

    if (item.kind === '@') {
      if (item.id === 'ref:file') {
        fileInputRef.current?.click()
        return
      }
      if (item.id === 'ref:active' && activeDoc) {
        setAttachments(prev => [
          ...prev.filter(a => a.kind !== 'task'),
          { id: `att_active_${Date.now()}`, kind: 'task', name: activeDoc.name || '当前工作流', taskId: 'active', url: activeDoc.root.url, doc: activeDoc },
        ])
        return
      }
      if (item.id.startsWith('task:')) {
        const tid = item.id.slice('task:'.length)
        const found = tasks.find(t => t.id === tid)
        if (found) {
          const u = found.urls[0] || found.doc.root.url || ''
          setAttachments(prev => [
            ...prev.filter(a => a.kind !== 'task'),
            { id: `att_task_${found.id}`, kind: 'task', name: found.name, taskId: found.id, url: u, doc: found.doc },
          ])
        }
        return
      }
    }

    if (item.kind === '$' && item.id.startsWith('skill:') && item.id !== 'skill:auto') {
      toggleSkillId(item.id.slice('skill:'.length))
    }
  }

  function handleGoalChange(val: string, caret: number): void {
    applyGoal(val)
    setHistoryCursor(-1)
    const trig = detectComposerTrigger(val, caret)
    if (trig?.kind === '$') void ensureSkillsLoaded()
    if (trig) setActivePopover(null)
    triggerCtrl.onEdit(trig)
    setMenuIndex(0)
  }

  function handleCaretChange(caret: number): void {
    triggerCtrl.onCaretMove(detectComposerTrigger(aiGoal, caret))
  }

  function updateTurn(turnId: string, updater: (t: AgentTurn) => AgentTurn): void {
    applyTurns(turnsRef.current.map(t => (t.id === turnId ? updater(t) : t)))
  }

  function preserveSteerReplacement(text: string | null, sessionId: string | null, requestId: string): void {
    if (!text || activeSessionIdRef.current !== sessionId) return
    const current = aiGoalRef.current
    if (current === '') {
      applyGoal(text)
      return
    }
    if (current !== text) addRecoveredSteerDraft(text, sessionId, requestId)
  }

  function rejectStopIntent(intent: StopIntent): void {
    if (stopIntentRef.current !== intent) return
    const replacement = intent.purpose === 'steer' ? intent.steerReplacement : null
    const sessionId = intent.sessionId
    const hadTerminal = intent.terminalStatus !== null
    stopIntentRef.current = null
    intent.steerReplacement = null
    applyStopPhase(hadTerminal ? 'landed' : null)
    preserveSteerReplacement(replacement, sessionId, intent.requestId)
  }

  function evaluateStopIntent(intent: StopIntent): void {
    if (stopIntentRef.current !== intent || intent.uncertain) return
    if (intent.ackState !== 'accepted' || intent.terminalStatus === null) return
    if (intent.purpose === 'steer') {
      const replacement = intent.steerReplacement ?? ''
      stopIntentRef.current = null
      intent.steerReplacement = null
      ephemeralPromptsRef.current.delete(intent.turnId)
      applyStopPhase(null)
      if (replacement) void startRef.current(replacement)
      return
    }
    if (intent.terminalStatus !== 'stopped') {
      landStopGuard()
      ephemeralPromptsRef.current.delete(intent.turnId)
      return
    }
    const turn = turnsRef.current.find(t => t.id === intent.turnId) ?? null
    const ephemeral = ephemeralPromptsRef.current.get(intent.turnId) ?? null
    const shouldRestore = canRestorePromptOnStop({
      intent,
      activeSessionId: activeSessionIdRef.current,
      currentGeneration: pollGeneration.current,
      turn,
      editorText: aiGoalRef.current,
      editorRevision: goalRevisionRef.current,
      queuedPrompt: queuedPromptRef.current,
      restorePromptOnStop: getDeviceSettings().restorePromptOnStop === true,
      ephemeral,
    })
    const rawPrompt = intent.rawPrompt
    landStopGuard()
    ephemeralPromptsRef.current.delete(intent.turnId)
    if (shouldRestore) applyGoal(rawPrompt, { bumpRevision: false })
  }

  function handleTerminalForStop(intent: StopIntent, status: string): void {
    if (stopIntentRef.current !== intent || intent.uncertain) return
    if (status === 'stopped') {
      intent.terminalStatus = 'stopped'
      evaluateStopIntent(intent)
      return
    }
    if (intent.purpose === 'explicit') {
      ephemeralPromptsRef.current.delete(intent.turnId)
      landStopGuard()
      return
    }
    intent.terminalStatus = status
    evaluateStopIntent(intent)
  }

  function getMatchingUncertainStop(turnId: string, runId: string): StopIntent | null {
    const intent = stopIntentRef.current
    if (!intent || !intent.uncertain) return null
    if (intent.sessionId !== activeSessionIdRef.current) return null
    if (intent.turnId !== turnId || intent.runId !== runId) return null
    if (intent.generation !== pollGeneration.current) return null
    return intent
  }

  function markStopUncertain(intent: StopIntent, note: string): void {
    if (stopIntentRef.current !== intent) return
    if (!intent.uncertain) {
      intent.uncertain = true
      intent.rawPrompt = ''
      intent.restoreEligibleAtRequest = false
      ephemeralPromptsRef.current.delete(intent.turnId)
      const replacement = intent.purpose === 'steer' ? intent.steerReplacement : null
      intent.steerReplacement = null
      if (replacement) preserveSteerReplacement(replacement, intent.sessionId, intent.requestId)
      if (queuedPromptRef.current !== null) applyQueueHold(true)
      stopPollTimer()
    }
    setStopRecovery('unknown')
    setStopRecoveryNote(note)
  }

  function handleStopPollError(turnId: string, runId: string): void {
    const intent = stopIntentRef.current
    if (!intent || intent.uncertain) return
    if (
      intent.turnId !== turnId ||
      intent.runId !== runId ||
      intent.sessionId !== activeSessionIdRef.current ||
      intent.generation !== pollGeneration.current
    ) {
      return
    }
    markStopUncertain(intent, '停止结果待确认：状态轮询中断，请检查后端状态')
  }

  async function recheckStopOutcome(): Promise<void> {
    const intent = stopIntentRef.current
    const host = invokeHost
    if (!intent || !intent.uncertain || intent.recheckInFlight || !host) return
    if (activeSessionIdRef.current !== intent.sessionId) return
    if (pollGeneration.current !== intent.generation) return
    const turn = turnsRef.current.find(item => item.id === intent.turnId) ?? null
    if (!turn || turn.runId !== intent.runId) return
    intent.recheckInFlight = true
    setStopRecovery('checking')
    setStopRecoveryNote('')
    try {
      const p = (await host('flow_v2_ai_agent', {
        action: 'poll',
        payload: { runId: intent.runId },
      })) as {
        status?: string
        error?: string
        stepsUsed?: number
      } | null
      if (stopIntentRef.current !== intent || !intent.uncertain) return
      if (activeSessionIdRef.current !== intent.sessionId) return
      if (pollGeneration.current !== intent.generation) return
      const liveTurn = turnsRef.current.find(item => item.id === intent.turnId) ?? null
      if (!liveTurn || liveTurn.runId !== intent.runId) return
      const status = typeof p?.status === 'string' ? p.status : ''
      if (!status) {
        setStopRecovery('unknown')
        setStopRecoveryNote('停止结果待确认：后端未返回明确状态，请稍后再次检查')
        return
      }
      updateTurn(intent.turnId, t => ({
        ...t,
        status,
        stepsUsed: typeof p?.stepsUsed === 'number' ? p.stepsUsed : t.stepsUsed,
        errorText:
          typeof p?.error === 'string'
            ? p.error
            : status === 'stopped' || status === 'completed' || status === 'blocked_write_action'
              ? ''
              : t.errorText,
      }))
      if (isVerifiedStopRecoveryTerminal(status)) {
        intent.terminalStatus = status
        stopIntentRef.current = null
        ephemeralPromptsRef.current.delete(intent.turnId)
        intent.steerReplacement = null
        applyStopPhase(null)
        applyQueueHold(queuedPromptRef.current !== null)
        clearStopRecovery()
        return
      }
      setStopRecovery('unknown')
      setStopRecoveryNote(
        status === 'running'
          ? '停止结果待确认：后端仍在运行，请稍后再次检查'
          : status === 'awaiting_write_confirm'
            ? '停止结果待确认：后端仍在等待写入确认'
            : status === 'paused_needs_human'
              ? '停止结果待确认：后端处于暂停状态，尚未确认进程结束'
              : `停止结果待确认：后端状态为 ${status}，尚未确认进程结束`
      )
    } catch (err) {
      if (
        stopIntentRef.current === intent &&
        intent.uncertain &&
        activeSessionIdRef.current === intent.sessionId &&
        pollGeneration.current === intent.generation
      ) {
        setStopRecovery('unknown')
        setStopRecoveryNote(
          `停止结果待确认：检查状态失败（${err instanceof Error ? err.message : String(err)}），请重试`
        )
      }
    } finally {
      intent.recheckInFlight = false
    }
  }

  async function finishStopAck(intent: StopIntent): Promise<void> {
    const host = invokeHost
    if (!host) return
    let accepted = false
    try {
      const response = await host('flow_v2_ai_agent', {
        action: 'control',
        payload: { runId: intent.runId, action: 'stop' },
      })
      accepted = isAcceptedStopAck(response, intent.runId)
    } catch {
      accepted = false
    }
    if (stopIntentRef.current !== intent) return
    if (
      activeSessionIdRef.current !== intent.sessionId ||
      pollGeneration.current !== intent.generation
    ) {
      return
    }
    if (intent.uncertain) {
      intent.ackState = accepted ? 'accepted' : 'rejected'
      return
    }
    if (!accepted) {
      intent.ackState = 'rejected'
      rejectStopIntent(intent)
      return
    }
    intent.ackState = 'accepted'
    evaluateStopIntent(intent)
  }

  function beginStopRequest(
    turnId: string,
    runId: string | null,
    purpose: 'explicit' | 'steer',
    steerReplacement?: string
  ): StopIntent | null {
    if (!invokeHost || !runId) return null
    const sessionId = activeSessionIdRef.current
    const turn = turnsRef.current.find(t => t.id === turnId) ?? null
    if (!turn || turn.runId !== runId) return null
    const generation = pollGeneration.current
    const existing = stopIntentRef.current
    if (existing) {
      if (
        existing.sessionId !== sessionId ||
        existing.turnId !== turnId ||
        existing.runId !== runId ||
        existing.generation !== generation ||
        existing.terminalStatus !== null ||
        existing.uncertain
      ) {
        return null
      }
      if (purpose === 'explicit') return null
      if (existing.purpose === 'explicit') {
        existing.purpose = 'steer'
        existing.restoreEligibleAtRequest = false
        existing.rawPrompt = ''
        existing.steerReplacement = steerReplacement ?? null
        return existing
      }
      return null
    }

    const rawRecord = ephemeralPromptsRef.current.get(turnId) ?? null
    const rawPrompt =
      rawRecord && rawRecord.sessionId === sessionId ? rawRecord.rawPrompt : ''
    const queuedAtRequest = queuedPromptRef.current !== null
    const restoreEligibleAtRequest =
      purpose === 'explicit' &&
      getDeviceSettings().restorePromptOnStop === true &&
      rawPrompt.trim() !== '' &&
      aiGoalRef.current === '' &&
      !queuedAtRequest
    const intent: StopIntent = {
      requestId: `stop_${Date.now()}_${++stopRequestSeqRef.current}`,
      sessionId,
      turnId,
      runId,
      generation,
      purpose,
      ackState: 'pending',
      terminalStatus: null,
      uncertain: false,
      recheckInFlight: false,
      rawPrompt,
      restoreEligibleAtRequest,
      editorRevisionAtRequest: goalRevisionRef.current,
      queuedAtRequest,
      steerReplacement: purpose === 'steer' ? steerReplacement ?? null : null,
    }
    stopIntentRef.current = intent
    applyStopPhase('pending')
    if (timerRef.current === null) {
      const isCurrent = () =>
        activeSessionIdRef.current === sessionId &&
        pollGeneration.current === generation &&
        (turnsRef.current.find(t => t.id === turnId)?.runId ?? null) === runId
      watchRun(turnId, runId, isCurrent)
    }
    void finishStopAck(intent)
    return intent
  }

  async function sendControl(turnId: string, runId: string | null, action: 'stop' | 'approve_write' | 'reject_write'): Promise<void> {
    if (!invokeHost || !runId) return
    if (action !== 'stop') {
      await invokeHost('flow_v2_ai_agent', { action: 'control', payload: { runId, action } })
      return
    }
    beginStopRequest(turnId, runId, 'explicit')
  }

  function releaseHeldQueue(): void {
    if (!queueHoldRef.current || stopIntentRef.current || stopRecovery !== 'idle') return
    if (stopPhaseRef.current !== null) return
    const liveTurn = turnsRef.current.at(-1) ?? null
    if (liveTurn && (liveTurn.status === 'running' || liveTurn.status === 'awaiting_write_confirm')) return
    const next = queuedPromptRef.current
    if (!next) {
      applyQueueHold(false)
      return
    }
    applyQueued(null)
    applyQueueHold(false)
    void startRef.current(next)
  }

  async function handleStart(
    overrideGoal?: string,
    options?: { steer?: boolean }
  ): Promise<void> {
    if (!stopIntentRef.current && stopPhaseRef.current === 'landed') return
    if (voice.phase === 'recording' && overrideGoal === undefined) {
      // Clicking Send while recording finishes dictation and auto-submits (`ComposerPrimaryActions.tsx:59`)
      voice.stop(true)
      return
    }

    closeAllPopups()
    const liveTurns = turnsRef.current
    const liveActiveTurn = liveTurns.length > 0 ? liveTurns[liveTurns.length - 1] : null
    const liveIsBusy =
      liveActiveTurn?.status === 'running' || liveActiveTurn?.status === 'awaiting_write_confirm'
    const rawGoal = overrideGoal !== undefined ? overrideGoal : aiGoalRef.current
    const trimmedGoal = rawGoal.trim()
    const conversationPreview = mode === 'compile' && attachments.length === 0 && selectedSkillIds.length === 0

    const pendingStop = stopIntentRef.current
    if (pendingStop) {
      if (options?.steer === true) {
        const canAttachSteer =
          Boolean(trimmedGoal) &&
          pendingStop.purpose === 'explicit' &&
          pendingStop.terminalStatus === null &&
          !pendingStop.uncertain &&
          pendingStop.sessionId === activeSessionIdRef.current &&
          pendingStop.generation === pollGeneration.current &&
          liveActiveTurn?.id === pendingStop.turnId &&
          liveActiveTurn?.runId === pendingStop.runId
        if (canAttachSteer && pendingStop) {
          pendingStop.purpose = 'steer'
          pendingStop.restoreEligibleAtRequest = false
          pendingStop.rawPrompt = ''
          pendingStop.steerReplacement = trimmedGoal
          applyGoal('')
        }
        return
      }
      if (!liveIsBusy) return
    } else if (stopPhaseRef.current !== null) {
      return
    }

    // While running: only explicit Ctrl/Cmd+Send button (or legacy modifier+Enter) steers; normal send queues.
    if (liveIsBusy && liveActiveTurn && trimmedGoal) {
      if (options?.steer === true) {
        if (!liveActiveTurn.runId) return
        const intent = beginStopRequest(liveActiveTurn.id, liveActiveTurn.runId, 'steer', trimmedGoal)
        if (intent) applyGoal('')
        return
      } else {
        applyQueued(trimmedGoal)
        applyGoal('')
        return
      }
    }
    if (liveIsBusy) return

    const htmlAtt = attachments.find(a => a.kind === 'html')
    const harAtt = attachments.find(a => a.kind === 'har')
    const textAtt = attachments.find(a => a.kind === 'text')
    const taskAtt = attachments.find(a => a.kind === 'task')
    const explicitUrl = extractUrlFromText(trimmedGoal)
    const requestedUrl = explicitUrl || harAtt?.candidates[0]?.url || textAtt?.extractedUrls[0] || taskAtt?.url
    const previousUrl = [...liveTurns].reverse().find(t => t.submittedUrl)?.submittedUrl
    const scope = requestedUrl || previousUrl
    const latestCompiled = [...liveTurns].reverse().find(t => t.compiledDsl && (!scope || t.submittedUrl === scope))?.compiledDsl ?? null
    const baseExistingDsl = taskAtt?.doc ?? latestCompiled ?? (mode === 'repair' ? activeDoc ?? null : null)
    const effectiveMode: ExecutionMode =
      mode === 'repair' || (baseExistingDsl !== null && liveTurns.length > 0 && Boolean(trimmedGoal)) ? 'repair' : 'compile'

    const resolvedUrl =
      explicitUrl ||
      harAtt?.candidates[0]?.url ||
      textAtt?.extractedUrls[0] ||
      taskAtt?.url ||
      baseExistingDsl?.root.url ||
      previousUrl ||
      ''

    if (!resolvedUrl && !trimmedGoal && !htmlAtt && !harAtt) return

    const contextHints: string[] = []
    if (harAtt && harAtt.candidates[0]) {
      const c = harAtt.candidates[0]
      contextHints.push(`[HAR 接口线索：${c.method} ${c.url} itemsPath=${c.itemsPath} fields=${c.fields.join(',')}]`)
    }
    if (textAtt) contextHints.push(`[附加文本上下文：\n${textAtt.text.slice(0, 2000)}\n]`)

    if (!trimmedGoal && conversationPreview) return
    const scopedTurns = liveTurns.filter(t => t.submittedUrl === resolvedUrl && t.submittedGoal && t.status === 'completed')
    const priorGoal = scopedTurns.at(-1)?.submittedGoal
    const currentGoal = trimmedGoal.replace(/https?:\/\/[^\s，。；）]+/gi, '').trim()
    const conversationGoal = [priorGoal?.replace(/https?:\/\/[^\s，。；）]+/gi, '').trim(), currentGoal]
      .filter((x, i, a) => x && a.indexOf(x) === i).join('\n')
    const fullInstruction = conversationPreview ? (conversationGoal || '提取当前页的主要列表字段与链接')
      : [trimmedGoal || '提取页面主要列表字段与链接，如有分页自动翻页', ...contextHints].join('\n')
    const turnId = `turn_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    const attachedNames = [...selectedSkillIds.map(s => `$${s}`), ...attachments.map(a => a.name)]

    if (trimmedGoal) {
      setPromptHistory(prev => [trimmedGoal, ...prev.filter(x => x !== trimmedGoal)].slice(0, 30))
      setHistoryCursor(-1)
    }

    if (!invokeHost) {
      applyTurns([
        ...liveTurns,
        {
          id: turnId,
          submittedUrl: resolvedUrl,
          submittedGoal: trimmedGoal || '提取页面主要列表数据',
          attachedNames,
          mode: effectiveMode,
          runId: null,
          status: 'failed',
          stepsUsed: 0,
          totalTokens: 0,
          costUsd: 0,
          events: [],
          writeSummary: '',
          errorText: '请先在左下角「系统设置 → 模型连接」配置模型并在桌面端中使用 AI 采集。',
          compiledDsl: null,
          sampleRows: [],
          sampleCount: 0,
          coverage: 0,
          diffs: [],
          loadedSkills: [],
          usedModel: '',
        },
      ])
      return
    }

    if (!resolvedUrl && !htmlAtt && !conversationPreview) {
      applyGoal('')
      applyTurns([
        ...liveTurns,
        {
          id: turnId,
          conversationPreview,
          submittedUrl: '',
          submittedGoal: trimmedGoal,
          attachedNames,
          mode: effectiveMode,
          runId: null,
          status: 'failed',
          stepsUsed: 0,
          totalTokens: 0,
          costUsd: 0,
          events: [],
          writeSummary: '',
          errorText: '要采集哪个网页？贴一下网址，就可以接着处理刚才的需求。',
          compiledDsl: null,
          sampleRows: [],
          sampleCount: 0,
          coverage: 0,
          diffs: [],
          loadedSkills: [],
          usedModel: '',
        },
      ])
      return
    }

    clearStopIntent()
    clearStopRecovery()
    if (stopPhaseRef.current !== null) applyStopPhase(null)
    clearTimer()
    const generation = pollGeneration.current
    const sessionIdAtStart = activeSessionIdRef.current ?? createAiSessionId()
    startingTurn.current = turnId
    const isCurrent = () => generation === pollGeneration.current && activeSessionIdRef.current === sessionIdAtStart
    activeSessionIdRef.current = sessionIdAtStart
    skipNextPersistRef.current = false
    const preserveNewerDraft =
      overrideGoal !== undefined && aiGoalRef.current !== '' && aiGoalRef.current !== overrideGoal
    if (!preserveNewerDraft) applyGoal('')
    ephemeralPromptsRef.current.clear()
    if (rawGoal.trim() !== '') {
      ephemeralPromptsRef.current.set(turnId, { sessionId: sessionIdAtStart, rawPrompt: rawGoal })
    }

    applyTurns([
      ...turnsRef.current,
      {
        id: turnId,
        submittedUrl: resolvedUrl,
        submittedGoal: trimmedGoal || (harAtt ? `基于 ${harAtt.name} 规划采集流程` : '提取页面主要列表数据'),
        attachedNames,
        mode: effectiveMode,
        conversationPreview,
        runId: null,
        status: 'running',
        startedAt: Date.now(),
        stepsUsed: 0,
        totalTokens: 0,
        costUsd: 0,
        events: [
          {
            phase: 'init',
            message: `启动 ${effectiveMode === 'repair' ? '增量修改/自愈' : 'Compile-to-DSL'} Agent（${ENGINE_LABELS[engineHint]} · ${reasoning} · ${getPermissionModeMeta(permissionMode).label}）…`,
          },
        ],
        writeSummary: '',
        errorText: '',
        compiledDsl: null,
        sampleRows: [],
        sampleCount: 0,
        coverage: 0,
        diffs: [],
        loadedSkills: [],
        usedModel: '',
      },
    ])

    try {
      const action = effectiveMode === 'repair' ? 'start_repair' : 'start_compile'
      const effectiveSkillIds = selectedSkillIds.length > 0 ? selectedSkillIds : autoMatchSkills ? [] : ['__none__']
      const payload =
        effectiveMode === 'repair'
          ? {
              targetUrl: resolvedUrl,
              existingDsl: baseExistingDsl,
              sampleHtml: htmlAtt?.html ?? '',
              failureSummary: fullInstruction,
              usePlaywright: !htmlAtt && engineHint !== 'scrapy',
              engineHint,
              reasoningEffort: reasoning,
              serviceTier,
              permissionMode,
              skillIds: effectiveSkillIds,
            }
          : {
              targetUrl: resolvedUrl,
              instruction: fullInstruction,
              sampleHtml: htmlAtt?.html ?? '',
              usePlaywright: !htmlAtt && engineHint !== 'scrapy',
              engineHint,
              reasoningEffort: reasoning,
              serviceTier,
              permissionMode,
              skillIds: effectiveSkillIds,
            }

      const projectPythonPath = resolveProjectPythonPath(sessionIdAtStart)
      const chatHistory = conversationPreview
        ? (scopedTurns.length > 32 ? scopedTurns.slice(0, 1).concat(scopedTurns.slice(-31)) : scopedTurns)
            .map(t => ({ goal: t.submittedGoal, reply: t.chatReply || '' }))
        : []
      const retry = conversationPreview && resolvedUrl && liveActiveTurn?.conversationPreview &&
        liveActiveTurn.status === 'failed' && liveActiveTurn.submittedUrl === resolvedUrl &&
        liveActiveTurn.submittedGoal === trimmedGoal
      const previewCheckpoint = retry
        ? [...liveActiveTurn.events].reverse().find(ev => ev.event === 'preview_checkpoint') as (AgentEvent & { checkpoint?: unknown }) | undefined
        : undefined
      const started = (await invokeHost('flow_v2_ai_agent', {
        action,
        payload: {
          ...payload,
          conversationPreview,
          chatSessionId: sessionIdAtStart,
          contextWindow: contextInfo?.limit,
          ...(conversationPreview ? {
            instruction: fullInstruction, currentGoal, chatHistory,
            resumeRunId: retry ? liveActiveTurn?.runId : undefined,
            previewCheckpoint: previewCheckpoint?.checkpoint,
          } : {}),
          pythonPath: projectPythonPath || undefined,
        },
      })) as {
        runId?: string
      }
      if (!isCurrent()) return
      if (!started?.runId) throw new Error('未能启动 AI Agent 任务')
      const rid = started.runId
      updateTurn(turnId, t => ({ ...t, runId: rid }))
      watchRun(turnId, rid, isCurrent)
    } catch (err) {
      if (!isCurrent()) return
      ephemeralPromptsRef.current.delete(turnId)
      updateTurn(turnId, t => ({
        ...t,
        status: 'failed',
        errorText: `启动失败：${err instanceof Error ? err.message : String(err)}`,
      }))
    } finally {
      if (startingTurn.current === turnId) startingTurn.current = null
    }
  }

  function watchRun(turnId: string, rid: string, isCurrent: () => boolean): void {
      if (!invokeHost) return
      let pollInFlight = false
      let settled = false
      let sinceRevision: number | undefined
      let previousLegacyState = ''
      const pollOnce = async () => {
        if (pollInFlight || settled) return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        if (!isCurrent()) return
        if (getMatchingUncertainStop(turnId, rid)) return
        pollInFlight = true
        try {
          const payload = sinceRevision === undefined ? { runId: rid } : { runId: rid, sinceRevision }
          const p = (await invokeHost('flow_v2_ai_agent', { action: 'poll', payload })) as {
            revision?: number
            unchanged?: boolean
            status?: string
            stepsUsed?: number
            totalTokens?: number
            estimatedCostUsd?: number
            usage?: TurnUsage | null
            durationMs?: number
            writeConfirmSummary?: string
            error?: string
            events?: AgentEvent[]
            result?: {
              ok?: boolean
              chatReply?: string
              dsl?: WorkflowDocV2
              sourceStrategy?: 'json_api' | 'dom'
              suggestedTableName?: string
              discoveredApis?: Array<{ url: string; source: string; itemsPath: string; itemCount: number }>
              fieldStats?: Array<{ name: string; nonEmpty: number; total: number; coverage: number }>
              sampleRows?: Array<Record<string, string>>
              sampleCount?: number
              fieldCoverage?: number
              diffs?: RepairDiff[]
              loadedSkills?: string[]
              usedModel?: string
            }
          }
          if (!isCurrent() || settled) return
          if (getMatchingUncertainStop(turnId, rid)) {
            settled = true
            stopPollTimer()
            return
          }
          const st = p.status ?? 'running'
          recordEngineSampleEvidence({ turnId, status: st, result: p.result })
          const currentIntent = stopIntentRef.current
          const matchingStopIntent =
            currentIntent &&
            currentIntent.sessionId === activeSessionIdRef.current &&
            currentIntent.turnId === turnId &&
            currentIntent.runId === rid &&
            currentIntent.generation === pollGeneration.current
              ? currentIntent
              : null
          const deferPaused = st === 'paused_needs_human' && matchingStopIntent !== null && !matchingStopIntent.uncertain
          const terminal = isTerminalRunStatus(st) && !deferPaused
          if (terminal) {
            settled = true
            stopPollTimer()
          } else if (typeof p.revision === 'number') {
            if (p.unchanged && p.revision === sinceRevision) return
            sinceRevision = p.revision
          } else {
            // Older hosts always send a full snapshot. The elapsed clock ticks in the feed.
            const state = JSON.stringify({ ...p, durationMs: undefined })
            if (state === previousLegacyState) return
            previousLegacyState = state
          }
          const incomingEvents = Array.isArray(p.events) ? p.events : []
          let latestDelta: string | undefined
          for (let i = incomingEvents.length - 1; i >= 0; i--) {
            const ev = incomingEvents[i]
            if (!ev) continue
            if (ev.event === 'chat_delta' && typeof ev.text === 'string' && ev.text) {
              latestDelta = ev.text
              break
            }
          }
          updateTurn(turnId, t => ({
            ...t,
            status: st,
            stepsUsed: p.stepsUsed ?? t.stepsUsed,
            totalTokens: p.totalTokens ?? t.totalTokens,
            costUsd: p.estimatedCostUsd ?? t.costUsd,
            usage: p.usage ?? t.usage,
            durationMs: p.durationMs ?? t.durationMs,
            writeSummary: p.writeConfirmSummary ?? '',
            errorText: p.error ?? '',
            chatReply: p.result?.chatReply ?? t.chatReply,
            streamText: isTerminalRunStatus(st) ? undefined : (latestDelta ?? t.streamText),
            events: incomingEvents.length > 0 ? incomingEvents : t.events,
            compiledDsl: p.result?.ok && p.result.dsl ? p.result.dsl : t.compiledDsl,
            sourceStrategy: p.result?.sourceStrategy ?? t.sourceStrategy,
            suggestedTableName: p.result?.suggestedTableName ?? t.suggestedTableName,
            discoveredApis: Array.isArray(p.result?.discoveredApis) ? p.result.discoveredApis : t.discoveredApis,
            fieldStats: Array.isArray(p.result?.fieldStats) ? p.result.fieldStats : t.fieldStats,
            sampleRows: Array.isArray(p.result?.sampleRows) ? p.result.sampleRows : t.sampleRows,
            sampleCount: p.result?.sampleCount ?? t.sampleCount,
            coverage: p.result?.fieldCoverage ?? t.coverage,
            diffs: Array.isArray(p.result?.diffs) ? p.result.diffs : t.diffs,
            loadedSkills: Array.isArray(p.result?.loadedSkills) ? p.result.loadedSkills : t.loadedSkills,
            usedModel: p.result?.usedModel ?? t.usedModel,
          }))
          if (terminal && matchingStopIntent) handleTerminalForStop(matchingStopIntent, st)
        } catch (err) {
          if (!isCurrent() || settled) return
          settled = true
          stopPollTimer()
          if (getMatchingUncertainStop(turnId, rid)) return
          handleStopPollError(turnId, rid)
          updateTurn(turnId, t => ({
            ...t,
            status: 'failed',
            errorText: String(err).includes('未找到 AI Agent 运行记录')
              ? '上次任务已中断。请重新发送原要求，系统会重新检查可用的只读规则。'
              : err instanceof Error ? err.message : String(err),
          }))
        } finally {
          pollInFlight = false
        }
      }

      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        const onVis = () => {
          if (document.visibilityState !== 'hidden') void pollOnce()
        }
        document.addEventListener('visibilitychange', onVis)
        pollVisCleanupRef.current = () => document.removeEventListener('visibilitychange', onVis)
      }
      void pollOnce()
      timerRef.current = setInterval(() => void pollOnce(), 350)
  }

  // Reconnect to an existing worker after navigating away. Never replay a start or approval.
  useEffect(() => {
    if (!isBusy || !activeTurn || !invokeHost || timerRef.current !== null) return
    if (activeTurn.runId && getMatchingUncertainStop(activeTurn.id, activeTurn.runId)) return
    const generation = pollGeneration.current
    const session = activeSessionIdRef.current
    if (activeTurn.runId) {
      watchRun(activeTurn.id, activeTurn.runId, () =>
        generation === pollGeneration.current && session === activeSessionIdRef.current)
    } else if (startingTurn.current !== activeTurn.id) {
      updateTurn(activeTurn.id, t => ({ ...t, status: 'failed', errorText: '上次启动中断，请检查任务状态后重试。' }))
    }
  }, [activeTurn?.id, activeTurn?.runId, isBusy, invokeHost])

  startRef.current = handleStart

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>): void {
    const decision = resolveComposerKeyDecision(
      {
        key: e.key,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
        repeat: e.repeat,
        isComposing: e.nativeEvent.isComposing,
        keyCode: e.nativeEvent.keyCode || e.keyCode,
        which: e.nativeEvent.which,
        menuOpen: Boolean(triggerCtrl.trigger && menuItems.length > 0),
      },
      composerSubmitKey
    )
    if (decision.preventDefault) e.preventDefault()
    if (decision.type === 'ignore') return

    if (decision.type === 'menu-next') {
      setMenuIndex(i => (i + 1) % menuItems.length)
      return
    }
    if (decision.type === 'menu-prev') {
      setMenuIndex(i => (i - 1 + menuItems.length) % menuItems.length)
      return
    }
    if (decision.type === 'menu-select') {
      const picked = menuItems[Math.min(menuIndex, menuItems.length - 1)]
      if (picked) applyMenuItem(picked)
      return
    }
    if (decision.type === 'menu-dismiss') {
      if (triggerCtrl.trigger) triggerCtrl.dismiss(triggerCtrl.trigger)
      return
    }

    if (e.key === 'ArrowUp' && !aiGoal && promptHistory.length > 0) {
      e.preventDefault()
      const next = Math.min(historyCursor + 1, promptHistory.length - 1)
      setHistoryCursor(next)
      applyGoal(promptHistory[next] ?? '')
      return
    }
    if (e.key === 'ArrowDown' && historyCursor >= 0) {
      e.preventDefault()
      const next = historyCursor - 1
      setHistoryCursor(next)
      applyGoal(next >= 0 ? promptHistory[next] ?? '' : '')
      return
    }

    if (decision.type === 'submit') {
      if (!isBusy || aiGoal.trim()) void handleStart(undefined, { steer: decision.steer })
    }
  }

  const canSubmit = Boolean(aiGoal.trim() || attachments.length > 0 || voice.phase === 'recording')
  const preferredCli =
    cliProviders.find(c => c.installed && c.authenticated && c.preferred) ?? null
  const firstReadyCli =
    cliProviders.find(c => c.installed && c.authenticated) ?? null
  const activeProfile = modelSnap?.preferred
    ? modelSnap.profiles.find(p => p.id === modelSnap.preferred?.profileId)
    : modelSnap?.profiles[0]
  const displayModel =
    preferredCli
      ? cliModelLabel(preferredCli, preferredCli.preferredModel || preferredCli.models[0] || '')
      : modelSnap?.preferred?.model ||
        activeProfile?.models?.[0] ||
        (firstReadyCli ? cliModelLabel(firstReadyCli, firstReadyCli.models[0] || '') : '') ||
        '选择模型'
  const triggerBrand = preferredCli
    ? inferProviderBrand({ id: preferredCli.id })
    : activeProfile
      ? inferProviderBrand({
          label: activeProfile.label,
          endpoint: activeProfile.endpoint,
          protocol: activeProfile.protocol,
        })
      : firstReadyCli
        ? inferProviderBrand({ id: firstReadyCli.id })
        : 'openai'
  const reasoningLabel = REASONING_OPTIONS.find(r => r.id === reasoning)?.label ?? 'Medium'
  const permMeta = getPermissionModeMeta(permissionMode)
  const showStopOnly = isBusy && !aiGoal.trim() && attachments.length === 0
  const usageTurns = turns.filter(t => Boolean(t.usage))
  const latestUsage = usageTurns.length > 0 ? usageTurns[usageTurns.length - 1]!.usage : null
  const contextInfo = resolveLatestContext(turns, cliProviders, modelSnap)
  const usageRingPercent = contextInfo?.ringPercent ?? 0
  const usageRingLabel = contextInfo?.displayLabel ?? ''
  const usageRingTone = contextInfo?.tone ?? ''
  const usageRingRadius = 8.5
  const usageRingCircumference = 2 * Math.PI * usageRingRadius
  const usageRingArc = usageRingPercent > 0
    ? Math.max(1.4, usageRingCircumference * (usageRingPercent / 100))
    : 0
  const contextDetail = contextInfo
    ? contextInfo.limit != null
      ? `已使用 ${contextInfo.percentLabel}（${formatContextWindowTokens(contextInfo.usedTokens)} / ${formatContextWindowTokens(contextInfo.limit)}）`
      : `输入上下文 ${contextInfo.tokensLabel} tokens`
    : ''
  let latestTps: number | null = null
  if (latestUsage && Number(latestUsage.tps) > 0) {
    latestTps = Number(latestUsage.tps)
  } else if (latestUsage && Array.isArray(latestUsage.calls)) {
    for (let i = latestUsage.calls.length - 1; i >= 0; i -= 1) {
      const call = latestUsage.calls[i]!
      if (call.tps != null && Number(call.tps) > 0) {
        latestTps = Number(call.tps)
        break
      }
    }
  }
  const speedTone = latestTps == null ? '' : latestTps >= 60 ? 'ok' : latestTps < 25 ? 'warn' : ''
  const speedDeg = latestTps == null
    ? -80
    : Math.round(Math.max(-105, Math.min(105, -105 + (Math.log1p(Math.max(0, latestTps) / 15) / Math.log1p(240 / 15)) * 210)))

  function applyStarterPrompt(prompt: string) {
    applyGoal(prompt)
    if (typeof window !== 'undefined') {
      window.setTimeout(() => editorRef.current?.focus({ preventScroll: true }), 0)
    }
  }

  const isEmptyStage = turns.length === 0
  const runtimeSkillSessionAtRender = activeSessionIdRef.current
  const runtimeSkillContextKey = `${activeSessionIdRef.current ?? 'draft'}:${activeDoc?.name ?? ''}`

  return (
    <BrowserWorkspace invokeHost={invokeHost} sessionKey={String(browserGeneration)} obscured={anyPopupOpen} flowDigest={browserFlowDigest}>
    <div className="ai-stage" data-empty={isEmptyStage ? 'true' : undefined} aria-label="AI一句话采集面板">
      {anyPopupOpen && (
        <div
          className="ai-backdrop-dismiss"
          aria-hidden="true"
          onMouseDown={e => {
            e.preventDefault()
            closeAllPopups()
          }}
        />
      )}

      <div className="ai-stage-body">
        <AiCollectFeed
          turns={turns}
          cliProviders={cliProviders}
          busyCapture={busyCapture}
          feedEndRef={feedEndRef}
          invokeHost={invokeHost}
          onSendControl={(tid, rid, act) => void sendControl(tid, rid, act)}
          onCaptureLogin={u => void handleCaptureLogin(u)}
          onUpdateTurnDsl={(tid, nextDsl) => updateTurn(tid, t => ({ ...t, compiledDsl: nextDsl }))}
          onPersistTask={onPersistTask}
          onOpenMonitor={onOpenMonitor}
          onOpenDataCenter={onOpenDataCenter}
          onApplyAiDsl={onApplyAiDsl}
          onAdjustInPicker={turn => { if (activeSessionIdRef.current) onAdjustInPicker?.(activeSessionIdRef.current, turn) }}
        />
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept=".har,.html,.htm,.json,.txt"
        multiple
        hidden
        onChange={handleFileChange}
      />

      {/* t3code ComposerSurface: Shell -> Banners/Voice/Popovers + Host (Card) + 3 Distinct ContextStrip Controls */}
      <div className="ai-dock">
        <div
          className="ai-composer-shell"
          data-slot="composer-shell"
          data-context-row="true"
          onDragOver={e => {
            e.preventDefault()
            setDraggingOver(true)
          }}
          onDragLeave={() => setDraggingOver(false)}
          onDrop={handleDrop}
        >
          {/* Floating Voice Level Pill, Error Notice, Stash Badge & Queued Follow-Up Strip */}
          <ComposerDictationLevelPill
            phase={voice.phase}
            history={voice.levelHistory}
            subscribe={voice.subscribeLevel}
            onDiscard={voice.discard}
          />
          <ComposerSpeechNotice
            phase={voice.phase}
            errorCode={voice.errorCode}
            errorMessage={voice.errorMessage}
            onRetry={voice.start}
            onDismiss={voice.dismissError}
          />

          {(visibleStashEntries.length > 0 || queuedPrompt || stopRecovery !== 'idle' || stopIntentRef.current?.uncertain) && (
            <div className="ai-top-badges">
              {stopRecovery !== 'idle' && (
                <div className="ai-queue-badge" role="status" data-stop-recovery={stopRecovery}>
                  <span>
                    {stopRecovery === 'checking'
                      ? '正在检查停止状态…'
                      : stopRecoveryNote || '停止结果待确认，请检查后端状态'}
                  </span>
                  <button
                    type="button"
                    className="ai-ctrl-btn"
                    aria-label={stopRecovery === 'checking' ? '正在检查停止状态' : '检查停止状态'}
                    disabled={stopRecovery === 'checking'}
                    onClick={() => void recheckStopOutcome()}
                  >
                    {stopRecovery === 'checking' ? '检查中…' : '检查状态'}
                  </button>
                </div>
              )}
              {queuedPrompt && (
                <div className="ai-queue-badge" role="status">
                  <span>队列待发：{queuedPrompt.slice(0, 48)}</span>
                  {queueHold && !stopIntentRef.current && (
                    <button
                      type="button"
                      className="ai-ctrl-btn"
                      aria-label="确认发送排队消息"
                      title="停止结果已确认，手动发送保留的排队消息"
                      onClick={releaseHeldQueue}
                    >
                      确认发送
                    </button>
                  )}
                  <button
                    type="button"
                    className="ai-attach-x"
                    aria-label="取消排队消息"
                    onClick={() => {
                      applyQueued(null)
                      applyQueueHold(false)
                    }}
                  >
                    <Icon icon={X} size={14} />
                  </button>
                </div>
              )}
              {visibleStashEntries.length > 0 && (
                <button
                  type="button"
                  className="ai-stash-badge"
                  data-popup-trigger="true"
                  data-active={activePopover === 'stash' || undefined}
                  title="打开暂存草稿箱（Alt+S）"
                  onClick={() => togglePopover('stash')}
                >
                  暂存草稿 ({visibleStashEntries.length})
                </button>
              )}
            </div>
          )}

          <div ref={popupLayerRef}>
            {triggerCtrl.trigger && (
              <AiComposerMenu
                kind={triggerCtrl.trigger.kind}
                query={triggerCtrl.trigger.query}
                items={menuItems}
                selectedIndex={Math.min(menuIndex, Math.max(0, menuItems.length - 1))}
                onSelect={applyMenuItem}
                onHover={setMenuIndex}
                onClose={() => triggerCtrl.dismiss(triggerCtrl.trigger)}
              />
            )}

            {activePopover === 'attach' && (
              <AttachMenuPopover
                busyCapture={busyCapture}
                onPickFiles={() => {
                  setActivePopover(null)
                  fileInputRef.current?.click()
                }}
                onOpenRefs={() => {
                  setActivePopover(null)
                  triggerCtrl.openManual('@')
                }}
                onCaptureLogin={() => {
                  setActivePopover(null)
                  void handleCaptureLogin()
                }}
              />
            )}

            {showModelPopover && (
              <ModelPickerPopover
                snapshot={modelSnap}
                cliProviders={cliProviders}
                favorites={favorites}
                hiddenModels={hiddenModels}
                disabledProviders={disabledProviders}
                reasoning={reasoning}
                serviceTier={serviceTier}
                switching={false}
                onPickModel={(pid, m) => void handlePickModel(pid, m)}
                onPickCli={(pid, m) => void handlePickCli(pid, m)}
                onToggleFavorite={handleToggleFavorite}
                onChangeReasoning={setReasoning}
                onChangeServiceTier={setServiceTier}
                onOpenSettings={openModelSettings}
                onRequestClose={() => setActivePopover(null)}
                onRequestEscape={dismissModelPopoverByEscape}
                motion={modelMotion}
              />
            )}

            {activePopover === 'skills' && (
              <SkillsPickerPopover
                skills={availableSkills}
                selectedSkillIds={selectedSkillIds}
                autoMatchSkills={autoMatchSkills}
                onToggleSkill={toggleSkillId}
                onToggleAutoMatch={setAutoMatchSkills}
                onClearSkills={() => setSelectedSkillIds([])}
              />
            )}

            {activePopover === 'runtime-skills' && (
              <MarketRuntimeSkillPicker
                invokeHost={invokeHost}
                contextKey={runtimeSkillContextKey}
                onAppendToDraft={block => {
                  if (activeSessionIdRef.current !== runtimeSkillSessionAtRender) return false
                  const currentGoal = aiGoalRef.current
                  applyGoal(currentGoal.length > 0 ? `${currentGoal}\n\n${block}` : block)
                  return true
                }}
                onClose={() => setActivePopover(null)}
              />
            )}

            {activePopover === 'permission' && (
              <PermissionsPopover
                permissionMode={permissionMode}
                onChangePermissionMode={setPermissionMode}
                onClose={() => setActivePopover(null)}
              />
            )}

            {activePopover === 'stash' && (
              <ComposerStashDrawer
                entries={visibleStashEntries}
                onRestore={handleRestoreStash}
                onDelete={handleDeleteStash}
                onClose={() => setActivePopover(null)}
              />
            )}

            {activePopover === 'usage' && (
              <AnchoredPopover
                anchorSelector='[data-popover-anchor="usage"]'
                align="start"
                className="ai-popover ai-usage-popover"
                role="dialog"
                ariaLabel="上下文情况"
              >
                <AiContextPopover turns={turns} cliProviders={cliProviders} modelSnapshot={modelSnap} />
              </AnchoredPopover>
            )}
            {activePopover === 'speed' && (
              <AnchoredPopover
                anchorSelector='[data-popover-anchor="speed"]'
                align="start"
                className="ai-popover ai-speed-popover"
                role="dialog"
                ariaLabel="会话统计"
              >
                <AiSessionStatsPopover turns={turns} cliProviders={cliProviders} />
              </AnchoredPopover>
            )}
          </div>

          {/* Composer surface — flat white sheet with hairline border and one soft drop shadow */}
          <div className="ai-composer-host" data-slot="composer-host" data-drag-over={draggingOver || undefined}>
            {(selectedSkillIds.length > 0 || attachments.length > 0) && (
              <div className="ai-attach-strip" aria-label="已附加文件、引用与按需技能">
                {selectedSkillIds.map(sid => (
                  <span key={`sk_${sid}`} className="ai-attach-chip">
                    <span>${sid}</span>
                    <button
                      type="button"
                      className="ai-attach-x"
                      aria-label={`移除技能 ${sid}`}
                      onClick={() => toggleSkillId(sid)}
                    >
                      <Icon icon={X} size={14} />
                    </button>
                  </span>
                ))}
                {attachments.map(att => (
                  <span key={att.id} className="ai-attach-chip">
                    <span>
                      {att.kind === 'har'
                        ? `HAR ${att.name} (${att.candidates.length} 接口)`
                        : att.kind === 'html'
                          ? `HTML ${att.name} (${formatBytes(att.sizeBytes)})`
                          : att.kind === 'task'
                            ? `@任务 ${att.name}`
                            : `${att.name} (${formatBytes(att.sizeBytes)})`}
                    </span>
                    {att.kind === 'har' && att.candidates[0] && (
                      <button
                        type="button"
                        className="ai-attach-action"
                        onClick={() => onApplyAiDsl?.(compileHarCandidateToFlow(att.candidates[0]!, att.name), false)}
                      >
                        直出接口流程
                      </button>
                    )}
                    <button
                      type="button"
                      className="ai-attach-x"
                      aria-label={`移除附件 ${att.name}`}
                      onClick={() => setAttachments(prev => prev.filter(x => x.id !== att.id))}
                    >
                      <Icon icon={X} size={14} />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <div className="ai-editor-grow">
              <div className="ai-editor-mirror" aria-hidden="true">
                {aiGoal ? `${aiGoal}\n` : ' '}
              </div>
              <textarea
                ref={editorRef}
                className="ai-composer-editor"
                aria-label="AI 采集需求描述"
                placeholder={
                  turns.length > 0
                    ? '继续聊聊，或贴上网址让我采集…'
                    : '描述采集需求，或粘贴网址、cURL...'
                }
                value={aiGoal}
                onChange={e => handleGoalChange(e.target.value, e.target.selectionStart ?? e.target.value.length)}
                onClick={e => handleCaretChange(e.currentTarget.selectionStart ?? 0)}
                onKeyUp={e => {
                  if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
                    handleCaretChange(e.currentTarget.selectionStart ?? 0)
                  }
                }}
                onPaste={handlePaste}
                onKeyDown={handleKeyDown}
              />
            </div>

            <div className="ai-host-footer">
              <div className="ai-host-left">
                <button
                  type="button"
                  className="ai-ctrl-btn ai-ctrl-icon-only"
                  data-popup-trigger="true"
                  data-popover-anchor="attach"
                  data-active={activePopover === 'attach' || undefined}
                  aria-haspopup="menu"
                  aria-expanded={activePopover === 'attach'}
                  title="附加本地文件、@引用任务模板或捕获登录态"
                  aria-label="附加采集上下文"
                  onPointerDown={e => e.preventDefault()}
                  onClick={() => togglePopover('attach')}
                >
                  <Icon icon={Paperclip} />
                </button>

                <span className="ai-host-divider" aria-hidden="true" />

                <button
                  type="button"
                  className="ai-ctrl-btn ai-ctx-control ai-host-skills"
                  data-popup-trigger="true"
                  data-popover-anchor="skills"
                  data-active={activePopover === 'skills' || triggerCtrl.trigger?.kind === '$'}
                  title="选择按需挂载的 SKILL.md 采集技能（Alt+K 或输入 $）"
                  onClick={() => togglePopover('skills')}
                >
                  <Icon icon={GitBranch} />
                  <span>技能{selectedSkillIds.length > 0 ? ` (${selectedSkillIds.length})` : ''}</span>
                </button>

                <button
                  type="button"
                  className="ai-ctrl-btn ai-ctx-control ai-host-runtime-skills"
                  data-popup-trigger="true"
                  data-popover-anchor="runtime-skills"
                  data-active={activePopover === 'runtime-skills' || undefined}
                  aria-haspopup="dialog"
                  aria-expanded={activePopover === 'runtime-skills'}
                  aria-label="本机自制技能预览与添加"
                  title="预览本机自制 Skill 快照，确认后追加到当前可见草稿（不自动发送）"
                  onClick={() => togglePopover('runtime-skills')}
                >
                  <Icon icon={ListPlus} />
                  <span>本机技能</span>
                </button>

                <AiProjectKnowledge invokeHost={invokeHost} />

                <button
                  type="button"
                  className="ai-ctrl-btn ai-ctx-control ai-host-permission"
                  data-popup-trigger="true"
                  data-popover-anchor="permission"
                  data-active={activePopover === 'permission'}
                  title={`运行权限：${permMeta.label}（Alt+P）`}
                  onClick={() => togglePopover('permission')}
                >
                  <PermissionModeIcon mode={permissionMode} />
                  <span>{permMeta.label}</span>
                </button>

                {usageTurns.length > 0 && (
                  <button
                    type="button"
                    className="ai-ctrl-btn ai-usage-ring-btn"
                    data-context-tone={usageRingTone || undefined}
                    data-popup-trigger="true"
                    data-popover-anchor="usage"
                    data-active={activePopover === 'usage' || undefined}
                    title={`上下文情况 · ${contextDetail}，点击查看明细`}
                    aria-label={`上下文情况，${contextDetail}`}
                    onClick={() => togglePopover('usage')}
                  >
                    <svg className="ai-usage-ring" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
                      <circle cx="12" cy="12" r={usageRingRadius} strokeOpacity="0.22" />
                      <circle
                        cx="12"
                        cy="12"
                        r={usageRingRadius}
                        strokeDasharray={usageRingCircumference}
                        strokeDashoffset={usageRingCircumference - usageRingArc}
                      />
                    </svg>
                    <span className="ai-usage-ring-label">{usageRingLabel}</span>
                  </button>
                )}

                {usageTurns.length > 0 && (
                  <button
                    type="button"
                    className="ai-ctrl-btn ai-speed-btn"
                    data-speed-tone={speedTone || undefined}
                    data-popup-trigger="true"
                    data-popover-anchor="speed"
                    data-active={activePopover === 'speed' || undefined}
                    title={latestTps != null ? `Token 速度 ${latestTps.toFixed(1)} tok/s · 点击查看会话统计` : '查看会话统计'}
                    aria-label={latestTps != null ? `Token 速度 ${latestTps.toFixed(1)} tok/s，查看会话统计` : '查看会话统计'}
                    onClick={() => togglePopover('speed')}
                  >
                    <svg className="ai-speed-dial" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M3.34 19a10 10 0 1 1 17.32 0" />
                      <path
                        d="M12 14V7.4"
                        transform={`rotate(${speedDeg} 12 14)`}
                      />
                      <circle cx="12" cy="14" r="1.1" fill="currentColor" stroke="none" />
                    </svg>
                    {latestTps != null && <span className="ai-speed-label">{latestTps.toFixed(1)} tok/s</span>}
                  </button>
                )}
              </div>

              <div className="ai-host-right">
                <button
                  type="button"
                  className="ai-ctrl-btn"
                  data-popup-trigger="true"
                  data-popover-anchor="model"
                  data-active={activePopover === 'model'}
                  aria-haspopup="dialog"
                  aria-expanded={activePopover === 'model'}
                  title="选择模型、Reasoning 档位与响应速度（Alt+M）"
                  onClick={() => togglePopover('model')}
                >
                  <ProviderLogo brand={triggerBrand} />
                  <span className="ai-model-trigger-text">{displayModel}</span>
                  <span className="ai-model-effort">{reasoningLabel}</span>
                  {serviceTier === 'fast' && (
                    <span className="ai-fast-bolt" aria-label="Fast">
                      <Icon icon={Zap} size={12} fill="currentColor" strokeWidth={1.5} />
                    </span>
                  )}
                  <Icon icon={ChevronDown} className="ai-model-chevron" />
                </button>

                <ComposerSpeechButton
                  phase={voice.phase}
                  onStart={voice.start}
                  onStop={() => voice.stop(false)}
                />

                {showStopOnly ? (
                  <button
                    type="button"
                    className="ai-send-circle"
                    data-busy="true"
                    disabled={stopPhase === 'pending'}
                    aria-label={stopPhase === 'pending' ? '正在停止' : '急停 AI 采集'}
                    title={stopPhase === 'pending' ? '正在停止…' : '急停 AI 采集'}
                    onClick={() => {
                      if (activeTurn) void sendControl(activeTurn.id, activeTurn.runId, 'stop')
                    }}
                  >
                    <Icon icon={Square} size={12} className="ai-stop-glyph" fill="currentColor" stroke="none" />
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="ai-send-circle"
                      data-ready={canSubmit}
                      disabled={!canSubmit}
                      aria-label={
                        isBusy
                          ? ctrlHeld
                            ? '立即插话并重启采集'
                            : '加入后续队列'
                          : '开始采集'
                      }
                      title={
                        isBusy
                          ? '点击加入队列（按住 Ctrl 点击立即插话重启）'
                          : '开始采集（Enter）'
                      }
                      onClick={e =>
                        void handleStart(undefined, { steer: isComposerSteerModifier(e) })
                      }
                    >
                      {isBusy ? (
                        ctrlHeld ? (
                          <Icon icon={CornerUpRight} />
                        ) : (
                          <Icon icon={ListPlus} />
                        )
                      ) : (
                        <Icon icon={ArrowUp} />
                      )}
                    </button>
                    {isBusy && activeTurn && (
                      <button
                        type="button"
                        className="ai-send-circle"
                        data-busy="true"
                        disabled={stopPhase === 'pending'}
                        aria-label="急停 AI 采集"
                        title="急停当前采集"
                        onClick={() => void sendControl(activeTurn.id, activeTurn.runId, 'stop')}
                      >
                        <Icon icon={Square} size={12} className="ai-stop-glyph" fill="currentColor" stroke="none" />
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        </div>

        {isEmptyStage && (
          <div className="ai-starter-chips" role="group" aria-label="采集快捷入口">
            {STARTER_PROMPTS.map(chip => (
              <button
                key={chip.id}
                type="button"
                className="ai-starter-chip"
                onClick={() => applyStarterPrompt(chip.prompt)}
              >
                {chip.id === 'analyze-api' ? (
                  <svg className="ai-starter-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M21 11.5V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h6.5" />
                    <path d="M3 8h18" />
                    <circle cx="16.5" cy="16.5" r="3.4" />
                    <path d="m19 19 2.4 2.4" />
                  </svg>
                ) : (
                  <Icon icon={chip.id === 'generate-code' ? Code : Bug} />
                )}
                <span>{chip.label}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
    </BrowserWorkspace>
  )
}
