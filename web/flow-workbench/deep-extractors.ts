import { applyCleaners, validateDocV2 } from './dsl'
import type { CleanerOp, WorkflowDocV2 } from './dsl'
import { isHashOrUtilityClass } from './smart-xpath'

export type UnfoldedTableResult = {
  columns: string[]
  rows: Record<string, string>[]
  rowCount: number
  hadMergedCells: boolean
}

export type SimilarPeerGroup = {
  sampleTag: string
  peerCount: number
  suggestedCss: string
  suggestedXPath: string
  sampleTexts: string[]
}

export type RegexEntityKind =
  | 'email'
  | 'url'
  | 'price'
  | 'date'
  | 'phone'
  | 'sku_or_isbn'
  | 'ipv4'

export type ExtractedEntity = {
  kind: RegexEntityKind
  value: string
  count: number
}

export type HarFieldSchema = {
  name: string
  inferredType: 'integer' | 'decimal' | 'boolean' | 'iso_date' | 'url' | 'string'
  nonNullRatio: number
  isPrimaryKeyCandidate: boolean
}

export type HarEndpointArchaeology = {
  routeTemplate: string
  method: string
  sampleCount: number
  paginationStyle: 'page_param' | 'offset_limit' | 'cursor_token' | 'single'
  paginationParam: string | null
  itemsJsonPath: string
  totalSampleRows: number
  schema: HarFieldSchema[]
  reconstructedUrls: string[]
  sqliteDdl: string
  reconstructedWorkflow?: WorkflowDocV2
}

/**
 * 1. 2D HTML Table Logical Grid Unfolder (expands colSpan & rowSpan accurately per row-group).
 */
export function extractMergedHtmlTable(
  htmlOrTable: string | Element,
  options?: { headerMode?: 'auto' | 'firstRow' | 'none'; maxRows?: number; includeFoot?: boolean }
): UnfoldedTableResult {
  const mode = options?.headerMode ?? 'auto'
  const maxRows = Math.min(5000, Math.max(1, options?.maxRows ?? 500))
  const includeFoot = options?.includeFoot ?? false

  let tableEl: Element | null
  if (typeof htmlOrTable === 'string') {
    const doc = new DOMParser().parseFromString(htmlOrTable, 'text/html')
    tableEl = doc.querySelector('table')
  } else {
    tableEl = htmlOrTable.localName === 'table' ? htmlOrTable : htmlOrTable.querySelector('table')
  }
  if (!tableEl) {
    return { columns: [], rows: [], rowCount: 0, hadMergedCells: false }
  }

  const allTrs = Array.from(tableEl.querySelectorAll('tr')).filter(tr => {
    if (tr.closest('table') !== tableEl) return false
    if (!includeFoot && tr.parentElement?.localName === 'tfoot') return false
    return true
  })
  if (allTrs.length === 0) {
    return { columns: [], rows: [], rowCount: 0, hadMergedCells: false }
  }

  const theadRows = Array.from(tableEl.querySelectorAll('thead > tr')).filter(
    tr => tr.closest('table') === tableEl
  )
  const firstCells = Array.from(allTrs[0]!.children).filter(
    c => c.localName === 'th' || c.localName === 'td'
  )
  const headerCount =
    mode === 'none'
      ? 0
      : mode === 'firstRow'
        ? 1
        : theadRows.length > 0
          ? theadRows.length
          : firstCells.length > 0 &&
              firstCells.every(c => c.localName === 'th' && c.getAttribute('scope') !== 'row')
            ? 1
            : 0

  let hadMergedCells = false
  const activeSpans = new Map<number, { text: string; remaining: number }>()
  let currentGroup: Element | null = null

  const grid: string[][] = []
  for (const tr of allTrs.slice(0, headerCount + maxRows)) {
    if (tr.parentElement !== currentGroup) {
      activeSpans.clear()
      currentGroup = tr.parentElement
    }
    const rowCells: string[] = []
    for (const [colIdx, span] of Array.from(activeSpans.entries())) {
      rowCells[colIdx] = span.text
      span.remaining -= 1
      if (span.remaining <= 0) activeSpans.delete(colIdx)
    }

    let colCursor = 0
    const domCells = Array.from(tr.children).filter(
      c => c.localName === 'th' || c.localName === 'td'
    )
    for (const cell of domCells) {
      const text = (cell.textContent ?? '').replace(/\s+/g, ' ').trim()
      const cSpan = Math.min(32, Math.max(1, Number(cell.getAttribute('colspan') || '1') || 1))
      const rawRSpan = Number(cell.getAttribute('rowspan') ?? '1')
      const rSpan = Number.isNaN(rawRSpan) ? 1 : Math.min(200, Math.max(0, rawRSpan))
      if (cSpan > 1 || rSpan > 1) hadMergedCells = true

      for (let k = 0; k < cSpan; k++) {
        while (rowCells[colCursor] !== undefined) colCursor++
        rowCells[colCursor] = text
        if (rSpan !== 1) {
          activeSpans.set(colCursor, {
            text,
            remaining: rSpan === 0 ? 200 : rSpan - 1,
          })
        }
        colCursor++
      }
    }
    grid.push(rowCells)
  }

  const width = grid.reduce((mx, r) => Math.max(mx, r.length), 0)
  const headerMatrix = grid.slice(0, headerCount)
  const usedNames = new Set<string>()
  const columns = Array.from({ length: width }, (_, colIdx) => {
    const parts: string[] = []
    for (const hRow of headerMatrix) {
      const cellVal = (hRow[colIdx] ?? '').trim()
      if (cellVal && parts[parts.length - 1] !== cellVal) {
        parts.push(cellVal)
      }
    }
    const base = parts.join('_') || `列_${colIdx + 1}`
    let unique = base
    let suffix = 2
    while (usedNames.has(unique.toLowerCase())) {
      unique = `${base}_${suffix++}`
    }
    usedNames.add(unique.toLowerCase())
    return unique
  })

  const dataRows = grid.slice(headerCount).map(r =>
    Object.fromEntries(columns.map((col, idx) => [col, r[idx] ?? '']))
  )

  return {
    columns,
    rows: dataRows,
    rowCount: dataRows.length,
    hadMergedCells,
  }
}

/**
 * 2. JSON Path / JMESPath-lite projector for XHR/Fetch Network API Taps & JSON attributes.
 */
export function queryJsonPath(root: unknown, rawExpr: string): unknown {
  const expr = String(rawExpr ?? '').trim().replace(/^\$\.?/, '')
  if (!expr) return root

  const tokens = expr
    .replace(/\[\*\]/g, '.[]')
    .split('.')
    .map(s => s.trim())
    .filter(Boolean)

  function step(current: unknown, idx: number): unknown {
    if (idx >= tokens.length || current === null || current === undefined) return current
    const tok = tokens[idx]!
    if (tok === '[]') {
      if (!Array.isArray(current)) return []
      const mapped = current.map(item => step(item, idx + 1))
      return mapped.flatMap(x => (Array.isArray(x) && tokens[idx + 1] === '[]' ? x : [x]))
    }
    const arrIdxMatch = /^([a-zA-Z0-9_-]+)\[(\d+)\]$/.exec(tok)
    if (arrIdxMatch) {
      const key = arrIdxMatch[1]!
      const pos = Number(arrIdxMatch[2])
      if (typeof current === 'object' && !Array.isArray(current)) {
        const arr = (current as Record<string, unknown>)[key]
        if (Array.isArray(arr)) return step(arr[pos], idx + 1)
      }
      return undefined
    }
    if (Array.isArray(current)) {
      return current.map(item => step(item, idx)).filter(v => v !== undefined)
    }
    if (typeof current === 'object') {
      return step((current as Record<string, unknown>)[tok], idx + 1)
    }
    return undefined
  }

  return step(root, 0)
}

export function extractRowsFromApiTapPayload(
  payloads: readonly unknown[],
  itemsPath: string,
  fieldMappings: ReadonlyArray<{ name: string; jsonPath: string; cleaners?: CleanerOp[] }>
): Record<string, string>[] {
  const out: Record<string, string>[] = []
  for (const p of payloads) {
    const target = itemsPath.trim() ? queryJsonPath(p, itemsPath) : p
    const items = Array.isArray(target)
      ? target
      : target && typeof target === 'object'
        ? [target]
        : []
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      const row: Record<string, string> = {}
      for (const fm of fieldMappings) {
        const raw = queryJsonPath(item, fm.jsonPath)
        const strVal =
          raw === null || raw === undefined
            ? ''
            : Array.isArray(raw)
              ? raw.map(x => String(x ?? '')).join(', ')
              : typeof raw === 'object'
                ? JSON.stringify(raw)
                : String(raw)
        row[fm.name] = fm.cleaners?.length ? applyCleaners(strVal, fm.cleaners) : strVal.trim()
      }
      out.push(row)
    }
  }
  return out
}

/**
 * 3. Scrapling-style `findSimilarElements`: from a single example element/selector,
 *    discover structurally analogous peer elements across the ENTIRE document (even across containers).
 */
export function findSimilarElements(
  htmlOrDoc: string | Document,
  exampleSelector: string
): SimilarPeerGroup | null {
  const doc =
    typeof htmlOrDoc === 'string'
      ? new DOMParser().parseFromString(htmlOrDoc, 'text/html')
      : htmlOrDoc
  let seed: Element | null = null
  try {
    seed = doc.querySelector(exampleSelector)
  } catch {
    return null
  }
  if (!seed) return null

  const seedTag = seed.localName
  const seedParentTag = seed.parentElement?.localName ?? ''
  const seedGrandTag = seed.parentElement?.parentElement?.localName ?? ''
  const seedChildTags = Array.from(seed.children)
    .slice(0, 6)
    .map(c => c.localName)
  const seedStableCls = Array.from(seed.classList).filter(c => !isHashOrUtilityClass(c))
  const seedAttrKeys = Array.from(seed.attributes)
    .map(a => a.name)
    .filter(n => !['class', 'id', 'style', 'href', 'src'].includes(n))

  const peers: Element[] = []
  for (const cand of Array.from(doc.querySelectorAll(seedTag)).slice(0, 600)) {
    if (cand.closest('nav, footer, aside, script, style')) continue
    let sim = 0.35 // matching tag base
    if (cand.parentElement?.localName === seedParentTag) sim += 0.2
    if (cand.parentElement?.parentElement?.localName === seedGrandTag) sim += 0.1
    const cKids = Array.from(cand.children)
      .slice(0, 6)
      .map(c => c.localName)
    if (seedChildTags.length === 0 && cKids.length === 0) {
      sim += 0.2
    } else if (seedChildTags.length > 0 && cKids.length > 0) {
      const overlap = seedChildTags.filter(t => cKids.includes(t)).length
      sim += (overlap / Math.max(seedChildTags.length, cKids.length)) * 0.25
    }
    const cStable = Array.from(cand.classList).filter(c => !isHashOrUtilityClass(c))
    if (seedStableCls.length > 0 && seedStableCls.some(c => cStable.includes(c))) {
      sim += 0.15
    }
    if (seedAttrKeys.length > 0 && seedAttrKeys.some(k => cand.hasAttribute(k))) {
      sim += 0.1
    }
    if (sim >= 0.72) peers.push(cand)
  }

  if (peers.length === 0) return null

  // Synthesize minimal shared clean CSS & XPath covering the discovered peers
  const commonCls = seedStableCls.find(c => peers.every(p => p.classList.contains(c)))
  const parentCommonCls = Array.from(seed.parentElement?.classList ?? [])
    .filter(c => !isHashOrUtilityClass(c))
    .find(c => peers.every(p => p.parentElement?.classList.contains(c)))

  const suggestedCss = commonCls
    ? `${seedTag}.${commonCls}`
    : parentCommonCls && seedParentTag
      ? `${seedParentTag}.${parentCommonCls} > ${seedTag}`
      : seedParentTag
        ? `${seedParentTag} > ${seedTag}`
        : seedTag

  const suggestedXPath = commonCls
    ? `//${seedTag}[contains(concat(' ',normalize-space(@class),' '),' ${commonCls} ')]`
    : parentCommonCls && seedParentTag
      ? `//${seedParentTag}[contains(concat(' ',normalize-space(@class),' '),' ${parentCommonCls} ')]/${seedTag}`
      : seedParentTag
        ? `//${seedParentTag}/${seedTag}`
        : `//${seedTag}`

  return {
    sampleTag: seedTag,
    peerCount: peers.length,
    suggestedCss,
    suggestedXPath,
    sampleTexts: peers
      .slice(0, 5)
      .map(p => (p.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 60)),
  }
}

/**
 * 4. Crawl4AI-style Zero-LLM Compiled Regex Entity Extractor.
 */
const ENTITY_PATTERNS: ReadonlyArray<{ kind: RegexEntityKind; re: RegExp }> = [
  { kind: 'email', re: /\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,12}\b/g },
  { kind: 'url', re: /\bhttps?:\/\/[^\s"'<>)\]]+/gi },
  { kind: 'price', re: /(?:[¥$€£]|RMB|USD|CNY|GBP)\s*\d[\d,]*(?:\.\d{1,2})?/gi },
  { kind: 'date', re: /\b\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?/g },
  { kind: 'phone', re: /(?:\+?86[-\s]?)?1[3-9]\d{9}\b|\+\d{1,3}[-\s]\d{2,4}[-\s]\d{4,8}\b/g },
  { kind: 'sku_or_isbn', re: /\b(?:ISBN(?:-1[03])?:?\s*[0-9Xx-]{10,17}|[A-Z]{2,5}-\d{4,10})\b/g },
  { kind: 'ipv4', re: /\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\b/g },
]

export function extractEntitiesZeroLlm(
  textOrHtml: string,
  kinds?: readonly RegexEntityKind[]
): ExtractedEntity[] {
  const plain = textOrHtml.includes('<')
    ? (new DOMParser().parseFromString(textOrHtml, 'text/html').body?.textContent ?? textOrHtml)
    : textOrHtml
  const allow = kinds && kinds.length > 0 ? new Set(kinds) : null
  const counts = new Map<string, ExtractedEntity>()

  for (const { kind, re } of ENTITY_PATTERNS) {
    if (allow && !allow.has(kind)) continue
    const cloneRe = new RegExp(re.source, re.flags)
    let m: RegExpExecArray | null
    while ((m = cloneRe.exec(plain)) !== null) {
      const val = m[0].trim()
      const key = `${kind}:${val}`
      const cur = counts.get(key)
      if (cur) {
        cur.count += 1
      } else {
        counts.set(key, { kind, value: val, count: 1 })
      }
      if (counts.size >= 300) break
    }
  }
  return Array.from(counts.values())
}

/**
 * 5. REA-style 3-Phase HAR API Archaeologist (Inspect -> Trace -> Reconstruct).
 *    Strictly strips sensitive query tokens, cookies, and headers.
 */
const SECRET_PARAM_RE =
  /^(?:token|access_token|refresh_token|auth|apikey|api_key|key|secret|sig|signature|password|session|cookie|csrf)$/i

function inferScalarType(values: readonly unknown[]): HarFieldSchema['inferredType'] {
  const nonNull = values.filter(v => v !== null && v !== undefined && v !== '')
  if (nonNull.length === 0) return 'string'
  if (nonNull.every(v => typeof v === 'boolean')) return 'boolean'
  if (nonNull.every(v => typeof v === 'number' && Number.isInteger(v))) return 'integer'
  if (nonNull.every(v => typeof v === 'number' || (typeof v === 'string' && /^-?\d+\.\d+$/.test(v)))) {
    return 'decimal'
  }
  if (nonNull.every(v => typeof v === 'string' && /^https?:\/\//i.test(v))) return 'url'
  if (nonNull.every(v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2})?/.test(v))) {
    return 'iso_date'
  }
  return 'string'
}

function findBestArrayInJson(body: unknown): { path: string; items: Record<string, unknown>[] } | null {
  if (Array.isArray(body)) {
    const objs = body.filter(x => x && typeof x === 'object' && !Array.isArray(x)) as Record<
      string,
      unknown
    >[]
    if (objs.length >= 1) return { path: '$', items: objs }
  }
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    let best: { path: string; items: Record<string, unknown>[] } | null = null
    const walk = (node: Record<string, unknown>, prefix: string, depth: number) => {
      if (depth > 4) return
      for (const [k, v] of Object.entries(node)) {
        if (SECRET_PARAM_RE.test(k)) continue
        const curPath = prefix ? `${prefix}.${k}` : k
        if (Array.isArray(v)) {
          const objs = v.filter(x => x && typeof x === 'object' && !Array.isArray(x)) as Record<
            string,
            unknown
          >[]
          if (objs.length >= 1 && (!best || objs.length > best.items.length)) {
            best = { path: curPath, items: objs }
          }
        } else if (v && typeof v === 'object') {
          walk(v as Record<string, unknown>, curPath, depth + 1)
        }
      }
    }
    walk(body as Record<string, unknown>, '', 0)
    return best
  }
  return null
}

export function analyzeHarApiArchaeology(harJsonText: string): HarEndpointArchaeology[] {
  let root: Record<string, unknown>
  try {
    root = JSON.parse(harJsonText) as Record<string, unknown>
  } catch {
    throw new Error('不是有效的 HAR JSON 文本。')
  }
  const log = root?.log as Record<string, unknown> | undefined
  const entries = Array.isArray(log?.entries) ? (log!.entries as Record<string, unknown>[]) : []
  if (entries.length === 0) return []

  type ParsedCall = {
    method: string
    cleanBaseUrl: string
    safeParams: Record<string, string>
    itemsPath: string
    items: Record<string, unknown>[]
  }

  const groups = new Map<string, ParsedCall[]>()

  for (const entry of entries.slice(0, 500)) {
    const req = entry.request as Record<string, unknown> | undefined
    const res = entry.response as Record<string, unknown> | undefined
    const content = res?.content as Record<string, unknown> | undefined
    const method = typeof req?.method === 'string' ? req.method.toUpperCase() : 'GET'
    const status = typeof res?.status === 'number' ? res.status : 0
    if (status < 200 || status >= 300) continue
    const rawBody = typeof content?.text === 'string' ? content.text.trim() : ''
    if (!rawBody || (!rawBody.startsWith('{') && !rawBody.startsWith('['))) continue

    let u: URL
    try {
      u = new URL(String(req?.url ?? ''))
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue
    } catch {
      continue
    }

    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(rawBody)
    } catch {
      continue
    }
    const bestArr = findBestArrayInJson(parsedJson)
    if (!bestArr) continue

    const safeParams: Record<string, string> = {}
    for (const [k, v] of u.searchParams.entries()) {
      if (SECRET_PARAM_RE.test(k) || /^(?:utm_|_t$|timestamp$)/i.test(k)) continue
      safeParams[k] = v
    }
    const paramTemplate = Object.keys(safeParams)
      .sort()
      .map(k => `${k}={${k}}`)
      .join('&')
    const cleanBaseUrl = `${u.origin}${u.pathname}`
    const groupKey = `${method} ${cleanBaseUrl}${paramTemplate ? '?' + paramTemplate : ''}`

    const list = groups.get(groupKey) ?? []
    list.push({
      method,
      cleanBaseUrl,
      safeParams,
      itemsPath: bestArr.path,
      items: bestArr.items,
    })
    groups.set(groupKey, list)
  }

  const results: HarEndpointArchaeology[] = []
  for (const [routeTemplate, calls] of groups.entries()) {
    const first = calls[0]!
    let paginationStyle: HarEndpointArchaeology['paginationStyle'] = 'single'
    let paginationParam: string | null = null

    // Compare query params across calls to detect pagination style
    const paramKeys = Object.keys(first.safeParams)
    for (const pk of paramKeys) {
      const vals = [...new Set(calls.map(c => c.safeParams[pk] ?? '').filter(Boolean))]
      if (/^(?:cursor|next_cursor|after|page_token)$/i.test(pk)) {
        paginationStyle = 'cursor_token'
        paginationParam = pk
        break
      }
      if (/^(?:offset|skip|start)$/i.test(pk)) {
        paginationStyle = 'offset_limit'
        paginationParam = pk
        break
      }
      if (/^(?:page|p|pageNum|page_num|pn)$/i.test(pk) || (vals.length >= 2 && vals.every(v => /^\d+$/.test(v)))) {
        paginationStyle = 'page_param'
        paginationParam = pk
        break
      }
    }

    const allItems = calls.flatMap(c => c.items).slice(0, 200)
    const keySet = new Set<string>()
    for (const it of allItems.slice(0, 30)) {
      for (const k of Object.keys(it)) {
        if (!SECRET_PARAM_RE.test(k) && !k.startsWith('__')) keySet.add(k)
      }
    }

    const schema: HarFieldSchema[] = Array.from(keySet)
      .slice(0, 24)
      .map(col => {
        const colVals = allItems.map(it => it[col])
        const nonEmpty = colVals.filter(v => v !== null && v !== undefined && v !== '')
        const uniqueScalars = new Set(
          nonEmpty
            .filter(v => typeof v === 'string' || typeof v === 'number')
            .map(v => String(v))
        )
        const inferredType = inferScalarType(colVals)
        const isPk =
          allItems.length >= 2 &&
          uniqueScalars.size === allItems.length &&
          (/^(?:id|uid|sku|slug|code|url|isbn)$/i.test(col) || inferredType !== 'boolean')
        return {
          name: col,
          inferredType,
          nonNullRatio: Math.round((nonEmpty.length / Math.max(1, allItems.length)) * 100) / 100,
          isPrimaryKeyCandidate: isPk,
        }
      })

    // Synthesize paginated URL list if page_param detected
    const reconstructedUrls: string[] = []
    if (paginationStyle === 'page_param' && paginationParam && first.method === 'GET') {
      for (let p = 1; p <= Math.max(3, calls.length); p++) {
        const u = new URL(first.cleanBaseUrl)
        for (const [k, v] of Object.entries(first.safeParams)) {
          u.searchParams.set(k, k === paginationParam ? String(p) : v)
        }
        reconstructedUrls.push(u.href)
      }
    } else {
      for (const c of calls.slice(0, 10)) {
        const u = new URL(c.cleanBaseUrl)
        for (const [k, v] of Object.entries(c.safeParams)) u.searchParams.set(k, v)
        if (!reconstructedUrls.includes(u.href)) reconstructedUrls.push(u.href)
      }
    }

    const tableSlug =
      first.cleanBaseUrl
        .split('/')
        .filter(Boolean)
        .slice(-1)[0]
        ?.toLowerCase()
        .replace(/[^a-z0-9_]/g, '_')
        .replace(/^[^a-z]+/, '') || 'api_items'

    const sqlCols = schema.map(s => {
      const sqlType =
        s.inferredType === 'integer'
          ? 'INTEGER'
          : s.inferredType === 'decimal'
            ? 'REAL'
            : 'TEXT'
      return `  "${s.name.replace(/"/g, '""')}" ${sqlType}`
    })
    const sqliteDdl = `CREATE TABLE IF NOT EXISTS "${tableSlug}" (\n  "_row_hash" TEXT PRIMARY KEY,\n${sqlCols.join(',\n')}\n);`

    let reconstructedWorkflow: WorkflowDocV2 | undefined
    if (reconstructedUrls.length > 0 && schema.length > 0) {
      const pk = schema.find(s => s.isPrimaryKeyCandidate)?.name ?? schema[0]!.name
      try {
        reconstructedWorkflow = validateDocV2({
          version: '2.0',
          name: `HAR重构接口采集_${tableSlug}`.slice(0, 60),
          enginePolicy: 'playwright',
          settings: { timeoutSec: 20, disableImages: true, dedupFields: [pk] },
          root: {
            id: 'nav_har_1',
            type: 'navigate',
            name: '打开接口起始地址',
            url: reconstructedUrls[0]!,
            children: [
              {
                id: 'loop_har_urls',
                type: 'loop',
                name: '分页接口URL队列',
                loopType: 'URLList',
                items: reconstructedUrls,
                maxIterations: reconstructedUrls.length,
                children: [
                  {
                    id: 'ext_har_1',
                    type: 'extract_data',
                    name: '提取接口响应字段',
                    useLoopItem: false,
                    triggers: [],
                    fields: schema.slice(0, 12).map((s, idx) => ({
                      id: `f_har_${idx + 1}`,
                      name: s.name,
                      extractType: 'ExtractText' as const,
                      selectorKind: 'css' as const,
                      useRelative: false,
                      relativeSelector: '',
                      absSelector: 'body',
                      cleaners: [{ type: 'Trim' as const }],
                    })),
                  },
                ],
              },
            ],
          },
        })
      } catch {
        reconstructedWorkflow = undefined
      }
    }

    results.push({
      routeTemplate,
      method: first.method,
      sampleCount: calls.length,
      paginationStyle,
      paginationParam,
      itemsJsonPath: first.itemsPath,
      totalSampleRows: allItems.length,
      schema,
      reconstructedUrls,
      sqliteDdl,
      reconstructedWorkflow,
    })
  }

  return results
}
