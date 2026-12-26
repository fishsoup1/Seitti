import { useEffect, useId, useRef, useState } from 'react'
import type { ChangeEvent, FormEvent } from 'react'
import { TaskMonitorSiteIcon } from './TaskMonitorCard'
import {
  MAX_ICON_BYTES,
  MAX_ICON_DIMENSION,
  MIN_ICON_DIMENSION,
  SITE_TYPES,
  validateSelectedPng,
} from './TaskMonitorIdentity'
import type { SiteIdentityRecord, SiteType, ValidatedIcon } from './TaskMonitorIdentity'
import { useDialogFocusTrap } from './useDialogFocusTrap'

type Props = {
  taskName: string
  domain: string | null
  identityKey: string
  initial: SiteIdentityRecord
  onSave: (record: SiteIdentityRecord) => void | Promise<void>
  onClose: () => void
}

export function TaskMonitorSiteDialog({ taskName, domain, identityKey, initial, onSave, onClose }: Props) {
  const [type, setType] = useState<SiteType>(initial.type)
  const [icon, setIcon] = useState<ValidatedIcon | null>(initial.icon)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const titleId = useId()
  const selectRef = useRef<HTMLSelectElement | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  useDialogFocusTrap(dialogRef, selectRef)

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, onClose])

  async function onFileChange(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const input = event.currentTarget
    const file = input.files?.[0]
    if (!file) return
    setError('')
    if (file.type === 'image/svg+xml' || /\.svg$/i.test(file.name)) {
      setError('仅支持本地 PNG 图标，已拒绝 SVG、脚本或其他格式。')
      input.value = ''
      return
    }
    if (file.size === 0) {
      setError('请选择 PNG 图标文件。')
      input.value = ''
      return
    }
    if (file.size > MAX_ICON_BYTES) {
      setError(`PNG 图标不能超过 ${MAX_ICON_BYTES / 1024} KiB。`)
      input.value = ''
      return
    }
    try {
      const result = validateSelectedPng(await file.arrayBuffer())
      if (!result.ok) {
        setError(result.error)
        input.value = ''
        return
      }
      setIcon(result.icon)
      input.value = ''
    } catch {
      setError('读取本地 PNG 图标失败。')
      input.value = ''
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (busy) return
    setError('')
    setBusy(true)
    try {
      await onSave({ type, icon })
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : '站点标识保存失败。')
      setBusy(false)
    }
  }

  return (
    <div
      className="fw2-modal-backdrop tc-mon-site-backdrop"
      role="presentation"
      onClick={event => { if (event.target === event.currentTarget && !busy) onClose() }}
    >
      <div ref={dialogRef} tabIndex={-1} className="fw2-modal-card tc-mon-site-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <header className="tc-mon-site-head">
          <TaskMonitorSiteIcon iconDataUrl={icon?.dataUrl ?? null} large />
          <div className="tc-mon-site-heading">
            <h3 id={titleId}>站点标识编辑</h3>
            <p>{domain ?? '暂无可用域名'}</p>
            <p className="tc-mon-site-task">{taskName}</p>
          </div>
        </header>
        <form className="tc-mon-site-form" onSubmit={event => void submit(event)}>
          <label className="tc-mon-site-field">
            <span>站点类型</span>
            <select
              ref={selectRef}
              aria-label="站点类型"
              value={type}
              disabled={busy}
              onChange={event => setType(event.target.value as SiteType)}
            >
              {SITE_TYPES.map(option => <option key={option} value={option}>{option}</option>)}
            </select>
          </label>
          <div className="tc-mon-site-field">
            <span>站点图标</span>
            <p className="tc-mon-site-hint">仅支持本地 PNG · {MIN_ICON_DIMENSION}–{MAX_ICON_DIMENSION} px · 不超过 {MAX_ICON_BYTES / 1024} KiB；拒绝 SVG、脚本与远端链接。</p>
            <div className="tc-mon-site-file-row">
              <input
                type="file"
                accept="image/png,.png"
                aria-label="选择本地 PNG 图标"
                disabled={busy}
                onChange={event => void onFileChange(event)}
              />
              <button type="button" className="tc-mon-site-remove" disabled={!icon || busy} onClick={() => { setIcon(null); setError('') }}>
                移除图标
              </button>
            </div>
            <p className="tc-mon-site-hint">
              {icon ? `已选择 ${icon.width}×${icon.height} · ${(icon.bytes / 1024).toFixed(1)} KiB` : '未设置图标时显示地球图标。'}
            </p>
          </div>
          {error && <p className="tc-mon-site-error" role="alert">{error}</p>}
          <p className="tc-mon-site-note">
            {identityKey.startsWith('site:')
              ? '按站点保存：同一站点的任务共用此标识。'
              : '按原任务保存：无可用域名时不会与其他同名任务混用。'}
            仅写入本机存储，不访问该站点。
          </p>
          <footer className="tc-mon-site-actions">
            <button type="button" disabled={busy} onClick={onClose}>取消</button>
            <button type="submit" className="tc-mon-site-save" disabled={busy}>{busy ? '保存中…' : '保存站点标识'}</button>
          </footer>
        </form>
      </div>
    </div>
  )
}