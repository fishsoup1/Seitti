import {readOrdinaryPage, type OrdinaryDataHost, type OrdinaryPage} from './ordinary-data-reader'

/**
 * Read-only quality audit over one fixed committed ordinary snapshot.
 *
 * Unlike quality-and-llms.ts::reviewDatasetQuality (an in-memory smoke/helper review
 * that rounds ratios and guesses URL columns), this module only reads the fixed
 * committed snapshot through the existing validated page reader, uses explicit
 * field types / keys / thresholds, and reports exact counts without guessing.
 */

export const QUALITY_AUDIT_PAGE_SIZE = 200
export const QUALITY_AUDIT_MAX_WORK_BYTES = 4 * 1024 * 1024
export const QUALITY_AUDIT_MAX_EVIDENCE = 30
export const QUALITY_AUDIT_MAX_ROWS = 7500

const RUN_STATES = ['running', 'paused', 'completed', 'stopped', 'failed', 'blocked'] as const
export type QualityAuditRunState = (typeof RUN_STATES)[number]
export type QualityAuditFieldType = 'text' | 'strict-decimal' | 'http-url'
export type QualityAuditStatus = 'no-data' | 'meets-checks' | 'needs-review'
export type QualityAuditIssueCode = 'required-empty' | 'type-invalid' | 'empty-key' | 'duplicate-key'
export type QualityAuditFailedCheckCode =
  | 'required-empty'
  | 'type-invalid'
  | 'empty-key'
  | 'duplicate-key'
  | 'overall-empty-ratio'
  | 'field-empty-ratio'

export type QualityAuditHead = {
  id: string
  sourceTaskId: string
  columns: readonly string[]
  through: number
  state: QualityAuditRunState
  fetchUnit?: 'batch' | 'detail'
}

export type QualityAuditFieldRule = {
  column: string
  type: QualityAuditFieldType
}

export type QualityAuditThresholds = {
  maxEmptyRatio?: number
  fieldMaxEmptyRatio?: Readonly<Record<string, number>>
}

export type QualityAuditSpec = {
  fields: readonly QualityAuditFieldRule[]
  requiredFields?: readonly string[]
  uniqueKey?: readonly string[]
  thresholds?: QualityAuditThresholds
}

export type QualityAuditIssue = {
  /** 1-based row number inside the fixed committed snapshot. */
  row: number
  columns: string[]
  code: QualityAuditIssueCode
}

export type QualityAuditIssueEvidence = {
  limit: number
  total: number
  truncated: boolean
  items: QualityAuditIssue[]
}

export type QualityAuditColumnStat = {
  column: string
  emptyCount: number
  denominator: number
  emptyRatio: number | null
  type: QualityAuditFieldType | null
  required: boolean
  requiredEmptyCount: number
  typeInvalidCount: number
  emptyRatioThreshold: number | null
  emptyRatioThresholdExceeded: boolean
}

export type QualityAuditKeyStat = {
  columns: string[]
  emptyKeyRows: number
  duplicateExcessRows: number
}

export type QualityAuditFailedCheck = {
  code: QualityAuditFailedCheckCode
  column?: string
}

export type QualityAuditReport = {
  status: QualityAuditStatus
  runId: string
  owner: string
  runState: QualityAuditRunState
  snapshotKind: 'fixed-committed-snapshot'
  fixedThrough: number
  checkedRows: number
  targetCoverage: 'unknown'
  hostTotalAtEnd: number
  outsideFixedSnapshotRows: number
  overall: {
    totalCells: number
    emptyCells: number
    emptyRatio: number | null
    rowsWithNonEmptyField: number
    typeInvalidCells: number
    requiredEmptyCells: number
    maxEmptyRatio: number | null
    emptyRatioExceeded: boolean
  }
  columns: QualityAuditColumnStat[]
  uniqueKey: QualityAuditKeyStat | null
  failedChecks: QualityAuditFailedCheck[]
  evidence: QualityAuditIssueEvidence
  declared: {
    fields: Array<{column: string; type: QualityAuditFieldType}>
    requiredFields: string[]
    uniqueKey: string[]
  }
}

const OWNER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/
const RUN_ID_PATTERN = /^[a-f0-9]{32}$/
const STRICT_DECIMAL_PATTERN = /^[+-]?\d+(?:\.\d+)?$/
const HTTP_PREFIX_PATTERN = /^https?:\/\//i
const URL_FORBIDDEN_PATTERN = /[\s\u0000-\u001f\u007f\\]/

const BUDGET_ERROR = '审核数据超过 4 MiB 工作预算，未完成审核，未生成审核结果。'
const STALE_ERROR = '审核已失效，未生成审核结果。'
const SPEC_ERROR = '审核字段配置无效，未生成审核结果。'
const THRESHOLD_ERROR = '审核阈值配置无效，未生成审核结果。'

type NormalizedHead = {
  id: string
  sourceTaskId: string
  columns: string[]
  through: number
  state: QualityAuditRunState
  fetchUnit: 'batch' | 'detail' | undefined
}

type NormalizedSpec = {
  fields: Array<{column: string; type: QualityAuditFieldType}>
  fieldTypes: Map<string, QualityAuditFieldType>
  requiredFields: string[]
  requiredSet: Set<string>
  uniqueKey: string[]
  maxEmptyRatio: number | null
  fieldMaxEmptyRatio: Map<string, number>
}

function utf8Bytes(value: string): number {
  let bytes = 0
  for (let i = 0, n = value.length; i < n; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x7f) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < n) {
      const next = value.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i++
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

function ratioFraction(value: number): {num: bigint; den: bigint} {
  const text = String(value)
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(text)
  if (!match) throw Error(THRESHOLD_ERROR)
  const intPart = match[1]!
  const fracPart = match[2] ?? ''
  const exponent = Number(match[3] ?? '0') - fracPart.length
  let num = BigInt(intPart + fracPart)
  let den = 1n
  if (exponent >= 0) num *= 10n ** BigInt(exponent)
  else den = 10n ** BigInt(-exponent)
  return {num, den}
}

/** Exact count comparison against the decimal value of the configured threshold; never rounds the ratio. */
function ratioExceeds(count: number, denominator: number, threshold: number): boolean {
  const {num, den} = ratioFraction(threshold)
  return BigInt(count) * den > num * BigInt(denominator)
}

function parseThreshold(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw Error(THRESHOLD_ERROR)
  ratioFraction(value)
  return value
}

export function validStrictDecimal(value: string): boolean {
  if (!STRICT_DECIMAL_PATTERN.test(value)) return false
  // Reject digit strings that overflow to non-finite numbers (e.g. 400 nines).
  return Number.isFinite(Number(value))
}

export function validHttpUrl(value: string): boolean {
  if (!HTTP_PREFIX_PATTERN.test(value) || URL_FORBIDDEN_PATTERN.test(value)) return false
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (!parsed.hostname) return false
  if (parsed.username !== '' || parsed.password !== '') return false
  const afterScheme = value.slice(value.indexOf('://') + 3)
  const end = afterScheme.search(/[/?#]/)
  const authority = end === -1 ? afterScheme : afterScheme.slice(0, end)
  if (authority === '' || authority.includes('@')) return false
  return true
}

function validValue(type: QualityAuditFieldType, value: string): boolean {
  if (type === 'text') return true
  if (type === 'strict-decimal') return validStrictDecimal(value)
  return validHttpUrl(value)
}

function normalizeHead(raw: unknown, owner: string): NormalizedHead {
  if (typeof owner !== 'string' || !OWNER_PATTERN.test(owner)) throw Error('所选任务归属无效，未生成审核结果。')
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('固定快照头部无效，未生成审核结果。')
  const record = raw as Record<string, unknown>
  const id = record.id
  if (typeof id !== 'string' || !RUN_ID_PATTERN.test(id)) throw Error('固定快照的运行编号无效，未生成审核结果。')
  const sourceTaskId = record.sourceTaskId
  if (typeof sourceTaskId !== 'string' || sourceTaskId !== owner) throw Error('固定头部的任务归属与所选任务不一致，未生成审核结果。')
  const rawColumns = record.columns
  if (!Array.isArray(rawColumns) || rawColumns.length < 1 || rawColumns.length > 16) throw Error('固定快照的列定义无效，未生成审核结果。')
  const columns: string[] = []
  const seen = new Set<string>()
  for (const column of rawColumns) {
    if (typeof column !== 'string' || !column.trim() || seen.has(column)) throw Error('固定快照的列定义无效，未生成审核结果。')
    seen.add(column)
    columns.push(column)
  }
  const through = record.through
  if (typeof through !== 'number' || !Number.isSafeInteger(through) || through < 0 || through > QUALITY_AUDIT_MAX_ROWS) throw Error('固定快照的已入库范围无效，未生成审核结果。')
  const state = record.state
  if (state === 'draft') throw Error('草稿运行不进行质量审核，未生成审核结果。')
  if (typeof state !== 'string' || !(RUN_STATES as readonly string[]).includes(state)) throw Error('固定快照的运行状态无效，未生成审核结果。')
  const fetchUnit = record.fetchUnit
  if (fetchUnit !== undefined && fetchUnit !== 'batch' && fetchUnit !== 'detail') throw Error('固定快照的运行单位无效，未生成审核结果。')
  if (columns.length > (fetchUnit === 'detail' ? 16 : 12)) throw Error('固定快照的列定义无效，未生成审核结果。')
  return {id, sourceTaskId, columns, through, state: state as QualityAuditRunState, fetchUnit}
}

function normalizeSpec(raw: unknown, columns: string[]): NormalizedSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error(SPEC_ERROR)
  const record = raw as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key !== 'fields' && key !== 'requiredFields' && key !== 'uniqueKey' && key !== 'thresholds') throw Error(SPEC_ERROR)
  }
  const columnSet = new Set(columns)
  const rawFields = record.fields
  if (!Array.isArray(rawFields) || rawFields.length < 1 || rawFields.length > columns.length) throw Error(SPEC_ERROR)
  const fields: Array<{column: string; type: QualityAuditFieldType}> = []
  const fieldTypes = new Map<string, QualityAuditFieldType>()
  for (const item of rawFields) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw Error(SPEC_ERROR)
    const fieldRecord = item as Record<string, unknown>
    if (Object.keys(fieldRecord).some(key => key !== 'column' && key !== 'type')) throw Error(SPEC_ERROR)
    const column = fieldRecord.column
    const type = fieldRecord.type
    if (typeof column !== 'string' || !columnSet.has(column) || fieldTypes.has(column)) throw Error(SPEC_ERROR)
    if (type !== 'text' && type !== 'strict-decimal' && type !== 'http-url') throw Error(SPEC_ERROR)
    fields.push({column, type})
    fieldTypes.set(column, type)
  }

  const requiredFields: string[] = []
  const requiredSet = new Set<string>()
  const rawRequired = record.requiredFields
  if (rawRequired !== undefined) {
    if (!Array.isArray(rawRequired)) throw Error(SPEC_ERROR)
    for (const value of rawRequired) {
      if (typeof value !== 'string' || !columnSet.has(value) || !fieldTypes.has(value) || requiredSet.has(value)) throw Error(SPEC_ERROR)
      requiredSet.add(value)
      requiredFields.push(value)
    }
  }

  const uniqueKey: string[] = []
  const rawKey = record.uniqueKey
  if (rawKey !== undefined) {
    if (!Array.isArray(rawKey) || rawKey.length > 8) throw Error(SPEC_ERROR)
    const keySeen = new Set<string>()
    for (const value of rawKey) {
      if (typeof value !== 'string' || !columnSet.has(value) || keySeen.has(value)) throw Error(SPEC_ERROR)
      keySeen.add(value)
      uniqueKey.push(value)
    }
  }

  let maxEmptyRatio: number | null = null
  const fieldMaxEmptyRatio = new Map<string, number>()
  const rawThresholds = record.thresholds
  if (rawThresholds !== undefined) {
    if (!rawThresholds || typeof rawThresholds !== 'object' || Array.isArray(rawThresholds)) throw Error(THRESHOLD_ERROR)
    const thresholdRecord = rawThresholds as Record<string, unknown>
    for (const key of Object.keys(thresholdRecord)) {
      if (key !== 'maxEmptyRatio' && key !== 'fieldMaxEmptyRatio') throw Error(THRESHOLD_ERROR)
    }
    if (thresholdRecord.maxEmptyRatio !== undefined) maxEmptyRatio = parseThreshold(thresholdRecord.maxEmptyRatio)
    const rawFieldThresholds = thresholdRecord.fieldMaxEmptyRatio
    if (rawFieldThresholds !== undefined) {
      if (!rawFieldThresholds || typeof rawFieldThresholds !== 'object' || Array.isArray(rawFieldThresholds)) throw Error(THRESHOLD_ERROR)
      const mapRecord = rawFieldThresholds as Record<string, unknown>
      for (const column of Object.keys(mapRecord)) {
        if (!columnSet.has(column)) throw Error(THRESHOLD_ERROR)
        fieldMaxEmptyRatio.set(column, parseThreshold(mapRecord[column]))
      }
    }
  }

  return {fields, fieldTypes, requiredFields, requiredSet, uniqueKey, maxEmptyRatio, fieldMaxEmptyRatio}
}

function assertReceipt(page: OrdinaryPage, head: NormalizedHead, offset: number, firstName: string | null, lastTotal: number | null): string {
  if (typeof page.name !== 'string' || !page.name.trim()) throw Error('页回执缺少任务名称，未生成审核结果。')
  if (firstName !== null && page.name !== firstName) throw Error('任务名称在读取期间发生变化，未生成审核结果。')
  if (typeof page.state !== 'string' || !(RUN_STATES as readonly string[]).includes(page.state)) throw Error('页回执的运行状态无效，未生成审核结果。')
  if (page.state !== head.state) throw Error('运行状态与固定头部不一致，未生成审核结果。')
  if (page.fetchUnit !== head.fetchUnit) throw Error('运行单位回执与固定头部不一致，未生成审核结果。')
  if (page.sourceTaskId !== head.sourceTaskId) throw Error('页回执的任务归属不一致，未生成审核结果。')
  if (typeof page.total !== 'number' || !Number.isSafeInteger(page.total) || page.total < head.through) throw Error('页回执总数无效，未生成审核结果。')
  if (lastTotal !== null && page.total < lastTotal) throw Error('页回执总数在读取期间减少，未生成审核结果。')
  if (typeof page.pagesDone !== 'number' || !Number.isSafeInteger(page.pagesDone) || page.pagesDone < 0) throw Error('页回执完成进度无效，未生成审核结果。')
  if (typeof page.pageTotal !== 'number' || !Number.isSafeInteger(page.pageTotal) || page.pageTotal < 0) throw Error('页回执总页数无效，未生成审核结果。')
  if (page.offset !== offset) throw Error('页回执偏移不一致，未生成审核结果。')
  if (!Array.isArray(page.rows) || page.rows.length > QUALITY_AUDIT_PAGE_SIZE) throw Error('页回执行数超过页大小上限，未生成审核结果。')
  if (offset < head.through && page.next <= offset) throw Error('页回执没有向前推进，未生成审核结果。')
  if (page.next !== offset + page.rows.length) throw Error('页回执行数不一致，未生成审核结果。')
  if (page.next > head.through) throw Error('页回执超出固定快照，未生成审核结果。')
  return page.name
}

/**
 * Audits the fixed committed snapshot described by explicit, already-confirmed inputs.
 * - expectedOwner must match fixedHead.sourceTaskId; draft runs are refused.
 * - Only readOrdinaryPage (ordinary_task_action op=page) is called, always with fixedHead.through.
 * - Pages are read from offset 0 through fixedHead.through in pages of at most 200 rows.
 * - Throws on any invalid input/receipt/budget/stale callback; never returns a partial report.
 */
export async function auditOrdinarySnapshot(
  host: OrdinaryDataHost,
  expectedOwner: string,
  fixedHead: QualityAuditHead,
  spec: QualityAuditSpec,
  stillCurrent: () => boolean,
): Promise<QualityAuditReport> {
  if (typeof host !== 'function') throw Error('未连接本机宿主，未生成审核结果。')
  if (typeof stillCurrent !== 'function') throw Error(STALE_ERROR)
  const head = normalizeHead(fixedHead, expectedOwner)
  const config = normalizeSpec(spec, head.columns)

  const alive = () => {
    let ok = false
    try {
      ok = Boolean(stillCurrent())
    } catch {
      ok = false
    }
    if (!ok) throw Error(STALE_ERROR)
  }

  const colStats = new Map<string, {emptyCount: number; requiredEmptyCount: number; typeInvalidCount: number}>()
  for (const column of head.columns) colStats.set(column, {emptyCount: 0, requiredEmptyCount: 0, typeInvalidCount: 0})
  let checkedRows = 0
  let totalEmpty = 0
  let requiredEmptyTotal = 0
  let typeInvalidTotal = 0
  let rowsWithNonEmptyField = 0
  let emptyKeyRows = 0
  let duplicateExcessRows = 0
  const seenKeys = new Set<string>()
  const issueItems: QualityAuditIssue[] = []
  let issueTotal = 0
  let workBytes = 0
  const charge = (bytes: number) => {
    workBytes += bytes
    if (workBytes > QUALITY_AUDIT_MAX_WORK_BYTES) throw Error(BUDGET_ERROR)
  }
  const addIssue = (row: number, columns: string[], code: QualityAuditIssueCode) => {
    issueTotal++
    if (issueItems.length < QUALITY_AUDIT_MAX_EVIDENCE) issueItems.push({row, columns: [...columns], code})
  }
  for (const column of head.columns) charge(utf8Bytes(column) + 16)

  const processRow = (row: Record<string, string>, rowNumber: number) => {
    let rowHasValue = false
    for (const column of head.columns) {
      const value = row[column]
      if (typeof value !== 'string') throw Error('已入库字段或数据不完整，未生成审核结果。')
      charge(utf8Bytes(value) + 16)
      const empty = value.trim() === ''
      if (!empty) rowHasValue = true
      const stat = colStats.get(column)!
      if (empty) {
        stat.emptyCount++
        totalEmpty++
        if (config.requiredSet.has(column)) {
          stat.requiredEmptyCount++
          requiredEmptyTotal++
          addIssue(rowNumber, [column], 'required-empty')
        }
        continue
      }
      const type = config.fieldTypes.get(column)
      if (type !== undefined && !validValue(type, value)) {
        stat.typeInvalidCount++
        typeInvalidTotal++
        addIssue(rowNumber, [column], 'type-invalid')
      }
    }
    charge(32)
    if (rowHasValue) rowsWithNonEmptyField++
    if (config.uniqueKey.length > 0) {
      const keyValues: string[] = []
      let emptyKey = false
      for (const keyColumn of config.uniqueKey) {
        const value = row[keyColumn]
        if (typeof value !== 'string') throw Error('已入库字段或数据不完整，未生成审核结果。')
        if (value.trim() === '') emptyKey = true
        keyValues.push(value)
      }
      if (emptyKey) {
        emptyKeyRows++
        addIssue(rowNumber, config.uniqueKey, 'empty-key')
      } else {
        // Same convention as the ordinary store: raw values form the key; trim is only for emptiness.
        const key = JSON.stringify(keyValues)
        charge(utf8Bytes(key) + 16)
        if (seenKeys.has(key)) {
          duplicateExcessRows++
          addIssue(rowNumber, config.uniqueKey, 'duplicate-key')
        } else {
          seenKeys.add(key)
        }
      }
    }
  }

  let offset = 0
  let pagesRead = 0
  let firstName: string | null = null
  let lastTotal: number | null = null
  for (;;) {
    alive()
    const page = await readOrdinaryPage(host, head.id, offset, QUALITY_AUDIT_PAGE_SIZE, head.through, {sourceTaskId: head.sourceTaskId, columns: head.columns})
    alive()
    const pageName = assertReceipt(page, head, offset, firstName, lastTotal)
    if (firstName === null) firstName = pageName
    lastTotal = page.total
    for (const row of page.rows) {
      processRow(row, checkedRows + 1)
      checkedRows++
    }
    offset = page.next
    pagesRead++
    if (pagesRead > QUALITY_AUDIT_MAX_ROWS) throw Error('分页读取次数超过上限，未生成审核结果。')
    if (head.through === 0 || offset >= head.through) break
  }
  if (checkedRows !== head.through) throw Error('读取行数与固定快照不一致，未生成审核结果。')
  if (lastTotal === null) throw Error('页回执总数无效，未生成审核结果。')
  alive()

  const totalCells = checkedRows * head.columns.length
  const overallExceeded = checkedRows > 0 && config.maxEmptyRatio !== null && ratioExceeds(totalEmpty, totalCells, config.maxEmptyRatio)
  const columns: QualityAuditColumnStat[] = head.columns.map(column => {
    const stat = colStats.get(column)!
    const threshold = config.fieldMaxEmptyRatio.has(column) ? config.fieldMaxEmptyRatio.get(column)! : null
    const exceeded = checkedRows > 0 && threshold !== null && ratioExceeds(stat.emptyCount, checkedRows, threshold)
    return {
      column,
      emptyCount: stat.emptyCount,
      denominator: checkedRows,
      emptyRatio: checkedRows === 0 ? null : stat.emptyCount / checkedRows,
      type: config.fieldTypes.get(column) ?? null,
      required: config.requiredSet.has(column),
      requiredEmptyCount: stat.requiredEmptyCount,
      typeInvalidCount: stat.typeInvalidCount,
      emptyRatioThreshold: threshold,
      emptyRatioThresholdExceeded: exceeded,
    }
  })

  const failedChecks: QualityAuditFailedCheck[] = []
  if (checkedRows > 0) {
    for (const column of columns) if (column.requiredEmptyCount > 0) failedChecks.push({code: 'required-empty', column: column.column})
    for (const column of columns) if (column.typeInvalidCount > 0) failedChecks.push({code: 'type-invalid', column: column.column})
    if (config.uniqueKey.length > 0) {
      if (emptyKeyRows > 0) failedChecks.push({code: 'empty-key'})
      if (duplicateExcessRows > 0) failedChecks.push({code: 'duplicate-key'})
    }
    if (overallExceeded) failedChecks.push({code: 'overall-empty-ratio'})
    for (const column of columns) if (column.emptyRatioThresholdExceeded) failedChecks.push({code: 'field-empty-ratio', column: column.column})
  }
  const status: QualityAuditStatus = checkedRows === 0 ? 'no-data' : failedChecks.length > 0 ? 'needs-review' : 'meets-checks'

  const report: QualityAuditReport = {
    status,
    runId: head.id,
    owner: expectedOwner,
    runState: head.state,
    snapshotKind: 'fixed-committed-snapshot',
    fixedThrough: head.through,
    checkedRows,
    targetCoverage: 'unknown',
    hostTotalAtEnd: lastTotal,
    outsideFixedSnapshotRows: lastTotal - head.through,
    overall: {
      totalCells,
      emptyCells: totalEmpty,
      emptyRatio: checkedRows === 0 ? null : totalEmpty / totalCells,
      rowsWithNonEmptyField,
      typeInvalidCells: typeInvalidTotal,
      requiredEmptyCells: requiredEmptyTotal,
      maxEmptyRatio: config.maxEmptyRatio,
      emptyRatioExceeded: overallExceeded,
    },
    columns,
    uniqueKey: config.uniqueKey.length > 0 ? {columns: [...config.uniqueKey], emptyKeyRows, duplicateExcessRows} : null,
    failedChecks,
    evidence: {
      limit: QUALITY_AUDIT_MAX_EVIDENCE,
      total: issueTotal,
      truncated: issueTotal > QUALITY_AUDIT_MAX_EVIDENCE,
      items: issueItems,
    },
    declared: {
      fields: config.fields.map(field => ({column: field.column, type: field.type})),
      requiredFields: [...config.requiredFields],
      uniqueKey: [...config.uniqueKey],
    },
  }
  alive()
  return report
}