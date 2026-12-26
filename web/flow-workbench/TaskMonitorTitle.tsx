import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, Ref } from 'react'

type TaskMonitorTitleProps = {
  text: string
  as?: 'span' | 'button'
  className?: string
  buttonRef?: Ref<HTMLButtonElement>
  triggerTitle?: string
  onClick?: () => void
}

const HOVER_CLOSE_DELAY_MS = 120

/**
 * Single-line task-card title with a real, read-only tooltip.
 * The visible element keeps the original task name intact; CSS ellipsis only
 * clips the painted text. Truncated spans become keyboard-focusable so Tab can
 * reveal the same tooltip as mouse hover; code-task buttons keep their ref/click.
 */
export function TaskMonitorTitle({
  text,
  as = 'span',
  className = 'tc-card-title tc-mon-title',
  buttonRef,
  triggerTitle,
  onClick,
}: TaskMonitorTitleProps) {
  const tipId = useId()
  const elementRef = useRef<HTMLElement | null>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [hoveredTitle, setHoveredTitle] = useState(false)
  const [hoveredTip, setHoveredTip] = useState(false)
  const [focused, setFocused] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const [truncated, setTruncated] = useState(false)
  const open = (hoveredTitle || hoveredTip || focused) && !dismissed

  const clearCloseTimer = useCallback((): void => {
    if (closeTimerRef.current === null) return
    clearTimeout(closeTimerRef.current)
    closeTimerRef.current = null
  }, [])

  const scheduleHoverClose = useCallback((): void => {
    clearCloseTimer()
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null
      setHoveredTitle(false)
      setHoveredTip(false)
    }, HOVER_CLOSE_DELAY_MS)
  }, [clearCloseTimer])

  useEffect(() => clearCloseTimer, [clearCloseTimer])

  const setNode = useCallback((node: HTMLElement | null) => {
    elementRef.current = node
    if (!buttonRef) return
    if (typeof buttonRef === 'function') {
      buttonRef(node as HTMLButtonElement | null)
    } else {
      ;(buttonRef as { current: HTMLButtonElement | null }).current = node as HTMLButtonElement | null
    }
  }, [buttonRef])

  useEffect(() => {
    const el = elementRef.current
    if (!el) return
    let alive = true
    const measure = (): void => {
      if (!alive) return
      const next = el.scrollWidth > el.clientWidth + 1
      setTruncated(previous => previous === next ? previous : next)
    }
    measure()
    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measure)
      observer.observe(el)
    }
    if (typeof window !== 'undefined') window.addEventListener('resize', measure)
    const fonts = typeof document !== 'undefined' ? document.fonts : undefined
    if (fonts && fonts.ready) void fonts.ready.then(measure).catch(() => undefined)
    return () => {
      alive = false
      observer?.disconnect()
      if (typeof window !== 'undefined') window.removeEventListener('resize', measure)
    }
  }, [text, as])

  const onTitleEnter = (): void => {
    clearCloseTimer()
    setHoveredTitle(true)
    setHoveredTip(false)
    setDismissed(false)
  }
  const onTitleLeave = (): void => { scheduleHoverClose() }
  const onTipEnter = (): void => {
    clearCloseTimer()
    setHoveredTitle(false)
    setHoveredTip(true)
  }
  const onTipLeave = (): void => { scheduleHoverClose() }
  const onFocus = (): void => {
    setFocused(true)
    setDismissed(false)
  }
  const onBlur = (): void => {
    setFocused(false)
    setDismissed(false)
  }
  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.key !== 'Escape' || !open) return
    event.preventDefault()
    event.stopPropagation()
    clearCloseTimer()
    setHoveredTitle(false)
    setHoveredTip(false)
    setDismissed(true)
  }

  const shared = {
    'data-truncated': truncated ? 'true' : 'false',
    onMouseEnter: onTitleEnter,
    onMouseLeave: onTitleLeave,
    onFocus,
    onBlur,
    onKeyDown,
  }

  return (
    <>
      {as === 'button' ? (
        <button
          ref={setNode}
          type="button"
          className={className}
          title={triggerTitle ?? text}
          aria-describedby={tipId}
          onClick={onClick}
          {...shared}
        >
          {text}
        </button>
      ) : (
        <span
          ref={setNode}
          className={className}
          title={text}
          tabIndex={truncated ? 0 : undefined}
          aria-describedby={truncated ? tipId : undefined}
          {...shared}
        >
          {text}
        </span>
      )}
      <span
        id={tipId}
        className="tc-mon-title-tip"
        role="tooltip"
        hidden={!open}
        onMouseEnter={onTipEnter}
        onMouseLeave={onTipLeave}
      >{text}</span>
    </>
  )
}