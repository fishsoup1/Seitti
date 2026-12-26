import type { ExtensionInvokeHost } from './extension-market-front'
import { ONLINE_ORIGINS, ONLINE_SOURCES, isOnlineSource } from './online-extension-discovery-front'
import type { OnlineDataMode, OnlineKind, OnlineSource, OnlineVersionKind } from './online-extension-discovery-front'

export type { ExtensionInvokeHost, OnlineSource, OnlineKind, OnlineVersionKind }

export type OnlineLicenseId = 'Apache-2.0' | 'MIT'
export type OnlinePackageLicenseStatus = 'allowlisted' | 'unknown' | 'incompatible' | 'not-applicable'
export type OnlinePackageAction =
  | 'install-isolated'
  | 'register-unconnected'
  | 'replace-isolated'
  | 'replace-declaration'
  | 'blocked'
  | 'current'
export type OnlinePackageStatus = 'isolated-skill' | 'unconnected-mcp'
export type OnlineDeclarationStatus = 'active' | 'deprecated' | 'deleted' | 'unverified'

export type OnlinePackageFile = {
  path: string
  size: number
  sha256: string
  text: string
}

export type OnlinePackageDeclaration = {
  name: string
  version: string
  status: OnlineDeclarationStatus
  transportLabels: string[]
  publisher: string | null
  description: string
}

export type OnlinePackageReview = {
  entryKey: string
  kind: OnlineKind
  name: string
  displayName: string
  version: string
  versionKind: OnlineVersionKind
  licenseId: OnlineLicenseId | null
  licenseStatus: OnlinePackageLicenseStatus
  eligible: boolean
  reason: string
  artifactDigest: string | null
  files: OnlinePackageFile[]
  declaration: OnlinePackageDeclaration | null
  expectedState: string
  reviewToken: string | null
  expiresInSec: number
  action: OnlinePackageAction
}

export type OnlinePackagePrepareResponse = {
  ok: true
  source: OnlineSource
  origin: string
  dataMode: OnlineDataMode
  review: OnlinePackageReview
}

export type OnlineStoredPackage = {
  id: string
  source: OnlineSource
  origin: string
  kind: OnlineKind
  name: string
  displayName: string
  version: string
  versionKind: OnlineVersionKind
  artifactDigest: string
  licenseId: OnlineLicenseId | null
  status: OnlinePackageStatus
  fileCount: number
  totalBytes: number
  currentState: string
  recordedAt: string
}

export type OnlinePackageConfirmResponse = {
  ok: true
  localOnly: true
  record: OnlineStoredPackage
}

export type OnlinePackageListResponse = {
  ok: true
  localOnly: true
  items: OnlineStoredPackage[]
}

export type OnlinePackageReadResponse = {
  ok: true
  localOnly: true
  record: OnlineStoredPackage
  files: OnlinePackageFile[]
  declaration: OnlinePackageDeclaration | null
}

export type OnlinePackageRemoveResponse = {
  ok: true
  localOnly: true
  removedId: string
}

export type OnlinePackageTarget = {
  source: OnlineSource
  catalogToken: string
  entryKey: string
  version: string
  kind: OnlineKind
}

export type OnlinePackageReviewAssessment = {
  confirmable: boolean
  policyAllowed: boolean
  contradictory: boolean
  blockReasons: string[]
  confirmLabel: string
  actionLabel: string
  isReplace: boolean
}

export type PreparedOnlinePackage = {
  response: OnlinePackagePrepareResponse
  preparedAt: number
}

export type OnlinePackageErrorKind = 'unavailable' | 'origin' | 'source' | 'contract'

export class OnlinePackageError extends Error {
  readonly kind: OnlinePackageErrorKind

  constructor(kind: OnlinePackageErrorKind, message: string) {
    super(message)
    this.name = 'OnlinePackageError'
    this.kind = kind
  }
}

// 本机审阅凭证仅允许短期有效（上限 15 分钟）。
export const ONLINE_PACKAGE_MAX_TTL_SEC = 900

const SHA256_HEX_PATTERN = /^[0-9a-fA-F]{64}$/
const SAFE_TEXT_EXTENSIONS = ['.md', '.txt', '.json', '.yaml', '.yml'] as const
const LICENSE_BASENAME_PATTERN = /^(?:license|licence|copying|notice)(?:[-._][a-z0-9]+)*$/i
const ROOT_LICENSE_PATTERN = /^LICENSE(?:[-.][A-Za-z0-9]+)*$/
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u

type OnlinePackageHostAction =
  | 'market_online_package_prepare'
  | 'market_online_package_confirm'
  | 'market_online_package_revoke'
  | 'market_online_package_list'
  | 'market_online_package_read'
  | 'market_online_package_remove'

function assertOnlineSource(source: unknown): asserts source is OnlineSource {
  if (!isOnlineSource(source)) {
    throw new OnlinePackageError('source', `未确认的在线公开来源：${String(source)}（仅允许三个既有官方来源）。`)
  }
}

function assertNonEmptyString(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OnlinePackageError('contract', `${label} 缺失或为空，已拒绝。`)
  }
}

export function expectedKindForOnlineSource(source: OnlineSource): OnlineKind {
  return source === 'mcp-registry' ? 'mcp' : 'skill'
}

export function isSafeRelativePackagePath(path: string): boolean {
  if (typeof path !== 'string' || path.length === 0 || path.length > 240) return false
  if (CONTROL_CHAR_PATTERN.test(path)) return false
  if (path.includes('\\') || path.startsWith('/')) return false
  if (/^[A-Za-z]:/.test(path)) return false
  const segments = path.split('/')
  return segments.every(seg => seg.length > 0 && seg !== '.' && seg !== '..' && !seg.startsWith('.'))
}

export function isAllowedTextPackageFilePath(path: string): boolean {
  if (!isSafeRelativePackagePath(path)) return false
  const base = path.split('/').pop() ?? ''
  const lowerBase = base.toLowerCase()
  if (ROOT_LICENSE_PATTERN.test(base) || LICENSE_BASENAME_PATTERN.test(base)) return true
  return SAFE_TEXT_EXTENSIONS.some(ext => lowerBase.endsWith(ext))
}

export function buildOnlinePackagePreparePayload(target: OnlinePackageTarget): Record<string, unknown> {
  assertOnlineSource(target?.source)
  assertNonEmptyString(target.catalogToken, 'catalogToken')
  assertNonEmptyString(target.entryKey, 'entryKey')
  assertNonEmptyString(target.version, 'version')
  if (target.kind !== 'skill' && target.kind !== 'mcp') {
    throw new OnlinePackageError('contract', `未知扩展类型 kind：${String(target.kind)}`)
  }
  return {
    source: target.source,
    catalogToken: target.catalogToken,
    entryKey: target.entryKey,
    version: target.version,
    confirmedPublicFetch: true,
  }
}

export function buildOnlinePackageConfirmPayload(
  source: OnlineSource,
  review: OnlinePackageReview,
): Record<string, unknown> {
  assertOnlineSource(source)
  assertNonEmptyString(review.entryKey, 'entryKey')
  assertNonEmptyString(review.version, 'version')
  if (typeof review.artifactDigest !== 'string' || !SHA256_HEX_PATTERN.test(review.artifactDigest)) {
    throw new OnlinePackageError('contract', 'confirm 需要 64hex artifactDigest，已拒绝。')
  }
  assertNonEmptyString(review.expectedState, 'expectedState')
  assertNonEmptyString(review.reviewToken, 'reviewToken')
  return {
    source,
    entryKey: review.entryKey,
    version: review.version,
    artifactDigest: review.artifactDigest,
    expectedState: review.expectedState,
    reviewToken: review.reviewToken,
    confirmed: true,
  }
}

export function buildOnlinePackageRevokePayload(source: OnlineSource, reviewToken: string): Record<string, unknown> {
  assertOnlineSource(source)
  assertNonEmptyString(reviewToken, 'reviewToken')
  return { source, reviewToken }
}

export function buildOnlinePackageReadPayload(id: string, expectedState: string): Record<string, unknown> {
  assertNonEmptyString(id, 'id')
  assertNonEmptyString(expectedState, 'expectedState')
  return { id, expectedState }
}

export function buildOnlinePackageRemovePayload(id: string, expectedState: string): Record<string, unknown> {
  assertNonEmptyString(id, 'id')
  assertNonEmptyString(expectedState, 'expectedState')
  return { id, expectedState, confirmed: true }
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new OnlinePackageError('contract', `${label} 响应不是对象，已拒绝。`)
  }
  return value as Record<string, unknown>
}

function requireString(value: unknown, field: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && value.trim().length === 0)) {
    throw new OnlinePackageError('contract', `字段 ${field} 格式异常或为空，已拒绝。`)
  }
  return value
}

function nullableString(value: unknown, field: string): string | null {
  if (value === null) return null
  if (typeof value !== 'string') {
    throw new OnlinePackageError('contract', `字段 ${field} 应为字符串或 null，已拒绝。`)
  }
  return value
}

function requireNonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new OnlinePackageError('contract', `字段 ${field} 应为非负整数，已拒绝。`)
  }
  return value
}

function requireFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new OnlinePackageError('contract', `字段 ${field} 应为有限数值，已拒绝。`)
  }
  return value
}

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every(v => typeof v === 'string')) {
    throw new OnlinePackageError('contract', `字段 ${field} 应为字符串数组，已拒绝。`)
  }
  return [...value]
}

function parseKind(value: unknown): OnlineKind {
  if (value === 'skill' || value === 'mcp') return value
  throw new OnlinePackageError('contract', `未知扩展类型 kind：${String(value)}，已拒绝。`)
}

function parseVersionKind(value: unknown): OnlineVersionKind {
  if (value === 'git-commit' || value === 'registry-version') return value
  throw new OnlinePackageError('contract', `未知版本类型 versionKind：${String(value)}，已拒绝。`)
}

function parseLicenseId(value: unknown): OnlineLicenseId | null {
  if (value === null || value === 'Apache-2.0' || value === 'MIT') return value
  throw new OnlinePackageError('contract', `未确认的许可 ID licenseId：${String(value)}，已拒绝。`)
}

function parsePackageLicenseStatus(value: unknown): OnlinePackageLicenseStatus {
  if (value === 'allowlisted' || value === 'unknown' || value === 'incompatible' || value === 'not-applicable') {
    return value
  }
  throw new OnlinePackageError('contract', `未知许可状态 licenseStatus：${String(value)}，已拒绝。`)
}

function parsePackageAction(value: unknown): OnlinePackageAction {
  if (
    value === 'install-isolated' ||
    value === 'register-unconnected' ||
    value === 'replace-isolated' ||
    value === 'replace-declaration' ||
    value === 'blocked' ||
    value === 'current'
  ) {
    return value
  }
  throw new OnlinePackageError('contract', `未知审阅动作 action：${String(value)}，已拒绝。`)
}

function parseDeclarationStatus(value: unknown): OnlineDeclarationStatus {
  if (value === 'active' || value === 'deprecated' || value === 'deleted' || value === 'unverified') return value
  throw new OnlinePackageError('contract', `未知声明状态 status：${String(value)}，已拒绝。`)
}

function parsePackageStatus(value: unknown): OnlinePackageStatus {
  if (value === 'isolated-skill' || value === 'unconnected-mcp') return value
  throw new OnlinePackageError('contract', `未知本机记录状态 status：${String(value)}，已拒绝。`)
}

function parseDataMode(value: unknown): OnlineDataMode {
  if (value === 'public' || value === 'fixture') return value
  throw new OnlinePackageError('contract', `未知数据模式 dataMode：${String(value)}，已拒绝。`)
}

function unwrapOnlinePackageEnvelope(raw: unknown, label: string, requireLocalOnly: boolean): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OnlinePackageError('unavailable', `${label}：本机服务尚不可用或返回格式异常。`)
  }
  const record = raw as Record<string, unknown>
  if (record.ok !== true) {
    const detail = typeof record.error === 'string' && record.error.trim() ? record.error : '后端返回 ok=false'
    throw new OnlinePackageError('unavailable', `${label}未成功（本机服务未返回成功回执）：${detail}`)
  }
  if (requireLocalOnly && record.localOnly !== true) {
    throw new OnlinePackageError('contract', `${label} 响应 localOnly 校验失败（必须严格为 true），已拒绝。`)
  }
  return record
}

async function callOnlinePackageHost(
  invokeHost: ExtensionInvokeHost | undefined,
  action: OnlinePackageHostAction,
  payload: Record<string, unknown>,
  label: string,
): Promise<unknown> {
  if (!invokeHost) {
    throw new OnlinePackageError(
      'unavailable',
      `${label}不可用：未连接 Tauri 桌面宿主（本机后端未连接），未发起 IPC。`,
    )
  }
  try {
    return await invokeHost('flow_v2_extensions', { action, payload })
  } catch (error) {
    if (error instanceof OnlinePackageError) throw error
    const detail = error instanceof Error ? error.message : String(error)
    throw new OnlinePackageError('unavailable', `${label}调用失败（本机服务不可用或错误）：${detail}`)
  }
}

function parsePackageFile(raw: unknown, index: number): OnlinePackageFile {
  const rec = asRecord(raw, `files[${index}]`)
  return {
    path: requireString(rec.path, `files[${index}].path`),
    size: requireNonNegativeInt(rec.size, `files[${index}].size`),
    sha256: requireString(rec.sha256, `files[${index}].sha256`),
    text: requireString(rec.text, `files[${index}].text`, true),
  }
}

function parsePackageFiles(value: unknown): OnlinePackageFile[] {
  if (!Array.isArray(value)) {
    throw new OnlinePackageError('contract', 'files 字段不是数组，已拒绝。')
  }
  return value.map(parsePackageFile)
}

// 仅提取白名单字段：绝不透传或渲染 endpoint/url/command/args/env/keys 等敏感运行字段。
function parsePackageDeclaration(raw: unknown): OnlinePackageDeclaration | null {
  if (raw === null) return null
  const rec = asRecord(raw, 'declaration')
  return {
    name: requireString(rec.name, 'declaration.name'),
    version: requireString(rec.version, 'declaration.version'),
    status: parseDeclarationStatus(rec.status),
    transportLabels: stringArray(rec.transportLabels, 'declaration.transportLabels'),
    publisher: nullableString(rec.publisher, 'declaration.publisher'),
    description: requireString(rec.description, 'declaration.description', true),
  }
}

export function parseStoredOnlinePackage(raw: unknown, index = 0): OnlineStoredPackage {
  const rec = asRecord(raw, `本机记录[${index}]`)
  const sourceRaw = rec.source
  assertOnlineSource(sourceRaw)
  const origin = requireString(rec.origin, 'record.origin')
  if (origin !== ONLINE_ORIGINS[sourceRaw]) {
    throw new OnlinePackageError(
      'origin',
      `本机记录 origin 校验失败：期望 ${ONLINE_ORIGINS[sourceRaw]}，实际 ${origin}，已拒绝。`,
    )
  }
  const kind = parseKind(rec.kind)
  const status = parsePackageStatus(rec.status)
  if ((status === 'isolated-skill' && kind !== 'skill') || (status === 'unconnected-mcp' && kind !== 'mcp')) {
    throw new OnlinePackageError('contract', `本机记录 kind（${kind}）与 status（${status}）矛盾，已拒绝。`)
  }
  const licenseId = parseLicenseId(rec.licenseId)
  if (kind === 'mcp' && licenseId !== null) {
    throw new OnlinePackageError('contract', 'MCP 声明记录 licenseId 必须为 null，已拒绝。')
  }
  const artifactDigest = requireString(rec.artifactDigest, 'record.artifactDigest')
  if (!SHA256_HEX_PATTERN.test(artifactDigest)) {
    throw new OnlinePackageError('contract', '本机记录 artifactDigest 非 64hex，已拒绝。')
  }
  return {
    id: requireString(rec.id, 'record.id'),
    source: sourceRaw,
    origin,
    kind,
    name: requireString(rec.name, 'record.name'),
    displayName: requireString(rec.displayName, 'record.displayName', true),
    version: requireString(rec.version, 'record.version'),
    versionKind: parseVersionKind(rec.versionKind),
    artifactDigest,
    licenseId,
    status,
    fileCount: requireNonNegativeInt(rec.fileCount, 'record.fileCount'),
    totalBytes: requireNonNegativeInt(rec.totalBytes, 'record.totalBytes'),
    currentState: requireString(rec.currentState, 'record.currentState'),
    recordedAt: requireString(rec.recordedAt, 'record.recordedAt'),
  }
}

export type OnlineStoredPackageSnapshot = Pick<
  OnlineStoredPackage,
  'id' | 'source' | 'version' | 'kind' | 'artifactDigest' | 'currentState'
>

export function isSameOnlineStoredPackageSnapshot(
  left: OnlineStoredPackageSnapshot,
  right: OnlineStoredPackageSnapshot,
): boolean {
  return (
    left.id === right.id &&
    left.source === right.source &&
    left.version === right.version &&
    left.kind === right.kind &&
    left.artifactDigest === right.artifactDigest &&
    left.currentState === right.currentState
  )
}

export function parseOnlinePackagePrepareResponse(
  raw: unknown,
  expected: OnlinePackageTarget,
): OnlinePackagePrepareResponse {
  assertOnlineSource(expected.source)
  const record = unwrapOnlinePackageEnvelope(raw, '在线包审阅', false)
  if (record.source !== expected.source || !isOnlineSource(record.source)) {
    throw new OnlinePackageError(
      'source',
      `审阅响应 source（${String(record.source)}）与所选来源 ${expected.source} 不一致或未确认，已拒绝。`,
    )
  }
  const expectedOrigin = ONLINE_ORIGINS[expected.source]
  if (record.origin !== expectedOrigin) {
    throw new OnlinePackageError(
      'origin',
      `审阅来源 origin 校验失败：期望 ${expectedOrigin}，实际 ${String(record.origin)}，已拒绝。`,
    )
  }
  const dataMode = parseDataMode(record.dataMode)
  const r = asRecord(record.review, 'review')
  const entryKey = requireString(r.entryKey, 'review.entryKey')
  if (entryKey !== expected.entryKey) {
    throw new OnlinePackageError(
      'contract',
      `审阅响应 entryKey（${entryKey}）与所选精确条目（${expected.entryKey}）不一致，已拒绝。`,
    )
  }
  const version = requireString(r.version, 'review.version')
  if (version !== expected.version) {
    throw new OnlinePackageError(
      'contract',
      `审阅响应版本原文（${version}）与所选精确版本（${expected.version}）不一致，已拒绝。`,
    )
  }
  const kind = parseKind(r.kind)
  if (expected.kind && kind !== expected.kind) {
    throw new OnlinePackageError(
      'contract',
      `审阅响应 kind（${kind}）与所选条目类型（${expected.kind}）不一致，已拒绝。`,
    )
  }
  if (typeof r.eligible !== 'boolean') {
    throw new OnlinePackageError('contract', 'review.eligible 必须为布尔值，已拒绝。')
  }
  const review: OnlinePackageReview = {
    entryKey,
    kind,
    name: requireString(r.name, 'review.name', true),
    displayName: requireString(r.displayName, 'review.displayName', true),
    version,
    versionKind: parseVersionKind(r.versionKind),
    licenseId: parseLicenseId(r.licenseId),
    licenseStatus: parsePackageLicenseStatus(r.licenseStatus),
    eligible: r.eligible,
    reason: requireString(r.reason, 'review.reason', true),
    artifactDigest: nullableString(r.artifactDigest, 'review.artifactDigest'),
    files: parsePackageFiles(r.files),
    declaration: parsePackageDeclaration(r.declaration),
    expectedState: requireString(r.expectedState, 'review.expectedState', true),
    reviewToken: nullableString(r.reviewToken, 'reviewToken'),
    expiresInSec: requireFiniteNumber(r.expiresInSec, 'review.expiresInSec'),
    action: parsePackageAction(r.action),
  }
  return { ok: true, source: expected.source, origin: expectedOrigin, dataMode, review }
}

export function assessOnlinePackageReview(response: OnlinePackagePrepareResponse): OnlinePackageReviewAssessment {
  const r = response.review
  const blockReasons: string[] = []
  const expectedKind = expectedKindForOnlineSource(response.source)

  if (r.kind !== expectedKind) {
    blockReasons.push(`类型矛盾：来源 ${response.source} 对应 ${expectedKind}，但 review.kind=${r.kind}（后端伪 eligible 不可信）`)
  }
  if (r.kind === 'skill' && r.versionKind !== 'git-commit') {
    blockReasons.push(`Skill 版本必须为精确 Git 提交（versionKind=git-commit），实际 ${r.versionKind}`)
  }
  if (r.kind === 'mcp' && r.versionKind !== 'registry-version') {
    blockReasons.push(`MCP 版本必须为精确 registry version（versionKind=registry-version），实际 ${r.versionKind}`)
  }

  const allowedActions: OnlinePackageAction[] = r.kind === 'skill'
    ? ['install-isolated', 'replace-isolated']
    : ['register-unconnected', 'replace-declaration']
  if (r.action === 'current') {
    blockReasons.push('当前相同版本已存在本机记录（action=current），不重复安装或登记。')
  } else if (r.action === 'blocked') {
    blockReasons.push(`操作已被阻断（action=blocked）${r.reason ? `：${r.reason}` : ''}`)
  } else if (!allowedActions.includes(r.action)) {
    blockReasons.push(`action（${r.action}）与 ${r.kind} 的合法目的不匹配`)
  }

  if (r.eligible !== true) {
    blockReasons.push(`后端标记不可执行（eligible=false）${r.reason ? `：${r.reason}` : ''}`)
  }
  if (typeof r.artifactDigest !== 'string' || !SHA256_HEX_PATTERN.test(r.artifactDigest)) {
    blockReasons.push('整包 artifactDigest 缺失或不是 64hex 摘要')
  }
  if (typeof r.reviewToken !== 'string' || r.reviewToken.trim().length === 0) {
    blockReasons.push('本机一次性 reviewToken 缺失或为空')
  }
  if (typeof r.expectedState !== 'string' || r.expectedState.trim().length === 0) {
    blockReasons.push('expectedState 缺失或为空')
  }
  if (
    !Number.isInteger(r.expiresInSec) ||
    r.expiresInSec <= 0 ||
    r.expiresInSec > ONLINE_PACKAGE_MAX_TTL_SEC
  ) {
    blockReasons.push(`expiresInSec 非短期有效正整数（要求 1–${ONLINE_PACKAGE_MAX_TTL_SEC} 秒），实际 ${r.expiresInSec}`)
  }

  if (r.kind === 'skill') {
    if (r.licenseStatus !== 'allowlisted') {
      blockReasons.push(
        r.licenseStatus === 'unknown'
          ? '许可未知（licenseStatus=unknown），禁止隔离安装'
          : r.licenseStatus === 'incompatible'
            ? `许可不兼容（licenseStatus=incompatible）${r.reason ? `：${r.reason}` : ''}，禁止隔离安装`
            : `许可状态非白名单允许（licenseStatus=${r.licenseStatus}），禁止隔离安装`,
      )
    }
    if (r.licenseId !== 'Apache-2.0' && r.licenseId !== 'MIT') {
      blockReasons.push(`许可 ID 非机械核验的 Apache-2.0 或 MIT（licenseId=${String(r.licenseId)}）`)
    }
    if (r.declaration !== null) {
      blockReasons.push('Skill 文本包携带了非预期的 MCP declaration，已阻断')
    }
    if (r.files.length === 0) {
      blockReasons.push('Skill 隔离文本包 files 为空')
    }
    const paths = new Set<string>()
    for (const file of r.files) {
      if (paths.has(file.path)) blockReasons.push(`文件路径重复：${file.path}`)
      paths.add(file.path)
      if (!isSafeRelativePackagePath(file.path)) {
        blockReasons.push(`非法文件路径（绝对路径/穿越/隐藏段/控制字符）：${file.path}`)
      } else if (!isAllowedTextPackageFilePath(file.path)) {
        blockReasons.push(`非纯文本白名单文件类型（疑似脚本/可执行文件）：${file.path}`)
      }
      if (file.text.includes('\u0000')) {
        blockReasons.push(`文件含 NUL 二进制字符，非纯文本：${file.path}`)
      }
    }
    if (!r.files.some(file => file.path === 'SKILL.md')) {
      blockReasons.push('缺少根目录 SKILL.md 原文')
    }
    if (!r.files.some(file => ROOT_LICENSE_PATTERN.test(file.path))) {
      blockReasons.push('缺少对应的逐技能 LICENSE 许可原文文件（根目录 LICENSE）')
    }
  } else {
    if (r.licenseStatus !== 'not-applicable') {
      blockReasons.push(`MCP 登记声明 licenseStatus 必须为 not-applicable，实际 ${r.licenseStatus}`)
    }
    if (r.licenseId !== null) {
      blockReasons.push(`MCP 登记声明 licenseId 必须为 null，实际 ${String(r.licenseId)}`)
    }
    if (r.files.length !== 0) {
      blockReasons.push('MCP 登记声明 files 必须为空（不下载任何程序或文件）')
    }
    if (r.declaration === null) {
      blockReasons.push('MCP 缺少公开声明 declaration')
    } else {
      if (r.declaration.status !== 'active') {
        blockReasons.push(`MCP 声明 status 非 active（实际 ${r.declaration.status}），仅允许登记 active 精确公开声明`)
      }
      if (r.declaration.version !== r.version) {
        blockReasons.push(`declaration.version（${r.declaration.version}）与精确版本 ${r.version} 不一致`)
      }
      if (r.declaration.name.trim().length === 0) {
        blockReasons.push('declaration.name 为空')
      }
    }
  }

  const confirmLabel =
    r.action === 'install-isolated' ? '确认隔离安装文本包' :
    r.action === 'replace-isolated' ? '确认替换隔离文本包' :
    r.action === 'register-unconnected' ? '确认登记声明（未连接）' :
    r.action === 'replace-declaration' ? '确认替换登记声明（未连接）' :
    r.kind === 'mcp' ? '确认登记声明（未连接）' : '确认隔离安装文本包'

  const actionLabel =
    r.action === 'install-isolated' ? '隔离安装文本包' :
    r.action === 'replace-isolated' ? '替换隔离文本包' :
    r.action === 'register-unconnected' ? '登记声明（未连接）' :
    r.action === 'replace-declaration' ? '替换登记声明（未连接）' :
    r.kind === 'mcp' ? '登记声明（未连接）' : '隔离安装文本包'

  const isReplace = r.action === 'replace-isolated' || r.action === 'replace-declaration'
  const policyAllowed = blockReasons.length === 0
  return {
    confirmable: policyAllowed,
    policyAllowed,
    contradictory: r.eligible === true && blockReasons.length > 0,
    blockReasons,
    confirmLabel,
    actionLabel,
    isReplace,
  }
}

export function isOnlinePackageReviewExpired(entry: PreparedOnlinePackage, nowMs: number = Date.now()): boolean {
  if (!Number.isFinite(entry.preparedAt) || !Number.isFinite(entry.response.review.expiresInSec)) return true
  if (entry.response.review.expiresInSec <= 0) return true
  return nowMs - entry.preparedAt >= entry.response.review.expiresInSec * 1000
}

export function parseOnlinePackageConfirmResponse(
  raw: unknown,
  expectedSource: OnlineSource,
  expectedReview: OnlinePackageReview,
): OnlinePackageConfirmResponse {
  assertOnlineSource(expectedSource)
  const record = unwrapOnlinePackageEnvelope(raw, '确认回执', true)
  const stored = parseStoredOnlinePackage(record.record)
  const expectedStatus: OnlinePackageStatus = expectedReview.kind === 'skill' ? 'isolated-skill' : 'unconnected-mcp'
  if (
    stored.source !== expectedSource ||
    stored.kind !== expectedReview.kind ||
    stored.name !== expectedReview.name ||
    stored.version !== expectedReview.version ||
    stored.versionKind !== expectedReview.versionKind ||
    stored.artifactDigest !== expectedReview.artifactDigest ||
    stored.licenseId !== expectedReview.licenseId ||
    stored.status !== expectedStatus
  ) {
    throw new OnlinePackageError(
      'contract',
      '确认回执 record 的 source/kind/name/version/versionKind/artifactDigest/licenseId/status 与已审阅对象不一致，拒绝展示成功。',
    )
  }
  return { ok: true, localOnly: true, record: stored }
}

export function parseOnlinePackageRevokeResponse(raw: unknown): { ok: true; revoked: boolean } {
  const record = asRecord(raw, 'market_online_package_revoke')
  if (record.ok !== true || typeof record.revoked !== 'boolean') {
    throw new OnlinePackageError('contract', '撤销响应格式异常（要求 ok:true 与布尔 revoked），已拒绝。')
  }
  return { ok: true, revoked: record.revoked }
}

export function parseOnlinePackageListResponse(raw: unknown): OnlinePackageListResponse {
  const record = unwrapOnlinePackageEnvelope(raw, '本机安装/登记记录列表', true)
  if (!Array.isArray(record.items)) {
    throw new OnlinePackageError('contract', '本机记录列表 items 不是数组，已拒绝。')
  }
  return {
    ok: true,
    localOnly: true,
    items: record.items.map((item, index) => parseStoredOnlinePackage(item, index)),
  }
}

export function parseOnlinePackageReadResponse(raw: unknown, expectedItem: OnlineStoredPackage): OnlinePackageReadResponse {
  const record = unwrapOnlinePackageEnvelope(raw, '本机已存内容读取', true)
  const stored = parseStoredOnlinePackage(record.record)
  if (
    !isSameOnlineStoredPackageSnapshot(stored, expectedItem) ||
    stored.status !== expectedItem.status
  ) {
    throw new OnlinePackageError(
      'contract',
      '读取回执 record 的 id/source/version/kind/artifactDigest/currentState/status 与所选本机记录不一致，已拒绝展示。',
    )
  }
  return {
    ok: true,
    localOnly: true,
    record: stored,
    files: parsePackageFiles(record.files),
    declaration: parsePackageDeclaration(record.declaration),
  }
}

export function parseOnlinePackageRemoveResponse(raw: unknown, expectedId: string): OnlinePackageRemoveResponse {
  const record = unwrapOnlinePackageEnvelope(raw, '卸载/移除回执', true)
  const removedId = requireString(record.removedId, 'removedId')
  if (removedId !== expectedId) {
    throw new OnlinePackageError(
      'contract',
      `卸载/移除回执 removedId（${removedId}）与目标记录 id（${expectedId}）不一致，已拒绝。`,
    )
  }
  return { ok: true, localOnly: true, removedId }
}

export async function prepareOnlinePackageReview(
  invokeHost: ExtensionInvokeHost | undefined,
  target: OnlinePackageTarget,
): Promise<OnlinePackagePrepareResponse> {
  const payload = buildOnlinePackagePreparePayload(target)
  const raw = await callOnlinePackageHost(invokeHost, 'market_online_package_prepare', payload, '在线包审阅')
  return parseOnlinePackagePrepareResponse(raw, target)
}

export async function confirmOnlinePackageReview(
  invokeHost: ExtensionInvokeHost | undefined,
  prepared: OnlinePackagePrepareResponse,
): Promise<OnlinePackageConfirmResponse> {
  const payload = buildOnlinePackageConfirmPayload(prepared.source, prepared.review)
  const raw = await callOnlinePackageHost(invokeHost, 'market_online_package_confirm', payload, '确认安装/登记')
  return parseOnlinePackageConfirmResponse(raw, prepared.source, prepared.review)
}

export async function revokeOnlinePackageReview(
  invokeHost: ExtensionInvokeHost | undefined,
  source: OnlineSource,
  reviewToken: string,
): Promise<{ ok: true; revoked: boolean }> {
  const payload = buildOnlinePackageRevokePayload(source, reviewToken)
  const raw = await callOnlinePackageHost(invokeHost, 'market_online_package_revoke', payload, '撤销审阅凭证')
  return parseOnlinePackageRevokeResponse(raw)
}

export async function listOnlinePackages(
  invokeHost: ExtensionInvokeHost | undefined,
): Promise<OnlinePackageListResponse> {
  const raw = await callOnlinePackageHost(invokeHost, 'market_online_package_list', {}, '本机安装/登记记录列表')
  return parseOnlinePackageListResponse(raw)
}

export async function readOnlinePackage(
  invokeHost: ExtensionInvokeHost | undefined,
  item: OnlineStoredPackage,
): Promise<OnlinePackageReadResponse> {
  const payload = buildOnlinePackageReadPayload(item.id, item.currentState)
  const raw = await callOnlinePackageHost(invokeHost, 'market_online_package_read', payload, '本机已存内容读取')
  return parseOnlinePackageReadResponse(raw, item)
}

export async function removeOnlinePackage(
  invokeHost: ExtensionInvokeHost | undefined,
  item: Pick<OnlineStoredPackage, 'id' | 'currentState'>,
): Promise<OnlinePackageRemoveResponse> {
  const payload = buildOnlinePackageRemovePayload(item.id, item.currentState)
  const raw = await callOnlinePackageHost(invokeHost, 'market_online_package_remove', payload, '卸载/移除本机记录')
  return parseOnlinePackageRemoveResponse(raw, item.id)
}

export function onlinePackageErrorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error)
}

export function onlinePackageSourceLabel(source: OnlineSource): string {
  return ONLINE_SOURCES.find(entry => entry.id === source)?.label ?? source
}

export function onlinePackageLicenseStatusLabel(status: OnlinePackageLicenseStatus): string {
  switch (status) {
    case 'allowlisted':
      return '白名单允许（allowlisted）'
    case 'unknown':
      return '许可未知（unknown）'
    case 'incompatible':
      return '许可不兼容（incompatible）'
    case 'not-applicable':
      return '许可不适用（not-applicable）'
  }
}

export function onlineStoredPackageStatusLabel(status: OnlinePackageStatus): string {
  return status === 'isolated-skill' ? '隔离文本包（未接入运行）' : '登记声明（未连接）'
}
