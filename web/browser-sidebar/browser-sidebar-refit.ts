// Pure, bounded helpers for the Codex-style new-tab and browser chrome refit.
// Nothing here touches the filesystem, network, storage, Git or global DOM.

export const ATTACHMENT_SELECTOR = '.ai-turn-group .ai-turn-user .ai-turn-meta .ai-pill-stat'
export const MAX_ATTACHMENT_SCAN = 160
export const MAX_ATTACHMENT_CANDIDATES = 40
export const MAX_ATTACHMENT_LABEL_CHARS = 200
export const MAX_NEW_TAB_RESULTS = 12
export const MAX_NEW_TAB_QUERY_CHARS = 128
export const NEW_TAB_URL_ERROR = '请输入 HTTPS 网址，或带端口的本机地址。'

const CONTROL_OR_BIDI = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/
const UNSAFE_NAME = /[<>:"/\\|?*]/
const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i
const RESERVED_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]'])
const FILE_LIKE_TLDS = new Set([
  'pdf', 'csv', 'json', 'txt', 'xlsx', 'xls', 'docx', 'doc', 'png', 'jpg', 'jpeg',
  'gif', 'webp', 'svg', 'md', 'html', 'htm', 'zip', 'har', 'log', 'xml', 'yaml',
  'yml', 'js', 'ts', 'tsx', 'jsx', 'css', 'pptx', 'ppt', 'mp4', 'mov', 'avi', 'wav',
])
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const BARE_LOCAL_WITH_PORT = /^(localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})(?:[/?#].*)?$/i

export type AttachmentCandidate = {label: string; order: number}
export type AttachmentSearchResult = {query: string; results: AttachmentCandidate[]; truncated: boolean}

export type NewTabEntry =
  | {kind: 'empty'}
  | {kind: 'local'; query: string}
  | {kind: 'url'; value: string; label: string; normalized: boolean}
  | {kind: 'invalid'; message: string}

/** A display-safe attached filename: no skills, URLs, schemes, paths, hidden names or control characters. */
export function safeAttachmentLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const label = raw.trim()
  if (!label || label.length > MAX_ATTACHMENT_LABEL_CHARS) return null
  if (label.startsWith('$') || label.startsWith('.') || label.startsWith('~') || label.startsWith('//')) return null
  if (label.includes('://') || label.toLowerCase().startsWith('www.')) return null
  if (CONTROL_OR_BIDI.test(label) || UNSAFE_NAME.test(label) || /%2e|%2f|%5c/i.test(label)) return null
  if (SCHEME_PREFIX.test(label) || RESERVED_DEVICE.test(label)) return null
  return label
}

function queryScopedNodes(root: ParentNode | null | undefined): Element[] {
  if (!root || typeof root.querySelectorAll !== 'function') return []
  let nodes: NodeListOf<Element>
  try {
    nodes = root.querySelectorAll(ATTACHMENT_SELECTOR)
  } catch {
    return []
  }
  const limit = Math.min(typeof nodes.length === 'number' ? nodes.length : 0, MAX_ATTACHMENT_SCAN)
  const out: Element[] = []
  for (let i = 0; i < limit; i++) {
    const node = nodes.item(i)
    if (node) out.push(node)
  }
  return out
}

/** Reads only already-rendered current-chat attachment chips under the supplied workspace root. */
export function collectAttachmentCandidates(root: ParentNode | null | undefined): AttachmentCandidate[] {
  const seen = new Set<string>()
  const out: AttachmentCandidate[] = []
  for (const node of queryScopedNodes(root)) {
    const label = safeAttachmentLabel(node.textContent ?? '')
    if (!label || seen.has(label)) continue
    seen.add(label)
    out.push({label, order: out.length})
    if (out.length >= MAX_ATTACHMENT_CANDIDATES) break
  }
  return out
}

/** Case-insensitive substring search over the bounded candidate list; empty queries never scan. */
export function searchAttachmentCandidates(
  candidates: readonly AttachmentCandidate[] | null | undefined,
  rawQuery: unknown,
): AttachmentSearchResult {
  const query = typeof rawQuery === 'string' ? rawQuery.trim().slice(0, MAX_NEW_TAB_QUERY_CHARS) : ''
  if (!query || !Array.isArray(candidates)) return {query, results: [], truncated: false}
  const needle = query.toLowerCase()
  const results: AttachmentCandidate[] = []
  const seen = new Set<string>()
  let truncated = false
  for (const candidate of candidates) {
    if (!candidate || typeof candidate.label !== 'string') continue
    const label = safeAttachmentLabel(candidate.label)
    if (!label || seen.has(label) || !label.toLowerCase().includes(needle)) continue
    if (results.length >= MAX_NEW_TAB_RESULTS) {
      truncated = true
      break
    }
    seen.add(label)
    results.push({label, order: typeof candidate.order === 'number' ? candidate.order : results.length})
  }
  return {query, results, truncated}
}

/** Returns the matching existing chip element under the same supplied workspace root, or null. */
export function findAttachmentChip(root: ParentNode | null | undefined, rawLabel: unknown): Element | null {
  const label = safeAttachmentLabel(rawLabel)
  if (!label) return null
  for (const node of queryScopedNodes(root)) {
    if (safeAttachmentLabel(node.textContent ?? '') === label) return node
  }
  return null
}

export function isAllowedBrowserAddress(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw || raw.trim() !== raw || raw.length > 8192) return false
  if (CONTROL_OR_BIDI.test(raw) || /[\s\\]/.test(raw) || !/^https?:\/\/[^/?#]+/i.test(raw)) return false
  if (raw.split('://')[1]?.split(/[/?#]/)[0]?.includes('@')) return false
  try {
    const url = new URL(raw)
    if (url.username || url.password) return false
    const hostname = url.hostname.replace(/\.$/i, '').toLowerCase()
    if (!hostname || hostname.endsWith('.localhost')) return false
    if (LOCAL_HOSTNAMES.has(hostname)) return !!url.port && (url.protocol === 'http:' || url.protocol === 'https:')
    return url.protocol === 'https:'
  } catch {
    return false
  }
}

/** Loaded-domain label shown when the toolbar address field is at rest. */
export function addressHostLabel(raw: string): string {
  if (typeof raw !== 'string' || !raw) return ''
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
    return `${url.hostname}${url.port ? `:${url.port}` : ''}`
  } catch {
    return ''
  }
}

function bareDomainEntry(text: string): NewTabEntry | null {
  if (/[\s\\@]/.test(text)) return null
  const authority = text.split(/[/?#]/, 1)[0] ?? ''
  if (!authority || authority.startsWith('[')) return null
  const match = /^([^:]+)(?::(\d{1,5}))?$/.exec(authority)
  if (!match) return null
  const host = (match[1] ?? '').toLowerCase().replace(/\.$/i, '')
  const port = match[2] ?? ''
  if (port && (Number(port) < 1 || Number(port) > 65535)) return null
  const labels = host.split('.')
  if (labels.length < 2 || !labels.every(label => HOST_LABEL.test(label))) return null
  const tld = labels[labels.length - 1] ?? ''
  if (FILE_LIKE_TLDS.has(tld) || !(/^[a-z]{2,63}$/.test(tld) || tld.startsWith('xn--'))) return null
  const value = `https://${text}`
  if (!isAllowedBrowserAddress(value)) return null
  return {kind: 'url', value, label: addressHostLabel(value) || host, normalized: true}
}

/** Classifies new-tab input: validated URL navigation or a local-only filename query. */
export function classifyNewTabEntry(raw: unknown): NewTabEntry {
  if (typeof raw !== 'string') return {kind: 'empty'}
  const text = raw.trim()
  if (!text) return {kind: 'empty'}

  if (text.includes('://')) {
    if (/^https?:\/\//i.test(text) && isAllowedBrowserAddress(text)) {
      return {kind: 'url', value: text, label: addressHostLabel(text), normalized: false}
    }
    return {kind: 'invalid', message: NEW_TAB_URL_ERROR}
  }
  if (/^https?:/i.test(text)) return {kind: 'invalid', message: NEW_TAB_URL_ERROR}

  const local = BARE_LOCAL_WITH_PORT.exec(text)
  if (local) {
    const port = Number(local[2])
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      const value = `http://${text}`
      if (isAllowedBrowserAddress(value)) return {kind: 'url', value, label: addressHostLabel(value), normalized: true}
    }
    return {kind: 'invalid', message: NEW_TAB_URL_ERROR}
  }

  const bare = bareDomainEntry(text)
  if (bare) return bare

  if (/^(?:javascript|data|file|ftp|mailto|vbscript|blob):/i.test(text)) {
    return {kind: 'invalid', message: NEW_TAB_URL_ERROR}
  }
  return {kind: 'local', query: text.slice(0, MAX_NEW_TAB_QUERY_CHARS)}
}

/** Moves through the closed native zoom preset list without wrapping. */
export function zoomStep(current: number, direction: -1 | 1, presets: readonly number[] = [75, 90, 100, 110, 125, 150, 175, 200]): number {
  const list = presets.length > 0 ? presets : [100]
  const index = list.indexOf(current)
  if (index < 0) return 100
  const next = Math.max(0, Math.min(list.length - 1, index + direction))
  return list[next] ?? current
}

export const OVERLAY_MIN_VISIBLE_AREA = 4096
export const OVERLAY_MIN_VISIBLE_SHARE = 5 // visible * 5 >= total => at least 20% of the guest stays visible
export type LogicalRect4 = [number, number, number, number]

type RectLike = {left: number; top: number; right: number; bottom: number; width?: number; height?: number}

export type OverlayCutoutPlan =
  | {kind: 'cutout'; bounds: LogicalRect4; cutout: LogicalRect4}
  | {kind: 'full'; bounds: LogicalRect4}
  | {kind: 'hide'; reason: 'layout' | 'no-space'}

function finiteRect(rect: RectLike | null | undefined): rect is RectLike {
  if (!rect) return false
  return Number.isFinite(rect.left) && Number.isFinite(rect.top) && Number.isFinite(rect.right) && Number.isFinite(rect.bottom)
}

/** True only for a measured, non-empty trusted popover rectangle. Unmeasured/empty rects must never cut the page. */
export function usableOverlayPanelRect(panel: RectLike | null | undefined): panel is RectLike {
  if (!finiteRect(panel)) return false
  const width = panel.right - panel.left
  const height = panel.bottom - panel.top
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 && width <= 32000 && height <= 32000
}

/**
 * Plans the one trusted menu/extensions hole against the measured guest canvas.
 *
 * The returned bounds are clipped to the viewport with the same rounding as `viewportBounds()`;
 * `cutout` is guest-local logical CSS pixels rounded outward (floor/ceil) and clipped to the
 * visible guest, so native conversion can only tighten it. If the panel does not overlap the
 * guest, the page stays fully visible (`full`). If no meaningful page area would remain, callers
 * must hide only the guest (`hide`) and show their honest local fallback.
 */
export function planOverlayCutout(
  canvas: RectLike | null | undefined,
  panel: RectLike | null | undefined,
  viewportWidth: number,
  viewportHeight: number,
): OverlayCutoutPlan {
  const vw = Math.max(0, Math.floor(Number.isFinite(viewportWidth) ? viewportWidth : 0))
  const vh = Math.max(0, Math.floor(Number.isFinite(viewportHeight) ? viewportHeight : 0))
  if (vw < 100 || vh < 100 || vw > 32000 || vh > 32000) return {kind: 'hide', reason: 'layout'}
  if (!finiteRect(canvas) || canvas.right <= canvas.left || canvas.bottom <= canvas.top) {
    return {kind: 'hide', reason: 'layout'}
  }
  const edge = (value: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(Number.isFinite(value) ? value : lo)))
  const x = edge(canvas.left, 0, vw)
  const y = edge(canvas.top, 0, vh)
  const right = edge(canvas.right, x, vw)
  const bottom = edge(canvas.bottom, y, vh)
  const width = right - x
  const height = bottom - y
  if (x < 0 || y < 28 || width < 80 || height < 64 || right > vw || bottom > vh) {
    return {kind: 'hide', reason: 'layout'}
  }
  const bounds: LogicalRect4 = [x, y, width, height]
  if (!finiteRect(panel)) return {kind: 'hide', reason: 'layout'}
  const panelWidth = panel.right - panel.left
  const panelHeight = panel.bottom - panel.top
  if (panelWidth <= 0 || panelHeight <= 0 || panelWidth > 32000 || panelHeight > 32000) {
    return {kind: 'hide', reason: 'layout'}
  }
  const holeLeft = Math.max(x, Math.floor(panel.left))
  const holeTop = Math.max(y, Math.floor(panel.top))
  const holeRight = Math.min(right, Math.ceil(panel.right))
  const holeBottom = Math.min(bottom, Math.ceil(panel.bottom))
  if (holeRight <= holeLeft || holeBottom <= holeTop) return {kind: 'full', bounds}
  const holeWidth = holeRight - holeLeft
  const holeHeight = holeBottom - holeTop
  const total = width * height
  const visible = total - holeWidth * holeHeight
  if (visible < OVERLAY_MIN_VISIBLE_AREA || visible * OVERLAY_MIN_VISIBLE_SHARE < total) {
    return {kind: 'hide', reason: 'no-space'}
  }
  return {
    kind: 'cutout',
    bounds,
    cutout: [holeLeft - x, holeTop - y, holeWidth, holeHeight],
  }
}

// Responsive new-tab home stack geometry, shared by source tests and the CSS comment block so the
// 333x635 reference, short scrollable panes and tall centered panes cannot silently drift apart.
export const HOME_STACK = {
  width: 333,
  padLeft: 22,
  padRight: 19,
  padBottom: 48,
  searchHeight: 50,
  openMarginTop: 38,
  headRowHeight: 33,
  tileHeight: 88,
  tileGap: 8,
  tileRowGap: 96,
  visibleContentHeight: 305, // 50 search + 38 gap + 33 heading row + 184 tiles
  tallMinBlankHeight: 704, // CSS @container (min-height: 704px): panel ~750px after 44/46px tab strip
  tallPadTop: 72,
} as const

export type HomeStackLayout = {
  mode: 'bottom' | 'tall'
  headerHeight: number
  blankHeight: number
  stackWidth: number
  search: {x: number; y: number; width: number; height: number}
  cards: Array<{x: number; y: number; width: number; height: number}>
  bottomGap: number
  contentCenterRatio: number
}

export function homeStackLayout(panelWidth: number, panelHeight: number): HomeStackLayout {
  const width = Math.max(0, Math.floor(Number.isFinite(panelWidth) ? panelWidth : 0))
  const height = Math.max(0, Math.floor(Number.isFinite(panelHeight) ? panelHeight : 0))
  const headerHeight = width >= 600 ? 46 : 44
  const blankHeight = Math.max(0, height - headerHeight)
  const tall = blankHeight >= HOME_STACK.tallMinBlankHeight
  const stackWidth = Math.min(HOME_STACK.width, width)
  const contentWidth = Math.max(0, stackWidth - HOME_STACK.padLeft - HOME_STACK.padRight)
  const tileWidth = Math.max(0, (contentWidth - HOME_STACK.tileGap) / 2)
  const boxHeight = HOME_STACK.visibleContentHeight + HOME_STACK.padBottom + (tall ? HOME_STACK.tallPadTop : 0)
  const free = blankHeight - boxHeight
  const topInBlank = tall ? (free > 0 ? free / 2 + HOME_STACK.tallPadTop : 0) : Math.max(0, free)
  const searchX = (width - stackWidth) / 2 + HOME_STACK.padLeft
  const searchY = headerHeight + topInBlank
  const cardsX = [searchX, searchX + tileWidth + HOME_STACK.tileGap]
  const cardsY = [searchY + HOME_STACK.searchHeight + HOME_STACK.openMarginTop + HOME_STACK.headRowHeight]
  cardsY.push(cardsY[0]! + HOME_STACK.tileRowGap)
  const cards = [
    {x: cardsX[0]!, y: cardsY[0]!, width: tileWidth, height: HOME_STACK.tileHeight},
    {x: cardsX[1]!, y: cardsY[0]!, width: tileWidth, height: HOME_STACK.tileHeight},
    {x: cardsX[0]!, y: cardsY[1]!, width: tileWidth, height: HOME_STACK.tileHeight},
    {x: cardsX[1]!, y: cardsY[1]!, width: tileWidth, height: HOME_STACK.tileHeight},
  ]
  const visibleBottom = searchY + HOME_STACK.visibleContentHeight
  return {
    mode: tall ? 'tall' : 'bottom',
    headerHeight,
    blankHeight,
    stackWidth,
    search: {x: searchX, y: searchY, width: contentWidth, height: HOME_STACK.searchHeight},
    cards,
    bottomGap: height - visibleBottom,
    contentCenterRatio: height > 0 ? (searchY + HOME_STACK.visibleContentHeight / 2) / height : 0,
  }
}