export type HydrationSourceKind =
  | 'next_data'
  | 'nuxt_data'
  | 'ld_json'
  | 'opengraph'
  | 'raw_json'

export type HydrationCandidate = {
  id: string
  sourceKind: HydrationSourceKind
  title: string
  jsonPath: string
  itemCount: number
  columns: string[]
  rows: Record<string, string>[]
}

const SENSITIVE_KEY_RE =
  /^(?:cookie|cookies|token|accesstoken|refreshtoken|password|passwd|secret|apikey|authorization|sessionid|csrf|xsrf|signature|sig)$/i

function flattenScalarObject(
  obj: Record<string, unknown>,
  prefix = '',
  depth = 0
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (SENSITIVE_KEY_RE.test(k) || k.startsWith('__')) continue
    const colKey = prefix ? `${prefix}_${k}` : k
    if (v === null || v === undefined) continue
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      const s = String(v).trim()
      if (s.length <= 2000) out[colKey] = s
    } else if (Array.isArray(v) && v.every(x => typeof x === 'string' || typeof x === 'number')) {
      out[colKey] = v.slice(0, 12).join(', ')
    } else if (depth < 1 && typeof v === 'object' && !Array.isArray(v)) {
      Object.assign(out, flattenScalarObject(v as Record<string, unknown>, colKey, depth + 1))
    }
  }
  return out
}

function collectObjectArraysFromJson(
  root: unknown,
  sourceKind: HydrationSourceKind,
  labelPrefix: string
): HydrationCandidate[] {
  const found: HydrationCandidate[] = []
  let visited = 0

  function walk(val: unknown, path: string, depth: number): void {
    if (++visited > 1500 || depth > 7 || val === null || val === undefined) return
    if (Array.isArray(val)) {
      const objItems = val.filter(
        x => x !== null && typeof x === 'object' && !Array.isArray(x)
      ) as Record<string, unknown>[]
      if (objItems.length >= 2 && objItems.length === val.length) {
        const rows = objItems.slice(0, 200).map(item => flattenScalarObject(item))
        const colCounts = new Map<string, number>()
        for (const r of rows) {
          for (const k of Object.keys(r)) {
            colCounts.set(k, (colCounts.get(k) ?? 0) + 1)
          }
        }
        const columns = Array.from(colCounts.entries())
          .filter(([, cnt]) => cnt >= Math.ceil(rows.length * 0.4))
          .map(([k]) => k)
          .slice(0, 20)
        if (columns.length >= 1) {
          const normalizedRows = rows.map(r =>
            Object.fromEntries(columns.map(c => [c, r[c] ?? '']))
          )
          found.push({
            id: `hyd_${sourceKind}_${found.length + 1}`,
            sourceKind,
            title: `${labelPrefix} · ${path}（${normalizedRows.length} 条 · ${columns.length} 列）`,
            jsonPath: path,
            itemCount: normalizedRows.length,
            columns,
            rows: normalizedRows,
          })
        }
      }
      for (const sub of val.slice(0, 10)) {
        if (sub && typeof sub === 'object') walk(sub, `${path}[]`, depth + 1)
      }
      return
    }
    if (typeof val === 'object') {
      const rec = val as Record<string, unknown>
      // Single Schema.org entity (Product / Article / Book)
      if (sourceKind === 'ld_json' && depth === 0 && typeof rec['@type'] === 'string') {
        if (Array.isArray(rec.itemListElement)) {
          walk(rec.itemListElement, '$.itemListElement', depth + 1)
          return
        }
        const flat = flattenScalarObject(rec)
        const cols = Object.keys(flat).filter(k => k !== '@context').slice(0, 20)
        if (cols.length >= 2) {
          found.push({
            id: `hyd_ld_entity_${found.length + 1}`,
            sourceKind: 'ld_json',
            title: `JSON-LD 实体 (${String(rec['@type'])}) · ${cols.length} 字段`,
            jsonPath: '$',
            itemCount: 1,
            columns: cols,
            rows: [Object.fromEntries(cols.map(c => [c, flat[c] ?? '']))],
          })
        }
      }
      for (const [k, child] of Object.entries(rec)) {
        if (SENSITIVE_KEY_RE.test(k)) continue
        walk(child, `${path}.${k}`, depth + 1)
      }
    }
  }

  walk(root, '$', 0)
  return found
}

export function inspectHydrationAndStructuredData(htmlOrJson: string): HydrationCandidate[] {
  const trimmed = String(htmlOrJson ?? '').trim()
  if (!trimmed) return []

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      return collectObjectArraysFromJson(parsed, 'raw_json', 'JSON 数据源')
    } catch {
      return []
    }
  }

  const doc = new DOMParser().parseFromString(trimmed, 'text/html')
  const out: HydrationCandidate[] = []

  // 1. Next.js __NEXT_DATA__
  const nextScript = doc.querySelector('script#__NEXT_DATA__')
  if (nextScript?.textContent?.trim()) {
    try {
      const parsed: unknown = JSON.parse(nextScript.textContent)
      out.push(...collectObjectArraysFromJson(parsed, 'next_data', 'Next.js Hydration'))
    } catch {
      // ignore malformed JSON
    }
  }

  // 2. Nuxt __NUXT_DATA__
  const nuxtScript = doc.querySelector('script#__NUXT_DATA__')
  if (nuxtScript?.textContent?.trim()) {
    try {
      const parsed: unknown = JSON.parse(nuxtScript.textContent)
      out.push(...collectObjectArraysFromJson(parsed, 'nuxt_data', 'Nuxt Hydration'))
    } catch {
      // ignore
    }
  }

  // 3. Schema.org application/ld+json
  for (const ld of Array.from(doc.querySelectorAll('script[type="application/ld+json"]'))) {
    const raw = ld.textContent?.trim()
    if (!raw) continue
    try {
      const parsed: unknown = JSON.parse(raw)
      out.push(...collectObjectArraysFromJson(parsed, 'ld_json', 'Schema.org JSON-LD'))
    } catch {
      // ignore
    }
  }

  // 4. OpenGraph / Meta tags summary record
  const metaRecord: Record<string, string> = {}
  for (const meta of Array.from(doc.querySelectorAll('meta[property^="og:"], meta[name^="twitter:"]'))) {
    const prop = (meta.getAttribute('property') ?? meta.getAttribute('name') ?? '')
      .replace(/^(?:og:|twitter:)/, 'meta_')
      .replace(/[^a-zA-Z0-9_]/g, '_')
    const content = (meta.getAttribute('content') ?? '').trim()
    if (prop && content) metaRecord[prop] = content
  }
  const metaCols = Object.keys(metaRecord)
  if (metaCols.length >= 2) {
    out.push({
      id: `hyd_og_1`,
      sourceKind: 'opengraph',
      title: `OpenGraph 元数据 · ${metaCols.length} 字段`,
      jsonPath: 'head > meta[property^="og:"]',
      itemCount: 1,
      columns: metaCols,
      rows: [metaRecord],
    })
  }

  return out.slice(0, 8)
}
