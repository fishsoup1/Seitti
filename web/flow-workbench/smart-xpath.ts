import { validateDocV2 } from './dsl'
import { isolateListSelector } from './scoped-list-selector'
import type { ActionNode, ExtractField, WorkflowDocV2 } from './dsl'
import {
  BLOCKED_TAGS,
  BUSINESS_VALUE_RE,
  SEMANTIC_ROW_TAG,
  buildCleanSelectorsForElement,
  captureElementFingerprint,
  orderPaginationXPaths,
  stableClassOf,
} from './smart-xpath-stability'
import type {
  OverlayDetection,
  PaginationKind,
  RecognizedFieldSpec,
  SmartRecognitionCandidate,
} from './smart-xpath-stability'
export * from './smart-xpath-stability'
export * from './smart-xpath-chain'

const HUMAN_GATE_RE =
  /(?:captcha|turnstile|hcaptcha|recaptcha|geetest|cf-challenge|verify\s+you\s+are\s+human|人机验证|安全验证|拖动滑块)/i
const BENIGN_OVERLAY_HINT_RE =
  /(?:cookie[-_]?banner|cookie[-_]?consent|gdpr|modal[-_]?(?:backdrop|overlay|mask|wrap|dialog)|popup[-_]?overlay|newsletter[-_]?modal|consent[-_]?bar|onboarding[-_]?modal)/i
const BENIGN_CLOSE_TEXT_RE =
  /^(?:关闭|我知道了|同意|接受|全部接受|暂不|跳过|取消|×|✕|x|close|accept|accept all|got it|dismiss)$/i

export function detectBlockingOverlays(htmlOrDoc: string | Document): OverlayDetection[] {
  const doc =
    typeof htmlOrDoc === 'string'
      ? new DOMParser().parseFromString(htmlOrDoc, 'text/html')
      : htmlOrDoc
  const out: OverlayDetection[] = []
  const seen = new Set<Element>()

  for (const el of Array.from(doc.querySelectorAll('body *')).slice(0, 600)) {
    if (seen.has(el)) continue
    const id = el.getAttribute('id') ?? ''
    const cls = el.getAttribute('class') ?? ''
    const role = (el.getAttribute('role') ?? '').toLowerCase()
    const ariaModal = (el.getAttribute('aria-modal') ?? '').toLowerCase()
    const style = (el.getAttribute('style') ?? '').toLowerCase()
    const zMatch = /z-index\s*:\s*(\d+)/.exec(style)
    const highFixed =
      /position\s*:\s*(?:fixed|sticky)/.test(style) &&
      zMatch !== null &&
      Number(zMatch[1]) >= 50

    const isDialog =
      el.localName === 'dialog' ||
      role === 'dialog' ||
      role === 'alertdialog' ||
      ariaModal === 'true' ||
      BENIGN_OVERLAY_HINT_RE.test(`${id} ${cls}`) ||
      highFixed

    if (!isDialog) continue
    seen.add(el)

    const combinedText = `${id} ${cls} ${(el.textContent ?? '').slice(0, 240)}`
    const selBuilt = buildCleanSelectorsForElement(el, null)
    const overlaySelector = id && !BUSINESS_VALUE_RE.test(id) ? `#${id}` : selBuilt.absCss

    if (HUMAN_GATE_RE.test(combinedText)) {
      out.push({
        id: `ov_${out.length + 1}`,
        kind: 'human_gate_notice',
        overlaySelector,
        closeSelector: null,
        summary: `检测到人机验证提示层（${overlaySelector}）：工作台严禁自动绕过，请插入「人工暂停」节点在可见窗口手动完成。`,
      })
      continue
    }

    let closeSelector: string | null = null
    const buttons = Array.from(
      el.querySelectorAll('button, [role="button"], a, input[type="button"]')
    )
    for (const btn of buttons) {
      const bId = (btn.getAttribute('id') ?? '').trim()
      const bAria = (btn.getAttribute('aria-label') ?? '').trim()
      const bCls = (btn.getAttribute('class') ?? '').trim()
      const bTxt = (btn.textContent ?? '').replace(/\s+/g, ' ').trim()
      const isClose =
        BENIGN_CLOSE_TEXT_RE.test(bTxt) ||
        /(?:关闭|close|dismiss|accept)/i.test(bAria) ||
        /(?:close|dismiss|accept)/i.test(bCls)
      if (isClose) {
        if (bId && !BUSINESS_VALUE_RE.test(bId)) {
          closeSelector = `#${bId}`
        } else if (bAria && bAria.length <= 24) {
          closeSelector = `${btn.localName}[aria-label="${bAria.replace(/"/g, '')}"]`
        } else {
          const btnBuilt = buildCleanSelectorsForElement(btn, el)
          closeSelector = `${overlaySelector} ${btnBuilt.relativeCss}`.trim()
        }
        break
      }
    }

    out.push({
      id: `ov_${out.length + 1}`,
      kind: 'benign_overlay',
      overlaySelector,
      closeSelector,
      summary: closeSelector
        ? `检测到普通弹窗/横幅遮罩（${overlaySelector}），可一键插入前置关闭动作（${closeSelector}）`
        : `检测到普通弹窗/横幅遮罩（${overlaySelector}）`,
    })
  }

  return out.slice(0, 5)
}

function subtreeShape(el: Element, depth = 2): string {
  const tokens: string[] = []
  function walk(node: Element, d: number): void {
    if (tokens.length >= 28) return
    tokens.push(node.localName)
    if (d > 0) {
      for (const ch of Array.from(node.children).slice(0, 8)) {
        walk(ch, d - 1)
      }
    }
    tokens.push('/')
  }
  walk(el, depth)
  return tokens.join(' ')
}

function buildBreadcrumb(el: Element): string {
  const chain: string[] = []
  let cur: Element | null = el
  while (cur && cur.localName !== 'html' && chain.length < 6) {
    const cls = stableClassOf(cur)
    chain.unshift(cls ? `${cur.localName}.${cls}` : cur.localName)
    cur = cur.parentElement
  }
  return chain.join(' > ')
}

function detectPaginationInDoc(doc: Document): {
  kind: PaginationKind
  primary: string | null
  candidates: string[]
} {
  const controls = Array.from(doc.querySelectorAll('a, button'))
  const rawCands: string[] = []
  let kind: PaginationKind = 'none'

  for (const el of controls) {
    const txt = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
    const rel = (el.getAttribute('rel') ?? '').toLowerCase()
    const aria = (el.getAttribute('aria-label') ?? '').toLowerCase()
    const cls = stableClassOf(el)
    const tag = el.localName

    const isLoadMore = /^(?:加载更多|查看更多|load\s*more|show\s*more)$/i.test(txt)
    const isNext =
      rel === 'next' ||
      aria.includes('next') ||
      aria.includes('下一页') ||
      /^(?:下一页|下页|next|›|»|>)$/i.test(txt)

    if (!isLoadMore && !isNext) continue
    if (kind === 'none') {
      kind = isLoadMore ? 'loadMore' : 'nextPage'
    }

    if (rel === 'next') {
      rawCands.push(`//${tag}[@rel='next']`)
    }
    if (txt && txt.length <= 16 && !/\d{2,}/.test(txt)) {
      rawCands.push(`//${tag}[normalize-space()='${txt.replace(/'/g, '')}']`)
    }
    if (cls) {
      rawCands.push(`//${tag}[contains(concat(' ',normalize-space(@class),' '),' ${cls} ')]`)
    }
    if (el.parentElement) {
      const siblings = Array.from(el.parentElement.children).filter(s => s.localName === tag)
      const idx = siblings.indexOf(el) + 1
      const pCls = stableClassOf(el.parentElement)
      const pPrefix = pCls
        ? `//${el.parentElement.localName}[contains(concat(' ',normalize-space(@class),' '),' ${pCls} ')]`
        : `//${el.parentElement.localName}`
      rawCands.push(`${pPrefix}/${tag}[${idx}]`)
    }
  }

  const ordered = orderPaginationXPaths(rawCands)
  return {
    kind,
    primary: ordered[0] ?? null,
    candidates: ordered,
  }
}

export function smartRecognizePage(html: string): SmartRecognitionCandidate[] {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  for (const bad of doc.querySelectorAll(BLOCKED_TAGS)) bad.remove()

  const hasLazyHint =
    doc.querySelector(
      '[loading="lazy"], [data-src], [data-infinite-scroll], [data-lazy-load], [data-scroll-batch], .infinite-scroll, .infinite-scroll-sentinel'
    ) !== null
  const pagination = detectPaginationInDoc(doc)

  type ScoredGroup = {
    score: number
    candidate: SmartRecognitionCandidate
  }
  const scored: ScoredGroup[] = []
  const seenKey = new Set<string>()
  const selectorCache = new Map<string, Element[]>()

  for (const parent of Array.from(doc.querySelectorAll('body, body *'))) {
    if (
      parent.closest(
        'nav, header, footer, aside, [role="navigation"], .nav-list, .sidebar, .side_categories, .breadcrumb'
      )
    ) {
      continue
    }
    const kids = Array.from(parent.children)
    if (kids.length < 2 || kids.length > 120) continue

    const buckets = new Map<string, Element[]>()
    for (const child of kids) {
      if (/^(?:nav|header|footer|aside)$/i.test(child.localName)) continue
      const key = `${child.localName}|${subtreeShape(child, 2)}`
      const list = buckets.get(key) ?? []
      list.push(child)
      buckets.set(key, list)
    }

    for (const [, cohort] of buckets) {
      if (cohort.length < 2) continue
      const rawRow = cohort[0]!
      if ((rawRow.textContent ?? '').trim().length < 2) continue

      // Unwrap single-child grid column wrappers like <li class="col-md-3"><article class="product_pod">
      const unwrapSingleChild =
        rawRow.children.length === 1 &&
        cohort.every(
          r => r.children.length === 1 && r.children[0]?.localName === rawRow.children[0]?.localName
        ) &&
        Boolean(stableClassOf(rawRow.children[0]!)) &&
        !stableClassOf(rawRow)

      const sampleRow = unwrapSingleChild ? rawRow.children[0]! : rawRow
      const effectiveCohort = unwrapSingleChild ? cohort.map(r => r.children[0]!) : cohort

      const rowCls = stableClassOf(sampleRow)
      const sharedCls =
        rowCls && effectiveCohort.every(r => r.classList.contains(rowCls)) ? rowCls : ''
      const parentCls = stableClassOf(parent)

      let listCss: string
      let listXPath: string
      if (unwrapSingleChild) {
        const wrapTag = rawRow.localName
        const pCss = parentCls ? `${parent.localName}.${parentCls}` : parent.localName
        listCss = `${pCss} > ${wrapTag} > ${sampleRow.localName}${sharedCls ? `.${sharedCls}` : ''}`
        const pXp = parentCls
          ? `//${parent.localName}[contains(concat(' ',normalize-space(@class),' '),' ${parentCls} ')]`
          : `//${parent.localName}`
        const innerXp = sharedCls
          ? `${sampleRow.localName}[contains(concat(' ',normalize-space(@class),' '),' ${sharedCls} ')]`
          : sampleRow.localName
        listXPath = `${pXp}/${wrapTag}/${innerXp}`
      } else {
        listCss = parentCls
          ? `${parent.localName}.${parentCls} > ${sampleRow.localName}${sharedCls ? `.${sharedCls}` : ''}`
          : `${parent.localName} > ${sampleRow.localName}${sharedCls ? `.${sharedCls}` : ''}`
        const parentXp = parentCls
          ? `//${parent.localName}[contains(concat(' ',normalize-space(@class),' '),' ${parentCls} ')]`
          : `//${parent.localName}`
        const rowXp = sharedCls
          ? `${sampleRow.localName}[contains(concat(' ',normalize-space(@class),' '),' ${sharedCls} ')]`
          : sampleRow.localName
        listXPath = `${parentXp}/${rowXp}`
      }

      const scoped = isolateListSelector(parent, effectiveCohort, listCss, listXPath, selectorCache)
      if (!scoped) continue
      listCss = scoped.css
      listXPath = scoped.xpath
      if (seenKey.has(listXPath)) continue
      seenKey.add(listXPath)

      const fields: RecognizedFieldSpec[] = []
      const usedRel = new Set<string>()

      const collectLeaves = (el: Element, cssTrail: string, xpTrail: string, depth: number) => {
        if (fields.length >= 8 || depth > 4) return
        const children = Array.from(el.children)
        if (el.localName === 'img') {
          const src = (el.getAttribute('src') ?? '').trim()
          if (src && !usedRel.has(xpTrail + '@src')) {
            usedRel.add(xpTrail + '@src')
            fields.push({
              name: fields.some(f => f.name === '图片') ? `图片_${fields.length + 1}` : '图片',
              sampleText: src.slice(0, 48),
              relativeXPath: xpTrail,
              relativeCss: cssTrail,
              extractType: 'ExtractSrc',
              fingerprint: captureElementFingerprint(el, sampleRow),
            })
          }
          return
        }
        if (children.length === 0 || el.localName === 'a') {
          const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
          if (!text && el.localName === 'a' && children.length > 0) {
            // Image-wrapping anchor (e.g. <a><img src="..."></a>): recurse to capture the inner <img>
            for (const ch of children.slice(0, 4)) {
              const cCls = stableClassOf(ch)
              const nextCss = cCls ? `${cssTrail} > ${ch.localName}.${cCls}` : `${cssTrail} > ${ch.localName}`
              const nextXp = cCls
                ? `${xpTrail}/${ch.localName}[contains(concat(' ',normalize-space(@class),' '),' ${cCls} ')]`
                : `${xpTrail}/${ch.localName}`
              collectLeaves(ch, nextCss, nextXp, depth + 1)
            }
            return
          }
          if (text && !usedRel.has(xpTrail)) {
            usedRel.add(xpTrail)
            const cls = stableClassOf(el)
            const parentCls = el.parentElement ? stableClassOf(el.parentElement) : ''
            const clsHint = `${cls} ${parentCls}`.toLowerCase()
            const semanticName =
              /(?:^|[\s_-])price(?:$|[\s_-])|price_color/.test(clsHint) || /^[¥$€£]\s*\d|[¥$€£]\d/.test(text)
                ? '价格'
                : /(?:^|[\s_-])title(?:$|[\s_-])/.test(clsHint) || /^h[1-4]$/.test(el.parentElement?.localName ?? '') || /^h[1-4]$/.test(el.localName)
                  ? '标题'
                  : /(?:^|[\s_-])(desc|description|summary|intro)(?:$|[\s_-])/.test(clsHint)
                    ? '描述'
                    : /(?:^|[\s_-])(comment|review|reply)(?:$|[\s_-])/.test(clsHint) || /^(?:评论|评价)\s*\d|\d+\s*条?(?:评论|评价)/.test(text)
                      ? '评论'
                      : /(?:^|[\s_-])(cat|category)(?:$|[\s_-])/.test(clsHint)
                        ? '分类'
                        : /(?:^|[\s_-])(rating|score)(?:$|[\s_-])/.test(clsHint)
                          ? '评分'
                          : /(?:^|[\s_-])author(?:$|[\s_-])/.test(clsHint)
                            ? '作者'
                            : /(?:^|[\s_-])(date|time)(?:$|[\s_-])/.test(clsHint) || el.localName === 'time'
                              ? '日期'
                              : /(?:^|[\s_-])(tag|badge)(?:$|[\s_-])/.test(clsHint)
                                ? '标签'
                                : cls || `字段_${fields.length + 1}`
            const leafFp = captureElementFingerprint(el, sampleRow)
            fields.push({
              name: fields.some(f => f.name === semanticName)
                ? `${semanticName}_${fields.length + 1}`
                : semanticName,
              sampleText: text.slice(0, 48),
              relativeXPath: xpTrail,
              relativeCss: cssTrail,
              extractType: 'ExtractText',
              fingerprint: leafFp,
            })
            if (el.localName === 'a' && el.getAttribute('href') && fields.length < 8) {
              const linkName = semanticName === '标题' ? '标题链接' : '链接'
              fields.push({
                name: fields.some(f => f.name === linkName) ? `${linkName}_${fields.length + 1}` : linkName,
                sampleText: (el.getAttribute('href') ?? '').slice(0, 48),
                relativeXPath: xpTrail,
                relativeCss: cssTrail,
                extractType: 'ExtractHref',
                fingerprint: leafFp,
              })
            }
          }
          return
        }
        for (const ch of children.slice(0, 8)) {
          const cCls = stableClassOf(ch)
          const nextCss = cCls ? `${cssTrail} > ${ch.localName}.${cCls}` : `${cssTrail} > ${ch.localName}`
          const nextXp = cCls
            ? `${xpTrail}/${ch.localName}[contains(concat(' ',normalize-space(@class),' '),' ${cCls} ')]`
            : `${xpTrail}/${ch.localName}`
          collectLeaves(ch, nextCss, nextXp, depth + 1)
        }
      }

      for (const topCh of Array.from(sampleRow.children).slice(0, 8)) {
        const cCls = stableClassOf(topCh)
        const cCss = cCls ? `${topCh.localName}.${cCls}` : topCh.localName
        const cXp = cCls
          ? `./${topCh.localName}[contains(concat(' ',normalize-space(@class),' '),' ${cCls} ')]`
          : `./${topCh.localName}`
        collectLeaves(topCh, cCss, cXp, 1)
      }

      if (fields.length > 1 && fields[0]?.extractType === 'ExtractSrc') {
        const titleIdx = fields.findIndex(f => f.name === '标题')
        if (titleIdx > 0) {
          const leadImg = fields.splice(0, 1)[0]!
          const newTitleIdx = fields.findIndex(f => f.name === '标题')
          const insertAt =
            fields[newTitleIdx + 1]?.name === '标题链接' ? newTitleIdx + 2 : newTitleIdx + 1
          fields.splice(insertAt, 0, leadImg)
        }
      }

      if (fields.length === 0) {
        fields.push({
          name: '内容',
          sampleText: (sampleRow.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 48),
          relativeXPath: '.',
          relativeCss: ':scope',
          extractType: 'ExtractText',
        })
      }

      const semanticBonus = SEMANTIC_ROW_TAG.test(sampleRow.localName) ? 25 : 0
      const classBonus = sharedCls ? 25 : 0
      const richCardBonus = fields.some(f => f.name.startsWith('价格') || f.extractType === 'ExtractSrc')
        ? 30
        : 0
      const score =
        Math.min(cohort.length, 25) * 5 +
        fields.length * 16 +
        semanticBonus +
        classBonus +
        richCardBonus

      scored.push({
        score,
        candidate: {
          id: `smart_${scored.length + 1}`,
          title: `${listCss}（${cohort.length} 项 · ${fields.length} 字段）`,
          breadcrumb: buildBreadcrumb(sampleRow),
          itemCount: cohort.length,
          listXPath,
          listCss,
          listFingerprint: captureElementFingerprint(sampleRow, null),
          fields,
          paginationKind: pagination.kind,
          paginationXPath: pagination.primary,
          paginationCandidates: pagination.candidates,
          scrollHint: hasLazyHint ? 'LazyScroll' : 'Static',
        },
      })
    }
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map(x => x.candidate)
}

export function buildWorkflowFromRecognition(
  baseDoc: WorkflowDocV2,
  pageUrl: string,
  candidate: SmartRecognitionCandidate,
  options: {
    enablePagination: boolean
    enableScroll: boolean
    preferXPath?: boolean
  }
): WorkflowDocV2 {
  const useXp = options.preferXPath ?? true
  const extractFields: ExtractField[] = candidate.fields.map((f, idx) => ({
    id: `f_auto_${idx + 1}`,
    name: f.name,
    extractType: f.extractType,
    selectorKind: useXp ? 'xpath' : 'css',
    useRelative: true,
    relativeSelector: useXp ? f.relativeXPath : f.relativeCss,
    absSelector: useXp
      ? `${candidate.listXPath}/${f.relativeXPath.replace(/^\.\//, '')}`
      : `${candidate.listCss} ${f.relativeCss}`,
    adaptiveHeal: true,
    fingerprint: f.fingerprint,
    cleaners: f.extractType === 'ExtractText' ? [{ type: 'Trim' }, { type: 'HtmlDecode' }] : [],
  }))

  const listLoop: ActionNode = {
    id: 'step_loop_items',
    type: 'loop',
    name: '循环列表',
    loopType: 'VariableItemList',
    maxIterations: 100,
    dedupOnScroll: true,
    locator: {
      kind: useXp ? 'xpath' : 'css',
      value: useXp ? candidate.listXPath : candidate.listCss,
      fingerprint: candidate.listFingerprint,
    },
    children: [
      {
        id: 'step_extract_1',
        type: 'extract_data',
        name: '提取列表数据',
        useLoopItem: true,
        fields: extractFields,
        triggers: [],
      },
    ],
  }

  const innerSteps: ActionNode[] = []
  if (options.enableScroll) {
    innerSteps.push({
      id: 'step_scroll_1',
      type: 'loop',
      name: '滚动网页',
      loopType: 'ScrollWeb',
      scrollMode: 'bottom',
      scrollCount: 2,
      intervalMs: 800,
      stopWhenUnchanged: true,
      children: [listLoop],
    })
  } else {
    innerSteps.push(listLoop)
  }

  let rootChildren: ActionNode[] = innerSteps
  if (options.enablePagination && candidate.paginationXPath) {
    const pagerLoc = { kind: 'xpath' as const, value: candidate.paginationXPath }
    rootChildren = [
      {
        id: 'step_loop_page',
        type: 'loop',
        name: '循环翻页',
        loopType: 'FixedItem',
        maxIterations: 20,
        locator: pagerLoc,
        children: [
          ...innerSteps,
          {
            id: 'step_click_next',
            type: 'click',
            name: '点击翻页',
            useLoopItem: true,
            locator: pagerLoc,
            ajaxLoad: candidate.paginationKind === 'loadMore',
          },
        ],
      },
    ]
  }

  return validateDocV2({
    ...baseDoc,
    root: {
      id: 'step_nav_1',
      type: 'navigate',
      name: '打开网页',
      url: pageUrl,
      timeoutSec: baseDoc.settings.timeoutSec,
      blockPopup: true,
      children: rootChildren,
    },
  })
}
