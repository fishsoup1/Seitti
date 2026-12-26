export const MAX_ICON_BYTES = 64 * 1024
export const MIN_ICON_DIMENSION = 8
export const MAX_ICON_DIMENSION = 256
export const SITE_IDENTITY_STORAGE_KEY = 'opensilk.taskCenter.siteIdentity.v1'

export const SITE_TYPES = ['未分类', '电商', '资讯', '公共信息', '文档', '图书', '图书馆', '社交', '论坛', '政务', '企业', '工具', '其他'] as const
export type SiteType = (typeof SITE_TYPES)[number]
export const DEFAULT_SITE_TYPE: SiteType = '未分类'

export type ValidatedIcon = {
  dataUrl: string
  bytes: number
  width: number
  height: number
}

export type SiteIdentityRecord = {
  type: SiteType
  icon: ValidatedIcon | null
}

export type SiteIdentityMap = Record<string, SiteIdentityRecord>

export const EMPTY_SITE_IDENTITY: SiteIdentityRecord = { type: DEFAULT_SITE_TYPE, icon: null }

type PngValidation =
  | { ok: true; width: number; height: number; bytes: number }
  | { ok: false; error: string }

type SelectedPngValidation =
  | { ok: true; icon: ValidatedIcon }
  | { ok: false; error: string }

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const
const PNG_DATA_PREFIX = 'data:image/png;base64,'
const MAX_STORED_IDENTITIES = 300
const MAX_IDENTITY_STORAGE_CHARS = MAX_STORED_IDENTITIES * (PNG_DATA_PREFIX.length + Math.ceil(MAX_ICON_BYTES / 3) * 4 + 512)
const MAX_PNG_CACHE_ENTRIES = 600
let pngValidationCache = new Map<string, ValidatedIcon | null>()
let storedMapCache: { raw: string; map: SiteIdentityMap } | null = null
const ALLOWED_CHUNKS = new Set([
  'IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'sBIT', 'bKGD', 'pHYs',
])
const DEPTHS_BY_COLOR: Record<number, readonly number[]> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0xffffffff
  for (let i = start; i < end; i += 1) {
    crc = (CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8)) >>> 0
  }
  return (crc ^ 0xffffffff) >>> 0
}

function chunkName(bytes: Uint8Array, offset: number): string | null {
  let name = ''
  for (let i = 0; i < 4; i += 1) {
    const code = bytes[offset + i]
    if (code === undefined) return null
    const letter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
    if (!letter) return null
    name += String.fromCharCode(code)
  }
  return name
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!)
  return btoa(binary)
}

function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export function validatePngBytes(input: ArrayBuffer | Uint8Array): PngValidation {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  if (bytes.length === 0) return { ok: false, error: '请选择 PNG 图标文件。' }
  if (bytes.length > MAX_ICON_BYTES) {
    return { ok: false, error: `PNG 图标不能超过 ${MAX_ICON_BYTES / 1024} KiB。` }
  }
  if (bytes.length < PNG_SIGNATURE.length || PNG_SIGNATURE.some((value, i) => bytes[i] !== value)) {
    return { ok: false, error: '仅支持本地 PNG 图标，已拒绝 SVG、脚本或其他格式。' }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 8
  let sawIHDR = false
  let sawPLTE = false
  let sawIDAT = false
  let sawNonEmptyIDAT = false
  let sawIEND = false
  let width = 0
  let height = 0
  let colorType = 0

  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) return { ok: false, error: 'PNG 文件不完整。' }
    const length = view.getUint32(offset, false)
    const typeStart = offset + 4
    const dataStart = offset + 8
    if (length > bytes.length - dataStart - 4) return { ok: false, error: 'PNG 文件不完整。' }
    const dataEnd = dataStart + length
    const type = chunkName(bytes, typeStart)
    if (!type || !ALLOWED_CHUNKS.has(type)) {
      return { ok: false, error: 'PNG 含不支持的数据块。' }
    }
    const storedCrc = view.getUint32(dataEnd, false)
    if (crc32(bytes, typeStart, dataEnd) !== storedCrc) {
      return { ok: false, error: 'PNG 校验失败，文件可能已损坏。' }
    }
    if (!sawIHDR) {
      if (type !== 'IHDR' || length !== 13) return { ok: false, error: 'PNG 文件头无效。' }
      width = view.getUint32(dataStart, false)
      height = view.getUint32(dataStart + 4, false)
      const bitDepth = bytes[dataStart + 8]
      colorType = bytes[dataStart + 9] ?? -1
      const compression = bytes[dataStart + 10]
      const filter = bytes[dataStart + 11]
      const interlace = bytes[dataStart + 12]
      if (width < MIN_ICON_DIMENSION || width > MAX_ICON_DIMENSION || height < MIN_ICON_DIMENSION || height > MAX_ICON_DIMENSION) {
        return { ok: false, error: `图标尺寸需在 ${MIN_ICON_DIMENSION}–${MAX_ICON_DIMENSION} px 之间。` }
      }
      const depths = DEPTHS_BY_COLOR[colorType]
      if (!depths || bitDepth === undefined || !depths.includes(bitDepth)) {
        return { ok: false, error: 'PNG 图像色彩格式无效。' }
      }
      if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
        return { ok: false, error: 'PNG 图像头无效。' }
      }
      sawIHDR = true
    } else if (type === 'IHDR') {
      return { ok: false, error: 'PNG 文件头重复。' }
    }
    if (type === 'PLTE') sawPLTE = true
    if (type === 'IDAT') {
      sawIDAT = true
      if (length > 0) sawNonEmptyIDAT = true
    }
    if (type === 'IEND') {
      if (length !== 0) return { ok: false, error: 'PNG 结束块无效。' }
      sawIEND = true
      offset = dataEnd + 4
      if (offset !== bytes.length) return { ok: false, error: 'PNG 图标包含尾随数据。' }
      break
    }
    offset = dataEnd + 4
  }

  if (!sawIHDR || !sawIDAT || !sawNonEmptyIDAT || !sawIEND) {
    return { ok: false, error: 'PNG 文件不完整。' }
  }
  if (colorType === 3 && !sawPLTE) return { ok: false, error: 'PNG 调色板缺失。' }
  return { ok: true, width, height, bytes: bytes.length }
}

function cachePngValidation(dataUrl: string, icon: ValidatedIcon | null): void {
  if (pngValidationCache.size >= MAX_PNG_CACHE_ENTRIES) {
    const oldest = pngValidationCache.keys().next().value
    if (oldest !== undefined) pngValidationCache.delete(oldest)
  }
  pngValidationCache.set(dataUrl, icon)
}

function cloneSiteIdentityMap(map: SiteIdentityMap): SiteIdentityMap {
  const out: SiteIdentityMap = {}
  for (const [key, record] of Object.entries(map)) {
    out[key] = { type: record.type, icon: record.icon ? { ...record.icon } : null }
  }
  return out
}

export function validateSelectedPng(input: ArrayBuffer | Uint8Array): SelectedPngValidation {
  const result = validatePngBytes(input)
  if (!result.ok) return result
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  const icon = {
    dataUrl: PNG_DATA_PREFIX + bytesToBase64(bytes),
    bytes: bytes.length,
    width: result.width,
    height: result.height,
  }
  cachePngValidation(icon.dataUrl, icon)
  return { ok: true, icon }
}

export function parseStoredPngDataUrl(value: unknown): ValidatedIcon | null {
  if (typeof value !== 'string' || !value.startsWith(PNG_DATA_PREFIX)) return null
  const encoded = value.slice(PNG_DATA_PREFIX.length)
  if (!encoded || encoded.length % 4 !== 0) return null
  if (encoded.length > Math.ceil(MAX_ICON_BYTES / 3) * 4) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null
  if (pngValidationCache.has(value)) return pngValidationCache.get(value) ?? null
  let bytes: Uint8Array
  try {
    bytes = base64ToBytes(encoded)
  } catch {
    return null
  }
  const result = validatePngBytes(bytes)
  if (!result.ok) {
    cachePngValidation(value, null)
    return null
  }
  if (bytesToBase64(bytes) !== encoded) {
    cachePngValidation(value, null)
    return null
  }
  const icon = { dataUrl: value, bytes: result.bytes, width: result.width, height: result.height }
  cachePngValidation(value, icon)
  return icon
}

export function coerceSiteType(value: unknown): SiteType {
  return typeof value === 'string' && (SITE_TYPES as readonly string[]).includes(value)
    ? value as SiteType
    : DEFAULT_SITE_TYPE
}

export function isSafeIdentityKey(key: string): boolean {
  return typeof key === 'string' && key.length > 0 && key.length <= 320 && /^(?:site|task):[^\s\x00-\x1f\x7f]+$/.test(key)
}

export function loadSiteIdentityMap(store?: Pick<Storage, 'getItem'> | null): SiteIdentityMap {
  const result: SiteIdentityMap = {}
  if (!store) return result
  let raw: string | null
  try {
    raw = store.getItem(SITE_IDENTITY_STORAGE_KEY)
  } catch {
    return result
  }
  if (!raw) return result
  if (raw.length > MAX_IDENTITY_STORAGE_CHARS) return result
  if (storedMapCache?.raw === raw) return cloneSiteIdentityMap(storedMapCache.map)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return result
  }
  if (!parsed || typeof parsed !== 'object' || (parsed as { version?: unknown }).version !== 1) return result
  const entries = (parsed as { entries?: unknown }).entries
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return result
  const keys = Object.keys(entries as Record<string, unknown>)
  if (keys.length > MAX_STORED_IDENTITIES) return result
  for (const key of keys) {
    const value = (entries as Record<string, unknown>)[key]
    if (!isSafeIdentityKey(key) || !value || typeof value !== 'object' || Array.isArray(value)) continue
    const record = value as Record<string, unknown>
    const type = coerceSiteType(record.type)
    const icon = parseStoredPngDataUrl(record.iconDataUrl)
    result[key] = { type, icon }
  }
  storedMapCache = { raw, map: result }
  return cloneSiteIdentityMap(result)
}

export function resolveSiteIdentity(map: SiteIdentityMap, key: string): SiteIdentityRecord {
  if (!isSafeIdentityKey(key) || !Object.prototype.hasOwnProperty.call(map, key)) return EMPTY_SITE_IDENTITY
  return map[key] ?? EMPTY_SITE_IDENTITY
}

export function writeSiteIdentity(
  store: Pick<Storage, 'getItem' | 'setItem'> | null | undefined,
  key: string,
  record: SiteIdentityRecord,
): SiteIdentityMap {
  if (!store) throw Error('本地存储不可用，未保存站点标识。')
  if (!isSafeIdentityKey(key)) throw Error('站点标识身份无效。')
  let icon: ValidatedIcon | null = null
  if (record.icon) {
    icon = parseStoredPngDataUrl(record.icon.dataUrl)
    if (!icon) throw Error('PNG 图标校验失败，未保存。')
  }
  const next = loadSiteIdentityMap(store)
  next[key] = { type: coerceSiteType(record.type), icon: icon ? { ...icon } : null }
  if (Object.keys(next).length > MAX_STORED_IDENTITIES) throw Error('本机保存的站点标识已达上限。')
  const entries = Object.fromEntries(Object.entries(next).map(([entryKey, entry]) => [
    entryKey,
    entry.icon ? { type: entry.type, iconDataUrl: entry.icon.dataUrl } : { type: entry.type },
  ]))
  const raw = JSON.stringify({ version: 1, entries })
  if (raw.length > MAX_IDENTITY_STORAGE_CHARS) throw Error('站点标识数据超过本地上限。')
  store.setItem(SITE_IDENTITY_STORAGE_KEY, raw)
  if (store.getItem(SITE_IDENTITY_STORAGE_KEY) !== raw) throw Error('站点标识未能写入本地存储。')
  storedMapCache = { raw, map: cloneSiteIdentityMap(next) }
  return cloneSiteIdentityMap(next)
}