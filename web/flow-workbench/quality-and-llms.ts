export type QualityGateSpec = {
  minRecords: number
  requiredFields: string[]
  urlFields: string[]
  minTextLengths: Record<string, number>
  uniqueBy?: string
  maxNullRatio?: number
}

export type QualityReviewReport = {
  ok: boolean
  status: 'accepted' | 'needs_repair'
  totalRows: number
  validRows: number
  nullRatio: number
  duplicateKeyCount: number
  issues: string[]
}

export type RowChangeDiff = {
  key: string
  status: 'new' | 'changed' | 'same' | 'removed'
  changedFields: Array<{ column: string; before: string; after: string }>
}

export type DatasetChangeSummary = {
  newCount: number
  changedCount: number
  sameCount: number
  removedCount: number
  diffs: RowChangeDiff[]
}

export type LlmsTxtCorpus = {
  llmsTxt: string
  llmsFullTxt: string
  entryCount: number
  totalChars: number
}

function isAbsoluteHttpUrl(val: string): boolean {
  try {
    const u = new URL(val.trim())
    return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.hostname)
  } catch {
    return false
  }
}

function hasNonEmptyCell(row: Record<string, string>): boolean {
  return Object.values(row).some(v => String(v ?? '').trim().length > 0)
}

/**
 * 1. Declarative OutputReview Quality Gate (catches fake pagination, empty fields, broken URLs, truncated bodies).
 */
export function reviewDatasetQuality(
  rows: readonly Record<string, string>[],
  spec: QualityGateSpec
): QualityReviewReport {
  const issues: string[] = []
  const validRows = rows.filter(hasNonEmptyCell).length

  if (validRows < spec.minRecords) {
    issues.push(`有效记录仅 ${validRows} 条，低于质量门禁最低要求（${spec.minRecords} 条）。`)
  }

  const allCols = rows[0] ? Object.keys(rows[0]) : []
  let emptyCells = 0
  const totalCells = Math.max(1, rows.length * Math.max(1, allCols.length))
  for (const r of rows) {
    for (const c of allCols) {
      if (!String(r[c] ?? '').trim()) emptyCells++
    }
  }
  const nullRatio = rows.length === 0 ? 1 : Math.round((emptyCells / totalCells) * 1000) / 1000
  if (spec.maxNullRatio !== undefined && rows.length > 0 && nullRatio > spec.maxNullRatio) {
    issues.push(
      `整体空值率达 ${Math.round(nullRatio * 100)}%，超过上限 ${Math.round(spec.maxNullRatio * 100)}%。`
    )
  }

  for (const reqField of spec.requiredFields) {
    const missing = rows.filter(r => !String(r[reqField] ?? '').trim()).length
    if (missing > 0) {
      issues.push(`必填字段「${reqField}」存在 ${missing} 条空值记录。`)
    }
  }

  for (const urlField of spec.urlFields) {
    const badUrl = rows.filter(r => !isAbsoluteHttpUrl(String(r[urlField] ?? ''))).length
    if (badUrl > 0) {
      issues.push(`网址字段「${urlField}」存在 ${badUrl} 条非绝对 HTTP(S) URL。`)
    }
  }

  for (const [field, minLen] of Object.entries(spec.minTextLengths)) {
    if (minLen <= 0) continue
    const shortCount = rows.filter(r => String(r[field] ?? '').trim().length < minLen).length
    if (shortCount > 0) {
      issues.push(`正文字段「${field}」有 ${shortCount} 条少于最低字符数 ${minLen}（疑似正文截断或空壳）。`)
    }
  }

  let duplicateKeyCount = 0
  if (spec.uniqueBy?.trim()) {
    const uk = spec.uniqueBy.trim()
    const seen = new Set<string>()
    let emptyKeys = 0
    for (const r of rows) {
      const kv = String(r[uk] ?? '').trim()
      if (!kv) {
        emptyKeys++
        continue
      }
      if (seen.has(kv)) duplicateKeyCount++
      else seen.add(kv)
    }
    if (emptyKeys > 0 || duplicateKeyCount > 0) {
      issues.push(
        `唯一键「${uk}」检出 ${duplicateKeyCount} 条重复、${emptyKeys} 条空键（疑似翻页未生效导致重复采同页）。`
      )
    }
  }

  const ok = issues.length === 0
  return {
    ok,
    status: ok ? 'accepted' : 'needs_repair',
    totalRows: rows.length,
    validRows,
    nullRatio,
    duplicateKeyCount,
    issues,
  }
}

/**
 * 2. Firecrawl-style stateful dataset changeTracking diff engine.
 */
export function computeDatasetChangeDiff(
  previousRows: readonly Record<string, string>[],
  currentRows: readonly Record<string, string>[],
  keyField: string
): DatasetChangeSummary {
  const prevMap = new Map<string, Record<string, string>>()
  for (const r of previousRows) {
    const k = String(r[keyField] ?? '').trim()
    if (k) prevMap.set(k, r)
  }

  const curSeen = new Set<string>()
  const diffs: RowChangeDiff[] = []
  let newCount = 0
  let changedCount = 0
  let sameCount = 0
  let removedCount = 0

  for (const cur of currentRows) {
    const k = String(cur[keyField] ?? '').trim()
    if (!k) continue
    curSeen.add(k)
    const old = prevMap.get(k)
    if (!old) {
      newCount++
      diffs.push({ key: k, status: 'new', changedFields: [] })
      continue
    }
    const cols = [...new Set([...Object.keys(old), ...Object.keys(cur)])].filter(
      c => !c.startsWith('_')
    )
    const changedFields: Array<{ column: string; before: string; after: string }> = []
    for (const c of cols) {
      const bv = String(old[c] ?? '')
      const av = String(cur[c] ?? '')
      if (bv !== av) {
        changedFields.push({ column: c, before: bv, after: av })
      }
    }
    if (changedFields.length > 0) {
      changedCount++
      diffs.push({ key: k, status: 'changed', changedFields })
    } else {
      sameCount++
    }
  }

  for (const [oldKey] of prevMap.entries()) {
    if (!curSeen.has(oldKey)) {
      removedCount++
      diffs.push({ key: oldKey, status: 'removed', changedFields: [] })
    }
  }

  return { newCount, changedCount, sameCount, removedCount, diffs }
}

/**
 * 3. Standardized `llms.txt` & `llms-full.txt` Knowledge Pack Generator.
 */
export function generateLlmsTxtCorpus(
  siteTitle: string,
  rows: readonly Record<string, string>[],
  options?: { titleField?: string; urlField?: string; bodyField?: string; siteSummary?: string }
): LlmsTxtCorpus {
  const cols = rows[0] ? Object.keys(rows[0]) : []
  const titleCol =
    options?.titleField ??
    cols.find(c => /标题|书名|名称|title|name/i.test(c)) ??
    cols[0] ??
    'title'
  const urlCol =
    options?.urlField ?? cols.find(c => /网址|链接|url|href|link/i.test(c)) ?? ''
  const bodyCol =
    options?.bodyField ??
    cols.find(c => /markdown|正文|内容|摘要|description|text|body/i.test(c)) ??
    ''

  const cleanHeader = siteTitle.trim() || '采集知识库语料'
  const summaryLine =
    options?.siteSummary?.trim() ||
    `由 Seitti 个人采集工作台自动生成的标准化 AI 知识索引（共 ${rows.length} 条记录）。`

  const indexBullets: string[] = []
  const fullSections: string[] = [`# ${cleanHeader}\n\n> ${summaryLine}`]

  rows.forEach((row, idx) => {
    const title = (row[titleCol] ?? '').replace(/\s+/g, ' ').trim() || `条目 ${idx + 1}`
    const url = urlCol ? (row[urlCol] ?? '').trim() : ''
    const rawBody = bodyCol
      ? (row[bodyCol] ?? '').trim()
      : cols
          .filter(c => c !== titleCol && c !== urlCol && !c.startsWith('_'))
          .map(c => `- **${c}**: ${(row[c] ?? '').trim()}`)
          .join('\n')

    const oneLinePreview = rawBody.replace(/\s+/g, ' ').slice(0, 110)
    if (url) {
      indexBullets.push(`- [${title}](${url}): ${oneLinePreview}`)
    } else {
      indexBullets.push(`- **${title}**: ${oneLinePreview}`)
    }

    const metaBlock = url ? `Source: ${url}\n\n` : ''
    fullSections.push(`---\n\n## ${title}\n\n${metaBlock}${rawBody}`)
  })

  const llmsTxt = `# ${cleanHeader}\n\n> ${summaryLine}\n\n## Docs & Records\n\n${indexBullets.join('\n')}\n`
  const llmsFullTxt = `${fullSections.join('\n\n')}\n`

  return {
    llmsTxt,
    llmsFullTxt,
    entryCount: rows.length,
    totalChars: llmsFullTxt.length,
  }
}
