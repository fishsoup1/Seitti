export type ScheduleMode = 'interval' | 'daily' | 'cron'

export type ScheduleRuleSpec = {
  id: string
  taskId: string
  taskName: string
  env: 'local' | 'cloud'
  enabled: boolean
  mode: ScheduleMode
  intervalMinutes?: number
  dailyTime?: string // HH:mm
  cronExpr?: string // standard 5-field: min hour dom month dow
  lastRunAtMs?: number
}

export type ScheduleValidationResult = {
  ok: boolean
  summary: string
  nextRunAt?: Date
  nextRunText?: string
  error?: string
}

function parseCronField(expr: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>()
  const parts = expr.trim().split(',')
  if (!parts.length) return null
  for (const part of parts) {
    const p = part.trim()
    if (!p) return null
    if (p === '*') {
      for (let v = min; v <= max; v++) out.add(v)
      continue
    }
    const stepMatch = p.match(/^(\*|(\d+)-(\d+))\/(\d+)$/)
    if (stepMatch) {
      const step = Number(stepMatch[4])
      if (!Number.isInteger(step) || step <= 0) return null
      const start = stepMatch[2] ? Number(stepMatch[2]) : min
      const end = stepMatch[3] ? Number(stepMatch[3]) : max
      if (start < min || end > max || start > end) return null
      for (let v = start; v <= end; v += step) out.add(v)
      continue
    }
    const rangeMatch = p.match(/^(\d+)-(\d+)$/)
    if (rangeMatch) {
      const start = Number(rangeMatch[1])
      const end = Number(rangeMatch[2])
      if (start < min || end > max || start > end) return null
      for (let v = start; v <= end; v++) out.add(v)
      continue
    }
    if (/^\d+$/.test(p)) {
      const v = Number(p)
      if (v < min || v > max) return null
      out.add(v)
      continue
    }
    return null
  }
  return out.size > 0 ? out : null
}

function formatLocalDateTime(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:00`
}

/**
 * FR-AUTO-04: Computes the next firing time of a standard 5-field cron expression
 * (`minute hour day-of-month month day-of-week`) within the next 366 days.
 */
export function computeNextCronDate(cronExpr: string, fromDate = new Date()): Date | null {
  const fields = cronExpr.trim().split(/\s+/)
  if (fields.length !== 5) return null
  const mins = parseCronField(fields[0]!, 0, 59)
  const hours = parseCronField(fields[1]!, 0, 23)
  const doms = parseCronField(fields[2]!, 1, 31)
  const months = parseCronField(fields[3]!, 1, 12)
  const dows = parseCronField(fields[4]!, 0, 7)
  if (!mins || !hours || !doms || !months || !dows) return null
  if (dows.has(7)) dows.add(0)

  const cur = new Date(fromDate.getTime())
  cur.setSeconds(0, 0)
  cur.setMinutes(cur.getMinutes() + 1)

  const maxSteps = 366 * 24 * 60
  for (let i = 0; i < maxSteps; i++) {
    if (
      months.has(cur.getMonth() + 1) &&
      doms.has(cur.getDate()) &&
      dows.has(cur.getDay()) &&
      hours.has(cur.getHours()) &&
      mins.has(cur.getMinutes())
    ) {
      return cur
    }
    if (!months.has(cur.getMonth() + 1)) {
      cur.setMonth(cur.getMonth() + 1, 1)
      cur.setHours(0, 0, 0, 0)
    } else if (!doms.has(cur.getDate()) || !dows.has(cur.getDay())) {
      cur.setDate(cur.getDate() + 1)
      cur.setHours(0, 0, 0, 0)
    } else if (!hours.has(cur.getHours())) {
      cur.setHours(cur.getHours() + 1, 0, 0, 0)
    } else {
      cur.setMinutes(cur.getMinutes() + 1)
    }
  }
  return null
}

export function validateScheduleRule(
  rule: Pick<ScheduleRuleSpec, 'mode' | 'intervalMinutes' | 'dailyTime' | 'cronExpr' | 'enabled'>,
  now = new Date()
): ScheduleValidationResult {
  if (rule.mode === 'interval') {
    const mins = Math.trunc(rule.intervalMinutes ?? 0)
    if (!Number.isFinite(mins) || mins < 1 || mins > 10080) {
      return { ok: false, summary: '未设置', error: '定时间隔必须为 1–10080 分钟之间的正整数。' }
    }
    const next = new Date(now.getTime() + mins * 60_000)
    return {
      ok: true,
      summary: `每 ${mins} 分钟`,
      nextRunAt: next,
      nextRunText: formatLocalDateTime(next),
    }
  }
  if (rule.mode === 'daily') {
    const m = (rule.dailyTime ?? '').trim().match(/^(\d{1,2}):(\d{2})$/)
    if (!m) {
      return { ok: false, summary: '未设置', error: '每日时间格式需为 HH:mm（例如 08:30）。' }
    }
    const hh = Number(m[1])
    const mm = Number(m[2])
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
      return { ok: false, summary: '未设置', error: '每日时间小时需为 00–23，分钟需为 00–59。' }
    }
    const next = new Date(now.getTime())
    next.setHours(hh, mm, 0, 0)
    if (next.getTime() <= now.getTime()) {
      next.setDate(next.getDate() + 1)
    }
    const label = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
    return {
      ok: true,
      summary: `每天 ${label}`,
      nextRunAt: next,
      nextRunText: formatLocalDateTime(next),
    }
  }
  const expr = (rule.cronExpr ?? '').trim()
  const next = computeNextCronDate(expr, now)
  if (!next) {
    return {
      ok: false,
      summary: '未设置',
      error: 'Cron 表达式无效，需为标准 5 段格式（分 时 日 月 周），如 */15 * * * *。',
    }
  }
  return {
    ok: true,
    summary: `Cron (${expr})`,
    nextRunAt: next,
    nextRunText: formatLocalDateTime(next),
  }
}

/**
 * FR-AUTO-04: On app startup, inspects enabled rules against `lastClosedAtMs` and reports missed
 * trigger windows for user awareness WITHOUT automatically backfilling missed runs.
 */
export function detectMissedSchedules(
  rules: readonly ScheduleRuleSpec[],
  lastClosedAtMs: number,
  nowMs = Date.now()
): Array<{ taskId: string; taskName: string; missedAtText: string; summary: string }> {
  if (!Number.isFinite(lastClosedAtMs) || lastClosedAtMs >= nowMs) return []
  const baseDate = new Date(lastClosedAtMs)
  const missed: Array<{ taskId: string; taskName: string; missedAtText: string; summary: string }> = []
  for (const r of rules) {
    if (!r.enabled) continue
    const v = validateScheduleRule(r, baseDate)
    if (v.ok && v.nextRunAt && v.nextRunAt.getTime() <= nowMs) {
      missed.push({
        taskId: r.taskId,
        taskName: r.taskName,
        missedAtText: v.nextRunText ?? '',
        summary: v.summary,
      })
    }
  }
  return missed
}
