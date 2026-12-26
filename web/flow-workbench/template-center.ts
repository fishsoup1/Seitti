import { checkSafeUrl, validateDocV2 } from './dsl'
import type { WorkflowDocV2 } from './dsl'
import type { CleanerOp, ExtractType } from './dsl-types'
import { validateTemplateParams } from './json-api-har'
import { buildWorkflowFromTemplate, collectRecipeParamTemplates, M3_TEMPLATE_CATALOG } from './m3-ecosystem'
import type { M3TemplateItem, TemplateRecipe } from './m3-ecosystem'
import type { FlowTaskRecord } from './task-library'

export type TemplateHost = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>

export type SaveTaskTemplateMeta = {
  name: string
  category: string
  desc: string
  tags: string[]
}

export type CustomTemplateInput = {
  name: string
  category: string
  desc: string
  tags: string[]
  engineHint: M3TemplateItem['engineHint']
  paramHints: M3TemplateItem['paramHints']
  recipe: TemplateRecipe
}

const GENERATED_EXTRACT_TYPES = new Set<string>([
  'ExtractPageURL',
  'ExtractPageTitle',
  'ExtractPageDescription',
  'ExtractPageKeywords',
  'ExtractPageSource',
  'GenerateFixedValue',
  'GenerateCurrentDateTime',
])

const CLEANER_TYPES = new Set<string>([
  'Trim',
  'Replace',
  'RegReplace',
  'RegMatch',
  'AddPrefix',
  'AddSuffix',
  'FormatDateTime',
  'FormatTimestamp',
  'FormatTimeZone',
  'HtmlDecode',
])

function textField(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label}需为文本。`)
  const trimmed = value.trim()
  if (!trimmed) throw new Error(`${label}不能为空。`)
  if (trimmed.length > max) throw new Error(`${label}不能超过 ${max} 个字符。`)
  return trimmed
}

function optionalText(value: unknown, max: number, label: string): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error(`${label}需为文本。`)
  if (value.length > max) throw new Error(`${label}不能超过 ${max} 个字符。`)
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error(`${label}不能包含控制字符。`)
  return value.trim()
}

function optionalVerbatim(value: unknown, max: number, label: string): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error(`${label}需为文本。`)
  if (value.length > max) throw new Error(`${label}不能超过 ${max} 个字符。`)
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error(`${label}不能包含控制字符。`)
  return value
}

function integerRange(value: unknown, fallback: number, min: number, max: number, label: string): number {
  if (value === undefined || value === null || value === '') return fallback
  const num = Number(value)
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < min || num > max) {
    throw new Error(`${label}需为 ${min}–${max} 之间的整数。`)
  }
  return num
}

function numberRange(value: unknown, fallback: number, min: number, max: number, label: string): number {
  if (value === undefined || value === null || value === '') return fallback
  const num = Number(value)
  if (!Number.isFinite(num) || num < min || num > max) {
    throw new Error(`${label}需为 ${min}–${max} 之间的数值。`)
  }
  return num
}

function sanitizeCleaners(raw: unknown, fieldName: string): CleanerOp[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) throw new Error(`字段「${fieldName}」的清洗规则格式无效。`)
  if (raw.length > 12) throw new Error(`字段「${fieldName}」最多配置 12 条清洗规则。`)
  return raw.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`字段「${fieldName}」的清洗规则格式无效。`)
    }
    const op = item as Record<string, unknown>
    if (typeof op.type !== 'string' || !CLEANER_TYPES.has(op.type)) {
      throw new Error(`字段「${fieldName}」包含不支持的清洗规则。`)
    }
    const out: CleanerOp = { type: op.type as CleanerOp['type'] }
    for (const key of ['find', 'replace', 'pattern', 'joinWith', 'prefix', 'suffix', 'format'] as const) {
      if (op[key] === undefined) continue
      if (typeof op[key] !== 'string' || String(op[key]).length > 500) {
        throw new Error(`字段「${fieldName}」的清洗规则参数过长或格式无效。`)
      }
      ;(out as Record<string, unknown>)[key] = op[key]
    }
    for (const key of ['ignoreCase', 'matchAll'] as const) {
      if (op[key] === undefined) continue
      if (typeof op[key] !== 'boolean') throw new Error(`字段「${fieldName}」的清洗规则参数格式无效。`)
      ;(out as Record<string, unknown>)[key] = op[key]
    }
    if (op.offsetMinutes !== undefined) {
      const offset = Number(op.offsetMinutes)
      if (!Number.isFinite(offset) || Math.abs(offset) > 1440) {
        throw new Error(`字段「${fieldName}」的时区偏移无效。`)
      }
      out.offsetMinutes = offset
    }
    if (op.unit !== undefined) {
      if (op.unit !== 's' && op.unit !== 'ms' && op.unit !== 'auto') {
        throw new Error(`字段「${fieldName}」的时间单位无效。`)
      }
      out.unit = op.unit
    }
    if (op.type === 'RegReplace' || op.type === 'RegMatch') {
      if (typeof op.pattern !== 'string' || !op.pattern.trim()) {
        throw new Error(`字段「${fieldName}」的正则清洗规则需要填写正则表达式。`)
      }
      try {
        new RegExp(op.pattern)
      } catch {
        throw new Error(`字段「${fieldName}」的正则表达式无效。`)
      }
    }
    return out
  })
}

function normalizeRecipeForSave(recipe: TemplateRecipe): TemplateRecipe {
  if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe)) {
    throw new Error('采集方案格式无效。')
  }
  if (recipe.mode !== 'html' && recipe.mode !== 'json') {
    throw new Error('采集方案模式仅支持 HTML 页面或 JSON 接口。')
  }
  const urlTemplate = textField(recipe.urlTemplate, 4096, '起始 URL 模板')
  if (!Array.isArray(recipe.fields) || recipe.fields.length < 1 || recipe.fields.length > 40) {
    throw new Error('采集字段需为 1–40 个。')
  }
  const seenNames = new Set<string>()
  const fields = recipe.fields.map((rawField, index) => {
    if (!rawField || typeof rawField !== 'object') throw new Error(`第 ${index + 1} 个字段格式无效。`)
    const name = textField(rawField.name, 64, `第 ${index + 1} 个字段名称`)
    if (name.toLowerCase() === 'root' || seenNames.has(name)) {
      throw new Error(name.toLowerCase() === 'root' ? '字段名不能命名为 Root。' : `字段名重复：${name}`)
    }
    seenNames.add(name)
    const extractType = (rawField.extractType ?? 'ExtractText') as ExtractType
    const selector = optionalText(rawField.selector, 500, `字段「${name}」选择器`)
    if (!GENERATED_EXTRACT_TYPES.has(extractType) && !selector) {
      throw new Error(`字段「${name}」需要填写选择器。`)
    }
    const attributeName = optionalText(rawField.attributeName, 64, `字段「${name}」属性名`)
    if (extractType === 'ExtractCustomizeField' && !attributeName) {
      throw new Error(`字段「${name}」使用自定义属性提取时需要填写属性名。`)
    }
    const fixedValue =
      rawField.fixedValue === undefined ? undefined : optionalVerbatim(rawField.fixedValue, 500, `字段「${name}」固定值`)
    const joinWith = optionalVerbatim(rawField.joinWith, 32, `字段「${name}」合并分隔符`)
    const defaultValue = optionalVerbatim(rawField.defaultValue, 500, `字段「${name}」默认值`)
    const backupRelativeSelector = optionalText(
      rawField.backupRelativeSelector,
      500,
      `字段「${name}」备用选择器`
    )
    const cleaners = sanitizeCleaners(rawField.cleaners, name)
    return {
      name,
      selector,
      extractType,
      ...(attributeName ? { attributeName } : {}),
      ...(fixedValue !== undefined ? { fixedValue } : {}),
      ...(rawField.multiple ? { multiple: true, joinWith: joinWith || ', ' } : {}),
      ...(rawField.allowDefault ? { allowDefault: true, ...(defaultValue ? { defaultValue } : {}) } : {}),
      ...(rawField.useBackup && backupRelativeSelector
        ? { useBackup: true, backupRelativeSelector }
        : {}),
      ...(cleaners !== undefined ? { cleaners } : {}),
    }
  })

  const normalized: TemplateRecipe = {
    mode: recipe.mode,
    urlTemplate,
    fields,
  }
  if (recipe.mode === 'html') {
    normalized.selectorKind = recipe.selectorKind === 'css' ? 'css' : 'xpath'
    normalized.itemSelector = textField(recipe.itemSelector, 500, '列表项选择器')
    const pagination = recipe.pagination
    if (pagination && pagination.mode !== 'none') {
      if (pagination.mode === 'url') {
        const pageUrlTemplate = textField(pagination.pageUrlTemplate, 4096, '翻页 URL 模板')
        if (!/\{\{\s*(page|pageIndex|offset)\s*\}\}/.test(pageUrlTemplate)) {
          throw new Error('翻页 URL 模板需要包含 {{page}}、{{pageIndex}} 或 {{offset}} 占位符。')
        }
        const firstPageUrlTemplate =
          pagination.firstPageUrlTemplate === undefined
            ? undefined
            : textField(pagination.firstPageUrlTemplate, 4096, '第一页 URL 模板')
        normalized.pagination = {
          mode: 'url',
          ...(firstPageUrlTemplate ? { firstPageUrlTemplate } : {}),
          pageUrlTemplate,
          pageStep: integerRange(pagination.pageStep, 1, 1, 1000, '页码步长'),
        }
      } else if (pagination.mode === 'smart') {
        const nextSelector = optionalText(pagination.nextSelector, 500, '下一页选择器')
        normalized.pagination = {
          mode: 'smart',
          ...(nextSelector ? { nextSelector } : {}),
          ...(nextSelector ? { nextSelectorKind: pagination.nextSelectorKind === 'xpath' ? 'xpath' : 'css' } : {}),
        }
      } else if (pagination.mode === 'scroll') {
        normalized.pagination = {
          mode: 'scroll',
          scrollMode: pagination.scrollMode === 'screen' ? 'screen' : 'bottom',
          scrollCount: integerRange(pagination.scrollCount, 10, 1, 20, '滚动次数'),
          intervalMs: integerRange(pagination.intervalMs, 800, 30, 3000, '滚动间隔'),
          stopWhenUnchanged: pagination.stopWhenUnchanged !== false,
        }
      } else {
        throw new Error('翻页方式仅支持无翻页、URL 模板翻页、智能点击翻页或滚动加载。')
      }
    } else {
      normalized.pagination = { mode: 'none' }
    }
  } else {
    const jsonApi = recipe.jsonApi
    if (!jsonApi) throw new Error('JSON 接口模板需要填写数据路径。')
    const itemsPath = textField(jsonApi.itemsPath, 300, 'JSON 数据路径')
    const pageParam = optionalText(jsonApi.pageParam, 80, 'JSON 翻页参数名')
    normalized.jsonApi = {
      itemsPath,
      ...(pageParam
        ? {
            pageParam,
            startPage: integerRange(jsonApi.startPage, 1, 1, 1000000, 'JSON 起始页'),
            maxPagesCap: integerRange(jsonApi.maxPagesCap, 10000, 1, 10000, 'JSON 最大页数上限'),
          }
        : { startPage: 1, maxPagesCap: 1 }),
    }
  }

  const advanced = recipe.advanced
  if (advanced) {
    const dedupFields = Array.isArray(advanced.dedupFields)
      ? advanced.dedupFields.map(item => String(item).trim()).filter(Boolean)
      : []
    if (dedupFields.length > 40) throw new Error('去重字段最多 40 个。')
    const retry = advanced.retry
    normalized.advanced = {
      timeoutSec: integerRange(advanced.timeoutSec, 15, 1, 600, '请求超时'),
      disableImages: advanced.disableImages === true,
      dedupFields,
      blockPopup: advanced.blockPopup !== false,
      clearCache: advanced.clearCache === true,
      waitBeforeSec: numberRange(advanced.waitBeforeSec, 0, 0, 60, '执行前等待'),
      maxItemsPerPage: integerRange(advanced.maxItemsPerPage, 200, 1, 10000, '每页最多采集条数'),
      ...(retry
        ? {
            retry: {
              maxRetry: integerRange(retry.maxRetry, 0, 0, 5, '重试次数'),
              intervalSec: numberRange(retry.intervalSec, 2, 0, 60, '重试间隔'),
              retryOnEmpty: retry.retryOnEmpty === true,
            },
          }
        : {}),
    }
  }
  return normalized
}

type TemplateActionResult = {
  ok?: boolean
  id?: string
  updatedAt?: string
  templateId?: string
  favorite?: boolean
  uses?: number
  template?: { id?: string; workflow?: unknown }
}

export function parseTemplateTags(raw: string): string[] {
  return [...new Set(raw.split(/[,，\n]/).map(tag => tag.trim()).filter(Boolean))].slice(0, 12)
}

export async function callTemplateAction(
  host: TemplateHost | undefined,
  payload: Record<string, unknown>
): Promise<TemplateActionResult> {
  if (!host) throw new Error('未连接本机任务库，无法读写模板。')
  const result = await host('flow_v2_m1_store', { op: 'm3_template_action', payload })
  if (!result || typeof result !== 'object') throw new Error('模板操作未收到有效回执。')
  return result as TemplateActionResult
}

function isWorkflowDoc(value: unknown): value is WorkflowDocV2 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const doc = value as Partial<WorkflowDocV2>
  return doc.version === '2.0' && !!doc.root && typeof doc.root === 'object' && doc.root.type === 'navigate'
}

function substitutePlaceholders(value: unknown, params: Record<string, string>): unknown {
  if (typeof value === 'string') {
    let out = value
    for (const [key, replacement] of Object.entries(params)) {
      out = out.replace(new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, 'g'), () => replacement)
    }
    return out
  }
  if (Array.isArray(value)) return value.map(item => substitutePlaceholders(item, params))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = substitutePlaceholders(child, params)
    }
    return out
  }
  return value
}

function parameterizeUrl(value: unknown, sourceUrl: string): unknown {
  if (!sourceUrl) return value
  if (typeof value === 'string') return value.split(sourceUrl).join('{{url}}')
  if (Array.isArray(value)) return value.map(item => parameterizeUrl(item, sourceUrl))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = parameterizeUrl(child, sourceUrl)
    }
    return out
  }
  return value
}

function applyMaxPages(node: Record<string, unknown>, maxPages: number): void {
  if (node.type === 'loop') {
    const isPagedLoop =
      node.loopType === 'FixedItem' ||
      node.paginationMode === 'fixed' ||
      (typeof node.name === 'string' && /翻页|分页|page/i.test(node.name))
    if (isPagedLoop && typeof node.maxIterations === 'number') node.maxIterations = maxPages
  }
  const children = Array.isArray(node.children) ? node.children : []
  for (const child of children) {
    if (child && typeof child === 'object' && !Array.isArray(child)) {
      applyMaxPages(child as Record<string, unknown>, maxPages)
    }
  }
}

function workflowWithParams(raw: unknown, tpl: M3TemplateItem, values: Record<string, string>): WorkflowDocV2 {
  const substituted = substitutePlaceholders(structuredClone(raw), values)
  if (!isWorkflowDoc(substituted)) throw new Error('模板工作流格式无效，无法创建任务。')
  const doc = substituted
  const targetUrl = (values.url || values.targetUrl || '').trim()
  if (targetUrl) {
    checkSafeUrl(targetUrl)
    doc.root.url = targetUrl
  }
  const maxPagesRaw = values.maxPages ?? values.pages
  if (maxPagesRaw !== undefined && maxPagesRaw !== '') {
    const maxPages = Math.trunc(Number(maxPagesRaw))
    if (Number.isFinite(maxPages) && maxPages >= 1 && maxPages <= 10000) {
      for (const child of doc.root.children ?? []) {
        if (child && typeof child === 'object' && !Array.isArray(child)) {
          applyMaxPages(child as unknown as Record<string, unknown>, maxPages)
        }
      }
    }
  }
  doc.name = tpl.name.slice(0, 80)
  if (doc.enginePolicy !== 'auto' && doc.enginePolicy !== 'scrapy' && doc.enginePolicy !== 'playwright') {
    doc.enginePolicy = tpl.engineHint
  }
  return validateDocV2(doc, { allowIncomplete: true })
}

export async function instantiateTemplate(
  host: TemplateHost | undefined,
  tpl: M3TemplateItem,
  rawValues: Record<string, string>
): Promise<WorkflowDocV2> {
  const check = validateTemplateParams(tpl, rawValues)
  if (!check.ok) throw new Error(check.errors.join('；'))
  const values = Object.fromEntries(
    tpl.paramHints.map(param => [param.key, String(rawValues[param.key] ?? param.defaultValue ?? '').trim()])
  )
  const builtIn = M3_TEMPLATE_CATALOG.some(item => item.id === tpl.id)
  const hasRecipe = Boolean(tpl.recipe && Array.isArray(tpl.recipe.fields) && tpl.recipe.fields.length > 0)
  if (!builtIn && hasRecipe) {
    return buildWorkflowFromTemplate(tpl, values)
  }
  let workflow: unknown = null
  if (host) {
    try {
      const result = await callTemplateAction(host, { action: 'get', templateId: tpl.id })
      if (result.ok && result.template?.id === tpl.id) workflow = result.template.workflow ?? null
    } catch (error) {
      if (!builtIn) throw error
    }
  } else if (!builtIn) {
    throw new Error('未连接本机任务库，无法读取该模板的工作流。')
  }
  if (workflow && typeof workflow === 'object' && Object.keys(workflow as object).length > 0) {
    return workflowWithParams(workflow, tpl, values)
  }
  if (!builtIn) throw new Error('模板未包含可执行的工作流，无法创建任务。')
  return buildWorkflowFromTemplate(tpl, values)
}

export async function saveCustomTemplate(
  host: TemplateHost | undefined,
  input: CustomTemplateInput
): Promise<{ id: string; updatedAt: string }> {
  if (!host) throw new Error('未连接本机任务库，无法保存模板。')
  const name = textField(input.name, 80, '模板名称')
  const category = input.category.trim() || '自定义模板'
  if (category.length > 64) throw new Error('模板分类不能超过 64 个字符。')
  const desc = input.desc.trim()
  if (desc.length > 2000) throw new Error('模板说明不能超过 2000 个字符。')
  const tags = [...new Set((Array.isArray(input.tags) ? input.tags : []).map(tag => String(tag).trim()).filter(Boolean))]
  if (tags.length > 12) throw new Error('模板标签最多 12 个。')
  if (tags.some(tag => tag.length > 32)) throw new Error('单个模板标签不能超过 32 个字符。')
  const engineHint: M3TemplateItem['engineHint'] =
    input.engineHint === 'scrapy' || input.engineHint === 'playwright' ? input.engineHint : 'auto'
  const recipe = normalizeRecipeForSave(input.recipe)

  if (!Array.isArray(input.paramHints) || input.paramHints.length > 12) {
    throw new Error('模板参数需为 0–12 项。')
  }
  const seenKeys = new Set<string>()
  const paramHints: M3TemplateItem['paramHints'] = input.paramHints.map(raw => {
    const key = typeof raw.key === 'string' ? raw.key.trim() : ''
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(key)) {
      throw new Error(`参数键无效：${key || '（空）'}，仅支持字母、数字和下划线，且不能以数字开头。`)
    }
    if (seenKeys.has(key)) throw new Error(`参数键重复：${key}`)
    seenKeys.add(key)
    const label = textField(raw.label, 60, `参数「${key}」名称`)
    const defaultValue = textField(
      typeof raw.defaultValue === 'string' ? raw.defaultValue : '',
      2000,
      `参数「${label}」默认值`
    )
    const placeholder = optionalText(raw.placeholder, 2000, `参数「${label}」占位提示`)
    const hint = optionalText(raw.hint, 160, `参数「${label}」提示`)
    return {
      key,
      label,
      placeholder,
      defaultValue,
      ...(hint ? { hint } : {}),
    }
  })

  const placeholderRegex = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g
  const builtinPlaceholders = new Set(['page', 'pageIndex', 'offset'])
  const urlsToScan = [
    recipe.urlTemplate,
    recipe.firstPageUrlTemplate,
    recipe.pageUrlTemplate,
  ].filter((value): value is string => typeof value === 'string' && value.length > 0)
  for (const template of urlsToScan) {
    for (const match of template.matchAll(placeholderRegex)) {
      const key = match[1] ?? ''
      if (!builtinPlaceholders.has(key) && !seenKeys.has(key)) {
        throw new Error(`URL 模板中的占位符 {{${key}}} 未在模板参数中定义。`)
      }
    }
  }
  for (const template of collectRecipeParamTemplates(recipe)) {
    for (const match of template.matchAll(placeholderRegex)) {
      const key = match[1] ?? ''
      if (!seenKeys.has(key)) {
        throw new Error(`采集配置中的占位符 {{${key}}} 未在模板参数中定义。`)
      }
    }
  }
  const needsMaxPages =
    (recipe.mode === 'json' && Boolean(recipe.jsonApi?.pageParam)) ||
    recipe.pagination?.mode === 'url' ||
    recipe.pagination?.mode === 'smart'
  if (needsMaxPages && !seenKeys.has('maxPages') && !seenKeys.has('pages')) {
    throw new Error('当前翻页方案需要在模板参数中保留 maxPages 或 pages 参数。')
  }

  if (engineHint === 'scrapy') {
    if (recipe.pagination?.mode === 'smart' || recipe.pagination?.mode === 'scroll') {
      throw new Error('Scrapy 静态模式不支持智能点击翻页或滚动加载，请改用自动路由或 Playwright。')
    }
    if (
      recipe.fields.some(
        field =>
          field.useBackup ||
          field.extractType === 'ExtractCleanMarkdown' ||
          field.extractType === 'ExtractFitMarkdown'
      )
    ) {
      throw new Error('Scrapy 静态模式不支持备用选择器或 Markdown 提纯字段，请改用自动路由或 Playwright。')
    }
  }

  const defaultValues = Object.fromEntries(paramHints.map(param => [param.key, param.defaultValue]))
  const previewColumns = recipe.fields.map(field => field.name)
  const previewRows = [1, 2].map(index =>
    Object.fromEntries(previewColumns.map(column => [column, `${column}示例${index}`]))
  )
  const draft: M3TemplateItem = {
    id: 'tpl_custom_draft',
    name,
    category: '自定义模板',
    tags,
    desc,
    engineHint,
    uses: 0,
    favorite: false,
    updatedAt: '',
    sampleUrl: '',
    paramHints,
    previewColumns,
    previewRows,
    usageSteps: [],
    cautionNotes: [],
    recipe,
  }
  const paramCheck = validateTemplateParams(draft, defaultValues)
  if (!paramCheck.ok) throw new Error(paramCheck.errors.join('；'))

  let workflow: WorkflowDocV2
  try {
    workflow = buildWorkflowFromTemplate(draft, defaultValues)
  } catch (error) {
    throw new Error((error as Error).message || '采集方案无法生成有效工作流。')
  }
  if (recipe.pagination?.mode === 'url') {
    const page2Values = { ...defaultValues }
    if ('maxPages' in page2Values) page2Values.maxPages = '2'
    else if ('pages' in page2Values) page2Values.pages = '2'
    try {
      buildWorkflowFromTemplate(draft, page2Values)
    } catch (error) {
      throw new Error(`翻页 URL 模板校验失败：${(error as Error).message}`)
    }
  }

  const result = await callTemplateAction(host, {
    action: 'save_template',
    name,
    category,
    tags,
    desc,
    engineHint,
    params: paramHints,
    workflow,
    recipe,
  })
  if (!result.ok || typeof result.id !== 'string' || !result.id) {
    throw new Error('未收到模板保存确认，请重试。')
  }
  return { id: result.id, updatedAt: result.updatedAt ?? '' }
}

export async function saveTaskAsTemplate(
  host: TemplateHost | undefined,
  task: FlowTaskRecord,
  meta: SaveTaskTemplateMeta
): Promise<{ id: string; updatedAt: string }> {
  if (!host) throw new Error('未连接本机任务库，无法保存模板。')
  const name = meta.name.trim()
  if (!name) throw new Error('模板名称不能为空。')
  if (name.length > 80) throw new Error('模板名称不能超过 80 个字符。')
  const doc = validateDocV2(structuredClone(task.doc), { allowIncomplete: true })
  const workflowUrl = doc.root.url.trim()
  const urlDefault = (task.urls[0] ?? workflowUrl).trim()
  const workflow = parameterizeUrl(doc, workflowUrl)
  const params = [
    { key: 'url', label: '目标起始 URL', placeholder: '输入要采集的网页地址', defaultValue: urlDefault },
    { key: 'maxPages', label: '最大翻页数', placeholder: '如 5', defaultValue: '5' },
  ]
  const result = await callTemplateAction(host, {
    action: 'save_template',
    name,
    category: meta.category.trim() || '自定义模板',
    tags: meta.tags,
    desc: meta.desc.trim(),
    engineHint: doc.enginePolicy ?? 'auto',
    params,
    workflow,
  })
  if (!result.ok || typeof result.id !== 'string' || !result.id) throw new Error('未收到模板保存确认，请重试。')
  return { id: result.id, updatedAt: result.updatedAt ?? '' }
}