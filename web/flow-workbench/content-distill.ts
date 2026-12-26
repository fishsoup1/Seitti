import { checkSafeUrl } from './dsl'

export type FitMarkdownOptions = {
  pruneBoilerplate?: boolean
  fitPruning?: boolean
  bm25Query?: string
  baseUrl?: string
}

export type MarkdownChunk = {
  heading: string
  content: string
  charCount: number
}

export type DiscoveredLink = {
  url: string
  text: string
  sameHost: boolean
  pathDepth: number
}

const BOILERPLATE_SELECTOR = [
  'script',
  'style',
  'noscript',
  'iframe',
  'frame',
  'object',
  'embed',
  'svg',
  'canvas',
  'nav',
  'footer',
  'aside',
  '[role="navigation"]',
  '[role="contentinfo"]',
  '[role="complementary"]',
  '[aria-hidden="true"]',
  '.cookie-banner',
  '.cookie-consent',
  '.sidebar',
  '.breadcrumb',
  '.advertisement',
  '.ads',
].join(',')

function safeHref(raw: string | null | undefined, baseUrl?: string): string {
  const s = String(raw ?? '').trim()
  if (!s || /^\s*(?:javascript|data|vbscript):/i.test(s)) return ''
  if (baseUrl) {
    try {
      return new URL(s, baseUrl).href
    } catch {
      return s
    }
  }
  return s
}

function isLinkFarmBlock(el: Element): boolean {
  if (/^(?:h[1-6]|pre|code|table|blockquote)$/i.test(el.localName)) return false
  const totalText = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
  if (!totalText) return true
  if (totalText.length >= 260) return false
  const links = Array.from(el.querySelectorAll('a'))
  if (links.length < 3) return false
  const anchorChars = links.reduce(
    (sum, a) => sum + (a.textContent ?? '').replace(/\s+/g, ' ').trim().length,
    0
  )
  const linkDensity = anchorChars / Math.max(1, totalText.length)
  return linkDensity > 0.62
}

function renderInline(node: Node, baseUrl?: string): string {
  if (node.nodeType === 3) {
    return (node.nodeValue ?? '').replace(/\s+/g, ' ')
  }
  if (node.nodeType !== 1) return ''
  const el = node as Element
  const tag = el.localName

  if (tag === 'br') return '\n'
  if (tag === 'code' && el.parentElement?.localName !== 'pre') {
    const txt = (el.textContent ?? '').replace(/`/g, "'").trim()
    return txt ? `\`${txt}\`` : ''
  }
  if (tag === 'strong' || tag === 'b') {
    const inner = renderChildrenInline(el, baseUrl).trim()
    return inner ? `**${inner}**` : ''
  }
  if (tag === 'em' || tag === 'i') {
    const inner = renderChildrenInline(el, baseUrl).trim()
    return inner ? `*${inner}*` : ''
  }
  if (tag === 'a') {
    const label = renderChildrenInline(el, baseUrl).replace(/\s+/g, ' ').trim()
    const href = safeHref(el.getAttribute('href'), baseUrl)
    if (!label && !href) return ''
    return href ? `[${label || href}](${href})` : label
  }
  if (tag === 'img') {
    const src = safeHref(el.getAttribute('src'), baseUrl)
    const alt = (el.getAttribute('alt') ?? '').replace(/\s+/g, ' ').trim()
    return src ? `![${alt}](${src})` : ''
  }
  return renderChildrenInline(el, baseUrl)
}

function renderChildrenInline(el: Element, baseUrl?: string): string {
  return Array.from(el.childNodes)
    .map(n => renderInline(n, baseUrl))
    .join('')
}

function renderTable(table: Element, baseUrl?: string): string {
  const trs = Array.from(table.querySelectorAll('tr'))
  if (trs.length === 0) return ''
  const matrix = trs
    .map(tr =>
      Array.from(tr.querySelectorAll('th, td')).map(cell =>
        renderChildrenInline(cell, baseUrl)
          .replace(/\|/g, '\\|')
          .replace(/\s+/g, ' ')
          .trim()
      )
    )
    .filter(r => r.length > 0)
  if (matrix.length === 0) return ''
  const colCount = Math.max(...matrix.map(r => r.length))
  const padRow = (r: string[]) =>
    `| ${Array.from({ length: colCount }, (_, i) => r[i] ?? '').join(' | ')} |`
  const head = padRow(matrix[0]!)
  const sep = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`
  const body = matrix.slice(1).map(padRow)
  return [head, sep, ...body].join('\n')
}

function renderBlocks(root: Element, opts: FitMarkdownOptions): string[] {
  const blocks: string[] = []
  for (const child of Array.from(root.childNodes)) {
    if (child.nodeType === 3) {
      const txt = (child.nodeValue ?? '').replace(/\s+/g, ' ').trim()
      if (txt) blocks.push(txt)
      continue
    }
    if (child.nodeType !== 1) continue
    const el = child as Element
    const tag = el.localName

    if (opts.fitPruning && isLinkFarmBlock(el)) continue

    if (/^h[1-6]$/.test(tag)) {
      const lvl = Number(tag[1])
      const txt = renderChildrenInline(el, opts.baseUrl).replace(/\s+/g, ' ').trim()
      if (txt) blocks.push(`${'#'.repeat(lvl)} ${txt}`)
    } else if (tag === 'p') {
      const txt = renderChildrenInline(el, opts.baseUrl).replace(/[ \t]+/g, ' ').trim()
      if (txt) blocks.push(txt)
    } else if (tag === 'pre') {
      const codeEl = el.querySelector('code')
      const cls = codeEl?.getAttribute('class') ?? el.getAttribute('class') ?? ''
      const langMatch = /language-([a-zA-Z0-9_-]+)/.exec(cls)
      const lang = langMatch?.[1] ?? ''
      const raw = (el.textContent ?? '').replace(/\r\n/g, '\n').trimEnd()
      if (raw.trim()) blocks.push(`\`\`\`${lang}\n${raw}\n\`\`\``)
    } else if (tag === 'blockquote') {
      const inner = renderBlocks(el, opts).join('\n') || renderChildrenInline(el, opts.baseUrl).trim()
      if (inner) {
        blocks.push(
          inner
            .split('\n')
            .map(l => `> ${l}`)
            .join('\n')
        )
      }
    } else if (tag === 'ul' || tag === 'ol') {
      const items = Array.from(el.children)
        .filter(c => c.localName === 'li')
        .map((li, idx) => {
          const prefix = tag === 'ol' ? `${idx + 1}. ` : '- '
          const txt = renderChildrenInline(li, opts.baseUrl).replace(/\s+/g, ' ').trim()
          return txt ? `${prefix}${txt}` : ''
        })
        .filter(Boolean)
      if (items.length > 0) blocks.push(items.join('\n'))
    } else if (tag === 'table') {
      const tbl = renderTable(el, opts.baseUrl)
      if (tbl) blocks.push(tbl)
    } else if (tag === 'hr') {
      blocks.push('---')
    } else {
      const hasBlockKids = Array.from(el.children).some(c =>
        /^(?:div|section|article|main|p|h[1-6]|ul|ol|table|pre|blockquote|dl|figure)$/i.test(
          c.localName
        )
      )
      if (hasBlockKids) {
        blocks.push(...renderBlocks(el, opts))
      } else {
        const inline = renderChildrenInline(el, opts.baseUrl).replace(/\s+/g, ' ').trim()
        if (inline) blocks.push(inline)
      }
    }
  }
  return blocks
}

function tokenizeQuery(q: string): string[] {
  const lower = q.toLowerCase()
  const words = lower.match(/[a-z0-9_]{2,}|[\u4e00-\u9fff]{1,4}/g) ?? []
  const cjkChars = lower.match(/[\u4e00-\u9fff]/g) ?? []
  return [...new Set([...words, ...cjkChars])]
}

function applyBm25Focus(blocks: readonly string[], query: string): string[] {
  const terms = tokenizeQuery(query)
  if (terms.length === 0 || blocks.length <= 2) return [...blocks]

  const N = blocks.length
  const avgLen =
    blocks.reduce((s, b) => s + Math.max(1, b.length), 0) / Math.max(1, N)
  const df = new Map<string, number>()
  for (const t of terms) {
    let count = 0
    for (const b of blocks) {
      if (b.toLowerCase().includes(t)) count++
    }
    df.set(t, count)
  }

  const scored = blocks.map((b, idx) => {
    const isHeading = /^#{1,6}\s/.test(b)
    const lower = b.toLowerCase()
    let score = 0
    const docLen = Math.max(1, b.length)
    for (const t of terms) {
      let tf = 0
      let pos = 0
      while ((pos = lower.indexOf(t, pos)) !== -1) {
        tf++
        pos += t.length
      }
      if (tf === 0) continue
      const n = df.get(t) ?? 0
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5))
      const k1 = 1.2
      const bParam = 0.75
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - bParam + bParam * (docLen / avgLen))))
    }
    return { idx, block: b, isHeading, score }
  })

  const matched = scored.filter(x => x.score > 0)
  if (matched.length === 0) return [...blocks]

  const keep = new Set<number>()
  for (const m of matched) {
    keep.add(m.idx)
    // Retain nearest preceding heading for context
    for (let j = m.idx - 1; j >= 0; j--) {
      if (scored[j]?.isHeading) {
        keep.add(j)
        break
      }
    }
  }
  return scored.filter(s => keep.has(s.idx)).map(s => s.block)
}

export function htmlToCleanMarkdown(
  htmlOrElement: string | Element,
  options: FitMarkdownOptions = {}
): string {
  const opts: FitMarkdownOptions = {
    pruneBoilerplate: options.pruneBoilerplate ?? true,
    fitPruning: options.fitPruning ?? false,
    bm25Query: options.bm25Query,
    baseUrl: options.baseUrl,
  }

  let root: Element
  if (typeof htmlOrElement === 'string') {
    const doc = new DOMParser().parseFromString(htmlOrElement, 'text/html')
    if (opts.pruneBoilerplate) {
      for (const bad of Array.from(doc.querySelectorAll(BOILERPLATE_SELECTOR))) {
        bad.remove()
      }
    } else {
      for (const bad of Array.from(doc.querySelectorAll('script,style,noscript'))) {
        bad.remove()
      }
    }
    root = doc.querySelector('main, article, [role="main"]') ?? doc.body ?? doc.documentElement
  } else {
    const clone = htmlOrElement.cloneNode(true) as Element
    if (opts.pruneBoilerplate) {
      for (const bad of Array.from(clone.querySelectorAll(BOILERPLATE_SELECTOR))) {
        bad.remove()
      }
    }
    root = clone
  }

  let blocks = renderBlocks(root, opts)
  if (opts.bm25Query?.trim()) {
    blocks = applyBm25Focus(blocks, opts.bm25Query.trim())
  }
  return blocks.join('\n\n').replace(/\n{3,}/g, '\n\n').trim()
}

export function chunkMarkdownByHeadings(
  markdown: string,
  maxCharsPerChunk = 1200
): MarkdownChunk[] {
  const lines = markdown.split('\n')
  const chunks: MarkdownChunk[] = []
  let curHeading = '正文概览'
  let curBuf: string[] = []

  const flush = () => {
    const content = curBuf.join('\n').trim()
    if (!content) return
    if (content.length <= maxCharsPerChunk) {
      chunks.push({ heading: curHeading, content, charCount: content.length })
    } else {
      const paras = content.split('\n\n')
      let part = ''
      for (const p of paras) {
        if (part && part.length + p.length + 2 > maxCharsPerChunk) {
          chunks.push({ heading: curHeading, content: part, charCount: part.length })
          part = p
        } else {
          part = part ? `${part}\n\n${p}` : p
        }
      }
      if (part) chunks.push({ heading: curHeading, content: part, charCount: part.length })
    }
    curBuf = []
  }

  for (const line of lines) {
    const hm = /^(#{1,3})\s+(.+)$/.exec(line.trim())
    if (hm) {
      flush()
      curHeading = hm[2]!.trim()
      curBuf.push(line)
    } else {
      curBuf.push(line)
    }
  }
  flush()
  return chunks
}

export function discoverSiteLinks(html: string, baseUrl: string): DiscoveredLink[] {
  const base = checkSafeUrl(baseUrl)
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const seen = new Set<string>()
  const out: DiscoveredLink[] = []

  for (const a of Array.from(doc.querySelectorAll('a[href]'))) {
    const raw = (a.getAttribute('href') ?? '').trim()
    if (!raw || raw.startsWith('#') || /^\s*(?:javascript|mailto|tel|data):/i.test(raw)) continue
    try {
      const u = new URL(raw, base.href)
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue
      u.hash = ''
      const href = u.href
      if (seen.has(href)) continue
      seen.add(href)
      const segs = u.pathname.split('/').filter(Boolean)
      out.push({
        url: href,
        text: (a.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
        sameHost: u.host === base.host,
        pathDepth: segs.length,
      })
      if (out.length >= 200) break
    } catch {
      // ignore invalid URLs
    }
  }
  return out
}
