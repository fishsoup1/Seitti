import type { ExtensionInvokeHost } from './extension-market-front'

export type { ExtensionInvokeHost }

export const ONLINE_SOURCES = [
  {
    id: 'mcp-registry',
    label: 'MCP 官方 Registry',
    origin: 'https://registry.modelcontextprotocol.io',
  },
  {
    id: 'openai-skills',
    label: 'OpenAI 官方 Skills 仓库',
    origin: 'https://github.com/openai/skills',
  },
  {
    id: 'anthropic-skills',
    label: 'Anthropic 官方 Skills 仓库',
    origin: 'https://github.com/anthropics/skills',
  },
] as const

export type OnlineSource = (typeof ONLINE_SOURCES)[number]['id']
export type OnlineDataMode = 'public' | 'fixture'
export type OnlineKind = 'skill' | 'mcp'
export type OnlineVersionKind = 'git-commit' | 'registry-version'
export type OnlineStatus = 'active' | 'deprecated' | 'deleted' | 'unverified'
export type OnlineLicenseStatus = 'unknown' | 'declared' | 'review-required'

export const ONLINE_ORIGINS: Record<OnlineSource, string> = {
  'mcp-registry': 'https://registry.modelcontextprotocol.io',
  'openai-skills': 'https://github.com/openai/skills',
  'anthropic-skills': 'https://github.com/anthropics/skills',
}

export type OnlineCatalogItem = {
  entryKey: string
  name: string
  displayName: string
  kind: OnlineKind
  description: string
  version: string
  versionKind: OnlineVersionKind
  status: OnlineStatus
  licenseStatus: OnlineLicenseStatus
  licenseLabel: string | null
  publisher: string | null
  transportLabels: string[]
}

export type OnlineCatalogResponse = {
  ok: true
  source: OnlineSource
  origin: string
  fetchedAt: string
  dataMode: OnlineDataMode
  catalogToken: string
  items: OnlineCatalogItem[]
  nextToken: string | null
}

export type OnlinePreview = {
  name: string
  displayName: string
  description: string
  version: string
  versionKind: OnlineVersionKind
  status: OnlineStatus
  licenseStatus: OnlineLicenseStatus
  licenseLabel: string | null
  publisher: string | null
  transportLabels: string[]
  notices: string[]
  metadataText: string
  installAvailable: boolean
}

export type OnlinePreviewResponse = {
  ok: true
  source: OnlineSource
  origin: string
  dataMode: OnlineDataMode
  entryKey: string
  version: string
  preview: OnlinePreview
}

export type OnlineErrorKind = 'unavailable' | 'origin' | 'source' | 'contract'

export class OnlineDiscoveryError extends Error {
  readonly kind: OnlineErrorKind

  constructor(kind: OnlineErrorKind, message: string) {
    super(message)
    this.name = 'OnlineDiscoveryError'
    this.kind = kind
  }
}

export function isOnlineSource(value: unknown): value is OnlineSource {
  return value === 'mcp-registry' || value === 'openai-skills' || value === 'anthropic-skills'
}

export function buildRefreshPayload(source: OnlineSource): Record<string, unknown> {
  assertSource(source)
  return { source, confirmedPublicFetch: true }
}

export function buildNextPayload(source: OnlineSource, cursorToken: string): Record<string, unknown> {
  assertSource(source)
  if (typeof cursorToken !== 'string' || cursorToken.length === 0) {
    throw new OnlineDiscoveryError('contract', '分页凭证 cursorToken 缺失，拒绝构造分页请求。')
  }
  return { source, cursorToken, confirmedPublicFetch: true }
}

export function buildReviewPayload(
  source: OnlineSource,
  catalogToken: string,
  entryKey: string,
  version: string,
): Record<string, unknown> {
  assertSource(source)
  if (!catalogToken || !entryKey || !version) {
    throw new OnlineDiscoveryError('contract', '审阅所需的 catalogToken、entryKey 或 version 缺失。')
  }
  return { source, catalogToken, entryKey, version, confirmedPublicFetch: true }
}

function assertSource(source: unknown): asserts source is OnlineSource {
  if (!isOnlineSource(source)) {
    throw new OnlineDiscoveryError('source', `未确认的公开目录来源：${String(source)}`)
  }
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new OnlineDiscoveryError('contract', `${label} 响应不是对象，已拒绝。`)
  }
  return value as Record<string, unknown>
}

function requireString(value: unknown, field: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && value.trim().length === 0)) {
    throw new OnlineDiscoveryError('contract', `公开目录字段 ${field} 格式异常，已拒绝。`)
  }
  return value
}

function nullableString(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') {
    throw new OnlineDiscoveryError('contract', `公开目录字段 ${field} 应为字符串或 null。`)
  }
  return value
}

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every(entry => typeof entry === 'string')) {
    throw new OnlineDiscoveryError('contract', `公开目录字段 ${field} 应为字符串数组。`)
  }
  return [...value]
}

function parseKind(value: unknown): OnlineKind {
  if (value === 'skill' || value === 'mcp') return value
  throw new OnlineDiscoveryError('contract', `未确认的扩展类型 kind：${String(value)}`)
}

function parseVersionKind(value: unknown): OnlineVersionKind {
  if (value === 'git-commit' || value === 'registry-version') return value
  throw new OnlineDiscoveryError('contract', `未确认的版本类型 versionKind：${String(value)}`)
}

function parseStatus(value: unknown): OnlineStatus {
  if (value === 'active' || value === 'deprecated' || value === 'deleted' || value === 'unverified') {
    return value
  }
  throw new OnlineDiscoveryError('contract', `未知状态 status：${String(value)}（仅支持 active/deprecated/deleted/unverified）`)
}

function parseLicenseStatus(value: unknown): OnlineLicenseStatus {
  if (value === 'unknown' || value === 'declared' || value === 'review-required') return value
  throw new OnlineDiscoveryError('contract', `未知许可状态 licenseStatus：${String(value)}`)
}

function parseDataMode(value: unknown): OnlineDataMode {
  if (value === 'public' || value === 'fixture') return value
  throw new OnlineDiscoveryError('contract', `未确认的数据模式 dataMode：${String(value)}`)
}

function verifySourceAndOrigin(
  record: Record<string, unknown>,
  expectedSource: OnlineSource,
): { origin: string; dataMode: OnlineDataMode } {
  if (record.source !== expectedSource || !isOnlineSource(record.source)) {
    throw new OnlineDiscoveryError(
      'source',
      `目录响应 source（${String(record.source)}）与所选来源 ${expectedSource} 不一致或未确认，已拒绝。`,
    )
  }
  const expectedOrigin = ONLINE_ORIGINS[expectedSource]
  if (record.origin !== expectedOrigin) {
    throw new OnlineDiscoveryError(
      'origin',
      `来源 origin 校验失败：期望 ${expectedOrigin}，实际 ${String(record.origin)}，已拒绝该响应。`,
    )
  }
  return { origin: expectedOrigin, dataMode: parseDataMode(record.dataMode) }
}

function unwrapHostEnvelope(raw: unknown, label: string): Record<string, unknown> {
  const record = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null
  if (!record) {
    throw new OnlineDiscoveryError('unavailable', `${label}：目录服务尚不可用或返回格式异常。`)
  }
  if (record.ok !== true) {
    const detail = typeof record.error === 'string' && record.error.trim()
      ? record.error
      : '后端返回 ok=false'
    throw new OnlineDiscoveryError('unavailable', `目录服务尚不可用或错误（${label}）：${detail}`)
  }
  return record
}

async function callOnlineHost(
  invokeHost: ExtensionInvokeHost | undefined,
  action: 'market_online_refresh' | 'market_online_next' | 'market_online_preview',
  payload: Record<string, unknown>,
): Promise<unknown> {
  if (!invokeHost) {
    throw new OnlineDiscoveryError('unavailable', '目录服务尚不可用：未连接 Tauri 桌面宿主。')
  }
  try {
    return await invokeHost('flow_v2_extensions', { action, payload })
  } catch (error) {
    if (error instanceof OnlineDiscoveryError) throw error
    const detail = error instanceof Error ? error.message : String(error)
    throw new OnlineDiscoveryError('unavailable', `目录服务尚不可用或错误：${detail}`)
  }
}

function parseCatalogItem(raw: unknown): OnlineCatalogItem {
  const rec = asRecord(raw, '目录条目')
  return {
    entryKey: requireString(rec.entryKey, 'entryKey'),
    name: requireString(rec.name, 'name', true),
    displayName: requireString(rec.displayName, 'displayName', true),
    kind: parseKind(rec.kind),
    description: requireString(rec.description, 'description', true),
    version: requireString(rec.version, 'version'),
    versionKind: parseVersionKind(rec.versionKind),
    status: parseStatus(rec.status),
    licenseStatus: parseLicenseStatus(rec.licenseStatus),
    licenseLabel: nullableString(rec.licenseLabel, 'licenseLabel'),
    publisher: nullableString(rec.publisher, 'publisher'),
    transportLabels: stringArray(rec.transportLabels, 'transportLabels'),
  }
}

export function parseOnlineCatalogResponse(raw: unknown, expectedSource: OnlineSource): OnlineCatalogResponse {
  assertSource(expectedSource)
  const record = unwrapHostEnvelope(raw, '公开目录')
  const { origin, dataMode } = verifySourceAndOrigin(record, expectedSource)
  const fetchedAt = requireString(record.fetchedAt, 'fetchedAt')
  if (Number.isNaN(Date.parse(fetchedAt))) {
    throw new OnlineDiscoveryError('contract', `fetchedAt 不是合法 ISO 时间字符串：${fetchedAt}`)
  }
  const catalogToken = requireString(record.catalogToken, 'catalogToken')
  if (!Array.isArray(record.items)) {
    throw new OnlineDiscoveryError('contract', '公开目录 items 字段不是数组。')
  }
  const items = record.items.map(parseCatalogItem)
  let nextToken: string | null = null
  if (record.nextToken !== null) {
    nextToken = requireString(record.nextToken, 'nextToken')
  }
  return {
    ok: true,
    source: expectedSource,
    origin,
    fetchedAt,
    dataMode,
    catalogToken,
    items,
    nextToken,
  }
}

export function parseOnlinePreviewResponse(
  raw: unknown,
  expectedSource: OnlineSource,
  expectedEntryKey: string,
  expectedVersion: string,
): OnlinePreviewResponse {
  assertSource(expectedSource)
  const record = unwrapHostEnvelope(raw, '公开元数据审阅')
  const { origin, dataMode } = verifySourceAndOrigin(record, expectedSource)
  if (record.entryKey !== expectedEntryKey) {
    throw new OnlineDiscoveryError(
      'contract',
      `审阅响应 entryKey（${String(record.entryKey)}）与请求（${expectedEntryKey}）不一致，已拒绝。`,
    )
  }
  if (record.version !== expectedVersion) {
    throw new OnlineDiscoveryError(
      'contract',
      `审阅响应版本原文（${String(record.version)}）与请求（${expectedVersion}）不一致，已拒绝。`,
    )
  }
  const p = asRecord(record.preview, 'preview')
  const version = requireString(p.version, 'preview.version')
  if (version !== expectedVersion) {
    throw new OnlineDiscoveryError(
      'contract',
      `preview.version（${version}）与请求版本原文（${expectedVersion}）不一致，已拒绝。`,
    )
  }
  return {
    ok: true,
    source: expectedSource,
    origin,
    dataMode,
    entryKey: expectedEntryKey,
    version: expectedVersion,
    preview: {
      name: requireString(p.name, 'preview.name', true),
      displayName: requireString(p.displayName, 'preview.displayName', true),
      description: requireString(p.description, 'preview.description', true),
      version,
      versionKind: parseVersionKind(p.versionKind),
      status: parseStatus(p.status),
      licenseStatus: parseLicenseStatus(p.licenseStatus),
      licenseLabel: nullableString(p.licenseLabel, 'preview.licenseLabel'),
      publisher: nullableString(p.publisher, 'preview.publisher'),
      transportLabels: stringArray(p.transportLabels, 'preview.transportLabels'),
      notices: stringArray(p.notices, 'preview.notices'),
      metadataText: requireString(p.metadataText, 'preview.metadataText', true),
      installAvailable: p.installAvailable === true,
    },
  }
}

export async function queryOnlineCatalog(
  invokeHost: ExtensionInvokeHost | undefined,
  mode: 'refresh' | 'next',
  source: OnlineSource,
  cursorToken?: string,
): Promise<OnlineCatalogResponse> {
  const action = mode === 'refresh' ? 'market_online_refresh' : 'market_online_next'
  const payload = mode === 'refresh'
    ? buildRefreshPayload(source)
    : buildNextPayload(source, cursorToken ?? '')
  const raw = await callOnlineHost(invokeHost, action, payload)
  return parseOnlineCatalogResponse(raw, source)
}

export async function queryOnlinePreview(
  invokeHost: ExtensionInvokeHost | undefined,
  input: { source: OnlineSource; catalogToken: string; entryKey: string; version: string },
): Promise<OnlinePreviewResponse> {
  const payload = buildReviewPayload(input.source, input.catalogToken, input.entryKey, input.version)
  const raw = await callOnlineHost(invokeHost, 'market_online_preview', payload)
  return parseOnlinePreviewResponse(raw, input.source, input.entryKey, input.version)
}

// 纯本机过滤：只遍历已取回内存的元数据，绝不触发任何 IPC 或网络请求。
export function filterOnlineItemsLocal(
  items: readonly OnlineCatalogItem[],
  query: string,
  kindFilter: '' | OnlineKind,
): OnlineCatalogItem[] {
  const needle = query.trim().toLowerCase()
  return items.filter(item => {
    if (kindFilter && item.kind !== kindFilter) return false
    if (!needle) return true
    const haystack = [item.name, item.displayName, item.description, item.publisher ?? '', item.entryKey, item.version]
      .join('\n')
      .toLowerCase()
    return haystack.includes(needle)
  })
}

export function onlineStatusLabel(status: OnlineStatus): string {
  switch (status) {
    case 'active':
      return 'active（来源标记，非安全认证）'
    case 'deprecated':
      return 'deprecated（已弃用）'
    case 'deleted':
      return 'deleted（已删除）'
    case 'unverified':
      return 'unverified（未核实）'
  }
}

export function onlineStatusTone(status: OnlineStatus): 'neutral' | 'warn' | 'bad' {
  switch (status) {
    case 'active':
      return 'neutral'
    case 'deprecated':
      return 'warn'
    case 'deleted':
      return 'bad'
    case 'unverified':
      return 'warn'
  }
}

export function onlineLicenseLabel(status: OnlineLicenseStatus, label: string | null): string {
  switch (status) {
    case 'unknown':
      return '许可未核实（licenseStatus=unknown）'
    case 'declared':
      return `许可声明：${label || '未提供原文'}（仅为声明，未核实）`
    case 'review-required':
      return `许可待审阅（review-required${label ? `：${label}` : ''}）`
  }
}

export function onlineVersionKindLabel(kind: OnlineVersionKind): string {
  return kind === 'git-commit' ? 'Git 精确提交（versionKind=git-commit）' : 'Registry 版本（versionKind=registry-version）'
}

export function onlineErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
