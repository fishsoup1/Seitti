import { getAiSessionsState, upsertAiSession } from './ai-sessions'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { blankWorkflowDoc, defaultFlowDoc, defaultFlowSamples, loadFlowDraft, mapNodeTree, saveFlowDraft, validateDocV2 } from './dsl'
import type { ActionNode, CleanerOp, ExtractDataNode, FlowHistory, FlowSample, StoreLike, WorkflowDocV2 } from './dsl'
import { evaluateOfflineSample } from './offline-eval'
import type { OfflineRunReport } from './offline-eval'
import { buildWorkflowFromRecognition, smartRecognizePage } from './smart-xpath'
import type { ExportFormatV2 } from './async-runner'
import { FixtureTrialCache } from './recipes-and-trace'
import type { WorkflowBranchSnapshot, WorkflowRecipe } from './recipes-and-trace'
import { addTaskGroup, createTaskInLibrary, hydrateTaskLibraryFromBootstrap, isTaskLibraryMarkedEmpty, loadTaskLibrary, markTaskLibraryEmpty, restoreTasksFromTrash, saveTaskLibrary, TASK_TRASH_RESTORED_EVENT, updateTaskInLibrary } from './task-library'
import { DEFAULT_TASK_GROUP } from './task-library'
import type { FlowTaskLibrary, FlowTaskRecord, TaskTrashEntry } from './task-library'
import { TaskLibraryView } from './TaskLibraryView'
import { MonitorDashboardView } from './MonitorDashboardView'
import { ResourcesView } from './ResourcesView'
import { DataCenterView } from './DataCenterView'
import { RegexToolView } from './RegexToolView'
import { DeepEngineView } from './DeepEngineView'
import { RunnerConsoleView } from './RunnerConsoleView'
import type { TaskSettingsTabKey } from './TaskSettingsModal'
import type { AutoExportTargetKind } from './AutoExpModal'
import type { StartCollectConfig } from './StartCollectModal'
import { getAppSettings, hydrateAppSettings } from './app-settings-store'
import { DEFAULT_NEW_TASK_ROUTE, NewTaskCard } from './NewTaskCard'
import { TemplateCenterView } from './TemplateCenterView'
import{savePublicTemplateDraft}from'./public-template-draft'
import {attachPublicReuse,attachPublicTemplate} from './task-field-reuse'
import type { NewTaskCreateSpec, NewTaskRoute } from './NewTaskCard'
import { AiCollectView } from './AiCollectView'
import { VisualPickerView } from './VisualPickerView'
import { M3_TEMPLATE_CATALOG, mergeM3Bootstrap, withTemplateStats } from './m3-ecosystem'
import type { M3EcosystemState, M3TemplateItem } from './m3-ecosystem'
import { callTemplateAction, instantiateTemplate, saveCustomTemplate, saveTaskAsTemplate } from './template-center'
import type { CustomTemplateInput, SaveTaskTemplateMeta } from './template-center'
import { errMsg } from './editor-actions'
import { ExportScheduleView } from './ExportScheduleView'
import { XPathGateView } from './XPathGateView'
import { RecipesTraceView } from './RecipesTraceView'
import { WorkbenchModals } from './WorkbenchModals'
import { useFlowRunner } from './useFlowRunner'
import { persistTaskRecordToSqlite } from './live-pick'
import {isOrdinaryRule} from './ordinary-rule-receipt'
import {manualUnavailable} from './ordinary-engine-choice'
import {patchOrdinaryRule} from './ordinary-rule-patch'
import {announceOrdinaryRuleRestored, ordinaryRuleDocsEqual} from './ordinary-rule-restore'
import {ordinarySettingsDiff,persistOrdinarySettings,mergeOrdinarySettings} from './ordinary-settings-patch'
import './styles.css'
import './styles-views.css'
import './template-center.css'
import './ai-collect.css'
import './monitor.css'
import './task-center.css'
import './datacenter.css'

export type FlowWorkbenchProps = {
  visible?: boolean
  requestedView?: { subView: SubView; seq: number; ordinaryRun?: string; focusTask?: string; newTaskRoute?: NewTaskRoute }
  store?: StoreLike
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  onToast?: (message: string, error?: boolean) => void
}

export type SubView =
  | 'home-templates'
  | 'templates'
  | 'ai-collect'
  | 'visual-pick'
  | 'tasks'
  | 'monitor'
  | 'runner'
  | 'export'
  | 'data-center'
  | 'resources'
  | 'toolbox-settings'
  | 'regex'
  | 'xpath-gate'
  | 'recipes-trace'
  | 'deep-tools'

const EMPTY_EXPORT_ROWS: Record<string, string>[] = []
const EMPTY_EXPORT_COLS: string[] = []

function autoBuildWorkflowFromSample(baseDoc: WorkflowDocV2, sample: FlowSample): WorkflowDocV2 {
  try {
    const candidates = smartRecognizePage(sample.html)
    const top = candidates[0]
    if (!top) return baseDoc
    return buildWorkflowFromRecognition(baseDoc, sample.url, top, {
      enablePagination: top.paginationKind !== 'none',
      enableScroll: top.scrollHint === 'LazyScroll',
      preferXPath: true,
    })
  } catch {
    return baseDoc
  }
}

export function FlowWorkbench({
  visible = true,
  requestedView,
  store,
  invokeHost,
  onToast,
}: FlowWorkbenchProps) {
  const draftStore = useMemo<StoreLike>(() => {
    if (store) return store
    if (!invokeHost) return window.localStorage
    const mem = new Map<string, string>()
    return { getItem: k => mem.get(k) ?? null, setItem: (k, v) => { mem.set(k, v) } }
  }, [store, invokeHost])

  const [history, setHistory] = useState<FlowHistory>(() => {
    try {
      return loadFlowDraft(draftStore, defaultFlowDoc)
    } catch {
      return { doc: structuredClone(defaultFlowDoc), past: [], store: draftStore, key: 'cc-scrapy.flow-v2.draft', raw: null }
    }
  })

  const [subView, setSubView] = useState<SubView>(() => requestedView?.subView ?? 'home-templates')
  const [newTaskRoute, setNewTaskRoute] = useState<NewTaskRoute>(() => requestedView?.newTaskRoute ?? DEFAULT_NEW_TASK_ROUTE)
  const [tasksFocus, setTasksFocus] = useState<{ id: string; seq: number } | undefined>(() =>
    requestedView?.subView === 'tasks' && requestedView.focusTask
      ? { id: requestedView.focusTask, seq: requestedView.seq }
      : undefined
  )
  const localFocusSeq = useRef(0)
  const [samples, setSamples] = useState<FlowSample[]>(() => structuredClone(defaultFlowSamples))
  const notify = (message: string) => { if (message) onToast?.(message) }
  const notifyError = (message: string) => { if (message) onToast?.(message, true) }

  const [taskLib, setTaskLib] = useState<FlowTaskLibrary>(() => {
    try {
      return loadTaskLibrary(draftStore, defaultFlowDoc)
    } catch {
      return loadTaskLibrary({ getItem: () => null, setItem: () => undefined }, defaultFlowDoc)
    }
  })
  const taskLibRef = useRef<FlowTaskLibrary>(taskLib)
  taskLibRef.current = taskLib
  const historyRef = useRef<FlowHistory>(history)
  historyRef.current = history

  const [trialCache] = useState(() => new FixtureTrialCache(32))
  const [showStartModal, setShowStartModal] = useState(false)
  const aiPickerRef = useRef<{ sessionId: string; turnId: string; taskId: string } | null>(null)
  const [pickingTaskId, setPickingTaskId] = useState<string | null>(null)
  const [settingsModalTaskId, setSettingsModalTaskId] = useState<string | null>(null)
  const [settingsModalTab, setSettingsModalTab] = useState<TaskSettingsTabKey>('schedule')
  const [showExportModal, setShowExportModal] = useState(false)
  const [exportTargetRunId, setExportTargetRunId] = useState<string | undefined>(undefined)
  const [pickerExport, setPickerExport] = useState<{ rows: Record<string, string>[]; cols: string[] } | null>(null)
  const [pendingPickerStart, setPendingPickerStart] = useState<{
    taskId: string
    sample: FlowSample | null
    config: StartCollectConfig | null
    history?:boolean
  } | null>(null)
  const [showAutoExpModal, setShowAutoExpModal] = useState(false)
  const [autoExpInitialTarget, setAutoExpInitialTarget] = useState<AutoExportTargetKind>('localFile')
  const [m3State, setM3State] = useState<M3EcosystemState>(() => ({ templates: M3_TEMPLATE_CATALOG, siteCookies: [] }))
  const [showPreLoginModal, setShowPreLoginModal] = useState(false)
  const [dismissedCaptchaTip, setDismissedCaptchaTip] = useState(false)
  const [baselineBranch, setBaselineBranch] = useState<WorkflowBranchSnapshot | null>(null)
  const [customRecipes, setCustomRecipes] = useState<WorkflowRecipe[]>([])
  const [favoriteRecipeIds, setFavoriteRecipeIds] = useState<string[]>([])
  const [ingestTable, setIngestTable] = useState('scraped_items')
  const [pendingDataTable, setPendingDataTable] = useState('')
  const [dataFocusSeq, setDataFocusSeq] = useState(0)

  const [exportFormat, setExportFormat] = useState<ExportFormatV2>('Csv')
  const [exportDedup, setExportDedup] = useState(true)
  const [excludedCols, setExcludedCols] = useState<string[]>([])
  const [columnAliases, setColumnAliases] = useState<Record<string, string>>({})
  const [filenameTemplate, setFilenameTemplate] = useState('{task}_{date}')
  const [conflictPolicy, setConflictPolicy] = useState<'rename' | 'overwrite' | 'append'>('rename')
  const [exportEmptyFile, setExportEmptyFile] = useState(false)
  const [dbDialect, setDbDialect] = useState<'sqlite' | 'mysql' | 'postgres'>('sqlite')
  const [dbUniqueCol, setDbUniqueCol] = useState<string>('')
  const [scheduleMin, setScheduleMin] = useState(15)
  const [scheduleArmed, setScheduleArmed] = useState(false)
  const scheduleBusyRef = useRef(false)

  const doc = history.doc
  const runnerConsoleDisabledReason = useMemo(() => {
    if (isOrdinaryRule(doc)) return '普通任务需从任务列表启动并确认采集配置，不能直接打开标准流程运行控制台'
    try {
      validateDocV2(doc)
      return ''
    } catch {
      return '当前流程尚未完成基础规则配置，暂不能打开运行控制台'
    }
  }, [doc])
  const currentSample = samples[0] ?? defaultFlowSamples[0]!

  function callM3Store(op: string, payload: Record<string, unknown>): void {
    if (!invokeHost) return
    void invokeHost('flow_v2_m1_store', { op, payload }).catch(() => undefined)
  }

  async function reloadTemplateCatalog(): Promise<M3TemplateItem[]> {
    if (!invokeHost) return m3State.templates
    const res = await invokeHost('flow_v2_m1_store', { op: 'm3_bootstrap', payload: {} })
    const next = mergeM3Bootstrap(res, M3_TEMPLATE_CATALOG)
    setM3State(next)
    return next.templates
  }

  function templateStateMeta(template: M3TemplateItem): Record<string, unknown> {
    return {
      name: template.name,
      category: template.category,
      tags: template.tags,
      desc: template.desc,
      engineHint: template.engineHint,
      params: template.paramHints,
    }
  }

  const handleToggleTemplateFavorite = useCallback(async (templateId: string): Promise<void> => {
    const current = m3State.templates.find(item => item.id === templateId)
    if (!current) throw new Error('模板不存在或已更新，请刷新后重试。')
    const expected = !current.favorite
    if (invokeHost) {
      const result = await callTemplateAction(invokeHost, {
        action: 'toggle_favorite',
        templateId,
        template: templateStateMeta(current),
      })
      if (!result.ok || result.favorite !== expected) throw new Error('收藏状态未获保存确认，请重试。')
    }
    setM3State(prev => ({
      ...prev,
      templates: prev.templates.map(item =>
        item.id === templateId ? withTemplateStats(item, { favorite: expected }) : item
      ),
    }))
  }, [invokeHost, m3State.templates])

  async function handleUseTemplate(
    template: M3TemplateItem,
    values: Record<string, string>,
    group: string
  ): Promise<void> {
    const templateDoc = await instantiateTemplate(invokeHost, template, values)
    let nextUses = template.uses + 1
    if (invokeHost) {
      try {
        const result = await callTemplateAction(invokeHost, {
          action: 'use',
          templateId: template.id,
          template: templateStateMeta(template),
        })
        if (result.ok && typeof result.uses === 'number') nextUses = result.uses
      } catch {
        // 使用计数只是辅助信息，即使记录失败也不阻断任务创建。
      }
    }
    setM3State(prev => ({
      ...prev,
      templates: prev.templates.map(item =>
        item.id === template.id ? withTemplateStats(item, { uses: nextUses }) : item
      ),
    }))
    const targetUrl = (values.url || values.targetUrl || templateDoc.root.url || template.sampleUrl || '').trim()
    await handleCreateCustomTask({
      name: template.name,
      group,
      urls: [targetUrl],
      urlSource: 'manual',
      baseDoc: templateDoc,
    })
  }

  async function handleSaveTaskAsTemplate(
    task: FlowTaskRecord,
    meta: SaveTaskTemplateMeta
  ): Promise<void> {
    const saved = await saveTaskAsTemplate(invokeHost, task, meta)
    await reloadTemplateCatalog()
    notify(`已保存模板「${meta.name.trim()}」（${saved.id}）`)
  }

  async function handleSaveTaskTemplateFromCenter(
    task: FlowTaskRecord,
    meta: SaveTaskTemplateMeta
  ): Promise<{ id: string; templates: M3TemplateItem[] }> {
    const saved = await saveTaskAsTemplate(invokeHost, task, meta)
    let templates = m3State.templates
    try {
      templates = await reloadTemplateCatalog()
    } catch (error) {
      notifyError(`模板已保存，但刷新模板列表失败：${errMsg(error)}`)
      return { id: saved.id, templates }
    }
    notify(`已保存模板「${meta.name.trim()}」（${saved.id}）`)
    return { id: saved.id, templates }
  }

  async function handleSaveCustomTemplate(
    input: CustomTemplateInput
  ): Promise<{ id: string; templates: M3TemplateItem[] }> {
    const saved = await saveCustomTemplate(invokeHost, input)
    let templates = m3State.templates
    try {
      templates = await reloadTemplateCatalog()
    } catch (error) {
      notifyError(`模板已保存，但刷新模板列表失败：${errMsg(error)}`)
      return { id: saved.id, templates }
    }
    notify(`已保存模板「${input.name.trim()}」（${saved.id}）`)
    return { id: saved.id, templates }
  }

  const runner = useFlowRunner({
    visible,
    doc,
    samples,
    currentSampleHtml: currentSample.html,
    taskLibRef,
    invokeHost,
    callM3Store,
    onStatus: notify,
    onError: notifyError,
  })

  useEffect(() => {
    if (!invokeHost) return
    let alive = true
    void invokeHost('flow_v2_m1_store', { op: 'm3_bootstrap', payload: {} })
      .then(res => { if (alive) setM3State(mergeM3Bootstrap(res, M3_TEMPLATE_CATALOG)) })
      .catch(() => undefined)
    void invokeHost('flow_v2_m1_store', { op: 'bootstrap', payload: {} })
      .then(res => {
        if (!alive) return
        const storedSettings = (res as { settings?: { app_settings?: unknown } } | null)?.settings?.app_settings
        if (storedSettings && typeof storedSettings === 'object') {
          hydrateAppSettings(storedSettings)
        }
        if (historyRef.current.past.length > 0) return
        const hydrated = hydrateTaskLibraryFromBootstrap(res, () => defaultFlowDoc)
        if (!hydrated) {
          if (!isTaskLibraryMarkedEmpty()) return
          const rawGroups = (res as { groups?: unknown } | null)?.groups
          const groupNames = Array.isArray(rawGroups)
            ? rawGroups
                .map(g =>
                  typeof g === 'string'
                    ? g
                    : g && typeof g === 'object' && typeof (g as { name?: unknown }).name === 'string'
                      ? (g as { name: string }).name
                      : ''
                )
                .filter(Boolean)
            : []
          const emptyLib: FlowTaskLibrary = {
            version: 1,
            groups: Array.from(new Set([DEFAULT_TASK_GROUP, ...groupNames])),
            tasks: [],
            activeTaskId: null,
          }
          taskLibRef.current = emptyLib
          setTaskLib(emptyLib)
          return
        }
        markTaskLibraryEmpty(false)
        taskLibRef.current = hydrated
        setTaskLib(hydrated)
        const active = hydrated.tasks.find(t => t.id === hydrated.activeTaskId) ?? hydrated.tasks[0]
        if (active) {
          const raw = JSON.stringify(active.doc)
          draftStore.setItem(historyRef.current.key, raw)
          const nextHist: FlowHistory = { ...historyRef.current, store: draftStore, past: [], doc: active.doc, raw }
          historyRef.current = nextHist
          setHistory(nextHist)
        }
      })
      .catch(() => undefined)
    return () => { alive = false }
  }, [invokeHost])

  function navigateSubView(next: SubView, options?: { focusTaskId?: string }): void {
    if (options?.focusTaskId) {
      setTasksFocus({ id: options.focusTaskId, seq: -(++localFocusSeq.current) })
    } else {
      setTasksFocus(undefined)
    }
    if (next === 'home-templates') setNewTaskRoute(DEFAULT_NEW_TASK_ROUTE)
    setSubView(next)
    if (typeof window !== 'undefined' && typeof window.CustomEvent === 'function') {
      try {
        window.dispatchEvent(new window.CustomEvent('opensilk:flow-subview-changed', {
          detail: { subView: next, ...(next === 'home-templates' ? { newTaskRoute: DEFAULT_NEW_TASK_ROUTE } : {}) },
        }))
      } catch {}
    }
  }

  function locateTaskInTaskCenter(taskId: string): void {
    if (!taskLibRef.current.tasks.some(task => task.id === taskId)) return
    navigateSubView('tasks', { focusTaskId: taskId })
  }

  function navigateNewTaskRoute(next: NewTaskRoute): void {
    setNewTaskRoute(next)
    if (typeof window !== 'undefined' && typeof window.CustomEvent === 'function') {
      try {
        window.dispatchEvent(new window.CustomEvent('opensilk:flow-subview-changed', {
          detail: { subView: 'home-templates', newTaskRoute: next },
        }))
      } catch {}
    }
  }

  useEffect(() => {
    if (requestedView?.subView) {
      if(requestedView.subView==='data-center'&&requestedView.ordinaryRun&&/^[0-9a-f]{32}$/.test(requestedView.ordinaryRun)){setPendingDataTable('@ordinary/'+requestedView.ordinaryRun);setDataFocusSeq(n=>n+1)}
      setSubView(requestedView.subView)
      setTasksFocus(
        requestedView.subView === 'tasks' && requestedView.focusTask
          ? { id: requestedView.focusTask, seq: requestedView.seq }
          : undefined
      )
      if (requestedView.subView === 'home-templates') setNewTaskRoute(requestedView.newTaskRoute ?? DEFAULT_NEW_TASK_ROUTE)
    }
  }, [requestedView?.seq, requestedView?.subView, requestedView?.focusTask])

  const backToTasks = useCallback(() => navigateSubView('tasks'), [])

  function openDataCenterView(tableName?: string): void {
    setPendingDataTable(tableName ?? '')
    setDataFocusSeq(seq => seq + 1)
    navigateSubView('data-center')
  }

  const needExportRows = subView === 'export' || subView === 'visual-pick' || showExportModal
  const needExportCols = needExportRows || subView === 'runner'
  const pickerProvidesExport = subView === 'visual-pick' && !!pickerExport
  const needTrial = subView === 'recipes-trace' || (!pickerProvidesExport && (
    (needExportRows && !runner.runnerSnap?.rows.length) ||
    (needExportCols && !runner.runnerSnap?.columns.length)
  ))
  const liveReport = useMemo<OfflineRunReport>(() => {
    if (!needTrial) return { rows: EMPTY_EXPORT_ROWS, columns: EMPTY_EXPORT_COLS, droppedByTrigger: 0, duplicates: 0, pagesVisited: 0, logs: [] }
    if (runner.pwReport) return runner.pwReport
    try {
      return trialCache.evaluate(doc, samples).report
    } catch (e) {
      return { rows: [], columns: [], droppedByTrigger: 0, duplicates: 0, pagesVisited: 0, logs: [`预览提示：${errMsg(e)}`] }
    }
  }, [needTrial, doc, samples, runner.pwReport, trialCache])

  const extractNodes = useMemo(() => {
    const out: ExtractDataNode[] = []
    const walk = (n: ActionNode) => {
      if (n.type === 'extract_data') out.push(n)
      if (n.type === 'navigate' || n.type === 'loop') n.children.forEach(walk)
      if (n.type === 'condition') n.branches.forEach(b => b.children.forEach(walk))
    }
    walk(doc.root)
    return out
  }, [doc])

  const primaryExtract = extractNodes[0]

  useEffect(() => {
    if (!scheduleArmed) return
    const ms = Math.max(1, scheduleMin) * 60000
    const timer = setInterval(() => {
      if (scheduleBusyRef.current) return
      scheduleBusyRef.current = true
      try {
        const res = evaluateOfflineSample(doc, samples)
        notify(`本机定时触发完成：产出 ${res.rows.length} 条`)
      } catch {
        // ignore background schedule error
      } finally {
        scheduleBusyRef.current = false
      }
    }, ms)
    return () => clearInterval(timer)
  }, [scheduleArmed, scheduleMin, doc, samples])

  function commit(nextDoc: WorkflowDocV2, msg = '已更新任务配置'): void {
    try {
      const next = saveFlowDraft(historyRef.current, nextDoc)
      historyRef.current = next
      setHistory(next)
      const curLib = taskLibRef.current
      if (curLib.activeTaskId && curLib.tasks.some(t => t.id === curLib.activeTaskId)) {
        const updatedLib = updateTaskInLibrary(curLib, curLib.activeTaskId, { name: next.doc.name, doc: next.doc })
        taskLibRef.current = updatedLib
        setTaskLib(updatedLib)
        try { saveTaskLibrary(draftStore, updatedLib) } catch {}
      }
      runner.setPwReport(null)
      notify(msg)
    } catch (e) {
      notifyError(errMsg(e))
    }
  }

  function updateTaskLib(nextLib: FlowTaskLibrary, msg: string): void {
    const prevActive = taskLibRef.current.activeTaskId
    taskLibRef.current = nextLib
    setTaskLib(nextLib)
    try { saveTaskLibrary(draftStore, nextLib) } catch {}
    markTaskLibraryEmpty(nextLib.tasks.length === 0)
    if (prevActive && nextLib.activeTaskId && nextLib.activeTaskId !== prevActive) {
      const stillExists = nextLib.tasks.some(t => t.id === prevActive)
      if (!stillExists) {
        const nextTask = nextLib.tasks.find(t => t.id === nextLib.activeTaskId)
        if (nextTask) {
          try {
            const nextHist = saveFlowDraft(historyRef.current, structuredClone(nextTask.doc))
            historyRef.current = nextHist
            setHistory(nextHist)
            runner.setPwReport(null)
          } catch {}
        }
      }
    }
    notify(msg)
  }

  // 任务回收站恢复完成后，把条目并入当前任务库（保留尚未保存的当前编辑状态）。
  useEffect(() => {
    const onRestored = (event: Event): void => {
      const entries = (event as CustomEvent<{ entries?: TaskTrashEntry[] }>).detail?.entries
      if (!Array.isArray(entries) || entries.length === 0) return
      const { library: nextLib, restoredCount } = restoreTasksFromTrash(taskLibRef.current, entries)
      if (restoredCount > 0) updateTaskLib(nextLib, `已恢复 ${restoredCount} 个任务`)
    }
    window.addEventListener(TASK_TRASH_RESTORED_EVENT, onRestored)
    return () => window.removeEventListener(TASK_TRASH_RESTORED_EVENT, onRestored)
  }, [])

  // 采集结束（完成/失败/手动停止）时把本次结果回写到任务库，供任务中心展示状态、累计抓取量与成功率。
  const accountedRunRef = useRef(new Set<string>())
  useEffect(() => {
    const snap = runner.runnerSnap
    if (!snap || !snap.runId) return
    if (snap.status !== 'completed' && snap.status !== 'failed' && snap.status !== 'stopped') return
    const runKey=snap.runId
    if(accountedRunRef.current.has(runKey))return
    const curLib=taskLibRef.current
    // Browsing another task never establishes the owner of an execution.
    const taskId=(snap as {taskId?:string}).taskId
    const task = taskId ? curLib.tasks.find(t => t.id === taskId) : undefined
    if (!taskId || !task || isOrdinaryRule(task.doc)) return
    accountedRunRef.current.add(runKey)
    const rowsCount = Array.isArray(snap.rows) ? snap.rows.length : 0
    const merged = updateTaskInLibrary(curLib, taskId, {
      lastRunStatus: snap.status,
      lastRunCount: rowsCount,
      lastRunAt: snap.endedAtStr ?? new Date().toISOString(),
      totalRuns: (task.totalRuns ?? 0) + 1,
      okRuns: (task.okRuns ?? 0) + (snap.status === 'completed' ? 1 : 0),
      totalCaptured: (task.totalCaptured ?? 0) + rowsCount,
    })
    taskLibRef.current = merged
    setTaskLib(merged)
    try { saveTaskLibrary(draftStore, merged) } catch {}
  }, [runner.runnerSnap])

  function persistTaskBg(task: FlowTaskRecord, targetDoc: WorkflowDocV2, requireReceipt=false): Promise<void> {
    if (!invokeHost&&!requireReceipt) return Promise.resolve()
    const cols: string[] = []
    const walk = (n: ActionNode) => {
      if (n.type === 'extract_data') n.fields.forEach(f => cols.push(f.name))
      if (n.type === 'navigate' || n.type === 'loop') n.children.forEach(walk)
      if (n.type === 'condition') n.branches.forEach(b => b.children.forEach(walk))
    }
    walk(targetDoc.root)
    if(!cols.length && targetDoc.root.jsonApi?.enabled && Array.isArray(targetDoc.root.jsonApi.publicFields))targetDoc.root.jsonApi.publicFields.forEach(f=>cols.push(f.name))
    return persistTaskRecordToSqlite(invokeHost, task, targetDoc, cols, requireReceipt)
  }

  function openTaskFromLibrary(
    task: FlowTaskRecord,
    opts?: {
      autoRecognize?: boolean
      presetSamples?: FlowSample[]
      runImmediately?: boolean
      engineOverride?: 'auto' | 'scrapy' | 'playwright'
    }
  ): void {
    if(isOrdinaryRule(task.doc)){
      const owner=taskLibRef.current.tasks.find(t=>t.id===task.id)
      if(!owner||!isOrdinaryRule(owner.doc)){notify('未能确认当前任务身份，本次没有启动。');return}
      setPendingPickerStart({taskId:owner.id,sample:null,config:null,history:!opts?.runImmediately})
      setShowStartModal(true);return
    }
    let targetDoc = structuredClone(task.doc)
    const nextSamples = opts?.presetSamples && opts.presetSamples.length > 0 ? opts.presetSamples : undefined
    if (nextSamples) {
      setSamples(nextSamples)
      targetDoc = autoBuildWorkflowFromSample(targetDoc, nextSamples[0]!)
    }
    const curLib = taskLibRef.current
    const updatedTask: FlowTaskRecord = { ...task, doc: targetDoc }
    const hasTask = curLib.tasks.some(t => t.id === task.id)
    const nextLib: FlowTaskLibrary = {
      ...curLib,
      tasks: hasTask
        ? curLib.tasks.map(t => (t.id === task.id ? updatedTask : t))
        : [updatedTask, ...curLib.tasks],
      activeTaskId: task.id,
    }
    updateTaskLib(nextLib, `已载入任务「${task.name}」`)
    commit(targetDoc, `已载入任务「${task.name}」`)
    if(!hasTask||nextSamples)void persistTaskBg(updatedTask, targetDoc)
    if (opts?.runImmediately) {
      navigateSubView('runner')
      const url = targetDoc.root.url
      const isRealHttp = !nextSamples && Boolean(invokeHost) && /^https?:\/\//i.test(url) && !/\.(local|invalid)\b/i.test(url)
      if (isRealHttp) {
        void runner.startLiveRun(opts.engineOverride ?? 'auto', false, targetDoc)
      } else {
        void runner.startAsyncRun(false, { doc: targetDoc, samples: nextSamples ?? samples })
      }
      return
    }
    navigateSubView('runner')
  }

  const retryPublicDraft=useRef<{key:string;task:FlowTaskRecord}|null>(null),viewStamp=useRef(0)
  const ordinaryDrafts=useRef<{entries:Map<string,{task:FlowTaskRecord;inFlight?:Promise<void>;stamp:number;token:number}>;seq:number;latestToken:number}|null>(null)
  useEffect(()=>{viewStamp.current++},[subView])
  function handleCreateCustomTask(spec: NewTaskCreateSpec): void|Promise<void> {
    const firstUrl = spec.urls[0] ?? 'https://books.toscrape.com/'
    const name = spec.name || `采集 · ${firstUrl.replace(/^https?:\/\//i, '').slice(0, 24)}`
    let baseDoc: WorkflowDocV2 = spec.baseDoc
      ? structuredClone(spec.baseDoc)
      : blankWorkflowDoc(name, firstUrl)
    if(spec.fieldTemplate){if(spec.publicFields||spec.runImmediately||spec.presetSamples)throw Error('字段模板只创建本地草稿。');baseDoc=attachPublicTemplate(baseDoc,spec.fieldTemplate)}
    if(spec.publicFields){if(spec.urlSource!=='task'||spec.runImmediately||spec.presetSamples)throw Error('字段复用只创建本地草稿。');baseDoc=attachPublicReuse(baseDoc,spec.publicFields)}
    if (spec.presetSamples && spec.presetSamples.length > 0) {
      baseDoc = autoBuildWorkflowFromSample(baseDoc, spec.presetSamples[0]!)
    }
    const { library: nextLib, task } = createTaskInLibrary(taskLibRef.current, {
      name,
      group: spec.group || taskLibRef.current.groups[0] || '默认任务组',
      urls: spec.urls,
      urlSource: spec.urlSource,
      baseDoc,
    })
    const plainUrlDraft=!spec.baseDoc&&!spec.fieldTemplate&&!spec.publicFields&&!(spec.presetSamples&&spec.presetSamples.length>0)&&!spec.runImmediately&&(spec.urlSource==='manual'||spec.urlSource==='file'||spec.urlSource==='batch')
    if(plainUrlDraft){
      const state=ordinaryDrafts.current??(ordinaryDrafts.current={entries:new Map(),seq:0,latestToken:0})
      const key=JSON.stringify([task.name,task.group,task.urls,task.urlSource])
      let entry=state.entries.get(key)
      if(!entry){
        if(state.entries.size>=32)throw Error('待确认的普通任务草稿已达上限（32 个），请先重试或完成已有创建后再试。')
        entry={task,stamp:viewStamp.current,token:0}
        state.entries.set(key,entry)
      }
      const current=entry,token=++state.seq
      state.latestToken=token
      current.token=token
      current.stamp=viewStamp.current
      if(current.inFlight)return current.inFlight
      const saved=current.task
      const attempt=savePublicTemplateDraft(invokeHost,saved,null).then(()=>{
        current.inFlight=undefined
        if(state.entries.get(key)===current)state.entries.delete(key)
        const latest=taskLibRef.current,stay=state.latestToken===current.token&&viewStamp.current===current.stamp,present=latest.tasks.some(t=>t.id===saved.id)
        const groups=latest.groups.includes(saved.group)?latest.groups:[...latest.groups,saved.group]
        const merged={...latest,groups,tasks:present?latest.tasks:[saved,...latest.tasks],activeTaskId:stay?saved.id:latest.activeTaskId}
        if(!present||groups!==latest.groups||merged.activeTaskId!==latest.activeTaskId)updateTaskLib(merged,stay?'已按网址创建空白草稿，尚未运行。':'')
        if(stay){
          if(!present)commit(saved.doc,'已按网址创建空白草稿')
          setPickingTaskId(saved.id)
          navigateSubView('visual-pick')
        }
      },error=>{
        current.inFlight=undefined
        throw error
      })
      current.inFlight=attempt
      return attempt
    }
    if(ordinaryDrafts.current){ordinaryDrafts.current.seq++;ordinaryDrafts.current.latestToken=ordinaryDrafts.current.seq}
    if(spec.fieldTemplate||spec.urlSource==='task'&&!spec.runImmediately&&!spec.presetSamples){
      const raw=spec.fieldTemplate??spec.publicFields?.raw??null,list=spec.publicFields?{row:spec.publicFields.row,rel:spec.publicFields.rel}:undefined
      const key=JSON.stringify([task.name,task.group,task.urls,task.urlSource,raw,list]),saved=retryPublicDraft.current?.key===key?retryPublicDraft.current.task:task,stamp=viewStamp.current
      retryPublicDraft.current={key,task:saved}
      return savePublicTemplateDraft(invokeHost,saved,raw,list).then(()=>{
        const owns=retryPublicDraft.current?.key===key
        if(owns)retryPublicDraft.current=null
        const latest=taskLibRef.current,stay=owns&&viewStamp.current===stamp
        const merged={...latest,groups:[...new Set([...latest.groups,saved.group])],tasks:latest.tasks.some(t=>t.id===saved.id)?latest.tasks:[saved,...latest.tasks],activeTaskId:stay?saved.id:latest.activeTaskId}
        updateTaskLib(merged,stay?'本机任务库已保存草稿，尚未运行。':'')
        if(stay){commit(saved.doc,raw?'已创建公开字段草稿':'已按网址创建空白草稿');setPickingTaskId(saved.id);navigateSubView('visual-pick')}
      })
    }
    updateTaskLib(nextLib, `已新建任务「${task.name}」（${task.urls.length} 条网址）`)
    if (!spec.runImmediately && !spec.presetSamples) {
      commit(task.doc, `已创建任务「${task.name}」，请配置提取规则`)
      persistTaskBg(task, task.doc)
      setPickingTaskId(task.id)
      navigateSubView('visual-pick')
      return
    }
    const isRealHttp = Boolean(invokeHost) && !spec.presetSamples && /^https?:\/\//i.test(firstUrl) && !/\.(local|invalid)\b/i.test(firstUrl)
    if (isRealHttp && !getAppSettings().autoRecognize) {
      commit(task.doc, `已创建任务「${task.name}」，已关闭自动识别，请在可视化点选中手动识别字段`)
      persistTaskBg(task, task.doc)
      setPickingTaskId(task.id)
      navigateSubView('visual-pick')
      return
    }
    if (isRealHttp) {
      commit(task.doc, `正在自动解析网页结构：${firstUrl}`)
      persistTaskBg(task, task.doc)
      navigateSubView('runner')
      void runner.fetchLiveSnapshot(firstUrl, sample => {
        setSamples([sample])
        const recognized = autoBuildWorkflowFromSample(task.doc, sample)
        commit(recognized, `已自动识别页面结构：${firstUrl}`)
        persistTaskBg({ ...task, doc: recognized }, recognized)
        void runner.startLiveRun('auto', false, recognized)
      })
      return
    }
    openTaskFromLibrary(task, { presetSamples: spec.presetSamples, runImmediately: true })
  }

  async function handleCreateTaskGroup(name: string): Promise<void> {
    const clean = name.trim().slice(0, 40)
    const before=taskLibRef.current,proposed=addTaskGroup(before,clean)
    if(invokeHost){
      const raw=await invokeHost('flow_v2_m1_store',{op:'manage_group',payload:{action:'create',name:clean}})
      const r=raw as {ok?:boolean;name?:string;error?:string}|null
      if(!r||r.ok!==true||r.name!==clean)throw Error(r?.error||'任务组未获保存确认，请重试。')
    }
    const latest=taskLibRef.current
    updateTaskLib(latest===before?proposed:latest.groups.includes(clean)?latest:addTaskGroup(latest,clean),`已创建任务组「${clean}」`)
  }

  function handleStartCustomTaskFromHomeUrl(url: string): void {
    handleCreateCustomTask({
      name: '',
      group: taskLibRef.current.groups[0] ?? '默认任务组',
      urls: [url],
      urlSource: 'manual',
      runImmediately: true,
    })
  }

  const exportSourceRows = useMemo(
    () =>
      !needExportRows
        ? EMPTY_EXPORT_ROWS
        : subView === 'visual-pick' && pickerExport
          ? pickerExport.rows
          : runner.runnerSnap && runner.runnerSnap.rows.length > 0
            ? runner.runnerSnap.rows
            : liveReport.rows,
    [needExportRows, subView, pickerExport, runner.runnerSnap?.rows, liveReport.rows]
  )
  const allExportCols = useMemo(
    () =>
      !needExportCols
        ? EMPTY_EXPORT_COLS
        : subView === 'visual-pick' && pickerExport
          ? pickerExport.cols
          : runner.runnerSnap && runner.runnerSnap.columns.length > 0
            ? runner.runnerSnap.columns
            : liveReport.columns.length > 0
              ? liveReport.columns
              : primaryExtract?.fields.map(f => f.name) ?? [],
    [needExportCols, subView, pickerExport, runner.runnerSnap?.columns, liveReport.columns, primaryExtract]
  )
  const selectedExportCols = useMemo(
    () => allExportCols.filter(c => !excludedCols.includes(c)),
    [allExportCols, excludedCols]
  )

  const pickingTask =
    taskLib.tasks.find(t => t.id === pickingTaskId) ??
    taskLib.tasks.find(t => t.id === taskLib.activeTaskId) ??
    taskLib.tasks[0] ??
    null

  return (
    <div
      className={
        subView === 'ai-collect'
          ? 'fw2 fw2-ai-stage-mode'
          : subView === 'visual-pick'
            ? 'fw2 fw2-visual-pick-mode'
            : subView === 'tasks'
              ? 'fw2 fw2-tc-mode'
              : subView === 'monitor' || subView === 'data-center'
                ? 'fw2 fw2-monitor-mode'
                : subView === 'home-templates'
                  ? 'fw2 fw2-home-mode'
                  : 'fw2'
      }
      aria-label="Seitti 采集工作台"
    >
      {subView === 'home-templates' && (
        <NewTaskCard
          shelfHost={invokeHost}
          taskLib={taskLib}
          templates={m3State.templates}
          route={newTaskRoute}
          onRouteChange={navigateNewTaskRoute}
          onUseTemplate={handleUseTemplate}
          onToggleTemplateFavorite={handleToggleTemplateFavorite}
          onSaveTaskAsTemplate={handleSaveTaskTemplateFromCenter}
          onSaveCustomTemplate={handleSaveCustomTemplate}
          onStartQuickUrl={handleStartCustomTaskFromHomeUrl}
          onCreateCustomTask={handleCreateCustomTask}
          onCreateGroup={handleCreateTaskGroup}
          onOpenRecentTask={task => openTaskFromLibrary(task)}
          onLocateRecentTask={locateTaskInTaskCenter}
          onViewAllTasks={() => navigateSubView('tasks')}
        />
      )}

      {subView === 'templates' && (
        <TemplateCenterView
          templates={m3State.templates}
          taskLib={taskLib}
          onUseTemplate={handleUseTemplate}
          onToggleTemplateFavorite={handleToggleTemplateFavorite}
          onSaveTaskAsTemplate={handleSaveTaskTemplateFromCenter}
          onSaveCustomTemplate={handleSaveCustomTemplate}
          onOpenNewTask={() => navigateSubView('home-templates')}
        />
      )}

      {subView === 'ai-collect' && (
        <AiCollectView
          activeDoc={doc}
          tasks={taskLib.tasks}
          invokeHost={invokeHost}
          onPersistTask={(aiDoc, tableName) => {
            const { library: nextLib, task } = createTaskInLibrary(taskLibRef.current, {
              name: aiDoc.name || 'AI 采集任务',
              group: taskLibRef.current.groups[0] ?? '默认任务组',
              urls: [aiDoc.root.url],
              urlSource: 'manual',
              baseDoc: aiDoc,
            })
            updateTaskLib(nextLib, `已通过 AI 创建任务「${task.name}」（入库表：${tableName}）`)
            persistTaskBg(task, aiDoc)
            commit(aiDoc, `已保存 AI 任务「${task.name}」`)
            return task.id
          }}
          onOpenMonitor={aiDoc => {
            commit(aiDoc, `进入任务中心：${aiDoc.name}`)
            navigateSubView('runner')
          }}
          onOpenDataCenter={tableName => {
            openDataCenterView(tableName)
          }}
          onAdjustInPicker={(sessionId, turn) => {
            const url = turn.submittedUrl
            if (!/^https?:\/\//i.test(url)) return
            const previous = aiPickerRef.current
            let task = previous?.sessionId === sessionId && previous.turnId === turn.id
              ? taskLibRef.current.tasks.find(t => t.id === previous.taskId) : undefined
            const aiDoc = turn.compiledDsl ?? blankWorkflowDoc('AI 采集草稿', url)
            if (!task) {
              const created = createTaskInLibrary(taskLibRef.current, {
                name: aiDoc.name, group: taskLibRef.current.groups[0] ?? '默认任务组',
                urls: [url], urlSource: 'manual', baseDoc: aiDoc,
              })
              task = created.task
              updateTaskLib(created.library, '已将当前 AI 草稿交给点选器')
            } else {
              updateTaskLib(updateTaskInLibrary(taskLibRef.current, task.id, { doc: aiDoc }), '已打开 AI 草稿')
            }
            aiPickerRef.current = { sessionId, turnId: turn.id, taskId: task.id }
            commit(aiDoc, '继续调整当前 AI 草稿')
            setPickingTaskId(task.id)
            navigateSubView('visual-pick')
          }}
          onApplyAiDsl={(d, autoRun) => {
            const aiDoc = d as WorkflowDocV2
            const { library: nextLib, task } = createTaskInLibrary(taskLibRef.current, {
              name: aiDoc.name || 'AI 采集任务',
              group: taskLibRef.current.groups[0] ?? '默认任务组',
              urls: [aiDoc.root.url],
              urlSource: 'manual',
              baseDoc: aiDoc,
            })
            updateTaskLib(nextLib, `已通过 AI 创建任务「${task.name}」`)
            persistTaskBg(task, aiDoc)
            if (autoRun && invokeHost) {
              commit(aiDoc, `已启动 AI 编译任务「${task.name}」真采集`)
              navigateSubView('runner')
              void runner.startLiveRun(aiDoc.enginePolicy ?? 'auto', false, aiDoc)
            } else {
              openTaskFromLibrary(task)
            }
          }}
        />
      )}

      {subView === 'visual-pick' && pickingTask && (
        <VisualPickerView
          visible={visible}
          task={pickingTask}
          invokeHost={invokeHost}
          onAutoRecognize={async url => {
            // User-requested preview on an ordinary page; never copy a saved session or run a task.
            if (invokeHost && /^https?:\/\//i.test(url) && !/\.(local|invalid)\b/i.test(url)) {
              const res=await invokeHost('flow_v2_fetch_live_snapshot',{url, taskId:pickingTask.id,
                options:{plainDocumentOnly:true,useSiteSession:false}}) as {url?:string;html?:string}
              return res?.html ? {sample:{url:res.url || url,html:res.html}} : null
            }
            return currentSample?.url === url && currentSample.html ? {sample:currentSample} : null
          }}
          persistOrdinaryRule={async (nextDoc,stillHere,base)=>{
            const target=taskLibRef.current.tasks.find(t=>t.id===pickingTask.id)
            if(!target)throw Error('task-no-longer-present')
            const checked=validateDocV2(nextDoc,{allowIncomplete:true})
            const confirmed=await patchOrdinaryRule(invokeHost,target.id,base,checked)
            if(!stillHere()){
              const lib=taskLibRef.current,latest=lib.tasks.find(t=>t.id===target.id)
              // A late durable save may refresh this row, never the active task or launch dialog.
              if(latest?.doc===target.doc&&latest.updatedAt===target.updatedAt)updateTaskLib(updateTaskInLibrary(lib,target.id,{name:confirmed.name,doc:confirmed}),'')
            }
            return confirmed
          }}
          onSaveRule={(nextDoc, sample, runAfter) => {
            if (sample) setSamples([sample])
            const draft = aiPickerRef.current
            if (draft?.taskId === pickingTask.id) {
              const session = getAiSessionsState().sessions.find(s => s.id === draft.sessionId)
              if (session) upsertAiSession(session.id, session.turns.map(turn => turn.id !== draft.turnId ? turn : {
                ...turn, compiledDsl: nextDoc, status: 'completed', errorText: '', sampleRows: [],
                sampleCount: 0, coverage: 0, fieldStats: [],
              }))
            }
            const target =
              taskLibRef.current.tasks.find(t => t.id === pickingTask.id) ?? pickingTask
            // Merely inspecting a row must not switch the active draft. Select
            // that row at explicit Save, before commit writes the draft history.
            const nextLib = updateTaskInLibrary({ ...taskLibRef.current, activeTaskId: target.id }, target.id, {
              name: nextDoc.name,
              doc: nextDoc,
            })
            const updatedTask =
              nextLib.tasks.find(t => t.id === target.id) ?? {
                ...target,
                name: nextDoc.name,
                doc: nextDoc,
              }
            if (!runAfter || !isOrdinaryRule(nextDoc)) {
              updateTaskLib(
                nextLib,
                !isOrdinaryRule(nextDoc)?'已保存离线普通规则，未启动采集。':`已保存任务「${updatedTask.name}」规则，可在任务列表中随时手动启动采集`
              )
              commit(
                nextDoc,
                `已保存任务「${updatedTask.name}」规则，可在任务列表中随时手动启动采集`
              )
              return
            }
            updateTaskLib(nextLib, `已保存规则，等待确认启动采集「${updatedTask.name}」`)
            commit(nextDoc, `已保存任务「${updatedTask.name}」规则`)
            setPickingTaskId(updatedTask.id)
            setPendingPickerStart({ taskId: updatedTask.id, sample, config: null })
            setShowStartModal(true)
          }}
          onOpenTaskSettings={() => {
            setSettingsModalTaskId(pickingTask.id)
            setSettingsModalTab('collect')
          }}
          onOpenPreLogin={() => setShowPreLoginModal(true)}
          onOpenOrdinaryResult={id=>openDataCenterView('@ordinary/'+id)}
          onOpenExport={(rows, cols) => {
            setPickerExport({ rows, cols })
            setExportTargetRunId('__picker_preview__')
            setShowExportModal(true)
          }}
          onBack={() => navigateSubView(aiPickerRef.current?.taskId === pickingTask.id ? 'ai-collect' : 'tasks')}
        />
      )}

      {subView === 'tasks' && (
        <TaskLibraryView
          focusRequest={tasksFocus}
          onFinderError={notifyError}
          onOpenResult={id=>openDataCenterView('@ordinary/'+id)}
          onOpenDataCenter={tableName => openDataCenterView(tableName)}
          library={taskLib}
          invokeHost={invokeHost}
          liveRun={{
            runId: runner.runnerSnap?.runId,
            taskId: (runner.runnerSnap as {taskId?:string}|null)?.taskId??null,
            status:
              runner.runnerSnap?.status === 'running' || runner.runnerSnap?.status === 'starting'
                ? 'running'
                : runner.runnerSnap?.status === 'paused' || runner.runnerSnap?.status === 'manual_pause'
                  ? 'paused'
                  : 'idle',
            rows: Array.isArray(runner.runnerSnap?.rows) ? runner.runnerSnap!.rows.length : 0,
            elapsedSec: runner.runnerSnap?.elapsedSec ?? Math.floor((runner.runnerSnap?.elapsedMs ?? 0) / 1000),
            pagesVisited: runner.runnerSnap?.pagesVisited ?? 0,
          }}
          onStopActiveRun={(taskId,runId)=>{const s=runner.runnerSnap;if(s?.runId===runId&&(s as {taskId?:string}).taskId===taskId)runner.stopRun()}}
          onOpenMonitor={() => navigateSubView('monitor')}
          onOpenTask={(row,opts)=>{
            if(!opts?.runImmediately && !isOrdinaryRule(row.doc)){
              // This console has no per-owner history filter. Never relabel another task's logs.
              notify('此运行入口尚不能按已确认的任务身份打开历史，未显示其他任务的日志。');return
            }
            openTaskFromLibrary(row,opts)
          }}
          onOpenOrdinary={(id,history)=>{const row=taskLibRef.current.tasks.find(t=>t.id===id);if(!row||!isOrdinaryRule(row.doc))return;setPendingPickerStart({taskId:row.id,sample:null,config:null,history});setShowStartModal(true)}}
          onEditRules={task => {
            const current = taskLibRef.current
            if (!current.tasks.some(item => item.id === task.id)) return
            aiPickerRef.current = null

            setPickingTaskId(task.id)
            navigateSubView('visual-pick')
          }}
          onOpenSixTabSettings={(task, initialTab) => {
            setSettingsModalTaskId(task.id)
            setSettingsModalTab(initialTab ?? 'schedule')
          }}
          onSaveAsTemplate={handleSaveTaskAsTemplate}
          onChangeLibrary={updateTaskLib}
        />
      )}

      {subView === 'monitor' && (
        <MonitorDashboardView
          invokeHost={invokeHost}
          onOpenResult={id=>openDataCenterView('@ordinary/'+id)}
          onBack={backToTasks}
        />
      )}

      {subView === 'resources' && <ResourcesView invokeHost={invokeHost} onToast={onToast} />}

      {subView === 'data-center' && (
        <DataCenterView
          initialTable={pendingDataTable}
          focusSeq={dataFocusSeq}
          invokeHost={invokeHost}
          onToast={onToast}
        />
      )}

      {subView === 'regex' && (
        <RegexToolView
          fields={primaryExtract?.fields ?? []}
          onApplyToField={(fieldId, mode, pattern, replaceWith) => {
            if (!primaryExtract) return
            const op: CleanerOp = mode === 'RegMatch' ? { type: 'RegMatch', pattern } : { type: 'RegReplace', pattern, replace: replaceWith }
            const nextRoot = mapNodeTree(doc.root, primaryExtract.id, n =>
              n.type === 'extract_data'
                ? { ...n, fields: n.fields.map(f => (f.id === fieldId ? { ...f, cleaners: [...f.cleaners, op] } : f)) }
                : n
            ) as WorkflowDocV2['root']
            commit({ ...doc, root: nextRoot }, `已将正则清洗 (${mode}) 写入提取字段`)
            navigateSubView('tasks')
          }}
        />
      )}

      {subView === 'deep-tools' && (
        <DeepEngineView
          doc={doc}
          samples={samples}
          currentSampleHtml={currentSample.html}
          selectedNodeId={primaryExtract?.id ?? doc.root.id}
          onCommitDoc={(nextDoc, note) => commit(nextDoc, note)}
          onLoadTableRows={(cols, rows, note) => {
            runner.setPwReport({ rows, columns: cols, droppedByTrigger: 0, duplicates: 0, pagesVisited: 1, logs: [note] })
            navigateSubView('runner')
          }}
        />
      )}

      {subView === 'runner' && (
        <RunnerConsoleView
          taskName={doc.name}
          runnerSnap={runner.runnerSnap}
          savedResume={runner.savedResume}
          history={runner.runHistory}
          columns={allExportCols}
          scheduleSummary={scheduleArmed ? `每 ${scheduleMin} 分钟` : '未启动定时'}
          autoExportSummary={
            taskLib.tasks.find(t => t.id === taskLib.activeTaskId)?.settings.autoExportEnabled
              ? '已启用自动导出'
              : '未启动自动导出'
          }
          currentPageUrl={currentSample.url}
          showCompletionModal={runner.showCompletionModal}
          onDismissCompletionModal={() => runner.setShowCompletionModal(false)}
          invokeHost={invokeHost}
          onStartFresh={() => void runner.startAsyncRun(false)}
          onStartLiveRun={() => void runner.startLiveRun('auto', false)}
          liveRuntime={runner.liveRuntime}
          onResumeCheckpoint={() => void runner.startAsyncRun(true)}
          onPause={runner.pauseRun}
          onResume={runner.resumeRun}
          onStop={runner.stopRun}
          onSaveCheckpoint={() => void runner.persistCheckpoint()}
          onLoadCheckpoint={() => void runner.loadPersistedCheckpoint()}
          onOpenExportDialog={runId => { setExportTargetRunId(runId); setShowExportModal(true) }}
          onOpenExportSchedule={runnerConsoleDisabledReason ? undefined : () => navigateSubView('export')}
          onOpenTaskSettings={() => { setSettingsModalTaskId(taskLib.activeTaskId ?? taskLib.tasks[0]?.id ?? null); setSettingsModalTab('schedule') }}
          onReturnToEditor={() => navigateSubView('tasks')}
          onClearHistory={() => { runner.setRunHistory([]); callM3Store('clear_run_history', { taskId: taskLibRef.current.activeTaskId ?? '' }); notify('已清空采集历史') }}
          onMarkBackup={runId => {
            const ts = new Date().toISOString().slice(0, 19).replace('T', ' ')
            runner.setRunHistory(prev => prev.map(r => (!runId || r.id === runId ? { ...r, backupStatus: `已备份 (${ts})` } : r)))
            callM3Store('mark_backup', { runId: runId ?? '', taskId: taskLibRef.current.activeTaskId ?? '' })
            notify('已完成本地备份记录回写')
          }}
          onStatus={notify}
        />
      )}

      {subView === 'export' && (
        <ExportScheduleView
          taskName={doc.name}
          exportSourceRows={exportSourceRows}
          allExportCols={allExportCols}
          selectedExportCols={selectedExportCols}
          exportFormat={exportFormat}
          exportDedup={exportDedup}
          excludedCols={excludedCols}
          columnAliases={columnAliases}
          filenameTemplate={filenameTemplate}
          conflictPolicy={conflictPolicy}
          exportEmptyFile={exportEmptyFile}
          dbDialect={dbDialect}
          dbUniqueCol={dbUniqueCol}
          ingestTable={ingestTable}
          scheduleMin={scheduleMin}
          scheduleArmed={scheduleArmed}
          onSetExportFormat={setExportFormat}
          onSetExportDedup={setExportDedup}
          onToggleExcludedCol={(col, included) => setExcludedCols(prev => (included ? prev.filter(x => x !== col) : [...prev, col]))}
          onSetColumnAlias={(col, alias) => setColumnAliases(prev => ({ ...prev, [col]: alias }))}
          onSetFilenameTemplate={setFilenameTemplate}
          onSetConflictPolicy={setConflictPolicy}
          onSetExportEmptyFile={setExportEmptyFile}
          onSetDbDialect={setDbDialect}
          onSetDbUniqueCol={setDbUniqueCol}
          onSetIngestTable={setIngestTable}
          onSetScheduleMin={setScheduleMin}
          onToggleScheduleArmed={() => {
            setScheduleArmed(v => !v)
            notify(!scheduleArmed ? '已开启窗口级定时任务' : '已停止窗口级定时任务')
          }}
          onExecuteNativeExport={() =>
            void runner.executeNativeExport({
              rows: exportSourceRows,
              cols: selectedExportCols,
              dedup: exportDedup,
              aliases: columnAliases,
              allowEmpty: exportEmptyFile,
              format: exportFormat,
            })
          }
          onOpenStandardExportModal={() => { setExportTargetRunId(runner.runHistory[0]?.id); setShowExportModal(true) }}
          onExecuteSqliteIngest={() =>
            void runner.executeSqliteWarehouseIngest({
              rows: exportSourceRows,
              cols: selectedExportCols,
              dedup: exportDedup,
              aliases: columnAliases,
              table: ingestTable,
            })
          }
        />
      )}

      {subView === 'xpath-gate' && <XPathGateView />}

      {subView === 'recipes-trace' && (
        <RecipesTraceView
          shelfHost={invokeHost}
          doc={doc}
          currentSampleUrl={currentSample.url}
          liveReport={liveReport}
          trialCacheSize={trialCache.size}
          baselineBranch={baselineBranch}
          customRecipes={customRecipes}
          favoriteRecipeIds={favoriteRecipeIds}
          onSetBaselineBranch={snap => { setBaselineBranch(snap); notify(`已冻结对比基线分支（${snap.rowCount} 行）`) }}
          onAddCustomRecipe={pkg => { setCustomRecipes(prev => [pkg, ...prev]); notify(`已打包配方「${pkg.title}」`) }}
          onToggleFavoriteRecipe={id => setFavoriteRecipeIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]))}
          onCreateTaskFromRecipe={(rcp, next) => {
            const { library: nextLib, task } = createTaskInLibrary(taskLib, {
              name: rcp.title.slice(0, 60),
              urls: [rcp.defaultUrl ?? currentSample.url],
              urlSource: 'manual',
              baseDoc: next,
            })
            updateTaskLib(nextLib, `已用配方新建任务「${task.name}」`)
            openTaskFromLibrary(task)
          }}
          onApplyRecipe={(rcp, next) => { commit(next, `已套用采集配方「${rcp.title}」`); navigateSubView('runner') }}
          onRollbackToBaseline={baseDoc => commit(baseDoc, '已无损回退至基线分支')}
        />
      )}

      <WorkbenchModals
        doc={doc}
        taskLib={taskLib}
        subView={subView}
        runnerSnap={runner.runnerSnap}
        runHistory={runner.runHistory}
        exportSourceRows={exportSourceRows}
        allExportCols={allExportCols}
        m3State={m3State}
        invokeHost={invokeHost}
        nextLevelModalFields={null}
        showStartModal={showStartModal}
        settingsModalTaskId={settingsModalTaskId}
        settingsModalTab={settingsModalTab}
        showExportModal={showExportModal}
        exportTargetRunId={exportTargetRunId}
        onOrdinaryData={id=>{if(!/^[0-9a-f]{32}$/.test(id))return;setShowStartModal(false);setPendingPickerStart(null);openDataCenterView('@ordinary/'+id)}}
        ordinaryHistory={!!pendingPickerStart?.history}
        ownedLaunchTaskId={pendingPickerStart?.taskId}
        activeRunDoc={pendingPickerStart ? (taskLib.tasks.find(t=>t.id===pendingPickerStart.taskId)?.doc ?? null) : doc}
        activeRunUrls={pendingPickerStart ? taskLib.tasks.find(t=>t.id===pendingPickerStart.taskId)?.urls : taskLib.tasks.find(t=>t.id===taskLib.activeTaskId && t.doc===doc)?.urls}
        activeTaskName={subView === 'visual-pick' && pickingTask ? pickingTask.name : doc.name}
        preLoginCurrentUrl={subView === 'visual-pick' && pickingTask ? pickingTask.doc.root.url : undefined}
        showAutoExpModal={showAutoExpModal}
        autoExpInitialTarget={autoExpInitialTarget}
        showPreLoginModal={showPreLoginModal}
        dismissedCaptchaTip={dismissedCaptchaTip}
        onCloseNextLevel={() => undefined}
        onSelectPickModeForNextLevel={() => undefined}
        onCommitDoc={commit}
        onOpenTaskSettingsFromStart={() => {
          setSettingsModalTaskId(
            pendingPickerStart?.taskId ?? pickingTaskId ?? taskLib.activeTaskId ?? taskLib.tasks[0]?.id ?? null
          )
          setSettingsModalTab('schedule')
        }}
        onCancelStartModal={() => {
          setShowStartModal(false)
          setPendingPickerStart(null)
        }}
        onConfirmStartRun={config => {
          if(config.browserMode==='manual'){notify(manualUnavailable);return}
          setShowStartModal(false)
          const pending = pendingPickerStart
          setPendingPickerStart(null)
          const engineOverride = 'auto' as const
          if (pending) {
            const target = taskLibRef.current.tasks.find(t => t.id === pending.taskId)
            if (target) {
              const isRealHttp =
                Boolean(invokeHost) &&
                /^https?:\/\//i.test(target.doc.root.url) &&
                !/\.(local|invalid)\b/i.test(target.doc.root.url)
              openTaskFromLibrary(target, {
                presetSamples: !isRealHttp && pending.sample ? [pending.sample] : undefined,
                runImmediately: true,
                engineOverride,
              })
              return
            }
          }
          navigateSubView('runner')
          void runner.startAsyncRun(false)
        }}
        onSaveTaskSettings={(taskId, taskName, nextSettings,stillHere,baseline) => {
          if(stillHere&&baseline){
            const owner=taskLibRef.current.tasks.find(t=>t.id===taskId)
            if(!owner)throw Error('ordinary-task-unavailable')
            const changes=ordinarySettingsDiff(baseline,nextSettings)
            return persistOrdinarySettings(invokeHost,taskId,changes,!isOrdinaryRule(owner.doc)).then(()=>{
              const lib=taskLibRef.current,latest=lib.tasks.find(t=>t.id===taskId)
              if(latest)updateTaskLib(updateTaskInLibrary(lib,taskId,{settings:mergeOrdinarySettings(latest.settings,changes)}),stillHere()?'已保存任务「'+taskName+'」设置':'')
              if(stillHere())setSettingsModalTaskId(null)
            })
          }
          throw Error('unconfirmed-settings-write')
        }}
        onCloseTaskSettings={() => setSettingsModalTaskId(null)}
        onOrdinaryRuleRestored={(taskId, restoredDoc, previous) => {
          const lib = taskLibRef.current
          const latest = lib.tasks.find(t => t.id === taskId)
          if (!latest) return
          // A late receipt may land after a newer saved rule/draft already reached the library.
          // Apply only when the row still matches the pre-restore version (or already matches the restored
          // version); a different newer draft must win and must not be overwritten.
          if (
            !ordinaryRuleDocsEqual(latest.doc, previous.workflow) &&
            !ordinaryRuleDocsEqual(latest.doc, restoredDoc)
          ) return
          // Only the stored task row changes; never touch the active editor draft/history or start a run.
          updateTaskLib(
            updateTaskInLibrary(lib, taskId, { name: restoredDoc.name, doc: restoredDoc }),
            `已恢复任务「${restoredDoc.name}」上一版规则，未启动采集`
          )
          announceOrdinaryRuleRestored(taskId)
        }}
        onOpenAutoExportFromExport={() => { setShowExportModal(false); setAutoExpInitialTarget('localFile'); setShowAutoExpModal(true) }}
        onExportCompleted={runner.handleM1ExportCompleted}
        onCloseExportModal={() => {
          setShowExportModal(false)
          setExportTargetRunId(undefined)
          setPickerExport(null)
        }}
        onSaveAutoExportRule={(rule, summary) => {
          const activeId = taskLibRef.current.activeTaskId
          const cur = activeId ? taskLibRef.current.tasks.find(t => t.id === activeId) : undefined
          if (activeId && cur) {
            updateTaskLib(
              updateTaskInLibrary(taskLibRef.current, activeId, {
                settings: {
                  ...cur.settings,
                  autoExportEnabled: true,
                  autoExportLocalSummary: rule.target === 'localFile' ? summary : cur.settings.autoExportLocalSummary,
                  autoExportDbSummary: rule.target === 'db' ? summary : cur.settings.autoExportDbSummary,
                  exportEmptyFile: rule.exportEmptyFile,
                  conflictPolicy: rule.conflictPolicy,
                },
              }),
              `已保存自动导出规则：${summary}`
            )
          } else notify(`已保存自动导出规则：${summary}`)
          setShowAutoExpModal(false)
        }}
        onCloseAutoExpModal={() => setShowAutoExpModal(false)}
        onSaveSiteCookie={(domain, cookies) => {
          const nowText = new Date().toISOString().replace('T', ' ').slice(0, 19)
          const tid = taskLib.activeTaskId ?? doc.root.id
          const recId = `ck_${Date.now()}`
          setM3State(prev => ({ ...prev, siteCookies: [{ id: recId, domain, taskId: tid, cookies, savedAt: nowText }, ...prev.siteCookies] }))
          if (invokeHost) {
            void invokeHost('flow_v2_save_site_session_cookies', { domain, taskId: tid, cookies }).catch(() =>
              callM3Store('m3_cookie_action', { action: 'save_cookie', id: recId, domain, taskId: tid, cookies })
            )
          }
          notify(`已保存站点「${domain}」登录态 Cookie`)
        }}
        onDeleteSiteCookie={cid => {
          setM3State(prev => ({ ...prev, siteCookies: prev.siteCookies.filter(c => c.id !== cid) }))
          if (invokeHost) {
            void invokeHost('flow_v2_delete_site_session', { id: cid }).catch(() =>
              callM3Store('m3_cookie_action', { action: 'delete_cookie', id: cid })
            )
          }
        }}
        onClosePreLoginModal={() => setShowPreLoginModal(false)}
        onOpenRunnerFromTip={() => navigateSubView('runner')}
        onDismissCaptchaTip={() => setDismissedCaptchaTip(true)}
      />
    </div>
  )
}
