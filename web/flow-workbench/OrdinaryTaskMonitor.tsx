import { memo, useEffect, useState } from 'react'
import {OrdinaryMonitorAlerts} from './OrdinaryMonitorAlerts'
import './ordinary-task-monitor.css'

type Host = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
type CountKey = 'jobs' | 'rows' | 'completed' | 'failed' | 'blocked' | 'stopped' | 'running' | 'paused' | 'otherState'

export type OrdinaryDayCounts = Record<CountKey, number> & { day: string }
export type OrdinarySummary = {
  ok: true
  scope: 'ordinary_local'
  status: 'ok' | 'empty' | 'no_database'
  window: { days: 7; timezone: 'UTC'; from: string; to: string }
  totals: Record<CountKey, number> & { successRatePct: number | null }
  days: OrdinaryDayCounts[]
  reasons: { code: string; count: number }[]
}

const COUNT_KEYS: CountKey[] = ['jobs', 'rows', 'completed', 'failed', 'blocked', 'stopped', 'running', 'paused', 'otherState']
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const POLL_MS = 30000
const ERROR_LABELS: Record<string, string> = {
  'ordinary-monitor-schema-missing': '普通任务库缺少所需数据表',
  'not-an-ordinary-task-database': '不是可识别的普通任务库',
  'ordinary-monitor-database-corrupt': '普通任务库文件损坏',
  'ordinary-monitor-database-busy': '普通任务库正忙，请稍后刷新',
  'ordinary-monitor-database-unavailable': '普通任务库暂不可读取',
  'ordinary-private-store-unavailable': '普通任务库路径不可用',
  'invalid-ordinary-store': '普通任务库路径不可用',
  'invalid-monitor-summary': '普通任务统计请求无效',
}
const REASON_LABELS: Record<string, string> = {
  authentication: '认证失败',
  permission: '权限受限',
  'rate-limit': '触发限流',
  redirect: '重定向拦截',
  'ordinary-state-unconfirmed': '页面状态未确认',
  'publisher-grant-mismatch': '发布授权不匹配',
  'disallowed-by-publisher': '发布者禁止抓取',
  'interactive-page': '交互页面',
  'unapproved-next': '未批准的下一页',
  'json-schema-not-granted': 'JSON 结构未授权',
  'page-fields-not-granted': '字段未授权',
  'next-link-not-granted': '下一页链接未授权',
  'request-timeout': '请求超时',
  'unexpected-http-status': '异常状态码',
  'publisher-data-limit': '数据超限',
  'field-missing-or-ambiguous': '字段缺失或歧义',
  other: '其他',
}

const format = (value: number) => new Intl.NumberFormat('zh-CN').format(value)
const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function parseCounts(value: unknown): Record<CountKey, number> | null {
  const obj = object(value)
  if (!obj) return null
  const out = {} as Record<CountKey, number>
  for (const key of COUNT_KEYS) {
    const current = obj[key]
    if (!integer(current)) return null
    out[key] = current
  }
  return out
}

export function parseOrdinarySummary(value: unknown): OrdinarySummary | null {
  const obj = object(value)
  if (!obj || obj.ok !== true || obj.scope !== 'ordinary_local') return null
  const status = obj.status
  if (status !== 'ok' && status !== 'empty' && status !== 'no_database') return null
  const win = object(obj.window)
  if (!win || win.days !== 7 || win.timezone !== 'UTC' || typeof win.from !== 'string' || typeof win.to !== 'string') return null
  if (!DATE_RE.test(win.from) || !DATE_RE.test(win.to)) return null
  const fromMs = Date.parse(win.from + 'T00:00:00Z')
  if (!Number.isFinite(fromMs)) return null
  if (new Date(fromMs).toISOString().slice(0, 10) !== win.from) return null
  if (new Date(fromMs + 6 * 86400000).toISOString().slice(0, 10) !== win.to) return null

  const totalRaw = object(obj.totals)
  const totals = parseCounts(totalRaw)
  if (!totalRaw || !totals) return null
  const rate = totalRaw.successRatePct
  if (rate !== null && !(typeof rate === 'number' && Number.isFinite(rate) && rate >= 0 && rate <= 100)) return null

  if (!Array.isArray(obj.days) || obj.days.length !== 7) return null
  const days: OrdinaryDayCounts[] = []
  for (let index = 0; index < 7; index++) {
    const rawDay = object(obj.days[index])
    const counts = parseCounts(rawDay)
    if (!rawDay || !counts || typeof rawDay.day !== 'string') return null
    const expected = new Date(fromMs + index * 86400000).toISOString().slice(0, 10)
    if (rawDay.day !== expected) return null
    days.push({ day: rawDay.day, ...counts })
  }
  for (const key of COUNT_KEYS) {
    const sum = days.reduce((acc, day) => acc + day[key], 0)
    if (sum !== totals[key]) return null
  }
  if (status === 'ok' && totals.jobs === 0) return null
  if (status !== 'ok' && COUNT_KEYS.some(key => totals[key] !== 0)) return null

  const denominator = totals.completed + totals.failed + totals.blocked
  if (denominator === 0) {
    if (rate !== null) return null
  } else {
    if (typeof rate !== 'number') return null
    const expected = Math.round((totals.completed * 1000) / denominator) / 10
    if (Math.abs(rate - expected) > 0.0001) return null
  }

  if (!Array.isArray(obj.reasons)) return null
  const codes = new Set<string>()
  const reasons: { code: string; count: number }[] = []
  let reasonTotal = 0
  for (const item of obj.reasons) {
    const row = object(item)
    if (!row || typeof row.code !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(row.code)) return null
    if (!integer(row.count) || row.count < 1 || codes.has(row.code)) return null
    codes.add(row.code)
    reasons.push({ code: row.code, count: row.count })
    reasonTotal += row.count
  }
  if (reasonTotal !== totals.failed + totals.blocked) return null

  return {
    ok: true,
    scope: 'ordinary_local',
    status,
    window: { days: 7, timezone: 'UTC', from: win.from, to: win.to },
    totals: { ...totals, successRatePct: rate },
    days,
    reasons,
  }
}

function errorLabel(error: unknown): string {
  let code = ''
  if (typeof error === 'string') code = error
  else if (error && typeof error === 'object' && 'message' in error && typeof (error as { message: unknown }).message === 'string') {
    code = (error as { message: string }).message
  } else if (error && typeof error === 'object' && 'error' in error && typeof (error as { error: unknown }).error === 'string') {
    code = (error as { error: string }).error
  }
  return ERROR_LABELS[code] ?? '普通任务统计暂不可用'
}

type LoadState = { data: OrdinarySummary | null; error: string | null; loading: boolean }

const STATE_LABELS: { key: CountKey; label: string }[] = [
  { key: 'completed', label: '完成' },
  { key: 'failed', label: '失败' },
  { key: 'blocked', label: '阻止' },
  { key: 'stopped', label: '停止' },
  { key: 'running', label: '运行中' },
  { key: 'paused', label: '暂停' },
]

function DayChart({ days }: { days: OrdinaryDayCounts[] }) {
  const W = 620, H = 168, L = 32, R = 10, T = 12, B = 26
  const PW = W - L - R, PH = H - T - B
  const max = Math.max(1, ...days.map(day => Math.max(day.jobs, day.rows)))
  const step = PW / days.length
  const ticks = [0, max / 2, max]
  const y = (value: number) => T + PH - (value / max) * PH
  return (
    <svg className="otm-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="最近7个UTC自然日普通任务更新分布">
      {ticks.map(tick => (
        <g key={tick}>
          <line className="otm-gridline" x1={L} x2={W - R} y1={y(tick)} y2={y(tick)} />
          <text className="otm-axis" x={L - 6} y={y(tick) + 4} textAnchor="end">{format(tick)}</text>
        </g>
      ))}
      {days.map((day, index) => {
        const cx = L + (index + 0.5) * step
        const bar = Math.min(26, step * 0.28)
        const jobsH = (day.jobs / max) * PH
        const rowsH = (day.rows / max) * PH
        return (
          <g key={day.day}>
            {day.jobs > 0 && <rect className="otm-bar-jobs" x={cx - bar - 1} y={T + PH - jobsH} width={bar} height={jobsH} rx="2"><title>{day.day + ' · ' + format(day.jobs) + ' 个任务'}</title></rect>}
            {day.rows > 0 && <rect className="otm-bar-rows" x={cx + 1} y={T + PH - rowsH} width={bar} height={rowsH} rx="2"><title>{day.day + ' · ' + format(day.rows) + ' 行'}</title></rect>}
            <text className="otm-axis" x={cx} y={H - 7} textAnchor="middle">{day.day.slice(5)}</text>
          </g>
        )
      })}
    </svg>
  )
}

export const OrdinaryTaskMonitor = memo(function OrdinaryTaskMonitor({ invokeHost, refresh = 0,onOpenResult }: { invokeHost?: Host; refresh?: number; onOpenResult?:(id:string)=>void }) {
  const [state, setState] = useState<LoadState>({ data: null, error: null, loading: true })
  useEffect(() => {
    let alive = true
    let timer: number | undefined
    let inFlight = false
    if (!invokeHost) {
      setState({ data: null, error: '普通任务统计暂不可用', loading: false })
      return
    }
    setState(prev => (prev.data ? { ...prev, error: null } : { data: null, error: null, loading: true }))
    const schedule = (ms = POLL_MS) => {
      if (alive && timer === undefined) {
        timer = window.setTimeout(() => { timer = undefined; void poll() }, ms)
      }
    }
    const poll = async () => {
      if (!alive || inFlight) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') { schedule(); return }
      inFlight = true
      try {
        const raw = await invokeHost('ordinary_task_action', { op: 'monitor-summary' })
        if (!alive) return
        const parsed = parseOrdinarySummary(raw)
        if (!parsed) setState(prev => ({ data: prev.data, error: '普通任务统计响应格式无效', loading: false }))
        else setState({ data: parsed, error: null, loading: false })
      } catch (error) {
        if (!alive) return
        setState(prev => ({ data: prev.data, error: errorLabel(error), loading: false }))
      } finally {
        inFlight = false
        if (alive) schedule()
      }
    }
    const onVisibility = () => {
      if (document.visibilityState !== 'hidden') {
        if (timer !== undefined) { window.clearTimeout(timer); timer = undefined }
        void poll()
      }
    }
    const hasVisibilityEvents = typeof document !== 'undefined' && typeof document.addEventListener === 'function'
    if (hasVisibilityEvents) document.addEventListener('visibilitychange', onVisibility)
    void poll()
    return () => {
      alive = false
      if (timer !== undefined) window.clearTimeout(timer)
      if (hasVisibilityEvents) document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [invokeHost, refresh])

  const data = state.data
  const status = data ? data.status : state.error ? 'error' : 'loading'
  const statusText = status === 'ok' ? '已更新' : status === 'empty' ? '暂无记录' : status === 'no_database' ? '无任务库' : status === 'error' ? '暂不可用' : '加载中'
  const windowText = data ? data.window.from + ' 至 ' + data.window.to + '（UTC）' : '最近 7 个 UTC 自然日'
  return (
    <section className="otm-panel" aria-label="普通任务本地统计">
      <header className="otm-head">
        <div className="otm-heading">
          <h3 className="otm-title">普通任务统计</h3>
          <p className="otm-scope">仅本地普通任务库 · 按最后更新时间分桶 · 排除草稿与未来时间 · 不与试验/历史指标合并</p>
        </div>
        <div className="otm-head-meta">
          <span className="otm-window">{windowText}</span>
          <span className="otm-status" data-status={status}>{statusText}</span>
        </div>
      </header>
      {state.error && <p className="otm-error-note" role="alert">{data ? '刷新失败：' + state.error + '（显示上次结果）' : state.error}</p>}
      {!data && !state.error && <div className="otm-empty">正在读取普通任务统计</div>}
      {!data && state.error && <div className="otm-empty otm-error">普通任务统计暂不可用</div>}
      {data && data.status !== 'ok' && (
        <div className="otm-empty">
          {data.status === 'no_database' ? '未发现本地普通任务库（不会自动创建）' : '最近 7 个 UTC 自然日暂无普通任务记录'}
        </div>
      )}
      {data && data.status === 'ok' && (
        <div className="otm-body">
          <div className="otm-metrics">
            <div className="otm-metric" aria-label="窗口内普通任务数">
              <span className="otm-metric-label">窗口内任务</span>
              <strong className="otm-metric-value">{format(data.totals.jobs)}</strong>
              <span className="otm-metric-note">排除草稿与未来时间</span>
            </div>
            <div className="otm-metric" aria-label="入库行数">
              <span className="otm-metric-label">入库行数</span>
              <strong className="otm-metric-value">{format(data.totals.rows)}</strong>
              <span className="otm-metric-note">含失败/阻止/停止批次已入库行</span>
            </div>
            <div className="otm-metric" aria-label="终态成功率">
              <span className="otm-metric-label">终态成功率</span>
              <strong className="otm-metric-value">{data.totals.successRatePct === null ? '—' : format(data.totals.successRatePct) + '%'}</strong>
              <span className="otm-metric-note">完成 ÷ (完成+失败+阻止)</span>
            </div>
            <div className="otm-metric" aria-label="停止任务数">
              <span className="otm-metric-label">停止</span>
              <strong className="otm-metric-value">{format(data.totals.stopped)}</strong>
              <span className="otm-metric-note">单列，不计入成功率分母</span>
            </div>
          </div>
          <ul className="otm-states" aria-label="普通任务状态分布">
            {STATE_LABELS.map(item => (
              <li className={'otm-state' + (item.key === 'stopped' ? ' otm-state-stopped' : '')} key={item.key}>
                <span className="otm-state-name">{item.label}</span>
                <b className="otm-state-count">{format(data.totals[item.key])}</b>
              </li>
            ))}
            {data.totals.otherState > 0 && (
              <li className="otm-state"><span className="otm-state-name">其他状态</span><b className="otm-state-count">{format(data.totals.otherState)}</b></li>
            )}
          </ul>
          <div className="otm-chart-block">
            <div className="otm-section-head">
              <h4 className="otm-subtitle">最近 7 个 UTC 自然日</h4>
              <div className="otm-legend">
                <span className="otm-legend-item"><i className="otm-swatch-jobs" />任务</span>
                <span className="otm-legend-item"><i className="otm-swatch-rows" />入库行</span>
              </div>
            </div>
            <DayChart days={data.days} />
          </div>
          <div className="otm-reasons">
            <div className="otm-section-head">
              <h4 className="otm-subtitle">异常原因分组</h4>
              <span className="otm-subnote">仅失败与阻止 · 白名单外归入“其他”</span>
            </div>
            {data.reasons.length === 0 ? (
              <div className="otm-inline-empty">窗口内暂无失败或阻止记录</div>
            ) : (
              <ul className="otm-reason-list">
                {data.reasons.map(reason => (
                  <li className="otm-reason" key={reason.code}>
                    <span className="otm-reason-name">{REASON_LABELS[reason.code] ?? reason.code}</span>
                    <span className="otm-reason-count">{format(reason.count)} 次</span>
                    <span className="otm-reason-pct">{format(Math.round((reason.count * 1000) / (data.totals.failed + data.totals.blocked)) / 10)}%</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
      <OrdinaryMonitorAlerts invokeHost={invokeHost} refresh={refresh} onOpenResult={onOpenResult}/>
      <p className="otm-note">统计口径：仅统计本地普通任务库；按最后更新时间（updated）分桶，不推测开始或结束日期；终态成功率分母仅完成、失败、阻止，停止单列，运行中与暂停不入分母；入库行数包含部分失败批次，不读取行内容；不推算并行容量或队列等待时长。</p>
    </section>
  )
})