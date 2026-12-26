import { validateDocV2 } from './dsl'
import type { ActionNode, FlowSample, WorkflowDocV2 } from './dsl'
import { evaluateOfflineSample } from './offline-eval'
import type { OfflineRunReport } from './offline-eval'

export type WorkflowRecipeCategory =
  | 'catalog'
  | 'article_markdown'
  | 'quotes_feed'
  | 'scroll_feed'
  | 'news'
  | 'jobs'
  | 'table_notice'
  | 'form_search'
  | 'detail_drill'
  | 'custom'

export type WorkflowRecipe = {
  id: string
  title: string
  category: WorkflowRecipeCategory
  description: string
  tags?: string[]
  defaultUrl?: string
  rootChildren: ActionNode[]
  dedupFields: string[]
}

export type WorkflowBranchSnapshot = {
  id: string
  label: string
  createdAtIso: string
  doc: WorkflowDocV2
  rowCount: number
  columns: string[]
  nullCellRatio: number
  sampleRows: Record<string, string>[]
}

export type BranchDiffReport = {
  baselineLabel: string
  rowCountDelta: number
  nullRatioBefore: number
  nullRatioAfter: number
  addedColumns: string[]
  removedColumns: string[]
  cellDiffs: Array<{
    rowIndex: number
    column: string
    before: string
    after: string
  }>
}

export function computeContentDigest(input: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193) >>> 0
    h2 ^= c ^ (i & 0xff)
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}

export class FixtureTrialCache {
  private readonly maxEntries: number
  private readonly map = new Map<string, OfflineRunReport>()

  constructor(maxEntries = 32) {
    this.maxEntries = Math.max(4, maxEntries)
  }

  get size(): number {
    return this.map.size
  }

  clear(): void {
    this.map.clear()
  }

  evaluate(
    doc: WorkflowDocV2,
    samples: readonly FlowSample[]
  ): { report: OfflineRunReport; cacheHit: boolean; cacheKey: string } {
    const docSig = computeContentDigest(JSON.stringify(doc))
    const sampleSig = samples
      .map(s => `${s.url}#${computeContentDigest(s.html.replace(/\s+/g, ' ').trim())}`)
      .join('|')
    const cacheKey = `${docSig}:${computeContentDigest(sampleSig)}`
    const hit = this.map.get(cacheKey)
    if (hit) {
      // Refresh LRU order
      this.map.delete(cacheKey)
      this.map.set(cacheKey, hit)
      return { report: hit, cacheHit: true, cacheKey }
    }
    const fresh = evaluateOfflineSample(doc, samples)
    if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value
      if (oldest !== undefined) this.map.delete(oldest)
    }
    this.map.set(cacheKey, fresh)
    return { report: fresh, cacheHit: false, cacheKey }
  }
}

function calcNullRatio(rows: readonly Record<string, string>[], cols: readonly string[]): number {
  if (rows.length === 0 || cols.length === 0) return 0
  let empty = 0
  const total = rows.length * cols.length
  for (const r of rows) {
    for (const c of cols) {
      if (!(r[c] ?? '').trim()) empty++
    }
  }
  return Math.round((empty / total) * 1000) / 1000
}

export function createBranchSnapshot(
  label: string,
  doc: WorkflowDocV2,
  report: OfflineRunReport
): WorkflowBranchSnapshot {
  const checked = validateDocV2(doc)
  return {
    id: `br_${computeContentDigest(label + JSON.stringify(checked)).slice(0, 8)}`,
    label: label.trim() || '基线分支',
    createdAtIso: new Date().toISOString().slice(0, 19).replace('T', ' '),
    doc: structuredClone(checked),
    rowCount: report.rows.length,
    columns: [...report.columns],
    nullCellRatio: calcNullRatio(report.rows, report.columns),
    sampleRows: report.rows.slice(0, 20).map(r => ({ ...r })),
  }
}

export function compareWorkflowBranches(
  baseline: WorkflowBranchSnapshot,
  currentReport: OfflineRunReport
): BranchDiffReport {
  const baseCols = new Set(baseline.columns)
  const curCols = new Set(currentReport.columns)
  const addedColumns = currentReport.columns.filter(c => !baseCols.has(c))
  const removedColumns = baseline.columns.filter(c => !curCols.has(c))
  const sharedCols = currentReport.columns.filter(c => baseCols.has(c))

  const cellDiffs: BranchDiffReport['cellDiffs'] = []
  const maxCheck = Math.min(baseline.sampleRows.length, currentReport.rows.length, 10)
  for (let i = 0; i < maxCheck && cellDiffs.length < 8; i++) {
    const bRow = baseline.sampleRows[i] ?? {}
    const cRow = currentReport.rows[i] ?? {}
    for (const col of sharedCols) {
      const bv = bRow[col] ?? ''
      const cv = cRow[col] ?? ''
      if (bv !== cv) {
        cellDiffs.push({ rowIndex: i + 1, column: col, before: bv, after: cv })
        if (cellDiffs.length >= 8) break
      }
    }
  }

  return {
    baselineLabel: baseline.label,
    rowCountDelta: currentReport.rows.length - baseline.rowCount,
    nullRatioBefore: baseline.nullCellRatio,
    nullRatioAfter: calcNullRatio(currentReport.rows, currentReport.columns),
    addedColumns,
    removedColumns,
    cellDiffs,
  }
}

export const BUILTIN_WORKFLOW_RECIPES: readonly WorkflowRecipe[] = [
  {
    id: 'recipe_ecommerce_books',
    title: '图书/电商列表提取 + 价格数值清洗',
    category: 'catalog',
    description: '适用于商品或图书网格列表（如 books.toscrape），内置价格正则提取与空标题拦截触发器。',
    dedupFields: ['标题'],
    rootChildren: [
      {
        id: 'step_loop_items',
        type: 'loop',
        name: '商品卡片列表',
        loopType: 'VariableItemList',
        maxIterations: 100,
        locator: { kind: 'css', value: 'article.product_pod, ul.book-grid > li.book-card' },
        children: [
          {
            id: 'step_extract_1',
            type: 'extract_data',
            name: '提取商品字段',
            useLoopItem: true,
            fields: [
              {
                id: 'f_title',
                name: '标题',
                extractType: 'ExtractText',
                selectorKind: 'css',
                useRelative: true,
                relativeSelector: 'h3 a',
                absSelector: 'article.product_pod h3 a',
                cleaners: [{ type: 'Trim' }, { type: 'HtmlDecode' }],
              },
              {
                id: 'f_price',
                name: '价格',
                extractType: 'ExtractText',
                selectorKind: 'css',
                useRelative: true,
                relativeSelector: '.price_color, .price',
                absSelector: '.price_color, .price',
                cleaners: [{ type: 'Trim' }, { type: 'RegMatch', pattern: '[0-9]+(?:\\.[0-9]+)?' }],
              },
              {
                id: 'f_link',
                name: '详情链接',
                extractType: 'ExtractHref',
                selectorKind: 'css',
                useRelative: true,
                relativeSelector: 'h3 a',
                absSelector: 'article.product_pod h3 a',
                cleaners: [{ type: 'Trim' }],
              },
            ],
            triggers: [
              {
                id: 'trg_non_empty',
                name: '丢弃空标题行',
                enabled: true,
                priority: 1,
                action: 'NotSave',
                loopLevel: 0,
                groups: [{ conditions: [{ field: '标题', op: 'StringEmpty', value: '' }] }],
              },
            ],
          },
        ],
      },
    ],
  },
  {
    id: 'recipe_article_fit_markdown',
    title: '文章/文档正文 Fit-Markdown 净室归档',
    category: 'article_markdown',
    description: '自动剔除导航、侧边栏与链接农场噪音，输出适合知识库与大模型的净室 Markdown。',
    dedupFields: ['页面网址'],
    rootChildren: [
      {
        id: 'step_extract_1',
        type: 'extract_data',
        name: '提取净室文档',
        useLoopItem: false,
        triggers: [],
        fields: [
          {
            id: 'f_doc_title',
            name: '文章标题',
            extractType: 'ExtractPageTitle',
            selectorKind: 'css',
            useRelative: false,
            relativeSelector: '',
            absSelector: 'title',
            cleaners: [{ type: 'Trim' }],
          },
          {
            id: 'f_doc_url',
            name: '页面网址',
            extractType: 'ExtractPageURL',
            selectorKind: 'css',
            useRelative: false,
            relativeSelector: '',
            absSelector: 'body',
            cleaners: [],
          },
          {
            id: 'f_doc_md',
            name: '净室正文Markdown',
            extractType: 'ExtractFitMarkdown',
            selectorKind: 'css',
            useRelative: false,
            relativeSelector: '',
            absSelector: 'main, article, body',
            cleaners: [{ type: 'Trim' }],
          },
        ],
      },
    ],
  },
  {
    id: 'recipe_quotes_feed',
    title: '名言/短评信息流提取（去首尾引号清洗）',
    category: 'quotes_feed',
    description: '适用于名言、书评或资讯卡片流（如 quotes.toscrape），提取正文、作者与标签汇总。',
    dedupFields: ['正文'],
    rootChildren: [
      {
        id: 'step_loop_items',
        type: 'loop',
        name: '短评卡片循环',
        loopType: 'VariableItemList',
        maxIterations: 100,
        locator: { kind: 'css', value: 'div.quote' },
        children: [
          {
            id: 'step_extract_1',
            type: 'extract_data',
            name: '提取短评字段',
            useLoopItem: true,
            triggers: [],
            fields: [
              {
                id: 'f_q_text',
                name: '正文',
                extractType: 'ExtractText',
                selectorKind: 'css',
                useRelative: true,
                relativeSelector: 'span.text',
                absSelector: 'div.quote span.text',
                cleaners: [
                  { type: 'Trim' },
                  { type: 'RegReplace', pattern: '^[“"”]+|[“"”]+$', replace: '' },
                ],
              },
              {
                id: 'f_q_author',
                name: '作者',
                extractType: 'ExtractText',
                selectorKind: 'css',
                useRelative: true,
                relativeSelector: 'small.author',
                absSelector: 'div.quote small.author',
                cleaners: [{ type: 'Trim' }],
              },
              {
                id: 'f_q_tags',
                name: '标签',
                extractType: 'ExtractText',
                selectorKind: 'css',
                useRelative: true,
                relativeSelector: 'div.tags',
                absSelector: 'div.quote div.tags',
                cleaners: [
                  { type: 'Trim' },
                  { type: 'RegReplace', pattern: '^Tags:\\s*', replace: '' },
                  { type: 'Trim' },
                  { type: 'RegReplace', pattern: '\\s+', replace: ', ' },
                ],
              },
            ],
          },
        ],
      },
    ],
  },
  {
    id: 'recipe_catalog_paginated_30',
    title: '分页商品目录 6 字段提取（含图片/描述/翻页）',
    category: 'catalog',
    tags: ['电商', '分页', '6字段'],
    defaultUrl: 'https://fixture.local/list.html',
    description: '标准多页商品网格模板：打开网页 → 循环翻页 → 循环列表 → 提取标题/链接/价格/分类/图片/描述 → 点击下一页。',
    dedupFields: ['链接'],
    rootChildren: [
      {
        id: 'step_loop_page',
        type: 'loop',
        name: '循环翻页',
        loopType: 'FixedItem',
        maxIterations: 10,
        locator: { kind: 'css', value: 'nav.pager a.next' },
        children: [
          {
            id: 'step_loop_items',
            type: 'loop',
            name: '循环商品卡片',
            loopType: 'VariableItemList',
            maxIterations: 100,
            locator: { kind: 'css', value: 'ul.catalog-list > li.product-card' },
            children: [
              {
                id: 'step_extract_1',
                type: 'extract_data',
                name: '提取商品列表数据',
                useLoopItem: true,
                triggers: [],
                fields: [
                  { id: 'f_t', name: '标题', extractType: 'ExtractText', selectorKind: 'css', useRelative: true, relativeSelector: 'h3.title a', absSelector: 'li.product-card h3.title a', cleaners: [{ type: 'Trim' }] },
                  { id: 'f_l', name: '链接', extractType: 'ExtractHref', selectorKind: 'css', useRelative: true, relativeSelector: 'h3.title a', absSelector: 'li.product-card h3.title a', cleaners: [] },
                  { id: 'f_p', name: '价格', extractType: 'ExtractText', selectorKind: 'css', useRelative: true, relativeSelector: 'span.price', absSelector: 'li.product-card span.price', cleaners: [{ type: 'Trim' }, { type: 'RegMatch', pattern: '[0-9]+(?:\\.[0-9]+)?' }] },
                  { id: 'f_c', name: '分类', extractType: 'ExtractText', selectorKind: 'css', useRelative: true, relativeSelector: 'span.category', absSelector: 'li.product-card span.category', cleaners: [{ type: 'Trim' }] },
                  { id: 'f_i', name: '图片', extractType: 'ExtractSrc', selectorKind: 'css', useRelative: true, relativeSelector: 'img.cover', absSelector: 'li.product-card img.cover', cleaners: [] },
                  { id: 'f_d', name: '描述', extractType: 'ExtractText', selectorKind: 'css', useRelative: true, relativeSelector: 'p.desc', absSelector: 'li.product-card p.desc', cleaners: [{ type: 'Trim' }] },
                ],
              },
            ],
          },
          {
            id: 'step_click_next',
            type: 'click',
            name: '点击下一页',
            useLoopItem: true,
            locator: { kind: 'css', value: 'nav.pager a.next' },
          },
        ],
      },
    ],
  },
  {
    id: 'recipe_infinite_scroll_feed',
    title: '无限滚动信息流采集（自动触底停止）',
    category: 'scroll_feed',
    tags: ['动态滚动', '信息流', '去重'],
    defaultUrl: 'https://fixture.local/scroll.html',
    description: '适用于瀑布流、社媒与技术动态页：内置 ScrollWeb 滚动加载 + 自动去重列表提取。',
    dedupFields: ['链接'],
    rootChildren: [
      {
        id: 'step_scroll_1',
        type: 'loop',
        name: '滚动加载信息流',
        loopType: 'ScrollWeb',
        scrollMode: 'bottom',
        scrollCount: 4,
        intervalMs: 600,
        stopWhenUnchanged: true,
        children: [
          {
            id: 'step_loop_feed',
            type: 'loop',
            name: '循环动态条目',
            loopType: 'VariableItemList',
            maxIterations: 100,
            dedupOnScroll: true,
            locator: { kind: 'css', value: '.feed-list > article.feed-item' },
            children: [
              {
                id: 'step_extract_feed',
                type: 'extract_data',
                name: '提取动态字段',
                useLoopItem: true,
                triggers: [],
                fields: [
                  { id: 'f_ft', name: '标题', extractType: 'ExtractText', selectorKind: 'css', useRelative: true, relativeSelector: 'h3.title a', absSelector: 'article.feed-item h3.title a', cleaners: [{ type: 'Trim' }] },
                  { id: 'f_fl', name: '链接', extractType: 'ExtractHref', selectorKind: 'css', useRelative: true, relativeSelector: 'h3.title a', absSelector: 'article.feed-item h3.title a', cleaners: [] },
                  { id: 'f_ftag', name: '标签', extractType: 'ExtractText', selectorKind: 'css', useRelative: true, relativeSelector: 'span.tag', absSelector: 'article.feed-item span.tag', cleaners: [{ type: 'Trim' }] },
                  { id: 'f_fsc', name: '热度', extractType: 'ExtractText', selectorKind: 'css', useRelative: true, relativeSelector: 'span.score', absSelector: 'article.feed-item span.score', cleaners: [{ type: 'Trim' }] },
                ],
              },
            ],
          },
        ],
      },
    ],
  },
  {
    id: 'recipe_news_list',
    title: '新闻资讯列表（标题 / 时间规范化 / 摘要）',
    category: 'news',
    tags: ['新闻', '时间清洗'],
    defaultUrl: 'https://news.example.invalid/latest',
    description: '适用于资讯站、公告栏和博客列表，提取标题、发布时间、摘要与原文链接。',
    dedupFields: ['原文链接'],
    rootChildren: [
      {
        id: 'step_loop_news',
        type: 'loop',
        name: '循环资讯列表',
        loopType: 'VariableItemList',
        maxIterations: 80,
        locator: { kind: 'css', value: 'article, .news-item, ul.news-list > li' },
        children: [
          {
            id: 'step_extract_news',
            type: 'extract_data',
            name: '提取资讯字段',
            useLoopItem: true,
            triggers: [],
            fields: [
              { id: 'f_nt', name: '新闻标题', extractType: 'ExtractText', selectorKind: 'css', useRelative: true, relativeSelector: 'h2 a, h3 a, a.title', absSelector: 'article a', cleaners: [{ type: 'Trim' }] },
              { id: 'f_nl', name: '原文链接', extractType: 'ExtractHref', selectorKind: 'css', useRelative: true, relativeSelector: 'h2 a, h3 a, a.title', absSelector: 'article a', cleaners: [] },
              { id: 'f_nd', name: '发布时间', extractType: 'ExtractText', selectorKind: 'css', useRelative: true, relativeSelector: 'time, .date, .pub-time', absSelector: 'time', cleaners: [{ type: 'Trim' }] },
              { id: 'f_ns', name: '摘要', extractType: 'ExtractText', selectorKind: 'css', useRelative: true, relativeSelector: 'p, .summary, .desc', absSelector: 'article p', cleaners: [{ type: 'Trim' }] },
            ],
          },
        ],
      },
    ],
  },
  {
    id: 'recipe_jobs_board',
    title: '招聘岗位列表（职位 / 薪资 / 城市 / 公司）',
    category: 'jobs',
    tags: ['招聘', '结构化表格'],
    defaultUrl: 'https://jobs.example.invalid/search',
    description: '提取招聘站点的岗位卡片核心字段，并附带采集时间与当前页面 URL。',
    dedupFields: ['岗位链接'],
    rootChildren: [
      {
        id: 'step_loop_jobs',
        type: 'loop',
        name: '循环岗位卡片',
        loopType: 'VariableItemList',
        maxIterations: 100,
        locator: { kind: 'css', value: '.job-card, ul.job-list > li' },
        children: [
          {
            id: 'step_extract_jobs',
            type: 'extract_data',
            name: '提取岗位信息',
            useLoopItem: true,
            triggers: [],
            fields: [
              { id: 'f_jt', name: '职位名称', extractType: 'ExtractText', selectorKind: 'css', useRelative: true, relativeSelector: '.job-title, h3 a', absSelector: '.job-title', cleaners: [{ type: 'Trim' }] },
              { id: 'f_js', name: '薪资范围', extractType: 'ExtractText', selectorKind: 'css', useRelative: true, relativeSelector: '.salary', absSelector: '.salary', cleaners: [{ type: 'Trim' }] },
              { id: 'f_jc', name: '公司', extractType: 'ExtractText', selectorKind: 'css', useRelative: true, relativeSelector: '.company', absSelector: '.company', cleaners: [{ type: 'Trim' }] },
              { id: 'f_jl', name: '岗位链接', extractType: 'ExtractHref', selectorKind: 'css', useRelative: true, relativeSelector: 'a', absSelector: '.job-card a', cleaners: [] },
              { id: 'f_jtime', name: '采集时间', extractType: 'GenerateCurrentDateTime', selectorKind: 'css', useRelative: false, relativeSelector: '', absSelector: 'body', cleaners: [] },
            ],
          },
        ],
      },
    ],
  },
  {
    id: 'recipe_table_notice',
    title: '招投标与数据表格行提取（tbody > tr）',
    category: 'table_notice',
    tags: ['招投标', 'HTML表格'],
    defaultUrl: 'https://notice.example.invalid/table',
    description: '适用于政府公告、招投标信息、统计报表等标准 HTML <table> 表格数据采集。',
    dedupFields: ['标题'],
    rootChildren: [
      {
        id: 'step_loop_tr',
        type: 'loop',
        name: '循环表格数据行',
        loopType: 'FixedItemList',
        maxIterations: 150,
        locator: { kind: 'css', value: 'table tbody tr' },
        children: [
          {
            id: 'step_extract_tr',
            type: 'extract_data',
            name: '提取单元格列',
            useLoopItem: true,
            triggers: [],
            fields: [
              { id: 'f_c1', name: '标题', extractType: 'ExtractText', selectorKind: 'css', useRelative: true, relativeSelector: 'td:nth-child(1)', absSelector: 'tbody tr td:nth-child(1)', cleaners: [{ type: 'Trim' }] },
              { id: 'f_c2', name: '类型', extractType: 'ExtractText', selectorKind: 'css', useRelative: true, relativeSelector: 'td:nth-child(2)', absSelector: 'tbody tr td:nth-child(2)', cleaners: [{ type: 'Trim' }] },
              { id: 'f_c3', name: '日期', extractType: 'ExtractText', selectorKind: 'css', useRelative: true, relativeSelector: 'td:nth-child(3)', absSelector: 'tbody tr td:nth-child(3)', cleaners: [{ type: 'Trim' }] },
              { id: 'f_clink', name: '详情链接', extractType: 'ExtractHref', selectorKind: 'css', useRelative: true, relativeSelector: 'td a', absSelector: 'tbody tr td a', cleaners: [] },
            ],
          },
        ],
      },
    ],
  },
  {
    id: 'recipe_form_search',
    title: '交互表单检索（输入词 + 下拉筛选 + 结果提取）',
    category: 'form_search',
    tags: ['交互表单', '条件分支'],
    defaultUrl: 'https://fixture.local/form.html',
    description: '输入检索关键词、切换分类下拉框，校验就绪状态后提取筛选结果列表。',
    dedupFields: ['标题'],
    rootChildren: [
      {
        id: 'step_enter_kw',
        type: 'enter_text',
        name: '输入搜索关键词',
        locator: { kind: 'css', value: '#search-input' },
        text: 'Rust',
        pressEnter: false,
      },
      {
        id: 'step_pick_cat',
        type: 'switch_combo',
        name: '选择技术分类',
        locator: { kind: 'css', value: '#category-select' },
        optionValue: 'tech',
      },
      {
        id: 'step_loop_res',
        type: 'loop',
        name: '循环检索结果',
        loopType: 'VariableItemList',
        maxIterations: 50,
        locator: { kind: 'css', value: '#result-list > li.result-item' },
        children: [
          {
            id: 'step_extract_res',
            type: 'extract_data',
            name: '提取检索条目',
            useLoopItem: true,
            triggers: [],
            fields: [
              { id: 'f_rt', name: '标题', extractType: 'ExtractText', selectorKind: 'css', useRelative: true, relativeSelector: 'a.detail-link', absSelector: 'li.result-item a.detail-link', cleaners: [{ type: 'Trim' }] },
              { id: 'f_rb', name: '分类徽标', extractType: 'ExtractText', selectorKind: 'css', useRelative: true, relativeSelector: 'span.badge', absSelector: 'li.result-item span.badge', cleaners: [{ type: 'Trim' }] },
              { id: 'f_rl', name: '详情链接', extractType: 'ExtractHref', selectorKind: 'css', useRelative: true, relativeSelector: 'a.detail-link', absSelector: 'li.result-item a.detail-link', cleaners: [] },
            ],
          },
        ],
      },
    ],
  },
  {
    id: 'recipe_detail_drill',
    title: '列表进入二级详情页 + 自动返回',
    category: 'detail_drill',
    tags: ['二级页面', '详情钻取'],
    defaultUrl: 'https://fixture.local/form.html',
    description: '从列表页点击进入详情页提取正文与作者，完成后自动执行返回上一页动作。',
    dedupFields: ['详情标题'],
    rootChildren: [
      {
        id: 'step_click_detail',
        type: 'click',
        name: '进入详情页',
        locator: { kind: 'css', value: 'a.detail-link' },
      },
      {
        id: 'step_extract_detail',
        type: 'extract_data',
        name: '提取详情页信息',
        useLoopItem: false,
        triggers: [],
        fields: [
          { id: 'f_dt', name: '详情标题', extractType: 'ExtractText', selectorKind: 'css', useRelative: false, relativeSelector: '', absSelector: 'h1.detail-title', cleaners: [{ type: 'Trim' }] },
          { id: 'f_da', name: '作者信息', extractType: 'ExtractText', selectorKind: 'css', useRelative: false, relativeSelector: '', absSelector: 'p.detail-author', cleaners: [{ type: 'Trim' }] },
          { id: 'f_du', name: '详情网址', extractType: 'ExtractPageURL', selectorKind: 'css', useRelative: false, relativeSelector: '', absSelector: 'body', cleaners: [] },
        ],
      },
      {
        id: 'step_back_list',
        type: 'back_page',
        name: '返回上一级页面',
      },
    ],
  },
]

export function applyRecipeToWorkflow(
  baseDoc: WorkflowDocV2,
  recipe: WorkflowRecipe,
  targetUrl?: string
): WorkflowDocV2 {
  return validateDocV2({
    ...baseDoc,
    name: recipe.title.slice(0, 60),
    settings: {
      ...baseDoc.settings,
      dedupFields: [...recipe.dedupFields],
    },
    root: {
      ...baseDoc.root,
      url: targetUrl ?? baseDoc.root.url,
      children: structuredClone(recipe.rootChildren),
    },
  })
}

export function packageWorkflowAsRecipe(
  doc: WorkflowDocV2,
  title: string,
  description: string
): WorkflowRecipe {
  const checked = validateDocV2(doc)
  return {
    id: `recipe_custom_${computeContentDigest(title + JSON.stringify(checked.root.children)).slice(0, 8)}`,
    title: title.trim() || checked.name,
    category: 'custom',
    description: description.trim() || '从工作台打包的自定义采集子流程配方',
    dedupFields: [...checked.settings.dedupFields],
    rootChildren: structuredClone(checked.root.children),
  }
}
