import {ordinaryAddress} from './ordinary-task-projection'
import { validateDocV2 } from './dsl'
import type { ActionNode, ExtractField, WorkflowDocV2 } from './dsl'
import type { SmartRecognitionCandidate } from './smart-xpath-stability'

/**
 * FR-FLOW-08 / FR-FIELD-07:
 * Attaches a Level-2 detail page subflow inside the active list loop using `linkFieldName`
 * (e.g. `标题链接`) so each list item navigates to its detail page and enriches the row.
 */
export function attachDetailSubflowToWorkflow(
  baseDoc: WorkflowDocV2,
  linkFieldName: string,
  customDetailFields?: ExtractField[]
): WorkflowDocV2 {
  const checked = validateDocV2(baseDoc)
  const fields: ExtractField[] =
    customDetailFields && customDetailFields.length > 0
      ? customDetailFields
      : ordinaryAddress(checked.root.url)
      ? [{id:'f_detail_title',name:'详情标题',extractType:'ExtractPageTitle',selectorKind:'css',useRelative:false,relativeSelector:'',absSelector:'',cleaners:[]}]
      : [
          {
            id: 'f_detail_title',
            name: '详情标题',
            extractType: 'ExtractText',
            selectorKind: 'css',
            useRelative: false,
            relativeSelector: '',
            absSelector: 'h1, .detail-title',
            cleaners: [{ type: 'Trim' }],
          },
          {
            id: 'f_detail_price',
            name: '详情价格',
            extractType: 'ExtractText',
            selectorKind: 'css',
            useRelative: false,
            relativeSelector: '',
            absSelector: '.detail-price, .price',
            cleaners: [{ type: 'Trim' }],
          },
          {
            id: 'f_detail_desc',
            name: '详情描述',
            extractType: 'ExtractText',
            selectorKind: 'css',
            useRelative: false,
            relativeSelector: '',
            absSelector: '.detail-desc, .desc, .description, [class*="desc"], [class*="summary"]',
            useBackup: true,
            backupAbsSelector: 'main p, article p, p',
            cleaners: [{ type: 'Trim' }],
          },
          {
            id: 'f_detail_url',
            name: '详情网址',
            extractType: 'ExtractPageURL',
            selectorKind: 'css',
            useRelative: false,
            relativeSelector: '',
            absSelector: 'body',
            cleaners: [],
          },
        ]

  const detailSubflow: ActionNode = {
    id: 'step_nav_detail',
    type: 'navigate',
    name: `打开下一级详情页 (${linkFieldName})`,
    url: checked.root.url,
    useLoopUrl: true,
    loopUrlField: linkFieldName,
    openInNewTab: true,
    timeoutSec: checked.settings.timeoutSec,
    blockPopup: true,
    children: [
      {
        id: 'step_extract_detail',
        type: 'extract_data',
        name: '提取详情页数据',
        useLoopItem: false,
        mergeWithParentRow: true,
        fields,
        triggers: [],
      },
    ],
  }

  let attached = false
  const walkAttach = (node: ActionNode): ActionNode => {
    if (node.type === 'loop') {
      if (
        !attached &&
        (node.loopType === 'VariableItemList' || node.loopType === 'FixedItemList') &&
        node.children.some(c => c.type === 'extract_data')
      ) {
        attached = true
        const filtered = node.children.filter(c => c.id !== 'step_nav_detail')
        return { ...node, children: [...filtered, detailSubflow] }
      }
      return { ...node, children: node.children.map(walkAttach) }
    }
    if (node.type === 'navigate') {
      return { ...node, children: node.children.map(walkAttach) }
    }
    if (node.type === 'condition') {
      return {
        ...node,
        branches: node.branches.map(b => ({ ...b, children: b.children.map(walkAttach) })),
      }
    }
    return node
  }

  const nextRoot = walkAttach(checked.root) as WorkflowDocV2['root']
  if (!attached) {
    nextRoot.children = [...nextRoot.children.filter(c => c.id !== 'step_nav_detail'), detailSubflow]
  }
  return validateDocV2({ ...checked, root: nextRoot })
}

/**
 * Attaches an Octoparse-style per-item mouse step to the picked list loop:
 * `click` clicks the picked link element, `hover` moves the mouse onto it.
 */
export function attachLoopInteractionToWorkflow(
  baseDoc: WorkflowDocV2,
  fieldName: string,
  action: 'click' | 'hover'
): WorkflowDocV2 {
  const checked = validateDocV2(baseDoc)
  const stepId = action === 'click' ? 'step_click_picked' : 'step_hover_picked'
  let attached = false
  let targetLocator: { kind: 'css' | 'xpath'; value: string } = { kind: 'css', value: ':scope' }

  const buildStep = (): ActionNode => {
    if (action === 'click') {
      return {
        id: stepId,
        type: 'click',
        name: `点击该链接 (${fieldName})`,
        useLoopItem: true,
        locator: targetLocator,
        waitBeforeSec: 0.5,
      }
    }
    return {
      id: stepId,
      type: 'mouse_over',
      name: `移动到元素上 (${fieldName})`,
      locator: targetLocator,
      waitBeforeSec: 0.5,
    }
  }

  const walkAttach = (node: ActionNode): ActionNode => {
    if (node.type === 'navigate') {
      return { ...node, children: node.children.map(walkAttach) }
    }
    if (node.type === 'condition') {
      return {
        ...node,
        branches: node.branches.map(b => ({ ...b, children: b.children.map(walkAttach) })),
      }
    }
    if (node.type === 'loop' && !attached) {
      const extract = node.children.find(c => c.type === 'extract_data')
      if (extract && extract.type === 'extract_data') {
        const field = extract.fields.find(f => f.name === fieldName)
        if (field) {
          targetLocator = {
            kind: field.selectorKind,
            value: field.relativeSelector || field.absSelector || ':scope',
          }
        }
        attached = true
        const filtered = node.children.filter(c => c.id !== stepId)
        return { ...node, children: [...filtered, buildStep()] }
      }
    }
    if (node.type === 'loop') {
      return { ...node, children: node.children.map(walkAttach) }
    }
    return node
  }

  const nextRoot = walkAttach(checked.root) as WorkflowDocV2['root']
  if (!attached) {
    nextRoot.children = [...nextRoot.children.filter(c => c.id !== stepId), buildStep()]
  }
  return validateDocV2({ ...checked, root: nextRoot })
}

/**
 * Clean-room parity for smart-hint p4(parent, child):
 * Inserts child node BEFORE the first Click child inside parent loop so inner loops/extracts
 * execute completely before parent advances pagination / load-more.
 */
export function spliceBeforeClickP4(parent: ActionNode, child: ActionNode): ActionNode {
  if (parent.type !== 'loop' && parent.type !== 'navigate') return parent
  const nextChildren = [...parent.children]
  const clickIdx = nextChildren.findIndex(c => c.type === 'click')
  if (clickIdx >= 0) {
    nextChildren.splice(clickIdx, 0, child)
  } else {
    nextChildren.push(child)
  }
  return { ...parent, children: nextChildren }
}

export type SmartAnalysisC4Input = {
  baseDoc: WorkflowDocV2
  url: string
  candidate: SmartRecognitionCandidate
  pagination?: {
    enabled: boolean
    xpath: string
    selectorKind?: 'xpath' | 'css'
    isAjax?: boolean
    maxPages?: number
  }
  loadMore?: {
    enabled: boolean
    xpath: string
    selectorKind?: 'xpath' | 'css'
    loadCount?: number
  }
  scroll?: {
    enabled: boolean
    scrollTimes: number
    scrollMode?: 'bottom' | 'screen'
    intervalMs?: number
    stopWhenUnchanged?: boolean
  }
  detailLinkField?: string
  detailOnlyFields?: ExtractField[]
}

/**
 * Clean-room parity for smart-hint c4 -> R4 / V4 / b4 / $4 / E4 / L4 -> p4 chain:
 * Supports simultaneous multi-loop nesting in fixed order:
 *   Pagination (R4) -> LoadMore (V4) -> ScrollWeb (b4, only when no active LoadMore) -> List ($4) -> Detail (L4)
 * with every inner loop spliced BEFORE its parent's Click action via p4.
 */
export function assembleWorkflowChainC4(input: SmartAnalysisC4Input): WorkflowDocV2 {
  const checked = validateDocV2(input.baseDoc)

  // E4: Detail-only page mode
  if (input.detailOnlyFields && input.detailOnlyFields.length > 0) {
    return validateDocV2({
      ...checked,
      root: {
        ...checked.root,
        url: input.url,
        children: [
          {
            id: 'step_extract_detail_e4',
            type: 'extract_data',
            name: '提取详情页数据',
            useLoopItem: false,
            fields: input.detailOnlyFields,
            triggers: [],
          },
          { id: 'step_complete_c4', type: 'complete', name: '结束' },
        ],
      },
    })
  }

  const chain: ActionNode[] = []

  // R4: NextPage pagination loop
  if (input.pagination?.enabled && input.pagination.xpath.trim()) {
    const kind = input.pagination.selectorKind ?? (input.pagination.xpath.startsWith('/') ? 'xpath' : 'css')
    chain.push({
      id: 'step_loop_r4_nextpage',
      type: 'loop',
      name: '循环翻页',
      loopType: 'FixedItem',
      locator: { kind, value: input.pagination.xpath.trim() },
      maxIterations: input.pagination.maxPages ?? 20,
      paginationMode: 'smart',
      waitBeforeSec: 3,
      children: [
        {
          id: 'step_click_r4_next',
          type: 'click',
          name: '点击翻页',
          useLoopItem: true,
          locator: { kind, value: input.pagination.xpath.trim() },
          ajaxLoad: Boolean(input.pagination.isAjax),
          ajaxTimeoutSec: input.pagination.isAjax ? 8 : 5,
        },
      ],
    })
  }

  // V4: LoadMore loop
  const hasLoadMore = Boolean(input.loadMore?.enabled && input.loadMore.xpath.trim())
  if (hasLoadMore && input.loadMore) {
    const kind = input.loadMore.selectorKind ?? (input.loadMore.xpath.startsWith('/') ? 'xpath' : 'css')
    chain.push({
      id: 'step_loop_v4_loadmore',
      type: 'loop',
      name: '循环点击加载更多',
      loopType: 'FixedItem',
      locator: { kind, value: input.loadMore.xpath.trim() },
      maxIterations: input.loadMore.loadCount ?? 10,
      paginationMode: 'smart',
      waitBeforeSec: 3,
      children: [
        {
          id: 'step_click_v4_more',
          type: 'click',
          name: '点击加载更多',
          useLoopItem: true,
          locator: { kind, value: input.loadMore.xpath.trim() },
          ajaxLoad: true,
          ajaxTimeoutSec: 8,
        },
      ],
    })
  }

  // b4: ScrollWeb loop (only when ScrollTimes > 0 AND no active LoadMore loop)
  if (!hasLoadMore && input.scroll?.enabled && input.scroll.scrollTimes > 0) {
    chain.push({
      id: 'step_loop_b4_scroll',
      type: 'loop',
      name: '滚动网页',
      loopType: 'ScrollWeb',
      scrollMode: input.scroll.scrollMode ?? 'bottom',
      scrollCount: input.scroll.scrollTimes,
      intervalMs: input.scroll.intervalMs ?? 800,
      stopWhenUnchanged: input.scroll.stopWhenUnchanged ?? true,
      dedupOnScroll: true,
      children: [],
    })
  }

  // $4: VariableItemList loop + ExtractData
  const fields: ExtractField[] = input.candidate.fields.map((f, idx) => ({
    id: `f_c4_${idx + 1}`,
    name: f.name,
    extractType: f.extractType,
    selectorKind: 'xpath',
    useRelative: true,
    relativeSelector: f.relativeXPath || '.',
    absSelector: f.relativeXPath || '.',
    cleaners: [{ type: 'Trim' }],
  }))

  const listLoop: ActionNode = {
    id: 'step_loop_s4_list',
    type: 'loop',
    name: '循环列表',
    loopType: 'VariableItemList',
    locator: {
      kind: 'xpath',
      value: input.candidate.listXPath || input.candidate.listCss,
    },
    maxIterations: 500,
    waitBeforeSec: 2,
    children: [
      {
        id: 'step_extract_s4_list',
        type: 'extract_data',
        name: '提取列表数据',
        useLoopItem: true,
        fields,
        triggers: [],
      },
    ],
  }

  // Nest right-to-left using p4 so every inner loop is spliced BEFORE parent's Click node
  let nested: ActionNode = listLoop
  for (let i = chain.length - 1; i >= 0; i--) {
    nested = spliceBeforeClickP4(chain[i]!, nested)
  }

  let assembled = validateDocV2({
    ...checked,
    root: {
      ...checked.root,
      url: input.url,
      children: [nested, { id: 'step_complete_c4', type: 'complete', name: '结束' }],
    },
  })

  // L4: Optional Level-2 detail page navigation attached inside list loop
  if (input.detailLinkField) {
    assembled = attachDetailSubflowToWorkflow(assembled, input.detailLinkField)
  }
  return assembled
}

/**
 * Evaluates SmartProxy list admission gate:
 * data.length > 0 && data[0].length > 1 && fullColRate > 0.27 && existingTotal < 5
 */
export function passesListAdmissionGate(
  columnsData: readonly (readonly string[])[],
  existingCandidateCount: number
): { accepted: boolean; fullColRate: number; rowCount: number } {
  if (columnsData.length === 0) {
    return { accepted: false, fullColRate: 0, rowCount: 0 }
  }
  const rowCount = columnsData[0]?.length ?? 0
  if (rowCount <= 1) {
    return { accepted: false, fullColRate: 0, rowCount }
  }
  let filled = 0
  let total = 0
  for (const col of columnsData) {
    for (let r = 0; r < rowCount; r++) {
      total++
      if (String(col[r] ?? '').trim() !== '') filled++
    }
  }
  const fullColRate = total > 0 ? filled / total : 0
  const accepted = fullColRate > 0.27 && existingCandidateCount < 5
  return { accepted, fullColRate, rowCount }
}

/**
 * Evaluates SmartProxy iframe switch condition:
 * areaRatio > 0.4 || (widthRatio > 0.5 && heightRatio > 0.45)
 */
export function shouldSwitchToIframe(
  iframeW: number,
  iframeH: number,
  docW: number,
  docH: number
): boolean {
  if (iframeW <= 0 || iframeH <= 0 || docW <= 0 || docH <= 0) return false
  const wRatio = iframeW / docW
  const hRatio = iframeH / docH
  const areaRatio = (iframeW * iframeH) / (docW * docH)
  return areaRatio > 0.4 || (wRatio > 0.5 && hRatio > 0.45)
}
