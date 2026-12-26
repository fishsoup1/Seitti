import type {
  CheckpointEventRecord,
  ExportFormatV2,
  RunnerErrorItem,
  SuiteExportPayload,
} from './async-runner'

export function buildSuiteExportData(
  rows: readonly Record<string, string>[],
  selectedColumns: readonly string[],
  dedup = false,
  options?: {
    columnAliases?: Record<string, string>
    limitRows?: number
    allowEmpty?: boolean
  }
): SuiteExportPayload {
  const cols = selectedColumns.filter(c => c.trim().length > 0)
  if (!cols.length) throw new Error('请至少选择 1 个导出字段。')
  if (!rows.length && !options?.allowEmpty) throw new Error('当前无可导出的结果行。')

  const aliases = options?.columnAliases ?? {}
  const finalCols = cols.map(c => (aliases[c]?.trim() ? aliases[c]!.trim() : c))
  const cap = Math.min(4000, Math.max(1, options?.limitRows ?? 4000))

  const seen = new Set<string>()
  const outRows: Array<Array<string | number | boolean | null>> = []
  for (const r of rows) {
    const projected = cols.map(c => r[c] ?? '')
    if (dedup) {
      const sig = JSON.stringify(projected)
      if (seen.has(sig)) continue
      seen.add(sig)
    }
    outRows.push(projected)
    if (outRows.length >= cap) break
  }
  if (!outRows.length && !options?.allowEmpty) throw new Error('过滤或去重后无可导出数据。')
  return { columns: finalCols, rows: outRows }
}

export function resolveExportFilename(
  template: string,
  opts: { taskName: string; format: ExportFormatV2; now?: Date }
): string {
  const d = opts.now ?? new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const dateToken = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
  const timeToken = `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  const safeTask =
    opts.taskName
      .trim()
      .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '_')
      .slice(0, 60) || 'cc_scrapy_export'
  const base = (template.trim() || '{task}_{date}')
    .replaceAll('{task}', safeTask)
    .replaceAll('{date}', dateToken)
    .replaceAll('{time}', timeToken)
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '_')
  const ext = opts.format === 'Markdown' ? 'md' : opts.format.toLowerCase()
  return `${base}.${ext}`
}

export function buildDatabaseExportSql(
  dialect: 'sqlite' | 'mysql' | 'postgres',
  rawTableName: string,
  payload: SuiteExportPayload,
  uniqueColumn?: string
): { ddl: string; statement: string; params: Array<Array<string | number | boolean | null>> } {
  const safeIdent = (s: string, fallback: string) => {
    const cleaned = s.trim().replace(/[^a-zA-Z0-9_\u4e00-\u9fa5]/g, '_').slice(0, 60)
    return cleaned || fallback
  }
  const q = (ident: string) => (dialect === 'mysql' ? `\`${ident}\`` : `"${ident}"`)
  const table = safeIdent(rawTableName, 'scraped_items')
  const cols = payload.columns.map((c, idx) => safeIdent(c, `col_${idx + 1}`))
  const uniqueCol = uniqueColumn && payload.columns.includes(uniqueColumn)
    ? cols[payload.columns.indexOf(uniqueColumn)]
    : undefined

  const colDefs = cols.map(c => {
    const typeSql = dialect === 'mysql' ? 'VARCHAR(512)' : 'TEXT'
    return `${q(c)} ${typeSql}${c === uniqueCol ? ' UNIQUE' : ''}`
  })
  const ddl = `CREATE TABLE IF NOT EXISTS ${q(table)} (\n  ${colDefs.join(',\n  ')}\n);`

  const placeholders = cols.map((_, i) => (dialect === 'postgres' ? `$${i + 1}` : '?')).join(', ')
  const colList = cols.map(q).join(', ')
  let statement = `INSERT INTO ${q(table)} (${colList}) VALUES (${placeholders})`
  if (uniqueCol) {
    const updates = cols.filter(c => c !== uniqueCol)
    if (updates.length > 0) {
      if (dialect === 'mysql') {
        statement += ` ON DUPLICATE KEY UPDATE ${updates.map(c => `${q(c)} = VALUES(${q(c)})`).join(', ')}`
      } else {
        statement += ` ON CONFLICT (${q(uniqueCol)}) DO UPDATE SET ${updates.map(c => `${q(c)} = excluded.${q(c)}`).join(', ')}`
      }
    }
  }
  statement += ';'
  return { ddl, statement, params: payload.rows }
}

function escapeCsvCell(val: string | number | boolean | null): string {
  let s = val === null ? '' : String(val)
  if (/^\s*[=+\-@]/.test(s) || /^[\t\n\r]/.test(s)) {
    s = "'" + s
  }
  return `"${s.replace(/"/g, '""')}"`
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function renderTextExportPreview(
  format: ExportFormatV2,
  payload: SuiteExportPayload
): string {
  const objects = payload.rows.map(r =>
    Object.fromEntries(payload.columns.map((c, idx) => [c, r[idx] ?? '']))
  )
  switch (format) {
    case 'Json':
      return JSON.stringify(objects, null, 2)
    case 'Jsonl':
      return objects.map(o => JSON.stringify(o)).join('\n') + '\n'
    case 'Csv': {
      const head = payload.columns.map(c => escapeCsvCell(c)).join(',')
      const body = payload.rows.map(r => r.map(v => escapeCsvCell(v)).join(',')).join('\r\n')
      return `\uFEFF${head}\r\n${body}\r\n`
    }
    case 'Html': {
      const ths = payload.columns.map(c => `<th scope="col">${escapeHtml(c)}</th>`).join('')
      const trs = payload.rows
        .map(
          r =>
            `<tr>${r.map(v => `<td>${escapeHtml(v === null ? '' : String(v))}</td>`).join('')}</tr>`
        )
        .join('')
      return `<!doctype html><html lang="zh"><meta charset="utf-8"><title>采集导出结果</title><table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></html>`
    }
    case 'Markdown': {
      const mdCell = (v: string | number | boolean | null) =>
        (v === null ? '' : String(v)).replace(/\|/g, '\\|').replace(/\r?\n/g, ' <br> ')
      const head = `| ${payload.columns.map(c => mdCell(c)).join(' | ')} |`
      const sep = `| ${payload.columns.map(() => '---').join(' | ')} |`
      const body = payload.rows.map(r => `| ${r.map(v => mdCell(v)).join(' | ')} |`)
      return `---\nrows: ${payload.rows.length}\ncolumns: ${payload.columns.length}\n---\n\n${[head, sep, ...body].join('\n')}\n`
    }
    case 'Xlsx':
    case 'Sqlite':
      return `[二进制格式 ${format}：共 ${payload.rows.length} 行 × ${payload.columns.length} 列，点击「导出到本机文件」由原生转换器生成 .${format.toLowerCase()} 文件]`
  }
}

/**
 * D-02 / FR-RUN-08 / RC-02:
 * Standard 10-items/page pagination with newest block first:
 * For 30 rows / 10 per page -> Page 1 = rows[20..29] (021..030), Page 2 = rows[10..19] (011..020),
 * Page 3 = rows[0..9] (001..010). Out-of-bounds page numbers clamp cleanly without throwing.
 */
export function sliceRunnerDataPage<T>(
  rows: readonly T[],
  requestedPage: number,
  pageSize = 10
): {
  page: number
  totalPages: number
  totalRows: number
  items: Array<{ pageRowIndex: number; sourceIndex: number; row: T }>
} {
  const safeSize = Math.max(1, Math.trunc(pageSize))
  const totalRows = rows.length
  const totalPages = Math.max(1, Math.ceil(totalRows / safeSize))
  const parsed = Number.isFinite(requestedPage) ? Math.trunc(requestedPage) : 1
  const page = Math.max(1, Math.min(totalPages, parsed))
  if (totalRows === 0) {
    return { page: 1, totalPages: 1, totalRows: 0, items: [] }
  }
  const endExclusive = totalRows - (page - 1) * safeSize
  const startInclusive = Math.max(0, endExclusive - safeSize)
  const items: Array<{ pageRowIndex: number; sourceIndex: number; row: T }> = []
  for (let i = startInclusive; i < endExclusive; i++) {
    items.push({
      pageRowIndex: items.length + 1,
      sourceIndex: i + 1,
      row: rows[i]!,
    })
  }
  return { page, totalPages, totalRows, items }
}

/**
 * D-11 / FR-RUN-09:
 * Exports recent runner logs (up to 1000) in UTF-8 text or JSON format with timestamp & level.
 */
export function formatRunnerLogsForExport(
  events: readonly CheckpointEventRecord[],
  format: 'txt' | 'json' = 'txt'
): string {
  const recent = events.slice(-1000)
  if (format === 'json') {
    return JSON.stringify(
      recent.map(ev => ({
        timestampMs: ev.timestampMs,
        time: new Date(ev.timestampMs).toISOString(),
        level: ev.level ?? 'info',
        kind: ev.kind,
        actionId: ev.actionId,
        message: ev.message,
      })),
      null,
      2
    )
  }
  return (
    recent
      .map(ev => {
        const iso = new Date(ev.timestampMs).toISOString().replace('T', ' ').replace('Z', '')
        return `[${iso}] [${(ev.level ?? 'info').toUpperCase()}] ${ev.message}`
      })
      .join('\n') + '\n'
  )
}

/**
 * FR-RUN-12: Formats abnormal URLs / error items for TXT or JSON error-data export.
 */
export function formatRunnerErrorsForExport(
  items: readonly RunnerErrorItem[],
  format: 'txt' | 'json' = 'json'
): string {
  if (format === 'json') {
    return JSON.stringify(items, null, 2)
  }
  if (items.length === 0) return '暂无异常或错误数据记录。\n'
  return items.map(it => `[${it.at}] ${it.url} | ${it.reason}`).join('\n') + '\n'
}
