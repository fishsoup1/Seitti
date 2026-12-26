import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type CompositionEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from 'react'
import {
  formatRunnerErrorsForExport,
  formatRunnerLogsForExport,
  sliceRunnerDataPage,
} from './async-runner'
import { getAppSettings } from './app-settings-store'
import { formatAppClock, formatAppDateTime, useTimestampFormat } from '../time-format'
import type {
  AsyncRunSnapshot,
  CheckpointEventRecord,
  LiveFrameInfo,
  ResumePlanV1,
  RunHistoryRecord,
  RunStepTrace,
} from './async-runner'

const DATA_PAGE_SIZE = 25
const LOG_WINDOW_SIZE = 200
const TRACE_STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  success: '成功',
  error: '失败',
  stopped: '已停止',
}

const TraceListItem = memo(function TraceListItem({
  trace,
  active,
  onSelect,
}: {
  trace: RunStepTrace
  active: boolean
  onSelect: (trace: RunStepTrace) => void
}) {
  return (
    <button
      type="button"
      role="listitem"
      className="fw2-trace-item"
      data-active={active}
      onClick={() => onSelect(trace)}
    >
      <span className="fw2-trace-dot" data-status={trace.status} aria-hidden="true" />
      <span className="fw2-trace-item-main">
        <span className="fw2-trace-item-label">{trace.label || trace.stepType || '步骤'}</span>
        <span className="fw2-trace-item-meta">
          {trace.stepType || 'step'}
          {trace.durationMs != null ? ` · ${formatTraceDuration(trace.durationMs)}` : ''}
        </span>
      </span>
      <span className="fw2-trace-item-state" data-status={trace.status}>
        {TRACE_STATUS_LABEL[trace.status] ?? trace.status}
      </span>
    </button>
  )
})

const LogTableRow = memo(function LogTableRow({
  event,
  timestampFormat,
}: {
  event: CheckpointEventRecord
  timestampFormat: ReturnType<typeof useTimestampFormat>
}) {
  return (
    <tr data-level={event.level ?? 'info'}>
      <td>{formatAppClock(event.timestampMs, { fractional: true, format: timestampFormat })}</td>
      <td>{event.message}</td>
    </tr>
  )
})

function formatTraceDuration(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(2)} s`
}

function isEmptyCellValue(value: unknown): boolean {
  if (value == null) return true
  if (typeof value === 'string') return value.trim() === ''
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length === 0
  return false
}

function formatTraceOutput(output: unknown): string {
  if (output == null) return ''
  try {
    return JSON.stringify(output, null, 2)
  } catch {
    return String(output)
  }
}

export type RunnerConsoleViewProps = {
  taskName: string
  runnerSnap: AsyncRunSnapshot | null
  savedResume: ResumePlanV1 | null
  history: readonly RunHistoryRecord[]
  columns: readonly string[]
  scheduleSummary: string
  autoExportSummary: string
  currentPageUrl: string
  showCompletionModal: boolean
  onDismissCompletionModal: () => void
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  onStartFresh: () => void
  onStartLiveRun?: () => void
  liveRuntime?: 'scrapy' | 'playwright' | null
  onResumeCheckpoint: () => void
  onPause: () => void
  onResume: () => void
  onStop: () => void
  onSaveCheckpoint: () => void
  onLoadCheckpoint: () => void
  onOpenExportDialog: (runId?: string) => void
  onOpenExportSchedule?: () => void
  onOpenTaskSettings: () => void
  onReturnToEditor: () => void
  onClearHistory: () => void
  onMarkBackup: (runId?: string) => void
  onStatus: (msg: string) => void
}

const STATUS_LABEL: Record<string, string> = {
  idle: '等待启动',
  starting: '正在启动',
  running: '正在采集',
  paused: '已暂停',
  manual_pause: '等待人工确认',
  completed: '采集已完成',
  stopped: '已停止',
  failed: '失败',
}

const MANUAL_KIND_LABEL: Record<string, string> = {
  image: '图形验证码',
  slider: '滑块验证',
  click: '点选验证',
  turnstile: 'Turnstile 验证',
  recaptcha: 'reCAPTCHA 验证',
  hcaptcha: 'hCaptcha 验证',
}

const MANUAL_KIND_HINT: Record<string, string> = {
  slider: '请按住滑块拖动到最右侧完成验证，确认页面进入目标内容后再继续采集。',
  image: '请识别图形验证码并填入网页输入框，提交通过后再继续采集。',
  click: '请按网页提示依次点选指定文字或图形，完成验证后再继续采集。',
  turnstile: '请完成 Turnstile 人机验证，待页面自动跳转或放行后再继续采集。',
  recaptcha: '请完成 reCAPTCHA 验证（必要时在预览中点击复选框），通过后再继续采集。',
  hcaptcha: '请完成 hCaptcha 验证，通过后再继续采集。',
}

const DEFAULT_MANUAL_HINT =
  '请在可见浏览器中完成登录或人机验证，完成后点击「已完成，继续执行」；如果确认无需处理，可选择「忽略并继续」。'

export function RunnerConsoleView({
  taskName,
  runnerSnap,
  savedResume,
  history,
  columns,
  scheduleSummary,
  autoExportSummary,
  currentPageUrl,
  showCompletionModal,
  onDismissCompletionModal,
  invokeHost,
  onStartFresh,
  onStartLiveRun,
  liveRuntime,
  onResumeCheckpoint,
  onPause,
  onResume,
  onStop,
  onSaveCheckpoint,
  onLoadCheckpoint,
  onOpenExportDialog,
  onOpenExportSchedule,
  onOpenTaskSettings,
  onReturnToEditor,
  onClearHistory,
  onMarkBackup,
  onStatus,
}: RunnerConsoleViewProps) {
  const [activeTab, setActiveTab] = useState<'overview' | 'data' | 'traces' | 'logs' | 'history'>('data')
  const [dataPage, setDataPage] = useState(1)
  const [dataQuery, setDataQuery] = useState('')
  const [dataFilter, setDataFilter] = useState<'all' | 'empty' | 'duplicates'>('all')
  const [dataDupKey, setDataDupKey] = useState('')
  const [dataDetailSource, setDataDetailSource] = useState<number | null>(null)
  const [selectedTraceId, setSelectedTraceId] = useState<number | null>(null)
  const [traceAutoFollow, setTraceAutoFollow] = useState(true)
  const [traceShotSrc, setTraceShotSrc] = useState('')
  const [traceShotLoading, setTraceShotLoading] = useState(false)
  const traceShotCacheRef = useRef<Map<number, string>>(new Map())
  const [showWebPreview, setShowWebPreview] = useState(false)
  const [showLiveBrowser, setShowLiveBrowser] = useState(false)
  const [livePipMode, setLivePipMode] = useState(false)
  const [livePipCollapsed, setLivePipCollapsed] = useState(false)
  const [livePipPos, setLivePipPos] = useState<{ left: number; top: number } | null>(null)
  const [livePipSize, setLivePipSize] = useState<{ width: number; height: number } | null>(null)
  const livePipRef = useRef<HTMLElement | null>(null)
  const pipDragRef = useRef<{
    mode: 'move' | 'resize'
    startX: number
    startY: number
    startLeft: number
    startTop: number
    startW: number
    startH: number
  } | null>(null)
  const [frameShot, setFrameShot] = useState<{ dataUrl: string; info: LiveFrameInfo } | null>(null)
  const [liveDragBox, setLiveDragBox] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null)
  const [liveFrameError, setLiveFrameError] = useState('')
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const decodedFrameRef = useRef<{ dataUrl: string; img: HTMLImageElement } | null>(null)
  const liveViewportRef = useRef<HTMLDivElement | null>(null)
  const liveInputRef = useRef<HTMLTextAreaElement | null>(null)
  const pointerDownRef = useRef<{ x: number; y: number; button: number } | null>(null)
  const liveDragStartRef = useRef<{ x: number; y: number } | null>(null)
  const liveDragMovedRef = useRef(false)
  const pendingWheelRef = useRef<{ x: number; y: number; dx: number; dy: number } | null>(null)
  const wheelTimerRef = useRef<number | null>(null)
  const liveWheelRef = useRef<(ev: globalThis.WheelEvent) => void>(() => undefined)
  const frameSeqRef = useRef(0)
  const autoOpenedRunRef = useRef('')
  const [onlyResourceLogs, setOnlyResourceLogs] = useState(false)
  const [onlyErrorLogs, setOnlyErrorLogs] = useState(false)
  const [showAllLogs, setShowAllLogs] = useState(false)
  const [exportedLogPreview, setExportedLogPreview] = useState('')
  const [exportedErrorPreview, setExportedErrorPreview] = useState('')
  const [manualInputNote, setManualInputNote] = useState('')
  const [manualPanelCollapsed, setManualPanelCollapsed] = useState(false)
  const [historyPage, setHistoryPage] = useState(1)
  const timestampFormat = useTimestampFormat()

  const snapshotFrame = runnerSnap?.liveFrame ?? null
  const liveFrame: LiveFrameInfo | null =
    frameShot && (!snapshotFrame || frameShot.info.seq >= snapshotFrame.seq)
      ? frameShot.info
      : (snapshotFrame ?? null)
  const liveFrameSeq = liveFrame?.seq ?? 0
  const liveRunId = runnerSnap?.runId ?? ''
  const isScrapyLive = liveRuntime === 'scrapy'
  const showLivePanel = showLiveBrowser
  const liveFrameUrl = liveFrame?.url || runnerSnap?.currentUrl || currentPageUrl || '—'
  const status = runnerSnap?.status ?? 'idle'
  const isRunning = status === 'running' || status === 'starting'
  const isPaused = status === 'paused' || status === 'manual_pause'
  const liveInPip = showLivePanel && livePipMode
  const livePipHidden = liveInPip && livePipCollapsed
  const canInteractLive = isPaused && !isScrapyLive && showLivePanel && !livePipHidden

  // Device preference: maximize the window when entering the local collection runner.
  useEffect(() => {
    if (!getAppSettings().runnerMaximize || !invokeHost) return
    let alive = true
    void (async () => {
      try {
        const maximized = await invokeHost('win_is_maximized')
        if (alive && maximized === false) await invokeHost('win_toggle_maximize')
      } catch {
        // Running in a browser preview or window API unavailable.
      }
    })()
    return () => {
      alive = false
    }
  }, [invokeHost])
  const [confirmStopReturn, setConfirmStopReturn] = useState(false)
  const [confirmClearHistory, setConfirmClearHistory] = useState(false)

  useEffect(() => {
    if (!liveRunId) return
    if (autoOpenedRunRef.current === liveRunId) return
    if (liveFrameSeq > 0 || liveRuntime === 'playwright') {
      autoOpenedRunRef.current = liveRunId
      setShowLiveBrowser(true)
    }
  }, [liveRunId, liveFrameSeq, liveRuntime])

  useEffect(() => {
    if (!liveRunId) return
    frameSeqRef.current = 0
    setFrameShot(null)
    setLiveDragBox(null)
    liveDragStartRef.current = null
    liveDragMovedRef.current = false
    setLiveFrameError('')
    traceShotCacheRef.current.clear()
    setSelectedTraceId(null)
    setTraceAutoFollow(true)
    setTraceShotSrc('')
    setTraceShotLoading(false)
    setManualInputNote('')
    setManualPanelCollapsed(false)
    setLivePipCollapsed(false)
    setDataQuery('')
    setDataFilter('all')
    setDataDupKey('')
    setDataDetailSource(null)
    setDataPage(1)
    setShowAllLogs(false)
  }, [liveRunId])

  useEffect(() => {
    if (!showLivePanel || !invokeHost || !liveRunId || isScrapyLive || livePipHidden) return
    let stopped = false
    let inFlight = false
    let timer: number | undefined
    const keepPolling = isRunning || isPaused
    const intervalMs = 110
    const schedule = () => {
      if (stopped || !keepPolling || timer !== undefined) return
      timer = window.setTimeout(() => {
        timer = undefined
        void tick()
      }, intervalMs)
    }
    const tick = async () => {
      if (stopped || inFlight) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        schedule()
        return
      }
      inFlight = true
      try {
        const res = await invokeHost('flow_v2_live_frame', {
          runId: liveRunId,
          sinceSeq: frameSeqRef.current,
        })
        if (stopped) return
        const r = res as {
          ok?: boolean
          unchanged?: boolean
          reason?: string
          message?: string
          error?: string
          seq?: number
          dataUrl?: string
          url?: string
          action?: string
          width?: number
          height?: number
          rect?: { x?: number; y?: number; width?: number; height?: number } | null
        } | null
        if (r?.ok && !r.unchanged && typeof r.seq === 'number' && r.dataUrl) {
          frameSeqRef.current = r.seq
          const rect =
            r.rect && typeof r.rect === 'object'
              ? {
                  x: Number(r.rect.x) || 0,
                  y: Number(r.rect.y) || 0,
                  width: Number(r.rect.width) || 0,
                  height: Number(r.rect.height) || 0,
                }
              : null
          setFrameShot({
            dataUrl: r.dataUrl,
            info: {
              seq: r.seq,
              url: r.url ?? '',
              action: r.action ?? '',
              message: r.message ?? '',
              ts: Date.now(),
              width: Number(r.width) || 1280,
              height: Number(r.height) || 720,
              rect,
            },
          })
          setLiveFrameError('')
        } else if (r && r.ok === false && r.reason !== 'no_frame') {
          setLiveFrameError(r.message || r.error || '读取实时网页画面失败')
        }
      } catch (err) {
        if (!stopped) {
          setLiveFrameError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        inFlight = false
      }
      schedule()
    }
    const onVis = () => {
      if (document.visibilityState !== 'hidden' && keepPolling) {
        if (timer !== undefined) {
          window.clearTimeout(timer)
          timer = undefined
        }
        void tick()
      }
    }
    const hasVisEvents = typeof document !== 'undefined' && typeof document.addEventListener === 'function'
    if (hasVisEvents) document.addEventListener('visibilitychange', onVis)
    void tick()
    return () => {
      stopped = true
      if (timer !== undefined) window.clearTimeout(timer)
      if (hasVisEvents) document.removeEventListener('visibilitychange', onVis)
    }
  }, [showLivePanel, invokeHost, liveRunId, isScrapyLive, isRunning, isPaused, livePipHidden])

  const drawFrameCanvas = (
    img: HTMLImageElement,
    info: LiveFrameInfo,
    dragBox: { x1: number; y1: number; x2: number; y2: number } | null
  ) => {
    const canvas = canvasRef.current
    if (!canvas) return
    const w = Math.max(1, Math.round(info.width || img.naturalWidth || 1280))
    const h = Math.max(1, Math.round(info.height || img.naturalHeight || 720))
    if (canvas.width !== w) canvas.width = w
    if (canvas.height !== h) canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, w, h)
    ctx.drawImage(img, 0, 0, w, h)
    const rect = info.rect
    if (rect && rect.width >= 2 && rect.height >= 2) {
      const x = Math.max(0, Math.min(w - 2, rect.x))
      const y = Math.max(0, Math.min(h - 2, rect.y))
      const rw = Math.max(2, Math.min(w - x, rect.width))
      const rh = Math.max(2, Math.min(h - y, rect.height))
      ctx.save()
      ctx.fillStyle = 'rgba(56, 189, 248, 0.16)'
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.95)'
      ctx.lineWidth = Math.max(2, Math.round(w / 640))
      ctx.fillRect(x, y, rw, rh)
      ctx.strokeRect(x + 1, y + 1, Math.max(1, rw - 2), Math.max(1, rh - 2))
      ctx.restore()
    }
    if (dragBox) {
      const x1 = Math.max(0, Math.min(w, dragBox.x1))
      const y1 = Math.max(0, Math.min(h, dragBox.y1))
      const x2 = Math.max(0, Math.min(w, dragBox.x2))
      const y2 = Math.max(0, Math.min(h, dragBox.y2))
      const rx = Math.min(x1, x2)
      const ry = Math.min(y1, y2)
      const rw = Math.abs(x2 - x1)
      const rh = Math.abs(y2 - y1)
      if (rw >= 2 && rh >= 2) {
        ctx.save()
        ctx.fillStyle = 'rgba(250, 204, 21, 0.14)'
        ctx.strokeStyle = 'rgba(250, 204, 21, 0.95)'
        ctx.lineWidth = Math.max(2, Math.round(w / 640))
        ctx.setLineDash([8, 5])
        ctx.fillRect(rx, ry, rw, rh)
        ctx.strokeRect(rx, ry, rw, rh)
        ctx.restore()
      }
    }
  }

  useEffect(() => {
    if (!frameShot || !showLivePanel || livePipHidden) return
    const { dataUrl, info } = frameShot
    if (decodedFrameRef.current?.dataUrl === dataUrl) {
      drawFrameCanvas(decodedFrameRef.current.img, info, liveDragBox)
      return
    }
    let cancelled = false
    const img = new Image()
    img.onload = () => {
      if (cancelled) return
      decodedFrameRef.current = { dataUrl, img }
      drawFrameCanvas(img, info, liveDragBox)
    }
    img.onerror = () => {
      if (!cancelled) setLiveFrameError('实时网页画面解码失败')
    }
    img.src = dataUrl
    return () => {
      cancelled = true
    }
  }, [frameShot?.dataUrl, showLivePanel, livePipHidden])

  useEffect(() => {
    if (!frameShot || !showLivePanel || livePipHidden) return
    const decoded = decodedFrameRef.current
    if (!decoded || decoded.dataUrl !== frameShot.dataUrl) return
    drawFrameCanvas(decoded.img, frameShot.info, liveDragBox)
  }, [frameShot?.info, liveDragBox, showLivePanel, livePipHidden])

  useEffect(() => {
    const el = livePipRef.current
    if (!el) return
    if (livePipPos) {
      el.style.setProperty('--pip-left', `${livePipPos.left}px`)
      el.style.setProperty('--pip-top', `${livePipPos.top}px`)
    } else {
      el.style.removeProperty('--pip-left')
      el.style.removeProperty('--pip-top')
    }
    if (livePipSize) {
      el.style.setProperty('--pip-w', `${livePipSize.width}px`)
      el.style.setProperty('--pip-h', `${livePipSize.height}px`)
    } else {
      el.style.removeProperty('--pip-w')
      el.style.removeProperty('--pip-h')
    }
  }, [livePipPos, livePipSize, liveInPip, livePipHidden])

  useEffect(() => {
    const node = liveViewportRef.current
    const hasFrame = frameShot !== null
    if (!showLivePanel || isScrapyLive || !hasFrame || !node || livePipHidden) return
    const listener = (ev: globalThis.WheelEvent) => liveWheelRef.current(ev)
    node.addEventListener('wheel', listener, { passive: false })
    return () => node.removeEventListener('wheel', listener)
  }, [showLivePanel, isScrapyLive, frameShot !== null, livePipHidden])

  useEffect(
    () => () => {
      if (wheelTimerRef.current !== null) window.clearTimeout(wheelTimerRef.current)
    },
    []
  )

  const displayRows = runnerSnap?.rows ?? []
  const displayCols = runnerSnap?.columns.length ? runnerSnap.columns : columns

  function mapPointerToFrame(clientX: number, clientY: number): { x: number; y: number } | null {
    const canvas = canvasRef.current
    if (!canvas || !liveFrame) return null
    const box = canvas.getBoundingClientRect()
    const srcW = Math.max(1, liveFrame.width || canvas.width || 1)
    const srcH = Math.max(1, liveFrame.height || canvas.height || 1)
    if (box.width <= 0 || box.height <= 0) return null
    const scale = Math.min(box.width / srcW, box.height / srcH)
    if (scale <= 0) return null
    const offsetX = (box.width - srcW * scale) / 2
    const offsetY = (box.height - srcH * scale) / 2
    const x = (clientX - box.left - offsetX) / scale
    const y = (clientY - box.top - offsetY) / scale
    if (x < 0 || y < 0 || x > srcW || y > srcH) return null
    return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 }
  }

  function sendLiveAction(action: Record<string, unknown>): void {
    if (!invokeHost || !liveRunId || !canInteractLive) return
    void invokeHost('flow_v2_live_action', { runId: liveRunId, action })
      .then(res => {
        const r = res as { ok?: boolean; message?: string } | null
        if (r && r.ok === false && r.message) setLiveFrameError(r.message)
      })
      .catch(err => {
        setLiveFrameError(err instanceof Error ? err.message : String(err))
      })
  }

  function toggleLiveBrowser(): void {
    const next = !showLiveBrowser
    setShowLiveBrowser(next)
    if (!next) {
      setLivePipCollapsed(false)
      setLivePipMode(false)
    }
  }

  function handlePipPointerDown(e: PointerEvent<HTMLElement>, mode: 'move' | 'resize'): void {
    if (!liveInPip) return
    if (mode === 'move') {
      const target = e.target as HTMLElement | null
      if (target?.closest('button, input, select, textarea, a')) return
    }
    const el = livePipRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    pipDragRef.current = {
      mode,
      startX: e.clientX,
      startY: e.clientY,
      startLeft: rect.left,
      startTop: rect.top,
      startW: rect.width,
      startH: rect.height,
    }
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // Pointer capture unsupported.
    }
  }

  function handlePipPointerMove(e: PointerEvent<HTMLElement>): void {
    const drag = pipDragRef.current
    if (!drag) return
    const dx = e.clientX - drag.startX
    const dy = e.clientY - drag.startY
    if (drag.mode === 'move') {
      const left = Math.min(Math.max(8, drag.startLeft + dx), Math.max(8, window.innerWidth - 120))
      const top = Math.min(Math.max(8, drag.startTop + dy), Math.max(8, window.innerHeight - 64))
      setLivePipPos({ left: Math.round(left), top: Math.round(top) })
      return
    }
    const width = Math.min(Math.max(300, drag.startW - dx), Math.max(300, window.innerWidth - drag.startLeft - 8))
    const height = Math.min(Math.max(220, drag.startH + dy), Math.max(220, window.innerHeight - drag.startTop - 8))
    setLivePipSize({ width: Math.round(width), height: Math.round(height) })
  }

  function handlePipPointerUp(): void {
    pipDragRef.current = null
  }

  function handleLivePointerDown(e: PointerEvent<HTMLDivElement>): void {
    if (!canInteractLive) return
    liveInputRef.current?.focus({ preventScroll: true })
    pointerDownRef.current = { x: e.clientX, y: e.clientY, button: e.button }
    liveDragStartRef.current = mapPointerToFrame(e.clientX, e.clientY)
    liveDragMovedRef.current = false
    setLiveDragBox(null)
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // Pointer capture unsupported in some embedded engines.
    }
  }

  function handleLivePointerMove(e: PointerEvent<HTMLDivElement>): void {
    if (!canInteractLive) return
    const down = pointerDownRef.current
    const start = liveDragStartRef.current
    if (!down || !start) return
    if (!liveDragMovedRef.current && Math.hypot(e.clientX - down.x, e.clientY - down.y) <= 8) return
    liveDragMovedRef.current = true
    const pt = mapPointerToFrame(e.clientX, e.clientY)
    if (!pt) return
    setLiveDragBox({ x1: start.x, y1: start.y, x2: pt.x, y2: pt.y })
  }

  function handleLivePointerCancel(): void {
    pointerDownRef.current = null
    liveDragStartRef.current = null
    liveDragMovedRef.current = false
    setLiveDragBox(null)
  }

  function handleLivePointerUp(e: PointerEvent<HTMLDivElement>): void {
    const down = pointerDownRef.current
    const dragStart = liveDragStartRef.current
    const dragged = liveDragMovedRef.current
    pointerDownRef.current = null
    liveDragStartRef.current = null
    liveDragMovedRef.current = false
    setLiveDragBox(null)
    if (!canInteractLive || !down) return
    const button = down.button === 2 ? 'right' : down.button === 1 ? 'middle' : 'left'
    if (dragged && dragStart) {
      const end = mapPointerToFrame(e.clientX, e.clientY)
      if (!end) return
      if (Math.hypot(end.x - dragStart.x, end.y - dragStart.y) < 2) return
      sendLiveAction({
        action: 'drag',
        x1: dragStart.x,
        y1: dragStart.y,
        x2: end.x,
        y2: end.y,
        button,
        steps: 12,
      })
      return
    }
    if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > 8) return
    const pt = mapPointerToFrame(e.clientX, e.clientY)
    if (!pt) return
    sendLiveAction({ action: 'click', x: pt.x, y: pt.y, button })
  }

  function handleLiveWheel(ev: globalThis.WheelEvent): void {
    if (!canInteractLive) return
    ev.preventDefault()
    const pt = mapPointerToFrame(ev.clientX, ev.clientY)
    if (!pt) return
    const prev = pendingWheelRef.current
    pendingWheelRef.current = {
      x: pt.x,
      y: pt.y,
      dx: (prev?.dx ?? 0) + ev.deltaX,
      dy: (prev?.dy ?? 0) + ev.deltaY,
    }
    if (wheelTimerRef.current === null) {
      wheelTimerRef.current = window.setTimeout(() => {
        wheelTimerRef.current = null
        const pending = pendingWheelRef.current
        pendingWheelRef.current = null
        if (pending) {
          sendLiveAction({
            action: 'scroll',
            x: pending.x,
            y: pending.y,
            dx: pending.dx,
            dy: pending.dy,
          })
        }
      }, 70)
    }
  }
  liveWheelRef.current = handleLiveWheel

  function handleLiveKeyDown(e: KeyboardEvent<HTMLTextAreaElement>): void {
    if (!canInteractLive) return
    if (e.nativeEvent.isComposing || e.key === 'Process' || e.keyCode === 229) return
    const key = e.key
    const navKeys = ['Tab', 'Escape', 'Enter', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']
    if (navKeys.includes(key)) {
      e.preventDefault()
      if (key === 'Escape') {
        sendLiveAction({ action: 'key', key })
        e.currentTarget.blur()
        return
      }
      if (key === 'Tab') {
        sendLiveAction({ action: 'key', key: e.shiftKey ? 'Shift+Tab' : 'Tab' })
        return
      }
      sendLiveAction({ action: 'key', key })
      return
    }
    if ((e.ctrlKey || e.metaKey) && key.toLowerCase() === 'a') {
      e.preventDefault()
      sendLiveAction({ action: 'key', key: 'Control+A' })
      return
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return
    if (key.length === 1) {
      e.preventDefault()
      sendLiveAction({ action: 'text', text: key })
    }
  }

  function handleLivePaste(e: ClipboardEvent<HTMLTextAreaElement>): void {
    if (!canInteractLive) return
    const text = e.clipboardData.getData('text')
    if (!text) return
    e.preventDefault()
    sendLiveAction({ action: 'text', text })
  }

  function handleLiveCompositionEnd(e: CompositionEvent<HTMLTextAreaElement>): void {
    if (!canInteractLive) return
    const text = e.currentTarget.value
    if (!text) return
    e.currentTarget.value = ''
    sendLiveAction({ action: 'text', text })
  }

  const dataInspector = useMemo(() => {
    if (activeTab !== 'data') {
      return {
        all: [] as Array<{ sourceIndex: number; row: Record<string, string>; key: string }>,
        filtered: [] as Array<{ sourceIndex: number; row: Record<string, string>; dupCount: number }>,
        emptyCount: 0,
        duplicateRowCount: 0,
      }
    }
    const dupKeyOf = (row: Record<string, string>): string => {
      if (dataDupKey) return row[dataDupKey] ?? ''
      let hasSep = false
      const vals = new Array<string>(displayCols.length)
      for (let i = 0; i < displayCols.length; i += 1) {
        const v = String(row[displayCols[i]!] ?? '')
        if (v.includes('\x1f')) hasSep = true
        vals[i] = v
      }
      return hasSep ? JSON.stringify(vals) : vals.join('\x1f')
    }
    const all = displayRows.map((row, index) => ({
      sourceIndex: index + 1,
      row,
      key: dupKeyOf(row),
    }))
    const dupCounts = new Map<string, number>()
    for (const item of all) {
      dupCounts.set(item.key, (dupCounts.get(item.key) ?? 0) + 1)
    }
    let emptyCount = 0
    let duplicateRowCount = 0
    const query = dataQuery.trim().toLowerCase()
    const filtered: Array<{ sourceIndex: number; row: Record<string, string>; dupCount: number }> = []
    for (const item of all) {
      const hasEmpty = displayCols.some(c => isEmptyCellValue(item.row[c]))
      const dupCount = dupCounts.get(item.key) ?? 1
      if (hasEmpty) emptyCount += 1
      if (dupCount > 1) duplicateRowCount += 1
      if (dataFilter === 'empty' && !hasEmpty) continue
      if (dataFilter === 'duplicates' && dupCount <= 1) continue
      if (query) {
        if (!displayCols.some(c => String(item.row[c] ?? '').toLowerCase().includes(query))) continue
      }
      filtered.push({ sourceIndex: item.sourceIndex, row: item.row, dupCount })
    }
    return { all, filtered, emptyCount, duplicateRowCount }
  }, [activeTab, displayRows, displayCols, dataQuery, dataFilter, dataDupKey])

  const pagedData = useMemo(() => {
    const page = sliceRunnerDataPage(
      dataInspector.filtered.map(item => item.row),
      dataPage,
      DATA_PAGE_SIZE
    )
    return {
      ...page,
      items: page.items.map(item => ({
        ...item,
        originalIndex: dataInspector.filtered[item.sourceIndex - 1]?.sourceIndex ?? item.sourceIndex,
        dupCount: dataInspector.filtered[item.sourceIndex - 1]?.dupCount ?? 1,
      })),
    }
  }, [dataInspector.filtered, dataPage])

  const dataDetailRow = useMemo(() => {
    if (dataDetailSource == null) return null
    const row = displayRows[dataDetailSource - 1]
    return row ? { sourceIndex: dataDetailSource, row } : null
  }, [displayRows, dataDetailSource])

  const traces = useMemo(() => runnerSnap?.traces ?? [], [runnerSnap?.traces])
  const selectedTrace = useMemo(
    () => traces.find(t => t.traceId === selectedTraceId) ?? null,
    [traces, selectedTraceId]
  )
  const selectedTraceOutputText = useMemo(
    () => (selectedTrace?.output != null ? formatTraceOutput(selectedTrace.output) : '{}'),
    [selectedTrace]
  )
  const hasTraceError = traces.some(t => t.status === 'error')

  useEffect(() => {
    if (activeTab !== 'traces' || !traceAutoFollow) return
    const last = traces[traces.length - 1]
    if (last && last.traceId !== selectedTraceId) setSelectedTraceId(last.traceId)
  }, [activeTab, traceAutoFollow, traces, selectedTraceId])

  useEffect(() => {
    if (
      activeTab !== 'traces' ||
      !selectedTrace ||
      !selectedTrace.hasShot ||
      !invokeHost ||
      !liveRunId
    ) {
      setTraceShotSrc('')
      setTraceShotLoading(false)
      return
    }
    const traceId = selectedTrace.traceId
    const cached = traceShotCacheRef.current.get(traceId)
    if (cached) {
      setTraceShotSrc(cached)
      setTraceShotLoading(false)
      return
    }
    let alive = true
    setTraceShotLoading(true)
    setTraceShotSrc('')
    void invokeHost('flow_v2_live_trace_shot', { runId: liveRunId, traceId })
      .then(res => {
        if (!alive) return
        const r = res as { ok?: boolean; dataUrl?: string } | null
        if (r && r.ok && r.dataUrl) {
          traceShotCacheRef.current.set(traceId, r.dataUrl)
          setTraceShotSrc(r.dataUrl)
        }
      })
      .catch(() => {
        if (alive) setTraceShotSrc('')
      })
      .finally(() => {
        if (alive) setTraceShotLoading(false)
      })
    return () => {
      alive = false
    }
  }, [activeTab, selectedTrace?.traceId, selectedTrace?.hasShot, invokeHost, liveRunId])

  const selectTrace = useCallback((trace: RunStepTrace): void => {
    setTraceAutoFollow(false)
    setSelectedTraceId(trace.traceId)
  }, [])

  const filteredLogs = useMemo(() => {
    const raw = (runnerSnap?.events ?? []).slice(-1000).reverse()
    return raw.filter(ev => {
      if (onlyErrorLogs && ev.level !== 'warn' && ev.level !== 'error') return false
      if (onlyResourceLogs && ev.level !== 'resource' && ev.kind !== 'action-started') return false
      return true
    })
  }, [runnerSnap?.events, onlyResourceLogs, onlyErrorLogs])
  const logsTruncated = !showAllLogs && filteredLogs.length > LOG_WINDOW_SIZE
  const logSliceStart = logsTruncated ? filteredLogs.length - LOG_WINDOW_SIZE : 0
  const visibleLogs = logsTruncated ? filteredLogs.slice(logSliceStart) : filteredLogs

  const historyPageSize = 10
  const historyTotalPages = Math.max(1, Math.ceil(history.length / historyPageSize))
  const safeHistoryPage = Math.max(1, Math.min(historyTotalPages, historyPage))
  const visibleHistory = history.slice(
    (safeHistoryPage - 1) * historyPageSize,
    safeHistoryPage * historyPageSize
  )

  useEffect(() => {
    if (status !== 'manual_pause') setManualPanelCollapsed(false)
  }, [status])

  const manualKind = runnerSnap?.manualPauseKind ?? ''
  const manualKindLabel = MANUAL_KIND_LABEL[manualKind] ?? ''
  const manualHint = MANUAL_KIND_HINT[manualKind] ?? DEFAULT_MANUAL_HINT

  function finishManualPause(mode: 'done' | 'ignore' | 'abort'): void {
    setManualInputNote('')
    setManualPanelCollapsed(false)
    if (mode === 'abort') {
      onStatus('已中止人工确认并停止采集')
      onStop()
      return
    }
    onStatus(mode === 'done' ? '已完成人工确认，继续执行采集' : '已选择忽略当前人工验证节点并继续')
    onResume()
  }

  function viewLiveFromManual(): void {
    setShowLiveBrowser(true)
    setLivePipCollapsed(false)
    setManualPanelCollapsed(true)
  }

  function handleReturnClick(): void {
    if (isRunning || isPaused) {
      setConfirmStopReturn(true)
      return
    }
    onReturnToEditor()
  }

  function closeMoreMenu(e: MouseEvent<HTMLElement>): void {
    e.currentTarget.closest('details')?.removeAttribute('open')
  }

  function handleExportLogs(): void {
    const txt = formatRunnerLogsForExport(runnerSnap?.events ?? [], 'txt')
    setExportedLogPreview(txt)
    onStatus(`已生成任务日志文本（共 ${(runnerSnap?.events ?? []).length} 条，UTF-8）`)
  }

  const elapsedSec = runnerSnap?.elapsedSec ?? Math.floor((runnerSnap?.elapsedMs ?? 0) / 1000)
  const avgPerMin =
    runnerSnap?.rowsPerMin ?? (elapsedSec > 0 ? Math.floor((displayRows.length / elapsedSec) * 60) : 0)

  return (
    <div className="fw2-subview" aria-label="本地运行器与断点续采">
      {/* Top Runner Title Bar (FR-RUN-01 / FR-RUN-02 / FR-RUN-05) */}
      <div className="fw2-pane-head fw2-runner-head">
        <div className="fw2-inline fw2-runner-title">
          <strong>本地采集 · {taskName}</strong>
          <span
            className="fw2-badge"
            data-tone={status === 'manual_pause' || status === 'failed' ? 'warn' : 'ok'}
          >
            {STATUS_LABEL[status] ?? status}
          </span>
          {liveRuntime && (
            <span className="fw2-badge">
              {liveRuntime === 'scrapy' ? 'Scrapy 静态' : 'Playwright 动态'}
            </span>
          )}
        </div>
        <div className="fw2-inline fw2-runner-actions">
          {isRunning && (
            <button type="button" onClick={onPause}>
              暂停
            </button>
          )}
          {isPaused && (
            <button type="button" className="fw2-primary" onClick={onResume}>
              继续采集
            </button>
          )}
          {!isRunning && !isPaused && (
            <button type="button" onClick={onStartFresh}>
              {status === 'completed' || status === 'stopped' ? '重新采集' : '开始采集'}
            </button>
          )}
          {(isRunning || isPaused) && (
            <button type="button" onClick={onStop}>
              停止
            </button>
          )}
          <button
            type="button"
            className="fw2-primary"
            disabled={displayRows.length === 0}
            onClick={() => onOpenExportDialog(runnerSnap?.runId)}
          >
            导出数据
          </button>
          {onOpenExportSchedule && (
            <button
              type="button"
              title="打开定时与导出页面（不自动开启定时或执行入库）"
              onClick={onOpenExportSchedule}
            >
              定时与导出
            </button>
          )}
          <button type="button" onClick={handleReturnClick}>
            返回任务列表
          </button>
          <button
            type="button"
            className="fw2-runner-live-toggle"
            data-active={showLiveBrowser}
            title={showLiveBrowser ? '点击这里隐藏网页' : '点击这里显示网页'}
            onClick={toggleLiveBrowser}
          >
            {showLiveBrowser ? '隐藏网页' : '显示网页'}
          </button>
          <details className="fw2-more-menu">
            <summary className="fw2-more-trigger">更多 ⋯</summary>
            <div className="fw2-more-menu-panel">
              <button
                type="button"
                data-active={showWebPreview}
                onClick={e => {
                  setShowWebPreview(v => !v)
                  closeMoreMenu(e)
                }}
              >
                {showWebPreview ? '隐藏网页地址' : '显示网页地址'}
              </button>
              {onStartLiveRun && (
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={e => {
                    onStartLiveRun()
                    closeMoreMenu(e)
                  }}
                >
                  启动真网页采集
                </button>
              )}
              <button
                type="button"
                disabled={!savedResume}
                onClick={e => {
                  onResumeCheckpoint()
                  closeMoreMenu(e)
                }}
              >
                从断点续采 ({savedResume?.listOffset ?? 0})
              </button>
              <button
                type="button"
                disabled={!runnerSnap}
                onClick={e => {
                  onSaveCheckpoint()
                  closeMoreMenu(e)
                }}
              >
                保存检查点
              </button>
              <button
                type="button"
                onClick={e => {
                  onLoadCheckpoint()
                  closeMoreMenu(e)
                }}
              >
                读取检查点
              </button>
              <button
                type="button"
                onClick={e => {
                  onOpenTaskSettings()
                  closeMoreMenu(e)
                }}
              >
                任务设置
              </button>
            </div>
          </details>
        </div>
      </div>

      {/* Running Close Confirmation (FR-RUN-06 / RC-10) */}
      {confirmStopReturn && (
        <div className="fw2-pause-banner" role="dialog" aria-label="停止并关闭运行器确认">
          <span>当前正在采集，确定停止并关闭？已采集数据将安全保存。</span>
          <div className="fw2-inline">
            <button type="button" onClick={() => setConfirmStopReturn(false)}>
              取消
            </button>
            <button
              type="button"
              className="fw2-primary"
              onClick={() => {
                setConfirmStopReturn(false)
                onStop()
                onReturnToEditor()
              }}
            >
              确定停止并关闭
            </button>
          </div>
        </div>
      )}

      {/* Manual Intervention / Human Verification Gate (FR-RUN-12 / FR-CAP-02, strictly human-in-the-loop) */}
      {status === 'manual_pause' && manualPanelCollapsed && (
        <div className="fw2-manual-bar" role="dialog" aria-label="人工确认等待条">
          <span className="fw2-manual-bar-dot" aria-hidden="true" />
          <strong>等待人工确认</strong>
          {manualKindLabel && <span className="fw2-badge">{manualKindLabel}</span>}
          <span className="fw2-manual-bar-note">
            {runnerSnap?.pauseReason ||
              '检测到目标站点要求登录或人机确认，请在可见浏览器中手动完成后继续。'}
          </span>
          <div className="fw2-inline fw2-manual-bar-actions">
            <button type="button" onClick={() => setManualPanelCollapsed(false)}>
              展开
            </button>
            <button type="button" className="fw2-primary" onClick={() => finishManualPause('done')}>
              已完成，继续执行
            </button>
            <button type="button" onClick={() => finishManualPause('abort')}>
              中止采集
            </button>
          </div>
        </div>
      )}
      {status === 'manual_pause' && !manualPanelCollapsed && (
        <div className="fw2-pause-banner fw2-manual-card" role="dialog" aria-label="人工验证与登录确认面板">
          <div className="fw2-manual-card-head">
            <div className="fw2-manual-card-title">
              <strong>人工确认暂停（绝不自动破解验证码或绕过 Cloudflare）</strong>
              {manualKindLabel && <span className="fw2-badge">{manualKindLabel}</span>}
            </div>
            <div className="fw2-inline fw2-manual-card-tools">
              <button type="button" onClick={viewLiveFromManual}>
                查看实时网页
              </button>
              <button type="button" onClick={() => setManualPanelCollapsed(true)}>
                收起为悬浮条
              </button>
            </div>
          </div>
          <div className="fw2-manual-instructions">
            <span className="fw2-manual-note">
              {runnerSnap?.pauseReason ||
                '检测到目标站点要求登录或人机确认，请在可见浏览器中手动完成后提交继续或选择忽略。'}
            </span>
            <span className="fw2-manual-hint">{manualHint}</span>
            <span className="fw2-manual-url" title={liveFrameUrl}>
              当前页面：{liveFrameUrl}
            </span>
          </div>
          <div className="fw2-inline fw2-manual-actions">
            <input
              aria-label="人工确认备注或验证码输入"
              placeholder="可选：填写人工确认备注"
              value={manualInputNote}
              onChange={e => setManualInputNote(e.target.value)}
            />
            <button type="button" className="fw2-primary" onClick={() => finishManualPause('done')}>
              已完成，继续执行
            </button>
            <button type="button" onClick={() => finishManualPause('ignore')}>
              忽略并继续
            </button>
            <button type="button" onClick={() => finishManualPause('abort')}>
              中止采集
            </button>
          </div>
        </div>
      )}

      {/* Status Ring & Stats Summary (FR-RUN-03 / FR-RUN-04 / FR-RUN-11) */}
      <div className="fw2-runner-hero">
        <div
          className="fw2-runner-ring"
          data-state={status}
          aria-label="已采集到数据进度环"
        >
          <strong>{displayRows.length}</strong>
          <small>条数据</small>
        </div>
        <div className="fw2-runner-hero-meta">
          <div className="fw2-inline">
            <strong>{STATUS_LABEL[status] ?? status}</strong>
            {runnerSnap?.lot && <span className="fw2-badge">批次 {runnerSnap.lot}</span>}
          </div>
          <div className="fw2-runner-stats">
            <span>重复 {runnerSnap?.duplicates ?? 0} 条</span>
            <span>用时 {elapsedSec} 秒</span>
            <span>平均 {avgPerMin} 条/分钟</span>
          </div>
          {showWebPreview && (
            <div className="fw2-runner-url" aria-label="运行器网页状态预览">
              当前页面：{runnerSnap?.currentUrl || currentPageUrl || '—'}
            </div>
          )}
          {runnerSnap?.lastWarning && (
            <div className="fw2-issue" data-level="warning">
              {runnerSnap.lastWarning}
            </div>
          )}
        </div>
        {showCompletionModal && status === 'completed' && (
          <button
            type="button"
            className="fw2-quiet fw2-runner-dismiss"
            title="收起采集完成提示"
            aria-label="收起采集完成提示"
            onClick={onDismissCompletionModal}
          >
            ×
          </button>
        )}
      </div>

      {/* 4 Tabs Navigation (FR-RUN-07..10) */}
      {livePipHidden && (
        <div className="fw2-runner-pip-launcher" role="dialog" aria-label="实时网页画中画已收起">
          <span className="fw2-runner-live-dot" data-live={isRunning || isPaused} />
          <strong>实时网页</strong>
          {liveFrame && <span className="fw2-badge">第 {liveFrame.seq} 帧</span>}
          <span className="fw2-runner-pip-launcher-url" title={liveFrameUrl}>
            {liveFrameUrl}
          </span>
          <div className="fw2-inline fw2-runner-pip-launcher-actions">
            <button type="button" onClick={() => setLivePipCollapsed(false)}>
              展开
            </button>
            <button
              type="button"
              onClick={() => {
                setLivePipCollapsed(false)
                setLivePipMode(false)
              }}
            >
              停靠
            </button>
            <button type="button" onClick={toggleLiveBrowser}>
              隐藏
            </button>
          </div>
        </div>
      )}
      {showLivePanel && (
        <section
          ref={livePipRef}
          className={`fw2-runner-live${liveInPip ? ' fw2-runner-live-pip' : ''}${
            livePipHidden ? ' fw2-runner-live-pip-collapsed' : ''
          }`}
          data-pip-pos={liveInPip && livePipPos ? 'custom' : undefined}
          aria-label="实时网页画面"
          onPointerMove={liveInPip ? handlePipPointerMove : undefined}
          onPointerUp={liveInPip ? handlePipPointerUp : undefined}
          onPointerCancel={liveInPip ? handlePipPointerUp : undefined}
        >
          <div
            className="fw2-runner-live-head"
            onPointerDown={liveInPip ? e => handlePipPointerDown(e, 'move') : undefined}
          >
            <div className="fw2-inline">
              <span className="fw2-runner-live-dot" data-live={isRunning || isPaused} />
              <strong>实时网页</strong>
              <span className="fw2-badge">
                {isScrapyLive ? 'Scrapy 静态引擎' : 'Playwright 浏览器'}
              </span>
              {!isScrapyLive && (
                <span className="fw2-badge" data-tone={canInteractLive ? 'ok' : undefined}>
                  {canInteractLive ? '可交互' : '实时画面'}
                </span>
              )}
              {liveFrame && <span className="fw2-badge">第 {liveFrame.seq} 帧</span>}
            </div>
            <div className="fw2-inline fw2-runner-live-tools">
              {!isScrapyLive && (
                <>
                  <button
                    type="button"
                    className="fw2-runner-live-nav"
                    disabled={!canInteractLive}
                    onClick={() => sendLiveAction({ action: 'back' })}
                    title="网页后退"
                  >
                    后退
                  </button>
                  <button
                    type="button"
                    className="fw2-runner-live-nav"
                    disabled={!canInteractLive}
                    onClick={() => sendLiveAction({ action: 'forward' })}
                    title="网页前进"
                  >
                    前进
                  </button>
                  <button
                    type="button"
                    className="fw2-runner-live-nav"
                    disabled={!canInteractLive}
                    onClick={() => sendLiveAction({ action: 'reload' })}
                    title="刷新网页"
                  >
                    刷新
                  </button>
                </>
              )}
              <span className="fw2-runner-live-url" title={liveFrameUrl}>
                {liveFrameUrl}
              </span>
              {liveInPip ? (
                <>
                  <button
                    type="button"
                    className="fw2-runner-live-nav"
                    onClick={() => setLivePipCollapsed(true)}
                    title="收起为悬浮条，保持实时画面接收"
                  >
                    收起
                  </button>
                  <button
                    type="button"
                    className="fw2-runner-live-nav"
                    onClick={() => {
                      setLivePipCollapsed(false)
                      setLivePipMode(false)
                    }}
                    title="恢复停靠预览"
                  >
                    停靠
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="fw2-runner-live-nav"
                  onClick={() => {
                    setLivePipCollapsed(false)
                    setLivePipMode(true)
                  }}
                  title="切换为可拖动、可缩放的画中画浮动预览"
                >
                  画中画
                </button>
              )}
            </div>
          </div>
          {isScrapyLive ? (
            <div className="fw2-runner-live-empty">
              当前任务由 Scrapy 静态引擎执行，不产生浏览器网页画面。关闭「本地采集优先启动加速模式」或切换为可视化浏览器后重新采集，即可在这里实时查看网页。
            </div>
          ) : (
            <>
              {liveFrameError && (
                <div className="fw2-runner-live-error" data-level="warning">
                  {liveFrameError}
                </div>
              )}
              {frameShot ? (
                <div
                  ref={liveViewportRef}
                  className="fw2-runner-live-viewport"
                  data-interactive={canInteractLive}
                  onPointerDown={handleLivePointerDown}
                  onPointerMove={handleLivePointerMove}
                  onPointerUp={handleLivePointerUp}
                  onPointerCancel={handleLivePointerCancel}
                  onContextMenu={e => {
                    if (canInteractLive) e.preventDefault()
                  }}
                >
                  <canvas
                    ref={canvasRef}
                    className="fw2-runner-live-frame"
                    role="img"
                    aria-label="采集过程实时网页画面"
                  />
                  <textarea
                    ref={liveInputRef}
                    className="fw2-runner-live-input"
                    aria-label="向预览网页输入文本"
                    tabIndex={-1}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    onKeyDown={handleLiveKeyDown}
                    onPaste={handleLivePaste}
                    onCompositionEnd={handleLiveCompositionEnd}
                  />
                </div>
              ) : (
                <div className="fw2-runner-live-empty">
                  {isRunning || isPaused
                    ? '浏览器已启动，正在等待首帧网页画面…'
                    : '启动可视化浏览器采集后，这里会实时显示翻页、点击与数据提取过程。'}
                </div>
              )}
              {liveFrame && (
                <div className="fw2-runner-live-foot">
                  <strong>{liveFrame.action || STATUS_LABEL[status] || status}</strong>
                  {liveFrame.message && <span>{liveFrame.message}</span>}
                  {!isScrapyLive && (
                    <span className="fw2-runner-live-hint">
                      {canInteractLive
                        ? '可点击、拖动、滚动、输入；Esc 退出输入'
                        : '暂停任务后可直接在画面中点击交互'}
                    </span>
                  )}
                </div>
              )}
            </>
          )}
          {liveInPip && (
            <span
              className="fw2-runner-pip-resize"
              role="separator"
              aria-label="拖动调整画中画窗口大小"
              onPointerDown={e => handlePipPointerDown(e, 'resize')}
            />
          )}
        </section>
      )}

      <div className="fw2-tabs" role="tablist" aria-label="运行器详情标签">
        <button
          type="button"
          role="tab"
          data-active={activeTab === 'overview'}
          onClick={() => setActiveTab('overview')}
        >
          任务概况
        </button>
        <button
          type="button"
          role="tab"
          data-active={activeTab === 'data'}
          onClick={() => setActiveTab('data')}
        >
          数据列表 ({displayRows.length})
        </button>
        <button
          type="button"
          role="tab"
          data-active={activeTab === 'traces'}
          onClick={() => setActiveTab('traces')}
        >
          执行轨迹 ({traces.length}){hasTraceError ? ' · 有失败' : ''}
        </button>
        <button
          type="button"
          role="tab"
          data-active={activeTab === 'logs'}
          onClick={() => setActiveTab('logs')}
        >
          任务日志 ({runnerSnap?.events.length ?? 0})
        </button>
        <button
          type="button"
          role="tab"
          data-active={activeTab === 'history'}
          onClick={() => setActiveTab('history')}
        >
          采集历史 ({history.length})
        </button>
      </div>

      {/* Tab 1: 任务概况 (FR-RUN-07) */}
      {activeTab === 'overview' && (
        <section className="fw2-pane" aria-label="任务概况面板">
          <div className="fw2-pane-body">
            <div className="fw2-overview-grid">
              <div>采集开始时间 : {runnerSnap?.startedAtStr ? formatAppDateTime(runnerSnap.startedAtStr, timestampFormat) : '—'}</div>
              <div>采集结束时间 : {runnerSnap?.endedAtStr ? formatAppDateTime(runnerSnap.endedAtStr, timestampFormat) : '—'}</div>
              <div>去重后数据量 : {displayRows.length}</div>
              <div>验证码使用数 : {runnerSnap?.captchaCount ?? 0}</div>
              <div>代理IP使用数 : {runnerSnap?.proxyUseCount ?? 0}</div>
              <div>异常链接 : {runnerSnap?.abnormalLinks ?? 0}</div>
              <div className="fw2-inline">
                <span>
                  自动采集 : {scheduleSummary}　{autoExportSummary}
                </span>
                <button type="button" onClick={onOpenTaskSettings}>
                  设置
                </button>
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Tab 2: 数据列表 (FR-RUN-08 / D-02 / RC-02) */}
      {activeTab === 'data' && (
        <section className="fw2-pane fw2-pane-grow" aria-label="运行器数据列表面板">
          <div className="fw2-data-toolbar">
            <input
              type="search"
              value={dataQuery}
              placeholder="搜索当前数据内容…"
              aria-label="搜索数据列表"
              onChange={e => {
                setDataQuery(e.target.value)
                setDataPage(1)
              }}
            />
            <div className="fw2-data-filters" role="group" aria-label="数据筛选">
              <button
                type="button"
                data-active={dataFilter === 'all'}
                onClick={() => {
                  setDataFilter('all')
                  setDataPage(1)
                }}
              >
                全部 {displayRows.length}
              </button>
              <button
                type="button"
                data-active={dataFilter === 'empty'}
                onClick={() => {
                  setDataFilter('empty')
                  setDataPage(1)
                }}
              >
                含空字段 {dataInspector.emptyCount}
              </button>
              <button
                type="button"
                data-active={dataFilter === 'duplicates'}
                onClick={() => {
                  setDataFilter('duplicates')
                  setDataPage(1)
                }}
              >
                重复记录 {dataInspector.duplicateRowCount}
              </button>
            </div>
            <label className="fw2-data-dupkey">
              <span>判重字段</span>
              <select
                value={dataDupKey}
                aria-label="判重字段"
                onChange={e => {
                  setDataDupKey(e.target.value)
                  setDataPage(1)
                }}
              >
                <option value="">整条记录</option>
                {displayCols.map(c => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>
            <span className="fw2-data-count">
              匹配 {dataInspector.filtered.length} / {displayRows.length} 条
            </span>
          </div>
          {dataDetailRow && (
            <div className="fw2-data-detail" role="dialog" aria-label="记录详情">
              <div className="fw2-data-detail-head">
                <strong>
                  第 {dataDetailRow.sourceIndex} 条记录详情 · {displayCols.length} 个字段
                </strong>
                <button type="button" onClick={() => setDataDetailSource(null)}>
                  关闭
                </button>
              </div>
              <div className="fw2-data-detail-grid">
                {Object.keys(dataDetailRow.row).map(key => (
                  <div key={key} className="fw2-data-detail-item">
                    <span className="fw2-data-detail-key">{key}</span>
                    <span className="fw2-data-detail-val">{dataDetailRow.row[key] || '（空）'}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
          <div className="fw2-table-wrap">
            <table className="fw2-table">
              <thead>
                <tr>
                  <th>序号</th>
                  {displayCols.map(c => (
                    <th key={c}>{c}</th>
                  ))}
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {pagedData.items.length === 0 ? (
                  <tr>
                    <td colSpan={displayCols.length + 2}>
                      {displayRows.length === 0 ? '暂无采集数据' : '没有符合筛选条件的数据'}
                    </td>
                  </tr>
                ) : (
                  pagedData.items.map(item => (
                    <tr
                      key={item.originalIndex}
                      tabIndex={0}
                      onClick={() => setDataDetailSource(item.originalIndex)}
                      onKeyDown={e => {
                        if (e.key === 'Enter') setDataDetailSource(item.originalIndex)
                      }}
                    >
                      <td>{item.originalIndex}</td>
                      {displayCols.map(c => {
                        const raw = String(item.row[c] ?? '')
                        return (
                          <td key={c} title={raw}>
                            {raw === '' ? <span className="fw2-data-empty">（空）</span> : raw.slice(0, 120)}
                          </td>
                        )
                      })}
                      <td>
                        <button
                          type="button"
                          onClick={e => {
                            e.stopPropagation()
                            setDataDetailSource(item.originalIndex)
                          }}
                        >
                          详情
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          <div className="fw2-pager-bar" aria-label="数据列表分页栏">
            <span>
              共 {displayRows.length} 条数据
              {dataInspector.filtered.length !== displayRows.length
                ? ` · 筛选后 ${dataInspector.filtered.length} 条`
                : ''}
            </span>
            {pagedData.totalPages > 1 && (
              <div className="fw2-inline">
                <button
                  type="button"
                  disabled={pagedData.page <= 1}
                  onClick={() => setDataPage(p => Math.max(1, p - 1))}
                >
                  上一页
                </button>
                <span>
                  第 {pagedData.page} / {pagedData.totalPages} 页
                </span>
                <button
                  type="button"
                  disabled={pagedData.page >= pagedData.totalPages}
                  onClick={() => setDataPage(p => Math.min(pagedData.totalPages, p + 1))}
                >
                  下一页
                </button>
              </div>
            )}
          </div>
        </section>
      )}

      {/* Tab 3: 执行轨迹 */}
      {activeTab === 'traces' && (
        <section className="fw2-pane fw2-pane-grow" aria-label="执行轨迹面板">
          {traces.length === 0 ? (
            <div className="fw2-runner-live-empty">
              运行流程后，这里会按顺序显示每个步骤的状态、耗时、输出摘要与执行截图。
            </div>
          ) : (
            <div className="fw2-trace-layout">
              <div className="fw2-trace-list" role="list" aria-label="执行步骤列表">
                <div className="fw2-trace-list-head">
                  <span>步骤 ({traces.length})</span>
                  <label className="fw2-trace-follow">
                    <input
                      type="checkbox"
                      checked={traceAutoFollow}
                      onChange={e => setTraceAutoFollow(e.target.checked)}
                    />
                    跟随最新
                  </label>
                </div>
                {traces.map(t => (
                  <TraceListItem
                    key={t.traceId}
                    trace={t}
                    active={selectedTraceId === t.traceId}
                    onSelect={selectTrace}
                  />
                ))}
              </div>
              <div className="fw2-trace-detail" aria-label="步骤详情">
                {selectedTrace ? (
                  <>
                    <div className="fw2-trace-detail-head">
                      <div>
                        <strong>{selectedTrace.label || selectedTrace.stepType || '步骤'}</strong>
                        <span className="fw2-trace-type-pill">{selectedTrace.stepType || 'step'}</span>
                      </div>
                      <div className="fw2-trace-detail-meta">
                        <span className="fw2-trace-state-badge" data-status={selectedTrace.status}>
                          {TRACE_STATUS_LABEL[selectedTrace.status] ?? selectedTrace.status}
                        </span>
                        <span>耗时 {formatTraceDuration(selectedTrace.durationMs ?? null) || '—'}</span>
                      </div>
                    </div>
                    {selectedTrace.pageUrl && (
                      <div className="fw2-trace-url" title={selectedTrace.pageUrl}>
                        {selectedTrace.pageUrl}
                      </div>
                    )}
                    <div className="fw2-trace-section">
                      <h4>输出摘要</h4>
                      {selectedTrace.output != null && selectedTraceOutputText !== '{}' ? (
                        <pre className="fw2-trace-json">{selectedTraceOutputText}</pre>
                      ) : (
                        <div className="fw2-trace-placeholder">该步骤没有额外输出摘要</div>
                      )}
                    </div>
                    <div className="fw2-trace-section">
                      <h4>执行截图</h4>
                      {selectedTrace.hasShot ? (
                        traceShotLoading ? (
                          <div className="fw2-trace-placeholder">正在读取截图…</div>
                        ) : traceShotSrc ? (
                          <img className="fw2-trace-shot" src={traceShotSrc} alt="步骤执行截图" />
                        ) : (
                          <div className="fw2-trace-placeholder">截图已过期或不可用</div>
                        )
                      ) : (
                        <div className="fw2-trace-placeholder">该步骤未生成截图</div>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="fw2-trace-placeholder">从左侧选择一个步骤查看详情</div>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {/* Tab 4: 任务日志 (FR-RUN-09 / D-11) */}
      {activeTab === 'logs' && (
        <section className="fw2-pane fw2-pane-grow" aria-label="运行器任务日志面板">
          <div className="fw2-pane-head">
            <span>
              {logsTruncated
                ? `日志共 ${filteredLogs.length} 条（当前显示最近 ${LOG_WINDOW_SIZE} 条）`
                : '日志仅显示最近的 1000 条'}
            </span>
            <div className="fw2-inline">
              {filteredLogs.length > LOG_WINDOW_SIZE && (
                <button type="button" onClick={() => setShowAllLogs(v => !v)}>
                  {showAllLogs ? `仅显示最近 ${LOG_WINDOW_SIZE} 条` : `显示全部 (${filteredLogs.length})`}
                </button>
              )}
              <label className="fw2-check">
                <input
                  type="checkbox"
                  checked={onlyResourceLogs}
                  onChange={e => setOnlyResourceLogs(e.target.checked)}
                />
                <span>只显示资源调用信息</span>
              </label>
              <label className="fw2-check">
                <input
                  type="checkbox"
                  checked={onlyErrorLogs}
                  onChange={e => setOnlyErrorLogs(e.target.checked)}
                />
                <span>只显示错误日志</span>
              </label>
              <button type="button" onClick={handleExportLogs}>
                导出日志
              </button>
              <button
                type="button"
                onClick={() => {
                  const errItems = runnerSnap?.errorItems ?? []
                  setExportedErrorPreview(formatRunnerErrorsForExport(errItems, 'json'))
                  onStatus(`已生成错误数据导出（共 ${errItems.length} 条异常记录，JSON）`)
                }}
              >
                导出错误数据 ({runnerSnap?.errorItems?.length ?? 0})
              </button>
            </div>
          </div>
          <div className="fw2-pane-body">
            {exportedLogPreview && (
              <pre className="fw2-dsl-box" aria-label="导出日志内容">
                {exportedLogPreview}
              </pre>
            )}
            {exportedErrorPreview && (
              <pre className="fw2-dsl-box" aria-label="错误数据导出内容">
                {exportedErrorPreview}
              </pre>
            )}
            <div className="fw2-table-wrap">
              <table className="fw2-table">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>消息</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleLogs.length === 0 ? (
                    <tr>
                      <td colSpan={2}>暂无日志记录</td>
                    </tr>
                  ) : (
                    visibleLogs.map((ev, idx) => (
                      <LogTableRow
                        key={`${ev.timestampMs}_${logSliceStart + idx}`}
                        event={ev}
                        timestampFormat={timestampFormat}
                      />
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      )}

      {/* Tab 4: 采集历史 (FR-RUN-10 / D-03 / TC-14) */}
      {activeTab === 'history' && (
        <section className="fw2-pane fw2-pane-grow" aria-label="运行器采集历史面板">
          <div className="fw2-pane-head">
            <strong>采集历史（当前记录数 {visibleHistory.length} / {history.length}）</strong>
            <div className="fw2-inline">
              <button type="button" disabled={history.length === 0} onClick={() => onMarkBackup()}>
                全部备份
              </button>
              <button
                type="button"
                disabled={history.length === 0}
                onClick={() => onOpenExportDialog(history[0]?.id)}
              >
                全部导出
              </button>
              <button
                type="button"
                disabled={history.length === 0}
                onClick={() => setConfirmClearHistory(true)}
              >
                清空历史
              </button>
            </div>
          </div>
          {confirmClearHistory && (
            <div className="fw2-pause-banner" role="dialog" aria-label="清空历史确认框">
              <span>确定清空全部采集历史吗？此操作不可撤销。</span>
              <div className="fw2-inline">
                <button type="button" onClick={() => setConfirmClearHistory(false)}>
                  取消
                </button>
                <button
                  type="button"
                  className="fw2-primary"
                  onClick={() => {
                    setConfirmClearHistory(false)
                    onClearHistory()
                  }}
                >
                  确认清空
                </button>
              </div>
            </div>
          )}
          <div className="fw2-table-wrap">
            <table className="fw2-table">
              <thead>
                <tr>
                  <th>开始时间</th>
                  <th>结束时间</th>
                  <th>采集耗时</th>
                  <th>采集数据量</th>
                  <th>导出</th>
                  <th>备份</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {visibleHistory.length === 0 ? (
                  <tr>
                    <td colSpan={7}>暂无采集历史</td>
                  </tr>
                ) : (
                  visibleHistory.map(run => (
                    <tr key={run.id}>
                      <td>{formatAppDateTime(run.startedAt, timestampFormat)}</td>
                      <td>{run.endedAt ? formatAppDateTime(run.endedAt, timestampFormat) : '—'}</td>
                      <td>{run.durationSec}秒</td>
                      <td>
                        {run.itemCount}条数据（其中{run.duplicateCount}条重复）
                      </td>
                      <td>{run.exportStatus}</td>
                      <td>{run.backupStatus}</td>
                      <td>
                        <div className="fw2-inline">
                          <button type="button" onClick={() => onOpenExportDialog(run.id)}>
                            导出
                          </button>
                          <button type="button" onClick={() => onMarkBackup(run.id)}>
                            备份
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          <div className="fw2-pager-bar">
            <span>
              当前记录数 {visibleHistory.length} / {history.length}
            </span>
            <div className="fw2-inline">
              <button
                type="button"
                disabled={safeHistoryPage <= 1}
                onClick={() => setHistoryPage(p => Math.max(1, p - 1))}
              >
                上一页
              </button>
              <span>
                {safeHistoryPage} / {historyTotalPages}
              </span>
              <button
                type="button"
                disabled={safeHistoryPage >= historyTotalPages}
                onClick={() => setHistoryPage(p => Math.min(historyTotalPages, p + 1))}
              >
                下一页
              </button>
            </div>
          </div>
        </section>
      )}
    </div>
  )
}
