import {validHttpUrl, validStrictDecimal} from './ordinary-quality-audit'

/**
 * Read-only field-shape summary over the two fixed projections already returned by compareSaved.
 * It never reads hosts, pages, history or original rows; counts only the user-selected compare fields.
 */

export const FIELD_PROFILE_MAX_ROWS = 7500
export const FIELD_PROFILE_MAX_SCHEMA_COLUMNS = 16
export const FIELD_PROFILE_MAX_KEYS = 8
export const FIELD_PROFILE_MAX_COMPARE_FIELDS = 32
export const FIELD_PROFILE_MAX_WORK_BYTES = 4 * 1024 * 1024
export const FIELD_PROFILE_BATCH_STATES = [
  'running',
  'paused',
  'completed',
  'stopped',
  'failed',
  'blocked',
] as const
const batchStateSet: ReadonlySet<string> = new Set(FIELD_PROFILE_BATCH_STATES)
const runIdPattern = /^[0-9a-f]{32}$/

export type FieldProfileCategory = 'missingColumn' | 'blank' | 'strictDecimal' | 'httpUrl' | 'otherText'
export const FIELD_PROFILE_CATEGORIES: readonly FieldProfileCategory[] = [
  'missingColumn',
  'blank',
  'strictDecimal',
  'httpUrl',
  'otherText',
]
export const FIELD_PROFILE_CATEGORY_LABELS: Readonly<Record<FieldProfileCategory, string>> = {
  missingColumn: '缺列',
  blank: '空白',
  strictDecimal: '严格十进制',
  httpUrl: 'HTTP(S) 网址',
  otherText: '其他文本',
}

export type FieldProfileCounts = Record<FieldProfileCategory, number>
export type FieldProfileRatios = Record<FieldProfileCategory, number | null>

export type FieldProfileBatchMeta = {id: string; state: string; rows: number}
export type FieldProfileMeta = {
  before: FieldProfileBatchMeta
  after: FieldProfileBatchMeta
  keys: readonly string[]
  compareFields: readonly string[]
  beforeColumns: readonly string[]
  afterColumns: readonly string[]
}
export type FieldProfileRow = Readonly<Record<string, string>>
export type FieldProfileInput = {
  meta: FieldProfileMeta
  beforeRows: readonly FieldProfileRow[]
  afterRows: readonly FieldProfileRow[]
}

export type FieldProfileSide = {
  schemaPresent: boolean
  denominator: number
  counts: FieldProfileCounts
  ratios: FieldProfileRatios
}

export type FieldProfileColumn = {
  field: string
  before: FieldProfileSide
  after: FieldProfileSide
  /** Absolute count difference (after - before); null when either fixed side has 0 rows. */
  delta: FieldProfileCounts | null
}

export type FieldProfileReport = {
  kind: 'ordinary-batch-field-profile'
  compareFields: string[]
  before: {id: string; state: string; through: number}
  after: {id: string; state: string; through: number}
  columns: FieldProfileColumn[]
}

function fail(message: string): never {
  throw Error(`${message}，未生成字段形态对照。`)
}

function emptyCounts(): FieldProfileCounts {
  return {missingColumn: 0, blank: 0, strictDecimal: 0, httpUrl: 0, otherText: 0}
}

function ratiosOf(counts: FieldProfileCounts, denominator: number): FieldProfileRatios {
  if (denominator === 0) {
    return {missingColumn: null, blank: null, strictDecimal: null, httpUrl: null, otherText: null}
  }
  return {
    missingColumn: counts.missingColumn / denominator,
    blank: counts.blank / denominator,
    strictDecimal: counts.strictDecimal / denominator,
    httpUrl: counts.httpUrl / denominator,
    otherText: counts.otherText / denominator,
  }
}

function deltaOf(before: FieldProfileCounts, after: FieldProfileCounts): FieldProfileCounts {
  return {
    missingColumn: after.missingColumn - before.missingColumn,
    blank: after.blank - before.blank,
    strictDecimal: after.strictDecimal - before.strictDecimal,
    httpUrl: after.httpUrl - before.httpUrl,
    otherText: after.otherText - before.otherText,
  }
}

function classify(raw: string): Exclude<FieldProfileCategory, 'missingColumn'> {
  if (raw.trim() === '') return 'blank'
  if (validStrictDecimal(raw)) return 'strictDecimal'
  if (validHttpUrl(raw)) return 'httpUrl'
  return 'otherText'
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

function asRecord(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(message)
  return value as Record<string, unknown>
}

function ownValue(record: Record<string, unknown>, key: string, message: string): unknown {
  if (!Object.hasOwn(record, key)) fail(message)
  return record[key]
}

function readBatchMeta(value: unknown, label: string): FieldProfileBatchMeta {
  const record = asRecord(value, `${label}批次快照无效`)
  const id = ownValue(record, 'id', `${label}批次快照无效`)
  const state = ownValue(record, 'state', `${label}批次快照无效`)
  const rows = ownValue(record, 'rows', `${label}批次快照无效`)
  if (typeof id !== 'string' || !runIdPattern.test(id)) fail(`${label}批次编号无效`)
  if (typeof state !== 'string' || !batchStateSet.has(state)) fail(`${label}批次状态无效`)
  if (typeof rows !== 'number' || !Number.isSafeInteger(rows) || rows < 0 || rows > FIELD_PROFILE_MAX_ROWS) {
    fail(`${label}固定条数无效或超过上限`)
  }
  return {id, state, rows}
}

function readColumns(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > FIELD_PROFILE_MAX_SCHEMA_COLUMNS) {
    fail(`${label}字段定义无效`)
  }
  const seen = new Set<string>()
  const columns: string[] = []
  for (const column of value) {
    if (typeof column !== 'string' || !column.trim() || seen.has(column)) fail(`${label}字段定义无效`)
    seen.add(column)
    columns.push(column)
  }
  return columns
}

function readFieldList(value: unknown, label: string, max: number): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > max) fail(`${label}无效`)
  const seen = new Set<string>()
  const fields: string[] = []
  for (const field of value) {
    if (typeof field !== 'string' || !field.trim() || seen.has(field)) fail(`${label}无效`)
    seen.add(field)
    fields.push(field)
  }
  return fields
}

function countSide(
  label: string,
  rows: readonly unknown[],
  rowCount: number,
  schemaSet: ReadonlySet<string>,
  compareFields: readonly string[],
  expectedKeys: ReadonlySet<string>,
  charge: (value: string) => void,
): {counts: FieldProfileCounts[]; present: boolean[]} {
  const counts = compareFields.map(() => emptyCounts())
  const present = compareFields.map(field => schemaSet.has(field))
  for (let index = 0; index < rows.length; index++) {
    const rawRow = rows[index]
    if (!rawRow || typeof rawRow !== 'object' || Array.isArray(rawRow)) fail(`${label}投影第 ${index + 1} 行无效`)
    const row = rawRow as Record<string, unknown>
    const ownKeys = Reflect.ownKeys(row)
    for (const key of ownKeys) {
      if (typeof key !== 'string' || !expectedKeys.has(key)) fail(`${label}投影第 ${index + 1} 行字段与字段定义不一致`)
      const value = row[key]
      if (typeof value !== 'string') fail(`${label}投影第 ${index + 1} 行字段值不是文本`)
      charge(value)
    }
    if (ownKeys.length !== expectedKeys.size) fail(`${label}投影第 ${index + 1} 行字段与字段定义不一致`)
    for (let i = 0; i < compareFields.length; i++) {
      if (!present[i]) continue
      const field = compareFields[i]!
      if (!Object.hasOwn(row, field)) fail(`${label}投影第 ${index + 1} 行缺少 schema 声明的字段`)
      const value = row[field]
      if (typeof value !== 'string') fail(`${label}投影第 ${index + 1} 行字段值不是文本`)
      counts[i]![classify(value)]++
    }
  }
  for (let i = 0; i < compareFields.length; i++) {
    const item = counts[i]!
    if (!present[i]) {
      item.missingColumn = rowCount
    } else if (item.missingColumn + item.blank + item.strictDecimal + item.httpUrl + item.otherText !== rowCount) {
      fail(`${label}投影计数与固定条数不一致`)
    }
  }
  return {counts, present}
}

/**
 * Builds the whole field-shape summary from the fixed comparison metadata and complete projections.
 * Throws on any inconsistent input; never returns a partial summary.
 */
export function buildOrdinaryBatchFieldProfile(input: FieldProfileInput): FieldProfileReport {
  const inputRecord = asRecord(input, '字段形态对照输入无效')
  const metaRecord = asRecord(ownValue(inputRecord, 'meta', '字段形态对照输入无效'), '字段形态对照输入无效')
  const beforeMeta = readBatchMeta(ownValue(metaRecord, 'before', '基准批次快照无效'), '基准')
  const afterMeta = readBatchMeta(ownValue(metaRecord, 'after', '当前批次快照无效'), '当前')
  if (beforeMeta.id === afterMeta.id) fail('基准与当前不能是同一批次')
  const beforeColumns = readColumns(ownValue(metaRecord, 'beforeColumns', '基准字段定义无效'), '基准')
  const afterColumns = readColumns(ownValue(metaRecord, 'afterColumns', '当前字段定义无效'), '当前')
  const keys = readFieldList(ownValue(metaRecord, 'keys', '匹配字段无效'), '匹配字段', FIELD_PROFILE_MAX_KEYS)
  const compareFields = readFieldList(
    ownValue(metaRecord, 'compareFields', '比较字段无效'),
    '比较字段',
    FIELD_PROFILE_MAX_COMPARE_FIELDS,
  )
  const keySet = new Set(keys)
  if (compareFields.some(field => keySet.has(field))) fail('匹配字段与比较字段重叠')
  const beforeColumnSet = new Set(beforeColumns)
  const afterColumnSet = new Set(afterColumns)
  if (keys.some(key => !beforeColumnSet.has(key) || !afterColumnSet.has(key))) fail('匹配字段不适用于两侧批次')
  if (compareFields.some(field => !beforeColumnSet.has(field) && !afterColumnSet.has(field))) {
    fail('比较字段不属于任一批次字段定义')
  }

  const beforeRows = ownValue(inputRecord, 'beforeRows', '基准投影记录无效')
  const afterRows = ownValue(inputRecord, 'afterRows', '当前投影记录无效')
  if (!Array.isArray(beforeRows)) fail('基准投影记录无效')
  if (!Array.isArray(afterRows)) fail('当前投影记录无效')
  if (beforeRows.length !== beforeMeta.rows) fail('基准投影行数与固定条数不一致')
  if (afterRows.length !== afterMeta.rows) fail('当前投影行数与固定条数不一致')

  const selected = [...keys, ...compareFields]
  const expectedBefore = new Set(selected.filter(field => beforeColumnSet.has(field)))
  const expectedAfter = new Set(selected.filter(field => afterColumnSet.has(field)))

  let workBytes = 0
  const charge = (value: string) => {
    workBytes += utf8Bytes(value) + 16
    if (workBytes > FIELD_PROFILE_MAX_WORK_BYTES) fail('两批所选字段超过 4 MiB 预算')
  }

  const beforeResult = countSide('基准', beforeRows, beforeMeta.rows, beforeColumnSet, compareFields, expectedBefore, charge)
  const afterResult = countSide('当前', afterRows, afterMeta.rows, afterColumnSet, compareFields, expectedAfter, charge)

  const columns: FieldProfileColumn[] = compareFields.map((field, index) => {
    const beforeCounts = beforeResult.counts[index]!
    const afterCounts = afterResult.counts[index]!
    return {
      field,
      before: {
        schemaPresent: beforeResult.present[index]!,
        denominator: beforeMeta.rows,
        counts: {...beforeCounts},
        ratios: ratiosOf(beforeCounts, beforeMeta.rows),
      },
      after: {
        schemaPresent: afterResult.present[index]!,
        denominator: afterMeta.rows,
        counts: {...afterCounts},
        ratios: ratiosOf(afterCounts, afterMeta.rows),
      },
      delta: beforeMeta.rows > 0 && afterMeta.rows > 0 ? deltaOf(beforeCounts, afterCounts) : null,
    }
  })

  return {
    kind: 'ordinary-batch-field-profile',
    compareFields: [...compareFields],
    before: {id: beforeMeta.id, state: beforeMeta.state, through: beforeMeta.rows},
    after: {id: afterMeta.id, state: afterMeta.state, through: afterMeta.rows},
    columns,
  }
}