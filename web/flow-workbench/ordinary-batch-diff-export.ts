import type {BatchRow} from './batch-record-compare'

export const DIFF_EXPORT_SCHEMA_VERSION = '1'
export const DIFF_EXPORT_VALUE_PREFIX = 'value:'
export const DIFF_EXPORT_MAX_CELL_BYTES = 64 * 1024
/**
 * Budget for UTF-8 bytes of matrix text only: exported column names plus string cells.
 * This is not a final JSON file size cap; the saved JSON repeats keys per object and adds
 * quotes, escaping and formatting, so the file on disk can be larger.
 */
export const DIFF_EXPORT_MAX_MATRIX_TEXT_BYTES = 32 * 1024 * 1024
export const DIFF_EXPORT_MAX_ROWS = 100_000
export const DIFF_EXPORT_MAX_COLUMNS = 128

// Rust `char::is_control` rejects Unicode general category Cc, i.e. U+0000-U+001F and U+007F-U+009F.
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f-\u009f]/
const UTF8_ENCODER = new TextEncoder()
const UTF8_SCRATCH = new Uint8Array(DIFF_EXPORT_MAX_CELL_BYTES)

const META_COLUMNS = [
  'schemaVersion',
  'exportedAt',
  'beforeBatchId',
  'beforeBatchState',
  'beforeSnapshotRows',
  'afterBatchId',
  'afterBatchState',
  'afterSnapshotRows',
  'matchFields',
  'compareFields',
  'filter',
  'group',
  'label',
  'side',
  'sourceLine',
  'missingFields',
] as const

export type DiffExportBatchMeta = {id: string; state: string; rows: number}
export type DiffExportSourceRow = Record<string, string>
export type DiffExportPayload = {columns: string[]; rows: string[][]}

export type DiffExportInput = {
  before: DiffExportBatchMeta
  after: DiffExportBatchMeta
  keys: readonly string[]
  compareFields: readonly string[]
  selectedFields: readonly string[]
  filter: string
  items: readonly BatchRow[]
  beforeRows: readonly DiffExportSourceRow[]
  afterRows: readonly DiffExportSourceRow[]
  exportedAt: string
}

export type DiffExportResult = {
  payload: DiffExportPayload
  groupCount: number
  sourceRowCount: number
}

/**
 * JSON object keys may hold quotes/backslashes, but Rust's export validation rejects all
 * control characters in column names (`char::is_control`: U+0000-U+001F and U+007F-U+009F).
 * Escape backslashes first, then controls, so the mapping stays injective and a control-bearing
 * field name cannot collide with a literal backslash/`uXXXX` name.
 */
export function encodeDiffExportFieldName(field: string): string {
  return field
    .replace(/\\/g, '\\\\')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

export function diffExportValueColumn(field: string): string {
  return DIFF_EXPORT_VALUE_PREFIX + encodeDiffExportFieldName(field)
}

/**
 * Measures a cell with TextEncoder.encodeInto into the shared 64 KiB scratch buffer.
 * A buffer sized exactly at the limit means `read < length` iff the full UTF-8 value would
 * exceed 64 KiB, so oversized fields are rejected without encoding their remainder.
 */
function encodedCellBytes(text: string): number {
  const {read, written} = UTF8_ENCODER.encodeInto(text, UTF8_SCRATCH)
  if (read !== text.length) throw Error('单个导出单元格超过 64 KiB 上限，未导出。')
  return written
}

function encodedColumnBytes(text: string): number {
  let offset = 0
  let bytes = 0
  while (offset < text.length) {
    const {read, written} = UTF8_ENCODER.encodeInto(offset === 0 ? text : text.slice(offset), UTF8_SCRATCH)
    if (read === 0) throw Error('导出列名编码失败，未导出。')
    bytes += written
    offset += read
  }
  return bytes
}

function assertMeta(meta: DiffExportBatchMeta, side: string): void {
  if (!meta || typeof meta.id !== 'string' || !meta.id.trim() || typeof meta.state !== 'string' || !meta.state.trim() || !Number.isSafeInteger(meta.rows) || meta.rows < 0) {
    throw Error(`${side}批次快照无效，未导出。`)
  }
}

function assertFields(fields: readonly string[], label: string): void {
  if (fields.some(f => typeof f !== 'string' || !f.trim()) || new Set(fields).size !== fields.length) {
    throw Error(`${label}无效，未导出。`)
  }
}

export function buildOrdinaryBatchDiffExport(input: DiffExportInput): DiffExportResult {
  assertMeta(input.before, '基准')
  assertMeta(input.after, '当前')
  if (typeof input.exportedAt !== 'string' || !input.exportedAt.trim()) throw Error('导出时间无效，未导出。')
  if (typeof input.filter !== 'string') throw Error('筛选值无效，未导出。')
  assertFields(input.keys, '匹配字段')
  assertFields(input.compareFields, '比较字段')
  assertFields(input.selectedFields, '所选字段')
  if (!input.keys.length || !input.compareFields.length) throw Error('缺少匹配字段或比较字段，未导出。')

  const required = [...input.keys, ...input.compareFields]
  if (new Set(required).size !== required.length) throw Error('匹配字段与比较字段重叠，未导出。')
  const selected = new Set(input.selectedFields)
  if (input.selectedFields.length !== required.length || required.some(f => !selected.has(f))) {
    throw Error('所选字段与比较字段不一致，未导出。')
  }
  if (!Array.isArray(input.beforeRows) || input.beforeRows.length !== input.before.rows) {
    throw Error('基准批次快照行数不一致，未导出。')
  }
  if (!Array.isArray(input.afterRows) || input.afterRows.length !== input.after.rows) {
    throw Error('当前批次快照行数不一致，未导出。')
  }
  if (!Array.isArray(input.items) || !input.items.length) throw Error('没有可导出的差异结果。')

  const valueColumns = input.selectedFields.map(diffExportValueColumn)
  const columns = [...META_COLUMNS, ...valueColumns]
  if (columns.length > DIFF_EXPORT_MAX_COLUMNS) throw Error(`单次导出最多 ${DIFF_EXPORT_MAX_COLUMNS} 列。`)
  if (new Set(columns).size !== columns.length || columns.some(c => !c.trim() || CONTROL_CHAR_PATTERN.test(c))) {
    throw Error('导出列名无效或重复，未导出。')
  }

  let totalBytes = 0
  const countBytes = (text: string, cell: boolean): string => {
    const bytes = cell ? encodedCellBytes(text) : encodedColumnBytes(text)
    totalBytes += bytes
    if (totalBytes > DIFF_EXPORT_MAX_MATRIX_TEXT_BYTES) {
      throw Error('导出矩阵文本（列名与单元格的 UTF-8 字节）超过 32 MiB 预算；这是矩阵文本统计，不是最终 JSON 文件大小限制，请缩小筛选范围。')
    }
    return text
  }
  for (const column of columns) countBytes(column, false)

  const matchFields = JSON.stringify([...input.keys])
  const compareFields = JSON.stringify([...input.compareFields])
  const beforeRowsText = String(input.before.rows)
  const afterRowsText = String(input.after.rows)
  const rows: string[][] = []

  const readSource = (side: '基准' | '当前', sourceRows: readonly DiffExportSourceRow[], line: number): DiffExportSourceRow => {
    if (!Number.isSafeInteger(line) || line < 1 || line > sourceRows.length) throw Error(`${side}来源行号超出批次快照，未导出。`)
    const row = sourceRows[line - 1]
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw Error(`${side}来源行无效，未导出。`)
    return row
  }

  const append = (group: number, item: BatchRow, side: '基准' | '当前', line: number, sourceRows: readonly DiffExportSourceRow[]) => {
    if (rows.length >= DIFF_EXPORT_MAX_ROWS) throw Error(`单次导出超过最大行数上限 (${DIFF_EXPORT_MAX_ROWS})。`)
    const source = readSource(side, sourceRows, line)
    const values: string[] = []
    const missing: string[] = []
    for (const field of input.selectedFields) {
      if (Object.hasOwn(source, field)) {
        const value = source[field]
        if (typeof value !== 'string') throw Error(`${side}来源行字段值不是文本，未导出。`)
        values.push(value)
      } else {
        missing.push(field)
        values.push('')
      }
    }
    const meta = [
      DIFF_EXPORT_SCHEMA_VERSION,
      input.exportedAt,
      input.before.id,
      input.before.state,
      beforeRowsText,
      input.after.id,
      input.after.state,
      afterRowsText,
      matchFields,
      compareFields,
      input.filter,
      String(group),
      item.label,
      side,
      String(line),
      JSON.stringify(missing),
    ]
    const record = [...meta.map(cell => countBytes(cell, true)), ...values.map(cell => countBytes(cell, true))]
    rows.push(record)
  }

  input.items.forEach((item, index) => {
    if (!item || typeof item.label !== 'string' || !Array.isArray(item.before) || !Array.isArray(item.after) || item.before.length + item.after.length === 0) {
      throw Error('差异组数据无效，未导出。')
    }
    const group = index + 1
    for (const line of item.before) append(group, item, '基准', line, input.beforeRows)
    for (const line of item.after) append(group, item, '当前', line, input.afterRows)
  })

  if (!rows.length) throw Error('没有可导出的来源行。')
  return {
    payload: {columns, rows},
    groupCount: input.items.length,
    sourceRowCount: rows.length,
  }
}