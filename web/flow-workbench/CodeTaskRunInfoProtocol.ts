import {
  CODE_TASK_IMPORT_COMMAND,
  sanitizeHostText,
  type CodeTaskImportInvoker,
} from './CodeTaskImportProtocol'

export const CODE_TASK_RUN_INFO_COMMAND = CODE_TASK_IMPORT_COMMAND
export const CODE_TASK_RUN_INFO_OP = 'inspect_run_access'

export type CodeTaskRunInfoInvoker = CodeTaskImportInvoker

/**
 * Closed review states for the read-only run-conditions dialog.
 * `not_registered` only means the current registered version was not found;
 * it says nothing about whether any run history exists.
 */
export type CodeTaskContentReviewState =
  | 'not_registered'
  | 'not_reviewed'
  | 'archive_integrity_failed'
  | 'reviewed'

export type CodeTaskRunInfo = {
  codeTaskId: string
  contentReview: {
    state: CodeTaskContentReviewState
    passed: boolean
    versionLabel?: string
    licenseScope?: string
  }
  executor: {
    trustedRuntimeAvailable: boolean
    executorAvailable: boolean
    interpreterAvailable: boolean
    blocker: string
  }
  actions: {
    run: boolean
    pause: boolean
    resume: boolean
    stop: boolean
  }
}

export type CodeTaskRunInfoArgs = {
  request: { op: typeof CODE_TASK_RUN_INFO_OP; codeTaskId: string }
}

const CODE_TASK_ID_PATTERN = /^ct-[0-9a-f]{64}$/
const REVIEW_STATES: readonly CodeTaskContentReviewState[] = [
  'not_registered',
  'not_reviewed',
  'archive_integrity_failed',
  'reviewed',
]
const BLOCKER_PATTERN = /^[a-z][a-z0-9_]{0,63}$/

/** Natural, user-facing reason per closed review state. */
export const CODE_RUN_REVIEW_REASON: Record<CodeTaskContentReviewState, string> = {
  not_registered: '未找到登记版本',
  not_reviewed: '这个版本尚未审核',
  archive_integrity_failed: '归档文件与登记记录不一致',
  reviewed: '当前版本已通过审核',
}

export function isValidCodeTaskId(value: unknown): value is string {
  return typeof value === 'string' && CODE_TASK_ID_PATTERN.test(value)
}

/**
 * Only the opaque codeTaskId is requestable. Caller-supplied paths, source,
 * commands, grants, modes, run ids or ordinary task ids never enter this DTO.
 */
export function codeTaskRunInfoArgs(codeTaskId: string): CodeTaskRunInfoArgs {
  if (!isValidCodeTaskId(codeTaskId)) {
    throw new Error('代码任务标识无效，未发送运行条件检查请求。')
  }
  return { request: { op: CODE_TASK_RUN_INFO_OP, codeTaskId } }
}

/** Truthfully name only the missing trusted runtime parts; never imply a run entry. */
export function describeRuntimeGaps(executor: CodeTaskRunInfo['executor']): string {
  const missingExecutor = !executor.trustedRuntimeAvailable || !executor.executorAvailable
  const missingInterpreter = !executor.interpreterAvailable
  if (missingExecutor && missingInterpreter) return '缺少已验证的离线执行器和 Python 解释器'
  if (missingExecutor) return '缺少已验证的离线执行器'
  if (missingInterpreter) return '缺少 Python 解释器'
  return '未发现缺项'
}

function asRecord(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record)
  return actual.length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(record, key))
}

function optionalSafeText(raw: unknown, maxLength: number): string | undefined | null {
  if (typeof raw !== 'string') return null
  const clean = sanitizeHostText(raw, maxLength)
  return clean || null
}

/**
 * Strict parser for the minimal read-only DTO. Unknown keys (including any
 * path, source, digest, token, grant, progress or log field added by mistake)
 * make the whole result fail closed instead of being rendered. In this phase
 * every action flag must be false: any truthy action value fails closed too.
 */
export function parseCodeTaskRunInfo(
  raw: unknown,
  expectedCodeTaskId: string
): CodeTaskRunInfo | null {
  const obj = asRecord(raw)
  if (!obj || !hasExactKeys(obj, ['status', 'codeTaskId', 'contentReview', 'executor', 'actions'])) {
    return null
  }
  if (obj.status !== 'ok') return null
  if (!isValidCodeTaskId(obj.codeTaskId) || obj.codeTaskId !== expectedCodeTaskId) return null

  const review = asRecord(obj.contentReview)
  if (!review) return null
  const reviewKeys = Object.keys(review)
  const allowedReviewKeys = new Set(['state', 'passed', 'versionLabel', 'licenseScope'])
  if (!reviewKeys.every(key => allowedReviewKeys.has(key))) return null
  if (!Object.prototype.hasOwnProperty.call(review, 'state') || !Object.prototype.hasOwnProperty.call(review, 'passed')) {
    return null
  }
  const state =
    typeof review.state === 'string' && (REVIEW_STATES as readonly string[]).includes(review.state)
      ? (review.state as CodeTaskContentReviewState)
      : null
  if (!state) return null
  if (typeof review.passed !== 'boolean' || review.passed !== (state === 'reviewed')) return null

  const parsedReview: CodeTaskRunInfo['contentReview'] = { state, passed: review.passed }
  if (Object.prototype.hasOwnProperty.call(review, 'versionLabel')) {
    if (state === 'not_registered') return null
    const versionLabel = optionalSafeText(review.versionLabel, 120)
    if (!versionLabel) return null
    parsedReview.versionLabel = versionLabel
  }
  if (Object.prototype.hasOwnProperty.call(review, 'licenseScope')) {
    const licenseScope = optionalSafeText(review.licenseScope, 200)
    if (!licenseScope) return null
    parsedReview.licenseScope = licenseScope
  }

  const executor = asRecord(obj.executor)
  if (!executor) return null
  if (
    !hasExactKeys(executor, [
      'trustedRuntimeAvailable',
      'executorAvailable',
      'interpreterAvailable',
      'blocker',
    ])
  ) {
    return null
  }
  if (
    typeof executor.trustedRuntimeAvailable !== 'boolean' ||
    typeof executor.executorAvailable !== 'boolean' ||
    typeof executor.interpreterAvailable !== 'boolean' ||
    typeof executor.blocker !== 'string' ||
    !BLOCKER_PATTERN.test(executor.blocker)
  ) {
    return null
  }

  const actions = asRecord(obj.actions)
  if (!actions || !hasExactKeys(actions, ['run', 'pause', 'resume', 'stop'])) return null
  if (
    typeof actions.run !== 'boolean' ||
    typeof actions.pause !== 'boolean' ||
    typeof actions.resume !== 'boolean' ||
    typeof actions.stop !== 'boolean'
  ) {
    return null
  }
  if (actions.run || actions.pause || actions.resume || actions.stop) {
    return null
  }

  return {
    codeTaskId: obj.codeTaskId,
    contentReview: parsedReview,
    executor: {
      trustedRuntimeAvailable: executor.trustedRuntimeAvailable,
      executorAvailable: executor.executorAvailable,
      interpreterAvailable: executor.interpreterAvailable,
      blocker: executor.blocker,
    },
    actions: {
      run: actions.run,
      pause: actions.pause,
      resume: actions.resume,
      stop: actions.stop,
    },
  }
}