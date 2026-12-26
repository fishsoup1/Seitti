import type { ReactNode } from 'react'
import { Undo2 } from 'lucide-react'
import { Icon } from '../Icon'

export function SettingsSection({
  id,
  title,
  headerAction,
  hideTitle = false,
  children,
}: {
  id?: string
  title: string
  headerAction?: ReactNode
  hideTitle?: boolean
  children: ReactNode
}) {
  return (
    <section id={id} className="t3s-section" aria-label={title} tabIndex={id ? -1 : undefined}>
      {!hideTitle && (
        <div className="t3s-section-head">
          <div className="t3s-section-titles">
            <h2>{title}</h2>
          </div>
          {headerAction && <div className="t3s-section-action">{headerAction}</div>}
        </div>
      )}
      <div className="t3s-group">{children}</div>
    </section>
  )
}

export function SettingsRow({
  id,
  title,
  status,
  resetAction,
  control,
  children,
}: {
  id?: string
  title: ReactNode
  status?: ReactNode
  resetAction?: ReactNode
  control?: ReactNode
  children?: ReactNode
}) {
  return (
    <div id={id} className="t3s-row" tabIndex={id ? -1 : undefined}>
      <div className="t3s-row-main">
        <div className="t3s-row-copy">
          <div className="t3s-row-title">
            <h3>{title}</h3>
            {resetAction}
          </div>
          {status && <div className="t3s-row-status">{status}</div>}
        </div>
        {control && <div className="t3s-row-control">{control}</div>}
      </div>
      {children && <div className="t3s-row-extra">{children}</div>}
    </div>
  )
}

export function SettingSwitch({
  checked,
  label,
  disabled = false,
  onToggle,
}: {
  checked: boolean
  label: string
  disabled?: boolean
  onToggle: (next: boolean) => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className="t3s-switch"
      onClick={() => onToggle(!checked)}
    >
      <span className="t3s-switch-thumb" aria-hidden="true" />
    </button>
  )
}

export function SettingResetButton({
  ariaLabel,
  onClick,
}: {
  ariaLabel: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className="t3s-reset-btn"
      aria-label={ariaLabel}
      title="恢复默认"
      onClick={e => {
        e.stopPropagation()
        onClick()
      }}
    >
      <Icon icon={Undo2} />
    </button>
  )
}

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ')
}

export type SettingsBadgeTone = 'neutral' | 'ok' | 'warn' | 'bad' | 'brand'

export function SettingsBadge({
  tone = 'neutral',
  dot = false,
  title,
  className,
  children,
}: {
  tone?: SettingsBadgeTone
  dot?: boolean
  title?: string
  className?: string
  children: ReactNode
}) {
  return (
    <span className={cx('t3s-badge', className)} data-tone={tone} title={title}>
      {dot && <span className="t3s-badge-dot" aria-hidden="true" />}
      {children}
    </span>
  )
}

export type SettingsBannerTone = 'info' | 'ok' | 'warn' | 'bad'

export function SettingsBanner({
  tone = 'info',
  role,
  className,
  children,
}: {
  tone?: SettingsBannerTone
  role?: 'status' | 'alert'
  className?: string
  children: ReactNode
}) {
  return (
    <div
      className={cx('t3s-banner', className)}
      data-tone={tone}
      role={role ?? (tone === 'bad' ? 'alert' : 'status')}
    >
      {children}
    </div>
  )
}

export function SettingsSubpanel({
  id,
  ariaLabel,
  title,
  headerAction,
  className,
  children,
}: {
  id?: string
  ariaLabel?: string
  title?: ReactNode
  headerAction?: ReactNode
  className?: string
  children: ReactNode
}) {
  const hasHead = title !== undefined || headerAction !== undefined
  return (
    <div id={id} className={cx('t3s-subpanel', className)} aria-label={ariaLabel} tabIndex={id ? -1 : undefined}>
      {hasHead && (
        <div className="t3s-subpanel-head">
          <div className="t3s-subpanel-titles">
            {title !== undefined && <strong>{title}</strong>}
          </div>
          {headerAction && <div className="t3s-subpanel-action">{headerAction}</div>}
        </div>
      )}
      {children}
    </div>
  )
}

export function SettingsEmpty({
  icon,
  title,
  action,
  inline = false,
  role,
}: {
  icon?: ReactNode
  title: ReactNode
  action?: ReactNode
  inline?: boolean
  role?: string
}) {
  return (
    <div className={cx('t3s-empty', inline && 't3s-empty-inline')} role={role}>
      {icon && <span className="t3s-empty-icon" aria-hidden="true">{icon}</span>}
      <strong>{title}</strong>
      {action && <div className="t3s-empty-action">{action}</div>}
    </div>
  )
}
