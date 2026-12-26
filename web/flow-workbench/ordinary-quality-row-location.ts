import {createContext} from 'react'
import type {OrdinaryDataHost,OrdinaryPage} from './ordinary-data-reader'
import type {AuditReturnCandidate} from './ordinary-quality-return'

export const ORDINARY_LOCATE_PAGE_SIZE = 25
export const ORDINARY_LOCATE_MAX_THROUGH = 7500

export type OrdinarySnapshotBinding = Readonly<{
  id: string
  owner: string
  through: number
  columns: readonly string[]
}>

export type OrdinaryRowLocateRequest = OrdinarySnapshotBinding & Readonly<{row: number}>

export type OrdinaryRowLocateContextValue = {
  host: OrdinaryDataHost
  binding: OrdinarySnapshotBinding
  locate: (request: OrdinaryRowLocateRequest, candidate?: AuditReturnCandidate) => void
}

export const OrdinaryRowLocateContext = createContext<OrdinaryRowLocateContextValue | null>(null)

export function locatePageOffset(row: number): number | null {
  if (!Number.isSafeInteger(row) || row < 1) return null
  return Math.floor((row - 1) / ORDINARY_LOCATE_PAGE_SIZE) * ORDINARY_LOCATE_PAGE_SIZE
}

export function isLocatableEvidenceRow(row: unknown, headThrough: number, reportFixedThrough: number): row is number {
  if (typeof row !== 'number' || locatePageOffset(row) === null) return false
  if (!Number.isSafeInteger(headThrough) || !Number.isSafeInteger(reportFixedThrough)) return false
  if (headThrough < 1 || headThrough > ORDINARY_LOCATE_MAX_THROUGH || headThrough !== reportFixedThrough) return false
  return row <= headThrough
}

export function sameColumnOrder(a: readonly string[], b: readonly string[]): boolean {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((k, i) => k === b[i])
}

export function sameSnapshotBinding(
  page: OrdinaryPage | null | undefined,
  binding: Pick<OrdinarySnapshotBinding, 'id' | 'owner' | 'through' | 'columns'>,
): boolean {
  return Boolean(page)
    && page!.id === binding.id
    && page!.sourceTaskId === binding.owner
    && page!.through === binding.through
    && sameColumnOrder(page!.columns, binding.columns)
}

export function canOfferRowLocate(
  context: OrdinaryRowLocateContextValue | null,
  host: OrdinaryDataHost,
  head: {id: string; sourceTaskId: string; through: number; columns: readonly string[]},
  itemRow: unknown,
  reportFixedThrough: number,
): boolean {
  if (!context || context.host !== host) return false
  if (!isLocatableEvidenceRow(itemRow, head.through, reportFixedThrough)) return false
  const b = context.binding
  return b.id === head.id && b.owner === head.sourceTaskId && b.through === head.through && sameColumnOrder(b.columns, head.columns)
}

export function targetRowIndex(page: OrdinaryPage, row: number, expectedOffset: number): number | null {
  const index = row - 1 - expectedOffset
  if (locatePageOffset(row) === null || page.offset !== expectedOffset) return null
  if (!Array.isArray(page.rows) || !Number.isInteger(index) || index < 0 || index >= page.rows.length) return null
  if (row > page.through || row > page.next || page.next !== page.offset + page.rows.length) return null
  return index
}

export function verifyLocatedPage(
  page: OrdinaryPage,
  binding: OrdinarySnapshotBinding,
  offset: number,
  row: number,
): {ok: true; index: number} | {ok: false; reason: string} {
  if (page.id !== binding.id) return {ok: false, reason: '返回运行编号与审核运行不一致'}
  if (page.offset !== offset) return {ok: false, reason: '返回页起始位置与请求不一致'}
  if (page.through !== binding.through) return {ok: false, reason: '返回已入库范围与冻结快照不一致'}
  if (page.sourceTaskId !== binding.owner) return {ok: false, reason: '返回任务归属与审核任务不一致'}
  if (!sameColumnOrder(page.columns, binding.columns)) return {ok: false, reason: '返回字段顺序与审核字段不一致'}
  if (!Array.isArray(page.rows) || page.rows.length > ORDINARY_LOCATE_PAGE_SIZE || page.next !== offset + page.rows.length) {
    return {ok: false, reason: '返回行数与分页边界不一致'}
  }
  const index = targetRowIndex(page, row, offset)
  if (index === null) return {ok: false, reason: `返回页仅含第 ${offset + 1}–${offset + page.rows.length} 行，未包含第 ${row} 行`}
  return {ok: true, index}
}

export function adjacentPageHistory(offset: number): number[] {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset % ORDINARY_LOCATE_PAGE_SIZE !== 0) return []
  const length = offset / ORDINARY_LOCATE_PAGE_SIZE
  return Array.from({length}, (_, i) => i * ORDINARY_LOCATE_PAGE_SIZE)
}
