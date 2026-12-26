import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { sanitizeHostText } from './CodeTaskImportProtocol'
import {
  AI_ENTRY_LABEL,
  AI_LIMIT_REACHED_MESSAGE,
  AI_NEXT_BATCH_LABEL,
  AI_NO_PREFERRED_MESSAGE,
  AI_PROFILES_INVALID_MESSAGE,
  AI_PROFILES_UNAVAILABLE_MESSAGE,
  AI_RESPONSE_INVALID_MESSAGE,
  CODE_TASK_FLOW_COMMAND,
  DRAFT_CODE_ANNOTATIONS_COMMAND,
  DRAFT_MODEL_PROFILES_COMMAND,
  MAX_CODE_ANNOTATION_TOTAL,
  annotationFailureMessage,
  codeAnnotationBatchLimit,
  codeTaskAnnotationArgs,
  codeTaskFlowGraphArgs,
  codeTaskFlowSourceArgs,
  countCodeAnnotationNodes,
  flowErrorCode,
  flowErrorMessage,
  parseCodeAnnotationResponse,
  parseDraftModelProfilesSnapshot,
  parseFlowGraphResult,
  parseFlowSourceResult,
  selectNextCodeAnnotationBatch,
  type CodeAnnotationItem,
  type CodeAnnotationSidecar,
  type CodeTaskFlowGraph,
  type CodeTaskFlowInvoker,
  type FlowSourceMeta,
} from './CodeTaskFlowProtocol'
import './CodeTaskFlowCanvas.css'
import './CodeTaskFlow.css'

type CodeTaskFlowDialogProps = {
  codeTaskId: string
  displayName: string
  versionLabel?: string
  invokeHost: CodeTaskFlowInvoker
  onClose: () => void
  returnFocusTarget?: HTMLElement | null
}

type FlowView =
  | { kind: 'loading' }
  | { kind: 'ready'; graph: CodeTaskFlowGraph }
  | { kind: 'not-registered' }
  | { kind: 'error'; code: string }

type RestoreRef = {
  nodeId: string | null
  filePath: string | null
  stepsOpen: boolean
  annotationMode: 'zh' | 'original' | null
}

type CanvasScope = {
  codeTaskId: string
  versionDigest: string
}

type CanvasController = (() => void) & {
  applyAnnotations?: (sidecar: unknown) => boolean
  capturePresentation?: (scope: CanvasScope) => unknown | null
  restorePresentation?: (presentation: unknown, scope: CanvasScope) => boolean
}

type CanvasMountOptions = {
  annotationsSidecar?: unknown
  annotationsSource?: 'ai'
}

type CanvasMount = (element: HTMLElement, snapshot: unknown, options?: CanvasMountOptions) => CanvasController | void

type SidecarValidator = (
  sidecar: unknown,
  managedVersion: unknown,
  graphNodes: unknown,
) => { ok?: boolean; annotations?: Record<string, unknown> } | null

type AiAnnotationState = {
  busy: boolean
  message: string | null
  completedBatches: number
  groundedCount: number
}

const INITIAL_AI_STATE: AiAnnotationState = {
  busy: false,
  message: null,
  completedBatches: 0,
  groundedCount: 0,
}

declare global {
  interface Window {
    OpenSilkCodeCanvas?: {
      mount?: CanvasMount
      validateAnnotationsSidecar?: SidecarValidator
    }
  }
}

let canvasMountPromise: Promise<CanvasMount | null> | null = null

function loadCanvasMount(): Promise<CanvasMount | null> {
  if (!canvasMountPromise) {
    canvasMountPromise = Promise.all([
      import('../../code-flow-canvas-poc/phase1-ui/vendor/cytoscape.min.js'),
      // @ts-expect-error P1 canvas is a plain browser script without module exports; loaded for side effects only.
      import('../../code-flow-canvas-poc/phase1-ui/canvas.js'),
    ])
      .then(() => {
        const mount = window.OpenSilkCodeCanvas?.mount
        return typeof mount === 'function' ? mount : null
      })
      .catch(() => null)
  }
  return canvasMountPromise
}

function dispatchClick(target: Element) {
  target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
}

function captureRestore(host: HTMLElement): RestoreRef {
  const currentNodeEl = host.querySelector('.os-cc-node[aria-pressed="true"]')
  const activeTab = host.querySelector('.os-cc-file-tab[aria-selected="true"]')
  const mode = host.querySelector('.os-cc')?.getAttribute('data-os-cc-annotation-mode')
  return {
    nodeId: currentNodeEl?.getAttribute('data-node-id') ?? null,
    filePath: activeTab?.getAttribute('data-file-path') ?? null,
    stepsOpen: Boolean(host.querySelector('.os-cc-steps-static, .os-cc-steps-back')),
    annotationMode: mode === 'original' ? 'original' : mode === 'zh' ? 'zh' : null,
  }
}

function canvasScopeFor(graph: CodeTaskFlowGraph): CanvasScope {
  return { codeTaskId: graph.codeTaskId, versionDigest: graph.versionDigest }
}

function captureCanvasPresentation(
  controller: CanvasController | null,
  graph: CodeTaskFlowGraph,
): unknown | null {
  if (!controller || typeof controller.capturePresentation !== 'function') return null
  try {
    const captured = controller.capturePresentation(canvasScopeFor(graph))
    return captured === null || captured === undefined ? null : captured
  } catch {
    return null
  }
}

function restoreCanvasPresentation(
  controller: CanvasController | null,
  graph: CodeTaskFlowGraph,
  presentation: unknown,
): boolean {
  if (!controller || typeof controller.restorePresentation !== 'function') return false
  try {
    return controller.restorePresentation(presentation, canvasScopeFor(graph)) === true
  } catch {
    return false
  }
}

function applyRestore(host: HTMLElement, graph: CodeTaskFlowGraph, restore: RestoreRef) {
  if (restore.annotationMode === 'original') {
    const root = host.querySelector('.os-cc')
    const toggle = host.querySelector<HTMLButtonElement>('.os-cc-anno-toggle')
    if (root && toggle && !toggle.disabled &&
      root.getAttribute('data-os-cc-annotation-mode') === 'zh') {
      dispatchClick(toggle)
    }
  }
  const node = restore.nodeId
    ? graph.snapshot.graph.nodes.find(candidate => candidate.id === restore.nodeId)
    : null
  if (node) {
    const existing = Array.from(host.querySelectorAll('.os-cc-node')).find(
      element => element.getAttribute('data-node-id') === node.id
    )
    if (existing) {
      dispatchClick(existing)
    } else {
      const searchInput = host.querySelector<HTMLInputElement>('.os-cc-search-input')
      if (searchInput) {
        searchInput.value = node.id
        searchInput.dispatchEvent(new Event('input', { bubbles: true }))
        const option = host.querySelector('.os-cc-search-option')
        if (option) dispatchClick(option)
      }
    }
  }
  if (restore.filePath) {
    const tab = Array.from(host.querySelectorAll('.os-cc-file-tab')).find(
      element => element.getAttribute('data-file-path') === restore.filePath
    )
    if (tab && tab.getAttribute('aria-selected') !== 'true') dispatchClick(tab)
  }
  if (restore.stepsOpen) {
    const enter = host.querySelector('.os-cc-steps-enter')
    if (enter) dispatchClick(enter)
  }
}

export function CodeTaskFlowDialog({
  codeTaskId,
  displayName,
  versionLabel,
  invokeHost,
  onClose,
  returnFocusTarget,
}: CodeTaskFlowDialogProps) {
  const [attempt, setAttempt] = useState(0)
  const [mountNonce, setMountNonce] = useState(0)
  const [view, setView] = useState<FlowView>({ kind: 'loading' })
  const [sourceBusy, setSourceBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [aiState, setAiState] = useState<AiAnnotationState>(INITIAL_AI_STATE)

  const aliveRef = useRef(true)
  const requestSeqRef = useRef(0)
  const mountSeqRef = useRef(0)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const destroyRef = useRef<CanvasController | null>(null)
  const loadedSourcesRef = useRef<Record<string, string>>({})
  const failedPathsRef = useRef<Set<string>>(new Set())
  const restoreRef = useRef<RestoreRef | null>(null)
  const presentationRef = useRef<unknown | null>(null)
  const sourceBusyRef = useRef(false)
  const closeButtonRef = useRef<HTMLButtonElement | null>(null)
  const returnFocusRef = useRef<Element | null>(null)
  const invokeHostRef = useRef(invokeHost)
  const onCloseRef = useRef(onClose)
  const viewRef = useRef<FlowView>({ kind: 'loading' })
  const aiSeqRef = useRef(0)
  const aiBusyRef = useRef(false)
  const aiVersionRef = useRef<string | null>(null)
  const attemptedRef = useRef<{ versionDigest: string; ids: Set<string> } | null>(null)
  const acceptedRef = useRef<{ codeTaskId: string; versionDigest: string; items: CodeAnnotationItem[] } | null>(null)
  const mergedSidecarRef = useRef<CodeAnnotationSidecar | null>(null)
  const titleId = useId()
  invokeHostRef.current = invokeHost
  onCloseRef.current = onClose
  viewRef.current = view

  const resetAiSession = () => {
    aiSeqRef.current += 1
    aiBusyRef.current = false
    aiVersionRef.current = null
    attemptedRef.current = null
    acceptedRef.current = null
    mergedSidecarRef.current = null
    setAiState(INITIAL_AI_STATE)
  }

  useEffect(() => {
    aliveRef.current = true
    returnFocusRef.current = returnFocusTarget ?? document.activeElement
    closeButtonRef.current?.focus()
    return () => {
      aliveRef.current = false
      requestSeqRef.current += 1
      mountSeqRef.current += 1
      aiSeqRef.current += 1
      aiBusyRef.current = false
      sourceBusyRef.current = false
      attemptedRef.current = null
      acceptedRef.current = null
      mergedSidecarRef.current = null
      if (destroyRef.current) {
        try {
          destroyRef.current()
        } catch {
          /* canvas already detached */
        }
        destroyRef.current = null
      }
      const previous = returnFocusRef.current
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
    // Focus restoration targets the element that opened this dialog for its lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
      const host = hostRef.current
      if (host) {
        const active = document.activeElement
        const activeInsideCanvas = active instanceof Node && host.contains(active)
        // P1 canvas owns Escape only while focus is inside the canvas and a
        // layered view (steps, candidates, notices, search, compact inspector)
        // is open; otherwise Escape closes this dialog.
        if (activeInsideCanvas) {
          if (host.querySelector('.os-cc-steps-static, .os-cc-candidate-panel')) return
          if (host.querySelector('.os-cc-notice-panel:not([hidden])')) return
          const searchInput = host.querySelector('.os-cc-search-input')
          if (searchInput && searchInput.getAttribute('aria-expanded') === 'true') return
          if (searchInput && active === searchInput) return
          if (
            window.matchMedia('(max-width: 860px), (max-height: 560px)').matches &&
            host.querySelector('.os-cc-inspector:not([hidden])')
          ) {
            return
          }
        }
      }
      event.stopPropagation()
      onCloseRef.current()
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [])

  useEffect(() => {
    const seq = requestSeqRef.current + 1
    requestSeqRef.current = seq
    loadedSourcesRef.current = {}
    failedPathsRef.current = new Set()
    restoreRef.current = null
    presentationRef.current = null
    sourceBusyRef.current = false
    resetAiSession()
    setSourceBusy(false)
    setNotice(null)
    setMountNonce(0)
    setView({ kind: 'loading' })

    let args: ReturnType<typeof codeTaskFlowGraphArgs>
    try {
      args = codeTaskFlowGraphArgs(codeTaskId)
    } catch (caught) {
      setView({ kind: 'error', code: flowErrorCode(caught) })
      return
    }
    let cancelled = false
    const run = async () => {
      try {
        const raw = await invokeHostRef.current(CODE_TASK_FLOW_COMMAND, args)
        if (cancelled || !aliveRef.current || requestSeqRef.current !== seq) return
        const graph = parseFlowGraphResult(raw, codeTaskId)
        if (!graph) throw new Error('flow-response-invalid')
        const nodes = graph.snapshot.graph.nodes
        if (nodes.length > 0) {
          const defaultNode = nodes.find(node => node.kind === 'entry') ?? nodes[0]
          const defaultPath = defaultNode && typeof defaultNode.path === 'string' ? defaultNode.path : null
          const meta = defaultPath ? graph.sources.find(item => item.path === defaultPath) : undefined
          if (meta) {
            const sourceRaw = await invokeHostRef.current(
              CODE_TASK_FLOW_COMMAND,
              codeTaskFlowSourceArgs(codeTaskId, graph.versionDigest, meta.sourceId)
            )
            if (cancelled || !aliveRef.current || requestSeqRef.current !== seq) return
            const parsedSource = parseFlowSourceResult(
              sourceRaw,
              codeTaskId,
              graph.versionDigest,
              meta.sourceId
            )
            if (!parsedSource || parsedSource.path !== meta.path) {
              throw new Error('flow-response-invalid')
            }
            loadedSourcesRef.current = { [parsedSource.path]: parsedSource.text }
          }
        }
        if (cancelled || !aliveRef.current || requestSeqRef.current !== seq) return
        if (aiVersionRef.current !== graph.versionDigest) {
          aiSeqRef.current += 1
          aiBusyRef.current = false
          aiVersionRef.current = graph.versionDigest
          attemptedRef.current = null
          acceptedRef.current = null
          mergedSidecarRef.current = null
          setAiState(INITIAL_AI_STATE)
        }
        setView({ kind: 'ready', graph })
      } catch (caught) {
        if (cancelled || !aliveRef.current || requestSeqRef.current !== seq) return
        const code = flowErrorCode(caught)
        if (code === 'not-registered') setView({ kind: 'not-registered' })
        else setView({ kind: 'error', code })
      }
    }
    void run()
    return () => {
      cancelled = true
    }
  }, [codeTaskId, attempt])

  useEffect(() => {
    if (view.kind !== 'ready') return
    const host = hostRef.current
    if (!host) return
    const graph = view.graph
    const seq = mountSeqRef.current + 1
    mountSeqRef.current = seq
    let cancelled = false
    let observer: MutationObserver | null = null
    let inspectQueued = false
    let sourceRemountPending = false

    const inspectSelection = () => {
      inspectQueued = false
      if (cancelled || mountSeqRef.current !== seq || sourceBusyRef.current || sourceRemountPending) return
      const currentNodeEl = host.querySelector('.os-cc-node[aria-pressed="true"]')
      const nodeId = currentNodeEl?.getAttribute('data-node-id') ?? null
      const activeTab = host.querySelector('.os-cc-file-tab[aria-selected="true"]')
      const filePath = activeTab?.getAttribute('data-file-path') ?? null
      const node = nodeId ? graph.snapshot.graph.nodes.find(item => item.id === nodeId) : null
      const nodePath = node && typeof node.path === 'string' && node.path ? node.path : null
      const readableCandidate = (candidate: string | null): { path: string; meta: FlowSourceMeta } | null => {
        if (!candidate || loadedSourcesRef.current[candidate] !== undefined) return null
        if (failedPathsRef.current.has(candidate)) return null
        const meta: FlowSourceMeta | undefined = graph.sources.find(item => item.path === candidate)
        return meta ? { path: candidate, meta } : null
      }
      const candidate = readableCandidate(nodePath) ?? readableCandidate(filePath)
      if (!candidate) return
      const { path, meta } = candidate

      failedPathsRef.current.add(path)
      sourceBusyRef.current = true
      setSourceBusy(true)
      const requestedDigest = graph.versionDigest
      const requestedSourceId = meta.sourceId
      const requestedPath = path
      void (async () => {
        try {
          const raw = await invokeHostRef.current(
            CODE_TASK_FLOW_COMMAND,
            codeTaskFlowSourceArgs(codeTaskId, requestedDigest, requestedSourceId)
          )
          if (cancelled || mountSeqRef.current !== seq) return
          const parsed = parseFlowSourceResult(raw, codeTaskId, requestedDigest, requestedSourceId)
          if (!parsed || parsed.path !== requestedPath) throw new Error('flow-response-invalid')
          loadedSourcesRef.current = {
            ...loadedSourcesRef.current,
            [parsed.path]: parsed.text,
          }
          sourceRemountPending = true
          restoreRef.current = captureRestore(host)
          presentationRef.current = captureCanvasPresentation(destroyRef.current, graph)
          sourceBusyRef.current = false
          setSourceBusy(false)
          setMountNonce(value => value + 1)
        } catch (caught) {
          if (cancelled || mountSeqRef.current !== seq) return
          sourceBusyRef.current = false
          setSourceBusy(false)
          const code = flowErrorCode(caught)
          if (code === 'not-registered') {
            resetAiSession()
            setView({ kind: 'not-registered' })
          } else if (code === 'current-version-changed' || code === 'archive-integrity-failed') {
            resetAiSession()
            setView({ kind: 'error', code })
          } else {
            setNotice(flowErrorMessage(code))
            scheduleInspect()
          }
        }
      })()
    }

    const scheduleInspect = () => {
      if (cancelled || inspectQueued || sourceRemountPending) return
      inspectQueued = true
      Promise.resolve().then(inspectSelection)
    }

    const run = async () => {
      try {
        const mount = await loadCanvasMount()
        if (cancelled || mountSeqRef.current !== seq) return
        if (!mount) throw new Error('flow-canvas-unavailable')
        host.textContent = ''
        const snapshot = {
          ...graph.snapshot,
          sources: { ...loadedSourcesRef.current },
        }
        const sidecar = mergedSidecarRef.current
        const mountOptions: CanvasMountOptions | undefined = sidecar
          ? { annotationsSidecar: sidecar, annotationsSource: 'ai' }
          : undefined
        const destroy = mount(host, snapshot, mountOptions)
        if (cancelled) {
          if (typeof destroy === 'function') destroy()
          return
        }
        destroyRef.current = typeof destroy === 'function' ? destroy : null
        const pending = restoreRef.current
        restoreRef.current = null
        const pendingPresentation = presentationRef.current
        presentationRef.current = null
        if (pending) {
          applyRestore(host, graph, pending)
        }
        if (pendingPresentation !== null) {
          restoreCanvasPresentation(destroyRef.current, graph, pendingPresentation)
        }
        if (graph.snapshot.graph.nodes.length > 0) {
          observer = new MutationObserver(scheduleInspect)
          observer.observe(host, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ['aria-pressed', 'aria-selected', 'class', 'hidden', 'data-file-path'],
          })
        }
        inspectSelection()
      } catch (caught) {
        if (cancelled || mountSeqRef.current !== seq) return
        resetAiSession()
        setView({ kind: 'error', code: flowErrorCode(caught) })
      }
    }
    void run()

    return () => {
      cancelled = true
      if (
        sourceRemountPending &&
        aliveRef.current &&
        mountSeqRef.current === seq &&
        host.isConnected &&
        host.querySelector('.os-cc')
      ) {
        const latest = viewRef.current
        if (
          latest.kind === 'ready' &&
          latest.graph.codeTaskId === codeTaskId &&
          latest.graph.versionDigest === graph.versionDigest
        ) {
          restoreRef.current = captureRestore(host)
          presentationRef.current = captureCanvasPresentation(destroyRef.current, graph)
        }
      }
      if (observer) observer.disconnect()
      if (destroyRef.current) {
        try {
          destroyRef.current()
        } catch {
          /* canvas already detached */
        }
        destroyRef.current = null
      }
    }
  }, [view, mountNonce, codeTaskId])

  const handleAiRequest = async () => {
    if (aiBusyRef.current) return
    const currentView = viewRef.current
    if (currentView.kind !== 'ready' || !aliveRef.current) return
    const graph = currentView.graph
    if (graph.codeTaskId !== codeTaskId) return
    const digest = graph.versionDigest
    const attempted = attemptedRef.current && attemptedRef.current.versionDigest === digest
      ? attemptedRef.current.ids
      : new Set<string>()
    if (!attemptedRef.current || attemptedRef.current.versionDigest !== digest) {
      attemptedRef.current = { versionDigest: digest, ids: attempted }
    }
    if (codeAnnotationBatchLimit(attempted.size) <= 0) {
      setAiState(current => ({ ...current, busy: false, message: AI_LIMIT_REACHED_MESSAGE }))
      return
    }
    const selectedEl = hostRef.current?.querySelector('.os-cc-node[aria-pressed="true"]') ?? null
    const selectedNodeId = selectedEl?.getAttribute('data-node-id') ?? null
    const nodeIds = selectNextCodeAnnotationBatch(
      graph.snapshot.graph.nodes, digest, selectedNodeId, attempted
    )
    if (nodeIds.length === 0) {
      setAiState(current => ({
        ...current,
        busy: false,
        message: '没有可解读的入口或函数，保持本地规则',
      }))
      return
    }
    const seq = aiSeqRef.current + 1
    aiSeqRef.current = seq
    aiBusyRef.current = true
    setAiState(current => ({
      ...current,
      busy: true,
      message: '正在请求 AI 解读，请在本机确认…',
    }))
    const isStale = () => {
      if (!aliveRef.current || aiSeqRef.current !== seq) return true
      const latest = viewRef.current
      return latest.kind !== 'ready' ||
        latest.graph.codeTaskId !== codeTaskId ||
        latest.graph.versionDigest !== digest
    }
    try {
      let profilesRaw: unknown
      try {
        profilesRaw = await invokeHostRef.current(DRAFT_MODEL_PROFILES_COMMAND, {})
      } catch {
        if (isStale()) return
        setAiState(current => ({ ...current, busy: false, message: AI_PROFILES_UNAVAILABLE_MESSAGE }))
        return
      }
      if (isStale()) return
      const profiles = parseDraftModelProfilesSnapshot(profilesRaw)
      if (!profiles) {
        setAiState(current => ({ ...current, busy: false, message: AI_PROFILES_INVALID_MESSAGE }))
        return
      }
      if (!profiles.preferred) {
        setAiState(current => ({ ...current, busy: false, message: AI_NO_PREFERRED_MESSAGE }))
        return
      }
      let args: ReturnType<typeof codeTaskAnnotationArgs>
      try {
        args = codeTaskAnnotationArgs(codeTaskId, digest, nodeIds, profiles.revision, profiles.preferred)
      } catch {
        setAiState(current => ({
          ...current,
          busy: false,
          message: 'AI 解读请求未通过校验，继续本地规则。',
        }))
        return
      }
      let responseRaw: unknown
      try {
        responseRaw = await invokeHostRef.current(DRAFT_CODE_ANNOTATIONS_COMMAND, args)
      } catch (caught) {
        if (isStale()) return
        setAiState(current => ({ ...current, busy: false, message: annotationFailureMessage(caught) }))
        return
      }
      if (isStale()) return
      const parsed = parseCodeAnnotationResponse(responseRaw, {
        versionDigest: digest,
        requestedNodeIds: nodeIds,
        graphNodes: graph.snapshot.graph.nodes,
      })
      if (!parsed.ok) {
        setAiState(current => ({ ...current, busy: false, message: AI_RESPONSE_INVALID_MESSAGE }))
        return
      }
      const previous = acceptedRef.current
      const existingItems = previous &&
        previous.codeTaskId === codeTaskId && previous.versionDigest === digest
        ? previous.items
        : []
      const mergedMap = new Map<string, CodeAnnotationItem>()
      for (const item of existingItems) mergedMap.set(item.nodeId, item)
      for (const item of parsed.sidecar.items) mergedMap.set(item.nodeId, item)
      const mergedItems = Array.from(mergedMap.values())
      const mergedSidecar: CodeAnnotationSidecar = {
        schemaVersion: 1,
        versionId: digest,
        items: mergedItems,
      }
      const validator = window.OpenSilkCodeCanvas?.validateAnnotationsSidecar
      let revalidated: { ok?: boolean; annotations?: Record<string, unknown> } | null = null
      if (typeof validator === 'function') {
        try {
          revalidated = validator(mergedSidecar, digest, graph.snapshot.graph.nodes)
        } catch {
          revalidated = null
        }
      }
      if (!revalidated || revalidated.ok !== true || !revalidated.annotations ||
        Object.keys(revalidated.annotations).length !== mergedItems.length) {
        setAiState(current => ({ ...current, busy: false, message: AI_RESPONSE_INVALID_MESSAGE }))
        return
      }
      if (isStale()) return
      const nextAttempted = new Set<string>(attempted)
      for (const id of nodeIds) nextAttempted.add(id)
      attemptedRef.current = { versionDigest: digest, ids: nextAttempted }
      acceptedRef.current = { codeTaskId, versionDigest: digest, items: mergedItems }
      mergedSidecarRef.current = mergedSidecar
      let applied = false
      const controller = destroyRef.current
      if (controller && typeof controller.applyAnnotations === 'function') {
        try {
          applied = controller.applyAnnotations(mergedSidecar) === true
        } catch {
          applied = false
        }
      }
      if (!applied) {
        const host = hostRef.current
        if (host) {
          restoreRef.current = captureRestore(host)
          presentationRef.current = captureCanvasPresentation(controller, graph)
          setMountNonce(value => value + 1)
        }
      }
      const counts = countCodeAnnotationNodes(graph.snapshot.graph.nodes, digest, nextAttempted)
      const groundedThisBatch = parsed.sidecar.items.length
      const totalGrounded = mergedItems.length
      const limitReached = nextAttempted.size >= MAX_CODE_ANNOTATION_TOTAL && counts.remaining > 0
      let message: string
      if (limitReached) {
        message = AI_LIMIT_REACHED_MESSAGE
      } else if (groundedThisBatch > 0) {
        message = counts.remaining > 0
          ? `AI 解读完成：本批 ${groundedThisBatch} 个，累计 ${totalGrounded} 个，剩余 ${counts.remaining} 个`
          : `AI 解读完成：本批 ${groundedThisBatch} 个，累计 ${totalGrounded} 个，全部已尝试`
      } else {
        message = counts.remaining > 0
          ? `本批无可解释项，保留本地规则；剩余 ${counts.remaining} 个`
          : '本批无可解释项，保留本地规则；全部已尝试'
      }
      setAiState(current => ({
        busy: false,
        message,
        completedBatches: current.completedBatches + 1,
        groundedCount: totalGrounded,
      }))
    } finally {
      if (aiSeqRef.current === seq) aiBusyRef.current = false
    }
  }

  const safeName = sanitizeHostText(displayName, 200) || '未命名任务'
  const activeGraph = view.kind === 'ready' ? view.graph : null
  const safeVersion =
    sanitizeHostText(activeGraph?.versionLabel ?? versionLabel ?? '', 120) || '未标注'
  const isReady = view.kind === 'ready'
  const activeAttempted = activeGraph &&
    attemptedRef.current && attemptedRef.current.versionDigest === activeGraph.versionDigest
    ? attemptedRef.current.ids
    : null
  const aiCounts = activeGraph
    ? countCodeAnnotationNodes(activeGraph.snapshot.graph.nodes, activeGraph.versionDigest, activeAttempted ?? [])
    : { eligible: 0, remaining: 0 }
  const aiAttemptedCount = activeAttempted ? activeAttempted.size : 0
  const aiRemainingBudget = codeAnnotationBatchLimit(aiAttemptedCount)
  const aiLimitReached = isReady && aiCounts.eligible > 0 && aiCounts.remaining > 0 && aiRemainingBudget === 0
  const aiButtonLabel = aiAttemptedCount > 0 && aiCounts.remaining > 0
    ? AI_NEXT_BATCH_LABEL
    : AI_ENTRY_LABEL
  const aiCanRequest = isReady && !aiState.busy && aiCounts.remaining > 0 && aiRemainingBudget > 0
  const aiStatusText = !isReady
    ? ''
    : aiState.busy
      ? (aiState.message ?? '')
      : aiLimitReached
        ? AI_LIMIT_REACHED_MESSAGE
        : aiState.message
          ? aiState.message
          : aiCounts.eligible === 0
            ? '没有可解读的入口或函数，保持本地规则'
            : `AI 批次：已尝试 ${aiAttemptedCount}/${aiCounts.eligible}`

  return createPortal(
    <div
      className="fw2 fw2-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="代码流程"
      aria-labelledby={titleId}
      onClick={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="fw2-modal-card fw2-codeflow-card">
        <div className="fw2-pane-head fw2-codeflow-head">
          <div className="fw2-codeflow-head-text">
            <strong id={titleId} className="fw2-codeflow-title">
              代码流程
            </strong>
            <span className="fw2-codeflow-name" title={safeName}>
              {safeName}
            </span>
            <span className="fw2-codeflow-version">版本 {safeVersion}</span>
            <span className="fw2-codeflow-static">静态分析 · 未运行</span>
            {sourceBusy && (
              <span className="fw2-codeflow-busy" role="status">
                正在按需读取源码片段…
              </span>
            )}
          </div>
          {isReady && (
            <div className="fw2-codeflow-ai">
              <button
                type="button"
                className="fw2-codeflow-ai-btn"
                data-ai-action="annotations"
                disabled={!aiCanRequest}
                onClick={() => {
                  void handleAiRequest()
                }}
              >
                {aiButtonLabel}
              </button>
              <span className="fw2-codeflow-ai-status" role="status" data-ai-status="">
                {aiStatusText}
              </span>
            </div>
          )}
          <button
            ref={closeButtonRef}
            type="button"
            aria-label="关闭代码流程"
            title="关闭"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div className="fw2-codeflow-body" aria-live="polite">
          <div ref={hostRef} className="fw2-codeflow-canvas" hidden={!isReady} />

          {view.kind === 'loading' && (
            <p className="fw2-codeflow-note" role="status">
              正在按需静态解析当前已验证版本…
            </p>
          )}

          {view.kind === 'not-registered' && (
            <div className="fw2-codeflow-empty">
              <div className="os-cc-empty">
                <div className="os-cc-empty-title">暂无可展示的代码流程</div>
                <div className="os-cc-empty-hint">
                  未找到这个代码任务的登记版本，未读取任何源码。画面保持只读，不会执行代码。
                </div>
              </div>
            </div>
          )}

          {view.kind === 'error' && (
            <div className="fw2-codeflow-error">
              <div className="fw2-issue" data-level="error" role="alert">
                {flowErrorMessage(view.code)}
              </div>
              <div className="fw2-codeflow-error-actions">
                <button type="button" onClick={() => setAttempt(value => value + 1)}>
                  重新生成
                </button>
              </div>
            </div>
          )}

          {isReady && notice && (
            <div className="fw2-codeflow-notice" role="status">
              {notice}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  )
}