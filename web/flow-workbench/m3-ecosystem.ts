import type { ActionNode, ExtractField, WorkflowDocV2 } from './dsl'
import type { CleanerOp, RetryConfig } from './dsl-types'
import { defaultFlowDoc, validateDocV2 } from './dsl'
import {
  PRIMARY_TEMPLATE_CATEGORIES,
  SECONDARY_TEMPLATE_CATEGORIES,
  TEMPLATE_GALLERY_CATEGORIES,
  createBuiltinCatalog,
} from './template-catalog'
import type {
  TemplateBrandTone,
  TemplateGalleryCategory,
  TemplateRecipe,
  TemplateRecipeAdvanced,
  TemplateRecipeField,
  TemplateRecipePagination,
} from './template-gallery'
import { defaultValuesFor, renderTemplateUrl, TemplateParamError } from './template-url'
export { TemplateParamError } from './template-url'

export type TemplateCategory = TemplateGalleryCategory
export type {
  TemplateBrandTone,
  TemplateRecipe,
  TemplateRecipeAdvanced,
  TemplateRecipeField,
  TemplateRecipePagination,
}

export const TEMPLATE_CATEGORY_OPTIONS: TemplateCategory[] = TEMPLATE_GALLERY_CATEGORIES
export { PRIMARY_TEMPLATE_CATEGORIES, SECONDARY_TEMPLATE_CATEGORIES }

export type M3TemplateItem = {
  id: string
  name: string
  category: TemplateCategory
  tags: string[]
  desc: string
  engineHint: 'scrapy' | 'playwright' | 'auto'
  uses: number
  favorite: boolean
  updatedAt: string
  sampleUrl: string
  paramHints: Array<{ key: string; label: string; placeholder: string; defaultValue: string; hint?: string }>
  previewColumns: string[]
  previewRows: Array<Record<string, string>>
  usageSteps: string[]
  cautionNotes: string[]
  site?: string
  brandGlyph?: string
  brandTone?: TemplateBrandTone
  logo?: string
  likes?: number
  publishedAt?: string
  recipe?: TemplateRecipe
}

export type M3SiteCookieRecord = {
  id: string
  domain: string
  taskId: string
  cookies: Array<{ name: string; value: string }>
  savedAt: string
}

export type M3EcosystemState = {
  templates: M3TemplateItem[]
  siteCookies: M3SiteCookieRecord[]
}

const DEFAULT_USAGE_STEPS = [
  '1. 在「参数输入」填写目标网址、翻页上限或查询关键词。',
  '2. 点击「预览数据结构」核对目标字段列表与示例输出。',
  '3. 点击「立即使用」实例化为标准 Flow DSL v2 任务，进入工作台微调并导出。',
]

const DEFAULT_CAUTIONS = [
  '仅限采集已获授权或公开合规网页，遵守目标站点 robots 协议与合理速率限制。',
  '遇到登录或人机校验挑战时，系统将安全暂停交由您手动确认，不执行自动绕过。',
]

function substituteRecipeText(text: string, values: Record<string, string>): string {
  return text.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (whole, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(values, key)) return whole
    return String(values[key] ?? '')
  })
}

// Keep URL templates unresolved until renderTemplateUrl so page/offset placeholders stay page-aware.
function resolveRecipeParams(recipe: TemplateRecipe, values: Record<string, string>): TemplateRecipe {
  const resolved = structuredClone(recipe)
  const sub = (value: string | undefined): string | undefined =>
    value === undefined ? undefined : substituteRecipeText(value, values)
  const cleaners = (ops: TemplateRecipeField['cleaners']): TemplateRecipeField['cleaners'] =>
    ops?.map(op => {
      const out: Record<string, unknown> = { ...(op as Record<string, unknown>) }
      for (const key of ['find', 'replace', 'pattern', 'joinWith', 'prefix', 'suffix', 'format']) {
        if (typeof out[key] === 'string') out[key] = substituteRecipeText(out[key] as string, values)
      }
      return out as unknown as CleanerOp
    })
  resolved.fields = resolved.fields.map(field => ({
    ...field,
    selector: sub(field.selector) ?? '',
    ...(field.attributeName !== undefined ? { attributeName: sub(field.attributeName) } : {}),
    ...(field.fixedValue !== undefined ? { fixedValue: sub(field.fixedValue) } : {}),
    ...(field.joinWith !== undefined ? { joinWith: sub(field.joinWith) } : {}),
    ...(field.defaultValue !== undefined ? { defaultValue: sub(field.defaultValue) } : {}),
    ...(field.backupRelativeSelector !== undefined
      ? { backupRelativeSelector: sub(field.backupRelativeSelector) }
      : {}),
    ...(field.cleaners !== undefined ? { cleaners: cleaners(field.cleaners) } : {}),
  }))
  if (resolved.pagination?.mode === 'smart' && resolved.pagination.nextSelector !== undefined) {
    resolved.pagination = {
      ...resolved.pagination,
      nextSelector: sub(resolved.pagination.nextSelector),
    }
  }
  if (resolved.jsonApi) {
    resolved.jsonApi = {
      ...resolved.jsonApi,
      itemsPath: sub(resolved.jsonApi.itemsPath) ?? '',
      ...(resolved.jsonApi.pageParam !== undefined ? { pageParam: sub(resolved.jsonApi.pageParam) } : {}),
    }
  }
  if (resolved.advanced?.dedupFields) {
    resolved.advanced = {
      ...resolved.advanced,
      dedupFields: resolved.advanced.dedupFields.map(item => substituteRecipeText(item, values)),
    }
  }
  return resolved
}

export function collectRecipeParamTemplates(recipe: TemplateRecipe): string[] {
  const out: string[] = []
  const push = (value: string | undefined): void => {
    if (value && value.includes('{{')) out.push(value)
  }
  for (const field of recipe.fields) {
    push(field.selector)
    push(field.attributeName)
    push(field.fixedValue)
    push(field.joinWith)
    push(field.defaultValue)
    push(field.backupRelativeSelector)
    for (const op of field.cleaners ?? []) {
      for (const key of ['find', 'replace', 'pattern', 'joinWith', 'prefix', 'suffix', 'format'] as const) {
        push((op as Record<string, unknown>)[key] as string | undefined)
      }
    }
  }
  if (recipe.pagination?.mode === 'smart') push(recipe.pagination.nextSelector)
  push(recipe.jsonApi?.itemsPath)
  push(recipe.jsonApi?.pageParam)
  for (const item of recipe.advanced?.dedupFields ?? []) push(item)
  return out
}

export const M3_TEMPLATE_CATALOG = createBuiltinCatalog()

export function defaultM3EcosystemState(): M3EcosystemState {
  return { templates: createBuiltinCatalog(), siteCookies: [] }
}

function normalizeCategory(value: unknown): TemplateCategory {
  return typeof value === 'string' && (TEMPLATE_CATEGORY_OPTIONS as string[]).includes(value)
    ? (value as TemplateCategory)
    : '自定义模板'
}

function normalizeEngineHint(value: unknown): M3TemplateItem['engineHint'] {
  return value === 'scrapy' || value === 'playwright' || value === 'auto' ? value : 'auto'
}

function normalizeParamHints(value: unknown): M3TemplateItem['paramHints'] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: M3TemplateItem['paramHints'] = []
  for (const item of value) {
    if (out.length >= 12 || !item || typeof item !== 'object') continue
    const raw = item as Record<string, unknown>
    const key = typeof raw.key === 'string' ? raw.key.trim() : ''
    const label = typeof raw.label === 'string' ? raw.label.trim() : ''
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(key) || !label || seen.has(key)) continue
    seen.add(key)
    out.push({
      key,
      label,
      placeholder: typeof raw.placeholder === 'string' ? raw.placeholder.slice(0, 120) : '',
      defaultValue: typeof raw.defaultValue === 'string' ? raw.defaultValue.slice(0, 2000) : '',
      ...(typeof raw.hint === 'string' && raw.hint.trim() ? { hint: raw.hint.slice(0, 160) } : {}),
    })
  }
  return out
}

function normalizeStoredRecipe(value: unknown): TemplateRecipe | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if ((raw.mode !== 'html' && raw.mode !== 'json') || typeof raw.urlTemplate !== 'string') return undefined
  if (!Array.isArray(raw.fields) || raw.fields.length === 0 || raw.fields.length > 40) return undefined
  const fields: TemplateRecipeField[] = []
  for (const item of raw.fields) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined
    const field = item as Record<string, unknown>
    if (typeof field.name !== 'string' || !field.name.trim()) return undefined
    if (typeof field.selector !== 'string') return undefined
    fields.push({ ...(field as unknown as TemplateRecipeField), name: field.name.trim() })
  }
  return { ...(raw as unknown as TemplateRecipe), fields }
}

function recipePreviewRows(recipe: TemplateRecipe): Array<Record<string, string>> {
  const names = recipe.fields.map(field => field.name).filter(Boolean)
  return [1, 2].map(index =>
    Object.fromEntries(names.map(name => [name, `${name}示例${index}`]))
  )
}

function customTemplateFromDb(raw: Record<string, unknown>): M3TemplateItem {
  const paramHints = normalizeParamHints(raw.params)
  const urlDefault = paramHints.find(p => p.key === 'url' || /url|网址|链接/i.test(p.key))?.defaultValue ?? ''
  const recipe = normalizeStoredRecipe(raw.recipe)
  let sampleUrl = urlDefault
  if (recipe) {
    try {
      sampleUrl = renderTemplateUrl(recipe, defaultValuesFor(paramHints), 1)
    } catch {
      sampleUrl = urlDefault || recipe.urlTemplate
    }
  }
  return {
    id: String(raw.id ?? ''),
    name: String(raw.name ?? '未命名模板'),
    category: normalizeCategory(raw.category),
    tags: Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === 'string') : [],
    desc: typeof raw.desc === 'string' ? raw.desc : '',
    engineHint: normalizeEngineHint(raw.engineHint),
    uses: Number.isFinite(Number(raw.uses)) ? Math.max(0, Number(raw.uses)) : 0,
    favorite: Boolean(raw.favorite),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    sampleUrl,
    paramHints,
    previewColumns: recipe ? recipe.fields.map(field => field.name) : [],
    previewRows: recipe ? recipePreviewRows(recipe) : [],
    usageSteps: DEFAULT_USAGE_STEPS,
    cautionNotes: DEFAULT_CAUTIONS,
    brandGlyph: '自',
    brandTone: 'slate',
    likes: 0,
    publishedAt: '',
    ...(recipe ? { recipe } : {}),
  }
}

// Earlier releases seeded these workflow-skeleton templates into the Rust store.
// Saved rows must never re-appear in the site-level template gallery.
const LEGACY_BUILTIN_TEMPLATE_IDS = new Set([
  // Original Rust bootstrap seeds.
  'tpl_static_paginated_list',
  'tpl_detail_drilldown',
  'tpl_infinite_scroll_feed',
  'tpl_load_more_button',
  'tpl_form_keyword_search',
  'tpl_category_tab_switch',
  'tpl_html_table_extract',
  'tpl_json_api_pagination',
  'tpl_ssr_hydration_extract',
  'tpl_article_fit_markdown',
  'tpl_prelogin_session_list',
  'tpl_url_batch_detail',
  'tpl_media_links_collector',
  'tpl_kv_spec_table',
  'tpl_fixture_catalog_30',
  'tpl_fixture_scroll_25',
  // Previous frontend workflow-skeleton seeds.
  'tpl_url_pattern_pages',
  'tpl_list_to_detail',
  'tpl_article_markdown',
  'tpl_detail_kv_specs',
  'tpl_infinite_scroll',
  'tpl_click_load_more',
  'tpl_tab_switch_extract',
  'tpl_iframe_shadow_dom',
  'tpl_json_api_feed',
  'tpl_ssr_hydration_json',
  'tpl_media_batch_download',
  'tpl_keyword_search_form',
  'tpl_prelogin_member_site',
  'tpl_incremental_monitor',
])

// Spreading a packed item would read every detail getter for a simple favorite.
export function withTemplateStats(item: M3TemplateItem, stats: Partial<Pick<M3TemplateItem, 'favorite' | 'uses'>>): M3TemplateItem {
  return Object.assign(Object.defineProperties({}, Object.getOwnPropertyDescriptors(item)), stats) as M3TemplateItem
}

export function mergeM3Bootstrap(raw: unknown, builtins = createBuiltinCatalog()): M3EcosystemState {
  const base = { templates: builtins, siteCookies: [] }
  if (!raw || typeof raw !== 'object') return base
  const obj = raw as Record<string, unknown>

  const savedById = new Map<string, Record<string, unknown>>()
  if (Array.isArray(obj.templates)) {
    for (const item of obj.templates) {
      if (item && typeof item === 'object') {
        const r = item as Record<string, unknown>
        if (typeof r.id === 'string' && r.id) savedById.set(r.id, r)
      }
    }
  }

  // Reuse the catalog reference when the store only returns session data.
  const mergedTemplates = savedById.size ? builtins.slice() : builtins
  for (let i = 0; i < builtins.length && savedById.size; i++) {
    const tpl = builtins[i]!
    const saved = savedById.get(tpl.id)
    if (!saved) continue
    savedById.delete(tpl.id)
    const favorite = Boolean(saved.favorite)
    const uses = Number.isFinite(Number(saved.uses)) ? Math.max(0, Number(saved.uses)) : tpl.uses
    if (favorite !== tpl.favorite || uses !== tpl.uses) {
      mergedTemplates[i] = withTemplateStats(tpl, { favorite, uses })
    }
  }
  for (const [id, saved] of savedById) {
    if (LEGACY_BUILTIN_TEMPLATE_IDS.has(id)) continue
    mergedTemplates.push(customTemplateFromDb(saved))
  }

  const siteCookies: M3SiteCookieRecord[] = Array.isArray(obj.siteCookies)
    ? obj.siteCookies.map(c => {
        const r = c as Record<string, unknown>
        return {
          id: String(r.id ?? ''),
          domain: String(r.domain ?? ''),
          taskId: String(r.taskId ?? ''),
          cookies: Array.isArray(r.cookies)
            ? r.cookies.map(k => ({
                name: String((k as Record<string, unknown>).name ?? ''),
                value: String((k as Record<string, unknown>).value ?? ''),
              }))
            : [],
          savedAt: String(r.savedAt ?? ''),
        }
      })
    : []

  return {
    templates: mergedTemplates,
    siteCookies,
  }
}

function cloneCleaner(op: CleanerOp): CleanerOp {
  const source = op as Record<string, unknown>
  const out: Record<string, unknown> = { type: op.type }
  for (const key of [
    'find',
    'replace',
    'pattern',
    'ignoreCase',
    'matchAll',
    'joinWith',
    'prefix',
    'suffix',
    'format',
    'unit',
    'offsetMinutes',
  ]) {
    if (source[key] !== undefined) out[key] = source[key]
  }
  return out as unknown as CleanerOp
}

function boundedInt(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null || value === '') return fallback
  const num = Math.trunc(Number(value))
  return Number.isFinite(num) ? Math.min(max, Math.max(min, num)) : fallback
}

function boundedNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null || value === '') return fallback
  const num = Number(value)
  return Number.isFinite(num) ? Math.min(max, Math.max(min, num)) : fallback
}

function recipeRetry(recipe: TemplateRecipe): RetryConfig | undefined {
  const raw = recipe.advanced?.retry
  if (!raw) return undefined
  const maxRetry = boundedInt(raw.maxRetry, 0, 0, 5)
  if (maxRetry <= 0) return undefined
  return {
    maxRetry,
    intervalSec: boundedNumber(raw.intervalSec, 2, 0, 60),
    ...(raw.retryOnEmpty ? { retryOnEmpty: true } : {}),
  }
}

function extractFieldsFromRecipe(tpl: M3TemplateItem, recipe: TemplateRecipe): ExtractField[] {
  const jsonMode = recipe.mode === 'json'
  const itemSelector = recipe.itemSelector?.trim() ?? ''
  const selectorKind = jsonMode ? 'css' : (recipe.selectorKind ?? 'xpath')
  return recipe.fields.map((field, index) => {
    const extractType = field.extractType ?? 'ExtractText'
    const selector = field.selector ?? ''
    let absSelector = selector
    if (!jsonMode && itemSelector) {
      if (selectorKind === 'css') {
        const trimmed = selector.trim()
        absSelector = !trimmed || trimmed === itemSelector ? itemSelector : `${itemSelector} ${trimmed}`
      } else {
        const suffix = selector.startsWith('.') ? selector.slice(1) : selector
        absSelector = `${itemSelector}${suffix}`
      }
    }
    return {
      id: `fld_${tpl.id}_${index + 1}`.slice(0, 64),
      name: field.name,
      extractType,
      ...(field.attributeName ? { attributeName: field.attributeName } : {}),
      ...(field.fixedValue !== undefined ? { fixedValue: field.fixedValue } : {}),
      selectorKind,
      useRelative: true,
      relativeSelector: selector,
      absSelector,
      ...(field.useBackup && field.backupRelativeSelector?.trim()
        ? { useBackup: true, useBackupRelative: true, backupRelativeSelector: field.backupRelativeSelector.trim() }
        : {}),
      ...(field.allowDefault ? { allowDefault: true, defaultValue: field.defaultValue ?? '' } : {}),
      ...(field.multiple ? { multiple: true, joinWith: field.joinWith?.trim() ? field.joinWith : ', ' } : {}),
      cleaners: Array.isArray(field.cleaners) ? field.cleaners.map(cloneCleaner) : [{ type: 'Trim' }],
    }
  })
}

export function buildWorkflowFromTemplate(
  tpl: M3TemplateItem,
  paramValues: Record<string, string>
): WorkflowDocV2 {
  const sourceRecipe = tpl.recipe
  if (!sourceRecipe) throw new Error('模板缺少可执行的采集配置，无法创建任务。')
  const values: Record<string, string> = {}
  for (const param of tpl.paramHints) {
    values[param.key] = String(paramValues[param.key] ?? param.defaultValue ?? '').trim()
  }
  const recipe = resolveRecipeParams(sourceRecipe, values)
  const hasMaxPagesParam = tpl.paramHints.some(p => p.key === 'maxPages' || p.key === 'pages')
  const maxPagesRaw = paramValues.maxPages ?? paramValues.pages ?? values.maxPages ?? values.pages
  let requestedPages = 1
  if (hasMaxPagesParam || maxPagesRaw !== undefined) {
    const parsed = Math.trunc(Number(maxPagesRaw ?? 1))
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 10000) {
      throw new TemplateParamError('最大翻页数需为 1–10000 之间的有效数值。')
    }
    requestedPages = parsed
  }
  const fields = extractFieldsFromRecipe(tpl, recipe)
  const enginePolicy = tpl.engineHint
  const advanced = recipe.advanced ?? {}
  const defaultTimeout = enginePolicy === 'playwright' ? 30 : defaultFlowDoc.settings.timeoutSec
  const settings = {
    ...defaultFlowDoc.settings,
    timeoutSec: boundedInt(advanced.timeoutSec, defaultTimeout, 1, 600),
    disableImages: advanced.disableImages ?? defaultFlowDoc.settings.disableImages,
    dedupFields: Array.isArray(advanced.dedupFields)
      ? advanced.dedupFields.map(item => String(item).trim()).filter(Boolean).slice(0, 40)
      : [],
  }
  const retry = recipeRetry(recipe)
  const waitBeforeSec =
    advanced.waitBeforeSec !== undefined ? boundedNumber(advanced.waitBeforeSec, 0, 0, 60) : undefined
  const waitExtras = waitBeforeSec !== undefined && waitBeforeSec > 0 ? { waitBeforeSec } : {}

  if (recipe.mode === 'json') {
    const jsonApi = recipe.jsonApi
    if (!jsonApi) throw new Error('JSON 模板缺少接口配置，无法创建任务。')
    const canPaginate = Boolean(jsonApi.pageParam)
    const cap = jsonApi.maxPagesCap ?? 1
    let pages = canPaginate ? requestedPages : 1
    if (canPaginate && pages > cap) {
      throw new TemplateParamError(`该模板的公开接口最多支持 ${cap} 页。`)
    }
    if (!canPaginate) pages = 1
    const url = renderTemplateUrl(recipe, values, 1)
    const doc: WorkflowDocV2 = {
      ...defaultFlowDoc,
      name: tpl.name.slice(0, 80),
      enginePolicy,
      settings,
      root: {
        id: 'step_tpl_nav',
        type: 'navigate',
        name: '请求 JSON 接口',
        url,
        timeoutSec: settings.timeoutSec,
        ...(advanced.blockPopup !== undefined ? { blockPopup: advanced.blockPopup } : {}),
        ...(advanced.clearCache ? { clearCache: true } : {}),
        ...waitExtras,
        ...(retry ? { retry } : {}),
        jsonApi: {
          enabled: true,
          itemsPath: jsonApi.itemsPath || '$',
          ...(jsonApi.pageParam
            ? {
                pageParam: jsonApi.pageParam,
                startPage: jsonApi.startPage ?? 1,
                maxPages: pages,
              }
            : { startPage: 1, maxPages: 1 }),
        },
        children: [
          {
            id: 'step_tpl_extract',
            type: 'extract_data',
            name: '提取 JSON 字段',
            useLoopItem: true,
            fields,
            triggers: [],
          },
          {
            id: 'step_tpl_complete',
            type: 'complete',
            name: '结束',
          },
        ],
      },
    }
    return validateDocV2(doc)
  }

  const itemSelector = recipe.itemSelector?.trim()
  if (!itemSelector) throw new Error('网页模板缺少列表选择器，无法创建任务。')
  const pagination = recipe.pagination
  const paginationMode: TemplateRecipePagination['mode'] =
    pagination?.mode ?? (recipe.pageUrlTemplate || recipe.firstPageUrlTemplate ? 'url' : 'none')
  const firstUrl = renderTemplateUrl(recipe, values, 1)
  const maxItems = boundedInt(advanced.maxItemsPerPage, 200, 1, 10000)
  const listWait =
    waitBeforeSec !== undefined
      ? waitBeforeSec > 0
        ? { waitBeforeSec }
        : {}
      : enginePolicy === 'playwright'
        ? { waitBeforeSec: 1 }
        : {}
  const extractNode: ActionNode = {
    id: 'step_tpl_extract',
    type: 'extract_data',
    name: '提取列表数据',
    useLoopItem: true,
    fields,
    triggers: [],
  }
  const listLoop: ActionNode = {
    id: 'step_tpl_list',
    type: 'loop',
    name: '循环列表',
    loopType: 'VariableItemList',
    locator: { kind: recipe.selectorKind ?? 'xpath', value: itemSelector },
    maxIterations: maxItems,
    ...listWait,
    children: [extractNode],
  }

  let pageChildren: ActionNode[] = [listLoop]
  let rootUrl = firstUrl
  const urlPaginationTemplate =
    pagination?.mode === 'url' ? pagination.pageUrlTemplate : recipe.pageUrlTemplate
  if (paginationMode === 'url' && urlPaginationTemplate) {
    const pages = requestedPages
    const pageUrls: string[] = []
    for (let page = 1; page <= pages; page += 1) {
      pageUrls.push(renderTemplateUrl(recipe, values, page))
    }
    rootUrl = pageUrls[0] ?? firstUrl
    pageChildren =
      pages > 1
        ? [
            {
              id: 'step_tpl_urls',
              type: 'loop',
              name: '循环翻页',
              loopType: 'URLList',
              items: pageUrls,
              maxIterations: pages,
              ...(retry ? { retry } : {}),
              children: [listLoop],
            },
          ]
        : [listLoop]
  } else if (paginationMode === 'smart') {
    const smart = pagination?.mode === 'smart' ? pagination : undefined
    const nextSelector = smart?.nextSelector?.trim() ?? ''
    const nextKind =
      smart?.nextSelectorKind ??
      (nextSelector.startsWith('/') || nextSelector.startsWith('(') ? 'xpath' : 'css')
    const locator: { kind: 'xpath' | 'css'; value: string } | undefined = nextSelector
      ? { kind: nextKind, value: nextSelector }
      : undefined
    const clickNode: ActionNode = {
      id: 'step_tpl_next',
      type: 'click',
      name: '点击下一页',
      useLoopItem: true,
      ...(locator ? { locator } : {}),
      ...(waitBeforeSec !== undefined && waitBeforeSec > 0 ? { waitBeforeSec } : {}),
      ...(retry ? { retry } : {}),
    }
    const pagerLoop: ActionNode = {
      id: 'step_tpl_pages',
      type: 'loop',
      name: '循环翻页',
      loopType: 'FixedItem',
      ...(locator ? { locator } : {}),
      maxIterations: requestedPages,
      paginationMode: 'smart',
      ...(waitBeforeSec !== undefined
        ? waitBeforeSec > 0
          ? { waitBeforeSec }
          : {}
        : enginePolicy === 'playwright'
          ? { waitBeforeSec: 1 }
          : {}),
      children: [listLoop, clickNode],
    }
    pageChildren = [pagerLoop]
  } else if (paginationMode === 'scroll') {
    const scroll = pagination?.mode === 'scroll' ? pagination : undefined
    const scrollLoop: ActionNode = {
      id: 'step_tpl_scroll',
      type: 'loop',
      name: '滚动加载',
      loopType: 'ScrollWeb',
      scrollMode: scroll?.scrollMode ?? 'bottom',
      scrollCount: boundedInt(scroll?.scrollCount, 10, 1, 20),
      intervalMs: boundedInt(scroll?.intervalMs, 800, 30, 3000),
      stopWhenUnchanged: scroll?.stopWhenUnchanged ?? true,
      dedupOnScroll: true,
      children: [listLoop],
    }
    pageChildren = [scrollLoop]
  }

  const doc: WorkflowDocV2 = {
    ...defaultFlowDoc,
    name: tpl.name.slice(0, 80),
    enginePolicy,
    settings,
    root: {
      id: 'step_tpl_nav',
      type: 'navigate',
      name: '打开网页',
      url: rootUrl,
      timeoutSec: settings.timeoutSec,
      blockPopup: advanced.blockPopup ?? true,
      ...(advanced.clearCache ? { clearCache: true } : {}),
      ...waitExtras,
      ...(retry ? { retry } : {}),
      children: [
        ...pageChildren,
        {
          id: 'step_tpl_complete',
          type: 'complete',
          name: '结束',
        },
      ],
    },
  }
  return validateDocV2(doc)
}