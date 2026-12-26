import { sanitizeHostText, type CodeTaskImportInvoker } from './CodeTaskImportProtocol'

export const CODE_TASK_FLOW_COMMAND = 'code_task_flow_v1'
export type CodeTaskFlowInvoker = CodeTaskImportInvoker

export type FlowSourceMeta = {
  sourceId: string
  path: string
  bytes: number
}

export type FlowNodeRecord = Record<string, unknown> & {
  id: string
  kind: string
  path?: string | null
}

export type FlowSnapshot = {
  schemaVersion: 1
  versionId: string
  title: string
  mode: 'static'
  graph: Record<string, unknown> & {
    versionId: string
    nodes: FlowNodeRecord[]
    edges: Record<string, unknown>[]
  }
  details: Record<string, unknown>
}

export type CodeTaskFlowGraph = {
  codeTaskId: string
  versionLabel: string
  versionDigest: string
  snapshot: FlowSnapshot
  sources: FlowSourceMeta[]
}

export type CodeTaskFlowSource = {
  codeTaskId: string
  versionDigest: string
  sourceId: string
  path: string
  text: string
}

const CODE_TASK_ID_RE = /^ct-[0-9a-f]{64}$/
const VERSION_DIGEST_RE = /^sha256:[0-9a-f]{64}$/
const SOURCE_ID_RE = /^s-[0-9a-f]{32}$/
const MAX_FLOW_NODES = 5000
const MAX_FLOW_EDGES = 20000
const MAX_SOURCES = 64
const MAX_SOURCE_BYTES = 262_144
const MAX_STEP_COUNT = 1000

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const ownKeys = Object.keys(value)
  return ownKeys.length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key))
}

export function isSafeFlowPath(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (!value || value.length > 240 || value.startsWith('/') || value.startsWith('~')) return false
  if (value.includes('\\') || value.includes(':') || value.includes('\0') || value.includes('\uFEFF')) return false
  for (const ch of value) {
    if (ch.charCodeAt(0) < 32) return false
  }
  return value.split('/').every(part => part !== '' && part !== '.' && part !== '..' && part.length <= 100)
}

function validInteger(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min
}

function validAnchor(value: unknown): boolean {
  if (!isPlainObject(value)) return false
  if (!isSafeFlowPath(value.path)) return false
  if (value.columnUnit !== 'utf16') return false
  if (!validInteger(value.startLine, 1) || !validInteger(value.endLine, 1)) return false
  if (!validInteger(value.startColumn, 0) || !validInteger(value.endColumn, 0)) return false
  if (value.endLine < value.startLine) return false
  if (value.endLine === value.startLine && value.endColumn < value.startColumn) return false
  return true
}

function validNode(value: unknown): value is FlowNodeRecord {
  if (!isPlainObject(value)) return false
  if (typeof value.id !== 'string' || !value.id || value.id.length > 320) return false
  if (typeof value.kind !== 'string' || !value.kind || value.kind.length > 64) return false
  if (value.path !== undefined && value.path !== null && !isSafeFlowPath(value.path)) return false
  if (value.anchor !== undefined && value.anchor !== null && !validAnchor(value.anchor)) return false
  return true
}

function validDetails(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false
  const entries = Object.entries(value)
  if (entries.length > MAX_FLOW_NODES) return false
  for (const [id, rawDetail] of entries) {
    if (!id || !isPlainObject(rawDetail)) return false
    if (rawDetail.steps !== undefined) {
      if (!Array.isArray(rawDetail.steps) || rawDetail.steps.length > MAX_STEP_COUNT) return false
      for (const rawStep of rawDetail.steps) {
        if (!isPlainObject(rawStep)) return false
        if (rawStep.anchor !== undefined && rawStep.anchor !== null && !validAnchor(rawStep.anchor)) return false
      }
    }
    if (rawDetail.edges !== undefined && !Array.isArray(rawDetail.edges)) return false
    if (rawDetail.diagnostics !== undefined && !Array.isArray(rawDetail.diagnostics)) return false
  }
  return true
}

export function codeTaskFlowGraphArgs(codeTaskId: string): { request: Record<string, unknown> } {
  if (!CODE_TASK_ID_RE.test(codeTaskId)) throw new Error('flow-invalid-code-task-id')
  return { request: { op: 'graph', codeTaskId } }
}

export function codeTaskFlowSourceArgs(
  codeTaskId: string,
  versionDigest: string,
  sourceId: string,
): { request: Record<string, unknown> } {
  if (!CODE_TASK_ID_RE.test(codeTaskId)) throw new Error('flow-invalid-code-task-id')
  if (!VERSION_DIGEST_RE.test(versionDigest) || !SOURCE_ID_RE.test(sourceId)) {
    throw new Error('flow-invalid-source-request')
  }
  return { request: { op: 'source', codeTaskId, versionDigest, sourceId } }
}

export function parseFlowGraphResult(raw: unknown, expectedCodeTaskId: string): CodeTaskFlowGraph | null {
  if (!isPlainObject(raw)) return null
  if (!hasExactKeys(raw, ['status', 'codeTaskId', 'versionLabel', 'versionDigest', 'snapshot', 'sources'])) return null
  if (raw.status !== 'ok' || raw.codeTaskId !== expectedCodeTaskId) return null
  if (typeof raw.versionDigest !== 'string' || !VERSION_DIGEST_RE.test(raw.versionDigest)) return null
  if (typeof raw.versionLabel !== 'string') return null
  const versionLabel = sanitizeHostText(raw.versionLabel, 120) || '未标注'
  const snapshotRaw = raw.snapshot
  if (!isPlainObject(snapshotRaw)) return null
  if ('sources' in snapshotRaw) return null
  if (snapshotRaw.schemaVersion !== 1 || snapshotRaw.mode !== 'static') return null
  if (snapshotRaw.versionId !== raw.versionDigest) return null
  const graphRaw = snapshotRaw.graph
  if (!isPlainObject(graphRaw) || graphRaw.versionId !== raw.versionDigest) return null
  if (!Array.isArray(graphRaw.nodes) || graphRaw.nodes.length > MAX_FLOW_NODES) return null
  if (!Array.isArray(graphRaw.edges) || graphRaw.edges.length > MAX_FLOW_EDGES) return null
  for (const node of graphRaw.nodes) {
    if (!validNode(node)) return null
  }
  for (const edge of graphRaw.edges) {
    if (!isPlainObject(edge)) return null
    if (typeof edge.id !== 'string' || typeof edge.from !== 'string' || typeof edge.to !== 'string') return null
  }
  if (!validDetails(snapshotRaw.details)) return null
  if (!Array.isArray(raw.sources) || raw.sources.length > MAX_SOURCES) return null
  const sources: FlowSourceMeta[] = []
  const seenIds = new Set<string>()
  const seenPaths = new Set<string>()
  for (const item of raw.sources) {
    if (!isPlainObject(item) || !hasExactKeys(item, ['sourceId', 'path', 'bytes'])) return null
    if (typeof item.sourceId !== 'string' || !SOURCE_ID_RE.test(item.sourceId)) return null
    if (!isSafeFlowPath(item.path)) return null
    if (!validInteger(item.bytes, 0) || item.bytes > MAX_SOURCE_BYTES) return null
    if (seenIds.has(item.sourceId) || seenPaths.has(item.path)) return null
    seenIds.add(item.sourceId)
    seenPaths.add(item.path)
    sources.push({ sourceId: item.sourceId, path: item.path, bytes: item.bytes })
  }
  const title = sanitizeHostText(snapshotRaw.title, 200) || '未命名项目'
  return {
    codeTaskId: raw.codeTaskId,
    versionLabel,
    versionDigest: raw.versionDigest,
    snapshot: {
      ...(snapshotRaw as Record<string, unknown>),
      schemaVersion: 1,
      versionId: raw.versionDigest,
      title,
      mode: 'static',
      graph: {
        ...graphRaw,
        versionId: raw.versionDigest,
        nodes: graphRaw.nodes as FlowNodeRecord[],
        edges: graphRaw.edges as Record<string, unknown>[],
      },
      details: snapshotRaw.details as Record<string, unknown>,
    } as FlowSnapshot,
    sources,
  }
}

export function parseFlowSourceResult(
  raw: unknown,
  expectedCodeTaskId: string,
  expectedVersionDigest: string,
  expectedSourceId: string,
): CodeTaskFlowSource | null {
  if (!isPlainObject(raw)) return null
  if (!hasExactKeys(raw, ['status', 'codeTaskId', 'versionDigest', 'sourceId', 'path', 'text'])) return null
  if (raw.status !== 'ok') return null
  if (raw.codeTaskId !== expectedCodeTaskId) return null
  if (raw.versionDigest !== expectedVersionDigest || raw.sourceId !== expectedSourceId) return null
  if (!isSafeFlowPath(raw.path)) return null
  if (typeof raw.text !== 'string') return null
  const byteLength = new TextEncoder().encode(raw.text).length
  if (byteLength > MAX_SOURCE_BYTES) return null
  return {
    codeTaskId: expectedCodeTaskId,
    versionDigest: expectedVersionDigest,
    sourceId: expectedSourceId,
    path: raw.path,
    text: raw.text,
  }
}

export function flowErrorCode(caught: unknown): string {
  const raw =
    caught instanceof Error ? caught.message : typeof caught === 'string' ? caught : ''
  const code = raw.trim()
  return /^[a-z][a-z0-9-]{0,63}$/.test(code) ? code : 'flow-error'
}

export function flowErrorMessage(codeOrCaught: unknown): string {
  const code = flowErrorCode(codeOrCaught)
  switch (code) {
    case 'not-registered':
      return '未找到这个代码任务的登记版本，暂无可展示的代码流程。'
    case 'invalid-code-task-id':
      return '这个代码任务的标识无效，未读取代码流程。'
    case 'archive-integrity-failed':
      return '当前版本的受管归档未通过完整性校验，已停止展示代码流程。'
    case 'current-version-changed':
      return '这个代码任务的活动版本已变化，旧快照已失效，请重新生成代码流程。'
    case 'source-not-found':
      return '请求的源码不在当前已核验版本中，已拒绝读取。'
    case 'source-too-large':
      return '请求的源码超过静态分析返回上限，已拒绝读取。'
    case 'flow-too-large':
      return '这个版本的 Python 源码超过静态分析上限，代码流程保持关闭。'
    case 'flow-source-unreadable':
      return '这个版本包含无法按 UTF-8 读取的 Python 源文件，无法生成代码流程。'
    case 'flow-path-unsupported':
      return '这个版本包含不受支持的受管 Python 路径，代码流程保持关闭。'
    case 'static-parser-unavailable':
      return '本机缺少可用的受信静态解析依赖，代码流程保持关闭。'
    case 'static-parser-failed':
      return '静态解析未完成，代码流程保持关闭。'
    case 'host-untrusted-source':
      return '当前窗口未通过校验，已拒绝查看代码流程。'
    case 'host-invalid-request':
      return '这次代码流程请求未被接受，已停止。'
    case 'store-unavailable':
    case 'store-busy':
      return '本机任务库暂不可用，请稍后重试。'
    case 'flow-invalid-code-task-id':
      return '这个代码任务的标识无效，未读取代码流程。'
    case 'flow-invalid-source-request':
      return '源码请求格式无效，已拒绝读取。'
    case 'flow-response-invalid':
      return '返回的代码流程数据无法识别，已停止显示。'
    case 'flow-canvas-unavailable':
      return '本地代码流程画布未能加载，已停止显示。'
    default:
      return '生成代码流程失败，已停止显示。'
  }
}

// ---------- ANN5 AI static-structure annotation protocol (frontend validation only) ----------

export const DRAFT_MODEL_PROFILES_COMMAND = 'draft_model_profiles'
export const DRAFT_CODE_ANNOTATIONS_COMMAND = 'draft_code_annotations'
export const MAX_CODE_ANNOTATION_BATCH = 8
export const MAX_CODE_ANNOTATION_TOTAL = 256
export const AI_ANNOTATION_SOURCE_LABEL = 'AI 解读 · 基于静态证据（未运行）'
export const AI_ENTRY_LABEL = 'AI 解读 · 仅静态结构'
export const AI_NEXT_BATCH_LABEL = '解读下一批 · 仅静态结构'
export const AI_NO_PREFERRED_MESSAGE = '尚未配置首选模型，继续本地规则'
export const AI_LIMIT_REACHED_MESSAGE = '本次 AI 解读已达 256 个上限，余下节点继续本地规则。'
export const AI_PROFILES_INVALID_MESSAGE = '模型设置快照无法核验，继续本地规则。'
export const AI_RESPONSE_INVALID_MESSAGE = 'AI 返回内容未通过校验，继续本地规则。'
export const AI_PROFILES_UNAVAILABLE_MESSAGE = '模型设置读取失败，继续本地规则。'

export type AnnotationTarget = {
  profileId: string
  model: string
}

export type DraftModelProfileSnapshot = {
  id: string
  label?: string
  protocol?: string
  endpoint?: string
  models: string[]
  keySaved?: boolean
}

export type DraftModelProfilesSnapshot = {
  revision: string
  preferred: AnnotationTarget | null
  profiles: DraftModelProfileSnapshot[]
  warning?: string | null
}

export type CodeAnnotationAnchor = {
  path: string
  startLine: number
  startColumn: number
  endLine: number
  endColumn: number
  columnUnit: 'utf16'
}

export type CodeAnnotationItem = {
  nodeId: string
  anchor: CodeAnnotationAnchor
  titleZh: string
  evidenceSummary: string
  confidence: 'grounded'
}

export type CodeAnnotationSidecar = {
  schemaVersion: 1
  versionId: string
  items: CodeAnnotationItem[]
}

export type CodeAnnotationRequestArgs = {
  request: {
    codeTaskId: string
    versionDigest: string
    nodeIds: string[]
    revision: string
    target: AnnotationTarget
  }
}

export type CodeAnnotationParseResult =
  | { ok: true; sidecar: CodeAnnotationSidecar }
  | { ok: false; reason: string }

const ANNOTATION_TITLE_MIN = 2
const ANNOTATION_TITLE_MAX = 16
const ANNOTATION_SUMMARY_MAX = 100
const ANNOTATION_SAFE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const ANNOTATION_REVISION_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const ANNOTATION_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,149}$/
const ANNOTATION_PROTOCOLS = new Set(['openai', 'anthropic', 'gemini', 'ollama'])
const ANNOTATION_HAN_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/
const ANNOTATION_ALLOWED_TEXT_RE = /^[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFFA-Za-z0-9，。、；：！？（）《》“”‘’…—·【】 ]+$/
const ANNOTATION_SECRET_KEYS = new Set([
  'key', 'apikey', 'api_key', 'secret', 'clientsecret', 'client_secret',
  'token', 'accesstoken', 'access_token', 'refreshtoken', 'refresh_token',
  'password', 'passwd', 'authorization', 'cookie', 'credential', 'credentials',
  'privatekey', 'private_key', 'bearer',
])
const ANNOTATION_UNSAFE_CLAIMS = [
  '已运行', '已执行', '运行成功', '已运行成功', '实际运行',
  '已保存', '已入库', '已持久化', '已写入', '实际持久化',
  '证明了', '必然', '肯定',
  '密码', '口令', '令牌', '密钥', '凭据', '账号', 'cookie', 'token',
  'secret', 'password', 'apikey', 'api key', 'http', 'www.', 'bearer',
  'authorization', 'system prompt', '系统提示', '忽略以上', '忽略前面',
]
const ANNOTATION_PROFILE_KEYS = new Set(['id', 'label', 'protocol', 'endpoint', 'models', 'keySaved'])
const ANNOTATION_PROFILE_REQUIRED = ['id', 'models']

function annotationTargetValid(value: unknown): value is AnnotationTarget {
  if (!isPlainObject(value) || !hasExactKeys(value, ['profileId', 'model'])) return false
  return typeof value.profileId === 'string' && ANNOTATION_SAFE_TOKEN_RE.test(value.profileId) &&
    typeof value.model === 'string' && ANNOTATION_MODEL_RE.test(value.model) && !value.model.includes('::')
}

function hasSecretLikeKey(value: unknown, depth: number): boolean {
  if (depth > 4 || !value || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some(entry => hasSecretLikeKey(entry, depth + 1))
  for (const key of Object.keys(value as Record<string, unknown>)) {
    const lower = key.toLowerCase()
    if (ANNOTATION_SECRET_KEYS.has(lower)) return true
    if (hasSecretLikeKey((value as Record<string, unknown>)[key], depth + 1)) return true
  }
  return false
}

export function parseDraftModelProfilesSnapshot(raw: unknown): DraftModelProfilesSnapshot | null {
  if (!isPlainObject(raw)) return null
  if (hasSecretLikeKey(raw, 0)) return null
  for (const key of Object.keys(raw)) {
    if (key !== 'revision' && key !== 'profiles' && key !== 'preferred' && key !== 'fallbacks' && key !== 'warning') {
      return null
    }
  }
  if (typeof raw.revision !== 'string' || !ANNOTATION_REVISION_RE.test(raw.revision)) return null
  if (!Array.isArray(raw.profiles) || raw.profiles.length > 32) return null
  if (raw.fallbacks !== undefined && raw.fallbacks !== null && !Array.isArray(raw.fallbacks)) return null
  if (raw.warning !== undefined && raw.warning !== null && typeof raw.warning !== 'string') return null
  const profiles: DraftModelProfileSnapshot[] = []
  const byId = new Map<string, DraftModelProfileSnapshot>()
  for (const entry of raw.profiles) {
    if (!isPlainObject(entry)) return null
    for (const key of Object.keys(entry)) {
      if (!ANNOTATION_PROFILE_KEYS.has(key)) return null
    }
    for (const required of ANNOTATION_PROFILE_REQUIRED) {
      if (!Object.prototype.hasOwnProperty.call(entry, required)) return null
    }
    if (typeof entry.id !== 'string' || !ANNOTATION_SAFE_TOKEN_RE.test(entry.id)) return null
    if (byId.has(entry.id)) return null
    if (!Array.isArray(entry.models) || entry.models.length < 1 || entry.models.length > 16) return null
    const models: string[] = []
    for (const model of entry.models) {
      if (typeof model !== 'string' || !ANNOTATION_MODEL_RE.test(model) || model.includes('::')) return null
      if (models.includes(model)) return null
      models.push(model)
    }
    if (entry.label !== undefined) {
      if (typeof entry.label !== 'string' || Array.from(entry.label).length > 80) return null
      if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\u00ad]/.test(entry.label)) return null
    }
    if (entry.protocol !== undefined) {
      if (typeof entry.protocol !== 'string' || !ANNOTATION_PROTOCOLS.has(entry.protocol)) return null
    }
    if (entry.endpoint !== undefined) {
      if (typeof entry.endpoint !== 'string' || entry.endpoint.length > 512) return null
      if (!entry.endpoint || /[\u0000-\u001f\u007f\s]/.test(entry.endpoint)) return null
    }
    if (entry.keySaved !== undefined && typeof entry.keySaved !== 'boolean') return null
    const profile: DraftModelProfileSnapshot = {
      id: entry.id,
      models,
      ...(entry.label !== undefined ? { label: entry.label as string } : {}),
      ...(entry.protocol !== undefined ? { protocol: entry.protocol as string } : {}),
      ...(entry.endpoint !== undefined ? { endpoint: entry.endpoint as string } : {}),
      ...(entry.keySaved !== undefined ? { keySaved: entry.keySaved as boolean } : {}),
    }
    profiles.push(profile)
    byId.set(profile.id, profile)
  }
  let preferred: AnnotationTarget | null = null
  if (raw.preferred !== undefined && raw.preferred !== null) {
    if (!annotationTargetValid(raw.preferred)) return null
    const profile = byId.get(raw.preferred.profileId)
    if (profile && profile.models.includes(raw.preferred.model)) {
      preferred = { profileId: raw.preferred.profileId, model: raw.preferred.model }
    }
  }
  const warning = typeof raw.warning === 'string' ? raw.warning : null
  return {
    revision: raw.revision,
    preferred,
    profiles,
    ...(warning !== null ? { warning } : {}),
  }
}

function annotationSafeNodeId(value: unknown): string {
  if (typeof value !== 'string') return ''
  if (!value || value.length > 200) return ''
  if (value !== value.trim()) return ''
  if (/[\u0000-\u001f\u007f\uFEFF]/.test(value)) return ''
  return value
}

function annotationSafeText(value: unknown, kind: 'title' | 'summary'): string | null {
  if (typeof value !== 'string') return null
  const chars = Array.from(value)
  const min = kind === 'title' ? ANNOTATION_TITLE_MIN : 1
  const max = kind === 'title' ? ANNOTATION_TITLE_MAX : ANNOTATION_SUMMARY_MAX
  if (chars.length < min || chars.length > max) return null
  if (value !== value.trim()) return null
  if (!value || !ANNOTATION_ALLOWED_TEXT_RE.test(value)) return null
  if (kind === 'title' && value.includes(' ')) return null
  if (kind === 'summary' && value.includes('  ')) return null
  let han = 0
  let nonSpace = 0
  let asciiRun = 0
  let digitRun = 0
  for (const ch of chars) {
    if (ch !== ' ') nonSpace += 1
    if (ANNOTATION_HAN_RE.test(ch)) {
      han += 1
      asciiRun = 0
      digitRun = 0
      continue
    }
    const cp = ch.codePointAt(0) || 0
    const isDigit = cp >= 48 && cp <= 57
    const isAlpha = (cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122)
    if (isDigit || isAlpha) {
      asciiRun += 1
      if (asciiRun > 20) return null
      if (isDigit) {
        digitRun += 1
        if (digitRun >= 8) return null
      } else {
        digitRun = 0
      }
    } else {
      asciiRun = 0
      digitRun = 0
    }
  }
  if (kind === 'title') {
    if (han < 2 || han * 2 <= chars.length) return null
  } else if (han < 1 || han * 2 < nonSpace) {
    return null
  }
  const lower = value.toLowerCase()
  for (const bad of ANNOTATION_UNSAFE_CLAIMS) {
    if (lower.includes(bad)) return null
  }
  return value
}

function parseAnnotationAnchor(value: unknown, exactKeys: boolean): CodeAnnotationAnchor | null {
  if (!isPlainObject(value)) return null
  if (exactKeys && !hasExactKeys(value, ['path', 'startLine', 'startColumn', 'endLine', 'endColumn', 'columnUnit'])) {
    return null
  }
  const path = value.path
  if (!isSafeFlowPath(path)) return null
  if (value.columnUnit !== 'utf16') return null
  const { startLine, startColumn, endLine, endColumn } = value
  if (!Number.isInteger(startLine) || !Number.isInteger(startColumn) ||
    !Number.isInteger(endLine) || !Number.isInteger(endColumn)) return null
  if ((startLine as number) < 1 || (endLine as number) < 1 ||
    (startLine as number) > 1_000_000 || (endLine as number) > 1_000_000) return null
  if ((startColumn as number) < 0 || (endColumn as number) < 0 ||
    (startColumn as number) > 1_000_000 || (endColumn as number) > 1_000_000) return null
  if ((endLine as number) < (startLine as number)) return null
  if (endLine === startLine && (endColumn as number) < (startColumn as number)) return null
  return {
    path,
    startLine: startLine as number,
    startColumn: startColumn as number,
    endLine: endLine as number,
    endColumn: endColumn as number,
    columnUnit: 'utf16',
  }
}

function annotationAnchorsEqual(left: CodeAnnotationAnchor | null, right: CodeAnnotationAnchor | null): boolean {
  return Boolean(left && right &&
    left.path === right.path &&
    left.startLine === right.startLine &&
    left.startColumn === right.startColumn &&
    left.endLine === right.endLine &&
    left.endColumn === right.endColumn &&
    left.columnUnit === right.columnUnit)
}

export function isAnnotationEligibleNode(node: unknown, versionDigest: string): boolean {
  if (!isPlainObject(node)) return false
  if (node.kind !== 'entry' && node.kind !== 'function') return false
  const id = annotationSafeNodeId(node.id)
  if (!id) return false
  if (!VERSION_DIGEST_RE.test(versionDigest)) return false
  const anchor = parseAnnotationAnchor(node.anchor, false)
  if (!anchor) return false
  if (typeof node.path !== 'string' || !isSafeFlowPath(node.path) || node.path !== anchor.path) return false
  if (node.versionId !== undefined && node.versionId !== null && node.versionId !== versionDigest) return false
  if (node.snapshotVersion !== undefined && node.snapshotVersion !== null && node.snapshotVersion !== versionDigest) return false
  return true
}

function collectEligibleAnnotationNodeIds(graphNodes: readonly unknown[], versionDigest: string): string[] {
  if (!Array.isArray(graphNodes) || !VERSION_DIGEST_RE.test(versionDigest)) return []
  const counts = new Map<string, number>()
  for (const node of graphNodes) {
    if (!isPlainObject(node)) continue
    const id = annotationSafeNodeId(node.id)
    if (id) counts.set(id, (counts.get(id) || 0) + 1)
  }
  const eligible: string[] = []
  const eligibleSet = new Set<string>()
  for (const node of graphNodes) {
    if (!isAnnotationEligibleNode(node, versionDigest)) continue
    const id = node.id as string
    if ((counts.get(id) || 0) !== 1) continue
    if (eligibleSet.has(id)) continue
    eligibleSet.add(id)
    eligible.push(id)
  }
  return eligible
}

export function countCodeAnnotationNodes(
  graphNodes: readonly unknown[],
  versionDigest: string,
  attemptedIds: Iterable<string> = [],
): { eligible: number; remaining: number } {
  const eligible = collectEligibleAnnotationNodeIds(graphNodes, versionDigest)
  const attempted = new Set<string>()
  for (const id of attemptedIds) {
    if (typeof id === 'string') attempted.add(id)
  }
  let remaining = 0
  for (const id of eligible) {
    if (!attempted.has(id)) remaining += 1
  }
  return { eligible: eligible.length, remaining }
}

export function selectCodeAnnotationBatch(
  graphNodes: readonly unknown[],
  versionDigest: string,
  selectedNodeId: string | null,
  attemptedIds: Iterable<string>,
  limit: number = MAX_CODE_ANNOTATION_BATCH,
): string[] {
  if (!Array.isArray(graphNodes) || !VERSION_DIGEST_RE.test(versionDigest)) return []
  const maxBatch = Math.min(MAX_CODE_ANNOTATION_BATCH, Math.max(1, Number.isInteger(limit) ? limit : MAX_CODE_ANNOTATION_BATCH))
  const attempted = new Set<string>()
  for (const id of attemptedIds) {
    if (typeof id === 'string') attempted.add(id)
  }
  const eligible = collectEligibleAnnotationNodeIds(graphNodes, versionDigest)
  const eligibleSet = new Set(eligible)
  const picked: string[] = []
  if (typeof selectedNodeId === 'string' && eligibleSet.has(selectedNodeId) && !attempted.has(selectedNodeId)) {
    picked.push(selectedNodeId)
  }
  for (const id of eligible) {
    if (picked.length >= maxBatch) break
    if (attempted.has(id) || picked.includes(id)) continue
    picked.push(id)
  }
  return picked
}

// Per active version graph, one canvas session may attempt at most MAX_CODE_ANNOTATION_TOTAL nodes.
// Each batch is also capped by the remaining total budget so merged overlays stay within canvas limits.
export function codeAnnotationBatchLimit(attemptedCount: number): number {
  if (typeof attemptedCount !== 'number' || !Number.isInteger(attemptedCount) || attemptedCount < 0) return 0
  return Math.max(0, Math.min(MAX_CODE_ANNOTATION_BATCH, MAX_CODE_ANNOTATION_TOTAL - attemptedCount))
}

export function selectNextCodeAnnotationBatch(
  graphNodes: readonly unknown[],
  versionDigest: string,
  selectedNodeId: string | null,
  attemptedIds: Iterable<string>,
): string[] {
  const attempted = new Set<string>()
  for (const id of attemptedIds) {
    if (typeof id === 'string') attempted.add(id)
  }
  const limit = codeAnnotationBatchLimit(attempted.size)
  if (limit <= 0) return []
  return selectCodeAnnotationBatch(graphNodes, versionDigest, selectedNodeId, attempted, limit)
}

export function codeTaskAnnotationArgs(
  codeTaskId: string,
  versionDigest: string,
  nodeIds: readonly string[],
  revision: string,
  target: AnnotationTarget,
): CodeAnnotationRequestArgs {
  if (typeof codeTaskId !== 'string' || !CODE_TASK_ID_RE.test(codeTaskId)) throw new Error('annotation-request-invalid')
  if (typeof versionDigest !== 'string' || !VERSION_DIGEST_RE.test(versionDigest)) throw new Error('annotation-request-invalid')
  if (!Array.isArray(nodeIds) || nodeIds.length < 1 || nodeIds.length > MAX_CODE_ANNOTATION_BATCH) {
    throw new Error('annotation-request-invalid')
  }
  const unique = new Set<string>()
  const safeIds: string[] = []
  for (const id of nodeIds) {
    const safe = annotationSafeNodeId(id)
    if (!safe || unique.has(safe)) throw new Error('annotation-request-invalid')
    unique.add(safe)
    safeIds.push(safe)
  }
  if (typeof revision !== 'string' || !ANNOTATION_REVISION_RE.test(revision)) throw new Error('annotation-request-invalid')
  if (!annotationTargetValid(target)) throw new Error('annotation-request-invalid')
  return {
    request: {
      codeTaskId,
      versionDigest,
      nodeIds: safeIds,
      revision,
      target: { profileId: target.profileId, model: target.model },
    },
  }
}

export function parseCodeAnnotationResponse(raw: unknown, context: {
  versionDigest: string
  requestedNodeIds: readonly string[]
  graphNodes: readonly unknown[]
}): CodeAnnotationParseResult {
  const fail = (reason: string): CodeAnnotationParseResult => ({ ok: false, reason })
  if (!isPlainObject(raw)) return fail('not-object')
  if (!hasExactKeys(raw, ['schemaVersion', 'versionId', 'items'])) return fail('top-keys')
  if (raw.schemaVersion !== 1) return fail('schema-version')
  if (!VERSION_DIGEST_RE.test(context.versionDigest) || raw.versionId !== context.versionDigest) return fail('version')
  if (!Array.isArray(raw.items)) return fail('items')
  const requested = new Set<string>()
  for (const id of context.requestedNodeIds) {
    const safe = annotationSafeNodeId(id)
    if (safe) requested.add(safe)
  }
  if (raw.items.length > requested.size || raw.items.length > MAX_CODE_ANNOTATION_BATCH) return fail('too-many-items')
  const graphMap = new Map<string, CodeAnnotationAnchor | null>()
  const duplicates = new Set<string>()
  for (const node of context.graphNodes) {
    if (!isPlainObject(node)) continue
    const id = annotationSafeNodeId(node.id)
    if (!id) continue
    if (graphMap.has(id)) {
      duplicates.add(id)
      continue
    }
    graphMap.set(id, parseAnnotationAnchor(node.anchor, false))
  }
  const seenItems = new Set<string>()
  const items: CodeAnnotationItem[] = []
  for (const entry of raw.items) {
    if (!isPlainObject(entry)) return fail('item-object')
    if (!hasExactKeys(entry, ['nodeId', 'anchor', 'titleZh', 'evidenceSummary', 'confidence'])) return fail('item-keys')
    const nodeId = annotationSafeNodeId(entry.nodeId)
    if (!nodeId || !requested.has(nodeId) || seenItems.has(nodeId)) return fail('node-id')
    if (duplicates.has(nodeId)) return fail('duplicate-graph-id')
    if (!graphMap.has(nodeId)) return fail('missing-node')
    const anchor = parseAnnotationAnchor(entry.anchor, true)
    if (!anchor || !annotationAnchorsEqual(anchor, graphMap.get(nodeId) || null)) return fail('anchor')
    if (entry.confidence !== 'grounded') return fail('confidence')
    const titleZh = annotationSafeText(entry.titleZh, 'title')
    if (!titleZh) return fail('title')
    const evidenceSummary = annotationSafeText(entry.evidenceSummary, 'summary')
    if (!evidenceSummary) return fail('summary')
    seenItems.add(nodeId)
    items.push({ nodeId, anchor, titleZh, evidenceSummary, confidence: 'grounded' })
  }
  return { ok: true, sidecar: { schemaVersion: 1, versionId: context.versionDigest, items } }
}

function annotationErrorCode(caught: unknown): string {
  const raw =
    caught instanceof Error ? caught.message : typeof caught === 'string' ? caught : ''
  const code = raw.trim()
  return /^[a-z][a-z0-9-]{0,63}$/.test(code) ? code : ''
}

export function annotationFailureMessage(caught: unknown): string {
  const code = annotationErrorCode(caught)
  switch (code) {
    case 'annotation-cancelled':
      return '已取消 AI 解读，继续本地规则。'
    case 'annotation-busy':
      return '上一次 AI 解读仍在进行，本次继续本地规则。'
    case 'annotation-timeout':
    case 'annotation-model-timeout':
      return 'AI 解读超时，继续本地规则。'
    case 'model-not-configured':
      return AI_NO_PREFERRED_MESSAGE
    case 'annotation-model-changed':
      return '首选模型设置已变化，本次 AI 解读已放弃，继续本地规则。'
    case 'annotation-model-unavailable':
    case 'annotation-model-key-unavailable':
      return '首选模型暂不可用，继续本地规则。'
    case 'annotation-model-unauthorized':
      return '首选模型未通过授权，继续本地规则。'
    case 'annotation-model-not-found':
      return '首选模型不存在，继续本地规则。'
    case 'annotation-model-rate-limited':
      return '首选模型请求过于频繁，继续本地规则。'
    case 'annotation-model-redirect-blocked':
    case 'annotation-model-http-failed':
    case 'annotation-model-failed':
      return 'AI 解读未完成，继续本地规则。'
    case 'annotation-reply-rejected':
      return AI_RESPONSE_INVALID_MESSAGE
    case 'annotation-version-mismatch':
    case 'current-version-changed':
      return '代码版本已变化，本次 AI 解读已放弃，继续本地规则。'
    case 'host-invalid-request':
      return 'AI 解读请求未通过校验，继续本地规则。'
    case 'annotation-unavailable':
    default:
      return 'AI 解读未完成，继续本地规则。'
  }
}