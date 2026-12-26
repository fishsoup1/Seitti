import {
  applyCleaners,
  checkSafeUrl,
  evaluateTriggers,
  validateDocV2,
} from './dsl'
import type { ActionNode, ElementLocator, FlowSample, SelectorKind, WorkflowDocV2 } from './dsl'
import {staticLocator} from './ordinary-static-locator'
import { pagerControlDisabled, resolvePagerElement } from './smart-pagination'
import {
  detectBlockingOverlays,
  isHashOrUtilityClass,
  relocateByFingerprint,
} from './smart-xpath'
import { extractRowsFromApiTapPayload } from './deep-extractors'
import { interpolateScopeTemplate } from './scope-and-script'
import { createFieldObservationCounter } from './rd02-field-observations'
import {
  parseInertDoc,
  queryElements,
  queryLocatorElements,
  resolveFieldFiveTier,
  resolveInertFrameDoc,
} from './offline-eval-locators'
import type {
  CausalTraceEntry,
  HealedSelectorHint,
  OfflineRunReport,
  SampleFieldCandidate,
  SampleListCandidate,
} from './offline-eval-locators'
export * from './offline-eval-locators'

function samePagerLocator(a: ElementLocator | undefined, b: ElementLocator | undefined): boolean {
  return Boolean(a?.value.trim() && b?.value.trim()) && a!.kind === b!.kind && a!.value.trim() === b!.value.trim()
}

export function evaluateOfflineSample(
  rawDoc: WorkflowDocV2,
  samples: readonly FlowSample[],
  scopeInputs?: Record<string, string>, strictOrdinary=false
): OfflineRunReport {
  const doc = validateDocV2(rawDoc),evaluatedAt=new Date()
  if (!samples.length) throw new Error('请至少提供 1 页本地样本。')

  const sampleMap = new Map<string, string>()
  for (const s of samples) {
    const href = checkSafeUrl(s.url).href
    sampleMap.set(href, s.html)
  }

  const rows: Record<string, string>[] = []
  const columns: string[] = []
  const seenDedup = new Set<string>()
  const logs: string[] = []
  const healedHints: HealedSelectorHint[] = []
  const seenHealedKey = new Set<string>()
  const causalTrace: CausalTraceEntry[] = []
  const fieldObservations = createFieldObservationCounter()
  const stepOutputs: Record<string, { rows: Record<string, string>[]; first?: Record<string, string> }> = {}
  const offlineNetworkTaps = new Map<string, unknown[]>()
  let lastExtractedItem: Record<string, string> = {}
  let traceCounter = 0
  let droppedByTrigger = 0

  function quickDigest(s: string): string {
    let h = 0x811c9dc5
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i)
      h = Math.imul(h, 0x01000193) >>> 0
    }
    return h.toString(16).padStart(8, '0')
  }
  let duplicates = 0
  let pagesVisited = 0
  let halted = false
  let breakDepth = 0

  let currentUrl = checkSafeUrl(doc.root.url).href
  const visitedUrls = new Set<string>()

  function recordHealed(hint: HealedSelectorHint): void {
    const k = `${hint.nodeId}:${hint.fieldId ?? ''}:${hint.suggestedRelativeSelector}:${hint.suggestedAbsSelector}`
    if (seenHealedKey.has(k)) return
    seenHealedKey.add(k)
    healedHints.push(hint)
    logs.push(
      `[自愈重定位] 「${hint.targetName}」主选择器未命中，已通过元素结构指纹自愈（相似度 ${hint.score}），建议更新为 ${
        hint.fieldId ? hint.suggestedRelativeSelector : hint.suggestedAbsSelector
      }`
    )
  }

  function getPageDoc(): Document {
    const html = sampleMap.get(currentUrl)
    if (!html) throw new Error(`找不到网址 ${currentUrl} 对应的本地样本`)
    return parseInertDoc(html)
  }

  let pageDoc = getPageDoc()
  const overlayAlerts = detectBlockingOverlays(pageDoc)
  pagesVisited = 1
  visitedUrls.add(currentUrl)
  const urlHistory: string[] = [currentUrl]
  let revealedScrollBatch = 0
  logs.push(`载入第 1 页样本：${currentUrl}`)

  const isVisibleItem = (el: Element): boolean => {
    if (el.getAttribute('data-filtered-out') === 'true') return false
    const batchAttr = el.getAttribute('data-scroll-batch')
    if (batchAttr !== null) {
      const b = Number(batchAttr)
      if (Number.isFinite(b) && b > revealedScrollBatch) return false
    }
    return true
  }

  function runNodes(
    nodes: readonly ActionNode[],
    loopElement: Element | null,
    loopText = '',
    pagerSeen?: Set<string>
  ): void {
    for (const node of nodes) {
      if (halted || breakDepth > 0) return
      if (node.type === 'navigate') {
        const fromField =
          node.useLoopUrl && node.loopUrlField ? lastExtractedItem[node.loopUrlField] : ''
        const rawUrl = fromField || (node.useLoopUrl && loopText ? loopText : node.url)
        const interpolatedUrl = interpolateScopeTemplate(rawUrl, {
          inputs: scopeInputs,
          item: lastExtractedItem,
          steps: stepOutputs,
          loop: { index: 0, text: loopText },
        })
        const target = checkSafeUrl(interpolatedUrl).href
        const prevUrl = currentUrl
        const prevDoc = pageDoc
        const isNestedSubPage = Boolean(node.useLoopUrl && node.openInNewTab)
        if (target !== currentUrl && sampleMap.has(target)) {
          currentUrl = target
          if (!isNestedSubPage) urlHistory.push(currentUrl)
          revealedScrollBatch = 0
          pageDoc = getPageDoc()
          if (!visitedUrls.has(currentUrl)) {
            visitedUrls.add(currentUrl)
            pagesVisited++
          }
          logs.push(`切换本地样本：${currentUrl}`)
        }
        runNodes(node.children, null, loopText, pagerSeen)
        if (isNestedSubPage && currentUrl !== prevUrl) {
          currentUrl = prevUrl
          pageDoc = prevDoc
        }
      } else if (node.type === 'loop') {
        const maxIter = Math.max(1, node.maxIterations ?? 50)
        if (node.loopType === 'VariableItemList' || node.loopType === 'FixedItemList') {
          const loc = node.locator
          if (!loc || (!loc.value.trim() && !loc.semantic && !loc.fingerprint)) continue
          let items = loc.value.trim()
            ? queryElements(
                resolveInertFrameDoc(pageDoc, loc.frameChain, loc.inIframe, loc.iframeSelector),
                loc.kind,
                loc.value,
                null
              )
            : []
          if (items.length === 0) {
            items = queryLocatorElements(pageDoc, loc, null)
            if (items.length > 0 && loc.fingerprint && items[0]) {
              const targetDoc = resolveInertFrameDoc(
                pageDoc,
                loc.frameChain,
                loc.inIframe,
                loc.iframeSelector
              )
              const reloc = relocateByFingerprint(targetDoc, loc.fingerprint, null)
              if (reloc) {
                recordHealed({
                  nodeId: node.id,
                  targetName: node.name,
                  tierUsed: 'adaptive-fingerprint',
                  score: reloc.score,
                  oldSelector: loc.value,
                  suggestedRelativeSelector:
                    loc.kind === 'xpath' ? reloc.suggestedAbsXPath : reloc.suggestedAbsCss,
                  suggestedAbsSelector:
                    loc.kind === 'xpath' ? reloc.suggestedAbsXPath : reloc.suggestedAbsCss,
                  selectorKind: loc.kind,
                })
              }
            }
          }
          items = items.filter(isVisibleItem).slice(0, maxIter)
          logs.push(`循环列表「${node.name}」命中 ${items.length} 项`)
          for (const item of items) {
            if (halted) return
            runNodes(node.children, item, loopText, pagerSeen)
            if (halted) return
            // Consume this loop immediately, including on the final item.
            // A local break resumes sibling steps; EndWorkflow still returns above.
            if (breakDepth > 0) { breakDepth--; break }
          }
        } else if (node.loopType === 'FixedItem') {
          const smart = node.paginationMode === 'smart'
          const limit = smart ? Infinity : maxIter
          const seenPages = new Set<string>([currentUrl])
          for (let i = 0; smart || i < limit; i++) {
            if (halted) return
            if (breakDepth > 0) {
              breakDepth--
              return
            }
            const loc = node.locator
            const pagerEl = resolvePagerElement(
              pageDoc,
              loc?.value.trim() ? loc : null,
              (kind, value) => queryElements(pageDoc, kind as SelectorKind, value, null),
              { smart, currentUrl, visitedUrls: seenPages }
            )
            if (smart && !pagerEl) {
              logs.push(`[${node.name}] 智能翻页：未找到可用的下一页按钮，已到最后一页`)
            }
            const beforeUrl = currentUrl
            const children =
              smart && loc?.value.trim()
                ? node.children.map(ch =>
                    ch.type === 'click' && !ch.useLoopItem && samePagerLocator(ch.locator, loc)
                      ? { ...ch, useLoopItem: true }
                      : ch
                  )
                : node.children
            runNodes(children, pagerEl, loopText, smart ? seenPages : undefined)
            if (currentUrl === beforeUrl) break
            if (smart) {
              if (seenPages.has(currentUrl)) break
              seenPages.add(currentUrl)
            }
          }
        } else if (node.loopType === 'URLList') {
          for (const u of (node.items ?? []).slice(0, maxIter)) {
            if (halted) return
            if (breakDepth > 0) {
              breakDepth--
              return
            }
            const href = checkSafeUrl(u).href
            if (sampleMap.has(href)) {
              currentUrl = href
              urlHistory.push(currentUrl)
              revealedScrollBatch = 0
              pageDoc = getPageDoc()
              if (!visitedUrls.has(currentUrl)) {
                visitedUrls.add(currentUrl)
                pagesVisited++
              }
            }
            runNodes(node.children, null, href, pagerSeen)
          }
        } else if (node.loopType === 'TextList') {
          for (const txt of (node.items ?? []).slice(0, maxIter)) {
            if (halted) return
            if (breakDepth > 0) {
              breakDepth--
              return
            }
            runNodes(node.children, loopElement, txt, pagerSeen)
          }
        } else if (node.loopType === 'ScrollWeb') {
          const maxScrolls = Math.min(20, Math.max(1, node.scrollCount ?? 2))
          const batches = Array.from(pageDoc.querySelectorAll('[data-scroll-batch]'))
            .map(el => Number(el.getAttribute('data-scroll-batch') ?? '0'))
            .filter(Number.isFinite)
          const highest = batches.length ? Math.max(...batches) : 0
          for (let s = 0; s < maxScrolls && revealedScrollBatch < highest; s++) {
            revealedScrollBatch++
          }
          logs.push(`滚动加载「${node.name}」展开至批次 #${revealedScrollBatch}`)
          runNodes(node.children, loopElement, loopText, pagerSeen)
        } else {
          runNodes(node.children, loopElement, loopText, pagerSeen)
        }
      } else if (node.type === 'condition') {
        for (const br of node.branches) {
          let matched = false
          if (br.mode === 'always') matched = true
          else if (br.mode === 'has_element' || br.mode === 'not_has_element') {
            const exists = Boolean(br.locator) && queryLocatorElements(pageDoc, br.locator!, loopElement).length > 0
            matched = br.mode === 'has_element' ? exists : !exists
          } else if (br.mode === 'contains_text' || br.mode === 'not_contains_text') {
            const txt = (loopElement ?? pageDoc.body)?.textContent ?? ''
            const has = Boolean(br.text) && txt.includes(br.text!)
            matched = br.mode === 'contains_text' ? has : !has
          }
          if (matched) {
            runNodes(br.children, loopElement, loopText, pagerSeen)
            break
          }
        }
      } else if (node.type === 'back_page') {
        if (urlHistory.length > 1) {
          urlHistory.pop()
          const prev = urlHistory[urlHistory.length - 1]!
          if (sampleMap.has(prev)) {
            currentUrl = prev
            revealedScrollBatch = 0
            pageDoc = getPageDoc()
            logs.push(`返回上一页样本：${prev}`)
          }
        }
      } else if (node.type === 'network_tap') {
        const captured: unknown[] = []
        for (const [sUrl, sBody] of sampleMap.entries()) {
          if (sUrl.includes(node.urlPattern)) {
            try {
              captured.push(JSON.parse(sBody))
            } catch {
              // ignore non-json sample
            }
          }
        }
        offlineNetworkTaps.set(node.tapName, captured)
        logs.push(`离线接口旁路「${node.tapName}」匹配 ${captured.length} 个 JSON 样本`)
      } else if (node.type === 'extract_api_tap') {
        const payloads = offlineNetworkTaps.get(node.tapName) ?? []
        const selected =
          node.consumeMode === 'latest' && payloads.length > 0
            ? [payloads[payloads.length - 1]!]
            : payloads
        const tapRows = extractRowsFromApiTapPayload(selected, node.itemsPath, node.fields)
        for (const fm of node.fields) {
          if (!columns.includes(fm.name)) columns.push(fm.name)
        }
        for (const tr of tapRows) {
          if (doc.settings.dedupFields.length > 0) {
            const key = JSON.stringify(doc.settings.dedupFields.map(k => tr[k] ?? ''))
            if (seenDedup.has(key)) {
              duplicates++
              continue
            }
            seenDedup.add(key)
          }
          rows.push(tr)
          lastExtractedItem = tr
        }
        stepOutputs[node.id] = { rows: tapRows, first: tapRows[0] }
        logs.push(`接口旁路提取「${node.name}」产出 ${tapRows.length} 条记录`)
      } else if (node.type === 'dismiss_overlay') {
        const candidates: Element[] = []
        if (node.locator) {
          candidates.push(...queryLocatorElements(pageDoc, node.locator, null))
        }
        for (const cs of node.closeSelectors ?? []) {
          try {
            const btn = pageDoc.querySelector(cs)
            const hostModal = btn?.closest('dialog, [role="dialog"], [aria-modal="true"], div')
            if (hostModal) candidates.push(hostModal)
            else if (btn) candidates.push(btn)
          } catch {
            // ignore invalid selector
          }
        }
        let removed = 0
        for (const el of candidates) {
          const txt = `${el.id} ${el.className} ${(el.textContent ?? '').slice(0, 120)}`
          if (/(?:captcha|turnstile|hcaptcha|recaptcha|geetest|人机验证)/i.test(txt)) continue
          el.remove()
          removed++
        }
        if (removed > 0) logs.push(`已关闭遮罩弹窗「${node.name}」（移除 ${removed} 个遮罩节点）`)
      } else if (node.type === 'click') {
        const loc = node.locator
        if (node.useLoopItem || (loc && (loc.value.trim() || loc.semantic || loc.fingerprint))) {
          const hit = node.useLoopItem
            ? loopElement
            : loc
              ? queryLocatorElements(pageDoc, loc, null)[0]
              : null
          const href = hit?.getAttribute('href')?.trim() ?? ''
          if (hit && pagerControlDisabled(hit)) {
            logs.push(`翻页按钮「${node.name}」已禁用，已到最后一页`)
          } else if (href && !/^(#|javascript:|data:|vbscript:)/i.test(href)) {
            try {
              const nextHref = checkSafeUrl(new URL(href, currentUrl).href).href
              if (pagerSeen?.has(nextHref) && nextHref !== currentUrl) {
                logs.push(`下一页地址已访问过，已到最后一页`)
              } else if (!visitedUrls.has(nextHref) && sampleMap.has(nextHref)) {
                currentUrl = nextHref
                pageDoc = getPageDoc()
                visitedUrls.add(currentUrl)
                pagesVisited++
                logs.push(`本地翻页至第 ${pagesVisited} 页：${currentUrl}`)
              }
            } catch {
              // ignore non-sample link
            }
          }
        }
      } else if (node.type === 'extract_data') {
        const row: Record<string, string> = {}
        let skipRow = false
        const curPageHash = quickDigest(sampleMap.get(currentUrl) ?? '')
        for (const f of node.fields) {
          if (!columns.includes(f.name)) columns.push(f.name)
          const strictOptional=strictOrdinary&&f.allowDefault===true&&f.extractType==='ExtractText'&&f.useRelative&&Boolean(loopElement)
          const strictHit=()=>{const selector=staticLocator(f.selectorKind,f.relativeSelector,'row');if(!selector)throw Error('缺项字段的定位无效。')
            const hits=Array.from(loopElement!.querySelectorAll(selector));if(hits.length>1)throw Error('字段「'+f.name+'」命中多个元素，未使用缺项标记。')
            if(!hits.length)return {value:null,tier:'Miss' as const}
            const el=hits[0];if(!el)return {value:null,tier:'Miss' as const};if(!el.matches('a,article,section,li,tr,td,p,div,span,h1,h2,h3,h4,h5,h6,strong,time'))throw Error('字段不是普通文字。')
            const copy=el.cloneNode(true) as Element;copy.querySelectorAll('script,style').forEach(n=>n.remove());return{value:(copy.textContent??'').trim().replace(/\s+/g,' '),tier:'Tier1-Primary' as const}}
          const resolved = strictOptional?strictHit():resolveFieldFiveTier(
            pageDoc,
            currentUrl,
            node.id,
            f,
            node.useLoopItem ? loopElement : null,
            recordHealed,evaluatedAt
          )
          fieldObservations.recordLocatorResult(f.name, node.id, resolved.tier)
          const rawVal = resolved.value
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
          const cleaned = applyCleaners(val, f.cleaners)
          if (val !== cleaned) fieldObservations.recordCleanerChanged()
          row[f.name] = cleaned
          if (causalTrace.length < 60) {
            causalTrace.push({
              stepIndex: ++traceCounter,
              nodeId: node.id,
              nodeName: node.name,
              pageHash: curPageHash,
              fieldName: f.name,
              hitTier: resolved.tier,
              rawPreview: val.slice(0, 64),
              cleanedPreview: cleaned.slice(0, 64),
              changedByCleaner: val !== cleaned,
            })
          }
        }
        if (skipRow) continue

        const trg = evaluateTriggers(node.triggers,row,evaluatedAt,strictOrdinary)
        if (trg.action === 'NotSave') {
          droppedByTrigger++
          logs.push(`触发器「${trg.triggerName}」丢弃 1 条记录`)
          continue
        }
        if (trg.action === 'BreakLoop') {
          breakDepth = trg.loopLevel + 1
          logs.push(`触发器「${trg.triggerName}」跳出循环`)
          return
        }
        if (trg.action === 'EndWorkflow') {
          halted = true
          logs.push(`触发器「${trg.triggerName}」提前结束流程`)
          return
        }

        if (node.mergeWithParentRow && rows.length > 0) {
          Object.assign(rows[rows.length - 1]!, row)
          lastExtractedItem = rows[rows.length - 1]!
        } else {
          if (doc.settings.dedupFields.length > 0) {
            const keyVals=doc.settings.dedupFields.map(k=>row[k]??'');const key=strictOrdinary?(keyVals.some(v=>!v.trim())?null:JSON.stringify([keyVals,node.fields.map(f=>row[f.name])])):JSON.stringify(keyVals)
            if (key!==null&&seenDedup.has(key)) {
              duplicates++
              continue
            }
            if(key!==null)seenDedup.add(key)
          }
          rows.push(row)
          lastExtractedItem = row
        }
        const prevStep = stepOutputs[node.id]
        if (prevStep) {
          prevStep.rows.push(row)
        } else {
          stepOutputs[node.id] = { rows: [row], first: row }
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

  runNodes([doc.root], null)
  return {
    rows,
    columns,
    droppedByTrigger,
    duplicates,
    pagesVisited,
    logs,
    healedHints: healedHints.length > 0 ? healedHints : undefined,
    overlayAlerts: overlayAlerts.length > 0 ? overlayAlerts : undefined,
    causalTrace,
    fieldObservationTrace: fieldObservations.snapshot(),
  }
}

function stableClassToken(el: Element): string {
  for (const cls of Array.from(el.classList)) {
    if (/^[a-zA-Z][a-zA-Z0-9_-]{1,36}$/.test(cls) && !isHashOrUtilityClass(cls)) {
      return cls
    }
  }
  return ''
}

function breadcrumbOf(el: Element): string {
  const parts: string[] = []
  let cur: Element | null = el
  while (cur && cur.localName !== 'html' && parts.length < 6) {
    const cls = stableClassToken(cur)
    parts.unshift(cls ? `${cur.localName}.${cls}` : cur.localName)
    cur = cur.parentElement
  }
  return parts.join(' > ')
}

export function inspectSampleCandidates(html: string): SampleListCandidate[] {
  const doc = parseInertDoc(html)
  const queries = [
    'ul.book-grid > li',
    'article',
    'li',
    'tbody > tr',
    '.card',
    '.item',
    '.entry',
  ]
  const out: SampleListCandidate[] = []
  const seen = new Set<string>()

  for (const sel of queries) {
    let matches: Element[] = []
    try {
      matches = Array.from(doc.querySelectorAll(sel))
    } catch {
      continue
    }
    if (matches.length < 2) continue
    const first = matches[0]!
    const sig = `${first.parentElement?.localName ?? ''}:${first.localName}:${matches.length}`
    if (seen.has(sig)) continue
    seen.add(sig)

    const cls = stableClassToken(first)
    const css = cls ? `${first.localName}.${cls}` : sel
    const xpath = cls
      ? `//${first.localName}[contains(concat(' ',normalize-space(@class),' '),' ${cls} ')]`
      : `//${first.localName}`

    const fields: SampleFieldCandidate[] = []
    const leafWalk = (node: Element, relPath: string, depth: number) => {
      if (fields.length >= 8 || depth > 4) return
      const kids = Array.from(node.children)
      if (kids.length === 0 || node.localName === 'a') {
        const txt = (node.textContent ?? '').trim()
        if (txt) {
          const nCls = stableClassToken(node)
          const fCss = nCls ? `${node.localName}.${nCls}` : relPath
          const fXpath = nCls
            ? `.//${node.localName}[contains(concat(' ',normalize-space(@class),' '),' ${nCls} ')]`
            : `.//${node.localName}`
          fields.push({
            name: node.localName === 'a' ? '链接标题' : nCls || node.localName,
            tag: node.localName,
            sampleText: txt.slice(0, 60),
            css: fCss,
            xpath: fXpath,
            extractType: node.localName === 'a' ? 'ExtractHref' : 'ExtractText',
          })
        }
        return
      }
      for (const k of kids.slice(0, 8)) {
        leafWalk(k, `${relPath} > ${k.localName}`, depth + 1)
      }
    }
    for (const k of Array.from(first.children).slice(0, 8)) {
      leafWalk(k, k.localName, 1)
    }

    out.push({
      id: `cand-${out.length + 1}`,
      label: `${css} (${matches.length} 项)`,
      breadcrumb: breadcrumbOf(first),
      count: matches.length,
      css,
      xpath,
      fields,
    })
    if (out.length >= 4) break
  }
  return out
}
