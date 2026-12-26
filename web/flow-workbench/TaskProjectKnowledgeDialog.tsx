import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import {
  getProjectFoldersState,
  subscribeProjectFolders,
  type ProjectFolder,
} from './project-folders'
import {
  KNOWLEDGE_MAX_TOTAL,
  categoryLabel,
  formatKnowledgeTime,
  knowledgeErrorMessage,
  linkKnowledgeTask,
  mergeKnowledgeReferenceItems,
  unlinkKnowledgeTask,
  type KnowledgeEntryDetail,
  type KnowledgeEntrySummary,
  type KnowledgeInvokeHost,
  type KnowledgeTaskKnowledge,
} from './project-knowledge-front'
import {
  fetchTaskKnowledgeDetail,
  fetchTaskKnowledgePage,
} from './task-project-knowledge-front'
import './task-project-knowledge.css'

export type TaskProjectKnowledgeDialogProps = {
  taskId: string
  taskName?: string
  invokeHost?: KnowledgeInvokeHost
  onClose: () => void
}

type FolderScope = {
  id: string
  name: string
  updatedAt: number
}

type LinkedLoadState = {
  kind: 'linked'
  scopeKey: string
  query: string
  knowledge: KnowledgeTaskKnowledge & { items: KnowledgeEntrySummary[] }
  paginated: boolean
  hasMore: boolean
  pageVersion: string | null
  legacyTotal: number | null
}

type LoadState =
  | { kind: 'idle' }
  | { kind: 'loading'; scopeKey: string; query: string }
  | LinkedLoadState
  | { kind: 'unlinked'; scopeKey: string; query: string; message: string }
  | { kind: 'other-project'; scopeKey: string; query: string; message: string }
  | { kind: 'scope-unregistered'; scopeKey: string; query: string; message: string }
  | { kind: 'task-unavailable'; scopeKey: string; query: string; message: string }
  | { kind: 'error'; scopeKey: string; query: string; message: string }

type DetailState = {
  kind: 'loading' | 'ready'
  scopeKey: string
  entryId: string
  revision: number
  index: number
  detail?: KnowledgeEntryDetail
}

function folderScope(folder: ProjectFolder): FolderScope {
  return { id: folder.id, name: folder.name, updatedAt: folder.updatedAt }
}

function scopeKeyFor(taskId: string, folder: ProjectFolder): string {
  return JSON.stringify(['task-project-knowledge', taskId, folder.id, folder.name, folder.updatedAt])
}

function isImeEnter(event: ReactKeyboardEvent<HTMLInputElement>): boolean {
  if (event.key !== 'Enter') return false
  const nativeEvent = event.nativeEvent as KeyboardEvent
  return (
    nativeEvent.isComposing ||
    (event as unknown as { isComposing?: boolean }).isComposing === true ||
    event.keyCode === 229 ||
    nativeEvent.keyCode === 229 ||
    event.which === 229
  )
}

function pageErrorMessage(error: unknown): string {
  const message = knowledgeErrorMessage(error)
  return message.includes('重新') ? message : `${message}（请重新查询）`
}

export function TaskProjectKnowledgeDialog({
  taskId,
  taskName,
  invokeHost,
  onClose,
}: TaskProjectKnowledgeDialogProps) {
  const [closed, setClosed] = useState(false)
  const [folders, setFolders] = useState<ProjectFolder[]>(() => getProjectFoldersState().folders)
  const [selectedProjectId, setSelectedProjectId] = useState('')
  const [query, setQuery] = useState('')
  const [loadState, setLoadState] = useState<LoadState>({ kind: 'idle' })
  const [detailState, setDetailState] = useState<DetailState | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [actionBusy, setActionBusy] = useState(false)
  const [confirmAction, setConfirmAction] = useState<'link' | 'unlink' | null>(null)
  const [actionError, setActionError] = useState('')
  const [infoNotice, setInfoNotice] = useState('')

  const taskIdRef = useRef(taskId)
  taskIdRef.current = taskId.trim()
  const queryRef = useRef(query)
  queryRef.current = query
  const selectedProjectRef = useRef('')
  const selectedFolderRef = useRef<ProjectFolder | null>(null)
  const epochRef = useRef(0)
  const requestSeqRef = useRef(0)
  const detailSeqRef = useRef(0)
  const moreSeqRef = useRef(0)
  const actionSeqRef = useRef(0)
  const loadingMoreRef = useRef(false)
  const actionBusyRef = useRef(false)
  const inFlightSearchRef = useRef<{ key: string; seq: number } | null>(null)
  const restorePagerFocusRef = useRef(false)
  const panelRef = useRef<HTMLElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const resultsRef = useRef<HTMLDivElement | null>(null)
  const loadMoreButtonRef = useRef<HTMLButtonElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)

  const normalizedTaskId = taskId.trim()
  const hasTaskId = normalizedTaskId.length > 0
  const displayTaskName = taskName?.trim() || normalizedTaskId || '未提供任务'
  const selectedFolder = folders.find(folder => folder.id === selectedProjectId) ?? null
  const currentScopeKey =
    hasTaskId && selectedFolder ? scopeKeyFor(normalizedTaskId, selectedFolder) : ''

  function setDraftQuery(next: string): void {
    queryRef.current = next
    setQuery(next)
  }

  function bumpGenerations(): void {
    epochRef.current += 1
    requestSeqRef.current += 1
    detailSeqRef.current += 1
    moreSeqRef.current += 1
    actionSeqRef.current += 1
    inFlightSearchRef.current = null
    loadingMoreRef.current = false
    actionBusyRef.current = false
    restorePagerFocusRef.current = false
  }

  function clearQueryState(): void {
    bumpGenerations()
    setLoadState({ kind: 'idle' })
    setDetailState(null)
    setLoadingMore(false)
    setActionBusy(false)
    setConfirmAction(null)
    setActionError('')
    setInfoNotice('')
  }

  function clearAllState(): void {
    clearQueryState()
    setDraftQuery('')
  }

  function isCurrentScope(epoch: number, taskIdAt: string, folderAt: FolderScope): boolean {
    const folder = selectedFolderRef.current
    return (
      epochRef.current === epoch &&
      taskIdRef.current === taskIdAt &&
      selectedProjectRef.current === folderAt.id &&
      folder !== null &&
      folder.id === folderAt.id &&
      folder.name === folderAt.name &&
      folder.updatedAt === folderAt.updatedAt
    )
  }

  useEffect(() => {
    clearAllState()
    selectedProjectRef.current = ''
    selectedFolderRef.current = null
    setSelectedProjectId('')
    setFolders(getProjectFoldersState().folders)
  }, [taskId])

  useEffect(() => {
    const unsubscribe = subscribeProjectFolders(state => {
      setFolders(state.folders)
      const selectedId = selectedProjectRef.current
      if (!selectedId) return
      const nextFolder = state.folders.find(folder => folder.id === selectedId) ?? null
      const previousFolder = selectedFolderRef.current
      if (!nextFolder) {
        clearQueryState()
        selectedProjectRef.current = ''
        selectedFolderRef.current = null
        setSelectedProjectId('')
        setDraftQuery('')
        setInfoNotice('所选项目已在本机删除，已清空任务关联与知识结果。')
        return
      }
      if (
        !previousFolder ||
        previousFolder.id !== nextFolder.id ||
        previousFolder.name !== nextFolder.name ||
        previousFolder.updatedAt !== nextFolder.updatedAt
      ) {
        clearQueryState()
        selectedFolderRef.current = nextFolder
        setDraftQuery('')
        setInfoNotice('所选项目信息已变更，请重新查询任务关联与知识。')
      }
    })
    return unsubscribe
  }, [])

  useEffect(() => {
    previousFocusRef.current =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
    panelRef.current?.focus()
    return () => {
      bumpGenerations()
      previousFocusRef.current?.focus?.()
    }
  }, [])

  const visibleLoadState: LoadState | null =
    selectedFolder && hasTaskId
      ? loadState.kind === 'idle'
        ? loadState
        : loadState.scopeKey === currentScopeKey
          ? loadState
          : null
      : null
  const draftDirty =
    visibleLoadState?.kind === 'linked' && query.trim() !== visibleLoadState.query
  const visibleDetailState: DetailState | null =
    visibleLoadState &&
    visibleLoadState.kind === 'linked' &&
    !draftDirty &&
    !loadingMore &&
    detailState &&
    detailState.scopeKey === currentScopeKey &&
    visibleLoadState.knowledge.items.some(
      item => item.entryId === detailState.entryId && item.revision === detailState.revision,
    )
      ? detailState
      : null

  useEffect(() => {
    if (!restorePagerFocusRef.current) return
    const button = loadMoreButtonRef.current
    if (button && button.isConnected && !button.disabled) {
      restorePagerFocusRef.current = false
      button.focus()
      return
    }
    if (!button) {
      restorePagerFocusRef.current = false
      if (resultsRef.current) resultsRef.current.focus()
      else searchInputRef.current?.focus()
    }
  }, [loadState, loadingMore])

  function handleClose(): void {
    bumpGenerations()
    setDetailState(null)
    setLoadState({ kind: 'idle' })
    setLoadingMore(false)
    setActionBusy(false)
    setConfirmAction(null)
    setActionError('')
    setDraftQuery('')
    setClosed(true)
    previousFocusRef.current?.focus?.()
    onClose()
  }

  function handleOverlayKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      handleClose()
      return
    }
    if (event.key !== 'Tab') return
    const panel = panelRef.current
    if (!panel) return
    const focusables = Array.from(
      panel.querySelectorAll<HTMLElement>(
        'button:not(:disabled), select:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter(element => element.tabIndex >= 0 && !element.hidden)
    if (focusables.length === 0) {
      event.preventDefault()
      panel.focus()
      return
    }
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    if (!first || !last) {
      event.preventDefault()
      panel.focus()
      return
    }
    const active = document.activeElement
    if (event.shiftKey && (active === first || active === panel)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && active === last) {
      event.preventDefault()
      first.focus()
    }
  }

  async function loadTaskKnowledge(folder: ProjectFolder, queryValue: string): Promise<void> {
    if (!invokeHost || !hasTaskId || closed) return
    const taskIdAt = taskIdRef.current.trim()
    const folderAt = folderScope(folder)
    const queryAt = queryValue.trim()
    const scopeKey = scopeKeyFor(taskIdAt, folder)
    const requestKey = JSON.stringify([scopeKey, queryAt])
    const pending = inFlightSearchRef.current
    if (pending && pending.key === requestKey) return

    const epoch = epochRef.current
    const seq = ++requestSeqRef.current
    inFlightSearchRef.current = { key: requestKey, seq }
    moreSeqRef.current += 1
    detailSeqRef.current += 1
    loadingMoreRef.current = false
    restorePagerFocusRef.current = false
    setLoadingMore(false)
    setLoadState({ kind: 'loading', scopeKey, query: queryAt })
    setDetailState(null)
    setConfirmAction(null)
    setActionError('')
    setInfoNotice('')

    const stillCurrent = () =>
      epochRef.current === epoch &&
      requestSeqRef.current === seq &&
      isCurrentScope(epoch, taskIdAt, folderAt) &&
      queryRef.current.trim() === queryAt

    try {
      const result = await fetchTaskKnowledgePage(invokeHost, taskIdAt, folderAt.id, queryAt)
      if (!stillCurrent()) return
      if (result.kind === 'linked') {
        const { page } = result
        setLoadState({
          kind: 'linked',
          scopeKey,
          query: queryAt,
          knowledge: {
            taskId: page.taskId,
            taskName: page.taskName,
            projectId: folderAt.id,
            total: page.paginated
              ? (page.total ?? page.items.length)
              : (page.legacyTotal ?? page.items.length),
            items: page.items,
          },
          paginated: page.paginated,
          hasMore: page.hasMore,
          pageVersion: page.pageVersion,
          legacyTotal: page.legacyTotal,
        })
      } else {
        setLoadState({
          kind: result.kind,
          scopeKey,
          query: queryAt,
          message: result.message,
        })
      }
    } catch (error) {
      if (!stillCurrent()) return
      setLoadState({
        kind: 'error',
        scopeKey,
        query: queryAt,
        message: pageErrorMessage(error),
      })
    } finally {
      if (requestSeqRef.current === seq && inFlightSearchRef.current?.seq === seq) {
        inFlightSearchRef.current = null
      }
    }
  }

  function handleQueryChange(next: string): void {
    setDraftQuery(next)
    requestSeqRef.current += 1
    moreSeqRef.current += 1
    detailSeqRef.current += 1
    inFlightSearchRef.current = null
    loadingMoreRef.current = false
    restorePagerFocusRef.current = false
    setLoadingMore(false)
    setDetailState(null)
    setActionError('')
    setLoadState(currentLoad =>
      currentLoad.kind === 'loading' ? { kind: 'idle' } : currentLoad,
    )
  }

  function handleSelectProject(event: ChangeEvent<HTMLSelectElement>): void {
    if (actionBusyRef.current) return
    const nextId = event.target.value
    clearQueryState()
    setDraftQuery('')
    const folder = folders.find(item => item.id === nextId) ?? null
    selectedProjectRef.current = nextId
    selectedFolderRef.current = folder
    setSelectedProjectId(nextId)
    if (!folder || !invokeHost || !hasTaskId || closed) return
    void loadTaskKnowledge(folder, '')
  }

  function handleRetry(): void {
    if (actionBusyRef.current) return
    const folder = selectedFolderRef.current
    if (!folder || !invokeHost || !hasTaskId || closed) return
    void loadTaskKnowledge(folder, queryRef.current.trim())
  }

  function handleSearchSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    submitSearchQuery(queryRef.current)
  }

  function submitSearchQuery(rawQuery: string): void {
    if (actionBusyRef.current) return
    const folder = selectedFolderRef.current
    if (!folder || !invokeHost || !hasTaskId || closed) return
    void loadTaskKnowledge(folder, rawQuery)
  }

  async function runConfirmedLinkMutation(kind: 'link' | 'unlink'): Promise<void> {
    const folder = selectedFolderRef.current
    if (!folder || !invokeHost || !hasTaskId || closed || actionBusyRef.current) return
    const taskIdAt = taskIdRef.current.trim()
    const folderAt = folderScope(folder)
    const epoch = epochRef.current
    const seq = ++actionSeqRef.current
    const draftAtStart = queryRef.current
    actionBusyRef.current = true
    setActionBusy(true)
    setConfirmAction(null)
    setActionError('')
    setDetailState(null)
    requestSeqRef.current += 1
    moreSeqRef.current += 1
    detailSeqRef.current += 1
    inFlightSearchRef.current = null
    loadingMoreRef.current = false
    restorePagerFocusRef.current = false
    setLoadingMore(false)

    const stillCurrent = () =>
      epochRef.current === epoch &&
      actionSeqRef.current === seq &&
      isCurrentScope(epoch, taskIdAt, folderAt)

    try {
      if (kind === 'link') {
        await linkKnowledgeTask(invokeHost, taskIdAt, folderAt.id)
      } else {
        await unlinkKnowledgeTask(invokeHost, taskIdAt, folderAt.id)
      }
      if (!stillCurrent()) return
      actionBusyRef.current = false
      setActionBusy(false)
      if (queryRef.current !== draftAtStart) {
        setLoadState({ kind: 'idle' })
        return
      }
      setDraftQuery('')
      await loadTaskKnowledge(folder, '')
    } catch (error) {
      if (!stillCurrent()) return
      setActionError(knowledgeErrorMessage(error))
    } finally {
      if (actionSeqRef.current === seq) {
        actionBusyRef.current = false
        setActionBusy(false)
      }
    }
  }

  async function handleConfirmLink(): Promise<void> {
    return runConfirmedLinkMutation('link')
  }

  async function handleConfirmUnlink(): Promise<void> {
    return runConfirmedLinkMutation('unlink')
  }

  async function handleLoadMore(): Promise<void> {
    const folder = selectedFolderRef.current
    const activeState = visibleLoadState
    if (
      !folder ||
      !invokeHost ||
      !hasTaskId ||
      closed ||
      !activeState ||
      activeState.kind !== 'linked' ||
      loadingMoreRef.current ||
      actionBusyRef.current ||
      confirmAction !== null
    ) {
      return
    }
    if (!activeState.paginated || !activeState.hasMore || !activeState.pageVersion) return
    if (activeState.knowledge.total === null) return
    const itemsAtStart = activeState.knowledge.items
    if (
      itemsAtStart.length >= KNOWLEDGE_MAX_TOTAL ||
      itemsAtStart.length >= activeState.knowledge.total
    ) {
      return
    }
    const queryAt = activeState.query
    if (draftDirty || queryRef.current.trim() !== queryAt) return

    const taskIdAt = taskIdRef.current.trim()
    const folderAt = folderScope(folder)
    const scopeKey = activeState.scopeKey
    const epoch = epochRef.current
    const seq = ++moreSeqRef.current
    loadingMoreRef.current = true
    detailSeqRef.current += 1
    restorePagerFocusRef.current = true
    setDetailState(null)
    setActionError('')
    setLoadingMore(true)

    const stillCurrent = () =>
      epochRef.current === epoch &&
      moreSeqRef.current === seq &&
      isCurrentScope(epoch, taskIdAt, folderAt) &&
      queryRef.current.trim() === queryAt

    try {
      const result = await fetchTaskKnowledgePage(invokeHost, taskIdAt, folderAt.id, queryAt, {
        offset: itemsAtStart.length,
        pageVersion: activeState.pageVersion,
        expectedTotal: activeState.knowledge.total,
      })
      if (!stillCurrent()) return
      if (result.kind !== 'linked') {
        // Any next-page failure discards all previously accumulated pages and shown evidence.
        restorePagerFocusRef.current = false
        setDetailState(null)
        setLoadState({
          kind: 'error',
          scopeKey,
          query: queryAt,
          message: pageErrorMessage(result.message),
        })
        return
      }
      const merged = mergeKnowledgeReferenceItems(itemsAtStart, result.page)
      setLoadState({
        ...activeState,
        knowledge: {
          ...activeState.knowledge,
          items: merged,
          total: result.page.total ?? activeState.knowledge.total,
        },
        hasMore: result.page.hasMore,
        pageVersion: result.page.pageVersion,
      })
    } catch (error) {
      if (!stillCurrent()) return
      restorePagerFocusRef.current = false
      setDetailState(null)
      setLoadState({
        kind: 'error',
        scopeKey,
        query: queryAt,
        message: pageErrorMessage(error),
      })
    } finally {
      if (epochRef.current === epoch && moreSeqRef.current === seq) {
        loadingMoreRef.current = false
        setLoadingMore(false)
      }
    }
  }

  async function handleViewDetail(entry: KnowledgeEntrySummary): Promise<void> {
    const folder = selectedFolderRef.current
    const activeState = visibleLoadState
    if (
      !folder ||
      !invokeHost ||
      !hasTaskId ||
      closed ||
      !activeState ||
      activeState.kind !== 'linked' ||
      loadingMore ||
      loadingMoreRef.current ||
      actionBusyRef.current ||
      confirmAction !== null ||
      draftDirty
    ) {
      return
    }
    if (entry.projectId !== folder.id || entry.status !== 'active') {
      setDetailState(null)
      setLoadState({
        kind: 'error',
        scopeKey: activeState.scopeKey,
        query: activeState.query,
        message: '该条目已不是当前项目当前有效版本，请重新查询。',
      })
      return
    }
    const taskIdAt = taskIdRef.current.trim()
    const folderAt = folderScope(folder)
    const epoch = epochRef.current
    const seq = ++detailSeqRef.current
    const scopeKey = activeState.scopeKey
    const queryAt = activeState.query
    if (queryRef.current.trim() !== queryAt) return
    const index = activeState.knowledge.items.findIndex(
      item => item.entryId === entry.entryId && item.revision === entry.revision,
    )
    setDetailState({
      kind: 'loading',
      scopeKey,
      entryId: entry.entryId,
      revision: entry.revision,
      index: index >= 0 ? index + 1 : 1,
    })
    setActionError('')
    try {
      const detail = await fetchTaskKnowledgeDetail(invokeHost, taskIdAt, folderAt.id, {
        entryId: entry.entryId,
        revision: entry.revision,
      })
      if (
        epochRef.current !== epoch ||
        detailSeqRef.current !== seq ||
        !isCurrentScope(epoch, taskIdAt, folderAt) ||
        queryRef.current.trim() !== queryAt
      ) {
        return
      }
      setDetailState({
        kind: 'ready',
        scopeKey,
        entryId: entry.entryId,
        revision: entry.revision,
        index: index >= 0 ? index + 1 : 1,
        detail,
      })
    } catch (error) {
      if (
        epochRef.current !== epoch ||
        detailSeqRef.current !== seq ||
        !isCurrentScope(epoch, taskIdAt, folderAt)
      ) {
        return
      }
      setDetailState(null)
      setLoadState({
        kind: 'error',
        scopeKey,
        query: queryAt,
        message: knowledgeErrorMessage(error),
      })
    }
  }

  if (closed) return null

  function handleOverlayMouseDown(event: ReactMouseEvent<HTMLDivElement>): void {
    if (event.target === event.currentTarget) handleClose()
  }

  return (
    <div
      className="os-task-pk-overlay"
      onMouseDown={handleOverlayMouseDown}
      onKeyDown={handleOverlayKeyDown}
    >
      <section
        ref={panelRef}
        className="os-task-pk-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="任务项目知识"
        tabIndex={-1}
      >
        <header className="os-task-pk-head">
          <div className="os-task-pk-title">
            <strong>任务项目知识</strong>
            <span className="os-task-pk-badge">仅本机查阅</span>
          </div>
          <button
            type="button"
            className="os-task-pk-close"
            aria-label="关闭任务项目知识"
            onClick={handleClose}
          >
            关闭
          </button>
        </header>

        <div className="os-task-pk-task">
          <div>
            <span className="os-task-pk-label">任务：</span>
            <strong>{displayTaskName}</strong>
          </div>
          <div className="os-task-pk-ref">
            <span>taskId：</span>
            <code>{normalizedTaskId || '（缺少任务 ID）'}</code>
          </div>
          <p className="os-task-pk-note">
            仅按真实 taskId 与本机项目稳定 ID 显式关联查询；不读取任务内容，不修改或执行任务，不自动登记或绑定，不注入模型、AI
            或运行时权限。
          </p>
        </div>

        {!invokeHost && (
          <div className="os-task-pk-warning" role="status">
            离线预览不可用：未连接本机桌面宿主，无法查询任务关联与知识。
          </div>
        )}
        {!hasTaskId && (
          <div className="os-task-pk-warning" role="status">
            缺少任务 ID，无法查询任务项目知识。
          </div>
        )}

        {hasTaskId && (
          <>
            <div className="os-task-pk-field">
              <label className="os-task-pk-label" htmlFor="os-task-pk-project-select">
                选择任务所属项目（来自本机项目列表，不按组名或当前活动项目匹配）
              </label>
              <select
                id="os-task-pk-project-select"
                className="os-task-pk-select"
                aria-label="选择任务所属项目"
                value={selectedProjectId}
                disabled={!invokeHost || folders.length === 0 || actionBusy}
                onChange={handleSelectProject}
              >
                <option value="">请选择一个本机项目</option>
                {folders.map(folder => (
                  <option key={folder.id} value={folder.id}>
                    {folder.name}（{folder.id}）
                  </option>
                ))}
              </select>
              {folders.length === 0 && (
                <div className="os-task-pk-empty">
                  当前没有本机项目；请先在项目设置中创建项目后再查阅任务项目知识。
                </div>
              )}
            </div>

            {selectedFolder && (
              <div className="os-task-pk-selected">
                <span>当前所选项目：</span>
                <strong>{selectedFolder.name}</strong>
                <span> · 稳定 ID：</span>
                <code>{selectedFolder.id}</code>
                <span>· 本机逻辑隔离（非多人鉴权）</span>
              </div>
            )}

            {infoNotice && (
              <div className="os-task-pk-warning" role="status">
                {infoNotice}
              </div>
            )}
            {actionError && (
              <div className="os-task-pk-error" role="alert">
                {actionError}
              </div>
            )}

            {selectedFolder && visibleLoadState?.kind === 'idle' && (
              <div className="os-task-pk-actions">
                <button
                  type="button"
                  className="os-task-pk-btn os-task-pk-btn-primary"
                  disabled={!invokeHost || actionBusy}
                  onClick={handleRetry}
                >
                  查询当前项目
                </button>
              </div>
            )}

            {selectedFolder && visibleLoadState?.kind === 'loading' && (
              <div className="os-task-pk-note" role="status">
                正在查询任务关联与当前可引用知识…
              </div>
            )}

            {selectedFolder && visibleLoadState?.kind === 'unlinked' && (
              <div className="os-task-pk-notice" role="status">
                <p>
                  该任务尚未关联当前项目。确认后仅在本机知识库保存 taskId→projectId
                  映射，不修改原任务，不自动登记知识范围。
                </p>
                {confirmAction !== 'link' && (
                  <button
                    type="button"
                    className="os-task-pk-btn os-task-pk-btn-primary"
                    disabled={!invokeHost || actionBusy}
                    onClick={() => setConfirmAction('link')}
                  >
                    关联当前项目
                  </button>
                )}
              </div>
            )}

            {selectedFolder && visibleLoadState?.kind === 'other-project' && (
              <div className="os-task-pk-warning" role="alert">
                该任务已关联到其他项目，拒绝在当前项目下静默改绑。请先在原项目明确解绑后再重新选择。
              </div>
            )}

            {selectedFolder && visibleLoadState?.kind === 'scope-unregistered' && (
              <div className="os-task-pk-warning" role="status">
                当前项目的本机知识范围尚未登记或未启用。请先在「项目知识」页显式登记并启用该项目的知识范围后再关联或查询；不会自动登记。
              </div>
            )}

            {selectedFolder && visibleLoadState?.kind === 'task-unavailable' && (
              <div className="os-task-pk-error" role="alert">
                {visibleLoadState.message}
              </div>
            )}

            {selectedFolder && visibleLoadState?.kind === 'error' && (
              <div className="os-task-pk-error" role="alert">
                <div>{visibleLoadState.message}</div>
                <div className="os-task-pk-actions">
                  <button
                    type="button"
                    className="os-task-pk-btn"
                    disabled={!invokeHost || actionBusy}
                    onClick={handleRetry}
                  >
                    重新查询当前项目
                  </button>
                </div>
              </div>
            )}

            {selectedFolder && confirmAction === 'link' && visibleLoadState?.kind === 'unlinked' && (
              <div className="os-task-pk-confirm" role="alertdialog" aria-label="确认关联任务与项目">
                <p>
                  确认将任务「{displayTaskName}」关联到项目「{selectedFolder.name}」（
                  <code>{selectedFolder.id}</code>）？仅在本机知识库保存映射，不修改原任务。
                </p>
                <div className="os-task-pk-actions">
                  <button
                    type="button"
                    className="os-task-pk-btn os-task-pk-btn-primary"
                    disabled={actionBusy}
                    onClick={() => void handleConfirmLink()}
                  >
                    确认关联
                  </button>
                  <button
                    type="button"
                    className="os-task-pk-btn"
                    disabled={actionBusy}
                    onClick={() => setConfirmAction(null)}
                  >
                    取消
                  </button>
                </div>
              </div>
            )}

            {selectedFolder &&
              confirmAction === 'unlink' &&
              visibleLoadState?.kind === 'linked' && (
                <div className="os-task-pk-confirm" role="alertdialog" aria-label="确认解除任务与项目关联">
                  <p>
                    确认解除任务「{displayTaskName}」与项目「{selectedFolder.name}」（
                    <code>{selectedFolder.id}</code>
                    ）的本机知识关联？解绑后不再提供可引用知识，不会删除知识或原任务。
                  </p>
                  <div className="os-task-pk-actions">
                    <button
                      type="button"
                      className="os-task-pk-btn os-task-pk-btn-primary"
                      disabled={actionBusy}
                      onClick={() => void handleConfirmUnlink()}
                    >
                      确认解除关联
                    </button>
                    <button
                      type="button"
                      className="os-task-pk-btn"
                      disabled={actionBusy}
                      onClick={() => setConfirmAction(null)}
                    >
                      取消
                    </button>
                  </div>
                </div>
              )}

            {selectedFolder &&
              visibleLoadState &&
              (visibleLoadState.kind === 'linked' ||
                visibleLoadState.kind === 'loading' ||
                visibleLoadState.kind === 'idle' ||
                visibleLoadState.kind === 'error') && (
                <form className="os-task-pk-search" onSubmit={handleSearchSubmit}>
                  <label className="os-task-pk-search-label">
                    <span className="os-task-pk-label">检索任务当前可引用知识（支持中文关键词）</span>
                    <input
                      ref={searchInputRef}
                      className="os-task-pk-input"
                      type="search"
                      aria-label="搜索任务可引用知识"
                      placeholder="例如：字段、规则"
                      value={query}
                      disabled={!invokeHost || actionBusy}
                      onChange={event => handleQueryChange(event.target.value)}
                      onKeyDown={event => {
                        if (event.key !== 'Enter') return
                        if (isImeEnter(event)) return
                        event.preventDefault()
                        submitSearchQuery(event.currentTarget.value)
                      }}
                    />
                  </label>
                  <button
                    type="submit"
                    className="os-task-pk-btn os-task-pk-btn-primary"
                    disabled={!invokeHost || actionBusy}
                  >
                    搜索
                  </button>
                </form>
              )}

            {selectedFolder && visibleLoadState?.kind === 'linked' && (
              <>
                <div className="os-task-pk-actions os-task-pk-linked-bar">
                  <span>任务已关联当前项目（仅当前 active 版本摘要）。</span>
                  <button
                    type="button"
                    className="os-task-pk-btn"
                    disabled={confirmAction === 'unlink' || loadingMore || actionBusy}
                    onClick={() => {
                      detailSeqRef.current += 1
                      setDetailState(null)
                      setActionError('')
                      setConfirmAction('unlink')
                    }}
                  >
                    解除当前项目关联
                  </button>
                </div>

                {draftDirty ? (
                  <div className="os-task-pk-note" role="status">
                    检索词已修改但尚未提交，上次查询结果与分页操作暂不显示；请按 Enter 或点击“搜索”后查看。
                  </div>
                ) : (
                  <>
                    <div
                      className="os-task-pk-results"
                      aria-label="任务可引用知识列表"
                      ref={resultsRef}
                      tabIndex={-1}
                    >
                      <div className="os-task-pk-page-bar">
                        {visibleLoadState.paginated ? (
                          <span>
                            已显示{visibleLoadState.knowledge.items.length}/共{visibleLoadState.knowledge.total}条
                          </span>
                        ) : (
                          <span>
                            已显示 {visibleLoadState.knowledge.items.length} 条（旧宿主未提供分页元数据，结果可能不全
                            {visibleLoadState.legacyTotal !== null
                              ? `，宿主报告共 ${visibleLoadState.legacyTotal} 条`
                              : ''}
                            ）
                          </span>
                        )}
                        {visibleLoadState.paginated && visibleLoadState.hasMore ? (
                          <button
                            ref={loadMoreButtonRef}
                            type="button"
                            className="os-task-pk-btn"
                            disabled={loadingMore || confirmAction !== null}
                            onClick={() => void handleLoadMore()}
                          >
                            加载更多
                          </button>
                        ) : visibleLoadState.paginated ? (
                          <span className="os-task-pk-note">已全部显示</span>
                        ) : null}
                        {loadingMore && (
                          <span className="os-task-pk-note" role="status">
                            正在加载下一页…
                          </span>
                        )}
                      </div>

                      {visibleLoadState.knowledge.items.length === 0 ? (
                        <div className="os-task-pk-empty" role="status">
                          当前项目暂无匹配的 active 可引用知识。
                        </div>
                      ) : (
                        visibleLoadState.knowledge.items.map((entry, index) => (
                          <article
                            className="os-task-pk-item"
                            key={`${entry.entryId}:${entry.revision}`}
                            aria-label={`任务可引用知识条目 ${entry.title}`}
                          >
                            <div className="os-task-pk-item-head">
                              <span className="os-task-pk-cite">[#{index + 1}]</span>
                              <strong>{entry.title}</strong>
                              <span className="os-task-pk-meta">
                                {categoryLabel(entry.category)} · 当前有效 v{entry.revision}
                              </span>
                            </div>
                            <div className="os-task-pk-ref" aria-label="可核对引用编号">
                              <span>核对编号：</span>
                              <code>
                                {entry.projectId} / {entry.entryId} / v{entry.revision}
                              </code>
                            </div>
                            <div className="os-task-pk-source">来源：{entry.source}</div>
                            <div className="os-task-pk-item-foot">
                              <span className="os-task-pk-excerpt">
                                {entry.excerpt || '（无摘要）'}
                              </span>
                              <button
                                type="button"
                                className="os-task-pk-btn"
                                disabled={
                                  loadingMore ||
                                  actionBusy ||
                                  confirmAction !== null ||
                                  visibleDetailState?.kind === 'loading'
                                }
                                onClick={() => void handleViewDetail(entry)}
                              >
                                查看引用依据
                              </button>
                            </div>
                          </article>
                        ))
                      )}
                    </div>

                    {visibleDetailState?.kind === 'loading' && (
                      <div className="os-task-pk-note" role="status">
                        正在通过任务绑定详情复核当前关联与版本…
                      </div>
                    )}

                    {visibleDetailState?.kind === 'ready' && visibleDetailState.detail && (
                      <section className="os-task-pk-detail" aria-label="任务绑定本地引用依据">
                        <div className="os-task-pk-item-head">
                          <strong>本地引用依据（任务绑定复核，仅本机查阅）</strong>
                          <span className="os-task-pk-cite">
                            [#{visibleDetailState.index}]
                          </span>
                        </div>
                        <div className="os-task-pk-ref" aria-label="详情可核对引用编号">
                          <span>核对编号：</span>
                          <code>
                            {visibleDetailState.detail.projectId} /{' '}
                            {visibleDetailState.detail.entryId} / v
                            {visibleDetailState.detail.revision}
                          </code>
                        </div>
                        <dl className="os-task-pk-detail-grid">
                          <div className="os-task-pk-wide">
                            <dt>标题</dt>
                            <dd>{visibleDetailState.detail.title}</dd>
                          </div>
                          <div>
                            <dt>类别</dt>
                            <dd>{categoryLabel(visibleDetailState.detail.category)}</dd>
                          </div>
                          <div>
                            <dt>当前有效版本</dt>
                            <dd>v{visibleDetailState.detail.revision}（当前生效）</dd>
                          </div>
                          <div className="os-task-pk-wide">
                            <dt>来源</dt>
                            <dd>{visibleDetailState.detail.source}</dd>
                          </div>
                          <div>
                            <dt>更新时间</dt>
                            <dd>{formatKnowledgeTime(visibleDetailState.detail.updatedAt)}</dd>
                          </div>
                          <div>
                            <dt>版本修订时间</dt>
                            <dd>
                              {formatKnowledgeTime(
                                visibleDetailState.detail.revisionCreatedAt ??
                                  visibleDetailState.detail.updatedAt,
                              )}
                            </dd>
                          </div>
                          <div className="os-task-pk-wide">
                            <dt>当前有效版本正文</dt>
                            <dd>
                              <pre className="os-task-pk-body">
                                {visibleDetailState.detail.body}
                              </pre>
                            </dd>
                          </div>
                        </dl>
                        <p className="os-task-pk-note">
                          已用真实 taskId、expectedProjectId、entryId 与 expectedRevision
                          经任务绑定只读详情复核当前关联、项目、active 状态与精确版本；此依据仅在本机 UI
                          展示，不写入任务、草稿或 prompt，不授予运行权限。
                        </p>
                      </section>
                    )}
                  </>
                )}
              </>
            )}
          </>
        )}
      </section>
    </div>
  )
}
