import { useEffect, useState, useSyncExternalStore, type RefObject } from 'react'
import type { WorkflowDocV2 } from './dsl'
import { AiCollectSchemaCard } from './AiCollectSchemaCard'
import type { DiscoveredApi, FieldStat } from './AiCollectSchemaCard'
import { cliModelLabel, type CliProviderView } from '../settings/model-prefs'
import {
  getDeviceSettings,
  subscribeDeviceSettings,
  type AiUsageTokenFormat,
} from '../settings/device-settings'

export type AgentEvent = {
  ts?: number
  event?: string
  phase?: string
  message?: string
  stepsUsed?: number
  totalTokens?: number
  text?: string
}

export type TurnUsageCall = {
  index?: number
  provider?: string
  protocol?: string
  model?: string
  actualModel?: string
  promptTokens?: number
  newInputTokens?: number
  completionTokens?: number
  cachedTokens?: number
  cacheWriteTokens?: number
  thinkingTokens?: number
  estimated?: boolean
  durationMs?: number
  tps?: number | null
}

export type TurnUsage = {
  requests?: number
  promptTokens?: number
  newInputTokens?: number
  completionTokens?: number
  totalTokens?: number
  cachedTokens?: number
  cacheWriteTokens?: number
  thinkingTokens?: number
  cacheHitPercent?: number | null
  hasCacheMetrics?: boolean
  tps?: number | null
  durationMs?: number
  estimated?: boolean
  costUsd?: number
  provider?: string
  protocol?: string
  model?: string
  actualModel?: string
  calls?: TurnUsageCall[]
}

export type RepairDiff = {
  target: string
  before: string
  after: string
}

export type AgentTurn = {
  id: string
  submittedUrl: string
  submittedGoal: string
  chatReply?: string
  streamText?: string
  startedAt?: number
  attachedNames: string[]
  mode: 'compile' | 'repair'
  runId: string | null
  status: string
  stepsUsed: number
  totalTokens: number
  costUsd: number
  usage?: TurnUsage | null
  durationMs?: number
  events: AgentEvent[]
  writeSummary: string
  errorText: string
  compiledDsl: WorkflowDocV2 | null
  sampleRows: Array<Record<string, string>>
  sampleCount: number
  coverage: number
  diffs: RepairDiff[]
  loadedSkills: string[]
  usedModel: string
  conversationPreview?: boolean
  sourceStrategy?: 'json_api' | 'dom'
  suggestedTableName?: string
  discoveredApis?: DiscoveredApi[]
  fieldStats?: FieldStat[]
}

export function useDeviceSettingsSnapshot() {
  return useSyncExternalStore(subscribeDeviceSettings, getDeviceSettings, getDeviceSettings)
}

export function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`
  return String(Math.round(n))
}

export function formatExactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  const whole = Math.round(n)
  return String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

export function formatUsageTokens(n: number, format: AiUsageTokenFormat = 'compact'): string {
  return format === 'exact' ? formatExactTokens(n) : formatCompactTokens(n)
}

export function formatUsageCost(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return '$0'
  if (v >= 0.01) return `$${v.toFixed(4)}`
  return `$${v.toFixed(5)}`
}

export function formatUsageDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(1)}s`
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`
}

export function usageModelLabel(usage: TurnUsage, cliProviders: CliProviderView[] | undefined, fallback: string): string {
  const provider = String(usage.provider || '').toLowerCase()
  const model = String(usage.model || '')
  const cli = cliProviders?.find(c => c.id === provider)
  if (cli && model) return cliModelLabel(cli, model)
  if (model) return model.replace(/^person-/, '')
  if (fallback) {
    const sep = fallback.indexOf(':')
    const raw = sep >= 0 ? fallback.slice(sep + 1) : fallback
    return raw.replace(/^person-/, '')
  }
  return '未知模型'
}

export function TurnUsageFooter({
  turn,
  cliProviders,
  defaultOpen,
}: {
  turn: AgentTurn
  cliProviders?: CliProviderView[]
  defaultOpen?: boolean
}) {
  const deviceSettings = useDeviceSettingsSnapshot()
  const tokenFormat = deviceSettings.aiUsageTokenFormat
  const [detailsOpen, setDetailsOpen] = useState<boolean>(() =>
    defaultOpen !== undefined ? defaultOpen : deviceSettings.aiUsageDetailsDefaultExpanded
  )
  const formatTokens = (value: number) => formatUsageTokens(value, tokenFormat)
  const u = turn.usage
  if (!u) return null
  const requests = Number(u.requests || 0)
  const promptTokens = Number(u.promptTokens || 0)
  const completionTokens = Number(u.completionTokens || 0)
  if (requests === 0 && promptTokens === 0 && completionTokens === 0) return null
  const estimated = Boolean(u.estimated)
  const modelLabel = usageModelLabel(u, cliProviders, turn.usedModel)
  const durationMs = Number(turn.durationMs ?? u.durationMs ?? 0)
  const cost = Number.isFinite(u.costUsd) ? Number(u.costUsd) : turn.costUsd
  const cachePct = u.cacheHitPercent
  const calls = Array.isArray(u.calls) ? u.calls : []
  const actualModel = String(u.actualModel || '')
  const totalTokens = promptTokens + completionTokens
  return (
    <details
      className="ai-turn-usage"
      data-testid="ai-turn-usage"
      open={detailsOpen}
      onToggle={event => {
        const nextOpen = event.currentTarget.open
        setDetailsOpen(prev => (prev === nextOpen ? prev : nextOpen))
      }}
    >
      <summary
        className="ai-usage-summary"
        title="点击展开本轮详细消耗"
        onClick={event => {
          event.preventDefault()
          setDetailsOpen(prev => !prev)
        }}
      >
        <span className="ai-usage-model">{modelLabel}</span>
        <span className="ai-usage-summary-main">{formatTokens(totalTokens)} tokens</span>
        {durationMs > 0 && <span className="ai-usage-summary-meta">{formatUsageDuration(durationMs)}</span>}
        <span className="ai-usage-caret" aria-hidden="true">›</span>
      </summary>
      <div className="ai-usage-detail">
        <div className="ai-usage-kv">
          <span>模型</span>
          <b>
            {modelLabel}
            {actualModel && actualModel !== u.model ? ` → ${actualModel}` : ''}
            <small className="ai-usage-sub">{u.provider || u.protocol || 'model'}{u.model ? `:${u.model}` : ''}</small>
          </b>
        </div>
        <div className="ai-usage-kv">
          <span>请求次数</span>
          <b>{requests} 次</b>
        </div>
        <div className="ai-usage-kv">
          <span>输入</span>
          <b>
            {formatTokens(promptTokens)}
            <small className="ai-usage-sub">
              新增 {formatTokens(Number(u.newInputTokens || 0))} / 缓存 {formatTokens(Number(u.cachedTokens || 0))}
              {Number(u.cacheWriteTokens || 0) > 0 ? ` / 缓存写入 ${formatTokens(Number(u.cacheWriteTokens || 0))}` : ''}
            </small>
          </b>
        </div>
        <div className="ai-usage-kv">
          <span>缓存命中</span>
          <b>{cachePct != null ? `${cachePct}%` : '未提供'}</b>
        </div>
        <div className="ai-usage-kv">
          <span>输出</span>
          <b>
            {formatTokens(completionTokens)}
            {Number(u.thinkingTokens || 0) > 0 && (
              <small className="ai-usage-sub">其中思考 {formatTokens(Number(u.thinkingTokens || 0))}</small>
            )}
          </b>
        </div>
        {u.tps != null && (
          <div className="ai-usage-kv">
            <span>平均速度</span>
            <b>{u.tps} tok/s</b>
          </div>
        )}
        {Number(u.durationMs || 0) > 0 && (
          <div className="ai-usage-kv">
            <span>模型用时</span>
            <b>{formatUsageDuration(Number(u.durationMs || 0))}</b>
          </div>
        )}
        {durationMs > 0 && (
          <div className="ai-usage-kv">
            <span>本轮用时</span>
            <b>{formatUsageDuration(durationMs)}</b>
          </div>
        )}
        <div className="ai-usage-kv">
          <span>参考费用</span>
          <b>
            {formatUsageCost(cost)}
            {estimated ? '（估算）' : ''}
          </b>
        </div>
        {calls.length > 0 && (
          <div className="ai-usage-calls">
            <div className="ai-usage-calls-title">请求明细</div>
            {calls.map((c, idx) => (
              <div key={idx} className="ai-usage-call-row">
                <span className="ai-usage-call-idx">#{c.index ?? idx + 1}</span>
                <span className="ai-usage-call-model">{c.model || modelLabel}</span>
                <span>
                  入 {formatTokens(Number(c.promptTokens || 0))}
                  {Number(c.cachedTokens || 0) > 0 ? `（缓存 ${formatTokens(Number(c.cachedTokens || 0))}）` : ''}
                </span>
                <span>出 {formatTokens(Number(c.completionTokens || 0))}</span>
                {Number(c.durationMs || 0) > 0 && <span>{formatUsageDuration(Number(c.durationMs || 0))}</span>}
                {c.tps != null && <span>{c.tps} tok/s</span>}
                {c.estimated && <span className="ai-usage-badge">估算</span>}
              </div>
            ))}
          </div>
        )}
        {estimated && (
          <div className="ai-usage-note">该模型未返回官方 usage，Token、速度与费用按输入输出字符数估算。</div>
        )}
      </div>
    </details>
  )
}

function TurnElapsedSeconds({
  startedAt,
  active,
  now,
}: {
  startedAt?: number
  active: boolean
  now?: number
}) {
  const [tick, setTick] = useState<number>(() => Date.now())
  useEffect(() => {
    if (!active || !startedAt || now !== undefined) return
    const update = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      setTick(Date.now())
    }
    update()
    const id = setInterval(update, 1000)
    const onVis = () => {
      if (document.visibilityState !== 'hidden') setTick(Date.now())
    }
    const hasVisEvents = typeof document !== 'undefined' && typeof document.addEventListener === 'function'
    if (hasVisEvents) document.addEventListener('visibilitychange', onVis)
    return () => {
      clearInterval(id)
      if (hasVisEvents) document.removeEventListener('visibilitychange', onVis)
    }
  }, [active, startedAt, now])
  const sec = startedAt ? Math.max(0, Math.floor(((now ?? tick) - startedAt) / 1000)) : 0
  return <span className="ai-thinking-elapsed">{sec}s</span>
}

export function AiCollectFeed({
  turns,
  cliProviders,
  busyCapture,
  feedEndRef,
  now,
  invokeHost,
  onSendControl,
  onCaptureLogin,
  onUpdateTurnDsl,
  onPersistTask,
  onOpenMonitor,
  onOpenDataCenter,
  onApplyAiDsl,
  onAdjustInPicker,
}: {
  turns: AgentTurn[]
  cliProviders?: CliProviderView[]
  busyCapture: boolean
  feedEndRef: RefObject<HTMLDivElement | null>
  now?: number
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  onSendControl: (turnId: string, runId: string | null, action: 'stop' | 'approve_write' | 'reject_write') => void
  onCaptureLogin: (url?: string) => void
  onUpdateTurnDsl?: (turnId: string, nextDsl: WorkflowDocV2) => void
  onPersistTask?: (doc: WorkflowDocV2, tableName: string) => string
  onOpenMonitor?: (doc: WorkflowDocV2) => void
  onOpenDataCenter?: (tableName: string) => void
  onAdjustInPicker?: (turn: AgentTurn) => void
  onApplyAiDsl?: (dsl: unknown, autoRun?: boolean) => void
}) {
  if (turns.length === 0) {
    return (
      <div className="ai-hero-center">
        <h1 className="ai-hero-title">今天想采集什么数据？</h1>
      </div>
    )
  }

  return (
    <div className="ai-feed" aria-label="AI 采集会话流">
      {turns.map(turn => {
        const turnBusy = turn.status === 'running' || turn.status === 'awaiting_write_confirm'
        const isChatTurn = Boolean(turn.conversationPreview)
        const chatStreaming = isChatTurn && turn.status === 'running'
        const streamingReply = chatStreaming ? (turn.streamText || '') : ''

        const writeConfirmBlock = turn.status === 'awaiting_write_confirm' ? (
          <div className="fw2-issue" data-level="warning" aria-label="写入操作二次确认">
            <strong>写入操作需二次确认：{turn.writeSummary}</strong>
            <div className="fw2-row">
              <button
                type="button"
                className="fw2-primary"
                onClick={() => onSendControl(turn.id, turn.runId, 'approve_write')}
              >
                确认允许执行
              </button>
              <button
                type="button"
                className="fw2-danger"
                onClick={() => onSendControl(turn.id, turn.runId, 'reject_write')}
              >
                拒绝并中止
              </button>
            </div>
          </div>
        ) : null

        const pausedBlock = turn.status === 'paused_needs_human' ? (
          <div className="fw2-issue" data-level="warning">
            <strong>目标站触发登录/人机验证：</strong>
            <button
              type="button"
              className="fw2-primary"
              disabled={busyCapture}
              onClick={() => onCaptureLogin(turn.submittedUrl)}
            >
              打开可见浏览器手动登录并保存会话
            </button>
          </div>
        ) : null

        const diffsBlock = turn.diffs.length > 0 ? (
          <div className="ai-result-card" aria-label="AI 修复前后 Diff 对比">
            <strong>修复前后选择器 Diff（共 {turn.diffs.length} 处）</strong>
            {turn.diffs.map((d, i) => (
              <div key={i} className="ai-turn-url">
                {d.target}：{d.before || '空'} → {d.after}
              </div>
            ))}
          </div>
        ) : null

        const schemaCard = turn.compiledDsl ? (
          <AiCollectSchemaCard
            dsl={turn.compiledDsl}
            turnId={turn.id}
            turnStatus={turn.status}
            conversationPreview={turn.conversationPreview}
            onAdjustInPicker={() => onAdjustInPicker?.(turn)}
            sampleRows={turn.sampleRows}
            sampleCount={turn.sampleCount}
            coverage={turn.coverage}
            fieldStats={turn.fieldStats}
            sourceStrategy={turn.sourceStrategy}
            suggestedTableName={turn.suggestedTableName}
            discoveredApis={turn.discoveredApis}
            usedModel={turn.usedModel}
            loadedSkills={turn.loadedSkills}
            invokeHost={invokeHost}
            onChangeDsl={nextDsl => onUpdateTurnDsl?.(turn.id, nextDsl)}
            onPersistTask={onPersistTask}
            onOpenMonitor={onOpenMonitor}
            onOpenDataCenter={onOpenDataCenter}
            onApplyAiDsl={onApplyAiDsl}
          />
        ) : null

        const usageFooter = <TurnUsageFooter turn={turn} cliProviders={cliProviders} />

        return (
          <div key={turn.id} className={`ai-turn-group${isChatTurn ? ' ai-chat-turn' : ''}`}>
            <div className="ai-turn-user">
              {!isChatTurn && turn.submittedUrl && <div className="ai-turn-url">{turn.submittedUrl}</div>}
              {turn.attachedNames.length > 0 && (
                <div className="ai-turn-meta">
                  {turn.attachedNames.map(n => (
                    <span key={n} className="ai-pill-stat">
                      {n}
                    </span>
                  ))}
                </div>
              )}
              <p className="ai-turn-text">{turn.submittedGoal}</p>
            </div>

            {isChatTurn ? (
              chatStreaming ? (
                streamingReply ? (
                  <div className="ai-chat-reply ai-chat-streaming" data-testid="ai-chat-reply" aria-live="polite">
                    {streamingReply}
                    <span className="ai-stream-caret" aria-hidden="true" />
                  </div>
                ) : (
                  <div className="ai-chat-thinking" role="status" aria-live="polite" data-testid="ai-chat-thinking">
                    <span className="ai-thinking-dots" aria-hidden="true">
                      <i />
                      <i />
                      <i />
                    </span>
                    <span>{turn.submittedUrl ? '正在查看网页' : '正在思考'}</span>
                    <TurnElapsedSeconds startedAt={turn.startedAt} active={chatStreaming} now={now} />
                  </div>
                )
              ) : (
                <div className="ai-turn-assistant">
                  {turn.chatReply && <div className="ai-chat-reply" data-testid="ai-chat-reply">{turn.chatReply}</div>}
                  {writeConfirmBlock}
                  {pausedBlock}
                  {turn.errorText && (
                    <div className="ai-chat-error">
                      {turn.errorText}
                      {turn.submittedUrl && !turn.compiledDsl && onAdjustInPicker && (
                        <button type="button" onClick={() => onAdjustInPicker(turn)}>在点选器调整</button>
                      )}
                    </div>
                  )}
                  {diffsBlock}
                  {schemaCard}
                </div>
              )
            ) : (
              <div className="ai-turn-agent">
                <div className="ai-turn-head">
                  <div className="ai-turn-meta">
                    <span
                      className="ai-pill-stat"
                      data-tone={
                        turn.status === 'completed'
                          ? 'ok'
                          : turnBusy || turn.status === 'paused_needs_human'
                            ? 'warn'
                            : 'bad'
                      }
                    >
                      {turn.status === 'running'
                        ? 'AI 探索与编译中'
                        : turn.status === 'completed'
                          ? (turn.chatReply ? '已回复' : '已编译确定性 DSL v2')
                          : turn.status === 'awaiting_write_confirm'
                            ? '等待写入确认'
                            : turn.status === 'paused_needs_human'
                              ? '需人工介入验证'
                              : turn.status === 'stopped'
                                ? '已急停'
                                : '执行未完成'}
                    </span>
                    <span className="ai-pill-stat">步数 {turn.stepsUsed}</span>
                    {!turn.usage && <span className="ai-pill-stat">Token {turn.totalTokens}</span>}
                    {!turn.usage && <span className="ai-pill-stat">预估 ${turn.costUsd.toFixed(4)}</span>}
                  </div>
                  {turnBusy && (
                    <button
                      type="button"
                      className="fw2-danger"
                      onClick={() => onSendControl(turn.id, turn.runId, 'stop')}
                    >
                      急停
                    </button>
                  )}
                </div>

                {writeConfirmBlock}
                {pausedBlock}

                {turn.events.filter(ev => ev.event !== 'llm_usage').length > 0 && (
                  <div className="ai-timeline" aria-label="AI 探索步骤日志">
                    {turn.events.filter(ev => ev.event !== 'llm_usage').slice(-8).map((ev, idx) => (
                      <div key={idx} className="ai-timeline-item">
                        <span className="ai-timeline-phase">[{ev.phase || ev.event || 'step'}]</span>
                        <span>{ev.message || ''}</span>
                      </div>
                    ))}
                  </div>
                )}

                {turn.chatReply && (
                  <div className="ai-chat-reply" data-testid="ai-chat-reply">{turn.chatReply}</div>
                )}

                {turn.errorText && (
                  <div className="fw2-issue" data-level="error">
                    {turn.errorText}
                  </div>
                )}

                {diffsBlock}
                {schemaCard}
                {usageFooter}
              </div>
            )}
          </div>
        )
      })}
      <div ref={feedEndRef} />
    </div>
  )
}
