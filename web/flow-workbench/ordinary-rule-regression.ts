import type {WorkflowDocV2} from './dsl-types'
import {ordinaryRuleDocsEqual} from './ordinary-rule-restore'
import type {OrdinaryRulePreviousRead} from './ordinary-rule-restore'
import {reviewOrdinarySnapshot} from './ordinary-snapshot-review'

export const ORDINARY_REGRESSION_MAX_FILE_BYTES = 720000
export const ORDINARY_REGRESSION_MAX_HTML_CHARS = 180000
export const ORDINARY_REGRESSION_PREVIEW_ROWS = 12
export const ORDINARY_REGRESSION_VALUE_PREVIEW_CHARS = 80

export type OrdinaryRegressionSideResult =
  | {ok: true; columns: string[]; rows: string[][]; total: number}
  | {ok: false; reason: string}

export type OrdinaryRegressionDiffEntry =
  | {kind: 'value-changed'; position: number; field: string; previous: string; current: string}
  | {kind: 'missing-position'; position: number; presentIn: 'previous' | 'current'}
  | {
      kind: 'missing-column'
      position: number
      field: string
      presentIn: 'previous' | 'current'
      value: string
    }

export type OrdinaryRuleRegressionReport = {
  previous: OrdinaryRegressionSideResult
  current: OrdinaryRegressionSideResult
  comparable: boolean
  columns: string[]
  previousColumns: string[]
  currentColumns: string[]
  commonColumns: string[]
  addedColumns: string[]
  removedColumns: string[]
  fieldOrderChanged: boolean
  comparedPositions: number
  valueChangeCount: number
  missingPositionCount: number
  entries: OrdinaryRegressionDiffEntry[]
  sampleConsistent: boolean
  totalCountChanged: boolean
  totalCountDelta: number
  summaryText: string
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
const KNOWN_INERT_ERRORS = new Set([
  '本地样本不能超过 180,000 个字符。',
  '样本层级或节点太多。',
  '仅支持简单静态定位；原预览未变。',
  '当前列表定位没有命中快照；原预览未变。',
  '列表上限无效；原预览未变。',
])
const UNKNOWN_SIDE_REASON = '本地快照核对发生未预期错误，已忽略错误详情；该侧不生成结果。'
const FRESH_RECOVERY_HINT =
  '可执行操作：请先关闭并重新打开任务设置重新读取当前与上一版规则，确认保存冲突或版本变化解除后再重新选择本地 HTML 文件重试；本对照不会自动替换版本、恢复或保存。'

function controlledReviewReason(err: unknown): string {
  const raw = err instanceof Error ? err.message : ''
  if (typeof raw !== 'string' || !raw || raw.length > 200) return UNKNOWN_SIDE_REASON
  if (KNOWN_INERT_ERRORS.has(raw)) return raw
  // Only the original fixed row/field non-unique messages pass; angle brackets are barred so no HTML fragment can pass through.
  if (/^第 \d{1,4} 行「[^<>「」\r\n]{1,80}」(命中多个元素|未唯一命中当前范围)；原预览未变。$/.test(raw)) return raw
  return UNKNOWN_SIDE_REASON
}

export function ordinaryRegressionFileIssue(file: {name?: unknown; size?: unknown}): string {
  if (typeof file.name !== 'string' || !/\.html?$/i.test(file.name.trim())) {
    return '仅支持用户明确选择的 .htm 或 .html 本地文件。'
  }
  if (typeof file.size !== 'number' || !Number.isFinite(file.size) || file.size <= 0) {
    return '本地 HTML 文件为空或大小无效。'
  }
  if (file.size > ORDINARY_REGRESSION_MAX_FILE_BYTES) {
    return '本地 HTML 文件超过 720 KB 大小上限，未读取。'
  }
  return ''
}

export function ordinaryRegressionHtmlIssue(html: unknown): string {
  if (typeof html !== 'string') return '本地文件未能解码为文本，未用于对照。'
  if (html.length > ORDINARY_REGRESSION_MAX_HTML_CHARS) {
    return '本地文件解码后超过 180,000 字符上限，未用于对照。'
  }
  if (!html.trim()) return '本地文件内容为空（或仅含空白字符），不能用于版本对照。'
  return ''
}

export function localHtmlDisplayName(name: string): string {
  const base = (name.split(/[\\/]/).pop() || '本地样本.html').replace(CONTROL_CHARS, '')
  return (base || '本地样本.html').slice(0, 120)
}

export function formatOrdinaryRegressionValue(
  value: string,
  limit = ORDINARY_REGRESSION_VALUE_PREVIEW_CHARS
): string {
  if (value === '') return '（空字符串）'
  if (value.length <= limit) return value
  return `${value.slice(0, limit)}…（已截断显示，原长 ${value.length} 字符）`
}

// Scans predicate brackets respecting quotes; only flat allowlisted id/class predicates are accepted.
// Never evaluates or transforms selectors — query/match still runs exclusively in reviewOrdinarySnapshot.
function predicateBlocks(selector: string): {inners: string[] | null; atOutside: boolean} {
  const inners: string[] = []
  let depth = 0
  let quote = ''
  let start = -1
  let atOutside = false
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i]!
    if (quote) {
      if (ch === quote) quote = ''
      continue
    }
    if (ch === "'" || ch === '"') {
      if (depth === 0) return {inners: null, atOutside: true}
      quote = ch
      continue
    }
    if (ch === '[') {
      if (depth === 0) start = i
      depth++
      if (depth > 4) return {inners: null, atOutside: true}
      continue
    }
    if (ch === ']') {
      if (depth === 0) return {inners: null, atOutside: true}
      depth--
      if (depth === 0 && start >= 0) {
        inners.push(selector.slice(start + 1, i))
        start = -1
      }
      continue
    }
    if (ch === '@' && depth === 0) atOutside = true
  }
  if (quote || depth !== 0) return {inners: null, atOutside: true}
  return {inners, atOutside}
}

const PRED_VALUE = `(?:'[^'"\\[\\]]*'|"[^'"\\[\\]]*"|[-_a-zA-Z0-9]+)`
const CSS_PRED_RE = new RegExp(
  `^\\s*(?:id\\s*=\\s*${PRED_VALUE}|class\\s*(?:=|~=)\\s*${PRED_VALUE}|data-sample-row|data-scroll-box)\\s*$`
)
const XPATH_TERM = `(?:@(?:id|class)\\s*=\\s*(?:'[^'"\\[\\]]*'|"[^'"\\[\\]]*")|\\d+)`
const XPATH_PRED_RE = new RegExp(`^\\s*${XPATH_TERM}(?:\\s+and\\s+${XPATH_TERM})*\\s*$`)

// Mirrors matchStaticElements' bounds and allows only static predicates on attributes that
// loadInertMarkup actually preserves (id/class, plus inert internal sample markers).
function selectorIssue(kind: unknown, selector: unknown): string {
  if (kind !== 'css' && kind !== 'xpath') return '仅支持 CSS 或 XPath 静态定位。'
  if (typeof selector !== 'string' || !selector || selector.length > 320) {
    return '定位器为空或超过 320 字符。'
  }
  if (/[|;$\\]/.test(selector) || selector.includes('::') || selector.includes('..') || selector.includes(':has(')) {
    return '包含原静态核对器不支持的选择器语法。'
  }
  const {inners, atOutside} = predicateBlocks(selector)
  const ok =
    inners !== null &&
    !atOutside &&
    inners.every(inner => (kind === 'css' ? CSS_PRED_RE.test(inner) : XPATH_PRED_RE.test(inner)))
  if (!ok) {
    return kind === 'xpath'
      ? 'XPath 属性定位仅支持 [@id=…] / [@class=…]（可用 and 并列），不支持 @href、@src、自定义或通配属性。'
      : 'CSS 属性选择器仅支持 [id=…]、[class=…]/[class~=…]，不支持 [href]、[src] 或其它属性定位。'
  }
  return ''
}

export function validateOrdinaryRegressionWorkflow(flow: WorkflowDocV2): string {
  if (!flow || typeof flow !== 'object' || flow.version !== '2.0' || !flow.root) {
    return '规则文档不是受支持的 2.0 工作流。'
  }
  const root = flow.root
  if (root.type !== 'navigate' || !Array.isArray(root.children)) {
    return '规则根步骤不是普通打开网页步骤。'
  }
  if (root.jsonApi?.enabled) return '不支持 JSON API 规则。'
  if (root.children.length !== 1) {
    return '仅支持当前页单一普通列表（根下只能有 1 个列表循环，不含翻页、详情、点击或脚本步骤）。'
  }
  const loop = root.children[0]
  if (!loop || loop.type !== 'loop') return '列表循环步骤缺失。'
  if (loop.loopType !== 'VariableItemList') {
    return '仅支持普通列表循环（VariableItemList），不支持滚动、URL 或固定项循环。'
  }
  if (loop.dedupOnScroll || loop.scrollMode !== undefined || loop.scrollCount !== undefined) {
    return '不支持滚动加载或滚动去重等动态规则。'
  }
  if (loop.paginationMode || loop.ordinaryDeclaredTarget || loop.ordinaryPageExit || loop.ordinaryApprovedPagerPaths?.length) {
    return '不支持翻页、分页路径或分页停止规则。'
  }
  if (!loop.locator || typeof loop.locator !== 'object') return '缺少列表定位器。'
  const loc = loop.locator
  if (loc.inIframe || loc.iframeSelector || loc.frameChain?.length) return '不支持 iframe 内列表定位。'
  const locIssue = selectorIssue(loc.kind, loc.value)
  if (locIssue) return `列表定位：${locIssue}`
  if (!Array.isArray(loop.children) || loop.children.length !== 1) {
    return '列表下须且仅有一个提取步骤（不支持多分支、详情或脚本步骤）。'
  }
  const x = loop.children[0]
  if (!x || x.type !== 'extract_data') return '列表内唯一子步骤须为提取数据步骤。'
  if (x.useLoopItem !== true) return '字段提取须绑定当前列表项（useLoopItem=true）。'
  if (!Array.isArray(x.triggers) || x.triggers.length !== 0) return '不支持带触发条件/行过滤的规则。'
  if (x.mergeWithParentRow) return '不支持详情合并父行字段。'
  if (!Array.isArray(x.fields) || x.fields.length < 1 || x.fields.length > 32) {
    return '字段数须为 1–32 个普通字段。'
  }
  const dedup = (flow.settings as {dedupFields?: unknown} | undefined)?.dedupFields
  if (Array.isArray(dedup) ? dedup.length > 0 : dedup !== undefined && dedup !== null) {
    return '不支持运行去重规则。'
  }
  const cap = loop.maxIterations ?? 100
  if (!Number.isInteger(cap) || cap < 1) return '列表行数上限无效。'

  const names = new Set<string>()
  for (const f of x.fields) {
    if (!f || typeof f !== 'object') return '存在无效字段定义。'
    if (typeof f.name !== 'string' || !f.name.trim() || f.name.length > 120 || CONTROL_CHARS.test(f.name)) {
      return '存在空白、超长或含控制字符的非法字段名。'
    }
    if (names.has(f.name)) return `字段名「${f.name}」重复，列对齐存在歧义。`
    names.add(f.name)
    if (f.extractType === 'GenerateCurrentDateTime') {
      return `字段「${f.name}」为动态采集时间，本地文件对照不支持。`
    }
    if (f.extractType === 'ExtractPageURL') {
      return `字段「${f.name}」采集页面网址，本地文件没有可证明的真实 URL，不支持。`
    }
    if (f.extractType !== 'ExtractText' && f.extractType !== 'GenerateFixedValue') {
      return `字段「${f.name}」提取类型不受支持（仅支持静态文本 ExtractText 与固定值 GenerateFixedValue）。`
    }
    if (typeof f.attributeName === 'string' && f.attributeName.length > 0) {
      return `字段「${f.name}」指定了属性提取，不支持任意属性或链接提取。`
    }
    if (f.multiple || f.inIframe || f.iframeSelector || f.frameChain?.length || f.useBackup || f.allowDefault || f.allowSkip) {
      return `字段「${f.name}」使用了多值、iframe、备用定位、默认值或跳过等原核对器不支持的模式。`
    }
    if (!Array.isArray(f.cleaners) || f.cleaners.some(c => !c || (c.type !== 'Trim' && c.type !== 'HtmlDecode'))) {
      return `字段「${f.name}」清洗步骤超出 Trim/HtmlDecode 范围。`
    }
    if (f.extractType === 'GenerateFixedValue') {
      if (f.fixedValue !== undefined && typeof f.fixedValue !== 'string') {
        return `字段「${f.name}」固定值不是文本。`
      }
      if (typeof f.fixedValue === 'string' && f.fixedValue.length > ORDINARY_REGRESSION_MAX_HTML_CHARS) {
        return `字段「${f.name}」固定值超长。`
      }
    } else {
      if (typeof f.useRelative !== 'boolean') return `字段「${f.name}」缺少明确的行内/整页定位方式。`
      const sel = f.useRelative ? f.relativeSelector || '.' : f.absSelector
      const fieldSelIssue = selectorIssue(f.selectorKind, sel)
      if (fieldSelIssue) return `字段「${f.name}」定位：${fieldSelIssue}`
    }
  }
  return ''
}

function evaluateSide(flow: WorkflowDocV2, html: string, owner: Document): OrdinaryRegressionSideResult {
  try {
    const ruleIssue = validateOrdinaryRegressionWorkflow(flow)
    if (ruleIssue) return {ok: false, reason: ruleIssue}
    const htmlIssue = ordinaryRegressionHtmlIssue(html)
    if (htmlIssue) return {ok: false, reason: htmlIssue}
    const r = reviewOrdinarySnapshot(flow, {html, url: 'about:blank'}, owner)
    return {
      ok: true,
      columns: [...r.columns],
      rows: r.rows.map(row => [...row]),
      total: r.total,
    }
  } catch (err) {
    return {ok: false, reason: controlledReviewReason(err)}
  }
}

function rowMap(columns: readonly string[], row: readonly string[]): Map<string, string> {
  const map = new Map<string, string>()
  for (let j = 0; j < columns.length; j++) map.set(columns[j]!, row[j] ?? '')
  return map
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

// Pure, read-only diff over the bounded output of reviewOrdinarySnapshot. Full strings are
// compared here; truncation is applied only when rendering UI text.
export function compareOrdinaryRulesOnSample(
  previousDoc: WorkflowDocV2,
  currentDoc: WorkflowDocV2,
  html: string,
  owner: Document
): OrdinaryRuleRegressionReport {
  const previous = evaluateSide(previousDoc, html, owner)
  const current = evaluateSide(currentDoc, html, owner)
  const base = {
    previous,
    current,
    previousColumns: previous.ok ? previous.columns : [],
    currentColumns: current.ok ? current.columns : [],
  }
  if (!previous.ok || !current.ok) {
    return {
      ...base,
      comparable: false,
      columns: [],
      commonColumns: [],
      addedColumns: [],
      removedColumns: [],
      fieldOrderChanged: false,
      comparedPositions: 0,
      valueChangeCount: 0,
      missingPositionCount: 0,
      entries: [],
      sampleConsistent: false,
      totalCountChanged: false,
      totalCountDelta: 0,
      summaryText:
        '未能形成双侧对照：一侧或两侧规则未通过受支持的静态文本核对；单侧失败或 0 行不等于一致，也不代表业务数据删除。',
    }
  }

  const prevSet = new Set(previous.columns)
  const curSet = new Set(current.columns)
  const columns = [...previous.columns, ...current.columns.filter(c => !prevSet.has(c))]
  const commonColumns = previous.columns.filter(c => curSet.has(c))
  const addedColumns = current.columns.filter(c => !prevSet.has(c))
  const removedColumns = previous.columns.filter(c => !curSet.has(c))
  const commonCurrentOrder = current.columns.filter(c => prevSet.has(c))
  const fieldOrderChanged = !sameStringArray(commonColumns, commonCurrentOrder)
  const prevMaps = previous.rows.map(r => rowMap(previous.columns, r))
  const curMaps = current.rows.map(r => rowMap(current.columns, r))
  const comparedPositions = Math.max(prevMaps.length, curMaps.length)
  const entries: OrdinaryRegressionDiffEntry[] = []
  let valueChangeCount = 0
  let missingPositionCount = 0

  for (let i = 0; i < comparedPositions; i++) {
    const pm = prevMaps[i]
    const cm = curMaps[i]
    if (!pm || !cm) {
      missingPositionCount++
      entries.push({kind: 'missing-position', position: i + 1, presentIn: pm ? 'previous' : 'current'})
      continue
    }
    for (const col of columns) {
      const hp = pm.has(col)
      const hc = cm.has(col)
      if (hp && hc) {
        const pv = pm.get(col)!
        const cv = cm.get(col)!
        if (pv !== cv) {
          valueChangeCount++
          entries.push({kind: 'value-changed', position: i + 1, field: col, previous: pv, current: cv})
        }
      } else if (hc) {
        entries.push({kind: 'missing-column', position: i + 1, field: col, presentIn: 'current', value: cm.get(col)!})
      } else if (hp) {
        entries.push({kind: 'missing-column', position: i + 1, field: col, presentIn: 'previous', value: pm.get(col)!})
      }
    }
  }

  const sampleConsistent =
    addedColumns.length === 0 && removedColumns.length === 0 && entries.length === 0
  const totalCountChanged = previous.total !== current.total
  const totalCountDelta = current.total - previous.total
  const deltaText = totalCountDelta > 0 ? `+${totalCountDelta}` : `${totalCountDelta}`
  const scope =
    `样本范围：仅按位置核对前 ${comparedPositions} 行有限样本（最多 ${ORDINARY_REGRESSION_PREVIEW_ROWS} 行，非业务主键）；` +
    `规则上限内本地命中上一版 ${previous.total}、当前版 ${current.total}（受各自列表规则上限约束，非实际采集数量）。` +
    '不代表全量一致，也不代表真实网站数据变化。'
  const totalNote = totalCountChanged
    ? `规则上限内本地命中数量不同：上一版 ${previous.total}、当前版 ${current.total}（差值 ${deltaText}）；有限样本一致不等于两规则整体一致，命中数差也不解释为业务记录增删。`
    : ''
  const summaryText = sampleConsistent
    ? (totalCountChanged
        ? `所核对前 ${comparedPositions} 行位置样本的字段与字段值一致，但本地命中总数有变化。${totalNote}`
        : fieldOrderChanged
          ? `所核对有限样本的共同字段值均一致（共同字段相对顺序有调整，重排未计为值变化）。${totalNote}`
          : `所核对有限样本的字段与字段值均一致。${totalNote}`) + scope
    : `有限样本差异：值变化 ${valueChangeCount} 处、新增列 ${addedColumns.length} 个、移除列 ${removedColumns.length} 个、` +
      `单侧缺样本位置 ${missingPositionCount} 处${fieldOrderChanged ? '、共同字段顺序有变化' : ''}。` +
      `新增/移除列、缺位置与真实空字符串已分开标注，不解释为业务记录增删。${totalNote}${scope}`

  return {
    ...base,
    comparable: true,
    columns,
    commonColumns,
    addedColumns,
    removedColumns,
    fieldOrderChanged,
    comparedPositions,
    valueChangeCount,
    missingPositionCount,
    entries,
    sampleConsistent,
    totalCountChanged,
    totalCountDelta,
    summaryText,
  }
}

function freshReadMismatchReason(
  seen: OrdinaryRulePreviousRead | null,
  fresh: OrdinaryRulePreviousRead
): string {
  if (!seen || !seen.previous) return '当前所见规则快照已不可用，请重新读取后再发起对照。'
  if (!fresh.previous) return '重新读取时上一版已缺失（可能被恢复或替换），未沿用旧结果。'
  if (!ordinaryRuleDocsEqual(fresh.current.workflow, seen.current.workflow)) {
    return '当前已保存规则版本已变化，未悄悄替换为新版本。'
  }
  if (!sameStringArray(fresh.current.fields, seen.current.fields)) {
    return '当前已保存字段列表已变化，未沿用旧对照版本。'
  }
  if (!ordinaryRuleDocsEqual(fresh.previous.workflow, seen.previous.workflow)) {
    return '上一版规则内容已变化，未悄悄替换为新版本。'
  }
  if (!sameStringArray(fresh.previous.fields, seen.previous.fields)) {
    return '上一版字段列表已变化。'
  }
  if (fresh.previous.savedAt !== seen.previous.savedAt) {
    return '上一版保存时间已变化。'
  }
  if (fresh.previous.source !== seen.previous.source) {
    return '上一版来源已变化。'
  }
  return ''
}

export function ordinaryRegressionFreshReadIssue(
  seen: OrdinaryRulePreviousRead | null,
  fresh: OrdinaryRulePreviousRead
): string {
  const reason = freshReadMismatchReason(seen, fresh)
  return reason ? `${reason}${FRESH_RECOVERY_HINT}` : ''
}
