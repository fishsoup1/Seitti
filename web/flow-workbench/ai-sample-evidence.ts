// In-memory binding between one engine result's DSL/sampleRows and its turn.
// Exact object/array references + bounded canonical own JSON content signatures.
// Nothing here is persisted, logged, rendered into DOM, or sent to a model/host.

export type AiSampleEvidenceKind = 'bound' | 'stale' | 'unknown' | 'empty'

export type AiSampleFieldStat = {
  name: string
  nonEmpty: number | null
  total: number
  ratio: number | null
  percentText: string | null
}

export type AiSampleEvidenceView = {
  state: AiSampleEvidenceKind
  receivedCount: number
  displayedCount: number
  reportedCount: number | null
  fieldStats: AiSampleFieldStat[]
}

type EngineEvidenceRecord = {
  turnId: string
  dsl: object
  sampleCount: number | null
  receivedCount: number
  dslSignature: string
  rowsSignature: string
}

const recordsBySampleRows = new WeakMap<object, EngineEvidenceRecord>()

export const AI_SAMPLE_SIGNATURE_LIMITS = {
  maxDepth: 64,
  maxNodes: 50_000,
  maxChars: 4 * 1024 * 1024,
} as const

const SIGNATURE_ABORT = {}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  try {
    const proto = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
  } catch {
    return false
  }
}

function ownDataDescriptor(target: object, key: string): PropertyDescriptor | undefined {
  try {
    const desc = Object.getOwnPropertyDescriptor(target, key)
    return desc && 'value' in desc ? desc : undefined
  } catch {
    return undefined
  }
}

function hasInheritedOrAccessorProp(target: object, key: string): boolean {
  try {
    if (!Object.hasOwn(target, key)) return key in target
    return !ownDataDescriptor(target, key)
  } catch {
    return true
  }
}

function denseArrayLength(value: readonly unknown[]): number | null {
  try {
    const len = ownDataDescriptor(value, 'length')?.value
    if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0 || len > AI_SAMPLE_SIGNATURE_LIMITS.maxNodes) return null
    if (Object.getOwnPropertySymbols(value).length > 0) return null
    if (Object.getOwnPropertyNames(value).length !== len + 1) return null
    return len
  } catch {
    return null
  }
}

function ownArrayItem(value: readonly unknown[], index: number): unknown {
  return ownDataDescriptor(value, String(index))?.value
}

// Bounded canonical own JSON signature. Never invokes getters/toJSON/toString on input,
// never mutates/freezes input, and returns null for cycles, non-JSON, accessors, or limits.
export function computeBoundedJsonSignature(value: unknown): string | null {
  let nodes = 0
  let approxChars = 0
  const maxChars = AI_SAMPLE_SIGNATURE_LIMITS.maxChars
  const ancestors = new Set<object>()
  const checkBudget = () => {
    if (approxChars > maxChars) throw SIGNATURE_ABORT
  }

  const encode = (current: unknown, depth: number): unknown[] => {
    nodes += 1
    if (depth > AI_SAMPLE_SIGNATURE_LIMITS.maxDepth || nodes > AI_SAMPLE_SIGNATURE_LIMITS.maxNodes) throw SIGNATURE_ABORT
    if (current === null) {
      approxChars += 12
      checkBudget()
      return ['z']
    }
    if (current === undefined) {
      approxChars += 12
      checkBudget()
      return ['u']
    }
    if (typeof current === 'string') {
      approxChars += current.length + 16
      checkBudget()
      return ['s', current]
    }
    if (typeof current === 'boolean') {
      approxChars += 14
      checkBudget()
      return ['b', current]
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) throw SIGNATURE_ABORT
      approxChars += 32
      checkBudget()
      return ['n', Object.is(current, -0) ? -0 : current]
    }
    if (typeof current !== 'object') throw SIGNATURE_ABORT

    const obj = current as object
    if (ancestors.has(obj)) throw SIGNATURE_ABORT
    ancestors.add(obj)
    try {
      if (Array.isArray(current)) {
        const length = denseArrayLength(current)
        if (length === null) throw SIGNATURE_ABORT
        if (length === 0) return ['a']
        const out: unknown[] = new Array(length + 1)
        out[0] = 'a'
        for (let i = 0; i < length; i += 1) {
          const desc = ownDataDescriptor(current, String(i))
          if (!desc || desc.enumerable !== true) throw SIGNATURE_ABORT
          out[i + 1] = encode(desc.value, depth + 1)
        }
        return out
      }
      if (!isPlainObject(current) || Object.getOwnPropertySymbols(current).length > 0) throw SIGNATURE_ABORT
      const keys = Object.getOwnPropertyNames(current).sort()
      const out: unknown[] = new Array(keys.length + 1)
      out[0] = 'o'
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i] as string
        const desc = ownDataDescriptor(current, key)
        if (!desc || desc.enumerable !== true) throw SIGNATURE_ABORT
        approxChars += key.length + 20
        checkBudget()
        out[i + 1] = [key, encode(desc.value, depth + 1)]
      }
      return out
    } finally {
      ancestors.delete(obj)
    }
  }

  try {
    const tree = encode(value, 0)
    const text = JSON.stringify(tree)
    return typeof text === 'string' && text.length <= maxChars ? text : null
  } catch {
    return null
  }
}

function isValidEvidenceDsl(value: unknown): value is { version: '2.0'; root: Record<string, unknown> } {
  if (!isPlainObject(value)) return false
  if (hasInheritedOrAccessorProp(value, 'version') || hasInheritedOrAccessorProp(value, 'root')) return false
  const rootDesc = ownDataDescriptor(value, 'root')
  return ownDataDescriptor(value, 'version')?.value === '2.0' && Boolean(rootDesc && isPlainObject(rootDesc.value))
}

function isScalarValue(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
}

export function hasTrustedAiSampleRows(value: unknown): value is Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return false
  const length = denseArrayLength(value)
  if (!length) return false
  try {
    for (let i = 0; i < length; i += 1) {
      const idxDesc = ownDataDescriptor(value, String(i))
      if (!idxDesc || idxDesc.enumerable !== true) return false
      const row = idxDesc.value
      if (!isPlainObject(row) || Object.getOwnPropertySymbols(row).length > 0) return false
      const names = Object.getOwnPropertyNames(row)
      if (names.length !== Object.keys(row).length) return false
      for (const key of names) {
        const desc = ownDataDescriptor(row, key)
        if (!desc || !isScalarValue(desc.value)) return false
      }
    }
    return true
  } catch {
    return false
  }
}

function isNonEmptyScalar(value: unknown): boolean {
  if (!isScalarValue(value) || value === null || value === undefined) return false
  return typeof value === 'string' ? value.trim().length > 0 : true
}

export function readOwnSampleScalar(row: unknown, key: string): string {
  if (!isPlainObject(row)) return ''
  const desc = ownDataDescriptor(row, key)
  if (!desc || !isScalarValue(desc.value) || desc.value === null || desc.value === undefined) return ''
  return String(desc.value)
}

export function ownSampleRowKeys(rows: readonly unknown[], maxRows = 5): string[] {
  const keys = new Set<string>()
  if (!Array.isArray(rows) || !Number.isInteger(maxRows) || maxRows <= 0) return []
  const limit = Math.min(maxRows, denseArrayLength(rows) ?? 0)
  for (let i = 0; i < limit; i += 1) {
    const row = ownArrayItem(rows, i)
    if (!isPlainObject(row)) continue
    for (const key of Object.keys(row)) keys.add(key)
  }
  return Array.from(keys)
}

// Truncates to tenths so non-full coverage (e.g. 199/200) never rounds up to a fake 100%.
export function formatSamplePercent(nonEmpty: number, total: number): string {
  if (!Number.isInteger(total) || total <= 0 || !Number.isInteger(nonEmpty) || nonEmpty < 0 || nonEmpty > total) return '—'
  const tenths = Math.min(nonEmpty === total ? 1000 : 999, Math.floor((nonEmpty * 1000) / total))
  return tenths % 10 === 0 ? `${tenths / 10}%` : `${(tenths / 10).toFixed(1)}%`
}

export function computeOwnNonEmptyStats(
  rows: readonly unknown[],
  fieldNames: readonly string[]
): AiSampleFieldStat[] {
  const total = Array.isArray(rows) ? denseArrayLength(rows) ?? 0 : 0
  const nameCounts = new Map<string, number>()
  for (const name of fieldNames) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1)
  return fieldNames.map(name => {
    if (nameCounts.get(name) !== 1 || total === 0) {
      return { name, nonEmpty: null, total, ratio: null, percentText: null }
    }
    let nonEmpty = 0
    for (let i = 0; i < total; i += 1) {
      const row = ownArrayItem(rows, i)
      if (!isPlainObject(row)) continue
      const desc = ownDataDescriptor(row, name)
      if (desc && isNonEmptyScalar(desc.value)) nonEmpty += 1
    }
    return {
      name,
      nonEmpty,
      total,
      ratio: nonEmpty / total,
      percentText: formatSamplePercent(nonEmpty, total),
    }
  })
}

export function recordEngineSampleEvidence(input: {
  turnId: unknown
  status: unknown
  result: unknown
}): boolean {
  try {
    const { turnId, status, result } = input
    if (typeof turnId !== 'string' || !turnId || status !== 'completed' || !isPlainObject(result)) return false
    for (const key of ['ok', 'dsl', 'sampleRows', 'sampleCount', 'status']) {
      if (hasInheritedOrAccessorProp(result, key)) return false
    }
    if (ownDataDescriptor(result, 'ok')?.value !== true) return false
    if (Object.hasOwn(result, 'status') && ownDataDescriptor(result, 'status')?.value !== 'completed') return false
    const dslDesc = ownDataDescriptor(result, 'dsl')
    const rowsDesc = ownDataDescriptor(result, 'sampleRows')
    if (!dslDesc || !rowsDesc) return false
    const dsl = dslDesc.value
    const sampleRows = rowsDesc.value
    if (!isValidEvidenceDsl(dsl) || !hasTrustedAiSampleRows(sampleRows)) return false
    const dslSignature = computeBoundedJsonSignature(dsl)
    if (dslSignature === null) return false
    const rowsSignature = computeBoundedJsonSignature(sampleRows)
    if (rowsSignature === null) return false
    const sampleCountValue = ownDataDescriptor(result, 'sampleCount')?.value
    const trustedReportedCount =
      typeof sampleCountValue === 'number' && Number.isSafeInteger(sampleCountValue) && sampleCountValue >= 0
        ? sampleCountValue
        : null
    recordsBySampleRows.set(sampleRows, {
      turnId,
      dsl,
      sampleCount: trustedReportedCount,
      receivedCount: sampleRows.length,
      dslSignature,
      rowsSignature,
    })
    return true
  } catch {
    return false
  }
}

export function resolveAiSampleEvidence(input: {
  turnId?: string
  turnStatus?: string
  dsl?: unknown
  sampleRows?: unknown
  fieldNames?: readonly string[]
}): AiSampleEvidenceView {
  const { turnId = '', turnStatus = '', dsl, fieldNames = [] } = input
  const rowsArray = Array.isArray(input.sampleRows) ? input.sampleRows : null
  const rec = rowsArray ? recordsBySampleRows.get(rowsArray) : undefined
  const safeRows = hasTrustedAiSampleRows(input.sampleRows) ? input.sampleRows : null

  if (rec && rowsArray) {
    if (rec.turnId !== turnId) {
      return staleOrUnknownView('unknown', safeRows)
    }
    if (
      rec.dsl !== dsl ||
      turnStatus !== 'completed' ||
      !safeRows ||
      !isValidEvidenceDsl(dsl) ||
      rec.receivedCount !== safeRows.length
    ) {
      return staleOrUnknownView('stale', safeRows)
    }
    // Content signatures are recomputed only for exact reference-matching candidates.
    try {
      const dslSignature = computeBoundedJsonSignature(dsl)
      const rowsSignature = computeBoundedJsonSignature(safeRows)
      if (
        dslSignature === null ||
        rowsSignature === null ||
        dslSignature !== rec.dslSignature ||
        rowsSignature !== rec.rowsSignature
      ) {
        return staleOrUnknownView('stale', safeRows)
      }
    } catch {
      return staleOrUnknownView('stale', safeRows)
    }
    return {
      state: 'bound',
      receivedCount: safeRows.length,
      displayedCount: Math.min(5, safeRows.length),
      reportedCount: rec.sampleCount !== null && rec.sampleCount > safeRows.length ? rec.sampleCount : null,
      fieldStats: computeOwnNonEmptyStats(safeRows, fieldNames),
    }
  }

  if (!safeRows) {
    return { state: 'empty', receivedCount: 0, displayedCount: 0, reportedCount: null, fieldStats: [] }
  }
  return staleOrUnknownView('unknown', safeRows)
}

function staleOrUnknownView(kind: 'stale' | 'unknown', rows: Array<Record<string, unknown>> | null): AiSampleEvidenceView {
  const receivedCount = rows ? rows.length : 0
  return {
    state: kind,
    receivedCount,
    displayedCount: Math.min(5, receivedCount),
    reportedCount: null,
    fieldStats: [],
  }
}
