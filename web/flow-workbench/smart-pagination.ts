const NEXT_CORES = new Set([
  '下一页',
  '下页',
  '下一頁',
  '下頁',
  'next',
  'next page',
  'nextpage',
])
const ARROW_ONLY_RE = /^[›»>→]+$/
const NEGATIVE_LABEL_RE = /(上一页|上页|上一頁|上頁|前一页|前页|首页|末页)|\b(?:prev|previous|first|last|back)\b/i
const POSITIVE_NEXT_RE = /(^|[-_\s])next([-_\s]|$)|nextpage|next_page|arrow-right|right-arrow|arrow-next|next-arrow/i
const PAGER_CONTEXT_RE = /(pagination|pager|paginator|paging|page-nav|pagenav|page-numbers|分页)/i
const PAGER_DISABLED_RE = /(^|[-_\s])(disabled|is-disabled|next-disabled)([-_\s]|$)/i

export type PagerLocatorLike = { kind: string; value: string }

function normalize(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function attr(el: Element, name: string): string {
  return el.getAttribute(name) ?? ''
}

function classNameOf(el: Element): string {
  return el.getAttribute('class') ?? ''
}

function isHiddenControl(el: Element): boolean {
  let cur: Element | null = el
  let depth = 0
  const view = el.ownerDocument?.defaultView
  while (cur && depth < 6) {
    if (cur.hasAttribute('hidden')) return true
    if (attr(cur, 'aria-hidden').toLowerCase() === 'true') return true
    const style = (cur as HTMLElement).style
    if (style) {
      const display = style.display?.toLowerCase()
      const visibility = style.visibility?.toLowerCase()
      if (display === 'none' || visibility === 'hidden' || visibility === 'collapse') return true
    }
    if (view) {
      try {
        const cs = view.getComputedStyle(cur)
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return true
      } catch {
        // detached or inert nodes may not expose computed styles
      }
    }
    cur = cur.parentElement
    depth++
  }
  return false
}

export function pagerControlDisabled(el: Element | null): boolean {
  if (!el) return false
  let cur: Element | null = el
  let depth = 0
  while (cur && depth < 4) {
    if (cur.hasAttribute('disabled')) return true
    if (attr(cur, 'aria-disabled').toLowerCase() === 'true') return true
    if (PAGER_DISABLED_RE.test(classNameOf(cur))) return true
    cur = cur.parentElement
    depth++
  }
  return false
}

function isVisitedHref(el: Element, currentUrl = '', visitedUrls?: Set<string>): boolean {
  const raw = attr(el, 'href').trim()
  if (!raw || /^(#|javascript:|data:|vbscript:)/i.test(raw) || !currentUrl) return false
  try {
    const abs = new URL(raw, currentUrl).href
    if (abs === currentUrl) return true
    return Boolean(visitedUrls?.has(abs))
  } catch {
    return false
  }
}

function hasPagerContext(el: Element): boolean {
  let cur: Element | null = el.parentElement
  let depth = 0
  while (cur && depth < 7) {
    const tag = cur.tagName.toLowerCase()
    const sig = `${attr(cur, 'id')} ${classNameOf(cur)} ${attr(cur, 'aria-label')} ${attr(cur, 'data-testid')}`.toLowerCase()
    if (tag === 'nav' || PAGER_CONTEXT_RE.test(sig)) return true
    if (tag === 'body' || tag === 'html') break
    cur = cur.parentElement
    depth++
  }
  return false
}

function hasAncestorNextHint(el: Element): boolean {
  let cur: Element | null = el.parentElement
  let depth = 0
  while (cur && depth < 3) {
    const sig = `${attr(cur, 'id')} ${classNameOf(cur)} ${attr(cur, 'aria-label')}`.toLowerCase()
    if (POSITIVE_NEXT_RE.test(sig)) return true
    cur = cur.parentElement
    depth++
  }
  return false
}

function hasDescendantNextHint(el: Element): boolean {
  const nodes = el.querySelectorAll('[id], [class], [aria-label]')
  const limit = Math.min(nodes.length, 12)
  for (let i = 0; i < limit; i++) {
    const node = nodes[i]!
    const sig = `${attr(node, 'id')} ${classNameOf(node)} ${attr(node, 'aria-label')}`.toLowerCase()
    if (POSITIVE_NEXT_RE.test(sig)) return true
  }
  return false
}

function stripTrailingArrows(value: string): string {
  return value.toLowerCase().replace(/[\s›»>→]+$/g, '').trim()
}

export function scoreNextControl(el: Element, currentUrl = '', visitedUrls?: Set<string>): number {
  if (isHiddenControl(el) || pagerControlDisabled(el) || isVisitedHref(el, currentUrl, visitedUrls)) return -1
  const rel = attr(el, 'rel').toLowerCase()
  const textRaw = normalize(el.textContent ?? '')
  const imgAlt = normalize(
    Array.from(el.querySelectorAll('img[alt]'))
      .map(img => attr(img, 'alt'))
      .join(' ')
  )
  const text = normalize(`${textRaw} ${imgAlt}`)
  const label = normalize(
    [
      attr(el, 'aria-label'),
      attr(el, 'title'),
      el.tagName.toLowerCase() === 'input' ? (el as HTMLInputElement).value : attr(el, 'value'),
    ]
      .filter(Boolean)
      .join(' ')
  )
  const combined = `${text} ${label}`.toLowerCase()
  if (NEGATIVE_LABEL_RE.test(combined) && !/\bnext\b/i.test(rel)) return -1
  let score = 0
  if (/\bnext\b/i.test(rel)) score += 100
  const pagerCtx = hasPagerContext(el)
  const core = stripTrailingArrows(text)
  if (NEXT_CORES.has(core)) score += 80
  else if (ARROW_ONLY_RE.test(text)) score += pagerCtx ? 55 : 20
  const labelLower = label.toLowerCase()
  if (
    /(下一页|下页|下一頁|下頁)/.test(labelLower) ||
    /\bnext page\b/i.test(labelLower) ||
    /^next(?:\s|$)/i.test(labelLower)
  ) {
    score += 60
  }
  const idcls = `${attr(el, 'id')} ${classNameOf(el)}`
  if (POSITIVE_NEXT_RE.test(idcls)) score += pagerCtx ? 55 : 28
  else if (hasAncestorNextHint(el) || hasDescendantNextHint(el)) score += pagerCtx ? 45 : 30
  if (pagerCtx) score += 25
  return score
}

export function findSmartNextControl(
  doc: Document,
  opts: { currentUrl?: string; visitedUrls?: Set<string>; stored?: Element | null } = {}
): Element | null {
  const { currentUrl = '', visitedUrls, stored = null } = opts
  const storedUsable =
    Boolean(stored) &&
    !isHiddenControl(stored!) &&
    !pagerControlDisabled(stored) &&
    !isVisitedHref(stored!, currentUrl, visitedUrls)
  const storedScore = storedUsable ? scoreNextControl(stored!, currentUrl, visitedUrls) : -1
  let best: Element | null = null
  let bestScore = 0
  const candidates = doc.querySelectorAll(
    'a[href], button, [role="button"], input[type="button"], input[type="submit"], [onclick]'
  )
  for (const el of Array.from(candidates)) {
    if (el.closest?.('[data-cc-picker-toolbox]')) continue
    const score = scoreNextControl(el, currentUrl, visitedUrls)
    if (score > bestScore) {
      bestScore = score
      best = el
    }
  }
  if (storedUsable) {
    if (
      best &&
      best !== stored &&
      !stored!.contains(best) &&
      bestScore >= 50 &&
      storedScore >= 0 &&
      storedScore < 30
    ) {
      return best
    }
    return stored
  }
  return best && bestScore >= 50 ? best : null
}

export function resolvePagerElement(
  doc: Document,
  locator: PagerLocatorLike | null | undefined,
  query: (kind: string, value: string) => Element[],
  opts: { smart: boolean; currentUrl?: string; visitedUrls?: Set<string> }
): Element | null {
  const stored = locator?.value.trim() ? query(locator.kind, locator.value.trim())[0] ?? null : null
  if (!opts.smart) return stored
  return findSmartNextControl(doc, { currentUrl: opts.currentUrl, visitedUrls: opts.visitedUrls, stored })
}