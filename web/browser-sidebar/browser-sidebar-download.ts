// Pure S5 download helpers. Mirrors the native URL/size/basename policy for immediate UI feedback
// only; the Rust endpoint remains the enforcement point and every string shown here is built from
// a safe basename, never from a URL, query, path or server-provided header text.
export type DownloadReceiptState = 'downloading' | 'ready' | 'saving' | 'saved' | 'failed' | 'cancelled'
export type DownloadReceipt = {id: number; fileName: string; state: DownloadReceiptState; bytes: number; message: string}
export type DownloadArm = {active: boolean; fileName: string; expiresInMs: number}
export type DownloadInfo = {arm: DownloadArm; receipts: DownloadReceipt[]; count: number; max: number}

export const DOWNLOAD_ARM_TTL_MS = 45000
export const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024
export const MAX_DOWNLOAD_RECEIPTS = 12
export const MAX_DOWNLOAD_URL_CHARS = 2048
export const IDLE_DOWNLOAD: DownloadInfo = {arm: {active: false, fileName: '', expiresInMs: 0}, receipts: [], count: 0, max: MAX_DOWNLOAD_RECEIPTS}

export const DOWNLOAD_URL_NO_ORIGIN = '当前标签页没有已加载的同源网页，无法允许下载。'
export const DOWNLOAD_URL_RULE = '仅允许当前网站同源、不含查询参数或锚点的 .txt / .csv / .json 地址。'
export const DOWNLOAD_URL_ORIGIN = '下载地址必须与当前标签页同源。'
export const DOWNLOAD_URL_NAME = '下载地址中的文件名不安全或不是 .txt / .csv / .json，已拒绝。'
export const DOWNLOAD_CLEAR_CONFIRM = '确定清除本次下载记录？取消将保持不变；只清除本次内存记录，不会删除已另存到磁盘的用户文件。'
export const DOWNLOAD_CLEAR_DONE = '已清除本次下载记录（不会删除已另存到磁盘的文件）。'
export const DOWNLOAD_CLEAR_EMPTY = '暂无本次下载记录。'
export const DOWNLOAD_RESET_CONFIRM = '确定重置本次私有浏览会话？将关闭所有已打开的标签页、释放本次临时浏览数据，并打开全新的空白标签页；不会影响系统浏览器数据或磁盘上的用户文件。'
export const DOWNLOAD_RESET_DONE = '已重置本次浏览会话，并打开新的空白标签页。'
export const DOWNLOAD_ARM_IDLE = '在当前标签页点击“载入并下载”后才会请求已允许的地址；过期、切换标签页、跳转其他页面或关闭时会自动撤销。'

const ALLOWED_EXTENSIONS = ['txt', 'csv', 'json'] as const
const UNSAFE_NAME = /[\u0000-\u001f\u007f<>:"/\\|?*]|\u200e|\u200f|[\u202a-\u202e]|[\u2066-\u2069]/
const RESERVED_DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i

function allowedExtension(ext: string): boolean {
  const lower = ext.toLowerCase()
  return (ALLOWED_EXTENSIONS as readonly string[]).includes(lower)
}

function reservedDevice(name: string): boolean {
  const trimmed = name.replace(/[ .]+$/g, '')
  const stem = (trimmed.split('.')[0] ?? trimmed).replace(/[ .]+$/g, '')
  return RESERVED_DEVICE.test(stem)
}

/** Mirrors `safe_download_basename`: safe inert-format basename or null. */
export function safeDownloadBasename(name: string): {fileName: string; ext: (typeof ALLOWED_EXTENSIONS)[number]} | null {
  if (!name || name.trim() !== name || name.startsWith('.') || /[ .]$/.test(name) || name.length > 200) return null
  if (UNSAFE_NAME.test(name) || name.includes('%')) return null
  if (reservedDevice(name)) return null
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return null
  const stem = name.slice(0, dot)
  const ext = name.slice(dot + 1).toLowerCase()
  if (!stem.replace(/[ .]+/g, '')) return null
  if (!allowedExtension(ext)) return null
  return {fileName: name, ext: ext as (typeof ALLOWED_EXTENSIONS)[number]}
}

/** Mirrors the native canonical URL rule for the download panel input; returns a Chinese error or null. */
export function downloadUrlError(raw: string, origin: string): string | null {
  if (!origin) return DOWNLOAD_URL_NO_ORIGIN
  if (!raw || raw.trim() !== raw || [...raw].length > MAX_DOWNLOAD_URL_CHARS || /[\u0000-\u001f\u007f\s\\?#@]/.test(raw)) return DOWNLOAD_URL_RULE
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return DOWNLOAD_URL_RULE
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return DOWNLOAD_URL_RULE
  if (parsed.search || parsed.hash || raw.includes('?') || raw.includes('#')) return DOWNLOAD_URL_RULE
  if (parsed.username || parsed.password) return DOWNLOAD_URL_RULE
  if (parsed.origin !== origin) return DOWNLOAD_URL_ORIGIN
  const afterScheme = raw.split('://')[1] ?? ''
  const slash = afterScheme.indexOf('/')
  const rawPath = slash < 0 ? '' : afterScheme.slice(slash)
  const lowerPath = rawPath.toLowerCase()
  if (!rawPath || rawPath.split('/').some(seg => seg === '.' || seg === '..') || lowerPath.includes('%2e') || lowerPath.includes('%2f') || lowerPath.includes('%5c')) return DOWNLOAD_URL_NAME
  const segment = parsed.pathname.split('/').pop() ?? ''
  if (!segment) return DOWNLOAD_URL_NAME
  let decoded: string
  try {
    decoded = decodeURIComponent(segment)
  } catch {
    return DOWNLOAD_URL_NAME
  }
  return safeDownloadBasename(decoded) ? null : DOWNLOAD_URL_NAME
}

export function formatBytes(bytes: number): string {
  const n = Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : 0
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(2)} MB`
}

export function downloadReceiptStateText(state: DownloadReceiptState): string {
  if (state === 'downloading') return '下载中'
  if (state === 'ready') return '已通过验证，可另存为'
  if (state === 'saving') return '正在另存为…'
  if (state === 'saved') return '已另存为'
  if (state === 'failed') return '失败'
  return '已取消'
}

export type DownloadTone = 'neutral' | 'ok' | 'bad'

export function downloadReceiptTone(state: DownloadReceiptState): DownloadTone {
  if (state === 'ready' || state === 'saved') return 'ok'
  if (state === 'failed') return 'bad'
  return 'neutral'
}

export type DownloadReceiptView = {id: number; fileName: string; state: DownloadReceiptState; stateText: string; bytesText: string; message: string; tone: DownloadTone; canSave: boolean}

/** Display-safe receipt row: unsafe or unexpected names fall back to a generic label. */
export function downloadReceiptView(receipt: DownloadReceipt | null | undefined): DownloadReceiptView | null {
  if (!receipt || !Number.isInteger(receipt.id) || receipt.id <= 0) return null
  const state = receipt.state
  if (!['downloading', 'ready', 'saving', 'saved', 'failed', 'cancelled'].includes(state)) return null
  const safe = safeDownloadBasename(typeof receipt.fileName === 'string' ? receipt.fileName : '')
  return {
    id: receipt.id,
    fileName: safe ? safe.fileName : '未命名下载',
    state,
    stateText: downloadReceiptStateText(state),
    bytesText: formatBytes(receipt.bytes),
    message: typeof receipt.message === 'string' ? sanitizeMessage(receipt.message) : '',
    tone: downloadReceiptTone(state),
    canSave: state === 'ready',
  }
}

function sanitizeMessage(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160)
}

export type DownloadBarView = {mode: 'none' | 'arm' | 'receipt'; tone: DownloadTone; text: string; fileName: string}
export type DownloadBarInput = {arm?: Partial<DownloadArm> | null; receipts?: DownloadReceipt[] | null} | null | undefined

/** Status strip content: armed ticket first, otherwise the newest receipt. Height never changes. */
export function downloadBarView(info: DownloadBarInput): DownloadBarView {
  const arm = info?.arm
  if (arm && arm.active === true) {
    const safe = safeDownloadBasename(typeof arm.fileName === 'string' ? arm.fileName : '')
    const name = safe ? safe.fileName : '未命名下载'
    const ms = Number.isFinite(arm.expiresInMs) ? Math.max(0, Math.min(DOWNLOAD_ARM_TTL_MS, Math.ceil(Number(arm.expiresInMs)))) : 0
    const seconds = Math.max(1, Math.ceil(ms / 1000))
    return {mode: 'arm', tone: 'neutral', fileName: name, text: `已允许下载 ${name}：请在 ${seconds} 秒内点击“载入并下载”，过期自动撤销。`}
  }
  const receipts = info && typeof info === 'object' && Array.isArray(info.receipts) ? info.receipts : []
  const latest = downloadReceiptView(receipts[0])
  if (!latest) return {mode: 'none', tone: 'neutral', fileName: '', text: ''}
  const detail = latest.message ? `：${latest.message}` : ''
  return {mode: 'receipt', tone: latest.tone, fileName: latest.fileName, text: `${latest.stateText} ${latest.fileName}（${latest.bytesText}）${detail}`}
}

export function downloadsMenuCount(info: DownloadBarInput): number {
  const record = (info && typeof info === 'object' ? info : null) as {count?: unknown; max?: unknown; receipts?: unknown} | null
  const rawCount = record && typeof record.count === 'number' && Number.isFinite(record.count) ? Math.floor(record.count) : Array.isArray(record?.receipts) ? record.receipts.length : 0
  const rawMax = record && typeof record.max === 'number' && Number.isFinite(record.max) && record.max > 0 ? Math.floor(record.max) : MAX_DOWNLOAD_RECEIPTS
  return Math.max(0, Math.min(rawMax, rawCount))
}