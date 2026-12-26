import {
  sanitizeHostText,
  type CodeTaskImportInvoker,
} from './CodeTaskImportProtocol'

export const CODE_TASK_REVISION_REVIEW_OP = 'inspect_revisions'
export const CODE_TASK_REVISION_REVIEW_PAGE_SIZE = 4
export const CODE_TASK_REVISION_REVIEW_MAX_PAGE = 1000
export const CODE_TASK_REVISION_REVIEW_SCOPE = 'static_candidate_diff_only'

export type CodeTaskRevisionReviewInvoker = CodeTaskImportInvoker

export type CodeTaskRevisionReviewArgs = {
  request: {
    op: typeof CODE_TASK_REVISION_REVIEW_OP
    codeTaskId: string
    page: number
  }
}

export type RevisionReviewCurrent = {
  role: 'active'
  revisionId: number
  versionLabel: string
  active: true
  candidate: false
  verifiable: true
  fileCount: number
  totalBytes: number
  digestShort: string
}

export type RevisionReviewCandidate = {
  role: 'candidate'
  revisionId: number
  versionLabel: string
  active: false
  candidate: true
} & (
  | {
      verifiable: true
      fileCount: number
      totalBytes: number
      digestShort: string
      added: number
      deleted: number
      modified: number
    }
  | {
      verifiable: false
      fileCount: null
      totalBytes: null
      digestShort: null
      added: null
      deleted: null
      modified: null
    }
)

export type CodeTaskRevisionReviewPage = {
  codeTaskId: string
  scope: typeof CODE_TASK_REVISION_REVIEW_SCOPE
  reviewPassed: false
  runnable: false
  current: RevisionReviewCurrent
  candidates: RevisionReviewCandidate[]
  page: number
  pageSize: number
  totalCandidates: number
  totalPages: number
}

const CODE_TASK_ID_PATTERN = /^ct-[0-9a-f]{64}$/
const SHORT_DIGEST_PATTERN = /^[0-9a-f]{12}$/
const MAX_FILE_COUNT = 100_000
const MAX_TOTAL_BYTES = 1_000_000_000_000
const MAX_TOTAL_CANDIDATES = CODE_TASK_REVISION_REVIEW_MAX_PAGE * CODE_TASK_REVISION_REVIEW_PAGE_SIZE

const RESULT_KEYS = [
  'status',
  'codeTaskId',
  'scope',
  'reviewPassed',
  'runnable',
  'current',
  'candidates',
  'page',
  'pageSize',
  'totalCandidates',
  'totalPages',
] as const
const CURRENT_KEYS = [
  'role',
  'revisionId',
  'versionLabel',
  'active',
  'candidate',
  'verifiable',
  'fileCount',
  'totalBytes',
  'digestShort',
] as const
const CANDIDATE_KEYS = [
  ...CURRENT_KEYS,
  'added',
  'deleted',
  'modified',
] as const

type UnknownRecord = Record<string, unknown>

function asRecord(raw: unknown): UnknownRecord | null {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as UnknownRecord) : null
}

function hasExactKeys(record: UnknownRecord, keys: readonly string[]): boolean {
  const actual = Object.keys(record)
  if (actual.length !== keys.length) return false
  return keys.every(key => Object.prototype.hasOwnProperty.call(record, key))
}

function isValidCodeTaskId(value: unknown): value is string {
  return typeof value === 'string' && CODE_TASK_ID_PATTERN.test(value)
}

function readSafeInteger(raw: unknown, max: number): number | null {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 && raw <= max ? raw : null
}

function readRevisionId(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) return null
  return raw
}

function readLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = sanitizeHostText(raw, 120)
  return cleaned || null
}

function readShortDigest(raw: unknown): string | null {
  return typeof raw === 'string' && SHORT_DIGEST_PATTERN.test(raw) ? raw : null
}

export function codeTaskRevisionReviewArgs(
  codeTaskId: string,
  page: number
): CodeTaskRevisionReviewArgs {
  if (!isValidCodeTaskId(codeTaskId)) {
    throw new Error('invalid-code-task-id')
  }
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > CODE_TASK_REVISION_REVIEW_MAX_PAGE
  ) {
    throw new Error('invalid-revision-page')
  }
  return {
    request: {
      op: CODE_TASK_REVISION_REVIEW_OP,
      codeTaskId,
      page,
    },
  }
}

function parseCurrent(raw: unknown): RevisionReviewCurrent | null {
  const record = asRecord(raw)
  if (!record || !hasExactKeys(record, CURRENT_KEYS)) return null
  if (
    record.role !== 'active' ||
    record.active !== true ||
    record.candidate !== false ||
    record.verifiable !== true
  ) {
    return null
  }
  const revisionId = readRevisionId(record.revisionId)
  const versionLabel = readLabel(record.versionLabel)
  const fileCount = readSafeInteger(record.fileCount, MAX_FILE_COUNT)
  const totalBytes = readSafeInteger(record.totalBytes, MAX_TOTAL_BYTES)
  const digestShort = readShortDigest(record.digestShort)
  if (
    revisionId === null ||
    !versionLabel ||
    fileCount === null ||
    totalBytes === null ||
    digestShort === null
  ) {
    return null
  }
  return {
    role: 'active',
    revisionId,
    versionLabel,
    active: true,
    candidate: false,
    verifiable: true,
    fileCount,
    totalBytes,
    digestShort,
  }
}

function parseCandidate(raw: unknown): RevisionReviewCandidate | null {
  const record = asRecord(raw)
  if (!record || !hasExactKeys(record, CANDIDATE_KEYS)) return null
  if (
    record.role !== 'candidate' ||
    record.active !== false ||
    record.candidate !== true ||
    typeof record.verifiable !== 'boolean'
  ) {
    return null
  }
  const revisionId = readRevisionId(record.revisionId)
  const versionLabel = readLabel(record.versionLabel)
  if (revisionId === null || !versionLabel) return null
  if (!record.verifiable) {
    if (
      record.fileCount !== null ||
      record.totalBytes !== null ||
      record.digestShort !== null ||
      record.added !== null ||
      record.deleted !== null ||
      record.modified !== null
    ) {
      return null
    }
    return {
      role: 'candidate',
      revisionId,
      versionLabel,
      active: false,
      candidate: true,
      verifiable: false,
      fileCount: null,
      totalBytes: null,
      digestShort: null,
      added: null,
      deleted: null,
      modified: null,
    }
  }
  const fileCount = readSafeInteger(record.fileCount, MAX_FILE_COUNT)
  const totalBytes = readSafeInteger(record.totalBytes, MAX_TOTAL_BYTES)
  const digestShort = readShortDigest(record.digestShort)
  const added = readSafeInteger(record.added, MAX_FILE_COUNT)
  const deleted = readSafeInteger(record.deleted, MAX_FILE_COUNT)
  const modified = readSafeInteger(record.modified, MAX_FILE_COUNT)
  if (
    fileCount === null ||
    totalBytes === null ||
    digestShort === null ||
    added === null ||
    deleted === null ||
    modified === null
  ) {
    return null
  }
  return {
    role: 'candidate',
    revisionId,
    versionLabel,
    active: false,
    candidate: true,
    verifiable: true,
    fileCount,
    totalBytes,
    digestShort,
    added,
    deleted,
    modified,
  }
}

export function parseCodeTaskRevisionReview(
  raw: unknown,
  expectedCodeTaskId: string,
  expectedPage: number
): CodeTaskRevisionReviewPage | null {
  if (!isValidCodeTaskId(expectedCodeTaskId)) return null
  if (
    !Number.isSafeInteger(expectedPage) ||
    expectedPage < 1 ||
    expectedPage > CODE_TASK_REVISION_REVIEW_MAX_PAGE
  ) {
    return null
  }
  const record = asRecord(raw)
  if (!record || !hasExactKeys(record, RESULT_KEYS)) return null
  if (
    record.status !== 'ok' ||
    record.codeTaskId !== expectedCodeTaskId ||
    record.scope !== CODE_TASK_REVISION_REVIEW_SCOPE ||
    record.reviewPassed !== false ||
    record.runnable !== false
  ) {
    return null
  }
  const page = readRevisionId(record.page)
  const pageSize = readRevisionId(record.pageSize)
  const totalCandidates = readSafeInteger(record.totalCandidates, MAX_TOTAL_CANDIDATES)
  const totalPages = readSafeInteger(record.totalPages, CODE_TASK_REVISION_REVIEW_MAX_PAGE)
  if (
    page !== expectedPage ||
    pageSize !== CODE_TASK_REVISION_REVIEW_PAGE_SIZE ||
    totalCandidates === null ||
    totalPages === null
  ) {
    return null
  }
  const expectedTotalPages =
    totalCandidates === 0 ? 0 : Math.ceil(totalCandidates / CODE_TASK_REVISION_REVIEW_PAGE_SIZE)
  if (totalPages !== expectedTotalPages) return null
  if (totalCandidates === 0) {
    if (page !== 1) return null
  } else if (page > totalPages) {
    return null
  }
  const current = parseCurrent(record.current)
  if (!current) return null
  if (!Array.isArray(record.candidates) || record.candidates.length > CODE_TASK_REVISION_REVIEW_PAGE_SIZE) {
    return null
  }
  const expectedCount =
    totalCandidates === 0
      ? 0
      : Math.min(
          CODE_TASK_REVISION_REVIEW_PAGE_SIZE,
          totalCandidates - (page - 1) * CODE_TASK_REVISION_REVIEW_PAGE_SIZE
        )
  if (record.candidates.length !== expectedCount) return null
  const seenRevisionIds = new Set<number>([current.revisionId])
  const candidates: RevisionReviewCandidate[] = []
  for (const rawCandidate of record.candidates) {
    const candidate = parseCandidate(rawCandidate)
    if (!candidate || seenRevisionIds.has(candidate.revisionId)) return null
    seenRevisionIds.add(candidate.revisionId)
    candidates.push(candidate)
  }
  return {
    codeTaskId: expectedCodeTaskId,
    scope: CODE_TASK_REVISION_REVIEW_SCOPE,
    reviewPassed: false,
    runnable: false,
    current,
    candidates,
    page,
    pageSize,
    totalCandidates,
    totalPages,
  }
}

export function codeTaskRevisionReviewErrorMessage(caught: unknown): string {
  const raw =
    caught instanceof Error
      ? caught.message
      : typeof caught === 'string'
        ? caught
        : ''
  const code = sanitizeHostText(raw, 120)
  switch (code) {
    case 'invalid-code-task-id':
      return '这个代码任务的标识无效，未读取版本记录。'
    case 'revision-not-found':
      return '未找到这个代码任务的登记版本。'
    case 'invalid-revision-page':
      return '候选版本页码超出范围，请刷新后重试。'
    case 'revision-current-unverifiable':
      return '当前登记版本无法核验，未显示候选差异。'
    case 'registry-integrity-error':
      return '登记记录不一致，未显示候选差异。'
    case 'store-busy':
      return '本机任务库正忙，请稍后重试。'
    case 'store-unavailable':
    case 'storage-error':
      return '本机任务库暂不可用，请稍后重试。'
    case 'host-untrusted-source':
      return '当前窗口未通过校验，已拒绝这次查看请求。'
    case 'host-invalid-request':
      return '版本核对请求无效，未读取版本记录。'
    default:
      return '读取版本记录失败，请稍后重试。'
  }
}