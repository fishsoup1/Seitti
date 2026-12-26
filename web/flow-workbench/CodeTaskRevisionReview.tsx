import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CODE_TASK_IMPORT_COMMAND, sanitizeHostText } from './CodeTaskImportProtocol'
import {
  CODE_TASK_REVISION_REVIEW_MAX_PAGE,
  codeTaskRevisionReviewArgs,
  codeTaskRevisionReviewErrorMessage,
  parseCodeTaskRevisionReview,
  type CodeTaskRevisionReviewInvoker,
  type CodeTaskRevisionReviewPage,
  type RevisionReviewCandidate,
} from './CodeTaskRevisionReviewProtocol'
import './CodeTaskRevisionReview.css'

type RevisionReviewDialogProps = {
  codeTaskId: string
  displayName: string
  versionLabel: string
  candidateCount: number
  invokeHost: CodeTaskRevisionReviewInvoker
  onClose: () => void
  returnFocusTarget?: HTMLElement | null
}

type LoadState =
  | { key: string; phase: 'loading' }
  | { key: string; phase: 'ready'; data: CodeTaskRevisionReviewPage }
  | { key: string; phase: 'error'; message: string }

function CandidateRow({ candidate }: { candidate: RevisionReviewCandidate }) {
  return (
    <div className="fw2-revrev-item" data-verifiable={candidate.verifiable ? 'true' : 'false'}>
      <div className="fw2-revrev-item-head">
        <strong className="fw2-revrev-label">{candidate.versionLabel}</strong>
        <span
          className="fw2-revrev-badge"
          data-tone={candidate.verifiable ? 'neutral' : 'warn'}
        >
          {candidate.verifiable ? '已校验' : '无法核验'}
        </span>
      </div>
      {candidate.verifiable ? (
        <>
          <div className="fw2-revrev-meta">
            文件 {candidate.fileCount} 个 · {candidate.totalBytes} 字节 · 摘要{' '}
            {candidate.digestShort}
          </div>
          <div className="fw2-revrev-diff">
            新增 {candidate.added} · 删除 {candidate.deleted} · 修改 {candidate.modified}
          </div>
        </>
      ) : (
        <div className="fw2-revrev-meta">该候选包或登记记录不一致，未计算差异。</div>
      )}
    </div>
  )
}

function ReviewContent({
  data,
  rowCandidateCount,
}: {
  data: CodeTaskRevisionReviewPage
  rowCandidateCount: number
}) {
  const countNote =
    rowCandidateCount === data.totalCandidates
      ? `任务行候选数 ${rowCandidateCount} 仅统计可核验项；登记候选共 ${data.totalCandidates} 条。`
      : `任务行候选数 ${rowCandidateCount} 仅统计可核验项；登记候选共 ${data.totalCandidates} 条（差异包含无法核验项）。`
  return (
    <>
      <section className="fw2-revrev-section" aria-label="当前登记版本">
        <div className="fw2-revrev-item-head">
          <div className="fw2-revrev-label-wrap">
            <span className="fw2-revrev-kicker">当前登记版本</span>
            <strong className="fw2-revrev-label">{data.current.versionLabel}</strong>
          </div>
          <span className="fw2-revrev-badge" data-tone="neutral">
            已校验
          </span>
        </div>
        <div className="fw2-revrev-meta">
          文件 {data.current.fileCount} 个 · {data.current.totalBytes} 字节 · 摘要{' '}
          {data.current.digestShort}
        </div>
      </section>

      <section className="fw2-revrev-section" aria-label="候选版本">
        <div className="fw2-revrev-item-head">
          <div className="fw2-revrev-label-wrap">
            <span className="fw2-revrev-kicker">候选版本</span>
            <span className="fw2-revrev-meta">仅候选 · 未审阅</span>
          </div>
          <span className="fw2-revrev-badge" data-tone="neutral">
            本页 {data.candidates.length} 条
          </span>
        </div>
        {data.candidates.length === 0 ? (
          <p className="fw2-revrev-note">暂无候选版本。</p>
        ) : (
          <div className="fw2-revrev-candidates">
            {data.candidates.map(candidate => (
              <CandidateRow key={candidate.revisionId} candidate={candidate} />
            ))}
          </div>
        )}
      </section>

      <p className="fw2-revrev-note">
        增删改按包内全部文件（含清单文件）的实际内容摘要比较；修改包含同长度不同字节的改动。
      </p>
      <p className="fw2-revrev-note">{countNote}</p>
    </>
  )
}

export function CodeTaskRevisionReviewDialog({
  codeTaskId,
  displayName,
  versionLabel,
  candidateCount,
  invokeHost,
  onClose,
  returnFocusTarget,
}: RevisionReviewDialogProps) {
  const [page, setPage] = useState(1)
  const [attempt, setAttempt] = useState(0)
  const stateKey = `${codeTaskId}:${page}:${attempt}`
  const [state, setState] = useState<LoadState>({
    key: `${codeTaskId}:1:0`,
    phase: 'loading',
  })
  const aliveRef = useRef(true)
  const requestSeqRef = useRef(0)
  const firstButtonRef = useRef<HTMLButtonElement | null>(null)
  const cardRef = useRef<HTMLDivElement | null>(null)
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
      if (event.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onCloseRef.current()
        return
      }
      if (event.key !== 'Tab') return
      const card = cardRef.current
      if (!card) return
      const focusable = Array.from(
        card.querySelectorAll<HTMLElement>('button:not([disabled])')
      ).filter(element => !element.hasAttribute('hidden'))
      if (focusable.length === 0) {
        event.preventDefault()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (!first || !last) {
        event.preventDefault()
        return
      }
      const active = document.activeElement
      if (event.shiftKey) {
        if (active === first || !card.contains(active)) {
          event.preventDefault()
          last.focus()
        }
      } else if (active === last || !card.contains(active)) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [])

  useEffect(() => {
    const seq = requestSeqRef.current + 1
    requestSeqRef.current = seq
    const key = `${codeTaskId}:${page}:${attempt}`
    setState({ key, phase: 'loading' })
    let args: ReturnType<typeof codeTaskRevisionReviewArgs>
    try {
      args = codeTaskRevisionReviewArgs(codeTaskId, page)
    } catch (caught) {
      setState({ key, phase: 'error', message: codeTaskRevisionReviewErrorMessage(caught) })
      return
    }
    let cancelled = false
    void Promise.resolve()
      .then(() => invokeHostRef.current(CODE_TASK_IMPORT_COMMAND, args))
      .then(
        raw => {
          if (cancelled || !aliveRef.current || requestSeqRef.current !== seq) return
          const parsed = parseCodeTaskRevisionReview(raw, codeTaskId, page)
          if (!parsed) {
            setState({
              key,
              phase: 'error',
              message: '返回的版本核对结果无法识别，请稍后重试。',
            })
            return
          }
          setState({ key, phase: 'ready', data: parsed })
        },
        caught => {
          if (cancelled || !aliveRef.current || requestSeqRef.current !== seq) return
          setState({ key, phase: 'error', message: codeTaskRevisionReviewErrorMessage(caught) })
        }
      )
    return () => {
      cancelled = true
    }
  }, [codeTaskId, page, attempt])

  // Never render a previous task/page/refresh state while the current request loads.
  const current: LoadState =
    state.key === stateKey ? state : { key: stateKey, phase: 'loading' }
  const safeName = sanitizeHostText(displayName, 200) || '未命名任务'
  const safeVersion = sanitizeHostText(versionLabel, 120) || '未标注'
  const rowCandidateCount =
    Number.isSafeInteger(candidateCount) && candidateCount >= 0 ? candidateCount : 0

  return createPortal(
    <div
      className="fw2 fw2-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="版本与候选核对"
      aria-labelledby={titleId}
      onClick={event => {
        if (event.target === event.currentTarget) onCloseRef.current()
      }}
    >
      <div ref={cardRef} className="fw2-modal-card fw2-revrev-card">
        <div className="fw2-pane-head">
          <strong id={titleId} className="fw2-revrev-title">
            版本与候选核对
          </strong>
          <button
            ref={firstButtonRef}
            type="button"
            aria-label="关闭版本与候选核对"
            title="关闭"
            onClick={() => onCloseRef.current()}
          >
            ×
          </button>
        </div>
        <div className="fw2-pane-body fw2-revrev-body" aria-live="polite">
          <div className="fw2-revrev-ident">
            <span className="fw2-revrev-name" title={safeName}>
              {safeName}
            </span>
            <span className="fw2-revrev-version">任务行版本 {safeVersion}</span>
          </div>
          <p className="fw2-revrev-scope">
            仅供静态核对 · 不切换当前版本 · 未开放运行
          </p>
          <p className="fw2-revrev-note">
            候选均为仅候选、未审阅版本；静态内容差异不代表审核通过或可运行。
          </p>

          {current.phase === 'loading' && (
            <p className="fw2-revrev-note" role="status">
              正在读取版本记录…
            </p>
          )}

          {current.phase === 'error' && (
            <>
              <div className="fw2-issue" data-level="error" role="alert">
                {current.message}
              </div>
              <div className="fw2-revrev-error-actions">
                <button type="button" onClick={() => setAttempt(value => value + 1)}>
                  重试
                </button>
                {page > 1 && (
                  <button type="button" onClick={() => setPage(1)}>
                    回到第一页
                  </button>
                )}
              </div>
            </>
          )}

          {current.phase === 'ready' && (
            <ReviewContent data={current.data} rowCandidateCount={rowCandidateCount} />
          )}

          <div className="fw2-revrev-footer">
            {current.phase === 'ready' && current.data.totalCandidates > 0 && (
              <div className="fw2-revrev-pager">
                <button
                  type="button"
                  disabled={page <= 1}
                  onClick={() => setPage(value => Math.max(1, value - 1))}
                >
                  上一页
                </button>
                <span className="fw2-revrev-page">
                  第 {current.data.page} / {current.data.totalPages} 页 · 共{' '}
                  {current.data.totalCandidates} 条候选
                </span>
                <button
                  type="button"
                  disabled={
                    page >= current.data.totalPages || page >= CODE_TASK_REVISION_REVIEW_MAX_PAGE
                  }
                  onClick={() => setPage(value => value + 1)}
                >
                  下一页
                </button>
              </div>
            )}
            {current.phase === 'ready' && current.data.totalCandidates === 0 && (
              <span className="fw2-revrev-page">第 1 页 · 共 0 条候选</span>
            )}
            <div className="fw2-revrev-actions">
              <button type="button" onClick={() => setAttempt(value => value + 1)}>
                刷新
              </button>
              <button type="button" onClick={() => onCloseRef.current()}>
                关闭
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body
  )
}