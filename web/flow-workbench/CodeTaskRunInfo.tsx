import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { sanitizeHostText } from './CodeTaskImportProtocol'
import {
  CODE_RUN_REVIEW_REASON,
  CODE_TASK_RUN_INFO_COMMAND,
  codeTaskRunInfoArgs,
  describeRuntimeGaps,
  parseCodeTaskRunInfo,
  type CodeTaskRunInfo,
  type CodeTaskRunInfoInvoker,
} from './CodeTaskRunInfoProtocol'
import './CodeTaskRunInfo.css'

type RunInfoDialogProps = {
  codeTaskId: string
  displayName: string
  versionLabel?: string
  invokeHost: CodeTaskRunInfoInvoker
  onClose: () => void
  returnFocusTarget?: HTMLElement | null
}

type LoadState =
  | { phase: 'loading'; codeTaskId: string }
  | { phase: 'ready'; codeTaskId: string; info: CodeTaskRunInfo }
  | { phase: 'error'; codeTaskId: string; message: string }

function reviewTone(state: CodeTaskRunInfo['contentReview']['state']): 'neutral' | 'warn' {
  if (state === 'not_reviewed' || state === 'archive_integrity_failed') return 'warn'
  return 'neutral'
}

function errorMessage(caught: unknown): string {
  if (caught instanceof Error && caught.message.startsWith('代码任务标识无效')) {
    return '这个代码任务的标识无效，未读取运行条件。'
  }
  const code = sanitizeHostText(caught instanceof Error ? caught.message : String(caught), 120)
  if (code === 'store-busy') return '本机任务库正忙，请稍后重试。'
  if (code === 'store-unavailable') return '本机任务库暂不可用，请稍后重试。'
  if (code === 'invalid-code-task-id') return '这个代码任务的标识无效，未读取运行条件。'
  if (code === 'host-untrusted-source') return '当前窗口未通过校验，已拒绝这次查看请求。'
  if (code === 'host-invalid-request') return '这次查看请求未被接受，请重试。'
  return '读取运行条件失败，请稍后重试。'
}

function RunConditions({ info }: { info: CodeTaskRunInfo }) {
  const review = info.contentReview
  const gaps = describeRuntimeGaps(info.executor)
  return (
    <div className="fw2-runinfo-section">
      <div className="fw2-runinfo-row">
        <span className="fw2-runinfo-row-label">代码审核</span>
        <span className="fw2-runinfo-row-value" data-tone={reviewTone(review.state)}>
          {CODE_RUN_REVIEW_REASON[review.state]}
        </span>
      </div>
      <div className="fw2-runinfo-row">
        <span className="fw2-runinfo-row-label">本机环境</span>
        <span
          className="fw2-runinfo-row-value"
          data-tone={gaps === '未发现缺项' ? 'neutral' : 'warn'}
        >
          {gaps}
        </span>
      </div>
    </div>
  )
}

export function CodeTaskRunInfoDialog({
  codeTaskId,
  displayName,
  versionLabel,
  invokeHost,
  onClose,
  returnFocusTarget,
}: RunInfoDialogProps) {
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<LoadState>({ phase: 'loading', codeTaskId })
  const aliveRef = useRef(true)
  const requestSeqRef = useRef(0)
  const firstButtonRef = useRef<HTMLButtonElement | null>(null)
  const returnFocusRef = useRef<Element | null>(null)
  const invokeHostRef = useRef(invokeHost)
  const onCloseRef = useRef(onClose)
  const titleId = useId()
  invokeHostRef.current = invokeHost
  onCloseRef.current = onClose

  useEffect(() => {
    aliveRef.current = true
    returnFocusRef.current = returnFocusTarget ?? document.activeElement
    firstButtonRef.current?.focus()
    return () => {
      aliveRef.current = false
      requestSeqRef.current += 1
      const previous = returnFocusRef.current
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
    // Focus restoration targets the element that opened this dialog for its lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
      event.stopPropagation()
      onCloseRef.current()
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [])

  useEffect(() => {
    const seq = requestSeqRef.current + 1
    requestSeqRef.current = seq
    setState({ phase: 'loading', codeTaskId })
    let args: ReturnType<typeof codeTaskRunInfoArgs>
    try {
      args = codeTaskRunInfoArgs(codeTaskId)
    } catch (caught) {
      setState({ phase: 'error', codeTaskId, message: errorMessage(caught) })
      return
    }
    let cancelled = false
    void Promise.resolve()
      .then(() => invokeHostRef.current(CODE_TASK_RUN_INFO_COMMAND, args))
      .then(
        raw => {
          if (cancelled || !aliveRef.current || requestSeqRef.current !== seq) return
          const parsed = parseCodeTaskRunInfo(raw, codeTaskId)
          if (!parsed) {
            setState({
              phase: 'error',
              codeTaskId,
              message: '返回的运行条件无法识别，请稍后重试。',
            })
            return
          }
          setState({ phase: 'ready', codeTaskId, info: parsed })
        },
        caught => {
          if (cancelled || !aliveRef.current || requestSeqRef.current !== seq) return
          setState({ phase: 'error', codeTaskId, message: errorMessage(caught) })
        }
      )
    return () => {
      cancelled = true
    }
  }, [codeTaskId, attempt])

  // Never render a previous item's state while a switched codeTaskId is loading.
  const current: LoadState = state.codeTaskId === codeTaskId ? state : { phase: 'loading', codeTaskId }
  const safeName = sanitizeHostText(displayName, 200) || '未命名任务'
  const safeVersion = sanitizeHostText(versionLabel ?? '', 120) || '未标注'

  return createPortal(
    <div
      className="fw2 fw2-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="运行条件"
      aria-labelledby={titleId}
      onClick={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="fw2-modal-card fw2-runinfo-card">
        <div className="fw2-pane-head">
          <strong id={titleId} className="fw2-runinfo-title">
            运行条件
          </strong>
          <button
            ref={firstButtonRef}
            type="button"
            aria-label="关闭运行条件"
            title="关闭"
            onClick={onClose}
          >
            ×
          </button>
        </div>
        <div className="fw2-pane-body fw2-runinfo-body" aria-live="polite">
          <div className="fw2-runinfo-ident">
            <span className="fw2-runinfo-name" title={safeName}>
              {safeName}
            </span>
            <span className="fw2-runinfo-version">版本 {safeVersion}</span>
          </div>

          {current.phase === 'loading' && (
            <p className="fw2-runinfo-note" role="status">
              正在读取运行条件…
            </p>
          )}

          {current.phase === 'error' && (
            <>
              <div className="fw2-issue" data-level="error" role="alert">
                {current.message}
              </div>
              <div className="fw2-runinfo-error-actions">
                <button type="button" onClick={() => setAttempt(value => value + 1)}>
                  重试
                </button>
              </div>
            </>
          )}

          {current.phase === 'ready' && <RunConditions info={current.info} />}
        </div>
      </div>
    </div>,
    document.body
  )
}