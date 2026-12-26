import { validateScheduleRule } from './m2-scheduler'
import type { FlowTaskSettings } from './task-library'

export function ordinaryInterval(text: string): number | undefined {
  if (!/^[1-9]\d{0,4}$/.test(text)) return
  const n = Number(text)
  return n <= 10080 ? n : undefined
}
export function ordinaryAnchor(raw?: string): number | undefined {
  if (!raw || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(raw)) return
  const t = Date.parse(raw)
  return Number.isFinite(t) && new Date(t).toISOString() === raw ? t : undefined
}
// Only calculates a display time. It does not register, run or backfill jobs.
export function nextOrdinaryInterval(anchor: string | undefined, minutes: number, now = Date.now()): Date | undefined {
  const start = ordinaryAnchor(anchor)
  if (start === undefined || !Number.isFinite(now) || !ordinaryInterval(String(minutes))) return
  const period = minutes * 60_000
  const n = Math.max(1, Math.floor((now - start) / period) + 1)
  const next = new Date(start + n * period)
  return Number.isFinite(next.getTime()) ? next : undefined
}
export function saveOrdinaryInterval(draft: FlowTaskSettings, old: FlowTaskSettings, text: string, now = Date.now()): { settings?: FlowTaskSettings; error?: string } {
  if (!draft.scheduleEnabled) {
    const { scheduleAnchorUtc: _removed, ...rest } = draft
    return { settings: { ...rest, scheduleMinutes: ordinaryInterval(text) ?? old.scheduleMinutes, scheduleSummary: '未设置' } }
  }
  const n = ordinaryInterval(text)
  if (!n) return { error: '定时间隔必须为 1–10080 分钟之间的正整数。' }
  const v = validateScheduleRule({mode:'interval',enabled:true,intervalMinutes:n}, new Date(now))
  if (!v.ok) return { error: v.error ?? '定时间隔无效。' }
  const anchor = old.scheduleEnabled && old.scheduleMinutes === n && ordinaryAnchor(old.scheduleAnchorUtc) !== undefined ? old.scheduleAnchorUtc : new Date(now).toISOString()
  return { settings: { ...draft, scheduleMinutes: n, scheduleSummary: v.summary, scheduleAnchorUtc: anchor } }
}
