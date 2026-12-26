import type { AgentTurn, TurnUsage } from './AiCollectFeed'
import type { CliProviderView } from '../settings/model-prefs'
import type { AiUsageTokenFormat } from '../settings/device-settings'
import {
  formatContextWindowTokens,
  resolveLatestContext,
  type ContextSnapshot,
} from './ai-context-window'
import {
  TurnUsageFooter,
  formatExactTokens,
  formatUsageTokens,
  formatUsageCost,
  formatUsageDuration,
  usageModelLabel,
  useDeviceSettingsSnapshot,
} from './AiCollectFeed'

function formatStripZero(text: string): string {
  return text.replace(/\.0+$/, '').replace(/(\.\d*[1-9])0+$/, '$1')
}

function formatContextCount(n: number, format: AiUsageTokenFormat): string {
  return format === 'exact' ? formatExactTokens(n) : formatContextWindowTokens(n)
}

function usagePrompt(u: TurnUsage): number {
  return Math.max(0, Number(u.promptTokens || 0))
}

function usageCompletion(u: TurnUsage): number {
  return Math.max(0, Number(u.completionTokens || 0))
}

function usageTotal(u: TurnUsage): number {
  const explicit = Number(u.totalTokens || 0)
  return explicit > 0 ? explicit : usagePrompt(u) + usageCompletion(u)
}

function usageCachePct(u: TurnUsage): number | null {
  if (u.cacheHitPercent != null && Number.isFinite(Number(u.cacheHitPercent))) {
    return Math.min(100, Math.max(0, Number(u.cacheHitPercent)))
  }
  const prompt = usagePrompt(u)
  const cached = Math.max(0, Number(u.cachedTokens || 0))
  return prompt > 0 && cached > 0 ? Math.min(100, (cached / prompt) * 100) : null
}

function latestTpsOf(u: TurnUsage): number | null {
  if (Number(u.tps) > 0) return Number(u.tps)
  const calls = Array.isArray(u.calls) ? u.calls : []
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const call = calls[i]!
    if (call.tps != null && Number(call.tps) > 0) return Number(call.tps)
  }
  return null
}

type UsageRow = { turn: AgentTurn; usage: TurnUsage }
type UsageSummary = {
  rows: UsageRow[]
  latest: UsageRow
  totalPrompt: number
  totalCompletion: number
  totalTokens: number
  totalCost: number
  totalRequests: number
  anyEstimated: boolean
  avgTps: number | null
  peakTps: number | null
  latestTps: number | null
  cachePct: number | null
  latestModel: string
}

function summarizeUsage(rows: UsageRow[], cliProviders?: CliProviderView[]): UsageSummary {
  let totalPrompt = 0
  let totalCompletion = 0
  let totalTokens = 0
  let totalCost = 0
  let totalRequests = 0
  let totalCached = 0
  let weightedOutput = 0
  let weightedDurationMs = 0
  let anyEstimated = false
  let peakTps: number | null = null
  const cacheSamples: number[] = []
  const tpsSamples: number[] = []

  const noteTps = (value: number | null | undefined) => {
    if (value == null || !Number.isFinite(Number(value))) return
    const n = Number(value)
    if (n <= 0) return
    tpsSamples.push(n)
    if (peakTps == null || n > peakTps) peakTps = n
  }

  for (const { turn, usage } of rows) {
    const prompt = usagePrompt(usage)
    const completion = usageCompletion(usage)
    totalPrompt += prompt
    totalCompletion += completion
    totalTokens += usageTotal(usage)
    totalRequests += Math.max(0, Number(usage.requests || 0))
    totalCached += Math.max(0, Number(usage.cachedTokens || 0))
    totalCost += Number.isFinite(Number(usage.costUsd)) ? Number(usage.costUsd) : Number(turn.costUsd || 0)
    if (usage.estimated) anyEstimated = true

    const cachePct = usageCachePct(usage)
    if (cachePct != null) cacheSamples.push(cachePct)

    const calls = Array.isArray(usage.calls) ? usage.calls : []
    let usedCallSpeed = false
    for (const call of calls) {
      const out = Math.max(0, Number(call.completionTokens || 0))
      const dur = Math.max(0, Number(call.durationMs || 0))
      if (out > 0 && dur > 0) {
        const speed = (out * 1000) / dur
        weightedOutput += out
        weightedDurationMs += dur
        usedCallSpeed = true
        if (peakTps == null || speed > peakTps) peakTps = speed
      }
      noteTps(call.tps)
    }
    if (!usedCallSpeed && completion > 0 && Number(usage.durationMs || 0) > 0) {
      const speed = (completion * 1000) / Number(usage.durationMs)
      weightedOutput += completion
      weightedDurationMs += Number(usage.durationMs)
      if (peakTps == null || speed > peakTps) peakTps = speed
    }
    noteTps(usage.tps)
  }

  const latest = rows[rows.length - 1]!
  const latestUsage = latest.usage
  const latestModel = usageModelLabel(latestUsage, cliProviders, latest.turn.usedModel)
  const avgTps = weightedDurationMs > 0
    ? (weightedOutput * 1000) / weightedDurationMs
    : tpsSamples.length > 0
      ? tpsSamples.reduce((sum, value) => sum + value, 0) / tpsSamples.length
      : null
  const cachePct = totalCached > 0 && totalPrompt > 0
    ? Math.min(100, (totalCached / totalPrompt) * 100)
    : cacheSamples.length > 0
      ? cacheSamples[cacheSamples.length - 1]!
      : null

  return {
    rows,
    latest,
    totalPrompt,
    totalCompletion,
    totalTokens,
    totalCost,
    totalRequests: totalRequests > 0 ? totalRequests : rows.length,
    anyEstimated,
    avgTps,
    peakTps,
    latestTps: latestTpsOf(latestUsage),
    cachePct,
    latestModel,
  }
}

type UsageSegment = {
  kind: 'cache' | 'input' | 'output' | 'free'
  label: string
  tokens: number
}

function MeterRects({
  segments,
  denominator,
  tokenFormat,
}: {
  segments: UsageSegment[]
  denominator: number
  tokenFormat: AiUsageTokenFormat
}) {
  let offset = 0
  const rects = segments
    .filter(segment => segment.tokens > 0)
    .map(segment => {
      const width = Math.max(0.5, (segment.tokens / denominator) * 100)
      const rect = {
        kind: segment.kind,
        x: offset,
        width: Math.max(0.5, width - (offset > 0 ? 0.7 : 0)),
      }
      offset += width
      return rect
    })
  return (
    <svg
      className="ai-usage-meter"
      viewBox="0 0 100 7"
      preserveAspectRatio="none"
      role="img"
      aria-label={segments
        .map(segment => `${segment.label} ${formatUsageTokens(segment.tokens, tokenFormat)}`)
        .join('，')}
    >
      <rect className="ai-usage-meter-track" x="0" y="0" width="100" height="7" rx="3.5" />
      {rects.map(rect => (
        <rect
          key={rect.kind}
          className="ai-usage-meter-seg"
          data-kind={rect.kind}
          x={rect.x}
          y="0"
          width={rect.width}
          height="7"
          rx="3.5"
        />
      ))}
    </svg>
  )
}

function usageRowsOf(turns: AgentTurn[]): UsageRow[] {
  return turns
    .filter(turn => Boolean(turn.usage))
    .map(turn => ({ turn, usage: turn.usage as TurnUsage }))
}

export function AiContextPopover({
  turns,
  cliProviders,
  modelSnapshot,
}: {
  turns: AgentTurn[]
  cliProviders?: CliProviderView[]
  modelSnapshot?: ContextSnapshot
}) {
  const { aiUsageTokenFormat: tokenFormat } = useDeviceSettingsSnapshot()
  const rows = usageRowsOf(turns)
  if (rows.length === 0) {
    return (
      <div className="ai-usage-pop" data-testid="ai-context-popover">
        <div className="ai-cmd-menu-empty">还没有用量记录</div>
      </div>
    )
  }

  const summary = summarizeUsage(rows, cliProviders)
  const latestUsage = summary.latest.usage
  const latestTurn = summary.latest.turn
  const latestCalls = Array.isArray(latestUsage.calls) ? latestUsage.calls : []
  const lastCall = latestCalls[latestCalls.length - 1]
  const prompt = lastCall ? Math.max(0, Number(lastCall.promptTokens || usagePrompt(latestUsage))) : usagePrompt(latestUsage)
  const completion = usageCompletion(latestUsage)
  const contextInfo = resolveLatestContext(turns, cliProviders, modelSnapshot)
  const contextLimit = contextInfo?.limit ?? null
  const contextUsed = contextInfo?.usedTokens ?? prompt
  const hasWindow = contextLimit != null && contextInfo?.percentLabel != null
  const cachedTokens = Math.min(prompt, Math.max(0, Number(lastCall?.cachedTokens ?? latestUsage.cachedTokens ?? 0)))
  const newInput = cachedTokens > 0 ? Math.max(0, prompt - cachedTokens) : prompt
  const segments: UsageSegment[] = []
  let denominator: number
  if (hasWindow && contextLimit != null) {
    denominator = contextLimit
    segments.push({ kind: 'input', label: '输入上下文', tokens: contextUsed })
    segments.push({ kind: 'free', label: '剩余空间', tokens: Math.max(0, contextLimit - contextUsed) })
  } else {
    denominator = Math.max(1, prompt + completion)
    if (cachedTokens > 0) segments.push({ kind: 'cache', label: '缓存复用输入', tokens: cachedTokens })
    segments.push({ kind: 'input', label: cachedTokens > 0 ? '新增输入' : '输入上下文', tokens: newInput })
    segments.push({ kind: 'output', label: '输出', tokens: completion })
  }
  const durationMs = Number(latestTurn.durationMs ?? latestUsage.durationMs ?? 0)
  const cost = Number.isFinite(Number(latestUsage.costUsd)) ? Number(latestUsage.costUsd) : Number(latestTurn.costUsd || 0)
  const latestCache = cachedTokens > 0 && prompt > 0
    ? Math.min(100, (cachedTokens / prompt) * 100)
    : usageCachePct(latestUsage)

  return (
    <div className="ai-usage-pop" data-testid="ai-context-popover">
      <div className="ai-usage-section">
        <div className="ai-usage-section-head">
          <span>上下文情况</span>
          <span className="ai-usage-head-meta">{summary.latestModel}</span>
        </div>
        {hasWindow ? (
          <div className="ai-usage-hero">
            <span className="ai-usage-hero-main">已使用 {contextInfo?.percentLabel}</span>
            <span className="ai-usage-hero-sub">
              {formatContextCount(contextUsed, tokenFormat)} / {formatContextCount(contextLimit ?? 0, tokenFormat)}
            </span>
          </div>
        ) : (
          <div className="ai-usage-hero">
            <span className="ai-usage-hero-main">输入上下文 {formatUsageTokens(prompt, tokenFormat)} tokens</span>
            <span className="ai-usage-hero-sub">输出 {formatUsageTokens(completion, tokenFormat)}</span>
          </div>
        )}
        <MeterRects segments={segments} denominator={denominator} tokenFormat={tokenFormat} />
        <div className="ai-usage-breakdown">
          {segments.map(segment => (
            <div key={segment.kind} className="ai-usage-breakdown-row">
              <span className="ai-usage-swatch" data-kind={segment.kind} />
              <span className="ai-usage-breakdown-label">{segment.label}</span>
              <span className="ai-usage-breakdown-tokens">{formatUsageTokens(segment.tokens, tokenFormat)}</span>
              <span className="ai-usage-breakdown-pct">
                {hasWindow && contextLimit != null
                  ? segment.kind === 'input'
                    ? contextInfo?.percentLabel
                    : `${formatStripZero(Math.max(0, 100 - (contextInfo?.usedPercent ?? 0)).toFixed(1))}%`
                  : `${((segment.tokens / denominator) * 100).toFixed(1)}%`}
              </span>
            </div>
          ))}
          {hasWindow && cachedTokens > 0 && (
            <div className="ai-usage-breakdown-row">
              <span className="ai-usage-swatch" data-kind="cache" />
              <span className="ai-usage-breakdown-label">其中缓存复用</span>
              <span className="ai-usage-breakdown-tokens">{formatUsageTokens(cachedTokens, tokenFormat)}</span>
              <span className="ai-usage-breakdown-pct">{latestCache != null ? `${latestCache.toFixed(1)}%` : '—'}</span>
            </div>
          )}
        </div>
      </div>

      <div className="ai-usage-divider" />

      <div className="ai-usage-section">
        <div className="ai-usage-kv">
          <span>模型</span>
          <b className="ai-usage-truncate">{summary.latestModel}</b>
        </div>
        {contextLimit != null && (
          <div className="ai-usage-kv">
            <span>上下文窗口</span>
            <b>{formatContextCount(contextLimit, tokenFormat)}</b>
          </div>
        )}
        <div className="ai-usage-kv">
          <span>上下文 Token</span>
          <b>{formatUsageTokens(contextUsed, tokenFormat)}</b>
        </div>
        <div className="ai-usage-kv">
          <span>缓存命中</span>
          <b>{latestCache != null ? `${latestCache.toFixed(1)}%` : cachedTokens > 0 ? formatUsageTokens(cachedTokens, tokenFormat) : '—'}</b>
        </div>
        <div className="ai-usage-kv">
          <span>输出</span>
          <b>{formatUsageTokens(completion, tokenFormat)}</b>
        </div>
        {durationMs > 0 && (
          <div className="ai-usage-kv">
            <span>本轮用时</span>
            <b>{formatUsageDuration(durationMs)}</b>
          </div>
        )}
        <div className="ai-usage-kv">
          <span>参考费用</span>
          <b>{latestUsage.estimated ? '≈ ' : ''}{formatUsageCost(cost)}</b>
        </div>
        {latestUsage.estimated && (
          <div className="ai-usage-note">该模型未返回官方 usage，Token、速度与费用按输入输出字符数估算。</div>
        )}
      </div>
    </div>
  )
}

export function AiSessionStatsPopover({
  turns,
  cliProviders,
}: {
  turns: AgentTurn[]
  cliProviders?: CliProviderView[]
}) {
  const { aiUsageTokenFormat: tokenFormat } = useDeviceSettingsSnapshot()
  const rows = usageRowsOf(turns)
  if (rows.length === 0) {
    return (
      <div className="ai-usage-pop" data-testid="ai-stats-popover">
        <div className="ai-cmd-menu-empty">还没有用量记录</div>
      </div>
    )
  }

  const summary = summarizeUsage(rows, cliProviders)
  const recentTurns = [...rows].slice(-10).reverse()

  return (
    <div className="ai-usage-pop" data-testid="ai-stats-popover">
      <div className="ai-usage-section">
        <div className="ai-usage-section-head">
          <span>会话统计</span>
          {summary.anyEstimated && <span className="ai-usage-tag">含估算</span>}
        </div>
        <div className="ai-usage-kv">
          <span>轮次 / 请求</span>
          <b>{rows.length} / {summary.totalRequests}</b>
        </div>
        <div className="ai-usage-kv">
          <span>模型</span>
          <b className="ai-usage-truncate">{summary.latestModel}</b>
        </div>
        <div className="ai-usage-kv">
          <span>累计 Token</span>
          <b>{formatUsageTokens(summary.totalTokens, tokenFormat)}</b>
        </div>
        <div className="ai-usage-kv">
          <span>API 参考费用</span>
          <b>{summary.anyEstimated ? '≈ ' : ''}{formatUsageCost(summary.totalCost)}</b>
        </div>
        <div className="ai-usage-kv">
          <span>平均速度</span>
          <b>{summary.avgTps != null ? `${summary.avgTps.toFixed(1)} tok/s` : '—'}</b>
        </div>
        <div className="ai-usage-kv">
          <span>峰值速度</span>
          <b>{summary.peakTps != null ? `${summary.peakTps.toFixed(1)} tok/s` : '—'}</b>
        </div>
        <div className="ai-usage-kv">
          <span>最近速度</span>
          <b>{summary.latestTps != null ? `${summary.latestTps.toFixed(1)} tok/s` : '—'}</b>
        </div>
        <div className="ai-usage-kv">
          <span>缓存命中</span>
          <b>{summary.cachePct != null ? `${summary.cachePct.toFixed(1)}%` : '—'}</b>
        </div>
      </div>

      <div className="ai-usage-divider" />

      <div className="ai-usage-section">
        <div className="ai-usage-section-head">
          <span>每轮明细</span>
          <span className="ai-usage-head-meta">最近 {recentTurns.length} 轮</span>
        </div>
        <div className="ai-usage-turn-list">
          {recentTurns.map(({ turn }) => (
            <div key={turn.id} className="ai-usage-turn-item">
              <div className="ai-usage-turn-title" title={turn.submittedGoal || '（无标题）'}>
                {turn.submittedGoal || '（无标题）'}
              </div>
              <TurnUsageFooter turn={turn} cliProviders={cliProviders} />
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}