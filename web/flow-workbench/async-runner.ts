import {
  applyCleaners,
  checkSafeUrl,
  evaluateTriggers,
  validateDocV2,
} from './dsl'
import type { ActionNode, ElementLocator, FlowSample, SelectorKind, WorkflowDocV2 } from './dsl'
import { parseInert, queryDom, resolveField } from './async-runner-dom'
import { pagerControlDisabled, resolvePagerElement } from './smart-pagination'
export * from './async-runner-export'

function samePagerLocator(a: ElementLocator | undefined, b: ElementLocator | undefined): boolean {
  return Boolean(a?.value.trim() && b?.value.trim()) && a!.kind === b!.kind && a!.value.trim() === b!.value.trim()
}

const NEXT_PAGER_LABELS = new Set(['下一页', '下页', '下一頁', '下頁', 'next', 'next page', 'nextpage'])
const PREV_PAGER_LABEL_RE = /(上一页|上页|上一頁|上頁|前一页|前页|首页|末页)|\b(?:prev|previous|first|last|back)\b/i
const NEXT_PAGER_HINT_RE = /(^|[-_\s])next([-_\s]|$)|nextpage|next_page|arrow-right|right-arrow|arrow-next|next-arrow/i

// Classify a disabled next-page control even when a fixed XPath (for example
// //a[normalize-space()='下一页']) no longer matches its tag on the last page.
function hasDisabledNextPager(doc: Document): boolean {
  const candidates = doc.querySelectorAll('a, button, span, input, li, [role="button"]')
  for (const el of Array.from(candidates)) {
    if (el.closest?.('[data-cc-picker-toolbox]')) continue
    if (!pagerControlDisabled(el)) continue
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
    const label = [
      el.getAttribute('aria-label'),
      el.getAttribute('title'),
      el.tagName.toLowerCase() === 'input' ? (el as HTMLInputElement).value : el.getAttribute('value'),
    ]
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    const combined = `${text} ${label}`.toLowerCase()
    if (PREV_PAGER_LABEL_RE.test(combined) && !/\bnext\b/i.test(label)) continue
    const core = text.toLowerCase().replace(/[\s›»>→]+$/g, '').trim()
    const labelLower = label.toLowerCase()
    const nextText =
      NEXT_PAGER_LABELS.has(core) ||
      /(下一页|下页|下一頁|下頁)/.test(labelLower) ||
      /\bnext page\b/i.test(labelLower) ||
      /^next(?:\s|$)/i.test(labelLower)
    const nextHint = NEXT_PAGER_HINT_RE.test(`${el.id} ${el.getAttribute('class') ?? ''} ${label}`.toLowerCase())
    if (nextText || nextHint) return true
  }
  return false
}

type PagerEndState = 'disabled' | 'missing'

export type CheckpointEventKind =
  | 'action-started'
  | 'loop-initialized'
  | 'loop-advanced'
  | 'extract-completed'
  | 'click-stable'
  | 'manual-pause'
  | 'retry'
  | 'error'
  | 'workflow-completed'

export type CheckpointEventLevel = 'info' | 'warn' | 'error' | 'resource'

export type CheckpointEventRecord = {
  kind: CheckpointEventKind
  level?: CheckpointEventLevel
  actionId: string
  message: string
  timestampMs: number
}

export type ResumePlanV1 = {
  version: 1
  kind: 'single-entry' | 'segmented-source' | 'stateful-page'
  completedPages: number
  completedRows: number
  listOffset: number
  currentUrl: string
  updatedAtMs: number
}

export type RunnerStatus =
  | 'idle'
  | 'starting'
  | 'running'
  | 'paused'
  | 'manual_pause'
  | 'completed'
  | 'stopped'
  | 'failed'

export type CheckpointEnvelope = {
  taskId: string
  workflowName: string
  status: Exclude<RunnerStatus, 'idle'>
  resumePlan: ResumePlanV1
  events: CheckpointEventRecord[]
}

export type RunHistoryRecord = {
  id: string
  taskId: string
  lot: string
  startedAt: string
  endedAt: string
  durationSec: number
  itemCount: number
  duplicateCount: number
  avgPerMin: number
  status: RunnerStatus
  warningText: string
  abnormalLinks: number
  exportStatus: string
  backupStatus: string
  rows: Record<string, string>[]
  columns: string[]
  events: CheckpointEventRecord[]
}

export type RunnerErrorItem = {
  url: string
  reason: string
  at: string
}

export type LiveFrameInfo = {
  seq: number
  url: string
  action: string
  message: string
  ts: number
  width?: number
  height?: number
  rect?: { x: number; y: number; width: number; height: number } | null
}

export type RunStepTrace = {
  traceId: number
  nodeId: string
  label: string
  stepType: string
  status: 'running' | 'success' | 'error' | 'stopped' | string
  startedAt: number
  durationMs?: number | null
  pageUrl?: string
  output?: unknown
  hasShot?: boolean
  shotSeq?: number
}

export type AsyncRunSnapshot = {
  runId?: string
  lot?: string
  status: RunnerStatus
  pauseReason: string
  manualPauseKind?: string
  rows: Record<string, string>[]
  columns: string[]
  droppedByTrigger: number
  duplicates: number
  pagesVisited: number
  processedItems: number
  startedAtMs?: number
  endedAtMs?: number
  startedAtStr?: string
  endedAtStr?: string
  elapsedMs?: number
  elapsedSec?: number
  rowsPerMin?: number
  batchNo?: number
  errorCount?: number
  retryCount?: number
  abnormalLinks?: number
  captchaCount?: number
  proxyUseCount?: number
  errorItems?: RunnerErrorItem[]
  lastWarning?: string
  currentUrl?: string
  liveFrame?: LiveFrameInfo | null
  traces?: RunStepTrace[]
  events: CheckpointEventRecord[]
  resumePlan: ResumePlanV1
  error?: string
}

export type ExportFormatV2 =
  | 'Csv'
  | 'Json'
  | 'Jsonl'
  | 'Markdown'
  | 'Html'
  | 'Xlsx'
  | 'Sqlite'

export type SuiteExportPayload = {
  columns: string[]
  rows: Array<Array<string | number | boolean | null>>
}

export class FlowCancelledError extends Error {
  constructor() {
    super('任务已停止')
  }
}

export class FlowRunControl {
  private currentState: 'running' | 'paused' | 'manual_pause' | 'cancelled' = 'running'
  private reason = ''
  private resolvers = new Set<() => void>()

  private wakeAll(): void {
    for (const fn of this.resolvers) fn()
    this.resolvers.clear()
  }

  get state(): 'running' | 'paused' | 'manual_pause' | 'cancelled' {
    return this.currentState
  }

  get pauseReason(): string {
    return this.reason
  }

  pause(): void {
    if (this.currentState !== 'cancelled') {
      this.currentState = 'paused'
      this.reason = '用户手动暂停'
    }
  }

  pauseForManualIntervention(note: string): void {
    if (this.currentState !== 'cancelled') {
      this.currentState = 'manual_pause'
      this.reason = note || '检测到页面需要人工登录或确认'
    }
  }

  resume(): void {
    if (this.currentState !== 'cancelled') {
      this.currentState = 'running'
      this.reason = ''
      this.wakeAll()
    }
  }

  cancel(): void {
    this.currentState = 'cancelled'
    this.wakeAll()
  }

  async gate(delayMs = 0): Promise<void> {
    if (delayMs > 0) {
      await new Promise<void>(resolve => setTimeout(resolve, delayMs))
    }
    while (this.currentState === 'paused' || this.currentState === 'manual_pause') {
      await new Promise<void>(resolve => {
        this.resolvers.add(resolve)
      })
    }
    if (this.currentState === 'cancelled') {
      throw new FlowCancelledError()
    }
  }
}

export async function runCooperativeWorkflow(
  rawDoc: WorkflowDocV2,
  samples: readonly FlowSample[],
  control = new FlowRunControl(),
  options?: {
    resumeFrom?: ResumePlanV1
    stepDelayMs?: number
    onProgress?: (snap: AsyncRunSnapshot) => void
  }
): Promise<AsyncRunSnapshot> {
  const doc = validateDocV2(rawDoc)
  if (!samples.length) throw new Error('至少需要 1 页本地样本。')

  const sampleMap = new Map<string, string>()
  for (const s of samples) {
    sampleMap.set(checkSafeUrl(s.url).href, s.html)
  }

  const stepDelay = options?.stepDelayMs ?? 0
  const skipTarget = options?.resumeFrom?.listOffset ?? 0
  let skippedSoFar = 0
  let processedItems = skipTarget

  const rows: Record<string, string>[] = []
  const columns: string[] = []
  const seenDedup = new Set<string>()
  const events: CheckpointEventRecord[] = []
  const startedAtMs = Date.now()
  const lot = String(startedAtMs)
  const runId =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `run_${startedAtMs}_${Math.random().toString(36).slice(2, 8)}`
  const fmtLocalTime = (ms: number) => {
    const d = new Date(ms)
    const p = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  }
  const startedAtStr = fmtLocalTime(startedAtMs)
  let droppedByTrigger = 0
  let duplicates = 0
  let pagesVisited = 1
  let errorCount = 0
  let retryCount = 0
  let abnormalLinks = 0
  let captchaCount = 0
  const proxyUseCount = 0
  const errorItems: RunnerErrorItem[] = []
  let lastWarning = ''
  let halted = false
  let breakDepth = 0

  let currentUrl = checkSafeUrl(options?.resumeFrom?.currentUrl || doc.root.url).href
  if (!sampleMap.has(currentUrl)) {
    currentUrl = checkSafeUrl(doc.root.url).href
  }
  const visitedUrls = new Set<string>([currentUrl])
  const urlHistory: string[] = [currentUrl]
  let revealedScrollBatch = 0

  const buildSnap = (status: RunnerStatus, error?: string): AsyncRunSnapshot => {
    const nowMs = Date.now()
    const elapsedMs = Math.max(0, nowMs - startedAtMs)
    const elapsedSec = Math.floor(elapsedMs / 1000)
    const rowsPerMin = elapsedSec > 0 ? Math.floor((rows.length / elapsedSec) * 60) : 0
    return {
      runId,
      lot,
      status,
      pauseReason: control.pauseReason,
      rows: rows.slice(),
      columns: columns.slice(),
      droppedByTrigger,
      duplicates,
      pagesVisited,
      processedItems,
      startedAtMs,
      endedAtMs: status === 'completed' || status === 'stopped' || status === 'failed' ? nowMs : undefined,
      startedAtStr,
      endedAtStr:
        status === 'completed' || status === 'stopped' || status === 'failed'
          ? fmtLocalTime(nowMs)
          : '',
      elapsedMs,
      elapsedSec,
      rowsPerMin,
      batchNo: Math.floor(rows.length / 100) + 1,
      errorCount,
      retryCount,
      abnormalLinks,
      captchaCount,
      proxyUseCount,
      errorItems: errorItems.slice(),
      lastWarning,
      currentUrl,
      events: events.slice(),
      resumePlan: {
        version: 1,
        kind: 'stateful-page',
        completedPages: Math.max(0, pagesVisited - 1),
        completedRows: (options?.resumeFrom?.completedRows ?? 0) + rows.length,
        listOffset: processedItems,
        currentUrl,
        updatedAtMs: nowMs,
      },
      ...(error ? { error } : {}),
    }
  }

  const emit = (
    kind: CheckpointEventKind,
    actionId: string,
    message: string,
    level: CheckpointEventLevel = kind === 'error' ? 'error' : kind === 'retry' || kind === 'manual-pause' ? 'warn' : 'info'
  ): void => {
    if (level === 'error') errorCount++
    if (level === 'warn') lastWarning = message
    events.push({ kind, level, actionId, message, timestampMs: Date.now() })
    if (events.length > 1000) events.shift()
    options?.onProgress?.(
      buildSnap(
        control.state === 'manual_pause'
          ? 'manual_pause'
          : control.state === 'paused'
            ? 'paused'
            : 'running'
      )
    )
  }

  let pageDoc = parseInert(sampleMap.get(currentUrl)!)

  const applyFixtureFormFilters = (docRef: Document): void => {
    const list = docRef.querySelector('[data-filter-list="true"]')
    if (!list) return
    const qInput = docRef.querySelector('input[type="text"], input:not([type]), textarea') as HTMLInputElement | null
    const sel = docRef.querySelector('select') as HTMLSelectElement | null
    const q = (qInput?.value ?? qInput?.getAttribute('value') ?? '').trim().toLowerCase()
    const cat = (sel?.value ?? sel?.getAttribute('data-selected-value') ?? 'all').trim()
    for (const item of Array.from(list.children)) {
      const itemCat = item.getAttribute('data-cat') ?? ''
      const okCat = !cat || cat === 'all' || itemCat === cat
      const okQ = !q || (item.textContent ?? '').toLowerCase().includes(q)
      if (okCat && okQ) item.removeAttribute('data-filtered-out')
      else item.setAttribute('data-filtered-out', 'true')
    }
  }

  const isVisibleFixtureItem = (el: Element): boolean => {
    if (el.getAttribute('data-filtered-out') === 'true') return false
    const batchAttr = el.getAttribute('data-scroll-batch')
    if (batchAttr !== null) {
      const batchNum = Number(batchAttr)
      if (Number.isFinite(batchNum) && batchNum > revealedScrollBatch) return false
    }
    return true
  }

  const switchToSampleUrl = (targetUrl: string, pushHistory = true): boolean => {
    if (!sampleMap.has(targetUrl)) return false
    currentUrl = targetUrl
    if (pushHistory && urlHistory[urlHistory.length - 1] !== currentUrl) {
      urlHistory.push(currentUrl)
    }
    if (!visitedUrls.has(currentUrl)) {
      visitedUrls.add(currentUrl)
      pagesVisited++
    }
    revealedScrollBatch = 0
    pageDoc = parseInert(sampleMap.get(currentUrl)!)
    return true
  }

  async function walkNodes(
    nodes: readonly ActionNode[],
    loopElement: Element | null,
    loopText = '',
    pagerSeen?: Set<string>,
    pagerEnd?: PagerEndState
  ): Promise<void> {
    for (const node of nodes) {
      if (halted || breakDepth > 0) return
      await control.gate(stepDelay)

      if (node.type === 'navigate') {
        const latestRow = rows.length > 0 ? rows[rows.length - 1] : undefined
        const fromField =
          node.useLoopUrl && node.loopUrlField ? latestRow?.[node.loopUrlField] : ''
        const targetRaw = fromField || (node.useLoopUrl && loopText ? loopText : node.url)
        const target = checkSafeUrl(targetRaw).href
        const prevUrl = currentUrl
        const prevDoc = pageDoc
        const isNestedSubPage = Boolean(node.useLoopUrl && node.openInNewTab)
        if (target !== currentUrl) {
          const ok = switchToSampleUrl(target, !isNestedSubPage)
          if (!ok) {
            abnormalLinks++
            errorItems.push({
              url: target,
              reason: `[${node.name}] 详情页不可达或 404`,
              at: fmtLocalTime(Date.now()),
            })
            emit('retry', node.id, `[${node.name}] 详情页不可达或 404：${target}`, 'warn')
            continue
          }
        }
        emit('action-started', node.id, `打开样本页：${currentUrl}`)
        await walkNodes(node.children, null, target, pagerSeen)
        if (isNestedSubPage && currentUrl !== prevUrl) {
          currentUrl = prevUrl
          pageDoc = prevDoc
        }
      } else if (node.type === 'loop') {
        const maxIter = Math.max(1, node.maxIterations ?? 50)
        if (node.loopType === 'VariableItemList' || node.loopType === 'FixedItemList') {
          const loc = node.locator
          if (!loc?.value.trim()) continue
          const maxRetries = Math.min(5, Math.max(0, node.retry?.maxRetry ?? 0))
          let items: Element[] = []
          for (let attempt = 0; attempt <= maxRetries; attempt++) {
            items = queryDom(pageDoc, loc.kind, loc.value, null)
              .filter(isVisibleFixtureItem)
              .slice(0, maxIter)
            if (items.length > 0 || attempt === maxRetries) break
            retryCount++
            emit('retry', node.id, `列表「${node.name}」第 ${attempt + 1}/${maxRetries} 次重试`, 'warn')
          }
          emit('loop-initialized', node.id, `[${node.name}] 匹配 ${items.length} 条列表项`)
          let executedListCount = 0
          for (let idx = 0; idx < items.length; idx++) {
            if (halted) return
            if (breakDepth > 0) {
              breakDepth--
              return
            }
            if (skippedSoFar < skipTarget) {
              skippedSoFar++
              continue
            }
            await control.gate(stepDelay)
            processedItems++
            executedListCount++
            emit('loop-advanced', node.id, `[${node.name}] 执行列表 第${idx + 1}条`)
            await walkNodes(node.children, items[idx]!, loopText, pagerSeen)
          }
          emit('loop-advanced', node.id, `[${node.name}] 执行${executedListCount}次 退出循环`)
        } else if (node.loopType === 'FixedItem') {
          const smart = node.paginationMode === 'smart'
          const limit = smart ? Infinity : maxIter
          emit('loop-initialized', node.id, `启动 [${node.name}]`)
          let pageCycles = 0
          const seenPages = new Set<string>([currentUrl])
          for (let p = 0; smart || p < limit; p++) {
            if (halted) return
            if (breakDepth > 0) {
              breakDepth--
              return
            }
            pageCycles++
            const loc = node.locator
            const pagerEl = resolvePagerElement(
              pageDoc,
              loc?.value.trim() ? loc : null,
              (kind, value) => queryDom(pageDoc, kind as SelectorKind, value, null),
              { smart, currentUrl, visitedUrls: seenPages }
            )
            if (smart && !pagerEl) {
              emit('loop-advanced', node.id, `[${node.name}] 智能翻页：未找到可用的下一页按钮，已到最后一页`)
            }
            const pagerEnd: PagerEndState | undefined =
              !smart && loc?.value.trim() && !pagerEl
                ? hasDisabledNextPager(pageDoc)
                  ? 'disabled'
                  : 'missing'
                : undefined
            const beforeUrl = currentUrl
            const children =
              smart && loc?.value.trim()
                ? node.children.map(ch =>
                    ch.type === 'click' && !ch.useLoopItem && samePagerLocator(ch.locator, loc)
                      ? { ...ch, useLoopItem: true }
                      : ch
                  )
                : node.children
            await walkNodes(children, pagerEl, loopText, smart ? seenPages : undefined, pagerEnd)
            if (currentUrl === beforeUrl) break
            if (smart) {
              if (seenPages.has(currentUrl)) break
              seenPages.add(currentUrl)
            }
          }
          emit('loop-advanced', node.id, `[${node.name}] 执行${pageCycles}次 退出循环`)
        } else if (node.loopType === 'URLList') {
          const urls = (node.items ?? []).slice(0, maxIter)
          emit('loop-initialized', node.id, `启动网址列表循环「${node.name}」（${urls.length} 条）`)
          for (let idx = 0; idx < urls.length; idx++) {
            if (halted) return
            if (breakDepth > 0) {
              breakDepth--
              return
            }
            const target = checkSafeUrl(urls[idx]!).href
            switchToSampleUrl(target, true)
            emit('loop-advanced', node.id, `URLList 第 ${idx + 1}/${urls.length} 页：${target}`)
            await walkNodes(node.children, null, target, pagerSeen)
          }
        } else if (node.loopType === 'TextList') {
          const texts = (node.items ?? []).slice(0, maxIter)
          emit('loop-initialized', node.id, `启动文本列表循环「${node.name}」（${texts.length} 项）`)
          for (let idx = 0; idx < texts.length; idx++) {
            if (halted) return
            if (breakDepth > 0) {
              breakDepth--
              return
            }
            const curText = texts[idx] ?? ''
            emit('loop-advanced', node.id, `TextList 第 ${idx + 1}/${texts.length} 项：${curText}`)
            await walkNodes(node.children, loopElement, curText, pagerSeen)
          }
        } else if (node.loopType === 'ScrollWeb') {
          const maxScrolls = Math.min(20, Math.max(1, node.scrollCount ?? 2))
          const availableBatches = Array.from(pageDoc.querySelectorAll('[data-scroll-batch]'))
            .map(el => Number(el.getAttribute('data-scroll-batch') ?? '0'))
            .filter(Number.isFinite)
          const highestBatch = availableBatches.length ? Math.max(...availableBatches) : 0
          emit('loop-initialized', node.id, `滚动加载「${node.name}」计划 ${maxScrolls} 次`)
          let unchanged = 0
          for (let s = 1; s <= maxScrolls; s++) {
            await control.gate(stepDelay)
            const before = revealedScrollBatch
            if (revealedScrollBatch < highestBatch) {
              revealedScrollBatch++
            }
            if (revealedScrollBatch === before) {
              unchanged++
              if (node.stopWhenUnchanged && unchanged >= 1) {
                emit('loop-advanced', node.id, `第 ${s} 次滚动无新增内容，自动停止滚动`)
                break
              }
            } else {
              unchanged = 0
              emit('loop-advanced', node.id, `滚动第 ${s}/${maxScrolls} 次：已展开批次 #${revealedScrollBatch}`)
            }
          }
          await walkNodes(node.children, loopElement, loopText, pagerSeen)
        } else {
          await walkNodes(node.children, loopElement, loopText, pagerSeen)
        }
      } else if (node.type === 'click') {
        const loc = node.locator
        emit('action-started', node.id, `开始 [${node.name}] ${loc?.value ?? ''}`)
        const hit = node.useLoopItem
          ? loopElement
          : loc?.value.trim()
            ? queryDom(pageDoc, loc.kind, loc.value, null)[0] ?? null
            : null
        const href = hit?.getAttribute('href')?.trim() ?? ''
        const pageDisabled = Boolean(hit && pagerControlDisabled(hit))
        if (hit && pageDisabled) {
          emit('loop-advanced', node.id, `[${node.name}] 翻页按钮已禁用，已到最后一页`)
        } else if (href && !/^(#|javascript:|data:|vbscript:)/i.test(href)) {
          try {
            const nextHref = checkSafeUrl(new URL(href, currentUrl).href).href
            if (pagerSeen?.has(nextHref) && nextHref !== currentUrl) {
              emit('loop-advanced', node.id, `[${node.name}] 下一页地址已访问过，已到最后一页`)
            } else if (sampleMap.has(nextHref) && nextHref !== currentUrl) {
              switchToSampleUrl(nextHref, true)
              emit('click-stable', node.id, `点击跳转至第 ${pagesVisited} 页：${currentUrl}`)
            } else if (!sampleMap.has(nextHref)) {
              abnormalLinks++
              errorItems.push({
                url: nextHref,
                reason: `[${node.name}] 目标页面不可达或 404`,
                at: fmtLocalTime(Date.now()),
              })
              emit('retry', node.id, `[${node.name}] 目标页面不可达或 404：${nextHref}`, 'warn')
            }
          } catch {
            abnormalLinks++
            emit('retry', node.id, `[${node.name}] 链接格式异常：${href}`, 'warn')
          }
        } else if (hit) {
          if (/^#/.test(href) && pagerSeen) {
            emit('loop-advanced', node.id, `[${node.name}] 下一页链接为空，已到最后一页`)
          } else {
            applyFixtureFormFilters(pageDoc)
            emit('click-stable', node.id, `已点击元素「${node.name}」`)
          }
        } else if (pagerEnd === 'disabled') {
          emit('loop-advanced', node.id, `[${node.name}] 翻页按钮已禁用，已到最后一页`)
        } else if (!node.useLoopItem || pagerEnd === 'missing') {
          // FR-FLOW-06 / RC-07: missing final pagination element emits orange warning and cleanly ends loop
          const selExpr = loc?.value?.trim() || ''
          emit('retry', node.id, `[${node.name}] 没有找到目标元素 (${selExpr})[last()]`, 'warn')
          if (node.retry?.maxRetry) {
            retryCount += node.retry.maxRetry
          }
        }
      } else if (node.type === 'enter_text') {
        const loc = node.locator
        const el = loc?.value.trim() ? queryDom(pageDoc, loc.kind, loc.value, loopElement)[0] : null
        const val = node.useLoopText && loopText ? loopText : node.text
        if (el) {
          el.setAttribute('value', val)
          ;(el as HTMLInputElement).value = val
          applyFixtureFormFilters(pageDoc)
          emit('click-stable', node.id, `输入文本「${node.name}」：${val}`)
        } else {
          emit('error', node.id, `输入步骤「${node.name}」未找到输入框`, 'warn')
        }
      } else if (node.type === 'switch_combo') {
        const loc = node.locator
        const el = loc?.value.trim() ? queryDom(pageDoc, loc.kind, loc.value, loopElement)[0] : null
        if (el) {
          el.setAttribute('data-selected-value', node.optionValue)
          ;(el as HTMLSelectElement).value = node.optionValue
          applyFixtureFormFilters(pageDoc)
          emit('click-stable', node.id, `切换下拉选项「${node.name}」→ ${node.optionValue}`)
        } else {
          emit('error', node.id, `下拉步骤「${node.name}」未找到选择框`, 'warn')
        }
      } else if (node.type === 'mouse_over') {
        const loc = node.locator
        const el = loc?.value.trim() ? queryDom(pageDoc, loc.kind, loc.value, loopElement)[0] : null
        if (el) {
          el.setAttribute('data-hovered', 'true')
          emit('click-stable', node.id, `鼠标悬停「${node.name}」`)
        }
      } else if (node.type === 'back_page') {
        if (urlHistory.length > 1) {
          urlHistory.pop()
          const prev = urlHistory[urlHistory.length - 1]!
          switchToSampleUrl(prev, false)
          emit('click-stable', node.id, `返回上一页：${prev}`)
        }
      } else if (node.type === 'condition') {
        for (const br of node.branches) {
          let matched = false
          if (br.mode === 'always') {
            matched = true
          } else if (br.mode === 'has_element' || br.mode === 'not_has_element') {
            const exists =
              Boolean(br.locator?.value.trim()) &&
              queryDom(pageDoc, br.locator!.kind, br.locator!.value, loopElement).length > 0
            matched = br.mode === 'has_element' ? exists : !exists
          } else if (br.mode === 'contains_text' || br.mode === 'not_contains_text') {
            const scopeText = (loopElement ?? pageDoc.body)?.textContent ?? ''
            const has = Boolean(br.text) && scopeText.includes(br.text!)
            matched = br.mode === 'contains_text' ? has : !has
          }
          if (matched) {
            emit('action-started', node.id, `条件「${node.name}」命中分支「${br.name}」`)
            await walkNodes(br.children, loopElement, loopText, pagerSeen, pagerEnd)
            break
          }
        }
      } else if (node.type === 'dismiss_overlay') {
        for (const cs of node.closeSelectors ?? []) {
          try {
            const btn = pageDoc.querySelector(cs)
            const modal = btn?.closest('dialog, [role="dialog"], [aria-modal="true"], div')
            if (modal) modal.remove()
          } catch {
            // ignore
          }
        }
        emit('click-stable', node.id, `已处理弹窗遮罩关闭节点「${node.name}」`)
      } else if (node.type === 'manual_pause') {
        if (node.captchaKind) captchaCount++
        control.pauseForManualIntervention(
          node.note || '命中人工介入节点，请完成登录或确认后点击继续采集'
        )
        emit('manual-pause', node.id, control.pauseReason)
        await control.gate(0)
      } else if (node.type === 'extract_data') {
        const row: Record<string, string> = {}
        let skipRow = false
        for (const f of node.fields) {
          if (!columns.includes(f.name)) columns.push(f.name)
          const rawVal = resolveField(pageDoc, currentUrl, f, node.useLoopItem ? loopElement : null)
          let val = ''
          if (rawVal === null) {
            if (f.allowSkip) {
              skipRow = true
              break
            }
            val = f.allowDefault ? f.defaultValue ?? '' : ''
          } else {
            val = rawVal
          }
          if (f.allowSkip && val === '') {
            skipRow = true
            break
          }
          row[f.name] = applyCleaners(val, f.cleaners)
        }
        if (skipRow) continue

        const trg = evaluateTriggers(node.triggers, row)
        if (trg.action === 'NotSave') {
          droppedByTrigger++
          emit('action-started', node.id, `触发器「${trg.triggerName}」命中 → 丢弃本条数据`, 'warn')
          continue
        }
        if (trg.action === 'BreakLoop') {
          breakDepth = trg.loopLevel + 1
          emit('action-started', node.id, `触发器「${trg.triggerName}」命中 → 结束循环`, 'warn')
          return
        }
        if (trg.action === 'EndWorkflow') {
          halted = true
          emit('action-started', node.id, `触发器「${trg.triggerName}」命中 → 结束本次采集`, 'warn')
          return
        }

        if (node.mergeWithParentRow && rows.length > 0) {
          Object.assign(rows[rows.length - 1]!, row)
          emit('extract-completed', node.id, `[${node.name}] 成功合并详情页字段`)
        } else {
          if (doc.settings.dedupFields.length > 0) {
            const dKey = JSON.stringify(doc.settings.dedupFields.map(k => row[k] ?? ''))
            if (seenDedup.has(dKey)) {
              duplicates++
              continue
            }
            seenDedup.add(dKey)
          }
          rows.push(row)
          emit('extract-completed', node.id, `[${node.name}] 成功提取数据（第 ${rows.length} 条）`)
        }
      } else if (node.type === 'break_loop') {
        breakDepth = 1
        return
      } else if (node.type === 'complete') {
        halted = true
        return
      }
    }
  }

  try {
    await walkNodes([doc.root], null)
    emit('workflow-completed', doc.root.id, '采集完成：采集已完成')
    emit('workflow-completed', doc.root.id, '采集完成')
    const done = buildSnap('completed')
    options?.onProgress?.(done)
    return done
  } catch (e) {
    if (e instanceof FlowCancelledError) {
      const stopped = buildSnap('stopped', e.message)
      options?.onProgress?.(stopped)
      return stopped
    }
    const msg = e instanceof Error ? e.message : String(e)
    const failed = buildSnap('failed', msg)
    options?.onProgress?.(failed)
    return failed
  }
}
