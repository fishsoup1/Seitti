import type { CleanerOp, ExtractField, ExtractType } from './dsl'
import { HARD_CONSTANTS } from './octopus-constants'

/* -------------------------------------------------------------------------- */
/* 1. All 32 AI Recognition Repair Tools + 14 Diagnose Issues + 4 Suggestions */
/* -------------------------------------------------------------------------- */

export const AI_REPAIR_TOOL_NAMES = [
  'planFieldMutations',
  'proposeRepairCandidates',
  'snapshot',
  'listFields',
  'getField',
  'diagnoseFields',
  'diagnosePagination',
  'applyDiagnosticRepairPlan',
  'validateOperation',
  'renameField',
  'deleteField',
  'createField',
  'createFieldFromXPath',
  'createFieldFromLastElement',
  'mergeFields',
  'updateField',
  'setFieldExtractType',
  'setFieldAttribute',
  'copyField',
  'setFieldLocator',
  'setFieldMissingPolicy',
  'setFieldFormatOperations',
  'setFieldAppendRows',
  'setFieldFixedValue',
  'setFieldDownloadFile',
  'setFieldDeduplication',
  'reorderFields',
  'getNextPageStatus',
  'previewNextPage',
  'enterNextPage',
  'undo',
  'batch',
] as const
export type AiRepairToolName = (typeof AI_REPAIR_TOOL_NAMES)[number]

export const DIAGNOSE_ISSUE_CODES = [
  'locatorNotFound',
  'relativeXPathNotFound',
  'listFieldWithoutRelativeXPath',
  'iframeXPathNotFound',
  'previewValueEmpty',
  'nonDomEmpty',
  'partiallyEmpty',
  'extractTypeImageSuggestion',
  'extractTypeLinkSuggestion',
  'previewColumnNotMatched',
  'duplicateFieldName',
  'noFieldsFound',
  'noPreviewData',
  'allFieldsNeedSuggestion',
] as const
export type DiagnoseIssueCode = (typeof DIAGNOSE_ISSUE_CODES)[number]

export const DIAGNOSE_SUGGESTIONS = [
  'useSelectedElementLocator',
  'selectElementToUpdateLocator',
  'setExtractType ExtractSrc',
  'setExtractType ExtractHref',
] as const
export type DiagnoseSuggestion = (typeof DIAGNOSE_SUGGESTIONS)[number]

export type RepairFieldDiagnostic = {
  fieldId: string
  fieldName: string
  issues: DiagnoseIssueCode[]
  suggestions: DiagnoseSuggestion[]
  metrics: { matched: number; nonEmpty: number; coverage: number; notRowAligned: boolean }
}

export type RepairStateSnapshot = {
  fields: ExtractField[]
  dedupFields: string[]
  appendFields: string[]
  downloadFields: string[]
  paginationXPath: string | null
  lastSelectedXPath: string | null
}

export class AiRepairToolbox {
  private state: RepairStateSnapshot
  private undoStack: RepairStateSnapshot[] = []
  private previewRows: Array<Record<string, string>>

  constructor(initial: Partial<RepairStateSnapshot> = {}, previewRows: Array<Record<string, string>> = []) {
    this.state = {
      fields: structuredClone(initial.fields ?? []),
      dedupFields: [...(initial.dedupFields ?? [])],
      appendFields: [...(initial.appendFields ?? [])],
      downloadFields: [...(initial.downloadFields ?? [])],
      paginationXPath: initial.paginationXPath ?? null,
      lastSelectedXPath: initial.lastSelectedXPath ?? null,
    }
    this.previewRows = structuredClone(previewRows)
  }

  private pushUndo(): void {
    this.undoStack.push(structuredClone(this.state))
    if (this.undoStack.length > 20) this.undoStack.shift()
  }

  snapshot(): RepairStateSnapshot {
    return structuredClone(this.state)
  }

  listFields(): ExtractField[] {
    return structuredClone(this.state.fields)
  }

  getField(fieldId: string): ExtractField | undefined {
    const f = this.state.fields.find(x => x.id === fieldId || x.name === fieldId)
    return f ? structuredClone(f) : undefined
  }

  validateOperation(op: { tool: AiRepairToolName; name?: string; relativeSelector?: string }): {
    ok: boolean
    reason?: string
  } {
    if (op.name !== undefined) {
      const clean = op.name.trim()
      if (!clean) return { ok: false, reason: '字段名不能为空' }
      if (clean.toLowerCase() === 'root') return { ok: false, reason: '字段名不可命名为系统保留字 Root' }
    }
    if (op.relativeSelector !== undefined) {
      const xpCheck = validatePaginationXPath(op.relativeSelector)
      if (!xpCheck.valid) return { ok: false, reason: xpCheck.issues.join('；') }
    }
    return { ok: true }
  }

  diagnoseFields(isListContext = true): RepairFieldDiagnostic[] {
    if (this.state.fields.length === 0) {
      return [
        {
          fieldId: '',
          fieldName: '',
          issues: ['noFieldsFound'],
          suggestions: ['selectElementToUpdateLocator'],
          metrics: { matched: 0, nonEmpty: 0, coverage: 0, notRowAligned: false },
        },
      ]
    }
    const nameCounts = new Map<string, number>()
    for (const f of this.state.fields) nameCounts.set(f.name, (nameCounts.get(f.name) ?? 0) + 1)

    const out: RepairFieldDiagnostic[] = []
    for (const f of this.state.fields) {
      const issues: DiagnoseIssueCode[] = []
      const suggestions: DiagnoseSuggestion[] = []
      if ((nameCounts.get(f.name) ?? 0) > 1) issues.push('duplicateFieldName')
      if (!f.absSelector.trim() && !f.relativeSelector.trim()) {
        issues.push('locatorNotFound')
        suggestions.push('selectElementToUpdateLocator')
      }
      if (isListContext && !f.useRelative) {
        issues.push('listFieldWithoutRelativeXPath')
        suggestions.push('useSelectedElementLocator')
      }
      if (f.useRelative && !f.relativeSelector.trim()) {
        issues.push('relativeXPathNotFound')
      }
      if (f.inIframe && !f.iframeSelector?.trim()) {
        issues.push('iframeXPathNotFound')
      }
      if (/img/i.test(f.relativeSelector || f.absSelector) && f.extractType === 'ExtractText') {
        issues.push('extractTypeImageSuggestion')
        suggestions.push('setExtractType ExtractSrc')
      }
      if (/\/a(?:\[|$)/i.test(f.relativeSelector || f.absSelector) && /链接|link|url/i.test(f.name) && f.extractType === 'ExtractText') {
        issues.push('extractTypeLinkSuggestion')
        suggestions.push('setExtractType ExtractHref')
      }

      const totalRows = this.previewRows.length
      let nonEmpty = 0
      if (totalRows === 0) {
        issues.push('noPreviewData')
      } else {
        const hasCol = this.previewRows.some(r => Object.prototype.hasOwnProperty.call(r, f.name))
        if (!hasCol) issues.push('previewColumnNotMatched')
        for (const r of this.previewRows) {
          if (String(r[f.name] ?? '').trim() !== '') nonEmpty++
        }
        if (nonEmpty === 0) issues.push(f.extractType === 'GenerateFixedValue' ? 'nonDomEmpty' : 'previewValueEmpty')
        else if (nonEmpty < totalRows) issues.push('partiallyEmpty')
      }

      out.push({
        fieldId: f.id,
        fieldName: f.name,
        issues,
        suggestions,
        metrics: {
          matched: totalRows,
          nonEmpty,
          coverage: totalRows > 0 ? nonEmpty / totalRows : 0,
          notRowAligned: isListContext && !f.useRelative,
        },
      })
    }
    return out
  }

  diagnosePagination(): { hasPagination: boolean; valid: boolean; issues: string[] } {
    if (!this.state.paginationXPath) {
      return { hasPagination: false, valid: false, issues: ['未配置翻页按钮 XPath'] }
    }
    const res = validatePaginationXPath(this.state.paginationXPath)
    return { hasPagination: true, valid: res.valid, issues: res.issues }
  }

  proposeRepairCandidates(isListContext = true) {
    const diags = this.diagnoseFields(isListContext)
    return diags
      .filter(d => d.issues.length > 0)
      .map(d => ({
        fieldId: d.fieldId,
        fieldName: d.fieldName,
        issues: d.issues,
        before: d.metrics,
        proposedAction: d.suggestions[0] ?? 'selectElementToUpdateLocator',
        afterEstimatedCoverage: Math.min(1, d.metrics.coverage + 0.5),
      }))
  }

  planFieldMutations(isListContext = true) {
    return this.proposeRepairCandidates(isListContext).map(c => ({
      tool:
        c.proposedAction === 'setExtractType ExtractSrc'
          ? ('setFieldExtractType' as const)
          : c.proposedAction === 'setExtractType ExtractHref'
          ? ('setFieldExtractType' as const)
          : ('setFieldLocator' as const),
      fieldId: c.fieldId,
      targetType:
        c.proposedAction === 'setExtractType ExtractSrc'
          ? ('ExtractSrc' as ExtractType)
          : c.proposedAction === 'setExtractType ExtractHref'
          ? ('ExtractHref' as ExtractType)
          : undefined,
    }))
  }

  applyDiagnosticRepairPlan(isListContext = true): { applied: number } {
    const plan = this.planFieldMutations(isListContext)
    let applied = 0
    for (const step of plan) {
      if (step.tool === 'setFieldExtractType' && step.targetType) {
        this.setFieldExtractType(step.fieldId, step.targetType)
        applied++
      }
    }
    return { applied }
  }

  renameField(fieldId: string, newName: string): { ok: boolean; error?: string } {
    const v = this.validateOperation({ tool: 'renameField', name: newName })
    if (!v.ok) return { ok: false, error: v.reason }
    const target = this.state.fields.find(f => f.id === fieldId)
    if (!target) return { ok: false, error: '字段不存在' }
    this.pushUndo()
    target.name = newName.trim()
    return { ok: true }
  }

  deleteField(fieldId: string): boolean {
    const idx = this.state.fields.findIndex(f => f.id === fieldId)
    if (idx < 0) return false
    this.pushUndo()
    const [removed] = this.state.fields.splice(idx, 1)
    if (removed) {
      this.state.dedupFields = this.state.dedupFields.filter(n => n !== removed.name)
    }
    return true
  }

  createField(field: ExtractField): { ok: boolean; error?: string } {
    const v = this.validateOperation({ tool: 'createField', name: field.name })
    if (!v.ok) return { ok: false, error: v.reason }
    this.pushUndo()
    this.state.fields.push(structuredClone(field))
    return { ok: true }
  }

  createFieldFromXPath(name: string, xpath: string, extractType: ExtractType = 'ExtractText') {
    return this.createField({
      id: `f_ai_${Date.now().toString(36)}_${this.state.fields.length + 1}`,
      name,
      extractType,
      selectorKind: 'xpath',
      useRelative: xpath.startsWith('.'),
      relativeSelector: xpath.startsWith('.') ? xpath : '',
      absSelector: xpath,
      cleaners: [{ type: 'Trim' }],
    })
  }

  createFieldFromLastElement(name: string) {
    return this.createFieldFromXPath(name, this.state.lastSelectedXPath || './/span[1]')
  }

  mergeFields(fieldIds: string[], mergedName: string): { ok: boolean; error?: string } {
    const v = this.validateOperation({ tool: 'mergeFields', name: mergedName })
    if (!v.ok) return { ok: false, error: v.reason }
    const hits = this.state.fields.filter(f => fieldIds.includes(f.id))
    if (hits.length < 2) return { ok: false, error: '至少需要 2 个字段才能合并' }
    this.pushUndo()
    const merged: ExtractField = {
      ...structuredClone(hits[0]!),
      id: `f_merge_${Date.now().toString(36)}`,
      name: mergedName.trim(),
      extractType: 'ExtractMultiLineMerge',
      relativeSelector: hits.map(h => h.relativeSelector || h.absSelector).join(' | '),
    }
    this.state.fields = [...this.state.fields.filter(f => !fieldIds.includes(f.id)), merged]
    return { ok: true }
  }

  updateField(fieldId: string, patch: Partial<ExtractField>): boolean {
    const target = this.state.fields.find(f => f.id === fieldId)
    if (!target) return false
    this.pushUndo()
    Object.assign(target, patch)
    return true
  }

  setFieldExtractType(fieldId: string, extractType: ExtractType): boolean {
    return this.updateField(fieldId, { extractType })
  }

  setFieldAttribute(fieldId: string, attributeName: string): boolean {
    return this.updateField(fieldId, { extractType: 'ExtractCustomizeField', attributeName })
  }

  copyField(fieldId: string): ExtractField | null {
    const src = this.state.fields.find(f => f.id === fieldId)
    if (!src) return null
    this.pushUndo()
    const copy: ExtractField = {
      ...structuredClone(src),
      id: `${src.id}_copy_${this.state.fields.length + 1}`,
      name: `${src.name}_副本`,
    }
    this.state.fields.push(copy)
    return copy
  }

  setFieldLocator(fieldId: string, selector: string, useRelative = true): boolean {
    return this.updateField(fieldId, {
      useRelative,
      relativeSelector: useRelative ? selector : '',
      absSelector: useRelative ? selector : selector,
    })
  }

  setFieldMissingPolicy(fieldId: string, policy: { allowSkip?: boolean; allowDefault?: boolean; defaultValue?: string }): boolean {
    return this.updateField(fieldId, policy)
  }

  setFieldFormatOperations(fieldId: string, cleaners: CleanerOp[]): boolean {
    return this.updateField(fieldId, { cleaners: structuredClone(cleaners) })
  }

  setFieldAppendRows(fieldId: string, enabled: boolean): boolean {
    this.pushUndo()
    this.state.appendFields = enabled
      ? [...new Set([...this.state.appendFields, fieldId])]
      : this.state.appendFields.filter(id => id !== fieldId)
    return true
  }

  setFieldFixedValue(fieldId: string, fixedValue: string): boolean {
    return this.updateField(fieldId, { extractType: 'GenerateFixedValue', fixedValue })
  }

  setFieldDownloadFile(fieldId: string, enabled: boolean): boolean {
    this.pushUndo()
    this.state.downloadFields = enabled
      ? [...new Set([...this.state.downloadFields, fieldId])]
      : this.state.downloadFields.filter(id => id !== fieldId)
    return true
  }

  setFieldDeduplication(fieldName: string, enabled: boolean): boolean {
    this.pushUndo()
    this.state.dedupFields = enabled
      ? [...new Set([...this.state.dedupFields, fieldName])]
      : this.state.dedupFields.filter(n => n !== fieldName)
    return true
  }

  reorderFields(orderedIds: string[]): boolean {
    this.pushUndo()
    const map = new Map(this.state.fields.map(f => [f.id, f]))
    const next: ExtractField[] = []
    for (const id of orderedIds) {
      const f = map.get(id)
      if (f) {
        next.push(f)
        map.delete(id)
      }
    }
    for (const rest of map.values()) next.push(rest)
    this.state.fields = next
    return true
  }

  getNextPageStatus() {
    return { configured: Boolean(this.state.paginationXPath), xpath: this.state.paginationXPath }
  }

  previewNextPage() {
    return { xpath: this.state.paginationXPath, previewReady: Boolean(this.state.paginationXPath) }
  }

  enterNextPage(nextXPath?: string) {
    if (nextXPath) {
      this.pushUndo()
      this.state.paginationXPath = nextXPath
    }
    return { entered: Boolean(this.state.paginationXPath), xpath: this.state.paginationXPath }
  }

  undo(): boolean {
    const prev = this.undoStack.pop()
    if (!prev) return false
    this.state = prev
    return true
  }

  batch(ops: Array<() => unknown>): unknown[] {
    return ops.map(fn => fn())
  }

  listRegisteredTools(): readonly AiRepairToolName[] {
    return AI_REPAIR_TOOL_NAMES
  }
}

/* -------------------------------------------------------------------------- */
/* 2. Clean-Room @octopus/ai-pagination-trial Library                         */
/* -------------------------------------------------------------------------- */

export const PAGINATION_FAILURE_CODES = [
  'ELEMENT_NOT_FOUND',
  'LAST_PAGE_REACHED',
  'NOT_VISIBLE',
  'DISABLED',
  'CLICK_NO_EFFECT',
  'LIST_UNCHANGED',
  'LIST_ANCHOR_REQUIRED',
  'LIST_INFER_FAILED',
  'LIST_CHANGE_UNVERIFIABLE',
  'NAVIGATION_ERROR',
  'TIMEOUT',
  'UNKNOWN',
] as const
export type PaginationFailureCode = (typeof PAGINATION_FAILURE_CODES)[number]

export type ScrollLoadKind = 'InfiniteScroll' | 'VirtualScroll' | 'Static'

export function fnv1aHash(str: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

export function isC4dPollutedXPath(xpath: string): boolean {
  return /@c4d-id|@href\s*=|@style\s*=/i.test(xpath)
}

export function isFixedLeafIndexXPath(xpath: string): boolean {
  return /\/(?:div|li|tr|article|section)\[\d+\]\s*$/i.test(xpath.trim())
}

const HASH_CLASS_RE = /(?:^|[\s"'])(?:css|sc|jsx|styled|emotion)-[a-z0-9]{5,}|[a-z]+_[a-zA-Z0-9]{5,}(?:$|[\s"'])/

/**
 * Enforces ai-pagination-trial XPath stability rules:
 * - Forbids `contains(@class, ...)`
 * - Forbids mid-path `//`
 * - Forbids `@c4d-id`, `@href`, `@style`, and CSS-in-JS hash class tokens
 */
export function validatePaginationXPath(xpath: string): { valid: boolean; issues: string[] } {
  const xp = xpath.trim()
  const issues: string[] = []
  if (!xp) issues.push('XPath 不能为空')
  if (/contains\(\s*@class\b/i.test(xp)) {
    issues.push('禁止使用 contains(@class, ...) 模糊类名匹配，请改为边界精确类名匹配')
  }
  const withoutLeading = xp.replace(/^\.?\/\//, '')
  if (withoutLeading.includes('//')) {
    issues.push('禁止在中段使用不稳定的后代轴 //')
  }
  if (isC4dPollutedXPath(xp)) {
    issues.push('禁止引用不稳定属性 @c4d-id / @href / @style')
  }
  if (HASH_CLASS_RE.test(xp)) {
    issues.push('检测到疑似构建随机哈希类名（CSS-in-JS/Hash Class）')
  }
  return { valid: issues.length === 0, issues }
}

export function buildCompactDomSnapshot(
  html: string,
  opts: { maxChars?: number; textTruncate?: number; probeCount?: number } = {}
): { snapshot: string; foldedGroups: number; truncated: boolean } {
  const maxChars = opts.maxChars ?? HARD_CONSTANTS.AI_PAGINATION.SNAPSHOT_MAX_CHARS
  const textTruncate = opts.textTruncate ?? HARD_CONSTANTS.AI_PAGINATION.TEXT_TRUNCATE
  const probeCount = opts.probeCount ?? HARD_CONSTANTS.AI_PAGINATION.DUPLICATE_PROBE_COUNT

  const doc = new DOMParser().parseFromString(html, 'text/html')
  for (const bad of Array.from(doc.querySelectorAll('script, style, noscript, link, meta, svg'))) {
    bad.remove()
  }

  let foldedGroups = 0
  const serialize = (el: Element): string => {
    const tag = el.tagName.toLowerCase()
    const cls = (el.getAttribute('class') || '').trim().slice(0, 64)
    const id = (el.getAttribute('id') || '').trim().slice(0, 48)
    const c4d = fnv1aHash(`${tag}|${id}|${cls}|${(el.textContent || '').trim().slice(0, 32)}`)
    const attrs = [`c4d-id="${c4d}"`]
    if (id) attrs.push(`id="${id}"`)
    if (cls) attrs.push(`class="${cls}"`)

    const childEls = Array.from(el.children)
    if (childEls.length === 0) {
      const txt = (el.textContent || '').replace(/\s+/g, ' ').trim()
      const cut = txt.length > textTruncate ? txt.slice(0, textTruncate) + '…' : txt
      return `<${tag} ${attrs.join(' ')}>${cut}</${tag}>`
    }

    // Fold repeated isomorphic sibling runs beyond probeCount
    const sig = (c: Element) => `${c.tagName}:${(c.getAttribute('class') || '').split(/\s+/)[0] || ''}`
    const renderedChildren: string[] = []
    let i = 0
    while (i < childEls.length) {
      const baseSig = sig(childEls[i]!)
      let j = i + 1
      while (j < childEls.length && sig(childEls[j]!) === baseSig) j++
      const runLen = j - i
      if (runLen > probeCount + 1) {
        foldedGroups++
        for (let k = i; k < i + probeCount; k++) renderedChildren.push(serialize(childEls[k]!))
        renderedChildren.push(`<!-- folded ${runLen - probeCount - 1} similar ${baseSig} nodes -->`)
        renderedChildren.push(serialize(childEls[j - 1]!))
      } else {
        for (let k = i; k < j; k++) renderedChildren.push(serialize(childEls[k]!))
      }
      i = j
    }
    return `<${tag} ${attrs.join(' ')}>${renderedChildren.join('')}</${tag}>`
  }

  const raw = doc.body ? serialize(doc.body) : ''
  const truncated = raw.length > maxChars
  return {
    snapshot: truncated ? raw.slice(0, maxChars) : raw,
    foldedGroups,
    truncated,
  }
}

export function classifyScrollSnapshots(
  snapshots: readonly { count: number; firstKey: string; lastKey: string }[]
): ScrollLoadKind {
  if (snapshots.length < 2) return 'Static'
  const first = snapshots[0]!
  const last = snapshots[snapshots.length - 1]!
  if (last.count > first.count && last.lastKey !== first.lastKey) {
    return 'InfiniteScroll'
  }
  if (last.count === first.count && (last.firstKey !== first.firstKey || last.lastKey !== first.lastKey)) {
    return 'VirtualScroll'
  }
  return 'Static'
}

export function classifyListChange(
  before: { itemCount: number; signature: string; url: string },
  after: { itemCount: number; signature: string; url: string }
): { changed: boolean; failureCode?: PaginationFailureCode } {
  if (after.itemCount === 0) {
    return { changed: false, failureCode: 'LIST_INFER_FAILED' }
  }
  if (before.signature !== after.signature || before.url !== after.url || before.itemCount !== after.itemCount) {
    return { changed: true }
  }
  return { changed: false, failureCode: 'LIST_UNCHANGED' }
}

export function orderPaginationControlXPaths(candidates: readonly string[]): string[] {
  const score = (xp: string) => {
    let s = 0
    if (validatePaginationXPath(xp).valid) s += 50
    if (/next|下一页|下页|rel="next"/i.test(xp)) s += 30
    if (/load.?more|加载更多/i.test(xp)) s += 20
    if (isFixedLeafIndexXPath(xp)) s -= 25
    return s
  }
  return [...candidates].sort((a, b) => score(b) - score(a))
}
