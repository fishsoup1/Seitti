import { useState } from 'react'
import './mini-telemetry.css'

export type SparkPoint = {
  at: number
  value: number
}

export type HistorySlot = {
  id?: string
  count: number
  status: 'ok' | 'bad' | 'paused' | 'empty'
  label: string
}

function formatClock(ms: number): string {
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function formatRateShort(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return '0'
  return v >= 10 ? String(Math.round(v)) : String(Math.round(v * 10) / 10)
}

/**
 * Pure-SVG, zero-gradient, zero-inline-style sparkline inspired by flat ops dashboards.
 * Renders interactive hover readout inside SVG so CSP (style-src 'self') stays 100% clean.
 */
export function MiniSparkline({
  points,
  label,
  unit = '/s',
}: {
  points: readonly SparkPoint[]
  label: string
  unit?: string
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const W = 200
  const H = 30
  const PAD_T = 4
  const BASE_Y = H - 2
  const PLOT_H = BASE_Y - PAD_T

  const valid = points.filter(p => Number.isFinite(p.value) && p.value >= 0)
  const maxVal = Math.max(1, ...valid.map(p => p.value))
  const len = valid.length

  const xAt = (i: number) => (len <= 1 ? W - 2 : (i / (len - 1)) * (W - 4) + 2)
  const yAt = (v: number) => BASE_Y - Math.min(Math.max(v, 0) / maxVal, 1) * PLOT_H

  const coords =
    len === 1
      ? `${2},${yAt(valid[0]!.value).toFixed(1)} ${W - 2},${yAt(valid[0]!.value).toFixed(1)}`
      : valid.map((p, i) => `${xAt(i).toFixed(1)},${yAt(p.value).toFixed(1)}`).join(' ')

  const active = hoverIdx != null && hoverIdx >= 0 && hoverIdx < len ? valid[hoverIdx]! : null
  const hx = hoverIdx != null && hoverIdx < len ? xAt(hoverIdx) : 0
  const hy = active ? yAt(active.value) : BASE_Y
  const tipText = active ? `${formatClock(active.at)} · ${formatRateShort(active.value)}${unit}` : ''
  const tipW = Math.min(118, Math.max(66, tipText.length * 6.2 + 12))
  const tipX = Math.max(2, Math.min(W - tipW - 2, hx - tipW / 2))
  const hitStep = len > 1 ? W / len : W

  return (
    <svg
      className="os-mt-spark"
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label={label}
      preserveAspectRatio="none"
      onMouseLeave={() => setHoverIdx(null)}
    >
      <line className="os-mt-baseline" x1="0" x2={W} y1={BASE_Y} y2={BASE_Y} />
      {len > 0 && <polyline className="os-mt-line" points={coords} />}
      {active && (
        <g aria-hidden="true">
          <line className="os-mt-hover-guide" x1={hx} x2={hx} y1={1} y2={BASE_Y} />
          <circle className="os-mt-hover-dot" cx={hx} cy={hy} r="2.6" />
          <rect className="os-mt-tip-bg" x={tipX} y={0} width={tipW} height={13} rx={3} />
          <text className="os-mt-tip-text" x={tipX + tipW / 2} y={9.5} textAnchor="middle">
            {tipText}
          </text>
        </g>
      )}
      {valid.map((p, i) => (
        <rect
          key={`${p.at}-${i}`}
          className="os-mt-hit"
          x={Math.max(0, xAt(i) - hitStep / 2)}
          y={0}
          width={hitStep}
          height={H}
          onMouseEnter={() => setHoverIdx(i)}
        >
          <title>{`${formatClock(p.at)} · ${formatRateShort(p.value)}${unit}`}</title>
        </rect>
      ))}
    </svg>
  )
}

/**
 * Slim flat-topped 10-slot history bar strip (4-5px wide visual scale) with faint baseline.
 * Healthy runs stay low-saturation sage-gray so only live sparklines and failures stand out.
 */
export function MiniHistoryBars({
  slots,
  disabled = false,
  label,
}: {
  slots: readonly HistorySlot[]
  disabled?: boolean
  label: string
}) {
  const TOTAL = 10
  const W = 128
  const H = 30
  const BASE_Y = H - 2
  const MAX_H = BASE_H_SAFE(BASE_Y)
  const BAR_W = 5
  const GAP = 7

  const padded: HistorySlot[] = []
  const slice = slots.slice(-TOTAL)
  const leadEmpty = TOTAL - slice.length
  for (let i = 0; i < leadEmpty; i++) {
    padded.push({ count: 0, status: 'empty', label: '无记录' })
  }
  padded.push(...slice)

  const maxCount = Math.max(1, ...padded.map(s => (s.status === 'empty' ? 0 : s.count)))

  return (
    <svg className="os-mt-bars" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label}>
      <line className="os-mt-baseline" x1="0" x2={W} y1={BASE_Y} y2={BASE_Y} />
      {padded.map((slot, i) => {
        const x = i * (BAR_W + GAP) + 2
        let h = 3
        let tone: 'ok' | 'bad' | 'muted' | 'empty' = 'empty'
        if (slot.status === 'bad') {
          tone = 'bad'
          h = slot.count > 0 ? Math.max(6, Math.round((slot.count / maxCount) * MAX_H)) : 9
        } else if (slot.status === 'ok') {
          tone = disabled ? 'muted' : 'ok'
          h = slot.count > 0 ? Math.max(5, Math.round((slot.count / maxCount) * MAX_H)) : 5
        } else if (slot.status === 'paused') {
          tone = 'muted'
          h = slot.count > 0 ? Math.max(5, Math.round((slot.count / maxCount) * MAX_H)) : 5
        }
        return (
          <rect
            key={slot.id ?? `empty-${i}`}
            className="os-mt-bar"
            data-tone={tone}
            x={x}
            y={BASE_Y - h}
            width={BAR_W}
            height={h}
            rx={1}
          >
            <title>{slot.label}</title>
          </rect>
        )
      })}
    </svg>
  )
}

function BASE_H_SAFE(baseY: number): number {
  return Math.max(8, baseY - 4)
}

export function ScheduleSwitch({
  checked,
  disabled,
  ariaLabel,
  title,
  onToggle,
}: {
  checked: boolean
  disabled?: boolean
  ariaLabel: string
  title?: string
  onToggle: (next: boolean) => void
}) {
  return (
    <button
      type="button"
      role="switch"
      className="os-mt-switch"
      data-checked={checked ? 'true' : 'false'}
      aria-checked={checked}
      aria-label={ariaLabel}
      title={title ?? ariaLabel}
      disabled={disabled}
      onClick={() => onToggle(!checked)}
    >
      <span className="os-mt-switch-thumb" aria-hidden="true" />
    </button>
  )
}
