import { useEffect, useRef } from 'react'
import { TriangleAlert } from 'lucide-react'
import { Icon } from '../Icon'
import { useDialogFocusTrap } from './useDialogFocusTrap'

type TaskDeleteConfirmDialogProps = {
  label: string
  nativeHost: boolean
  error: string
  deleting: boolean
  onCancel: () => void
  onConfirm: () => void
}

export function TaskDeleteConfirmDialog({
  label,
  nativeHost,
  error,
  deleting,
  onCancel,
  onConfirm,
}: TaskDeleteConfirmDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  useDialogFocusTrap(dialogRef, cancelRef)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      if (!deleting) onCancel()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [deleting, onCancel])

  useEffect(() => {
    if (deleting) dialogRef.current?.focus({ preventScroll: true })
  }, [deleting])

  return (
    <div
      className="fw2-modal-backdrop"
      role="presentation"
      onMouseDown={e => {
        if (e.target === e.currentTarget && deleting) e.preventDefault()
      }}
      onClick={e => {
        if (e.target === e.currentTarget && !deleting) onCancel()
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="fw2-modal-card fw2-confirm-modal"
        role="dialog"
        aria-modal="true"
        aria-label="删除任务确认框"
      >
        <div className="fw2-confirm-top">
          <span className="fw2-confirm-icon" aria-hidden="true"><Icon icon={TriangleAlert} size={18} /></span>
          <div className="fw2-confirm-copy">
            <strong className="fw2-confirm-title">确认删除任务？</strong>
            <p className="fw2-confirm-text">确定删除「{label}」？</p>
            <p className="fw2-confirm-hint">
              {nativeHost
                ? '只移入本机回收站；不删除采集历史。已启用计划的任务请先停用，可在 设置 → 回收站 恢复。'
                : '移入本机浏览器的回收站，30 天内可在 设置 → 回收站 恢复。'}
            </p>
          </div>
        </div>
        {error && <p role="alert">{error}</p>}
        <div className="fw2-confirm-actions">
          <button ref={cancelRef} type="button" disabled={deleting} onClick={onCancel}>取消</button>
          <button type="button" className="fw2-danger" disabled={deleting} onClick={onConfirm}>
            {deleting ? '删除中…' : '确认删除'}
          </button>
        </div>
      </div>
    </div>
  )
}