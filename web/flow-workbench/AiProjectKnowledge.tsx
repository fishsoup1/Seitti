import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { BookOpen, X } from 'lucide-react'
import {
  KNOWLEDGE_MAX_TOTAL,
  categoryLabel,
  formatKnowledgeTime,
  knowledgeErrorMessage,
  mergeKnowledgeReferenceItems,
  type KnowledgeEntryDetail,
  type KnowledgeEntrySummary,
} from './project-knowledge-front'
import {
  AiKnowledgeScopeMismatchError,
  AiKnowledgeStaleError,
  fetchAiProjectKnowledgePage,
  getAiKnowledgeContext,
  readAiProjectKnowledgeDetail,
  subscribeAiKnowledgeContext,
  type AiKnowledgeContext,
  type KnowledgeInvokeHost,
} from './ai-project-knowledge-front'
import './ai-project-knowledge.css'

export type AiProjectKnowledgeProps = {
  invokeHost?: KnowledgeInvokeHost
}

type SearchResultState = {
  scopeKey: string
  projectId: string
  query: string
  items: KnowledgeEntrySummary[]
  paginated: boolean
  total: number | null
  legacyTotal: number | null
  hasMore: boolean
  pageVersion: string | null
}

type DetailResultState = {
  scopeKey: string
  projectId: string
  entryId: string
  revision: number
  index: number
  detail: KnowledgeEntryDetail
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
  return message.includes('重新') ? message : `${message}（请重新搜索）`
}

export function AiProjectKnowledge({ invokeHost }: AiProjectKnowledgeProps) {
  const [open, setOpen] = useState(false)
  const [context, setContext] = useState<AiKnowledgeContext>(() => getAiKnowledgeContext())
  const contextRef = useRef(context)
  contextRef.current = context
  const [query, setQuery] = useState('')
  const queryRef = useRef(query)
  queryRef.current = query
  const [searchState, setSearchState] = useState<SearchResultState | null>(null)
  const [detailState, setDetailState] = useState<DetailResultState | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState<'search' | 'detail' | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const epochRef = useRef(0)
  const searchSeqRef = useRef(0)
  const detailSeqRef = useRef(0)
  const moreSeqRef = useRef(0)
  const loadingMoreRef = useRef(false)
  const inFlightSearchRef = useRef<{ scopeKey: string; query: string; seq: number } | null>(null)
  const restorePagerFocusRef = useRef(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const resultsRef = useRef<HTMLDivElement | null>(null)
  const loadMoreButtonRef = useRef<HTMLButtonElement | null>(null)

  function invalidatePendingReads(): void {
    searchSeqRef.current += 1
    detailSeqRef.current += 1
    moreSeqRef.current += 1
    inFlightSearchRef.current = null
    loadingMoreRef.current = false
  }

  function clearKnowledgeUi(): void {
    epochRef.current += 1
    invalidatePendingReads()
    restorePagerFocusRef.current = false
    queryRef.current = ''
    setQuery('')
    setSearchState(null)
    setDetailState(null)
    setError('')
    setLoading(null)
    setLoadingMore(false)
  }

  function closePanel(): void {
    clearKnowledgeUi()
    setOpen(false)
    triggerRef.current?.focus()
  }

  useEffect(() => {
    const unsubscribe = subscribeAiKnowledgeContext(next => {
      if (next.scopeKey === contextRef.current.scopeKey) return
      contextRef.current = next
      clearKnowledgeUi()
      setContext(next)
    })
    return unsubscribe
  }, [])

  useEffect(() => {
    return () => {
      epochRef.current += 1
      invalidatePendingReads()
    }
  }, [])

  useEffect(() => {
    if (!open) return
    if (contextRef.current.status === 'ready' && searchInputRef.current) {
      searchInputRef.current.focus()
    } else {
      panelRef.current?.focus()
    }
  }, [open, context.status])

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
  }, [searchState, loadingMore])

  function handleToggle(): void {
    if (open) {
      closePanel()
      return
    }
    setOpen(true)
    setError('')
  }

  function handleRootKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (!open) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closePanel()
      return
    }
    if (event.key !== 'Tab') return
    const panel = panelRef.current
    if (!panel) return
    const focusables = Array.from(
      panel.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter(element => element.tabIndex >= 0 && !element.hidden)
    if (focusables.length === 0) {
      event.preventDefault()
      panel.focus()
      return
    }
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    if (!first || !last) return
    const active = document.activeElement
    if (event.shiftKey && (active === first || active === panel)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && active === last) {
      event.preventDefault()
      first.focus()
    }
  }

  function handleQueryChange(next: string): void {
    queryRef.current = next
    setQuery(next)
    invalidatePendingReads()
    restorePagerFocusRef.current = false
    setSearchState(null)
    setDetailState(null)
    setError('')
    setLoading(null)
    setLoadingMore(false)
  }

  async function handleSearch(
    event?: FormEvent<HTMLFormElement>,
    queryOverride?: string,
  ): Promise<void> {
    event?.preventDefault()
    const current = contextRef.current
    if (current.status !== 'ready' || !invokeHost) return
    const trimmed = (queryOverride ?? queryRef.current).trim()
    if (!trimmed) {
      invalidatePendingReads()
      setSearchState(null)
      setDetailState(null)
      setLoading(null)
      setLoadingMore(false)
      setError('请输入要检索的中文关键词（支持两字关键词）。')
      return
    }
    const projectId = current.projectId
    const scopeKey = current.scopeKey
    const pending = inFlightSearchRef.current
    if (pending && pending.scopeKey === scopeKey && pending.query === trimmed) {
      return
    }

    const epoch = epochRef.current
    const seq = ++searchSeqRef.current
    moreSeqRef.current += 1
    detailSeqRef.current += 1
    loadingMoreRef.current = false
    inFlightSearchRef.current = { scopeKey, query: trimmed, seq }
    setLoadingMore(false)
    setSearchState(null)
    setDetailState(null)
    setError('')
    setLoading('search')
    try {
      const page = await fetchAiProjectKnowledgePage(invokeHost, projectId, trimmed)
      if (
        epochRef.current !== epoch ||
        searchSeqRef.current !== seq ||
        contextRef.current.scopeKey !== scopeKey ||
        queryRef.current.trim() !== trimmed
      ) {
        return
      }
      const latest = contextRef.current
      if (latest.status !== 'ready' || latest.projectId !== projectId) return
      setSearchState({
        scopeKey,
        projectId,
        query: trimmed,
        items: page.items,
        paginated: page.paginated,
        total: page.total,
        legacyTotal: page.legacyTotal,
        hasMore: page.hasMore,
        pageVersion: page.pageVersion,
      })
    } catch (err) {
      if (
        epochRef.current !== epoch ||
        searchSeqRef.current !== seq ||
        contextRef.current.scopeKey !== scopeKey ||
        queryRef.current.trim() !== trimmed
      ) {
        return
      }
      setSearchState(null)
      setDetailState(null)
      setError(knowledgeErrorMessage(err))
    } finally {
      if (epochRef.current === epoch && searchSeqRef.current === seq) {
        if (inFlightSearchRef.current?.seq === seq) inFlightSearchRef.current = null
        setLoading(currentLoading => (currentLoading === 'search' ? null : currentLoading))
      }
    }
  }

  async function handleLoadMore(): Promise<void> {
    const current = contextRef.current
    const base = visibleSearch
    if (current.status !== 'ready' || !invokeHost || !base) return
    if (!base.paginated || !base.hasMore || !base.pageVersion || base.total === null) return
    if (base.items.length >= KNOWLEDGE_MAX_TOTAL || base.items.length >= base.total) return
    if (loadingMoreRef.current || loading === 'search') return

    const projectId = current.projectId
    const scopeKey = current.scopeKey
    const queryAt = base.query
    if (queryRef.current.trim() !== queryAt) return

    const epoch = epochRef.current
    const seq = ++moreSeqRef.current
    loadingMoreRef.current = true
    detailSeqRef.current += 1
    restorePagerFocusRef.current = true
    setDetailState(null)
    setError('')
    setLoadingMore(true)
    if (loading === 'detail') setLoading(null)
    try {
      const nextPage = await fetchAiProjectKnowledgePage(invokeHost, projectId, queryAt, {
        offset: base.items.length,
        pageVersion: base.pageVersion,
        expectedTotal: base.total,
      })
      if (
        epochRef.current !== epoch ||
        moreSeqRef.current !== seq ||
        contextRef.current.scopeKey !== scopeKey ||
        queryRef.current.trim() !== queryAt
      ) {
        return
      }
      const merged = mergeKnowledgeReferenceItems(base.items, nextPage)
      setSearchState({
        ...base,
        items: merged,
        total: nextPage.total,
        hasMore: nextPage.hasMore,
        pageVersion: nextPage.pageVersion,
      })
    } catch (err) {
      if (
        epochRef.current !== epoch ||
        moreSeqRef.current !== seq ||
        contextRef.current.scopeKey !== scopeKey ||
        queryRef.current.trim() !== queryAt
      ) {
        return
      }
      restorePagerFocusRef.current = false
      setSearchState(null)
      setDetailState(null)
      setError(pageErrorMessage(err))
    } finally {
      if (epochRef.current === epoch && moreSeqRef.current === seq) {
        loadingMoreRef.current = false
        setLoadingMore(false)
      }
    }
  }

  async function handleViewDetail(entry: KnowledgeEntrySummary): Promise<void> {
    const current = contextRef.current
    if (current.status !== 'ready' || !invokeHost || loadingMore || loadingMoreRef.current || loading === 'search') {
      return
    }
    const base = visibleSearch
    if (!base || queryRef.current.trim() !== base.query) return
    if (entry.projectId !== current.projectId || entry.status !== 'active') {
      setDetailState(null)
      setSearchState(null)
      setError('该条目已不是当前项目的当前有效版本，请重新搜索后再查看。')
      return
    }
    const projectId = current.projectId
    const scopeKey = current.scopeKey
    const epoch = epochRef.current
    const seq = ++detailSeqRef.current
    const index = base.items.findIndex(
      item => item.entryId === entry.entryId && item.revision === entry.revision,
    )
    setDetailState(null)
    setError('')
    setLoading('detail')
    try {
      const detail = await readAiProjectKnowledgeDetail(invokeHost, projectId, {
        entryId: entry.entryId,
        revision: entry.revision,
      })
      if (
        epochRef.current !== epoch ||
        detailSeqRef.current !== seq ||
        contextRef.current.scopeKey !== scopeKey ||
        queryRef.current.trim() !== base.query
      ) {
        return
      }
      const latest = contextRef.current
      if (latest.status !== 'ready' || latest.projectId !== projectId) return
      setDetailState({
        scopeKey,
        projectId,
        entryId: entry.entryId,
        revision: entry.revision,
        index: index >= 0 ? index + 1 : 1,
        detail,
      })
    } catch (err) {
      if (
        epochRef.current !== epoch ||
        detailSeqRef.current !== seq ||
        contextRef.current.scopeKey !== scopeKey
      ) {
        return
      }
      setDetailState(null)
      const message = knowledgeErrorMessage(err)
      if (
        err instanceof AiKnowledgeStaleError ||
        err instanceof AiKnowledgeScopeMismatchError ||
        message.includes('不匹配') ||
        message.includes('无效') ||
        message.includes('异常')
      ) {
        setSearchState(null)
      }
      setError(message)
    } finally {
      if (epochRef.current === epoch && detailSeqRef.current === seq) {
        setLoading(currentLoading => (currentLoading === 'detail' ? null : currentLoading))
      }
    }
  }

  const ready = context.status === 'ready'
  const visibleSearch =
    open &&
    ready &&
    searchState &&
    searchState.scopeKey === context.scopeKey &&
    searchState.projectId === context.projectId &&
    query.trim() === searchState.query
      ? searchState
      : null
  const visibleDetail =
    open &&
    ready &&
    !loadingMore &&
    visibleSearch &&
    detailState &&
    detailState.scopeKey === context.scopeKey &&
    detailState.projectId === context.projectId &&
    visibleSearch.items.some(
      item => item.entryId === detailState.entryId && item.revision === detailState.revision,
    )
      ? detailState
      : null

  return (
    <div className="ai-pk-root" ref={rootRef} onKeyDown={handleRootKeyDown}>
      <button
        ref={triggerRef}
        type="button"
        className="ai-ctrl-btn ai-ctx-control ai-host-knowledge"
        data-active={open || undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="项目知识"
        title="本机查阅当前 AI 会话所属项目的知识依据（仅本地）"
        onClick={handleToggle}
      >
        <BookOpen aria-hidden="true" />
        <span>项目知识</span>
      </button>

      {open && (
        <div
          ref={panelRef}
          className="ai-pk-panel"
          role="dialog"
          aria-label="项目知识本机查阅"
          data-composer-popover="true"
          tabIndex={-1}
        >
          <div className="ai-pk-head">
            <div className="ai-pk-title">
              <strong>项目知识</strong>
              <span className="ai-pk-badge">仅本机查阅</span>
            </div>
            <button
              type="button"
              className="ai-pk-close"
              aria-label="关闭项目知识"
              title="关闭项目知识"
              onClick={closePanel}
            >
              <X aria-hidden="true" />
            </button>
          </div>

          <p className="ai-pk-note">
            仅在本机界面查阅当前 AI 会话所属项目的知识依据；不会写入草稿、不会发送消息、不会注入模型或
            prompt，也不更改运行权限。
          </p>

          {!invokeHost && (
            <div className="ai-pk-warning" role="status">
              离线预览不可用：未连接本机桌面宿主，无法查询本机项目知识。
            </div>
          )}

          {context.status === 'ready' ? (
            <div className="ai-pk-scope">
              <div>
                <span className="ai-pk-label">当前会话项目：</span>
                <strong>{context.projectName}</strong>
              </div>
              <div className="ai-pk-ref">
                <span>稳定 ID：</span>
                <code>{context.projectId}</code>
                <span>· 本机逻辑隔离（非多人鉴权）</span>
              </div>
            </div>
          ) : (
            <div className="ai-pk-empty" role="status">
              {context.message}
            </div>
          )}

          {ready && (
            <>
              <form className="ai-pk-form" onSubmit={event => void handleSearch(event)}>
                <label>
                  <span className="ai-pk-label">检索当前项目知识（支持两字中文关键词）</span>
                  <input
                    ref={searchInputRef}
                    className="ai-pk-input"
                    type="search"
                    aria-label="搜索当前项目知识"
                    placeholder="例如：字段、规则"
                    value={query}
                    disabled={!invokeHost}
                    onChange={event => handleQueryChange(event.target.value)}
                    onKeyDown={event => {
                      if (event.key !== 'Enter') return
                      if (isImeEnter(event)) return
                      event.preventDefault()
                      void handleSearch(undefined, event.currentTarget.value)
                    }}
                  />
                </label>
                <button
                  type="submit"
                  className="ai-pk-btn ai-pk-btn-primary"
                  disabled={!invokeHost}
                >
                  搜索
                </button>
              </form>

              {loading === 'search' && (
                <div className="ai-pk-note" role="status">
                  正在检索…
                </div>
              )}

              {error && (
                <div className="ai-pk-error" role="alert">
                  {error}
                </div>
              )}

              {loading === 'detail' && (
                <div className="ai-pk-note" role="status">
                  正在读取本机引用依据…
                </div>
              )}

              {visibleSearch && (
                <div
                  className="ai-pk-results"
                  aria-label="项目知识检索结果"
                  ref={resultsRef}
                  tabIndex={-1}
                >
                  <div className="ai-pk-page-bar">
                    {visibleSearch.paginated && visibleSearch.total !== null ? (
                      <span>已显示{visibleSearch.items.length}/共{visibleSearch.total}条</span>
                    ) : (
                      <span>
                        已显示 {visibleSearch.items.length} 条（旧宿主未提供分页元数据，结果可能不全
                        {visibleSearch.legacyTotal !== null
                          ? `，宿主报告共 ${visibleSearch.legacyTotal} 条`
                          : ''}
                        ）
                      </span>
                    )}
                    {visibleSearch.paginated && visibleSearch.hasMore ? (
                      <button
                        ref={loadMoreButtonRef}
                        type="button"
                        className="ai-pk-btn"
                        disabled={loadingMore || loading === 'search'}
                        onClick={() => void handleLoadMore()}
                      >
                        加载更多
                      </button>
                    ) : visibleSearch.paginated ? (
                      <span className="ai-pk-note">已全部显示</span>
                    ) : null}
                    {loadingMore && (
                      <span className="ai-pk-note" role="status">
                        正在加载下一页…
                      </span>
                    )}
                  </div>

                  {visibleSearch.items.length === 0 ? (
                    <div className="ai-pk-empty" role="status">
                      未找到当前项目当前有效版本的可引用知识。
                    </div>
                  ) : (
                    visibleSearch.items.map((entry, index) => (
                      <article
                        className="ai-pk-result"
                        key={`${entry.entryId}:${entry.revision}`}
                        aria-label={`项目知识条目 ${entry.title}`}
                      >
                        <div className="ai-pk-result-head">
                          <span className="ai-pk-cite">[#{index + 1}]</span>
                          <strong>{entry.title}</strong>
                          <span className="ai-pk-meta">
                            {categoryLabel(entry.category)} · 当前有效 v{entry.revision}
                          </span>
                        </div>
                        <div className="ai-pk-ref" aria-label="可核对引用编号">
                          <span>核对编号：</span>
                          <code>
                            {entry.projectId} / {entry.entryId} / v{entry.revision}
                          </code>
                        </div>
                        <div className="ai-pk-source">来源：{entry.source}</div>
                        <div className="ai-pk-result-foot">
                          <span className="ai-pk-excerpt">{entry.excerpt || '（无摘要）'}</span>
                          <button
                            type="button"
                            className="ai-pk-link-btn"
                            disabled={loadingMore || loading === 'detail' || loading === 'search'}
                            onClick={() => void handleViewDetail(entry)}
                          >
                            查看引用依据
                          </button>
                        </div>
                      </article>
                    ))
                  )}
                </div>
              )}

              {visibleDetail && (
                <section className="ai-pk-detail" aria-label="本地引用依据">
                  <div className="ai-pk-result-head">
                    <strong>本地引用依据（仅本机查阅）</strong>
                    <span className="ai-pk-cite">[#{visibleDetail.index}]</span>
                  </div>
                  <div className="ai-pk-ref" aria-label="详情可核对引用编号">
                    <span>核对编号：</span>
                    <code>
                      {visibleDetail.detail.projectId} / {visibleDetail.detail.entryId} / v
                      {visibleDetail.detail.revision}
                    </code>
                  </div>
                  <dl className="ai-pk-detail-grid">
                    <div className="ai-pk-wide">
                      <dt>标题</dt>
                      <dd>{visibleDetail.detail.title}</dd>
                    </div>
                    <div>
                      <dt>类别</dt>
                      <dd>{categoryLabel(visibleDetail.detail.category)}</dd>
                    </div>
                    <div>
                      <dt>当前有效版本</dt>
                      <dd>v{visibleDetail.detail.revision}（当前生效）</dd>
                    </div>
                    <div className="ai-pk-wide">
                      <dt>来源</dt>
                      <dd>{visibleDetail.detail.source}</dd>
                    </div>
                    <div>
                      <dt>更新时间</dt>
                      <dd>{formatKnowledgeTime(visibleDetail.detail.updatedAt)}</dd>
                    </div>
                    <div>
                      <dt>版本修订时间</dt>
                      <dd>
                        {formatKnowledgeTime(
                          visibleDetail.detail.revisionCreatedAt ?? visibleDetail.detail.updatedAt,
                        )}
                      </dd>
                    </div>
                    <div className="ai-pk-wide">
                      <dt>当前有效版本正文</dt>
                      <dd>
                        <pre className="ai-pk-body">{visibleDetail.detail.body}</pre>
                      </dd>
                    </div>
                  </dl>
                  <p className="ai-pk-note">
                    此依据仅在本机 UI 展示，不会注入 AI 对话、草稿、模型或 prompt，也不授予 AI 或工具调用权限。
                  </p>
                </section>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
