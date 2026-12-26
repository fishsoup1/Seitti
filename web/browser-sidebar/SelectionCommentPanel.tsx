// S9-B1 independent, fully controlled selection-comment panel. It renders only what the trusted
// host passes in: no native calls, no network, no storage, no form submit and no inline styles.
import {useId} from 'react'
import './browser-sidebar-selection.css'
import {
  SELECTION_COMMENT_LABEL,
  SELECTION_COMMENT_MAX,
  SELECTION_COMMENT_PLACEHOLDER,
  SELECTION_COMMIT_TITLE,
  SELECTION_FALLBACK_NOTE,
  SELECTION_LIMITS_NOTE,
  SELECTION_MODE_LABEL,
  SELECTION_PANEL_ARIA_LABEL,
  SELECTION_STALE_MESSAGE,
  clampSelectionComment,
  selectionGeometryAttrs,
} from './browser-sidebar-selection.ts'
import type {
  SelectionCommentGeometry,
  SelectionPreview,
  SelectionTicket,
} from './browser-sidebar-selection.ts'

export type SelectionCommentStatus = {tone: 'neutral' | 'ok' | 'bad'; text: string}

export type SelectionCommentPanelProps = {
  preview: SelectionPreview | null
  ticket: SelectionTicket | null
  comment: string
  geometry: SelectionCommentGeometry | null
  canCommit: boolean
  busy?: boolean
  status?: SelectionCommentStatus | null
  onCommentChange: (comment: string) => void
  onCancel: () => void
  onConfirm: () => void
}

const CLOSE_LABEL = '关闭选区引用'
const COUNTER_HINT = '仅加入对话草稿，不会自动发送'
const CONFIRM_LABEL = '加入对话草稿'
const CONFIRM_BUSY_LABEL = '正在加入…'
const CANCEL_LABEL = '取消'

export function SelectionCommentPanel({
  preview,
  ticket,
  comment,
  geometry,
  canCommit,
  busy = false,
  status = null,
  onCommentChange,
  onCancel,
  onConfirm,
}: SelectionCommentPanelProps) {
  const inputId = useId()
  if (!preview || !ticket || !geometry) return null
  const clampedComment = clampSelectionComment(comment)
  const canConfirm = canCommit && !busy
  const geometryAttrs = selectionGeometryAttrs(geometry)
  return (
    <section
      className="os-sel-comment"
      role="dialog"
      aria-modal="false"
      aria-label={SELECTION_PANEL_ARIA_LABEL}
      data-selection-comment="true"
      data-sel-h={String(Math.max(0, Math.min(32000, Math.round(geometry.height))))}
      {...geometryAttrs}
    >
      <header className="os-sel-comment-head">
        <span className="os-sel-comment-mark" aria-hidden="true">
          已选
        </span>
        <h2 className="os-sel-comment-title">{SELECTION_MODE_LABEL}</h2>
        <button
          type="button"
          className="os-sel-comment-close"
          aria-label={CLOSE_LABEL}
          title={CLOSE_LABEL}
          onClick={onCancel}
        >
          ×
        </button>
      </header>
      <blockquote className="os-sel-comment-quote" data-selection-preview="true" aria-label="已选文字">
        {preview.text}
      </blockquote>
      <label className="os-sel-comment-label" htmlFor={inputId}>
        {SELECTION_COMMENT_LABEL}
      </label>
      <textarea
        id={inputId}
        className="os-sel-comment-input"
        data-selection-comment-input="true"
        value={clampedComment}
        maxLength={SELECTION_COMMENT_MAX}
        rows={3}
        placeholder={SELECTION_COMMENT_PLACEHOLDER}
        spellCheck={false}
        onChange={(event) => onCommentChange(clampSelectionComment(event.currentTarget.value))}
      />
      <div className="os-sel-comment-meta">
        <span className="os-sel-comment-count" data-selection-comment-count="true">
          {`${clampedComment.length}/${SELECTION_COMMENT_MAX}`}
        </span>
        <span className="os-sel-comment-hint">{COUNTER_HINT}</span>
      </div>
      {geometry.placement === 'fallback' ? (
        <p className="os-sel-comment-note" role="note">
          {SELECTION_FALLBACK_NOTE}
        </p>
      ) : null}
      {status && status.text ? (
        <p className="os-sel-comment-status" data-tone={status.tone} role="status" aria-live="polite">
          {status.text}
        </p>
      ) : null}
      <div className="os-sel-comment-actions">
        <button
          type="button"
          className="os-sel-comment-confirm"
          disabled={!canConfirm}
          title={canCommit ? SELECTION_COMMIT_TITLE : SELECTION_STALE_MESSAGE}
          onClick={() => {
            if (!canConfirm) return
            onConfirm()
          }}
        >
          {busy ? CONFIRM_BUSY_LABEL : CONFIRM_LABEL}
        </button>
        <button type="button" className="os-sel-comment-cancel" onClick={onCancel}>
          {CANCEL_LABEL}
        </button>
      </div>
      <p className="os-sel-comment-foot">{SELECTION_LIMITS_NOTE}</p>
    </section>
  )
}