export type ExtensionInvokeHost = (
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<unknown>

export type MarketKind = 'skill' | 'mcp'

export type MarketPermissions = {
  requested: string[]
  declared: string[]
  note: string
}

export type MarketVersionSummary = {
  version: string
  digest: string
  notes: string
  contentKind: string
}

export type MarketCatalogItem = {
  id: string
  displayName: string
  summary: string
  kind: MarketKind
  kindLabel: string
  category: string
  source: string
  license: string
  transport: string | null
  transportLabel: string | null
  permissions: MarketPermissions
  versions: MarketVersionSummary[]
}

export type MarketInstalledRow = {
  id: string
  displayName: string
  kind: MarketKind
  kindLabel: string
  category: string
  version: string
  digest: string
  enabled: boolean
  enabledLabel: string
  installedAt: string
  updatedAt: string
  subscribed: boolean
  revision: number
  currentState: string
  runtimeConnected: boolean
  statusLabel: string
}

export type MarketListResponse = {
  ok: boolean
  offline: boolean
  runtimeConnected: boolean
  revision?: number
  items?: MarketCatalogItem[]
  installed?: MarketInstalledRow[]
  subscriptions?: string[]
}

export type MarketInstalledResponse = {
  ok: boolean
  revision?: number
  installed?: MarketInstalledRow[]
  subscriptions?: string[]
}

export type MarketSearchResponse = {
  ok: boolean
  revision?: number
  total?: number
  items?: MarketCatalogItem[]
}

export type MarketPreviewAction = 'install' | 'upgrade' | 'downgrade' | 'current' | 'blocked'

export type MarketPreview = {
  id: string
  version: string
  displayName: string
  summary: string
  kind: MarketKind
  kindLabel: string
  category: string
  source: string
  license: string
  transport: string | null
  transportLabel: string | null
  permissions: MarketPermissions
  digest: string
  snapshot: string
  contentKind: string
  notes: string
  revision: number
  currentState: string
  current: MarketInstalledRow | null
  subscribed: boolean
  action: MarketPreviewAction
  actionLabel: string
  previewToken: string
}

export type MarketPreviewResponse = {
  ok: boolean
  preview?: MarketPreview
}

export type MarketMutationResponse = {
  ok: boolean
  revision?: number
  action?: string
  actionLabel?: string
  installed?: MarketInstalledRow
  subscribed?: boolean
  uninstalledId?: string
}

export type PreviewExpectation = {
  item: MarketCatalogItem
  version: MarketVersionSummary
}

export type VersionChangeAction = 'install' | 'upgrade' | 'downgrade'

const PREVIEW_ACTION_LABELS: Record<MarketPreviewAction, string> = {
  install: '安装',
  upgrade: '升级',
  downgrade: '回退',
  current: '当前版本',
  blocked: '不可变更',
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_PATTERN.test(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(entry => typeof entry === 'string')
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function previewFail(detail: string): never {
  throw new Error(`预览校验失败：${detail}，已拒绝确认`)
}

function normalizeZeroPermissionEvidence(value: unknown, expected: MarketPermissions, label: string): MarketPermissions {
  if (!isRecord(value)) previewFail(`${label} permissions 缺失或格式异常`)
  const requested = value.requested
  const declared = value.declared
  const note = value.note
  if (!isStringArray(requested) || !isStringArray(declared)) {
    previewFail(`${label} permissions.requested/declared 必须为字符串数组`)
  }
  if (requested.length > 0 || declared.length > 0) {
    previewFail(`${label} 不允许包含任何实际资源权限`)
  }
  if (!isStringArray(expected.requested) || !isStringArray(expected.declared)) {
    throw new Error(`${label}目录权限字段格式异常`)
  }
  if (requested.length !== expected.requested.length || declared.length !== expected.declared.length) {
    previewFail(`${label} permissions 列表与目录不一致`)
  }
  if (!isNonEmptyString(note) || typeof expected.note !== 'string' || note !== expected.note) {
    previewFail(`${label} permissions.note 与目录不一致`)
  }
  return { requested: [...requested], declared: [...declared], note }
}

/**
 * Snapshots the exact catalog item/version the user explicitly selected for one preview.
 * Validating this expectation happens synchronously before any IPC call is issued.
 */
export function buildPreviewExpectation(
  item: MarketCatalogItem,
  versionEntry: MarketVersionSummary | undefined,
): PreviewExpectation {
  const rawItem: unknown = item
  const rawVersion: unknown = versionEntry
  if (!isRecord(rawItem)) throw new Error('预览目标目录项缺失')
  if (!isRecord(rawVersion)) throw new Error('预览目标版本缺失或不在目录中')

  const id = rawItem.id
  const displayName = rawItem.displayName
  const summary = rawItem.summary
  const kind = rawItem.kind
  const kindLabel = rawItem.kindLabel
  const category = rawItem.category
  const source = rawItem.source
  const license = rawItem.license
  const transport = rawItem.transport
  const transportLabel = rawItem.transportLabel
  const permissionsRaw: unknown = rawItem.permissions
  const versionsRaw: unknown = rawItem.versions

  if (!isNonEmptyString(id)) throw new Error('目录项 id 缺失或格式异常')
  if (!isNonEmptyString(displayName)) throw new Error('目录项 displayName 缺失或格式异常')
  if (typeof summary !== 'string' || summary.trim().length === 0) throw new Error('目录项 summary 缺失或格式异常')
  if (kind !== 'skill' && kind !== 'mcp') throw new Error('目录项 kind 必须为 skill 或 mcp')
  if (!isNonEmptyString(kindLabel)) throw new Error('目录项 kindLabel 缺失或格式异常')
  if (typeof category !== 'string') throw new Error('目录项 category 格式异常')
  if (!isNonEmptyString(source)) throw new Error('目录项 source 缺失或格式异常')
  if (!isNonEmptyString(license)) throw new Error('目录项 license 缺失或格式异常')
  if (transport !== null && typeof transport !== 'string') throw new Error('目录项 transport 格式异常')
  if (transportLabel !== null && typeof transportLabel !== 'string') throw new Error('目录项 transportLabel 格式异常')
  if (!isRecord(permissionsRaw)) throw new Error('目录项 permissions 缺失或格式异常')
  if (!isStringArray(permissionsRaw.requested) || !isStringArray(permissionsRaw.declared)) {
    throw new Error('目录项 permissions 列表格式异常')
  }
  if (permissionsRaw.requested.length > 0 || permissionsRaw.declared.length > 0) {
    throw new Error('目录项声明了实际资源权限，离线市场仅允许零权限预览')
  }
  if (!isNonEmptyString(permissionsRaw.note)) throw new Error('目录项 permissions.note 缺失')
  if (!Array.isArray(versionsRaw) || versionsRaw.length === 0) throw new Error('目录项 versions 缺失或为空')

  const versions: MarketVersionSummary[] = []
  for (const entry of versionsRaw) {
    if (!isRecord(entry)) throw new Error('目录项版本条目格式异常')
    const version = entry.version
    const digest = entry.digest
    const notes = entry.notes
    const contentKind = entry.contentKind
    if (!isNonEmptyString(version)) throw new Error('目录项版本号缺失或格式异常')
    if (!isSha256Hex(digest)) throw new Error(`版本 ${version} 内容指纹格式不合法（需为 64 位小写 sha256 十六进制）`)
    if (typeof notes !== 'string') throw new Error(`版本 ${version} notes 格式异常`)
    if (contentKind !== 'skill-md' && contentKind !== 'mcp-declaration') {
      throw new Error(`版本 ${version} contentKind 非法`)
    }
    if (kind === 'skill' && contentKind !== 'skill-md') throw new Error(`版本 ${version} contentKind 与 skill 不匹配`)
    if (kind === 'mcp' && contentKind !== 'mcp-declaration') throw new Error(`版本 ${version} contentKind 与 mcp 不匹配`)
    versions.push({ version, digest, notes, contentKind })
  }

  const versionMatch = versions.find(
    entry =>
      entry.version === rawVersion.version &&
      entry.digest === rawVersion.digest &&
      entry.contentKind === rawVersion.contentKind,
  )
  if (!versionMatch) throw new Error('所选版本与目录中该版本的完整条目不一致')
  if (typeof rawVersion.notes !== 'string' || rawVersion.notes !== versionMatch.notes) {
    throw new Error('所选版本 notes 与目录不一致')
  }

  const itemCopy: MarketCatalogItem = {
    id,
    displayName,
    summary,
    kind,
    kindLabel,
    category,
    source,
    license,
    transport,
    transportLabel,
    permissions: {
      requested: [...permissionsRaw.requested],
      declared: [...permissionsRaw.declared],
      note: permissionsRaw.note,
    },
    versions,
  }
  return { item: itemCopy, version: { ...versionMatch } }
}

async function sha256HexUtf8(text: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle || typeof subtle.digest !== 'function') {
    previewFail('当前窗口不支持 Web Crypto SHA-256，无法核验内容指纹')
  }
  let digestHex: string
  try {
    const encoded = new TextEncoder().encode(text)
    const digestBytes = await subtle.digest('SHA-256', encoded)
    digestHex = [...new Uint8Array(digestBytes)]
      .map(byte => byte.toString(16).padStart(2, '0'))
      .join('')
  } catch {
    previewFail('预览快照 SHA-256 计算失败')
  }
  return digestHex
}

function validateCurrentRow(
  value: unknown,
  item: MarketCatalogItem,
  revision: number,
  subscribed: boolean,
): MarketInstalledRow {
  if (!isRecord(value)) previewFail('current 必须为 null 或已安装记录')
  const id = value.id
  const displayName = value.displayName
  const kind = value.kind
  const kindLabel = value.kindLabel
  const version = value.version
  const digest = value.digest
  const enabled = value.enabled
  const rowRevision = value.revision
  const currentState = value.currentState
  const rowSubscribed = value.subscribed
  if (!isNonEmptyString(id) || id !== item.id) previewFail('current.id 与所选目录项不匹配')
  if (!isNonEmptyString(displayName) || displayName !== item.displayName) {
    previewFail('current.displayName 与所选目录项不匹配')
  }
  if (kind !== item.kind) previewFail('current.kind 与所选目录项不匹配')
  if (!isNonEmptyString(kindLabel) || kindLabel !== item.kindLabel) {
    previewFail('current.kindLabel 与所选目录项不匹配')
  }
  if (value.category !== undefined && (typeof value.category !== 'string' || value.category !== item.category)) {
    previewFail('current.category 与所选目录项不匹配')
  }
  if (!isNonEmptyString(version)) previewFail('current.version 缺失或格式异常')
  // A corrupt on-disk record may contain a non-sha256 digest; it can only ever be
  // accepted as read-only blocked evidence because it cannot match a catalog digest.
  if (!isNonEmptyString(digest)) previewFail('current.digest 缺失或格式异常')
  if (typeof enabled !== 'boolean') previewFail('current.enabled 必须为布尔值')
  if (
    value.enabledLabel !== undefined &&
    (typeof value.enabledLabel !== 'string' ||
      value.enabledLabel !== (enabled ? '本地启用标记' : '本地禁用（默认）'))
  ) {
    previewFail('current.enabledLabel 与 current.enabled 不一致')
  }
  if (value.runtimeConnected !== undefined && value.runtimeConnected !== false) {
    previewFail('current.runtimeConnected 必须为 false')
  }
  if (rowRevision !== revision) previewFail('current.revision 与预览 revision 不一致')
  if (typeof rowSubscribed !== 'boolean' || rowSubscribed !== subscribed) {
    previewFail('current.subscribed 与预览 subscribed 不一致')
  }
  const expectedState = `r${revision}:${version}:${digest}:${enabled ? 'enabled' : 'disabled'}`
  if (typeof currentState !== 'string' || currentState !== expectedState) {
    previewFail('current.currentState 与 current 身份/状态不一致')
  }
  return value as unknown as MarketInstalledRow
}

function expectedPreviewAction(
  item: MarketCatalogItem,
  version: MarketVersionSummary,
  current: MarketInstalledRow | null,
): MarketPreviewAction {
  if (!current) return 'install'
  const currentIndex = item.versions.findIndex(entry => entry.version === current.version)
  if (currentIndex < 0) return 'blocked'
  const currentVersion = item.versions[currentIndex]
  if (!currentVersion || currentVersion.digest !== current.digest) return 'blocked'
  const targetIndex = item.versions.findIndex(entry => entry.version === version.version)
  if (targetIndex < 0) previewFail('目标版本不在目录版本列表中')
  if (targetIndex > currentIndex) return 'upgrade'
  if (targetIndex < currentIndex) return 'downgrade'
  return 'current'
}

/**
 * Validates the complete market_preview response against the exact catalog selection and
 * verifies the digest with real Web Crypto SHA-256 over exact UTF-8 snapshot bytes.
 */
export async function verifyMarketPreviewResponse(
  raw: unknown,
  expectation: PreviewExpectation,
): Promise<MarketPreview> {
  if (!isRecord(raw)) previewFail('响应不是对象')
  if (raw.ok !== true) previewFail('响应缺少 ok:true')
  if (raw.offline !== undefined && raw.offline !== true) {
    previewFail('offline 标记异常（离线市场只允许 true 或缺省兼容）')
  }
  if (raw.runtimeConnected !== undefined && raw.runtimeConnected !== false) {
    previewFail('runtimeConnected 必须为 false（缺省兼容旧宿主，明确为 true 时拒绝）')
  }
  const preview = raw.preview
  if (!isRecord(preview)) previewFail('缺少 preview 对象')

  const { item, version } = expectation
  if (!isNonEmptyString(preview.id) || preview.id !== item.id) previewFail('id 与本次选择的目录项不匹配')
  if (!isNonEmptyString(preview.version) || preview.version !== version.version) {
    previewFail('version 与本次选择的版本不匹配')
  }
  if (!isNonEmptyString(preview.displayName) || preview.displayName !== item.displayName) {
    previewFail('displayName 与所选目录项不匹配')
  }
  if (typeof preview.summary !== 'string' || preview.summary !== item.summary) {
    previewFail('summary 与所选目录项不匹配')
  }
  if (preview.kind !== item.kind) previewFail('kind 与所选目录项不匹配')
  if (!isNonEmptyString(preview.kindLabel) || preview.kindLabel !== item.kindLabel) {
    previewFail('kindLabel 与所选目录项不匹配')
  }
  if (typeof preview.category !== 'string' || preview.category !== item.category) {
    previewFail('category 与所选目录项不匹配')
  }
  if (!isNonEmptyString(preview.source) || preview.source !== item.source) {
    previewFail('source 与所选目录项不匹配')
  }
  if (!isNonEmptyString(preview.license) || preview.license !== item.license) {
    previewFail('license 与所选目录项不匹配')
  }
  if (preview.transport !== item.transport) previewFail('transport 与所选目录项不匹配')
  if (preview.transportLabel !== item.transportLabel) previewFail('transportLabel 与所选目录项不匹配')
  normalizeZeroPermissionEvidence(preview.permissions, item.permissions, '预览响应')

  if (!isSha256Hex(preview.digest)) {
    previewFail('digest 需为 64 位小写 sha256 十六进制')
  }
  if (preview.digest !== version.digest) {
    previewFail('digest 与所选目录版本内容指纹不一致')
  }
  if (typeof preview.snapshot !== 'string' || preview.snapshot.length === 0 || preview.snapshot.trim().length === 0) {
    previewFail('snapshot 必须为非空完整文本')
  }
  if (preview.snapshot.includes('\u0000')) previewFail('snapshot 包含损坏字符')
  if (preview.contentKind !== version.contentKind) previewFail('contentKind 与所选版本不一致')
  const expectedContentKind = item.kind === 'skill' ? 'skill-md' : 'mcp-declaration'
  if (preview.contentKind !== expectedContentKind) previewFail('contentKind 与 kind 不匹配')
  if (typeof preview.notes !== 'string' || preview.notes !== version.notes) {
    previewFail('notes 与所选版本不一致')
  }
  if (!isNonNegativeSafeInteger(preview.revision)) previewFail('revision 必须为非负整数')
  const revision = preview.revision
  if (typeof preview.subscribed !== 'boolean') previewFail('subscribed 必须为布尔值')
  const subscribed = preview.subscribed

  let currentRow: MarketInstalledRow | null = null
  if (preview.current === null) {
    currentRow = null
  } else {
    currentRow = validateCurrentRow(preview.current, item, revision, subscribed)
  }

  const expectedCurrentState = currentRow
    ? `r${revision}:${currentRow.version}:${currentRow.digest}:${currentRow.enabled ? 'enabled' : 'disabled'}`
    : `r${revision}:absent`
  if (typeof preview.currentState !== 'string' || preview.currentState !== expectedCurrentState) {
    previewFail('currentState 与 revision/current 身份状态不一致')
  }

  const action = preview.action
  if (
    action !== 'install' &&
    action !== 'upgrade' &&
    action !== 'downgrade' &&
    action !== 'current' &&
    action !== 'blocked'
  ) {
    previewFail('action 非法（未知操作）')
  }
  const derivedAction = expectedPreviewAction(item, version, currentRow)
  if (action !== derivedAction) {
    previewFail(`action=${action} 与当前已装版本/目标版本方向不一致（应为 ${derivedAction}）`)
  }
  if (typeof preview.actionLabel !== 'string' || preview.actionLabel !== PREVIEW_ACTION_LABELS[derivedAction]) {
    previewFail('actionLabel 与 action 不一致')
  }
  if (!isNonEmptyString(preview.previewToken)) previewFail('previewToken 缺失或为空')

  const actualDigest = await sha256HexUtf8(preview.snapshot)
  if (actualDigest !== preview.digest) {
    previewFail('预览快照 SHA-256 与 digest 不一致（文本可能被篡改或损坏）')
  }
  return preview as unknown as MarketPreview
}

function receiptRecord(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) throw new Error('回执不是对象')
  return raw
}

function validateReceiptInstalledState(
  rawRecord: Record<string, unknown>,
  installed: Record<string, unknown>,
  expectedVersion: string,
  expectedDigest: string,
  expectedEnabled: boolean,
): void {
  const topRevision = rawRecord.revision
  if (topRevision !== undefined && !isNonNegativeSafeInteger(topRevision)) {
    throw new Error('回执 revision 非法')
  }
  const rowRevision = installed.revision
  if (rowRevision !== undefined && !isNonNegativeSafeInteger(rowRevision)) {
    throw new Error('回执 installed.revision 非法')
  }
  if (topRevision !== undefined && rowRevision !== undefined && topRevision !== rowRevision) {
    throw new Error('回执 installed.revision 与顶层 revision 不一致')
  }
  const state = installed.currentState
  if (state !== undefined) {
    const revision = topRevision !== undefined ? topRevision : rowRevision
    if (revision === undefined) throw new Error('回执缺少 revision，无法核对 currentState')
    const expectedState = `r${revision}:${expectedVersion}:${expectedDigest}:${expectedEnabled ? 'enabled' : 'disabled'}`
    if (typeof state !== 'string' || state !== expectedState) {
      throw new Error('回执 installed.currentState 与回执身份/状态不一致')
    }
  }
}

export function validateVersionMutationReceipt(
  raw: unknown,
  expected: {
    action: VersionChangeAction
    id: string
    version: string
    digest: string
    kind: MarketKind
    enabled: boolean
  },
): MarketMutationResponse {
  const rec = receiptRecord(raw)
  if (rec.ok !== true) throw new Error('回执缺少 ok:true')
  if (rec.action !== expected.action) {
    throw new Error(`回执 action=${String(rec.action)} 与确认操作 ${expected.action} 不一致`)
  }
  const expectedLabel = PREVIEW_ACTION_LABELS[expected.action]
  if (rec.actionLabel !== undefined && rec.actionLabel !== expectedLabel) {
    throw new Error('回执 actionLabel 与确认操作不一致')
  }
  if (!isRecord(rec.installed)) throw new Error('回执缺少 installed 记录')
  const installed = rec.installed
  if (installed.id !== expected.id) throw new Error('回执 installed.id 与确认对象不一致')
  if (installed.version !== expected.version) throw new Error('回执 installed.version 与确认版本不一致')
  if (installed.digest !== expected.digest) throw new Error('回执 installed.digest 与确认内容指纹不一致')
  if (installed.kind !== expected.kind) throw new Error('回执 installed.kind 与确认对象不一致')
  if (installed.enabled !== expected.enabled) {
    throw new Error(
      expected.action === 'install'
        ? '安装回执未保持默认本地禁用'
        : '升级/回退回执未保留原启用标记',
    )
  }
  validateReceiptInstalledState(rec, installed, expected.version, expected.digest, expected.enabled)
  return raw as MarketMutationResponse
}

export function validateSubscriptionReceipt(
  raw: unknown,
  expected: { id: string; subscribed: boolean },
): MarketMutationResponse {
  const rec = receiptRecord(raw)
  if (rec.ok !== true) throw new Error('回执缺少 ok:true')
  if (rec.id !== expected.id) throw new Error('回执 id 与订阅对象不一致')
  if (rec.subscribed !== expected.subscribed) throw new Error('回执 subscribed 与目标订阅状态不一致')
  if (rec.subscriptions !== undefined) {
    if (!isStringArray(rec.subscriptions)) throw new Error('回执 subscriptions 格式异常')
    if (rec.subscriptions.includes(expected.id) !== expected.subscribed) {
      throw new Error('回执 subscriptions 列表与 subscribed 不一致')
    }
  }
  return raw as MarketMutationResponse
}

export function validateEnabledReceipt(
  raw: unknown,
  expected: { id: string; version: string; digest: string; kind: MarketKind; enabled: boolean },
): MarketMutationResponse {
  const rec = receiptRecord(raw)
  if (rec.ok !== true) throw new Error('回执缺少 ok:true')
  if (!isRecord(rec.installed)) throw new Error('回执缺少 installed 记录')
  const installed = rec.installed
  if (installed.id !== expected.id) throw new Error('回执 installed.id 与启停对象不一致')
  if (installed.version !== expected.version) throw new Error('回执 installed.version 与目标已装版本不一致')
  if (installed.digest !== expected.digest) throw new Error('回执 installed.digest 与目标已装内容指纹不一致')
  if (installed.kind !== expected.kind) throw new Error('回执 installed.kind 与启停对象不一致')
  if (installed.enabled !== expected.enabled) throw new Error('回执 installed.enabled 与目标启用状态不一致')
  validateReceiptInstalledState(rec, installed, expected.version, expected.digest, expected.enabled)
  return raw as MarketMutationResponse
}

export function validateUninstallReceipt(
  raw: unknown,
  expected: { id: string },
): MarketMutationResponse {
  const rec = receiptRecord(raw)
  if (rec.ok !== true) throw new Error('回执缺少 ok:true')
  if (rec.uninstalledId !== expected.id) throw new Error('回执 uninstalledId 与确认卸载对象不一致')
  if (rec.revision !== undefined && !isNonNegativeSafeInteger(rec.revision)) {
    throw new Error('回执 revision 非法')
  }
  return raw as MarketMutationResponse
}

export async function invokeMarket<T>(
  invokeHost: ExtensionInvokeHost,
  action: string,
  payload: Record<string, unknown> = {},
): Promise<T> {
  const res = await invokeHost('flow_v2_extensions', { action, payload })
  if (!res || typeof res !== 'object') {
    throw new Error('扩展市场返回数据格式异常')
  }
  return res as T
}

export function marketErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function stateToken(
  row: Pick<MarketInstalledRow, 'revision' | 'version' | 'digest' | 'enabled'>,
): string {
  const revision = Number.isFinite(row.revision) ? row.revision : 0
  return `r${revision}:${row.version}:${row.digest}:${row.enabled ? 'enabled' : 'disabled'}`
}

export function previewConfirmPayload(preview: MarketPreview): Record<string, unknown> {
  return {
    id: preview.id,
    version: preview.version,
    digest: preview.digest,
    expectedState: preview.currentState,
    previewToken: preview.previewToken,
    confirmed: true,
  }
}

export function defaultVersionOf(item: MarketCatalogItem): string {
  const versions = item.versions ?? []
  return versions.length > 0 ? versions[versions.length - 1]?.version ?? '' : ''
}

export function previewMutationAction(action: MarketPreviewAction): 'market_install' | 'market_upgrade' | 'market_downgrade' | null {
  if (action === 'install') return 'market_install'
  if (action === 'upgrade') return 'market_upgrade'
  if (action === 'downgrade') return 'market_downgrade'
  return null
}

export function permissionsText(values: string[] | undefined): string {
  const list = (values ?? []).filter(Boolean)
  return list.length > 0 ? list.join('、') : '无（本期无实际资源权限）'
}