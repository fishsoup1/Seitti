import { getAiSessionsState, subscribeAiSessions } from './ai-sessions'
import { getProjectFoldersState, subscribeProjectFolders } from './project-folders'
import {
  KNOWLEDGE_MAX_TOTAL,
  KNOWLEDGE_SEARCH_FIRST_LIMIT,
  KNOWLEDGE_SEARCH_PAGE_LIMIT,
  getKnowledgeEntry,
  invokeKnowledge,
  isKnowledgePageVersion,
  parseKnowledgeReferencePage,
  searchKnowledge,
  type KnowledgeEntryDetail,
  type KnowledgeEntrySummary,
  type KnowledgeInvokeHost,
  type KnowledgeReferencePage,
} from './project-knowledge-front'

export type { KnowledgeInvokeHost }

export type AiKnowledgeContext =
  | {
      status: 'no-session'
      sessionId: null
      projectId: null
      projectName: null
      projectUpdatedAt: null
      scopeKey: string
      message: string
    }
  | {
      status: 'unassigned'
      sessionId: string
      projectId: null
      projectName: null
      projectUpdatedAt: null
      scopeKey: string
      message: string
    }
  | {
      status: 'missing-project'
      sessionId: string
      projectId: string
      projectName: null
      projectUpdatedAt: null
      scopeKey: string
      message: string
    }
  | {
      status: 'ready'
      sessionId: string
      projectId: string
      projectName: string
      projectUpdatedAt: number
      scopeKey: string
      message: ''
    }

export class AiKnowledgeStaleError extends Error {
  constructor(message = '知识条目已修订或已撤回，请重新搜索后再查看。') {
    super(message)
    this.name = 'AiKnowledgeStaleError'
  }
}

export class AiKnowledgeScopeMismatchError extends Error {
  constructor(message = '项目知识返回不属于当前会话项目，已拒绝显示。') {
    super(message)
    this.name = 'AiKnowledgeScopeMismatchError'
  }
}

/**
 * Resolve the current AI session's explicit project only. Never fall back to
 * the global active project folder; never inspect session turns or names.
 */
export function getAiKnowledgeContext(): AiKnowledgeContext {
  const sessionsState = getAiSessionsState()
  const activeSessionId = sessionsState.activeSessionId
  const activeSession = activeSessionId
    ? sessionsState.sessions.find(session => session.id === activeSessionId) ?? null
    : null
  if (!activeSession) {
    return {
      status: 'no-session',
      sessionId: null,
      projectId: null,
      projectName: null,
      projectUpdatedAt: null,
      scopeKey: JSON.stringify(['no-session']),
      message: '当前 AI 会话尚未建立或未选择会话，暂不能查阅项目知识。',
    }
  }
  const sessionId = activeSession.id
  const projectId = activeSession.projectId
  if (!projectId) {
    return {
      status: 'unassigned',
      sessionId,
      projectId: null,
      projectName: null,
      projectUpdatedAt: null,
      scopeKey: JSON.stringify(['unassigned', sessionId]),
      message:
        '当前 AI 会话尚未归属项目，不会自动回退到全局活动项目。请先把该会话归属到真实现有项目后再查阅项目知识。',
    }
  }
  const foldersState = getProjectFoldersState()
  const folder = foldersState.folders.find(item => item.id === projectId) ?? null
  if (!folder) {
    return {
      status: 'missing-project',
      sessionId,
      projectId,
      projectName: null,
      projectUpdatedAt: null,
      scopeKey: JSON.stringify(['missing-project', sessionId, projectId]),
      message: `当前会话归属的项目不存在或已被删除（${projectId}），不会回退到其他项目。请先重新归属现有项目后再查阅。`,
    }
  }
  return {
    status: 'ready',
    sessionId,
    projectId: folder.id,
    projectName: folder.name,
    projectUpdatedAt: folder.updatedAt,
    scopeKey: JSON.stringify([
      'ready',
      sessionId,
      folder.id,
      folder.name,
      folder.updatedAt,
    ]),
    message: '',
  }
}

export function subscribeAiKnowledgeContext(
  listener: (context: AiKnowledgeContext) => void,
): () => void {
  let lastKey = getAiKnowledgeContext().scopeKey
  const notify = () => {
    const next = getAiKnowledgeContext()
    if (next.scopeKey === lastKey) return
    lastKey = next.scopeKey
    listener(next)
  }
  const unsubscribeSessions = subscribeAiSessions(notify)
  const unsubscribeFolders = subscribeProjectFolders(notify)
  return () => {
    unsubscribeSessions()
    unsubscribeFolders()
  }
}

export function validateAiKnowledgeSearchItems(
  items: unknown,
  expectedProjectId: string,
): KnowledgeEntrySummary[] {
  if (!Array.isArray(items)) {
    throw new Error('项目知识检索返回格式异常')
  }
  const validated: KnowledgeEntrySummary[] = []
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') {
      throw new Error('项目知识检索返回格式异常')
    }
    const item = raw as Partial<KnowledgeEntrySummary>
    if (item.projectId !== expectedProjectId) {
      throw new AiKnowledgeScopeMismatchError(
        '项目知识返回不属于当前会话项目，已拒绝显示。',
      )
    }
    if (item.status !== 'active') {
      throw new AiKnowledgeStaleError(
        '项目知识返回包含非当前有效版本，请重新搜索后再查看。',
      )
    }
    if (
      typeof item.entryId !== 'string' ||
      !item.entryId.trim() ||
      typeof item.revision !== 'number' ||
      !Number.isInteger(item.revision) ||
      item.revision < 1
    ) {
      throw new Error('项目知识条目编号或修订信息无效，已拒绝显示。')
    }
    validated.push(item as KnowledgeEntrySummary)
  }
  return validated
}

export async function searchAiProjectKnowledge(
  invokeHost: KnowledgeInvokeHost | undefined,
  projectId: string,
  query: string,
): Promise<KnowledgeEntrySummary[]> {
  const items = await searchKnowledge(invokeHost, projectId, query, 20)
  return validateAiKnowledgeSearchItems(items, projectId)
}

export type AiKnowledgeSummaryPage = KnowledgeReferencePage & {
  projectId: string
  query: string
}

/**
 * One explicit page for the AI panel: first page keeps legacy payload
 * { projectId, query, limit: 20 }; follow-up pages send limit: 50 with offset/pageVersion.
 * Never auto-pages and never reads entry bodies/history.
 */
export async function fetchAiProjectKnowledgePage(
  invokeHost: KnowledgeInvokeHost | undefined,
  projectId: string,
  query: string,
  options: {
    offset?: number
    pageVersion?: string
    expectedTotal?: number
  } = {},
): Promise<AiKnowledgeSummaryPage> {
  const keyword = query.trim()
  if (!keyword) throw new Error('检索项目知识需要非空关键词')
  const offset = options.offset ?? 0
  const limit = offset === 0 ? KNOWLEDGE_SEARCH_FIRST_LIMIT : KNOWLEDGE_SEARCH_PAGE_LIMIT
  if (!Number.isInteger(offset) || offset < 0 || offset >= KNOWLEDGE_MAX_TOTAL) {
    throw new Error('知识检索后页 offset 超出 0-199 整数范围')
  }
  const payload: Record<string, unknown> = { projectId, query: keyword, limit }
  if (offset > 0) {
    if (!isKnowledgePageVersion(options.pageVersion)) {
      throw new Error('搜索后页请求必须携带首页返回的有效 pageVersion')
    }
    payload.offset = offset
    payload.pageVersion = options.pageVersion
  }

  const raw = await invokeKnowledge<unknown>(invokeHost, 'knowledge_search', payload)
  // Validate domain item invariants first so stale/cross-project item errors keep domain messages.
  validateAiKnowledgeSearchItems(
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>).items : undefined,
    projectId,
  )
  const page = parseKnowledgeReferencePage(raw, {
    projectId,
    query: keyword,
    offset,
    limit,
    pageVersion: offset > 0 ? options.pageVersion : undefined,
    expectedTotal: options.expectedTotal,
  })
  const items = validateAiKnowledgeSearchItems(page.items, projectId)
  return { ...page, items, projectId, query: keyword }
}

export async function readAiProjectKnowledgeDetail(
  invokeHost: KnowledgeInvokeHost | undefined,
  projectId: string,
  expected: Pick<KnowledgeEntrySummary, 'entryId' | 'revision'>,
): Promise<KnowledgeEntryDetail> {
  const detail = await getKnowledgeEntry(invokeHost, projectId, expected.entryId)
  if (detail.projectId !== projectId || detail.entryId !== expected.entryId) {
    throw new AiKnowledgeScopeMismatchError(
      '项目知识详情与当前项目或条目不匹配，已拒绝显示。',
    )
  }
  if (
    detail.status !== 'active' ||
    detail.isCurrent !== true ||
    detail.revision !== expected.revision ||
    detail.currentRevision !== expected.revision
  ) {
    throw new AiKnowledgeStaleError()
  }
  return detail
}