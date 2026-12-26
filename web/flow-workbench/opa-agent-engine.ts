import { HARD_CONSTANTS } from './octopus-constants'
import { buildExtractRootXml, md5Hex, parseExtractXml } from './workflow-runtime-parity'

/* -------------------------------------------------------------------------- */
/* 1. OPA WebBridge Protocol Constants (10 Actions, 8 Statuses, 3 ErrorCodes) */
/* -------------------------------------------------------------------------- */

export const OPA_WEB_ACTIONS = {
  GET_CAPABILITIES: 'opa_agent_task.get_capabilities',
  GET_STATUSES: 'opa_agent_task.get_statuses',
  RUN: 'opa_agent_task.run',
  STOP: 'opa_agent_task.stop',
  VIEW_SESSION: 'opa_agent_task.view_session',
  GET_TASK_BINDING: 'opa_agent_task.get_task_binding',
  GET_SESSION_UI_COPY: 'opa_agentic.get_session_ui_copy',
  REVALIDATE_LIMIT: 'opa_limit.revalidate',
  RESPONSE: 'opa_agent_task.response',
  STATUS_CHANGED: 'opa_agent_task.status_changed',
} as const

export const OPA_TASK_STATUSES = [
  'idle',
  'waiting',
  'preparing',
  'collecting',
  'paused',
  'completed',
  'failed',
  'cancelled',
] as const
export type OpaTaskStatus = (typeof OPA_TASK_STATUSES)[number]

export const OPA_ERROR_CODES = ['INVALID_REQUEST', 'UNKNOWN_ACTION', 'RUNTIME_ERROR'] as const
export type OpaErrorCode = (typeof OPA_ERROR_CODES)[number]

export const OPA_INTERPRETER_STEPS = [
  'navigateTo',
  'goBack',
  'click',
  'inputText',
  'sendKeys',
  'hover',
  'scroll',
  'wait',
  'extract',
  'evaluate',
  'getDropdownOptions',
  'selectDropdown',
  'assign',
  'if',
  'loop',
  'break',
  'try',
  'retry',
  'log',
] as const
export type OpaStepType = (typeof OPA_INTERPRETER_STEPS)[number]

export type OpaStep =
  | { type: 'navigateTo'; url: string }
  | { type: 'goBack' }
  | { type: 'click'; xpath: string[]; listScoped?: boolean; newTab?: boolean }
  | { type: 'inputText'; xpath: string[]; value: string }
  | { type: 'sendKeys'; xpath: string[]; keys: string }
  | { type: 'hover'; xpath: string[] }
  | { type: 'scroll'; xpath?: string[]; behavior?: 'smooth' | 'auto' }
  | { type: 'wait'; waitType?: 'time' | 'xpath'; seconds?: number; xpath?: string[] }
  | {
      type: 'extract'
      key: string
      xpath: string[]
      attribute?: string
      valueType?: 'string' | 'number' | 'boolean'
      listScoped?: boolean
    }
  | { type: 'evaluate'; expression: string; assignTo?: string }
  | { type: 'getDropdownOptions'; xpath: string[]; assignTo?: string }
  | { type: 'selectDropdown'; xpath: string[]; value: string }
  | { type: 'assign'; key: string; value: unknown }
  | { type: 'if'; branches: Array<{ condition: string; steps: OpaStep[] }>; else?: OpaStep[] }
  | {
      type: 'loop'
      mode: 'items' | 'dataset' | 'count'
      itemsExpr?: string
      datasetName?: string
      xpath?: string[]
      maxIterations?: number
      maxRecords?: number
      scrollToRevealMore?: boolean
      steps: OpaStep[]
    }
  | { type: 'break' }
  | { type: 'try'; steps: OpaStep[]; catch?: OpaStep[] }
  | { type: 'retry'; maxAttempts: number; steps: OpaStep[] }
  | { type: 'log'; message: string }

/* -------------------------------------------------------------------------- */
/* 2. Safe JEXL-Compatible Expression Evaluator (Zero eval/new Function)      */
/* -------------------------------------------------------------------------- */

const RESERVED_VARS = new Set(['totalSteps', 'currentStep', 'flowName', '__proto__', 'constructor', 'prototype'])

function resolveIdent(expr: string, vars: Record<string, unknown>): unknown {
  const trimmed = expr.trim()
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (trimmed === 'null') return null
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed)
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1)
  }
  const parts = trimmed.split('.')
  let cur: unknown = vars
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object') return undefined
    if (p === '__proto__' || p === 'constructor' || p === 'prototype') return undefined
    cur = (cur as Record<string, unknown>)[p]
  }
  return cur
}

export function evalOpaExpression(expr: string, vars: Record<string, unknown>): unknown {
  const trimmed = expr.trim()
  if (!trimmed) return ''
  // Logical OR
  if (trimmed.includes('||')) {
    return trimmed.split('||').some(part => Boolean(evalOpaExpression(part, vars)))
  }
  // Logical AND
  if (trimmed.includes('&&')) {
    return trimmed.split('&&').every(part => Boolean(evalOpaExpression(part, vars)))
  }
  // Unary NOT
  if (trimmed.startsWith('!') && !trimmed.startsWith('!=')) {
    return !Boolean(evalOpaExpression(trimmed.slice(1), vars))
  }
  // Comparisons
  const cmpMatch = trimmed.match(/^(.+?)\s*(===|!==|==|!=|>=|<=|>|<)\s*(.+)$/)
  if (cmpMatch) {
    const l = evalOpaExpression(cmpMatch[1]!, vars)
    const r = evalOpaExpression(cmpMatch[3]!, vars)
    switch (cmpMatch[2]) {
      case '===':
        return l === r
      case '!==':
        return l !== r
      case '==':
        return l == r
      case '!=':
        return l != r
      case '>=':
        return Number(l) >= Number(r)
      case '<=':
        return Number(l) <= Number(r)
      case '>':
        return Number(l) > Number(r)
      case '<':
        return Number(l) < Number(r)
    }
  }
  // Binary + / -
  const addMatch = trimmed.match(/^(.+?)\s*([+-])\s*([^+-]+)$/)
  if (addMatch && !trimmed.startsWith('"') && !trimmed.startsWith("'")) {
    const l = evalOpaExpression(addMatch[1]!, vars)
    const r = evalOpaExpression(addMatch[3]!, vars)
    if (addMatch[2] === '+') {
      return typeof l === 'number' && typeof r === 'number' ? l + r : `${String(l ?? '')}${String(r ?? '')}`
    }
    return Number(l) - Number(r)
  }
  return resolveIdent(trimmed, vars)
}

export function interpolateOpaTemplate(template: string, vars: Record<string, unknown>): unknown {
  const exact = template.match(/^\$\{([^}]+)\}$/)
  if (exact) return evalOpaExpression(exact[1]!, vars)
  return template.replace(/\$\{([^}]+)\}/g, (_, inner: string) => String(evalOpaExpression(inner, vars) ?? ''))
}

/* -------------------------------------------------------------------------- */
/* 3. Pure-TS Standard PKZIP Archive Builder (`test.xml` inside ZIP -> Base64)*/
/* -------------------------------------------------------------------------- */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function uint8ToBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!)
  return btoa(bin)
}

async function deflateRawBytes(raw: Uint8Array): Promise<{ data: Uint8Array; method: number }> {
  if (typeof CompressionStream !== 'undefined') {
    try {
      const cs = new CompressionStream('deflate-raw')
      const writer = cs.writable.getWriter()
      await writer.write(new Uint8Array(raw))
      await writer.close()
      const reader = cs.readable.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        chunks.push(value)
        total += value.length
      }
      const out = new Uint8Array(total)
      let off = 0
      for (const ch of chunks) {
        out.set(ch, off)
        off += ch.length
      }
      return { data: out, method: 8 } // DEFLATE
    } catch {
      // fall through to STORE
    }
  }
  return { data: raw, method: 0 } // STORE fallback
}

export async function buildSingleFileZipBase64(innerFileName: string, contentUtf8: string): Promise<string> {
  const nameBytes = new TextEncoder().encode(innerFileName)
  const rawBytes = new TextEncoder().encode(contentUtf8)
  const checksum = crc32(rawBytes)
  const { data: compBytes, method } = await deflateRawBytes(rawBytes)

  const localLen = 30 + nameBytes.length + compBytes.length
  const centralLen = 46 + nameBytes.length
  const eocdLen = 22
  const zip = new Uint8Array(localLen + centralLen + eocdLen)
  const v = new DataView(zip.buffer)

  // Local file header
  v.setUint32(0, 0x04034b50, true)
  v.setUint16(4, 20, true)
  v.setUint16(6, 0x0800, true) // UTF-8
  v.setUint16(8, method, true)
  v.setUint16(10, 0, true)
  v.setUint16(12, 0, true)
  v.setUint32(14, checksum, true)
  v.setUint32(18, compBytes.length, true)
  v.setUint32(22, rawBytes.length, true)
  v.setUint16(26, nameBytes.length, true)
  v.setUint16(28, 0, true)
  zip.set(nameBytes, 30)
  zip.set(compBytes, 30 + nameBytes.length)

  // Central directory header
  const cdOff = localLen
  v.setUint32(cdOff, 0x02014b50, true)
  v.setUint16(cdOff + 4, 20, true)
  v.setUint16(cdOff + 6, 20, true)
  v.setUint16(cdOff + 8, 0x0800, true)
  v.setUint16(cdOff + 10, method, true)
  v.setUint16(cdOff + 12, 0, true)
  v.setUint16(cdOff + 14, 0, true)
  v.setUint32(cdOff + 16, checksum, true)
  v.setUint32(cdOff + 20, compBytes.length, true)
  v.setUint32(cdOff + 24, rawBytes.length, true)
  v.setUint16(cdOff + 28, nameBytes.length, true)
  v.setUint16(cdOff + 30, 0, true)
  v.setUint16(cdOff + 32, 0, true)
  v.setUint16(cdOff + 34, 0, true)
  v.setUint16(cdOff + 36, 0, true)
  v.setUint32(cdOff + 38, 0, true)
  v.setUint32(cdOff + 42, 0, true)
  zip.set(nameBytes, cdOff + 46)

  // End of central directory
  const eocdOff = cdOff + centralLen
  v.setUint32(eocdOff, 0x06054b50, true)
  v.setUint16(eocdOff + 4, 0, true)
  v.setUint16(eocdOff + 6, 0, true)
  v.setUint16(eocdOff + 8, 1, true)
  v.setUint16(eocdOff + 10, 1, true)
  v.setUint32(eocdOff + 12, centralLen, true)
  v.setUint32(eocdOff + 16, cdOff, true)
  v.setUint16(eocdOff + 20, 0, true)

  return uint8ToBase64(zip)
}

export type EncodedOpaTaskFile = {
  fileId: string
  uniqueCode: string
  normalizedXml: string
  zipBase64: string
}

/**
 * Clean-room parity for OPA task-file-codec.js:
 * Strips #, $id, $isSaved, _* metadata -> builds normalized <Root> XML -> MD5 -> PKZIP(`test.xml`) base64.
 */
export async function encodeOpaRowToTaskFile(row: Record<string, unknown>): Promise<EncodedOpaTaskFile> {
  const entries: Array<{ name: string; value: string; isAppend?: boolean }> = []
  for (const [k, rawVal] of Object.entries(row)) {
    if (k === '#' || k === '$id' || k === '$isSaved' || k.startsWith('_')) continue
    const val =
      rawVal == null ? '' : typeof rawVal === 'object' ? JSON.stringify(rawVal) : String(rawVal)
    entries.push({ name: k, value: val })
  }
  const rawXml = buildExtractRootXml(entries)
  const parsed = parseExtractXml(rawXml)
  const normEntries = Object.entries(parsed.data).map(([name, d]) => ({
    name,
    value: d.value,
    isAppend: d.isAppend,
  }))
  const normalizedXml = buildExtractRootXml(normEntries)
  const fileId = md5Hex(normalizedXml)
  const zipBase64 = await buildSingleFileZipBase64(HARD_CONSTANTS.OPA.ZIP_INNER_FILE, normalizedXml)
  return { fileId, uniqueCode: fileId, normalizedXml, zipBase64 }
}

/* -------------------------------------------------------------------------- */
/* 4. OPA 19-Step Local Rule Interpreter (DOM/JSDOM + WebView2 compatible)    */
/* -------------------------------------------------------------------------- */

class BreakSignal extends Error {
  constructor() {
    super('OPA_BREAK')
  }
}

export type OpaExecutionResult = {
  status: OpaTaskStatus
  errorCode?: string
  datasets: Record<string, Array<Record<string, unknown>>>
  logs: string[]
  variables: Record<string, unknown>
}

function queryXPathElements(doc: Document, contextNode: Node, xpath: string): Element[] {
  const out: Element[] = []
  try {
    const snap = doc.evaluate(xpath, contextNode, null, 7, null)
    for (let i = 0; i < snap.snapshotLength; i++) {
      const n = snap.snapshotItem(i)
      if (n && n.nodeType === 1) out.push(n as Element)
    }
  } catch {
    try {
      const root = contextNode.nodeType === 1 ? (contextNode as Element) : doc
      for (const el of Array.from(root.querySelectorAll(xpath))) out.push(el)
    } catch {
      // invalid selector
    }
  }
  return out
}

export async function runOpaRuleOnHtml(
  html: string,
  baseUrl: string,
  steps: readonly OpaStep[],
  opts: { quotaRemaining?: number; continueOnError?: boolean } = {}
): Promise<OpaExecutionResult> {
  const quotaRemaining = opts.quotaRemaining ?? Infinity
  if (quotaRemaining <= 0) {
    return {
      status: 'failed',
      errorCode: 'TRIAL_QUOTA_EXCEEDED',
      datasets: {},
      logs: ['[QuotaGuard] 额度已用尽（TRIAL_QUOTA_EXCEEDED），已阻止启动本地采集'],
      variables: {},
    }
  }

  const doc = new DOMParser().parseFromString(html, 'text/html')
  const datasets: Record<string, Array<Record<string, unknown>>> = {}
  const datasetHashes = new Map<string, Set<string>>()
  const logs: string[] = []
  const vars: Record<string, unknown> = {
    totalSteps: steps.length,
    currentStep: 0,
    flowName: 'flow_execution',
    currentUrl: baseUrl,
  }
  const collectedElements = new WeakSet<Element>()

  let activeDataset: string | null = null
  let activeRecord: Record<string, unknown> | null = null
  let activeScopeEl: Element | null = null

  const convertVal = (raw: string, valueType?: 'string' | 'number' | 'boolean'): unknown => {
    if (valueType === 'number') {
      const n = Number.parseFloat(raw.replace(/[^0-9.\-]/g, ''))
      return Number.isFinite(n) ? n : 0
    }
    if (valueType === 'boolean') return raw.trim().toLowerCase() === 'true'
    return raw.replace(/\s+/g, ' ').trim()
  }

  const execList = async (list: readonly OpaStep[]): Promise<void> => {
    for (let idx = 0; idx < list.length; idx++) {
      const step = list[idx]!
      vars.currentStep = idx + 1
      try {
        switch (step.type) {
          case 'navigateTo': {
            vars.currentUrl = String(interpolateOpaTemplate(step.url, vars))
            logs.push(`[Flow Log] navigateTo ${String(vars.currentUrl)}`)
            break
          }
          case 'goBack': {
            logs.push('[Flow Log] goBack')
            break
          }
          case 'click': {
            const scope: Node = step.listScoped && activeScopeEl ? activeScopeEl : doc
            for (const xp of step.xpath) {
              const hit = queryXPathElements(doc, scope, xp)[0]
              if (hit) {
                ;(hit as HTMLElement).click?.()
                break
              }
            }
            break
          }
          case 'inputText': {
            const val = String(interpolateOpaTemplate(step.value, vars))
            for (const xp of step.xpath) {
              const hit = queryXPathElements(doc, doc, xp)[0] as HTMLInputElement | undefined
              if (hit) {
                hit.value = val
                break
              }
            }
            break
          }
          case 'sendKeys': {
            logs.push(`[Flow Log] sendKeys ${step.keys}`)
            break
          }
          case 'hover':
          case 'scroll':
          case 'wait': {
            logs.push(`[Flow Log] ${step.type}`)
            break
          }
          case 'getDropdownOptions': {
            const hit = step.xpath.flatMap(xp => queryXPathElements(doc, doc, xp))[0] as
              | HTMLSelectElement
              | undefined
            const optsList = hit ? Array.from(hit.options || []).map(o => o.value) : []
            if (step.assignTo && !RESERVED_VARS.has(step.assignTo)) vars[step.assignTo] = optsList
            break
          }
          case 'selectDropdown': {
            const val = String(interpolateOpaTemplate(step.value, vars))
            const hit = step.xpath.flatMap(xp => queryXPathElements(doc, doc, xp))[0] as
              | HTMLSelectElement
              | undefined
            if (hit) hit.value = val
            break
          }
          case 'evaluate': {
            const val = evalOpaExpression(step.expression, vars)
            if (step.assignTo && !RESERVED_VARS.has(step.assignTo)) vars[step.assignTo] = val
            break
          }
          case 'assign': {
            if (RESERVED_VARS.has(step.key)) {
              throw new Error(`禁止覆盖保留变量：${step.key}`)
            }
            vars[step.key] =
              typeof step.value === 'string' ? interpolateOpaTemplate(step.value, vars) : step.value
            break
          }
          case 'log': {
            logs.push(`[Flow Log] ${String(interpolateOpaTemplate(step.message, vars))}`)
            break
          }
          case 'break': {
            throw new BreakSignal()
          }
          case 'if': {
            let matched = false
            for (const br of step.branches) {
              if (Boolean(evalOpaExpression(br.condition, vars))) {
                matched = true
                await execList(br.steps)
                break
              }
            }
            if (!matched && step.else) await execList(step.else)
            break
          }
          case 'try': {
            try {
              await execList(step.steps)
            } catch (err) {
              if (err instanceof BreakSignal) throw err
              if (step.catch) await execList(step.catch)
            }
            break
          }
          case 'retry': {
            let attempt = 0
            let lastErr: unknown
            while (attempt < Math.max(1, step.maxAttempts)) {
              attempt++
              try {
                await execList(step.steps)
                lastErr = undefined
                break
              } catch (err) {
                if (err instanceof BreakSignal) throw err
                lastErr = err
              }
            }
            if (lastErr) throw lastErr
            break
          }
          case 'extract': {
            if (!activeDataset || !activeRecord) {
              throw new Error('extract 步骤必须在带 dataset 的 loop 内执行')
            }
            const scope: Node = step.listScoped !== false && activeScopeEl ? activeScopeEl : doc
            let extracted = ''
            for (const xp of step.xpath) {
              const hit = queryXPathElements(doc, scope, xp)[0]
              if (!hit) continue
              if (step.attribute === 'href' || step.attribute === 'src') {
                const rawAttr = hit.getAttribute(step.attribute) || ''
                try {
                  extracted = rawAttr ? new URL(rawAttr, baseUrl).href : ''
                } catch {
                  extracted = rawAttr
                }
              } else if (step.attribute) {
                extracted = hit.getAttribute(step.attribute) || ''
              } else {
                extracted = (hit.textContent || '').replace(/\s+/g, ' ').trim()
              }
              if (extracted !== '') break
            }
            activeRecord[step.key] = convertVal(extracted, step.valueType)
            break
          }
          case 'loop': {
            if (step.mode === 'dataset') {
              const dsName = step.datasetName || 'default'
              const rows = datasets[dsName] ?? []
              datasets[dsName] = rows
              const hashSet = datasetHashes.get(dsName) ?? new Set<string>()
              datasetHashes.set(dsName, hashSet)

              const elements = (step.xpath ?? []).flatMap(xp => queryXPathElements(doc, doc, xp))
              const maxRec = Math.min(step.maxRecords ?? Infinity, step.maxIterations ?? Infinity, quotaRemaining)
              const prevDs = activeDataset
              const prevRec = activeRecord
              const prevScope = activeScopeEl

              for (const el of elements) {
                if (rows.length >= maxRec) break
                if (collectedElements.has(el)) continue
                collectedElements.add(el)
                el.setAttribute(HARD_CONSTANTS.OPA.COLLECTED_MARKER_KEY, '1')

                const rec: Record<string, unknown> = {}
                activeDataset = dsName
                activeRecord = rec
                activeScopeEl = el
                try {
                  await execList(step.steps)
                } catch (err) {
                  if (err instanceof BreakSignal) break
                  throw err
                }
                const cleanRec: Record<string, unknown> = {}
                for (const [k, v] of Object.entries(rec)) {
                  if (!k.startsWith('_') && k !== '$id' && k !== '$isSaved') cleanRec[k] = v
                }
                const h = md5Hex(JSON.stringify(cleanRec))
                if (!hashSet.has(h) && Object.keys(cleanRec).length > 0) {
                  hashSet.add(h)
                  rows.push(cleanRec)
                }
              }

              activeDataset = prevDs
              activeRecord = prevRec
              activeScopeEl = prevScope
            } else if (step.mode === 'items') {
              const val = step.itemsExpr ? evalOpaExpression(step.itemsExpr, vars) : []
              const items = Array.isArray(val) ? val : []
              const limit = Math.min(items.length, step.maxIterations ?? items.length)
              for (let i = 0; i < limit; i++) {
                vars.item = items[i]
                vars.index = i
                try {
                  await execList(step.steps)
                } catch (err) {
                  if (err instanceof BreakSignal) break
                  throw err
                }
              }
            } else {
              const limit = Math.min(100, step.maxIterations ?? 1)
              for (let i = 0; i < limit; i++) {
                vars.index = i
                try {
                  await execList(step.steps)
                } catch (err) {
                  if (err instanceof BreakSignal) break
                  throw err
                }
              }
            }
            break
          }
        }
      } catch (err) {
        if (err instanceof BreakSignal) throw err
        if (opts.continueOnError) {
          logs.push(`[Flow Error] step ${step.type}: ${err instanceof Error ? err.message : String(err)}`)
        } else {
          throw err
        }
      }
    }
  }

  try {
    await execList(steps)
    return { status: 'completed', datasets, logs, variables: vars }
  } catch (err) {
    return {
      status: 'failed',
      errorCode: err instanceof Error ? err.message : String(err),
      datasets,
      logs,
      variables: vars,
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 5. OPA Chunking (<=100 rows) + Concurrency-6 Uploader + WebBridge Protocol */
/* -------------------------------------------------------------------------- */

export type OpaResultChunk = {
  batchId: string
  sessionId: string
  turnId: string
  chunkIndex: number
  totalChunks: number
  totalRows: number
  rows: EncodedOpaTaskFile[]
  startedAt: string
  finishedAt: string
  endStatus: 'finished' | 'stopped'
}

export async function buildOpaUploadChunks(params: {
  batchId: string
  sessionId: string
  turnId: string
  rows: readonly Record<string, unknown>[]
  startedAt: string
  finishedAt: string
  endStatus: 'finished' | 'stopped'
}): Promise<OpaResultChunk[]> {
  const encoded = await Promise.all(params.rows.map(r => encodeOpaRowToTaskFile(r)))
  const chunkSize = HARD_CONSTANTS.OPA.CHUNK_MAX_ROWS
  if (encoded.length === 0) {
    return [
      {
        batchId: params.batchId,
        sessionId: params.sessionId,
        turnId: params.turnId,
        chunkIndex: 0,
        totalChunks: 1,
        totalRows: 0,
        rows: [],
        startedAt: params.startedAt,
        finishedAt: params.finishedAt,
        endStatus: params.endStatus,
      },
    ]
  }
  const totalChunks = Math.ceil(encoded.length / chunkSize)
  const chunks: OpaResultChunk[] = []
  for (let i = 0; i < totalChunks; i++) {
    chunks.push({
      batchId: params.batchId,
      sessionId: params.sessionId,
      turnId: params.turnId,
      chunkIndex: i,
      totalChunks,
      totalRows: encoded.length,
      rows: encoded.slice(i * chunkSize, (i + 1) * chunkSize),
      startedAt: params.startedAt,
      finishedAt: params.finishedAt,
      endStatus: params.endStatus,
    })
  }
  return chunks
}

export class OpaWebBridgeLocal {
  private bindings = new Map<string, string>()
  private statuses = new Map<
    string,
    {
      taskId: string
      batchId: string
      lotNo: string
      status: OpaTaskStatus
      deliveryPending: boolean
      liveDataCount: number
      updatedAt: string
    }
  >()
  private creditAvailable = true

  setCreditAvailable(val: boolean): void {
    this.creditAvailable = val
  }

  handleAction(action: string, payload: Record<string, unknown> = {}): Record<string, unknown> {
    switch (action) {
      case OPA_WEB_ACTIONS.GET_CAPABILITIES:
        return {
          ok: true,
          protocolVersion: 1,
          agentTask: { statusSnapshot: true, runRule: true, stop: true },
          session: { viewerRestore: true, uiCopy: true },
        }
      case OPA_WEB_ACTIONS.GET_STATUSES: {
        const taskIds = Array.isArray(payload.taskIds) ? payload.taskIds.map(String) : []
        if (taskIds.length === 0 || taskIds.length > 200) {
          return { ok: false, code: 'INVALID_REQUEST', message: 'taskIds 长度必须为 1–200' }
        }
        return {
          ok: true,
          statuses: taskIds.map(
            id =>
              this.statuses.get(id) ?? {
                taskId: id,
                batchId: '',
                lotNo: '',
                status: 'idle' as OpaTaskStatus,
                deliveryPending: false,
                liveDataCount: 0,
                updatedAt: new Date().toISOString(),
              }
          ),
        }
      }
      case OPA_WEB_ACTIONS.RUN: {
        const taskId = String(payload.taskId ?? '').trim()
        if (!taskId) return { ok: false, code: 'INVALID_REQUEST', message: '缺少 taskId' }
        if (!this.creditAvailable) {
          return { ok: false, code: 'RUNTIME_ERROR', errorCode: 'TRIAL_QUOTA_EXCEEDED', message: '额度已耗尽' }
        }
        const snap = {
          taskId,
          batchId: `batch_${Date.now()}`,
          lotNo: `LOT-${Date.now()}`,
          status: 'collecting' as OpaTaskStatus,
          deliveryPending: true,
          liveDataCount: 0,
          updatedAt: new Date().toISOString(),
        }
        this.statuses.set(taskId, snap)
        return { ok: true, snapshot: snap }
      }
      case OPA_WEB_ACTIONS.STOP: {
        const taskId = String(payload.taskId ?? '').trim()
        const cur = this.statuses.get(taskId)
        if (cur) {
          cur.status = 'cancelled'
          cur.updatedAt = new Date().toISOString()
        }
        return { ok: true, taskId, status: 'cancelled' }
      }
      case OPA_WEB_ACTIONS.VIEW_SESSION: {
        const taskId = String(payload.taskId ?? '').trim()
        const sessionId = String(payload.sessionId ?? '').trim()
        if (!taskId || !sessionId) return { ok: false, code: 'INVALID_REQUEST', message: '缺少 taskId 或 sessionId' }
        this.bindings.set(sessionId, taskId)
        return { ok: true, sessionId, taskId }
      }
      case OPA_WEB_ACTIONS.GET_TASK_BINDING: {
        const sessionId = String(payload.sessionId ?? '').trim()
        return { ok: true, taskId: this.bindings.get(sessionId) ?? null }
      }
      case OPA_WEB_ACTIONS.GET_SESSION_UI_COPY:
        return {
          ok: true,
          schemaVersion: 1,
          locale: 'zh-CN',
          composer: { startCollection: '开始采集', completeExploration: '完成探索并保存规则' },
        }
      case OPA_WEB_ACTIONS.REVALIDATE_LIMIT: {
        if (!payload.sessionId && !payload.kind) {
          return { ok: false, code: 'INVALID_REQUEST', message: 'sessionId 与 kind 至少提供一个' }
        }
        return { ok: true, creditAvailable: this.creditAvailable, canStart: this.creditAvailable }
      }
      default:
        return { ok: false, code: 'UNKNOWN_ACTION', message: `不支持的 OPA WebBridge 动作：${action}` }
    }
  }
}
