// Pure session helpers for the AI-side browser. Nothing here reads disk, cookies or the network.

export const COMPOSER_SELECTOR = 'textarea.ai-composer-editor'

export type ComposerLike = {
  value: string
  disabled?: boolean
  readOnly?: boolean
  maxLength?: number
  isConnected?: boolean
  focus?: (options?: FocusOptions) => void
  dispatchEvent?: (event: Event) => boolean
}

export function findComposer(root: ParentNode | null): ComposerLike | null {
  if (!root || typeof root.querySelector !== 'function') return null
  const el = root.querySelector(COMPOSER_SELECTOR)
  if (!el || typeof (el as {value?: unknown}).value !== 'string') return null
  return el as unknown as ComposerLike
}

export const ASK_AI_HOST_MAX = 253
export const ASK_AI_SNIPPET_MAX = 512
export const ASK_AI_HEADER = '请帮我看看这个网站：'
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const IPV6_INNER = /^[0-9a-f:.]+$/

function normalizeHostname(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const host = raw.toLowerCase().replace(/\.+$/, '')
  if (!host || host.length > ASK_AI_HOST_MAX) return null
  if (host.startsWith('[') && host.endsWith(']')) {
    const inner = host.slice(1, -1)
    return inner.includes(':') && IPV6_INNER.test(inner) ? host : null
  }
  const labels = host.split('.')
  return labels.length > 0 && labels.every((label) => HOST_LABEL.test(label)) ? host : null
}

// URL.hostname drops credentials, port, path, query and hash. Validation adds a length cap and a strict charset.
export function hostnameForAsk(address: string): string | null {
  if (typeof address !== 'string' || !address || address.length > 8192) return null
  try {
    const url = new URL(address)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return normalizeHostname(url.hostname)
  } catch {
    return null
  }
}

export type AskAiDraft = {hostname: string; text: string}

export function buildAskAiDraft(address: string): AskAiDraft | null {
  const hostname = hostnameForAsk(address)
  if (!hostname) return null
  const text = `${ASK_AI_HEADER}\n${hostname}`
  if (text.length > ASK_AI_SNIPPET_MAX) return null
  return {hostname, text}
}

export type DraftMerge = {ok: true; value: string} | {ok: false; reason: 'empty' | 'cap'}

// Existing text stays an exact prefix; the separator never edits or removes the user's draft.
export function mergeComposerDraft(existing: string, snippet: string): DraftMerge {
  if (typeof existing !== 'string' || typeof snippet !== 'string' || !snippet) return {ok: false, reason: 'empty'}
  if (snippet.length > ASK_AI_SNIPPET_MAX) return {ok: false, reason: 'cap'}
  if (!existing) return {ok: true, value: snippet}
  const separator = existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n'
  return {ok: true, value: existing + separator + snippet}
}

export type DraftInsertFailure = 'missing' | 'disabled' | 'readonly' | 'empty' | 'cap' | 'maxlength' | 'unverified'
export type DraftInsertResult = {ok: true; before: string; next: string} | {ok: false; reason: DraftInsertFailure}

export function verifyComposerInsertion(el: ComposerLike | null | undefined, before: string, next: string, snippet: string): boolean {
  if (!el || typeof el.value !== 'string') return false
  if (el.isConnected === false) return false
  if (el.value !== next) return false
  if (!next.startsWith(before)) return false
  if (!snippet || !next.slice(before.length).includes(snippet)) return false
  return next.length > before.length
}

// React tracks the native value setter. Using it plus one bubbling input event updates controlled drafts
// without touching any send path, and it never fires when the textarea cannot accept text.
export function insertComposerDraft(el: ComposerLike | null | undefined, snippet: string): DraftInsertResult {
  if (!el || typeof el.value !== 'string' || el.isConnected === false) return {ok: false, reason: 'missing'}
  if (el.disabled) return {ok: false, reason: 'disabled'}
  if (el.readOnly) return {ok: false, reason: 'readonly'}
  const before = el.value
  const merged = mergeComposerDraft(before, snippet)
  if (!merged.ok) return merged
  if (typeof el.maxLength === 'number' && el.maxLength >= 0 && merged.value.length > el.maxLength) {
    return {ok: false, reason: 'maxlength'}
  }
  try {
    const proto = Object.getPrototypeOf(el)
    const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : undefined
    if (setter) setter.call(el, merged.value)
    else el.value = merged.value
    if (typeof el.dispatchEvent === 'function') {
      const event = typeof InputEvent === 'function'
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

export type AskPreview = {
  session: string | null
  life: number
  tab: number
  hostname: string
  text: string
  added: boolean
}

export type AskPreviewContext = {
  session: string | null
  life: number
  tab: number
  hostname: string | null
  menuOpen: boolean
}

export function askPreviewMatches(preview: AskPreview | null, ctx: AskPreviewContext): boolean {
  return !!preview &&
    ctx.menuOpen &&
    preview.session === ctx.session &&
    preview.life === ctx.life &&
    preview.tab === ctx.tab &&
    preview.hostname === ctx.hostname
}

export const BROWSE_HISTORY_LIMIT = 20

export type BrowseSource = {
  url: string
  hostname: string
  label: string
  trimmed: boolean
}

export type HistoryEntry = BrowseSource & {at: number}

// History is origin-only. Paths, queries, fragments and credentials are never stored or shown,
// regardless of whether a path looks sensitive. Non-default ports stay so a loopback home page can be revisited.
export function toBrowseSource(raw: string): BrowseSource | null {
  if (typeof raw !== 'string' || !raw || raw.length > 8192) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const hostname = normalizeHostname(url.hostname)
  if (!hostname) return null
  const port = url.port ? `:${url.port}` : ''
  const trimmed = url.pathname !== '/' || url.search !== '' || url.hash !== '' ||
    Boolean(url.username || url.password) || url.hostname !== hostname
  return {url: `${url.protocol}//${hostname}${port}/`, hostname, label: `${hostname}${port}`, trimmed}
}

export type HistoryRowView = {label: string; ariaLabel: string; title: string; badge: string}

// The single source for history row copy, so serialized data and the visible row cannot diverge.
export function historyRowPresentation(item: BrowseSource): HistoryRowView {
  return {
    label: item.label,
    ariaLabel: `在当前标签页打开 ${item.label}`,
    title: `在当前标签页打开 ${item.url}`,
    badge: item.trimmed ? '不保留完整地址' : '',
  }
}

export type BrowseSessionState = {history: HistoryEntry[]; remember: boolean; seq: number}

export function createBrowseSessionState(): BrowseSessionState {
  return {history: [], remember: false, seq: 0}
}

export type BrowseSessionAction =
  | {type: 'record'; source: string | BrowseSource}
  | {type: 'clear'}
  | {type: 'setRemember'; remember: boolean}
  | {type: 'reset'}

export function reduceBrowseSession(state: BrowseSessionState, action: BrowseSessionAction): BrowseSessionState {
  if (action.type === 'reset') return createBrowseSessionState()
  if (action.type === 'setRemember') return {...state, remember: Boolean(action.remember)}
  if (action.type === 'clear') return state.history.length === 0 ? state : {...state, history: []}
  if (action.type === 'record') {
    if (!state.remember) return state
    const source = typeof action.source === 'string' ? toBrowseSource(action.source) : action.source
    if (!source || !source.url || !source.hostname) return state
    const seq = state.seq + 1
    const entry: HistoryEntry = {...source, at: seq}
    const history = [entry, ...state.history.filter((item) => item.url !== source.url)].slice(0, BROWSE_HISTORY_LIMIT)
    return {...state, history, seq}
  }
  return state
}

export const MAX_BROWSER_TABS = 4

export function nextNewTabId(tabs: readonly number[]): number | null {
  for (let id = 1; id <= MAX_BROWSER_TABS; id++) {
    if (!tabs.includes(id)) return id
  }
  return null
}

export type PageTabItem = {id: number; label: string; current: boolean; index: number}

export function pageTabItems(tabs: readonly number[], names: Record<number, string>, selected: number): PageTabItem[] {
  return tabs.map((id, index) => ({
    id,
    label: (names[id] || '').trim() || '新标签页',
    current: id === selected,
    index,
  }))
}

export type PendingNavigation = {id: number; tab: number; life: number; epoch: number}
export type SettledAddress = {tab: number; address: string}
export type NavTrackerState = {pending: PendingNavigation | null; settled: SettledAddress | null; suppress: boolean}

export const INITIAL_NAV_TRACKER: NavTrackerState = {pending: null, settled: null, suppress: false}

export function beginNavigation(state: NavTrackerState, pending: PendingNavigation): NavTrackerState {
  return {pending, settled: state.settled, suppress: false}
}

export function cancelPendingNavigation(state: NavTrackerState): NavTrackerState {
  return state.pending ? {...state, pending: null} : state
}

export function stopPendingNavigation(state: NavTrackerState): NavTrackerState {
  return {...state, pending: null, suppress: true}
}

export function activateNavigation(tab: number, address: string): NavTrackerState {
  return {pending: null, settled: {tab, address}, suppress: false}
}

export function clearNavigationHistory(
  _state: NavTrackerState,
  current: {tab: number; address: string; loading: boolean},
): NavTrackerState {
  return {pending: null, settled: {tab: current.tab, address: current.address}, suppress: current.loading}
}

export type NavObservation =
  | {kind: 'nav'; tab: number; life: number; epoch: number; loading: boolean; address: string}
  | {kind: 'poll'; pendingId: number; tab: number; life: number; epoch: number; loading: boolean; address: string}

export type NavObservationResult = {state: NavTrackerState; record: string | null}

// Records only completed, user-visible navigations. Loading states, stale polls, tab activation,
// stopped loads and cleared sessions never emit a source.
export function observeNavigation(state: NavTrackerState, obs: NavObservation): NavObservationResult {
  const pending = state.pending
  const matches = !!pending && pending.tab === obs.tab && pending.life === obs.life && pending.epoch === obs.epoch
  if (obs.kind === 'poll' && obs.pendingId !== 0 && (!pending || !matches || pending.id !== obs.pendingId)) {
    return {state, record: null}
  }
  if (pending && matches && (obs.kind === 'nav' || (obs.kind === 'poll' && obs.pendingId === pending.id))) {
    if (obs.loading) return {state, record: null}
    return {
      state: {pending: null, settled: {tab: obs.tab, address: obs.address}, suppress: false},
      record: obs.address || null,
    }
  }
  if (obs.kind !== 'poll' || obs.pendingId !== 0) return {state, record: null}
  if (obs.loading) return {state, record: null}
  if (!obs.address) {
    return {state: {...state, settled: {tab: obs.tab, address: ''}}, record: null}
  }
  if (state.suppress) {
    return {state: {...state, suppress: false, settled: {tab: obs.tab, address: obs.address}}, record: null}
  }
  if (!state.settled || state.settled.tab !== obs.tab) {
    return {state: {...state, settled: {tab: obs.tab, address: obs.address}}, record: null}
  }
  if (state.settled.address === obs.address) return {state, record: null}
  return {state: {...state, settled: {tab: obs.tab, address: obs.address}}, record: obs.address}
}