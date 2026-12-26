import {createContext} from 'react'
import type {OrdinaryDataHost,OrdinaryPage} from './ordinary-data-reader'
import type {QualityAuditReport} from './ordinary-quality-audit'
import {sameColumnOrder,sameSnapshotBinding,type OrdinarySnapshotBinding} from './ordinary-quality-row-location'

export const AUDIT_RETURN_LABEL = '返回本次审核'
export const AUDIT_RETURN_NOTICE = '本次审核时的报告，状态和入库总数为审核时记录；如需最新请刷新并重新审核'
export const AUDIT_RETURN_MAX_THROUGH = 7500

export type AuditConfigFieldSnapshot = Readonly<{
  column: string
  type: 'text' | 'strict-decimal' | 'http-url' | ''
  required: boolean
  keyColumn: boolean
  threshold: string
}>

export type AuditConfigSnapshot = Readonly<{
  overallThreshold: string
  fields: readonly AuditConfigFieldSnapshot[]
}>

export type AuditReturnCandidate = Readonly<{
  binding: OrdinarySnapshotBinding
  report: QualityAuditReport
  config: AuditConfigSnapshot
}>

export type SavedAuditReturn = Readonly<{
  token: symbol
  host: OrdinaryDataHost
  binding: OrdinarySnapshotBinding
  report: QualityAuditReport
  config: AuditConfigSnapshot
}>

export type AuditReturnRequest = Readonly<{
  token: symbol
  record: SavedAuditReturn
}>

export type OrdinaryAuditReturnContextValue = {
  request: AuditReturnRequest | null
  consumeRequest: (token: symbol) => void
  invalidate: () => void
}

export const OrdinaryAuditReturnContext = createContext<OrdinaryAuditReturnContextValue | null>(null)

const RUN_ID_PATTERN = /^[a-f0-9]{32}$/
const OWNER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/
const RUN_STATES = new Set(['running', 'paused', 'completed', 'stopped', 'failed', 'blocked'])
const NON_EMPTY_FIELD_TYPES = new Set(['text', 'strict-decimal', 'http-url'])
const FIELD_TYPES = new Set(['text', 'strict-decimal', 'http-url', ''])
const ISSUE_CODES = new Set(['required-empty', 'type-invalid', 'empty-key', 'duplicate-key'])
const FAILED_CHECK_CODES = new Set([
  'required-empty',
  'type-invalid',
  'empty-key',
  'duplicate-key',
  'overall-empty-ratio',
  'field-empty-ratio',
])
const EVIDENCE_LIMIT = 30
const MAX_COLUMNS = 16

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isRatioOrNull(value: unknown): boolean {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1)
}

function isColumnList(value: unknown, allowed: ReadonlySet<string>): value is string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > allowed.size) return false
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string' || !allowed.has(item) || seen.has(item)) return false
    seen.add(item)
  }
  return true
}

function validBinding(binding: OrdinarySnapshotBinding | null | undefined): boolean {
  if (!binding || typeof binding !== 'object') return false
  if (typeof binding.id !== 'string' || !RUN_ID_PATTERN.test(binding.id)) return false
  if (typeof binding.owner !== 'string' || !OWNER_PATTERN.test(binding.owner)) return false
  if (!Number.isSafeInteger(binding.through) || binding.through < 1 || binding.through > AUDIT_RETURN_MAX_THROUGH) return false
  if (!Array.isArray(binding.columns) || binding.columns.length < 1 || binding.columns.length > MAX_COLUMNS) return false
  const seen = new Set<string>()
  for (const column of binding.columns) {
    if (typeof column !== 'string' || !column.trim() || seen.has(column)) return false
    seen.add(column)
  }
  return true
}

function reportMatchesBinding(report: QualityAuditReport | null | undefined, binding: OrdinarySnapshotBinding): boolean {
  if (!report || typeof report !== 'object' || !validBinding(binding)) return false
  if (report.status !== 'needs-review' || report.snapshotKind !== 'fixed-committed-snapshot' || report.targetCoverage !== 'unknown') return false
  if (report.runId !== binding.id || report.owner !== binding.owner || report.fixedThrough !== binding.through) return false
  if (report.checkedRows !== binding.through || !RUN_STATES.has(report.runState)) return false
  if (!Number.isSafeInteger(report.hostTotalAtEnd) || report.hostTotalAtEnd < binding.through) return false
  if (report.outsideFixedSnapshotRows !== report.hostTotalAtEnd - binding.through) return false

  const overall = report.overall
  if (!overall || typeof overall !== 'object') return false
  if (!isNonNegativeInt(overall.totalCells) || overall.totalCells !== binding.through * binding.columns.length) return false
  if (!isNonNegativeInt(overall.emptyCells) || !isNonNegativeInt(overall.rowsWithNonEmptyField)
    || !isNonNegativeInt(overall.typeInvalidCells) || !isNonNegativeInt(overall.requiredEmptyCells)) return false
  if (!isRatioOrNull(overall.emptyRatio) || !isRatioOrNull(overall.maxEmptyRatio) || typeof overall.emptyRatioExceeded !== 'boolean') return false

  const columnSet = new Set(binding.columns)
  if (!Array.isArray(report.columns) || report.columns.length !== binding.columns.length) return false
  for (let i = 0; i < binding.columns.length; i++) {
    const stat = report.columns[i]
    if (!stat || typeof stat !== 'object' || stat.column !== binding.columns[i]) return false
    if (!isNonNegativeInt(stat.emptyCount) || !isNonNegativeInt(stat.denominator)
      || !isNonNegativeInt(stat.requiredEmptyCount) || !isNonNegativeInt(stat.typeInvalidCount)) return false
    if (!isRatioOrNull(stat.emptyRatio) || !isRatioOrNull(stat.emptyRatioThreshold)) return false
    if (stat.type !== null && !NON_EMPTY_FIELD_TYPES.has(stat.type)) return false
    if (typeof stat.required !== 'boolean' || typeof stat.emptyRatioThresholdExceeded !== 'boolean') return false
  }

  if (report.uniqueKey !== null) {
    const key = report.uniqueKey
    if (!key || typeof key !== 'object' || !isColumnList(key.columns, columnSet)) return false
    if (!isNonNegativeInt(key.emptyKeyRows) || !isNonNegativeInt(key.duplicateExcessRows)) return false
  }

  if (!Array.isArray(report.failedChecks) || report.failedChecks.length === 0) return false
  for (const check of report.failedChecks) {
    if (!check || typeof check !== 'object' || !FAILED_CHECK_CODES.has(check.code)) return false
    if (check.column !== undefined && (typeof check.column !== 'string' || !columnSet.has(check.column))) return false
  }

  const evidence = report.evidence
  if (!evidence || typeof evidence !== 'object' || evidence.limit !== EVIDENCE_LIMIT) return false
  if (!isNonNegativeInt(evidence.total) || evidence.total < 1 || typeof evidence.truncated !== 'boolean') return false
  if (evidence.truncated !== (evidence.total > EVIDENCE_LIMIT)) return false
  if (!Array.isArray(evidence.items) || evidence.items.length !== Math.min(evidence.total, EVIDENCE_LIMIT)) return false
  for (const item of evidence.items) {
    if (!item || typeof item !== 'object') return false
    if (!Number.isSafeInteger(item.row) || item.row < 1 || item.row > binding.through) return false
    if (!ISSUE_CODES.has(item.code) || !isColumnList(item.columns, columnSet)) return false
  }

  const declared = report.declared
  if (!declared || typeof declared !== 'object') return false
  if (!Array.isArray(declared.fields) || declared.fields.length < 1 || declared.fields.length > binding.columns.length) return false
  const declaredColumns = new Set<string>()
  for (const field of declared.fields) {
    if (!field || typeof field !== 'object' || typeof field.column !== 'string' || !columnSet.has(field.column)) return false
    if (declaredColumns.has(field.column) || !NON_EMPTY_FIELD_TYPES.has(field.type)) return false
    declaredColumns.add(field.column)
  }
  if (!Array.isArray(declared.requiredFields) || declared.requiredFields.some(c => typeof c !== 'string' || !columnSet.has(c))) return false
  if (!Array.isArray(declared.uniqueKey) || declared.uniqueKey.some(c => typeof c !== 'string' || !columnSet.has(c))) return false
  return true
}

function configMatchesColumns(config: AuditConfigSnapshot | null | undefined, columns: readonly string[]): boolean {
  if (!config || !Array.isArray(config.fields) || config.fields.length !== columns.length) return false
  if (typeof config.overallThreshold !== 'string' || config.overallThreshold.length > 32) return false
  return config.fields.every((field, i) =>
    field
    && field.column === columns[i]
    && FIELD_TYPES.has(field.type)
    && typeof field.required === 'boolean'
    && typeof field.keyColumn === 'boolean'
    && typeof field.threshold === 'string'
    && field.threshold.length <= 32,
  )
}

/**
 * Deep-copies only known, redacted QualityAuditReport fields and freezes them.
 * Unknown extra properties (e.g. raw row values or page objects) are dropped by construction.
 */
function cloneReport(report: QualityAuditReport): QualityAuditReport {
  const cloned = {
    status: report.status,
    runId: report.runId,
    owner: report.owner,
    runState: report.runState,
    snapshotKind: report.snapshotKind,
    fixedThrough: report.fixedThrough,
    checkedRows: report.checkedRows,
    targetCoverage: report.targetCoverage,
    hostTotalAtEnd: report.hostTotalAtEnd,
    outsideFixedSnapshotRows: report.outsideFixedSnapshotRows,
    overall: Object.freeze({
      totalCells: report.overall.totalCells,
      emptyCells: report.overall.emptyCells,
      emptyRatio: report.overall.emptyRatio,
      rowsWithNonEmptyField: report.overall.rowsWithNonEmptyField,
      typeInvalidCells: report.overall.typeInvalidCells,
      requiredEmptyCells: report.overall.requiredEmptyCells,
      maxEmptyRatio: report.overall.maxEmptyRatio,
      emptyRatioExceeded: report.overall.emptyRatioExceeded,
    }),
    columns: Object.freeze(report.columns.map(stat => Object.freeze({
      column: stat.column,
      emptyCount: stat.emptyCount,
      denominator: stat.denominator,
      emptyRatio: stat.emptyRatio,
      type: stat.type,
      required: stat.required,
      requiredEmptyCount: stat.requiredEmptyCount,
      typeInvalidCount: stat.typeInvalidCount,
      emptyRatioThreshold: stat.emptyRatioThreshold,
      emptyRatioThresholdExceeded: stat.emptyRatioThresholdExceeded,
    }))),
    uniqueKey: report.uniqueKey === null ? null : Object.freeze({
      columns: Object.freeze([...report.uniqueKey.columns]),
      emptyKeyRows: report.uniqueKey.emptyKeyRows,
      duplicateExcessRows: report.uniqueKey.duplicateExcessRows,
    }),
    failedChecks: Object.freeze(report.failedChecks.map(check => Object.freeze(
      check.column === undefined ? {code: check.code} : {code: check.code, column: check.column},
    ))),
    evidence: Object.freeze({
      limit: report.evidence.limit,
      total: report.evidence.total,
      truncated: report.evidence.truncated,
      items: Object.freeze(report.evidence.items.map(item => Object.freeze({
        row: item.row,
        columns: Object.freeze([...item.columns]),
        code: item.code,
      }))),
    }),
    declared: Object.freeze({
      fields: Object.freeze(report.declared.fields.map(field => Object.freeze({column: field.column, type: field.type}))),
      requiredFields: Object.freeze([...report.declared.requiredFields]),
      uniqueKey: Object.freeze([...report.declared.uniqueKey]),
    }),
  }
  Object.freeze(cloned)
  return cloned as unknown as QualityAuditReport
}

/**
 * Validates binding/report/config, checks that clickedRow is an actual evidence item in the
 * report, and returns a detached frozen metadata-only snapshot. Returns null on any mismatch;
 * callers treat null as "no return available" without affecting Q03 read-only locate.
 */
export function normalizeAuditReturnCandidate(
  candidate: AuditReturnCandidate | null | undefined,
  expected: OrdinarySnapshotBinding,
  clickedRow?: number,
): AuditReturnCandidate | null {
  if (!candidate || !validBinding(expected)) return null
  const b = candidate.binding
  if (!b || !validBinding(b) || b.id !== expected.id || b.owner !== expected.owner || b.through !== expected.through || !sameColumnOrder(b.columns, expected.columns)) return null
  if (!reportMatchesBinding(candidate.report, expected) || !configMatchesColumns(candidate.config, expected.columns)) return null
  if (typeof clickedRow !== 'number' || !Number.isSafeInteger(clickedRow) || clickedRow < 1 || clickedRow > expected.through) return null
  if (!candidate.report.evidence.items.some(item => item.row === clickedRow)) return null

  const binding = Object.freeze({id: expected.id, owner: expected.owner, through: expected.through, columns: Object.freeze([...expected.columns])})
  const fields = candidate.config.fields.map(field => Object.freeze({
    column: field.column,
    type: field.type,
    required: field.required,
    keyColumn: field.keyColumn,
    threshold: field.threshold,
  }))
  return Object.freeze({
    binding,
    report: cloneReport(candidate.report),
    config: Object.freeze({overallThreshold: candidate.config.overallThreshold, fields: Object.freeze(fields)}),
  })
}

export function canRestoreSavedReturn(
  record: SavedAuditReturn | null | undefined,
  host: OrdinaryDataHost | undefined,
  page: OrdinaryPage | null | undefined,
  selectedId: string,
): record is SavedAuditReturn {
  if (!record || !host || !page || record.host !== host || typeof record.token !== 'symbol') return false
  if (record.binding.id !== selectedId || page.id !== selectedId) return false
  if (!validBinding(record.binding) || !sameSnapshotBinding(page, record.binding)) return false
  return reportMatchesBinding(record.report, record.binding) && configMatchesColumns(record.config, record.binding.columns)
}
