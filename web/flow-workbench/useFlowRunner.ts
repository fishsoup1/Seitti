import { useEffect, useRef, useState } from 'react'
import type { MutableRefObject } from 'react'
import type { FlowSample, WorkflowDocV2 } from './dsl'
import { evaluateOfflineSample } from './offline-eval'
import type { OfflineRunReport } from './offline-eval'
import {
  FlowRunControl,
  buildSuiteExportData,
  runCooperativeWorkflow,
} from './async-runner'
import type {
  AsyncRunSnapshot,
  CheckpointEnvelope,
  ExportFormatV2,
  ResumePlanV1,
  RunHistoryRecord,
} from './async-runner'
import type { FlowTaskLibrary } from './task-library'
import { DEFAULT_USER_AGENT } from './task-library'
import { errMsg } from './editor-actions'
import { getAppSettings } from './app-settings-store'
import { resolveProjectPythonPath } from './project-runtime'

export type UseFlowRunnerArgs = {
  visible: boolean
  doc: WorkflowDocV2
  samples: FlowSample[]
  currentSampleHtml: string
  taskLibRef: MutableRefObject<FlowTaskLibrary>
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  callM3Store: (op: string, payload: Record<string, unknown>) => void
  onStatus: (msg: string) => void
  onError: (msg: string) => void
}

export function useFlowRunner({
  visible,
  doc,
  samples,
  currentSampleHtml,
  taskLibRef,
  invokeHost,
  callM3Store,
  onStatus,
  onError,
}: UseFlowRunnerArgs) {
  const runCtrlRef = useRef<FlowRunControl | null>(null)
  const liveRunIdRef = useRef<string | null>(null)
  const livePollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const liveVisCleanupRef = useRef<(() => void) | null>(null)
  const liveEventsRef = useRef<AsyncRunSnapshot['events']>([])
  const liveEventCursorRef = useRef(0)
  const [liveRuntime, setLiveRuntime] = useState<'scrapy' | 'playwright' | null>(null)
  const [runnerSnap, setRunnerSnap] = useState<AsyncRunSnapshot | null>(null)
  const [runHistory, setRunHistory] = useState<RunHistoryRecord[]>([])
  const [showCompletionModal, setShowCompletionModal] = useState(false)
  const [savedResume, setSavedResume] = useState<ResumePlanV1 | null>(null)
  const [pwBusy, setPwBusy] = useState(false)
  const [pwReport, setPwReport] = useState<OfflineRunReport | null>(null)

  function clearLivePoll(): void {
    if (livePollRef.current) {
      clearInterval(livePollRef.current)
      livePollRef.current = null
    }
    if (liveVisCleanupRef.current) {
      liveVisCleanupRef.current()
      liveVisCleanupRef.current = null
    }
  }

  useEffect(() => {
    return () => {
      clearLivePoll()
      runCtrlRef.current?.cancel()
    }
  }, [])

  useEffect(() => {
    if (!visible) {
      clearLivePoll()
      runCtrlRef.current?.cancel()
    }
  }, [visible])

  async function probePlaywrightHost(): Promise<void> {
    if (!invokeHost) {
      onError('当前为纯前端环境，未连接 Tauri 宿主')
      return
    }
    setPwBusy(true)
    onError('')
    try {
      const res = (await invokeHost('flow_v2_probe_playwright', {})) as {
        installed?: boolean
        version?: string | null
        browserReady?: boolean
        hint?: string
      }
      if (res.installed && res.browserReady) onStatus(`Playwright ${res.version ?? ''} + Chromium 就绪`)
      else onError(res.hint ?? 'Playwright 未就绪')
    } catch (e) {
      onError(errMsg(e))
    } finally {
      setPwBusy(false)
    }
  }

  async function runOfflineTrial(): Promise<void> {
    setPwReport(null)
    try {
      const res = evaluateOfflineSample(doc, samples)
      onError('')
      onStatus(
        `本地样本试跑完成：共 ${res.rows.length} 条 · 翻 ${res.pagesVisited} 页 · 触发器拦截 ${res.droppedByTrigger} · 去重 ${res.duplicates}`
      )
    } catch (e) {
      onError(errMsg(e))
    }
  }

  async function runPlaywrightSample(resumeOffset = 0): Promise<void> {
    if (!invokeHost) {
      onError('Playwright 运行时需在 Tauri 桌面端宿主下调用。')
      return
    }
    setPwBusy(true)
    onError('')
    try {
      const res = (await invokeHost('flow_v2_run_playwright_sample', {
        doc,
        sample: currentSampleHtml,
        resumeOffset,
      })) as {
        count?: number
        rows?: Record<string, string>[]
        dropped?: number
        duplicates?: number
        logs?: string[]
      }
      const rows = Array.isArray(res.rows) ? res.rows : []
      const cols = rows[0] ? Object.keys(rows[0]) : []
      setPwReport({
        rows,
        columns: cols,
        droppedByTrigger: res.dropped ?? 0,
        duplicates: res.duplicates ?? 0,
        pagesVisited: 1,
        logs: res.logs ?? [],
      })
      onStatus(`Playwright 无网沙箱试跑完成：${res.count ?? rows.length} 条`)
    } catch (e) {
      onError(errMsg(e))
    } finally {
      setPwBusy(false)
    }
  }

  async function startAsyncRun(
    useResume = false,
    override?: { doc?: WorkflowDocV2; samples?: FlowSample[] }
  ): Promise<void> {
    runCtrlRef.current?.cancel()
    const ctrl = new FlowRunControl()
    runCtrlRef.current = ctrl
    onError('')
    setShowCompletionModal(false)
    const targetDoc = override?.doc ?? doc
    const targetSamples = override?.samples ?? samples
    const snap = await runCooperativeWorkflow(targetDoc, targetSamples, ctrl, {
      resumeFrom: useResume && savedResume ? savedResume : undefined,
      stepDelayMs: 8,
      onProgress: next => setRunnerSnap(next),
    })
    setRunnerSnap(snap)
    if (snap.status === 'completed' || snap.status === 'stopped') {
      const activeTaskId = taskLibRef.current.activeTaskId ?? 'task_default'
      const record: RunHistoryRecord = {
        id: snap.runId ?? `run_${Date.now()}`,
        taskId: activeTaskId,
        lot: snap.lot ?? String(Date.now()),
        startedAt: snap.startedAtStr ?? new Date().toISOString().slice(0, 19).replace('T', ' '),
        endedAt: snap.endedAtStr ?? new Date().toISOString().slice(0, 19).replace('T', ' '),
        durationSec: snap.elapsedSec ?? Math.floor((snap.elapsedMs ?? 0) / 1000),
        itemCount: snap.rows.length,
        duplicateCount: snap.duplicates,
        avgPerMin: snap.rowsPerMin ?? 0,
        status: snap.status,
        warningText: snap.lastWarning ?? '',
        abnormalLinks: snap.abnormalLinks ?? 0,
        exportStatus: '未导出',
        backupStatus: '未备份',
        rows: snap.rows.slice(),
        columns: snap.columns.slice(),
        events: snap.events.slice(),
      }
      setRunHistory(prev => [record, ...prev])
      if (snap.status === 'completed') setShowCompletionModal(true)
      callM3Store('record_run', {
        runId: record.id,
        taskId: activeTaskId,
        taskName: doc.name,
        lot: record.lot,
        status: record.status,
        startedAt: record.startedAt,
        endedAt: record.endedAt,
        durationMs: snap.elapsedMs ?? 0,
        items: record.rows,
        duplicateCount: record.duplicateCount,
        avgPerMin: record.avgPerMin,
        warningText: record.warningText,
        logs: record.events,
      })
    }
  }

  async function startLiveRun(
    engineOverride: 'auto' | 'scrapy' | 'playwright' = 'auto',
    useResume = false,
    overrideDoc?: WorkflowDocV2
  ): Promise<void> {
    if (!invokeHost) {
      onError('真网页采集需在桌面端宿主下启动（当前为纯浏览器预览环境）。')
      return
    }
    clearLivePoll()
    runCtrlRef.current?.cancel()
    onError('')
    setShowCompletionModal(false)

    const activeTask =
      taskLibRef.current.tasks.find(t => t.id === taskLibRef.current.activeTaskId) ??
      taskLibRef.current.tasks[0]
    const taskId = activeTask?.id ?? 'task_default'
    const skipOffset = useResume && savedResume ? savedResume.listOffset : 0

    try {
      const appSettings = getAppSettings()
      // Device defaults apply only when the caller left engine selection on automatic.
      const resolvedOverride: 'auto' | 'scrapy' | 'playwright' =
        engineOverride !== 'auto'
          ? engineOverride
          : appSettings.localRunMode === 'playwright'
            ? 'playwright'
            : appSettings.localRunMode === 'builtin' || appSettings.preferSpeedMode
              ? 'scrapy'
              : 'auto'
      const taskSettings = activeTask?.settings
      const stealthEnabled = taskSettings?.stealthMode !== false
      const customUa = taskSettings?.userAgent?.trim() || ''
      // 默认 UA 是过时的 Linux Chrome 120，会与隐身浏览器的 Windows 内核 / 请求头指纹冲突，
      // 隐身开启时交给浏览器与 TLS 指纹库自动匹配；用户自定义 UA 仍原样透传。
      const userAgent = stealthEnabled && customUa === DEFAULT_USER_AGENT ? undefined : customUa || undefined
      const started = (await invokeHost('flow_v2_start_live_run', {
        doc: overrideDoc ?? doc,
        options: {
          taskId,
          engineOverride: resolvedOverride,
          tableName: 'scraped_items',
          skipOffset,
          userAgent,
          disableImages: taskSettings?.disableImages,
          blockAds: taskSettings?.blockAds,
          stealthMode: stealthEnabled,
          solveCloudflare: taskSettings?.detectCloudflare !== false,
          httpImpersonate: taskSettings?.httpImpersonate !== false ? 'chrome' : 'off',
          autoThrottle: taskSettings?.autoThrottle !== false,
          responseCache: taskSettings?.responseCache === true,
          queueCheckpoint: taskSettings?.queueCheckpoint !== false,
          networkRecord: taskSettings?.networkRecord !== false,
          livePreview: true,
          pythonPath: resolveProjectPythonPath() || undefined,
        },
      })) as {
        runId?: string
        runtime?: 'scrapy' | 'playwright'
        startedAt?: string
        concurrency?: { warning?: string | null; activeRuns?: number; recommendedConcurrency?: number }
        concurrencyWarning?: string | null
      }
      const runId = started.runId ?? ''
      if (!runId) throw new Error('未能获取真网页采集 runId')
      const concurrencyWarning = started.concurrency?.warning ?? started.concurrencyWarning ?? ''
      if (concurrencyWarning) onStatus(concurrencyWarning)
      liveRunIdRef.current = runId
      liveEventsRef.current = []
      liveEventCursorRef.current = 0
      setLiveRuntime(started.runtime ?? 'playwright')

      let traceSeq: number | undefined
      let previewSeq: number | undefined
      let traces: AsyncRunSnapshot['traces'] = []
      let previewRows: Record<string, string>[] = []
      let livePollInFlight = false
      const pollOnce = async () => {
        if (livePollInFlight) return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        if (liveRunIdRef.current !== runId || !invokeHost) return
        livePollInFlight = true
        try {
          const p = (await invokeHost('flow_v2_poll_live_run', {
            runId: liveRunIdRef.current,
            sinceEvent: liveEventCursorRef.current,
            sincePreview: previewSeq,
            sinceTrace: traceSeq,
          })) as {
            previewSeq?: number
            traceSeq?: number
            runId?: string
            status?: AsyncRunSnapshot['status']
            runtime?: 'scrapy' | 'playwright'
            startedAt?: string
            endedAt?: string
            elapsedMs?: number
            pagesVisited?: number
            totalRows?: number
            dropped?: number
            duplicates?: number
            manualPauseNote?: string
            manualPauseKind?: string
            currentUrl?: string
            error?: string
            columns?: string[]
            rows?: Record<string, string>[]
            eventTotal?: number
            events?: Array<{ ts: number; level: string; kind: string; stepId: string; message: string }>
            ingestSummary?: { rowsIngested?: number; table?: string; error?: string } | null
            liveFrame?: {
              seq?: number
              url?: string
              action?: string
              message?: string
              ts?: number
              width?: number
              height?: number
              rect?: { x?: number; y?: number; width?: number; height?: number } | null
            } | null
            traces?: Array<{
              traceId?: number
              nodeId?: string
              label?: string
              stepType?: string
              status?: string
              startedAt?: number
              durationMs?: number | null
              pageUrl?: string
              output?: unknown
              hasShot?: boolean
              shotSeq?: number
            }>
          }
          if (liveRunIdRef.current !== runId) return
          if (Array.isArray(p.events) && p.events.length > 0) {
            const mapped = p.events.map(ev => ({
              kind: (ev.kind === 'manual_pause'
                ? 'manual-pause'
                : ev.kind === 'failed'
                  ? 'error'
                  : ev.kind === 'completed'
                    ? 'workflow-completed'
                    : 'extract-completed') as AsyncRunSnapshot['events'][number]['kind'],
              actionId: ev.stepId || 'live',
              message: ev.message,
              timestampMs: ev.ts,
              level: (ev.level === 'warn' || ev.level === 'error' ? ev.level : 'info') as 'info' | 'warn' | 'error',
            }))
            liveEventsRef.current = [...liveEventsRef.current, ...mapped].slice(-1000)
          }
          if (typeof p.eventTotal === 'number') {
            liveEventCursorRef.current = p.eventTotal
          }
          const st = p.status ?? 'running'
          const elapsedMs = p.elapsedMs ?? 0
          const elapsedSec = Math.floor(elapsedMs / 1000)
          if (Array.isArray(p.rows)) {
            previewRows = p.rows
            previewSeq = p.previewSeq
          }
          if (Array.isArray(p.traces)) {
            traceSeq = p.traceSeq
            traces = p.traces
              .filter(t => typeof t.traceId === 'number')
              .map(t => ({
                traceId: t.traceId as number,
                nodeId: t.nodeId ?? '',
                label: t.label ?? '',
                stepType: t.stepType ?? '',
                status: t.status ?? 'running',
                startedAt: t.startedAt ?? 0,
                durationMs: typeof t.durationMs === 'number' ? t.durationMs : null,
                pageUrl: t.pageUrl ?? '',
                output: t.output ?? null,
                hasShot: t.hasShot === true,
                shotSeq: typeof t.shotSeq === 'number' ? t.shotSeq : 0,
              }))
          }
          const rows = previewRows
          const totalRows = p.totalRows ?? rows.length
          const cols = Array.isArray(p.columns) && p.columns.length ? p.columns : rows[0] ? Object.keys(rows[0]) : []
          const snap: AsyncRunSnapshot = {
            runId: p.runId ?? runId,
            lot: p.runId ?? runId,
            status: st,
            pauseReason: p.manualPauseNote ?? '',
            manualPauseKind: p.manualPauseKind ?? '',
            rows,
            columns: cols,
            pagesVisited: p.pagesVisited ?? 1,
            processedItems: totalRows,
            droppedByTrigger: p.dropped ?? 0,
            duplicates: p.duplicates ?? 0,
            elapsedMs,
            elapsedSec,
            rowsPerMin: elapsedSec > 0 ? Math.floor((totalRows / elapsedSec) * 60) : totalRows,
            startedAtStr: p.startedAt ?? started.startedAt,
            endedAtStr: p.endedAt,
            currentUrl: p.currentUrl ?? doc.root.url,
            liveFrame: p.liveFrame && typeof p.liveFrame.seq === 'number'
              ? {
                  seq: p.liveFrame.seq,
                  url: p.liveFrame.url ?? '',
                  action: p.liveFrame.action ?? '',
                  message: p.liveFrame.message ?? '',
                  ts: p.liveFrame.ts ?? Date.now(),
                  ...(typeof p.liveFrame.width === 'number' ? { width: p.liveFrame.width } : {}),
                  ...(typeof p.liveFrame.height === 'number' ? { height: p.liveFrame.height } : {}),
                  ...(p.liveFrame.rect && typeof p.liveFrame.rect === 'object'
                    ? {
                        rect: {
                          x: p.liveFrame.rect.x ?? 0,
                          y: p.liveFrame.rect.y ?? 0,
                          width: p.liveFrame.rect.width ?? 0,
                          height: p.liveFrame.rect.height ?? 0,
                        },
                      }
                    : { rect: null }),
                }
              : null,
            traces,
            lastWarning: p.error || undefined,
            events: liveEventsRef.current,
            resumePlan: {
              version: 1,
              kind: 'single-entry',
              completedPages: p.pagesVisited ?? 1,
              completedRows: totalRows,
              listOffset: skipOffset + (p.ingestSummary?.rowsIngested ?? totalRows),
              currentUrl: p.currentUrl ?? doc.root.url,
              updatedAtMs: Date.now(),
            },
          }
          setRunnerSnap(snap)
          if (st === 'completed' || st === 'stopped' || st === 'failed') {
            clearLivePoll()
            liveRunIdRef.current = null
            setSavedResume(snap.resumePlan)
            const rec: RunHistoryRecord = {
              id: snap.runId ?? runId,
              taskId,
              lot: snap.lot ?? runId,
              startedAt: snap.startedAtStr ?? '',
              endedAt: snap.endedAtStr ?? '',
              durationSec: elapsedSec,
              itemCount: totalRows,
              duplicateCount: snap.duplicates,
              avgPerMin: snap.rowsPerMin ?? 0,
              status: st,
              warningText: p.error ?? '',
              abnormalLinks: 0,
              exportStatus: '未导出',
              backupStatus: '未备份',
              rows: rows.slice(),
              columns: cols.slice(),
              events: liveEventsRef.current.slice(),
            }
            setRunHistory(prev => [rec, ...prev])
            if (st === 'completed') setShowCompletionModal(true)
            // Running, paused and finished states are already shown in the run console.
            // The completion dialog handles success; only surface terminal failures globally.
            if (st === 'failed' && p.error) onError(p.error)
          }
        } catch (err) {
          if (liveRunIdRef.current !== runId) return
          clearLivePoll()
          liveRunIdRef.current = null
          onError(errMsg(err))
        } finally {
          livePollInFlight = false
        }
      }

      clearLivePoll()
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        const onVis = () => {
          if (document.visibilityState !== 'hidden') void pollOnce()
        }
        document.addEventListener('visibilitychange', onVis)
        liveVisCleanupRef.current = () => document.removeEventListener('visibilitychange', onVis)
      }
      void pollOnce()
      livePollRef.current = setInterval(() => void pollOnce(), 300)
    } catch (e) {
      onError(errMsg(e))
    }
  }

  function pauseRun(): void {
    if (liveRunIdRef.current && invokeHost) {
      void invokeHost('flow_v2_control_live_run', { runId: liveRunIdRef.current, action: 'pause' }).catch(e =>
        onError(errMsg(e))
      )
      return
    }
    runCtrlRef.current?.pause()
  }

  function resumeRun(): void {
    if (liveRunIdRef.current && invokeHost) {
      void invokeHost('flow_v2_control_live_run', { runId: liveRunIdRef.current, action: 'resume' }).catch(e =>
        onError(errMsg(e))
      )
      return
    }
    runCtrlRef.current?.resume()
  }

  function stopRun(): void {
    if (liveRunIdRef.current && invokeHost) {
      void invokeHost('flow_v2_control_live_run', { runId: liveRunIdRef.current, action: 'stop' }).catch(e =>
        onError(errMsg(e))
      )
      return
    }
    runCtrlRef.current?.cancel()
  }

  function handleM1ExportCompleted(info: {
    format: string
    fields: string[]
    fileCount: number
    savedPath: string
    folderPath: string
    runId?: string
    lot?: string
  }): void {
    const targetId = info.runId ?? runHistory[0]?.id
    if (targetId) {
      setRunHistory(prev =>
        prev.map(r =>
          r.id === targetId ? { ...r, exportStatus: `已导出 (${info.format.toUpperCase()})` } : r
        )
      )
      callM3Store('record_export_job', {
        taskId: taskLibRef.current.activeTaskId ?? 'task_default',
        runId: targetId,
        lot: info.lot ?? '',
        format: info.format,
        fields: info.fields,
        path: info.savedPath,
        status: 'completed',
        fileCount: info.fileCount,
      })
    }
    onStatus(`导出完成。共${info.fileCount}个文件，数据已保存至：${info.savedPath}`)
  }

  async function persistCheckpoint(): Promise<void> {
    if (!runnerSnap) return
    setSavedResume(runnerSnap.resumePlan)
    const envelope: CheckpointEnvelope = {
      taskId: 'flow_v2_default',
      workflowName: doc.name,
      status: runnerSnap.status === 'idle' ? 'paused' : runnerSnap.status,
      resumePlan: runnerSnap.resumePlan,
      events: runnerSnap.events,
    }
    if (invokeHost) {
      try {
        await invokeHost('flow_v2_save_checkpoint', { record: envelope })
        onStatus(`检查点已持久化到工作区（偏移 ${runnerSnap.resumePlan.listOffset} 项）`)
        return
      } catch {
        // Fallback to in-memory savedResume
      }
    }
    onStatus(`已保存本地断点（偏移 ${runnerSnap.resumePlan.listOffset} 项）`)
  }

  async function loadPersistedCheckpoint(): Promise<void> {
    if (invokeHost) {
      try {
        const loaded = (await invokeHost('flow_v2_load_checkpoint', {
          taskId: 'flow_v2_default',
        })) as CheckpointEnvelope | null
        if (loaded?.resumePlan) {
          setSavedResume(loaded.resumePlan)
          onStatus(`已载入持久化断点：偏移 ${loaded.resumePlan.listOffset} 项`)
          return
        }
      } catch {
        // ignore
      }
    }
    if (savedResume) {
      onStatus(`当前内存断点就绪：偏移 ${savedResume.listOffset} 项`)
    } else {
      onError('尚未找到已保存的检查点记录。')
    }
  }

  async function executeSqliteWarehouseIngest(args: {
    rows: Record<string, string>[]
    cols: string[]
    dedup: boolean
    aliases: Record<string, string>
    table: string
  }): Promise<void> {
    onError('')
    try {
      const data = buildSuiteExportData(args.rows, args.cols, args.dedup, {
        columnAliases: args.aliases,
      })
      if (!invokeHost) {
        onStatus(`已校验入库载荷：表 ${args.table}（${data.rows.length} 行 × ${data.columns.length} 列）`)
        return
      }
      const res = (await invokeHost('flow_v2_ingest_sqlite', {
        doc,
        tableName: args.table,
        data,
      })) as { rowsUpserted?: number; totalRowsInTable?: number; table?: string }
      onStatus(
        `已入库 SQLite 表「${res.table ?? args.table}」：写入 ${res.rowsUpserted ?? data.rows.length} 条（库内累计 ${res.totalRowsInTable ?? data.rows.length} 条）`
      )
    } catch (e) {
      onError(errMsg(e))
    }
  }

  async function executeNativeExport(args: {
    rows: Record<string, string>[]
    cols: string[]
    dedup: boolean
    aliases: Record<string, string>
    allowEmpty: boolean
    format: ExportFormatV2
  }): Promise<void> {
    onError('')
    try {
      const data = buildSuiteExportData(args.rows, args.cols, args.dedup, {
        columnAliases: args.aliases,
        allowEmpty: args.allowEmpty,
      })
      if (!invokeHost) {
        onStatus(`已在浏览器内生成 ${args.format} 预览（${data.rows.length} 条）`)
        return
      }
      const savedPath = await invokeHost('suite_export', {
        format: args.format,
        data,
        folderToken: null,
      })
      if (savedPath) onStatus(`已成功导出 ${data.rows.length} 条记录至本机文件`)
    } catch (e) {
      onError(errMsg(e))
    }
  }

  async function fetchLiveSnapshot(
    targetUrl: string,
    onLoaded: (sample: FlowSample, title: string) => void
  ): Promise<void> {
    if (!invokeHost) {
      onError('实页 DOM 抓取需在桌面端宿主下使用，可先使用离线 HTML 样本或内置夹具。')
      return
    }
    setPwBusy(true)
    onError('')
    try {
      const taskId = taskLibRef.current.activeTaskId ?? 'task_default'
      const res = (await invokeHost('flow_v2_fetch_live_snapshot', {
        url: targetUrl,
        taskId,
        options: { useSiteSession: true, waitMs: 400 },
      })) as { url?: string; title?: string; html?: string; storageStateLoaded?: boolean }
      if (!res.html) throw new Error('未能获取目标页面渲染 DOM')
      onLoaded({ url: res.url || targetUrl, html: res.html }, res.title || '')
      onStatus(
        `已抓取实页渲染 DOM（${res.title || targetUrl}${res.storageStateLoaded ? ' · 已复用登录态' : ''}），可点击智能识别生成真网页流程`
      )
    } catch (e) {
      onError(errMsg(e))
    } finally {
      setPwBusy(false)
    }
  }

  return {
    runCtrlRef,
    liveRuntime,
    runnerSnap,
    runHistory,
    setRunHistory,
    showCompletionModal,
    setShowCompletionModal,
    savedResume,
    pwBusy,
    pwReport,
    setPwReport,
    probePlaywrightHost,
    runOfflineTrial,
    runPlaywrightSample,
    fetchLiveSnapshot,
    startAsyncRun,
    startLiveRun,
    pauseRun,
    resumeRun,
    stopRun,
    handleM1ExportCompleted,
    persistCheckpoint,
    loadPersistedCheckpoint,
    executeSqliteWarehouseIngest,
    executeNativeExport,
  }
}
