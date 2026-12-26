import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react'
import { X } from 'lucide-react'
import { Icon } from '../Icon'
import { Button, Dialog, EmptyState, IconButton } from '../primitives'
import './CodeCanvasEntry.css'
import {
  CODE_TASK_IMPORT_COMMAND,
  codeTaskListArgs,
  parseCodeTaskList,
  sanitizeHostText,
  type CodeTaskImportInvoker,
  type CodeTaskListRow,
} from './CodeTaskImportProtocol'
import { CodeTaskFlowDialog } from './CodeTaskFlow'
import { CodeTaskImportDialog } from './CodeTaskImportDialog'

type LoadStatus = 'loading' | 'ready' | 'error' | 'unavailable'

type FlowTarget = {
  task: CodeTaskListRow
  trigger: HTMLElement
}

type CodeCanvasPickerDialogProps = {
  invokeHost?: CodeTaskImportInvoker
  returnFocusTarget?: HTMLElement | null
  onClose: () => void
  onCodeTasksChange?: (rows: CodeTaskListRow[]) => void
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * OS-ENTRY-01 selector dialog. It reads the registered code-task list straight
 * from the desktop host (never from the filtered/paginated task table), reuses
 * the existing registration and static-canvas dialogs, and never executes code.
 */
export function CodeCanvasPickerDialog({
  invokeHost,
  returnFocusTarget,
  onClose,
  onCodeTasksChange,
}: CodeCanvasPickerDialogProps) {
  const [status, setStatus] = useState<LoadStatus>(() => (invokeHost ? 'loading' : 'unavailable'))
  const [rows, setRows] = useState<CodeTaskListRow[]>([])
  const [errorText, setErrorText] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [importOpen, setImportOpen] = useState(false)
  const [flowTarget, setFlowTarget] = useState<FlowTarget | null>(null)

  const aliveRef = useRef(true)
  const seqRef = useRef(0)
  const dialogRef = useRef<HTMLDialogElement | null>(null)
  const returnFocusRef = useRef<Element | null>(null)
  const wasImportOpenRef = useRef(false)
  const onCloseRef = useRef(onClose)
  const onCodeTasksChangeRef = useRef(onCodeTasksChange)
  const invokeHostRef = useRef(invokeHost)
  const importOpenRef = useRef(importOpen)
  const flowOpenRef = useRef(Boolean(flowTarget))
  onCloseRef.current = onClose
  onCodeTasksChangeRef.current = onCodeTasksChange
  invokeHostRef.current = invokeHost
  importOpenRef.current = importOpen
  flowOpenRef.current = Boolean(flowTarget)

  useEffect(() => {
    aliveRef.current = true
    returnFocusRef.current = returnFocusTarget ?? document.activeElement
    dialogRef.current?.querySelector<HTMLElement>('button')?.focus()
    return () => {
      aliveRef.current = false
      seqRef.current += 1
      const previous = returnFocusRef.current
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
    // Focus restoration targets the element that opened the selector for its lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const host = invokeHost
    if (!host) {
      setStatus('unavailable')
      setRows([])
      setErrorText('')
      return
    }
    const seq = ++seqRef.current
    setStatus('loading')
    setErrorText('')
    void Promise.resolve()
      .then(() => host(CODE_TASK_IMPORT_COMMAND, codeTaskListArgs()))
      .then(raw => {
        if (!aliveRef.current || seqRef.current !== seq) return
        const parsed = parseCodeTaskList(raw)
        if (!parsed) {
          setStatus('error')
          setErrorText('宿主返回了无法识别的任务列表，未显示任何推测结果。')
          return
        }
        setRows(parsed)
        setStatus('ready')
        onCodeTasksChangeRef.current?.(parsed)
      })
      .catch(caught => {
        if (!aliveRef.current || seqRef.current !== seq) return
        setStatus('error')
        const detail = caught instanceof Error ? caught.message : typeof caught === 'string' ? caught : ''
        const clean = sanitizeHostText(detail, 160)
        setErrorText(clean ? `读取已登记代码任务失败：${clean}` : '读取已登记代码任务失败，未显示任何推测结果。')
      })
  }, [invokeHost, attempt])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
      if (importOpenRef.current || flowOpenRef.current) return
      event.preventDefault()
      onCloseRef.current()
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [])

  useEffect(() => {
    if (wasImportOpenRef.current && !importOpen) {
      const firstItem = dialogRef.current?.querySelector<HTMLElement>('.os-entry-item-open')
      const fallback = dialogRef.current?.querySelector<HTMLElement>('.os-dialog-head button')
      ;(firstItem ?? fallback)?.focus()
    }
    wasImportOpenRef.current = importOpen
  }, [importOpen])

  async function refreshAfterImport(): Promise<boolean> {
    const host = invokeHostRef.current
    if (!host) return false
    const seq = ++seqRef.current
    try {
      const raw = await host(CODE_TASK_IMPORT_COMMAND, codeTaskListArgs())
      if (!aliveRef.current || seqRef.current !== seq) return false
      const parsed = parseCodeTaskList(raw)
      if (!parsed) {
        setStatus('error')
        setErrorText('宿主返回了无法识别的任务列表，未显示任何推测结果。')
        return false
      }
      setRows(parsed)
      setStatus('ready')
      setErrorText('')
      onCodeTasksChangeRef.current?.(parsed)
      return true
    } catch {
      if (aliveRef.current && seqRef.current === seq) {
        setStatus('error')
        setErrorText('刷新已登记代码任务失败，未显示任何推测结果。')
      }
      return false
    }
  }

  function handleDialogKeyDown(event: ReactKeyboardEvent<HTMLDialogElement>): void {
    if (event.key !== 'Tab' || importOpen || flowTarget) return
    const dialog = dialogRef.current
    if (!dialog) return
    const focusables = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
      element =>
        !element.hasAttribute('hidden') &&
        element.getAttribute('aria-hidden') !== 'true' &&
        !element.closest('[hidden]')
    )
    if (focusables.length === 0) {
      event.preventDefault()
      return
    }
    const first = focusables[0]!
    const last = focusables[focusables.length - 1]!
    const active = document.activeElement
    if (event.shiftKey) {
      if (active === first || !dialog.contains(active)) {
        event.preventDefault()
        last.focus()
      }
    } else if (active === last || !dialog.contains(active)) {
      event.preventDefault()
      first.focus()
    }
  }

  function handleBackdropClick(event: ReactMouseEvent<HTMLDivElement>): void {
    if (event.target !== event.currentTarget) return
    if (importOpen || flowTarget) return
    onClose()
  }

  const footerNote =
    status === 'ready' && rows.length > 0
      ? `共 ${rows.length} 个已登记代码任务 · 只读展示，不执行代码`
      : '只读展示 · 不执行代码'

  return (
    <div className="os-entry-backdrop" onClick={handleBackdropClick}>
      <Dialog
        ref={dialogRef}
        open
        className="os-entry-dialog"
        aria-label="代码画布"
        aria-modal="true"
        onKeyDown={handleDialogKeyDown}
        title="代码画布"
        headerActions={
          <IconButton aria-label="关闭代码画布" title="关闭代码画布" onClick={onClose}>
            <Icon icon={X} size={16} />
          </IconButton>
        }
        footer={
          <div className="os-entry-foot">
            <span className="os-entry-foot-note">{footerNote}</span>
            <div className="os-entry-foot-actions">
              {status === 'ready' && rows.length > 0 && (
                <Button
                  type="button"
                  variant="secondary"
                  className="os-entry-import-btn fw2-mon-btn"
                  onClick={() => setImportOpen(true)}
                >
                  导入代码
                </Button>
              )}
              <Button
                type="button"
                variant="secondary"
                className="os-entry-close-btn fw2-mon-btn"
                onClick={onClose}
              >
                关闭
              </Button>
            </div>
          </div>
        }
      >
        <div className="os-entry-content">
          <p className="os-entry-lead">
            选择已登记的代码任务，打开只读的静态代码流程画布；不显示普通任务，不执行任何代码。
          </p>

          {status === 'loading' && (
            <p className="os-entry-state" role="status">
              正在读取已登记代码任务…
            </p>
          )}

          {status === 'unavailable' && (
            <div className="os-entry-alert" role="alert">
              <strong>未连接桌面宿主</strong>
              <span>当前环境无法读取本机已登记的代码任务。代码画布不会使用浏览器存储伪造任务，也不会执行代码。</span>
            </div>
          )}

          {status === 'error' && (
            <div className="os-entry-error" role="alert">
              <strong>读取已登记代码任务失败</strong>
              <span>{errorText || '未显示任何推测结果。'}</span>
              <div className="os-entry-error-actions">
                <Button
                  type="button"
                  variant="secondary"
                  className="os-entry-retry-btn fw2-mon-btn"
                  onClick={() => setAttempt(value => value + 1)}
                >
                  重试
                </Button>
              </div>
            </div>
          )}

          {status === 'ready' && rows.length === 0 && (
            <EmptyState
              title="还没有已登记的代码任务"
              description="导入本地代码项目并确认登记后，即可在这里选择任务查看真实静态代码画布。导入只登记，不安装依赖，也不执行任何代码。"
              actions={
                <Button
                  type="button"
                  variant="primary"
                  className="os-entry-import-btn fw2-mon-btn fw2-mon-cta"
                  onClick={() => setImportOpen(true)}
                >
                  导入代码
                </Button>
              }
            />
          )}

          {status === 'ready' && rows.length > 0 && (
            <ul className="os-entry-list" aria-label="已登记代码任务">
              {rows.map(task => (
                <li key={task.codeTaskId} className="os-entry-item">
                  <div className="os-entry-item-main">
                    <span className="os-entry-item-name" title={task.displayName}>
                      {task.displayName}
                    </span>
                    <span className="os-entry-item-meta">
                      {`版本 ${task.versionLabel || '未标注'} · 候选 ${task.candidateCount} · 运行未开放`}
                    </span>
                  </div>
                  <Button
                    type="button"
                    variant="secondary"
                    className="os-entry-item-open fw2-mon-btn"
                    aria-label={`查看代码画布：${task.displayName}`}
                    title={`查看 ${task.displayName} 的静态代码画布（不执行代码）`}
                    onClick={event => setFlowTarget({ task, trigger: event.currentTarget })}
                  >
                    查看代码画布
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Dialog>

      {importOpen && invokeHost && (
        <CodeTaskImportDialog
          invokeHost={invokeHost}
          onClose={() => setImportOpen(false)}
          onRefreshTasks={refreshAfterImport}
        />
      )}

      {flowTarget && invokeHost && (
        <CodeTaskFlowDialog
          codeTaskId={flowTarget.task.codeTaskId}
          displayName={flowTarget.task.displayName}
          versionLabel={flowTarget.task.versionLabel}
          invokeHost={invokeHost}
          onClose={() => setFlowTarget(null)}
          returnFocusTarget={flowTarget.trigger}
        />
      )}
    </div>
  )
}