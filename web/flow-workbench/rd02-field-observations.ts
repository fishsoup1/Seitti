import type { LocatorHitTier, OfflineFieldObservationTrace } from './offline-eval-locators'

export const FIELD_OBSERVATION_ID_MAX_CHARS = 24
export const LEGACY_TRACE_RETAINED_LIMIT = 60
export const LEGACY_TRACE_DISPLAY_LIMIT = 24

// 上限口径：最多 24 个 UTF-16 代码单元；代理对要么整体纳入，要么整体舍弃。
// 只扫描到上限即停止，不对任意长输入做展开或整串复制。
export function clipFieldObservationId(value: string): string {
  const limit = FIELD_OBSERVATION_ID_MAX_CHARS
  let cut = 0
  while (cut < value.length && cut < limit) {
    const code = value.charCodeAt(cut)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = cut + 1 < value.length ? value.charCodeAt(cut + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (cut + 2 > limit) break
        cut += 2
        continue
      }
    }
    cut += 1
  }
  return cut >= value.length ? value : value.slice(0, cut)
}

export function createFieldObservationCounter() {
  const summary: OfflineFieldObservationTrace = {
    totalLocatorResults: 0,
    missedLocatorResults: 0,
    firstMissOrdinal: null,
    firstMissFieldName: null,
    firstMissNodeId: null,
    cleanerChangedResults: 0,
  }

  return {
    recordLocatorResult(fieldName: string, nodeId: string, tier: LocatorHitTier): void {
      const ordinal = summary.totalLocatorResults + 1
      summary.totalLocatorResults = ordinal
      if (tier !== 'Miss') return
      summary.missedLocatorResults += 1
      if (summary.firstMissOrdinal === null) {
        summary.firstMissOrdinal = ordinal
        summary.firstMissFieldName = clipFieldObservationId(fieldName)
        summary.firstMissNodeId = clipFieldObservationId(nodeId)
      }
    },
    recordCleanerChanged(): void {
      summary.cleanerChangedResults += 1
    },
    snapshot(): OfflineFieldObservationTrace {
      return { ...summary }
    },
  }
}

export type FieldObservationCounter = ReturnType<typeof createFieldObservationCounter>