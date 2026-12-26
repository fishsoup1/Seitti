import { useEffect } from 'react'
import type { RefObject } from 'react'

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button',
  'input',
  'select',
  'textarea',
  'iframe',
  'object',
  'embed',
  'audio[controls]',
  'video[controls]',
  'summary',
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]',
].join(',')

function isTabbable(element: HTMLElement, requireLayout = true): boolean {
  if (element.hidden) return false
  if (element.tagName === 'INPUT' && (element as HTMLInputElement).type === 'hidden') return false
  if (element.matches(':disabled')) return false
  if (element.tabIndex < 0) return false
  if (element.closest('[hidden], [inert], [aria-hidden="true"]')) return false
  const style = window.getComputedStyle(element)
  if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false
  if (!requireLayout) return true
  if (typeof element.checkVisibility === 'function' && !element.checkVisibility({ checkVisibilityCSS: true })) return false
  return element.getClientRects().length > 0
}

function getTabbableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(element => isTabbable(element))
}

export function useDialogFocusTrap(
  dialogRef: RefObject<HTMLElement | null>,
  initialFocusRef?: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const active = document.activeElement
    const opener = active instanceof HTMLElement && active !== document.body && !dialog.contains(active)
      ? active
      : null
    const preferred = initialFocusRef?.current
    // The explicit target is chosen by the dialog, so headless/DOM-only test
    // environments without layout boxes still keep the original initial focus.
    if (preferred && dialog.contains(preferred) && isTabbable(preferred, false)) preferred.focus()
    else (getTabbableElements(dialog)[0] ?? dialog).focus()

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return
      const root = dialogRef.current
      if (!root) return
      const tabbable = getTabbableElements(root)
      if (tabbable.length === 0) {
        event.preventDefault()
        root.focus()
        return
      }
      const current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      const first = tabbable[0]!
      const last = tabbable[tabbable.length - 1]!
      const index = current ? tabbable.indexOf(current) : -1
      if (index === -1) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
      } else if (event.shiftKey && current === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && current === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      if (opener?.isConnected) opener.focus()
    }
  }, [])
}