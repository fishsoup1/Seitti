import type { ExtractField, SelectorKind } from './dsl'
import { queryBySemantic, resolveInertFrameDoc } from './offline-eval'
import { relocateByFingerprint } from './smart-xpath'
import { htmlToCleanMarkdown } from './content-distill'

const BLOCKED_TAGS = 'script,style,noscript,iframe,frame,object,embed'

export function parseInert(html: string): Document {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  for (const el of doc.querySelectorAll(BLOCKED_TAGS)) el.remove()
  return doc
}

export function queryDom(
  doc: Document,
  kind: SelectorKind,
  selector: string,
  scope: Element | null
): Element[] {
  const sel = selector.trim()
  if (!sel) return []
  if (sel === ':scope' || sel === '.') return scope ? [scope] : []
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
    const expr =
      scope && sel.startsWith('/') && !sel.startsWith('./') && !sel.startsWith('.//')
        ? '.' + sel
        : sel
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

export function resolveRunnerSafeUrl(raw: string, pageUrl: string): string {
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

export function readDomField(el: Element, field: ExtractField, pageUrl = ''): string {
  switch (field.extractType) {
    case 'ExtractHref':
      return resolveRunnerSafeUrl(el.getAttribute('href') ?? '', pageUrl)
    case 'ExtractSrc':
      return resolveRunnerSafeUrl(el.getAttribute('src') ?? '', pageUrl)
    case 'ExtractValue':
      return el.getAttribute('value') ?? (el as HTMLInputElement).value ?? ''
    case 'ExtractTextAreaValue':
      return (el as HTMLTextAreaElement).value || el.textContent || ''
    case 'ExtractDownloadFile':
    case 'ExtractImageLink':
    case 'ExtractVideoLink':
    case 'ExtractAudioLink':
    case 'ExtractDocumentLink': {
      const direct = resolveRunnerSafeUrl(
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
        ? resolveRunnerSafeUrl(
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

export function resolveField(
  rootDoc: Document,
  pageUrl: string,
  field: ExtractField,
  loopElement: Element | null
): string | null {
  if (field.extractType === 'ExtractPageURL') return pageUrl
  if (field.extractType === 'ExtractPageTitle') return rootDoc.title || ''
  if (field.extractType === 'ExtractPageDescription') {
    return rootDoc.querySelector('meta[name="description"]')?.getAttribute('content') ?? ''
  }
  if (field.extractType === 'ExtractPageKeywords') {
    return rootDoc.querySelector('meta[name="keywords"]')?.getAttribute('content') ?? ''
  }
  if (field.extractType === 'ExtractPageSource') {
    return rootDoc.documentElement?.outerHTML ?? ''
  }
  if (field.extractType === 'GenerateFixedValue') return field.fixedValue ?? ''
  if (field.extractType === 'GenerateCurrentDateTime') {
    return new Date().toISOString().slice(0, 19).replace('T', ' ')
  }

  const doc = resolveInertFrameDoc(
    rootDoc,
    field.frameChain,
    field.inIframe,
    field.iframeSelector
  )
  const effLoop = doc === rootDoc ? loopElement : null

  const tiers: Array<{ selector: string; scope: Element | null }> = []
  if (field.useRelative && effLoop) {
    tiers.push({ selector: field.relativeSelector.trim() || ':scope', scope: effLoop })
  } else if (!field.useRelative && field.absSelector.trim()) {
    tiers.push({ selector: field.absSelector.trim(), scope: null })
  }
  if (field.useBackup) {
    if (field.useBackupRelative && effLoop && field.backupRelativeSelector?.trim()) {
      tiers.push({ selector: field.backupRelativeSelector.trim(), scope: effLoop })
    } else if (!field.useBackupRelative && field.backupAbsSelector?.trim()) {
      tiers.push({ selector: field.backupAbsSelector.trim(), scope: null })
    }
  }
  for (const tier of tiers) {
    const hits = queryDom(doc, field.selectorKind, tier.selector, tier.scope)
    if (field.extractType === 'ExtractMultiLineMerge' && hits.length > 0) {
      const merged = hits
        .map(h => (h.textContent ?? '').replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .join('\n')
      if (merged !== '') return merged
    }
    if (field.multiple && hits.length > 0) {
      const vals = hits
        .map(h => readDomField(h, field, pageUrl).replace(/\s+/g, ' ').trim())
        .filter(Boolean)
      if (vals.length) return vals.join(field.joinWith ?? ', ')
    }
    const first = hits[0]
    if (first) {
      const val = readDomField(first, field, pageUrl)
      if (val !== '') return val
    }
  }
  if (field.semantic) {
    const semFirst = queryBySemantic(doc, field.semantic, effLoop)[0]
    if (semFirst) {
      const val = readDomField(semFirst, field, pageUrl)
      if (val !== '') return val
    }
  }
  if (field.fingerprint && field.adaptiveHeal !== false) {
    const relocated = relocateByFingerprint(doc, field.fingerprint, field.useRelative ? effLoop : null)
    if (relocated) {
      const val = readDomField(relocated.element, field, pageUrl)
      if (val !== '') return val
    }
  }
  return null
}
