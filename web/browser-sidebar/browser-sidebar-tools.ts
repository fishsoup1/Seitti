export const ZOOM_PRESETS = [75, 90, 100, 110, 125, 150, 175, 200] as const
export type ZoomPreset = (typeof ZOOM_PRESETS)[number]
export const ZOOM_RESET: ZoomPreset = 100

export function isZoomPreset(value: unknown): value is ZoomPreset {
  return typeof value === 'number' && Number.isInteger(value) && (ZOOM_PRESETS as readonly number[]).includes(value)
}

export const VIEWPORT_MODES = ['auto', '390', '768'] as const
export type ViewportMode = (typeof VIEWPORT_MODES)[number]

export function isViewportMode(value: unknown): value is ViewportMode {
  return typeof value === 'string' && (VIEWPORT_MODES as readonly string[]).includes(value)
}

export function viewportLabel(mode: ViewportMode): string {
  return mode === 'auto' ? '自动' : `${mode}px`
}

export type PageMenuOp = 'find' | 'print' | 'capture'

export function pageActionUnavailable(op: PageMenuOp): string {
  if (op === 'find') return '当前浏览区域不可见，无法在页面中查找。'
  if (op === 'print') return '当前浏览区域不可见，无法打印当前网页。'
  return '当前浏览区域不可见，无法截取当前网页截图。'
}

// S7 native DevTools entry. The confirmation copy is fixed and must not claim a read-only window.
export const DEVTOOLS_CONFIRM_COPY = '仅用于你自己或获授权的本机开发页面；此窗口是完整原生工具，查看 DOM 和 CSS；不会把其内容发送给 AI'
export const DEVTOOLS_LIFECYCLE_NOTE = '切换标签页时此窗口仍属于原标签；关闭该标签页、重置会话或关闭浏览器时会结束它。'
export const DEVTOOLS_DISABLED_EMPTY = '打开本机页面后才能使用开发者工具。'
export const DEVTOOLS_DISABLED_SITE = '仅带端口的本机测试开发页（localhost、127.0.0.1、[::1]）可用；普通网站不支持开发者工具。'
export const DEVTOOLS_DISABLED_LOADING = '页面加载中，无法打开开发者工具。'
export const DEVTOOLS_DISABLED_HIDDEN = '当前网页未显示，无法打开开发者工具。'
export const DEVTOOLS_DISABLED_BUSY = '当前有操作正在进行，请稍候。'
export const DEVTOOLS_DISABLED_STATE = '当前页面状态尚未就绪，请重新打开浏览菜单再试。'
export const DEVTOOLS_STALE = '页面或标签已变化，已取消打开开发者工具。'
export const DEVTOOLS_NOT_VISIBLE = '当前浏览区域不可见，无法打开开发者工具。'
export const DEVTOOLS_STATE_FAILED = '无法确认当前页面状态，未打开开发者工具，请重试。'

// S8 independent Google Chrome debugging window (default/recommended); S7 WebView2 stays secondary.
export const CHROME_DEVTOOLS_OPTION_LABEL = '在 Google Chrome 中调试'
export const CHROME_DEVTOOLS_OPTION_DESC = '独立 Chrome 窗口，重新打开当前本机地址，登录态等不共享；仅自有或获授权的本机开发页；由本人确认后启动'
export const CHROME_DEVTOOLS_ISOLATION_NOTE = '不共用你日常的 Chrome：使用独立临时资料目录与隐身模式，不读取 Cookie 或密码，不接管日常浏览器，不从当前 WebView2 同步任何数据。打开的是 Chrome 原生完整 DevTools；打开后由你手动使用，Seitti 不再自动导航或读取页面。'
export const CHROME_DEVTOOLS_REPEAT = '本次独立 Chrome 已打开，请先关闭或切到它'
export const CHROME_DEVTOOLS_EDGE_OPTION_LABEL = '当前 WebView2（Microsoft Edge）'
export const CHROME_DEVTOOLS_EDGE_OPTION_DESC = '继续在当前 WebView2 中打开原生 DevTools 窗口（原入口，不新开浏览器）。'
export const CHROME_DEVTOOLS_STATE_FAILED = '无法确认当前页面状态，未打开独立 Chrome，请重试。'

/** Only the non-sensitive running flag from Snapshot; anything else is treated as not running. */
export function chromeDebugRunning(info: {chromeDebug?: {running?: unknown}} | null | undefined): boolean {
  return info?.chromeDebug?.running === true
}

export type DevToolsTarget = {host: string; port: number; label: string}
export type DevToolsAvailability = {enabled: boolean; reason: string}
export type DevToolsInfo = {address: string; loading: boolean; tab?: number; devtoolsEpoch?: number}
/** `devtoolsEpoch` is the S7-owned process-lifetime generation from Snapshot, never the reusable per-tab document epoch. */
export type DevToolsTicket = {session: string | null; life: number; tab: number; devtoolsEpoch: number; address: string}
export type DevToolsTicketContext = {session: string | null; life: number; tab: number; devtoolsEpoch: number | undefined; address: string; loading: boolean}

const DEVTOOLS_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const DEVTOOLS_ADDRESS_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\\]/

/** Strict loopback target mirroring the native `devtools_target`: fixed loopback host, http/https, explicit non-default port, no userinfo. */
export function devToolsTarget(address: string): DevToolsTarget | null {
  if (typeof address !== 'string' || !address || address.length > 8192 || address.trim() !== address || DEVTOOLS_ADDRESS_FORBIDDEN.test(address)) return null
  const sep = address.indexOf('://')
  if (sep <= 0) return null
  const authority = address.slice(sep + 3).split(/[/?#]/)[0] ?? ''
  if (!authority || authority.includes('@')) return null
  let url: URL
  try { url = new URL(address) } catch { return null }
  if (url.username || url.password) return null
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (!DEVTOOLS_HOSTS.has(url.hostname)) return null
  const port = Number(url.port)
  if (!url.port || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return {host: url.hostname, port, label: `${url.hostname}:${port}`}
}

export function devToolsAvailability(info: DevToolsInfo, opts: {visible: boolean; busy: boolean; selected?: number}): DevToolsAvailability {
  if (!info.address) return {enabled: false, reason: DEVTOOLS_DISABLED_EMPTY}
  if (!devToolsTarget(info.address)) return {enabled: false, reason: DEVTOOLS_DISABLED_SITE}
  if (info.loading) return {enabled: false, reason: DEVTOOLS_DISABLED_LOADING}
  if (!opts.visible) return {enabled: false, reason: DEVTOOLS_DISABLED_HIDDEN}
  if (opts.busy) return {enabled: false, reason: DEVTOOLS_DISABLED_BUSY}
  const tab = info.tab
  const epoch = info.devtoolsEpoch
  if (!Number.isInteger(tab) || (tab as number) < 1 || (tab as number) > 4 || (opts.selected !== undefined && tab !== opts.selected)) return {enabled: false, reason: DEVTOOLS_DISABLED_STATE}
  if (!Number.isSafeInteger(epoch) || (epoch as number) <= 0) return {enabled: false, reason: DEVTOOLS_DISABLED_STATE}
  return {enabled: true, reason: ''}
}

/** Exact ownership ticket for the confirmation that is about to be shown; null when no honest ticket exists. */
export function devToolsTicketFor(info: DevToolsInfo, opts: {session: string | null; life: number; selected: number}): DevToolsTicket | null {
  const view = devToolsAvailability(info, {visible: true, busy: false, selected: opts.selected})
  if (!view.enabled || !info.address) return null
  return {session: opts.session, life: opts.life, tab: info.tab as number, devtoolsEpoch: info.devtoolsEpoch as number, address: info.address}
}

export function devToolsTicketMatches(ticket: DevToolsTicket, ctx: DevToolsTicketContext): boolean {
  return !ctx.loading && ticket.session === ctx.session && ticket.life === ctx.life && ticket.tab === ctx.tab && ticket.devtoolsEpoch === ctx.devtoolsEpoch && ticket.address === ctx.address
}

export type CaptureStateKind = 'idle' | 'capturing' | 'saving' | 'saved' | 'cancelled' | 'failed'
export type CaptureStatus = {state: CaptureStateKind; fileName: string; message: string}
export const IDLE_CAPTURE: CaptureStatus = {state: 'idle', fileName: '', message: ''}

export function isCaptureActive(capture: CaptureStatus | null | undefined): boolean {
  return capture?.state === 'capturing' || capture?.state === 'saving'
}

export type CaptureStatusView = {tone: 'neutral' | 'ok' | 'bad'; text: string} | null

export function captureStatusView(capture: CaptureStatus | null | undefined): CaptureStatusView {
  if (!capture || capture.state === 'idle') return null
  if (capture.state === 'capturing') return {tone: 'neutral', text: '正在截取当前网页可见区域…'}
  if (capture.state === 'saving') return {tone: 'neutral', text: '请选择 PNG 保存位置…'}
  if (capture.state === 'saved') {
    const name = capture.fileName.trim()
    return {tone: 'ok', text: name ? `已保存网页截图：${name}` : '网页截图已保存。'}
  }
  if (capture.state === 'cancelled') {
    return {tone: 'neutral', text: capture.message || '已取消保存网页截图，未写入任何文件。'}
  }
  return {tone: 'bad', text: capture.message || '截取或保存网页截图失败。'}
}

export const FIND_TERM_MAX_CHARS = 128
export type FindStateKind = 'idle' | 'working' | 'ready' | 'error'
export type FindStatus = {state: FindStateKind; count: number; active: number; generation: number}
export const IDLE_FIND: FindStatus = {state: 'idle', count: 0, active: -1, generation: 0}
const FIND_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/

export function findTermError(term: string): string | null {
  if (!term.trim()) return '请输入要查找的文字。'
  if ([...term].length > FIND_TERM_MAX_CHARS) return '查找内容不能超过 128 个字符。'
  if (FIND_CONTROL_CHARS.test(term)) return '查找内容不能包含控制字符。'
  return null
}

export function findStatusText(find: FindStatus): string {
  if (find.state === 'working') return '查找中…'
  if (find.state === 'error') return '查找失败'
  if (find.state === 'ready') {
    if (find.count <= 0) return '0 处匹配'
    return find.active >= 0 ? `第 ${find.active + 1} 处 / 共 ${find.count} 处` : `共 ${find.count} 处`
  }
  return '输入内容后点击查找'
}

export function findCanStep(find: FindStatus): boolean {
  return find.state === 'ready' && find.count > 0
}

export type FindBarView = {
  state: FindStateKind | 'loading'
  status: string
  count: number
  active: number
  generation: number
  canSearch: boolean
  canStep: boolean
}

export function findBarView(find: FindStatus, opts: {starting: boolean; loading: boolean; busy: boolean}): FindBarView {
  if (opts.loading) {
    return {state: 'loading', status: '页面加载中，无法查找', count: 0, active: -1, generation: find.generation, canSearch: false, canStep: false}
  }
  const shown: FindStatus = opts.starting ? {state: 'working', count: 0, active: -1, generation: find.generation} : find
  return {
    state: shown.state,
    status: findStatusText(shown),
    count: shown.count,
    active: shown.active,
    generation: shown.generation,
    canSearch: !opts.busy && !opts.starting && shown.state !== 'working' && !opts.loading,
    canStep: !opts.busy && !opts.starting && findCanStep(shown),
  }
}

export function getTabViewport(map: Partial<Record<number, ViewportMode>>, tab: number): ViewportMode {
  const mode = map[tab]
  return isViewportMode(mode) ? mode : 'auto'
}

export function setTabViewport(map: Record<number, ViewportMode>, tab: number, mode: ViewportMode): Record<number, ViewportMode> {
  if (!Number.isInteger(tab) || tab < 1 || tab > 4 || !isViewportMode(mode)) return map
  return {...map, [tab]: mode}
}

export function removeTabViewport(map: Record<number, ViewportMode>, tab: number): Record<number, ViewportMode> {
  if (!(tab in map)) return map
  const next = {...map}
  delete next[tab]
  return next
}

export type LogicalBounds = [number, number, number, number]

// Round both edges before measuring so a centred fractional 390px viewport keeps its width.
export function viewportBounds(left: number, top: number, right: number, bottom: number, viewportWidth: number, viewportHeight: number): LogicalBounds {
  const vw = Math.max(0, Math.floor(Number.isFinite(viewportWidth) ? viewportWidth : 0))
  const vh = Math.max(0, Math.floor(Number.isFinite(viewportHeight) ? viewportHeight : 0))
  const edge = (value: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(Number.isFinite(value) ? value : lo)))
  const x = edge(left, 0, vw)
  const y = edge(top, 0, vh)
  const r = edge(right, x, vw)
  const b = edge(bottom, y, vh)
  return [x, y, r - x, b - y]
}

// Explicit per-tab refresh receipt from the native host. It is a durable typed status, never a
// spinner contract: a fast page may complete between polls and still reports "刷新完成".
export type RefreshState = 'idle' | 'requested' | 'loading' | 'completed' | 'failed' | 'cancelled'
export type RefreshReceipt = {id: number; tab: number; state: RefreshState; navigationId: number | null; message: string}
export const IDLE_REFRESH: RefreshReceipt = {id: 0, tab: 0, state: 'idle', navigationId: null, message: ''}
const REFRESH_STATES = new Set<RefreshState>(['idle', 'requested', 'loading', 'completed', 'failed', 'cancelled'])
const REFRESH_FALLBACK_FAILED = '刷新失败，页面未能完成加载，请检查网络后重试。'
const REFRESH_FALLBACK_CANCELLED = '已停止加载，刷新已取消。'

export function normalizeRefreshReceipt(raw: unknown, expectedTab?: number): RefreshReceipt {
  const idleTab = Number.isInteger(expectedTab) && (expectedTab as number) >= 1 && (expectedTab as number) <= 4 ? (expectedTab as number) : 0
  const idle: RefreshReceipt = {...IDLE_REFRESH, tab: idleTab}
  if (!raw || typeof raw !== 'object') return idle
  const value = raw as Record<string, unknown>
  const {id, tab, state, navigationId} = value
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) return idle
  if (typeof tab !== 'number' || !Number.isInteger(tab) || tab < 1 || tab > 4) return idle
  if (expectedTab !== undefined && tab !== expectedTab) return idle
  if (typeof state !== 'string' || !REFRESH_STATES.has(state as RefreshState)) return idle
  if (state !== 'idle' && id <= 0) return idle
  if (navigationId !== undefined && navigationId !== null && (typeof navigationId !== 'number' || !Number.isSafeInteger(navigationId) || navigationId <= 0)) return idle
  if ((state === 'requested' || state === 'idle') && navigationId !== undefined && navigationId !== null) return idle
  if ((state === 'loading' || state === 'completed') && (typeof navigationId !== 'number' || navigationId <= 0)) return idle
  const message = typeof value.message === 'string' ? value.message.slice(0, 200) : ''
  return {id, tab, state: state as RefreshState, navigationId: typeof navigationId === 'number' ? navigationId : null, message}
}

export function isRefreshPending(receipt: RefreshReceipt | null | undefined): boolean {
  return receipt?.state === 'requested' || receipt?.state === 'loading'
}

export type RefreshStatusView = {state: RefreshState | 'api-failed'; tone: 'neutral' | 'ok' | 'bad'; text: string}

export function refreshStatusView(raw: unknown, opts: {tab?: number; apiError?: string} = {}): RefreshStatusView | null {
  const apiError = typeof opts.apiError === 'string' ? opts.apiError.trim() : ''
  if (apiError) return {state: 'api-failed', tone: 'bad', text: apiError.slice(0, 200)}
  const receipt = normalizeRefreshReceipt(raw, opts.tab)
  if (receipt.state === 'requested' || receipt.state === 'loading') return {state: receipt.state, tone: 'neutral', text: '正在刷新…'}
  if (receipt.state === 'completed') return {state: 'completed', tone: 'ok', text: '刷新完成'}
  if (receipt.state === 'failed') return {state: 'failed', tone: 'bad', text: receipt.message || REFRESH_FALLBACK_FAILED}
  if (receipt.state === 'cancelled') return {state: 'cancelled', tone: 'neutral', text: receipt.message || REFRESH_FALLBACK_CANCELLED}
  return null
}

/** Label for the existing fixed refresh/stop button; Stop always wins while the page is loading. */
export function refreshButtonLabel(raw: unknown, opts: {tab?: number; loading: boolean}): string {
  if (opts.loading) return '停止加载'
  const receipt = normalizeRefreshReceipt(raw, opts.tab)
  if (receipt.state === 'requested' || receipt.state === 'loading') return '正在刷新，请稍候'
  if (receipt.state === 'completed') return '刷新完成，点击再次刷新'
  if (receipt.state === 'failed') return '刷新失败，点击重试'
  if (receipt.state === 'cancelled') return '刷新已取消，点击重新刷新'
  return '刷新网页'
}