import {
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'

export type VisualPickerSplitStep = 1 | 2 | 3 | 4 | 5 | 6 | 7

export const VISUAL_PICKER_LOWER_STEPS = [26, 30, 34, 37, 42, 48, 55] as const
export const VISUAL_PICKER_COLUMN_WIDTHS = [248, 264, 276, 287, 302, 318, 336] as const
export const DEFAULT_VISUAL_PICKER_LOWER_STEP: VisualPickerSplitStep = 4
export const DEFAULT_VISUAL_PICKER_COLUMN_STEP: VisualPickerSplitStep = 4

export function visualPickerLowerPercent(step: VisualPickerSplitStep): number {
  return VISUAL_PICKER_LOWER_STEPS[step - 1]!
}

export function visualPickerColumnWidth(step: VisualPickerSplitStep): number {
  return VISUAL_PICKER_COLUMN_WIDTHS[step - 1]!
}

type DragState = {
  pointerId: number
  startX: number
  startY: number
  startStep: VisualPickerSplitStep
}

type Props = {
  orientation: 'horizontal' | 'vertical'
  step: VisualPickerSplitStep
  onChange: (step: VisualPickerSplitStep) => void
  rootRef: { current: HTMLElement | null }
  disabled?: boolean
}

function nearestStep(values: readonly number[], value: number): VisualPickerSplitStep {
  let best = 0
  for (let index = 1; index < values.length; index += 1) {
    if (Math.abs(values[index]! - value) < Math.abs(values[best]! - value)) best = index
  }
  return (best + 1) as VisualPickerSplitStep
}

export function VisualPickerEditorSplitter({
  orientation,
  step,
  onChange,
  rootRef,
  disabled = false,
}: Props) {
  const [resizing, setResizing] = useState(false)
  const dragRef = useRef<DragState | null>(null)
  const vertical = orientation === 'vertical'
  const values = vertical ? VISUAL_PICKER_COLUMN_WIDTHS : VISUAL_PICKER_LOWER_STEPS
  const current = values[step - 1]!
  const min = values[0]!
  const max = values[values.length - 1]!
  const defaultValue = vertical
    ? VISUAL_PICKER_COLUMN_WIDTHS[DEFAULT_VISUAL_PICKER_COLUMN_STEP - 1]
    : VISUAL_PICKER_LOWER_STEPS[DEFAULT_VISUAL_PICKER_LOWER_STEP - 1]

  function finishDrag(event?: ReactPointerEvent<HTMLDivElement>, release = true): void {
    const drag = dragRef.current
    dragRef.current = null
    setResizing(false)
    if (!event || !drag || drag.pointerId !== event.pointerId) return
    if (!release) return
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      // Synthetic pointer events can lack an active capture target.
    }
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    if (disabled || event.button !== 0) return
    event.preventDefault()
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId)
    } catch {
      // Synthetic pointer events can lack an active capture target.
    }
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startStep: step,
    }
    setResizing(true)
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>): void {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const root = rootRef.current
    if (!root) return
    const rect = root.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const startValue = values[drag.startStep - 1]!
    const delta = vertical ? event.clientX - drag.startX : event.clientY - drag.startY
    const target = vertical ? startValue - delta : startValue - (delta / rect.height) * 100
    const next = nearestStep(values, target)
    if (next !== step) onChange(next)
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (disabled) return
    let next: number = step
    if (event.key === 'Home') next = 1
    else if (event.key === 'End') next = 7
    else if (vertical && event.key === 'ArrowLeft') next = Math.min(7, step + 1)
    else if (vertical && event.key === 'ArrowRight') next = Math.max(1, step - 1)
    else if (!vertical && event.key === 'ArrowUp') next = Math.min(7, step + 1)
    else if (!vertical && event.key === 'ArrowDown') next = Math.max(1, step - 1)
    else return
    event.preventDefault()
    event.stopPropagation()
    if (next !== step) onChange(next as VisualPickerSplitStep)
  }

  function reset(): void {
    if (disabled) return
    onChange(
      vertical ? DEFAULT_VISUAL_PICKER_COLUMN_STEP : DEFAULT_VISUAL_PICKER_LOWER_STEP
    )
  }

  return (
    <div
      className={vertical ? 'fw2-vpick-col-splitter' : 'fw2-vpick-shared-hsplitter'}
      role="separator"
      aria-orientation={vertical ? 'vertical' : 'horizontal'}
      aria-label={vertical ? '调整右侧栏宽度' : '调整数据预览与步骤配置高度'}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={current}
      aria-valuetext={
        vertical ? `右侧栏宽度 ${current} 像素` : `下方区域高度 ${current}%`
      }
      aria-disabled={disabled || undefined}
      tabIndex={disabled ? -1 : 0}
      title={
        vertical
          ? `左右拖拽调整右侧栏宽度，方向键切换档位，Home/End 到端点，双击恢复 ${defaultValue}px`
          : `上下拖拽调整上下面板高度，方向键切换档位，Home/End 到端点，双击恢复 ${defaultValue}%`
      }
      data-resizing={resizing ? 'true' : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={event => finishDrag(event, true)}
      onPointerCancel={event => finishDrag(event, true)}
      onLostPointerCapture={event => {
        if (dragRef.current?.pointerId === event.pointerId) finishDrag(event, false)
      }}
      onKeyDown={handleKeyDown}
      onDoubleClick={reset}
    />
  )
}