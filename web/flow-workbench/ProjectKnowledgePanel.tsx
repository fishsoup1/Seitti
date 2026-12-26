import { useEffect, useRef, useState } from 'react'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsEmpty,
  SettingsRow,
  SettingsSection,
  SettingsSubpanel,
} from '../settings/SettingsPrimitives'
import { getProjectFoldersState, subscribeProjectFolders } from './project-folders'
import type { ProjectFolder } from './project-folders'
import {
  KNOWLEDGE_CATEGORIES,
  KnowledgeReceiptError,
  buildKnowledgeFieldChanges,
  buildKnowledgeLineDiff,
  canReuseKnowledgeRevision,
  categoryLabel,
  collectKnowledgeSummaries,
  ensureKnowledgeScope,
  formatKnowledgeTime,
  getKnowledgeCurrentEntryForReuse,
  getKnowledgeEntry,
  getKnowledgeHistorySnapshot,
  kindLabel,
  KNOWLEDGE_MAX_TOTAL,
  knowledgeErrorMessage,
  linkKnowledgeTask,
  listKnowledgeScopes,
  listKnowledgeTaskLinks,
  listOrdinaryTasks,
  mergeKnowledgeReferenceItems,
  retractKnowledgeEntry,
  saveKnowledgeEntry,
  statusLabel,
  unlinkKnowledgeTask,
} from './project-knowledge-front'
import type {
  KnowledgeEntryDetail,
  KnowledgeEntrySummary,
  KnowledgeRevision,
  KnowledgeScope,
  KnowledgeTaskLink,
  KnowledgeInvokeHost,
  OrdinaryTaskCandidate,
} from './project-knowledge-front'
import {
  fetchTaskKnowledgeDetail,
  fetchTaskKnowledgePage,
} from './task-project-knowledge-front'
import './project-knowledge.css'

type Notice = { tone: 'info' | 'ok' | 'warn' | 'bad'; text: string }
type DetailState = { projectId: string; entry: KnowledgeEntryDetail }
type HistoryState = {
  projectId: string
  entryId: string
  revisions: KnowledgeRevision[]
  mode: 'strict' | 'legacy'
  currentRevision: number | null
  status: 'active' | 'retracted' | null
  canReuseDraft: boolean
  scopeNote: string
  historySeq: number
}
type CompareState = {
  projectId: string
  entryId: string
  historySeq: number
  fromRevision: number
  toRevision: number
  open: boolean
}
type PendingReuse = {
  projectId: string
  entryId: string
  revision: number
  snapshotCurrentRevision: number
  historySeq: number
  projectEpoch: number
}
type DraftOrigin = {
  projectId: string
  entryId: string
  fromRevision: number
  baseRevision: number
}
type TaskKnowledgeLinkedState = {
  kind: 'linked'
  scopeKey: string
  projectId: string
  taskId: string
  taskName: string
  items: KnowledgeEntrySummary[]
  paginated: boolean
  total: number | null
  legacyTotal: number | null
  hasMore: boolean
  pageVersion: string | null
}
type TaskKnowledgeErrorState = {
  kind: 'error'
  scopeKey: string
  projectId: string
  taskId: string
  taskName: string
  message: string
}
type TaskKnowledgeState = TaskKnowledgeLinkedState | TaskKnowledgeErrorState
type TaskReferenceDetailState = {
  status: 'loading' | 'ready'
  projectId: string
  taskId: string
  taskName: string
  entryId: string
  revision: number
  detail?: KnowledgeEntryDetail
}
type LinkTarget = { taskId: string; taskName: string }
type UnlinkTarget = { taskId: string }
type RetractTarget = { entryId: string; revision: number }

function taskReferenceScopeKey(projectId: string, taskId: string): string {
  return JSON.stringify([projectId, taskId])
}

function taskReferenceRetryHint(message: string): string {
  if (message.includes('重新点击') || message.includes('重新点选')) return message
  return `${message}（已清空旧页与引用证据，请重新点击「查看任务可引用知识」查询首页，不会自动续页或回退通用详情）`
}

export type ProjectKnowledgePanelProps = {
  invokeHost?: KnowledgeInvokeHost
}

export function ProjectKnowledgePanel({ invokeHost }: ProjectKnowledgePanelProps) {
  const [folders, setFolders] = useState<ProjectFolder[]>(() => getProjectFoldersState().folders)
  const [selectedProjectId, setSelectedProjectId] = useState('')
  const [scope, setScope] = useState<KnowledgeScope | null>(null)
  const [entries, setEntries] = useState<KnowledgeEntrySummary[]>([])
  const [entriesTotal, setEntriesTotal] = useState<number | null>(null)
  const [links, setLinks] = useState<KnowledgeTaskLink[]>([])
  const [notice, setNotice] = useState<Notice | null>(null)
  const [busy, setBusy] = useState(false)
  const [searchBusy, setSearchBusy] = useState(false)
  const [loadingProject, setLoadingProject] = useState(false)

  const [query, setQuery] = useState('')
  const [categoryFilter, setCategoryFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'retracted'>('all')
  const [searchResults, setSearchResults] = useState<KnowledgeEntrySummary[] | null>(null)
  const [searchTotal, setSearchTotal] = useState<number | null>(null)

  const [detailState, setDetailState] = useState<DetailState | null>(null)
  const [historyState, setHistoryState] = useState<HistoryState | null>(null)
  const [compareState, setCompareState] = useState<CompareState | null>(null)
  const [pendingReuse, setPendingReuse] = useState<PendingReuse | null>(null)
  const [reuseCheckingRev, setReuseCheckingRev] = useState<number | null>(null)
  const [draftOrigin, setDraftOrigin] = useState<DraftOrigin | null>(null)
  const [retractTarget, setRetractTarget] = useState<RetractTarget | null>(null)

  const [editingEntryId, setEditingEntryId] = useState('')
  const [formTitle, setFormTitle] = useState('')
  const [formBody, setFormBody] = useState('')
  const [formCategory, setFormCategory] = useState('')
  const [formSource, setFormSource] = useState('')
  const [formExpectedRevision, setFormExpectedRevision] = useState(0)

  const [taskQuery, setTaskQuery] = useState('')
  const [tasks, setTasks] = useState<OrdinaryTaskCandidate[]>([])
  const [tasksLoaded, setTasksLoaded] = useState(false)
  const [linkTarget, setLinkTarget] = useState<LinkTarget | null>(null)
  const [unlinkTarget, setUnlinkTarget] = useState<UnlinkTarget | null>(null)
  const [taskKnowledgeState, setTaskKnowledgeState] = useState<TaskKnowledgeState | null>(null)
  const [taskDetailState, setTaskDetailState] = useState<TaskReferenceDetailState | null>(null)
  const [taskSummaryBusy, setTaskSummaryBusy] = useState(false)
  const [taskMoreBusy, setTaskMoreBusy] = useState(false)
  const [taskDetailBusy, setTaskDetailBusy] = useState(false)

  const selectedProjectIdRef = useRef('')
  const projectEpochRef = useRef(0)
  const detailSeqRef = useRef(0)
  const historySeqRef = useRef(0)
  const taskRefEpochRef = useRef(0)
  const taskSummarySeqRef = useRef(0)
  const taskMoreSeqRef = useRef(0)
  const taskDetailSeqRef = useRef(0)
  const taskSummaryInFlightRef = useRef<{ scopeKey: string; seq: number } | null>(null)
  const taskMoreInFlightRef = useRef<{ scopeKey: string; seq: number } | null>(null)
  const taskDetailInFlightRef = useRef<{ key: string; seq: number } | null>(null)
  const taskKnowledgeStateRef = useRef<TaskKnowledgeState | null>(null)
  const managementWriteSeqRef = useRef(0)
  const managementWriteBusyRef = useRef<number | null>(null)
  const tasksSeqRef = useRef(0)
  const listSeqRef = useRef(0)
  const searchSeqRef = useRef(0)
  const searchBusySeqRef = useRef<number | null>(null)
  const reuseSeqRef = useRef(0)
  const reuseBusySeqRef = useRef<number | null>(null)
  const historyTargetRef = useRef<{
    projectId: string
    entryId: string
    epoch: number
    seq: number
  } | null>(null)
  const formRevisionRef = useRef(0)

  const selectedFolder = folders.find(folder => folder.id === selectedProjectId) ?? null
  const activeScope =
    selectedFolder && scope && scope.projectId === selectedFolder.id ? scope : null

  function isCurrentProject(projectId: string, epoch: number): boolean {
    return selectedProjectIdRef.current === projectId && projectEpochRef.current === epoch
  }

  function cancelActiveReuseRequest() {
    reuseSeqRef.current += 1
    reuseBusySeqRef.current = null
    setReuseCheckingRev(null)
  }

  function invalidateReuseFlow() {
    cancelActiveReuseRequest()
    setPendingReuse(null)
  }

  function resetForm() {
    formRevisionRef.current += 1
    invalidateReuseFlow()
    setDraftOrigin(null)
    setCompareState(null)
    setEditingEntryId('')
    setFormTitle('')
    setFormBody('')
    setFormCategory('')
    setFormSource('')
    setFormExpectedRevision(0)
  }

  function closeHistory() {
    historySeqRef.current += 1
    historyTargetRef.current = null
    invalidateReuseFlow()
    setHistoryState(null)
    setCompareState(null)
  }

  function updateTaskKnowledgeState(next: TaskKnowledgeState | null) {
    taskKnowledgeStateRef.current = next
    setTaskKnowledgeState(next)
  }

  function clearTaskReferenceArea(clearResults: boolean) {
    taskRefEpochRef.current += 1
    taskSummarySeqRef.current += 1
    taskMoreSeqRef.current += 1
    taskDetailSeqRef.current += 1
    taskSummaryInFlightRef.current = null
    taskMoreInFlightRef.current = null
    taskDetailInFlightRef.current = null
    if (clearResults) updateTaskKnowledgeState(null)
    setTaskDetailState(null)
    setTaskSummaryBusy(false)
    setTaskMoreBusy(false)
    setTaskDetailBusy(false)
  }

  function beginManagementWrite(): number {
    const token = ++managementWriteSeqRef.current
    managementWriteBusyRef.current = token
    return token
  }

  function endManagementWrite(token: number) {
    if (
      managementWriteSeqRef.current === token &&
      managementWriteBusyRef.current === token
    ) {
      managementWriteBusyRef.current = null
    }
  }

  function clearProjectScopedState() {
    detailSeqRef.current += 1
    historySeqRef.current += 1
    historyTargetRef.current = null
    managementWriteSeqRef.current += 1
    managementWriteBusyRef.current = null
    clearTaskReferenceArea(true)
    tasksSeqRef.current += 1
    listSeqRef.current += 1
    searchSeqRef.current += 1
    searchBusySeqRef.current = null
    setScope(null)
    setEntries([])
    setEntriesTotal(null)
    setLinks([])
    setSearchResults(null)
    setSearchTotal(null)
    setSearchBusy(false)
    setQuery('')
    setCategoryFilter('')
    setStatusFilter('all')
    setDetailState(null)
    setHistoryState(null)
    setRetractTarget(null)
    resetForm()
    setTaskQuery('')
    setTasks([])
    setTasksLoaded(false)
    setLinkTarget(null)
    setUnlinkTarget(null)
    setLoadingProject(false)
    setBusy(false)
    setNotice(null)
  }

  useEffect(() => {
    setFolders(getProjectFoldersState().folders)
    const unsubscribe = subscribeProjectFolders(state => {
      setFolders(state.folders)
      const current = selectedProjectIdRef.current
      if (current && !state.folders.some(folder => folder.id === current)) {
        projectEpochRef.current += 1
        selectedProjectIdRef.current = ''
        clearProjectScopedState()
        setSelectedProjectId('')
      }
    })
    return unsubscribe
  }, [])

  useEffect(() => {
    return () => {
      listSeqRef.current += 1
      searchSeqRef.current += 1
      projectEpochRef.current += 1
      searchBusySeqRef.current = null
      reuseSeqRef.current += 1
      reuseBusySeqRef.current = null
      historyTargetRef.current = null
      taskRefEpochRef.current += 1
      taskSummarySeqRef.current += 1
      taskMoreSeqRef.current += 1
      taskDetailSeqRef.current += 1
      taskSummaryInFlightRef.current = null
      taskMoreInFlightRef.current = null
      taskDetailInFlightRef.current = null
      taskKnowledgeStateRef.current = null
      managementWriteSeqRef.current += 1
      managementWriteBusyRef.current = null
    }
  }, [])

  async function loadProjectData(projectId: string, epoch: number) {
    const seq = ++listSeqRef.current
    const isCurrentLoad = () => isCurrentProject(projectId, epoch) && listSeqRef.current === seq
    if (!isCurrentLoad()) return
    if (!invokeHost) {
      setScope(null)
      setEntries([])
      setEntriesTotal(null)
      setLinks([])
      return
    }
    setLoadingProject(true)
    try {
      const [allScopes, summaryBatch, linkItems] = await Promise.all([
        listKnowledgeScopes(invokeHost),
        collectKnowledgeSummaries(invokeHost, {
          kind: 'list',
          projectId,
          shouldContinue: isCurrentLoad,
        }),
        listKnowledgeTaskLinks(invokeHost, projectId),
      ])
      if (!isCurrentLoad() || summaryBatch.status === 'cancelled') return
      const matchedScope = allScopes.find(item => item.projectId === projectId) ?? null
      if (!matchedScope) {
        setScope(null)
        setEntries([])
        setEntriesTotal(null)
        setLinks([])
        return
      }
      setScope(matchedScope)
      setEntries(summaryBatch.items)
      setEntriesTotal(summaryBatch.total)
      setLinks(linkItems)
      setNotice(current =>
        current?.tone === 'bad' && current.text.startsWith('读取项目知识失败：')
          ? null
          : current,
      )
    } catch (error) {
      if (!isCurrentLoad()) return
      setScope(null)
      setEntries([])
      setEntriesTotal(null)
      setLinks([])
      setNotice({
        tone: 'bad',
        text: `读取项目知识失败：${knowledgeErrorMessage(error)}（已丢弃不完整分页结果，可点击「刷新」显式重读）`,
      })
    } finally {
      if (isCurrentLoad()) setLoadingProject(false)
    }
  }

  function handleSelectProject(nextId: string) {
    const allowed = folders.some(folder => folder.id === nextId) ? nextId : ''
    projectEpochRef.current += 1
    selectedProjectIdRef.current = allowed
    clearProjectScopedState()
    setSelectedProjectId(allowed)
    if (allowed && invokeHost) {
      void loadProjectData(allowed, projectEpochRef.current)
    }
  }

  function reloadCurrentProject() {
    const projectId = selectedProjectIdRef.current
    if (!projectId || !selectedFolder) return
    const epoch = projectEpochRef.current
    void loadProjectData(projectId, epoch)
  }

  async function handleEnsureScope() {
    if (!selectedFolder) return
    if (!invokeHost) {
      setNotice({ tone: 'bad', text: '项目知识库需连接本机桌面宿主后使用。' })
      return
    }
    if (busy || managementWriteBusyRef.current !== null) return
    const projectId = selectedFolder.id
    const epoch = projectEpochRef.current
    const writeToken = beginManagementWrite()
    clearTaskReferenceArea(true)
    setBusy(true)
    try {
      const created = await ensureKnowledgeScope(invokeHost, projectId, selectedFolder.name)
      if (!isCurrentProject(projectId, epoch)) return
      setScope(created)
      setNotice({ tone: 'ok', text: '已在本机登记并启用项目知识范围（未接入运行时）。' })
      await loadProjectData(projectId, epoch)
    } catch (error) {
      if (isCurrentProject(projectId, epoch)) {
        setNotice({ tone: 'bad', text: `登记项目知识范围失败：${knowledgeErrorMessage(error)}` })
      }
    } finally {
      endManagementWrite(writeToken)
      if (isCurrentProject(projectId, epoch)) setBusy(false)
    }
  }

  function invalidateSearch() {
    searchSeqRef.current += 1
    if (searchBusySeqRef.current !== null) {
      searchBusySeqRef.current = null
      setSearchBusy(false)
    }
  }

  function isCurrentSearch(projectId: string, epoch: number, seq: number): boolean {
    return isCurrentProject(projectId, epoch) && searchSeqRef.current === seq
  }

  async function handleSearch(rawQuery: string = query) {
    if (!selectedFolder || !invokeHost) return
    const projectId = selectedFolder.id
    const epoch = projectEpochRef.current
    const seq = ++searchSeqRef.current
    const keyword = rawQuery.trim()
    if (!keyword) {
      if (searchBusySeqRef.current !== null) {
        searchBusySeqRef.current = null
        setSearchBusy(false)
      }
      setSearchResults(null)
      setSearchTotal(null)
      return
    }
    searchBusySeqRef.current = seq
    setSearchBusy(true)
    setSearchResults(null)
    setSearchTotal(null)
    setNotice(null)
    try {
      const result = await collectKnowledgeSummaries(invokeHost, {
        kind: 'search',
        projectId,
        query: keyword,
        shouldContinue: () => isCurrentSearch(projectId, epoch, seq),
      })
      if (result.status === 'cancelled' || !isCurrentSearch(projectId, epoch, seq)) return
      setSearchResults(result.items)
      setSearchTotal(result.total)
    } catch (error) {
      if (isCurrentSearch(projectId, epoch, seq)) {
        setSearchResults([])
        setSearchTotal(null)
        setNotice({
          tone: 'bad',
          text: `搜索项目知识失败：${knowledgeErrorMessage(error)}（已丢弃不完整分页结果，可重新点击「搜索」显式重读）`,
        })
      }
    } finally {
      if (isCurrentSearch(projectId, epoch, seq)) {
        if (searchBusySeqRef.current === seq) {
          searchBusySeqRef.current = null
          setSearchBusy(false)
        }
      }
    }
  }

  function handleQueryChange(nextQuery: string) {
    invalidateSearch()
    setQuery(nextQuery)
    setSearchResults(null)
    setSearchTotal(null)
  }

  function handleClearSearch() {
    invalidateSearch()
    setQuery('')
    setSearchResults(null)
    setSearchTotal(null)
    if (notice?.tone === 'bad' && notice.text.startsWith('搜索项目知识失败：')) setNotice(null)
  }

  async function handleViewDetail(entry: KnowledgeEntrySummary) {
    if (!selectedFolder || !invokeHost) return
    const projectId = selectedFolder.id
    const epoch = projectEpochRef.current
    const seq = ++detailSeqRef.current
    setDetailState(null)
    try {
      const detail = await getKnowledgeEntry(invokeHost, projectId, entry.entryId)
      if (!isCurrentProject(projectId, epoch) || seq !== detailSeqRef.current) return
      setDetailState({ projectId, entry: detail })
    } catch (error) {
      if (isCurrentProject(projectId, epoch) && seq === detailSeqRef.current) {
        setNotice({ tone: 'bad', text: `读取引用依据失败：${knowledgeErrorMessage(error)}` })
      }
    }
  }

  async function handleHistory(entryId: string) {
    if (!selectedFolder || !invokeHost) return
    const projectId = selectedFolder.id
    const epoch = projectEpochRef.current
    const seq = ++historySeqRef.current
    historyTargetRef.current = { projectId, entryId, epoch, seq }
    invalidateReuseFlow()
    setHistoryState(null)
    setCompareState(null)
    try {
      const snapshot = await getKnowledgeHistorySnapshot(invokeHost, projectId, entryId)
      if (!isCurrentProject(projectId, epoch) || seq !== historySeqRef.current) return
      const target = historyTargetRef.current
      if (
        !target ||
        target.projectId !== projectId ||
        target.entryId !== entryId ||
        target.seq !== seq ||
        target.epoch !== epoch
      ) {
        return
      }
      setHistoryState({
        projectId: snapshot.projectId,
        entryId: snapshot.entryId,
        revisions: snapshot.revisions,
        mode: snapshot.mode,
        currentRevision: snapshot.currentRevision,
        status: snapshot.status,
        canReuseDraft: snapshot.canReuseDraft,
        scopeNote: snapshot.scopeNote,
        historySeq: seq,
      })
      if (snapshot.revisions.length >= 2) {
        const defaultTo =
          snapshot.currentRevision !== null
            ? snapshot.currentRevision
            : snapshot.revisions[0]!.revision
        const defaultFrom =
          snapshot.currentRevision !== null
            ? snapshot.currentRevision - 1
            : snapshot.revisions[1]!.revision
        setCompareState({
          projectId,
          entryId,
          historySeq: seq,
          fromRevision: defaultFrom,
          toRevision: defaultTo,
          open: true,
        })
      }
    } catch (error) {
      if (isCurrentProject(projectId, epoch) && seq === historySeqRef.current) {
        historyTargetRef.current = null
        setHistoryState(null)
        setCompareState(null)
        setNotice({ tone: 'bad', text: `读取本地历史失败：${knowledgeErrorMessage(error)}` })
      }
    }
  }

  async function handleEdit(entry: KnowledgeEntrySummary) {
    if (!selectedFolder || !invokeHost) return
    const projectId = selectedFolder.id
    const epoch = projectEpochRef.current
    const seq = ++detailSeqRef.current
    invalidateReuseFlow()
    setBusy(true)
    try {
      const detail = await getKnowledgeEntry(invokeHost, projectId, entry.entryId)
      if (!isCurrentProject(projectId, epoch) || seq !== detailSeqRef.current) return
      formRevisionRef.current += 1
      setDraftOrigin(null)
      setEditingEntryId(detail.entryId)
      setFormTitle(detail.title)
      setFormBody(detail.body)
      setFormCategory(detail.category || '')
      setFormSource(detail.source)
      setFormExpectedRevision(detail.currentRevision ?? detail.revision)
      setRetractTarget(null)
      setNotice(null)
    } catch (error) {
      if (isCurrentProject(projectId, epoch) && seq === detailSeqRef.current) {
        setNotice({ tone: 'bad', text: `载入编辑失败：${knowledgeErrorMessage(error)}` })
      }
    } finally {
      if (isCurrentProject(projectId, epoch)) setBusy(false)
    }
  }

  async function runReuseVerification(candidate: PendingReuse) {
    if (busy) return
    const snapshot = historyState
    if (!invokeHost || !snapshot || !selectedFolder) return
    if (
      snapshot.projectId !== candidate.projectId ||
      snapshot.entryId !== candidate.entryId ||
      snapshot.historySeq !== candidate.historySeq ||
      selectedFolder.id !== candidate.projectId ||
      candidate.projectEpoch !== projectEpochRef.current
    ) {
      return
    }
    const oldRevision = snapshot.revisions.find(item => item.revision === candidate.revision)
    if (!oldRevision || !canReuseKnowledgeRevision(snapshot, oldRevision)) {
      setNotice({
        tone: 'bad',
        text: '该历史版本不可复用为草稿（仅限已核对生效中条目的非当前普通修订，且当前修订需小于 v50）。',
      })
      return
    }
    const seq = ++reuseSeqRef.current
    const startFormRevision = formRevisionRef.current
    reuseBusySeqRef.current = seq
    setReuseCheckingRev(candidate.revision)
    setPendingReuse(null)
    setNotice(null)
    const isReuseStillWanted = () => {
      const target = historyTargetRef.current
      return (
        isCurrentProject(candidate.projectId, candidate.projectEpoch) &&
        target !== null &&
        target.projectId === candidate.projectId &&
        target.entryId === candidate.entryId &&
        target.seq === candidate.historySeq &&
        target.epoch === candidate.projectEpoch &&
        reuseSeqRef.current === seq
      )
    }

    try {
      const freshDetail = await getKnowledgeCurrentEntryForReuse(
        invokeHost,
        candidate.projectId,
        candidate.entryId,
        candidate.snapshotCurrentRevision,
      )
      if (!isReuseStillWanted()) return
      if (formRevisionRef.current !== startFormRevision) {
        setNotice({
          tone: 'warn',
          text: `复核期间表单草稿已被手动修改，未覆盖你的新输入；如需仍用 v${candidate.revision}，请重新点选旧版本。`,
        })
        return
      }
      setFormTitle(oldRevision.title)
      setFormBody(oldRevision.body)
      setFormCategory(oldRevision.category)
      setFormSource(oldRevision.source)
      setFormExpectedRevision(freshDetail.currentRevision)
      setEditingEntryId(candidate.entryId)
      setDraftOrigin({
        projectId: candidate.projectId,
        entryId: candidate.entryId,
        fromRevision: oldRevision.revision,
        baseRevision: freshDetail.currentRevision,
      })
      setNotice({
        tone: 'ok',
        text: `已把 v${oldRevision.revision} 填入编辑草稿（未写入知识库），基于当前 v${freshDetail.currentRevision}；需另点「保存修订」才追加新修订。`,
      })
    } catch (error) {
      if (!isReuseStillWanted()) return
      if (error instanceof KnowledgeReceiptError) {
        closeHistory()
        setNotice({
          tone: 'bad',
          text: `复核未通过，已关闭失效历史且未改动现有表单草稿（绝不静默 rebase/复活）：${knowledgeErrorMessage(error)}`,
        })
      } else {
        setPendingReuse(null)
        setNotice({
          tone: 'bad',
          text: `复核当前版本失败，未改动现有草稿，可重试或重新打开历史：${knowledgeErrorMessage(error)}`,
        })
      }
    } finally {
      if (reuseBusySeqRef.current === seq) {
        reuseBusySeqRef.current = null
        setReuseCheckingRev(null)
      }
    }
  }

  function handleRequestReuse(revision: KnowledgeRevision) {
    if (!historyState || !selectedFolder || !invokeHost || busy) return
    if (!canReuseKnowledgeRevision(historyState, revision) || historyState.currentRevision === null) {
      setNotice({
        tone: 'bad',
        text: '仅已核对生效中且当前修订小于 v50 的非当前普通修订可复用为草稿；撤回状态、v50 容量及旧协议只读历史均不可复用。',
      })
      return
    }
    const candidate: PendingReuse = {
      projectId: selectedFolder.id,
      entryId: revision.entryId,
      revision: revision.revision,
      snapshotCurrentRevision: historyState.currentRevision,
      historySeq: historyState.historySeq,
      projectEpoch: projectEpochRef.current,
    }
    cancelActiveReuseRequest()
    const hasUnsavedForm =
      editingEntryId !== '' ||
      formTitle !== '' ||
      formBody !== '' ||
      formCategory !== '' ||
      formSource !== ''
    if (hasUnsavedForm) {
      setPendingReuse(candidate)
      return
    }
    void runReuseVerification(candidate)
  }

  async function handleSaveEntry() {
    if (!selectedFolder || !invokeHost || busy || managementWriteBusyRef.current !== null) return
    if (!formTitle.trim() || !formBody.trim() || !formSource.trim()) {
      setNotice({ tone: 'bad', text: '请填写标题、正文和人工来源简述后再保存。' })
      return
    }
    const projectId = selectedFolder.id
    const epoch = projectEpochRef.current
    const editing = editingEntryId !== ''
    const entryId = editingEntryId || undefined
    const expectedRevision = formExpectedRevision
    const writeToken = beginManagementWrite()
    clearTaskReferenceArea(true)
    cancelActiveReuseRequest()
    setPendingReuse(null)
    setBusy(true)
    try {
      const saved = await saveKnowledgeEntry(invokeHost, {
        projectId,
        entryId,
        expectedRevision,
        title: formTitle,
        body: formBody,
        category: formCategory,
        source: formSource,
      })
      if (!isCurrentProject(projectId, epoch)) return
      setNotice({
        tone: 'ok',
        text: editing
          ? `已保存修订 v${saved.revision} 到本机项目知识库（未接入运行时）。`
          : `已保存知识 v${saved.revision} 到本机项目知识库（未接入运行时）。`,
      })
      resetForm()
      invalidateSearch()
      setSearchResults(null)
      setSearchTotal(null)
      setDetailState(null)
      historySeqRef.current += 1
      historyTargetRef.current = null
      setHistoryState(null)
      setCompareState(null)
      setRetractTarget(null)
      await loadProjectData(projectId, epoch)
    } catch (error) {
      if (isCurrentProject(projectId, epoch)) {
        setNotice({ tone: 'bad', text: `保存知识失败：${knowledgeErrorMessage(error)}` })
      }
    } finally {
      endManagementWrite(writeToken)
      if (isCurrentProject(projectId, epoch)) setBusy(false)
    }
  }

  async function handleRetractConfirm() {
    if (!selectedFolder || !invokeHost || !retractTarget || busy || managementWriteBusyRef.current !== null) return
    invalidateReuseFlow()
    const projectId = selectedFolder.id
    const epoch = projectEpochRef.current
    const target = retractTarget
    const writeToken = beginManagementWrite()
    clearTaskReferenceArea(true)
    setBusy(true)
    try {
      await retractKnowledgeEntry(invokeHost, projectId, target.entryId, target.revision)
      if (!isCurrentProject(projectId, epoch)) return
      setRetractTarget(null)
      setNotice({
        tone: 'ok',
        text: '已撤回并追加本机审计修订；旧版本保留在本地历史中，不参与召回，非彻底删除。',
      })
      invalidateSearch()
      setSearchResults(null)
      setSearchTotal(null)
      if (detailState?.entry.entryId === target.entryId) setDetailState(null)
      if (historyState?.entryId === target.entryId) {
        historySeqRef.current += 1
        historyTargetRef.current = null
        setHistoryState(null)
      }
      setCompareState(null)
      setDraftOrigin(null)
      invalidateReuseFlow()
      if (editingEntryId === target.entryId) resetForm()
      await loadProjectData(projectId, epoch)
    } catch (error) {
      if (isCurrentProject(projectId, epoch)) {
        setNotice({ tone: 'bad', text: `撤回知识失败：${knowledgeErrorMessage(error)}` })
      }
    } finally {
      endManagementWrite(writeToken)
      if (isCurrentProject(projectId, epoch)) setBusy(false)
    }
  }

  async function handleListTasks() {
    if (!selectedFolder || !invokeHost) return
    const projectId = selectedFolder.id
    const epoch = projectEpochRef.current
    const seq = ++tasksSeqRef.current
    setTasks([])
    setTasksLoaded(false)
    setLinkTarget(null)
    setBusy(true)
    try {
      const rows = await listOrdinaryTasks(invokeHost, taskQuery, 100)
      if (!isCurrentProject(projectId, epoch) || seq !== tasksSeqRef.current) return
      setTasks(rows)
      setTasksLoaded(true)
    } catch (error) {
      if (isCurrentProject(projectId, epoch) && seq === tasksSeqRef.current) {
        setNotice({ tone: 'bad', text: `查询普通任务失败：${knowledgeErrorMessage(error)}` })
      }
    } finally {
      if (isCurrentProject(projectId, epoch)) setBusy(false)
    }
  }

  async function handleLinkConfirm() {
    if (!selectedFolder || !invokeHost || !linkTarget || busy || managementWriteBusyRef.current !== null) return
    const projectId = selectedFolder.id
    const epoch = projectEpochRef.current
    const target = linkTarget
    const writeToken = beginManagementWrite()
    clearTaskReferenceArea(taskKnowledgeStateRef.current?.taskId === target.taskId)
    setBusy(true)
    try {
      await linkKnowledgeTask(invokeHost, target.taskId, projectId)
      if (!isCurrentProject(projectId, epoch)) return
      setLinkTarget(null)
      setNotice({
        tone: 'ok',
        text: `已在本机知识库关联任务「${target.taskName}」到当前项目（不修改原任务）。`,
      })
      await loadProjectData(projectId, epoch)
    } catch (error) {
      if (isCurrentProject(projectId, epoch)) {
        setLinkTarget(null)
        setNotice({ tone: 'bad', text: `关联任务失败：${knowledgeErrorMessage(error)}` })
      }
    } finally {
      endManagementWrite(writeToken)
      if (isCurrentProject(projectId, epoch)) setBusy(false)
    }
  }

  async function handleUnlinkConfirm() {
    if (!selectedFolder || !invokeHost || !unlinkTarget || busy || managementWriteBusyRef.current !== null) return
    const projectId = selectedFolder.id
    const epoch = projectEpochRef.current
    const target = unlinkTarget
    const writeToken = beginManagementWrite()
    clearTaskReferenceArea(taskKnowledgeStateRef.current?.taskId === target.taskId)
    setBusy(true)
    try {
      await unlinkKnowledgeTask(invokeHost, target.taskId, projectId)
      if (!isCurrentProject(projectId, epoch)) return
      setUnlinkTarget(null)
      if (taskKnowledgeStateRef.current?.taskId === target.taskId) clearTaskReferenceArea(true)
      setNotice({ tone: 'ok', text: '已解绑任务（仅清除本机知识库映射，不修改原任务）。' })
      await loadProjectData(projectId, epoch)
    } catch (error) {
      if (isCurrentProject(projectId, epoch)) {
        setUnlinkTarget(null)
        setNotice({ tone: 'bad', text: `解绑任务失败：${knowledgeErrorMessage(error)}` })
      }
    } finally {
      endManagementWrite(writeToken)
      if (isCurrentProject(projectId, epoch)) setBusy(false)
    }
  }

  async function handleTaskKnowledge(link: KnowledgeTaskLink) {
    if (!selectedFolder || !invokeHost || busy || managementWriteBusyRef.current !== null) return
    if (!link.taskAvailable || link.taskRecycled || link.taskMissing) {
      setNotice({
        tone: 'bad',
        text: link.taskRecycled
          ? '任务已在回收站，不提供可引用知识。'
          : '任务不可用或不存在，不提供可引用知识。',
      })
      return
    }
    const projectId = selectedFolder.id
    if (link.projectId !== projectId) {
      setNotice({ tone: 'bad', text: '任务关联项目与当前稳定项目 ID 不一致，已拒绝查询。' })
      return
    }
    const taskId = link.taskId
    const scopeKey = taskReferenceScopeKey(projectId, taskId)
    if (taskSummaryInFlightRef.current?.scopeKey === scopeKey) return

    const epoch = projectEpochRef.current
    const areaEpoch = taskRefEpochRef.current + 1
    taskRefEpochRef.current = areaEpoch
    taskMoreSeqRef.current += 1
    taskDetailSeqRef.current += 1
    taskMoreInFlightRef.current = null
    taskDetailInFlightRef.current = null
    setTaskMoreBusy(false)
    setTaskDetailBusy(false)
    setTaskDetailState(null)
    const seq = ++taskSummarySeqRef.current
    taskSummaryInFlightRef.current = { scopeKey, seq }
    setTaskSummaryBusy(true)
    updateTaskKnowledgeState(null)

    const stillCurrent = () =>
      isCurrentProject(projectId, epoch) &&
      taskRefEpochRef.current === areaEpoch &&
      taskSummarySeqRef.current === seq &&
      taskSummaryInFlightRef.current?.seq === seq

    try {
      const result = await fetchTaskKnowledgePage(invokeHost, taskId, projectId, '')
      if (!stillCurrent()) return
      if (result.kind !== 'linked') {
        setTaskDetailState(null)
        updateTaskKnowledgeState({
          kind: 'error',
          scopeKey,
          projectId,
          taskId,
          taskName: link.taskName || taskId,
          message: taskReferenceRetryHint(result.message),
        })
        return
      }
      const { page } = result
      if (
        page.taskId !== taskId ||
        page.projectId !== projectId ||
        page.expectedProjectId !== projectId
      ) {
        throw new Error('任务可引用知识回执 taskId/projectId 与当前任务选择不一致')
      }
      if (
        page.paginated &&
        (page.total === null ||
          page.total > KNOWLEDGE_MAX_TOTAL ||
          !page.pageVersion)
      ) {
        throw new Error('任务可引用知识首页分页元数据或真实 total 不合法')
      }
      updateTaskKnowledgeState({
        kind: 'linked',
        scopeKey,
        projectId,
        taskId,
        taskName: page.taskName || link.taskName || taskId,
        items: page.items,
        paginated: page.paginated,
        total: page.paginated ? page.total : null,
        legacyTotal: page.legacyTotal,
        hasMore: page.paginated ? page.hasMore : false,
        pageVersion: page.paginated ? page.pageVersion : null,
      })
    } catch (error) {
      if (!stillCurrent()) return
      setTaskDetailState(null)
      updateTaskKnowledgeState({
        kind: 'error',
        scopeKey,
        projectId,
        taskId,
        taskName: link.taskName || taskId,
        message: taskReferenceRetryHint(knowledgeErrorMessage(error)),
      })
    } finally {
      if (
        isCurrentProject(projectId, epoch) &&
        taskRefEpochRef.current === areaEpoch &&
        taskSummarySeqRef.current === seq &&
        taskSummaryInFlightRef.current?.seq === seq
      ) {
        taskSummaryInFlightRef.current = null
        setTaskSummaryBusy(false)
      }
    }
  }

  async function handleLoadMoreTaskKnowledge() {
    const state = taskKnowledgeStateRef.current
    if (
      !invokeHost ||
      !state ||
      state.kind !== 'linked' ||
      state.projectId !== selectedProjectIdRef.current ||
      busy ||
      managementWriteBusyRef.current !== null ||
      taskSummaryInFlightRef.current !== null ||
      taskMoreInFlightRef.current !== null ||
      taskDetailInFlightRef.current !== null
    ) {
      return
    }
    if (!state.paginated || !state.hasMore || !state.pageVersion) return
    const itemsAtStart = state.items
    if (
      itemsAtStart.length >= KNOWLEDGE_MAX_TOTAL ||
      (state.total !== null && itemsAtStart.length >= state.total)
    ) {
      return
    }
    const projectId = state.projectId
    const taskId = state.taskId
    const taskName = state.taskName
    const scopeKey = state.scopeKey
    const pageVersion = state.pageVersion
    const totalAtStart = state.total
    const epoch = projectEpochRef.current
    const areaEpoch = taskRefEpochRef.current
    const seq = ++taskMoreSeqRef.current
    taskMoreInFlightRef.current = { scopeKey, seq }
    setTaskMoreBusy(true)

    const stillCurrent = () =>
      isCurrentProject(projectId, epoch) &&
      taskRefEpochRef.current === areaEpoch &&
      taskMoreSeqRef.current === seq &&
      taskMoreInFlightRef.current?.seq === seq &&
      managementWriteBusyRef.current === null &&
      taskKnowledgeStateRef.current?.scopeKey === scopeKey

    const failClosed = (message: string) => {
      setTaskDetailState(null)
      updateTaskKnowledgeState({
        kind: 'error',
        scopeKey,
        projectId,
        taskId,
        taskName,
        message: taskReferenceRetryHint(message),
      })
    }

    try {
      const result = await fetchTaskKnowledgePage(invokeHost, taskId, projectId, '', {
        offset: itemsAtStart.length,
        pageVersion,
        expectedTotal: totalAtStart ?? undefined,
      })
      if (!stillCurrent()) return
      if (result.kind !== 'linked' || !result.page.paginated) {
        failClosed(result.kind === 'linked' ? '任务知识后页缺少分页元数据' : result.message)
        return
      }
      const merged = mergeKnowledgeReferenceItems(itemsAtStart, result.page)
      if (!stillCurrent()) return
      updateTaskKnowledgeState({
        ...state,
        items: merged,
        total: result.page.total,
        hasMore: result.page.hasMore,
        pageVersion: result.page.pageVersion,
      })
    } catch (error) {
      if (!stillCurrent()) return
      failClosed(knowledgeErrorMessage(error))
    } finally {
      if (
        isCurrentProject(projectId, epoch) &&
        taskRefEpochRef.current === areaEpoch &&
        taskMoreSeqRef.current === seq &&
        taskMoreInFlightRef.current?.seq === seq
      ) {
        taskMoreInFlightRef.current = null
        setTaskMoreBusy(false)
      }
    }
  }

  async function handleViewTaskKnowledgeDetail(entry: KnowledgeEntrySummary) {
    if (!invokeHost || busy || managementWriteBusyRef.current !== null) return
    const state = taskKnowledgeStateRef.current
    if (!state || state.kind !== 'linked' || state.projectId !== selectedProjectIdRef.current) return
    if (taskSummaryInFlightRef.current !== null || taskMoreInFlightRef.current !== null) return

    const projectId = state.projectId
    const taskId = state.taskId
    const taskName = state.taskName
    const scopeKey = state.scopeKey
    const inCurrentPage = state.items.some(
      item =>
        item.entryId === entry.entryId &&
        item.revision === entry.revision &&
        item.projectId === projectId,
    )
    if (entry.projectId !== projectId || entry.status !== 'active' || !inCurrentPage) {
      setTaskDetailState(null)
      updateTaskKnowledgeState({
        kind: 'error',
        scopeKey,
        projectId,
        taskId,
        taskName,
        message: taskReferenceRetryHint('该条目不在当前任务引用快照的 active 列表中'),
      })
      return
    }

    const detailKey = JSON.stringify([taskId, projectId, entry.entryId, entry.revision])
    if (taskDetailInFlightRef.current?.key === detailKey) return

    const epoch = projectEpochRef.current
    const areaEpoch = taskRefEpochRef.current
    const seq = ++taskDetailSeqRef.current
    taskDetailInFlightRef.current = { key: detailKey, seq }
    setTaskDetailBusy(true)
    setTaskDetailState({
      status: 'loading',
      projectId,
      taskId,
      taskName,
      entryId: entry.entryId,
      revision: entry.revision,
    })

    const stillCurrent = () =>
      isCurrentProject(projectId, epoch) &&
      taskRefEpochRef.current === areaEpoch &&
      taskDetailSeqRef.current === seq &&
      taskDetailInFlightRef.current?.seq === seq &&
      managementWriteBusyRef.current === null &&
      taskKnowledgeStateRef.current?.kind === 'linked' &&
      taskKnowledgeStateRef.current.scopeKey === scopeKey

    try {
      const detail = await fetchTaskKnowledgeDetail(invokeHost, taskId, projectId, {
        entryId: entry.entryId,
        revision: entry.revision,
      })
      if (!stillCurrent()) return
      setTaskDetailState({
        status: 'ready',
        projectId,
        taskId,
        taskName,
        entryId: entry.entryId,
        revision: entry.revision,
        detail,
      })
    } catch (error) {
      if (!stillCurrent()) return
      setTaskDetailState(null)
      updateTaskKnowledgeState({
        kind: 'error',
        scopeKey,
        projectId,
        taskId,
        taskName,
        message: taskReferenceRetryHint(knowledgeErrorMessage(error)),
      })
    } finally {
      if (
        taskRefEpochRef.current === areaEpoch &&
        taskDetailSeqRef.current === seq &&
        taskDetailInFlightRef.current?.seq === seq
      ) {
        taskDetailInFlightRef.current = null
        setTaskDetailBusy(false)
      }
    }
  }

  const activeHistory =
    historyState && selectedFolder && historyState.projectId === selectedFolder.id
      ? historyState
      : null
  const activeCompare =
    activeHistory &&
    compareState &&
    compareState.projectId === activeHistory.projectId &&
    compareState.entryId === activeHistory.entryId &&
    compareState.historySeq === activeHistory.historySeq
      ? compareState
      : null
  const fallbackFrom =
    activeHistory?.currentRevision !== null && activeHistory?.currentRevision !== undefined
      ? activeHistory.currentRevision - 1
      : (activeHistory?.revisions[1]?.revision ?? activeHistory?.revisions[0]?.revision ?? 0)
  const fallbackTo =
    activeHistory?.currentRevision ??
    activeHistory?.revisions[0]?.revision ??
    0
  const selectedFromRevision = activeCompare?.fromRevision ?? fallbackFrom
  const selectedToRevision = activeCompare?.toRevision ?? fallbackTo
  const compareFrom =
    activeHistory?.revisions.find(row => row.revision === selectedFromRevision) ?? null
  const compareTo =
    activeHistory?.revisions.find(row => row.revision === selectedToRevision) ?? null
  const compareVisible = Boolean(activeCompare?.open && compareFrom && compareTo)
  const compareFields =
    compareVisible && compareFrom && compareTo
      ? buildKnowledgeFieldChanges(compareFrom, compareTo)
      : []
  const compareLines =
    compareVisible && compareFrom && compareTo
      ? buildKnowledgeLineDiff(compareFrom.body, compareTo.body)
      : []
  const compareBodyAdded = compareLines.filter(row => row.type === 'added').length
  const compareBodyRemoved = compareLines.filter(row => row.type === 'removed').length
  const reuseUnavailableReason =
    activeHistory && !activeHistory.canReuseDraft
      ? activeHistory.mode === 'legacy'
        ? '旧协议历史仅只读展示，不可复用为修订草稿。'
        : activeHistory.status === 'retracted'
          ? '条目已撤回，历史仅可只读浏览/对照，不可复用为草稿或复活。'
          : '普通修订已达 v50 容量上限，不可再基于旧版追加修订草稿。'
      : null

  function revisionStateBadges(revision: KnowledgeRevision) {
    return (
      <>
        <SettingsBadge tone={revision.isCurrent && activeHistory?.mode === 'strict' ? 'ok' : 'neutral'}>
          {activeHistory?.mode === 'legacy' && revision.isCurrent
            ? '回执标记当前（未核对）'
            : revision.isCurrent
              ? '当前版本'
              : '历史版本'}
        </SettingsBadge>
        {revision.kind === 'retract' && <SettingsBadge tone="warn">撤回</SettingsBadge>}
      </>
    )
  }

  const visibleEntries = entries.filter(entry => {
    if (statusFilter !== 'all' && entry.status !== statusFilter) return false
    if (categoryFilter && entry.category !== categoryFilter) return false
    return true
  })

  const visibleSearchResults = (searchResults ?? []).filter(entry => {
    if (entry.status !== 'active') return false
    if (statusFilter === 'retracted') return false
    if (categoryFilter && entry.category !== categoryFilter) return false
    return true
  })

  function renderEntryRow(entry: KnowledgeEntrySummary, context: 'list' | 'search') {
    const confirmingRetract = retractTarget?.entryId === entry.entryId
    return (
      <SettingsRow
        key={`${context}-${entry.entryId}`}
        title={
          <>
            <span>{entry.title}</span>
            <SettingsBadge tone={entry.status === 'active' ? 'ok' : 'warn'}>
              {statusLabel(entry.status)}
            </SettingsBadge>
            {entry.category && <SettingsBadge>{entry.category}</SettingsBadge>}
            <SettingsBadge>v{entry.revision}</SettingsBadge>
          </>
        }
        status={
          <>
            <span>{entry.projectId}</span>
            <span> · 来源：{entry.source}</span>
            <span> · 更新：{formatKnowledgeTime(entry.updatedAt)}</span>
            {entry.excerpt && <span> · {entry.excerpt}</span>}
          </>
        }
        control={
          <div className="t3s-item-actions os-pk-row-actions">
            <button
              type="button"
              className="quiet"
              onClick={() => void handleViewDetail(entry)}
            >
              查看引用依据/版本
            </button>
            <button type="button" className="quiet" onClick={() => void handleHistory(entry.entryId)}>
              历史
            </button>
            {entry.status === 'active' && (
              <button type="button" className="quiet" disabled={busy} onClick={() => void handleEdit(entry)}>
                编辑
              </button>
            )}
            {entry.status === 'active' &&
              (confirmingRetract ? (
                <span className="os-pk-confirm">
                  <span>确认撤回？仅追加本地审计历史，非彻底删除。</span>
                  <button
                    type="button"
                    className="stop"
                    disabled={busy}
                    onClick={() => void handleRetractConfirm()}
                  >
                    确认撤回
                  </button>
                  <button type="button" className="quiet" disabled={busy} onClick={() => setRetractTarget(null)}>
                    取消
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  className="stop"
                  disabled={busy}
                  onClick={() =>
                    setRetractTarget({ entryId: entry.entryId, revision: entry.revision })
                  }
                >
                  撤回
                </button>
              ))}
          </div>
        }
      />
    )
  }

  return (
    <div className="os-pk-panel" aria-label="本机项目知识库">
      {notice && (
        <SettingsBanner tone={notice.tone} role={notice.tone === 'bad' ? 'alert' : 'status'}>
          {notice.text}
        </SettingsBanner>
      )}

      <SettingsSection
        id="setting-ext-knowledge-scope"
        title="项目知识范围"
        headerAction={
          <button
            type="button"
            disabled={busy || loadingProject || !selectedFolder}
            onClick={reloadCurrentProject}
          >
            刷新
          </button>
        }
      >
        <div className="os-pk-toolbar">
          <label className="t3s-field">
            <span className="t3s-field-label">选择真实项目文件夹（稳定 projectId）</span>
            <select
              className="t3s-select"
              aria-label="选择项目"
              value={selectedProjectId}
              onChange={event => handleSelectProject(event.target.value)}
            >
              <option value="">请选择项目…</option>
              {folders.map(folder => (
                <option key={folder.id} value={folder.id}>
                  {folder.name}（{folder.id}）
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="os-pk-note">
          仅按稳定 projectId 本机逻辑隔离（非多人鉴权）；本机已保存内容未接入 AI/模型/运行时，不授予工具权限，外部发送 0。
        </div>

        {!invokeHost && (
          <SettingsBanner tone="warn">项目知识库需连接本机桌面宿主后使用。</SettingsBanner>
        )}

        {!selectedFolder &&
          (folders.length === 0 ? (
            <SettingsEmpty inline title="尚未登记真实项目文件夹" />
          ) : (
            <SettingsEmpty inline title="请先明确选择要查看或登记知识范围的真实项目" />
          ))}

        {selectedFolder && !activeScope && (
          <SettingsRow
            title={
              <>
                <span>项目：{selectedFolder.name}</span>
                <SettingsBadge tone="warn">未登记本机知识范围</SettingsBadge>
              </>
            }
            status={`稳定 ID：${selectedFolder.id} · 尚未启用本机项目知识范围`}
            control={
              <button
                type="button"
                className="primary"
                disabled={busy || !invokeHost}
                onClick={() => void handleEnsureScope()}
              >
                登记并启用本机知识范围
              </button>
            }
          />
        )}

        {selectedFolder && activeScope && (
          <SettingsRow
            title={
              <>
                <span>项目：{selectedFolder.name}</span>
                <SettingsBadge tone="ok">本机范围已登记</SettingsBadge>
                <SettingsBadge>未接入运行时</SettingsBadge>
              </>
            }
            status={`稳定 ID：${activeScope.projectId} · 范围 ID：${activeScope.id} · 本机逻辑隔离（非多人鉴权） · 本机已保存，未接入 AI/模型/运行时`}
          />
        )}
      </SettingsSection>

      {selectedFolder && activeScope && (
        <>
          <SettingsSection id="setting-ext-knowledge-entries" title="项目知识条目">
            <div className="os-pk-toolbar">
              <label className="t3s-field">
                <span className="t3s-field-label">搜索当前项目知识（支持中文两字）</span>
                <div className="os-pk-search-row">
                  <input
                    type="text"
                    className="t3s-input"
                    aria-label="搜索项目知识"
                    placeholder="例如：字段"
                    value={query}
                    onChange={event => handleQueryChange(event.target.value)}
                    onKeyDown={event => {
                      if (event.key !== 'Enter') return
                      const nativeEvent = event.nativeEvent as KeyboardEvent
                      const isComposing =
                        nativeEvent.isComposing ||
                        (event as unknown as { isComposing?: boolean }).isComposing === true ||
                        event.keyCode === 229 ||
                        nativeEvent.keyCode === 229 ||
                        event.which === 229
                      if (isComposing) return
                      event.preventDefault()
                      void handleSearch(event.currentTarget.value)
                    }}
                  />
                  <button type="button" className="primary" onClick={() => void handleSearch()}>
                    搜索
                  </button>
                  <button type="button" onClick={handleClearSearch}>
                    清空搜索
                  </button>
                </div>
              </label>
              <label className="t3s-field">
                <span className="t3s-field-label">分类筛选</span>
                <select
                  className="t3s-select"
                  aria-label="分类筛选"
                  value={categoryFilter}
                  onChange={event => setCategoryFilter(event.target.value)}
                >
                  <option value="">全部分类</option>
                  {KNOWLEDGE_CATEGORIES.map(category => (
                    <option key={category} value={category}>
                      {category}
                    </option>
                  ))}
                </select>
              </label>
              <label className="t3s-field">
                <span className="t3s-field-label">状态筛选</span>
                <select
                  className="t3s-select"
                  aria-label="状态筛选"
                  value={statusFilter}
                  onChange={event =>
                    setStatusFilter(event.target.value as 'all' | 'active' | 'retracted')
                  }
                >
                  <option value="all">全部状态</option>
                  <option value="active">生效中</option>
                  <option value="retracted">已撤回</option>
                </select>
              </label>
            </div>

            {loadingProject && <div className="os-pk-note">正在读取本机项目知识…</div>}

            {searchResults !== null ? (
              <div className="os-pk-list" aria-label="知识搜索结果">
                <div className="os-pk-note">
                  {searchTotal !== null
                    ? `搜索结果（匹配共 ${searchTotal} 条 · 已读取全部 ${searchResults.length} 条摘要 · 当前筛选显示 ${visibleSearchResults.length} 条）· 仅检索本机当前项目生效中版本（已读完所有匹配页），历史、旧版本与已撤回内容不参与`
                    : `搜索结果（${visibleSearchResults.length}）· 仅检索本机当前项目生效中版本（最多返回 20 条），历史、旧版本与已撤回内容不参与`}
                </div>
                {statusFilter === 'retracted' && (
                  <div className="os-pk-note">
                    当前状态筛选为「已撤回」：搜索仅检索生效中条目，不检索已撤回内容；如需查看已撤回条目，请清空搜索后在列表中筛选，或将状态切回「生效中」。
                  </div>
                )}
                {visibleSearchResults.length === 0 ? (
                  <SettingsEmpty
                    inline
                    title={
                      statusFilter === 'retracted'
                        ? '已撤回筛选下无搜索结果（搜索仅检索生效中）'
                        : searchResults.length > 0
                          ? '没有符合当前分类筛选的搜索结果（仅含生效中）'
                          : '没有匹配当前项目的中文关键词'
                    }
                  />
                ) : (
                  visibleSearchResults.map(entry => renderEntryRow(entry, 'search'))
                )}
              </div>
            ) : (
              <div className="os-pk-list" aria-label="项目知识列表">
                <div className="os-pk-note">
                  {entriesTotal !== null
                    ? `已读取全部 ${entries.length} 条摘要（真实总条数 ${entriesTotal}，本机上限 200 条）· 分类/状态筛选基于完整摘要集合，不读取正文或历史`
                    : `已显示本次返回 ${entries.length} 条摘要 · 宿主未提供分页元数据，真实总条数未知（未假称全量）`}
                </div>
                {visibleEntries.length === 0 ? (
                  <SettingsEmpty
                    inline
                    title={
                      entries.length === 0
                        ? '当前项目尚未保存知识条目'
                        : '没有符合筛选条件的知识条目'
                    }
                  />
                ) : (
                  visibleEntries.map(entry => renderEntryRow(entry, 'list'))
                )}
              </div>
            )}

            {detailState && detailState.projectId === selectedFolder.id && (
              <SettingsSubpanel
                ariaLabel="知识引用依据与版本"
                title="引用依据 / 版本（仅本机 UI）"
                headerAction={
                  <button type="button" className="quiet" onClick={() => setDetailState(null)}>
                    关闭
                  </button>
                }
              >
                <dl className="os-pk-detail-grid">
                  <div>
                    <dt>标题</dt>
                    <dd>{detailState.entry.title}</dd>
                  </div>
                  <div>
                    <dt>项目 ID</dt>
                    <dd>{detailState.entry.projectId}</dd>
                  </div>
                  <div>
                    <dt>知识 ID</dt>
                    <dd>
                      <code>{detailState.entry.entryId}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>版本</dt>
                    <dd>
                      v{detailState.entry.revision}
                      {detailState.entry.isCurrent ? '（当前版本）' : '（历史版本）'}
                    </dd>
                  </div>
                  <div>
                    <dt>类别</dt>
                    <dd>{categoryLabel(detailState.entry.category)}</dd>
                  </div>
                  <div>
                    <dt>状态</dt>
                    <dd>{statusLabel(detailState.entry.status)}</dd>
                  </div>
                  <div>
                    <dt>来源</dt>
                    <dd>{detailState.entry.source}</dd>
                  </div>
                  <div>
                    <dt>时间</dt>
                    <dd>{formatKnowledgeTime(detailState.entry.createdAt)}</dd>
                  </div>
                  <div className="os-pk-wide">
                    <dt>正文 / 引用依据</dt>
                    <dd>
                      <p className="os-pk-body-text">{detailState.entry.body}</p>
                    </dd>
                  </div>
                </dl>
                <div className="os-pk-note">
                  仅本机 UI 查看引用依据与版本；不写入 prompt/模型，不授予运行时权限。
                </div>
              </SettingsSubpanel>
            )}

            {activeHistory && (
              <SettingsSubpanel
                ariaLabel="知识本地历史"
                title={`本地历史 · ${activeHistory.entryId}（不参与召回，非彻底删除）`}
                headerAction={
                  <button type="button" className="quiet" onClick={closeHistory}>
                    关闭
                  </button>
                }
              >
                <div className="os-pk-history-meta">
                  <div className="os-pk-revision-head">
                    <SettingsBadge tone={activeHistory.mode === 'strict' ? 'ok' : 'warn'}>
                      {activeHistory.mode === 'strict' ? '已核对完整历史' : '旧协议只读'}
                    </SettingsBadge>
                    {activeHistory.status !== null && (
                      <SettingsBadge tone={activeHistory.status === 'active' ? 'ok' : 'warn'}>
                        {statusLabel(activeHistory.status)}
                      </SettingsBadge>
                    )}
                    {activeHistory.currentRevision !== null && (
                      <SettingsBadge>当前 v{activeHistory.currentRevision}</SettingsBadge>
                    )}
                  </div>
                  <div className="os-pk-note">{activeHistory.scopeNote}</div>
                  {reuseUnavailableReason && (
                    <div className="os-pk-note">{reuseUnavailableReason}</div>
                  )}
                </div>

                {activeHistory.revisions.length === 0 ? (
                  <SettingsEmpty inline title="暂无本地历史记录" />
                ) : (
                  <>
                    {reuseCheckingRev !== null && (
                      <div className="os-pk-note" role="status">
                        正在重新读取 knowledge_entry_detail 复核当前版本（候选旧版
                        v{reuseCheckingRev}）…期间仍可编辑表单，复核不会覆盖新输入。
                      </div>
                    )}
                    {pendingReuse &&
                      pendingReuse.projectId === activeHistory.projectId &&
                      pendingReuse.entryId === activeHistory.entryId &&
                      pendingReuse.historySeq === activeHistory.historySeq && (
                        <div
                          className="os-pk-confirm os-pk-reuse-confirm"
                          role="group"
                          aria-label="确认替换未保存草稿"
                        >
                          <span>
                            当前表单含未保存内容，是否用 v{pendingReuse.revision}
                            的旧版内容替换？取消保持原草稿完全不变；确认后仍会先复核当前真实版本。
                          </span>
                          <button
                            type="button"
                            className="primary"
                            disabled={reuseCheckingRev !== null || busy}
                            onClick={() => void runReuseVerification(pendingReuse)}
                          >
                            确认替换草稿
                          </button>
                          <button
                            type="button"
                            className="quiet"
                            onClick={() => setPendingReuse(null)}
                          >
                            取消替换
                          </button>
                        </div>
                      )}

                    {activeHistory.revisions.length >= 2 ? (
                      <div className="os-pk-compare-controls">
                        <label className="t3s-field">
                          <span className="t3s-field-label">对照起点版本（旧值 vX）</span>
                          <select
                            className="t3s-select"
                            aria-label="对照起点版本"
                            value={selectedFromRevision}
                            onChange={event => {
                              const next = Number(event.target.value)
                              setCompareState(prev => ({
                                projectId: activeHistory.projectId,
                                entryId: activeHistory.entryId,
                                historySeq: activeHistory.historySeq,
                                fromRevision: next,
                                toRevision: prev?.toRevision ?? selectedToRevision,
                                open: prev?.open ?? false,
                              }))
                            }}
                          >
                            {activeHistory.revisions.map(row => (
                              <option key={row.revision} value={row.revision}>
                                v{row.revision} · {kindLabel(row.kind)}
                                {row.isCurrent ? '（当前）' : ''}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="t3s-field">
                          <span className="t3s-field-label">对照终点版本（新值 vY）</span>
                          <select
                            className="t3s-select"
                            aria-label="对照终点版本"
                            value={selectedToRevision}
                            onChange={event => {
                              const next = Number(event.target.value)
                              setCompareState(prev => ({
                                projectId: activeHistory.projectId,
                                entryId: activeHistory.entryId,
                                historySeq: activeHistory.historySeq,
                                fromRevision: prev?.fromRevision ?? selectedFromRevision,
                                toRevision: next,
                                open: prev?.open ?? false,
                              }))
                            }}
                          >
                            {activeHistory.revisions.map(row => (
                              <option key={row.revision} value={row.revision}>
                                v{row.revision} · {kindLabel(row.kind)}
                                {row.isCurrent ? '（当前）' : ''}
                              </option>
                            ))}
                          </select>
                        </label>
                        <button
                          type="button"
                          className="primary"
                          onClick={() =>
                            setCompareState({
                              projectId: activeHistory.projectId,
                              entryId: activeHistory.entryId,
                              historySeq: activeHistory.historySeq,
                              fromRevision: selectedFromRevision,
                              toRevision: selectedToRevision,
                              open: true,
                            })
                          }
                        >
                          对照选中版本
                        </button>
                      </div>
                    ) : (
                      <div className="os-pk-note">仅一个修订版本，无版本对照（仍可直接只读浏览）。</div>
                    )}

                    {compareVisible && compareFrom && compareTo && (
                      <div
                        className="os-pk-compare-result"
                        aria-label="版本对照结果"
                        data-from-revision={compareFrom.revision}
                        data-to-revision={compareTo.revision}
                      >
                        <SettingsRow
                          title={
                            <>
                              <span>v{compareFrom.revision}→v{compareTo.revision}</span>
                              {revisionStateBadges(compareFrom)}
                              <SettingsBadge>{kindLabel(compareFrom.kind)}</SettingsBadge>
                              <span className="os-pk-note">→</span>
                              {revisionStateBadges(compareTo)}
                              <SettingsBadge>{kindLabel(compareTo.kind)}</SettingsBadge>
                            </>
                          }
                          status={`同一条目 ${activeHistory.entryId} 已加载版本本地对照（只读，不读取正文/历史，不写入、不发送）`}
                        />
                        <div className="os-pk-compare-fields">
                          {compareFields.map(field => (
                            <div className="os-pk-compare-field" key={field.key}>
                              <div className="os-pk-revision-head">
                                <strong>{field.label}</strong>
                                <SettingsBadge tone={field.unchanged ? 'neutral' : 'warn'}>
                                  {field.unchanged ? '未变' : '已变更'}
                                </SettingsBadge>
                              </div>
                              <div className="os-pk-compare-values">
                                <div className="os-pk-compare-side">
                                  <span className="os-pk-note">v{compareFrom.revision} 旧值</span>
                                  <div className="os-pk-compare-value">
                                    {field.oldValue === '' ? '（空字符串）' : field.oldValue}
                                  </div>
                                </div>
                                <div className="os-pk-compare-side">
                                  <span className="os-pk-note">v{compareTo.revision} 新值</span>
                                  <div className="os-pk-compare-value">
                                    {field.newValue === '' ? '（空字符串）' : field.newValue}
                                  </div>
                                </div>
                              </div>
                            </div>
                          ))}
                        </div>
                        <div className="os-pk-compare-body">
                          <div className="os-pk-revision-head">
                            <strong>正文按行差异（v{compareFrom.revision}→v{compareTo.revision}）</strong>
                            {compareFrom.body === compareTo.body ? (
                              <SettingsBadge>正文未变</SettingsBadge>
                            ) : (
                              <SettingsBadge tone="warn">
                                正文已变更：新增 {compareBodyAdded} 行 · 删除 {compareBodyRemoved} 行
                              </SettingsBadge>
                            )}
                          </div>
                          {compareLines.length === 0 ? (
                            <div className="os-pk-note">正文均为空字符串（未变）</div>
                          ) : (
                            <div className="os-pk-diff-list">
                              {compareLines.map((row, index) => (
                                <div
                                  className={`os-pk-diff-line os-pk-diff-${row.type}`}
                                  data-diff={row.type}
                                  key={`${index}-${row.type}`}
                                >
                                  <span className="os-pk-diff-tag">
                                    {row.type === 'added'
                                      ? '+ 新增'
                                      : row.type === 'removed'
                                        ? '- 删除'
                                        : '· 未变'}
                                  </span>
                                  <span className="os-pk-diff-text">{row.text}</span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    )}

                    <div className="os-pk-list">
                      {activeHistory.revisions.map(revision => {
                        const canReuse = canReuseKnowledgeRevision(activeHistory, revision)
                        return (
                          <div className="os-pk-revision" key={revision.revision}>
                            <div className="os-pk-revision-head">
                              <strong>v{revision.revision}</strong>
                              {activeHistory.mode === 'strict' ? (
                                <SettingsBadge tone={revision.isCurrent ? 'ok' : 'neutral'}>
                                  {revision.isCurrent ? '当前版本' : '历史版本'}
                                </SettingsBadge>
                              ) : (
                                <SettingsBadge>{revision.isCurrent ? '回执标记当前' : '历史版本'}</SettingsBadge>
                              )}
                              <SettingsBadge>{kindLabel(revision.kind)}</SettingsBadge>
                              <span className="os-pk-note">
                                {formatKnowledgeTime(revision.createdAt)}
                              </span>
                            </div>
                            <div>
                              <strong>{revision.title}</strong> · {categoryLabel(revision.category)} ·
                              来源：{revision.source}
                            </div>
                            <p className="os-pk-body-text">{revision.body}</p>
                            {canReuse && (
                              <div className="os-pk-revision-actions">
                                <button
                                  type="button"
                                  className="quiet"
                                  disabled={reuseCheckingRev !== null || busy}
                                  aria-label={`用 v${revision.revision} 旧版本作为新修订草稿`}
                                  onClick={() => handleRequestReuse(revision)}
                                >
                                  用旧版本作为新修订草稿
                                </button>
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </>
                )}
              </SettingsSubpanel>
            )}

            <SettingsSubpanel
              ariaLabel="新增或修订知识条目"
              title={
                editingEntryId
                  ? `编辑知识条目（基于修订 v${formExpectedRevision}）`
                  : '新增知识条目'
              }
            >
              {draftOrigin &&
                selectedFolder &&
                draftOrigin.projectId === selectedFolder.id &&
                editingEntryId === draftOrigin.entryId && (
                  <SettingsBanner tone="info" role="status">
                    <span className="os-pk-origin-text">
                      来自 v{draftOrigin.fromRevision}，基于当前 v{draftOrigin.baseRevision}，另点保存将追加新修订，不是恢复旧版
                    </span>
                  </SettingsBanner>
                )}
              <div className="t3s-form-grid">
                <label className="t3s-field">
                  <span className="t3s-field-label">标题</span>
                  <input
                    type="text"
                    className="t3s-input"
                    aria-label="知识标题"
                    placeholder="例如：公开表格字段命名规则"
                    value={formTitle}
                    onChange={event => {
                      formRevisionRef.current += 1
                      setFormTitle(event.target.value)
                    }}
                  />
                </label>
                <label className="t3s-field">
                  <span className="t3s-field-label">类别（可选）</span>
                  <select
                    className="t3s-select"
                    aria-label="知识类别"
                    value={formCategory}
                    onChange={event => {
                      formRevisionRef.current += 1
                      setFormCategory(event.target.value)
                    }}
                  >
                    <option value="">未分类</option>
                    {KNOWLEDGE_CATEGORIES.map(category => (
                      <option key={category} value={category}>
                        {category}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="t3s-field t3s-field-full">
                  <span className="t3s-field-label">
                    人工来源简述（必填，普通文本，不自动访问链接/文件）
                  </span>
                  <input
                    type="text"
                    className="t3s-input"
                    aria-label="人工来源简述"
                    placeholder="例如：人工复盘记录"
                    value={formSource}
                    onChange={event => {
                      formRevisionRef.current += 1
                      setFormSource(event.target.value)
                    }}
                  />
                </label>
                <label className="t3s-field t3s-field-full">
                  <span className="t3s-field-label">正文</span>
                  <textarea
                    className="t3s-textarea"
                    aria-label="知识正文"
                    rows={5}
                    placeholder="普通文本知识内容"
                    value={formBody}
                    onChange={event => {
                      formRevisionRef.current += 1
                      setFormBody(event.target.value)
                    }}
                  />
                </label>
              </div>
              <div className="t3s-form-actions">
                <button
                  type="button"
                  className="primary"
                  disabled={busy || searchBusy}
                  onClick={() => void handleSaveEntry()}
                >
                  {editingEntryId ? '保存修订' : '保存知识'}
                </button>
                {editingEntryId && (
                  <button type="button" disabled={busy} onClick={resetForm}>
                    取消编辑
                  </button>
                )}
              </div>
              {editingEntryId && (
                <div className="os-pk-note">
                  保存时提交 expectedRevision={formExpectedRevision}；如本机版本已变化将拒绝覆盖。
                </div>
              )}
            </SettingsSubpanel>
          </SettingsSection>

          <SettingsSection id="setting-ext-knowledge-task-link" title="普通任务关联（只读查询）">
            <div className="os-pk-note">
              仅只读查询普通任务 id/name 并排除回收站；不读取 URL/字段/历史，不创建或修改原任务。关联只保存在本机知识库。
            </div>
            <div className="os-pk-search-row">
              <label className="t3s-field">
                <span className="t3s-field-label">搜索普通任务</span>
                <input
                  type="text"
                  className="t3s-input"
                  aria-label="搜索普通任务"
                  placeholder="输入任务名称或 ID"
                  value={taskQuery}
                  onChange={event => setTaskQuery(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      void handleListTasks()
                    }
                  }}
                />
              </label>
              <button type="button" disabled={busy} onClick={() => void handleListTasks()}>
                查询任务
              </button>
            </div>

            {tasksLoaded && (
              <div className="os-pk-list" aria-label="普通任务候选">
                {tasks.length === 0 ? (
                  <SettingsEmpty inline title="没有找到未回收的普通任务" />
                ) : (
                  tasks.map(task => {
                    const linkedHere = links.some(
                      link => link.taskId === task.id && link.projectId === selectedFolder.id,
                    )
                    const confirmingLink = linkTarget?.taskId === task.id
                    return (
                      <div className="os-pk-candidate" key={task.id}>
                        <span>
                          <strong>{task.name}</strong> <code>{task.id}</code>
                        </span>
                        {linkedHere ? (
                          <SettingsBadge tone="ok">已关联本项目</SettingsBadge>
                        ) : confirmingLink ? (
                          <span className="os-pk-confirm">
                            <span>确认关联到当前项目？不修改原任务。</span>
                            <button
                              type="button"
                              className="primary"
                              disabled={busy}
                              onClick={() => void handleLinkConfirm()}
                            >
                              确认关联
                            </button>
                            <button
                              type="button"
                              className="quiet"
                              disabled={busy}
                              onClick={() => setLinkTarget(null)}
                            >
                              取消
                            </button>
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="quiet"
                            disabled={busy}
                            onClick={() => setLinkTarget({ taskId: task.id, taskName: task.name })}
                          >
                            关联到当前项目
                          </button>
                        )}
                      </div>
                    )
                  })
                )}
              </div>
            )}

            <SettingsSubpanel
              ariaLabel="当前项目已关联任务"
              title={`当前项目已关联任务（${links.length}）`}
            >
              {links.length === 0 ? (
                <SettingsEmpty inline title="当前项目尚未关联普通任务" />
              ) : (
                <div className="os-pk-list">
                  {links.map(link => {
                    const confirmingUnlink = unlinkTarget?.taskId === link.taskId
                    return (
                      <SettingsRow
                        key={link.taskId}
                        title={
                          <>
                            <span>{link.taskName || '任务不存在或不可用'}</span>
                            <code>{link.taskId}</code>
                            {link.taskRecycled ? (
                              <SettingsBadge tone="warn">任务已回收</SettingsBadge>
                            ) : link.taskAvailable ? (
                              <SettingsBadge tone="ok">任务可用</SettingsBadge>
                            ) : (
                              <SettingsBadge tone="bad">任务不可用</SettingsBadge>
                            )}
                          </>
                        }
                        status={`项目：${link.projectId} · 关联时间：${formatKnowledgeTime(link.linkedAt)} · 仅本机映射，不修改原任务`}
                        control={
                          <div className="t3s-item-actions os-pk-row-actions">
                            <button
                              type="button"
                              className="quiet"
                              disabled={!link.taskAvailable || busy}
                              onClick={() => void handleTaskKnowledge(link)}
                            >
                              查看任务可引用知识
                            </button>
                            {confirmingUnlink ? (
                              <span className="os-pk-confirm">
                                <span>确认解绑？仅清除本机知识库映射。</span>
                                <button
                                  type="button"
                                  className="stop"
                                  disabled={busy}
                                  onClick={() => void handleUnlinkConfirm()}
                                >
                                  确认解绑
                                </button>
                                <button
                                  type="button"
                                  className="quiet"
                                  disabled={busy}
                                  onClick={() => setUnlinkTarget(null)}
                                >
                                  取消
                                </button>
                              </span>
                            ) : (
                              <button
                                type="button"
                                className="stop"
                                disabled={busy}
                                onClick={() => setUnlinkTarget({ taskId: link.taskId })}
                              >
                                解绑
                              </button>
                            )}
                          </div>
                        }
                      />
                    )
                  })}
                </div>
              )}
            </SettingsSubpanel>

            {taskKnowledgeState && taskKnowledgeState.projectId === selectedFolder.id && (
              <SettingsSubpanel
                ariaLabel="任务可引用知识"
                title={
                  taskKnowledgeState.kind === 'linked' &&
                  taskKnowledgeState.paginated &&
                  taskKnowledgeState.total !== null
                    ? `任务可引用知识 · ${taskKnowledgeState.taskName}（${taskKnowledgeState.total}）`
                    : `任务可引用知识 · ${taskKnowledgeState.taskName}`
                }
                headerAction={
                  <button
                    type="button"
                    className="quiet"
                    onClick={() => clearTaskReferenceArea(true)}
                  >
                    关闭
                  </button>
                }
              >
                <div className="os-pk-note">
                  已按真实 taskId→projectId 关联解析；仅本机 UI 查看，不写入任务、不注入模型或运行时。同项目多个任务可引用同一知识范围。
                </div>
                {taskKnowledgeState.kind === 'error' ? (
                  <SettingsBanner tone="bad" role="alert">
                    {taskKnowledgeState.message}
                  </SettingsBanner>
                ) : (
                  <>
                    <div className="os-pk-revision-head" aria-label="任务引用分页状态">
                      {taskKnowledgeState.paginated && taskKnowledgeState.total !== null ? (
                        <span>{`已显示${taskKnowledgeState.items.length}/共${taskKnowledgeState.total}条`}</span>
                      ) : (
                        <span>
                          {`已显示${taskKnowledgeState.items.length}条（旧宿主未提供分页元数据，结果可能不全${
                            taskKnowledgeState.legacyTotal !== null
                              ? `，宿主报告共 ${taskKnowledgeState.legacyTotal} 条`
                              : ''
                          }）`}
                        </span>
                      )}
                      {taskKnowledgeState.paginated && taskKnowledgeState.hasMore ? (
                        <button
                          type="button"
                          className="quiet"
                          disabled={
                            taskMoreBusy ||
                            taskSummaryBusy ||
                            taskDetailBusy ||
                            busy
                          }
                          onClick={() => void handleLoadMoreTaskKnowledge()}
                        >
                          加载更多
                        </button>
                      ) : taskKnowledgeState.paginated && taskKnowledgeState.items.length > 0 ? (
                        <span className="os-pk-note">已全部显示</span>
                      ) : null}
                      {taskMoreBusy && (
                        <span className="os-pk-note" role="status">
                          正在加载下一页…
                        </span>
                      )}
                    </div>
                    {taskKnowledgeState.items.length === 0 ? (
                      <SettingsEmpty inline title="当前项目暂无生效知识可引用" />
                    ) : (
                      <div className="os-pk-list">
                        {taskKnowledgeState.items.map(entry => (
                          <div className="os-pk-candidate" key={`task-${entry.entryId}`}>
                            <span>
                              <strong>{entry.title}</strong>{' '}
                              <SettingsBadge tone="ok">{statusLabel(entry.status)}</SettingsBadge>{' '}
                              {entry.category && <SettingsBadge>{entry.category}</SettingsBadge>}{' '}
                              <SettingsBadge>v{entry.revision}</SettingsBadge>
                              <span className="os-pk-note">
                                {' '}
                                · {entry.projectId} · 来源：{entry.source}
                              </span>
                            </span>
                            <button
                              type="button"
                              className="quiet"
                              disabled={busy || taskMoreBusy || taskSummaryBusy}
                              onClick={() => void handleViewTaskKnowledgeDetail(entry)}
                            >
                              查看引用依据/版本
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                    {taskDetailState &&
                      taskDetailState.taskId === taskKnowledgeState.taskId &&
                      taskDetailState.projectId === taskKnowledgeState.projectId &&
                      taskDetailState.status === 'loading' && (
                        <p className="os-pk-note" role="status">
                          {`正在通过任务绑定只读详情复核 ${taskDetailState.entryId} v${taskDetailState.revision}…`}
                        </p>
                      )}
                    {taskDetailState &&
                      taskDetailState.taskId === taskKnowledgeState.taskId &&
                      taskDetailState.projectId === taskKnowledgeState.projectId &&
                      taskDetailState.status === 'ready' &&
                      taskDetailState.detail && (
                        <section
                          className="os-pk-revision os-pk-task-detail"
                          aria-label="任务绑定引用依据"
                        >
                          <div className="os-pk-revision-head">
                            <strong>任务引用依据 / 版本（任务绑定复核）</strong>
                          </div>
                          <dl className="os-pk-detail-grid">
                            <div>
                              <dt>任务</dt>
                              <dd>{`${taskDetailState.taskName}（taskId：${taskDetailState.taskId}）`}</dd>
                            </div>
                            <div>
                              <dt>项目 ID</dt>
                              <dd>{taskDetailState.projectId}</dd>
                            </div>
                            <div>
                              <dt>知识条目</dt>
                              <dd>
                                {taskDetailState.detail.title}
                                {' · '}
                                <code>{taskDetailState.entryId}</code>
                              </dd>
                            </div>
                            <div>
                              <dt>版本</dt>
                              <dd>
                                {`v${taskDetailState.detail.revision}（当前生效版本，currentRevision v${taskDetailState.detail.currentRevision}）`}
                              </dd>
                            </div>
                            <div>
                              <dt>来源</dt>
                              <dd>{taskDetailState.detail.source}</dd>
                            </div>
                            <div>
                              <dt>类别 / 状态</dt>
                              <dd>
                                {`${categoryLabel(taskDetailState.detail.category)} · ${statusLabel(taskDetailState.detail.status)}`}
                              </dd>
                            </div>
                            <div>
                              <dt>时间</dt>
                              <dd>
                                {formatKnowledgeTime(
                                  taskDetailState.detail.revisionCreatedAt ??
                                    taskDetailState.detail.updatedAt,
                                )}
                              </dd>
                            </div>
                            <div className="os-pk-wide">
                              <dt>当前正文</dt>
                              <dd>
                                <p className="os-pk-body-text">{taskDetailState.detail.body}</p>
                              </dd>
                            </div>
                          </dl>
                          <p className="os-pk-note">
                            经 knowledge_task_knowledge_detail 复核真实任务仍关联本项目、未回收、条目 active
                            且版本精确匹配；仅在当前任务引用面板展示，不写 prompt/模型、不授予运行权限。
                          </p>
                        </section>
                      )}
                  </>
                )}
              </SettingsSubpanel>
            )}
          </SettingsSection>
        </>
      )}
    </div>
  )
}