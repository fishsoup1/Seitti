import {
  KNOWLEDGE_MAX_TOTAL,
  KNOWLEDGE_SEARCH_FIRST_LIMIT,
  KNOWLEDGE_SEARCH_PAGE_LIMIT,
  getTaskKnowledgeEntry,
  invokeKnowledge,
  isKnowledgePageVersion,
  knowledgeErrorMessage,
  parseKnowledgeReferencePage,
  type KnowledgeEntryDetail,
  type KnowledgeEntrySummary,
  type KnowledgeInvokeHost,
  type KnowledgeReferencePage,
  type KnowledgeTaskKnowledge,
} from './project-knowledge-front'

export type TaskKnowledgeLoadResult =
  | { kind: 'linked'; knowledge: KnowledgeTaskKnowledge }
  | { kind: 'unlinked'; message: string }
  | { kind: 'other-project'; message: string }
  | { kind: 'scope-unregistered'; message: string }
  | { kind: 'task-unavailable'; message: string }
  | { kind: 'error'; message: string }

export class TaskKnowledgeStaleError extends Error {
  constructor(message = '任务关联或知识条目状态已变化，请重新查询后再查看。') {
    super(message)
    this.name = 'TaskKnowledgeStaleError'
  }
}

export class TaskKnowledgeScopeError extends Error {
  constructor(message = '任务可引用知识返回与当前任务或项目不匹配，已拒绝显示。') {
    super(message)
    this.name = 'TaskKnowledgeScopeError'
  }
}

export function validateTaskKnowledgeItems(
  items: unknown,
  expectedProjectId: string,
): KnowledgeEntrySummary[] {
  if (!Array.isArray(items)) {
    throw new Error('任务可引用知识返回格式异常')
  }
  const validated: KnowledgeEntrySummary[] = []
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') {
      throw new Error('任务可引用知识返回格式异常')
    }
    const item = raw as Partial<KnowledgeEntrySummary>
    if (item.projectId !== expectedProjectId) {
      throw new TaskKnowledgeScopeError('任务可引用知识返回不属于当前项目，已拒绝显示。')
    }
    if (item.status !== 'active') {
      throw new TaskKnowledgeStaleError('任务可引用知识包含非当前有效版本，请重新查询。')
    }
    if (
      typeof item.entryId !== 'string' ||
      !item.entryId.trim() ||
      typeof item.revision !== 'number' ||
      !Number.isInteger(item.revision) ||
      item.revision < 1
    ) {
      throw new Error('任务可引用知识条目编号或修订信息无效，已拒绝显示。')
    }
    validated.push(item as KnowledgeEntrySummary)
  }
  return validated
}

export function classifyTaskKnowledgeError(message: string): TaskKnowledgeNonLinkedResult {
  if (
    message.includes('范围尚未登记') ||
    message.includes('范围未登记或未启用') ||
    message.includes('尚未关联项目知识范围')
  ) {
    return { kind: 'scope-unregistered', message }
  }
  if (message.includes('任务已在回收站')) {
    return { kind: 'task-unavailable', message }
  }
  if (message.includes('任务不存在') || message.includes('任务库不可用')) {
    return { kind: 'task-unavailable', message }
  }
  if (message.includes('关联的项目与当前选择不一致') || message.includes('跨项目')) {
    return { kind: 'other-project', message }
  }
  if (message.includes('尚未关联项目')) {
    return { kind: 'unlinked', message }
  }
  return { kind: 'error', message }
}

export type TaskKnowledgeReferencePage = KnowledgeReferencePage & {
  taskId: string
  taskName: string
  projectId: string
  expectedProjectId: string
  query: string
}

type TaskKnowledgeNonLinkedResult =
  | { kind: 'unlinked'; message: string }
  | { kind: 'other-project'; message: string }
  | { kind: 'scope-unregistered'; message: string }
  | { kind: 'task-unavailable'; message: string }
  | { kind: 'error'; message: string }

export type TaskKnowledgePageLoadResult =
  | { kind: 'linked'; page: TaskKnowledgeReferencePage }
  | TaskKnowledgeNonLinkedResult

/**
 * Reads exactly one task-bound summary page via knowledge_task_knowledge.
 * First page preserves legacy payload (taskId + expectedProjectId + non-empty query,
 * never limit). Follow-up pages send limit: 50, offset = presented count and first-page
 * pageVersion. Domain envelope/query/pageVersion/total/ID/active/revision checks are strict.
 */
export async function fetchTaskKnowledgePage(
  invokeHost: KnowledgeInvokeHost | undefined,
  taskId: string,
  expectedProjectId: string,
  query = '',
  options: {
    offset?: number
    pageVersion?: string
    expectedTotal?: number
  } = {},
): Promise<TaskKnowledgePageLoadResult> {
  if (!invokeHost) {
    return {
      kind: 'error',
      message: '离线预览不可用：未连接本机桌面宿主，无法查询任务项目知识。',
    }
  }
  const taskIdAt = taskId.trim()
  const keyword = query.trim()
  const offset = options.offset ?? 0
  const limit = offset === 0 ? KNOWLEDGE_SEARCH_FIRST_LIMIT : KNOWLEDGE_SEARCH_PAGE_LIMIT
  if (!taskIdAt || !expectedProjectId) {
    return { kind: 'error', message: '任务知识查询缺少有效 taskId 或 expectedProjectId。' }
  }
  if (!Number.isInteger(offset) || offset < 0 || offset >= KNOWLEDGE_MAX_TOTAL) {
    return { kind: 'error', message: '任务知识后页 offset 超出 0-199 整数范围，请重新查询。' }
  }

  const payload: Record<string, unknown> = {
    taskId: taskIdAt,
    expectedProjectId,
  }
  if (keyword) payload.query = keyword
  if (offset > 0) {
    if (!isKnowledgePageVersion(options.pageVersion)) {
      return {
        kind: 'error',
        message: '任务知识后页请求必须携带首页有效 pageVersion，请重新查询首页。',
      }
    }
    payload.limit = limit
    payload.offset = offset
    payload.pageVersion = options.pageVersion
  }

  let raw: unknown
  try {
    raw = await invokeKnowledge(invokeHost, 'knowledge_task_knowledge', payload)
  } catch (error) {
    const message = knowledgeErrorMessage(error)
    if (message.includes('不匹配')) return { kind: 'error', message }
    return classifyTaskKnowledgeError(message)
  }

  // Protocol/receipt validation failures are never reclassified as link/scope states;
  // callers must clear prior pages and require an explicit fresh query.
  try {
    const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
    if (!record) throw new Error('任务可引用知识回执格式异常（必须为对象）')
    validateTaskKnowledgeItems(record.items, expectedProjectId)
    const page = parseKnowledgeReferencePage(record, {
      projectId: expectedProjectId,
      query: keyword,
      offset,
      limit,
      pageVersion: offset > 0 ? options.pageVersion : undefined,
      expectedTotal: options.expectedTotal,
      task: { taskId: taskIdAt, expectedProjectId },
    })
    const items = validateTaskKnowledgeItems(page.items, expectedProjectId)
    const taskName = typeof record.taskName === 'string' && record.taskName ? record.taskName : taskIdAt
    return {
      kind: 'linked',
      page: {
        ...page,
        items,
        taskId: taskIdAt,
        taskName,
        projectId: expectedProjectId,
        expectedProjectId,
        query: keyword,
      },
    }
  } catch (error) {
    return { kind: 'error', message: knowledgeErrorMessage(error) }
  }
}

export async function fetchTaskKnowledge(
  invokeHost: KnowledgeInvokeHost | undefined,
  taskId: string,
  expectedProjectId: string,
  query = '',
): Promise<TaskKnowledgeLoadResult> {
  const result = await fetchTaskKnowledgePage(invokeHost, taskId, expectedProjectId, query)
  if (result.kind !== 'linked') return result
  const { page } = result
  const items = validateTaskKnowledgeItems(page.items, expectedProjectId)
  const total = page.paginated
    ? (page.total ?? items.length)
    : (page.legacyTotal ?? items.length)
  const knowledge: KnowledgeTaskKnowledge = {
    taskId: page.taskId,
    taskName: page.taskName,
    projectId: expectedProjectId,
    total,
    items,
  }
  return { kind: 'linked', knowledge }
}

export async function fetchTaskKnowledgeDetail(
  invokeHost: KnowledgeInvokeHost | undefined,
  taskId: string,
  expectedProjectId: string,
  expected: Pick<KnowledgeEntrySummary, 'entryId' | 'revision'>,
): Promise<KnowledgeEntryDetail> {
  if (!invokeHost) {
    throw new Error('离线预览不可用：未连接本机桌面宿主，无法查询任务项目知识。')
  }
  let entry: KnowledgeEntryDetail
  try {
    entry = await getTaskKnowledgeEntry(
      invokeHost,
      taskId,
      expectedProjectId,
      expected.entryId,
      expected.revision,
    )
  } catch (error) {
    const message = knowledgeErrorMessage(error)
    if (
      message.includes('已修订或已撤回') ||
      message.includes('已撤回') ||
      message.includes('版本已变化') ||
      message.includes('不存在')
    ) {
      throw new TaskKnowledgeStaleError(message)
    }
    if (message.includes('不匹配') || message.includes('异常')) {
      throw new TaskKnowledgeScopeError(message)
    }
    throw error
  }
  if (entry.projectId !== expectedProjectId || entry.entryId !== expected.entryId) {
    throw new TaskKnowledgeScopeError()
  }
  if (
    entry.status !== 'active' ||
    entry.isCurrent !== true ||
    entry.revision !== expected.revision ||
    entry.currentRevision !== expected.revision
  ) {
    throw new TaskKnowledgeStaleError()
  }
  return entry
}