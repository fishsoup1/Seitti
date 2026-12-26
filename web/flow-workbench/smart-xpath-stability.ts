import type { ElementFingerprint, FingerprintTextPattern } from './dsl'

export type XPathIssueCode =
  | 'EMPTY'
  | 'DYNAMIC_ATTR'
  | 'MULTI_CLASS_EQ'
  | 'HASH_OR_UTILITY_CLASS'
  | 'FIXED_LEAF_INDEX'
  | 'LABEL_ANCHOR_NOTE'

export type XPathIssue = {
  level: 'error' | 'warning' | 'info'
  code: XPathIssueCode
  message: string
}

export type XPathStabilityReport = {
  ok: boolean
  issues: XPathIssue[]
  rewrittenXPath: string
  isLabelAnchored: boolean
  isFixedLeafIndex: boolean
  isPaginationSemantic: boolean
}

export type PaginationKind = 'nextPage' | 'loadMore' | 'none'

export type RecognizedFieldSpec = {
  name: string
  sampleText: string
  relativeXPath: string
  relativeCss: string
  extractType: 'ExtractText' | 'ExtractHref' | 'ExtractSrc'
  fingerprint?: ElementFingerprint
}

export type SmartRecognitionCandidate = {
  id: string
  title: string
  breadcrumb: string
  itemCount: number
  listXPath: string
  listCss: string
  listFingerprint?: ElementFingerprint
  fields: RecognizedFieldSpec[]
  paginationKind: PaginationKind
  paginationXPath: string | null
  paginationCandidates: string[]
  scrollHint: 'Static' | 'LazyScroll'
}

export type RelocatedMatch = {
  element: Element
  score: number
  suggestedRelativeCss: string
  suggestedRelativeXPath: string
  suggestedAbsCss: string
  suggestedAbsXPath: string
}

export type OverlayDetection = {
  id: string
  kind: 'benign_overlay' | 'human_gate_notice'
  overlaySelector: string
  closeSelector: string | null
  summary: string
}

const TRANSIENT_CLASSES =
  /^(?:active|selected|hover|focus|open|disabled|first|last|even|odd|current|loading|skeleton|hidden|visible)$/i
const CSS_IN_JS_HASH_RE =
  /^(?:css-[a-z0-9]{4,}|sc-[a-zA-Z0-9_-]{4,}|jsx-\d{4,}|svelte-[a-z0-9]{4,}|go\d{5,}|jss\d+|astro-[a-z0-9]{5,}|tw-[a-z0-9_-]+|_[a-zA-Z0-9]{5,}|[0-9a-f]{6,})$/i
const CSS_MODULE_SUFFIX_RE = /(?:__[a-zA-Z0-9]{5,}|_[a-f0-9]{5,})(?:_\d+)?$/i
const TAILWIND_LAYOUT_RE =
  /^(?:flex|inline-flex|grid|inline-grid|block|inline-block|contents|flow-root|relative|absolute|fixed|sticky|static|truncate|antialiased|italic|underline|uppercase|lowercase|capitalize|sr-only|container)$/
const TAILWIND_SPACING_RE =
  /^-?(?:p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|gap|gap-x|gap-y|space-x|space-y|w|h|min-w|max-w|min-h|max-h|size|top|right|bottom|left|inset|z|order|col-span|row-span|col-(?:xs|sm|md|lg|xl|xxl))-(?:\d+|auto|full|screen|px|min|max|fit)$/i
const TAILWIND_STYLE_RE =
  /^(?:text|bg|border|ring|shadow|rounded|font|leading|tracking|opacity|items|justify|content|self|place|overflow|cursor|select|transition|duration|ease)-(?:xs|sm|base|lg|xl|\d+xl|none|tight|normal|wide|light|medium|semibold|bold|extrabold|left|center|right|start|end|between|around|evenly|stretch|auto|hidden|scroll|pointer|all|colors|\d{2,3}|white|black|transparent|current|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3})$/

export function isHashOrUtilityClass(rawToken: string | undefined | null): boolean {
  const t = String(rawToken ?? '').trim()
  if (!t || t.length > 44) return true
  if (/[:[\]/!]/.test(t)) return true
  if (TRANSIENT_CLASSES.test(t)) return true
  if (CSS_IN_JS_HASH_RE.test(t) || CSS_MODULE_SUFFIX_RE.test(t)) return true
  if (TAILWIND_LAYOUT_RE.test(t) || TAILWIND_SPACING_RE.test(t) || TAILWIND_STYLE_RE.test(t)) {
    return true
  }
  return false
}
export const MULTI_TOKEN_CLASS_EQ_RE = /@class\s*=\s*(['"])([^'"]*\s+[^'"]*)\1/g
export const BUSINESS_VALUE_RE =
  /\d{4,}|[0-9a-f]{8,}|[A-Z]{2,}-\d+|https?:\/\/|\/[^\s'"]+\/|@|[¥$€£]/i

export const BLOCKED_TAGS = 'script,style,noscript,iframe,frame,object,embed'
export const SEMANTIC_ROW_TAG = /^(?:article|li|tr|dd|figure)$/i

export function isFixedLeafIndexXPath(xpath: string | undefined | null): boolean {
  if (!xpath) return false
  return /\/[a-zA-Z0-9_.*:-]+\[\d+\]\s*$/.test(xpath.trim())
}

export function isLabelAnchoredXPath(xpath: string | undefined | null): boolean {
  if (!xpath) return false
  return /\[\s*[a-zA-Z0-9_.*:-]+\s*\[\s*(?:normalize-space|contains\s*\(\s*(?:normalize-space|text\s*\(\s*\))|text\s*\(\s*\)\s*=)/.test(
    xpath
  )
}

export function isPaginationSemanticXPath(xpath: string | undefined | null): boolean {
  if (!xpath) return false
  const xp = xpath.trim()
  if (isFixedLeafIndexXPath(xp)) return false
  return (
    /@rel\s*=\s*['"]next['"]/i.test(xp) ||
    /@aria-label/i.test(xp) ||
    /normalize-space\s*\(/i.test(xp) ||
    /contains\s*\(\s*(?:text\s*\(\s*\)|\.)/i.test(xp) ||
    /\[\s*last\s*\(\s*\)\s*\]/.test(xp)
  )
}

export function rewriteMultiClassXPath(xpath: string): string {
  return xpath.trim().replace(/@class\s*=\s*(['"])([^'"]+)\1/g, (full, _quote: string, rawVal: string) => {
    const tokens = rawVal.trim().split(/\s+/).filter(Boolean)
    if (tokens.length <= 1 && !isHashOrUtilityClass(tokens[0] ?? '')) {
      return full
    }
    const cleanSemantic = tokens.filter(t => !isHashOrUtilityClass(t))
    const fallbackNonTransient = tokens.filter(t => !TRANSIENT_CLASSES.test(t))
    const chosen = cleanSemantic[0] ?? (tokens.length > 1 ? fallbackNonTransient[0] : undefined)
    if (!chosen) return full
    return `contains(concat(' ',normalize-space(@class),' '),' ${chosen} ')`
  })
}

export function analyzeXPathStability(xpath: string): XPathStabilityReport {
  const xp = String(xpath ?? '').trim()
  if (!xp) {
    return {
      ok: false,
      issues: [{ level: 'error', code: 'EMPTY', message: 'XPath 不能为空。' }],
      rewrittenXPath: '',
      isLabelAnchored: false,
      isFixedLeafIndex: false,
      isPaginationSemantic: false,
    }
  }

  const issues: XPathIssue[] = []
  const rewrittenXPath = rewriteMultiClassXPath(xp)

  if (MULTI_TOKEN_CLASS_EQ_RE.test(xp) || rewrittenXPath !== xp) {
    MULTI_TOKEN_CLASS_EQ_RE.lastIndex = 0
    issues.push({
      level: 'warning',
      code: 'MULTI_CLASS_EQ',
      message:
        "检测到多类名或状态类精确匹配 @class='...'，跨页切换状态类即失效；建议使用空格边界匹配 contains(concat(' ',normalize-space(@class),' '), ' token ')。",
    })
  }

  const classTokenSet = new Set<string>()
  const eqClassRe = /@class\s*=\s*(['"])([^'"]+)\1/g
  let cm: RegExpExecArray | null
  while ((cm = eqClassRe.exec(xp)) !== null) {
    for (const tok of (cm[2] ?? '').split(/\s+/).filter(Boolean)) classTokenSet.add(tok)
  }
  const containsClassRe = /@class[^]]*?(['"])\s*([a-zA-Z0-9_:![\]/-]+)\s*\1/g
  while ((cm = containsClassRe.exec(xp)) !== null) {
    if (cm[2]) classTokenSet.add(cm[2])
  }
  const badClassTokens = Array.from(classTokenSet).filter(
    t => !TRANSIENT_CLASSES.test(t) && isHashOrUtilityClass(t)
  )
  if (badClassTokens.length > 0) {
    issues.push({
      level: 'warning',
      code: 'HASH_OR_UTILITY_CLASS',
      message: `检测到构建期哈希类或原子样式类（${badClassTokens.slice(0, 3).join(', ')}），前端重编译或改版极易失效；建议改用业务语义类、data-testid 或角色/标签锚点。`,
    })
  }

  const attrEqRe = /@([a-zA-Z0-9_:-]+)\s*=\s*(['"])([^'"]+)\2/g
  let match: RegExpExecArray | null
  while ((match = attrEqRe.exec(xp)) !== null) {
    const attrName = match[1] ?? ''
    const attrVal = match[3] ?? ''
    if (attrName.toLowerCase() !== 'class' && BUSINESS_VALUE_RE.test(attrVal)) {
      issues.push({
        level: 'error',
        code: 'DYNAMIC_ATTR',
        message: `属性谓词 @${attrName}='${attrVal}' 包含疑似动态业务值（长数字/编码/URL/货币等），换页或换记录后将失效；请改用 starts-with()、contains() 或结构锚点。`,
      })
    }
  }

  const fixedLeaf = isFixedLeafIndexXPath(xp)
  if (fixedLeaf) {
    issues.push({
      level: 'warning',
      code: 'FIXED_LEAF_INDEX',
      message:
        '末尾使用固定序号下标（如 a[5]）：用于翻页或动态列表按钮时，页码个数变化会导致错位，候选排序中将严格垫底。',
    })
  }

  const labelAnchored = isLabelAnchoredXPath(xp)
  if (labelAnchored) {
    issues.push({
      level: 'info',
      code: 'LABEL_ANCHOR_NOTE',
      message:
        '命中 KV 标签文本锚定写法：合并候选路径时已自动丢弃位置下标兜底（如 div[2]），防止可选字段缺失引发串列错位。',
    })
  }

  const hasBlocking = issues.some(i => i.level === 'error' || i.level === 'warning')
  return {
    ok: !hasBlocking,
    issues,
    rewrittenXPath,
    isLabelAnchored: labelAnchored,
    isFixedLeafIndex: fixedLeaf,
    isPaginationSemantic: isPaginationSemanticXPath(rewrittenXPath),
  }
}

export function mergeStableWithFallbacks(
  primaryXPath: string | undefined,
  fallbackXPaths: readonly string[]
): string[] {
  const cleanedPrimary = primaryXPath ? rewriteMultiClassXPath(primaryXPath) : ''
  if (cleanedPrimary && isLabelAnchoredXPath(cleanedPrimary)) {
    return [cleanedPrimary]
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of [cleanedPrimary, ...fallbackXPaths]) {
    const s = rewriteMultiClassXPath(String(raw ?? ''))
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out
}

export function orderPaginationXPaths(candidates: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const c of candidates) {
    const s = String(c ?? '').trim()
    if (!s || seen.has(s)) continue
    seen.add(s)
    unique.push(rewriteMultiClassXPath(s))
  }
  const rank = (xp: string): number => {
    if (isPaginationSemanticXPath(xp)) return 1
    if (!isFixedLeafIndexXPath(xp)) return 2
    return 3
  }
  return unique.slice().sort((a, b) => rank(a) - rank(b))
}

export function stableClassOf(el: Element): string {
  for (const c of Array.from(el.classList)) {
    if (/^[a-zA-Z][a-zA-Z0-9_-]{1,36}$/.test(c) && !isHashOrUtilityClass(c)) {
      return c
    }
  }
  return ''
}

const SAFE_FINGERPRINT_ATTRS = [
  'itemprop',
  'role',
  'data-testid',
  'data-test-id',
  'data-qa',
  'data-field',
  'rel',
  'type',
] as const

const COMPATIBLE_INLINE_TAGS = new Set(['span', 'strong', 'b', 'em', 'i', 'small', 'div', 'p', 'dd'])
const COMPATIBLE_HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

export function classifyTextPattern(raw: string): FingerprintTextPattern {
  const s = raw.replace(/\s+/g, ' ').trim()
  if (!s) return 'empty'
  if (/[¥$€£]|(?:RMB|USD|CNY)\s*\d/i.test(s)) return 'currency'
  if (/^\d{4}[-/年]\d{1,2}(?:[-/月]\d{1,2})?/.test(s)) return 'date'
  if (/^https?:\/\//i.test(s)) return 'url_like'
  if (/^[+-]?\d+(?:[.,]\d+)?%?$/.test(s)) return 'numeric'
  if (s.length <= 12) return 'short_label'
  if (s.length <= 80) return 'title_phrase'
  return 'long_body'
}

function computeRelativeDepth(el: Element, scope?: Element | null): number {
  let d = 0
  let cur: Element | null = el
  const stop = scope ?? el.ownerDocument?.body ?? null
  while (cur && cur !== stop && d < 16) {
    d++
    cur = cur.parentElement
  }
  return d
}

export function captureElementFingerprint(
  el: Element,
  scope?: Element | null
): ElementFingerprint {
  const stableClasses = Array.from(el.classList)
    .filter(c => /^[a-zA-Z][a-zA-Z0-9_-]{1,36}$/.test(c) && !isHashOrUtilityClass(c))
    .slice(0, 4)
  const parent = el.parentElement
  const parentStableClasses = parent
    ? Array.from(parent.classList)
        .filter(c => /^[a-zA-Z][a-zA-Z0-9_-]{1,36}$/.test(c) && !isHashOrUtilityClass(c))
        .slice(0, 4)
    : []

  const stableAttrs: Record<string, string> = {}
  for (const attr of SAFE_FINGERPRINT_ATTRS) {
    const val = (el.getAttribute(attr) ?? '').trim()
    if (val && val.length <= 40 && !BUSINESS_VALUE_RE.test(val)) {
      stableAttrs[attr] = val
    }
  }

  const siblings = parent ? Array.from(parent.children) : []
  const childIdx = siblings.indexOf(el)

  const parentAttrs: Record<string, string> = {}
  if (parent) {
    for (const attr of SAFE_FINGERPRINT_ATTRS) {
      const val = (parent.getAttribute(attr) ?? '').trim()
      if (val && val.length <= 40 && !BUSINESS_VALUE_RE.test(val)) {
        parentAttrs[attr] = val
      }
    }
  }
  const ancestors: string[] = []
  let anc: Element | null = parent
  while (anc && ancestors.length < 6 && anc.localName !== 'body' && anc.localName !== 'html') {
    ancestors.push(anc.localName)
    anc = anc.parentElement
  }

  return {
    tag: el.localName,
    parentTag: parent?.localName,
    grandParentTag: parent?.parentElement?.localName,
    stableClasses,
    parentStableClasses: parentStableClasses.length ? parentStableClasses : undefined,
    stableAttrs,
    siblingTags: siblings.slice(0, 8).map(s => s.localName),
    childIndex: childIdx >= 0 ? childIdx : 0,
    depth: computeRelativeDepth(el, scope),
    textPattern: classifyTextPattern(el.textContent ?? ''),
    hasHref: el.hasAttribute('href'),
    hasSrc: el.hasAttribute('src'),
    parentTextPattern: parent ? classifyTextPattern(parent.textContent ?? '') : undefined,
    parentAttrs: Object.keys(parentAttrs).length ? parentAttrs : undefined,
    ancestors: ancestors.length ? ancestors : undefined,
  }
}

export function scoreElementFingerprint(
  cand: Element,
  fp: ElementFingerprint,
  scope?: Element | null
): number {
  const cTag = cand.localName
  if (fp.hasSrc && cTag !== 'img' && !cand.hasAttribute('src')) return 0
  if (!fp.hasSrc && cTag === 'img') return 0

  let tagScore = 0
  if (cTag === fp.tag) {
    tagScore = 1
  } else if (COMPATIBLE_INLINE_TAGS.has(cTag) && COMPATIBLE_INLINE_TAGS.has(fp.tag)) {
    tagScore = 0.65
  } else if (COMPATIBLE_HEADING_TAGS.has(cTag) && COMPATIBLE_HEADING_TAGS.has(fp.tag)) {
    tagScore = 0.75
  } else {
    return 0
  }

  const candHref = cand.hasAttribute('href')
  const candSrc = cand.hasAttribute('src')
  if (Boolean(fp.hasHref) !== candHref) return 0

  const hrefScore = Boolean(fp.hasHref) === candHref ? 1 : 0
  const srcScore = Boolean(fp.hasSrc) === candSrc ? 1 : 0
  const candPat = classifyTextPattern(cand.textContent ?? '')
  let patScore = 0
  if (!fp.textPattern || candPat === fp.textPattern) {
    patScore = 1
  } else if (
    (fp.textPattern === 'short_label' && candPat === 'title_phrase') ||
    (fp.textPattern === 'title_phrase' && candPat === 'short_label')
  ) {
    patScore = 0.4
  }

  const parent = cand.parentElement
  const pMatch = fp.parentTag && parent?.localName === fp.parentTag ? 1 : 0
  const gpMatch =
    fp.grandParentTag && parent?.parentElement?.localName === fp.grandParentTag ? 1 : 0
  const candDepth = computeRelativeDepth(cand, scope)
  const depthSim =
    fp.depth !== undefined ? Math.max(0, 1 - Math.abs(candDepth - fp.depth) / 4) : 0.7

  const siblings = parent ? Array.from(parent.children) : []
  const candIdx = Math.max(0, siblings.indexOf(cand))
  const idxSim =
    fp.childIndex !== undefined ? Math.max(0, 1 - Math.abs(candIdx - fp.childIndex) / 4) : 0.7
  let sibOverlap = 0.5
  if (fp.siblingTags && fp.siblingTags.length > 0 && siblings.length > 0) {
    const refSet = new Set(fp.siblingTags)
    const hit = siblings.slice(0, 8).filter(s => refSet.has(s.localName)).length
    sibOverlap = hit / Math.max(fp.siblingTags.length, Math.min(8, siblings.length))
  }

  let attrClassBonus = 0
  const fpAttrEntries = Object.entries(fp.stableAttrs ?? {})
  if (fpAttrEntries.length > 0) {
    const matched = fpAttrEntries.filter(([k, v]) => cand.getAttribute(k) === v).length
    attrClassBonus = (matched / fpAttrEntries.length) * 0.15
  }
  if (attrClassBonus === 0) {
    const cCls = new Set(Array.from(cand.classList).filter(c => !isHashOrUtilityClass(c)))
    const fpCls = fp.stableClasses ?? []
    if (fpCls.length > 0 && cCls.size > 0) {
      const overlap = fpCls.filter(c => cCls.has(c)).length
      if (overlap > 0) attrClassBonus = (overlap / fpCls.length) * 0.15
    }
    if (attrClassBonus === 0 && cand.children.length <= 1) {
      attrClassBonus = 0.07
    }
  }

  const baseScore =
    tagScore * 0.22 +
    hrefScore * 0.1 +
    srcScore * 0.04 +
    patScore * 0.14 +
    pMatch * 0.08 +
    gpMatch * 0.05 +
    depthSim * 0.07 +
    idxSim * 0.08 +
    sibOverlap * 0.07 +
    attrClassBonus

  // Optional parent context (new captures only); old fingerprints keep the original weights.
  let hasCtx = false
  let ctx = 0
  if (parent && fp.parentAttrs && Object.keys(fp.parentAttrs).length > 0) {
    hasCtx = true
    const entries = Object.entries(fp.parentAttrs)
    const matched = entries.filter(([k, v]) => (parent.getAttribute(k) ?? '') === v).length
    ctx += (matched / entries.length) * 0.4
  }
  if (parent && fp.parentTextPattern) {
    hasCtx = true
    if (classifyTextPattern(parent.textContent ?? '') === fp.parentTextPattern) ctx += 0.3
  }
  if (parent && fp.ancestors && fp.ancestors.length > 0) {
    hasCtx = true
    const refChain = fp.ancestors.slice(0, 6)
    const candChain: string[] = []
    let cur: Element | null = parent
    while (cur && candChain.length < 6 && cur.localName !== 'body' && cur.localName !== 'html') {
      candChain.push(cur.localName)
      cur = cur.parentElement
    }
    const hits = refChain.filter((tag, i) => candChain[i] === tag).length
    ctx += (hits / Math.max(refChain.length, candChain.length, 1)) * 0.3
  }
  const total = hasCtx ? baseScore * 0.88 + Math.min(1, ctx) * 0.12 : baseScore

  return Math.round(Math.min(1, total) * 1000) / 1000
}

export function buildCleanSelectorsForElement(
  el: Element,
  scope?: Element | null
): {
  relativeCss: string
  relativeXPath: string
  absCss: string
  absXPath: string
} {
  const segCss = (node: Element): string => {
    const testId = (node.getAttribute('data-testid') ?? '').trim()
    if (testId && !BUSINESS_VALUE_RE.test(testId)) {
      return `${node.localName}[data-testid="${testId.replace(/"/g, '')}"]`
    }
    const itemprop = (node.getAttribute('itemprop') ?? '').trim()
    if (itemprop && !BUSINESS_VALUE_RE.test(itemprop)) {
      return `${node.localName}[itemprop="${itemprop.replace(/"/g, '')}"]`
    }
    const cls = stableClassOf(node)
    return cls ? `${node.localName}.${cls}` : node.localName
  }

  const segXp = (node: Element): string => {
    const testId = (node.getAttribute('data-testid') ?? '').trim()
    if (testId && !BUSINESS_VALUE_RE.test(testId)) {
      return `${node.localName}[@data-testid='${testId.replace(/'/g, '')}']`
    }
    const itemprop = (node.getAttribute('itemprop') ?? '').trim()
    if (itemprop && !BUSINESS_VALUE_RE.test(itemprop)) {
      return `${node.localName}[@itemprop='${itemprop.replace(/'/g, '')}']`
    }
    const cls = stableClassOf(node)
    return cls
      ? `${node.localName}[contains(concat(' ',normalize-space(@class),' '),' ${cls} ')]`
      : node.localName
  }

  const buildChain = (stopAt: Element | null, relative: boolean) => {
    if (stopAt && el === stopAt) {
      return { css: ':scope', xp: '.' }
    }
    const cssParts: string[] = []
    const xpParts: string[] = []
    let cur: Element | null = el
    let hops = 0
    while (cur && cur !== stopAt && cur.localName !== 'body' && cur.localName !== 'html' && hops < 5) {
      cssParts.unshift(segCss(cur))
      xpParts.unshift(segXp(cur))
      cur = cur.parentElement
      hops++
    }
    return {
      css: cssParts.join(' > ') || el.localName,
      xp: (relative ? './' : '//') + (xpParts.join('/') || el.localName),
    }
  }

  const rel = buildChain(scope ?? null, Boolean(scope))
  const abs = buildChain(null, false)
  return {
    relativeCss: rel.css,
    relativeXPath: rel.xp,
    absCss: abs.css,
    absXPath: abs.xp,
  }
}

export function relocateByFingerprint(
  doc: Document,
  fp: ElementFingerprint,
  scope?: Element | null,
  threshold = 0.66
): RelocatedMatch | null {
  const root: ParentNode = scope ?? doc.body ?? doc
  const candidates = Array.from(root.querySelectorAll('*')).slice(0, 800)
  let bestEl: Element | null = null
  let bestScore = 0

  for (const cand of candidates) {
    if (/^(?:script|style|noscript|nav|footer)$/i.test(cand.localName)) continue
    if (!fp.hasSrc && cand.children.length > 12) continue
    const s = scoreElementFingerprint(cand, fp, scope)
    if (s > bestScore) {
      bestScore = s
      bestEl = cand
    }
  }

  if (!bestEl || bestScore < threshold) return null
  const built = buildCleanSelectorsForElement(bestEl, scope)
  return {
    element: bestEl,
    score: bestScore,
    suggestedRelativeCss: built.relativeCss,
    suggestedRelativeXPath: built.relativeXPath,
    suggestedAbsCss: built.absCss,
    suggestedAbsXPath: built.absXPath,
  }
}
