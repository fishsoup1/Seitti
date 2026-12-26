import { useCallback, useEffect, useRef, useState } from 'react'
import type { ExtensionInvokeHost } from './extension-market-front'

export type { ExtensionInvokeHost } from './extension-market-front'

export const SELF_MADE_SKILL_IDS = [
  'public-table-completeness',
  'public-list-field-map',
] as const

export const LOCAL_TABLE_TOOL_ID = 'public-table-schema-inspector'
export const LOCAL_TABLE_TOOL_RESULT_NAME = 'public-table-schema-summary'
export const MAX_RUNTIME_HEADERS = 32
export const MAX_RUNTIME_HEADER_UTF8_BYTES = 128

const CONTEXT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F-\u009F]/u
const textEncoder = new TextEncoder()

let contextIdSequence = 0

export type RuntimeKind = 'skill' | 'mcp'
export type RuntimePurpose = 'skill-draft' | 'local-table-check' | 'unsupported'

export type MarketRuntimeItem = {
  id: string
  displayName: string
  kind: RuntimeKind
  version: string
  digest: string
  currentState: string
  eligible: boolean
  purpose: RuntimePurpose
  reason: string
}

export type MarketRuntimePreview = {
  id: string
  displayName: string
  version: string
  digest: string
  currentState: string
  purpose: RuntimePurpose
  contextId: string
  previewToken: string
  expiresInSec: number
  skillText?: string
  headers?: string[]
}

export type MarketRuntimeUseResult =
  | { skillText: string }
  | {
      toolName: typeof LOCAL_TABLE_TOOL_RESULT_NAME
      columnCount: number
      blankIndices: number[]
      duplicateGroups: Array<{ header: string; indices: number[] }> | null
    }

export type DuplicateGroup = { header: string; indices: number[] }

export type TableHeaderSummary = {
  toolName: typeof LOCAL_TABLE_TOOL_RESULT_NAME
  columnCount: number
  blankIndices: number[]
  duplicateGroups: DuplicateGroup[] | null
}

export type RuntimeItemAssessment = {
  expectedPurpose: RuntimePurpose
  policyAllowed: boolean
  allowed: boolean
  reviewOnly: boolean
  statusLabel: string
  stateLabel: string
}

export type PreparedRuntimePreview = {
  item: MarketRuntimeItem
  preview: MarketRuntimePreview
  preparedAt: number
}

export type RuntimeToolResultState = {
  item: MarketRuntimeItem
  result: TableHeaderSummary
}

export type RuntimeUsePayload = {
  id: string
  version: string
  digest: string
  currentState: string
  purpose: RuntimePurpose
  contextId: string
  previewToken: string
  confirmed: true
  headers?: string[]
}

type RuntimeAction =
  | 'market_runtime_list'
  | 'market_runtime_prepare'
  | 'market_runtime_use'
  | 'market_runtime_revoke'

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} 返回格式异常：期望对象，已拒绝`)
  }
  return value as Record<string, unknown>
}

function requireString(value: unknown, field: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0)) {
    throw new Error(`字段 ${field} 格式异常，已拒绝`)
  }
  return value
}

function requirePurpose(value: unknown): RuntimePurpose {
  if (value === 'skill-draft' || value === 'local-table-check' || value === 'unsupported') {
    return value
  }
  throw new Error(`未知运行时用途 purpose：${String(value)}，已拒绝`)
}

function requireKind(value: unknown): RuntimeKind {
  if (value === 'skill' || value === 'mcp') return value
  throw new Error(`未知运行时类型 kind：${String(value)}，已拒绝`)
}

function unwrapLocalOnlyEnvelope(raw: unknown, label: string): Record<string, unknown> {
  const record = asRecord(raw, label)
  if (record.ok !== true) {
    const detail = typeof record.error === 'string' && record.error.length > 0
      ? record.error
      : 'ok 非 true'
    throw new Error(`${label}未成功：${detail}`)
  }
  if (record.localOnly !== true) {
    throw new Error(`${label} 响应 localOnly 校验失败（必须严格为 true），已拒绝`)
  }
  return record
}

function arraysExactEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

export function expectedRuntimePurpose(id: string): RuntimePurpose {
  if ((SELF_MADE_SKILL_IDS as readonly string[]).includes(id)) return 'skill-draft'
  if (id === LOCAL_TABLE_TOOL_ID) return 'local-table-check'
  return 'unsupported'
}

function expectedRuntimeKind(purpose: RuntimePurpose): RuntimeKind | null {
  if (purpose === 'skill-draft') return 'skill'
  if (purpose === 'local-table-check') return 'mcp'
  return null
}

export function isAbsentRuntimeState(currentState: string): boolean {
  return currentState === 'absent' || currentState.endsWith(':absent')
}

export function isDisabledRuntimeState(currentState: string): boolean {
  return currentState.endsWith(':disabled')
}

export function runtimeCurrentStateLabel(currentState: string): string {
  if (isAbsentRuntimeState(currentState)) return '未安装'
  if (isDisabledRuntimeState(currentState)) return '已安装但未启用（本机禁用标记）'
  if (currentState.endsWith(':enabled')) return '已安装（仅本机状态标记，不等于运行授权）'
  return '本机状态标记已记录（不据此推断可运行）'
}

export function assessRuntimeItem(item: MarketRuntimeItem): RuntimeItemAssessment {
  const expectedPurpose = expectedRuntimePurpose(item.id)
  const stateLabel = runtimeCurrentStateLabel(item.currentState)
  const expectedKind = expectedRuntimeKind(expectedPurpose)

  if (expectedPurpose === 'unsupported') {
    return {
      expectedPurpose,
      policyAllowed: false,
      allowed: false,
      reviewOnly: true,
      stateLabel,
      statusLabel: `不支持本机运行 · 仅元数据审阅`,
    }
  }

  const policyAllowed = item.kind === expectedKind
  if (!policyAllowed) {
    return {
      expectedPurpose,
      policyAllowed: false,
      allowed: false,
      reviewOnly: true,
      stateLabel,
      statusLabel: '扩展类型与白名单声明不一致 · 已阻止运行（仅元数据审阅）',
    }
  }
  if (item.purpose === 'unsupported') {
    return {
      expectedPurpose,
      policyAllowed: true,
      allowed: false,
      reviewOnly: true,
      stateLabel,
      statusLabel: `${stateLabel} · 当前固定用途未开放（不可运行）`,
    }
  }
  if (item.purpose !== expectedPurpose) {
    return {
      expectedPurpose,
      policyAllowed: false,
      allowed: false,
      reviewOnly: true,
      stateLabel,
      statusLabel: '用途与白名单声明不一致 · 已阻止运行（仅元数据审阅）',
    }
  }

  const stateUsable = !isAbsentRuntimeState(item.currentState) && !isDisabledRuntimeState(item.currentState)
  const allowed = item.eligible && stateUsable
  const actionLabel = expectedPurpose === 'skill-draft' ? '可预览追加草稿' : '可预览本机表头检查'
  return {
    expectedPurpose,
    policyAllowed: true,
    allowed,
    reviewOnly: !allowed,
    stateLabel,
    statusLabel: allowed
      ? `${stateLabel} · ${actionLabel}`
      : `${stateLabel} · 当前未启用或不具备资格，不可运行`,
  }
}

export function runtimeItemKey(item: Pick<MarketRuntimeItem, 'id' | 'version' | 'digest' | 'currentState'>): string {
  return `${item.id}::${item.version}::${item.digest}::${item.currentState}`
}

export function createRuntimeContextId(): string {
  contextIdSequence += 1
  return `mrc_${Date.now().toString(36)}_${contextIdSequence.toString(36)}`
}

export function isValidRuntimeContextId(value: unknown): value is string {
  return typeof value === 'string' && CONTEXT_ID_PATTERN.test(value)
}

export function parseRuntimeHeaderLines(text: string): string[] {
  return text.split(/\r\n|\n/u)
}

export function validateRuntimeHeaders(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('表头 headers 必须是字符串数组')
  if (value.length < 1) throw new Error('表头至少需要 1 项（空字段请显式保留空行）')
  if (value.length > MAX_RUNTIME_HEADERS) {
    throw new Error(`表头最多 ${MAX_RUNTIME_HEADERS} 项（当前 ${value.length} 项）`)
  }
  const result: string[] = []
  value.forEach((entry, index) => {
    const label = `第 ${index + 1} 项表头`
    if (typeof entry !== 'string') throw new Error(`${label} 必须是字符串`)
    if (CONTROL_CHAR_PATTERN.test(entry)) throw new Error(`${label} 含控制字符，已拒绝`)
    const bytes = textEncoder.encode(entry).length
    if (bytes > MAX_RUNTIME_HEADER_UTF8_BYTES) {
      throw new Error(`${label} 为 ${bytes} UTF-8 字节，超过 ${MAX_RUNTIME_HEADER_UTF8_BYTES} 字节上限`)
    }
    result.push(entry)
  })
  return result
}

export function runtimeHeaderValidationError(headers: string[]): string | null {
  try {
    validateRuntimeHeaders(headers)
    return null
  } catch (error) {
    return marketRuntimeErrorMessage(error)
  }
}

export function parseRuntimeListResponse(raw: unknown): MarketRuntimeItem[] {
  const record = unwrapLocalOnlyEnvelope(raw, '本机运行时列表')
  if (!Array.isArray(record.items)) throw new Error('本机运行时列表 items 必须为数组，已拒绝')
  return record.items.map((entry, index) => {
    const item = asRecord(entry, `items[${index}]`)
    const purpose = requirePurpose(item.purpose)
    const kind = requireKind(item.kind)
    if (typeof item.eligible !== 'boolean') {
      throw new Error(`items[${index}].eligible 必须为布尔值，已拒绝`)
    }
    return {
      id: requireString(item.id, `items[${index}].id`),
      displayName: requireString(item.displayName, `items[${index}].displayName`),
      kind,
      version: requireString(item.version, `items[${index}].version`),
      digest: requireString(item.digest, `items[${index}].digest`),
      currentState: requireString(item.currentState, `items[${index}].currentState`),
      eligible: item.eligible,
      purpose,
      reason: requireString(item.reason, `items[${index}].reason`, true),
    }
  })
}

export function buildRuntimePreparePayload(
  item: MarketRuntimeItem,
  contextId: string,
  headers?: string[],
): Record<string, unknown> {
  if (!isValidRuntimeContextId(contextId)) throw new Error('contextId 格式非法，已拒绝构造预览请求')
  const assessment = assessRuntimeItem(item)
  if (!assessment.allowed) {
    throw new Error(`${item.displayName}：${assessment.statusLabel}${item.reason ? `（${item.reason}）` : ''}`)
  }
  const payload: Record<string, unknown> = {
    id: item.id,
    version: item.version,
    digest: item.digest,
    currentState: item.currentState,
    purpose: item.purpose,
    contextId,
  }
  if (item.purpose === 'local-table-check') {
    payload.headers = validateRuntimeHeaders(headers)
  } else if (item.purpose !== 'skill-draft') {
    throw new Error('该用途不支持本机预览')
  }
  return payload
}

export function parseRuntimePrepareResponse(
  raw: unknown,
  payload: Record<string, unknown>,
  item: MarketRuntimeItem,
): MarketRuntimePreview {
  const record = unwrapLocalOnlyEnvelope(raw, '本机运行时预览')
  const preview = asRecord(record.preview, 'preview')
  const id = requireString(preview.id, 'preview.id')
  const version = requireString(preview.version, 'preview.version')
  const digest = requireString(preview.digest, 'preview.digest')
  const currentState = requireString(preview.currentState, 'preview.currentState')
  const purpose = requirePurpose(preview.purpose)
  const contextId = requireString(preview.contextId, 'preview.contextId')
  const displayName = requireString(preview.displayName, 'preview.displayName')
  const previewToken = requireString(preview.previewToken, 'preview.previewToken')

  if (
    id !== payload.id || version !== payload.version || digest !== payload.digest ||
    currentState !== payload.currentState || purpose !== payload.purpose ||
    contextId !== payload.contextId
  ) {
    throw new Error('preview 的 id/version/digest/currentState/purpose/contextId 与请求不完全一致，已拒绝')
  }
  if (!isValidRuntimeContextId(contextId)) throw new Error('preview.contextId 格式非法，已拒绝')
  if (previewToken.trim().length === 0) throw new Error('previewToken 不能为空，已拒绝')
  if (!Number.isInteger(preview.expiresInSec) || (preview.expiresInSec as number) <= 0) {
    throw new Error('preview.expiresInSec 必须为正整数秒数，已拒绝')
  }

  const clean: MarketRuntimePreview = {
    id,
    displayName,
    version,
    digest,
    currentState,
    purpose,
    contextId,
    previewToken,
    expiresInSec: preview.expiresInSec as number,
  }
  if (purpose === 'skill-draft') {
    if (typeof preview.skillText !== 'string' || preview.skillText.length === 0) {
      throw new Error('skill-draft 预览缺少非空 skillText 完整快照，已拒绝')
    }
    clean.skillText = preview.skillText
  } else if (purpose === 'local-table-check') {
    const reviewed = validateRuntimeHeaders(preview.headers)
    if (!arraysExactEqual(reviewed, (payload.headers as string[]) ?? [])) {
      throw new Error('preview.headers 与审阅参数不完全一致，已拒绝')
    }
    clean.headers = reviewed
  } else {
    throw new Error('不支持 purpose=unsupported 的本机预览，已拒绝')
  }
  if (item.id !== id) throw new Error('预览 item 绑定不一致，已拒绝')
  return clean
}

export function buildRuntimeUsePayload(
  preview: MarketRuntimePreview,
  currentHeaders?: string[],
): RuntimeUsePayload {
  if (!isValidRuntimeContextId(preview.contextId)) throw new Error('preview.contextId 非法，拒绝确认')
  if (previewTokenInvalid(preview.previewToken)) throw new Error('previewToken 非法，拒绝确认')
  const payload: RuntimeUsePayload = {
    id: preview.id,
    version: preview.version,
    digest: preview.digest,
    currentState: preview.currentState,
    purpose: preview.purpose,
    contextId: preview.contextId,
    previewToken: preview.previewToken,
    confirmed: true,
  }
  if (preview.purpose === 'local-table-check') {
    const reviewed = validateRuntimeHeaders(preview.headers)
    if (currentHeaders !== undefined) {
      const nowHeaders = validateRuntimeHeaders(currentHeaders)
      if (!arraysExactEqual(reviewed, nowHeaders)) {
        throw new Error('表头在预览后已修改，请重新预览后再确认')
      }
    }
    payload.headers = reviewed
  } else if (preview.purpose !== 'skill-draft') {
    throw new Error('不支持 purpose=unsupported 的本机确认')
  }
  return payload
}

function previewTokenInvalid(value: unknown): boolean {
  return typeof value !== 'string' || value.trim().length === 0
}

function parseIndexList(value: unknown, columnCount: number, label: string): number[] {
  if (!Array.isArray(value)) throw new Error(`${label} 必须是数组`)
  const seen = new Set<number>()
  const out: number[] = []
  for (const entry of value) {
    if (!Number.isInteger(entry) || (entry as number) < 1 || (entry as number) > columnCount) {
      throw new Error(`${label} 包含越界或非整数索引（仅接受 1..${columnCount}），已拒绝`)
    }
    const index = entry as number
    if (seen.has(index)) throw new Error(`${label} 包含重复索引 ${index}，已拒绝`)
    seen.add(index)
    out.push(index)
  }
  return out
}

export function parseRuntimeUseResponse(
  raw: unknown,
  payload: RuntimeUsePayload,
  preview: MarketRuntimePreview,
): MarketRuntimeUseResult {
  const record = unwrapLocalOnlyEnvelope(raw, '本机运行时确认')
  if (record.externalSent !== 0) {
    throw new Error('market_runtime_use 响应 externalSent 必须为 0（不得发生外部发送），已拒绝')
  }
  if (
    record.id !== payload.id || record.version !== payload.version ||
    record.digest !== payload.digest || record.purpose !== payload.purpose ||
    record.contextId !== payload.contextId
  ) {
    throw new Error('market_runtime_use 返回的 id/version/digest/purpose/contextId 与确认参数不一致，已拒绝')
  }
  const result = asRecord(record.result, 'result')
  if (payload.purpose === 'skill-draft') {
    const skillText = requireString(result.skillText, 'result.skillText')
    if (skillText !== preview.skillText) {
      throw new Error('确认返回的 skillText 与已预览快照逐字节不一致，已拒绝追加草稿')
    }
    return { skillText }
  }
  if (result.toolName !== LOCAL_TABLE_TOOL_RESULT_NAME) {
    throw new Error(`result.toolName 必须为 ${LOCAL_TABLE_TOOL_RESULT_NAME}，已拒绝`)
  }
  if (!Number.isInteger(result.columnCount) || (result.columnCount as number) < 1) {
    throw new Error('result.columnCount 必须为正整数，已拒绝')
  }
  const columnCount = result.columnCount as number
  if (!preview.headers || columnCount !== preview.headers.length) {
    throw new Error('result.columnCount 与已审阅表头列数不一致，已拒绝')
  }
  const blankIndices = parseIndexList(result.blankIndices, columnCount, 'result.blankIndices')
  let duplicateGroups: DuplicateGroup[] | null = null
  if (result.duplicateGroups !== null) {
    if (!Array.isArray(result.duplicateGroups)) {
      throw new Error('result.duplicateGroups 必须为数组或 null，已拒绝')
    }
    duplicateGroups = result.duplicateGroups.map((group, groupIndex) => {
      const rec = asRecord(group, `duplicateGroups[${groupIndex}]`)
      const header = requireString(rec.header, `duplicateGroups[${groupIndex}].header`, true)
      if (CONTROL_CHAR_PATTERN.test(header)) {
        throw new Error(`duplicateGroups[${groupIndex}].header 含控制字符，已拒绝`)
      }
      const indices = parseIndexList(rec.indices, columnCount, `duplicateGroups[${groupIndex}].indices`)
      if (indices.length === 0) throw new Error(`duplicateGroups[${groupIndex}].indices 不能为空`)
      return { header, indices }
    })
  }
  return {
    toolName: LOCAL_TABLE_TOOL_RESULT_NAME,
    columnCount,
    blankIndices,
    duplicateGroups,
  }
}

export function parseRuntimeRevokeResponse(raw: unknown): { ok: true; revoked: boolean } {
  const record = asRecord(raw, 'market_runtime_revoke')
  if (record.ok !== true || typeof record.revoked !== 'boolean') {
    throw new Error('撤销响应格式异常（要求 ok:true 与布尔 revoked），已拒绝')
  }
  return { ok: true, revoked: record.revoked }
}

export function marketRuntimeErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return String(error)
}

export async function callMarketRuntime(
  invokeHost: ExtensionInvokeHost | undefined,
  action: RuntimeAction,
  payload: Record<string, unknown>,
): Promise<unknown> {
  if (!invokeHost) throw new Error('本机运行时功能需连接 Tauri 桌面宿主；当前未连接真实后端，未执行任何本地替代计算')
  try {
    return await invokeHost('flow_v2_extensions', { action, payload })
  } catch (error) {
    throw new Error(marketRuntimeErrorMessage(error))
  }
}

export async function revokeMarketRuntimeToken(
  invokeHost: ExtensionInvokeHost | undefined,
  contextId: string,
  previewToken: string,
): Promise<{ ok: true; revoked: boolean }> {
  if (!isValidRuntimeContextId(contextId) || previewTokenInvalid(previewToken)) {
    throw new Error('撤销参数非法')
  }
  const raw = await callMarketRuntime(invokeHost, 'market_runtime_revoke', { contextId, previewToken })
  return parseRuntimeRevokeResponse(raw)
}

export function isRuntimePreviewExpired(
  entry: PreparedRuntimePreview,
  nowMs: number = Date.now(),
): boolean {
  return nowMs - entry.preparedAt >= entry.preview.expiresInSec * 1000
}

export function formatRuntimeSkillDraftBlock(item: MarketRuntimeItem, skillText: string): string {
  const sourceLine = `来源：本机自制无脚本 Skill「${item.displayName}」（${item.id}），版本 ${item.version}`
  return `${sourceLine}\n${skillText}`
}

export type UseMarketRuntimeOptions = {
  contextKey?: string
  onSkillAppend?: (skillText: string, item: MarketRuntimeItem) => boolean
}

/**
 * Owns one local UI context's runtime list, preview token lifecycle and strict IPC checks.
 * Only mounted after an explicit user entry action (picker open / third market tab).
 */
export function useMarketRuntimeController(
  invokeHost: ExtensionInvokeHost | undefined,
  options: UseMarketRuntimeOptions = {},
) {
  const { contextKey, onSkillAppend } = options
  const initialContextId = useRef<string | null>(null)
  if (initialContextId.current === null) initialContextId.current = createRuntimeContextId()

  const [contextId, setContextId] = useState<string>(initialContextId.current)
  const contextIdRef = useRef<string>(initialContextId.current)
  const [items, setItems] = useState<MarketRuntimeItem[]>([])
  const [listBusy, setListBusy] = useState(false)
  const [listLoaded, setListLoaded] = useState(false)
  const [selectedKey, setSelectedKey] = useState('')
  const [previewEntry, setPreviewEntry] = useState<PreparedRuntimePreview | null>(null)
  const [previewBusy, setPreviewBusy] = useState(false)
  const [useBusy, setUseBusy] = useState(false)
  const [toolResult, setToolResult] = useState<RuntimeToolResultState | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const mountedRef = useRef(true)
  const generationRef = useRef(1)
  const listSeqRef = useRef(0)
  const listInFlightRef = useRef(false)
  const previewEpochRef = useRef(0)
  const previewRef = useRef<PreparedRuntimePreview | null>(null)
  const previewHostRef = useRef<ExtensionInvokeHost | undefined>(undefined)
  const prepareInFlightRef = useRef(false)
  const activeUseOwnerRef = useRef<number | null>(null)
  const useOwnerSeqRef = useRef(0)
  const invokeHostRef = useRef(invokeHost)
  const onSkillAppendRef = useRef(onSkillAppend)
  const itemsRef = useRef<MarketRuntimeItem[]>([])
  const toolResultRef = useRef<RuntimeToolResultState | null>(null)
  invokeHostRef.current = invokeHost
  onSkillAppendRef.current = onSkillAppend

  const updateToolResult = useCallback((next: RuntimeToolResultState | null) => {
    toolResultRef.current = next
    setToolResult(next)
  }, [])

  const detachActiveUse = useCallback(() => {
    if (activeUseOwnerRef.current !== null) {
      activeUseOwnerRef.current = null
      setUseBusy(false)
    }
  }, [])

  const clearPreviewLocal = useCallback(() => {
    previewEpochRef.current += 1
    previewRef.current = null
    previewHostRef.current = undefined
    prepareInFlightRef.current = false
    setPreviewEntry(null)
    setPreviewBusy(false)
  }, [])

  const bestEffortRevokeOn = useCallback((
    host: ExtensionInvokeHost | undefined,
    targetContextId: string,
    previewToken: string,
  ) => {
    return revokeMarketRuntimeToken(host, targetContextId, previewToken)
      .then(res => res.revoked)
      .catch(() => null)
  }, [])

  const invalidatePreview = useCallback((revoke: boolean) => {
    const previous = previewRef.current
    const previousHost = previewHostRef.current
    clearPreviewLocal()
    detachActiveUse()
    if (revoke && previous) {
      return bestEffortRevokeOn(previousHost, previous.preview.contextId, previous.preview.previewToken)
    }
    return Promise.resolve(null)
  }, [bestEffortRevokeOn, clearPreviewLocal, detachActiveUse])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      generationRef.current += 1
      listSeqRef.current += 1
      listInFlightRef.current = false
      prepareInFlightRef.current = false
      previewEpochRef.current += 1
      activeUseOwnerRef.current = null
      const current = previewRef.current
      const currentHost = previewHostRef.current
      previewRef.current = null
      previewHostRef.current = undefined
      if (current) {
        void bestEffortRevokeOn(
          currentHost,
          current.preview.contextId,
          current.preview.previewToken,
        )
      }
    }
  }, [bestEffortRevokeOn])

  const refreshList = useCallback(async () => {
    const gen = generationRef.current
    const ctx = contextIdRef.current
    const host = invokeHostRef.current
    const seq = ++listSeqRef.current
    const revokePromise = invalidatePreview(true)
    listInFlightRef.current = true
    setError('')
    setNotice('')
    updateToolResult(null)
    setListBusy(true)
    const isCurrentList = () =>
      mountedRef.current && generationRef.current === gen &&
      contextIdRef.current === ctx && listSeqRef.current === seq &&
      Object.is(invokeHostRef.current, host)
    void revokePromise.catch(() => null)
    try {
      const raw = await callMarketRuntime(host, 'market_runtime_list', {})
      const parsed = parseRuntimeListResponse(raw)
      if (!isCurrentList()) return
      itemsRef.current = parsed
      setItems(parsed)
      setListLoaded(true)
      setSelectedKey(prev => (parsed.some(item => runtimeItemKey(item) === prev) ? prev : ''))
    } catch (e) {
      if (!isCurrentList()) return
      itemsRef.current = []
      setItems([])
      setListLoaded(false)
      setError(marketRuntimeErrorMessage(e))
    } finally {
      if (isCurrentList()) {
        listInFlightRef.current = false
        setListBusy(false)
      }
    }
  }, [invalidatePreview, updateToolResult])

  // Opening this user-requested surface is the only mount-triggered runtime query.
  const lastHostRef = useRef(invokeHost)
  useEffect(() => {
    if (!Object.is(lastHostRef.current, invokeHost)) {
      lastHostRef.current = invokeHost
      generationRef.current += 1
      listSeqRef.current += 1
      listInFlightRef.current = false
      prepareInFlightRef.current = false
      const revokePromise = invalidatePreview(true)
      const nextContextId = createRuntimeContextId()
      contextIdRef.current = nextContextId
      setContextId(nextContextId)
      itemsRef.current = []
      setItems([])
      setListLoaded(false)
      setSelectedKey('')
      updateToolResult(null)
      setListBusy(false)
      setError('')
      void revokePromise.catch(() => null)
      const refreshPromise = refreshList()
      setNotice('宿主已更换：旧预览、未用凭证与旧检查结果已失效并清除，请等待列表刷新后重新预览。')
      void refreshPromise
      return
    }
    void refreshList()
  }, [invokeHost, invalidatePreview, refreshList, updateToolResult])

  const lastContextKeyRef = useRef(contextKey)
  useEffect(() => {
    if (Object.is(lastContextKeyRef.current, contextKey)) return
    lastContextKeyRef.current = contextKey
    generationRef.current += 1
    listSeqRef.current += 1
    listInFlightRef.current = false
    prepareInFlightRef.current = false
    const revokePromise = invalidatePreview(true)
    const nextContextId = createRuntimeContextId()
    contextIdRef.current = nextContextId
    setContextId(nextContextId)
    itemsRef.current = []
    setItems([])
    setListLoaded(false)
    setSelectedKey('')
    updateToolResult(null)
    setListBusy(false)
    setError('')
    setNotice('本机会话/任务上下文已切换：旧预览、未用凭证与旧检查结果已失效并清除，不跨上下文复用；请手动刷新列表。')
    void revokePromise.catch(() => null)
  }, [contextKey, invalidatePreview, updateToolResult])

  const prepare = useCallback(async (item: MarketRuntimeItem, headers?: string[]) => {
    if (activeUseOwnerRef.current !== null) return
    if (listInFlightRef.current) {
      setError('本机运行时列表正在刷新，请等待刷新完成后再预览。')
      return
    }
    const liveItem = itemsRef.current.find(entry => runtimeItemKey(entry) === runtimeItemKey(item))
    if (!liveItem) {
      setError('该条目已不在当前本机运行时列表中，请刷新列表后重新选择。')
      return
    }
    const assessment = assessRuntimeItem(liveItem)
    if (!assessment.allowed) {
      setError(`${liveItem.displayName} 当前不可预览运行：${assessment.statusLabel}${liveItem.reason ? `；${liveItem.reason}` : ''}`)
      return
    }
    const host = invokeHostRef.current
    let payload: Record<string, unknown>
    try {
      payload = buildRuntimePreparePayload(liveItem, contextIdRef.current, headers)
    } catch (e) {
      setError(marketRuntimeErrorMessage(e))
      return
    }

    const revokeOld = invalidatePreview(true)
    const gen = generationRef.current
    const ctx = contextIdRef.current
    const epoch = previewEpochRef.current
    const itemKey = runtimeItemKey(liveItem)
    setSelectedKey(itemKey)
    updateToolResult(null)
    setError('')
    setNotice('')
    prepareInFlightRef.current = true
    setPreviewBusy(true)
    void revokeOld.catch(() => null)

    const isCurrent = () =>
      mountedRef.current && generationRef.current === gen &&
      contextIdRef.current === ctx && previewEpochRef.current === epoch &&
      Object.is(invokeHostRef.current, host)

    try {
      const raw = await callMarketRuntime(host, 'market_runtime_prepare', payload)
      const parsed = parseRuntimePrepareResponse(raw, payload, liveItem)
      if (!isCurrent()) {
        // Late response for an abandoned UI context: revoke the freshly issued token, never show it.
        void bestEffortRevokeOn(host, parsed.contextId, parsed.previewToken)
        return
      }
      const entry: PreparedRuntimePreview = { item: liveItem, preview: parsed, preparedAt: Date.now() }
      previewRef.current = entry
      previewHostRef.current = host
      setPreviewEntry(entry)
      setNotice(`已读取 ${liveItem.displayName} 的真实本机预览；准备不等于授权，需明确确认后才会继续。`)
    } catch (e) {
      if (!isCurrent()) return
      clearPreviewLocal()
      setError(`${marketRuntimeErrorMessage(e)}（未执行任何确认，请检查本机状态后重试预览）`)
    } finally {
      if (isCurrent()) {
        prepareInFlightRef.current = false
        setPreviewBusy(false)
      }
    }
  }, [bestEffortRevokeOn, clearPreviewLocal, invalidatePreview, updateToolResult])

  const cancelPreview = useCallback(async () => {
    const hadPreview = Boolean(previewRef.current)
    const revokePromise = invalidatePreview(true)
    if (!hadPreview) return
    const revoked = await revokePromise
    if (!mountedRef.current) return
    if (revoked === true) setNotice('已取消预览并撤销本机未用凭证；不会自动执行。')
    else setNotice('已清除本地预览；凭证撤销未确认（可能已失效或被使用），不会自动执行。')
  }, [invalidatePreview])

  const confirmUse = useCallback(async (currentHeaders?: string[]) => {
    const entry = previewRef.current
    if (!entry || activeUseOwnerRef.current !== null) return
    if (listInFlightRef.current) {
      setError('本机运行时列表正在刷新，请等待刷新完成后再确认；本次未提交运行。')
      return
    }
    const host = invokeHostRef.current
    if (!Object.is(previewHostRef.current, host)) {
      await invalidatePreview(true)
      if (!mountedRef.current) return
      updateToolResult(null)
      setError('宿主已更换，旧预览已失效，请重新预览后再确认；本次未提交运行。')
      return
    }
    if (isRuntimePreviewExpired(entry)) {
      await invalidatePreview(true)
      if (!mountedRef.current) return
      updateToolResult(null)
      setError('本机预览凭证已过期，请重新预览后再确认；本次未提交运行。')
      return
    }

    let payload: RuntimeUsePayload
    try {
      payload = buildRuntimeUsePayload(entry.preview, currentHeaders)
    } catch (e) {
      await invalidatePreview(true)
      if (!mountedRef.current) return
      updateToolResult(null)
      setError(`${marketRuntimeErrorMessage(e)}（已清除旧预览，请重新预览）`)
      return
    }

    const ownerId = ++useOwnerSeqRef.current
    activeUseOwnerRef.current = ownerId
    const gen = generationRef.current
    const ctx = contextIdRef.current
    const epoch = previewEpochRef.current
    setUseBusy(true)
    setError('')

    const isCurrent = () =>
      mountedRef.current && generationRef.current === gen &&
      contextIdRef.current === ctx && previewEpochRef.current === epoch &&
      Object.is(invokeHostRef.current, host) &&
      activeUseOwnerRef.current === ownerId

    try {
      const raw = await callMarketRuntime(host, 'market_runtime_use', { ...payload })
      const result = parseRuntimeUseResponse(raw, payload, entry.preview)
      if (!isCurrent()) return
      if (entry.item.purpose === 'skill-draft' && 'skillText' in result && typeof result.skillText === 'string') {
        const append = onSkillAppendRef.current
        const appended = append ? append(result.skillText, entry.item) : false
        if (!appended) {
          clearPreviewLocal()
          setError('当前 AI 会话或任务上下文已变化，已拒绝追加旧预览草稿；请重新打开并预览。')
          return
        }
        clearPreviewLocal()
        updateToolResult(null)
        setNotice(`已将 ${entry.item.displayName} v${entry.item.version} 快照追加到当前可见草稿；未发送、未调用模型。`)
      } else if ('toolName' in result) {
        const summary: TableHeaderSummary = {
          toolName: result.toolName,
          columnCount: result.columnCount,
          blankIndices: result.blankIndices,
          duplicateGroups: result.duplicateGroups,
        }
        clearPreviewLocal()
        updateToolResult({ item: entry.item, result: summary })
        setNotice('本机表头检查已完成；未连接任何外部 MCP 服务。')
      }
    } catch (e) {
      if (!isCurrent()) return
      // Used, expired or state-conflicted tokens are never retried automatically.
      clearPreviewLocal()
      updateToolResult(null)
      setError(`${marketRuntimeErrorMessage(e)}。旧预览已清除，请重新预览后再确认（不会自动重试）。`)
    } finally {
      if (activeUseOwnerRef.current === ownerId) {
        activeUseOwnerRef.current = null
        if (mountedRef.current) setUseBusy(false)
      }
    }
  }, [clearPreviewLocal, invalidatePreview, updateToolResult])

  const invalidateForInputChange = useCallback((message?: string) => {
    const hadStale = previewRef.current !== null ||
      activeUseOwnerRef.current !== null ||
      prepareInFlightRef.current ||
      toolResultRef.current !== null
    const revokePromise = invalidatePreview(true)
    updateToolResult(null)
    setError('')
    if (hadStale) setNotice(message ?? '')
    void revokePromise.catch(() => null)
  }, [invalidatePreview, updateToolResult])

  return {
    contextId,
    items,
    listBusy,
    listLoaded,
    selectedKey,
    previewEntry,
    previewBusy,
    useBusy,
    toolResult,
    error,
    notice,
    refreshList,
    prepare,
    cancelPreview,
    confirmUse,
    invalidateForInputChange,
    setError,
    setNotice,
  }
}
