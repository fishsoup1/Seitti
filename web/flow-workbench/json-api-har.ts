import { checkSafeUrl, defaultFlowDoc } from './dsl'
import type { ExtractField, WorkflowDocV2 } from './dsl'
import type { M3TemplateItem } from './m3-ecosystem'

export type HarJsonEntryCandidate = {
  index: number
  method: string
  url: string
  status: number
  itemsPath: string
  itemCount: number
  fields: string[]
  samplePreview: Record<string, string>[]
}

function detectJsonArrayPath(data: unknown): { path: string; items: Record<string, unknown>[] } | null {
  if (Array.isArray(data) && data.length > 0 && data[0] && typeof data[0] === 'object') {
    return { path: '$', items: data.filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object') }
  }
  if (!data || typeof data !== 'object') return null
  const queue: Array<{ prefix: string; node: Record<string, unknown> }> = [
    { prefix: '', node: data as Record<string, unknown> },
  ]
  while (queue.length > 0) {
    const cur = queue.shift()!
    for (const [k, v] of Object.entries(cur.node)) {
      const nextPath = cur.prefix ? `${cur.prefix}.${k}` : k
      if (Array.isArray(v) && v.length > 0 && v[0] && typeof v[0] === 'object' && !Array.isArray(v[0])) {
        return {
          path: nextPath,
          items: v.filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object'),
        }
      }
      if (v && typeof v === 'object' && !Array.isArray(v) && nextPath.split('.').length < 3) {
        queue.push({ prefix: nextPath, node: v as Record<string, unknown> })
      }
    }
  }
  return null
}

/**
 * Safely parses `.har` JSON and extracts public JSON API candidates without
 * retaining Authorization, Cookie, or secret request headers.
 */
export function parseHarJsonApiEntries(harText: string): HarJsonEntryCandidate[] {
  const parsed = JSON.parse(harText) as {
    log?: {
      entries?: Array<{
        request?: { method?: string; url?: string }
        response?: { status?: number; content?: { mimeType?: string; text?: string } }
      }>
    }
  }
  const entries = parsed?.log?.entries ?? []
  const out: HarJsonEntryCandidate[] = []
  entries.forEach((entry, index) => {
    const rawUrl = String(entry?.request?.url ?? '').trim()
    const body = String(entry?.response?.content?.text ?? '').trim()
    if (!rawUrl || !body) return
    let safeUrl: string
    try {
      safeUrl = checkSafeUrl(rawUrl).href
    } catch {
      return
    }
    let jsonBody: unknown
    try {
      jsonBody = JSON.parse(body)
    } catch {
      return
    }
    const found = detectJsonArrayPath(jsonBody)
    if (!found || found.items.length === 0) return
    const first = found.items[0]!
    const fields = Object.keys(first).slice(0, 20)
    const samplePreview = found.items.slice(0, 5).map(item => {
      const row: Record<string, string> = {}
      for (const f of fields) {
        const val = item[f]
        row[f] = val == null ? '' : typeof val === 'object' ? JSON.stringify(val) : String(val)
      }
      return row
    })
    out.push({
      index,
      method: String(entry?.request?.method || 'GET').toUpperCase(),
      url: safeUrl,
      status: Number(entry?.response?.status || 200),
      itemsPath: found.path,
      itemCount: found.items.length,
      fields,
      samplePreview,
    })
  })
  return out
}

/**
 * Constructs a statically-routed Flow DSL v2 JSON API workflow (auto-routes to Scrapy).
 */
export function buildJsonApiFlowV2(args: {
  name: string
  url: string
  itemsPath: string
  fields: string[]
  pageParam?: string
  maxPages?: number
}): WorkflowDocV2 {
  const safeUrl = checkSafeUrl(args.url).href
  const cleanFields: ExtractField[] = (args.fields.length ? args.fields : ['id', 'title']).map((f, idx) => ({
    id: `fld_api_${idx + 1}`,
    name: f,
    extractType: 'ExtractText',
    selectorKind: 'css',
    useRelative: true,
    relativeSelector: f,
    absSelector: f,
    cleaners: [],
  }))

  return {
    version: '2.0',
    name: args.name.trim() || 'JSON API 采集流程',
    enginePolicy: 'auto',
    settings: { ...defaultFlowDoc.settings },
    root: {
      id: 'step_nav_api',
      type: 'navigate',
      name: '请求 JSON API',
      url: safeUrl,
      jsonApi: {
        enabled: true,
        itemsPath: args.itemsPath.trim() || '$',
        pageParam: args.pageParam?.trim() || undefined,
        startPage: 1,
        maxPages: Math.max(1, Math.min(500, args.maxPages ?? 1)),
      },
      children: [
        {
          id: 'step_extract_api',
          type: 'extract_data',
          name: '提取 JSON 字段',
          useLoopItem: true,
          fields: cleanFields,
          triggers: [],
        },
      ],
    },
  }
}

export function validateTemplateParams(
  tpl: M3TemplateItem,
  values: Record<string, string>
): { ok: boolean; errors: string[] } {
  const errors: string[] = []
  for (const p of tpl.paramHints) {
    const raw = (values[p.key] ?? p.defaultValue ?? '').trim()
    if (!raw) {
      errors.push(`参数「${p.label}」不能为空`)
      continue
    }
    if (/url|网址|链接|接口/i.test(p.key + p.label)) {
      try {
        checkSafeUrl(raw)
      } catch {
        errors.push(`参数「${p.label}」必须为合法的 HTTP(S) 网址`)
      }
    } else if (/page|limit|max|count|页|条/i.test(p.key)) {
      const n = Number(raw)
      if (!Number.isFinite(n) || n < 1 || n > 10000) {
        errors.push(`参数「${p.label}」需为 1–10000 之间的有效数值`)
      }
    }
  }
  return { ok: errors.length === 0, errors }
}

export type OpenSilkTemplatePackage = {
  format: 'opensilk.template.v1'
  exportedAt: string
  template: M3TemplateItem
  workflow?: WorkflowDocV2
}

export function serializeTemplatePackage(tpl: M3TemplateItem, workflow?: WorkflowDocV2): string {
  const pkg: OpenSilkTemplatePackage = {
    format: 'opensilk.template.v1',
    exportedAt: new Date().toISOString(),
    template: tpl,
    ...(workflow ? { workflow } : {}),
  }
  return JSON.stringify(pkg, null, 2)
}

export function parseTemplatePackage(rawJson: string): OpenSilkTemplatePackage {
  const parsed = JSON.parse(rawJson) as Partial<OpenSilkTemplatePackage>
  if (parsed?.format !== 'opensilk.template.v1' || !parsed.template || typeof parsed.template.name !== 'string') {
    throw new Error('无效的 .opensilk.json 模板包格式（需包含 format: opensilk.template.v1）')
  }
  if (/authorization|cookie|secret|api_key|password/i.test(rawJson)) {
    throw new Error('模板包包含疑似敏感凭证字段，已拒绝导入')
  }
  return parsed as OpenSilkTemplatePackage
}
