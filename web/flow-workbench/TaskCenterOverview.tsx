import { useEffect, useState } from 'react'
import { Cpu } from 'lucide-react'

export type TaskCenterStatusKey = 'running' | 'completed' | 'paused' | 'failed' | 'pending'
export type TaskCenterStatusGroup = { key: TaskCenterStatusKey; label: string; count: number }
export type TaskCenterSummary = { total: number; groups: TaskCenterStatusGroup[] }
export type TaskCenterSpeedSeries = { current: number; points: number[] }
export type TaskCenterRequestSuccess = { pct: number; points: number[] }

type HostSample = {
  at: number
  idle?: bigint
  total?: bigint
  cpu: number | null
  usedMb: number | null
  totalMb: number | null
}
type HostTelemetry = { status: 'loading' | 'ok' | 'unavailable'; sample: HostSample | null }

const HOST_SAMPLE_MS = 5000
const RING_RADIUS = 42.5
const RING_VIEW = 96

const countFormat = new Intl.NumberFormat('zh-CN')
const oneDecimal = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 1, maximumFractionDigits: 1 })
const compactOne = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/** Read-only validation of `flow_v2_scheduler` `monitor_host_sample`; CPU only from a validated tick delta. */
export function parseHostSample(value: unknown, previous?: HostSample): HostSample | null {
  const obj = asObject(value)
  if (!obj || obj.ok !== true) return null
  const at = finiteNonNegative(obj.sampledAtMs)
  if (at === null || at === 0 || at > 8.64e15) return null
  const cpuRaw = asObject(obj.cpu)
  const memRaw = asObject(obj.memory)
  let idle: bigint | undefined
  let total: bigint | undefined
  try {
    if (typeof cpuRaw?.idleTicks === 'string' && typeof cpuRaw.totalTicks === 'string') {
      idle = BigInt(cpuRaw.idleTicks)
      total = BigInt(cpuRaw.totalTicks)
      if (idle < 0n || total < idle) {
        idle = undefined
        total = undefined
      }
    }
  } catch {
    idle = undefined
    total = undefined
  }
  let cpu: number | null = null
  if (
    idle !== undefined && total !== undefined &&
    previous?.idle !== undefined && previous.total !== undefined &&
    at > previous.at
  ) {
    const idleDelta = idle - previous.idle
    const totalDelta = total - previous.total
    if (totalDelta > 0n && idleDelta >= 0n && idleDelta <= totalDelta) {
      cpu = Number((totalDelta - idleDelta) * 1000n / totalDelta) / 10
    }
  }
  const totalMb = finiteNonNegative(memRaw?.totalMb)
  const availableMb = finiteNonNegative(memRaw?.availableMb)
  const usedMb = totalMb !== null && totalMb > 0 && availableMb !== null && availableMb <= totalMb
    ? totalMb - availableMb
    : null
  return { at, idle, total, cpu, usedMb, totalMb: usedMb !== null ? totalMb : null }
}

function useHostTelemetry(invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>): HostTelemetry {
  const [state, setState] = useState<HostTelemetry>(() => ({
    status: invokeHost ? 'loading' : 'unavailable',
    sample: null,
  }))

  useEffect(() => {
    if (!invokeHost) {
      setState({ status: 'unavailable', sample: null })
      return
    }
    let alive = true
    let timer: number | undefined
    let waiting = false
    setState(prev => (prev.status === 'loading' && prev.sample === null ? prev : { status: 'loading', sample: null }))

    const schedule = (ms = HOST_SAMPLE_MS): void => {
      if (!alive || timer !== undefined) return
      timer = window.setTimeout(() => {
        timer = undefined
        void poll()
      }, ms)
    }
    const poll = async (): Promise<void> => {
      if (!alive || waiting) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        schedule()
        return
      }
      waiting = true
      try {
        const raw = await invokeHost('flow_v2_scheduler', { action: 'monitor_host_sample', payload: {} })
        if (!alive) return
        setState(prev => {
          const parsed = parseHostSample(raw, prev.sample ?? undefined)
          if (!parsed || (parsed.idle === undefined && parsed.usedMb === null)) return { status: 'unavailable', sample: null }
          if (prev.sample && parsed.at <= prev.sample.at) return prev
          return { status: 'ok', sample: parsed }
        })
      } catch {
        if (alive) setState({ status: 'unavailable', sample: null })
      } finally {
        waiting = false
        schedule()
      }
    }
    const onVisibility = (): void => {
      if (typeof document === 'undefined' || document.visibilityState === 'hidden') return
      if (timer !== undefined) {
        window.clearTimeout(timer)
        timer = undefined
      }
      void poll()
    }
    const canListen = typeof document !== 'undefined' && typeof document.addEventListener === 'function'
    if (canListen) document.addEventListener('visibilitychange', onVisibility)
    void poll()
    return () => {
      alive = false
      if (timer !== undefined) window.clearTimeout(timer)
      if (canListen) document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [invokeHost])

  return state
}

function safePoints(points: unknown, maximum?: number): number[] {
  if (!Array.isArray(points)) return []
  const out: number[] = []
  for (const item of points) {
    if (typeof item !== 'number' || !Number.isFinite(item) || item < 0) continue
    if (maximum !== undefined && item > maximum) continue
    out.push(item)
  }
  return out
}

/** Small solid sparkline: renders only from supplied observed samples (never synthesized). */
export function TaskCenterSparkline({ points, tone, label }: { points: number[]; tone: 'green' | 'blue'; label: string }) {
  if (points.length < 2) return null
  const width = 220
  const height = 44
  const pad = 4
  const min = Math.min(...points)
  const max = Math.max(...points)
  const span = max - min
  const x = (index: number): number => pad + (index / (points.length - 1)) * (width - pad * 2)
  const y = (value: number): number => span > 0
    ? pad + (1 - (value - min) / span) * (height - pad * 2)
    : height / 2
  const d = points.map((value, index) => `${index === 0 ? 'M' : 'L'}${x(index).toFixed(2)},${y(value).toFixed(2)}`).join(' ')
  return (
    <svg
      className={`tc-ov-spark is-${tone}`}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={label}
    >
      <path className="tc-ov-spark-guide" d={`M0 ${height - 1} H${width}`} />
      <path className="tc-ov-spark-line" d={d} />
    </svg>
  )
}

function formatGb(mb: number): string {
  return compactOne.format(mb / 1024)
}

function clampPercent(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null
  return Math.max(0, Math.min(100, value))
}

export function TaskCenterOverview({
  summary,
  speed,
  running,
  requestSuccess = null,
  invokeHost,
}: {
  summary: TaskCenterSummary
  speed: TaskCenterSpeedSeries | null
  running: boolean
  requestSuccess?: TaskCenterRequestSuccess | null
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
}) {
  const telemetry = useHostTelemetry(invokeHost)
  const total = Math.max(0, Math.floor(summary.total))
  const groups = summary.groups
  const countsTotal = groups.reduce((sum, group) => sum + Math.max(0, group.count), 0) || 1

  const safeSpeed = speed
    && Number.isFinite(speed.current) && speed.current >= 0
    && safePoints(speed.points).length > 0
    ? { current: speed.current, points: safePoints(speed.points) }
    : null

  const requestPct = requestSuccess
    && typeof requestSuccess.pct === 'number' && Number.isFinite(requestSuccess.pct)
    && requestSuccess.pct >= 0 && requestSuccess.pct <= 100
    ? requestSuccess.pct
    : null
  const requestPts = requestPct !== null ? safePoints(requestSuccess?.points, 100) : []

  const sample = telemetry.status === 'ok' ? telemetry.sample : null
  const cpuPct = clampPercent(sample?.cpu ?? null)
  const memPct = sample && sample.usedMb !== null && sample.totalMb !== null && sample.totalMb > 0
    ? clampPercent((sample.usedMb / sample.totalMb) * 100)
    : null
  const cpuState = telemetry.status === 'unavailable'
    ? 'unavailable'
    : cpuPct !== null
      ? 'ready'
      : sample && sample.idle === undefined
        ? 'unavailable'
        : 'collecting'
  const cpuText = cpuPct !== null ? `${oneDecimal.format(cpuPct)}%` : cpuState === 'collecting' ? '采样中' : '—'
  const memText = memPct !== null && sample && sample.usedMb !== null && sample.totalMb !== null
    ? `${formatGb(sample.usedMb)} / ${formatGb(sample.totalMb)} GB`
    : '—'

  let offset = 0
  const ringLabel = `任务总数 ${countFormat.format(total)}；` + groups.map(group => `${group.label} ${group.count}`).join('，')

  return (
    <section className="tc-overview-panel" aria-label="运行概览">
      <div className="tc-ov-cell tc-ov-total">
        <div className="tc-ov-ring-wrap">
          <svg className="tc-ov-ring" viewBox={`0 0 ${RING_VIEW} ${RING_VIEW}`} role="img" aria-label={ringLabel}>
            <circle className="tc-ov-ring-track" cx={RING_VIEW / 2} cy={RING_VIEW / 2} r={RING_RADIUS} />
            <g transform={`rotate(-90 ${RING_VIEW / 2} ${RING_VIEW / 2})`}>
              {total > 0 && groups.map(group => {
                const share = Math.max(0, group.count) / countsTotal * 100
                const dash = share
                const segOffset = -offset
                offset += share
                if (dash <= 0) return null
                return (
                  <circle
                    key={group.key}
                    className="tc-ov-ring-seg"
                    data-tone={group.key}
                    cx={RING_VIEW / 2}
                    cy={RING_VIEW / 2}
                    r={RING_RADIUS}
                    pathLength={100}
                    strokeDasharray={`${dash} ${100 - dash}`}
                    strokeDashoffset={segOffset}
                  />
                )
              })}
            </g>
          </svg>
          <div className="tc-ov-ring-center">
            <strong>{countFormat.format(total)}</strong>
            <span>任务总数</span>
          </div>
        </div>
        <ul className="tc-ov-status-list" aria-label="任务状态分布">
          {groups.map(group => (
            <li key={group.key}>
              <i className="tc-ov-dot" data-tone={group.key} aria-hidden="true" />
              <span>{group.label}</span>
              <b>{countFormat.format(Math.max(0, group.count))}</b>
            </li>
          ))}
        </ul>
      </div>

      <div className="tc-ov-cell tc-ov-speed">
        <div className="tc-ov-cell-head" title="仅展示当前已观测运行的真实速度采样，不代表其他任务是否在运行">
          <span>当前观测运行速度</span>
          {safeSpeed && <em className="tc-ov-live-tag" data-tone="green">实时</em>}
        </div>
        <div className="tc-ov-big">
          <strong className={safeSpeed ? undefined : 'is-missing'}>{safeSpeed ? oneDecimal.format(safeSpeed.current) : '—'}</strong>
          {safeSpeed && <span>条/分钟</span>}
        </div>
        <p className="tc-ov-sub" title={safeSpeed
          ? `仅当前已观测运行；已观测 ${safeSpeed.points.length} 个真实采样区间，不代表其他任务是否在运行`
          : running
            ? '当前已观测运行暂无足够真实采样，不能据此判断其他任务是否在运行'
            : '当前没有可用于速度计算的观测运行样本，不代表其他任务没有在运行'}>
          {safeSpeed
            ? `已观测 ${safeSpeed.points.length} 个真实采样区间`
            : running
              ? '当前观测运行样本不足'
              : '无当前观测运行样本'}
        </p>
        {safeSpeed && safeSpeed.points.length >= 2
          ? <TaskCenterSparkline points={safeSpeed.points} tone="green" label="实时采集速度采样线" />
          : <div className="tc-ov-chart-empty">{safeSpeed ? '采样积累中' : running ? '等待有效采样' : '暂无可计算速度'}</div>}
      </div>

      <div className="tc-ov-cell tc-ov-success">
        <div className="tc-ov-cell-head" title="请求级成功率；未接入可验证的请求级数据时不显示估算值">
          <span>请求成功率</span>
        </div>
        <div className="tc-ov-big">
          <strong className={requestPct !== null ? undefined : 'is-missing'}>{requestPct !== null ? compactOne.format(requestPct) : '—'}</strong>
          {requestPct !== null && <span>%</span>}
        </div>
        <p className="tc-ov-sub" title={requestPct !== null ? '来自真实请求级样本' : '当前无请求级样本，不以任务运行成功率替代，也不生成估算值'}>
          {requestPct !== null ? `请求级样本 ${requestPts.length} 个` : '无请求级样本'}
        </p>
        {requestPct !== null && requestPts.length >= 2
          ? <TaskCenterSparkline points={requestPts} tone="blue" label="请求成功率采样线" />
          : <div className="tc-ov-chart-empty">暂无可验证的请求级数据</div>}
      </div>

      <div className="tc-ov-cell tc-ov-host">
        <div className="tc-ov-cell-head" title="通过只读本机遥测采样的 CPU 与内存占用">
          <span>主机资源</span>
          <em className="tc-ov-src"><Cpu size={14} strokeWidth={1.7} aria-hidden="true" />本机遥测</em>
        </div>
        <div className="tc-ov-meter">
          <div className="tc-ov-meter-head"><span>CPU</span><strong>{cpuText}</strong></div>
          {cpuPct !== null
            ? <progress className="tc-ov-progress" max={100} value={cpuPct} aria-label="CPU 使用率" />
            : <div className="tc-ov-progress-track" aria-hidden="true" />}
        </div>
        <div className="tc-ov-meter">
          <div className="tc-ov-meter-head"><span>内存</span><strong>{memText}</strong></div>
          {memPct !== null
            ? <progress className="tc-ov-progress" max={100} value={memPct} aria-label="内存占用" />
            : <div className="tc-ov-progress-track" aria-hidden="true" />}
        </div>
        <p className="tc-ov-sub">
          {telemetry.status === 'unavailable'
            ? '遥测不可用'
            : cpuPct === null
              ? 'CPU 需两次有效宿主采样'
              : '只读本机遥测 · 5 秒采样'}
        </p>
      </div>
    </section>
  )
}