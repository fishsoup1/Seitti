import type { AgentTurn, TurnUsage } from './AiCollectFeed'
import type { CliProviderView } from '../settings/model-prefs'

export const DOUBAO_CONTEXT_WINDOW = 300_000
const CUSTOM_CONTEXT_WINDOWS_KEY = 'opensilk:model-context-windows:v1'

const LIMIT_KEYS = [
  'contextWindow',
  'contextLimit',
  'contextLength',
  'context_window',
  'context_length',
  'maxContextTokens',
  'max_context_tokens',
  'windowTokens',
  'window_tokens',
  'limit',
  'max',
] as const

const USED_KEYS = [
  'usedTokens',
  'used_tokens',
  'usedContextTokens',
  'contextUsedTokens',
  'contextTokens',
  'context_tokens',
  'inputTokens',
] as const

function positiveNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    if (Number.isFinite(n) && n > 0) return n
  }
  return null
}

function readLimitRecord(record: unknown, depth = 0): number | null {
  if (!record || typeof record !== 'object' || depth > 2) return null
  const obj = record as Record<string, unknown>
  for (const key of LIMIT_KEYS) {
    const direct = positiveNumber(obj[key])
    if (direct != null) return direct
  }
  for (const key of ['contextWindow', 'context_window', 'context', 'window']) {
    const nested = obj[key]
    if (nested && typeof nested === 'object') {
      const nestedLimit = readLimitRecord(nested, depth + 1)
      if (nestedLimit != null) return nestedLimit
    }
  }
  return null
}

function readUsedRecord(record: unknown): number | null {
  if (!record || typeof record !== 'object') return null
  const obj = record as Record<string, unknown>
  for (const key of USED_KEYS) {
    const direct = positiveNumber(obj[key])
    if (direct != null) return direct
  }
  for (const key of ['contextWindow', 'context_window', 'context']) {
    const nested = obj[key]
    if (nested && typeof nested === 'object') {
      const nestedUsed = readUsedRecord(nested)
      if (nestedUsed != null) return nestedUsed
    }
  }
  return null
}

function readModelMap(map: unknown, models: string[]): number | null {
  if (!map || typeof map !== 'object') return null
  const record = map as Record<string, unknown>
  for (const model of models) {
    if (!model) continue
    const value = positiveNumber(record[model])
    if (value != null) return value
  }
  return null
}

function readCustomContextWindows(): Record<string, unknown> {
  try {
    if (typeof localStorage === 'undefined') return {}
    const raw = localStorage.getItem(CUSTOM_CONTEXT_WINDOWS_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

function formatStripZero(text: string): string {
  return text.replace(/\.0+$/, '').replace(/(\.\d*[1-9])0+$/, '$1')
}

export function formatContextWindowTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1e9) return `${formatStripZero((n / 1e9).toFixed(2))}B`
  if (n >= 1e6) return `${formatStripZero((n / 1e6).toFixed(2))}M`
  if (n >= 1e3) return `${formatStripZero((n / 1e3).toFixed(1))}k`
  return String(Math.round(n))
}

function compactUsedTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1e9) return `${formatStripZero((n / 1e9).toFixed(2))}B`
  if (n >= 1e6) return `${formatStripZero((n / 1e6).toFixed(1))}M`
  if (n >= 1e3) return `${formatStripZero((n / 1e3).toFixed(1))}K`
  return String(Math.round(n))
}

function contextPercent(used: number, limit: number): { raw: number; label: string } {
  if (!Number.isFinite(limit) || limit <= 0) return { raw: 0, label: '0%' }
  const raw = Math.max(0, (used / limit) * 100)
  if (used > 0 && raw < 0.1) return { raw, label: '<0.1%' }
  if (raw > 100) return { raw, label: '100%' }
  return { raw, label: `${formatStripZero(raw.toFixed(1))}%` }
}

export type ContextWindowInfo = {
  usedTokens: number
  limit: number | null
  usedPercent: number | null
  percentLabel: string | null
  tokensLabel: string
  displayLabel: string
  ringPercent: number
  tone: '' | 'warn' | 'bad'
  source: 'doubao' | 'dynamic' | 'unknown'
  model: string
}

export type ContextSnapshot = {
  profiles?: Array<{
    id?: string
    label?: string
    models?: string[]
    contextWindow?: number
    contextLimit?: number
    contextLength?: number
    modelContextWindows?: Record<string, number>
  }>
  preferred?: { profileId?: string; model?: string } | null
} | null

function isDoubaoProvider(
  usage: TurnUsage,
  turn: AgentTurn,
  model: string,
  cliProviders?: CliProviderView[]
): boolean {
  const provider = String(usage.provider || '').toLowerCase()
  if (provider === 'doubao' || provider.includes('doubao') || provider === 'volcengine' || provider === 'ark') {
    return true
  }
  const fallback = String(turn.usedModel || '')
  const sep = fallback.indexOf(':')
  const fallbackProvider = sep >= 0 ? fallback.slice(0, sep).toLowerCase() : ''
  if (fallbackProvider === 'doubao') return true
  if (!provider && /^(person-|seed-)/.test(model)) return true
  if (!provider && cliProviders?.some(c => c.id === 'doubao' && c.preferred)) return true
  return false
}

export function resolveLatestContext(
  turns: AgentTurn[],
  cliProviders?: CliProviderView[],
  modelSnapshot?: ContextSnapshot
): ContextWindowInfo | null {
  const usageTurns = turns.filter(turn => Boolean(turn.usage))
  if (usageTurns.length === 0) return null
  const turn = usageTurns[usageTurns.length - 1]!
  const usage = turn.usage as TurnUsage
  const calls = Array.isArray(usage.calls) ? usage.calls : []
  const lastCall = calls[calls.length - 1]
  const provider = String(usage.provider || '').toLowerCase()
  const model = String(lastCall?.model || usage.model || '')
  const fallback = String(turn.usedModel || '')
  const fallbackModel = fallback.includes(':') ? fallback.slice(fallback.indexOf(':') + 1) : fallback
  const modelCandidates = Array.from(new Set([model, fallbackModel, fallback].filter(Boolean)))

  const usedTokens = readUsedRecord(usage) ?? readUsedRecord(lastCall)
    ?? Math.max(0, Number(lastCall?.promptTokens ?? usage.promptTokens ?? 0))
  const tokensLabel = compactUsedTokens(usedTokens)

  let limit: number | null = null
  let source: ContextWindowInfo['source'] = 'unknown'

  if (isDoubaoProvider(usage, turn, model || fallbackModel, cliProviders)) {
    limit = DOUBAO_CONTEXT_WINDOW
    source = 'doubao'
  } else {
    const runtimeLimit = readLimitRecord(lastCall) ?? readLimitRecord(usage)
    if (runtimeLimit != null) {
      limit = runtimeLimit
      source = 'dynamic'
    }
    if (limit == null) {
      const custom = readCustomContextWindows()
      const preferredProfileId = modelSnapshot?.preferred?.profileId || ''
      const lookupKeys = [
        provider && model ? `${provider}:${model}` : '',
        preferredProfileId && model ? `${preferredProfileId}:${model}` : '',
        model,
        fallbackModel,
        fallback,
      ].filter(Boolean)
      for (const key of lookupKeys) {
        const customLimit = positiveNumber(custom[key])
        if (customLimit != null) {
          limit = customLimit
          source = 'dynamic'
          break
        }
      }
    }
    if (limit == null) {
      const cli = cliProviders?.find(c => c.id === provider)
        ?? cliProviders?.find(c => c.installed && c.authenticated && c.preferred)
        ?? cliProviders?.find(c => modelCandidates.some(m => c.models.includes(m)))
      if (cli) {
        const providerLimit = readModelMap(cli.modelContextWindows, modelCandidates)
          ?? positiveNumber(cli.contextWindow)
          ?? positiveNumber(cli.contextLimit)
        if (providerLimit != null) {
          limit = providerLimit
          source = 'dynamic'
        }
      }
    }
    if (limit == null && modelSnapshot?.profiles) {
      const profile = modelSnapshot.profiles.find(p => p.id === modelSnapshot.preferred?.profileId)
        ?? modelSnapshot.profiles.find(p => modelCandidates.some(m => p.models?.includes(m)))
        ?? modelSnapshot.profiles.find(p => modelCandidates.some(m => p.modelContextWindows?.[m] != null))
      if (profile) {
        const profileLimit = readModelMap(profile.modelContextWindows, modelCandidates)
          ?? positiveNumber(profile.contextWindow)
          ?? positiveNumber(profile.contextLimit)
          ?? positiveNumber(profile.contextLength)
        if (profileLimit != null) {
          limit = profileLimit
          source = 'dynamic'
        }
      }
    }
  }

  if (limit != null) {
    const pct = contextPercent(usedTokens, limit)
    return {
      usedTokens,
      limit,
      usedPercent: pct.raw,
      percentLabel: pct.label,
      tokensLabel,
      displayLabel: pct.label,
      ringPercent: Math.min(100, Math.max(0, pct.raw)),
      tone: pct.raw >= 95 ? 'bad' : pct.raw >= 80 ? 'warn' : '',
      source,
      model: model || fallbackModel,
    }
  }

  return {
    usedTokens,
    limit: null,
    usedPercent: null,
    percentLabel: null,
    tokensLabel,
    displayLabel: tokensLabel,
    ringPercent: 0,
    tone: '',
    source: 'unknown',
    model: model || fallbackModel,
  }
}