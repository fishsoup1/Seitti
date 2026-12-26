import { Button } from '../primitives'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import {
  ArrowLeft,
  ChevronDown,
  Flame,
  Folder,
  Monitor,
  Plus,
  Search,
  Star,
  X,
} from 'lucide-react'
import { validateTemplateParams } from './json-api-har'
import { TEMPLATE_CATEGORY_OPTIONS } from './m3-ecosystem'
import type { M3TemplateItem, TemplateCategory, TemplateBrandTone, TemplateRecipe } from './m3-ecosystem'
import type { CleanerOp, CleanerType, ExtractType } from './dsl-types'
import { useDialogFocusTrap } from './useDialogFocusTrap'
import { parseTemplateTags } from './template-center'
import type { CustomTemplateInput, SaveTaskTemplateMeta } from './template-center'
import type { FlowTaskLibrary, FlowTaskRecord } from './task-library'

export type SaveTaskTemplateResult = {
  id: string
  templates?: M3TemplateItem[]
}

export type TemplateCenterViewProps = {
  templates: M3TemplateItem[]
  taskLib?: FlowTaskLibrary
  onUseTemplate: (template: M3TemplateItem, values: Record<string, string>, group: string) => void | Promise<void>
  onToggleTemplateFavorite: (templateId: string) => void | Promise<void>
  onSaveTaskAsTemplate?: (task: FlowTaskRecord, meta: SaveTaskTemplateMeta) => Promise<SaveTaskTemplateResult>
  onSaveCustomTemplate?: (input: CustomTemplateInput) => Promise<SaveTaskTemplateResult>
  onOpenNewTask?: () => void
  embedded?: boolean
}

type CreateMode = 'task' | 'custom'
type CustomPageMode = 'none' | 'url' | 'smart' | 'scroll'
type CustomEngine = 'auto' | 'scrapy' | 'playwright'
type SelectorKind = 'xpath' | 'css'

type CustomCleanerDraft = {
  id: string
  type: CleanerType
  find: string
  replace: string
  pattern: string
  joinWith: string
  prefix: string
  suffix: string
}

type CustomFieldDraft = {
  id: string
  name: string
  selector: string
  extractType: ExtractType
  attributeName: string
  fixedValue: string
  multiple: boolean
  joinWith: string
  allowDefault: boolean
  defaultValue: string
  useBackup: boolean
  backupRelativeSelector: string
  cleaners: CustomCleanerDraft[]
}

type CustomParamDraft = {
  id: string
  key: string
  label: string
  defaultValue: string
  placeholder: string
  hint: string
}

const EXTRACT_TYPE_OPTIONS: Array<{ value: ExtractType; label: string }> = [
  { value: 'ExtractText', label: '文本' },
  { value: 'ExtractHref', label: '链接地址 (href)' },
  { value: 'ExtractSrc', label: '资源地址 (src)' },
  { value: 'ExtractHtml', label: '内部 HTML' },
  { value: 'ExtractOuterHtml', label: '外部 HTML' },
  { value: 'ExtractValue', label: '表单值' },
  { value: 'ExtractTextAreaValue', label: '文本域值' },
  { value: 'ExtractMultiLineMerge', label: '多行合并文本' },
  { value: 'ExtractReviewCount', label: '评论数' },
  { value: 'ExtractCustomizeField', label: '自定义属性' },
  { value: 'ExtractPageURL', label: '当前页面 URL' },
  { value: 'ExtractPageTitle', label: '页面标题' },
  { value: 'ExtractPageDescription', label: '页面描述' },
  { value: 'ExtractPageKeywords', label: '页面关键词' },
  { value: 'ExtractPageSource', label: '页面源码' },
  { value: 'ExtractCleanMarkdown', label: '净室 Markdown' },
  { value: 'ExtractFitMarkdown', label: '适配 Markdown' },
  { value: 'GenerateFixedValue', label: '固定值' },
  { value: 'GenerateCurrentDateTime', label: '当前时间' },
  { value: 'ExtractMediaLinks', label: '媒体链接' },
  { value: 'ExtractDownloadFile', label: '下载文件链接' },
  { value: 'ExtractImageLink', label: '图片链接' },
  { value: 'ExtractVideoLink', label: '视频链接' },
  { value: 'ExtractAudioLink', label: '音频链接' },
  { value: 'ExtractDocumentLink', label: '文档链接' },
]

const GENERATED_EXTRACT_TYPES = new Set<ExtractType>([
  'ExtractPageURL',
  'ExtractPageTitle',
  'ExtractPageDescription',
  'ExtractPageKeywords',
  'ExtractPageSource',
  'GenerateFixedValue',
  'GenerateCurrentDateTime',
])

const CLEANER_OPTIONS: Array<{ value: CleanerType; label: string }> = [
  { value: 'Trim', label: '去首尾空白' },
  { value: 'HtmlDecode', label: 'HTML 解码' },
  { value: 'Replace', label: '文本替换' },
  { value: 'RegReplace', label: '正则替换' },
  { value: 'RegMatch', label: '正则提取' },
  { value: 'AddPrefix', label: '添加前缀' },
  { value: 'AddSuffix', label: '添加后缀' },
]

let customDraftSeq = 0
function nextDraftId(prefix: string): string {
  customDraftSeq += 1
  return `${prefix}_${customDraftSeq}`
}

function createCleanerDraft(type: CleanerType = 'Trim'): CustomCleanerDraft {
  return {
    id: nextDraftId('cleaner'),
    type,
    find: '',
    replace: '',
    pattern: '',
    joinWith: '',
    prefix: '',
    suffix: '',
  }
}

function createFieldDraft(name: string, selector = ''): CustomFieldDraft {
  return {
    id: nextDraftId('fld'),
    name,
    selector,
    extractType: 'ExtractText',
    attributeName: '',
    fixedValue: '',
    multiple: false,
    joinWith: ', ',
    allowDefault: false,
    defaultValue: '',
    useBackup: false,
    backupRelativeSelector: '',
    cleaners: [createCleanerDraft('Trim')],
  }
}

function createParamDraft(
  key: string,
  label: string,
  defaultValue: string,
  placeholder = '',
  hint = ''
): CustomParamDraft {
  return { id: nextDraftId('param'), key, label, defaultValue, placeholder, hint }
}

function defaultCustomParams(mode: 'html' | 'json' = 'html'): CustomParamDraft[] {
  return [
    createParamDraft(
      'url',
      mode === 'json' ? '接口起始 URL' : '目标起始 URL',
      mode === 'json' ? 'https://api.example.com/items' : 'https://example.com/list',
      'https://example.com/list',
      'URL 模板中可用 {{url}} 引用此参数'
    ),
    createParamDraft('maxPages', '最大翻页数', '2', '如 5（最多 10000）', '翻页上限，支持 1–10000'),
  ]
}

type TemplateTab = 'all' | 'favorites' | 'mine'
type EngineFilter = 'all' | 'scrapy' | 'playwright' | 'auto'
type SortMode = 'comprehensive' | 'uses' | 'updated'
type DetailTab = 'params' | 'detail' | 'related'
type DetailSubTab = 'intro' | 'preview'

const ENGINE_LABEL: Record<M3TemplateItem['engineHint'], string> = {
  scrapy: 'Scrapy 静态采集',
  playwright: 'Playwright 动态渲染',
  auto: '自动路由',
}

const ENGINE_FILTERS: Array<{ value: EngineFilter; label: string }> = [
  { value: 'all', label: '全部采集方式' },
  { value: 'scrapy', label: 'Scrapy 静态采集' },
  { value: 'playwright', label: 'Playwright 动态渲染' },
  { value: 'auto', label: '自动路由' },
]

const INDUSTRY_FILTERS = TEMPLATE_CATEGORY_OPTIONS.filter(category => category !== '自定义模板')

const DETAIL_TABS: Array<{ id: DetailTab; label: string }> = [
  { id: 'params', label: '参数输入' },
  { id: 'detail', label: '模板详情' },
  { id: 'related', label: '相关推荐' },
]

function templateTone(item: M3TemplateItem): TemplateBrandTone {
  return item.brandTone ?? 'slate'
}

function templateGlyph(item: M3TemplateItem): string {
  return item.brandGlyph || (item.site ? item.site.slice(0, 2) : '模')
}

function TemplateLogo({ item, large = false }: { item: M3TemplateItem; large?: boolean }) {
  const logo = item.logo
  return (
    <span
      className={`fw2-tplc-logo${large ? ' is-lg' : ''}${logo ? ' has-logo' : ''} is-${templateTone(item)}`}
      aria-hidden="true"
    >
      {logo ? <img src={logo} alt="" loading={large ? 'eager' : 'lazy'} decoding="async" draggable={false} /> : templateGlyph(item)}
    </span>
  )
}

function formatCount(value: number | undefined): string {
  const n = Number(value) || 0
  return n.toLocaleString('en-US')
}

function splitTemplateName(item: M3TemplateItem): { site: string; name: string } {
  const raw = item.name.trim()
  const dotIndex = raw.indexOf('·')
  if (dotIndex > 0) {
    return {
      site: raw.slice(0, dotIndex).trim(),
      name: raw.slice(dotIndex + 1).trim(),
    }
  }
  const site = (item.site || '').trim()
  if (site && raw.startsWith(site)) {
    return { site, name: raw.slice(site.length).replace(/^[\s·-]+/, '').trim() || raw }
  }
  return { site: '', name: raw }
}

function formatUpdatedDate(value: string | undefined): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec((value || '').trim())
  if (!match) return value?.trim() || '—'
  return `${Number(match[2])}月${Number(match[3])}日`
}

function templateTitleIsCompact(name: string): boolean {
  let units = 0
  for (const ch of name) {
    if (/\s/.test(ch)) units += 0.32
    else if (/[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch)) units += 1
    else units += 0.58
  }
  return units > 14
}

type TemplateCreateDialogCardProps = {
  className: string
  initialFocusRef: RefObject<HTMLButtonElement | null>
  children: ReactNode
}

// Private per-open wrapper so the shared mount-only focus trap captures the live
// opener on each open and restores it on unmount without remounting on mode changes.
function TemplateCreateDialogCard({ className, initialFocusRef, children }: TemplateCreateDialogCardProps) {
  const cardRef = useRef<HTMLDivElement>(null)
  useDialogFocusTrap(cardRef, initialFocusRef)
  return (
    <div
      ref={cardRef}
      className={className}
      role="dialog"
      aria-modal="true"
      aria-label="新建模板"
    >
      {children}
    </div>
  )
}

function hasVisibleOpenDialog(): boolean {
  for (const node of document.querySelectorAll<HTMLElement>('dialog[open], [aria-modal="true"]')) {
    const rect = node.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0 && window.getComputedStyle(node).visibility !== 'hidden') return true
  }
  return false
}

const PAGE_SIZE = 24

// Catalog updates replace changed items. Discard cached text along with the old item.
const searchText = new WeakMap<M3TemplateItem, string>()
function templateSearchText(item: M3TemplateItem): string {
  let text = searchText.get(item)
  if (text === undefined) {
    text = [
      item.name, item.site ?? '', item.desc, item.category, ...item.tags,
      ...item.paramHints.map(p => p.label), ...item.previewColumns,
    ].join(' ').toLowerCase()
    searchText.set(item, text)
  }
  return text
}

const TemplatePageSelect = memo(function TemplatePageSelect({ page, count, onChange }: {
  page: number
  count: number
  onChange: (page: number) => void
}) {
  const options = useMemo(() => Array.from({ length: count }, (_, i) => (
    <option key={i} value={i + 1}>{i + 1} / {count}</option>
  )), [count])
  return (
    <select aria-label="模板页码" value={page} onChange={event => onChange(Number(event.target.value))}>
      {options}
    </select>
  )
})

const TemplateCard = memo(function TemplateCard({ item, openTemplateDetail, toggleFavorite }: {
  item: M3TemplateItem
  openTemplateDetail: (item: M3TemplateItem) => void
  toggleFavorite: (id: string) => Promise<void>
}) {
  const fieldItems = item.previewColumns.length
    ? item.previewColumns
    : item.tags.length
      ? item.tags
      : ['自定义采集流程']
  const titleParts = splitTemplateName(item)
  const titleCompact = templateTitleIsCompact(item.name)
  return (
    <article
      className={`fw2-tplc-card${item.favorite ? ' is-favorite' : ''}`}
      data-template-id={item.id}
    >
      <button
        type="button"
        className="fw2-tplc-card-main"
        aria-label={`查看模板 ${item.name}`}
        onClick={() => openTemplateDetail(item)}
      >
        <div className="fw2-tplc-card-top">
          <TemplateLogo item={item} />
          <h3 className={`fw2-tplc-card-title${titleCompact ? ' is-compact' : ''}`}>
            {titleParts.site && <span className="fw2-tplc-card-site">{titleParts.site}</span>}
            {titleParts.site && <span className="fw2-tplc-card-dot" aria-hidden="true">·</span>}
            <span className="fw2-tplc-card-name">{titleParts.name}</span>
          </h3>
        </div>
        <p className="fw2-tplc-card-desc">{item.desc}</p>
        <div className="fw2-tplc-card-chips">
          {fieldItems.slice(0, 3).map((field, fieldIndex) => (
            <span key={`${field}-${fieldIndex}`} className="fw2-tplc-card-field-chip">{field}</span>
          ))}
          {fieldItems.length > 3 && (
            <span className="fw2-tplc-card-field-chip is-more">+{fieldItems.length - 3}</span>
          )}
        </div>
      </button>
      <button
        type="button"
        className={`fw2-tplc-card-fav${item.favorite ? ' is-active' : ''}`}
        aria-label={`收藏 ${item.name}`}
        aria-pressed={item.favorite}
        title={item.favorite ? '取消收藏' : '收藏模板'}
        onClick={() => void toggleFavorite(item.id)}
      >
        <Star size={22} strokeWidth={1.7} fill={item.favorite ? 'currentColor' : 'none'} aria-hidden="true" />
      </button>
      <div className="fw2-tplc-card-foot">
        <span className="fw2-tplc-likes">
          <Flame size={22} strokeWidth={1.8} aria-hidden="true" />
          {formatCount(item.likes)}
        </span>
        <span className="fw2-tplc-updated">更新于 {formatUpdatedDate(item.updatedAt)}</span>
      </div>
    </article>
  )
})

export function TemplateCenterView({
  templates,
  taskLib,
  onUseTemplate,
  onToggleTemplateFavorite,
  onSaveTaskAsTemplate,
  onSaveCustomTemplate,
  onOpenNewTask,
  embedded = false,
}: TemplateCenterViewProps) {
  const templateCatalog = templates
  const tasks = taskLib?.tasks ?? []
  const groups = taskLib?.groups.length ? taskLib.groups : ['默认任务组']
  const [groupName, setGroupName] = useState(groups[0] ?? '默认任务组')

  const [query, setQuery] = useState('')
  const [activeTab, setActiveTab] = useState<TemplateTab>('all')
  const [industryFilter, setIndustryFilter] = useState<'all' | TemplateCategory>('all')
  const [engineFilter, setEngineFilter] = useState<EngineFilter>('all')
  const [sortMode, setSortMode] = useState<SortMode>('comprehensive')

  const [selectedTemplateId, setSelectedTemplateId] = useState('')
  const [detailTab, setDetailTab] = useState<DetailTab>('params')
  const [detailSubTab, setDetailSubTab] = useState<DetailSubTab>('intro')
  const [values, setValues] = useState<Record<string, string>>({})
  const [detailError, setDetailError] = useState('')
  const [actionError, setActionError] = useState('')
  const [busy, setBusy] = useState(false)

  const [createOpen, setCreateOpen] = useState(false)
  const [sourceTaskId, setSourceTaskId] = useState('')
  const [templateName, setTemplateName] = useState('')
  const [templateCategory, setTemplateCategory] = useState('自定义模板')
  const [templateTags, setTemplateTags] = useState('')
  const [templateDesc, setTemplateDesc] = useState('')
  const [createError, setCreateError] = useState('')
  const [saving, setSaving] = useState(false)
  const [createMode, setCreateMode] = useState<CreateMode>('task')
  const [customMode, setCustomMode] = useState<'html' | 'json'>('html')
  const [customEngine, setCustomEngine] = useState<CustomEngine>('auto')
  const [customSelectorKind, setCustomSelectorKind] = useState<SelectorKind>('xpath')
  const [customUrlTemplate, setCustomUrlTemplate] = useState('{{url}}')
  const [customItemSelector, setCustomItemSelector] = useState('')
  const [customFields, setCustomFields] = useState<CustomFieldDraft[]>(() => [createFieldDraft('标题', './/h2')])
  const [customPagination, setCustomPagination] = useState<CustomPageMode>('none')
  const [customFirstPageUrlTemplate, setCustomFirstPageUrlTemplate] = useState('')
  const [customPageUrlTemplate, setCustomPageUrlTemplate] = useState('{{url}}?page={{page}}')
  const [customPageStep, setCustomPageStep] = useState('1')
  const [customNextSelector, setCustomNextSelector] = useState('')
  const [customNextSelectorKind, setCustomNextSelectorKind] = useState<SelectorKind>('css')
  const [customScrollMode, setCustomScrollMode] = useState<'bottom' | 'screen'>('bottom')
  const [customScrollCount, setCustomScrollCount] = useState('10')
  const [customScrollIntervalMs, setCustomScrollIntervalMs] = useState('800')
  const [customScrollStop, setCustomScrollStop] = useState(true)
  const [customJsonItemsPath, setCustomJsonItemsPath] = useState('$')
  const [customJsonPageParam, setCustomJsonPageParam] = useState('page')
  const [customJsonStartPage, setCustomJsonStartPage] = useState('1')
  const [customJsonMaxPagesCap, setCustomJsonMaxPagesCap] = useState('10000')
  const [customParams, setCustomParams] = useState<CustomParamDraft[]>(() => defaultCustomParams('html'))
  const [customTimeoutSec, setCustomTimeoutSec] = useState('15')
  const [customWaitBeforeSec, setCustomWaitBeforeSec] = useState('0')
  const [customDisableImages, setCustomDisableImages] = useState(true)
  const [customBlockPopup, setCustomBlockPopup] = useState(true)
  const [customClearCache, setCustomClearCache] = useState(false)
  const [customMaxItems, setCustomMaxItems] = useState('200')
  const [customDedupFields, setCustomDedupFields] = useState('')
  const [customMaxRetry, setCustomMaxRetry] = useState('0')
  const [customRetryInterval, setCustomRetryInterval] = useState('2')
  const [customRetryOnEmpty, setCustomRetryOnEmpty] = useState(false)
  const pendingSelectRef = useRef('')
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const createCloseRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!groups.includes(groupName)) setGroupName(groups[0] ?? '默认任务组')
  }, [groups, groupName])

  useEffect(() => {
    if (!selectedTemplateId) return
    if (!templateCatalog.some(item => item.id === selectedTemplateId)) {
      if (pendingSelectRef.current === selectedTemplateId) return
      setSelectedTemplateId('')
      setValues({})
      setDetailError('')
      return
    }
    if (pendingSelectRef.current === selectedTemplateId) pendingSelectRef.current = ''
  }, [templateCatalog, selectedTemplateId])

  useEffect(() => {
    const pendingId = pendingSelectRef.current
    if (!pendingId) return
    const created = templateCatalog.find(item => item.id === pendingId)
    if (!created) return
    pendingSelectRef.current = ''
    if (selectedTemplateId === created.id) return
    setSelectedTemplateId(created.id)
    setDetailTab('params')
    setDetailSubTab('intro')
    setValues(Object.fromEntries(created.paramHints.map(param => [param.key, param.defaultValue ?? ''])))
    setDetailError('')
  }, [templateCatalog, selectedTemplateId])

  useEffect(() => {
    if (!createOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !saving) setCreateOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [createOpen, saving])

  useEffect(() => {
    if (selectedTemplateId || createOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      const target = event.target && typeof (event.target as HTMLElement).closest === 'function'
        ? (event.target as HTMLElement)
        : null
      if (target?.closest('input, textarea, select, dialog, [role="dialog"], [role="textbox"], [contenteditable]:not([contenteditable="false"])')) return
      if (hasVisibleOpenDialog()) return
      if (!searchInputRef.current) return
      event.preventDefault()
      searchInputRef.current.focus()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [selectedTemplateId, createOpen])

  const [page, setPage] = useState(1)
  const listScroll = useRef(0)
  const { favoriteCount, mineCount } = useMemo(() => ({
    favoriteCount: templateCatalog.filter(item => item.favorite).length,
    mineCount: templateCatalog.filter(item => item.category === '自定义模板').length,
  }), [templateCatalog])

  const sortedTemplates = useMemo(() => {
    return [...templateCatalog].sort((a, b) => {
      if (sortMode === 'updated') {
        return (b.updatedAt || '').localeCompare(a.updatedAt || '') || (b.likes ?? 0) - (a.likes ?? 0)
      }
      if (sortMode === 'uses') {
        return (b.uses || 0) - (a.uses || 0) || (b.likes ?? 0) - (a.likes ?? 0)
      }
      return (b.likes ?? 0) - (a.likes ?? 0)
    })
  }, [templateCatalog, sortMode])

  useEffect(() => {
    if (typeof window.requestIdleCallback !== 'function') return
    let next = 0
    function prepare(deadline: IdleDeadline) {
      while (next < templateCatalog.length && deadline.timeRemaining() > 2) {
        templateSearchText(templateCatalog[next++]!)
      }
      if (next < templateCatalog.length) handle = window.requestIdleCallback(prepare)
    }
    let handle = window.requestIdleCallback(prepare)
    return () => window.cancelIdleCallback(handle)
  }, [templateCatalog])

  const keyword = query.trim().toLowerCase()
  const filteredTemplates = useMemo(() => {
    if (!keyword && activeTab === 'all' && industryFilter === 'all' && engineFilter === 'all') return sortedTemplates
    return sortedTemplates.filter(item => {
      if (activeTab === 'favorites' && !item.favorite) return false
      if (activeTab === 'mine' && item.category !== '自定义模板') return false
      if (industryFilter !== 'all' && item.category !== industryFilter) return false
      if (engineFilter !== 'all' && item.engineHint !== engineFilter) return false
      return !keyword || templateSearchText(item).includes(keyword)
    })
  }, [sortedTemplates, keyword, activeTab, industryFilter, engineFilter])

  const pageCount = Math.max(1, Math.ceil(filteredTemplates.length / PAGE_SIZE))
  const currentPage = Math.min(page, pageCount)
  const start = (currentPage - 1) * PAGE_SIZE

  function scrollContainer() {
    const inner = scrollRef.current
    return embedded ? inner?.closest<HTMLElement>('.fw2-newtask-view') ?? inner : inner
  }

  useLayoutEffect(() => {
    const container = scrollContainer()
    if (container) container.scrollTop = selectedTemplateId ? 0 : listScroll.current
  }, [selectedTemplateId, embedded])

  useLayoutEffect(() => {
    if (page !== currentPage) setPage(currentPage)
  }, [page, currentPage])

  const changePage = useCallback((next: number) => {
    setPage(next)
    const container = scrollContainer()
    if (container) container.scrollTop = 0
  }, [embedded])

  const selectedTemplate = selectedTemplateId ? templateCatalog.find(item => item.id === selectedTemplateId) ?? null : null
  const sourceTask = sourceTaskId ? tasks.find(task => task.id === sourceTaskId) ?? null : null
  const relatedTemplates = useMemo(() => {
    if (!selectedTemplate || detailTab !== 'related') return []
    const same = templateCatalog.filter(item => item.id !== selectedTemplate.id && item.category === selectedTemplate.category)
    if (same.length >= 3) return same.slice(0, 3)
    const others = templateCatalog
      .filter(item => item.id !== selectedTemplate.id && item.category !== selectedTemplate.category)
      .sort((a, b) => (b.likes ?? 0) - (a.likes ?? 0))
    return [...same, ...others].slice(0, 3)
  }, [selectedTemplate, templateCatalog, detailTab])

  function clearFilters(): void {
    setPage(1)
    setQuery('')
    setActiveTab('all')
    setIndustryFilter('all')
    setEngineFilter('all')
    setSortMode('comprehensive')
  }

  const openTemplateDetail = useCallback((item: M3TemplateItem, keepPending = false): void => {
    if (!selectedTemplateId) listScroll.current = scrollContainer()?.scrollTop ?? 0
    if (!keepPending) pendingSelectRef.current = ''
    setSelectedTemplateId(item.id)
    setDetailTab('params')
    setDetailSubTab('intro')
    setValues(Object.fromEntries(item.paramHints.map(param => [param.key, param.defaultValue ?? ''])))
    setDetailError('')
    setActionError('')
  }, [embedded, selectedTemplateId])

  function closeTemplateDetail(): void {
    pendingSelectRef.current = ''
    setSelectedTemplateId('')
    setValues({})
    setDetailError('')
    setActionError('')
  }

  const toggleFavorite = useCallback(async (templateId: string): Promise<void> => {
    try {
      await onToggleTemplateFavorite(templateId)
      setActionError('')
    } catch (error) {
      setActionError((error as Error).message || '更新模板收藏失败，请重试。')
    }
  }, [onToggleTemplateFavorite])

  async function useTemplate(): Promise<void> {
    if (busy || !selectedTemplate) return
    const check = validateTemplateParams(selectedTemplate, values)
    if (!check.ok) {
      setDetailError(check.errors.join('；'))
      return
    }
    setDetailError('')
    setActionError('')
    setBusy(true)
    try {
      await onUseTemplate(selectedTemplate, values, groupName)
    } catch (error) {
      setDetailError((error as Error).message || '使用模板创建任务失败，请重试。')
    } finally {
      setBusy(false)
    }
  }

  function resetCustomDraft(): void {
    setCustomMode('html')
    setCustomEngine('auto')
    setCustomSelectorKind('xpath')
    setCustomUrlTemplate('{{url}}')
    setCustomItemSelector('')
    setCustomFields([createFieldDraft('标题', './/h2')])
    setCustomPagination('none')
    setCustomFirstPageUrlTemplate('')
    setCustomPageUrlTemplate('{{url}}?page={{page}}')
    setCustomPageStep('1')
    setCustomNextSelector('')
    setCustomNextSelectorKind('css')
    setCustomScrollMode('bottom')
    setCustomScrollCount('10')
    setCustomScrollIntervalMs('800')
    setCustomScrollStop(true)
    setCustomJsonItemsPath('$')
    setCustomJsonPageParam('page')
    setCustomJsonStartPage('1')
    setCustomJsonMaxPagesCap('10000')
    setCustomParams(defaultCustomParams('html'))
    setCustomTimeoutSec('15')
    setCustomWaitBeforeSec('0')
    setCustomDisableImages(true)
    setCustomBlockPopup(true)
    setCustomClearCache(false)
    setCustomMaxItems('200')
    setCustomDedupFields('')
    setCustomMaxRetry('0')
    setCustomRetryInterval('2')
    setCustomRetryOnEmpty(false)
  }

  function openCreateModal(): void {
    if (!onSaveTaskAsTemplate && !onSaveCustomTemplate) return
    const first = tasks[0] ?? null
    setSourceTaskId(first?.id ?? '')
    setTemplateName(first ? first.name.slice(0, 80) : '')
    setTemplateCategory('自定义模板')
    setTemplateTags('')
    setTemplateDesc('')
    setCreateError('')
    resetCustomDraft()
    setCreateMode(first && onSaveTaskAsTemplate ? 'task' : onSaveCustomTemplate ? 'custom' : 'task')
    setCreateOpen(true)
  }

  function closeCreateModal(): void {
    if (saving) return
    setCreateOpen(false)
    setCreateError('')
  }

  function changeCustomMode(next: 'html' | 'json'): void {
    setCustomMode(next)
    setCustomFields(prev =>
      prev.length === 1 && prev[0]?.name === '标题'
        ? [{ ...prev[0], selector: next === 'json' ? 'title' : './/h2' }]
        : prev
    )
    setCustomParams(prev =>
      prev.map(param => {
        if (param.key !== 'url') return param
        if (param.defaultValue !== 'https://example.com/list' && param.defaultValue !== 'https://api.example.com/items') {
          return param
        }
        return {
          ...param,
          label: next === 'json' ? '接口起始 URL' : '目标起始 URL',
          defaultValue: next === 'json' ? 'https://api.example.com/items' : 'https://example.com/list',
        }
      })
    )
    setCreateError('')
  }

  function addCustomField(): void {
    setCustomFields(prev => {
      if (prev.length >= 40) return prev
      const used = new Set(prev.map(field => field.name.trim()))
      let index = prev.length + 1
      while (used.has(`字段${index}`)) index += 1
      return [...prev, createFieldDraft(`字段${index}`)]
    })
    setCreateError('')
  }

  function removeCustomField(fieldId: string): void {
    setCustomFields(prev => (prev.length <= 1 ? prev : prev.filter(field => field.id !== fieldId)))
    setCreateError('')
  }

  function updateCustomField(fieldId: string, patch: Partial<CustomFieldDraft>): void {
    setCustomFields(prev => prev.map(field => (field.id === fieldId ? { ...field, ...patch } : field)))
    setCreateError('')
  }

  function addCustomCleaner(fieldId: string): void {
    setCustomFields(prev =>
      prev.map(field =>
        field.id === fieldId
          ? { ...field, cleaners: [...field.cleaners, createCleanerDraft('Replace')].slice(0, 12) }
          : field
      )
    )
  }

  function removeCustomCleaner(fieldId: string, cleanerId: string): void {
    setCustomFields(prev =>
      prev.map(field =>
        field.id === fieldId
          ? { ...field, cleaners: field.cleaners.filter(cleaner => cleaner.id !== cleanerId) }
          : field
      )
    )
  }

  function updateCustomCleaner(
    fieldId: string,
    cleanerId: string,
    patch: Partial<CustomCleanerDraft>
  ): void {
    setCustomFields(prev =>
      prev.map(field =>
        field.id === fieldId
          ? {
              ...field,
              cleaners: field.cleaners.map(cleaner =>
                cleaner.id === cleanerId ? { ...cleaner, ...patch } : cleaner
              ),
            }
          : field
      )
    )
    setCreateError('')
  }

  function addCustomParam(): void {
    setCustomParams(prev => {
      if (prev.length >= 12) return prev
      const used = new Set(prev.map(param => param.key))
      let index = prev.length + 1
      while (used.has(`param_${index}`)) index += 1
      return [...prev, createParamDraft(`param_${index}`, `自定义参数 ${index}`, '', '', '')]
    })
    setCreateError('')
  }

  function removeCustomParam(paramId: string): void {
    setCustomParams(prev => prev.filter(param => param.id !== paramId))
    setCreateError('')
  }

  function updateCustomParam(paramId: string, patch: Partial<CustomParamDraft>): void {
    setCustomParams(prev => prev.map(param => (param.id === paramId ? { ...param, ...patch } : param)))
    setCreateError('')
  }

  function buildCustomFieldRecipe(field: CustomFieldDraft): TemplateRecipe['fields'][number] {
    const cleaners: CleanerOp[] = field.cleaners.map(cleaner => {
      switch (cleaner.type) {
        case 'Replace':
          return { type: 'Replace', find: cleaner.find, replace: cleaner.replace }
        case 'RegReplace':
          return { type: 'RegReplace', pattern: cleaner.pattern, replace: cleaner.replace }
        case 'RegMatch':
          return {
            type: 'RegMatch',
            pattern: cleaner.pattern,
            ...(cleaner.joinWith.trim() ? { joinWith: cleaner.joinWith } : {}),
          }
        case 'AddPrefix':
          return { type: 'AddPrefix', prefix: cleaner.prefix }
        case 'AddSuffix':
          return { type: 'AddSuffix', suffix: cleaner.suffix }
        default:
          return { type: cleaner.type }
      }
    })
    return {
      name: field.name.trim(),
      selector: field.selector.trim(),
      extractType: field.extractType,
      ...(field.extractType === 'ExtractCustomizeField' ? { attributeName: field.attributeName.trim() } : {}),
      ...(field.extractType === 'GenerateFixedValue' ? { fixedValue: field.fixedValue } : {}),
      ...(field.multiple ? { multiple: true, joinWith: field.joinWith } : {}),
      ...(field.allowDefault ? { allowDefault: true, defaultValue: field.defaultValue } : {}),
      ...(field.useBackup && field.backupRelativeSelector.trim()
        ? { useBackup: true, backupRelativeSelector: field.backupRelativeSelector.trim() }
        : {}),
      cleaners,
    }
  }

  function buildCustomTemplateInput(): CustomTemplateInput {
    const advanced: TemplateRecipe['advanced'] = {
      timeoutSec: Number(customTimeoutSec),
      disableImages: customDisableImages,
      dedupFields: customDedupFields
        .split(/[,，\s]+/)
        .map(item => item.trim())
        .filter(Boolean),
      blockPopup: customBlockPopup,
      clearCache: customClearCache,
      waitBeforeSec: Number(customWaitBeforeSec),
      maxItemsPerPage: Number(customMaxItems),
      retry: {
        maxRetry: Number(customMaxRetry),
        intervalSec: Number(customRetryInterval),
        retryOnEmpty: customRetryOnEmpty,
      },
    }
    const fields = customFields.map(buildCustomFieldRecipe)
    const recipe: TemplateRecipe =
      customMode === 'json'
        ? {
            mode: 'json',
            urlTemplate: customUrlTemplate.trim(),
            fields,
            jsonApi: {
              itemsPath: customJsonItemsPath.trim(),
              ...(customJsonPageParam.trim()
                ? {
                    pageParam: customJsonPageParam.trim(),
                    startPage: Number(customJsonStartPage),
                    maxPagesCap: Number(customJsonMaxPagesCap),
                  }
                : { startPage: 1, maxPagesCap: 1 }),
            },
            advanced,
          }
        : {
            mode: 'html',
            urlTemplate: customUrlTemplate.trim(),
            selectorKind: customSelectorKind,
            itemSelector: customItemSelector.trim(),
            fields,
            pagination:
              customPagination === 'none'
                ? { mode: 'none' }
                : customPagination === 'url'
                  ? {
                      mode: 'url',
                      ...(customFirstPageUrlTemplate.trim()
                        ? { firstPageUrlTemplate: customFirstPageUrlTemplate.trim() }
                        : {}),
                      pageUrlTemplate: customPageUrlTemplate.trim(),
                      pageStep: Number(customPageStep),
                    }
                  : customPagination === 'smart'
                    ? {
                        mode: 'smart',
                        ...(customNextSelector.trim()
                          ? {
                              nextSelector: customNextSelector.trim(),
                              nextSelectorKind: customNextSelectorKind,
                            }
                          : {}),
                      }
                    : {
                        mode: 'scroll',
                        scrollMode: customScrollMode,
                        scrollCount: Number(customScrollCount),
                        intervalMs: Number(customScrollIntervalMs),
                        stopWhenUnchanged: customScrollStop,
                      },
            advanced,
          }
    return {
      name: templateName.trim(),
      category: templateCategory,
      desc: templateDesc,
      tags: parseTemplateTags(templateTags),
      engineHint: customEngine,
      paramHints: customParams.map(param => ({
        key: param.key.trim(),
        label: param.label.trim(),
        placeholder: param.placeholder,
        defaultValue: param.defaultValue,
        ...(param.hint.trim() ? { hint: param.hint.trim() } : {}),
      })),
      recipe,
    }
  }

  async function submitCreateTemplate(): Promise<void> {
    if (saving) return
    if (createMode === 'task') {
      if (!onSaveTaskAsTemplate) return
      if (!sourceTask) {
        setCreateError('请选择作为模板来源的任务。')
        return
      }
      const name = templateName.trim()
      if (!name) {
        setCreateError('请输入模板名称。')
        return
      }
      setSaving(true)
      setCreateError('')
      try {
        const result = await onSaveTaskAsTemplate(sourceTask, {
          name,
          category: templateCategory,
          desc: templateDesc,
          tags: parseTemplateTags(templateTags),
        })
        pendingSelectRef.current = result.id
        setCreateOpen(false)
        setPage(1)
        setQuery('')
        setActiveTab('all')
        setIndustryFilter('all')
        const created = result.templates?.find(item => item.id === result.id)
        if (created) {
          if (templateCatalog.some(item => item.id === created.id)) pendingSelectRef.current = ''
          openTemplateDetail(created, pendingSelectRef.current === result.id)
        }
      } catch (error) {
        setCreateError((error as Error).message || '创建模板失败，请重试。')
      } finally {
        setSaving(false)
      }
      return
    }
    if (!onSaveCustomTemplate) return
    const name = templateName.trim()
    if (!name) {
      setCreateError('请输入模板名称。')
      return
    }
    setSaving(true)
    setCreateError('')
    try {
      const result = await onSaveCustomTemplate(buildCustomTemplateInput())
      pendingSelectRef.current = result.id
      setCreateOpen(false)
      setPage(1)
      setQuery('')
      setActiveTab('all')
      setIndustryFilter('all')
      const created = result.templates?.find(item => item.id === result.id)
      if (created) {
        if (templateCatalog.some(item => item.id === created.id)) pendingSelectRef.current = ''
        openTemplateDetail(created, pendingSelectRef.current === result.id)
      }
    } catch (error) {
      setCreateError((error as Error).message || '创建模板失败，请重试。')
    } finally {
      setSaving(false)
    }
  }

  const cards = useMemo(() => {
    if (selectedTemplate) return null
    return filteredTemplates.slice(start, start + PAGE_SIZE).map(item => (
      <TemplateCard key={item.id} item={item} openTemplateDetail={openTemplateDetail} toggleFavorite={toggleFavorite} />
    ))
  }, [selectedTemplate, filteredTemplates, start, openTemplateDetail, toggleFavorite])

  const listView = !selectedTemplate && (
    <div className="fw2-tplc-home">
      <div className="fw2-tplc-hero">
        <div className="fw2-tplc-hero-copy">
          <h2 className="fw2-tplc-title">采集模板</h2>
          <p className="fw2-tplc-sub">探索现成的采集方案，快速创建采集任务。</p>
        </div>
        <div className="fw2-tplc-hero-actions">
          {onSaveTaskAsTemplate || onSaveCustomTemplate ? (
            <button type="button" className="fw2-tplc-new-btn" onClick={openCreateModal}>
              <Plus size={21} strokeWidth={2} aria-hidden="true" />
              新建模板
            </button>
          ) : null}
        </div>
      </div>

      <div className="fw2-tplc-tabs" role="tablist" aria-label="模板分类">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'all'}
          className={`fw2-tplc-tab${activeTab === 'all' ? ' is-active' : ''}`}
          onClick={() => { setPage(1); setActiveTab('all') }}
        >
          <span className="fw2-tplc-tab-label">全部模板</span>
          <span className="fw2-tplc-tab-count">{formatCount(templateCatalog.length)}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'favorites'}
          className={`fw2-tplc-tab${activeTab === 'favorites' ? ' is-active' : ''}`}
          onClick={() => { setPage(1); setActiveTab('favorites') }}
        >
          <Star size={22} strokeWidth={1.7} aria-hidden="true" />
          <span className="fw2-tplc-tab-label">我的收藏</span>
          {favoriteCount > 0 && <span className="fw2-tplc-tab-count">{formatCount(favoriteCount)}</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'mine'}
          className={`fw2-tplc-tab${activeTab === 'mine' ? ' is-active' : ''}`}
          onClick={() => { setPage(1); setActiveTab('mine') }}
        >
          <Folder size={22} strokeWidth={1.7} aria-hidden="true" />
          <span className="fw2-tplc-tab-label">我的模板</span>
          {mineCount > 0 && <span className="fw2-tplc-tab-count">{formatCount(mineCount)}</span>}
        </button>
      </div>

      <div className="fw2-tplc-toolbar">
        <div className="fw2-tplc-search">
          <Search size={22} strokeWidth={1.8} aria-hidden="true" />
          <input
            ref={searchInputRef}
            aria-label="搜索模板"
            type="search"
            value={query}
            placeholder="搜索站点、模板名称或采集字段"
            onChange={event => { setPage(1); setQuery(event.target.value) }}
          />
          {query ? (
            <button
              type="button"
              className="fw2-tplc-search-clear"
              aria-label="清空搜索"
              title="清空搜索"
              onClick={() => { setPage(1); setQuery('') }}
            >
              <X size={16} strokeWidth={1.9} aria-hidden="true" />
            </button>
          ) : (
            <span className="fw2-tplc-search-key" aria-hidden="true">/</span>
          )}
        </div>

        <div className="fw2-tplc-filter-wrap is-industry">
          <select
            aria-label="更多模板分类"
            className="fw2-tplc-select"
            value={industryFilter}
            onChange={event => { setPage(1); setIndustryFilter(event.target.value as 'all' | TemplateCategory) }}
          >
            <option value="all">全部行业</option>
            {INDUSTRY_FILTERS.map(item => (
              <option key={item} value={item}>{item}</option>
            ))}
          </select>
          <ChevronDown size={20} strokeWidth={2} aria-hidden="true" />
        </div>

        <div className="fw2-tplc-filter-wrap is-method" role="group" aria-label="筛选条件">
          <select
            aria-label="采集方式"
            className="fw2-tplc-select"
            value={engineFilter}
            onChange={event => { setPage(1); setEngineFilter(event.target.value as EngineFilter) }}
          >
            {ENGINE_FILTERS.map(option => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
          <ChevronDown size={20} strokeWidth={2} aria-hidden="true" />
        </div>

        <div className="fw2-tplc-filter-wrap is-sort">
          <select
            aria-label="排序方式"
            className="fw2-tplc-select fw2-tplc-sort"
            value={sortMode}
            onChange={event => { setPage(1); setSortMode(event.target.value as SortMode) }}
          >
            <option value="comprehensive">综合排序</option>
            <option value="uses">最多使用</option>
            <option value="updated">最新更新</option>
          </select>
          <ChevronDown size={20} strokeWidth={2} aria-hidden="true" />
        </div>
      </div>

      {filteredTemplates.length === 0 ? (
        <div className="fw2-tplc-empty">
          <Search size={24} strokeWidth={1.4} aria-hidden="true" />
          <p>没有找到匹配的采集模板</p>
          <span>试试更换关键词、切换分类，或清空筛选条件。</span>
          <button type="button" className="fw2-tplc-empty-btn" onClick={clearFilters}>清空筛选</button>
        </div>
      ) : (
        <>
          {pageCount > 1 && (
            <nav className="fw2-tplc-pager" aria-label="模板分页">
              <span aria-live="polite">共 {filteredTemplates.length} 个模板</span>
              <Button disabled={currentPage === 1} onClick={() => changePage(currentPage - 1)}>上一页</Button>
              <TemplatePageSelect page={currentPage} count={pageCount} onChange={changePage} />
              <Button disabled={currentPage === pageCount} onClick={() => changePage(currentPage + 1)}>下一页</Button>
            </nav>
          )}
          <div className="fw2-tplc-grid" aria-label="采集模板列表">
            {cards}
          </div>
        </>
      )}
    </div>
  )

  const detailView = selectedTemplate ? (
    <div className="fw2-tplc-detail" aria-label="模板详情">
      <div className="fw2-tplc-detail-top">
        <button type="button" className="fw2-tplc-back" onClick={closeTemplateDetail}>
          <ArrowLeft size={15} strokeWidth={1.8} aria-hidden="true" />
          返回模板列表
        </button>
        <div className="fw2-tplc-detail-top-actions">
          <button
            type="button"
            className={`fw2-tplc-fav-btn${selectedTemplate.favorite ? ' is-active' : ''}`}
            aria-label={`收藏 ${selectedTemplate.name}`}
            aria-pressed={selectedTemplate.favorite}
            onClick={() => void toggleFavorite(selectedTemplate.id)}
          >
            <Star
              size={14}
              strokeWidth={1.8}
              fill={selectedTemplate.favorite ? 'currentColor' : 'none'}
              aria-hidden="true"
            />
            {selectedTemplate.favorite ? '已收藏' : '收藏'}
          </button>
        </div>
      </div>

      <section className="fw2-tplc-detail-hero">
        <div className="fw2-tplc-detail-head">
          <TemplateLogo item={selectedTemplate} large />
          <div className="fw2-tplc-detail-title">
            <h2>{selectedTemplate.name}</h2>
            <div className="fw2-tplc-badges">
              <span className="fw2-tplc-cat-pill">{selectedTemplate.category}</span>
              <span className="fw2-tplc-local-pill">
                <Monitor size={11} strokeWidth={1.7} aria-hidden="true" />
                本地采集
              </span>
              <span className="fw2-tplc-engine-pill">{ENGINE_LABEL[selectedTemplate.engineHint]}</span>
            </div>
            <p className="fw2-tplc-detail-desc">{selectedTemplate.desc}</p>
          </div>
        </div>
        <div className="fw2-tplc-detail-meta-grid">
          <div>
            <span>版本限制</span>
            <strong>本地运行，不限采集次数</strong>
          </div>
          <div>
            <span>采集方式</span>
            <strong>{selectedTemplate.engineHint === 'playwright' ? '浏览器动态渲染' : selectedTemplate.engineHint === 'scrapy' ? 'HTTP 静态/接口请求' : '自动选择引擎'}</strong>
          </div>
          <div>
            <span>费用</span>
            <strong>全部用户免费</strong>
          </div>
          <div>
            <span>更新时间</span>
            <strong>{selectedTemplate.updatedAt || '—'}</strong>
          </div>
          <div>
            <span>使用热度</span>
            <strong>{formatCount(selectedTemplate.likes)} 人点赞 · {selectedTemplate.uses} 次使用</strong>
          </div>
          <div>
            <span>字段数量</span>
            <strong>{selectedTemplate.previewColumns.length ? `${selectedTemplate.previewColumns.length} 个字段` : '按模板工作流输出'}</strong>
          </div>
        </div>
      </section>

      <div className="fw2-tplc-detail-tabs" role="tablist" aria-label="模板详情标签">
        {DETAIL_TABS.map(tab => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={detailTab === tab.id}
            className={`fw2-tplc-detail-tab${detailTab === tab.id ? ' is-active' : ''}`}
            onClick={() => {
              setDetailTab(tab.id)
              if (tab.id === 'detail') setDetailSubTab('intro')
            }}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {detailTab === 'params' && (
        <section className="fw2-tplc-panel" aria-label="模板参数输入">
          <div className="fw2-tplc-panel-head">
            <h3>采集参数</h3>
            <span>填写参数后点击「立即使用」，模板会生成一个可编辑的采集任务。</span>
          </div>
          {selectedTemplate.paramHints.length === 0 ? (
            <p className="fw2-tplc-no-params">该模板使用固定入口和固定字段，无需填写参数，可直接点击下方「立即使用」。</p>
          ) : (
            <div className="fw2-tplc-param-grid">
              {selectedTemplate.paramHints.map(param => (
                <label key={param.key} className="fw2-tplc-param">
                  <span className="fw2-tplc-param-label">
                    {param.label}
                    {param.hint && <small>{param.hint}</small>}
                  </span>
                  <input
                    aria-label={param.label}
                    value={values[param.key] ?? ''}
                    placeholder={param.placeholder}
                    onChange={event => {
                      const value = event.target.value
                      setValues(prev => ({ ...prev, [param.key]: value }))
                      setDetailError('')
                    }}
                  />
                </label>
              ))}
            </div>
          )}
          {selectedTemplate.previewColumns.length > 0 && (
            <div className="fw2-tplc-field-chips">
              <span className="fw2-tplc-field-chips-label">采集字段</span>
              {selectedTemplate.previewColumns.map(column => (
                <span key={column} className="fw2-tplc-field-chip">{column}</span>
              ))}
            </div>
          )}
          {detailError && <p className="fw2-tplc-error" role="alert">{detailError}</p>}
        </section>
      )}

      {detailTab === 'detail' && (
        <section className="fw2-tplc-panel" aria-label="模板说明">
          <div className="fw2-tplc-subtabs" role="tablist" aria-label="模板详情子标签">
            <button
              type="button"
              role="tab"
              aria-selected={detailSubTab === 'intro'}
              className={`fw2-tplc-subtab${detailSubTab === 'intro' ? ' is-active' : ''}`}
              onClick={() => setDetailSubTab('intro')}
            >
              模板介绍
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={detailSubTab === 'preview'}
              className={`fw2-tplc-subtab${detailSubTab === 'preview' ? ' is-active' : ''}`}
              onClick={() => setDetailSubTab('preview')}
            >
              采集数据预览
            </button>
          </div>
          {detailSubTab === 'intro' ? (
            <div className="fw2-tplc-about">
              <div className="fw2-tplc-about-block">
                <h4>模板介绍</h4>
                <p>{selectedTemplate.desc}</p>
              </div>
              <div className="fw2-tplc-about-block">
                <h4>使用方法</h4>
                <ol className="fw2-tplc-steps">
                  {(selectedTemplate.usageSteps.length ? selectedTemplate.usageSteps : ['填写参数后点击立即使用。']).map(step => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
              </div>
              <div className="fw2-tplc-about-block">
                <h4>注意事项</h4>
                <ul className="fw2-tplc-notes">
                  {(selectedTemplate.cautionNotes.length ? selectedTemplate.cautionNotes : ['仅用于公开、已授权的页面采集，遵守目标站点条款。']).map(note => (
                    <li key={note}>{note}</li>
                  ))}
                </ul>
              </div>
            </div>
          ) : (
            <div className="fw2-tplc-preview">
              <div className="fw2-tplc-preview-head">
                <strong>数据预览</strong>
                <span>以下为字段结构示例，实际采集结果以任务运行输出为准。</span>
              </div>
              {selectedTemplate.previewColumns.length > 0 && selectedTemplate.previewRows.length > 0 ? (
                <div className="fw2-tplc-table-wrap">
                  <table>
                    <thead>
                      <tr>
                        {selectedTemplate.previewColumns.map(column => (
                          <th key={column} scope="col">{column}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {selectedTemplate.previewRows.slice(0, 5).map((row, rowIndex) => (
                        <tr key={rowIndex}>
                          {selectedTemplate.previewColumns.map(column => (
                            <td key={column}>{row[column] || '—'}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="fw2-tplc-preview-empty">该模板由已有任务保存生成，暂无固定字段示例；运行任务后可在数据预览中查看结果。</p>
              )}
            </div>
          )}
        </section>
      )}

      {detailTab === 'related' && (
        <section className="fw2-tplc-panel" aria-label="相关推荐">
          <div className="fw2-tplc-panel-head">
            <h3>相关推荐</h3>
            <span>同分类或热门采集模板，点击可切换到模板详情。</span>
          </div>
          {relatedTemplates.length === 0 ? (
            <p className="fw2-tplc-preview-empty">暂时没有其他可推荐的模板。</p>
          ) : (
            <div className="fw2-tplc-related-grid">
              {relatedTemplates.map(item => (
                <button
                  key={item.id}
                  type="button"
                  className="fw2-tplc-related-card"
                  aria-label={`查看相关模板 ${item.name}`}
                  onClick={() => openTemplateDetail(item)}
                >
                  <TemplateLogo item={item} />
                  <span className="fw2-tplc-related-text">
                    <strong>{item.name}</strong>
                    <span>{item.desc}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </section>
      )}

      <div className="fw2-tplc-use-bar">
        <div className="fw2-tplc-use-bar-left">
          <label className="fw2-tplc-group-field">
            <span>任务组</span>
            <select
              aria-label="选择任务组"
              value={groupName}
              onChange={event => setGroupName(event.target.value)}
            >
              {groups.map(group => (
                <option key={group} value={group}>{group}</option>
              ))}
            </select>
          </label>
          <span className="fw2-tplc-use-hint">创建后可在任务编辑器继续调整字段和翻页规则</span>
        </div>
        <button
          type="button"
          className="fw2-tplc-use-btn"
          disabled={busy}
          onClick={() => void useTemplate()}
        >
          {busy ? '创建中…' : '立即使用'}
        </button>
      </div>
    </div>
  ) : null

  const modal = createOpen && (onSaveTaskAsTemplate || onSaveCustomTemplate) ? (
    <div
      className="fw2-modal-backdrop"
      role="presentation"
      onClick={event => {
        if (event.target === event.currentTarget && !saving) closeCreateModal()
      }}
    >
      <TemplateCreateDialogCard
        className={`fw2-modal-card tc-template-modal${createMode === 'custom' ? ' is-custom' : ''}`}
        initialFocusRef={createCloseRef}
      >
        <form onSubmit={event => { event.preventDefault(); void submitCreateTemplate() }}>
          <div className="tc-template-modal-head">
            <div>
              <strong>新建模板</strong>
              <p>
                {createMode === 'custom'
                  ? '自定义采集方式、字段、翻页与高级参数，不强制绑定 Playwright 或 Scrapy。'
                  : '选择一个已有任务作为模板来源，保存后可在模板中心与新建任务中复用。'}
              </p>
            </div>
            <button
              ref={createCloseRef}
              type="button"
              className="tc-icon-btn"
              title="关闭"
              aria-label="关闭新建模板对话框"
              disabled={saving}
              onClick={closeCreateModal}
            >
              <X size={14} strokeWidth={1.6} aria-hidden="true" />
            </button>
          </div>
          <div className="tc-template-mode-tabs" role="tablist" aria-label="模板创建方式">
            <button
              type="button"
              role="tab"
              aria-selected={createMode === 'task'}
              className={`tc-template-mode-tab${createMode === 'task' ? ' is-active' : ''}`}
              disabled={!onSaveTaskAsTemplate}
              onClick={() => {
                setCreateMode('task')
                setCreateError('')
              }}
            >
              从已有任务创建
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={createMode === 'custom'}
              className={`tc-template-mode-tab${createMode === 'custom' ? ' is-active' : ''}`}
              disabled={!onSaveCustomTemplate}
              onClick={() => {
                setCreateMode('custom')
                setCreateError('')
              }}
            >
              自定义采集方案
            </button>
          </div>

          {createMode === 'custom' ? (
            <>
              <div className="tc-custom-scroll">
                <div className="tc-template-form">
                  <label>
                    <span>模板名称</span>
                    <input
                      aria-label="模板名称"
                      value={templateName}
                      maxLength={80}
                      placeholder="如：商品列表自定义采集"
                      onChange={event => {
                        setTemplateName(event.target.value)
                        setCreateError('')
                      }}
                    />
                  </label>
                  <label>
                    <span>模板分类</span>
                    <select
                      aria-label="模板分类"
                      value={templateCategory}
                      onChange={event => setTemplateCategory(event.target.value)}
                    >
                      {TEMPLATE_CATEGORY_OPTIONS.map(item => (
                        <option key={item} value={item}>{item}</option>
                      ))}
                    </select>
                  </label>
                  <label className="is-wide">
                    <span>标签（逗号分隔）</span>
                    <input
                      aria-label="模板标签"
                      placeholder="如：商品, 分页, 自定义"
                      value={templateTags}
                      onChange={event => {
                        setTemplateTags(event.target.value)
                        setCreateError('')
                      }}
                    />
                  </label>
                  <label className="is-wide">
                    <span>模板说明</span>
                    <textarea
                      aria-label="模板说明"
                      rows={2}
                      maxLength={2000}
                      placeholder="说明适用场景、采集内容和已知限制"
                      value={templateDesc}
                      onChange={event => {
                        setTemplateDesc(event.target.value)
                        setCreateError('')
                      }}
                    />
                  </label>
                </div>

                <section className="tc-custom-section" aria-label="采集方式">
                  <div className="tc-custom-section-head">
                    <div>
                      <strong>采集方式</strong>
                      <span>可选 HTML 页面或 JSON 接口；引擎策略默认自动路由，不强制绑定单一引擎。</span>
                    </div>
                  </div>
                  <div className="tc-custom-grid is-three">
                    <label>
                      <span>采集模式</span>
                      <select
                        aria-label="采集模式"
                        value={customMode}
                        onChange={event => changeCustomMode(event.target.value as 'html' | 'json')}
                      >
                        <option value="html">HTML 页面</option>
                        <option value="json">JSON 接口</option>
                      </select>
                    </label>
                    <label>
                      <span>默认引擎策略</span>
                      <select
                        aria-label="默认引擎策略"
                        value={customEngine}
                        onChange={event => {
                          setCustomEngine(event.target.value as CustomEngine)
                          setCreateError('')
                        }}
                      >
                        <option value="auto">自动路由（推荐）</option>
                        <option value="scrapy">Scrapy 静态/HTTP</option>
                        <option value="playwright">Playwright 动态渲染</option>
                      </select>
                    </label>
                    {customMode === 'html' && (
                      <label>
                        <span>选择器语法</span>
                        <select
                          aria-label="选择器语法"
                          value={customSelectorKind}
                          onChange={event => {
                            setCustomSelectorKind(event.target.value as SelectorKind)
                            setCreateError('')
                          }}
                        >
                          <option value="xpath">XPath</option>
                          <option value="css">CSS</option>
                        </select>
                      </label>
                    )}
                  </div>
                  <label className="tc-custom-field">
                    <span>起始 URL 模板</span>
                    <input
                      aria-label="起始 URL 模板"
                      value={customUrlTemplate}
                      placeholder="{{url}} 或 https://site.com/list?page={{page}}"
                      onChange={event => {
                        setCustomUrlTemplate(event.target.value)
                        setCreateError('')
                      }}
                    />
                  </label>
                  <p className="tc-template-hint">
                    支持 {'{{url}}'}、{'{{keyword}}'} 等模板参数占位符；翻页可用 {'{{page}}'}、{'{{pageIndex}}'}、{'{{offset}}'}。
                  </p>
                  {customMode === 'html' ? (
                    <label className="tc-custom-field">
                      <span>列表项选择器</span>
                      <input
                        aria-label="列表项选择器"
                        value={customItemSelector}
                        placeholder={customSelectorKind === 'css' ? 'div.product-item' : "//div[contains(@class,'item')]"}
                        onChange={event => {
                          setCustomItemSelector(event.target.value)
                          setCreateError('')
                        }}
                      />
                    </label>
                  ) : (
                    <div className="tc-custom-grid">
                      <label>
                        <span>JSON 数据路径</span>
                        <input
                          aria-label="JSON 数据路径"
                          value={customJsonItemsPath}
                          placeholder="如 data.list 或 $"
                          onChange={event => {
                            setCustomJsonItemsPath(event.target.value)
                            setCreateError('')
                          }}
                        />
                      </label>
                      <label>
                        <span>JSON 翻页参数名</span>
                        <input
                          aria-label="JSON 翻页参数名"
                          value={customJsonPageParam}
                          placeholder="如 page，留空表示单页"
                          onChange={event => {
                            setCustomJsonPageParam(event.target.value)
                            setCreateError('')
                          }}
                        />
                      </label>
                      <label>
                        <span>JSON 起始页</span>
                        <input
                          aria-label="JSON 起始页"
                          value={customJsonStartPage}
                          inputMode="numeric"
                          onChange={event => {
                            setCustomJsonStartPage(event.target.value)
                            setCreateError('')
                          }}
                        />
                      </label>
                      <label>
                        <span>JSON 最大页数上限</span>
                        <input
                          aria-label="JSON 最大页数上限"
                          value={customJsonMaxPagesCap}
                          inputMode="numeric"
                          onChange={event => {
                            setCustomJsonMaxPagesCap(event.target.value)
                            setCreateError('')
                          }}
                        />
                      </label>
                    </div>
                  )}
                </section>

                <section className="tc-custom-section" aria-label="采集字段">
                  <div className="tc-custom-section-head">
                    <div>
                      <strong>采集字段</strong>
                      <span>
                        {customMode === 'json'
                          ? '字段选择器填写 JSON 相对路径（如 title、owner.name）；支持文本、属性、链接等提取方式。'
                          : '字段选择器相对列表项匹配；展开高级设置可配置多值、默认值、备用选择器与清洗规则。'}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="tc-custom-add-btn"
                      disabled={customFields.length >= 40}
                      onClick={addCustomField}
                    >
                      <Plus size={12} strokeWidth={1.8} aria-hidden="true" />
                      添加字段
                    </button>
                  </div>
                  <div className="tc-custom-fields">
                    {customFields.map((field, index) => (
                      <div key={field.id} className="tc-custom-field-card">
                        <div className="tc-custom-field-row">
                          <input
                            aria-label={`字段名称 ${index + 1}`}
                            placeholder="字段名称"
                            value={field.name}
                            onChange={event => updateCustomField(field.id, { name: event.target.value })}
                          />
                          <select
                            aria-label={`字段提取类型 ${index + 1}`}
                            value={field.extractType}
                            onChange={event =>
                              updateCustomField(field.id, { extractType: event.target.value as ExtractType })
                            }
                          >
                            {EXTRACT_TYPE_OPTIONS.map(option => (
                              <option key={option.value} value={option.value}>{option.label}</option>
                            ))}
                          </select>
                          <input
                            aria-label={`字段选择器 ${index + 1}`}
                            placeholder={
                              customMode === 'json'
                                ? '如 title、owner.name'
                                : customSelectorKind === 'css'
                                  ? '如 a.title'
                                  : '如 .//a[@class="title"]'
                            }
                            value={field.selector}
                            disabled={GENERATED_EXTRACT_TYPES.has(field.extractType)}
                            onChange={event => updateCustomField(field.id, { selector: event.target.value })}
                          />
                          {field.extractType === 'ExtractCustomizeField' && (
                            <input
                              aria-label={`字段属性名 ${index + 1}`}
                              placeholder="属性名，如 data-id"
                              value={field.attributeName}
                              onChange={event =>
                                updateCustomField(field.id, { attributeName: event.target.value })
                              }
                            />
                          )}
                          {field.extractType === 'GenerateFixedValue' && (
                            <input
                              aria-label={`字段固定值 ${index + 1}`}
                              placeholder="固定值"
                              value={field.fixedValue}
                              onChange={event => updateCustomField(field.id, { fixedValue: event.target.value })}
                            />
                          )}
                          <button
                            type="button"
                            className="tc-custom-remove-btn"
                            aria-label={`删除字段 ${index + 1}`}
                            title="删除字段"
                            disabled={customFields.length <= 1}
                            onClick={() => removeCustomField(field.id)}
                          >
                            <X size={13} strokeWidth={1.8} aria-hidden="true" />
                          </button>
                        </div>
                        <details className="tc-custom-field-adv">
                          <summary>高级字段设置（多值 / 缺失默认值 / 备用选择器 / 清洗规则）</summary>
                          <div className="tc-custom-adv-grid">
                            <label className="tc-custom-check">
                              <input
                                type="checkbox"
                                aria-label={`多值合并 ${index + 1}`}
                                checked={field.multiple}
                                onChange={event => updateCustomField(field.id, { multiple: event.target.checked })}
                              />
                              <span>多值合并</span>
                            </label>
                            <label className="tc-custom-inline">
                              <span>合并分隔符</span>
                              <input
                                aria-label={`合并分隔符 ${index + 1}`}
                                value={field.joinWith}
                                disabled={!field.multiple}
                                onChange={event => updateCustomField(field.id, { joinWith: event.target.value })}
                              />
                            </label>
                            <label className="tc-custom-check">
                              <input
                                type="checkbox"
                                aria-label={`允许为空默认值 ${index + 1}`}
                                checked={field.allowDefault}
                                onChange={event =>
                                  updateCustomField(field.id, { allowDefault: event.target.checked })
                                }
                              />
                              <span>允许为空并用默认值</span>
                            </label>
                            <label className="tc-custom-inline">
                              <span>默认值</span>
                              <input
                                aria-label={`字段默认值 ${index + 1}`}
                                value={field.defaultValue}
                                disabled={!field.allowDefault}
                                onChange={event => updateCustomField(field.id, { defaultValue: event.target.value })}
                              />
                            </label>
                            <label className="tc-custom-check">
                              <input
                                type="checkbox"
                                aria-label={`启用备用选择器 ${index + 1}`}
                                checked={field.useBackup}
                                onChange={event => updateCustomField(field.id, { useBackup: event.target.checked })}
                              />
                              <span>备用选择器</span>
                            </label>
                            <label className="tc-custom-inline">
                              <span>备用选择器</span>
                              <input
                                aria-label={`备用选择器 ${index + 1}`}
                                placeholder="主选择器失效时回退"
                                value={field.backupRelativeSelector}
                                disabled={!field.useBackup}
                                onChange={event =>
                                  updateCustomField(field.id, { backupRelativeSelector: event.target.value })
                                }
                              />
                            </label>
                          </div>
                          <div className="tc-custom-cleaners">
                            <div className="tc-custom-cleaners-head">
                              <span>清洗规则</span>
                              <button
                                type="button"
                                className="tc-custom-mini-btn"
                                disabled={field.cleaners.length >= 12}
                                onClick={() => addCustomCleaner(field.id)}
                              >
                                <Plus size={11} strokeWidth={1.8} aria-hidden="true" />
                                添加清洗
                              </button>
                            </div>
                            {field.cleaners.length === 0 && (
                              <span className="tc-custom-subhint">未配置清洗规则，将保留原始提取结果。</span>
                            )}
                            {field.cleaners.map((cleaner, cleanerIndex) => (
                              <div className="tc-custom-cleaner-row" key={cleaner.id}>
                                <select
                                  aria-label={`清洗规则 ${index + 1}-${cleanerIndex + 1}`}
                                  value={cleaner.type}
                                  onChange={event =>
                                    updateCustomCleaner(field.id, cleaner.id, {
                                      type: event.target.value as CleanerType,
                                    })
                                  }
                                >
                                  {CLEANER_OPTIONS.map(option => (
                                    <option key={option.value} value={option.value}>{option.label}</option>
                                  ))}
                                </select>
                                {cleaner.type === 'Replace' && (
                                  <>
                                    <input
                                      aria-label={`替换查找 ${index + 1}-${cleanerIndex + 1}`}
                                      placeholder="要替换的文本"
                                      value={cleaner.find}
                                      onChange={event =>
                                        updateCustomCleaner(field.id, cleaner.id, { find: event.target.value })
                                      }
                                    />
                                    <input
                                      aria-label={`替换结果 ${index + 1}-${cleanerIndex + 1}`}
                                      placeholder="替换为"
                                      value={cleaner.replace}
                                      onChange={event =>
                                        updateCustomCleaner(field.id, cleaner.id, { replace: event.target.value })
                                      }
                                    />
                                  </>
                                )}
                                {cleaner.type === 'RegReplace' && (
                                  <>
                                    <input
                                      aria-label={`正则替换表达式 ${index + 1}-${cleanerIndex + 1}`}
                                      placeholder="正则表达式"
                                      value={cleaner.pattern}
                                      onChange={event =>
                                        updateCustomCleaner(field.id, cleaner.id, { pattern: event.target.value })
                                      }
                                    />
                                    <input
                                      aria-label={`正则替换结果 ${index + 1}-${cleanerIndex + 1}`}
                                      placeholder="替换为"
                                      value={cleaner.replace}
                                      onChange={event =>
                                        updateCustomCleaner(field.id, cleaner.id, { replace: event.target.value })
                                      }
                                    />
                                  </>
                                )}
                                {cleaner.type === 'RegMatch' && (
                                  <>
                                    <input
                                      aria-label={`正则提取表达式 ${index + 1}-${cleanerIndex + 1}`}
                                      placeholder="正则表达式"
                                      value={cleaner.pattern}
                                      onChange={event =>
                                        updateCustomCleaner(field.id, cleaner.id, { pattern: event.target.value })
                                      }
                                    />
                                    <input
                                      aria-label={`正则提取连接符 ${index + 1}-${cleanerIndex + 1}`}
                                      placeholder="多匹配连接符（可选）"
                                      value={cleaner.joinWith}
                                      onChange={event =>
                                        updateCustomCleaner(field.id, cleaner.id, { joinWith: event.target.value })
                                      }
                                    />
                                  </>
                                )}
                                {cleaner.type === 'AddPrefix' && (
                                  <input
                                    aria-label={`清洗前缀 ${index + 1}-${cleanerIndex + 1}`}
                                    placeholder="前缀"
                                    value={cleaner.prefix}
                                    onChange={event =>
                                      updateCustomCleaner(field.id, cleaner.id, { prefix: event.target.value })
                                    }
                                  />
                                )}
                                {cleaner.type === 'AddSuffix' && (
                                  <input
                                    aria-label={`清洗后缀 ${index + 1}-${cleanerIndex + 1}`}
                                    placeholder="后缀"
                                    value={cleaner.suffix}
                                    onChange={event =>
                                      updateCustomCleaner(field.id, cleaner.id, { suffix: event.target.value })
                                    }
                                  />
                                )}
                                <button
                                  type="button"
                                  className="tc-custom-remove-btn"
                                  aria-label={`删除清洗规则 ${index + 1}-${cleanerIndex + 1}`}
                                  title="删除清洗规则"
                                  onClick={() => removeCustomCleaner(field.id, cleaner.id)}
                                >
                                  <X size={12} strokeWidth={1.8} aria-hidden="true" />
                                </button>
                              </div>
                            ))}
                          </div>
                        </details>
                      </div>
                    ))}
                  </div>
                </section>

                <section className="tc-custom-section" aria-label="翻页设置">
                  <div className="tc-custom-section-head">
                    <div>
                      <strong>翻页设置</strong>
                      <span>
                        {customMode === 'html'
                          ? '支持 URL 模板、智能点击与滚动加载；下一页 XPath 会变化时使用智能点击自动识别。'
                          : 'JSON 接口按翻页参数递增请求；单页接口把「JSON 翻页参数名」留空即可。'}
                      </span>
                    </div>
                  </div>
                  {customMode === 'html' ? (
                    <>
                      <div className="tc-custom-seg" role="tablist" aria-label="网页翻页方式">
                        {(
                          [
                            ['none', '无翻页'],
                            ['url', 'URL 模板翻页'],
                            ['smart', '智能点击翻页'],
                            ['scroll', '滚动加载'],
                          ] as Array<[CustomPageMode, string]>
                        ).map(([value, label]) => (
                          <button
                            key={value}
                            type="button"
                            role="tab"
                            aria-selected={customPagination === value}
                            className={`tc-custom-seg-btn${customPagination === value ? ' is-active' : ''}`}
                            onClick={() => {
                              setCustomPagination(value)
                              setCreateError('')
                            }}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                      {customPagination === 'url' && (
                        <>
                          <div className="tc-custom-grid">
                            <label>
                              <span>第一页 URL 模板（可选）</span>
                              <input
                                aria-label="第一页 URL 模板"
                                placeholder="留空则使用起始 URL 模板"
                                value={customFirstPageUrlTemplate}
                                onChange={event => {
                                  setCustomFirstPageUrlTemplate(event.target.value)
                                  setCreateError('')
                                }}
                              />
                            </label>
                            <label>
                              <span>翻页 URL 模板</span>
                              <input
                                aria-label="翻页 URL 模板"
                                placeholder="{{url}}?page={{page}}"
                                value={customPageUrlTemplate}
                                onChange={event => {
                                  setCustomPageUrlTemplate(event.target.value)
                                  setCreateError('')
                                }}
                              />
                            </label>
                            <label>
                              <span>页码步长</span>
                              <input
                                aria-label="页码步长"
                                value={customPageStep}
                                inputMode="numeric"
                                onChange={event => {
                                  setCustomPageStep(event.target.value)
                                  setCreateError('')
                                }}
                              />
                            </label>
                          </div>
                          <p className="tc-template-hint">
                            模板参数中需保留 maxPages（1–10000）。URL 模板支持 {'{{page}}'}、{'{{pageIndex}}'}、{'{{offset}}'}。
                          </p>
                        </>
                      )}
                      {customPagination === 'smart' && (
                        <>
                          <div className="tc-custom-grid">
                            <label>
                              <span>下一页选择器（可选）</span>
                              <input
                                aria-label="下一页选择器"
                                placeholder="留空自动识别“下一页 / Next / rel=next”，也可填写初始按钮选择器"
                                value={customNextSelector}
                                onChange={event => {
                                  setCustomNextSelector(event.target.value)
                                  setCreateError('')
                                }}
                              />
                            </label>
                            <label>
                              <span>下一页选择器语法</span>
                              <select
                                aria-label="下一页选择器语法"
                                value={customNextSelectorKind}
                                onChange={event => {
                                  setCustomNextSelectorKind(event.target.value as SelectorKind)
                                  setCreateError('')
                                }}
                              >
                                <option value="css">CSS</option>
                                <option value="xpath">XPath</option>
                              </select>
                            </label>
                          </div>
                          <p className="tc-template-hint">
                            智能翻页会在每一页重新识别可用的下一页按钮（处理 XPath 变化），直到按钮消失、地址重复或达到 maxPages。
                          </p>
                        </>
                      )}
                      {customPagination === 'scroll' && (
                        <div className="tc-custom-grid is-three">
                          <label>
                            <span>滚动模式</span>
                            <select
                              aria-label="滚动模式"
                              value={customScrollMode}
                              onChange={event => {
                                setCustomScrollMode(event.target.value as 'bottom' | 'screen')
                                setCreateError('')
                              }}
                            >
                              <option value="bottom">滚动到底部</option>
                              <option value="screen">按屏滚动</option>
                            </select>
                          </label>
                          <label>
                            <span>滚动次数</span>
                            <input
                              aria-label="滚动次数"
                              value={customScrollCount}
                              inputMode="numeric"
                              onChange={event => {
                                setCustomScrollCount(event.target.value)
                                setCreateError('')
                              }}
                            />
                          </label>
                          <label>
                            <span>滚动间隔（毫秒）</span>
                            <input
                              aria-label="滚动间隔"
                              value={customScrollIntervalMs}
                              inputMode="numeric"
                              onChange={event => {
                                setCustomScrollIntervalMs(event.target.value)
                                setCreateError('')
                              }}
                            />
                          </label>
                          <label className="tc-custom-check tc-custom-check-wide">
                            <input
                              type="checkbox"
                              aria-label="无新增内容时停止滚动"
                              checked={customScrollStop}
                              onChange={event => setCustomScrollStop(event.target.checked)}
                            />
                            <span>内容无新增时自动停止滚动</span>
                          </label>
                        </div>
                      )}
                    </>
                  ) : (
                    <p className="tc-template-hint">
                      当前为 JSON 接口模式：翻页参数在「采集方式」中设置；启用翻页时模板参数中需保留 maxPages（1–10000）。
                    </p>
                  )}
                </section>

                <section className="tc-custom-section" aria-label="模板参数">
                  <div className="tc-custom-section-head">
                    <div>
                      <strong>模板参数</strong>
                      <span>
                        参数会显示在模板详情“参数输入”中；可在 URL、字段默认值、备用选择器与清洗规则中用 {'{{参数键}}'} 引用。
                      </span>
                    </div>
                    <button
                      type="button"
                      className="tc-custom-add-btn"
                      disabled={customParams.length >= 12}
                      onClick={addCustomParam}
                    >
                      <Plus size={12} strokeWidth={1.8} aria-hidden="true" />
                      添加参数
                    </button>
                  </div>
                  <div className="tc-custom-params">
                    {customParams.map((param, index) => (
                      <div className="tc-custom-param-row" key={param.id}>
                        <input
                          aria-label={`参数键 ${index + 1}`}
                          placeholder="参数键，如 keyword"
                          value={param.key}
                          onChange={event => updateCustomParam(param.id, { key: event.target.value })}
                        />
                        <input
                          aria-label={`参数名称 ${index + 1}`}
                          placeholder="显示名称"
                          value={param.label}
                          onChange={event => updateCustomParam(param.id, { label: event.target.value })}
                        />
                        <input
                          aria-label={`参数默认值 ${index + 1}`}
                          placeholder="默认值"
                          value={param.defaultValue}
                          onChange={event => updateCustomParam(param.id, { defaultValue: event.target.value })}
                        />
                        <input
                          aria-label={`参数占位提示 ${index + 1}`}
                          placeholder="占位提示（可选）"
                          value={param.placeholder}
                          onChange={event => updateCustomParam(param.id, { placeholder: event.target.value })}
                        />
                        <input
                          aria-label={`参数说明 ${index + 1}`}
                          placeholder="提示说明（可选）"
                          value={param.hint}
                          onChange={event => updateCustomParam(param.id, { hint: event.target.value })}
                        />
                        <button
                          type="button"
                          className="tc-custom-remove-btn"
                          aria-label={`删除参数 ${index + 1}`}
                          title="删除参数"
                          disabled={customParams.length <= 1}
                          onClick={() => removeCustomParam(param.id)}
                        >
                          <X size={12} strokeWidth={1.8} aria-hidden="true" />
                        </button>
                      </div>
                    ))}
                  </div>
                </section>

                <section className="tc-custom-section" aria-label="高级参数">
                  <div className="tc-custom-section-head">
                    <div>
                      <strong>高级参数</strong>
                      <span>超时、等待、重试、去重与页面处理策略，会写入生成的采集工作流。</span>
                    </div>
                  </div>
                  <div className="tc-custom-grid is-four">
                    <label>
                      <span>请求超时（秒）</span>
                      <input
                        aria-label="请求超时"
                        value={customTimeoutSec}
                        inputMode="numeric"
                        onChange={event => {
                          setCustomTimeoutSec(event.target.value)
                          setCreateError('')
                        }}
                      />
                    </label>
                    <label>
                      <span>执行前等待（秒）</span>
                      <input
                        aria-label="执行前等待"
                        value={customWaitBeforeSec}
                        onChange={event => {
                          setCustomWaitBeforeSec(event.target.value)
                          setCreateError('')
                        }}
                      />
                    </label>
                    <label>
                      <span>每页最多采集条数</span>
                      <input
                        aria-label="每页最多采集条数"
                        value={customMaxItems}
                        inputMode="numeric"
                        onChange={event => {
                          setCustomMaxItems(event.target.value)
                          setCreateError('')
                        }}
                      />
                    </label>
                    <label>
                      <span>按字段去重（逗号分隔）</span>
                      <input
                        aria-label="按字段去重"
                        placeholder="如 链接, 标题"
                        value={customDedupFields}
                        onChange={event => {
                          setCustomDedupFields(event.target.value)
                          setCreateError('')
                        }}
                      />
                    </label>
                    <label>
                      <span>失败重试次数</span>
                      <input
                        aria-label="失败重试次数"
                        value={customMaxRetry}
                        inputMode="numeric"
                        onChange={event => {
                          setCustomMaxRetry(event.target.value)
                          setCreateError('')
                        }}
                      />
                    </label>
                    <label>
                      <span>重试间隔（秒）</span>
                      <input
                        aria-label="重试间隔"
                        value={customRetryInterval}
                        inputMode="numeric"
                        onChange={event => {
                          setCustomRetryInterval(event.target.value)
                          setCreateError('')
                        }}
                      />
                    </label>
                  </div>
                  <div className="tc-custom-checks">
                    <label className="tc-custom-check">
                      <input
                        type="checkbox"
                        aria-label="禁用图片加载"
                        checked={customDisableImages}
                        onChange={event => setCustomDisableImages(event.target.checked)}
                      />
                      <span>禁用图片加载</span>
                    </label>
                    <label className="tc-custom-check">
                      <input
                        type="checkbox"
                        aria-label="自动拦截弹窗"
                        checked={customBlockPopup}
                        onChange={event => setCustomBlockPopup(event.target.checked)}
                      />
                      <span>自动拦截弹窗</span>
                    </label>
                    <label className="tc-custom-check">
                      <input
                        type="checkbox"
                        aria-label="清空页面缓存"
                        checked={customClearCache}
                        onChange={event => setCustomClearCache(event.target.checked)}
                      />
                      <span>清空页面缓存</span>
                    </label>
                    <label className="tc-custom-check">
                      <input
                        type="checkbox"
                        aria-label="空结果时重试"
                        checked={customRetryOnEmpty}
                        onChange={event => setCustomRetryOnEmpty(event.target.checked)}
                      />
                      <span>空结果时重试</span>
                    </label>
                  </div>
                </section>
              </div>
              <div className="tc-custom-footer">
                {createError && <p className="tc-template-error" role="alert">{createError}</p>}
                <div className="tc-template-foot">
                  <button
                    type="button"
                    className="tc-btn-ghost"
                    disabled={saving}
                    onClick={closeCreateModal}
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    className="tc-btn-primary"
                    disabled={saving || !templateName.trim()}
                  >
                    {saving ? '创建中…' : '创建模板'}
                  </button>
                </div>
              </div>
            </>
          ) : tasks.length === 0 ? (
            <div className="fw2-tplc-empty-tasks">
              <p>还没有可保存为模板的任务。先新建并保存一个采集任务，再回来创建模板。</p>
              <div className="tc-template-foot">
                <button type="button" className="tc-btn-ghost" disabled={saving} onClick={closeCreateModal}>
                  取消
                </button>
                {onOpenNewTask && (
                  <button
                    type="button"
                    className="tc-btn-primary"
                    onClick={() => {
                      closeCreateModal()
                      onOpenNewTask()
                    }}
                  >
                    去新建任务
                  </button>
                )}
              </div>
            </div>
          ) : (
            <>
              <div className="tc-template-form">
                <label className="is-wide">
                  <span>来源任务</span>
                  <select
                    aria-label="来源任务"
                    value={sourceTaskId}
                    onChange={event => {
                      const nextId = event.target.value
                      setSourceTaskId(nextId)
                      const nextTask = tasks.find(task => task.id === nextId)
                      if (nextTask) setTemplateName(nextTask.name.slice(0, 80))
                      setCreateError('')
                    }}
                  >
                    {tasks.map(task => (
                      <option key={task.id} value={task.id}>
                        {task.name}{task.group ? `（${task.group}）` : ''}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>模板名称</span>
                  <input
                    aria-label="模板名称"
                    value={templateName}
                    maxLength={80}
                    onChange={event => {
                      setTemplateName(event.target.value)
                      setCreateError('')
                    }}
                  />
                </label>
                <label>
                  <span>模板分类</span>
                  <select
                    aria-label="模板分类"
                    value={templateCategory}
                    onChange={event => setTemplateCategory(event.target.value)}
                  >
                    {TEMPLATE_CATEGORY_OPTIONS.map(item => (
                      <option key={item} value={item}>{item}</option>
                    ))}
                  </select>
                </label>
                <label className="is-wide">
                  <span>标签（逗号分隔）</span>
                  <input
                    aria-label="模板标签"
                    placeholder="如：商品, 分页, 电商"
                    value={templateTags}
                    onChange={event => {
                      setTemplateTags(event.target.value)
                      setCreateError('')
                    }}
                  />
                </label>
                <label className="is-wide">
                  <span>模板说明</span>
                  <textarea
                    aria-label="模板说明"
                    rows={3}
                    maxLength={2000}
                    placeholder="说明适用场景、采集内容和已知限制"
                    value={templateDesc}
                    onChange={event => {
                      setTemplateDesc(event.target.value)
                      setCreateError('')
                    }}
                  />
                </label>
                <p className="tc-template-hint">
                  自动生成参数：目标起始 URL（默认来源任务网址）、最大翻页数（默认 5）。模板会保存来源任务当前的工作流结构。
                </p>
                {createError && <p className="tc-template-error" role="alert">{createError}</p>}
              </div>
              <div className="tc-template-foot">
                <button
                  type="button"
                  className="tc-btn-ghost"
                  disabled={saving}
                  onClick={closeCreateModal}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="tc-btn-primary"
                  disabled={saving || !templateName.trim() || !sourceTaskId}
                >
                  {saving ? '创建中…' : '创建模板'}
                </button>
              </div>
            </>
          )}
        </form>
      </TemplateCreateDialogCard>
    </div>
  ) : null

  const shellContent = (
    <>
      <div className="fw2-tplc-scroll" ref={scrollRef}>
        {selectedTemplate ? detailView : listView}
      </div>
      {actionError && (
        <div className="fw2-tplc-action-error" role="alert">
          <span>{actionError}</span>
          <button type="button" aria-label="关闭提示" onClick={() => setActionError('')}>
            <X size={13} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>
      )}
      {modal}
    </>
  )

  if (embedded) {
    return (
      <div className="fw2-tplc-shell is-embedded" aria-label="模板任务">
        {shellContent}
      </div>
    )
  }

  return (
    <div className="fw2-subview fw2-tplc-view" aria-label="模板中心">
      <div className="fw2-tplc-shell">{shellContent}</div>
    </div>
  )
}
