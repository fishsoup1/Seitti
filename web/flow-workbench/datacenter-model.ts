/**
 * Read-only data-center aggregation and export-contract helpers (U12-D).
 *
 * Source of truth: `flow_v2_query_datacenter` (`query_sqlite_datacenter_filtered` in
 * src/storage/warehouse.rs). No network, no writes, no inferred metrics:
 * - totals only when every listed table count is a valid non-negative integer;
 * - time-window aggregates only when the latest-60 batch window proves full coverage;
 * - 批内重复率 only from validated rows_received − rows_upserted (never same_count);
 * - global null rate and storage bytes are not exposed by the API and stay unavailable.
 */

export const RUN_WINDOW_LIMIT = 60

export type IngestRun = {
  run_id: number
  workflow_name?: string
  source_url?: string
  table_name?: string
  rows_received?: number
  rows_upserted?: number
  new_count?: number
  changed_count?: number
  same_count?: number
  dedup_fields?: string
  ingested_at?: string
}

export type DataCenterResponse = {
  ok?: boolean
  tables?: string[]
  tableCounts?: Record<string, number>
  activeTable?: string
  totalInTable?: number
  filteredTotal?: number
  offset?: number
  limit?: number
  hasMore?: boolean
  queryMs?: number
  columns?: string[]
  rows?: Record<string, string>[]
  runs?: IngestRun[]
  tableRuns?: IngestRun[]
  recentChanges?: unknown[]
  error?: string
}

export type SevenDayBucket = {
  key: string
  label: string
  newCount: number
  changedCount: number
}

export type DataCenterOverview = {
  total: { value: number | null; reason: string }
  today: {
    available: boolean
    newCount: number | null
    changedCount: number | null
    reason: string
  }
  sevenDay: {
    available: boolean
    newCount: number | null
    changedCount: number | null
    days: SevenDayBucket[]
    maxDaily: number
    reason: string
  }
  quality: {
    batchDuplicate: {
      available: boolean
      ratePercent: number | null
      validatedRuns: number
      windowRuns: number
      totalReceived: number
      reason: string
    }
    nullRate: { available: false; reason: string }
  }
  storage: {
    available: false
    databaseBytes: null
    fileBytes: null
    reason: string
  }
  runWindow: {
    returned: number
    limited: boolean
  }
}

export type DuplicateCheck = {
  valid: boolean
  received: number | null
  upserted: number | null
  duplicates: number | null
  ratePercent: number | null
  reason: string
}

export type DataCenterExportFormat = 'csv' | 'json'

/** Frozen snapshot of exactly the currently displayed page and visible business columns. */
export type CurrentPageExportScope = {
  tableName: string
  columns: string[]
  rows: Record<string, string>[]
  page: number
  totalPages: number
  offset: number
  query: string
  runId: number | null
  selectedCount: number
  filterActive: boolean
}

export type CurrentPageExportScopeCheck =
  | { ok: true; count: number; columnCount: number; splitRows: number }
  | { ok: false; reason: string }

export const CURRENT_PAGE_EXPORT_LIMIT = 10_000
export const CURRENT_PAGE_EXPORT_MAX_COLUMNS = 128
export const CURRENT_PAGE_EXPORT_MAX_CELLS = 1_000_000

/**
 * Validates the current-page export scope against the native split-export limits.
 * `splitRows` equals the page count, so the native split writer produces exactly one part.
 */
export function checkCurrentPageExportScope(
  scope: Pick<CurrentPageExportScope, 'tableName' | 'columns' | 'rows'> | null | undefined,
): CurrentPageExportScopeCheck {
  if (!scope) return { ok: false, reason: '当前没有可导出的数据表' }
  if (typeof scope.tableName !== 'string' || !scope.tableName.trim()) {
    return { ok: false, reason: '当前没有可导出的数据表' }
  }
  if (!Array.isArray(scope.columns) || scope.columns.length === 0) {
    return { ok: false, reason: '当前没有显示中的业务列' }
  }
  if (
    scope.columns.length > CURRENT_PAGE_EXPORT_MAX_COLUMNS ||
    scope.columns.some(c => typeof c !== 'string' || !c.trim()) ||
    new Set(scope.columns).size !== scope.columns.length
  ) {
    return { ok: false, reason: '业务列信息无效或超过 128 列上限' }
  }
  if (!Array.isArray(scope.rows) || scope.rows.length === 0) {
    return { ok: false, reason: '当前页没有可导出的记录' }
  }
  if (scope.rows.length > CURRENT_PAGE_EXPORT_LIMIT) {
    return { ok: false, reason: '当前页记录数超过 10,000 行上限' }
  }
  if (scope.rows.length * scope.columns.length > CURRENT_PAGE_EXPORT_MAX_CELLS) {
    return { ok: false, reason: '当前页导出单元格超过 1,000,000 上限' }
  }
  return {
    ok: true,
    count: scope.rows.length,
    columnCount: scope.columns.length,
    splitRows: scope.rows.length,
  }
}

/**
 * Mirrors the formula-injection guard in `ordinary-data-reader.ts` (including column names):
 * leading spreadsheet formula characters are rejected for CSV text cells, while plain signed
 * decimal numbers stay allowed. JSON export preserves literal values without this guard.
 */
export function unsafeSpreadsheetCell(value: string): boolean {
  const s = String(value ?? '').trimStart()
  return /^[=+@-]/.test(s) && !/^[-+]?\d+(?:\.\d+)?$/.test(s)
}

export function csvFormulaGuardError(projection: {
  columns: readonly string[]
  rows: readonly (readonly string[])[]
}): string | null {
  if (
    projection.columns.some(unsafeSpreadsheetCell) ||
    projection.rows.some(row => row.some(unsafeSpreadsheetCell))
  ) {
    return '此批含可能被表格软件执行的内容，请用 JSON 保留原值。'
  }
  return null
}

export function currentPageExportTaskName(tableName: string, page: number): string {
  const name = tableName.trim() || '数据表'
  return `数据中心 ${name} 第${Number.isSafeInteger(page) && page > 0 ? page : 1}页`
}

export function isNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

const LOCAL_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/
const TZ_SUFFIX_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i

/**
 * Parses `ingested_at`. The warehouse writes UTC ISO strings (`YYYY-MM-DDTHH:MM:SSZ`);
 * legacy/plain local strings without a zone are interpreted as local time. Invalid values return null.
 */
export function parseRunTime(input: unknown): number | null {
  if (typeof input === 'number') return Number.isFinite(input) && input > 0 ? input : null
  if (typeof input !== 'string') return null
  const raw = input.trim()
  if (!raw) return null
  if (TZ_SUFFIX_RE.test(raw)) {
    const parsed = Date.parse(raw.replace(' ', 'T'))
    return Number.isFinite(parsed) ? parsed : null
  }
  const match = LOCAL_TIME_RE.exec(raw)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = match[4] != null ? Number(match[4]) : 0
  const minute = match[5] != null ? Number(match[5]) : 0
  const second = match[6] != null ? Number(match[6]) : 0
  const milli = match[7] != null ? Number(match[7].padEnd(3, '0')) : 0
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null
  const date = new Date(year, month - 1, day, hour, minute, second, milli)
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute ||
    date.getSeconds() !== second
  ) {
    return null
  }
  return date.getTime()
}

export function localDayStart(now: Date, dayOffset = 0): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, 0, 0, 0, 0).getTime()
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

export function formatLocalStamp(input: unknown): string {
  const ts = typeof input === 'number' ? parseRunTime(input) : parseRunTime(input)
  if (ts == null) return '—'
  const date = new Date(ts)
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

export function formatLocalDateTime(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return '—'
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

export function formatRatePercent(rate: number): string {
  const fixed = rate.toFixed(2).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1')
  return `${fixed}%`
}

/** Filters an actual run list to the current table, validates run_id and deduplicates by run_id. */
export function collectTableRuns(data: DataCenterResponse | null, activeTable: string): IngestRun[] {
  if (!data || !activeTable) return []
  const source: unknown[] = Array.isArray(data.tableRuns)
    ? data.tableRuns
    : Array.isArray(data.runs)
      ? data.runs
      : []
  const seen = new Set<number>()
  const runs: IngestRun[] = []
  for (const raw of source) {
    if (!isRecord(raw)) continue
    const run = raw as IngestRun
    if (!isNonNegInt(run.run_id) || run.run_id <= 0) continue
    if (run.table_name && run.table_name !== activeTable) continue
    if (seen.has(run.run_id)) continue
    seen.add(run.run_id)
    runs.push(run)
  }
  return runs.sort((a, b) => b.run_id - a.run_id)
}

/**
 * Per-batch duplicate check. Only rows_received and rows_upserted are used:
 * duplicate rows inside one batch are rows skipped by the warehouse unique-key upsert,
 * therefore rows_received − rows_upserted. `same_count` is deliberately never consulted.
 */
export function batchDuplicateOfRun(run: IngestRun | null | undefined): DuplicateCheck {
  const received = run?.rows_received
  const upserted = run?.rows_upserted
  if (!isNonNegInt(received) || !isNonNegInt(upserted)) {
    return {
      valid: false,
      received: isNonNegInt(received) ? received : null,
      upserted: isNonNegInt(upserted) ? upserted : null,
      duplicates: null,
      ratePercent: null,
      reason: '缺少可校验的接收 / 写入行数',
    }
  }
  if (upserted > received) {
    return {
      valid: false,
      received,
      upserted,
      duplicates: null,
      ratePercent: null,
      reason: '写入行数大于接收行数，无法校验',
    }
  }
  const duplicates = received - upserted
  return {
    valid: true,
    received,
    upserted,
    duplicates,
    ratePercent: received > 0 ? (duplicates / received) * 100 : null,
    reason: received > 0 ? '' : '入库量为 0，无法计算比例',
  }
}

function makeSevenDayBuckets(now: Date): SevenDayBucket[] {
  const buckets: SevenDayBucket[] = []
  for (let offset = -6; offset <= 0; offset += 1) {
    const dayStart = localDayStart(now, offset)
    const date = new Date(dayStart)
    buckets.push({
      key: `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`,
      label: `${date.getMonth() + 1}/${date.getDate()}`,
      newCount: 0,
      changedCount: 0,
    })
  }
  return buckets
}

function unavailableOverview(now: Date, reason: string): DataCenterOverview {
  const days = makeSevenDayBuckets(now)
  return {
    total: { value: null, reason },
    today: { available: false, newCount: null, changedCount: null, reason },
    sevenDay: {
      available: false,
      newCount: null,
      changedCount: null,
      days,
      maxDaily: 0,
      reason,
    },
    quality: {
      batchDuplicate: {
        available: false,
        ratePercent: null,
        validatedRuns: 0,
        windowRuns: 0,
        totalReceived: 0,
        reason,
      },
      nullRate: { available: false, reason: '当前接口未提供全表空值统计' },
    },
    storage: {
      available: false,
      databaseBytes: null,
      fileBytes: null,
      reason: '当前接口未返回存储字节数',
    },
    runWindow: { returned: 0, limited: false },
  }
}

export function buildDataCenterOverview(
  data: DataCenterResponse | null | undefined,
  now: Date = new Date(),
): DataCenterOverview {
  const nowDate = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date()
  const days = makeSevenDayBuckets(nowDate)

  if (!data || typeof data !== 'object') {
    return unavailableOverview(nowDate, '尚未取得数据中心响应')
  }

  // 1) Cumulative warehouse records: sum tableCounts only when every listed table is validated.
  let total: DataCenterOverview['total'] = { value: null, reason: '接口未返回各表记录数' }
  const tablesRaw: unknown = data.tables
  const countsRaw: unknown = data.tableCounts
  if (Array.isArray(tablesRaw) && isRecord(countsRaw)) {
    if (tablesRaw.every(t => typeof t === 'string' && t.length > 0)) {
      const uniqueTables = Array.from(new Set(tablesRaw as string[]))
      let sum = 0
      let allValid = true
      for (const table of uniqueTables) {
        const count = countsRaw[table]
        if (!isNonNegInt(count)) {
          allValid = false
          break
        }
        sum += count
      }
      total = allValid
        ? { value: sum, reason: '' }
        : { value: null, reason: '部分数据表记录数缺失或无效' }
    } else {
      total = { value: null, reason: '数据表名称列表无效' }
    }
  }

  const qualityNullRate: DataCenterOverview['quality']['nullRate'] = {
    available: false,
    reason: '当前接口未提供全表空值统计',
  }
  const storage: DataCenterOverview['storage'] = {
    available: false,
    databaseBytes: null,
    fileBytes: null,
    reason: '当前接口未返回存储字节数',
  }

  const rawRuns: unknown = data.runs
  if (!Array.isArray(rawRuns)) {
    return {
      total,
      today: { available: false, newCount: null, changedCount: null, reason: '接口未返回入库批次' },
      sevenDay: {
        available: false,
        newCount: null,
        changedCount: null,
        days,
        maxDaily: 0,
        reason: '接口未返回入库批次',
      },
      quality: {
        batchDuplicate: {
          available: false,
          ratePercent: null,
          validatedRuns: 0,
          windowRuns: 0,
          totalReceived: 0,
          reason: '接口未返回入库批次',
        },
        nullRate: qualityNullRate,
      },
      storage,
      runWindow: { returned: 0, limited: false },
    }
  }

  const rawWindow = rawRuns.slice(0, RUN_WINDOW_LIMIT)
  const windowRuns = rawWindow.filter(isRecord) as IngestRun[]
  const parsed = rawWindow.map(raw => {
    const run = isRecord(raw) ? (raw as IngestRun) : null
    return { run, ts: run ? parseRunTime(run.ingested_at) : null }
  })
  const allTimestampsValid = parsed.every(item => item.ts != null && item.run != null)
  const windowUnderLimit = rawWindow.length < RUN_WINDOW_LIMIT
  const oldestTs =
    allTimestampsValid && parsed.length > 0
      ? Math.min(...parsed.map(item => item.ts as number))
      : null

  const coverageFor = (startMs: number, rangeLabel: 'today' | '7d'): { complete: boolean; reason: string } => {
    if (!allTimestampsValid) {
      return { complete: false, reason: '入库批次时间数据不完整，无法确认统计范围' }
    }
    if (windowUnderLimit || (oldestTs != null && oldestTs < startMs)) {
      return { complete: true, reason: '' }
    }
    return {
      complete: false,
      reason: rangeLabel === 'today' ? '最近 60 批未覆盖今日全部入库' : '最近 60 批未覆盖完整 7 天',
    }
  }

  const todayStart = localDayStart(nowDate, 0)
  const tomorrowStart = localDayStart(nowDate, 1)
  const sevenStart = localDayStart(nowDate, -6)

  // 2) Today increment.
  let today: DataCenterOverview['today']
  const todayCoverage = coverageFor(todayStart, 'today')
  if (!todayCoverage.complete) {
    today = { available: false, newCount: null, changedCount: null, reason: todayCoverage.reason }
  } else {
    let newCount = 0
    let changedCount = 0
    let countsValid = true
    for (const item of parsed) {
      if (!item.run || item.ts == null || item.ts < todayStart || item.ts >= tomorrowStart) continue
      const n = item.run.new_count
      const c = item.run.changed_count
      if (!isNonNegInt(n) || !isNonNegInt(c)) {
        countsValid = false
        break
      }
      newCount += n
      changedCount += c
    }
    today = countsValid
      ? { available: true, newCount, changedCount, reason: '' }
      : { available: false, newCount: null, changedCount: null, reason: '今日批次计数不完整' }
  }

  // 3) Last 7 calendar days (today + previous 6 days), only when coverage is proven.
  let sevenDay: DataCenterOverview['sevenDay']
  const sevenCoverage = coverageFor(sevenStart, '7d')
  if (!sevenCoverage.complete) {
    sevenDay = {
      available: false,
      newCount: null,
      changedCount: null,
      days,
      maxDaily: 0,
      reason: sevenCoverage.reason,
    }
  } else {
    const bucketByKey = new Map(days.map(bucket => [bucket.key, bucket]))
    let newCount = 0
    let changedCount = 0
    let countsValid = true
    for (const item of parsed) {
      if (!item.run || item.ts == null || item.ts < sevenStart || item.ts >= tomorrowStart) continue
      const n = item.run.new_count
      const c = item.run.changed_count
      if (!isNonNegInt(n) || !isNonNegInt(c)) {
        countsValid = false
        break
      }
      const date = new Date(item.ts)
      const key = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
      const bucket = bucketByKey.get(key)
      if (bucket) {
        bucket.newCount += n
        bucket.changedCount += c
      }
      newCount += n
      changedCount += c
    }
    const maxDaily = days.reduce((max, day) => Math.max(max, day.newCount, day.changedCount), 0)
    sevenDay = countsValid
      ? { available: true, newCount, changedCount, days, maxDaily, reason: '' }
      : {
          available: false,
          newCount: null,
          changedCount: null,
          days,
          maxDaily: 0,
          reason: '近 7 天批次计数不完整',
        }
  }

  // 4) Batch duplicate rate across validated runs in the latest-60 window.
  let validatedRuns = 0
  let receivedSum = 0
  let upsertedSum = 0
  for (const run of windowRuns) {
    const check = batchDuplicateOfRun(run)
    if (!check.valid || check.received == null || check.upserted == null) continue
    validatedRuns += 1
    receivedSum += check.received
    upsertedSum += check.upserted
  }
  let batchDuplicate: DataCenterOverview['quality']['batchDuplicate']
  if (validatedRuns === 0) {
    batchDuplicate = {
      available: false,
      ratePercent: null,
      validatedRuns: 0,
      windowRuns: windowRuns.length,
      totalReceived: 0,
      reason: '暂无可校验的入库批次（缺少接收 / 写入行数）',
    }
  } else if (receivedSum === 0) {
    batchDuplicate = {
      available: false,
      ratePercent: null,
      validatedRuns,
      windowRuns: windowRuns.length,
      totalReceived: 0,
      reason: '已校验批次入库量均为 0',
    }
  } else {
    batchDuplicate = {
      available: true,
      ratePercent: ((receivedSum - upsertedSum) / receivedSum) * 100,
      validatedRuns,
      windowRuns: windowRuns.length,
      totalReceived: receivedSum,
      reason: '',
    }
  }

  return {
    total,
    today,
    sevenDay,
    quality: { batchDuplicate, nullRate: qualityNullRate },
    storage,
    runWindow: {
      returned: rawRuns.length,
      limited: rawRuns.length >= RUN_WINDOW_LIMIT,
    },
  }
}

