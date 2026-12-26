import type { ActionNode, ClickNode, ExtractDataNode, ExtractField, LoopNode, LoopType, PaginationMode, RetryConfig, SelectorKind, TriggerRule, WorkflowDocV2 } from './dsl'

import {copiedOutlineId} from './flow-tree-edit'
import {projectOrdinary} from './ordinary-task-projection'

export type WorkflowSummary = {
  url: string
  loopSelector: string
  loopKind: SelectorKind
  fields: ExtractField[]
  paginationEnabled: boolean
  pagerClickId: string | null
  nextSelector: string
  nextKind: SelectorKind
  maxPages: number
  pagerMode: PaginationMode
  extractId: string
  stepName: string
  collectInLoop: boolean
  triggers: TriggerRule[]
}

export function preserveQueryUrl(activeUrl: string, sourceUrl: string): string {
  try {
    const active = new URL(activeUrl)
    const src = new URL(sourceUrl)
    if (active.origin === src.origin && active.pathname === src.pathname) {
      return active.href
    }
  } catch {
    // Fallback to sourceUrl
  }
  return sourceUrl
}

function isPaginationLoop(node: ActionNode): node is LoopNode {
  return (
    node.type === 'loop' &&
    (node.id === 'step_loop_page' || node.loopType === 'FixedItem')
  )
}

function findPrimaryExtract(nodes: ActionNode[]): ExtractDataNode | null {
  for (const node of nodes) {
    if (copiedOutlineId(node.id)) continue
    if (node.type === 'extract_data') return node
    if (node.type === 'loop' || node.type === 'navigate') {
      const found = findPrimaryExtract(node.children)
      if (found) return found
    } else if (node.type === 'condition') {
      for (const branch of node.branches) {
        const found = findPrimaryExtract(branch.children)
        if (found) return found
      }
    }
  }
  return null
}

function findPagerLoopIn(nodes: ActionNode[]): LoopNode | null {
  for (const node of nodes) {
    if (node.type === 'loop' || node.type === 'navigate') {
      if (isPaginationLoop(node)) return node
      const found = findPagerLoopIn(node.children)
      if (found) return found
    } else if (node.type === 'condition') {
      for (const branch of node.branches) {
        const found = findPagerLoopIn(branch.children)
        if (found) return found
      }
    }
  }
  return null
}

function findClickIn(nodes: ActionNode[]): ClickNode | null {
  let fallback: ClickNode | null = null
  for (const node of nodes) {
    if (node.type === 'click') {
      if (node.id === 'step_click_next' || node.useLoopItem) return node
      fallback ??= node
    } else if (node.type === 'loop' || node.type === 'navigate') {
      const found = findClickIn(node.children)
      if (found && (found.id === 'step_click_next' || found.useLoopItem)) return found
      fallback ??= found
    } else if (node.type === 'condition') {
      for (const branch of node.branches) {
        const found = findClickIn(branch.children)
        if (found && (found.id === 'step_click_next' || found.useLoopItem)) return found
        fallback ??= found
      }
    }
  }
  return fallback
}

function findListLoop(nodes: ActionNode[]): LoopNode | null {
  for (const node of nodes) {
    if (copiedOutlineId(node.id)) continue
    if (node.type === 'loop' && !isPaginationLoop(node)) return node
    if (node.type === 'loop' || node.type === 'navigate') {
      const found = findListLoop(node.children)
      if (found) return found
    } else if (node.type === 'condition') {
      for (const branch of node.branches) {
        const found = findListLoop(branch.children)
        if (found) return found
      }
    }
  }
  return null
}

// A draft may intentionally keep a sibling copy as a spare. It becomes editable only
// after it is the sole recognized ordinary list/extract pair, never while competing with the original.
export function soleOrdinaryReplacement(doc:WorkflowDocV2){
 if(doc.root.children.length!==1)return null
 const top=doc.root.children[0],list=top?.type==='loop'&&top.loopType==='FixedItem'?top.children[0]:top
 if(list?.type!=='loop'||list.loopType!=='VariableItemList'||list.children.length!==1)return null
 const extract=list.children[0];if(extract?.type!=='extract_data'||!copiedOutlineId(list.id)&&!copiedOutlineId(extract.id))return null
 try{projectOrdinary(doc)}
 catch{
  // A blank or duplicate display name can exist for a keystroke. Never use the
  // normalized copy for execution, output or persistence; it just keeps the form visible.
  if(!Array.isArray(extract.fields)||extract.fields.some(f=>typeof f?.name!=='string'))return null
  const names=extract.fields.map(f=>f.name.trim());if(names.every(Boolean)&&new Set(names).size===names.length)return null
  const probe=structuredClone(doc),a=probe.root.children[0],l=a?.type==='loop'&&a.loopType==='FixedItem'?a.children[0]:a
  if(l?.type!=='loop'||l.children[0]?.type!=='extract_data')return null
  l.children[0].fields.forEach((f,i)=>{f.name='字段'+(i+1)})
  try{projectOrdinary(probe)}catch{return null}
 }
 return {list,extract}
}
function primary(doc:WorkflowDocV2){const replacement=soleOrdinaryReplacement(doc);return {list:findListLoop(doc.root.children)??replacement?.list,extract:findPrimaryExtract(doc.root.children)??replacement?.extract}}

export function summarizeWorkflowDoc(doc: WorkflowDocV2): WorkflowSummary {
  const pagerLoop = findPagerLoopIn(doc.root.children)
  const lastPagerStep = pagerLoop?.children.at(-1)
  const pagerClick = findClickIn(doc.root.children)
  const {list:listLoop,extract}=primary(doc)

  const pagerLoc =
    pagerLoop?.locator ??
    (pagerClick && pagerClick.type === 'click' ? pagerClick.locator : undefined)

  return {
    url: doc.root.url ?? '',
    loopSelector: listLoop?.locator?.value ?? '',
    loopKind: listLoop?.locator?.kind ?? 'xpath',
    fields: extract ? extract.fields.map(f => ({ ...f })) : [],
    paginationEnabled: Boolean(pagerLoop && pagerLoc?.value),
    pagerClickId: lastPagerStep?.type === 'click' ? lastPagerStep.id : null,
    nextSelector: pagerLoc?.value ?? '',
    nextKind: pagerLoc?.kind ?? 'xpath',
    maxPages: pagerLoop?.maxIterations ?? 10,
    pagerMode: pagerLoop ? (pagerLoop.paginationMode === 'smart' ? 'smart' : 'fixed') : 'smart',
    extractId: extract?.id ?? '',
    stepName: extract?.name ?? '提取列表数据',
    collectInLoop: extract?.useLoopItem ?? true,
    triggers: extract ? extract.triggers.map(t => structuredClone(t)) : [],
  }
}

export function applyFieldEditsToDoc(doc: WorkflowDocV2, fields: ExtractField[]): WorkflowDocV2 {
  const cloned = structuredClone(doc)
  const replacement=soleOrdinaryReplacement(cloned);if(replacement){replacement.extract.fields=fields.map(f=>({...f}));return cloned}
  const patch = (nodes: ActionNode[]): boolean => {
    for (const node of nodes) {
      if (copiedOutlineId(node.id)) continue
      if (node.type === 'extract_data') {
        // Our generated detail action belongs to this same list. Keep its link bound to
        // the field identity, including when a user temporarily clears a name while typing.
        for(const child of nodes){
          if(child.type!=='navigate'||child.id!=='step_nav_detail'||!child.useLoopUrl)continue
          const matches=node.fields.filter(f=>f.name===child.loopUrlField)
          if(matches.length!==1)continue
          const next=fields.find(f=>f.id===matches[0]!.id)
          if(next)child.loopUrlField=next.name
        }
        node.fields = fields.map(f => ({ ...f }))
        return true
      }
      if (node.type === 'loop' || node.type === 'navigate') {
        if (patch(node.children)) return true
      } else if (node.type === 'condition') {
        for (const branch of node.branches) {
          if (patch(branch.children)) return true
        }
      }
    }
    return false
  }
  patch(cloned.root.children)
  return cloned
}

export function updateListLocator(
  doc: WorkflowDocV2,
  value: string,
  kind: SelectorKind
): WorkflowDocV2 {
  const cloned = structuredClone(doc)
  const list = primary(cloned).list
  if (list) list.locator = { kind: kind === 'xpath' ? 'xpath' : 'css', value }
  return cloned
}

function unwrapPagerAnywhere(nodes: ActionNode[]): ActionNode[] {
  const out: ActionNode[] = []
  for (const node of nodes) {
    if (node.type === 'loop' || node.type === 'navigate') {
      if (node.type === 'loop' && isPaginationLoop(node)) {
        const inner = node.children.filter(
          c => !(c.type === 'click' && (c.id === 'step_click_next' || c.useLoopItem))
        )
        out.push(...unwrapPagerAnywhere(inner))
        continue
      }
      out.push({ ...node, children: unwrapPagerAnywhere(node.children) })
    } else if (node.type === 'condition') {
      out.push({
        ...node,
        branches: node.branches.map(branch => ({
          ...branch,
          children: unwrapPagerAnywhere(branch.children),
        })),
      })
    } else {
      out.push(node)
    }
  }
  return out
}

export function unwrapPaginationChildren(children: ActionNode[]): ActionNode[] {
  return unwrapPagerAnywhere(children).map(c => structuredClone(c))
}

export function applyPaginationToDoc(
  doc: WorkflowDocV2,
  opts: { enabled: boolean; selector: string; kind: SelectorKind; maxPages: number; mode: PaginationMode }
): WorkflowDocV2 {
  const cloned = structuredClone(doc)
  const cleanSel = opts.selector.trim()
  if (!opts.enabled || !cleanSel) {
    cloned.root.children = unwrapPaginationChildren(cloned.root.children)
    return cloned
  }
  const kind: SelectorKind = opts.kind === 'xpath' ? 'xpath' : 'css'
  const clampedPages = Math.max(1, Math.round(Number(opts.maxPages) || 10))
  const mode: PaginationMode = opts.mode === 'smart' ? 'smart' : 'fixed'
  const pagerLoc = { kind, value: cleanSel }
  const existing = findPagerLoopIn(cloned.root.children)
  if (existing) {
    // Keep user-dragged order and nesting; only patch pagination parameters.
    existing.locator = pagerLoc
    existing.paginationMode = mode
    existing.maxIterations = clampedPages
    if (!findClickIn(cloned.root.children)) {
      existing.children.push({
        id: 'step_click_next',
        type: 'click',
        name: '点击翻页',
        useLoopItem: true,
        locator: pagerLoc,
        ajaxLoad: false,
      })
    }
    return cloned
  }
  const inner = unwrapPaginationChildren(cloned.root.children)
  cloned.root.children = [
    {
      id: 'step_loop_page',
      type: 'loop',
      name: '循环翻页',
      loopType: 'FixedItem',
      maxIterations: clampedPages,
      paginationMode: mode,
      locator: pagerLoc,
      children: [
        ...inner,
        {
          id: 'step_click_next',
          type: 'click',
          name: '点击翻页',
          useLoopItem: true,
          locator: pagerLoc,
          ajaxLoad: false,
        },
      ],
    },
  ]
  return cloned
}

export type EditorStepKey = 'open' | 'page' | 'list' | 'extract' | 'click'

export type StepSettingsSnapshot = {
  stepName: string
  collectInLoop: boolean
  triggers: TriggerRule[]
  waitBeforeSec: number
  retryEnabled: boolean
  retryMax: number
  retryIntervalSec: number
  navTimeoutSec: number
  navBlockPopup: boolean
  navWaitBeforeSec: number
  navWaitAfterSec: number
  disableImages: boolean
  pagerWaitBeforeSec: number
  pagerIntervalMs: number
  listLoopType: LoopType
  listMaxIterations: number
  listIntervalMs: number
  listDedupOnScroll: boolean
  listWaitBeforeSec: number
  clickSelector: string
  clickKind: SelectorKind
  clickUseLoopItem: boolean
  clickAjaxLoad: boolean
  clickAjaxTimeoutSec: number
  clickWaitBeforeSec: number
  clickRetryMax: number
  clickRetryIntervalSec: number
}

export type PagerConfigSnapshot = {
  enabled: boolean
  selector: string
  kind: SelectorKind
  maxPages: number
  mode: PaginationMode
}

const LOOP_TYPES: LoopType[] = ['FixedItem', 'FixedItemList', 'VariableItemList', 'URLList', 'TextList', 'ScrollWeb']

function clampNum(v: number, min: number, max: number, fallback: number): number {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function pagerLoopOf(doc: WorkflowDocV2): LoopNode | null {
  return findPagerLoopIn(doc.root.children)
}

function pagerClickOf(doc: WorkflowDocV2): ClickNode | null {
  const loop = pagerLoopOf(doc)
  const inside = loop ? findClickIn(loop.children) : null
  return inside ?? findClickIn(doc.root.children)
}

function retryOf(enabled: boolean, max: number, intervalSec: number): RetryConfig | undefined {
  const n = clampNum(max, 0, 10, 0)
  if (!enabled || n <= 0) return undefined
  return { maxRetry: n, intervalSec: clampNum(intervalSec, 0, 300, 1) }
}

/** Loads every step form from the DSL so the editor never keeps fake/unwired controls. */
export function readStepSettings(doc: WorkflowDocV2): StepSettingsSnapshot {
  const sum = summarizeWorkflowDoc(doc)
  const pager = pagerLoopOf(doc)
  const click = pagerClickOf(doc)
  const {list,extract}=primary(doc)
  const retry = extract?.retry
  return {
    stepName: extract?.name ?? '提取列表数据',
    collectInLoop: extract?.useLoopItem ?? true,
    triggers: extract ? extract.triggers.map(t => structuredClone(t)) : [],
    waitBeforeSec: extract?.waitBeforeSec ?? 0,
    retryEnabled: Boolean(retry && retry.maxRetry > 0),
    retryMax: retry?.maxRetry ?? 0,
    retryIntervalSec: retry?.intervalSec ?? 1,
    navTimeoutSec: doc.root.timeoutSec ?? doc.settings.timeoutSec ?? 15,
    navBlockPopup: doc.root.blockPopup ?? true,
    navWaitBeforeSec: doc.root.waitBeforeSec ?? 0,
    navWaitAfterSec: Number.isInteger(doc.root.ordinaryWaitAfterSec) && (doc.root.ordinaryWaitAfterSec ?? 0) >= 1 && (doc.root.ordinaryWaitAfterSec ?? 0) <= 600 ? doc.root.ordinaryWaitAfterSec! : 0,
    disableImages: Boolean(doc.settings.disableImages),
    pagerWaitBeforeSec: pager?.waitBeforeSec ?? 0,
    pagerIntervalMs: pager?.intervalMs ?? 0,
    listLoopType: list?.loopType ?? 'VariableItemList',
    listMaxIterations: list?.maxIterations ?? 200,
    listIntervalMs: list?.intervalMs ?? 0,
    listDedupOnScroll: Boolean(list?.dedupOnScroll),
    listWaitBeforeSec: list?.waitBeforeSec ?? 0,
    clickSelector: click ? click.locator?.value ?? '' : sum.nextSelector,
    clickKind: click ? click.locator?.kind ?? 'xpath' : sum.nextKind,
    clickUseLoopItem: click?.useLoopItem ?? true,
    clickAjaxLoad: Boolean(click?.ajaxLoad),
    clickAjaxTimeoutSec: click?.ajaxTimeoutSec ?? 10,
    clickWaitBeforeSec: click?.waitBeforeSec ?? 0,
    clickRetryMax: click?.retry?.maxRetry ?? 0,
    clickRetryIntervalSec: click?.retry?.intervalSec ?? 1,
  }
}

/**
 * Applies all step forms onto the DSL in one pass. `applyPaginationToDoc` owns the
 * pager wrapper shape, then loop/click/extract/navigation settings are patched in place.
 */
export function applyAllStepSettings(
  doc: WorkflowDocV2,
  cfg: StepSettingsSnapshot,
  pager: PagerConfigSnapshot
): WorkflowDocV2 {
  let next = applyPaginationToDoc(doc, {
    enabled: pager.enabled,
    selector: pager.selector,
    kind: pager.kind,
    maxPages: pager.maxPages,
    mode: pager.mode,
  })

  next.root.timeoutSec = clampNum(cfg.navTimeoutSec, 1, 600, 15)
  next.root.blockPopup = Boolean(cfg.navBlockPopup)
  next.root.waitBeforeSec = clampNum(cfg.navWaitBeforeSec, 0, 600, 0) || undefined
  if (Number.isInteger(cfg.navWaitAfterSec) && cfg.navWaitAfterSec >= 1 && cfg.navWaitAfterSec <= 600) next.root.ordinaryWaitAfterSec = cfg.navWaitAfterSec
  else delete next.root.ordinaryWaitAfterSec
  next.settings = { ...next.settings, disableImages: Boolean(cfg.disableImages) }

  const pagerLoop = pagerLoopOf(next)
  if (pagerLoop) {
    pagerLoop.waitBeforeSec = clampNum(cfg.pagerWaitBeforeSec, 0, 600, 0) || undefined
    pagerLoop.intervalMs = clampNum(cfg.pagerIntervalMs, 0, 600000, 0) || undefined
    if (pager.enabled && pagerLoop.locator) {
      pagerLoop.locator = { ...pagerLoop.locator, kind: pager.kind, value: pager.selector.trim() }
    }
  }

  const click = pagerClickOf(next)
  if (click) {
    const sel = cfg.clickSelector.trim()
    if (sel) {
      if(click.locator?.kind!==cfg.clickKind||click.locator?.value!==sel) click.locator = {kind:cfg.clickKind,value:sel}
    } else if(pagerClickOf(doc)) delete click.locator // Never copy the outer loop's locator into an existing blank click step.
    click.useLoopItem = Boolean(cfg.clickUseLoopItem)
    click.ajaxLoad = Boolean(cfg.clickAjaxLoad)
    click.ajaxTimeoutSec = clampNum(cfg.clickAjaxTimeoutSec, 1, 600, 10)
    click.waitBeforeSec = clampNum(cfg.clickWaitBeforeSec, 0, 600, 0) || undefined
    const retry = retryOf(cfg.clickRetryMax > 0, cfg.clickRetryMax, cfg.clickRetryIntervalSec)
    click.retry = retry
  }

  const list = primary(next).list
  if (list) {
    list.loopType = LOOP_TYPES.includes(cfg.listLoopType) ? cfg.listLoopType : 'VariableItemList'
    list.maxIterations = clampNum(cfg.listMaxIterations, 1, 10000, 200)
    list.intervalMs = clampNum(cfg.listIntervalMs, 0, 600000, 0) || undefined
    list.dedupOnScroll = Boolean(cfg.listDedupOnScroll)
    list.waitBeforeSec = clampNum(cfg.listWaitBeforeSec, 0, 600, 0) || undefined
  }

  const extract = primary(next).extract
  if (extract) {
    extract.name = (cfg.stepName.trim() || '提取列表数据').slice(0, 60)
    extract.useLoopItem = Boolean(cfg.collectInLoop)
    extract.waitBeforeSec = clampNum(cfg.waitBeforeSec, 0, 600, 0) || undefined
    extract.retry = retryOf(cfg.retryEnabled, cfg.retryMax, cfg.retryIntervalSec)
    extract.triggers = cfg.triggers.map(t => structuredClone(t))
  }

  return next
}

export function makeTriggerRule(
  fields: ExtractField[],
  fieldName: string,
  op: TriggerRule['groups'][number]['conditions'][number]['op'],
  value: string,
  action: TriggerRule['action']
): TriggerRule {
  const base = (fields.find(f => f.name === fieldName)?.name ?? fields[0]?.name ?? '字段').trim() || '字段'
  const label = value.trim() ? `${base} ${op} ${value.trim()}` : `${base} ${op}`
  return {
    id: `trg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
    name: label.slice(0, 60),
    enabled: true,
    priority: 10,
    action,
    loopLevel: 0,
    groups: [{ conditions: [{ field: base, op, value: value.trim() }] }],
  }
}
