import { useEffect, useLayoutEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'

export type AnchoredPopoverPlacement = 'top' | 'bottom'

export type AnchoredPopoverMotionPhase = 'enter' | 'idle' | 'exit'

export type AnchoredPopoverMotion = {
  phase: AnchoredPopoverMotionPhase
  inert?: boolean
  ariaHidden?: boolean
  onEntered?: () => void
  onExited?: () => void
}

export const ANCHORED_POPOVER_MOTION_ENTER_MS = 160
export const ANCHORED_POPOVER_MOTION_EXIT_MS = 120

type RectBox = { left: number; top: number; right: number; bottom: number }
type SizeBox = { width: number; height: number }
type ViewportBox = { width: number; height: number }

/**
 * Mirrors t3code/Base UI `PopoverPrimitive.Positioner` + Floating UI collision handling:
 * place the popup on the preferred side of its trigger, align start/end, flip when the
 * preferred side is tighter, then shift horizontally/vertically so it stays in the viewport.
 */
export function computeAnchoredPopoverPosition(
  anchor: RectBox,
  size: SizeBox,
  viewport: ViewportBox,
  options: {
    align: 'start' | 'end'
    side: AnchoredPopoverPlacement
    sideOffset: number
    viewportPadding: number
  }
) {
  const pad = Math.max(0, options.viewportPadding)
  const gap = Math.max(0, options.sideOffset)
  const maxWidth = Math.max(0, viewport.width - pad * 2)
  const width = Math.min(size.width, maxWidth)
  const rawLeft = options.align === 'end' ? anchor.right - width : anchor.left
  const left = Math.round(
    Math.min(Math.max(rawLeft, pad), Math.max(pad, viewport.width - pad - width))
  )

  const preferredSpace =
    options.side === 'bottom'
      ? viewport.height - anchor.bottom - gap - pad
      : anchor.top - gap - pad
  const oppositeSpace =
    options.side === 'bottom'
      ? anchor.top - gap - pad
      : viewport.height - anchor.bottom - gap - pad
  const placement: AnchoredPopoverPlacement =
    size.height > preferredSpace && oppositeSpace > preferredSpace
      ? options.side === 'bottom'
        ? 'top'
        : 'bottom'
      : options.side

  const available = Math.max(
    0,
    placement === 'top'
      ? anchor.top - gap - pad
      : viewport.height - anchor.bottom - gap - pad
  )
  const maxHeight = Math.max(120, available)
  const height = Math.min(size.height, maxHeight)
  const rawTop = placement === 'top' ? anchor.top - gap - height : anchor.bottom + gap
  const top = Math.round(
    Math.min(Math.max(rawTop, pad), Math.max(pad, viewport.height - pad - height))
  )

  return { left, top, maxWidth, maxHeight, placement }
}

type DataAttributes = { [key: `data-${string}`]: string | boolean | undefined }

export type AnchoredPopoverProps = {
  anchorSelector: string
  align?: 'start' | 'end'
  side?: AnchoredPopoverPlacement
  sideOffset?: number
  viewportPadding?: number
  className: string
  role?: string
  ariaLabel?: string
  onMouseLeave?: () => void
  motion?: AnchoredPopoverMotion
  children: ReactNode
} & DataAttributes

/**
 * Composer popover surface anchored to its trigger button, matching t3code:
 * Base UI portals the popup then positions it against the trigger rect (`side="top"`,
 * `align="start" | "end"`, `sideOffset`, collision avoidance). Coordinates are written
 * through CSSOM custom properties so strict CSP (`style-src 'self'`) stays intact.
 */
export function AnchoredPopover({
  anchorSelector,
  align = 'start',
  side = 'top',
  sideOffset = 8,
  viewportPadding = 12,
  className,
  role,
  ariaLabel,
  onMouseLeave,
  motion,
  children,
  ...dataAttributes
}: AnchoredPopoverProps) {
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const motionRef = useRef<AnchoredPopoverMotion | undefined>(motion)

  useLayoutEffect(() => {
    const pop = popoverRef.current
    if (!pop || typeof window === 'undefined') return
    let frame = 0
    let disposed = false
    let lastKey = ''

    const measure = () => {
      frame = 0
      if (disposed) return
      const doc = pop.ownerDocument
      const anchor = doc.querySelector(anchorSelector)
      if (!(anchor instanceof HTMLElement)) return
      const view = doc.defaultView
      if (!view) return

      // Reset max-height first so the border box reports the natural content height.
      // Do not use scrollHeight here: the injected glass canvases are absolutely positioned
      // and can inflate scroll overflow far past the popover's own box height.
      pop.style.setProperty('--ai-pop-max-h', 'none')
      pop.style.setProperty('--ai-pop-max-w', `${Math.max(0, view.innerWidth - viewportPadding * 2)}px`)
      const measured = pop.getBoundingClientRect()
      const pos = computeAnchoredPopoverPosition(
        anchor.getBoundingClientRect(),
        { width: measured.width, height: measured.height },
        { width: view.innerWidth, height: view.innerHeight },
        { align, side, sideOffset, viewportPadding }
      )
      const key = `${pos.left}|${pos.top}|${pos.maxWidth}|${pos.maxHeight}|${pos.placement}`
      if (key !== lastKey) {
        lastKey = key
        pop.style.setProperty('--ai-pop-left', `${pos.left}px`)
        pop.style.setProperty('--ai-pop-top', `${pos.top}px`)
        pop.style.setProperty('--ai-pop-max-w', `${pos.maxWidth}px`)
        pop.style.setProperty('--ai-pop-max-h', `${pos.maxHeight}px`)
        pop.dataset.placement = pos.placement
      }
      pop.dataset.anchoredReady = 'true'
    }

    const schedule = () => {
      if (disposed || frame) return
      const view = pop.ownerDocument.defaultView
      if (!view) return
      frame =
        typeof view.requestAnimationFrame === 'function'
          ? view.requestAnimationFrame(measure)
          : view.setTimeout(measure, 0)
    }

    measure()

    const view = pop.ownerDocument.defaultView
    let observer: ResizeObserver | null = null
    if (view && typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(schedule)
      observer.observe(pop)
      const anchor = pop.ownerDocument.querySelector(anchorSelector)
      if (anchor) observer.observe(anchor)
    }
    if (view) {
      view.addEventListener('resize', schedule)
      view.addEventListener('scroll', schedule, true)
    }
    const fonts = pop.ownerDocument.fonts
    if (fonts && fonts.ready) void fonts.ready.then(schedule).catch(() => {})

    return () => {
      disposed = true
      if (frame && view) {
        if (typeof view.cancelAnimationFrame === 'function') view.cancelAnimationFrame(frame)
        else view.clearTimeout(frame)
      }
      observer?.disconnect()
      if (view) {
        view.removeEventListener('resize', schedule)
        view.removeEventListener('scroll', schedule, true)
      }
    }
  }, [anchorSelector, align, side, sideOffset, viewportPadding])

  useLayoutEffect(() => {
    motionRef.current = motion
  })

  useEffect(() => {
    const phase = motion?.phase
    if (!phase || phase === 'idle') return undefined
    const pop = popoverRef.current
    if (!pop) return undefined
    const timerHost = pop.ownerDocument.defaultView ?? window
    let settled = false
    const finish = () => {
      const current = motionRef.current
      if (settled || !current || current.phase !== phase) return
      settled = true
      if (phase === 'enter') current.onEntered?.()
      else current.onExited?.()
    }
    const onAnimationEnd = (event: Event) => {
      if (event.target !== pop) return
      finish()
    }
    pop.addEventListener('animationend', onAnimationEnd)
    const delay =
      phase === 'enter' ? ANCHORED_POPOVER_MOTION_ENTER_MS : ANCHORED_POPOVER_MOTION_EXIT_MS
    const timer = timerHost.setTimeout(finish, delay)
    return () => {
      settled = true
      timerHost.clearTimeout(timer)
      pop.removeEventListener('animationend', onAnimationEnd)
    }
  }, [motion?.phase])

  if (typeof document === 'undefined') return null
  // Keep the portal inside the `.fw2` workbench scope so scoped button/row styles still apply;
  // in jsdom/isolated mounts fall back to #root, then body.
  const host = document.querySelector('.fw2') ?? document.getElementById('root') ?? document.body
  return createPortal(
    <div
      ref={popoverRef}
      className={`${className} ai-anchored-popover`}
      role={role}
      aria-label={ariaLabel}
      aria-hidden={motion?.ariaHidden ? true : undefined}
      inert={motion?.inert ? true : undefined}
      data-composer-popover="true"
      data-popover-motion={motion?.phase}
      onMouseLeave={onMouseLeave}
      {...dataAttributes}
    >
      {children}
    </div>,
    host
  )
}