export type M1ExportFormat = 'xlsx' | 'csv' | 'json' | 'html' | 'xml'

export type M1DatabaseOption = 'SqlServer' | 'MySql' | 'Oracle' | 'PostgreSql'

export type M1ProjectedData = {
  columns: string[]
  rows: string[][]
}

export type M1HtmlRecordFile = {
  filename: string
  content: string
}

/**
 * FR-EXP-11 / RC-04 / D-12:
 * Projects rows using ONLY selected fields while ALWAYS preserving `allFields` original order
 * (never the order in which checkboxes were clicked).
 */
export function projectM1ExportData(
  rows: readonly Record<string, string>[],
  allFields: readonly string[],
  selectedFields: readonly string[],
  options?: {
    columnAliases?: Record<string, string>
    dedup?: boolean
    allowEmpty?: boolean
  }
): M1ProjectedData {
  const chosenSet = new Set(selectedFields.filter(f => f.trim().length > 0))
  const orderedSource = allFields.filter(f => chosenSet.has(f))
  if (orderedSource.length === 0) {
    throw new Error('请至少选择一个导出字段。')
  }
  if (rows.length === 0 && !options?.allowEmpty) {
    throw new Error('暂无可导出的数据')
  }
  const aliases = options?.columnAliases ?? {}
  const finalCols = orderedSource.map(col => (Object.hasOwn(aliases, col) ? aliases[col]?.trim() || col : col))
  if (new Set(finalCols).size !== finalCols.length) throw new Error('导出字段重名，未写出文件。')

  const seen = new Set<string>()
  const outRows: string[][] = []
  for (const r of rows) {
    const projected = orderedSource.map(col => String(r[col] ?? ''))
    if (options?.dedup) {
      const sig = JSON.stringify(projected)
      if (seen.has(sig)) continue
      seen.add(sig)
    }
    outRows.push(projected)
  }
  if (outRows.length === 0 && !options?.allowEmpty) {
    throw new Error('暂无可导出的数据')
  }
  return { columns: finalCols, rows: outRows }
}

/**
 * FR-EXP-05 / D-04:
 * RFC 4180 CSV with UTF-8 BOM (default true) and LF line endings.
 */
export function escapeM1CsvCell(raw: string): string {
  const s = String(raw ?? '')
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`
  }
  return s
}

export function serializeM1Csv(
  columns: readonly string[],
  rows: readonly (readonly string[])[],
  options?: { includeBom?: boolean }
): string {
  const includeBom = options?.includeBom ?? true
  const lines: string[] = [columns.map(escapeM1CsvCell).join(',')]
  for (const row of rows) {
    lines.push(row.map(escapeM1CsvCell).join(','))
  }
  const body = lines.join('\n')
  return includeBom ? `\uFEFF${body}` : body
}

/**
 * FR-EXP-06 / TC-11:
 * UTF-8 JSON array preserving original field order and keeping empty string keys.
 */
export function serializeM1Json(
  columns: readonly string[],
  rows: readonly (readonly string[])[],
  indent = 2
): string {
  const objs = rows.map(row => {
    const rec: Record<string, string> = Object.create(null)
    for (let i = 0; i < columns.length; i++) {
      rec[columns[i]!] = String(row[i] ?? '')
    }
    return rec
  })
  return JSON.stringify(objs, null, indent)
}

export function escapeM1Html(raw: string): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * FR-EXP-07 / D-06 / RC-05:
 * One standalone HTML document per record: `<baseName>(1).html` .. `<baseName>(N).html`.
 * `<title>` uses `<taskName> - <index>` (NEVER an absolute local filesystem path).
 */
export function serializeM1HtmlFiles(
  columns: readonly string[],
  rows: readonly (readonly string[])[],
  options: { taskName: string; baseName: string }
): M1HtmlRecordFile[] {
  const safeBase =
    options.baseName
      .trim()
      .replace(/\.html?$/i, '')
      .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '_') || 'export'
  const safeTitlePrefix = options.taskName.trim() || safeBase

  return rows.map((row, idx) => {
    const num = idx + 1
    const title = escapeM1Html(`${safeTitlePrefix} - ${num}`)
    const sections = columns
      .map((col, ci) => `<h3>${escapeM1Html(col)}</h3><p>${escapeM1Html(row[ci] ?? '')}</p>`)
      .join('')
    const content = [
      '<!DOCTYPE html>',
      '<html>',
      `<head><meta charset='utf-8'><title>${title}</title></head>`,
      `<body><div>${sections}</div></body>`,
      '</html>',
    ].join('\n')
    return {
      filename: `${safeBase}(${num}).html`,
      content,
    }
  })
}

export function escapeM1XmlText(raw: string): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * FR-EXP-08 / D-09 / RC-06:
 * Keeps Chinese / Unicode valid XML NameChars intact (`标题`, `标题链接`), replaces illegal chars
 * and spaces with `_`, prefixes `_` if starting with a digit/dash/dot or `xml`, and deduplicates.
 */
export function sanitizeXmlTagName(raw: string, used: Set<string>): string {
  let tag = String(raw ?? '')
    .trim()
    .replace(/[^\p{L}\p{N}_\-.]/gu, '_')
    .replace(/^_+/, m => (m.length > 1 ? '_' : m))
  if (!tag) tag = 'field'
  if (/^[\d\-.]/.test(tag) || /^xml/i.test(tag)) {
    tag = `_${tag}`
  }
  let candidate = tag
  let suffix = 2
  while (used.has(candidate)) {
    candidate = `${tag}_${suffix++}`
  }
  used.add(candidate)
  return candidate
}

export function serializeM1Xml(
  columns: readonly string[],
  rows: readonly (readonly string[])[]
): string {
  const used = new Set<string>()
  const safeTags = columns.map(c => sanitizeXmlTagName(c, used))
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<root>',
  ]
  for (const row of rows) {
    lines.push('  <items>')
    for (let i = 0; i < safeTags.length; i++) {
      const tag = safeTags[i]!
      lines.push(`    <${tag}>${escapeM1XmlText(row[i] ?? '')}</${tag}>`)
    }
    lines.push('  </items>')
  }
  lines.push('</root>')
  return lines.join('\n') + '\n'
}

export function renderM1ExportPreview(
  format: M1ExportFormat,
  projected: M1ProjectedData,
  options?: { taskName?: string; baseName?: string; includeBom?: boolean }
): string {
  switch (format) {
    case 'csv':
      return serializeM1Csv(projected.columns, projected.rows, {
        includeBom: options?.includeBom ?? true,
      })
    case 'json':
      return serializeM1Json(projected.columns, projected.rows)
    case 'xml':
      return serializeM1Xml(projected.columns, projected.rows)
    case 'html': {
      const files = serializeM1HtmlFiles(projected.columns, projected.rows.slice(0, 1), {
        taskName: options?.taskName ?? '导出任务',
        baseName: options?.baseName ?? 'export',
      })
      return `<!-- 共将生成 ${projected.rows.length} 个独立 HTML 文件，以下为第 1 份 (${files[0]?.filename ?? ''}) 预览 -->\n${files[0]?.content ?? ''}`
    }
    case 'xlsx':
      return `[Excel(xlsx) · Sheet1 · 共 ${projected.rows.length} 行 × ${projected.columns.length} 列，点击「确定」由本机 XlsxWriter 原子落盘]`
  }
}
