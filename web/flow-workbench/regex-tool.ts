export type RegexMatchItem = {
  index: number
  length: number
  match: string
  groups: string[]
}

export type RegexHighlightSegment = {
  text: string
  isMatch: boolean
  matchIndex?: number
}

export type RegexEvalResult = {
  ok: boolean
  error?: string
  pattern: string
  flags: string
  matchCount: number
  matches: RegexMatchItem[]
  segments: RegexHighlightSegment[]
  replaced: string
  truncated: boolean
}

export type RegexPreset = {
  id: string
  label: string
  pattern: string
  flags: string
  sample: string
  description: string
}

export const REGEX_PRESETS: readonly RegexPreset[] = [
  {
    id: 'price',
    label: '提取价格数字',
    pattern: '[¥$€£]?\\s*([0-9]+(?:,[0-9]{3})*(?:\\.[0-9]{1,2})?)',
    flags: 'g',
    sample: '原价 ¥ 129.00 元，活动价 $89.50，特惠价 1,280.00',
    description: '抽取货币金额数值，捕获组 1 为纯数字部分',
  },
  {
    id: 'date',
    label: '标准日期 (YYYY-MM-DD)',
    pattern: '(\\d{4})[-/年](\\d{1,2})[-/月](\\d{1,2})日?',
    flags: 'g',
    sample: '发布于 2026-12-19，更新日期 2026/01/05 与 2025年8月9日',
    description: '匹配常见横杠、斜杠与中文年月日格式',
  },
  {
    id: 'url',
    label: 'HTTP(S) 网址',
    pattern: 'https?://[\\w\\-]+(?:\\.[\\w\\-]+)+(?::\\d+)?(?:/[^\\s"\'<>]*)?',
    flags: 'gi',
    sample: '详情见 https://catalog.example.invalid/book/12?lang=zh 与 http://docs.example.org/guide',
    description: '提取正文中的 HTTP / HTTPS 链接',
  },
  {
    id: 'email',
    label: '电子邮箱',
    pattern: '[a-zA-Z0-9._%+\\-]+@[a-zA-Z0-9.\\-]+\\.[a-zA-Z]{2,}',
    flags: 'g',
    sample: '联系支持：support@example.org 或 data-team@corp.example.cn',
    description: '提取标准邮箱地址',
  },
  {
    id: 'number',
    label: '整数与小数',
    pattern: '-?\\d+(?:\\.\\d+)?',
    flags: 'g',
    sample: '评分 4.9，库存 120 件，同比变化 -3.5%',
    description: '匹配带正负号的整数或浮点数',
  },
  {
    id: 'zh',
    label: '连续中文文本',
    pattern: '[\\u4e00-\\u9fa5]+',
    flags: 'g',
    sample: 'SKU-001 分布式系统设计 v2.0（精装版）',
    description: '提取字段中的中文片段，过滤编号与符号',
  },
  {
    id: 'strip_html',
    label: '匹配 HTML 标签（用于替换清空）',
    pattern: '<[^>]+>',
    flags: 'g',
    sample: '<p>第一段 <strong>重点</strong> 文本</p><br/><span>尾注</span>',
    description: '配合替换为空字符串，快速去除内联 HTML 标签',
  },
  {
    id: 'kv',
    label: '键值项（标签：值）',
    pattern: '([^\\n:：]{1,20})[:：]\\s*([^\\n]+)',
    flags: 'gm',
    sample: '出版社：工程技术出版社\nISBN：978-7-000-00001-0\n页数：420',
    description: '从半结构化详情文本抽取键值对（组1为键，组2为值）',
  },
]

const VALID_FLAGS = new Set(['g', 'i', 'm', 's', 'u'])

export function sanitizeRegexFlags(flags: string): string {
  const out: string[] = []
  for (const ch of flags) {
    if (VALID_FLAGS.has(ch) && !out.includes(ch)) out.push(ch)
  }
  return out.join('')
}

export function evaluateRegexTool(
  pattern: string,
  rawFlags: string,
  text: string,
  replaceWith?: string
): RegexEvalResult {
  const flags = sanitizeRegexFlags(rawFlags)
  if (!pattern) {
    return {
      ok: true,
      pattern,
      flags,
      matchCount: 0,
      matches: [],
      segments: text ? [{ text, isMatch: false }] : [],
      replaced: text,
      truncated: false,
    }
  }
  if (pattern.length > 512) {
    return {
      ok: false,
      error: '正则表达式长度不能超过 512 字符。',
      pattern,
      flags,
      matchCount: 0,
      matches: [],
      segments: text ? [{ text, isMatch: false }] : [],
      replaced: text,
      truncated: false,
    }
  }

  let re: RegExp
  try {
    re = new RegExp(pattern, flags)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return {
      ok: false,
      error: `正则表达式语法有误：${msg}`,
      pattern,
      flags,
      matchCount: 0,
      matches: [],
      segments: text ? [{ text, isMatch: false }] : [],
      replaced: text,
      truncated: false,
    }
  }

  const MAX_MATCHES = 500
  const matches: RegexMatchItem[] = []
  let truncated = false

  if (flags.includes('g')) {
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      if (matches.length >= MAX_MATCHES) {
        truncated = true
        break
      }
      matches.push({
        index: m.index,
        length: m[0].length,
        match: m[0],
        groups: m.slice(1).map(g => g ?? ''),
      })
      if (m[0].length === 0) {
        if (re.lastIndex >= text.length) break
        re.lastIndex++
      }
    }
  } else {
    const m = re.exec(text)
    if (m) {
      matches.push({
        index: m.index,
        length: m[0].length,
        match: m[0],
        groups: m.slice(1).map(g => g ?? ''),
      })
    }
  }

  const segments: RegexHighlightSegment[] = []
  let cursor = 0
  matches.forEach((item, idx) => {
    if (item.index > cursor) {
      segments.push({ text: text.slice(cursor, item.index), isMatch: false })
    }
    if (item.length > 0) {
      segments.push({
        text: text.slice(item.index, item.index + item.length),
        isMatch: true,
        matchIndex: idx + 1,
      })
      cursor = item.index + item.length
    }
  })
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), isMatch: false })
  }

  let replaced = text
  if (replaceWith !== undefined) {
    try {
      replaced = text.replace(new RegExp(pattern, flags), replaceWith)
    } catch {
      replaced = text
    }
  }

  return {
    ok: true,
    pattern,
    flags,
    matchCount: matches.length,
    matches,
    segments,
    replaced,
    truncated,
  }
}

export type RegexRuleRecord = {
  id: string
  name: string
  pattern: string
  flags: string
  replaceWith?: string
  createdAt: string
}

export const REGEX_LIBRARY_MAX_RULES = 20
export const REGEX_RULE_NAME_MAX_CHARS = 10
const REGEX_RULE_NAME_RE = /^[\u4e00-\u9fa5a-zA-Z0-9_-]+$/

export function validateRegexRuleEntry(
  existing: readonly RegexRuleRecord[],
  draft: { name: string; pattern: string; flags?: string }
): { ok: boolean; error?: string } {
  if (existing.length >= REGEX_LIBRARY_MAX_RULES) {
    return { ok: false, error: `自定义正则库已达上限（最多 ${REGEX_LIBRARY_MAX_RULES} 条，myRuleLibraryExceedsLimit）。` }
  }
  const cleanName = draft.name.trim()
  if (!cleanName) {
    return { ok: false, error: '正则规则名称不能为空。' }
  }
  if (cleanName.length > REGEX_RULE_NAME_MAX_CHARS) {
    return { ok: false, error: `规则名称不能超过 ${REGEX_RULE_NAME_MAX_CHARS} 个字符。` }
  }
  if (!REGEX_RULE_NAME_RE.test(cleanName)) {
    return { ok: false, error: '规则名称仅允许中文、英文、数字、中横线或下划线。' }
  }
  if (existing.some(r => r.name.toLowerCase() === cleanName.toLowerCase())) {
    return { ok: false, error: `已存在同名正则规则：${cleanName}` }
  }
  if (!draft.pattern.trim()) {
    return { ok: false, error: '正则表达式不能为空。' }
  }
  try {
    new RegExp(draft.pattern, sanitizeRegexFlags(draft.flags ?? 'g'))
  } catch (e) {
    return { ok: false, error: `正则表达式语法无效：${e instanceof Error ? e.message : String(e)}` }
  }
  return { ok: true }
}

export function addRegexRuleToLibrary(
  existing: readonly RegexRuleRecord[],
  draft: { name: string; pattern: string; flags?: string; replaceWith?: string }
): { ok: boolean; error?: string; rules: RegexRuleRecord[]; added?: RegexRuleRecord } {
  const check = validateRegexRuleEntry(existing, draft)
  if (!check.ok) {
    return { ok: false, error: check.error, rules: [...existing] }
  }
  const added: RegexRuleRecord = {
    id: `rx_${Date.now().toString(36)}_${existing.length + 1}`,
    name: draft.name.trim(),
    pattern: draft.pattern,
    flags: sanitizeRegexFlags(draft.flags ?? 'g'),
    replaceWith: draft.replaceWith,
    createdAt: new Date().toISOString(),
  }
  return { ok: true, rules: [...existing, added], added }
}

/**
 * Tests a regex against the first N (default 5) preview rows (onlyProcessFirst5Data semantics).
 */
export function evaluateRegexOnPreviewRows(
  pattern: string,
  rawFlags: string,
  rows: readonly Record<string, string>[],
  fieldName: string,
  replaceWith?: string,
  maxRows = 5
): Array<{ rowIndex: number; original: string; firstMatch: string; replaced: string; ok: boolean; error?: string }> {
  return rows.slice(0, maxRows).map((row, idx) => {
    const original = String(row[fieldName] ?? '')
    const res = evaluateRegexTool(pattern, rawFlags, original, replaceWith)
    return {
      rowIndex: idx + 1,
      original,
      firstMatch: res.matches[0]?.match ?? '',
      replaced: res.replaced,
      ok: res.ok,
      error: res.error,
    }
  })
}
