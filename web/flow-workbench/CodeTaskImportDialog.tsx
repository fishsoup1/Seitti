import { useEffect, useMemo, useRef, useState } from 'react'
import {
  CODE_CONFIRM_STATUS_LABEL,
  CODE_REVIEW_STATUS_LABEL,
  CODE_TASK_IMPORT_COMMAND,
  codeTaskConfirmArgs,
  codeTaskDiscardArgs,
  codeTaskPickScanArgs,
  codeTaskReviewTone,
  parseConfirmResult,
  parsePickScanResult,
  sanitizeHostText,
  type CodeTaskConfirmResult,
  type CodeTaskImportInvoker,
  type CodeTaskImportMode,
  type CodeTaskListRow,
  type CodeTaskPickScanReview,
  type CodeTaskReviewItem,
  type CodeTaskReviewStatus,
} from './CodeTaskImportProtocol'
import './CodeTaskImport.css'
import { CodeTaskRunInfoDialog } from './CodeTaskRunInfo'
import { CodeTaskFlowDialog } from './CodeTaskFlow'
import { CodeTaskRevisionReviewDialog } from './CodeTaskRevisionReview'

type BusyState = 'pick-single' | 'pick-batch' | 'confirm' | null

export function CodeTaskTableRow({
  codeTask,
  invokeHost,
}: {
  codeTask: CodeTaskListRow
  invokeHost?: CodeTaskImportInvoker
}) {
  const [runInfoOpen, setRunInfoOpen] = useState(false)
  const [flowOpen, setFlowOpen] = useState(false)
  const [revisionOpen, setRevisionOpen] = useState(false)
  const nameButtonRef = useRef<HTMLButtonElement | null>(null)
  const flowButtonRef = useRef<HTMLButtonElement | null>(null)
  const revisionButtonRef = useRef<HTMLButtonElement | null>(null)
  const versionText = `版本 ${codeTask.versionLabel || '未标注'}`
  const candidateText = `候选 ${codeTask.candidateCount}`
  return (
    <tr data-row-kind="code">
      <td className="fw2-mon-col-check">
        <span className="fw2-code-dash" aria-label="代码任务不参与批量选择">—</span>
      </td>
      <td>
        <div className="fw2-mon-task fw2-code-task">
          <div className="fw2-code-task-line">
            {invokeHost ? (
              <button
                ref={nameButtonRef}
                type="button"
                className="fw2-mon-task-name fw2-code-task-name fw2-code-name-btn"
                title={`${codeTask.displayName}（查看运行条件）`}
                onClick={() => setRunInfoOpen(true)}
              >
                {codeTask.displayName}
              </button>
            ) : (
              <strong className="fw2-mon-task-name fw2-code-task-name" title={codeTask.displayName}>
                {codeTask.displayName}
              </strong>
            )}
            <span className="fw2-code-type">代码任务</span>
          </div>
          {invokeHost ? (
            <button
              ref={revisionButtonRef}
              type="button"
              className="fw2-code-hint fw2-code-rev-btn"
              data-action="open-revision-review"
              title={`${versionText} · ${candidateText}（查看版本与候选差异）`}
              aria-label={`${versionText}，${candidateText}，查看版本与候选差异`}
              onClick={() => setRevisionOpen(true)}
            >
              {versionText} · {candidateText}
            </button>
          ) : (
            <span className="fw2-code-hint" title={`${versionText} · ${candidateText}`}>
              {versionText} · {candidateText}
            </span>
          )}
        </div>
        {runInfoOpen && invokeHost && (
          <CodeTaskRunInfoDialog
            codeTaskId={codeTask.codeTaskId}
            displayName={codeTask.displayName}
            versionLabel={codeTask.versionLabel}
            invokeHost={invokeHost}
            returnFocusTarget={nameButtonRef.current}
            onClose={() => setRunInfoOpen(false)}
          />
        )}
        {flowOpen && invokeHost && (
          <CodeTaskFlowDialog
            codeTaskId={codeTask.codeTaskId}
            displayName={codeTask.displayName}
            versionLabel={codeTask.versionLabel}
            invokeHost={invokeHost}
            returnFocusTarget={flowButtonRef.current}
            onClose={() => setFlowOpen(false)}
          />
        )}
        {revisionOpen && invokeHost && (
          <CodeTaskRevisionReviewDialog
            key={codeTask.codeTaskId}
            codeTaskId={codeTask.codeTaskId}
            displayName={codeTask.displayName}
            versionLabel={codeTask.versionLabel}
            candidateCount={codeTask.candidateCount}
            invokeHost={invokeHost}
            returnFocusTarget={revisionButtonRef.current}
            onClose={() => setRevisionOpen(false)}
          />
        )}
      </td>
      <td className="fw2-mon-group">—</td>
      <td>
        <div className="fw2-code-status">
          <span className="fw2-mon-pill" data-tone="done">已登记·运行未开放</span>
          <span className="fw2-code-hint">未就绪</span>
        </div>
      </td>
      <td className="fw2-mon-num fw2-code-dash">—</td>
      <td className="fw2-mon-num fw2-code-dash" data-zero="true">—</td>
      <td className="fw2-mon-num fw2-code-dash">—</td>
      <td className="fw2-mon-time-cell fw2-code-dash">—</td>
      <td className="fw2-mon-time-cell fw2-code-dash">—</td>
      <td className="fw2-code-dash">
        {invokeHost ? (
          <button
            ref={flowButtonRef}
            type="button"
            className="fw2-code-flow-btn"
            data-action="open-code-flow"
            title={`${codeTask.displayName}（静态代码流程，未运行）`}
            onClick={() => setFlowOpen(true)}
          >
            代码流程
          </button>
        ) : (
          '—'
        )}
      </td>
    </tr>
  )
}

export function CodeTaskImportDialog({
  invokeHost,
  onClose,
  onRefreshTasks,
}: {
  invokeHost?: CodeTaskImportInvoker
  onClose: () => void
  onRefreshTasks: () => Promise<boolean>
}) {
  const [scan, setScan] = useState<CodeTaskPickScanReview | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [confirmResult, setConfirmResult] = useState<CodeTaskConfirmResult | null>(null)
  const [busy, setBusy] = useState<BusyState>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [refreshWarning, setRefreshWarning] = useState('')
  const firstButtonRef = useRef<HTMLButtonElement | null>(null)
  const returnFocusRef = useRef<Element | null>(null)
  const aliveRef = useRef(true)
  const discardedRef = useRef<string | null>(null)
  const scanRef = useRef<CodeTaskPickScanReview | null>(null)
  const confirmResultRef = useRef<CodeTaskConfirmResult | null>(null)
  const invokeHostRef = useRef(invokeHost)
  scanRef.current = scan
  confirmResultRef.current = confirmResult
  invokeHostRef.current = invokeHost

  function fireDiscard(scanId: string): void {
    const host = invokeHostRef.current
    if (!host || discardedRef.current === scanId) return
    discardedRef.current = scanId
    try {
      const result = host(CODE_TASK_IMPORT_COMMAND, codeTaskDiscardArgs(scanId))
      void Promise.resolve(result).catch(() => undefined)
    } catch {
      // Best-effort cleanup: a failed discard never becomes a local success state.
    }
  }

  useEffect(() => {
    aliveRef.current = true
    returnFocusRef.current = document.activeElement
    firstButtonRef.current?.focus()
    return () => {
      aliveRef.current = false
      const pendingScan = scanRef.current
      const outcome = confirmResultRef.current
      if (pendingScan && outcome?.status !== 'registered') fireDiscard(pendingScan.scanId)
      const previous = returnFocusRef.current
      if (previous instanceof HTMLElement) previous.focus()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const finalized = confirmResult?.status === 'registered'
  const readyItems = useMemo(
    () => (scan?.items ?? []).filter(item => item.status === 'ready'),
    [scan]
  )
  const selectedCount = readyItems.filter(item => selectedIds.has(item.itemId)).length
  const canConfirm = Boolean(scan && invokeHost && selectedCount > 0 && !busy && !finalized)
  const statusCounts = useMemo(() => {
    const counts: Record<CodeTaskReviewStatus, number> = {
      ready: 0,
      duplicate: 0,
      conflict: 0,
      unsupported: 0,
      invalid: 0,
    }
    for (const item of scan?.items ?? []) counts[item.status] += 1
    return counts
  }, [scan])

  async function handlePick(mode: CodeTaskImportMode): Promise<void> {
    if (!invokeHost || busy) return
    setBusy(mode === 'single' ? 'pick-single' : 'pick-batch')
    setError('')
    setNotice('')
    setRefreshWarning('')
    try {
      const raw = await invokeHost(CODE_TASK_IMPORT_COMMAND, codeTaskPickScanArgs(mode))
      if (!aliveRef.current) return
      const parsed = parsePickScanResult(raw)
      if (!parsed) throw new Error('宿主返回了无法识别的扫描结果，未显示任何待登记项。')
      if (parsed.status === 'cancelled') {
        setScan(null)
        setSelectedIds(new Set())
        setConfirmResult(null)
        setNotice('已取消选择，未登记任何任务。')
        return
      }
      setScan(parsed)
      setSelectedIds(new Set())
      setConfirmResult(null)
      setNotice('')
    } catch (caught) {
      if (aliveRef.current) {
        setError(sanitizeHostText(caught instanceof Error ? caught.message : String(caught), 200) || '目录读取失败，未登记任何任务。')
      }
    } finally {
      if (aliveRef.current) setBusy(null)
    }
  }

  function toggleItem(itemId: string): void {
    if (busy || finalized) return
    setSelectedIds(previous => {
      const next = new Set(previous)
      if (next.has(itemId)) next.delete(itemId)
      else next.add(itemId)
      return next
    })
  }

  function resetToPick(): void {
    if (busy) return
    if (scan) fireDiscard(scan.scanId)
    setScan(null)
    setSelectedIds(new Set())
    setConfirmResult(null)
    setError('')
    setNotice('')
    setRefreshWarning('')
  }

  function close(): void {
    if (busy) return
    if (scan && confirmResult?.status !== 'registered') fireDiscard(scan.scanId)
    onClose()
  }

  async function handleConfirm(): Promise<void> {
    if (!invokeHost || !scan || busy || finalized) return
    const itemIds = readyItems.filter(item => selectedIds.has(item.itemId)).map(item => item.itemId)
    if (itemIds.length === 0) return
    setBusy('confirm')
    setError('')
    setNotice('')
    setRefreshWarning('')
    try {
      const raw = await invokeHost(CODE_TASK_IMPORT_COMMAND, codeTaskConfirmArgs(scan.scanId, itemIds))
      if (!aliveRef.current) return
      const parsed = parseConfirmResult(raw)
      if (!parsed) throw new Error('宿主返回了无法识别的确认结果，未确认任何登记成功。')
      setConfirmResult(parsed)
      if (parsed.status === 'cancelled') {
        setNotice('宿主已取消确认，未登记任何任务。')
        return
      }
      const refreshed = await onRefreshTasks()
      if (!aliveRef.current) return
      if (!refreshed) setRefreshWarning('已收到确认结果，但刷新任务列表未获成功；没有显示推测结果，请稍后重试。')
    } catch (caught) {
      if (!aliveRef.current) return
      const refreshed = await onRefreshTasks()
      if (!aliveRef.current) return
      setError(sanitizeHostText(caught instanceof Error ? caught.message : String(caught), 200) || '确认未完成，未显示任何登记成功结果。')
      if (!refreshed) setRefreshWarning('刷新任务列表未获成功，请稍后重试。')
    } finally {
      if (aliveRef.current) setBusy(null)
    }
  }

  function renderResult(item: CodeTaskReviewItem) {
    const result = confirmResult?.items.find(entry => entry.itemId === item.itemId)
    if (result) {
      return (
        <span className="fw2-code-result" data-status={result.status}>
          {`确认结果：${CODE_CONFIRM_STATUS_LABEL[result.status]}${result.reason ? ` · ${result.reason}` : ''}`}
        </span>
      )
    }
    if (finalized && item.status === 'ready') {
      return <span className="fw2-code-item-meta">未提交</span>
    }
    return null
  }

  return (
    <div
      className="fw2-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="导入代码"
      onClick={event => {
        if (event.target === event.currentTarget) close()
      }}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          close()
        }
      }}
    >
      <div className="fw2-modal-card fw2-modal-wide">
        <div className="fw2-pane-head">
          <strong>导入代码</strong>
          <button ref={firstButtonRef} type="button" aria-label="关闭导入代码" title="关闭" onClick={close}>×</button>
        </div>
        <div className="fw2-pane-body fw2-code-dialog-body">
          <p className="fw2-code-lead">
            通过桌面宿主选择单个项目或批量目录并先审阅；不安装依赖、不执行脚本、不读取真实业务库。确认登记后代码任务保持运行未开放。
          </p>
          {!invokeHost && (
            <div className="fw2-issue" role="alert">
              当前环境未连接桌面宿主，导入代码不可用：无法打开本机目录选择器，也不会使用浏览器存储伪造登记。
            </div>
          )}
          {error && <div className="fw2-issue" data-level="error" role="alert">{error}</div>}
          {refreshWarning && <div className="fw2-issue" data-level="warning" role="alert">{refreshWarning}</div>}
          {notice && <p className="fw2-code-notice" role="status">{notice}</p>}
          {!scan ? (
            <>
              <div className="fw2-code-picker">
                <div className="fw2-code-pick-card">
                  <strong>单个项目</strong>
                  <span>选择一个静态项目目录，由宿主原生目录选择器读取并返回待审阅项。</span>
                  <button
                    type="button"
                    className="fw2-mon-btn"
                    disabled={!invokeHost || Boolean(busy)}
                    onClick={() => void handlePick('single')}
                  >
                    {busy === 'pick-single' ? '正在读取单个项目…' : '选择单个项目'}
                  </button>
                </div>
                <div className="fw2-code-pick-card">
                  <strong>批量目录</strong>
                  <span>选择包含多个项目的父目录，逐项审阅后仍由你决定登记哪些。</span>
                  <button
                    type="button"
                    className="fw2-mon-btn"
                    disabled={!invokeHost || Boolean(busy)}
                    onClick={() => void handlePick('batch')}
                  >
                    {busy === 'pick-batch' ? '正在读取批量目录…' : '选择批量目录'}
                  </button>
                </div>
              </div>
              <div className="fw2-modal-footer">
                <span className="fw2-code-count">{invokeHost ? '尚未选择目录，不会登记任何任务。' : '桌面宿主不可用。'}</span>
                <div className="fw2-code-footer-actions">
                  <button type="button" disabled={Boolean(busy)} onClick={close}>
                    {busy ? '处理中…' : '取消'}
                  </button>
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="fw2-code-summary">
                <span>
                  {`待登记 ${statusCounts.ready} · 重复 ${statusCounts.duplicate} · 冲突 ${statusCounts.conflict} · 不支持 ${statusCounts.unsupported} · 失败 ${statusCounts.invalid}`}
                </span>
                <span>{`已选择 ${selectedCount} 项待登记`}</span>
              </div>
              {scan.items.length === 0 ? (
                <p className="fw2-code-notice" role="status">所选目录未发现可导入的代码项目。</p>
              ) : (
                <ul className="fw2-code-list" aria-label="代码任务扫描结果">
                  {scan.items.map((item, index) => {
                    const label = item.name || item.taskId || item.itemId
                    const selectable = item.status === 'ready'
                    const checked = selectable && selectedIds.has(item.itemId)
                    const disabled = !selectable || Boolean(busy) || finalized
                    const inputId = `code-task-import-item-${index}`
                    const metaParts: string[] = []
                    if (item.taskId) metaParts.push(`ID ${sanitizeHostText(item.taskId)}`)
                    if (item.versionLabel) metaParts.push(`版本 ${item.versionLabel}`)
                    if (item.reason) metaParts.push(`原因：${item.reason}`)
                    return (
                      <li
                        key={`${item.itemId}:${index}`}
                        className="fw2-code-item"
                        data-status={item.status}
                        data-code-import-item={index}
                      >
                        <input
                          id={inputId}
                          type="checkbox"
                          checked={checked}
                          disabled={disabled}
                          aria-label={selectable ? `选择登记 ${label}` : `不可登记（${CODE_REVIEW_STATUS_LABEL[item.status]}）${label}`}
                          onChange={() => {
                            if (selectable && !finalized) toggleItem(item.itemId)
                          }}
                        />
                        <label htmlFor={inputId} className="fw2-code-item-main">
                          <span className="fw2-code-item-title">{label}</span>
                          <span className="fw2-code-item-meta">
                            {metaParts.length > 0 ? metaParts.join(' · ') : '未提供附加信息'}
                          </span>
                          {renderResult(item)}
                        </label>
                        <span className="fw2-code-tag" data-tone={codeTaskReviewTone(item.status)}>
                          {CODE_REVIEW_STATUS_LABEL[item.status]}
                        </span>
                      </li>
                    )
                  })}
                </ul>
              )}
              <div className="fw2-modal-footer">
                <span className="fw2-code-count">
                  {finalized ? '已收到宿主确认结果并按真实返回刷新任务列表。' : '默认不勾选；确认前不会登记，也不会运行任何代码。'}
                </span>
                <div className="fw2-code-footer-actions">
                  {!finalized && (
                    <button type="button" disabled={Boolean(busy)} onClick={resetToPick}>重新选择</button>
                  )}
                  {!finalized && (
                    <button type="button" disabled={Boolean(busy)} onClick={close}>取消</button>
                  )}
                  {!finalized ? (
                    <button type="button" className="fw2-primary" disabled={!canConfirm} onClick={() => void handleConfirm()}>
                      {busy === 'confirm' ? '正在确认…' : '确认登记'}
                    </button>
                  ) : (
                    <button type="button" className="fw2-primary" disabled={Boolean(busy)} onClick={close}>关闭</button>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}