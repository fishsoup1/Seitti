import type { ComposerSubmitKeyMode } from '../settings/device-settings'

export type ComposerKeyInput = {
  readonly key: string
  readonly ctrlKey?: boolean
  readonly metaKey?: boolean
  readonly altKey?: boolean
  readonly shiftKey?: boolean
  readonly repeat?: boolean
  readonly isComposing?: boolean
  readonly keyCode?: number
  readonly which?: number
  readonly menuOpen?: boolean
}

export type ComposerKeyDecision =
  | { readonly type: 'submit'; readonly preventDefault: true; readonly steer: boolean }
  | { readonly type: 'ignore'; readonly preventDefault: false }
  | {
      readonly type: 'menu-next' | 'menu-prev' | 'menu-select' | 'menu-dismiss'
      readonly preventDefault: true
    }
  | { readonly type: 'none'; readonly preventDefault: boolean }

export function isMacComposerPlatform(platform = ''): boolean {
  const value =
    platform ||
    (typeof navigator !== 'undefined' ? navigator.platform || navigator.userAgent : '')
  return /mac|iphone|ipad|ipod/i.test(value)
}

export function isComposerImeKeyEvent(event: ComposerKeyInput): boolean {
  return Boolean(
    event.isComposing ||
      event.keyCode === 229 ||
      event.which === 229 ||
      event.key === 'Process' ||
      event.key === 'Unidentified'
  )
}

export function formatComposerSubmitKeyLabel(
  mode: ComposerSubmitKeyMode,
  platform = ''
): string {
  if (mode === 'enter') return 'Enter'
  return isMacComposerPlatform(platform) ? '⌘+Enter' : 'Ctrl+Enter'
}

/** Explicit Ctrl/Cmd+click on the Send button keeps the existing steer/restart behavior. */
export function isComposerSteerModifier(event: {
  readonly ctrlKey?: boolean
  readonly metaKey?: boolean
}): boolean {
  return Boolean(event.ctrlKey || event.metaKey)
}

export function resolveComposerKeyDecision(
  event: ComposerKeyInput,
  mode: ComposerSubmitKeyMode,
  platform = ''
): ComposerKeyDecision {
  // IME candidate confirmation / navigation must never send or choose a slash/@ item.
  if (isComposerImeKeyEvent(event)) return { type: 'ignore', preventDefault: false }

  const menuOpen = Boolean(event.menuOpen)
  if (menuOpen && !event.altKey && !event.ctrlKey && !event.metaKey) {
    if (event.key === 'ArrowDown') return { type: 'menu-next', preventDefault: true }
    if (event.key === 'ArrowUp') return { type: 'menu-prev', preventDefault: true }
    if (event.key === 'Escape' && !event.shiftKey) {
      return { type: 'menu-dismiss', preventDefault: true }
    }
    if (event.key === 'Tab' && !event.shiftKey && !event.repeat) {
      return { type: 'menu-select', preventDefault: true }
    }
  }

  if (event.key !== 'Enter') return { type: 'none', preventDefault: false }

  const ctrl = Boolean(event.ctrlKey)
  const meta = Boolean(event.metaKey)
  const plainEnter = !ctrl && !meta
  const primaryChord = isMacComposerPlatform(platform)
    ? meta && !ctrl
    : ctrl && !meta

  // Shift+Enter always stays native newline; Shift+Ctrl/Meta and Alt chords never submit.
  if (event.altKey || event.shiftKey) return { type: 'none', preventDefault: false }

  const wouldSubmit = mode === 'enter' ? plainEnter || ctrl || meta : primaryChord
  if (event.repeat) {
    return {
      type: 'none',
      preventDefault: mode === 'enter' || primaryChord || menuOpen,
    }
  }

  // A visible menu owns a non-repeated Enter choice before message submission.
  if (menuOpen && (plainEnter || wouldSubmit)) {
    return { type: 'menu-select', preventDefault: true }
  }

  if (!wouldSubmit) return { type: 'none', preventDefault: false }

  return {
    type: 'submit',
    preventDefault: true,
    // In Ctrl+Enter mode Ctrl is part of normal Send, never busy-turn steer/restart.
    steer: mode === 'enter' ? !plainEnter : false,
  }
}
