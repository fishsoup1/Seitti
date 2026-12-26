export const CHECKPOINT_EVIDENCE_MAX_UNITS = 30
export const CHECKPOINT_EVIDENCE_MAX_ROWS = 7500

export const CHECKPOINT_FINDINGS = [
  'store-unavailable',
  'read-unavailable',
  'unknown-schema',
  'owner-unavailable',
  'unknown-state',
  'unknown-request',
  'page-budget-exceeded',
  'row-budget-exceeded',
  'next-out-of-range',
  'missing-page',
  'extra-page',
  'orphan-rows',
  'duplicate-page',
  'negative-page-index',
  'row-count-out-of-range',
  'row-count-mismatch',
  'row-sequence-invalid',
  'ledger-inconsistent',
] as const

export type CheckpointFinding = (typeof CHECKPOINT_FINDINGS)[number]

const FINDING_SET = new Set<string>(CHECKPOINT_FINDINGS)
const UNKNOWN_FINDING_SET = new Set<string>(CHECKPOINT_FINDINGS.slice(0, 8))
const INCONSISTENT_FINDING_SET = new Set<string>(CHECKPOINT_FINDINGS.slice(8))
const CHECKPOINT_ELIGIBLE_RUN_STATES = new Set<string>([
  'running',
  'paused',
  'stopped',
  'completed',
  'blocked',
  'failed',
])
const MAX_ROWS_PER_UNIT = 250

export const CHECKPOINT_FINDING_TEXT: Record<CheckpointFinding, string> = {
  'store-unavailable': '本机任务库当前不可用',
  'read-unavailable': '读取本机检查点记录失败',
  'unknown-schema': '本机任务库结构不受支持',
  'owner-unavailable': '当前运行记录没有可核验的任务归属',
  'unknown-state': '运行状态无法确认',
  'unknown-request': '运行请求状态无法确认',
  'page-budget-exceeded': '提交单元数量超过核验上限',
  'row-budget-exceeded': '记录行数超过核验上限',
  'next-out-of-range': '提交进度值超出可核验范围，无法确认应提交位置',
  'missing-page': '缺少应有的提交单元记录',
  'extra-page': '存在超出当前提交进度的提交单元记录',
  'orphan-rows': '存在找不到所属提交单元的行记录',
  'duplicate-page': '存在重复编号的提交单元',
  'negative-page-index': '存在负数编号的提交单元',
  'row-count-out-of-range': '提交单元声明的行数超出允许范围',
  'row-count-mismatch': '提交单元声明行数与实际记录行数不一致',
  'row-sequence-invalid': '提交单元内行序号不连续或重复',
  'ledger-inconsistent': '提交进度与提交单元账本不一致',
}

export const CHECKPOINT_FAILURE_TEXT = '未能核验检查点记录'
export const CHECKPOINT_DISCLAIMER = '本次核验只反映一个本机记录快照，不代表任务成功、授权有效或可以恢复'
export const CHECKPOINT_OWNER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/
export const CHECKPOINT_RUN_ID_PATTERN = /^[a-f0-9]{32}$/

export type CheckpointVerification = 'consistent' | 'inconsistent' | 'unknown'

export type CheckpointEvidenceReceipt = {
  scope: 'ordinary_checkpoint'
  version: 1
  runId: string
  owner: string
  verification: CheckpointVerification
  expectedCommitted: number | null
  verifiedPrefix: number | null
  observedUnits: number | null
  observedRows: number | null
  findings: CheckpointFinding[]
}

const RECEIPT_KEYS = [
  'scope',
  'version',
  'runId',
  'owner',
  'verification',
  'expectedCommitted',
  'verifiedPrefix',
  'observedUnits',
  'observedRows',
  'findings',
] as const

export function isCheckpointOwner(value: unknown): value is string {
  return typeof value === 'string' && CHECKPOINT_OWNER_PATTERN.test(value)
}

export function isCheckpointRunId(value: unknown): value is string {
  return typeof value === 'string' && CHECKPOINT_RUN_ID_PATTERN.test(value)
}

export function canRequestCheckpointEvidence(
  host: unknown,
  runId: unknown,
  owner: unknown,
  runOwner: unknown,
  runState: unknown,
): boolean {
  return (
    typeof host === 'function' &&
    isCheckpointRunId(runId) &&
    isCheckpointOwner(owner) &&
    runOwner === owner &&
    typeof runState === 'string' &&
    CHECKPOINT_ELIGIBLE_RUN_STATES.has(runState)
  )
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasExactReceiptKeys(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value)
  return (
    keys.length === RECEIPT_KEYS.length &&
    RECEIPT_KEYS.every(key => Object.prototype.hasOwnProperty.call(value, key))
  )
}

function isUnitCount(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= CHECKPOINT_EVIDENCE_MAX_UNITS
  )
}

function isRowCount(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= CHECKPOINT_EVIDENCE_MAX_ROWS
  )
}

function isNullableUnitCount(value: unknown): value is number | null {
  return value === null || isUnitCount(value)
}

function isNullableRowCount(value: unknown): value is number | null {
  return value === null || isRowCount(value)
}

function parseFindings(value: unknown): CheckpointFinding[] | null {
  if (!Array.isArray(value)) return null
  const out: CheckpointFinding[] = []
  const seen = new Set<string>()
  for (let i = 0; i < value.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, i)) return null
    const item: unknown = value[i]
    if (typeof item !== 'string' || !FINDING_SET.has(item) || seen.has(item)) return null
    seen.add(item)
    out.push(item as CheckpointFinding)
  }
  return out
}

export function parseCheckpointEvidenceReceipt(
  raw: unknown,
  expectedRunId: string,
  expectedOwner: string,
): CheckpointEvidenceReceipt | null {
  if (!isCheckpointRunId(expectedRunId) || !isCheckpointOwner(expectedOwner)) return null
  if (!isPlainRecord(raw) || !hasExactReceiptKeys(raw)) return null

  const scope = raw.scope
  const version = raw.version
  const runId = raw.runId
  const owner = raw.owner
  const verification = raw.verification
  const expectedCommitted = raw.expectedCommitted
  const verifiedPrefix = raw.verifiedPrefix
  const observedUnits = raw.observedUnits
  const observedRows = raw.observedRows

  if (
    scope !== 'ordinary_checkpoint' ||
    version !== 1 ||
    typeof runId !== 'string' ||
    runId !== expectedRunId ||
    typeof owner !== 'string' ||
    owner !== expectedOwner
  ) {
    return null
  }
  if (verification !== 'consistent' && verification !== 'inconsistent' && verification !== 'unknown') {
    return null
  }
  if (
    !isNullableUnitCount(expectedCommitted) ||
    !isNullableUnitCount(verifiedPrefix) ||
    !isNullableUnitCount(observedUnits) ||
    !isNullableRowCount(observedRows)
  ) {
    return null
  }

  const findings = parseFindings(raw.findings)
  if (!findings) return null

  if (verification === 'consistent') {
    if (findings.length !== 0) return null
    if (
      expectedCommitted === null ||
      verifiedPrefix === null ||
      observedUnits === null ||
      observedRows === null
    ) {
      return null
    }
    if (expectedCommitted !== verifiedPrefix || verifiedPrefix !== observedUnits) return null
    if (observedRows > MAX_ROWS_PER_UNIT * observedUnits) return null
  } else if (verification === 'unknown') {
    if (findings.length !== 1 || !findings.every(code => UNKNOWN_FINDING_SET.has(code))) return null
    if (
      expectedCommitted !== null ||
      verifiedPrefix !== null ||
      observedUnits !== null ||
      observedRows !== null
    ) {
      return null
    }
  } else {
    if (findings.length === 0 || !findings.every(code => INCONSISTENT_FINDING_SET.has(code))) {
      return null
    }
    if (observedUnits === null || observedRows === null) return null
    const hasNextOutOfRange = findings.includes('next-out-of-range')
    if (expectedCommitted === null || verifiedPrefix === null) {
      if (expectedCommitted !== null || verifiedPrefix !== null || !hasNextOutOfRange) return null
    } else if (
      hasNextOutOfRange ||
      verifiedPrefix > expectedCommitted ||
      verifiedPrefix > observedUnits
    ) {
      return null
    }
  }

  return {
    scope: 'ordinary_checkpoint',
    version: 1,
    runId,
    owner,
    verification,
    expectedCommitted,
    verifiedPrefix,
    observedUnits,
    observedRows,
    findings,
  }
}