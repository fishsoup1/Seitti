// Pure helpers for S9-B1 "AI 选区评论": selection text policy mirroring the native reader,
// draft quote formatting/appending, ownership tickets, availability copy and panel geometry.
// Nothing here reads the DOM, storage, network or native state, and nothing sends automatically.

import {verifyComposerInsertion} from './browser-sidebar-session.ts'
import type {ComposerLike} from './browser-sidebar-session.ts'
import {devToolsTarget} from './browser-sidebar-tools.ts'

export const SELECTION_TEXT_MAX = 300
export const SELECTION_COMMENT_MAX = 300
export const SELECTION_SNIPPET_MAX = 1024
export const SELECTION_MAX_LINES = 8
export const SELECTION_PANEL_WIDTH = 320
export const SELECTION_PANEL_HEIGHT = 328
export const SELECTION_PANEL_MIN_WIDTH = 200
export const SELECTION_PANEL_MIN_HEIGHT = 96
export const SELECTION_PANEL_GAP = 8
export const SELECTION_PANEL_MARGIN = 8
export const SELECTION_PANE_MIN_WIDTH = 160
export const SELECTION_PANE_MIN_HEIGHT = 96
export const SELECTION_GEOMETRY_MAX = 32000

export const SELECTION_MODE_LABEL = '引用选区'
export const SELECTION_MODE_HINT =
  '先用鼠标在页面上拖选一段普通文字，再点击“引用选区”读取当前这一段；只读取当前选区，不读整页，也不会自动发送。'
export const SELECTION_STALE_MESSAGE = '页面、标签页或会话已变化，请重新引用选区。'
export const SELECTION_COMMIT_TITLE = '加入当前对话草稿，不会自动发送'
export const SELECTION_COMMENT_PLACEHOLDER = '补充你的问题或评论…'
export const SELECTION_COMMENT_LABEL = '评论（可选）'
export const SELECTION_FALLBACK_NOTE = '选区旁空间不足，已停靠到可用角落。'
export const SELECTION_LIMITS_NOTE = '只会加入已取得的这段选区文字和你的评论，不会自动发送，也不会读取整页。'
export const SELECTION_PANEL_ARIA_LABEL = '选区引用评论'

// Native failure codes from selection_quote.rs; the copy never echoes selected content.
export type SelectionFailureReason =
  | 'permit_invalid'
  | 'busy'
  | 'unavailable'
  | 'no_selection'
  | 'multiple_ranges'
  | 'bounds_invalid'
  | 'not_plain_text'
  | 'sensitive_field'
  | 'foreign_document'
  | 'too_long'
  | 'unsafe_text'
  | 'sensitive_text'

export const SELECTION_FAILURE_MESSAGES: Record<SelectionFailureReason, string> = {
  permit_invalid: '当前浏览区域校验失败，未读取选区。',
  busy: '已有一次选区读取正在进行，请稍候再试。',
  unavailable: '暂时无法读取网页选区，请确认本机页面可见后重试。',
  no_selection: '未检测到普通文字选区，请先在页面中用鼠标拖选文字。',
  multiple_ranges: '检测到多处选区，请只选择一段连续文字。',
  bounds_invalid: '选区不在当前可见网页区域内，未读取文字。',
  not_plain_text: '当前选区不是普通可见文字，未读取。',
  sensitive_field: '当前选区位于输入或敏感字段内，未读取。',
  foreign_document: '无法确认选区属于当前网页文档，未读取。',
  too_long: '选区文字超过 300 个字符，请缩短后重试。',
  unsafe_text: '选区包含不可见或控制字符，未读取。',
  sensitive_text: '选区可能包含账号、联系方式或令牌等敏感信息，未读取。',
}

const SELECTION_FAILURE_FALLBACK = '选区读取失败，未读取文字。'

export function isSelectionFailureReason(value: unknown): value is SelectionFailureReason {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(SELECTION_FAILURE_MESSAGES, value)
}

export function selectionFailureMessage(reason: unknown): string {
  return isSelectionFailureReason(reason) ? SELECTION_FAILURE_MESSAGES[reason] : SELECTION_FAILURE_FALLBACK
}

function isInvisibleFormatCode(code: number): boolean {
  return (
    code === 0x00ad ||
    code === 0x061c ||
    code === 0x180e ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0xfeff ||
    (code >= 0xfff9 && code <= 0xfffb) ||
    (code >= 0xe0000 && code <= 0xe007f)
  )
}

function isDisallowedControl(code: number): boolean {
  return (code < 0x20 && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f)
}

function isSurrogateCode(code: number): boolean {
  return code >= 0xd800 && code <= 0xdfff
}

export type SelectionTextResult =
  | {ok: true; text: string}
  | {ok: false; reason: 'no_selection' | 'too_long' | 'unsafe_text' | 'sensitive_text'}

/**
 * Mirrors `normalize_selection_text` in selection_quote.rs. Length is UTF-16 code units, matching
 * both the native `GetText(N+1)` scan and the renderer. Line endings normalize to `\n`; tabs and
 * newlines stay; every other control, lone surrogate or invisible formatting character fails closed.
 */
export function normalizeSelectionText(raw: unknown): SelectionTextResult {
  if (typeof raw !== 'string' || raw.length === 0) return {ok: false, reason: 'no_selection'}
  if (raw.length > SELECTION_TEXT_MAX) return {ok: false, reason: 'too_long'}
  const normalized = raw.replace(/\r\n?/g, '\n')
  for (const ch of normalized) {
    const code = ch.codePointAt(0)
    if (code === undefined) return {ok: false, reason: 'unsafe_text'}
    if (code === 0x0a || code === 0x09) continue
    if (isSurrogateCode(code) || isDisallowedControl(code) || isInvisibleFormatCode(code)) {
      return {ok: false, reason: 'unsafe_text'}
    }
  }
  const trimmed = normalized.trim()
  if (!trimmed) return {ok: false, reason: 'no_selection'}
  if (trimmed.length > SELECTION_TEXT_MAX) return {ok: false, reason: 'too_long'}
  if (looksSensitiveText(trimmed)) return {ok: false, reason: 'sensitive_text'}
  return {ok: true, text: trimmed}
}

const EMAIL_RE = /(^|[^a-z0-9._%+-])([a-z0-9._%+-]+)@([a-z0-9.-]+)/g
const TOKEN_RUN_RE = /[a-z0-9_\-+/=]+/g
const URL_END_RE = /\s|<|>|"|'/

function containsEmail(lower: string): boolean {
  EMAIL_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = EMAIL_RE.exec(lower)) !== null) {
    const local = match[2] ?? ''
    let domain = match[3] ?? ''
    while (domain.endsWith('.') || domain.endsWith('-')) domain = domain.slice(0, -1)
    const labels = domain.split('.')
    const tld = labels[labels.length - 1] ?? ''
    const localOk =
      local.length > 0 &&
      local.length <= 64 &&
      /[a-z0-9]/.test(local) &&
      !local.startsWith('.') &&
      !local.endsWith('.')
    const domainOk =
      domain.length > 0 &&
      domain.length <= 253 &&
      labels.length >= 2 &&
      tld.length >= 2 &&
      /^[a-z]+$/.test(tld) &&
      labels.every(
        (label) =>
          label.length > 0 &&
          label.length <= 63 &&
          !label.startsWith('-') &&
          !label.endsWith('-') &&
          /^[a-z0-9-]+$/.test(label),
      )
    if (localOk && domainOk) return true
    EMAIL_RE.lastIndex = Math.max(EMAIL_RE.lastIndex, match.index + 1)
  }
  return false
}

function containsLongDigitRun(text: string): boolean {
  const separators = ' \t-_.()+,'
  let digits = 0
  for (const ch of text) {
    if (ch >= '0' && ch <= '9') {
      digits += 1
      if (digits >= 11) return true
    } else if (!(digits > 0 && separators.includes(ch))) {
      digits = 0
    }
  }
  return false
}

function containsTokenLike(lower: string): boolean {
  TOKEN_RUN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = TOKEN_RUN_RE.exec(lower)) !== null) {
    const run = match[0]
    if (run.length >= 32 && /[0-9]/.test(run) && /[a-z]/.test(run)) return true
    const prefixed =
      run.startsWith('sk-') ||
      run.startsWith('pk-') ||
      run.startsWith('ghp_') ||
      run.startsWith('gho_') ||
      run.startsWith('xoxb-') ||
      run.startsWith('xoxp-') ||
      run.startsWith('github_pat_') ||
      run.startsWith('akia') ||
      run.startsWith('aiza')
    if (prefixed && run.length >= 10) return true
    if (run.startsWith('eyj') && run.length >= 20) return true
  }
  return false
}

function containsUrlWithQuery(lower: string): boolean {
  for (const scheme of ['http://', 'https://']) {
    let offset = 0
    while (offset < lower.length) {
      const found = lower.indexOf(scheme, offset)
      if (found < 0) break
      const start = found + scheme.length
      const rest = lower.slice(start)
      const endIndex = rest.search(URL_END_RE)
      const url = endIndex < 0 ? rest : rest.slice(0, endIndex)
      if (url.includes('?') || url.includes('#')) return true
      offset = start + Math.max(url.length, 1)
    }
  }
  return false
}

const SECRET_KEYWORDS: readonly string[] = [
  'password',
  'passwd',
  'passcode',
  'api key',
  'api_key',
  'apikey',
  'access token',
  'access key',
  'auth token',
  'api token',
  'secret key',
  'private key',
  'tokens',
  'token',
  'secret',
  '密码',
  '口令',
  '验证码',
  '密钥',
  '私钥',
  '银行卡',
  '身份证',
]

const KEYWORD_SEPARATORS = new Set([':', '=', '：', '＝', '是', '为'])

function containsKeywordAssignment(lower: string): boolean {
  for (const keyword of SECRET_KEYWORDS) {
    let offset = 0
    while (offset < lower.length) {
      const found = lower.indexOf(keyword, offset)
      if (found < 0) break
      const afterIndex = found + keyword.length
      const after = lower.slice(afterIndex).trimStart()
      const first = after.charAt(0)
      if (first && KEYWORD_SEPARATORS.has(first)) {
        const payload = after.slice(first.length).trimStart()
        let count = 0
        for (const ch of payload) {
          if (/\s/.test(ch) || '，。,；;'.includes(ch)) break
          count += 1
          if (count > 128) break
        }
        if (count >= 3 && count <= 128) return true
      }
      offset = afterIndex
    }
  }
  return false
}

/** Conservative secret-like content detector mirrored by `looks_sensitive` in Rust. */
export function looksSensitiveText(text: string): boolean {
  if (typeof text !== 'string' || !text) return false
  const lower = text.toLowerCase()
  if (lower.includes('-----begin') && lower.includes('private key')) return true
  if (lower.includes('bearer ')) return true
  if (containsEmail(lower)) return true
  if (containsLongDigitRun(text)) return true
  if (containsTokenLike(lower)) return true
  if (containsUrlWithQuery(lower)) return true
  return containsKeywordAssignment(lower)
}

export type SelectionCommentResult = {ok: true; comment: string} | {ok: false; reason: 'unsafe_text'}

/** Line-ending normalized, UTF-16 capped to 300 units without splitting a surrogate pair. */
export function clampSelectionComment(raw: unknown): string {
  if (typeof raw !== 'string' || !raw) return ''
  const normalized = raw.replace(/\r\n?/g, '\n')
  let out = ''
  for (const ch of normalized) {
    if (out.length + ch.length > SELECTION_COMMENT_MAX) break
    out += ch
  }
  return out
}

/** Optional comment: may be empty, but control/invisible characters fail closed. */
export function normalizeSelectionComment(raw: unknown): SelectionCommentResult {
  if (typeof raw !== 'string') return {ok: true, comment: ''}
  const comment = clampSelectionComment(raw).trim()
  for (const ch of comment) {
    const code = ch.codePointAt(0)
    if (code === undefined) return {ok: false, reason: 'unsafe_text'}
    if (code === 0x0a || code === 0x09) continue
    if (isSurrogateCode(code) || isDisallowedControl(code) || isInvisibleFormatCode(code)) {
      return {ok: false, reason: 'unsafe_text'}
    }
  }
  return {ok: true, comment}
}

/** Loopback host label with explicit port only; never a path, query or fragment. */
export function selectionHostLabel(address: unknown): string | null {
  if (typeof address !== 'string' || !address) return null
  return devToolsTarget(address)?.label ?? null
}

export function selectionTargetAllowed(address: unknown): boolean {
  return selectionHostLabel(address) !== null
}

export type SelectionSnippetInput = {text: string; comment?: string; address?: string}
export type SelectionSnippetFailure = 'empty' | 'host_invalid' | 'text_invalid' | 'comment_invalid' | 'cap'
export type SelectionSnippetResult =
  | {ok: true; snippet: string}
  | {ok: false; reason: SelectionSnippetFailure}

/**
 * Formats the quote explicitly: host label only for authorized loopback pages, each selected line
 * prefixed with `> `, optional comment after a blank line. External/untrusted hosts are refused so
 * the original hostname-only "询问 AI" draft stays the only external path.
 */
export function formatSelectionQuoteSnippet(input: SelectionSnippetInput): SelectionSnippetResult {
  if (!input || typeof input !== 'object') return {ok: false, reason: 'empty'}
  let hostLabel: string | null = null
  if (input.address !== undefined && input.address !== '') {
    hostLabel = selectionHostLabel(input.address)
    if (!hostLabel) return {ok: false, reason: 'host_invalid'}
  }
  const normalized = normalizeSelectionText(input.text)
  if (!normalized.ok) return {ok: false, reason: 'text_invalid'}
  const commentResult = normalizeSelectionComment(input.comment ?? '')
  if (!commentResult.ok) return {ok: false, reason: 'comment_invalid'}
  const header = hostLabel ? `引用本机页面 ${hostLabel} 的选区：` : '引用页面选区：'
  const quoted = normalized.text
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n')
  const comment = commentResult.comment
  const snippet = comment ? `${header}\n${quoted}\n\n${comment}` : `${header}\n${quoted}`
  if (snippet.length > SELECTION_SNIPPET_MAX) return {ok: false, reason: 'cap'}
  return {ok: true, snippet}
}

export type SelectionDraftMerge = {ok: true; value: string} | {ok: false; reason: 'empty' | 'cap'}

/** Appends without editing the existing draft; separator matches `mergeComposerDraft`. */
export function appendSelectionDraft(existing: string, snippet: string): SelectionDraftMerge {
  if (typeof snippet !== 'string' || !snippet) return {ok: false, reason: 'empty'}
  if (snippet.length > SELECTION_SNIPPET_MAX) return {ok: false, reason: 'cap'}
  if (typeof existing !== 'string' || !existing) return {ok: true, value: snippet}
  const separator = existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n'
  return {ok: true, value: existing + separator + snippet}
}

export type SelectionInsertFailure =
  | SelectionSnippetFailure
  | 'missing'
  | 'disabled'
  | 'readonly'
  | 'maxlength'
  | 'unverified'
export type SelectionInsertResult =
  | {ok: true; before: string; next: string}
  | {ok: false; reason: SelectionInsertFailure}

/**
 * Inserts the formatted quote into the real composer using the same React-compatible native value
 * setter + one bubbling input event as `insertComposerDraft`. Verified afterwards; never submits.
 */
export function insertSelectionDraft(
  el: ComposerLike | null | undefined,
  input: SelectionSnippetInput,
): SelectionInsertResult {
  const formatted = formatSelectionQuoteSnippet(input)
  if (!formatted.ok) return formatted
  const snippet = formatted.snippet
  if (!el || typeof el.value !== 'string' || el.isConnected === false) return {ok: false, reason: 'missing'}
  if (el.disabled) return {ok: false, reason: 'disabled'}
  if (el.readOnly) return {ok: false, reason: 'readonly'}
  const before = el.value
  const merged = appendSelectionDraft(before, snippet)
  if (!merged.ok) return merged
  if (typeof el.maxLength === 'number' && el.maxLength >= 0 && merged.value.length > el.maxLength) {
    return {ok: false, reason: 'maxlength'}
  }
  try {
    const proto = Object.getPrototypeOf(el) as object | null
    const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : undefined
    if (setter) setter.call(el, merged.value)
    else el.value = merged.value
    if (typeof el.dispatchEvent === 'function') {
      const event =
        typeof InputEvent === 'function'
          ? new InputEvent('input', {bubbles: true, inputType: 'insertText', data: snippet})
          : new Event('input', {bubbles: true})
      el.dispatchEvent(event)
    }
  } catch {
    return {ok: false, reason: 'unverified'}
  }
  if (!verifyComposerInsertion(el, before, merged.value, snippet)) return {ok: false, reason: 'unverified'}
  return {ok: true, before, next: merged.value}
}

export type SelectionRect = {left: number; top: number; right: number; bottom: number}

/** What the trusted host hands to the panel: one bounded text and its line rectangles. */
export type SelectionPreview = {text: string; rects: SelectionRect[]}

/** Ownership ticket captured when the explicit read starts; confirmation requires an exact match. */
export type SelectionTicket = {
  session: string | null
  life: number
  tab: number
  docEpoch: number
  address: string
}

export type SelectionTicketContext = {
  session: string | null
  life: number
  tab: number
  docEpoch: number | undefined
  address: string
  loading: boolean
  visible: boolean
}

export type SelectionInfo = {
  address: string
  loading: boolean
  tab?: number
  docEpoch?: number
}

export type SelectionAvailability = {enabled: boolean; reason: string}

export const SELECTION_DISABLED_EMPTY = '打开本机页面后才能引用选区。'
export const SELECTION_DISABLED_SITE = '外部网站仍只支持“询问 AI”加入网站名草稿，不能引用选区。'
export const SELECTION_DISABLED_LOADING = '页面加载中，暂不能读取选区。'
export const SELECTION_DISABLED_HIDDEN = '当前网页未显示，无法读取选区。'
export const SELECTION_DISABLED_BUSY = '当前有操作正在进行，请稍候。'
export const SELECTION_DISABLED_STATE = '当前页面状态尚未就绪，请重新打开页面再试。'

function validTab(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 4
}

function validEpoch(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function validLife(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Whether the explicit "引用选区" entry may be offered right now. External sites stay on "询问 AI". */
export function selectionAvailability(
  info: SelectionInfo | null | undefined,
  opts: {visible: boolean; busy: boolean; selected?: number},
): SelectionAvailability {
  if (!info || typeof info.address !== 'string' || !info.address) {
    return {enabled: false, reason: SELECTION_DISABLED_EMPTY}
  }
  if (!selectionTargetAllowed(info.address)) {
    return {enabled: false, reason: SELECTION_DISABLED_SITE}
  }
  if (info.loading) return {enabled: false, reason: SELECTION_DISABLED_LOADING}
  if (!opts || !opts.visible) return {enabled: false, reason: SELECTION_DISABLED_HIDDEN}
  if (opts.busy) return {enabled: false, reason: SELECTION_DISABLED_BUSY}
  const tab = info.tab
  const epoch = info.docEpoch
  if (!validTab(tab) || (opts.selected !== undefined && tab !== opts.selected)) {
    return {enabled: false, reason: SELECTION_DISABLED_STATE}
  }
  if (!validEpoch(epoch)) return {enabled: false, reason: SELECTION_DISABLED_STATE}
  return {enabled: true, reason: ''}
}

/** Exact ownership ticket for the explicit read; null when no honest ticket exists. */
export function selectionTicketFor(ctx: SelectionTicketContext | null | undefined): SelectionTicket | null {
  if (!ctx || typeof ctx !== 'object') return null
  if (ctx.loading || !ctx.visible) return null
  if (ctx.session !== null && typeof ctx.session !== 'string') return null
  if (!validLife(ctx.life) || !validTab(ctx.tab) || !validEpoch(ctx.docEpoch)) return null
  if (!selectionTargetAllowed(ctx.address)) return null
  return {session: ctx.session, life: ctx.life, tab: ctx.tab, docEpoch: ctx.docEpoch, address: ctx.address}
}

/** Final confirmation gate: live context must still be the same session/tab/document/address. */
export function selectionTicketMatches(
  ticket: SelectionTicket | null | undefined,
  ctx: SelectionTicketContext | null | undefined,
): boolean {
  if (!ticket || !ctx || typeof ticket !== 'object' || typeof ctx !== 'object') return false
  if (ctx.loading || !ctx.visible) return false
  if (!validLife(ctx.life) || !validTab(ctx.tab) || !validEpoch(ctx.docEpoch)) return false
  if (!selectionTargetAllowed(ctx.address) || !selectionTargetAllowed(ticket.address)) return false
  return (
    ticket.session === ctx.session &&
    ticket.life === ctx.life &&
    ticket.tab === ctx.tab &&
    ticket.docEpoch === ctx.docEpoch &&
    ticket.address === ctx.address
  )
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function normalizeRect(rect: SelectionRect | null | undefined): SelectionRect | null {
  if (!rect || typeof rect !== 'object') return null
  const left = finiteNumber(rect.left)
  const top = finiteNumber(rect.top)
  const right = finiteNumber(rect.right)
  const bottom = finiteNumber(rect.bottom)
  if (left === null || top === null || right === null || bottom === null) return null
  if (right <= left || bottom <= top) return null
  return {left, top, right, bottom}
}

/** Bounding box of the line rectangles; invalid or empty input yields null (no invented anchor). */
export function unionSelectionRects(rects: readonly SelectionRect[] | null | undefined): SelectionRect | null {
  if (!Array.isArray(rects) || rects.length === 0) return null
  let left = Number.POSITIVE_INFINITY
  let top = Number.POSITIVE_INFINITY
  let right = Number.NEGATIVE_INFINITY
  let bottom = Number.NEGATIVE_INFINITY
  for (const raw of rects) {
    const rect = normalizeRect(raw)
    if (!rect) return null
    left = Math.min(left, rect.left)
    top = Math.min(top, rect.top)
    right = Math.max(right, rect.right)
    bottom = Math.max(bottom, rect.bottom)
  }
  if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(right) || !Number.isFinite(bottom)) {
    return null
  }
  return {left, top, right, bottom}
}

export type SelectionPlacement = 'below' | 'right' | 'above' | 'left' | 'fallback'

export type SelectionCommentGeometry = {
  placement: SelectionPlacement
  left: number
  top: number
  width: number
  height: number
}

export type SelectionGeometryPlan =
  | {kind: 'placed'; geometry: SelectionCommentGeometry}
  | {kind: 'none'; reason: 'no-pane' | 'no-anchor' | 'no-space'}

export type SelectionGeometryInput = {
  anchor: SelectionRect | null | undefined
  pane: SelectionRect | null | undefined
  viewport: {width: number; height: number} | null | undefined
  panel?: {width?: number; height?: number}
  gap?: number
  margin?: number
}

function clampInt(value: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, value))
}

/**
 * Chooses a nearby rectangle for the comment panel that never covers the selected text:
 * below -> right -> above -> left (clamped along the anchor), then pane corners as an explicit
 * `fallback`, otherwise `no-space`. Everything is integer pixels inside the intersected pane and
 * viewport, so the returned geometry is safe to mirror into bounded data attributes.
 */
export function planSelectionCommentGeometry(input: SelectionGeometryInput): SelectionGeometryPlan {
  const viewport = input?.viewport
  const vwRaw = finiteNumber(viewport?.width)
  const vhRaw = finiteNumber(viewport?.height)
  if (vwRaw === null || vhRaw === null) return {kind: 'none', reason: 'no-pane'}
  const vw = Math.floor(vwRaw)
  const vh = Math.floor(vhRaw)
  if (vw <= 0 || vh <= 0) return {kind: 'none', reason: 'no-pane'}

  const pane = normalizeRect(input.pane)
  if (!pane) return {kind: 'none', reason: 'no-pane'}
  const availLeft = Math.max(0, Math.ceil(pane.left))
  const availTop = Math.max(0, Math.ceil(pane.top))
  const availRight = Math.min(vw, Math.floor(pane.right))
  const availBottom = Math.min(vh, Math.floor(pane.bottom))
  if (
    availRight - availLeft < SELECTION_PANE_MIN_WIDTH ||
    availBottom - availTop < SELECTION_PANE_MIN_HEIGHT
  ) {
    return {kind: 'none', reason: 'no-pane'}
  }

  const rawAnchor = normalizeRect(input.anchor)
  if (!rawAnchor) return {kind: 'none', reason: 'no-anchor'}
  // Outward rounding guarantees the anchor never shrinks away from the real selection.
  const anchor: SelectionRect = {
    left: Math.floor(rawAnchor.left),
    top: Math.floor(rawAnchor.top),
    right: Math.ceil(rawAnchor.right),
    bottom: Math.ceil(rawAnchor.bottom),
  }
  if (anchor.right <= anchor.left || anchor.bottom <= anchor.top) return {kind: 'none', reason: 'no-anchor'}
  if (
    anchor.left < availLeft ||
    anchor.top < availTop ||
    anchor.right > availRight ||
    anchor.bottom > availBottom
  ) {
    return {kind: 'none', reason: 'no-anchor'}
  }

  const marginRaw = input.margin === undefined ? SELECTION_PANEL_MARGIN : finiteNumber(input.margin)
  const margin = Math.max(0, Math.floor(marginRaw ?? SELECTION_PANEL_MARGIN))
  const gapRaw = input.gap === undefined ? SELECTION_PANEL_GAP : finiteNumber(input.gap)
  const gap = Math.max(0, Math.ceil(gapRaw ?? SELECTION_PANEL_GAP))

  const regionLeft = availLeft + margin
  const regionTop = availTop + margin
  const regionRight = availRight - margin
  const regionBottom = availBottom - margin
  const innerWidth = regionRight - regionLeft
  const innerHeight = regionBottom - regionTop
  if (innerWidth < SELECTION_PANEL_MIN_WIDTH || innerHeight < SELECTION_PANEL_MIN_HEIGHT) {
    return {kind: 'none', reason: 'no-space'}
  }

  const desiredWidthRaw = finiteNumber(input.panel?.width)
  const desiredHeightRaw = finiteNumber(input.panel?.height)
  const desiredWidth =
    desiredWidthRaw !== null && desiredWidthRaw > 0 ? desiredWidthRaw : SELECTION_PANEL_WIDTH
  const desiredHeight =
    desiredHeightRaw !== null && desiredHeightRaw > 0 ? desiredHeightRaw : SELECTION_PANEL_HEIGHT
  const width = clampInt(Math.round(desiredWidth), SELECTION_PANEL_MIN_WIDTH, innerWidth)
  const height = clampInt(Math.round(desiredHeight), SELECTION_PANEL_MIN_HEIGHT, innerHeight)

  const minX = regionLeft
  const maxX = regionRight - width
  const minY = regionTop
  const maxY = regionBottom - height
  const accept = (x: number, y: number): boolean => {
    if (!Number.isInteger(x) || !Number.isInteger(y)) return false
    if (x < minX || x > maxX || y < minY || y > maxY) return false
    return !(x < anchor.right && x + width > anchor.left && y < anchor.bottom && y + height > anchor.top)
  }
  const placed = (placement: SelectionPlacement, x: number, y: number): SelectionGeometryPlan => ({
    kind: 'placed',
    geometry: {placement, left: x, top: y, width, height},
  })

  const belowX = clampInt(anchor.left, minX, maxX)
  const belowY = Math.ceil(anchor.bottom + gap)
  if (accept(belowX, belowY)) return placed('below', belowX, belowY)

  const rightX = Math.ceil(anchor.right + gap)
  const rightY = clampInt(anchor.top, minY, maxY)
  if (accept(rightX, rightY)) return placed('right', rightX, rightY)

  const aboveX = clampInt(anchor.left, minX, maxX)
  const aboveY = Math.floor(anchor.top - gap - height)
  if (accept(aboveX, aboveY)) return placed('above', aboveX, aboveY)

  const leftX = Math.floor(anchor.left - gap - width)
  const leftY = clampInt(anchor.top, minY, maxY)
  if (accept(leftX, leftY)) return placed('left', leftX, leftY)

  const corners: ReadonlyArray<readonly [number, number]> = [
    [maxX, maxY],
    [minX, maxY],
    [maxX, minY],
    [minX, minY],
  ]
  for (const [x, y] of corners) {
    if (accept(x, y)) return placed('fallback', x, y)
  }
  return {kind: 'none', reason: 'no-space'}
}

export type SelectionGeometryAttrs = {
  'data-placement': SelectionPlacement
  'data-placed': 'true'
  'data-sel-x': string
  'data-sel-y': string
  'data-sel-w': string
}

function boundedGeometryNumber(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(SELECTION_GEOMETRY_MAX, Math.round(value)))
}

/** Bounded non-negative integer strings for CSS typed `attr()` placement (no inline styles). */
export function selectionGeometryAttrs(geometry: SelectionCommentGeometry): SelectionGeometryAttrs {
  return {
    'data-placement': geometry.placement,
    'data-placed': 'true',
    'data-sel-x': String(boundedGeometryNumber(geometry.left)),
    'data-sel-y': String(boundedGeometryNumber(geometry.top)),
    'data-sel-w': String(boundedGeometryNumber(geometry.width)),
  }
}