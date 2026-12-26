import { useEffect } from 'react'
import { checkSafeUrl } from './dsl'
import {
  isGenericAutoFieldName,
  localizePickedFieldName,
  suggestSmartFieldName,
  uniqueSmartFieldName,
  type FieldNameLang,
} from './smart-field-name'
import type {
  ActionNode,
  ExtractDataNode,
  ExtractField,
  ExtractType,
  FlowSample,
  LoopNode,
  SelectorKind,
  WorkflowDocV2,
} from './dsl'
import type { FlowTaskRecord } from './task-library'

type PickField = {
  name: string
  selector: string
  selectorType?: string
  extract?: string
  attribute?: string
  backupSelector?: string
  backupSelectorType?: string
  absSelector?: string
  inIframe?: boolean
  frameChain?: string[]
  multiple?: boolean
  joinWith?: string
  fingerprint?: ExtractField['fingerprint']
}

export type WebViewPickPayload = {
  sourceUrl: string
  ir: {
    name?: string
    nodes?: Array<{
      type?: string
      itemSelector?: string
      selectorType?: string
      inIframe?: boolean
      frameChain?: string[]
      fields?: PickField[]
    }>
  }
  sample: string
}

function cleanFrameChain(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) return undefined
  const hops = value.map(v => (typeof v === 'string' ? v.trim() : ''))
  return hops.every(h => h.length > 0 && h.length <= 160) ? hops : undefined
}

function pickFieldExtractType(f: PickField): ExtractType {
  const rawExtract = (f.extract ?? 'text').toLowerCase()
  if (rawExtract === 'innerhtml') return 'ExtractHtml'
  if (rawExtract === 'html' || rawExtract === 'outerhtml') return 'ExtractOuterHtml'
  if (rawExtract === 'href' || (rawExtract === 'attribute' && f.attribute === 'href')) return 'ExtractHref'
  if (rawExtract === 'src' || (rawExtract === 'attribute' && f.attribute === 'src')) return 'ExtractSrc'
  if (rawExtract === 'value' || (rawExtract === 'attribute' && f.attribute === 'value')) return 'ExtractValue'
  if (rawExtract === 'attribute') return 'ExtractCustomizeField'
  return 'ExtractText'
}

function stripScopePrefix(selector: string | undefined): string {
  return (selector ?? ':scope').replace(/^:scope\s*>\s*/i, '').trim() || ':scope'
}

/**
 * Converts an embedded Edge WebView2 picked selection into a live, editable
 * Flow DSL v2 document with the REAL target URL (no `localOnly: true` lock).
 */
export function pickedSelectionToFlowV2(
  payload: WebViewPickPayload,
  baseDoc: WorkflowDocV2,
  lang: FieldNameLang = 'zh'
): { doc: WorkflowDocV2; sample: FlowSample } {
  const realUrl = checkSafeUrl(payload.sourceUrl).href
  const extractNode = (payload.ir?.nodes ?? []).find(
    n => n.type === 'extract' || (Array.isArray(n.fields) && n.fields.length > 0)
  )
  const rawItemSel = (extractNode?.itemSelector ?? '').trim()
  const itemKind: SelectorKind = extractNode?.selectorType === 'xpath' ? 'xpath' : 'css'
  const loopFrameChain = cleanFrameChain(extractNode?.frameChain)

  const pickedNames: string[] = []
  const fields: ExtractField[] = (extractNode?.fields ?? []).map((f, idx) => {
    const fKind: SelectorKind = f.selectorType === 'xpath' ? 'xpath' : 'css'
    const selVal = stripScopePrefix(f.selector)
    const extractType = pickFieldExtractType(f)
    const rawName = typeof f.name === 'string' ? f.name.trim().slice(0, 40) : ''
    const smartName =
      (rawName && !isGenericAutoFieldName(rawName)
        ? localizePickedFieldName(rawName, lang, {
            selector: f.selector || f.absSelector,
            extractType,
            attribute: f.attribute,
          })
        : '') ||
      suggestSmartFieldName({
        selector: f.selector || f.absSelector,
        extractType,
        attribute: f.attribute,
        lang,
      }) ||
      localizePickedFieldName(rawName, lang, {
        selector: f.selector || f.absSelector,
        extractType,
        attribute: f.attribute,
      }) ||
      (lang === 'en' ? `Field${idx + 1}` : `字段${idx + 1}`)
    const fieldName = uniqueSmartFieldName(smartName, pickedNames) || smartName
    pickedNames.push(fieldName)
    const rawBackup = typeof f.backupSelector === 'string' ? f.backupSelector.trim() : ''
    const backupKind: SelectorKind = f.backupSelectorType === 'xpath' ? 'xpath' : f.backupSelectorType === 'css' ? 'css' : fKind
    const backup = rawBackup && backupKind === fKind ? rawBackup.replace(/^:scope\s*>\s*/i, '').trim() : ''
    const frameChain = cleanFrameChain(f.frameChain) ?? loopFrameChain
    const field: ExtractField = {
      id: `fld_pick_${idx + 1}`,
      name: fieldName,
      extractType,
      attributeName: extractType === 'ExtractCustomizeField' ? f.attribute : undefined,
      selectorKind: fKind,
      useRelative: true,
      relativeSelector: selVal,
      absSelector: (typeof f.absSelector === 'string' && f.absSelector.trim()) || selVal,
      cleaners: [],
      ...(f.multiple === true ? { multiple: true, joinWith: typeof f.joinWith === 'string' && f.joinWith ? f.joinWith : ', ' } : {}),
    }
    if (backup) {
      field.useBackup = true
      field.useBackupRelative = true
      field.backupRelativeSelector = backup.replace(/^:scope\s*>\s*/i, '').trim() || ':scope'
      field.backupAbsSelector = backup.replace(/^:scope\s*>\s*/i, '').trim() || ':scope'
    }
    if (frameChain) {
      field.inIframe = true
      field.frameChain = frameChain
    } else if (f.inIframe) {
      field.inIframe = true
    }
    if (f.fingerprint && typeof f.fingerprint === 'object' && typeof f.fingerprint.tag === 'string') {
      field.fingerprint = f.fingerprint
      field.adaptiveHeal = true
    }
    return field
  })

  const hostName = (() => {
    try {
      return new URL(realUrl).hostname
    } catch {
      return '网页点选'
    }
  })()

  const nextDoc: WorkflowDocV2 = {
    ...baseDoc,
    version: '2.0',
    name: payload.ir?.name?.trim() || `实页点选 · ${hostName}`,
    enginePolicy: 'auto',
    root: {
      id: 'step_nav_live',
      type: 'navigate',
      name: '打开实页',
      url: realUrl,
      children: [
        {
          id: 'step_loop_pick',
          type: 'loop',
          name: '点选列表循环',
          loopType: 'VariableItemList',
          locator: {
            kind: itemKind,
            value: rawItemSel || 'body > *',
            ...(loopFrameChain ? { inIframe: true, frameChain: loopFrameChain } : {}),
          },
          maxIterations: 200,
          children: [
            {
              id: 'step_extract_pick',
              type: 'extract_data',
              name: '提取点选字段',
              useLoopItem: true,
              fields:
                fields.length > 0
                  ? fields
                  : [
                      {
                        id: 'fld_pick_1',
                        name: lang === 'en' ? 'Text' : '文本',
                        extractType: 'ExtractText',
                        selectorKind: 'css',
                        useRelative: true,
                        relativeSelector: ':scope',
                        absSelector: ':scope',
                        cleaners: [],
                      },
                    ],
              triggers: [],
            },
          ],
        },
      ],
    },
  }

  return {
    doc: nextDoc,
    sample: {
      url: realUrl,
      html: payload.sample || '<!doctype html><html><body></body></html>',
    },
  }
}

function findNodeById(nodes: readonly ActionNode[], id: string): ActionNode | null {
  for (const node of nodes) {
    if (node.id === id) return node
    if (node.type === 'loop' || node.type === 'navigate') {
      const found = findNodeById(node.children, id)
      if (found) return found
    } else if (node.type === 'condition') {
      for (const branch of node.branches) {
        const found = findNodeById(branch.children, id)
        if (found) return found
      }
    }
  }
  return null
}

function findFirstExtract(nodes: readonly ActionNode[]): ExtractDataNode | null {
  for (const node of nodes) {
    if (node.type === 'extract_data') return node
    if (node.type === 'loop' || node.type === 'navigate') {
      const found = findFirstExtract(node.children)
      if (found) return found
    } else if (node.type === 'condition') {
      for (const branch of node.branches) {
        const found = findFirstExtract(branch.children)
        if (found) return found
      }
    }
  }
  return null
}

function findLiveExtract(doc: WorkflowDocV2): { loop: LoopNode | null; extract: ExtractDataNode | null } {
  const pickLoop = findNodeById(doc.root.children, 'step_loop_pick')
  const loop = pickLoop?.type === 'loop' ? pickLoop : null
  let extract: ExtractDataNode | null = null
  if (loop) {
    const inLoop = findNodeById(loop.children, 'step_extract_pick')
    if (inLoop?.type === 'extract_data') extract = inLoop
    else extract = findFirstExtract(loop.children)
  }
  if (!extract) {
    const main = findNodeById(doc.root.children, 'step_extract_pick')
    extract = main?.type === 'extract_data' ? main : findFirstExtract(doc.root.children)
  }
  return { loop, extract }
}

function samePickedPage(a: string, b: string): boolean {
  try {
    const left = new URL(a)
    const right = new URL(b)
    return left.origin === right.origin && left.pathname === right.pathname
  } catch {
    return false
  }
}

function combineScopeSelector(
  itemSelector: string,
  itemKind: SelectorKind,
  rawSelector: string | undefined,
  fieldKind: SelectorKind
): { kind: SelectorKind; value: string } | null {
  const item = itemSelector.trim()
  if (!item) return null
  const raw = (rawSelector ?? ':scope').trim() || ':scope'
  if (raw === ':scope') return { kind: itemKind, value: item }
  if (itemKind !== 'css' || fieldKind !== 'css' || !/^:scope(?:\s|>|$)/i.test(raw)) return null
  const suffix = raw.replace(/^:scope/i, '').trim()
  return { kind: 'css', value: suffix ? `${item} ${suffix}` : item }
}

function nextAppendedFieldName(
  fields: readonly ExtractField[],
  preferred: string | undefined,
  extractType: ExtractType,
  context?: { selector?: string | null; values?: readonly string[] | null; attribute?: string | null },
  lang: FieldNameLang = 'zh'
): string {
  const used = new Set(fields.map(f => f.name.toLowerCase()))
  const preferredName = (preferred ?? '').trim().replace(/\s+/g, ' ').slice(0, 40)
  const semanticPreferred =
    preferredName && !isGenericAutoFieldName(preferredName)
      ? localizePickedFieldName(preferredName, lang, {
          selector: context?.selector,
          extractType,
          values: context?.values,
          attribute: context?.attribute,
        })
      : ''
  const smart =
    semanticPreferred ||
    suggestSmartFieldName({
      selector: context?.selector,
      extractType,
      values: context?.values,
      attribute: context?.attribute,
      lang,
    })
  if (smart) {
    return uniqueSmartFieldName(smart, fields.map(f => f.name)) || smart
  }
  const sequential = fields.length > 0 && fields.every(f => isGenericAutoFieldName(f.name))
  if (sequential) {
    const numMatch = (name: string): number =>
      Number(name.match(/^(?:字段|Field)(\d+)/i)?.[1] ?? 0)
    let n = Math.max(...fields.map(f => numMatch(f.name))) + 1
    const suffix = extractType === 'ExtractHref' ? (lang === 'en' ? 'Link' : '链接') : lang === 'en' ? 'Text' : '文本'
    const prefix = lang === 'en' ? 'Field' : '字段'
    let out = `${prefix}${n}_${suffix}`
    while (used.has(out.toLowerCase())) out = `${prefix}${++n}_${suffix}`
    return out
  }
  const base = preferredName || (lang === 'en' ? `Field${fields.length + 1}` : `字段${fields.length + 1}`)
  let out = base
  let seq = 2
  while (used.has(out.toLowerCase())) out = `${base}${seq++}`.slice(0, 40)
  return out
}

function buildAppendedField(
  raw: PickField,
  opts: {
    id: string
    name: string
    selectorKind: SelectorKind
    useRelative: boolean
    relativeSelector: string
    absSelector: string
    frameChain?: string[]
  }
): ExtractField {
  const extractType = pickFieldExtractType(raw)
  const field: ExtractField = {
    id: opts.id,
    name: opts.name,
    extractType,
    attributeName: extractType === 'ExtractCustomizeField' ? raw.attribute : undefined,
    selectorKind: opts.selectorKind,
    useRelative: opts.useRelative,
    relativeSelector: opts.relativeSelector,
    absSelector: opts.absSelector,
    cleaners: [],
  }
  if (raw.multiple === true) {
    field.multiple = true
    field.joinWith = typeof raw.joinWith === 'string' && raw.joinWith ? raw.joinWith : ', '
  }
  if (opts.frameChain) {
    field.inIframe = true
    field.frameChain = opts.frameChain
  } else if (raw.inIframe) {
    field.inIframe = true
  }
  if (raw.fingerprint && typeof raw.fingerprint === 'object' && typeof raw.fingerprint.tag === 'string') {
    field.fingerprint = raw.fingerprint
    field.adaptiveHeal = true
  }
  return field
}

function patchExtractFields(nodes: ActionNode[], id: string, fields: ExtractField[]): boolean {
  for (const node of nodes) {
    if (node.type === 'extract_data') {
      if (node.id === id) {
        node.fields = fields
        return true
      }
    } else if (node.type === 'loop' || node.type === 'navigate') {
      if (patchExtractFields(node.children, id, fields)) return true
    } else if (node.type === 'condition') {
      for (const branch of node.branches) {
        if (patchExtractFields(branch.children, id, fields)) return true
      }
    }
  }
  return false
}

export type LoopRelativeFieldMeta = {
  selectorKind?: string
  relativeSelector?: string
  values?: readonly string[]
}

export type PickedAppendOptions = {
  matched: number
  rows: readonly (readonly string[])[]
  existingRows: readonly (readonly string[])[]
  loopRelativeFields?: readonly (LoopRelativeFieldMeta | null)[]
  lang?: FieldNameLang
}

export type PickedAppendResult = {
  doc: WorkflowDocV2
  rows: string[][]
  names: string[]
}

/**
 * Adds a newly committed pick to the live ExtractData node instead of replacing
 * the flow. Mirrors Octoparse's addExtractListAction: a second selection in the
 * same pick session becomes another column of the current extraction. A single
 * element outside the loop is stored as an absolute field so every loop row
 * receives its value; a pick reusing the same loop locator stays relative.
 */
export function appendPickedFieldToLiveFlow(
  payload: WebViewPickPayload,
  baseDoc: WorkflowDocV2,
  opts: PickedAppendOptions
): PickedAppendResult | null {
  if (baseDoc.root.id !== 'step_nav_live') return null
  let realUrl: string
  try {
    realUrl = checkSafeUrl(payload.sourceUrl).href
  } catch {
    return null
  }
  if (!samePickedPage(baseDoc.root.url, realUrl)) return null
  const { loop, extract } = findLiveExtract(baseDoc)
  if (!extract || extract.fields.length === 0) return null
  const payloadExtract = (payload.ir?.nodes ?? []).find(
    n => n.type === 'extract' || (Array.isArray(n.fields) && n.fields.length > 0)
  )
  const rawFields = payloadExtract?.fields ?? []
  if (rawFields.length === 0) return null
  const rawItemSel = (payloadExtract?.itemSelector ?? '').trim()
  const itemKind: SelectorKind = payloadExtract?.selectorType === 'xpath' ? 'xpath' : 'css'
  const loopFrameChain = cleanFrameChain(payloadExtract?.frameChain)
  const existingFields = extract.fields
  const lang: FieldNameLang = opts.lang === 'en' ? 'en' : 'zh'
  const loopLocator = loop?.locator?.value?.trim() ?? ''
  const sameLoop = Boolean(
    loop &&
      loopLocator &&
      rawItemSel &&
      loop.locator?.kind === itemKind &&
      loopLocator === rawItemSel
  )

  const added: ExtractField[] = []
  const usedIds = new Set(existingFields.map(f => f.id))
  const nextId = (): string => {
    let n = existingFields.length + added.length + 1
    let id = `fld_pick_${n}`
    while (usedIds.has(id)) id = `fld_pick_${++n}`
    usedIds.add(id)
    return id
  }
  const nameContextFor = (
    raw: PickField,
    index: number
  ): { selector: string; values: string[]; attribute?: string } => {
    const metaValues = opts.loopRelativeFields?.[index]?.values
    const values =
      metaValues && metaValues.length > 0
        ? metaValues.slice(0, 20).map(v => String(v ?? ''))
        : opts.rows.slice(0, 20).map(row => String(row?.[index] ?? ''))
    return {
      selector: raw.selector || raw.absSelector || '',
      values,
      attribute: raw.attribute,
    }
  }

  let nextRows: string[][]
  if (sameLoop) {
    if (opts.existingRows.length === 0 || opts.rows.length < opts.existingRows.length) return null
    rawFields.forEach((raw, rawIndex) => {
      const fieldKind: SelectorKind = raw.selectorType === 'xpath' ? 'xpath' : 'css'
      const relative = stripScopePrefix(raw.selector)
      added.push(
        buildAppendedField(raw, {
          id: nextId(),
          name: nextAppendedFieldName(
            [...existingFields, ...added],
            raw.name,
            pickFieldExtractType(raw),
            nameContextFor(raw, rawIndex),
            lang
          ),
          selectorKind: fieldKind,
          useRelative: true,
          relativeSelector: relative,
          absSelector: relative,
          frameChain: cleanFrameChain(raw.frameChain) ?? loopFrameChain,
        })
      )
    })
    nextRows = opts.existingRows.map((row, index) => [...row, ...opts.rows[index]!.slice(0, rawFields.length)])
  } else if (opts.matched === 1) {
    const absolute = rawFields.map(raw => {
      const fieldKind: SelectorKind = raw.selectorType === 'xpath' ? 'xpath' : 'css'
      return combineScopeSelector(rawItemSel, itemKind, raw.selector, fieldKind)
    })
    if (absolute.some(sel => !sel)) return null
    const values = opts.rows[0] ?? []
    if (values.length < rawFields.length) return null
    rawFields.forEach((raw, index) => {
      const abs = absolute[index]!
      added.push(
        buildAppendedField(raw, {
          id: nextId(),
          name: nextAppendedFieldName(
            [...existingFields, ...added],
            raw.name,
            pickFieldExtractType(raw),
            nameContextFor(raw, index),
            lang
          ),
          selectorKind: abs.kind,
          useRelative: false,
          relativeSelector: stripScopePrefix(raw.selector),
          absSelector: abs.value,
          frameChain: cleanFrameChain(raw.frameChain) ?? loopFrameChain,
        })
      )
    })
    const pickedValues = values.slice(0, rawFields.length)
    nextRows = opts.existingRows.length
      ? opts.existingRows.map(row => [...row, ...pickedValues])
      : [pickedValues]
  } else if (
    opts.loopRelativeFields?.length === rawFields.length &&
    opts.loopRelativeFields.every(
      meta => meta && typeof meta.relativeSelector === 'string' && meta.relativeSelector.trim().length > 0
    )
  ) {
    const metas = opts.loopRelativeFields as Array<{
      relativeSelector: string
      values?: readonly string[]
    }>
    rawFields.forEach((raw, index) => {
      const rel = metas[index]!.relativeSelector.trim()
      added.push(
        buildAppendedField(raw, {
          id: nextId(),
          name: nextAppendedFieldName(
            [...existingFields, ...added],
            raw.name,
            pickFieldExtractType(raw),
            nameContextFor(raw, index),
            lang
          ),
          selectorKind: 'xpath',
          useRelative: true,
          relativeSelector: rel,
          absSelector: rel,
          frameChain: cleanFrameChain(raw.frameChain) ?? loopFrameChain,
        })
      )
    })
    nextRows = opts.existingRows.length
      ? opts.existingRows.map((row, index) => [
          ...row,
          ...metas.map(meta => String(meta.values?.[index] ?? '')),
        ])
      : (metas[0]!.values ?? []).map((_, index) =>
          metas.map(meta => String(meta.values?.[index] ?? ''))
        )
  } else {
    // Fallback when no DOM-relative path is available (reopened picker or a
    // second list outside the loop): keep the existing loop and append a
    // page-absolute column instead of replacing earlier fields.
    const absolute = rawFields.map(raw => {
      const fieldKind: SelectorKind = raw.selectorType === 'xpath' ? 'xpath' : 'css'
      return combineScopeSelector(rawItemSel, itemKind, raw.selector, fieldKind)
    })
    if (absolute.some(sel => !sel)) return null
    const values = opts.rows[0] ?? []
    if (values.length < rawFields.length) return null
    rawFields.forEach((raw, index) => {
      const abs = absolute[index]!
      added.push(
        buildAppendedField(raw, {
          id: nextId(),
          name: nextAppendedFieldName(
            [...existingFields, ...added],
            raw.name,
            pickFieldExtractType(raw),
            nameContextFor(raw, index),
            lang
          ),
          selectorKind: abs.kind,
          useRelative: false,
          relativeSelector: stripScopePrefix(raw.selector),
          absSelector: abs.value,
          frameChain: cleanFrameChain(raw.frameChain) ?? loopFrameChain,
        })
      )
    })
    const pickedValues = values.slice(0, rawFields.length)
    nextRows = opts.existingRows.length
      ? opts.existingRows.map(row => [...row, ...pickedValues])
      : [pickedValues]
  }

  if (added.length === 0) return null
  const nextDoc = structuredClone(baseDoc)
  if (!patchExtractFields(nextDoc.root.children, extract.id, [...structuredClone(existingFields), ...added])) {
    return null
  }
  return { doc: nextDoc, rows: nextRows, names: added.map(f => f.name) }
}

export function openEmbeddedWebViewForUrl(url: string): void {
  window.dispatchEvent(
    new CustomEvent('opensilk:open-webview-url', {
      detail: { url: url.trim(), returnToFlow: true },
    })
  )
}

export function useLiveWebPickBridge(args: {
  getDoc: () => WorkflowDocV2
  onApplied: (nextDoc: WorkflowDocV2, sample: FlowSample) => void
  onError: (msg: string) => void
}): void {
  useEffect(() => {
    const handler = (ev: Event) => {
      const detail = (ev as CustomEvent<WebViewPickPayload>).detail
      if (!detail || !detail.sourceUrl) return
      try {
        const res = pickedSelectionToFlowV2(detail, args.getDoc())
        args.onApplied(res.doc, res.sample)
      } catch (e) {
        args.onError(e instanceof Error ? e.message : String(e))
      }
    }
    window.addEventListener('opensilk:apply-webview-pick', handler)
    return () => window.removeEventListener('opensilk:apply-webview-pick', handler)
  }, [])
}

export async function persistTaskRecordToSqlite(
  invokeHost: ((cmd: string, args?: Record<string, unknown>) => Promise<unknown>) | undefined,
  curTask: FlowTaskRecord | undefined,
  doc: WorkflowDocV2,
  fieldNames: string[],
  requireReceipt = false
): Promise<void> {
  if (!invokeHost || !curTask) { if(requireReceipt)throw Error('task-store-unavailable');return }
  try {
    const receipt=await invokeHost('flow_v2_m1_store', {
      op: 'save_task',
      payload: {
        id: curTask.id,
        name: doc.name,
        group: curTask.group,
        urls: curTask.urls,
        urlSource: curTask.urlSource,
        workflow: doc,
        fields: fieldNames,
        settings: curTask.settings,
        status: 'ready',
      },
    })
    if(requireReceipt){const r=receipt as {ok?:unknown;id?:unknown;updatedAt?:unknown}|null
      if(!r||r.ok!==true||r.id!==curTask.id||typeof r.updatedAt!=='string'||!r.updatedAt.trim())throw Error('unconfirmed-task-write')}
  } catch (e) {
    if(requireReceipt)throw e
    // Legacy offline preview does not require a durable receipt.
  }
}
