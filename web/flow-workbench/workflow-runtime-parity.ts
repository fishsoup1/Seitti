import type { ActionNode, WorkflowDocV2 } from './dsl'
import {
  DateTimeType,
  DownloadRenameType,
  DownloadRepeatPolicy,
  DownloadUrlSplitType,
  ExtractTriggerStatus,
  HARD_CONSTANTS,
  OperatingSymbol,
} from './octopus-constants'
import type {
  DateTimeTypeValue,
  DownloadErrorType,
  DownloadRenameTypeValue,
  DownloadRepeatPolicyValue,
  DownloadUrlSplitTypeValue,
  ExtractTriggerStatusValue,
  OperatingSymbolValue,
} from './octopus-constants'

/* -------------------------------------------------------------------------- */
/* 1. Pure-TS RFC 1321 MD5 (zero Node crypto dependency, works in WebView2)   */
/* -------------------------------------------------------------------------- */
const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
]
const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0)

export function md5Hex(input: string): string {
  const bytes = new TextEncoder().encode(input)
  const bitLen = bytes.length * 8
  const padLen = ((56 - ((bytes.length + 1) % 64)) + 64) % 64
  const buf = new Uint8Array(bytes.length + 1 + padLen + 8)
  buf.set(bytes)
  buf[bytes.length] = 0x80
  const view = new DataView(buf.buffer)
  view.setUint32(buf.length - 8, bitLen >>> 0, true)
  view.setUint32(buf.length - 4, Math.floor(bitLen / 0x100000000) >>> 0, true)

  let a0 = 0x67452301
  let b0 = 0xefcdab89
  let c0 = 0x98badcfe
  let d0 = 0x10325476

  for (let off = 0; off < buf.length; off += 64) {
    const M = new Uint32Array(16)
    for (let j = 0; j < 16; j++) M[j] = view.getUint32(off + j * 4, true)
    let A = a0
    let B = b0
    let C = c0
    let D = d0
    for (let i = 0; i < 64; i++) {
      let F: number
      let g: number
      if (i < 16) {
        F = (B & C) | (~B & D)
        g = i
      } else if (i < 32) {
        F = (D & B) | (~D & C)
        g = (5 * i + 1) % 16
      } else if (i < 48) {
        F = B ^ C ^ D
        g = (3 * i + 5) % 16
      } else {
        F = C ^ (B | ~D)
        g = (7 * i) % 16
      }
      const tmp = D
      D = C
      C = B
      const sum = (A + F + MD5_K[i]! + M[g]!) >>> 0
      const rot = ((sum << MD5_S[i]!) | (sum >>> (32 - MD5_S[i]!))) >>> 0
      B = (B + rot) >>> 0
      A = tmp
    }
    a0 = (a0 + A) >>> 0
    b0 = (b0 + B) >>> 0
    c0 = (c0 + C) >>> 0
    d0 = (d0 + D) >>> 0
  }

  const out = new Uint8Array(16)
  const outView = new DataView(out.buffer)
  outView.setUint32(0, a0, true)
  outView.setUint32(4, b0, true)
  outView.setUint32(8, c0, true)
  outView.setUint32(12, d0, true)
  return Array.from(out, b => b.toString(16).padStart(2, '0')).join('')
}

/* -------------------------------------------------------------------------- */
/* 2. XML Escape, Illegal Control Strip, <Root> Builder & parseExtractXml     */
/* -------------------------------------------------------------------------- */
function escapeXml(s: string): string {
  return s
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function unescapeXml(s: string): string {
  return s
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&')
}

export function sanitizeXmlFieldTag(rawName: string): { tag: string; needsRealName: boolean } {
  const cleaned = rawName.replace(/[^A-Za-z0-9_\-\u4e00-\u9fa5]/g, '_').replace(/^[^A-Za-z_\u4e00-\u9fa5]+/, '')
  const tag = cleaned || 'Field'
  return { tag, needsRealName: tag !== rawName }
}

export type ExtractXmlFieldEntry = {
  name: string
  value: string
  isAppend?: boolean
}

export function buildExtractRootXml(entries: readonly ExtractXmlFieldEntry[]): string {
  const usedLower = new Map<string, number>()
  const parts: string[] = ['<Root>']
  for (const entry of entries) {
    if (entry.name === '#' || entry.name === '$id' || entry.name === '$isSaved') continue
    const { tag: baseTag, needsRealName } = sanitizeXmlFieldTag(entry.name)
    const lower = baseTag.toLowerCase()
    const seen = usedLower.get(lower) ?? 0
    usedLower.set(lower, seen + 1)
    const finalTag = seen === 0 ? baseTag : `${baseTag}_${seen + 1}`
    const attrs: string[] = []
    if (entry.isAppend) attrs.push('IsAppend="true"')
    if (needsRealName || seen > 0) attrs.push(`realName="${escapeXml(entry.name)}"`)
    const attrStr = attrs.length ? ' ' + attrs.join(' ') : ''
    parts.push(`<${finalTag}${attrStr}>${escapeXml(entry.value ?? '')}</${finalTag}>`)
  }
  parts.push('</Root>')
  return parts.join('')
}

export type ParsedExtractXml = {
  data: Record<string, { value: string; isAppend: boolean }>
  isAppend: boolean
}

/**
 * Clean-room parity for browser-runtime parseExtractXml.js:
 * Reads realName || localName, honors IsAppend="true" by joining duplicate tags with \r\n.
 */
export function parseExtractXml(xml: string): ParsedExtractXml {
  const data: Record<string, { value: string; isAppend: boolean }> = {}
  let anyAppend = false
  const inner = xml.replace(/^[\s\S]*?<Root\b[^>]*>/i, '').replace(/<\/Root>[\s\S]*$/i, '')
  const tagRe = /<([^\s/>]+)([^>]*)>([\s\S]*?)<\/\1>/g
  let m: RegExpExecArray | null
  while ((m = tagRe.exec(inner)) !== null) {
    const localName = m[1]!
    const attrText = m[2] ?? ''
    const rawVal = unescapeXml(m[3] ?? '')
    const realNameMatch = attrText.match(/\brealName="([^"]*)"/)
    const key = realNameMatch ? unescapeXml(realNameMatch[1]!) : localName
    const isAppend = /\bIsAppend="true"/i.test(attrText)
    if (isAppend) anyAppend = true
    const existing = data[key]
    if (existing && isAppend) {
      existing.value = `${existing.value}\r\n${rawVal}`
      existing.isAppend = true
    } else {
      data[key] = { value: rawVal, isAppend }
    }
  }
  return { data, isAppend: anyAppend }
}

/* -------------------------------------------------------------------------- */
/* 3. Task XOML -> BPMN 2.0 Translation (workflow-core/src/translator parity) */
/* -------------------------------------------------------------------------- */
const NODE_TO_XOML_TAG: Record<ActionNode['type'], string> = {
  navigate: 'ns0:NavigateAction',
  loop: 'ns0:LoopAction',
  extract_data: 'ns0:ExtractDataAction',
  click: 'ns0:ClickAction',
  enter_text: 'ns0:EnterTextAction',
  mouse_over: 'ns0:MouseOverAction',
  switch_combo: 'ns0:SwitchCombo2Action',
  condition: 'ns0:ConditionAction',
  back_page: 'ns0:BackPreWebPageAction',
  break_loop: 'ns0:BreakActivity',
  complete: 'ns0:CompleteWF',
  manual_pause: 'ns0:EnterCapachaAction',
  dismiss_overlay: 'ns0:ClickAction',
  network_tap: 'ns0:EmptyAction',
  extract_api_tap: 'ns0:ExtractDataAction',
}

export function translateDocToXomlAndBpmn(doc: WorkflowDocV2): {
  xoml: string
  bpmn: string
  actionTags: string[]
} {
  const actionTags: string[] = ['ns0:RootAction']

  const emitXoml = (node: ActionNode): string => {
    const tag = NODE_TO_XOML_TAG[node.type] ?? 'ns0:EmptyAction'
    actionTags.push(tag)
    if (node.type === 'navigate') {
      const inner = node.children.map(emitXoml).join('')
      return `<${tag} Id="${escapeXml(node.id)}" Name="${escapeXml(node.name)}" Url="${escapeXml(node.url)}">${inner}</${tag}>`
    }
    if (node.type === 'loop') {
      const loopTypeXml = node.loopType === 'VariableItemList' ? 'VarilableItemList' : node.loopType
      const inner = node.children.map(emitXoml).join('')
      return `<${tag} Id="${escapeXml(node.id)}" Name="${escapeXml(node.name)}" LoopType="${loopTypeXml}">${inner}</${tag}>`
    }
    if (node.type === 'extract_data') {
      const fieldsXml = node.fields
        .map(
          f =>
            `<xml:ExtractItem Id="${escapeXml(f.id)}" Name="${escapeXml(f.name)}" Header="${escapeXml(f.name)}" ExtractType="${f.extractType}" UseRelativeXPath="${String(f.useRelative)}" />`
        )
        .join('')
      return `<${tag} Id="${escapeXml(node.id)}" Name="${escapeXml(node.name)}"><xml:ExtractDataAction.ExtractTemplate>${fieldsXml}</xml:ExtractDataAction.ExtractTemplate></${tag}>`
    }
    if (node.type === 'condition') {
      const brXml = node.branches
        .map(
          b =>
            `<ns0:BranchAction Id="${escapeXml(b.id)}" Name="${escapeXml(b.name)}">${b.children.map(emitXoml).join('')}</ns0:BranchAction>`
        )
        .join('')
      return `<${tag} Id="${escapeXml(node.id)}" Name="${escapeXml(node.name)}">${brXml}</${tag}>`
    }
    return `<${tag} Id="${escapeXml(node.id)}" Name="${escapeXml(node.name)}" />`
  }

  const emitBpmn = (node: ActionNode): string => {
    if (node.type === 'loop') {
      const subInner = node.children.map(emitBpmn).join('')
      return [
        `<subProcess id="${escapeXml(node.id)}" name="${escapeXml(node.name)}">`,
        `<multiInstanceLoopCharacteristics isSequential="true"><completionCondition>\${services.loopCodition()}</completionCondition></multiInstanceLoopCharacteristics>`,
        `<startEvent id="${escapeXml(node.id)}_start" />`,
        `<userTask id="${escapeXml(node.id)}_loop_start" implementation="LoopAction.Start" />`,
        subInner,
        `<endEvent id="${escapeXml(node.id)}_end" />`,
        `</subProcess>`,
      ].join('')
    }
    if (node.type === 'navigate') {
      return [
        `<userTask id="${escapeXml(node.id)}" name="${escapeXml(node.name)}" implementation="NavigateAction" />`,
        node.children.map(emitBpmn).join(''),
      ].join('')
    }
    const impl = (NODE_TO_XOML_TAG[node.type] ?? 'ns0:EmptyAction').replace(/^ns0:/, '')
    return `<userTask id="${escapeXml(node.id)}" name="${escapeXml(node.name)}" implementation="${impl}" />`
  }

  const xoml = `<ns0:RootAction xmlns:ns0="clr-namespace:Octopus" Name="${escapeXml(doc.name)}">${emitXoml(doc.root)}</ns0:RootAction>`
  const bpmn = [
    `<definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL">`,
    `<process id="proc_root" name="${escapeXml(doc.name)}" isExecutable="true">`,
    `<startEvent id="evt_start" />`,
    emitBpmn(doc.root),
    `<endEvent id="evt_end" />`,
    `</process></definitions>`,
  ].join('')

  return { xoml, bpmn, actionTags }
}

/* -------------------------------------------------------------------------- */
/* 4. Row Boundary & ParityDataStore (uniqueGroup MD5 + dual duplicate flags) */
/* -------------------------------------------------------------------------- */
export function isSameLoopBranch(prevPath: readonly string[], currPath: readonly string[]): boolean {
  const minLen = Math.min(prevPath.length, currPath.length)
  for (let i = 0; i < minLen; i++) {
    if (prevPath[i] !== currPath[i]) return false
  }
  return true
}

export function computeExtractRowBoundary(params: {
  extractIndex: number
  lastExtractIndex: number
  loopTimes: number
  lastLoopTimes: number
  isAppend: boolean
  lastExtractHasOnlyAppendFields: boolean
  prevLoopPath: readonly string[]
  currLoopPath: readonly string[]
}): {
  isRowAppend: boolean
  isLoopScopeChanged: boolean
  shouldSplitLoopScope: boolean
  shouldStartNewRow: boolean
  forceNewRow: boolean
} {
  const isRowAppend = params.loopTimes === params.lastLoopTimes && params.isAppend
  const isLoopScopeChanged =
    params.prevLoopPath.length > 0 &&
    params.currLoopPath.length > 0 &&
    !isSameLoopBranch(params.prevLoopPath, params.currLoopPath)
  const shouldSplitLoopScope = isLoopScopeChanged && !params.lastExtractHasOnlyAppendFields
  const shouldStartNewRow =
    !isRowAppend && (params.extractIndex <= params.lastExtractIndex || shouldSplitLoopScope)
  const forceNewRow = !isRowAppend && shouldSplitLoopScope
  return {
    isRowAppend,
    isLoopScopeChanged,
    shouldSplitLoopScope,
    shouldStartNewRow,
    forceNewRow,
  }
}

export function shouldFlushBufferedRowOnStop(
  completed: boolean,
  lastExtractIndex: number,
  maxExtractIndex: number
): boolean {
  if (completed) return true
  return lastExtractIndex >= maxExtractIndex
}

export type PersistedRowMeta = {
  row: Record<string, string>
  fileId: string
  isDuplicatedInLot: boolean
  isDuplicated: boolean
}

export class ParityDataStore {
  columns: string[] = []
  uniqueGroup: string[] = []
  rows: Array<Record<string, string>> = []
  lastExtractIndex = -1
  lastLoopTimes = -1
  lastExtractHasOnlyAppendFields = false
  lastLoopPath: string[] = []
  lotMd5s = new Set<string>()
  historyMd5s = new Set<string>()
  emittedFingerprints = new Set<string>()
  repeatCount = 0

  constructor(columns: string[] = [], uniqueGroup: string[] = [], historyMd5s: string[] = []) {
    this.columns = [...columns]
    this.uniqueGroup = [...uniqueGroup]
    for (const h of historyMd5s) this.historyMd5s.add(h)
  }

  computeRowMd5(row: Record<string, string>): string {
    if (this.uniqueGroup.length > 0) {
      const concatKey = this.uniqueGroup.map(f => String(row[f] ?? '')).join('')
      return md5Hex(concatKey)
    }
    const ordered: Record<string, string> = {}
    const keys = this.columns.length ? this.columns : Object.keys(row).sort()
    for (const k of keys) ordered[k] = String(row[k] ?? '')
    return md5Hex(JSON.stringify(ordered))
  }

  extractRowData(
    fields: Record<string, { value: string; isAppend: boolean }>,
    extractIndex: number,
    loopTimes: number,
    loopPath: string[] = []
  ): Record<string, string> {
    const keys = Object.keys(fields)
    const allAppend = keys.length > 0 && keys.every(k => fields[k]!.isAppend)
    const anyAppend = keys.some(k => fields[k]!.isAppend)
    const boundary = computeExtractRowBoundary({
      extractIndex,
      lastExtractIndex: this.lastExtractIndex,
      loopTimes,
      lastLoopTimes: this.lastLoopTimes,
      isAppend: anyAppend,
      lastExtractHasOnlyAppendFields: this.lastExtractHasOnlyAppendFields,
      prevLoopPath: this.lastLoopPath,
      currLoopPath: loopPath,
    })

    let row: Record<string, string>
    if (this.lastExtractIndex === -1 || boundary.forceNewRow) {
      row = {}
      this.rows.push(row)
    } else if (extractIndex > this.lastExtractIndex || boundary.isRowAppend) {
      row = this.rows[this.rows.length - 1] ?? {}
      if (!this.rows.length) this.rows.push(row)
    } else {
      // extractIndex <= lastExtractIndex: start new row and copy prefix columns before first incoming field
      const prev = this.rows[this.rows.length - 1] ?? {}
      row = {}
      const firstKey = keys[0]
      const cutIdx = firstKey ? this.columns.indexOf(firstKey) : -1
      if (cutIdx > 0) {
        for (let i = 0; i < cutIdx; i++) {
          const col = this.columns[i]!
          if (prev[col] !== undefined) row[col] = prev[col]!
        }
      }
      this.rows.push(row)
    }

    for (const [k, entry] of Object.entries(fields)) {
      if (!this.columns.includes(k)) this.columns.push(k)
      if (loopTimes === this.lastLoopTimes && entry.isAppend && row[k] !== undefined && row[k] !== '') {
        row[k] = `${row[k]}\r\n${entry.value}`
      } else {
        row[k] = entry.value
      }
    }

    this.lastExtractIndex = extractIndex
    this.lastLoopTimes = loopTimes
    this.lastExtractHasOnlyAppendFields = allAppend
    this.lastLoopPath = [...loopPath]
    return row
  }

  persistRow(row: Record<string, string>): PersistedRowMeta {
    const fileId = this.computeRowMd5(row)
    const isDuplicatedInLot = this.lotMd5s.has(fileId)
    if (isDuplicatedInLot) {
      this.repeatCount++
    } else {
      this.lotMd5s.add(fileId)
    }
    const isDuplicated = this.historyMd5s.has(fileId)
    this.historyMd5s.add(fileId)
    return { row, fileId, isDuplicatedInLot, isDuplicated }
  }

  shouldEmitOutput(row: Record<string, string>): boolean {
    const fp = this.computeRowMd5(row)
    if (this.emittedFingerprints.has(fp)) return false
    this.emittedFingerprints.add(fp)
    return true
  }

  snapshot() {
    return {
      columns: [...this.columns],
      uniqueGroup: [...this.uniqueGroup],
      rows: structuredClone(this.rows),
      lastExtractIndex: this.lastExtractIndex,
      lastLoopTimes: this.lastLoopTimes,
      lastExtractHasOnlyAppendFields: this.lastExtractHasOnlyAppendFields,
      lastLoopPath: [...this.lastLoopPath],
      lotMd5s: [...this.lotMd5s],
      historyMd5s: [...this.historyMd5s],
      emittedFingerprints: [...this.emittedFingerprints],
      repeatCount: this.repeatCount,
    }
  }

  restore(snap: ReturnType<ParityDataStore['snapshot']>): void {
    this.columns = [...snap.columns]
    this.uniqueGroup = [...snap.uniqueGroup]
    this.rows = structuredClone(snap.rows)
    this.lastExtractIndex = snap.lastExtractIndex
    this.lastLoopTimes = snap.lastLoopTimes
    this.lastExtractHasOnlyAppendFields = snap.lastExtractHasOnlyAppendFields
    this.lastLoopPath = [...snap.lastLoopPath]
    this.lotMd5s = new Set(snap.lotMd5s)
    this.historyMd5s = new Set(snap.historyMd5s)
    this.emittedFingerprints = new Set(snap.emittedFingerprints)
    this.repeatCount = snap.repeatCount
  }
}

/* -------------------------------------------------------------------------- */
/* 5. Exact 14-Operator DNF Trigger Engine (Status + Priority + DateTimeType) */
/* -------------------------------------------------------------------------- */
export type ParityTriggerAddition = {
  field: string
  symbol: OperatingSymbolValue
  value?: string
  dateBase?: DateTimeTypeValue
  dateOffset?: { years?: number; months?: number; days?: number; hours?: number; minutes?: number; seconds?: number }
}

export type ParityTriggerRule = {
  name: string
  status: ExtractTriggerStatusValue
  priority: number
  loopLevel: number
  enabled: boolean
  groups: ParityTriggerAddition[][]
}

function resolveDateTarget(add: ParityTriggerAddition, now: Date): number {
  let base: Date
  if (add.dateBase === DateTimeType.ZeroPoint) {
    base = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0)
  } else if (add.dateBase === DateTimeType.Custom && add.value) {
    base = new Date(add.value)
  } else {
    base = new Date(now.getTime())
  }
  const off = add.dateOffset
  if (off) {
    if (off.years) base.setFullYear(base.getFullYear() + off.years)
    if (off.months) base.setMonth(base.getMonth() + off.months)
    if (off.days) base.setDate(base.getDate() + off.days)
    if (off.hours) base.setHours(base.getHours() + off.hours)
    if (off.minutes) base.setMinutes(base.getMinutes() + off.minutes)
    if (off.seconds) base.setSeconds(base.getSeconds() + off.seconds)
  }
  return base.getTime()
}

function evalAddition(add: ParityTriggerAddition, row: Record<string, string>, now: Date): boolean {
  const left = String(row[add.field] ?? '').replace(/\u00a0/g, ' ')
  const right = String(add.value ?? '')
  switch (add.symbol) {
    case OperatingSymbol.StringEqual:
      return left === right
    case OperatingSymbol.StringNotEqual:
      return left !== right
    case OperatingSymbol.StringContains:
      return left.includes(right)
    case OperatingSymbol.StringNotContains:
      return !left.includes(right)
    case OperatingSymbol.StringNotEmpty:
      return left.trim().length > 0
    case OperatingSymbol.StringEmpty:
      return left.trim().length === 0
    case OperatingSymbol.IntGreaterThan:
      return Number(left) > Number(right)
    case OperatingSymbol.IntLessThan:
      return Number(left) < Number(right)
    case OperatingSymbol.IntGreaterThanOrEqual:
      return Number(left) >= Number(right)
    case OperatingSymbol.IntLessThanOrEqual:
      return Number(left) <= Number(right)
    case OperatingSymbol.DateGreaterThan:
      return Date.parse(left) > resolveDateTarget(add, now)
    case OperatingSymbol.DateLessThan:
      return Date.parse(left) < resolveDateTarget(add, now)
    case OperatingSymbol.DateGreaterThanOrEqual:
      return Date.parse(left) >= resolveDateTarget(add, now)
    case OperatingSymbol.DateLessThanOrEqual:
      return Date.parse(left) <= resolveDateTarget(add, now)
  }
}

export function evaluateTriggersParity(
  rules: readonly ParityTriggerRule[],
  row: Record<string, string>,
  now: Date = new Date()
): { status: ExtractTriggerStatusValue; matchedRule?: ParityTriggerRule } {
  const eligible = rules
    .filter(r => r.enabled && r.status < ExtractTriggerStatus.Other)
    .sort((a, b) => (b.status !== a.status ? b.status - a.status : b.priority - a.priority))

  for (const rule of eligible) {
    const hit = rule.groups.some(
      group => group.length > 0 && group.every(add => evalAddition(add, row, now))
    )
    if (hit) return { status: rule.status, matchedRule: rule }
  }
  return { status: ExtractTriggerStatus.UploadExtractedData }
}

/* -------------------------------------------------------------------------- */
/* 6. OpenJson JSONP Stripper & JSONPath Extractor                            */
/* -------------------------------------------------------------------------- */
export function stripJsonpToJson(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return trimmed
  const m = trimmed.match(/^[a-zA-Z0-9_$.]+\s*\(([\s\S]+)\)\s*;?$/)
  return m ? m[1]!.trim() : trimmed
}

export function extractOpenJsonRows(
  rawBody: string,
  listPath: string,
  fieldMap: Record<string, string>
): Array<Record<string, string>> {
  const parsed: unknown = JSON.parse(stripJsonpToJson(rawBody))
  const resolvePath = (obj: unknown, pathExpr: string): unknown => {
    const clean = pathExpr.replace(/^\$\.?/, '').trim()
    if (!clean) return obj
    let cur: unknown = obj
    for (const seg of clean.split('.')) {
      if (cur == null || typeof cur !== 'object') return undefined
      const idxMatch = seg.match(/^([^\[]+)\[(\d+)\]$/)
      if (idxMatch) {
        const arr = (cur as Record<string, unknown>)[idxMatch[1]!]
        cur = Array.isArray(arr) ? arr[Number(idxMatch[2])] : undefined
      } else {
        cur = (cur as Record<string, unknown>)[seg]
      }
    }
    return cur
  }
  const listNode = resolvePath(parsed, listPath)
  const items = Array.isArray(listNode) ? listNode : listNode != null ? [listNode] : []
  return items.map(item => {
    const row: Record<string, string> = {}
    for (const [col, pathExpr] of Object.entries(fieldMap)) {
      const val = resolvePath(item, pathExpr)
      row[col] = val == null ? '' : typeof val === 'object' ? JSON.stringify(val) : String(val)
    }
    return row
  })
}

/* -------------------------------------------------------------------------- */
/* 7. Download Namer, Multi-URL Splitter & Export Chunking Planner            */
/* -------------------------------------------------------------------------- */
export function splitDownloadUrls(raw: string, splitType: DownloadUrlSplitTypeValue): string[] {
  const sep =
    splitType === DownloadUrlSplitType.Comma
      ? /[,，]+/
      : splitType === DownloadUrlSplitType.Blank
      ? /\s+/
      : /[\r\n]+/
  return raw
    .split(sep)
    .map(s => s.trim())
    .filter(Boolean)
}

export function resolveDownloadFilename(params: {
  url: string
  renameType: DownloadRenameTypeValue
  repeatPolicy: DownloadRepeatPolicyValue
  existingNames: ReadonlySet<string>
  fieldValue?: string
  acquisitionTime?: string
}): { ok: boolean; filename?: string; skipped?: boolean; errorType?: DownloadErrorType } {
  let parsed: URL
  try {
    parsed = new URL(params.url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, errorType: 'URLInvalid' }
    }
  } catch {
    return { ok: false, errorType: 'URLInvalid' }
  }

  const rawBase = decodeURIComponent(parsed.pathname.split('/').pop() || 'file.bin')
  const dot = rawBase.lastIndexOf('.')
  const ext = dot > 0 ? rawBase.slice(dot).replace(/[^a-zA-Z0-9.]/g, '') || '.bin' : '.bin'
  const origStem = (dot > 0 ? rawBase.slice(0, dot) : rawBase).replace(/[\\/:*?"<>|]/g, '_') || 'file'

  let stem: string
  switch (params.renameType) {
    case DownloadRenameType.SourceFileName:
      stem = origStem
      break
    case DownloadRenameType.AcquisitionTime:
      stem = (params.acquisitionTime || '20261219_000000').replace(/[^0-9_-]/g, '_')
      break
    case DownloadRenameType.FieldValue:
      stem = (params.fieldValue || origStem).replace(/[\\/:*?"<>|]/g, '_')
      break
    case DownloadRenameType.SourceFileMD5:
    default:
      stem = md5Hex(params.url)
      break
  }

  const candidate = `${stem}${ext}`
  if (!params.existingNames.has(candidate)) {
    return { ok: true, filename: candidate }
  }
  if (params.repeatPolicy === DownloadRepeatPolicy.Cover) {
    return { ok: true, filename: candidate }
  }
  if (params.repeatPolicy === DownloadRepeatPolicy.SkipNonDownload) {
    return { ok: true, filename: candidate, skipped: true, errorType: 'FilenameRepetSkip' }
  }
  for (let i = 1; i <= 9999; i++) {
    const next = `${stem}(${i})${ext}`
    if (!params.existingNames.has(next)) return { ok: true, filename: next }
  }
  return { ok: false, errorType: 'FilenameRenameError' }
}

export function planExportChunks(
  format: 'csv' | 'xlsx' | 'json' | 'xml' | 'html',
  totalRows: number,
  estimatedBytes: number,
  isAutoExport = false
): {
  chunkCount: number
  rowsPerChunk: number
  warnings: string[]
} {
  const warnings: string[] = []
  if (format === 'xlsx' && isAutoExport && totalRows > HARD_CONSTANTS.EXPORT.EXCEL_AUTO_WARN_ROWS) {
    warnings.push('自动导出 Excel 超过 100,000 行读写易出错，建议改用 CSV 格式。')
  }
  const hardRowLimit =
    format === 'csv'
      ? HARD_CONSTANTS.EXPORT.CSV_MAX_ROWS
      : format === 'xlsx'
      ? HARD_CONSTANTS.EXPORT.EXCEL_MAX_ROWS
      : HARD_CONSTANTS.EXPORT.CHUNK_ROWS_MAX
  const rowsPerChunk = Math.min(hardRowLimit, HARD_CONSTANTS.EXPORT.CHUNK_ROWS_MAX)
  const byRows = Math.max(1, Math.ceil(totalRows / rowsPerChunk))
  const byBytes = Math.max(1, Math.ceil(estimatedBytes / HARD_CONSTANTS.EXPORT.CHUNK_BYTES_MAX))
  return {
    chunkCount: Math.max(byRows, byBytes),
    rowsPerChunk,
    warnings,
  }
}
