import type {WorkflowDocV2} from './dsl-types'

export type OrdinaryRulePreviousSummary = {
  version: string
  name: string
  fieldCount: number
  fields: string[]
}
export type OrdinaryRulePreviousSource = 'save' | 'restore' | 'offline-save'
export type OrdinaryRulePreviousSnapshot = {
  workflow: WorkflowDocV2
  fields: string[]
  savedAt: string
  source: OrdinaryRulePreviousSource
  summary: OrdinaryRulePreviousSummary
}
export type OrdinaryRulePreviousRead = {
  current: {workflow: WorkflowDocV2; fields: string[]}
  previous: OrdinaryRulePreviousSnapshot | null
}
export type OrdinaryRuleRestoreResult = {
  doc: WorkflowDocV2
  fields: string[]
  previous: OrdinaryRulePreviousSnapshot
  changed: boolean
}

type Host = ((cmd: string, args?: Record<string, unknown>) => Promise<unknown>) | undefined

const SOURCE_LABELS: Record<OrdinaryRulePreviousSource, string> = {
  save: '显式保存前保留',
  'offline-save': '离线保存前保留',
  restore: '恢复上一版前保留',
}
const SOURCES = new Set<string>(Object.keys(SOURCE_LABELS))

export function ordinaryRuleSourceLabel(source: string): string {
  return SOURCE_LABELS[source as OrdinaryRulePreviousSource] ?? '未知来源'
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/
function validFields(v: unknown): v is string[] {
  return (
    Array.isArray(v) &&
    v.length <= 128 &&
    v.every(
      x => typeof x === 'string' && x.trim().length > 0 && x.length <= 120 && !CONTROL_CHARS.test(x)
    )
  )
}
function validWorkflow(v: unknown): v is WorkflowDocV2 {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const d = v as {version?: unknown; root?: unknown}
  return d.version === '2.0' && !!d.root && typeof d.root === 'object' && !Array.isArray(d.root)
}
function parseSummary(v: unknown, fields: string[], code: string): OrdinaryRulePreviousSummary {
  if (!v || typeof v !== 'object') throw Error(code)
  const s = v as Record<string, unknown>
  if (
    s.fieldCount !== fields.length ||
    !Array.isArray(s.fields) ||
    s.fields.length !== fields.length ||
    s.fields.some((f, i) => f !== fields[i]) ||
    typeof s.version !== 'string' ||
    typeof s.name !== 'string'
  ) {
    throw Error(code)
  }
  return {version: s.version, name: s.name, fieldCount: fields.length, fields: [...fields]}
}
function parsePrevious(v: unknown, code: string = 'unconfirmed-rule-read'): OrdinaryRulePreviousSnapshot {
  if (!v || typeof v !== 'object') throw Error(code)
  const s = v as Record<string, unknown>
  if (
    !validWorkflow(s.workflow) ||
    !validFields(s.fields) ||
    typeof s.savedAt !== 'string' ||
    !s.savedAt ||
    s.savedAt.length > 32 ||
    typeof s.source !== 'string' ||
    !SOURCES.has(s.source)
  ) {
    throw Error(code)
  }
  return {
    workflow: structuredClone(s.workflow),
    fields: [...s.fields],
    savedAt: s.savedAt,
    source: s.source as OrdinaryRulePreviousSource,
    summary: parseSummary(s.summary, s.fields, code),
  }
}
export function ordinaryRuleFieldCount(doc: WorkflowDocV2): number {
  let count = 0
  const visit = (n: WorkflowDocV2['root'] | WorkflowDocV2['root']['children'][number]): void => {
    if (n.type === 'extract_data') count += n.fields.length
    else if (n.type === 'navigate' || n.type === 'loop') n.children.forEach(visit)
  }
  visit(doc.root)
  if (doc.root.jsonApi?.enabled) count += doc.root.jsonApi.publicFields?.length ?? 0
  return count
}
function canonicalValue(v: unknown, top = false): string {
  if (Array.isArray(v)) return '[' + v.map(item => canonicalValue(item)).join(',') + ']'
  if (v && typeof v === 'object') {
    const obj = v as Record<string, unknown>
    return (
      '{' +
      Object.keys(obj)
        .filter(k => !(top && k === 'name'))
        .sort()
        .map(k => JSON.stringify(k) + ':' + canonicalValue(obj[k]))
        .join(',') +
      '}'
    )
  }
  return JSON.stringify(v ?? null)
}
export function ordinaryRuleDocsEqual(a: WorkflowDocV2, b: WorkflowDocV2): boolean {
  return canonicalValue(a, true) === canonicalValue(b, true)
}
export const ORDINARY_RULE_RESTORED_EVENT = 'opensilk:ordinary-rule-restored'
export function announceOrdinaryRuleRestored(taskId: string): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(ORDINARY_RULE_RESTORED_EVENT, {detail: {taskId}}))
}
export async function readOrdinaryRulePrevious(
  host: Host,
  id: string,
  offlineDraft: boolean
): Promise<OrdinaryRulePreviousRead> {
  if (!host) throw Error('unconfirmed-rule-read')
  const r = (await host('flow_v2_m1_store', {
    op: 'ordinary_task_rule_previous',
    payload: {id, ...(offlineDraft ? {offlineDraft: true} : {})},
  })) as Record<string, unknown> | null
  if (!r || r.ok !== true || r.id !== id) throw Error('unconfirmed-rule-read')
  const cur = r.current as Record<string, unknown> | undefined
  if (!cur || !validWorkflow(cur.workflow) || !validFields(cur.fields)) {
    throw Error('unconfirmed-rule-read')
  }
  return {
    current: {workflow: structuredClone(cur.workflow), fields: [...cur.fields]},
    previous: r.previous === null || r.previous === undefined ? null : parsePrevious(r.previous, 'unconfirmed-rule-read'),
  }
}
export async function restoreOrdinaryRule(
  host: Host,
  id: string,
  offlineDraft: boolean,
  seen: OrdinaryRulePreviousRead
): Promise<OrdinaryRuleRestoreResult> {
  if (!host || !seen.previous) throw Error('unconfirmed-rule-restore')
  const r = (await host('flow_v2_m1_store', {
    op: 'ordinary_task_rule_restore',
    payload: {
      id,
      ...(offlineDraft ? {offlineDraft: true} : {}),
      current: seen.current,
      previous: {
        workflow: seen.previous.workflow,
        fields: seen.previous.fields,
        savedAt: seen.previous.savedAt,
        source: seen.previous.source,
      },
    },
  })) as Record<string, unknown> | null
  if (
    !r ||
    r.ok !== true ||
    r.id !== id ||
    typeof r.name !== 'string' ||
    !r.name.trim() ||
    r.name.length > 100 ||
    !validWorkflow(r.doc) ||
    r.doc.name !== r.name ||
    !validFields(r.fields) ||
    typeof r.changed !== 'boolean' ||
    typeof r.count !== 'number' ||
    !Number.isInteger(r.count) ||
    r.count !== r.fields.length ||
    r.count !== ordinaryRuleFieldCount(r.doc)
  ) {
    throw Error('unconfirmed-rule-restore')
  }
  return {
    doc: structuredClone(r.doc),
    fields: [...r.fields],
    previous: parsePrevious(r.previous, 'unconfirmed-rule-restore'),
    changed: r.changed,
  }
}
export function ordinaryRuleReadError(e: unknown): string {
  const code = e instanceof Error ? e.message : String(e)
  if (code.includes('ordinary-rule-not-found')) return '任务不存在或已移入回收站，无法读取上一版。'
  return '未能读取上一版规则，请稍后重试。'
}
export function ordinaryRuleRestoreError(e: unknown): string {
  const code = e instanceof Error ? e.message : String(e)
  if (code.includes('ordinary-rule-conflict'))
    return '恢复冲突：任务规则已有新版本，未恢复；当前规则与上一版均未被覆盖。请重新读取后再确认。'
  if (code.includes('ordinary-rule-not-found')) return '任务不存在或已移入回收站，无法恢复上一版。'
  if (code.includes('ordinary-rule-previous-none')) return '暂无上一版，未恢复。'
  if (
    code.includes('unsupported-ordinary') ||
    code.includes('unsupported-offline-rule') ||
    code.includes('invalid-rule') ||
    code.includes('ordinary-source-unavailable') ||
    code.includes('invalid-url-variable') ||
    code.includes('rule-too-large')
  ) {
    return '上一版规则未通过当前校验，未恢复。'
  }
  if (
    code.includes('rule-write-failed') ||
    code.includes('rule-commit-failed') ||
    code.includes('rule-storage-unavailable')
  ) {
    return '任务库写入失败，当前规则与上一版均未被更改。'
  }
  return '任务库未确认恢复上一版规则，当前规则未被覆盖。'
}