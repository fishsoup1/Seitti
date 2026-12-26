import { findNode, validateDocV2 } from './dsl'
import type {
  ActionNode,
  CleanerOp,
  EnginePolicy,
  ExtractField,
  ExtractType,
  FlowSample,
  SelectorKind,
  WorkflowDocV2,
} from './dsl'
import { evaluateOfflineSample } from './offline-eval'

export type ScopeContextData = {
  inputs?: Record<string, string>
  state?: Record<string, string>
  item?: Record<string, string>
  steps?: Record<string, { rows: Record<string, string>[]; first?: Record<string, string> }>
  loop?: { index: number; text: string }
}

export type SingleStepReplayReport = {
  nodeId: string
  nodeName: string
  nodeType: ActionNode['type']
  elapsedMs: number
  rows: Record<string, string>[]
  columns: string[]
  logs: string[]
}

const BLOCKED_SCOPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function safePathLookup(root: Record<string, unknown>, dotPath: string): string {
  const parts = dotPath
    .split('.')
    .map(s => s.trim())
    .filter(Boolean)
  let cur: unknown = root
  for (const p of parts) {
    if (BLOCKED_SCOPE_KEYS.has(p.toLowerCase())) return ''
    if (cur === null || cur === undefined || typeof cur !== 'object') return ''
    if (Array.isArray(cur)) {
      const idx = Number(p)
      cur = Number.isInteger(idx) && idx >= 0 ? cur[idx] : undefined
    } else {
      cur = (cur as Record<string, unknown>)[p]
    }
  }
  if (cur === null || cur === undefined) return ''
  if (typeof cur === 'string' || typeof cur === 'number' || typeof cur === 'boolean') {
    return String(cur)
  }
  return ''
}

/**
 * 1. Safe AST-style Template Expression Interpolator (`${inputs.x}`, `${item.col}`, `${steps.ext1.first.col}`, `${loop.index}`).
 *    Zero `eval` or `Function` constructor.
 */
export function interpolateScopeTemplate(template: string, scope: ScopeContextData): string {
  if (!template || !template.includes('${')) return template
  const rootObj: Record<string, unknown> = {
    inputs: scope.inputs ?? {},
    state: scope.state ?? {},
    item: scope.item ?? {},
    steps: scope.steps ?? {},
    loop: scope.loop ?? { index: 0, text: '' },
  }
  return template.replace(/\$\{\s*([a-zA-Z0-9_.\u4e00-\u9fff-]+)\s*\}/g, (_full, expr: string) => {
    const cleanExpr = expr.replace(/^\$/, '')
    return safePathLookup(rootObj, cleanExpr)
  })
}

/**
 * 2. Interactive Single-Step Replay (`replaySingleStep`):
 *    Isolates a target step (preserving its enclosing list/url loop boundary if nested)
 *    so editing Step N replays ONLY Step N in milliseconds without side-effect sinks.
 */
export function replaySingleStep(
  rawDoc: WorkflowDocV2,
  samples: readonly FlowSample[],
  targetNodeId: string,
  scopeInputs?: Record<string, string>
): SingleStepReplayReport {
  const checked = validateDocV2(rawDoc)
  const target = findNode(checked.root, targetNodeId)
  if (!target) {
    throw new Error(`找不到要单步重放的步骤：${targetNodeId}`)
  }

  const t0 = performance.now()

  // Find direct enclosing VariableItemList loop if target is an inner extract/action step
  function findEnclosingLoop(
    cur: ActionNode,
    goalId: string
  ): Extract<ActionNode, { type: 'loop' }> | null {
    if (cur.type === 'loop') {
      if (cur.children.some(c => c.id === goalId)) return cur
      for (const ch of cur.children) {
        const found = findEnclosingLoop(ch, goalId)
        if (found) return found
      }
    } else if (cur.type === 'navigate') {
      for (const ch of cur.children) {
        const found = findEnclosingLoop(ch, goalId)
        if (found) return found
      }
    } else if (cur.type === 'condition') {
      for (const br of cur.branches) {
        for (const ch of br.children) {
          const found = findEnclosingLoop(ch, goalId)
          if (found) return found
        }
      }
    }
    return null
  }

  let replayChildren: ActionNode[]
  if (target.id === checked.root.id) {
    replayChildren = checked.root.children
  } else {
    const parentLoop = findEnclosingLoop(checked.root, target.id)
    if (parentLoop && parentLoop.loopType === 'VariableItemList') {
      replayChildren = [
        {
          ...parentLoop,
          maxIterations: Math.min(10, parentLoop.maxIterations ?? 10),
          children: [target],
        },
      ]
    } else if (target.type === 'extract_data' || target.type === 'extract_api_tap' || target.type === 'loop') {
      replayChildren = [target]
    } else {
      // Non-extract action step: attach a dummy title probe so validateDocV2 passes
      replayChildren = [
        target,
        {
          id: 'step_replay_probe',
          type: 'extract_data',
          name: '单步状态快照',
          useLoopItem: false,
          triggers: [],
          fields: [
            {
              id: 'f_replay_url',
              name: '当前URL',
              extractType: 'ExtractPageURL',
              selectorKind: 'css',
              useRelative: false,
              relativeSelector: '',
              absSelector: 'body',
              cleaners: [],
            },
          ],
        },
      ]
    }
  }

  const startUrl = interpolateScopeTemplate(checked.root.url, { inputs: scopeInputs })
  const isolatedDoc: WorkflowDocV2 = {
    ...checked,
    settings: { ...checked.settings, dedupFields: [] },
    root: {
      ...checked.root,
      url: startUrl,
      children: replayChildren,
    },
  }

  const res = evaluateOfflineSample(isolatedDoc, samples, scopeInputs)
  const elapsedMs = Math.round((performance.now() - t0) * 100) / 100
  return {
    nodeId: target.id,
    nodeName: target.name,
    nodeType: target.type,
    elapsedMs,
    rows: res.rows,
    columns: res.columns,
    logs: res.logs,
  }
}

/**
 * 3. Bidirectional `FlowScript` Declarative Text DSL <-> `WorkflowDocV2` Compiler.
 */
function quoteStr(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function unquoteStr(raw: string): string {
  const t = raw.trim()
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  return t
}

function formatExtractMode(f: ExtractField): string {
  switch (f.extractType) {
    case 'ExtractHref':
      return 'href'
    case 'ExtractSrc':
      return 'src'
    case 'ExtractFitMarkdown':
      return 'fit_md'
    case 'ExtractCleanMarkdown':
      return 'clean_md'
    case 'ExtractPageURL':
      return 'page_url'
    case 'ExtractPageTitle':
      return 'page_title'
    case 'ExtractCustomizeField':
      return `attr(${f.attributeName ?? 'title'})`
    default:
      return 'text'
  }
}

function formatCleanersPipe(cleaners: readonly CleanerOp[]): string {
  if (!cleaners.length) return ''
  const parts = cleaners.map(c => {
    switch (c.type) {
      case 'Trim':
        return 'Trim'
      case 'HtmlDecode':
        return 'HtmlDecode'
      case 'RegMatch':
        return `RegMatch ${quoteStr(c.pattern ?? '')}`
      case 'RegReplace':
        return `RegReplace ${quoteStr(c.pattern ?? '')} -> ${quoteStr(c.replace ?? '')}`
      case 'Replace':
        return `Replace ${quoteStr(c.find ?? '')} -> ${quoteStr(c.replace ?? '')}`
      case 'AddPrefix':
        return `Prefix ${quoteStr(c.prefix ?? '')}`
      case 'AddSuffix':
        return `Suffix ${quoteStr(c.suffix ?? '')}`
      default:
        return c.type
    }
  })
  return ' | ' + parts.join(' | ')
}

export function compileToFlowScript(doc: WorkflowDocV2): string {
  const lines: string[] = []
  lines.push(`FLOW ${quoteStr(doc.name)} POLICY ${doc.enginePolicy}`)
  if (doc.settings.dedupFields.length > 0) {
    lines.push(`DEDUP ${doc.settings.dedupFields.map(quoteStr).join(', ')}`)
  }
  lines.push(`GOTO ${quoteStr(doc.root.url)}`)

  function emitNodes(nodes: readonly ActionNode[], indent: string): void {
    for (const n of nodes) {
      if (n.type === 'navigate') {
        lines.push(`${indent}GOTO ${quoteStr(n.url)}`)
        emitNodes(n.children, indent)
      } else if (n.type === 'network_tap') {
        lines.push(`${indent}TAP ${quoteStr(n.tapName)} MATCH ${quoteStr(n.urlPattern)}`)
      } else if (n.type === 'dismiss_overlay') {
        const sels = (n.closeSelectors ?? []).map(quoteStr).join(', ')
        lines.push(`${indent}DISMISS_OVERLAY ${sels || quoteStr('.modal-close')}`)
      } else if (n.type === 'loop') {
        const max = n.maxIterations ?? 50
        if (n.loopType === 'ScrollWeb') {
          lines.push(`${indent}SCROLL ${n.scrollCount ?? 3} INTERVAL ${n.intervalMs ?? 700}`)
          if (n.children.length > 0) emitNodes(n.children, indent)
        } else if (n.loopType === 'FixedItem') {
          const k = n.locator?.kind ?? 'css'
          const v = n.locator?.value ?? 'a.next'
          lines.push(`${indent}PAGER ${k} ${quoteStr(v)} MAX ${max} {`)
          emitNodes(n.children, indent + '  ')
          lines.push(`${indent}}`)
        } else if (n.loopType === 'VariableItemList') {
          const k = n.locator?.kind ?? 'css'
          const v = n.locator?.value ?? 'li'
          lines.push(`${indent}LIST ${k} ${quoteStr(v)} MAX ${max} {`)
          emitNodes(n.children, indent + '  ')
          lines.push(`${indent}}`)
        } else if (n.loopType === 'URLList') {
          lines.push(`${indent}URLS ${(n.items ?? []).map(quoteStr).join(', ')} {`)
          emitNodes(n.children, indent + '  ')
          lines.push(`${indent}}`)
        }
      } else if (n.type === 'click') {
        const k = n.locator?.kind ?? 'css'
        const v = n.locator?.value ?? 'a.next'
        lines.push(`${indent}CLICK ${k} ${quoteStr(v)}`)
      } else if (n.type === 'manual_pause') {
        lines.push(`${indent}MANUAL_PAUSE ${quoteStr(n.note ?? '人工介入暂停')}`)
      } else if (n.type === 'extract_data') {
        for (const f of n.fields) {
          const mode = formatExtractMode(f)
          const sel = f.useRelative ? f.relativeSelector : f.absSelector
          const scopeTag = f.useRelative ? '' : ' ABS'
          lines.push(
            `${indent}EXTRACT ${quoteStr(f.name)} = ${mode} ${f.selectorKind}${scopeTag} ${quoteStr(sel)}${formatCleanersPipe(f.cleaners)}`
          )
        }
      } else if (n.type === 'extract_api_tap') {
        lines.push(`${indent}API_EXTRACT ${quoteStr(n.tapName)} PATH ${quoteStr(n.itemsPath)} {`)
        for (const fm of n.fields) {
          lines.push(
            `${indent}  FIELD ${quoteStr(fm.name)} = ${quoteStr(fm.jsonPath)}${formatCleanersPipe(fm.cleaners)}`
          )
        }
        lines.push(`${indent}}`)
      }
    }
  }

  emitNodes(doc.root.children, '')
  return lines.join('\n')
}

function parseCleanerSegment(seg: string): CleanerOp | null {
  const s = seg.trim()
  if (/^Trim$/i.test(s)) return { type: 'Trim' }
  if (/^HtmlDecode$/i.test(s)) return { type: 'HtmlDecode' }
  const regMatch = /^RegMatch\s+(.+)$/i.exec(s)
  if (regMatch) return { type: 'RegMatch', pattern: unquoteStr(regMatch[1]!) }
  const regRep = /^RegReplace\s+(.+?)\s*->\s*(.+)$/i.exec(s)
  if (regRep) {
    return {
      type: 'RegReplace',
      pattern: unquoteStr(regRep[1]!),
      replace: unquoteStr(regRep[2]!),
    }
  }
  const rep = /^Replace\s+(.+?)\s*->\s*(.+)$/i.exec(s)
  if (rep) {
    return {
      type: 'Replace',
      find: unquoteStr(rep[1]!),
      replace: unquoteStr(rep[2]!),
    }
  }
  const pref = /^Prefix\s+(.+)$/i.exec(s)
  if (pref) return { type: 'AddPrefix', prefix: unquoteStr(pref[1]!) }
  const suff = /^Suffix\s+(.+)$/i.exec(s)
  if (suff) return { type: 'AddSuffix', suffix: unquoteStr(suff[1]!) }
  return null
}

export function parseFlowScript(scriptText: string, baseDoc?: WorkflowDocV2): WorkflowDocV2 {
  const rawLines = scriptText
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.length > 0 && !l.startsWith('#') && !l.startsWith('//'))

  let flowName = baseDoc?.name ?? 'FlowScript 工作流'
  let policy: EnginePolicy = baseDoc?.enginePolicy ?? 'auto'
  let startUrl = baseDoc?.root.url ?? 'https://catalog.example.invalid/page-1.html'
  let dedupFields: string[] = baseDoc?.settings.dedupFields ? [...baseDoc.settings.dedupFields] : []

  let idSeq = 1
  const nextId = (prefix: string) => `${prefix}_${idSeq++}`

  type StackFrame = {
    kind: 'root' | 'loop' | 'api_extract'
    children: ActionNode[]
    inListScope: boolean
    apiNode?: Extract<ActionNode, { type: 'extract_api_tap' }>
  }

  const rootFrame: StackFrame = { kind: 'root', children: [], inListScope: false }
  const stack: StackFrame[] = [rootFrame]

  const getOrCreateExtractNode = (frame: StackFrame): Extract<ActionNode, { type: 'extract_data' }> => {
    const last = frame.children[frame.children.length - 1]
    if (last && last.type === 'extract_data') return last
    const created: Extract<ActionNode, { type: 'extract_data' }> = {
      id: nextId('step_ext'),
      type: 'extract_data',
      name: '提取字段',
      useLoopItem: frame.inListScope,
      fields: [],
      triggers: [],
    }
    frame.children.push(created)
    return created
  }

  for (const line of rawLines) {
    const cur = stack[stack.length - 1]!

    if (line === '}') {
      if (stack.length <= 1) throw new Error('FlowScript 语法错误：多余的闭合括号 }')
      stack.pop()
      continue
    }

    const flowM = /^FLOW\s+("[^"]*"|'[^']*')\s+POLICY\s+(auto|scrapy|playwright)$/i.exec(line)
    if (flowM) {
      flowName = unquoteStr(flowM[1]!)
      policy = flowM[2]!.toLowerCase() as EnginePolicy
      continue
    }

    const dedupM = /^DEDUP\s+(.+)$/i.exec(line)
    if (dedupM) {
      dedupFields = dedupM[1]!
        .split(',')
        .map(s => unquoteStr(s))
        .filter(Boolean)
      continue
    }

    const gotoM = /^GOTO\s+("[^"]*"|'[^']*')$/i.exec(line)
    if (gotoM) {
      const url = unquoteStr(gotoM[1]!)
      if (stack.length === 1 && cur.children.length === 0) {
        startUrl = url
      } else {
        cur.children.push({
          id: nextId('step_nav'),
          type: 'navigate',
          name: '跳转网页',
          url,
          children: [],
        })
      }
      continue
    }

    const tapM = /^TAP\s+("[^"]*"|'[^']*')\s+MATCH\s+("[^"]*"|'[^']*')$/i.exec(line)
    if (tapM) {
      cur.children.push({
        id: nextId('step_tap'),
        type: 'network_tap',
        name: `监听接口 ${unquoteStr(tapM[1]!)}`,
        tapName: unquoteStr(tapM[1]!),
        urlPattern: unquoteStr(tapM[2]!),
      })
      continue
    }

    const ovM = /^DISMISS_OVERLAY\s+(.+)$/i.exec(line)
    if (ovM) {
      cur.children.push({
        id: nextId('step_ov'),
        type: 'dismiss_overlay',
        name: '关闭弹窗遮罩',
        closeSelectors: ovM[1]!.split(',').map(unquoteStr).filter(Boolean),
      })
      continue
    }

    const scrM = /^SCROLL\s+(\d+)(?:\s+INTERVAL\s+(\d+))?$/i.exec(line)
    if (scrM) {
      cur.children.push({
        id: nextId('step_scroll'),
        type: 'loop',
        name: '滚动加载',
        loopType: 'ScrollWeb',
        scrollMode: 'bottom',
        scrollCount: Number(scrM[1]),
        intervalMs: scrM[2] ? Number(scrM[2]) : 700,
        stopWhenUnchanged: true,
        children: [],
      })
      continue
    }

    const pagerM = /^PAGER\s+(css|xpath)\s+("[^"]*"|'[^']*')(?:\s+MAX\s+(\d+))?\s*\{$/i.exec(line)
    if (pagerM) {
      const loopNode: Extract<ActionNode, { type: 'loop' }> = {
        id: nextId('step_pager'),
        type: 'loop',
        name: '循环翻页',
        loopType: 'FixedItem',
        maxIterations: pagerM[3] ? Number(pagerM[3]) : 10,
        locator: {
          kind: pagerM[1]!.toLowerCase() as SelectorKind,
          value: unquoteStr(pagerM[2]!),
        },
        children: [],
      }
      cur.children.push(loopNode)
      stack.push({ kind: 'loop', children: loopNode.children, inListScope: cur.inListScope })
      continue
    }

    const listM = /^LIST\s+(css|xpath)\s+("[^"]*"|'[^']*')(?:\s+MAX\s+(\d+))?\s*\{$/i.exec(line)
    if (listM) {
      const loopNode: Extract<ActionNode, { type: 'loop' }> = {
        id: nextId('step_list'),
        type: 'loop',
        name: '循环列表',
        loopType: 'VariableItemList',
        maxIterations: listM[3] ? Number(listM[3]) : 50,
        locator: {
          kind: listM[1]!.toLowerCase() as SelectorKind,
          value: unquoteStr(listM[2]!),
        },
        children: [],
      }
      cur.children.push(loopNode)
      stack.push({ kind: 'loop', children: loopNode.children, inListScope: true })
      continue
    }

    const clickM = /^CLICK\s+(css|xpath)\s+("[^"]*"|'[^']*')$/i.exec(line)
    if (clickM) {
      cur.children.push({
        id: nextId('step_click'),
        type: 'click',
        name: '点击元素',
        useLoopItem: true,
        locator: {
          kind: clickM[1]!.toLowerCase() as SelectorKind,
          value: unquoteStr(clickM[2]!),
        },
      })
      continue
    }

    const pauseM = /^MANUAL_PAUSE(?:\s+("[^"]*"|'[^']*'))?$/i.exec(line)
    if (pauseM) {
      cur.children.push({
        id: nextId('step_pause'),
        type: 'manual_pause',
        name: '人工暂停',
        note: pauseM[1] ? unquoteStr(pauseM[1]) : '人工介入暂停',
      })
      continue
    }

    const apiExtM = /^API_EXTRACT\s+("[^"]*"|'[^']*')\s+PATH\s+("[^"]*"|'[^']*')\s*\{$/i.exec(line)
    if (apiExtM) {
      const apiNode: Extract<ActionNode, { type: 'extract_api_tap' }> = {
        id: nextId('step_api_ext'),
        type: 'extract_api_tap',
        name: '接口旁路提取',
        tapName: unquoteStr(apiExtM[1]!),
        itemsPath: unquoteStr(apiExtM[2]!),
        fields: [],
      }
      cur.children.push(apiNode)
      stack.push({ kind: 'api_extract', children: [], inListScope: false, apiNode })
      continue
    }

    if (cur.kind === 'api_extract' && cur.apiNode) {
      const fldM = /^FIELD\s+("[^"]*"|'[^']*')\s*=\s*("[^"]*"|'[^']*')(.*)$/i.exec(line)
      if (fldM) {
        const cleaners = (fldM[3] ?? '')
          .split('|')
          .slice(1)
          .map(parseCleanerSegment)
          .filter((x): x is CleanerOp => x !== null)
        cur.apiNode.fields.push({
          id: nextId('fm'),
          name: unquoteStr(fldM[1]!),
          jsonPath: unquoteStr(fldM[2]!),
          cleaners,
        })
        continue
      }
    }

    const extM =
      /^EXTRACT\s+("[^"]*"|'[^']*')\s*=\s*([a-zA-Z0-9_()]+)\s+(css|xpath)(\s+ABS)?\s+("[^"]*"|'[^']*')(.*)$/i.exec(
        line
      )
    if (extM) {
      const fname = unquoteStr(extM[1]!)
      const rawMode = extM[2]!.trim()
      const selKind = extM[3]!.toLowerCase() as SelectorKind
      const forceAbs = Boolean(extM[4])
      const selVal = unquoteStr(extM[5]!)
      const cleaners = (extM[6] ?? '')
        .split('|')
        .slice(1)
        .map(parseCleanerSegment)
        .filter((x): x is CleanerOp => x !== null)

      let extractType: ExtractType = 'ExtractText'
      let attributeName: string | undefined
      const attrCall = /^attr\(([^)]+)\)$/i.exec(rawMode)
      if (attrCall) {
        extractType = 'ExtractCustomizeField'
        attributeName = attrCall[1]!.trim()
      } else if (rawMode.toLowerCase() === 'href') extractType = 'ExtractHref'
      else if (rawMode.toLowerCase() === 'src') extractType = 'ExtractSrc'
      else if (rawMode.toLowerCase() === 'fit_md') extractType = 'ExtractFitMarkdown'
      else if (rawMode.toLowerCase() === 'clean_md') extractType = 'ExtractCleanMarkdown'
      else if (rawMode.toLowerCase() === 'page_url') extractType = 'ExtractPageURL'
      else if (rawMode.toLowerCase() === 'page_title') extractType = 'ExtractPageTitle'

      const useRel = cur.inListScope && !forceAbs
      const extNode = getOrCreateExtractNode(cur)
      extNode.fields.push({
        id: nextId('f'),
        name: fname,
        extractType,
        attributeName,
        selectorKind: selKind,
        useRelative: useRel,
        relativeSelector: useRel ? selVal : '',
        absSelector: selVal,
        cleaners,
      })
      continue
    }

    throw new Error(`无法解析的 FlowScript 语句：${line}`)
  }

  if (stack.length !== 1) {
    throw new Error('FlowScript 语法错误：存在未闭合的 { 块。')
  }

  return validateDocV2({
    version: '2.0',
    name: flowName,
    enginePolicy: policy,
    settings: {
      timeoutSec: baseDoc?.settings.timeoutSec ?? 20,
      disableImages: baseDoc?.settings.disableImages ?? true,
      dedupFields,
    },
    root: {
      id: 'step_nav_1',
      type: 'navigate',
      name: '打开起始页',
      url: startUrl,
      children: rootFrame.children,
    },
  })
}
