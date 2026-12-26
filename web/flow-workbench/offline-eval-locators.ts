import type {
  ElementLocator,
  ExtractField,
  SelectorKind,
  SemanticLocatorSpec,
} from './dsl'
import { relocateByFingerprint } from './smart-xpath'
import type { OverlayDetection } from './smart-xpath'
import { htmlToCleanMarkdown } from './content-distill'

export const BLOCKED_TAGS = 'script,style,noscript,iframe,frame,object,embed'

type InertFrameEntry = {
  id: string
  name: string
  classes: string[]
  doc: Document
}

const INERT_FRAMES = new WeakMap<Document, InertFrameEntry[]>()

export type HealedSelectorHint = {
  nodeId: string
  fieldId?: string
  targetName: string
  tierUsed: 'adaptive-fingerprint'
  score: number
  oldSelector: string
  suggestedRelativeSelector: string
  suggestedAbsSelector: string
  selectorKind: SelectorKind
}

export type LocatorHitTier =
  | 'Tier1-Primary'
  | 'Tier2-Backup'
  | 'Tier3-Semantic'
  | 'Tier5-Fingerprint'
  | 'Meta-Generated'
  | 'Miss'

export type CausalTraceEntry = {
  stepIndex: number
  nodeId: string
  nodeName: string
  pageHash: string
  fieldName: string
  hitTier: LocatorHitTier
  rawPreview: string
  cleanedPreview: string
  changedByCleaner: boolean
}

export type OfflineFieldObservationTrace = {
  totalLocatorResults: number
  missedLocatorResults: number
  firstMissOrdinal: number | null
  firstMissFieldName: string | null
  firstMissNodeId: string | null
  cleanerChangedResults: number
}

export type OfflineRunReport = {
  rows: Record<string, string>[]
  columns: string[]
  droppedByTrigger: number
  duplicates: number
  pagesVisited: number
  logs: string[]
  healedHints?: HealedSelectorHint[]
  overlayAlerts?: OverlayDetection[]
  causalTrace?: CausalTraceEntry[]
  fieldObservationTrace?: OfflineFieldObservationTrace
}

export type SampleFieldCandidate = {
  name: string
  tag: string
  sampleText: string
  css: string
  xpath: string
  extractType: 'ExtractText' | 'ExtractHref' | 'ExtractSrc'
}

export type SampleListCandidate = {
  id: string
  label: string
  breadcrumb: string
  count: number
  css: string
  xpath: string
  fields: SampleFieldCandidate[]
}

export function levenshteinSimilarity(a: string, b: string): number {
  const s = a.replace(/[\r\n\s]/g, '')
  const t = b.replace(/[\r\n\s]/g, '')
  if (s === '' && t === '') return 1
  const m = s.length
  const n = t.length
  if (m === 0 || n === 0) return 0
  let prev = Array.from({ length: n + 1 }, (_, i) => i)
  let curr = new Array<number>(n + 1).fill(0)
  for (let i = 1; i <= m; i++) {
    curr[0] = i
    const si = s.charCodeAt(i - 1)
    for (let j = 1; j <= n; j++) {
      const cost = si === t.charCodeAt(j - 1) ? 0 : 1
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost)
    }
    const tmp = prev
    prev = curr
    curr = tmp
  }
  const dist = prev[n]!
  return 1 - dist / Math.max(m, n)
}

export function shouldResetVariableListOffset(
  prevUrl: string,
  nextUrl: string,
  sampledTexts: readonly string[],
  currentTexts: readonly string[],
  threshold = 0.95
): boolean {
  if (!prevUrl || prevUrl !== nextUrl) return true
  if (sampledTexts.length === 0) return true
  for (let i = 0; i < sampledTexts.length; i++) {
    const oldVal = sampledTexts[i] ?? ''
    const curVal = currentTexts[i] ?? ''
    if (levenshteinSimilarity(oldVal, curVal) < threshold) {
      return true
    }
  }
  return false
}

export function parseInertDoc(html: string, frameDepth = 0): Document {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  if (frameDepth < 3) {
    const subFrames: InertFrameEntry[] = []
    for (const ifr of Array.from(doc.querySelectorAll('iframe[srcdoc]'))) {
      const srcdoc = ifr.getAttribute('srcdoc') ?? ''
      if (srcdoc.trim()) {
        subFrames.push({
          id: (ifr.getAttribute('id') ?? '').trim(),
          name: (ifr.getAttribute('name') ?? '').trim(),
          classes: Array.from(ifr.classList),
          doc: parseInertDoc(srcdoc, frameDepth + 1),
        })
      }
    }
    if (subFrames.length > 0) INERT_FRAMES.set(doc, subFrames)
  }
  for (const el of doc.querySelectorAll(BLOCKED_TAGS)) {
    el.remove()
  }
  return doc
}

export function resolveInertFrameDoc(
  rootDoc: Document,
  frameChain?: readonly string[],
  inIframe?: boolean,
  iframeSelector?: string
): Document {
  const hops =
    frameChain && frameChain.length > 0
      ? frameChain
      : inIframe && iframeSelector?.trim()
        ? [iframeSelector.trim()]
        : []
  let cur = rootDoc
  for (const rawHop of hops) {
    const hop = rawHop.trim()
    const entries = INERT_FRAMES.get(cur) ?? []
    if (entries.length === 0) break
    const idMatch = /#([a-zA-Z0-9_-]+)/.exec(hop)
    const clsMatch = /\.([a-zA-Z0-9_-]+)/.exec(hop)
    const nameMatch = /name=['"]?([a-zA-Z0-9_-]+)/.exec(hop)
    const matched =
      (idMatch ? entries.find(e => e.id === idMatch[1]) : undefined) ??
      (nameMatch ? entries.find(e => e.name === nameMatch[1]) : undefined) ??
      (clsMatch ? entries.find(e => e.classes.includes(clsMatch[1]!)) : undefined) ??
      entries[0]
    if (!matched) break
    cur = matched.doc
  }
  return cur
}

const IMPLICIT_ROLE_SELECTORS: Record<string, string> = {
  button: 'button, input[type="button"], input[type="submit"], [role="button"]',
  link: 'a[href], [role="link"]',
  heading: 'h1, h2, h3, h4, h5, h6, [role="heading"]',
  textbox: 'input:not([type]), input[type="text"], input[type="search"], textarea, [role="textbox"]',
  listitem: 'li, [role="listitem"]',
  article: 'article, [role="article"]',
  dialog: 'dialog, [role="dialog"], [role="alertdialog"]',
}

export function queryBySemantic(
  doc: Document,
  spec: SemanticLocatorSpec,
  scope: Element | null
): Element[] {
  const root: ParentNode = scope ?? doc
  const needle = spec.value.trim()
  if (!needle) return []
  const matchStr = (candidate: string, target: string): boolean => {
    const a = candidate.replace(/\s+/g, ' ').trim()
    const b = target.replace(/\s+/g, ' ').trim()
    return spec.exact ? a === b : a.toLowerCase().includes(b.toLowerCase())
  }

  let pool: Element[] = []
  if (spec.strategy === 'role') {
    const roleKey = needle.toLowerCase()
    const css = IMPLICIT_ROLE_SELECTORS[roleKey] ?? `[role="${roleKey.replace(/"/g, '')}"]`
    try {
      pool = Array.from(root.querySelectorAll(css))
    } catch {
      pool = []
    }
    if (spec.name?.trim()) {
      const targetName = spec.name.trim()
      pool = pool.filter(el => {
        const aria = el.getAttribute('aria-label') ?? ''
        const txt = el.textContent ?? ''
        return matchStr(aria, targetName) || matchStr(txt, targetName)
      })
    }
  } else if (spec.strategy === 'testId') {
    pool = Array.from(
      root.querySelectorAll('[data-testid], [data-test-id], [data-qa]')
    ).filter(el => {
      const v =
        el.getAttribute('data-testid') ??
        el.getAttribute('data-test-id') ??
        el.getAttribute('data-qa') ??
        ''
      return matchStr(v, needle)
    })
  } else if (spec.strategy === 'placeholder') {
    pool = Array.from(root.querySelectorAll('[placeholder]')).filter(el =>
      matchStr(el.getAttribute('placeholder') ?? '', needle)
    )
  } else if (spec.strategy === 'label') {
    const byAria = Array.from(root.querySelectorAll('[aria-label]')).filter(el =>
      matchStr(el.getAttribute('aria-label') ?? '', needle)
    )
    const fromLabels: Element[] = []
    for (const lbl of Array.from(doc.querySelectorAll('label'))) {
      if (!matchStr(lbl.textContent ?? '', needle)) continue
      const forId = lbl.getAttribute('for')
      if (forId) {
        const linked = doc.getElementById(forId)
        if (linked) fromLabels.push(linked)
      } else {
        const inner = lbl.querySelector('input, select, textarea')
        if (inner) fromLabels.push(inner)
      }
    }
    pool = [...byAria, ...fromLabels]
  } else if (spec.strategy === 'text') {
    pool = Array.from(root.querySelectorAll('*')).filter(el => {
      if (/^(?:script|style|noscript|html|body)$/i.test(el.localName)) return false
      if (!matchStr(el.textContent ?? '', needle)) return false
      return !Array.from(el.children).some(ch => matchStr(ch.textContent ?? '', needle))
    })
  }

  if (spec.hasText?.trim()) {
    const ht = spec.hasText.trim()
    pool = pool.filter(el => matchStr(el.textContent ?? '', ht))
  }
  return pool
}

export function queryElements(
  doc: Document,
  kind: SelectorKind,
  selector: string,
  scope: Element | null
): Element[] {
  const sel = selector.trim()
  if (!sel) return []
  if (sel === ':scope' || sel === '.') {
    return scope ? [scope] : []
  }
  if (kind === 'css') {
    const root: ParentNode = scope ?? doc
    try {
      return Array.from(root.querySelectorAll(sel))
    } catch {
      return []
    }
  }
  try {
    const ctxNode: Node = scope ?? doc
    const expr = scope && sel.startsWith('/') && !sel.startsWith('./') && !sel.startsWith('.//') ? '.' + sel : sel
    const snap = doc.evaluate(expr, ctxNode, null, 7, null)
    const out: Element[] = []
    for (let i = 0; i < snap.snapshotLength; i++) {
      const item = snap.snapshotItem(i)
      if (item && item.nodeType === 1) out.push(item as Element)
    }
    return out
  } catch {
    return []
  }
}

export function resolveSafeUrl(raw: string, pageUrl: string): string {
  const s = raw.trim()
  if (!s || /^\s*(javascript|data|vbscript):/i.test(s)) return ''
  if (/^https?:\/\//i.test(s)) return s
  if (/^https?:\/\//i.test(pageUrl)) {
    try {
      return new URL(s, pageUrl).href
    } catch {
      return s
    }
  }
  return s
}

export function extractElementValue(el: Element, field: ExtractField, pageUrl = ''): string {
  switch (field.extractType) {
    case 'ExtractHref':
      return resolveSafeUrl(el.getAttribute('href') ?? '', pageUrl)
    case 'ExtractSrc':
      return resolveSafeUrl(el.getAttribute('src') ?? '', pageUrl)
    case 'ExtractValue':
      return el.getAttribute('value') ?? (el as HTMLInputElement).value ?? ''
    case 'ExtractTextAreaValue':
      return (el as HTMLTextAreaElement).value || el.textContent || ''
    case 'ExtractDownloadFile':
    case 'ExtractImageLink':
    case 'ExtractVideoLink':
    case 'ExtractAudioLink':
    case 'ExtractDocumentLink': {
      const direct = resolveSafeUrl(
        el.getAttribute('href') || el.getAttribute('src') || el.getAttribute('data-src') || '',
        pageUrl
      )
      if (direct) return direct
      const selMap: Record<string, string> = {
        ExtractImageLink: 'img[src], img[data-src]',
        ExtractVideoLink: 'video[src], video source[src], a[href$=".mp4"], a[href$=".webm"]',
        ExtractAudioLink: 'audio[src], audio source[src], a[href$=".mp3"], a[href$=".wav"]',
        ExtractDocumentLink: 'a[href$=".pdf"], a[href$=".doc"], a[href$=".docx"], a[href$=".xlsx"], a[href$=".csv"], a[href]',
        ExtractDownloadFile: 'a[download], a[href], img[src], video[src], audio[src], source[src]',
      }
      const child = el.querySelector(selMap[field.extractType] ?? 'a[href], img[src]')
      return child
        ? resolveSafeUrl(
            child.getAttribute('href') || child.getAttribute('src') || child.getAttribute('data-src') || '',
            pageUrl
          )
        : ''
    }
    case 'ExtractReviewCount': {
      const rawTxt = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
      const m = rawTxt.match(/(\d[\d,]*)/)
      return m ? m[1]!.replace(/,/g, '') : rawTxt
    }
    case 'ExtractHtml':
      return el.innerHTML
    case 'ExtractOuterHtml':
      return el.outerHTML
    case 'ExtractCleanMarkdown':
      return htmlToCleanMarkdown(el, { pruneBoilerplate: true, fitPruning: false })
    case 'ExtractFitMarkdown':
      return htmlToCleanMarkdown(el, {
        pruneBoilerplate: true,
        fitPruning: true,
        bm25Query: field.bm25Query,
      })
    case 'ExtractCustomizeField':
      return field.attributeName ? el.getAttribute(field.attributeName) ?? '' : ''
    case 'ExtractMediaLinks': {
      const urls = new Set<string>()
      const addUrl = (raw: string | null) => {
        const u = (raw ?? '').trim()
        if (u && !/^\s*(javascript|data|vbscript):/i.test(u)) urls.add(u)
      }
      addUrl(el.getAttribute('src'))
      addUrl(el.getAttribute('href'))
      for (const m of Array.from(el.querySelectorAll('img[src], video[src], audio[src], source[src], a[href]'))) {
        addUrl(m.getAttribute('src'))
        addUrl(m.getAttribute('href'))
      }
      return Array.from(urls).join(', ')
    }
    case 'ExtractMultiLineMerge':
      return (el.textContent ?? '').replace(/\s+/g, ' ').trim()
    default:
      return el.textContent ?? ''
  }
}

export function queryLocatorElements(
  rootDoc: Document,
  loc: ElementLocator,
  scope: Element | null
): Element[] {
  const targetDoc = resolveInertFrameDoc(
    rootDoc,
    loc.frameChain,
    loc.inIframe,
    loc.iframeSelector
  )
  const effectiveScope = targetDoc === rootDoc ? scope : null
  if (loc.value.trim()) {
    const direct = queryElements(targetDoc, loc.kind, loc.value, effectiveScope)
    if (direct.length > 0) return direct
  }
  if (loc.semantic) {
    const semHits = queryBySemantic(targetDoc, loc.semantic, effectiveScope)
    if (semHits.length > 0) return semHits
  }
  if (loc.fingerprint) {
    const relocated = relocateByFingerprint(targetDoc, loc.fingerprint, effectiveScope)
    if (relocated?.element.parentElement) {
      const tag = relocated.element.localName
      const parent = relocated.element.parentElement
      const directSibs = Array.from(parent.children).filter(c => c.localName === tag)
      if (directSibs.length >= 2) return directSibs
      const grand = parent.parentElement
      if (grand) {
        const wrappedCohort = Array.from(grand.children)
          .filter(w => w.localName === parent.localName)
          .map(w => Array.from(w.children).find(c => c.localName === tag))
          .filter((x): x is Element => Boolean(x))
        if (wrappedCohort.length >= 2) return wrappedCohort
      }
      return directSibs
    }
    if (relocated) return [relocated.element]
  }
  return []
}

import {sampleLocalTime} from './ordinary-sample-clock'

export function resolveFieldFiveTier(
  rootDoc: Document,
  pageUrl: string,
  nodeId: string,
  field: ExtractField,
  loopElement: Element | null,
  onHealed?: (hint: HealedSelectorHint) => void,
  evaluatedAt?: Date
): { value: string | null; tier: LocatorHitTier } {
  if (field.extractType === 'ExtractPageURL') return { value: pageUrl, tier: 'Meta-Generated' }
  if (field.extractType === 'ExtractPageTitle') {
    return { value: rootDoc.title || '', tier: 'Meta-Generated' }
  }
  if (field.extractType === 'ExtractPageDescription') {
    const desc =
      rootDoc.querySelector('meta[name="description"]')?.getAttribute('content') ?? ''
    return { value: desc, tier: 'Meta-Generated' }
  }
  if (field.extractType === 'ExtractPageKeywords') {
    const kw = rootDoc.querySelector('meta[name="keywords"]')?.getAttribute('content') ?? ''
    return { value: kw, tier: 'Meta-Generated' }
  }
  if (field.extractType === 'ExtractPageSource') {
    return { value: rootDoc.documentElement?.outerHTML ?? '', tier: 'Meta-Generated' }
  }
  if (field.extractType === 'GenerateFixedValue') {
    return { value: field.fixedValue ?? '', tier: 'Meta-Generated' }
  }
  if (field.extractType === 'GenerateCurrentDateTime') {
    return { value: sampleLocalTime(evaluatedAt??new Date()), tier: 'Meta-Generated' }
  }

  const doc = resolveInertFrameDoc(
    rootDoc,
    field.frameChain,
    field.inIframe,
    field.iframeSelector
  )
  const effLoop = doc === rootDoc ? loopElement : null

  const attempts: Array<{ selector: string; scope: Element | null; tier: LocatorHitTier }> = []
  if (field.useRelative && effLoop) {
    if (field.relativeSelector.trim()) {
      attempts.push({ selector: field.relativeSelector, scope: effLoop, tier: 'Tier1-Primary' })
    } else {
      attempts.push({ selector: ':scope', scope: effLoop, tier: 'Tier1-Primary' })
    }
  } else if (!field.useRelative && field.absSelector.trim()) {
    attempts.push({ selector: field.absSelector, scope: null, tier: 'Tier1-Primary' })
  }

  if (field.useBackup) {
    if (field.useBackupRelative && effLoop && field.backupRelativeSelector?.trim()) {
      attempts.push({
        selector: field.backupRelativeSelector,
        scope: effLoop,
        tier: 'Tier2-Backup',
      })
    } else if (!field.useBackupRelative && field.backupAbsSelector?.trim()) {
      attempts.push({ selector: field.backupAbsSelector, scope: null, tier: 'Tier2-Backup' })
    }
  }

  for (const tier of attempts) {
    const hits = queryElements(doc, field.selectorKind, tier.selector, tier.scope)
    if (field.extractType === 'ExtractMultiLineMerge' && hits.length > 0) {
      const merged = hits
        .map(h => (h.textContent ?? '').replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .join('\n')
      if (merged !== '') return { value: merged, tier: tier.tier }
    }
    if (field.multiple && hits.length > 0) {
      const sep = field.joinWith ?? ', '
      const vals = hits
        .map(h => extractElementValue(h, field, pageUrl).replace(/\s+/g, ' ').trim())
        .filter(Boolean)
      if (vals.length) return { value: vals.join(sep), tier: tier.tier }
    }
    const first = hits[0]
    if (first) {
      const v = extractElementValue(first, field, pageUrl)
      if (v !== '') return { value: v, tier: tier.tier }
    }
  }

  // Tier 3: Semantic Landmark Locator
  if (field.semantic) {
    const semFirst = queryBySemantic(doc, field.semantic, effLoop)[0]
    if (semFirst) {
      const v = extractElementValue(semFirst, field, pageUrl)
      if (v !== '') return { value: v, tier: 'Tier3-Semantic' }
    }
  }

  // Tier 5: Scrapling-style Adaptive ElementFingerprint Relocation
  if (field.fingerprint && field.adaptiveHeal !== false) {
    const scopeForFp = field.useRelative ? effLoop : null
    const healed = relocateByFingerprint(doc, field.fingerprint, scopeForFp)
    if (healed) {
      const v = extractElementValue(healed.element, field, pageUrl)
      if (v !== '') {
        onHealed?.({
          nodeId,
          fieldId: field.id,
          targetName: field.name,
          tierUsed: 'adaptive-fingerprint',
          score: healed.score,
          oldSelector: field.useRelative ? field.relativeSelector : field.absSelector,
          suggestedRelativeSelector:
            field.selectorKind === 'xpath'
              ? healed.suggestedRelativeXPath
              : healed.suggestedRelativeCss,
          suggestedAbsSelector:
            field.selectorKind === 'xpath' ? healed.suggestedAbsXPath : healed.suggestedAbsCss,
          selectorKind: field.selectorKind,
        })
        return { value: v, tier: 'Tier5-Fingerprint' }
      }
    }
  }
  return { value: null, tier: 'Miss' }
}
