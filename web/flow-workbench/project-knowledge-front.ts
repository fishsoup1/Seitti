import { diffLines } from 'diff'

export type KnowledgeInvokeHost = (
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<unknown>

export const KNOWLEDGE_CATEGORIES = ['项目约束', '站点规则', '采集经验', '术语知识'] as const
export type KnowledgeCategory = '' | (typeof KNOWLEDGE_CATEGORIES)[number]

export const KNOWLEDGE_KIND_LABEL: Record<string, string> = {
  create: '新建',
  edit: '修订',
  retract: '撤回审计',
}

export type KnowledgeScope = {
  id: string
  projectId: string
  displayName: string
  enabled: boolean
  createdAt: number
  updatedAt: number
  entryCount?: number
}

export type KnowledgeEntrySummary = {
  id: string
  entryId: string
  projectId: string
  title: string
  category: string
  revision: number
  source: string
  status: 'active' | 'retracted'
  createdAt: number
  updatedAt: number
  revisionCreatedAt?: number
  excerpt?: string
  kind?: string
}

export type KnowledgeEntryDetail = KnowledgeEntrySummary & {
  body: string
  currentRevision: number
  isCurrent: boolean
  historyCount?: number
}

export type KnowledgeRevision = {
  projectId: string
  entryId: string
  revision: number
  title: string
  body: string
  category: string
  source: string
  kind: 'create' | 'edit' | 'retract'
  createdAt: number
  isCurrent: boolean
}

export type KnowledgeHistoryResponse = {
  ok: boolean
  projectId: string
  entryId: string
  currentRevision?: number
  status?: string
  total?: number
  createdAt?: number
  updatedAt?: number
  revisions?: KnowledgeRevision[]
  history?: KnowledgeRevision[]
}

export type OrdinaryTaskCandidate = {
  id: string
  name: string
}

export type KnowledgeTaskLink = {
  taskId: string
  projectId: string
  linkedAt: number
  updatedAt: number
  taskName?: string | null
  taskAvailable?: boolean
  taskRecycled?: boolean
  taskMissing?: boolean
}

export type KnowledgeTaskKnowledge = {
  taskId: string
  taskName: string
  projectId: string
  total: number
  items: KnowledgeEntrySummary[]
}

export type KnowledgeListResponse<T extends string, K> = {
  ok: boolean
  projectId?: string | null
  total?: number
} & Record<T, K[]>

export async function invokeKnowledge<T>(
  invokeHost: KnowledgeInvokeHost | undefined,
  action: string,
  payload: Record<string, unknown> = {},
): Promise<T> {
  if (!invokeHost) {
    throw new Error('项目知识库需连接本机桌面宿主后使用。')
  }
  const res = await invokeHost('flow_v2_extensions', { action, payload })
  if (!res || typeof res !== 'object') {
    throw new Error('项目知识库返回数据格式异常')
  }
  return res as T
}

export function knowledgeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function formatKnowledgeTime(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '-'
  try {
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) return '-'
    return date.toLocaleString('zh-CN', { hour12: false })
  } catch {
    return String(value)
  }
}

export function categoryLabel(category: string): string {
  return category || '未分类'
}

export function statusLabel(status: string): string {
  return status === 'retracted' ? '已撤回（仅历史）' : '生效中'
}

export function kindLabel(kind: string): string {
  return KNOWLEDGE_KIND_LABEL[kind] ?? kind
}

export async function listKnowledgeScopes(
  invokeHost: KnowledgeInvokeHost | undefined,
): Promise<KnowledgeScope[]> {
  const res = await invokeKnowledge<{ ok: boolean; scopes?: KnowledgeScope[] }>(
    invokeHost,
    'knowledge_list_scopes',
    {},
  )
  if (!Array.isArray(res.scopes)) {
    throw new Error('项目知识范围列表格式异常')
  }
  return res.scopes
}

export async function ensureKnowledgeScope(
  invokeHost: KnowledgeInvokeHost | undefined,
  projectId: string,
  displayName: string,
): Promise<KnowledgeScope> {
  const res = await invokeKnowledge<{ ok: boolean; scope?: KnowledgeScope }>(
    invokeHost,
    'knowledge_ensure_scope',
    { projectId, displayName, confirmed: true },
  )
  if (!res.scope || res.scope.projectId !== projectId) {
    throw new Error('项目知识范围登记返回数据异常')
  }
  return res.scope
}

export async function listKnowledgeEntries(
  invokeHost: KnowledgeInvokeHost | undefined,
  projectId: string,
  filters: { query?: string; category?: string; status?: 'all' | 'active' | 'retracted'; limit?: number } = {},
): Promise<KnowledgeEntrySummary[]> {
  const payload: Record<string, unknown> = {
    projectId,
    status: filters.status ?? 'all',
    limit: filters.limit ?? 100,
  }
  if (filters.query?.trim()) payload.query = filters.query.trim()
  if (filters.category) payload.category = filters.category
  const res = await invokeKnowledge<{ ok: boolean; items?: KnowledgeEntrySummary[] }>(
    invokeHost,
    'knowledge_list_entries',
    payload,
  )
  return Array.isArray(res.items) ? res.items : []
}

export async function searchKnowledge(
  invokeHost: KnowledgeInvokeHost | undefined,
  projectId: string,
  query: string,
  limit = 20,
): Promise<KnowledgeEntrySummary[]> {
  const res = await invokeKnowledge<{ ok: boolean; items?: KnowledgeEntrySummary[] }>(
    invokeHost,
    'knowledge_search',
    { projectId, query, limit },
  )
  return Array.isArray(res.items) ? res.items : []
}

export const KNOWLEDGE_MAX_TOTAL = 200
export const KNOWLEDGE_LIST_PAGE_LIMIT = 100
export const KNOWLEDGE_SEARCH_FIRST_LIMIT = 20
export const KNOWLEDGE_SEARCH_PAGE_LIMIT = 50

const KNOWLEDGE_MAX_SUMMARY_PAGES = Math.ceil(
  KNOWLEDGE_MAX_TOTAL / KNOWLEDGE_SEARCH_FIRST_LIMIT,
)
const PAGE_VERSION_PATTERN = /^pkv1_[0-9a-f]{64}$/
const PAGINATION_META_KEYS = ['offset', 'hasMore', 'pageVersion'] as const

export type KnowledgePageMeta = {
  total: number
  offset: number
  hasMore: boolean
  pageVersion: string
}

export type KnowledgeSummaryPage =
  | { paginated: true; items: KnowledgeEntrySummary[]; meta: KnowledgePageMeta }
  | { paginated: false; items: KnowledgeEntrySummary[]; meta: null }

export type KnowledgeSummaryBatch =
  | { status: 'complete'; items: KnowledgeEntrySummary[]; total: number }
  | { status: 'legacy'; items: KnowledgeEntrySummary[]; total: null }
  | { status: 'cancelled' }

export function isKnowledgePageVersion(value: unknown): value is string {
  return typeof value === 'string' && PAGE_VERSION_PATTERN.test(value)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function validateKnowledgeSummaryItems(
  value: unknown,
  projectId: string,
): KnowledgeEntrySummary[] {
  if (!Array.isArray(value)) throw new Error('知识摘要回执 items 必须是数组')
  const batchIds = new Set<string>()
  const items: KnowledgeEntrySummary[] = []
  for (const rawItem of value) {
    if (!isPlainRecord(rawItem)) throw new Error('知识摘要条目格式异常')
    const entryId = rawItem.entryId
    if (typeof entryId !== 'string' || entryId.length === 0) {
      throw new Error('知识摘要条目缺少有效 entryId')
    }
    if (rawItem.id !== undefined && rawItem.id !== entryId) {
      throw new Error('知识摘要条目 id 与 entryId 不一致')
    }
    if (rawItem.projectId !== projectId) {
      throw new Error('知识摘要条目项目与当前项目不一致，拒绝跨项目混页')
    }
    if (batchIds.has(entryId)) throw new Error(`知识摘要回执存在重复条目 ID：${entryId}`)
    batchIds.add(entryId)
    items.push(rawItem as unknown as KnowledgeEntrySummary)
  }
  return items
}

export function parseKnowledgeSummaryPage(
  raw: unknown,
  expected: {
    projectId: string
    offset: number
    limit: number
    pageVersion?: string
    total?: number
    query?: string
  },
): KnowledgeSummaryPage {
  if (!isPlainRecord(raw)) {
    throw new Error('知识分页回执格式异常（必须为对象）')
  }
  if (raw.projectId !== expected.projectId) {
    throw new Error('知识分页回执 projectId 与当前项目不一致，拒绝跨项目混页')
  }

  const presentMetaCount = PAGINATION_META_KEYS.filter(key =>
    Object.prototype.hasOwnProperty.call(raw, key),
  ).length
  if (presentMetaCount === 0) {
    if (raw.ok === false) throw new Error('旧协议回执 ok 显式失败')
    if (expected.query !== undefined && raw.query !== undefined && raw.query !== expected.query) {
      throw new Error('旧协议知识搜索回执 query 与当前搜索关键词不一致')
    }
    const legacyItems = validateKnowledgeSummaryItems(raw.items, expected.projectId)
    if (
      !Number.isInteger(expected.limit) ||
      expected.limit < 1 ||
      legacyItems.length > expected.limit ||
      legacyItems.length > KNOWLEDGE_MAX_TOTAL
    ) {
      throw new Error('旧协议单次返回条数超过请求 limit 或 200 条项目上限，拒绝不完整超限批次')
    }
    if (raw.total !== undefined) {
      if (
        typeof raw.total !== 'number' ||
        !Number.isInteger(raw.total) ||
        raw.total < legacyItems.length ||
        raw.total > KNOWLEDGE_MAX_TOTAL
      ) {
        throw new Error('旧协议可选 total 不合法（需为 items.length 至 200 之间的整数）')
      }
    }
    return { paginated: false, items: legacyItems, meta: null }
  }
  if (presentMetaCount !== PAGINATION_META_KEYS.length) {
    throw new Error('分页元数据不完整：拒绝半套分页 meta（offset/hasMore/pageVersion 必须同时提供）')
  }

  if (raw.ok !== true) {
    throw new Error('新版分页回执必须显式返回 ok===true')
  }
  if (expected.query !== undefined && (typeof raw.query !== 'string' || raw.query !== expected.query)) {
    throw new Error('新版知识搜索回执 query 必须是与期望完全一致的字符串')
  }

  const { total, offset, hasMore, pageVersion } = raw
  if (
    typeof total !== 'number' ||
    !Number.isInteger(total) ||
    total < 0 ||
    total > KNOWLEDGE_MAX_TOTAL
  ) {
    throw new Error(`知识分页 total 不合法或超过 ${KNOWLEDGE_MAX_TOTAL} 条上限`)
  }
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset !== expected.offset) {
    throw new Error('知识分页 offset/页号与已返回行数不一致（不递进或跳页）')
  }
  if (typeof hasMore !== 'boolean') throw new Error('知识分页 hasMore 截断标记必须是布尔值')
  if (!isKnowledgePageVersion(pageVersion)) {
    throw new Error('知识分页 pageVersion 格式不合法（需 pkv1_ 加 64 位小写 hex）')
  }
  if (expected.pageVersion !== undefined && pageVersion !== expected.pageVersion) {
    throw new Error('知识分页 pageVersion 与首页不一致（疑似跨批次/跨查询回执）')
  }
  if (expected.total !== undefined && total !== expected.total) {
    throw new Error('知识分页 total 跨页不一致')
  }

  const items = validateKnowledgeSummaryItems(raw.items, expected.projectId)
  if (items.length > expected.limit) {
    throw new Error('知识分页单页返回行数超过请求 limit')
  }
  const nextOffset = offset + items.length
  if (hasMore) {
    if (items.length === 0 || nextOffset >= total) {
      throw new Error('知识分页 hasMore=true 与返回进度/真实 total 不一致')
    }
  } else if (nextOffset !== total) {
    throw new Error('知识分页 hasMore=false 时累计返回行数不等于真实 total')
  }

  return { paginated: true, items, meta: { total, offset, hasMore, pageVersion } }
}

export async function fetchKnowledgeListSummaryPage(
  invokeHost: KnowledgeInvokeHost | undefined,
  projectId: string,
  options: {
    limit?: number
    offset?: number
    pageVersion?: string
    expectedTotal?: number
  } = {},
): Promise<KnowledgeSummaryPage> {
  const limit = options.limit ?? KNOWLEDGE_LIST_PAGE_LIMIT
  const offset = options.offset ?? 0
  if (!Number.isInteger(limit) || limit < 1 || limit > KNOWLEDGE_LIST_PAGE_LIMIT) {
    throw new Error('list 单页 limit 需为 1-100 的整数')
  }
  if (!Number.isInteger(offset) || offset < 0 || offset >= KNOWLEDGE_MAX_TOTAL) {
    throw new Error('list 分页 offset 超出范围')
  }
  const payload: Record<string, unknown> = { projectId, status: 'all', limit }
  if (offset > 0) {
    if (!isKnowledgePageVersion(options.pageVersion)) {
      throw new Error('后页请求必须携带首页返回的有效 pageVersion')
    }
    payload.offset = offset
    payload.pageVersion = options.pageVersion
  }
  const res = await invokeKnowledge<unknown>(
    invokeHost,
    'knowledge_list_entries',
    payload,
  )
  return parseKnowledgeSummaryPage(res, {
    projectId,
    offset,
    limit,
    pageVersion: offset > 0 ? options.pageVersion : undefined,
    total: options.expectedTotal,
  })
}

export async function fetchKnowledgeSearchSummaryPage(
  invokeHost: KnowledgeInvokeHost | undefined,
  projectId: string,
  query: string,
  options: {
    limit?: number
    offset?: number
    pageVersion?: string
    expectedTotal?: number
  } = {},
): Promise<KnowledgeSummaryPage> {
  const limit = options.limit ?? KNOWLEDGE_SEARCH_FIRST_LIMIT
  const offset = options.offset ?? 0
  if (!Number.isInteger(limit) || limit < 1 || limit > KNOWLEDGE_SEARCH_PAGE_LIMIT) {
    throw new Error('search 单页 limit 需为 1-50 的整数')
  }
  if (!Number.isInteger(offset) || offset < 0 || offset >= KNOWLEDGE_MAX_TOTAL) {
    throw new Error('search 分页 offset 超出范围')
  }
  const payload: Record<string, unknown> = { projectId, query, limit }
  if (offset > 0) {
    if (!isKnowledgePageVersion(options.pageVersion)) {
      throw new Error('搜索后页请求必须携带首页返回的有效 pageVersion')
    }
    payload.offset = offset
    payload.pageVersion = options.pageVersion
  }
  const res = await invokeKnowledge<unknown>(invokeHost, 'knowledge_search', payload)
  return parseKnowledgeSummaryPage(res, {
    projectId,
    offset,
    limit,
    pageVersion: offset > 0 ? options.pageVersion : undefined,
    total: options.expectedTotal,
    query: query.trim(),
  })
}

/**
 * Reads at most the backend-bounded 200 summaries for the current explicit project/search scope.
 * Follow-up pages are requested strictly while hasMore=true; legacy hosts are never auto-looped.
 * When shouldContinue() turns false (project switch, query change, clear, unmount), remaining pages
 * are short-circuited and partial results are discarded as `cancelled`.
 */
export async function collectKnowledgeSummaries(
  invokeHost: KnowledgeInvokeHost | undefined,
  options: {
    kind: 'list' | 'search'
    projectId: string
    query?: string
    shouldContinue?: () => boolean
  },
): Promise<KnowledgeSummaryBatch> {
  const keyword = options.kind === 'search' ? (options.query ?? '').trim() : ''
  if (options.kind === 'search' && !keyword) {
    throw new Error('搜索摘要分页读取需要非空关键词')
  }
  const stillWanted = () => !options.shouldContinue || options.shouldContinue()
  const collected: KnowledgeEntrySummary[] = []
  const seenIds = new Set<string>()
  let pageVersion: string | undefined
  let expectedTotal: number | undefined
  let pageCount = 0

  while (true) {
    if (!stillWanted()) return { status: 'cancelled' }
    if (pageCount >= KNOWLEDGE_MAX_SUMMARY_PAGES) {
      throw new Error(`知识分页页数超过安全上限（${KNOWLEDGE_MAX_SUMMARY_PAGES} 页），已终止读取`)
    }
    const offset = collected.length
    const isFirstPage = pageCount === 0
    const page =
      options.kind === 'list'
        ? await fetchKnowledgeListSummaryPage(invokeHost, options.projectId, {
            limit: KNOWLEDGE_LIST_PAGE_LIMIT,
            offset: isFirstPage ? 0 : offset,
            pageVersion,
            expectedTotal,
          })
        : await fetchKnowledgeSearchSummaryPage(invokeHost, options.projectId, keyword, {
            limit: isFirstPage
              ? KNOWLEDGE_SEARCH_FIRST_LIMIT
              : KNOWLEDGE_SEARCH_PAGE_LIMIT,
            offset: isFirstPage ? 0 : offset,
            pageVersion,
            expectedTotal,
          })

    if (!stillWanted()) return { status: 'cancelled' }
    if (!page.paginated) {
      if (!isFirstPage) {
        throw new Error('分页批次中途回执缺少分页元数据，已拒绝新旧协议混页')
      }
      return { status: 'legacy', items: page.items, total: null }
    }

    for (const item of page.items) {
      if (seenIds.has(item.entryId)) {
        throw new Error(`跨页知识摘要存在重复 ID：${item.entryId}`)
      }
      seenIds.add(item.entryId)
    }
    collected.push(...page.items)
    if (!pageVersion) pageVersion = page.meta.pageVersion
    if (expectedTotal === undefined) expectedTotal = page.meta.total
    pageCount += 1

    if (!page.meta.hasMore) {
      if (collected.length !== page.meta.total) {
        throw new Error('已收集摘要数与首页真实 total 不一致，已拒绝返回混页结果')
      }
      return { status: 'complete', items: collected, total: page.meta.total }
    }
  }
}

export async function getKnowledgeEntry(
  invokeHost: KnowledgeInvokeHost | undefined,
  projectId: string,
  entryId: string,
  revision?: number,
): Promise<KnowledgeEntryDetail> {
  const payload: Record<string, unknown> = { projectId, entryId }
  if (typeof revision === 'number') payload.revision = revision
  const res = await invokeKnowledge<{ ok: boolean; entry?: KnowledgeEntryDetail }>(
    invokeHost,
    'knowledge_entry_detail',
    payload,
  )
  if (!res.entry || res.entry.entryId !== entryId || res.entry.projectId !== projectId) {
    throw new Error('知识条目详情返回数据异常')
  }
  return res.entry
}

export const KNOWLEDGE_MAX_NORMAL_REVISION = 50
export const KNOWLEDGE_MAX_TERMINAL_REVISION = 51

export type KnowledgeHistorySnapshot = {
  projectId: string
  entryId: string
  mode: 'strict' | 'legacy'
  currentRevision: number | null
  status: 'active' | 'retracted' | null
  revisions: KnowledgeRevision[]
  /** Only a verified active strict snapshot below the normal v50 cap may offer draft reuse. */
  canReuseDraft: boolean
  /** Human-readable statement of what was verified (or the legacy read-only range). */
  scopeNote: string
}

const HISTORY_KINDS = new Set(['create', 'edit', 'retract'])

function isHistoryTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function validateHistoryRevisionRow(
  raw: unknown,
  projectId: string,
  entryId: string,
  requireBooleanIsCurrent = false,
): KnowledgeRevision {
  if (!isPlainRecord(raw)) throw new Error('历史修订行格式异常（必须为对象）')
  if (raw.projectId !== projectId) {
    throw new Error('历史修订行 projectId 与当前项目不一致，拒绝跨项目历史')
  }
  if (raw.entryId !== entryId) {
    throw new Error('历史修订行 entryId 与目标条目不一致，拒绝跨条目混历史')
  }
  const { revision } = raw
  if (
    typeof revision !== 'number' ||
    !Number.isInteger(revision) ||
    revision < 1 ||
    revision > KNOWLEDGE_MAX_TERMINAL_REVISION
  ) {
    throw new Error(`历史修订 revision 必须为 1-${KNOWLEDGE_MAX_TERMINAL_REVISION} 的正整数`)
  }
  if (
    typeof raw.title !== 'string' ||
    typeof raw.body !== 'string' ||
    typeof raw.category !== 'string' ||
    typeof raw.source !== 'string'
  ) {
    throw new Error('历史修订 title/body/category/source 必须全部为字符串')
  }
  if (typeof raw.kind !== 'string' || !HISTORY_KINDS.has(raw.kind)) {
    throw new Error('历史修订 kind 不合法（仅允许 create/edit/retract）')
  }
  if (!isHistoryTimestamp(raw.createdAt)) {
    throw new Error('历史修订 createdAt 时间必须为有限数值时间戳')
  }
  if (requireBooleanIsCurrent) {
    if (typeof raw.isCurrent !== 'boolean') {
      throw new Error('现代历史修订 isCurrent 必须每行显式为布尔值（含非当前行）')
    }
  } else if (raw.isCurrent !== undefined && typeof raw.isCurrent !== 'boolean') {
    throw new Error('历史修订 isCurrent 标志必须为布尔值')
  }
  return {
    projectId,
    entryId,
    revision,
    title: raw.title,
    body: raw.body,
    category: raw.category,
    source: raw.source,
    kind: raw.kind as KnowledgeRevision['kind'],
    createdAt: raw.createdAt,
    isCurrent: raw.isCurrent === true,
  }
}

function sameHistoryRow(a: KnowledgeRevision, b: KnowledgeRevision): boolean {
  return (
    a.projectId === b.projectId &&
    a.entryId === b.entryId &&
    a.revision === b.revision &&
    a.title === b.title &&
    a.body === b.body &&
    a.category === b.category &&
    a.source === b.source &&
    a.kind === b.kind &&
    a.createdAt === b.createdAt &&
    a.isCurrent === b.isCurrent
  )
}

/**
 * Strict local verification of a knowledge_history receipt. Never guesses currentRevision
 * or status from incomplete rows: partial modern metadata is rejected, empty receipts are
 * accepted as empty only when they do not claim an existing current version, and legacy
 * receipts without currentRevision/status are downgraded to read-only (never draft reuse).
 */
export function parseKnowledgeHistorySnapshot(
  raw: unknown,
  expected: { projectId: string; entryId: string },
): KnowledgeHistorySnapshot {
  const { projectId, entryId } = expected
  if (!projectId || !entryId) throw new Error('历史校验需要非空 projectId/entryId')
  if (!isPlainRecord(raw)) throw new Error('历史回执格式异常（必须为对象）')
  if (raw.ok !== true) throw new Error('历史回执必须显式返回 ok===true，已拒绝显示或起草')
  if (raw.projectId !== undefined && raw.projectId !== projectId) {
    throw new Error('历史回执 projectId 与当前项目不一致，拒绝跨项目历史')
  }
  if (raw.entryId !== undefined && raw.entryId !== expected.entryId) {
    throw new Error('历史回执 entryId 与目标条目不一致，拒绝跨条目历史')
  }
  if (raw.revisions !== undefined && !Array.isArray(raw.revisions)) {
    throw new Error('历史回执 revisions 字段存在但不是数组')
  }
  if (raw.history !== undefined && !Array.isArray(raw.history)) {
    throw new Error('历史回执 history 字段存在但不是数组')
  }
  const rawList = (raw.revisions as unknown[] | undefined) ?? (raw.history as unknown[] | undefined)
  if (!Array.isArray(rawList)) throw new Error('历史回执缺少 revisions 数组')

  const hasCurrentRevision = raw.currentRevision !== undefined && raw.currentRevision !== null
  const hasStatus = raw.status !== undefined && raw.status !== null
  const isModern = hasCurrentRevision || hasStatus

  const rows = rawList.map(item =>
    validateHistoryRevisionRow(item, projectId, entryId, isModern),
  )
  const seen = new Set<number>()
  for (const row of rows) {
    if (seen.has(row.revision)) {
      throw new Error(`历史回执存在重复 revision：v${row.revision}`)
    }
    seen.add(row.revision)
  }

  if (raw.revisions !== undefined && raw.history !== undefined) {
    const aliasRows = (raw.history as unknown[]).map(item =>
      validateHistoryRevisionRow(item, projectId, entryId, isModern),
    )
    if (
      aliasRows.length !== rows.length ||
      aliasRows.some((item, index) => !sameHistoryRow(item, rows[index]!))
    ) {
      throw new Error('历史回执 revisions 与 history 别名内容不一致，疑似混版本回执')
    }
  }

  if (rows.length === 0) {
    if (hasCurrentRevision || hasStatus) {
      throw new Error('历史 revisions 为空但回执声明 currentRevision/status，当前版本缺失')
    }
    if (raw.total !== undefined && raw.total !== 0) {
      throw new Error('空历史回执 total 必须为 0')
    }
    return {
      projectId,
      entryId,
      mode: 'strict',
      currentRevision: null,
      status: null,
      revisions: [],
      canReuseDraft: false,
      scopeNote: '空历史回执已核对（未提供 currentRevision/status，未猜测当前版本）',
    }
  }

  if (hasCurrentRevision || hasStatus) {
    if (raw.projectId !== projectId || raw.entryId !== entryId) {
      throw new Error('现代历史回执必须在 envelope 明确返回匹配的 projectId/entryId')
    }
    if (!hasCurrentRevision || !hasStatus) {
      throw new Error('历史回执 currentRevision/status 元数据不完整，拒绝猜测当前版本')
    }
    const currentRevision = raw.currentRevision
    if (
      typeof currentRevision !== 'number' ||
      !Number.isInteger(currentRevision) ||
      currentRevision < 1 ||
      currentRevision > KNOWLEDGE_MAX_TERMINAL_REVISION
    ) {
      throw new Error('历史回执 currentRevision 超出 1-51 整数边界')
    }
    const status = raw.status
    if (status !== 'active' && status !== 'retracted') {
      throw new Error('历史回执 status 不合法（仅允许 active/retracted）')
    }
    if (raw.total !== undefined && (raw.total !== rows.length || !Number.isInteger(raw.total))) {
      throw new Error('历史回执 total 与 revisions 实际条数不一致')
    }
    if (raw.createdAt !== undefined && !isHistoryTimestamp(raw.createdAt)) {
      throw new Error('历史回执 createdAt 时间格式异常')
    }
    if (raw.updatedAt !== undefined && !isHistoryTimestamp(raw.updatedAt)) {
      throw new Error('历史回执 updatedAt 时间格式异常')
    }
    if (rows.length !== currentRevision) {
      throw new Error('历史 revisions 条数与 currentRevision 不一致（非完整连续历史）')
    }
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]!
      if (row.revision !== rows.length - index) {
        throw new Error('历史 revisions 顺序或连续性不符合实际协议（须按 revision DESC 连续 1..N）')
      }
      if (row.revision === 1 && row.kind !== 'create') {
        throw new Error('历史 v1 修订 kind 必须为 create')
      }
      if (row.revision > 1 && row.kind !== 'retract' && row.kind !== 'edit') {
        throw new Error('历史普通修订 v2+ kind 必须为 edit')
      }
    }
    const top = rows[0]!
    const currentRows = rows.filter(row => row.isCurrent)
    if (currentRows.length !== 1 || currentRows[0]!.revision !== currentRevision) {
      throw new Error('历史 isCurrent 标志与 currentRevision 不一致（必须恰有一个当前版本）')
    }
    if (status === 'active') {
      if (currentRevision > KNOWLEDGE_MAX_NORMAL_REVISION) {
        throw new Error('active 条目 currentRevision 超过普通修订 v50 上限')
      }
      if (rows.some(row => row.kind === 'retract')) {
        throw new Error('active 条目历史包含 retract 行，状态自相矛盾')
      }
      if (top.revision !== currentRevision || top.kind === 'retract') {
        throw new Error('active 条目顶部修订不是当前普通修订')
      }
    } else {
      if (currentRevision < 2) {
        throw new Error('retracted 条目 currentRevision 必须至少为撤回产生的 v2')
      }
      if (top.kind !== 'retract' || top.revision !== currentRevision) {
        throw new Error('retracted 条目最新修订必须为终止 retract 审计修订')
      }
      if (rows.slice(1).some(row => row.kind === 'retract')) {
        throw new Error('retracted 条目包含多条 retract 修订，违反单次撤回协议')
      }
    }
    return {
      projectId,
      entryId,
      mode: 'strict',
      currentRevision,
      status,
      revisions: rows,
      canReuseDraft: status === 'active' && currentRevision < KNOWLEDGE_MAX_NORMAL_REVISION,
      scopeNote: `已核对项目/条目身份、连续修订 1..v${currentRevision}、当前版本与${status === 'active' ? '生效' : '撤回'}状态一致（共 ${rows.length} 版）`,
    }
  }

  if (
    raw.total !== undefined &&
    (typeof raw.total !== 'number' ||
      !Number.isInteger(raw.total) ||
      raw.total < rows.length ||
      raw.total > KNOWLEDGE_MAX_TERMINAL_REVISION)
  ) {
    throw new Error('旧协议历史 total 不合法')
  }
  const revisionsAsc = [...rows].map(row => row.revision).sort((a, b) => a - b)
  return {
    projectId,
    entryId,
    mode: 'legacy',
    currentRevision: null,
    status: null,
    revisions: rows,
    canReuseDraft: false,
    scopeNote: `旧协议只读回执：仅核对回执内项目/条目身份与行字段格式，覆盖 v${revisionsAsc[0]}–v${revisionsAsc[revisionsAsc.length - 1]}（共 ${rows.length} 版），未核对 currentRevision/status 与连续性，不可复用为草稿`,
  }
}

export class KnowledgeReceiptError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'KnowledgeReceiptError'
  }
}

export async function getKnowledgeHistorySnapshot(
  invokeHost: KnowledgeInvokeHost | undefined,
  projectId: string,
  entryId: string,
): Promise<KnowledgeHistorySnapshot> {
  const res = await invokeKnowledge<unknown>(invokeHost, 'knowledge_history', {
    projectId,
    entryId,
  })
  return parseKnowledgeHistorySnapshot(res, { projectId, entryId })
}

export async function getKnowledgeHistory(
  invokeHost: KnowledgeInvokeHost | undefined,
  projectId: string,
  entryId: string,
): Promise<KnowledgeRevision[]> {
  const snapshot = await getKnowledgeHistorySnapshot(invokeHost, projectId, entryId)
  return snapshot.revisions
}

/** Pure gate: only a verified active ordinary non-current revision below v50 may be reused. */
export function canReuseKnowledgeRevision(
  snapshot: Pick<
    KnowledgeHistorySnapshot,
    'projectId' | 'entryId' | 'mode' | 'status' | 'currentRevision' | 'canReuseDraft' | 'revisions'
  >,
  revision: KnowledgeRevision,
): boolean {
  if (
    snapshot.mode !== 'strict' ||
    snapshot.status !== 'active' ||
    !snapshot.canReuseDraft ||
    snapshot.currentRevision === null ||
    snapshot.currentRevision < 1 ||
    snapshot.currentRevision >= KNOWLEDGE_MAX_NORMAL_REVISION
  ) {
    return false
  }
  if (revision.kind !== 'create' && revision.kind !== 'edit') return false
  if (revision.isCurrent || revision.revision === snapshot.currentRevision) return false
  if (revision.revision < 1 || revision.revision > KNOWLEDGE_MAX_NORMAL_REVISION) return false
  const canonical = snapshot.revisions.find(item => item.revision === revision.revision)
  return canonical !== undefined && sameHistoryRow(canonical, revision)
}

/**
 * Verifies a fresh knowledge_entry_detail entry returned for current-version re-check
 * before copying an old revision into the draft form. Never rebases silently.
 */
export function validateKnowledgeReuseCurrentDetail(
  raw: unknown,
  expected: { projectId: string; entryId: string; snapshotCurrentRevision: number },
): KnowledgeEntryDetail {
  if (!isPlainRecord(raw)) throw new Error('复核详情回执缺少有效 entry 对象')
  if (raw.projectId !== expected.projectId || raw.entryId !== expected.entryId) {
    throw new Error('复核详情 projectId/entryId 与当前项目/条目不一致，拒绝复用')
  }
  if (raw.status !== 'active') {
    throw new Error('复核详情显示条目已撤回或非 active，拒绝复活已撤回知识')
  }
  if (raw.isCurrent !== true) {
    throw new Error('复核详情 isCurrent 不为 true，未读到真实当前版本')
  }
  const { revision, currentRevision } = raw
  if (
    typeof revision !== 'number' ||
    !Number.isInteger(revision) ||
    typeof currentRevision !== 'number' ||
    !Number.isInteger(currentRevision) ||
    revision !== currentRevision ||
    currentRevision < 1 ||
    currentRevision >= KNOWLEDGE_MAX_NORMAL_REVISION
  ) {
    throw new Error('复核详情 revision/currentRevision 越界或不相等，拒绝写入草稿')
  }
  if (currentRevision !== expected.snapshotCurrentRevision) {
    throw new Error(
      `复核发现当前版本已变化（历史快照 v${expected.snapshotCurrentRevision}，现版本 v${currentRevision}），拒绝静默 rebase`,
    )
  }
  if (
    typeof raw.title !== 'string' ||
    typeof raw.body !== 'string' ||
    typeof raw.category !== 'string' ||
    typeof raw.source !== 'string'
  ) {
    throw new Error('复核详情字符串字段不完整')
  }
  return raw as unknown as KnowledgeEntryDetail
}

/** Read-only knowledge_entry_detail re-check for draft reuse (envelope + entry invariants). */
export async function getKnowledgeCurrentEntryForReuse(
  invokeHost: KnowledgeInvokeHost | undefined,
  projectId: string,
  entryId: string,
  snapshotCurrentRevision: number,
): Promise<KnowledgeEntryDetail> {
  const res = await invokeKnowledge<{
    ok?: boolean
    projectId?: string
    entryId?: string
    revision?: number
    entry?: unknown
  }>(invokeHost, 'knowledge_entry_detail', { projectId, entryId })
  if (res.ok !== true || res.projectId !== projectId || res.entryId !== entryId) {
    throw new KnowledgeReceiptError('复核回执 ok 或 envelope projectId/entryId 不匹配，拒绝复用')
  }
  if (res.revision !== undefined && res.revision !== snapshotCurrentRevision) {
    throw new KnowledgeReceiptError('复核回执 envelope revision 与历史快照当前版本不一致')
  }
  try {
    return validateKnowledgeReuseCurrentDetail(res.entry, {
      projectId,
      entryId,
      snapshotCurrentRevision,
    })
  } catch (error) {
    throw new KnowledgeReceiptError(knowledgeErrorMessage(error))
  }
}

export type KnowledgeLineDiffRow = {
  type: 'same' | 'added' | 'removed'
  text: string
}

function splitDiffPartLines(value: string): string[] {
  const matches = value.match(/[^\n]*\n|[^\n]+$/g) ?? []
  return matches.map(line => (line.endsWith('\n') ? line.slice(0, -1) : line))
}

/**
 * Pure local line diff via diff (9.0.0). Text is kept verbatim per line (no Markdown/HTML
 * execution), and added/removed rows are distinguished by explicit type/labels, not color.
 */
export function buildKnowledgeLineDiff(
  oldBody: string,
  newBody: string,
): KnowledgeLineDiffRow[] {
  if (oldBody === newBody) {
    return oldBody.length === 0
      ? []
      : splitDiffPartLines(oldBody).map(text => ({ type: 'same' as const, text }))
  }
  const out: KnowledgeLineDiffRow[] = []
  for (const part of diffLines(oldBody, newBody)) {
    const type = part.added ? 'added' : part.removed ? 'removed' : 'same'
    for (const text of splitDiffPartLines(part.value)) out.push({ type, text })
  }
  return out
}

export type KnowledgeFieldChange = {
  key: 'title' | 'category' | 'source'
  label: string
  unchanged: boolean
  oldValue: string
  newValue: string
}

export function buildKnowledgeFieldChanges(
  from: Pick<KnowledgeRevision, 'title' | 'category' | 'source'>,
  to: Pick<KnowledgeRevision, 'title' | 'category' | 'source'>,
): KnowledgeFieldChange[] {
  const rows: Array<{
    key: KnowledgeFieldChange['key']
    label: string
    oldValue: string
    newValue: string
  }> = [
    { key: 'title', label: '标题', oldValue: from.title, newValue: to.title },
    { key: 'category', label: '类别', oldValue: from.category, newValue: to.category },
    { key: 'source', label: '来源', oldValue: from.source, newValue: to.source },
  ]
  return rows.map(item => ({ ...item, unchanged: item.oldValue === item.newValue }))
}

export async function saveKnowledgeEntry(
  invokeHost: KnowledgeInvokeHost | undefined,
  input: {
    projectId: string
    entryId?: string
    expectedRevision: number
    title: string
    body: string
    category: string
    source: string
  },
): Promise<{ entry: KnowledgeEntryDetail; revision: number }> {
  const payload: Record<string, unknown> = {
    projectId: input.projectId,
    expectedRevision: input.expectedRevision,
    title: input.title,
    body: input.body,
    category: input.category,
    source: input.source,
    confirmed: true,
  }
  if (input.entryId) payload.entryId = input.entryId
  const res = await invokeKnowledge<{
    ok: boolean
    entry?: KnowledgeEntryDetail
    revision?: number
  }>(invokeHost, 'knowledge_save_entry', payload)
  if (!res.entry) throw new Error('保存知识返回数据异常')
  return { entry: res.entry, revision: res.revision ?? res.entry.revision }
}

export async function retractKnowledgeEntry(
  invokeHost: KnowledgeInvokeHost | undefined,
  projectId: string,
  entryId: string,
  expectedRevision: number,
): Promise<void> {
  await invokeKnowledge(invokeHost, 'knowledge_retract_entry', {
    projectId,
    entryId,
    expectedRevision,
    confirmed: true,
  })
}

export async function listOrdinaryTasks(
  invokeHost: KnowledgeInvokeHost | undefined,
  query: string,
  limit = 100,
): Promise<OrdinaryTaskCandidate[]> {
  const res = await invokeKnowledge<{ ok: boolean; tasks?: OrdinaryTaskCandidate[] }>(
    invokeHost,
    'knowledge_list_tasks',
    { query, limit },
  )
  if (!Array.isArray(res.tasks)) throw new Error('普通任务候选返回数据异常')
  return res.tasks
}

export async function listKnowledgeTaskLinks(
  invokeHost: KnowledgeInvokeHost | undefined,
  projectId: string,
): Promise<KnowledgeTaskLink[]> {
  const res = await invokeKnowledge<{ ok: boolean; links?: KnowledgeTaskLink[] }>(
    invokeHost,
    'knowledge_list_task_links',
    { projectId },
  )
  return Array.isArray(res.links) ? res.links : []
}

export async function linkKnowledgeTask(
  invokeHost: KnowledgeInvokeHost | undefined,
  taskId: string,
  projectId: string,
): Promise<void> {
  await invokeKnowledge(invokeHost, 'knowledge_link_task', {
    taskId,
    projectId,
    confirmed: true,
  })
}

export async function unlinkKnowledgeTask(
  invokeHost: KnowledgeInvokeHost | undefined,
  taskId: string,
  projectId: string,
): Promise<void> {
  await invokeKnowledge(invokeHost, 'knowledge_unlink_task', {
    taskId,
    projectId,
    confirmed: true,
  })
}

export type KnowledgeReferencePage = {
  paginated: boolean
  items: KnowledgeEntrySummary[]
  offset: number
  limit: number
  /** Modern protocol real total. Always null on legacy receipts so callers never claim a full set. */
  total: number | null
  /** Legacy host-reported total (informational only); null when omitted or on modern pages. */
  legacyTotal: number | null
  hasMore: boolean
  pageVersion: string | null
}

/**
 * Shared strict receipt boundary for AI reference search and task-bound reference pages.
 * Reuses SM06's parseKnowledgeSummaryPage for pagination/total/meta invariants and adds
 * domain envelope checks (taskId/expectedProjectId/query/entries alias), legacy total
 * passthrough, and strict ok===true for reference pages.
 */
export function parseKnowledgeReferencePage(
  raw: unknown,
  expected: {
    projectId: string
    query: string
    offset: number
    limit: number
    pageVersion?: string
    expectedTotal?: number
    task?: { taskId: string; expectedProjectId: string }
  },
): KnowledgeReferencePage {
  if (!isPlainRecord(raw)) {
    throw new Error('知识分页回执格式异常（必须为对象）')
  }
  if (raw.ok !== true) {
    throw new Error('知识回执必须显式返回 ok===true，已拒绝显示')
  }
  if (
    !Number.isInteger(expected.offset) ||
    expected.offset < 0 ||
    expected.offset >= KNOWLEDGE_MAX_TOTAL ||
    !Number.isInteger(expected.limit) ||
    expected.limit < 1 ||
    expected.limit > KNOWLEDGE_SEARCH_PAGE_LIMIT
  ) {
    throw new Error('知识分页期望 offset/limit 超出整数边界')
  }
  if (expected.offset > 0 && !isKnowledgePageVersion(expected.pageVersion)) {
    throw new Error('后页严格校验必须携带首页有效 pageVersion')
  }

  const presentMetaCount = PAGINATION_META_KEYS.filter(key =>
    Object.prototype.hasOwnProperty.call(raw, key),
  ).length
  const isModern = presentMetaCount > 0

  if (expected.task) {
    const taskIdAt = expected.task.taskId
    if (raw.taskId !== taskIdAt) {
      throw new Error('任务可引用知识回执 taskId 与当前任务不匹配，拒绝跨任务混页')
    }
    if (isModern) {
      if (raw.expectedProjectId !== expected.task.expectedProjectId) {
        throw new Error('任务可引用知识回执 expectedProjectId 与当前项目选择不匹配')
      }
    } else if (
      raw.expectedProjectId !== undefined &&
      raw.expectedProjectId !== expected.task.expectedProjectId
    ) {
      throw new Error('旧协议任务知识回执 expectedProjectId 与当前项目不匹配')
    }
    if (raw.taskName !== undefined && typeof raw.taskName !== 'string') {
      throw new Error('任务可引用知识回执 taskName 格式异常')
    }
  }

  // Legacy AI hosts historically returned { ok, items } without an envelope projectId.
  // Item-level projectId is still strictly checked below by parseKnowledgeSummaryPage.
  const parserRaw =
    !isModern && !expected.task && raw.projectId === undefined
      ? { ...raw, projectId: expected.projectId }
      : raw

  const page = parseKnowledgeSummaryPage(parserRaw, {
    projectId: expected.projectId,
    offset: expected.offset,
    limit: expected.limit,
    pageVersion: expected.offset > 0 ? expected.pageVersion : undefined,
    total: expected.expectedTotal,
    query: expected.query,
  })

  for (const item of page.items) {
    if (item.status !== 'active') {
      throw new Error('知识引用摘要包含非当前 active 版本条目，拒绝显示或混页')
    }
    if (!Number.isInteger(item.revision) || item.revision < 1) {
      throw new Error('知识引用摘要 revision 必须为正整数，拒绝非法回执')
    }
  }

  if (!page.paginated) {
    if (expected.offset > 0) {
      throw new Error('分页批次后页回执缺少分页元数据，拒绝新旧协议混页')
    }
    return {
      paginated: false,
      items: page.items,
      offset: 0,
      limit: expected.limit,
      total: null,
      legacyTotal: typeof raw.total === 'number' ? raw.total : null,
      hasMore: false,
      pageVersion: null,
    }
  }

  if (expected.task && raw.entries !== undefined) {
    if (!Array.isArray(raw.entries) || raw.entries.length !== page.items.length) {
      throw new Error('任务知识回执 entries 别名与 items 长度不一致，已拒绝')
    }
    for (let index = 0; index < page.items.length; index += 1) {
      const entry = page.items[index]!
      const alias = raw.entries[index]
      if (
        !isPlainRecord(alias) ||
        alias.entryId !== entry.entryId ||
        alias.revision !== entry.revision ||
        alias.projectId !== expected.projectId
      ) {
        throw new Error('任务知识回执 entries 别名与 items 内容不一致，已拒绝伪造回执')
      }
    }
  }

  return {
    paginated: true,
    items: page.items,
    offset: page.meta.offset,
    limit: expected.limit,
    total: page.meta.total,
    legacyTotal: null,
    hasMore: page.meta.hasMore,
    pageVersion: page.meta.pageVersion,
  }
}

/**
 * Pure cross-page append guard: never mixes legacy into modern, never duplicates IDs
 * across pages, keeps offset tied to rendered rows, and enforces total/200 bounds.
 */
export function mergeKnowledgeReferenceItems(
  existing: KnowledgeEntrySummary[],
  page: Pick<KnowledgeReferencePage, 'paginated' | 'items' | 'offset' | 'total' | 'hasMore' | 'pageVersion'>,
): KnowledgeEntrySummary[] {
  if (!page.paginated || !isKnowledgePageVersion(page.pageVersion)) {
    throw new Error('仅可追加带完整分页元数据的新协议后页，拒绝混页')
  }
  if (!Number.isInteger(page.offset) || page.offset !== existing.length) {
    throw new Error('知识后页 offset 与当前已呈现条数不一致，拒绝跳页或回退')
  }
  const seenIds = new Set(existing.map(item => item.entryId))
  for (const item of page.items) {
    if (seenIds.has(item.entryId)) {
      throw new Error(`跨页知识摘要存在重复 ID：${item.entryId}`)
    }
    seenIds.add(item.entryId)
  }
  const merged = [...existing, ...page.items]
  if (merged.length > KNOWLEDGE_MAX_TOTAL) {
    throw new Error(`知识摘要累计超过 ${KNOWLEDGE_MAX_TOTAL} 条安全上限`)
  }
  if (page.total === null || page.total > KNOWLEDGE_MAX_TOTAL) {
    throw new Error('新协议后页缺少合法真实 total')
  }
  if (merged.length > page.total || (page.hasMore && (page.items.length === 0 || merged.length >= page.total))) {
    throw new Error('知识后页累计条数、hasMore 与真实 total 不一致')
  }
  if (!page.hasMore && merged.length !== page.total) {
    throw new Error('知识后页 hasMore=false 但累计条数不等于真实 total')
  }
  return merged
}

export async function getTaskKnowledge(
  invokeHost: KnowledgeInvokeHost | undefined,
  taskId: string,
  expectedProjectId: string,
  query = '',
): Promise<KnowledgeTaskKnowledge> {
  const payload: Record<string, unknown> = { taskId, expectedProjectId }
  if (query.trim()) payload.query = query.trim()
  const res = await invokeKnowledge<{
    ok: boolean
    taskId?: string
    taskName?: string
    projectId?: string
    total?: number
    items?: KnowledgeEntrySummary[]
  }>(invokeHost, 'knowledge_task_knowledge', payload)
  if (res.taskId !== taskId || res.projectId !== expectedProjectId) {
    throw new Error('任务可引用知识返回数据与当前项目不匹配')
  }
  const items = Array.isArray(res.items) ? res.items : []
  return {
    taskId,
    taskName: res.taskName || taskId,
    projectId: expectedProjectId,
    total: typeof res.total === 'number' ? res.total : items.length,
    items,
  }
}

export async function getTaskKnowledgeEntry(
  invokeHost: KnowledgeInvokeHost | undefined,
  taskId: string,
  expectedProjectId: string,
  entryId: string,
  expectedRevision: number,
): Promise<KnowledgeEntryDetail> {
  const res = await invokeKnowledge<{
    ok: boolean
    taskId?: string
    projectId?: string
    entryId?: string
    revision?: number
    entry?: KnowledgeEntryDetail
  }>(invokeHost, 'knowledge_task_knowledge_detail', {
    taskId,
    expectedProjectId,
    entryId,
    expectedRevision,
  })
  if (
    res.taskId !== taskId ||
    res.projectId !== expectedProjectId ||
    res.entryId !== entryId ||
    res.revision !== expectedRevision
  ) {
    throw new Error('任务可引用知识详情返回数据与当前任务或项目不匹配')
  }
  const entry = res.entry
  if (!entry || entry.entryId !== entryId || entry.projectId !== expectedProjectId) {
    throw new Error('任务可引用知识详情返回条目异常')
  }
  if (
    entry.status !== 'active' ||
    entry.isCurrent !== true ||
    entry.revision !== expectedRevision ||
    entry.currentRevision !== expectedRevision
  ) {
    throw new Error('任务可引用知识条目已修订或已撤回，请重新检索后再查看')
  }
  return entry
}