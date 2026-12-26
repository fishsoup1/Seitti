import { useEffect, useRef, useState } from 'react'
import { Download, TriangleAlert } from 'lucide-react'
import { Icon } from '../Icon'
import { formatCount } from './pagination-utils'
import { projectM1ExportData } from './m1-export'
import { confirmedReceipt } from './file-export-receipt'
import {
  checkCurrentPageExportScope,
  csvFormulaGuardError,
  currentPageExportTaskName,
  type CurrentPageExportScope,
  type DataCenterExportFormat,
} from './datacenter-model'

type ConfirmedExportReceipt = NonNullable<ReturnType<typeof confirmedReceipt>>

type DataCenterExportDialogProps = {
  open: boolean
  snapshot: CurrentPageExportScope | null
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  onClose: () => void
  onToast?: (message: string, error?: boolean) => void
}

export function DataCenterExportDialog({
  open,
  snapshot,
  invokeHost,
  onClose,
  onToast,
}: DataCenterExportDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const busyRef = useRef(false)
  const [format, setFormat] = useState<DataCenterExportFormat>('csv')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [receipt, setReceipt] = useState<ConfirmedExportReceipt | null>(null)

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (open) {
      if (!dialog.open) {
        busyRef.current = false
        setFormat('csv')
        setBusy(false)
        setError('')
        setNotice('')
        setReceipt(null)
        dialog.showModal()
      }
    } else if (dialog.open) {
      dialog.close()
    }
  }, [open])

  const scopeCheck = checkCurrentPageExportScope(snapshot)
  const disabledReason = !invokeHost
    ? '未连接本机宿主'
    : !snapshot
      ? '当前没有可导出的数据表'
      : !scopeCheck.ok
        ? scopeCheck.reason
        : ''
  const canSubmit = !!invokeHost && !!snapshot && scopeCheck.ok && !busy && !receipt

  async function submitExport(): Promise<void> {
    if (!canSubmit || !invokeHost || !snapshot || !scopeCheck.ok || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError('')
    setNotice('')
    setReceipt(null)
    try {
      const columns = snapshot.columns
      let projected: ReturnType<typeof projectM1ExportData>
      try {
        projected = projectM1ExportData(snapshot.rows, columns, columns, { allowEmpty: false })
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
        return
      }
      if (projected.rows.length !== scopeCheck.count) {
        setError('当前页导出范围与快照不一致，未调用导出。')
        return
      }
      if (format === 'csv') {
        const guard = csvFormulaGuardError(projected)
        if (guard) {
          setError(guard)
          return
        }
      }
      const result = await invokeHost('flow_v2_m1_export', {
        format,
        taskName: currentPageExportTaskName(snapshot.tableName, snapshot.page),
        payload: projected,
        targetPath: null,
        includeBom: format === 'csv',
        allowEmpty: false,
        splitRows: scopeCheck.count,
      })
      let verified: ConfirmedExportReceipt | null
      try {
        verified = confirmedReceipt(result, format, scopeCheck.count, scopeCheck.count)
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
        return
      }
      if (!verified) {
        setNotice('已取消目录选择，未写入任何文件。')
        return
      }
      setReceipt(verified)
      onToast?.(`已导出当前页 ${formatCount(verified.rowsExported)} 条到独立导出文件夹`)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  const rowsCount = scopeCheck.ok ? scopeCheck.count : 0
  const columnsCount = scopeCheck.ok ? scopeCheck.columnCount : 0
  const rangeLabel = snapshot && scopeCheck.ok
    ? `表内第 ${snapshot.offset + 1}–${snapshot.offset + scopeCheck.count} 条`
    : '—'

  return (
    <dialog
      ref={dialogRef}
      className="fw2-dc-export-dialog"
      aria-label="导出当前页确认框"
      onCancel={e => {
        if (busy) e.preventDefault()
      }}
      onClose={() => {
        if (open) onClose()
      }}
    >
      <header className="fw2-dc-export-head">
        <div className="fw2-dc-export-title">
          <span className="fw2-dc-export-ico" aria-hidden="true">
            <Icon icon={Download} size={17} className="fw2-mon-ico" />
          </span>
          <div>
            <strong>导出当前页</strong>
            <span>通过本机目录选择框新建独立导出文件夹，写入单个分片文件与清单，不覆盖已有文件</span>
          </div>
        </div>
        <button
          type="button"
          className="fw2-dc-iconbtn"
          aria-label="关闭导出确认框"
          title="关闭"
          disabled={busy}
          onClick={onClose}
        >
          ×
        </button>
      </header>

      <div className="fw2-dc-export-body">
        <dl className="fw2-dc-export-scope">
          <div>
            <dt>当前数据表</dt>
            <dd>{snapshot?.tableName || '—'}</dd>
          </div>
          <div>
            <dt>导出范围</dt>
            <dd>
              当前页全部 {formatCount(rowsCount)} 条记录 · 第 {snapshot?.page ?? '—'} / {snapshot?.totalPages ?? '—'} 页
              {rowsCount > 0 ? `（${rangeLabel}）` : ''}
            </dd>
          </div>
          <div>
            <dt>业务列</dt>
            <dd>
              {columnsCount > 0
                ? `${columnsCount} 列：${snapshot?.columns.join('、')}`
                : '—'}
              <span className="fw2-dc-export-meta-note">（仅当前显示的业务列，按实际字段顺序；不含系统元字段）</span>
            </dd>
          </div>
          <div>
            <dt>当前筛选</dt>
            <dd>
              {snapshot
                ? snapshot.filterActive
                  ? [snapshot.runId != null ? `批次 #${snapshot.runId}` : '', snapshot.query ? `搜索“${snapshot.query}”` : ''].filter(Boolean).join(' + ')
                  : '未启用'
                : '—'}
            </dd>
          </div>
        </dl>

        <p className="fw2-dc-export-limitation" role="note">
          <Icon icon={TriangleAlert} size={15} className="fw2-mon-ico" />
          <span>
            只导出当前显示的这一页 {formatCount(rowsCount)} 条记录，不包含其他页，也不是整表导出；搜索、批次与分页范围保持不变。
            {snapshot && snapshot.selectedCount > 0
              ? ` 当前已勾选 ${snapshot.selectedCount} 条，本操作仍固定导出当前页全部 ${formatCount(rowsCount)} 条，不会改为仅选中或切换为整表。`
              : ''}
          </span>
        </p>

        <fieldset className="fw2-dc-export-format" disabled={busy || !!receipt}>
          <legend>导出格式</legend>
          <label className="fw2-dc-export-radio">
            <input
              type="radio"
              name="fw2-dc-export-format"
              value="csv"
              checked={format === 'csv'}
              onChange={() => {
                setFormat('csv')
                setError('')
                setNotice('')
              }}
            />
            <span>
              <strong>CSV</strong>
              <em>UTF-8 含 BOM，便于表格软件打开</em>
            </span>
          </label>
          <label className="fw2-dc-export-radio">
            <input
              type="radio"
              name="fw2-dc-export-format"
              value="json"
              checked={format === 'json'}
              onChange={() => {
                setFormat('json')
                setError('')
                setNotice('')
              }}
            />
            <span>
              <strong>JSON</strong>
              <em>保留原始文本值；CSV 含公式风险时请改用 JSON</em>
            </span>
          </label>
        </fieldset>

        <p className="fw2-dc-export-warn">
          点击「选择目录并导出当前页」后由系统目录选择框决定保存位置；后端会在所选目录下新建唯一的独立导出文件夹（
          <code>数据中心 {snapshot?.tableName || '数据表'} 第{snapshot?.page ?? 1}页-分片-…</code>
          ），写入 1 个 <code>part-0001.{format}</code> 与 <code>清单.json</code>。取消目录选择不会写入文件，也不会修改已有文件。导出任务名由系统按数据表与页码自动生成，无需输入任何路径。
        </p>

        {disabledReason && (
          <p className="fw2-dc-export-field-error" role="note" data-dc-export-disabled="true">
            {disabledReason}，导出已停用。
          </p>
        )}
        {error && (
          <p className="fw2-dc-export-error" role="alert">
            {error}
          </p>
        )}
        {notice && (
          <p className="fw2-dc-export-cancel" role="status" data-dc-export-cancel="true">
            {notice}
          </p>
        )}
        {receipt && (
          <div className="fw2-dc-export-ok" role="status" data-dc-export-receipt="confirmed">
            <strong>已确认写出 {formatCount(receipt.rowsExported)} 条 · 1 个 {format.toUpperCase()} 文件 + 清单.json</strong>
            <span>独立导出文件夹：{receipt.folderPath}</span>
            <span>清单文件：{receipt.savedPath}</span>
            <span>{receipt.message}</span>
          </div>
        )}
      </div>

      <footer className="fw2-dc-export-foot">
        <button type="button" className="fw2-mon-btn" disabled={busy} onClick={onClose}>
          {receipt ? '关闭' : '取消'}
        </button>
        <button
          type="button"
          className="fw2-mon-btn fw2-mon-cta"
          disabled={!canSubmit}
          title={disabledReason || '选择父目录并导出当前页快照'}
          onClick={() => void submitExport()}
        >
          {busy ? '正在选择目录并导出…' : '选择目录并导出当前页'}
        </button>
      </footer>
    </dialog>
  )
}