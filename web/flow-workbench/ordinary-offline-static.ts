import { blankWorkflowDoc, type ExtractField, type FlowSample, type WorkflowDocV2 } from './dsl'
import type { SmartRecognitionCandidate } from './smart-xpath-stability'

const SENSITIVE_FIELD = /password|credential|cookie|sessionid|token|secret|验证码|密码|密钥/i
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/

// Mirrors ordinary_task_rules.rs::offline_source: a draft-only HTTPS source,
// never a local/cookies/session target and never fetched by this helper.
export function offlineDraftSource(value: string): boolean {
  if (typeof value !== 'string' || !value.startsWith('https://')) return false
  const rest = value.slice('https://'.length)
  if (!rest || rest.length > 512 || /[^\x00-\x7f]/.test(rest)) return false
  const slash = rest.indexOf('/')
  const host = slash < 0 ? rest : rest.slice(0, slash)
  const path = slash < 0 ? '' : rest.slice(slash + 1)
  if (host.length > 253) return false
  const labels = host.split('.')
  if (labels.length < 2) return false
  const last = labels[labels.length - 1]!
  if (last.length < 2 || !/^[A-Za-z]+$/.test(last)) return false
  if (!labels.every(label => label.length >= 1 && label.length <= 63 && !label.startsWith('-') && !label.endsWith('-') && /^[A-Za-z0-9-]+$/.test(label))) return false
  if (path.length > 380 || !/^[A-Za-z0-9/._-]*$/.test(path)) return false
  return !path.split('/').some(part => part === '.' || part === '..')
}

// Same CSS alphabet/length accepted by ordinary_task_rules.rs::offline_static.
function staticCss(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 240 && /^[A-Za-z0-9_.\- >]+$/.test(value)
}

function staticFieldName(value: string): boolean {
  return typeof value === 'string' && value.trim().length > 0 && Array.from(value).length <= 120 && !CONTROL.test(value) && !SENSITIVE_FIELD.test(value.toLowerCase())
}

// Equivalent static CSS normalization for recognized candidates with only
// text/href fields. Anything else stays on the existing path and is refused at save.
export function buildOfflineStaticDraft(base: WorkflowDocV2, sample: FlowSample, candidate: SmartRecognitionCandidate): WorkflowDocV2 | null {
  if (!offlineDraftSource(sample.url) || base.root.url !== sample.url || base.root.children.length || base.settings.dedupFields.length) return null
  if (!candidate.fields.length || candidate.fields.length > 64 || !staticCss(candidate.listCss)) return null
  const names = new Set<string>()
  const fields: ExtractField[] = []
  for (let index = 0; index < candidate.fields.length; index++) {
    const field = candidate.fields[index]!
    if ((field.extractType !== 'ExtractText' && field.extractType !== 'ExtractHref') || !staticFieldName(field.name) || names.has(field.name) || !staticCss(field.relativeCss)) return null
    const absSelector = `${candidate.listCss} ${field.relativeCss}`
    if (!staticCss(absSelector)) return null
    names.add(field.name)
    fields.push({
      id: `f_auto_${index + 1}`,
      name: field.name,
      extractType: field.extractType,
      selectorKind: 'css',
      useRelative: true,
      relativeSelector: field.relativeCss,
      absSelector,
      cleaners: field.extractType === 'ExtractText' ? [{ type: 'Trim' }, { type: 'HtmlDecode' }] : [],
    })
  }
  const timeoutSec = base.settings.timeoutSec
  const rootTimeout = base.root.timeoutSec ?? timeoutSec
  if (!Number.isFinite(timeoutSec) || timeoutSec < 0.3 || timeoutSec > 3600 || typeof base.settings.disableImages !== 'boolean' || !Number.isFinite(rootTimeout) || rootTimeout < 0.3 || rootTimeout > 3600) return null
  const doc = blankWorkflowDoc(base.name, sample.url)
  if (doc.root.url !== sample.url) return null
  doc.enginePolicy = base.enginePolicy
  doc.settings = { timeoutSec, disableImages: base.settings.disableImages, dedupFields: [] }
  doc.root.timeoutSec = rootTimeout
  doc.root.blockPopup = true
  doc.root.children = [{
    id: 'step_loop_items',
    type: 'loop',
    name: '循环列表',
    loopType: 'VariableItemList',
    maxIterations: 250,
    locator: { kind: 'css', value: candidate.listCss },
    children: [{
      id: 'step_extract_1',
      type: 'extract_data',
      name: '提取列表数据',
      useLoopItem: true,
      fields,
      triggers: [],
    }],
  }]
  return doc
}