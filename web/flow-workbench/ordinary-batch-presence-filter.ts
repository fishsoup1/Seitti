import type {BatchRow} from './batch-record-compare'

export const BASELINE_ONLY_FILTER = '仅基准样本'
export const CURRENT_ONLY_FILTER = '仅当前样本'
const INVALID_KEY_LABEL = '键缺失或无效'

export function hasComparableBusinessKey(item: BatchRow): boolean {
  return (
    item.label !== INVALID_KEY_LABEL &&
    typeof item.key === 'string' &&
    item.key.trim().length > 0 &&
    item.key !== '—' &&
    Array.isArray(item.before) &&
    Array.isArray(item.after)
  )
}

export function matchesBatchDiffFilter(item: BatchRow, filter: string): boolean {
  if (!filter) return true
  if (filter === CURRENT_ONLY_FILTER) {
    return hasComparableBusinessKey(item) && item.after.length > 0 && item.before.length === 0
  }
  if (filter === BASELINE_ONLY_FILTER) {
    return hasComparableBusinessKey(item) && item.before.length > 0 && item.after.length === 0
  }
  return item.label === filter
}

export function filterBatchDiffItems(items: readonly BatchRow[], filter: string): BatchRow[] {
  return items.filter(item => matchesBatchDiffFilter(item, filter))
}

export function batchDiffFilterOptions(items: readonly BatchRow[]): {value: string; count: number}[] {
  const values = [...new Set<string>([...items.map(item => item.label), CURRENT_ONLY_FILTER, BASELINE_ONLY_FILTER])]
  return values.map(value => ({value, count: filterBatchDiffItems(items, value).length}))
}
