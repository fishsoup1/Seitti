import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Database,
  Download,
  RefreshCw,
  Search,
  Table,
  TriangleAlert,
  X,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { Icon } from '../Icon'
import { OrdinaryDataCenter } from './OrdinaryDataCenter'
import { JsonShapePreview } from './JsonShapePreview'
import { DataCenterOverview } from './DataCenterOverview'
import { DataCenterExportDialog } from './DataCenterExportDialog'
import { formatCount, pageWindow } from './pagination-utils'
import {
  batchDuplicateOfRun,
  buildDataCenterOverview,
  checkCurrentPageExportScope,
  collectTableRuns,
  formatLocalDateTime,
  formatLocalStamp,
  formatRatePercent,
  isNonNegInt,
  type CurrentPageExportScope,
  type DataCenterResponse,
} from './datacenter-model'

const pageSize = 50

type QueryState = 'idle' | 'loading' | 'ready' | 'error'
type DataTabId = 'data' | 'batches' | 'fields'

const TABS: ReadonlyArray<{ id: DataTabId; label: string }> = [
  { id: 'data', label: '数据明细' },
  { id: 'batches', label: '批次记录' },
  { id: 'fields', label: '字段结构' },
]

const DataCells = memo(function DataCells({
  row,
  columns,
}: {
  row: Record<string, string>
  columns: string[]
}) {
  return (
    <>
      {columns.map(c => {
        const text = String(row[c] ?? '')
        return (
          <td key={c}>
            {text ? (
              <span className="fw2-dc-cell" title={text}>
                {text}
              </span>
            ) : (
              <span className="fw2-dc-cell fw2-dc-cell-empty">—</span>
            )}
          </td>
        )
      })}
    </>
  )
})

export type DataCenterViewProps = {
  initialTable?: string
  focusSeq?: number
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  onToast?: (message: string, error?: boolean) => void
}

type DcIconName =
  | 'database'
  | 'search'
  | 'refresh'
  | 'chev-left'
  | 'chev-right'
  | 'chev-down'
  | 'close'
  | 'copy'
  | 'warn'
  | 'columns'
  | 'export'

const DC_ICONS: Record<DcIconName, LucideIcon> = {
  database: Database,
  search: Search,
  refresh: RefreshCw,
  'chev-left': ChevronLeft,
  'chev-right': ChevronRight,
  'chev-down': ChevronDown,
  close: X,
  copy: Copy,
  warn: TriangleAlert,
  columns: Table,
  export: Download,
}

function DcIcon({ name, size = 16 }: { name: DcIconName; size?: number }) {
  return <Icon icon={DC_ICONS[name]} size={size} className="fw2-mon-ico" />
}

export function DataCenterView(props: DataCenterViewProps) {
  const route = props.initialTable?.match(/^@ordinary\/([0-9a-f]{32})$/)?.[1] ?? ''
  return (
    <DataCenterSwitch
      key={String(props.focusSeq ?? 0) + ':' + String(props.initialTable ?? '')}
      {...props}
      route={route}
    />
  )
}

function DataCenterSwitch(props: DataCenterViewProps & { route: string }) {
  const [ordinary, setOrdinary] = useState(!!props.route)
  return ordinary ? (
    <OrdinaryDataCenter
      initial={props.route}
      host={props.invokeHost}
      onWarehouse={() => setOrdinary(false)}
    />
  ) : (
    <WarehouseDataCenterView {...props} initialTable={props.route ? '' : props.initialTable} />
  )
}

function WarehouseDataCenterView({ initialTable, focusSeq, invokeHost, onToast }: DataCenterViewProps) {
  const [dcData, setDcData] = useState<DataCenterResponse | null>(null)
  const [dcTable, setDcTable] = useState(initialTable ?? '')
  const [dcQuery, setDcQuery] = useState('')
  const [dcQueryInput, setDcQueryInput] = useState('')
  const [dcRunId, setDcRunId] = useState<number | null>(null)
  const [dcOffset, setDcOffset] = useState(0)
  const [selectedRow, setSelectedRow] = useState<number | null>(null)
  const [dcSelected, setDcSelected] = useState<string[]>([])
  const [pendingDelete, setPendingDelete] = useState<string[] | null>(null)
  const [dcDeleting, setDcDeleting] = useState(false)
  const [dcDeleteError, setDcDeleteError] = useState('')
  const [jumpInput, setJumpInput] = useState('')
  const [refreshedAtMs, setRefreshedAtMs] = useState<number | null>(null)
  const [overviewNow, setOverviewNow] = useState(() => new Date())
  const [queryState, setQueryState] = useState<QueryState>(invokeHost ? 'loading' : 'idle')
  const [loadError, setLoadError] = useState('')
  const [activeTab, setActiveTab] = useState<DataTabId>('data')
  const [overviewOpen, setOverviewOpen] = useState(true)
  const [hiddenCols, setHiddenCols] = useState<string[]>([])
  const [colPickerOpen, setColPickerOpen] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [exportSnapshot, setExportSnapshot] = useState<CurrentPageExportScope | null>(null)
  const requestSeqRef = useRef(0)
  const lastFocusSeqRef = useRef<number | undefined>(focusSeq)
  const colPickerRef = useRef<HTMLDivElement>(null)
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({})

  async function refreshDataCenter(
    targetTable?: string,
    search?: string,
    nextOffset?: number,
    targetRunId?: number | null,
  ): Promise<void> {
    if (!invokeHost) return
    const effOffset = nextOffset ?? dcOffset
    const effRunId = targetRunId === undefined ? dcRunId : targetRunId
    const reqId = ++requestSeqRef.current
    setQueryState('loading')
    setLoadError('')
    setSelectedRow(null)
    setDcSelected([])
    setJumpInput('')
    try {
      const res = (await invokeHost('flow_v2_query_datacenter', {
        tableName: (targetTable ?? dcTable) || null,
        query: (search ?? dcQuery) || null,
        runId: effRunId && effRunId > 0 ? effRunId : null,
        limit: pageSize,
        offset: effOffset,
      })) as DataCenterResponse | null
      if (reqId !== requestSeqRef.current) return
      if (!res || typeof res !== 'object') throw new Error('数据中心返回为空或格式无效')
      if (res.ok === false) {
        const message = typeof res.error === 'string' && res.error.trim() ? res.error : '数据中心读取失败'
        throw new Error(message)
      }
      setDcData(res)
      setDcOffset(effOffset)
      setQueryState('ready')
      setRefreshedAtMs(Date.now())
      setOverviewNow(new Date())
      const resolvedTable = (targetTable ?? dcTable) || ''
      if (typeof res.activeTable === 'string' && res.activeTable && res.activeTable !== resolvedTable) {
        setDcTable(res.activeTable)
        setHiddenCols([])
      }
    } catch (e) {
      if (reqId !== requestSeqRef.current) return
      const message = e instanceof Error ? e.message : String(e)
      const text = message || '读取数据中心失败'
      setQueryState('error')
      setLoadError(text)
      onToast?.(text, true)
    }
  }

  useEffect(() => {
    if (invokeHost) void refreshDataCenter(initialTable || undefined, '', 0, null)
    else setQueryState('idle')
  }, [])

  useEffect(() => {
    if (lastFocusSeqRef.current === focusSeq) return
    lastFocusSeqRef.current = focusSeq
    const target = initialTable ?? ''
    if (target) setDcTable(target)
    setDcQuery('')
    setDcQueryInput('')
    setDcRunId(null)
    setDcOffset(0)
    setHiddenCols([])
    setColPickerOpen(false)
    setSelectedRow(null)
    setDcSelected([])
    setActiveTab('data')
    void refreshDataCenter(target || undefined, '', 0, null)
  }, [focusSeq, initialTable])

  useEffect(() => {
    if (!colPickerOpen) return
    const handlePointer = (event: MouseEvent) => {
      if (colPickerRef.current && !colPickerRef.current.contains(event.target as Node)) {
        setColPickerOpen(false)
      }
    }
    const handleKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setColPickerOpen(false)
    }
    document.addEventListener('mousedown', handlePointer)
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('mousedown', handlePointer)
      document.removeEventListener('keydown', handleKey)
    }
  }, [colPickerOpen])

  const ready = queryState === 'ready'
  const tables = useMemo(() => {
    const raw = dcData?.tables
    if (!Array.isArray(raw)) return [] as string[]
    return Array.from(new Set(raw.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)))
  }, [dcData])
  const activeTable =
    dcTable || (typeof dcData?.activeTable === 'string' && dcData.activeTable ? dcData.activeTable : '')
  const allCols = useMemo(() => {
    if (!ready || !Array.isArray(dcData?.columns)) return [] as string[]
    return Array.from(
      new Set(dcData.columns.filter((c): c is string => typeof c === 'string' && c.length > 0)),
    )
  }, [dcData, ready])
  const userCols = useMemo(() => allCols.filter(c => !c.startsWith('_')), [allCols])
  const metaCols = useMemo(() => allCols.filter(c => c.startsWith('_')), [allCols])
  const detailCols = useMemo(() => [...userCols, ...metaCols], [userCols, metaCols])
  const visibleUserCols = useMemo(
    () => userCols.filter(c => !hiddenCols.includes(c)),
    [userCols, hiddenCols],
  )
  const rows = useMemo(() => {
    if (!ready || !Array.isArray(dcData?.rows)) return [] as Record<string, string>[]
    return dcData.rows.filter((r): r is Record<string, string> => !!r && typeof r === 'object')
  }, [dcData, ready])
  const tableRuns = useMemo(
    () => collectTableRuns(ready ? dcData : null, activeTable),
    [dcData, ready, activeTable],
  )
  const totalRows = ready && isNonNegInt(dcData?.totalInTable) ? dcData.totalInTable : null
  const filteredTotal =
    ready && isNonNegInt(dcData?.filteredTotal) ? dcData.filteredTotal : totalRows
  const effectiveFiltered = filteredTotal ?? 0
  const queryMs =
    ready && typeof dcData?.queryMs === 'number' && Number.isFinite(dcData.queryMs) && dcData.queryMs >= 0
      ? Math.round(dcData.queryMs)
      : null
  const filterActive = dcQuery.trim().length > 0 || dcRunId != null
  const totalPages = Math.max(1, Math.ceil(effectiveFiltered / pageSize))
  const curPage = Math.min(totalPages, Math.floor(dcOffset / pageSize) + 1)
  const pageNumbers = pageWindow(curPage, totalPages)
  const overview = useMemo(
    () => buildDataCenterOverview(ready ? dcData : null, overviewNow),
    [dcData, ready, overviewNow],
  )

  const rowHashOf = (row: Record<string, string>): string => String(row._row_hash ?? '').trim()
  const pageHashes = rows.map(rowHashOf).filter(Boolean)
  const allPageSelected = pageHashes.length > 0 && pageHashes.every(h => dcSelected.includes(h))
  const somePageSelected = pageHashes.some(h => dcSelected.includes(h))
  const selectedIdx =
    selectedRow != null && selectedRow >= 0 && selectedRow < rows.length ? selectedRow : null
  const selectedRecord = selectedIdx == null ? null : (rows[selectedIdx] ?? null)
  const exportScopeCheck = useMemo(
    () =>
      checkCurrentPageExportScope({
        tableName: activeTable,
        columns: visibleUserCols,
        rows,
      }),
    [activeTable, visibleUserCols, rows],
  )
  const exportDisabledReason = !invokeHost
    ? '未连接本机宿主'
    : !ready
      ? '数据尚未加载完成'
      : activeTab !== 'data'
        ? '请切回数据明细后导出当前页'
        : !exportScopeCheck.ok
          ? exportScopeCheck.reason
          : ''

  function openExportDialog(): void {
    if (!invokeHost || !ready || activeTab !== 'data' || !exportScopeCheck.ok) return
    setExportSnapshot({
      tableName: activeTable,
      columns: [...visibleUserCols],
      rows: rows.map(row => ({ ...row })),
      page: curPage,
      totalPages,
      offset: dcOffset,
      query: dcQuery,
      runId: dcRunId,
      selectedCount: dcSelected.length,
      filterActive,
    })
    setExportOpen(true)
  }

  function closeExportDialog(): void {
    setExportOpen(false)
    setExportSnapshot(null)
  }

  function resetDataScope(): void {
    setSelectedRow(null)
    setDcSelected([])
    setJumpInput('')
    setColPickerOpen(false)
  }

  function goPage(page: number): void {
    if (!ready) return
    const clamped = Math.max(1, Math.min(totalPages, page))
    resetDataScope()
    void refreshDataCenter(dcTable, dcQuery, (clamped - 1) * pageSize, dcRunId)
  }

  function jumpToPage(): void {
    const n = Number(jumpInput.trim())
    if (Number.isFinite(n) && n >= 1 && n <= totalPages) goPage(Math.trunc(n))
  }

  function runSearch(): void {
    const nextQuery = dcQueryInput.trim()
    setDcQuery(nextQuery)
    setDcOffset(0)
    resetDataScope()
    void refreshDataCenter(dcTable, nextQuery, 0, dcRunId)
  }

  function clearFilters(): void {
    setDcQueryInput('')
    setDcQuery('')
    setDcRunId(null)
    setDcOffset(0)
    resetDataScope()
    void refreshDataCenter(dcTable, '', 0, null)
  }

  function changeTable(nextTable: string): void {
    setDcTable(nextTable)
    setDcRunId(null)
    setDcOffset(0)
    setHiddenCols([])
    resetDataScope()
    void refreshDataCenter(nextTable, dcQuery, 0, null)
  }

  function changeBatchFilter(rawValue: string): void {
    const value = rawValue ? Number(rawValue) : null
    const nextRunId = value != null && Number.isFinite(value) && value > 0 ? value : null
    setDcRunId(nextRunId)
    setDcOffset(0)
    resetDataScope()
    void refreshDataCenter(dcTable, dcQuery, 0, nextRunId)
  }

  function viewRun(runId: number): void {
    resetDataScope()
    setActiveTab('data')
    setDcRunId(runId)
    setDcQuery('')
    setDcQueryInput('')
    setDcOffset(0)
    void refreshDataCenter(dcTable, '', 0, runId)
  }

  function switchTab(nextTab: DataTabId): void {
    if (nextTab === activeTab) return
    setActiveTab(nextTab)
    resetDataScope()
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    let nextIndex = -1
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % TABS.length
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + TABS.length) % TABS.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = TABS.length - 1
    if (nextIndex < 0) return
    event.preventDefault()
    const nextTab = TABS[nextIndex]?.id
    if (!nextTab) return
    switchTab(nextTab)
    tabRefs.current[nextTab]?.focus()
  }

  function toggleColumn(col: string, visible: boolean): void {
    setHiddenCols(prev =>
      visible ? prev.filter(c => c !== col) : prev.includes(col) ? prev : [...prev, col],
    )
  }

  function toggleRowSelection(hash: string, checked: boolean): void {
    if (!hash) return
    setDcSelected(prev =>
      checked ? (prev.includes(hash) ? prev : [...prev, hash]) : prev.filter(h => h !== hash),
    )
  }

  function toggleAllOnPage(checked: boolean): void {
    if (checked) {
      setDcSelected(prev => Array.from(new Set([...prev, ...pageHashes])))
      return
    }
    setDcSelected(prev => prev.filter(h => !pageHashes.includes(h)))
  }

  async function confirmDeleteRows(): Promise<void> {
    if (!invokeHost || !pendingDelete || pendingDelete.length === 0 || !activeTable) return
    setDcDeleting(true)
    setDcDeleteError('')
    try {
      const res = (await invokeHost('flow_v2_delete_datacenter_rows', {
        tableName: activeTable,
        rowHashes: pendingDelete,
      })) as { deleted?: number } | null
      const deletedRaw = res?.deleted
      const deleted = isNonNegInt(deletedRaw) ? deletedRaw : pendingDelete.length
      setPendingDelete(null)
      setDcSelected([])
      setSelectedRow(null)
      onToast?.(`已删除 ${deleted} 条记录`)
      const remainingOnPage = rows.length - deleted
      const nextOffset =
        remainingOnPage <= 0 && dcOffset > 0 ? Math.max(0, dcOffset - pageSize) : dcOffset
      await refreshDataCenter(dcTable, dcQuery, nextOffset, dcRunId)
    } catch (e) {
      setDcDeleteError(e instanceof Error ? e.message : String(e))
    } finally {
      setDcDeleting(false)
    }
  }

  function copyRecord(row: Record<string, string>): void {
    const text = JSON.stringify(row, null, 2)
    try {
      const clip = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
      if (clip?.writeText) {
        void clip.writeText(text).then(
          () => onToast?.('已复制记录 JSON'),
          () => onToast?.('复制失败：剪贴板不可用', true),
        )
        return
      }
    } catch {
      // 落到下面的统一失败提示
    }
    onToast?.('复制失败：当前环境不支持剪贴板', true)
  }

  function renderStateCard(): ReactNode {
    if (queryState === 'loading') {
      return (
        <div className="fw2-dc-state fw2-dc-loading" role="status" aria-live="polite">
          <DcIcon name="refresh" size={18} />
          <span>正在读取数据…</span>
        </div>
      )
    }
    if (queryState === 'error') {
      return (
        <div className="fw2-dc-state fw2-dc-error" role="alert">
          <DcIcon name="warn" size={20} />
          <strong>读取数据中心失败</strong>
          <p>{loadError || '未知错误'}</p>
          <button
            type="button"
            className="fw2-mon-btn"
            onClick={() => void refreshDataCenter(dcTable, dcQuery, dcOffset, dcRunId)}
          >
            重试
          </button>
        </div>
      )
    }
    if (queryState === 'idle') {
      return (
        <div className="fw2-empty-card fw2-dc-empty">
          <strong>未连接本机宿主</strong>
          <p>当前无法读取本地 SQLite 数据仓库。</p>
        </div>
      )
    }
    return null
  }

  const updatedLabel =
    refreshedAtMs != null
      ? `更新于 ${formatLocalDateTime(refreshedAtMs)}`
      : queryState === 'loading'
        ? '正在读取…'
        : queryState === 'error'
          ? '读取失败'
          : '尚未更新'

  return (
    <div className="fw2-subview fw2-mon fw2-dc fw2-dc-v2" role="region" aria-label="SQLite数据中心">
      <header className="fw2-md-head fw2-dc-head">
        <div className="fw2-dc-head-left">
          <h2 className="fw2-md-title fw2-dc-title">全局数据概览</h2>
          <span
            className="fw2-dc-updated"
            aria-live="polite"
            data-dc-updated={refreshedAtMs != null ? 'true' : 'false'}
            title={refreshedAtMs != null ? formatLocalDateTime(refreshedAtMs) : undefined}
          >
            {updatedLabel}
          </span>
        </div>
        <div className="fw2-dc-head-ctl">
          <button
            type="button"
            className="fw2-dc-iconbtn"
            aria-label="刷新数据中心"
            title="刷新"
            disabled={!invokeHost || queryState === 'loading'}
            onClick={() => void refreshDataCenter(dcTable, dcQuery, dcOffset, dcRunId)}
          >
            <DcIcon name="refresh" size={18} />
          </button>
          <button
            type="button"
            className="fw2-dc-collapse"
            aria-expanded={overviewOpen}
            aria-controls="fw2-dc-overview"
            onClick={() => setOverviewOpen(open => !open)}
          >
            <Icon icon={overviewOpen ? ChevronUp : ChevronDown} size={17} className="fw2-mon-ico" />
            {overviewOpen ? '收起' : '展开'}
          </button>
        </div>
      </header>

      {overviewOpen && (
        <DataCenterOverview
          overview={overview}
          state={queryState}
          tableCount={ready ? tables.length : null}
        />
      )}

      <div className="fw2-dc-main">
        <div className="fw2-dc-scope-row">
          <div className="fw2-dc-scope">
            <span className="fw2-dc-scope-logo" aria-hidden="true">
              <DcIcon name="database" size={22} />
            </span>
            <div className="fw2-dc-scope-copy">
              <span className="fw2-dc-scope-kicker" title="仓库按数据集名称存储，不映射到任务">
                数据表 · 来源：本地 SQLite 数据仓库
              </span>
              <span className="fw2-mon-selectbox fw2-dc-table-select">
                <select
                  aria-label="数据中心数据表"
                  value={activeTable}
                  disabled={!invokeHost || tables.length === 0}
                  onChange={e => changeTable(e.target.value)}
                >
                  {tables.length === 0 ? (
                    <option value="">
                      {queryState === 'error'
                        ? '读取失败'
                        : queryState === 'loading'
                          ? '正在读取数据表…'
                          : '暂无已入库数据表'}
                    </option>
                  ) : (
                    tables.map(t => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))
                  )}
                </select>
                <DcIcon name="chev-down" size={14} />
              </span>
            </div>
          </div>

          <div className="fw2-dc-tabs" role="tablist" aria-label="数据中心视图">
            {TABS.map((tab, index) => (
              <button
                key={tab.id}
                ref={el => {
                  tabRefs.current[tab.id] = el
                }}
                type="button"
                role="tab"
                id={`fw2-dc-tab-${tab.id}`}
                className="fw2-dc-tab"
                aria-selected={activeTab === tab.id}
                aria-controls={`fw2-dc-panel-${tab.id}`}
                tabIndex={activeTab === tab.id ? 0 : -1}
                onClick={() => switchTab(tab.id)}
                onKeyDown={e => handleTabKeyDown(e, index)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="fw2-dc-scope-actions">
            <section className="fw2-dc-local-samples" aria-label="本地样本工具">
              <JsonShapePreview />
            </section>
            <button
              type="button"
              className="fw2-mon-btn fw2-dc-export-btn"
              disabled={!!exportDisabledReason}
              title={exportDisabledReason || '导出当前显示页（通过本机目录选择框新建独立导出文件夹）'}
              onClick={openExportDialog}
            >
              <DcIcon name="export" size={18} />
              导出当前页
            </button>
          </div>
        </div>

        {activeTab === 'data' && (
          <div className="fw2-dc-toolbar" role="group" aria-label="数据筛选与列控制">
            {dcSelected.length > 0 ? (
              <div className="fw2-dc-batch" role="group" aria-label="已选记录操作">
                <span className="fw2-dc-batch-count">
                  已选 <strong>{dcSelected.length}</strong> 条
                </span>
                <button
                  type="button"
                  className="fw2-mon-btn fw2-dc-delete-btn"
                  onClick={() => {
                    setDcDeleteError('')
                    setPendingDelete([...dcSelected])
                  }}
                >
                  删除选中
                </button>
                <button type="button" className="fw2-mon-link" onClick={() => setDcSelected([])}>
                  取消选择
                </button>
              </div>
            ) : (
              <div className="fw2-dc-filters">
                <span className="fw2-mon-search fw2-dc-search" role="search">
                  <button
                    type="button"
                    className="fw2-dc-search-go"
                    aria-label="执行检索"
                    title="检索（Enter）"
                    disabled={!invokeHost || queryState === 'loading'}
                    onClick={runSearch}
                  >
                    <DcIcon name="search" size={18} />
                  </button>
                  <input
                    aria-label="数据中心全文检索"
                    placeholder="搜索当前表全部字段，按 Enter 检索…"
                    value={dcQueryInput}
                    onChange={e => setDcQueryInput(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') runSearch()
                    }}
                  />
                </span>
                <span className="fw2-mon-selectbox fw2-dc-batch-box">
                  <select
                    className="fw2-mon-select fw2-dc-batch-select"
                    aria-label="数据中心批次筛选"
                    value={dcRunId != null ? String(dcRunId) : ''}
                    disabled={!ready || tableRuns.length === 0}
                    onChange={e => changeBatchFilter(e.target.value)}
                  >
                    <option value="">{tableRuns.length === 0 ? '暂无入库批次' : '全部批次'}</option>
                    {tableRuns.map(run => (
                      <option key={run.run_id} value={run.run_id}>
                        {`#${run.run_id} · ${formatLocalStamp(run.ingested_at)}${run.workflow_name ? ` · ${run.workflow_name}` : ''}`}
                      </option>
                    ))}
                  </select>
                  <DcIcon name="chev-down" size={14} />
                </span>
                {filterActive && (
                  <span className="fw2-dc-filter-state">
                    <span className="fw2-dc-filter-chip">
                      {dcRunId != null ? `批次 #${dcRunId}` : ''}
                      {dcRunId != null && dcQuery ? ' + ' : ''}
                      {dcQuery
                        ? `搜索“${dcQuery.length > 18 ? `${dcQuery.slice(0, 18)}…` : dcQuery}”`
                        : ''}
                    </span>
                    <button type="button" className="fw2-mon-link" onClick={clearFilters}>
                      清除筛选
                    </button>
                  </span>
                )}
              </div>
            )}

            <div className="fw2-dc-colpick" ref={colPickerRef}>
              <button
                type="button"
                className="fw2-mon-btn fw2-dc-tool-btn"
                aria-haspopup="dialog"
                aria-expanded={colPickerOpen}
                aria-controls="fw2-dc-colpop"
                disabled={!ready || userCols.length === 0}
                onClick={() => setColPickerOpen(open => !open)}
              >
                <DcIcon name="columns" size={18} />
                显示列 ({visibleUserCols.length}/{userCols.length})
              </button>
              {colPickerOpen && (
                <div id="fw2-dc-colpop" className="fw2-dc-colpop" role="dialog" aria-label="显示列">
                  <div className="fw2-dc-colpop-head">
                    <strong>显示列</strong>
                    <button
                      type="button"
                      className="fw2-mon-link"
                      onClick={() => setHiddenCols([])}
                    >
                      全部显示
                    </button>
                  </div>
                  <div className="fw2-dc-colpop-list">
                    {userCols.map(col => (
                      <label key={col} className="fw2-dc-colpop-item">
                        <input
                          type="checkbox"
                          checked={!hiddenCols.includes(col)}
                          onChange={e => toggleColumn(col, e.target.checked)}
                        />
                        <span title={col}>{col}</span>
                      </label>
                    ))}
                  </div>
                  {metaCols.length > 0 && (
                    <p className="fw2-dc-colpop-note">
                      系统元字段（{metaCols.length} 个）仅在记录详情中显示。
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {activeTab === 'data' && (
          <div
            id="fw2-dc-panel-data"
            role="tabpanel"
            aria-labelledby="fw2-dc-tab-data"
            className="fw2-dc-data-body"
          >
            <div className="fw2-dc-table-wrap">
              {renderStateCard()}
              {ready && rows.length === 0 && (
                <div className="fw2-empty-card fw2-dc-empty">
                  <strong>{filterActive ? '没有匹配的数据记录' : '暂无已入库采集数据'}</strong>
                  <p>
                    {filterActive
                      ? dcQuery.trim()
                        ? `当前表里没找到包含「${dcQuery.trim()}」的记录，换个关键词或点「清除筛选」查看全部。`
                        : '当前批次里没有可显示的记录，换一个批次或点「清除筛选」查看全部。'
                      : '在「新建爬虫」创建并运行一次采集后，结果会自动去重入库至本地 SQLite 仓库。'}
                  </p>
                  {filterActive && (
                    <button type="button" className="fw2-mon-btn" onClick={clearFilters}>
                      清除筛选
                    </button>
                  )}
                </div>
              )}
              {ready && rows.length > 0 && (
                <table className="fw2-dc-table" aria-label="数据明细表格">
                  <thead>
                    <tr>
                      <th className="fw2-dc-check">
                        <input
                          type="checkbox"
                          aria-label="全选当前页记录"
                          checked={allPageSelected}
                          ref={el => {
                            if (el) el.indeterminate = somePageSelected && !allPageSelected
                          }}
                          disabled={pageHashes.length === 0}
                          onChange={e => toggleAllOnPage(e.target.checked)}
                        />
                      </th>
                      <th className="fw2-dc-idx">#</th>
                      {visibleUserCols.map(col => (
                        <th key={col} title={col}>
                          {col}
                        </th>
                      ))}
                      {visibleUserCols.length === 0 && (
                        <th className="fw2-dc-hidden-hint">已隐藏全部业务字段</th>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row, index) => {
                      const rowHash = rowHashOf(row)
                      return (
                        <tr
                          key={`${rowHash || 'row'}-${dcOffset + index}`}
                          data-selected={selectedIdx === index ? 'true' : 'false'}
                          tabIndex={0}
                          onClick={() => setSelectedRow(index)}
                          onKeyDown={e => {
                            if (e.target !== e.currentTarget) return
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              setSelectedRow(index)
                            }
                          }}
                        >
                          <td className="fw2-dc-check" onClick={e => e.stopPropagation()}>
                            <input
                              type="checkbox"
                              aria-label={`选择记录 #${dcOffset + index + 1}`}
                              checked={rowHash ? dcSelected.includes(rowHash) : false}
                              disabled={!rowHash}
                              onClick={e => e.stopPropagation()}
                              onChange={e => toggleRowSelection(rowHash, e.target.checked)}
                            />
                          </td>
                          <td className="fw2-dc-idx">{dcOffset + index + 1}</td>
                          <DataCells row={row} columns={visibleUserCols} />
                          {visibleUserCols.length === 0 && (
                            <td className="fw2-dc-cell-empty">
                              请在「显示列」中勾选需要查看的字段
                            </td>
                          )}
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              )}
            </div>

            {selectedIdx != null && selectedRecord && (
              <aside className="fw2-dc-detail" aria-label="记录详情">
                <div className="fw2-dc-detail-head">
                  <div className="fw2-dc-detail-title">
                    <strong>记录 #{dcOffset + selectedIdx + 1}</strong>
                    <span>
                      {activeTable || '—'} · {allCols.length} 个字段
                    </span>
                  </div>
                  <div className="fw2-dc-detail-ops">
                    <button
                      type="button"
                      className="fw2-mon-btn fw2-dc-copy"
                      onClick={() => copyRecord(selectedRecord)}
                    >
                      <DcIcon name="copy" size={14} />
                      复制 JSON
                    </button>
                    <button
                      type="button"
                      className="fw2-mon-page-arrow"
                      aria-label="关闭记录详情"
                      onClick={() => setSelectedRow(null)}
                    >
                      <DcIcon name="close" size={16} />
                    </button>
                  </div>
                </div>
                <div className="fw2-dc-detail-body">
                  {detailCols.map(col => {
                    const value = String(selectedRecord[col] ?? '')
                    return (
                      <div
                        className="fw2-dc-field"
                        key={col}
                        data-meta={col.startsWith('_') ? 'true' : 'false'}
                      >
                        <span className="fw2-dc-field-key">{col}</span>
                        <span className="fw2-dc-field-val" data-empty={value ? 'false' : 'true'}>
                          {value || '—'}
                        </span>
                      </div>
                    )
                  })}
                </div>
              </aside>
            )}
          </div>
        )}

        {activeTab === 'data' && (
          <div className="fw2-mon-pager fw2-dc-pager" aria-label="数据中心分页控制">
            <span className="fw2-mon-pager-total">
              {!ready
                ? queryState === 'loading'
                  ? '正在读取…'
                  : queryState === 'error'
                    ? '读取失败 · 共 — 条'
                    : '共 — 条'
                : filterActive
                  ? `筛选出 ${formatCount(filteredTotal ?? 0)} 条（表内共 ${totalRows == null ? '—' : formatCount(totalRows)} 条） · 第 ${curPage} / ${totalPages} 页 · 查询耗时 ${queryMs == null ? '—' : `${queryMs} ms`}`
                  : `共 ${filteredTotal == null ? '—' : formatCount(filteredTotal)} 条 · 第 ${curPage} / ${totalPages} 页 · 查询耗时 ${queryMs == null ? '—' : `${queryMs} ms`}`}
            </span>
            <div className="fw2-mon-pager-ctl">
              <button
                type="button"
                className="fw2-mon-page-arrow"
                aria-label="上一页"
                disabled={!ready || dcOffset <= 0}
                onClick={() => goPage(curPage - 1)}
              >
                <DcIcon name="chev-left" size={16} />
                <span className="fw2-sr">上一页</span>
              </button>
              {pageNumbers.map(page => (
                <button
                  key={page}
                  type="button"
                  className="fw2-mon-page-num"
                  data-active={curPage === page}
                  disabled={!ready}
                  onClick={() => goPage(page)}
                >
                  {page}
                </button>
              ))}
              <button
                type="button"
                className="fw2-mon-page-arrow"
                aria-label="下一页"
                disabled={!ready || filteredTotal == null || dcOffset + pageSize >= effectiveFiltered}
                onClick={() => goPage(curPage + 1)}
              >
                <DcIcon name="chev-right" size={16} />
                <span className="fw2-sr">下一页</span>
              </button>
              {totalPages > 1 && (
                <>
                  <input
                    className="fw2-mon-page-jump"
                    aria-label="数据中心跳页输入"
                    value={jumpInput}
                    disabled={!ready}
                    onChange={e => setJumpInput(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') jumpToPage()
                    }}
                  />
                  <span className="fw2-mon-page-unit">页</span>
                  <button
                    type="button"
                    className="fw2-mon-page-go"
                    disabled={!ready}
                    onClick={jumpToPage}
                  >
                    跳转
                  </button>
                </>
              )}
            </div>
          </div>
        )}

        {activeTab === 'batches' && (
          <div
            id="fw2-dc-panel-batches"
            role="tabpanel"
            aria-labelledby="fw2-dc-tab-batches"
            className="fw2-dc-tab-body"
          >
            {renderStateCard()}
            {ready && (
              <>
                <div className="fw2-dc-tab-head">
                  <div className="fw2-dc-tab-title">
                    <strong>批次记录</strong>
                    <span>当前数据表：{activeTable || '—'}</span>
                  </div>
                  <p className="fw2-dc-tab-note">
                    接口仅返回最近 60 批入库记录；此处仅列出属于当前数据表的 {tableRuns.length}{' '}
                    批（按批次倒序），不代表完整历史。
                  </p>
                </div>
                {tableRuns.length === 0 ? (
                  <div className="fw2-empty-card fw2-dc-tab-empty">
                    <strong>尚无当前数据表的入库批次</strong>
                    <p>
                      仅展示接口最近 60 批入库窗口内的当前数据表批次；窗口之外或尚未入库的批次不会显示在这里。
                    </p>
                  </div>
                ) : (
                  <div className="fw2-dc-subtable-wrap">
                    <table className="fw2-dc-table fw2-dc-subtable" aria-label="批次记录表格">
                      <thead>
                        <tr>
                          <th>批次</th>
                          <th>入库时间</th>
                          <th>来源 / 工作流</th>
                          <th className="fw2-dc-num">接收</th>
                          <th className="fw2-dc-num">写入</th>
                          <th className="fw2-dc-num">新增</th>
                          <th className="fw2-dc-num">更新</th>
                          <th className="fw2-dc-num">未变</th>
                          <th className="fw2-dc-num">批内重复率</th>
                          <th>操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {tableRuns.map(run => {
                          const dup = batchDuplicateOfRun(run)
                          const countText = (value: unknown): string =>
                            isNonNegInt(value) ? formatCount(value) : '—'
                          return (
                            <tr
                              key={run.run_id}
                              data-active={dcRunId === run.run_id ? 'true' : 'false'}
                            >
                              <td className="fw2-dc-mono">#{run.run_id}</td>
                              <td>{formatLocalStamp(run.ingested_at)}</td>
                              <td>
                                <span
                                  className="fw2-dc-cell"
                                  title={run.workflow_name || run.source_url || ''}
                                >
                                  {run.workflow_name || '—'}
                                </span>
                              </td>
                              <td className="fw2-dc-num">{countText(run.rows_received)}</td>
                              <td className="fw2-dc-num">{countText(run.rows_upserted)}</td>
                              <td className="fw2-dc-num fw2-dc-num-new">{countText(run.new_count)}</td>
                              <td className="fw2-dc-num fw2-dc-num-upd">{countText(run.changed_count)}</td>
                              <td
                                className="fw2-dc-num"
                                title="内容未变的已存在行，不等同于重复行"
                              >
                                {countText(run.same_count)}
                              </td>
                              <td
                                className="fw2-dc-num"
                                title={
                                  dup.valid
                                    ? `(接收 ${dup.received} − 写入 ${dup.upserted}) / 接收 ${dup.received}`
                                    : dup.reason
                                }
                              >
                                {dup.valid && dup.ratePercent != null
                                  ? formatRatePercent(dup.ratePercent)
                                  : '—'}
                              </td>
                              <td>
                                <button
                                  type="button"
                                  className="fw2-mon-btn fw2-dc-row-btn"
                                  onClick={() => viewRun(run.run_id)}
                                >
                                  查看该批次记录
                                </button>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
                <div className="fw2-dc-tab-foot">
                  <span>
                    最近 60 批窗口 · 当前表 {tableRuns.length} 批
                  </span>
                  <span>不提供完整历史或跨表汇总</span>
                </div>
              </>
            )}
          </div>
        )}

        {activeTab === 'fields' && (
          <div
            id="fw2-dc-panel-fields"
            role="tabpanel"
            aria-labelledby="fw2-dc-tab-fields"
            className="fw2-dc-tab-body"
          >
            {renderStateCard()}
            {ready && (
              <>
                <div className="fw2-dc-tab-head">
                  <div className="fw2-dc-tab-title">
                    <strong>字段结构</strong>
                    <span>
                      当前数据表：{activeTable || '—'} · {allCols.length} 个字段（业务字段{' '}
                      {userCols.length} · 系统元字段 {metaCols.length}）
                    </span>
                  </div>
                  <p className="fw2-dc-tab-note">
                    字段来自当前查询结果；接口未返回列类型与全表空值统计，类型和空值率不做推断。
                  </p>
                </div>
                {allCols.length === 0 ? (
                  <div className="fw2-empty-card fw2-dc-tab-empty">
                    <strong>当前数据表暂无字段信息</strong>
                    <p>接口未返回字段列表。</p>
                  </div>
                ) : (
                  <div className="fw2-dc-subtable-wrap">
                    <table className="fw2-dc-table fw2-dc-subtable" aria-label="字段结构表格">
                      <thead>
                        <tr>
                          <th>字段名</th>
                          <th>类别</th>
                          <th>类型</th>
                          <th>全表空值率</th>
                          <th>明细显示</th>
                        </tr>
                      </thead>
                      <tbody>
                        {allCols.map(col => {
                          const meta = col.startsWith('_')
                          const visible = !hiddenCols.includes(col)
                          return (
                            <tr key={col}>
                              <td className="fw2-dc-mono">{col}</td>
                              <td>{meta ? '系统元字段' : '业务字段'}</td>
                              <td title="接口未返回列类型元数据">—</td>
                              <td title="接口未返回全表空值统计">—</td>
                              <td>
                                {meta ? (
                                  <span className="fw2-dc-muted">仅记录详情显示</span>
                                ) : (
                                  <label className="fw2-dc-field-toggle">
                                    <input
                                      type="checkbox"
                                      checked={visible}
                                      aria-label={`显示字段 ${col}`}
                                      onChange={e => toggleColumn(col, e.target.checked)}
                                    />
                                    <span>{visible ? '显示' : '隐藏'}</span>
                                  </label>
                                )}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
                <div className="fw2-dc-tab-foot">
                  <span>
                    共 {allCols.length} 个字段 · 业务字段 {userCols.length} · 系统元字段 {metaCols.length}
                  </span>
                  <span>类型与全表空值率未提供，不做推断</span>
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {pendingDelete && (
        <div
          className="fw2-modal-backdrop"
          role="presentation"
          onClick={e => {
            if (e.target === e.currentTarget && !dcDeleting) {
              setPendingDelete(null)
              setDcDeleteError('')
            }
          }}
        >
          <div
            className="fw2-modal-card fw2-confirm-modal"
            role="dialog"
            aria-modal="true"
            aria-label="删除数据记录确认框"
          >
            <div className="fw2-confirm-top">
              <span className="fw2-confirm-icon" aria-hidden="true">
                <DcIcon name="warn" size={18} />
              </span>
              <div className="fw2-confirm-copy">
                <strong className="fw2-confirm-title">确认删除记录？</strong>
                <p className="fw2-confirm-text">
                  确定从「{activeTable || '当前表'}」永久删除选中的 {pendingDelete.length} 条记录？
                </p>
                <p className="fw2-confirm-hint">
                  删除后记录会从本地 SQLite 数据仓库永久移除，无法恢复；入库批次历史不会回滚。
                </p>
              </div>
            </div>
            {dcDeleteError && <p role="alert">{dcDeleteError}</p>}
            <div className="fw2-confirm-actions">
              <button
                type="button"
                disabled={dcDeleting}
                onClick={() => {
                  setPendingDelete(null)
                  setDcDeleteError('')
                }}
              >
                取消
              </button>
              <button
                type="button"
                className="fw2-danger"
                disabled={dcDeleting}
                onClick={() => void confirmDeleteRows()}
              >
                {dcDeleting ? '删除中…' : '确认删除'}
              </button>
            </div>
          </div>
        </div>
      )}

      <DataCenterExportDialog
        key={exportOpen ? 'export-open' : 'export-closed'}
        open={exportOpen}
        snapshot={exportSnapshot}
        invokeHost={invokeHost}
        onClose={closeExportDialog}
        onToast={onToast}
      />
    </div>
  )
}