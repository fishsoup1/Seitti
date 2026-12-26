import {
  cloneNodeWithFreshIds,
  insertNodeInContainer,
  mapNodeTree,
} from './dsl'
import type {
  ActionNode,
  CleanerOp,
  CleanerType,
  ExtractDataNode,
  ExtractField,
  WorkflowDocV2,
} from './dsl'
import type { HealedSelectorHint } from './offline-eval'
import { captureElementFingerprint } from './smart-xpath'
import type { OverlayDetection } from './smart-xpath'
import type { ExportFormatV2 } from './async-runner'

export type InsertStepKind =
  | 'list'
  | 'fixed_list'
  | 'pager'
  | 'scroll'
  | 'url_list'
  | 'text_list'
  | 'extract_data'
  | 'click'
  | 'enter_text'
  | 'mouse_over'
  | 'switch_combo'
  | 'condition'
  | 'back_page'
  | 'break_loop'
  | 'dismiss_overlay'
  | 'manual_pause'
  | 'complete'

export const NODE_TYPE_LABEL: Record<ActionNode['type'], string> = {
  navigate: '导航',
  loop: '循环',
  extract_data: '提取',
  click: '点击',
  enter_text: '输入',
  mouse_over: '悬停',
  switch_combo: '下拉',
  condition: '条件',
  back_page: '返回',
  break_loop: '跳出',
  complete: '结束',
  manual_pause: '人工暂停',
  dismiss_overlay: '关弹窗',
  network_tap: '接口监听',
  extract_api_tap: '接口提取',
}

export const EXPORT_FORMAT_LIST: ReadonlyArray<{ format: ExportFormatV2; label: string }> = [
  { format: 'Csv', label: 'CSV' },
  { format: 'Json', label: 'JSON' },
  { format: 'Jsonl', label: 'JSONL' },
  { format: 'Markdown', label: 'Markdown (.md)' },
  { format: 'Html', label: 'HTML' },
  { format: 'Xlsx', label: 'Excel (.xlsx)' },
  { format: 'Sqlite', label: 'SQLite (.sqlite)' },
]

export function errMsg(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 320)
}

export function uid(prefix: string): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().slice(0, 8)
      : String(Math.floor(Math.random() * 1e8))
  return `${prefix}_${rand}`
}

export function createStepNode(insertKind: InsertStepKind, sampleUrl: string): ActionNode {
  if (insertKind === 'list') {
    return {
      id: uid('loop'),
      type: 'loop',
      name: '循环列表',
      loopType: 'VariableItemList',
      maxIterations: 50,
      locator: { kind: 'css', value: 'ul.book-grid > li.book-card' },
      children: [
        {
          id: uid('ext'),
          type: 'extract_data',
          name: '提取字段',
          useLoopItem: true,
          fields: [
            {
              id: uid('f'),
              name: '内容',
              extractType: 'ExtractText',
              selectorKind: 'css',
              useRelative: true,
              relativeSelector: ':scope',
              absSelector: 'ul.book-grid > li.book-card',
              cleaners: [{ type: 'Trim' }],
            },
          ],
          triggers: [],
        },
      ],
    }
  }
  if (insertKind === 'fixed_list') {
    return {
      id: uid('floop'),
      type: 'loop',
      name: '固定元素列表',
      loopType: 'FixedItemList',
      maxIterations: 50,
      locator: { kind: 'css', value: 'table tbody tr' },
      children: [],
    }
  }
  if (insertKind === 'pager') {
    return {
      id: uid('pager'),
      type: 'loop',
      name: '循环翻页',
      loopType: 'FixedItem',
      maxIterations: 5,
      paginationMode: 'smart',
      locator: { kind: 'css', value: 'nav.pager a.next' },
      children: [],
    }
  }
  if (insertKind === 'scroll') {
    return {
      id: uid('scroll'),
      type: 'loop',
      name: '滚动网页',
      loopType: 'ScrollWeb',
      scrollMode: 'bottom',
      scrollCount: 2,
      intervalMs: 600,
      stopWhenUnchanged: true,
      children: [],
    }
  }
  if (insertKind === 'url_list') {
    return {
      id: uid('uloop'),
      type: 'loop',
      name: '网址列表循环',
      loopType: 'URLList',
      items: [sampleUrl],
      maxIterations: 50,
      children: [],
    }
  }
  if (insertKind === 'text_list') {
    return {
      id: uid('tloop'),
      type: 'loop',
      name: '文本列表循环',
      loopType: 'TextList',
      items: ['关键词A', '关键词B'],
      maxIterations: 50,
      children: [],
    }
  }
  if (insertKind === 'extract_data') {
    return {
      id: uid('ext'),
      type: 'extract_data',
      name: '提取数据',
      useLoopItem: true,
      fields: [
        {
          id: uid('f'),
          name: '字段_1',
          extractType: 'ExtractText',
          selectorKind: 'css',
          useRelative: true,
          relativeSelector: ':scope',
          absSelector: 'body',
          cleaners: [{ type: 'Trim' }],
        },
      ],
      triggers: [],
    }
  }
  if (insertKind === 'click') {
    return {
      id: uid('clk'),
      type: 'click',
      name: '点击元素',
      locator: { kind: 'css', value: 'a.next' },
      ajaxLoad: true,
      ajaxTimeoutSec: 4,
    }
  }
  if (insertKind === 'enter_text') {
    return {
      id: uid('inp'),
      type: 'enter_text',
      name: '输入检索词',
      locator: { kind: 'css', value: 'input[type="search"], #search-input' },
      text: 'Rust',
      pressEnter: false,
    }
  }
  if (insertKind === 'mouse_over') {
    return {
      id: uid('hov'),
      type: 'mouse_over',
      name: '鼠标悬停',
      locator: { kind: 'css', value: '#hover-card' },
    }
  }
  if (insertKind === 'switch_combo') {
    return {
      id: uid('sel'),
      type: 'switch_combo',
      name: '切换下拉选项',
      locator: { kind: 'css', value: '#category-select' },
      optionValue: 'tech',
    }
  }
  if (insertKind === 'condition') {
    return {
      id: uid('cond'),
      type: 'condition',
      name: '条件判断分支',
      branches: [
        { id: uid('br_yes'), name: '命中条件', mode: 'contains_text', text: '数据已就绪', children: [] },
        { id: uid('br_no'), name: '兜底分支', mode: 'always', children: [] },
      ],
    }
  }
  if (insertKind === 'back_page') {
    return { id: uid('back'), type: 'back_page', name: '返回上一页' }
  }
  if (insertKind === 'break_loop') {
    return { id: uid('brk'), type: 'break_loop', name: '跳出当前循环' }
  }
  if (insertKind === 'complete') {
    return { id: uid('done'), type: 'complete', name: '结束流程' }
  }
  if (insertKind === 'dismiss_overlay') {
    return {
      id: uid('ov'),
      type: 'dismiss_overlay',
      name: '关闭弹窗遮罩',
      closeSelectors: ['button[aria-label*="关闭"]', 'button.cookie-close', '.modal-close'],
    }
  }
  return {
    id: uid('pause'),
    type: 'manual_pause',
    name: '人工登录介入暂停',
    note: '遇到需要登录或人工验证时暂停，手动完成后继续',
  }
}

export function insertStepIntoDoc(
  doc: WorkflowDocV2,
  selectedNode: ActionNode,
  insertKind: InsertStepKind,
  sampleUrl: string
): { doc: WorkflowDocV2; node: ActionNode } {
  const containerId =
    selectedNode.type === 'navigate' || selectedNode.type === 'loop' || selectedNode.type === 'condition'
      ? selectedNode.id
      : doc.root.id
  const node = createStepNode(insertKind, sampleUrl)
  const nextRoot = insertNodeInContainer(doc.root, containerId, node) as WorkflowDocV2['root']
  return { doc: { ...doc, root: nextRoot }, node }
}

export function pasteNodeIntoDoc(
  doc: WorkflowDocV2,
  selectedNode: ActionNode,
  clipboardNode: ActionNode
): { doc: WorkflowDocV2; node: ActionNode } {
  const containerId =
    selectedNode.type === 'navigate' || selectedNode.type === 'loop' || selectedNode.type === 'condition'
      ? selectedNode.id
      : doc.root.id
  const cloned = cloneNodeWithFreshIds(clipboardNode, 'paste')
  const nextRoot = insertNodeInContainer(doc.root, containerId, cloned) as WorkflowDocV2['root']
  return { doc: { ...doc, root: nextRoot }, node: cloned }
}

export function prependOverlayAction(
  doc: WorkflowDocV2,
  ov: OverlayDetection
): { doc: WorkflowDocV2; node: ActionNode; note: string } {
  if (ov.kind === 'human_gate_notice') {
    const pauseNode: ActionNode = {
      id: uid('pause'),
      type: 'manual_pause',
      name: '人工校验暂停点',
      note: '检测到人机校验层，请在可见窗口手动完成后继续采集',
    }
    return {
      doc: { ...doc, root: { ...doc.root, children: [pauseNode, ...doc.root.children] } },
      node: pauseNode,
      note: '已前置插入「人工校验暂停点」',
    }
  }
  const dismissNode: ActionNode = {
    id: uid('ov'),
    type: 'dismiss_overlay',
    name: '关闭弹窗遮罩',
    closeSelectors: ov.closeSelector ? [ov.closeSelector] : [ov.overlaySelector],
  }
  return {
    doc: { ...doc, root: { ...doc.root, children: [dismissNode, ...doc.root.children] } },
    node: dismissNode,
    note: `已前置插入弹窗关闭动作（${ov.closeSelector ?? ov.overlaySelector}）`,
  }
}

export function applyHealedHintsToDoc(
  doc: WorkflowDocV2,
  hints: readonly HealedSelectorHint[]
): WorkflowDocV2 {
  let nextRoot: ActionNode = doc.root
  for (const h of hints) {
    nextRoot = mapNodeTree(nextRoot, h.nodeId, n => {
      if (n.type === 'extract_data' && h.fieldId) {
        return {
          ...n,
          fields: n.fields.map(f =>
            f.id === h.fieldId
              ? {
                  ...f,
                  relativeSelector: f.useRelative
                    ? h.suggestedRelativeSelector
                    : f.relativeSelector,
                  absSelector: h.suggestedAbsSelector,
                }
              : f
          ),
        }
      }
      if (n.type === 'loop' && !h.fieldId && n.locator) {
        return {
          ...n,
          locator: {
            ...n.locator,
            value: h.suggestedAbsSelector,
          },
        }
      }
      return n
    })
  }
  return { ...doc, root: nextRoot as WorkflowDocV2['root'] }
}

export function flattenLoopForExtract(
  node: ActionNode,
  extractId: string
): Extract<ActionNode, { type: 'loop' }> | null {
  if (node.type === 'loop') {
    if (node.children.some(c => c.id === extractId)) return node
    for (const ch of node.children) {
      const sub = flattenLoopForExtract(ch, extractId)
      if (sub) return sub
    }
  } else if (node.type === 'navigate') {
    for (const ch of node.children) {
      const sub = flattenLoopForExtract(ch, extractId)
      if (sub) return sub
    }
  }
  return null
}

export function captureFieldFingerprintInDoc(
  doc: WorkflowDocV2,
  primaryExtract: ExtractDataNode,
  fieldId: string,
  sampleHtml: string
): { ok: true; doc: WorkflowDocV2; fieldName: string } | { ok: false; error: string } {
  const targetField = primaryExtract.fields.find(f => f.id === fieldId)
  if (!targetField) return { ok: false, error: '未找到目标字段。' }
  try {
    const parsed = new DOMParser().parseFromString(sampleHtml, 'text/html')
    let scopeEl: Element | null = null
    if (targetField.useRelative) {
      const listLoop = flattenLoopForExtract(doc.root, primaryExtract.id)
      if (listLoop?.locator?.value) {
        scopeEl =
          listLoop.locator.kind === 'css'
            ? parsed.querySelector(listLoop.locator.value)
            : (parsed.evaluate(listLoop.locator.value, parsed, null, 9, null)
                .singleNodeValue as Element | null)
      }
    }
    const sel = (targetField.useRelative ? targetField.relativeSelector : targetField.absSelector).trim()
    let hit: Element | null = null
    if (sel === ':scope' || sel === '.') {
      hit = scopeEl
    } else if (targetField.selectorKind === 'css') {
      hit = (scopeEl ?? parsed).querySelector(sel)
    } else {
      const ctx: Node = scopeEl ?? parsed
      const expr =
        scopeEl && sel.startsWith('/') && !sel.startsWith('./') && !sel.startsWith('.//')
          ? '.' + sel
          : sel
      hit = parsed.evaluate(expr, ctx, null, 9, null).singleNodeValue as Element | null
    }
    if (!hit) {
      return { ok: false, error: `当前样本下选择器「${sel}」未命中元素，无法采集指纹。` }
    }
    const fp = captureElementFingerprint(hit, targetField.useRelative ? scopeEl : null)
    const nextRoot = mapNodeTree(doc.root, primaryExtract.id, n =>
      n.type === 'extract_data'
        ? {
            ...n,
            fields: n.fields.map(x =>
              x.id === fieldId ? { ...x, fingerprint: fp, adaptiveHeal: true } : x
            ),
          }
        : n
    ) as WorkflowDocV2['root']
    return { ok: true, doc: { ...doc, root: nextRoot }, fieldName: targetField.name }
  } catch (e) {
    return { ok: false, error: errMsg(e) }
  }
}

export function buildCleanerOp(type: CleanerType, arg: string): CleanerOp {
  if (type === 'Replace') return { type, find: arg || ' ', replace: '' }
  if (type === 'RegReplace') return { type, pattern: arg || '\\s+', replace: '' }
  if (type === 'RegMatch') return { type, pattern: arg || '[0-9]+\\.?[0-9]*' }
  if (type === 'AddPrefix') return { type, prefix: arg || '[前缀] ' }
  if (type === 'AddSuffix') return { type, suffix: arg || ' [后缀]' }
  if (type === 'FormatDateTime' || type === 'FormatTimestamp' || type === 'FormatTimeZone') {
    return { type, format: 'YYYY-MM-DD HH:mm:ss', offsetMinutes: 480 }
  }
  return { type }
}

export function addCleanerInDoc(
  doc: WorkflowDocV2,
  extractId: string,
  fieldId: string,
  type: CleanerType,
  arg: string
): WorkflowDocV2 {
  const op = buildCleanerOp(type, arg)
  const nextRoot = mapNodeTree(doc.root, extractId, n =>
    n.type === 'extract_data'
      ? {
          ...n,
          fields: n.fields.map(f =>
            f.id === fieldId ? { ...f, cleaners: [...f.cleaners, op] } : f
          ),
        }
      : n
  ) as WorkflowDocV2['root']
  return { ...doc, root: nextRoot }
}

export function clearCleanersInDoc(
  doc: WorkflowDocV2,
  extractId: string,
  fieldId: string
): WorkflowDocV2 {
  const nextRoot = mapNodeTree(doc.root, extractId, n =>
    n.type === 'extract_data'
      ? {
          ...n,
          fields: n.fields.map(f => (f.id === fieldId ? { ...f, cleaners: [] } : f)),
        }
      : n
  ) as WorkflowDocV2['root']
  return { ...doc, root: nextRoot }
}

export function addMetaFieldInDoc(
  doc: WorkflowDocV2,
  extractId: string,
  name: string,
  extractType: ExtractField['extractType'],
  fixedValue?: string
): WorkflowDocV2 {
  const nextField: ExtractField = {
    id: uid('meta'),
    name,
    extractType,
    fixedValue,
    selectorKind: 'css',
    useRelative: false,
    relativeSelector: '',
    absSelector: '',
    cleaners: [],
  }
  const nextRoot = mapNodeTree(doc.root, extractId, n =>
    n.type === 'extract_data' ? { ...n, fields: [...n.fields, nextField] } : n
  ) as WorkflowDocV2['root']
  return { ...doc, root: nextRoot }
}

export function addPickedFieldInDoc(
  doc: WorkflowDocV2,
  targetExt: ExtractDataNode,
  candCss: string,
  fieldName: string,
  relCss: string,
  extractType: 'ExtractText' | 'ExtractHref' | 'ExtractSrc'
): { doc: WorkflowDocV2; uniqueName: string } {
  const uniqueName = targetExt.fields.some(f => f.name === fieldName)
    ? `${fieldName}_${targetExt.fields.length + 1}`
    : fieldName
  const nextField: ExtractField = {
    id: uid('fld'),
    name: uniqueName,
    extractType,
    selectorKind: 'css',
    useRelative: true,
    relativeSelector: relCss,
    absSelector: `${candCss} ${relCss}`,
    cleaners: [{ type: 'Trim' }],
  }
  const nextRoot = mapNodeTree(doc.root, targetExt.id, n =>
    n.type === 'extract_data' ? { ...n, fields: [...n.fields, nextField] } : n
  ) as WorkflowDocV2['root']
  return { doc: { ...doc, root: nextRoot }, uniqueName }
}

export function applyCandidateListInDoc(
  doc: WorkflowDocV2,
  selectedNode: ActionNode,
  candCss: string
): WorkflowDocV2 {
  const targetLoop =
    selectedNode.type === 'loop' && selectedNode.loopType === 'VariableItemList'
      ? selectedNode.id
      : 'step_loop_items'
  const nextRoot = mapNodeTree(doc.root, targetLoop, n =>
    n.type === 'loop' ? { ...n, locator: { kind: 'css', value: candCss } } : n
  ) as WorkflowDocV2['root']
  return { ...doc, root: nextRoot }
}
