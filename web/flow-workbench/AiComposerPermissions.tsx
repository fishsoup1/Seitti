import { useState } from 'react'
import type { KeyboardEvent } from 'react'
import { Lock, PenLine, ShieldCheck, ShieldOff } from 'lucide-react'
import { Icon } from '../Icon'
import { PERMISSION_MODE_LIST, getPermissionModeMeta } from './ai-composer-logic'
import type { PermissionMode } from './ai-composer-logic'

export function PermissionModeIcon({ mode }: { mode: PermissionMode }) {
  if (mode === 'approval-required') {
    // Supervised: ask before commands and file changes.
    return <Icon icon={Lock} />
  }
  if (mode === 'auto-accept-edits') {
    // Auto-accept edits: auto-approve edits, ask before other actions.
    return <Icon icon={PenLine} />
  }
  if (mode === 'auto') {
    // Auto: routine actions approved, risky ones still ask.
    return <Icon icon={ShieldCheck} />
  }
  // Full access: allow commands and edits without prompts.
  return <Icon icon={ShieldOff} />
}

/**
 * Exact port of t3code's `ComposerPermissionsSection` (`ComposerFooterControls.tsx:105-194`):
 * - Shared by BOTH `ModelPicker` footer (`PermissionsMenu`) AND bottom `ContextStrip` (`ComposerContextPermissions`).
 * - 4-segment horizontal icon radio bar with ArrowLeft / ArrowRight navigation.
 * - Hovering or focusing any segment live-previews its title + fixed 2-line description below without layout shift.
 */
export function ComposerPermissionsSection({
  permissionMode,
  onChange,
  onClose,
}: {
  permissionMode: PermissionMode
  onChange: (next: PermissionMode) => void
  onClose?: () => void
}) {
  const [previewMode, setPreviewMode] = useState<PermissionMode | null>(null)
  const shownMode = previewMode ?? permissionMode
  const shown = getPermissionModeMeta(shownMode)

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'))
    const idx = items.findIndex(el => el === document.activeElement)
    const next = items[idx + (event.key === 'ArrowRight' ? 1 : -1)]
    if (idx < 0 || !next) return
    event.preventDefault()
    event.stopPropagation()
    next.focus()
  }

  return (
    <div className="ai-perm-section" data-composer-permissions="true">
      <div className="ai-perm-heading">权限</div>
      <div
        role="radiogroup"
        aria-label="运行权限"
        className="ai-perm-seg-bar"
        onKeyDown={handleKeyDown}
      >
        {PERMISSION_MODE_LIST.map(opt => {
          const checked = opt.mode === permissionMode
          return (
            <button
              key={opt.mode}
              type="button"
              role="menuitemradio"
              aria-checked={checked}
              aria-label={opt.label}
              data-checked={checked || undefined}
              className="ai-perm-seg-btn"
              onPointerEnter={() => setPreviewMode(opt.mode)}
              onPointerLeave={() => setPreviewMode(null)}
              onFocus={() => setPreviewMode(opt.mode)}
              onBlur={() => setPreviewMode(null)}
              onClick={() => {
                if (opt.mode !== permissionMode) onChange(opt.mode)
                onClose?.()
              }}
            >
              <PermissionModeIcon mode={opt.mode} />
            </button>
          )
        })}
      </div>
      <div className="ai-perm-preview">
        <span className="ai-perm-preview-title" data-current={shownMode === permissionMode || undefined}>
          {shown.label}
        </span>
        <span className="ai-perm-preview-desc">{shown.description}</span>
      </div>
    </div>
  )
}
