import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  Folder,
  LayoutGrid,
  Layers,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Upload,
  X,
} from 'lucide-react'
import {PublicTemplateShelf} from './PublicTemplateShelf'
import type{ShelfHost}from'./public-template-shelf'
import { importFields, serializePublicFields } from './portable-fields'
import type { PortableField } from './portable-fields'
import type { FlowSample, WorkflowDocV2 } from './dsl'
import { M3_TEMPLATE_CATALOG } from './m3-ecosystem'
import { instantiateTemplate } from './template-center'
import type { M3TemplateItem } from './m3-ecosystem'
import { TemplateCenterView } from './TemplateCenterView'
import type { CustomTemplateInput, SaveTaskTemplateMeta } from './template-center'
import {
  DEFAULT_TASK_GROUP,
  importUrlsFromTask,
  parseManualUrls,
} from './task-library'
import type { FlowTaskLibrary, FlowTaskRecord, UrlSourceKind } from './task-library'
import {
  createDefaultBatchParam,
  expandBatchParam,
} from './batch-url-params'
import type { BatchParamSpec } from './batch-url-params'
import {proposePublicReuse}from'./task-field-reuse'
import type { ReusePublicFields } from './task-field-reuse'
import { TableColumnImport } from './TableColumnImport'
import { UrlFilePreview } from './UrlFilePreview'
import type { UrlFilePreviewMeta } from './UrlFilePreview'

export type NewTaskCreateSpec = {
  name: string
  group: string
  urls: string[]
  urlSource: UrlSourceKind
  baseDoc?: WorkflowDocV2
  runImmediately?: boolean
  autoRecognize?: boolean
  presetSamples?: FlowSample[]
  publicFields?: ReusePublicFields
  fieldTemplate?: string
}

export type NewTaskTopTab = 'custom' | 'templates' | 'import'
export type NewTaskRoute = { topTab: NewTaskTopTab; urlSource: UrlSourceKind }
export const DEFAULT_NEW_TASK_ROUTE: NewTaskRoute = { topTab: 'custom', urlSource: 'manual' }

export type NewTaskCardProps = {
  shelfHost?:ShelfHost
  taskLib?: FlowTaskLibrary
  templates?: M3TemplateItem[]
  route?: NewTaskRoute
  onRouteChange?: (route: NewTaskRoute) => void
  onUseTemplate?: (template: M3TemplateItem, values: Record<string, string>, group: string) => void | Promise<void>
  onToggleTemplateFavorite?: (templateId: string) => void | Promise<void>
  onSaveTaskAsTemplate?: (
    task: FlowTaskRecord,
    meta: SaveTaskTemplateMeta
  ) => Promise<{ id: string; templates?: M3TemplateItem[] }>
  onSaveCustomTemplate?: (
    input: CustomTemplateInput
  ) => Promise<{ id: string; templates?: M3TemplateItem[] }>
  onCreateCustomTask: (spec: NewTaskCreateSpec) => void|Promise<void>
  onStartQuickUrl: (url: string) => void
  onCreateGroup?: (name: string) => void | Promise<void>
  onOpenRecentTask?: (task: FlowTaskRecord) => void
  onLocateRecentTask?: (taskId: string) => void
  onViewAllTasks?: () => void
}

function relativeTimeLabel(value: string | undefined): string {
  const stamp = value ? Date.parse(value) : NaN
  if (!Number.isFinite(stamp)) return ''
  const minutes = Math.max(0, Math.floor((Date.now() - stamp) / 60000))
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days === 1) return '昨天'
  if (days < 30) return `${days} 天前`
  return `${Math.floor(days / 30)} 个月前`
}

function taskHost(task: FlowTaskRecord): string {
  const raw = task.urls[0] ?? ''
  try {
    return new URL(raw).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

type RecentSiteKind = 'github' | 'hackernews' | 'douban' | 'zhihu' | 'generic'

function recentSiteKind(host: string): RecentSiteKind {
  if (host === 'github.com' || host.endsWith('.github.com')) return 'github'
  if (host === 'news.ycombinator.com' || host === 'ycombinator.com') return 'hackernews'
  if (host === 'douban.com' || host.endsWith('.douban.com')) return 'douban'
  if (host === 'zhihu.com' || host.endsWith('.zhihu.com')) return 'zhihu'
  return 'generic'
}

function RecentSiteIcon({ host, name }: { host: string; name: string }) {
  const kind = recentSiteKind(host)
  if (kind === 'github') {
    return (
      <span className="fw2-nt-recent-ico fw2-nt-recent-ico-github" aria-hidden="true">
        <img src="brand-template-github_com.png" alt="" />
      </span>
    )
  }
  const glyph = kind === 'hackernews' ? 'Y' : kind === 'douban' ? '豆' : kind === 'zhihu' ? '知' : (name.trim().slice(0, 1) || '网')
  const tone = kind === 'hackernews'
    ? 'is-hn'
    : kind === 'douban'
      ? 'is-douban'
      : kind === 'zhihu'
        ? 'is-zhihu'
        : 'is-generic'
  return (
    <span className="fw2-nt-recent-ico" aria-hidden="true">
      <span className={`fw2-nt-recent-tile ${tone}`}>{glyph}</span>
    </span>
  )
}

type TopTab = NewTaskTopTab
type BatchUiKind = 'number' | 'date' | 'list'

const URL_SOURCES: { kind: UrlSourceKind; label: string; Icon: typeof Pencil }[] = [
  { kind: 'manual', label: '手动输入', Icon: Pencil },
  { kind: 'file', label: '文件导入', Icon: FileText },
  { kind: 'task', label: '从任务导入', Icon: RefreshCw },
  { kind: 'batch', label: '批量生成', Icon: LayoutGrid },
]

function formatImportFileName(name: string): string {
  const match = /\.json$/i.exec(name)
  if (!match) return name
  const base = name.slice(0, match.index)
  return `${base} (JSON)`
}

type FieldDisplayType = '文本' | '数值' | '链接' | '图片'
type ImportFieldView = {
  name: string
  kind: PortableField['kind']
  selector: string
  displayType: FieldDisplayType
  cleaners?: PortableField['cleaners']
}
type LocalFieldTemplate = { id: string; label: string; fields: ImportFieldView[] }

const FIELD_DISPLAY_TYPES: FieldDisplayType[] = ['文本', '数值', '链接', '图片']

function displayTypeForKind(kind: PortableField['kind']): FieldDisplayType {
  if (kind === 'ExtractHref') return '链接'
  if (kind === 'ExtractSrc') return '图片'
  return '文本'
}

function kindForDisplayType(type: FieldDisplayType): PortableField['kind'] {
  if (type === '链接') return 'ExtractHref'
  if (type === '图片') return 'ExtractSrc'
  return 'ExtractText'
}

function viewFieldsFromPortable(fields: PortableField[]): ImportFieldView[] {
  return fields.map(field => ({
    name: field.name,
    kind: field.kind,
    selector: field.selector,
    displayType: displayTypeForKind(field.kind),
    ...(field.cleaners?.length ? { cleaners: [...field.cleaners] } : {}),
  }))
}

function portableFieldsFromView(fields: ImportFieldView[]): PortableField[] {
  return fields.map(field => ({
    name: field.name,
    kind: field.kind,
    selector: field.selector,
    ...(field.kind === 'ExtractText' && field.cleaners?.length ? { cleaners: [...field.cleaners] } : {}),
  }))
}

const LOCAL_FIELD_TEMPLATES: LocalFieldTemplate[] = [
  {
    id: 'product',
    label: '商品信息',
    fields: [
      { name: '商品名称', kind: 'ExtractText', selector: '.title', displayType: '文本' },
      { name: '商品价格', kind: 'ExtractText', selector: '.price', displayType: '数值' },
      { name: '商品链接', kind: 'ExtractHref', selector: 'a', displayType: '链接' },
    ],
  },
  {
    id: 'article',
    label: '文章详情',
    fields: [
      { name: '文章标题', kind: 'ExtractText', selector: 'h1', displayType: '文本' },
      { name: '正文内容', kind: 'ExtractText', selector: 'article', displayType: '文本' },
      { name: '发布时间', kind: 'ExtractText', selector: 'time', displayType: '文本' },
    ],
  },
  {
    id: 'job',
    label: '职位信息',
    fields: [
      { name: '职位名称', kind: 'ExtractText', selector: '.job-title', displayType: '文本' },
      { name: '公司名称', kind: 'ExtractText', selector: '.company', displayType: '文本' },
      { name: '薪资范围', kind: 'ExtractText', selector: '.salary', displayType: '文本' },
    ],
  },
]

const BATCH_TOKEN_RE = /\{(?:页码|参数)\}/g
const BATCH_TOKEN_ONLY_RE = /^\{(?:页码|参数)\}$/

function fillBatchTemplate(template: string, value: string): string {
  return template.replace(BATCH_TOKEN_RE, value)
}

function renderBatchTemplateText(text: string): ReactNode {
  return text.split(/(\{(?:页码|参数)\})/g).map((part, index) => (
    BATCH_TOKEN_ONLY_RE.test(part)
      ? <mark key={index} className="fw2-nt-token">{part}</mark>
      : part
  ))
}

function renderBatchUrl(url: string, template: string): ReactNode {
  const parts = template.trim().split(BATCH_TOKEN_RE)
  if (parts.length < 2) return url
  const nodes: ReactNode[] = []
  let cursor = 0
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? ''
    if (part) {
      nodes.push(<span key={`p-${i}`}>{part}</span>)
      cursor += part.length
    }
    if (i < parts.length - 1) {
      const nextPart = parts[i + 1] ?? ''
      let end = nextPart ? url.indexOf(nextPart, cursor) : url.length
      if (end < cursor) end = cursor
      nodes.push(<mark key={`v-${i}`} className="fw2-nt-token">{url.slice(cursor, end)}</mark>)
      cursor = end
    }
  }
  if (cursor < url.length) nodes.push(<span key="tail">{url.slice(cursor)}</span>)
  return <>{nodes}</>
}

export function NewTaskCard({
  taskLib,
  shelfHost,
  templates,
  route,
  onRouteChange,
  onUseTemplate,
  onToggleTemplateFavorite,
  onSaveTaskAsTemplate,
  onSaveCustomTemplate,
  onCreateCustomTask,
  onCreateGroup,
  onOpenRecentTask,
  onLocateRecentTask,
  onViewAllTasks,
}: NewTaskCardProps) {
  const [localRoute, setLocalRoute] = useState<NewTaskRoute>(DEFAULT_NEW_TASK_ROUTE)
  const activeRoute = route ?? localRoute
  const topTab = activeRoute.topTab
  const urlSource = activeRoute.urlSource
  const applyRoute = (next: NewTaskRoute) => {
    if (route && onRouteChange) onRouteChange(next)
    else setLocalRoute(next)
  }
  const [manualText, setManualText] = useState('')
  const manualRef = useRef<HTMLTextAreaElement | null>(null)

  const [groupName, setGroupName] = useState(taskLib?.groups[0] ?? DEFAULT_TASK_GROUP)
  const [creatingGroup, setCreatingGroup] = useState(false)
  const [savingGroup, setSavingGroup] = useState(false)
  const groupPending = useRef(false)
  const [newGroupInput, setNewGroupInput] = useState('')
  const [groupError, setGroupError] = useState('')
  const [errorText, setErrorText] = useState('')
  const [creatingTask, setCreatingTask] = useState(false)

  const [fieldTemplate, setFieldTemplate] = useState<string | null>(null)
  const [templateBlocked, setTemplateBlocked] = useState(false)

  // 文件导入
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const [urlFileName, setUrlFileName] = useState('')
  const [fileError, setFileError] = useState('')
  const [fileValues, setFileValues] = useState<string[] | null>(null)
  const [fileMeta, setFileMeta] = useState<UrlFilePreviewMeta>({ duplicates: 0, invalid: 0, loaded: false })
  const [filePending, setFilePending] = useState<File | null>(null)
  const [fileImportPending, setFileImportPending] = useState(false)
  const [fileSkipHeader, setFileSkipHeader] = useState(false)
  const [fileAutoDedupe, setFileAutoDedupe] = useState(true)

  // 从已有任务导入
  const [sourceTaskId, setSourceTaskId] = useState('')
  const [reuseFor,setReuseFor]=useState<string|null>(null)
  const [taskIncremental, setTaskIncremental] = useState(false)

  // 批量生成
  const [batchTemplate, setBatchTemplate] = useState('https://example.com/news?page={页码}')
  const batchInputRef = useRef<HTMLInputElement | null>(null)
  const [batchKind, setBatchKind] = useState<BatchUiKind>('number')
  const [batchStart, setBatchStart] = useState('1')
  const [batchEnd, setBatchEnd] = useState('50')
  const [batchStep, setBatchStep] = useState('1')
  const [batchStartDate, setBatchStartDate] = useState('2026-12-01')
  const [batchEndDate, setBatchEndDate] = useState('2026-12-05')
  const [batchDateStep, setBatchDateStep] = useState('1')
  const [batchListText, setBatchListText] = useState('tech, design, books')
  const [batchListImported, setBatchListImported] = useState(false)
  const [batchImportPending, setBatchImportPending] = useState(false)

  // 导入任务
  const importInputRef = useRef<HTMLInputElement | null>(null)
  const [importFile, setImportFile] = useState<{ name: string; fields: number; raw: string } | null>(null)
  const [importDraftFields, setImportDraftFields] = useState<ImportFieldView[]>(
    () => LOCAL_FIELD_TEMPLATES[0]?.fields.map(field => ({ ...field })) ?? []
  )
  const [importTemplateId, setImportTemplateId] = useState<string>(LOCAL_FIELD_TEMPLATES[0]?.id ?? '')
  const [importError, setImportError] = useState('')
  const [importBusy, setImportBusy] = useState(false)

  const groups = taskLib?.groups.length ? taskLib.groups : [DEFAULT_TASK_GROUP]
  const tasks = taskLib?.tasks ?? []
  const recentTasks = useMemo(() => {
    const stamp = (task: FlowTaskRecord) => {
      const parsed = Date.parse(task.lastRunAt ?? task.updatedAt ?? task.createdAt ?? '')
      return Number.isFinite(parsed) ? parsed : 0
    }
    return [...tasks].sort((a, b) => stamp(b) - stamp(a)).slice(0, 4)
  }, [tasks])
  const [openRecentMenuId, setOpenRecentMenuId] = useState<string | null>(null)
  const recentTriggerRefs = useRef(new Map<string, HTMLButtonElement>())
  const recentMenuRef = useRef<HTMLDivElement | null>(null)
  const pendingRecentFocus = useRef<'first' | 'last' | null>(null)

  useEffect(() => {
    setOpenRecentMenuId(null)
  }, [topTab, urlSource])

  useEffect(() => {
    if (!openRecentMenuId) return
    if (!recentTasks.some(task => task.id === openRecentMenuId)) {
      pendingRecentFocus.current = null
      setOpenRecentMenuId(null)
    }
  }, [openRecentMenuId, recentTasks])

  function restoreRecentTriggerFocus(taskId: string): void {
    recentTriggerRefs.current.get(taskId)?.focus({ preventScroll: true })
  }

  function focusRecentMenuItem(which: 'first' | 'last'): void {
    const menu = recentMenuRef.current
    if (!menu) return
    const items = menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
    const target = which === 'first' ? items[0] : items[items.length - 1]
    target?.focus({ preventScroll: true })
  }

  function handleRecentTriggerKeyDown(
    event: ReactKeyboardEvent<HTMLButtonElement>,
    taskId: string,
    isOpen: boolean
  ): void {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const which = event.key === 'ArrowDown' ? 'first' : 'last'
      if (isOpen) focusRecentMenuItem(which)
      else {
        pendingRecentFocus.current = which
        setOpenRecentMenuId(taskId)
      }
      return
    }
    if (event.key === 'Escape' && isOpen) {
      event.preventDefault()
      event.stopPropagation()
      pendingRecentFocus.current = null
      setOpenRecentMenuId(null)
      restoreRecentTriggerFocus(taskId)
    }
  }

  function handleRecentMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>, taskId: string): void {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      pendingRecentFocus.current = null
      setOpenRecentMenuId(null)
      restoreRecentTriggerFocus(taskId)
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    if (!items.length) return
    event.preventDefault()
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    let next = current < 0 ? 0 : current
    if (event.key === 'ArrowDown') next = (current + 1) % items.length
    else if (event.key === 'ArrowUp') next = current <= 0 ? items.length - 1 : current - 1
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = items.length - 1
    items[next]?.focus({ preventScroll: true })
  }

  useLayoutEffect(() => {
    if (!openRecentMenuId) return
    const positionMenu = (): void => {
      const trigger = recentTriggerRefs.current.get(openRecentMenuId)
      const menu = recentMenuRef.current
      if (!trigger || !menu || !trigger.isConnected) {
        pendingRecentFocus.current = null
        setOpenRecentMenuId(null)
        return
      }
      const rect = trigger.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const menuHeight = menu.offsetHeight
      const scroller = trigger.closest('.fw2-newtask-view') as HTMLElement | null
      const scrollerRect = scroller?.getBoundingClientRect()
      const visibleTop = Math.max(8, scrollerRect ? scrollerRect.top : 8)
      const visibleBottom = Math.min(window.innerHeight - 8, scrollerRect ? scrollerRect.bottom : window.innerHeight - 8)
      const gap = 6
      const below = visibleBottom - rect.bottom - gap
      const above = rect.top - visibleTop - gap
      menu.dataset.place = menuHeight > below && above > below ? 'up' : 'down'
      menu.dataset.ready = 'true'
      const pending = pendingRecentFocus.current
      if (pending) {
        pendingRecentFocus.current = null
        focusRecentMenuItem(pending)
      }
    }
    positionMenu()
    const onViewportChange = (): void => { positionMenu() }
    window.addEventListener('resize', onViewportChange)
    window.addEventListener('scroll', onViewportChange, true)
    return () => {
      window.removeEventListener('resize', onViewportChange)
      window.removeEventListener('scroll', onViewportChange, true)
    }
  }, [openRecentMenuId, recentTasks])

  useEffect(() => {
    if (!openRecentMenuId) return
    const onOutsidePointer = (event: Event): void => {
      const target = event.target
      if (!(target instanceof Node)) return
      const menu = recentMenuRef.current
      const trigger = recentTriggerRefs.current.get(openRecentMenuId)
      if (menu?.contains(target) || trigger?.contains(target)) return
      pendingRecentFocus.current = null
      setOpenRecentMenuId(null)
    }
    const onDocumentKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      const trigger = recentTriggerRefs.current.get(openRecentMenuId)
      const menu = recentMenuRef.current
      const active = document.activeElement
      const focusWithin = Boolean(
        trigger && (active === trigger || (menu && active instanceof Node && menu.contains(active)))
      )
      event.preventDefault()
      event.stopPropagation()
      pendingRecentFocus.current = null
      setOpenRecentMenuId(null)
      if (focusWithin) trigger?.focus({ preventScroll: true })
    }
    document.addEventListener('pointerdown', onOutsidePointer, true)
    document.addEventListener('mousedown', onOutsidePointer, true)
    document.addEventListener('keydown', onDocumentKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onOutsidePointer, true)
      document.removeEventListener('mousedown', onOutsidePointer, true)
      document.removeEventListener('keydown', onDocumentKeyDown, true)
    }
  }, [openRecentMenuId])
  const selectedSourceTask: FlowTaskRecord | undefined =
    tasks.find(task => task.id === sourceTaskId) ?? tasks[0]
  const proposal=useMemo(()=>{if(urlSource!=='task'||topTab!=='custom'||!selectedSourceTask)return null;try{return proposePublicReuse(selectedSourceTask.doc)}catch{return null}},[urlSource,topTab,selectedSourceTask])
  const selectionToken=selectedSourceTask&&proposal?JSON.stringify([selectedSourceTask.id,proposal.plan]):null

  useEffect(() => {
    if (!groups.includes(groupName)) {
      setGroupName(groups[0] ?? DEFAULT_TASK_GROUP)
    }
  }, [groups, groupName])

  const manualResult = useMemo(() => {
    if (!manualText.trim()) return { urls: [] as string[], error: '' }
    try {
      return { urls: parseManualUrls(manualText), error: '' }
    } catch (error) {
      return { urls: [] as string[], error: (error as Error).message }
    }
  }, [manualText])

  const taskResult = useMemo(() => {
    if (!selectedSourceTask) return { urls: [] as string[], error: '' }
    try {
      return { urls: importUrlsFromTask(selectedSourceTask), error: '' }
    } catch (error) {
      return { urls: [] as string[], error: (error as Error).message }
    }
  }, [selectedSourceTask])

  const batchPreview = useMemo<{ ok: boolean; values: string[]; error: string }>(() => {
    const template = batchTemplate.trim()
    if (!template) return { ok: false, values: [], error: '请输入网址模板。' }
    try {
      const spec: BatchParamSpec = {
        ...createDefaultBatchParam(1),
        name: '参数1',
        kind: batchKind,
        direction: 'inc',
      }
      let values: string[] = []
      if (batchKind === 'number') {
        const start = Number(batchStart)
        const end = Number(batchEnd)
        const step = Math.trunc(Number(batchStep))
        if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(step)) {
          throw Error('请输入有效的起始值、结束值和步长。')
        }
        if (step < 1) throw Error('步长至少为 1。')
        if (end < start) throw Error('结束值需大于或等于起始值。')
        const count = Math.floor((end - start) / step) + 1
        if (count > 10000) throw Error('生成数量超过单次上限 10,000 条。')
        spec.startNum = start
        spec.stepNum = step
        spec.repeatCount = count
        values = expandBatchParam(spec, 10000)
      } else if (batchKind === 'date') {
        const stepDays = Math.trunc(Number(batchDateStep))
        if (!batchStartDate || !batchEndDate) throw Error('请选择起始日期和结束日期。')
        if (!Number.isFinite(stepDays) || stepDays < 1) throw Error('日期步长至少为 1 天。')
        spec.kind = 'date'
        spec.startDate = batchStartDate
        spec.endDate = batchEndDate
        spec.stepDays = stepDays
        spec.dateFormat = 'YYYY-MM-DD'
        values = expandBatchParam(spec, 10000)
      } else {
        spec.kind = 'list'
        spec.listText = batchListImported || batchListText.includes('\n')
          ? batchListText
          : batchListText.split(/[,，]/).map(item => item.trim()).filter(Boolean).join('\n')
        values = expandBatchParam(spec, 10000)
      }
      const hasToken = /\{(?:页码|参数)\}/.test(template)
      const urls = hasToken
        ? values.map(value => fillBatchTemplate(template, value))
        : [template]
      if (urls.length > 10000) throw Error('生成数量超过单次上限 10,000 条。')
      return { ok: true, values: urls, error: '' }
    } catch (error) {
      return { ok: false, values: [], error: (error as Error).message }
    }
  }, [batchTemplate, batchKind, batchStart, batchEnd, batchStep, batchStartDate, batchEndDate, batchDateStep, batchListText, batchListImported])

  const sourceResult = useMemo<{ urls: string[]; error: string }>(() => {
    if (urlSource === 'manual') return manualResult
    if (urlSource === 'file') {
      if (fileError) return { urls: [], error: fileError }
      if (fileValues) return { urls: fileValues, error: '' }
      return { urls: [], error: '请先选择要导入的网址文件。' }
    }
    if (urlSource === 'task') {
      if (!selectedSourceTask) return { urls: [], error: '暂无可选择的已有任务，请先创建任务或切换其他导入方式。' }
      return taskResult
    }
    if (!batchPreview.ok) return { urls: [], error: batchPreview.error }
    try {
      return { urls: parseManualUrls(batchPreview.values.join('\n')), error: '' }
    } catch (error) {
      const message = (error as Error).message
      const relative = batchPreview.values.some(url => /^\/(?!\/)/.test(url.trim()))
      return {
        urls: [],
        error: relative && /HTTP|http|网址|URL/i.test(message)
          ? '网址模板需填写完整网址（以 http:// 或 https:// 开头）。'
          : message,
      }
    }
  }, [urlSource, manualResult, fileError, fileValues, selectedSourceTask, taskResult, batchPreview])

  const urlCount = urlSource === 'manual'
    ? manualResult.urls.length
    : urlSource === 'file'
      ? (fileValues?.length ?? 0)
      : urlSource === 'task'
        ? taskResult.urls.length
        : batchPreview.values.length

  function switchTopTab(tab: TopTab) {
    applyRoute({ topTab: tab, urlSource: tab === 'custom' ? urlSource : 'manual' })
    setReuseFor(null)
    setErrorText('')
    setGroupError('')
    if (tab !== 'custom' && creatingGroup) {
      setCreatingGroup(false)
      setNewGroupInput('')
    }
  }

  function switchSource(kind: UrlSourceKind) {
    applyRoute({ topTab: 'custom', urlSource: kind })
    setReuseFor(null)
    if(kind==='task'&&fieldTemplate)clearImportFile()
    setErrorText('')
  }

  async function handleConfirmNewGroup() {
    const clean = newGroupInput.trim().slice(0, 40)
    if (!clean) {
      setGroupError('请输入任务组名称。')
      return
    }
    if (groups.includes(clean)) {
      setGroupError(`任务组「${clean}」已存在。`)
      return
    }
    if (!onCreateGroup) {
      setGroupError('当前无法创建任务组。')
      return
    }
    if (groupPending.current) return
    groupPending.current = true
    setSavingGroup(true)
    setGroupError('')
    try {
      await onCreateGroup(clean)
      setGroupName(clean)
      setCreatingGroup(false)
      setNewGroupInput('')
    } catch (error) {
      setGroupError((error as Error).message || '创建任务组失败，请重试。')
    } finally {
      groupPending.current = false
      setSavingGroup(false)
    }
  }

  function cancelNewGroup() {
    if (savingGroup) return
    setCreatingGroup(false)
    setNewGroupInput('')
    setGroupError('')
  }

  async function handleStart() {
    if (creatingTask || templateBlocked) return
    setErrorText('')
    setGroupError('')
    if (creatingGroup) {
      setErrorText('请先完成或取消新建任务组。')
      return
    }
    if ((urlSource === 'file' && fileImportPending) || (urlSource === 'batch' && batchImportPending)) {
      setErrorText('请先应用或取消表格导入。')
      return
    }
    if (urlSource === 'manual' && !manualText.trim()) {
      setErrorText('请输入至少一条有效网址，每行一条。')
      return
    }
    if (!sourceResult.urls.length) {
      setErrorText(sourceResult.error || '请至少导入或生成 1 条有效网址。')
      return
    }
    setCreatingTask(true)
    try {
      await onCreateCustomTask({
        name: '',
        group: groupName,
        urls: sourceResult.urls,
        urlSource,
        fieldTemplate: urlSource==='task'?undefined:fieldTemplate??undefined,
        publicFields:urlSource==='task'&&selectedSourceTask&&reuseFor===selectionToken&&proposal?proposal.plan:undefined,
      })
    } catch (error) {
      setErrorText((error as Error).message || '创建任务失败，请重试。')
    } finally {
      setCreatingTask(false)
    }
  }

  const handleFileValuesChange = useCallback((values: string[], meta: UrlFilePreviewMeta) => {
    setFileValues(values)
    setFileMeta(meta)
  }, [])
  const handleFileBusyChange = useCallback((pending: boolean) => {
    setFileImportPending(pending)
  }, [])
  const handleFileErrorChange = useCallback((message: string) => {
    setFileError(message)
  }, [])
  function selectUrlFile(file: File | undefined) {
    if (!file) return
    setUrlFileName(file.name)
    setFileValues(null)
    setFileMeta({ duplicates: 0, invalid: 0, loaded: false })
    setFileError('')
    setErrorText('')
    setFileImportPending(true)
    setFilePending(file)
  }

  function downloadSampleFile() {
    const csv = '\uFEFF网址\nhttps://example.com/news/1\nhttps://example.com/news/2\nhttps://example.com/news/3\n'
    if (typeof URL.createObjectURL !== 'function') {
      setErrorText('当前环境暂不支持下载示例模板。')
      return
    }
    const href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
    const anchor = document.createElement('a')
    anchor.href = href
    anchor.download = '网址导入示例.csv'
    document.body.appendChild(anchor)
    try {
      anchor.click()
    } finally {
      anchor.remove()
      window.setTimeout(() => URL.revokeObjectURL(href), 1000)
    }
  }

  function insertBatchParam() {
    const el = batchInputRef.current
    const start = el?.selectionStart ?? batchTemplate.length
    const end = el?.selectionEnd ?? start
    const token = '{页码}'
    const next = batchTemplate.slice(0, start) + token + batchTemplate.slice(end)
    setBatchTemplate(next)
    setErrorText('')
    window.requestAnimationFrame(() => {
      el?.focus()
      el?.setSelectionRange(start + token.length, start + token.length)
    })
  }

  const importSequence=useRef(0)
  useEffect(()=>()=>{importSequence.current++},[])
  async function loadImportFile(file: File | undefined) {
    if (!file) return
    const sequence=++importSequence.current
    setImportError('')
    setImportFile(null)
    setImportDraftFields([])
    setImportTemplateId('')
    setTemplateBlocked(true)
    setImportBusy(true)
    try {
      if (file.size > 128 * 1024) throw Error('字段模板文件不能超过 128 KB。')
      const raw = await file.text()
      const fields = importFields(raw)
      if(sequence!==importSequence.current)return
      setImportFile({ name: file.name, fields: fields.length, raw })
      setImportDraftFields(viewFieldsFromPortable(fields))
      setImportTemplateId('')
    } catch (error) {
      if(sequence===importSequence.current)setImportError(`${file.name}：${(error as Error).message}`)
    } finally {
      if(sequence===importSequence.current){setTemplateBlocked(false);setImportBusy(false)}
    }
  }

  function clearImportFile() {
    importSequence.current++;setTemplateBlocked(false);setImportBusy(false)
    setImportFile(null)
    setImportError('')
    setFieldTemplate(null)
    setImportTemplateId(LOCAL_FIELD_TEMPLATES[0]?.id ?? '')
    setImportDraftFields(LOCAL_FIELD_TEMPLATES[0]?.fields.map(field => ({ ...field })) ?? [])
  }

  function selectLocalTemplate(template: LocalFieldTemplate) {
    importSequence.current++
    setImportBusy(false)
    setTemplateBlocked(false)
    setImportFile(null)
    setImportTemplateId(template.id)
    setImportDraftFields(template.fields.map(field => ({ ...field })))
    setImportError('')
  }

  function changeImportFieldType(index: number, displayType: FieldDisplayType) {
    setImportDraftFields(fields => fields.map((field, fieldIndex) => {
      if (fieldIndex !== index) return field
      const kind = kindForDisplayType(displayType)
      return {
        ...field,
        kind,
        displayType,
        cleaners: kind === 'ExtractText' ? field.cleaners : undefined,
      }
    }))
  }

  function handleConfirmImport() {
    if (!importDraftFields.length || templateBlocked || importBusy) return
    try {
      const raw = serializePublicFields(portableFieldsFromView(importDraftFields))
      setFieldTemplate(raw)
      switchTopTab('custom')
      window.requestAnimationFrame(() => manualRef.current?.focus())
    } catch (error) {
      setImportError((error as Error).message || '字段模板无效。')
    }
  }

  function renderFooter(options: {
    label: string
    busyLabel?: string
    onPrimary: () => void | Promise<void>
    busy: boolean
    disabled?: boolean
    showTemplateChip?: boolean
    embedded?: boolean
  }) {
    const { label, busyLabel, onPrimary, busy, disabled, showTemplateChip, embedded } = options
    return (
      <footer className={`fw2-nt-footer${embedded ? ' fw2-nt-footer-home' : ''}`}>
        <div className="fw2-nt-group">
          {!embedded && <span className="fw2-nt-group-label">任务组</span>}
          {!creatingGroup ? (
            <>
              <span className="fw2-nt-select">
                {embedded && <Folder size={18} strokeWidth={1.7} aria-hidden="true" className="fw2-nt-folder-icon" />}
                <select
                  aria-label="选择任务组"
                  value={groupName}
                  disabled={savingGroup}
                  onChange={event => {
                    setGroupName(event.target.value)
                    setErrorText('')
                  }}
                >
                  {groups.map(group => <option key={group} value={group}>{group}</option>)}
                </select>
                <ChevronDown size={14} strokeWidth={1.8} aria-hidden="true" />
              </span>
              {onCreateGroup && (
                <button
                  type="button"
                  className="fw2-nt-newgroup"
                  onClick={() => {
                    setCreatingGroup(true)
                    setNewGroupInput('')
                    setGroupError('')
                    setErrorText('')
                  }}
                >
                  <Plus size={14} strokeWidth={1.9} aria-hidden="true" />
                  新建任务组
                </button>
              )}
              {showTemplateChip && fieldTemplate && (
                <span className="fw2-nt-template-chip">
                  已载入字段模板
                  <button
                    type="button"
                    aria-label="移除已载入字段模板"
                    onClick={() => setFieldTemplate(null)}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                </span>
              )}
            </>
          ) : (
            <div className="fw2-nt-group-create">
              <input
                className="fw2-nt-group-input"
                aria-label="新任务组名称"
                placeholder="输入任务组名称"
                maxLength={40}
                value={newGroupInput}
                autoFocus
                onChange={event => setNewGroupInput(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void handleConfirmNewGroup()
                  } else if (event.key === 'Escape') {
                    cancelNewGroup()
                  }
                }}
              />
              <button
                type="button"
                className="fw2-nt-mini-primary"
                disabled={savingGroup || !newGroupInput.trim()}
                onClick={() => void handleConfirmNewGroup()}
              >
                {savingGroup ? '创建中…' : '确定创建'}
              </button>
              <button
                type="button"
                className="fw2-nt-mini-quiet"
                disabled={savingGroup}
                onClick={cancelNewGroup}
              >
                取消
              </button>
            </div>
          )}
        </div>
        <button
          type="button"
          className="fw2-nt-primary"
          disabled={Boolean(disabled) || creatingGroup || busy || savingGroup || templateBlocked}
          onClick={() => void onPrimary()}
        >
          {busy ? (
            busyLabel ?? `${label}中…`
          ) : embedded ? (
            <>
              <span>{label}</span>
              <ArrowRight size={18} strokeWidth={1.8} aria-hidden="true" />
            </>
          ) : label}
        </button>
      </footer>
    )
  }

  const isHome = topTab === 'custom' && urlSource === 'manual'
  const isSubpage = (topTab === 'custom' && urlSource !== 'manual') || topTab === 'import'

  function handleSubBack() {
    if (topTab === 'import') switchTopTab('custom')
    else switchSource('manual')
  }

  function renderSubHeader(title: string, right?: ReactNode) {
    return (
      <header className="fw2-nt-subhead">
        <button
          type="button"
          className="fw2-nt-subback"
          aria-label="返回新建任务"
          onClick={handleSubBack}
        >
          <ChevronLeft size={26} strokeWidth={2} aria-hidden="true" />
        </button>
        <h2 className="fw2-nt-subtitle">{title}</h2>
        {right}
      </header>
    )
  }

  function renderSubFooter(options: {
    summary: ReactNode
    label: string
    busyLabel?: string
    onPrimary: () => void | Promise<void>
    busy: boolean
    disabled?: boolean
  }) {
    const { summary, label, busyLabel, onPrimary, busy, disabled } = options
    return (
      <footer className="fw2-nt-subfoot">
        <span className="fw2-nt-subfoot-note">{summary}</span>
        <button
          type="button"
          className="fw2-nt-primary fw2-nt-subprimary"
          disabled={Boolean(disabled) || busy || creatingTask}
          onClick={() => void onPrimary()}
        >
          {busy ? (busyLabel ?? '处理中…') : label}
        </button>
      </footer>
    )
  }

  const visibleError = errorText || groupError
  const customPrimaryDisabled =
    urlSource === 'manual'
      ? !manualText.trim()
      : urlSource === 'file'
        ? !fileValues || fileValues.length === 0 || fileImportPending
        : urlSource === 'task'
          ? !selectedSourceTask || taskResult.urls.length === 0
          : !batchPreview.ok || sourceResult.urls.length === 0 || batchImportPending

  const fileUrlCount = fileValues?.length ?? 0
  const fileSummary = !filePending
    ? '尚未选择文件'
    : fileImportPending
      ? '正在读取表格…'
      : fileError
        ? '文件未能导入'
        : fileUrlCount === 0
          ? '尚未解析到有效网址'
          : [
              fileAutoDedupe && fileMeta.duplicates > 0 ? `已过滤 ${fileMeta.duplicates} 条重复网址` : '',
              fileMeta.invalid > 0 ? `${fileMeta.invalid} 条无效网址` : '',
            ].filter(Boolean).join('，') || `共 ${fileUrlCount.toLocaleString('en-US')} 条有效网址`
  const filePrimaryLabel = fileUrlCount > 0 ? `导入 ${fileUrlCount.toLocaleString('en-US')} 条网址` : '导入网址'
  const taskUrlCount = taskResult.urls.length
  const taskPrimaryLabel = taskUrlCount > 0 ? `导入 ${taskUrlCount.toLocaleString('en-US')} 条网址` : '导入网址'
  const taskSummary = selectedSourceTask ? `${taskUrlCount.toLocaleString('en-US')} 条有效链接` : '暂无可选任务'
  const batchUrlCount = batchPreview.ok ? sourceResult.urls.length : 0
  const batchPrimaryLabel = '生成网址'

  return (
    <div className={`fw2-subview fw2-newtask-view${isHome ? ' is-home' : ''}${isSubpage ? ' is-subpage' : ''}`} aria-label="自定义采集任务">
      <div className={`fw2-nt-shell${topTab === 'templates' ? ' fw2-nt-shell-templates' : ''}${isSubpage ? ' fw2-nt-shell-subpage' : ''}`}>
        {isHome && (
          <header className="fw2-nt-head fw2-nt-head-home">
            <h2 className="fw2-nt-title">新建采集任务</h2>
            <div className="fw2-nt-head-actions">
              <button
                type="button"
                className="fw2-nt-head-action"
                onClick={() => switchTopTab('templates')}
              >
                <Layers size={20} strokeWidth={1.6} aria-hidden="true" />
                <span>使用模板</span>
              </button>
              <span className="fw2-nt-head-sep" aria-hidden="true" />
              <button
                type="button"
                className="fw2-nt-head-action"
                onClick={() => switchTopTab('import')}
              >
                <Upload size={20} strokeWidth={1.6} aria-hidden="true" />
                <span>导入任务</span>
              </button>
            </div>
          </header>
        )}
        {topTab === 'templates' && (
          <header className="fw2-nt-head">
            <h2 className="fw2-nt-title">新建任务</h2>
            <div className="fw2-nt-seg" role="tablist" aria-label="新建任务方式">
              <button
                type="button"
                role="tab"
                aria-selected={false}
                onClick={() => switchTopTab('custom')}
              >
                自定义采集
              </button>
              <button
                type="button"
                role="tab"
                aria-selected
                className="is-active"
                onClick={() => switchTopTab('templates')}
              >
                模板任务
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={false}
                onClick={() => switchTopTab('import')}
              >
                导入任务
              </button>
            </div>
          </header>
        )}

        {topTab === 'custom' && (
          <>
            {urlSource === 'manual' && (
              <section
                className="fw2-nt-card fw2-nt-card-custom fw2-nt-card-home"
                data-source="manual"
                aria-label="自定义采集配置"
              >
                <div className="fw2-nt-home-main">
                  <textarea
                    ref={manualRef}
                    className="fw2-nt-url-area fw2-nt-home-input"
                    aria-label="自定义采集起始网址输入框"
                    placeholder="输入或粘贴目标网址，每行一条..."
                    value={manualText}
                    spellCheck={false}
                    onChange={event => {
                      setManualText(event.target.value)
                      setErrorText('')
                    }}
                  />
                  <div className="fw2-nt-home-bar">
                    <div className="fw2-nt-home-tools" role="group" aria-label="网址来源">
                      {URL_SOURCES.filter(source => source.kind !== 'manual').map(({ kind, label, Icon }) => (
                        <button
                          key={kind}
                          type="button"
                          className="fw2-nt-home-tool"
                          onClick={() => switchSource(kind)}
                        >
                          <Icon size={20} strokeWidth={1.55} aria-hidden="true" />
                          <span>{label}</span>
                        </button>
                      ))}
                    </div>
                    <span className="fw2-nt-count fw2-nt-home-count">{urlCount.toLocaleString('en-US')} / 10,000</span>
                  </div>
                </div>
                {renderFooter({
                  label: '创建任务',
                  onPrimary: handleStart,
                  busy: creatingTask,
                  disabled: customPrimaryDisabled,
                  showTemplateChip: true,
                  embedded: true,
                })}
              </section>
            )}

            {urlSource !== 'manual' && (
              <section
                className="fw2-nt-subcard"
                data-source={urlSource}
                aria-label="自定义采集配置"
              >
                {renderSubHeader(
                  urlSource === 'file' ? '文件导入' : urlSource === 'task' ? '从任务导入' : '批量生成'
                )}

              {urlSource === 'file' && (
                <div className="fw2-nt-subbody fw2-nt-subbody-file">
                  <input
                    ref={fileInputRef}
                    className="fw2-nt-sr"
                    type="file"
                    accept=".txt,.csv,.tsv,.xlsx"
                    aria-label="上传网址文件"
                    onChange={event => {
                      const file = event.currentTarget.files?.[0]
                      event.currentTarget.value = ''
                      selectUrlFile(file)
                    }}
                  />
                  {!filePending ? (
                    <div className="fw2-nt-file-empty">
                      <button
                        type="button"
                        className="fw2-nt-dropzone fw2-nt-subdropzone"
                        aria-label="上传网址文件"
                        onClick={() => fileInputRef.current?.click()}
                        onDragOver={event => event.preventDefault()}
                        onDrop={event => {
                          event.preventDefault()
                          selectUrlFile(event.dataTransfer.files?.[0])
                        }}
                      >
                        <Upload size={30} strokeWidth={1.35} aria-hidden="true" />
                        <span className="fw2-nt-drop-title">拖拽文件到此处，或点击选择文件</span>
                        <span className="fw2-nt-drop-sub">支持 TXT、CSV、TSV、XLSX，自动按列提取目标网址</span>
                      </button>
                      <button type="button" className="fw2-nt-sub-link" onClick={downloadSampleFile}>
                        <Download size={14} strokeWidth={1.8} aria-hidden="true" />
                        下载示例模板
                      </button>
                    </div>
                  ) : (
                    <>
                      <div className="fw2-nt-filebar">
                        <span className="fw2-nt-xls" aria-hidden="true">X</span>
                        <strong className="fw2-nt-filename">{urlFileName || filePending.name}</strong>
                        <button
                          type="button"
                          className="fw2-nt-subbtn-sm"
                          onClick={() => fileInputRef.current?.click()}
                        >
                          更换文件
                        </button>
                      </div>
                      <UrlFilePreview
                        file={filePending}
                        skipHeader={fileSkipHeader}
                        autoDedupe={fileAutoDedupe}
                        onSkipHeaderChange={setFileSkipHeader}
                        onAutoDedupeChange={setFileAutoDedupe}
                        onValuesChange={handleFileValuesChange}
                        onBusyChange={handleFileBusyChange}
                        onErrorChange={handleFileErrorChange}
                      />
                    </>
                  )}
                  {fileError && <p className="fw2-nt-sub-inline-error" role="alert">{fileError}</p>}
                </div>
              )}

              {urlSource === 'task' && (
                <div className="fw2-nt-subbody fw2-nt-subbody-task">
                  <div className="fw2-nt-task-select">
                    <RecentSiteIcon
                      host={selectedSourceTask ? taskHost(selectedSourceTask) : ''}
                      name={selectedSourceTask?.name ?? '任务'}
                    />
                    <select
                      aria-label="选择来源任务"
                      value={selectedSourceTask?.id ?? ''}
                      disabled={tasks.length === 0}
                      title={selectedSourceTask ? `${selectedSourceTask.group} · ${selectedSourceTask.urls.length} 条` : undefined}
                      onChange={event => {
                        setSourceTaskId(event.target.value)
                        setReuseFor(null)
                        setErrorText('')
                      }}
                    >
                      {tasks.length === 0 && <option value="">暂无可选任务</option>}
                      {tasks.map(task => (
                        <option key={task.id} value={task.id}>{task.name}</option>
                      ))}
                    </select>
                    <ChevronDown size={20} strokeWidth={1.8} aria-hidden="true" />
                  </div>

                  <div className="fw2-nt-subfields">
                    <span className="fw2-nt-subfields-label">提取字段</span>
                    <div className="fw2-nt-subchips" role="group" aria-label="提取网址字段">
                      <button type="button" className="fw2-nt-subchip is-active" aria-pressed="true">
                        <Check size={15} strokeWidth={2.1} aria-hidden="true" />
                        起始网址
                      </button>
                      <button
                        type="button"
                        className="fw2-nt-subchip"
                        aria-pressed="false"
                        disabled
                        title="当前仅支持从任务导入起始网址"
                      >
                        普通字段
                      </button>
                    </div>
                  </div>

                  <ul className="fw2-nt-suburl-list" aria-label="数据预览">
                    {taskResult.urls.length === 0 ? (
                      <li className="fw2-nt-suburl-empty">
                        {taskResult.error || '选择已有任务后，这里会显示即将导入的网址预览。'}
                      </li>
                    ) : taskResult.urls.slice(0, 3).map((url, index) => (
                      <li key={`${url}-${index}`} className="fw2-nt-suburl-row">
                        <span className="fw2-nt-suburl-no">{index + 1}</span>
                        <span className="fw2-nt-suburl-text">{url}</span>
                      </li>
                    ))}
                  </ul>

                  <div className="fw2-nt-task-checks">
                    <label className="fw2-nt-check-label">
                      <input
                        type="checkbox"
                        aria-label="同时复用普通字段"
                        disabled={!proposal}
                        checked={!!selectedSourceTask && reuseFor === selectionToken && !!proposal}
                        onChange={event => setReuseFor(event.target.checked ? selectionToken : null)}
                      />
                      复用普通字段
                    </label>
                    <label className="fw2-nt-check-label">
                      <input
                        type="checkbox"
                        aria-label="仅同步增量新数据"
                        checked={taskIncremental}
                        onChange={event => setTaskIncremental(event.target.checked)}
                      />
                      仅同步增量
                    </label>
                  </div>
                  {proposal && selectedSourceTask && reuseFor === selectionToken && (
                    <small className="fw2-nt-subhint">
                      {proposal.names.join('、')}
                      {proposal.skipped ? `（已略过 ${proposal.skipped} 个不支持的字段）` : ''}
                    </small>
                  )}
                </div>
              )}

              {urlSource === 'batch' && (
                <div className="fw2-nt-subbody fw2-nt-subbody-batch">
                  <label className="fw2-nt-sr" htmlFor="fw2-nt-batch-template">网址模板</label>
                  <div className="fw2-nt-template-row">
                    <div className="fw2-nt-batch-fieldwrap">
                      <div className="fw2-nt-batch-mirror" aria-hidden="true">
                        {batchTemplate
                          ? renderBatchTemplateText(batchTemplate)
                          : <span className="fw2-nt-batch-placeholder">https://example.com/news?page={'{页码}'}</span>}
                      </div>
                      <input
                        ref={batchInputRef}
                        id="fw2-nt-batch-template"
                        className="fw2-nt-batch-field"
                        aria-label="批量生成网址模板"
                        placeholder="https://example.com/news?page={页码}"
                        value={batchTemplate}
                        spellCheck={false}
                        onChange={event => {
                          setBatchTemplate(event.target.value)
                          setErrorText('')
                        }}
                      />
                    </div>
                    <button type="button" className="fw2-nt-insert" onClick={insertBatchParam}>
                      <Plus size={16} strokeWidth={1.9} aria-hidden="true" />
                      插入参数
                    </button>
                  </div>

                  <label className="fw2-nt-sr" htmlFor="fw2-nt-batch-kinds">参数规则</label>
                  <div id="fw2-nt-batch-kinds" className="fw2-nt-rule-row">
                    <div className="fw2-nt-kinds" role="group" aria-label="参数规则">
                      <button
                        type="button"
                        className={batchKind === 'number' ? 'is-active' : ''}
                        aria-pressed={batchKind === 'number'}
                        onClick={() => setBatchKind('number')}
                      >
                        数字递增
                      </button>
                      <button
                        type="button"
                        className={batchKind === 'date' ? 'is-active' : ''}
                        aria-pressed={batchKind === 'date'}
                        onClick={() => setBatchKind('date')}
                      >
                        日期范围
                      </button>
                      <button
                        type="button"
                        className={batchKind === 'list' ? 'is-active' : ''}
                        aria-pressed={batchKind === 'list'}
                        onClick={() => setBatchKind('list')}
                      >
                        词表替换
                      </button>
                    </div>

                    {batchKind === 'number' && (
                      <div className="fw2-nt-rule-fields">
                        <label className="fw2-nt-numfield">
                          <span>起始</span>
                          <input aria-label="起始值" inputMode="numeric" value={batchStart} onChange={event => setBatchStart(event.target.value)} />
                        </label>
                        <label className="fw2-nt-numfield">
                          <span>结束</span>
                          <input aria-label="结束值" inputMode="numeric" value={batchEnd} onChange={event => setBatchEnd(event.target.value)} />
                        </label>
                        <label className="fw2-nt-numfield">
                          <span>步长</span>
                          <input aria-label="步长" inputMode="numeric" value={batchStep} onChange={event => setBatchStep(event.target.value)} />
                        </label>
                      </div>
                    )}

                    {batchKind === 'date' && (
                      <div className="fw2-nt-rule-fields">
                        <label className="fw2-nt-numfield">
                          <span>起始</span>
                          <input aria-label="起始日期" type="date" value={batchStartDate} onChange={event => setBatchStartDate(event.target.value)} />
                        </label>
                        <label className="fw2-nt-numfield">
                          <span>结束</span>
                          <input aria-label="结束日期" type="date" value={batchEndDate} onChange={event => setBatchEndDate(event.target.value)} />
                        </label>
                        <label className="fw2-nt-numfield">
                          <span>步长</span>
                          <input aria-label="日期步长" inputMode="numeric" value={batchDateStep} onChange={event => setBatchDateStep(event.target.value)} />
                        </label>
                      </div>
                    )}

                    {batchKind === 'list' && (
                      <div className="fw2-nt-rule-fields is-list">
                        <TableColumnImport
                          mode="parameter"
                          onPending={setBatchImportPending}
                          onApply={values => {
                            setBatchListText(values.join('\n'))
                            setBatchListImported(true)
                            setErrorText('')
                          }}
                        />
                        <label className="fw2-nt-numfield fw2-nt-numfield-wide">
                          <span>词表</span>
                          <textarea
                            aria-label="替换词表"
                            className="fw2-nt-text-input"
                            rows={2}
                            placeholder="每行一个值，或逗号分隔，如 tech, design"
                            value={batchListText}
                            onChange={event => {
                              setBatchListText(event.target.value)
                              setBatchListImported(false)
                            }}
                          />
                        </label>
                      </div>
                    )}
                  </div>

                  <div className="fw2-nt-batch-preview" aria-label="批量生成网址预览">
                    {!batchPreview.ok || sourceResult.urls.length === 0 ? (
                      <span className="fw2-nt-preview-empty">{batchPreview.error || sourceResult.error}</span>
                    ) : (
                      <>
                        <div className="fw2-nt-batch-line">
                          {renderBatchUrl(batchPreview.values[0] ?? '', batchTemplate)}
                        </div>
                        {batchPreview.values.length > 2 && (
                          <div className="fw2-nt-batch-line fw2-nt-batch-ellipsis">...</div>
                        )}
                        {batchPreview.values.length > 1 && (
                          <div className="fw2-nt-batch-line">
                            {renderBatchUrl(batchPreview.values[batchPreview.values.length - 1] ?? '', batchTemplate)}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </div>
              )}
            {urlSource === 'file' && renderSubFooter({
                  summary: fileSummary,
                  label: filePrimaryLabel,
                  busyLabel: '正在导入…',
                  onPrimary: handleStart,
                  busy: creatingTask,
                  disabled: customPrimaryDisabled,
                })}
                {urlSource === 'task' && renderSubFooter({
                  summary: taskSummary,
                  label: taskPrimaryLabel,
                  busyLabel: '正在导入…',
                  onPrimary: handleStart,
                  busy: creatingTask,
                  disabled: customPrimaryDisabled,
                })}
                {urlSource === 'batch' && renderSubFooter({
                  summary: batchPreview.ok && batchUrlCount > 0
                    ? `预计生成 ${batchUrlCount.toLocaleString('en-US')} 条网址`
                    : '尚未生成有效网址',
                  label: batchPrimaryLabel,
                  busyLabel: '正在生成…',
                  onPrimary: handleStart,
                  busy: creatingTask,
                  disabled: customPrimaryDisabled,
                })}
              </section>
            )}

            {urlSource === 'manual' && (
            <section className="fw2-nt-recent" aria-label="最近任务">
              <div className="fw2-nt-recent-head">
                <h3 className="fw2-nt-recent-title">最近任务</h3>
                <button
                  type="button"
                  className="fw2-nt-recent-all"
                  onClick={() => onViewAllTasks?.()}
                >
                  <span>查看全部</span>
                  <ChevronRight size={18} strokeWidth={1.7} aria-hidden="true" />
                </button>
              </div>
              {recentTasks.length === 0 ? (
                <p className="fw2-nt-recent-empty">暂无最近任务</p>
              ) : (
                <ul className="fw2-nt-recent-list">
                  {recentTasks.map(task => {
                    const host = taskHost(task)
                    const timeLabel = relativeTimeLabel(task.lastRunAt ?? task.updatedAt ?? task.createdAt)
                    const menuOpen = openRecentMenuId === task.id
                    const menuId = `fw2-nt-recent-menu-${encodeURIComponent(task.id)}`
                    return (
                      <li key={task.id} className="fw2-nt-recent-row">
                        <button
                          type="button"
                          className="fw2-nt-recent-main"
                          onClick={() => onOpenRecentTask?.(task)}
                        >
                          <RecentSiteIcon host={host} name={task.name} />
                          <span className="fw2-nt-recent-copy">
                            <strong className="fw2-nt-recent-name">{task.name}</strong>
                            <span className="fw2-nt-recent-host">{host || '本地任务'}</span>
                          </span>
                          <span className="fw2-nt-recent-time">{timeLabel}</span>
                        </button>
                        <button
                          type="button"
                          ref={node => {
                            if (node) recentTriggerRefs.current.set(task.id, node)
                            else recentTriggerRefs.current.delete(task.id)
                          }}
                          className="fw2-nt-recent-more"
                          aria-label={`${task.name} 更多操作`}
                          aria-haspopup="menu"
                          aria-expanded={menuOpen}
                          aria-controls={menuOpen ? menuId : undefined}
                          onClick={() => {
                            pendingRecentFocus.current = null
                            setOpenRecentMenuId(current => current === task.id ? null : task.id)
                          }}
                          onKeyDown={event => handleRecentTriggerKeyDown(event, task.id, menuOpen)}
                          onBlur={event => {
                            if (!menuOpen) return
                            const next = event.relatedTarget
                            if (next instanceof Node && (event.currentTarget.contains(next) || recentMenuRef.current?.contains(next))) return
                            pendingRecentFocus.current = null
                            setOpenRecentMenuId(null)
                          }}
                        >
                          <MoreHorizontal size={20} strokeWidth={1.8} aria-hidden="true" />
                        </button>
                        {menuOpen && (
                          <div
                            ref={recentMenuRef}
                            id={menuId}
                            className="fw2-nt-recent-menu"
                            role="menu"
                            aria-label={`${task.name} 操作菜单`}
                            data-place="down"
                            onKeyDown={event => handleRecentMenuKeyDown(event, task.id)}
                            onBlur={event => {
                              const next = event.relatedTarget
                              if (next instanceof Node && (event.currentTarget.contains(next) || recentTriggerRefs.current.get(task.id)?.contains(next))) return
                              pendingRecentFocus.current = null
                              setOpenRecentMenuId(null)
                            }}
                          >
                            <button
                              type="button"
                              role="menuitem"
                              className="fw2-nt-recent-menuitem"
                              onClick={() => {
                                pendingRecentFocus.current = null
                                setOpenRecentMenuId(null)
                                onOpenRecentTask?.(task)
                              }}
                            >
                              打开任务
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              className="fw2-nt-recent-menuitem"
                              onClick={() => {
                                pendingRecentFocus.current = null
                                setOpenRecentMenuId(null)
                                onLocateRecentTask?.(task.id)
                              }}
                            >
                              在任务中心定位
                            </button>
                          </div>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>
            )}
          </>
        )}

        {topTab === 'templates' && (
          <TemplateCenterView
            embedded
            templates={templates ?? M3_TEMPLATE_CATALOG}
            taskLib={taskLib}
            onUseTemplate={async (tpl, values, group) => {
              if (onUseTemplate) {
                await onUseTemplate(tpl, values, group)
                return
              }
              const builtDoc = await instantiateTemplate(undefined, tpl, values)
              const targetUrl = (values.url || values.targetUrl || builtDoc.root.url || tpl.sampleUrl || '').trim()
              await onCreateCustomTask({
                name: tpl.name,
                group,
                urls: [targetUrl],
                urlSource: 'manual',
                baseDoc: builtDoc,
              })
            }}
            onToggleTemplateFavorite={onToggleTemplateFavorite ?? (async () => {})}
            onSaveTaskAsTemplate={onSaveTaskAsTemplate}
            onSaveCustomTemplate={onSaveCustomTemplate}
            onOpenNewTask={() => switchTopTab('custom')}
          />
        )}

        {topTab === 'import' && (
          <section className="fw2-nt-subcard fw2-nt-subcard-import" aria-label="导入字段模板">
            <input
              ref={importInputRef}
              className="fw2-nt-sr"
              type="file"
              accept=".json"
              aria-label="选择任务配置文件"
              onChange={event => {
                const file = event.currentTarget.files?.[0]
                event.currentTarget.value = ''
                void loadImportFile(file)
              }}
            />
            {renderSubHeader(
              '导入字段模板',
              <button
                type="button"
                className="fw2-nt-subhead-btn"
                disabled={importBusy}
                onClick={() => importInputRef.current?.click()}
              >
                <Upload size={18} strokeWidth={1.8} aria-hidden="true" />
                上传 JSON
              </button>
            )}
            <div className="fw2-nt-subbody fw2-nt-subbody-import">
              <div className="fw2-nt-import-tabs" role="tablist" aria-label="本地模板">
                <span className="fw2-nt-import-tabs-label">本地模板</span>
                {LOCAL_FIELD_TEMPLATES.map(template => {
                  const active = !importFile && importTemplateId === template.id
                  return (
                    <button
                      key={template.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      className={active ? 'fw2-nt-import-tab is-active' : 'fw2-nt-import-tab'}
                      onClick={() => selectLocalTemplate(template)}
                    >
                      {active && <Check size={15} strokeWidth={2.1} aria-hidden="true" />}
                      {template.label}
                    </button>
                  )
                })}
              </div>

              {importFile && (
                <div className="fw2-nt-import-uploaded">
                  <FileText size={15} strokeWidth={1.7} aria-hidden="true" />
                  已读取 {formatImportFileName(importFile.name)} · {importFile.fields} 个字段
                </div>
              )}
              {importError && <p className="fw2-nt-sub-inline-error" role="alert">{importError}</p>}

              <div className="fw2-nt-fields-table" role="table" aria-label="字段模板字段列表">
                <div className="fw2-nt-fields-row fw2-nt-fields-headrow" role="row">
                  <span role="columnheader">字段名称</span>
                  <span role="columnheader">字段标识</span>
                  <span role="columnheader">字段类型</span>
                </div>
                {importDraftFields.map((field, index) => (
                  <div key={`${field.name}-${index}`} className="fw2-nt-fields-row" role="row">
                    <span className="fw2-nt-fields-name" role="cell">{field.name}</span>
                    <span className="fw2-nt-fields-id" role="cell">{field.selector}</span>
                    <span className="fw2-nt-fields-type" role="cell">
                      <select
                        aria-label={`字段类型 ${field.name}`}
                        value={field.displayType}
                        onChange={event => changeImportFieldType(index, event.target.value as FieldDisplayType)}
                      >
                        {FIELD_DISPLAY_TYPES.map(type => <option key={type} value={type}>{type}</option>)}
                      </select>
                      <ChevronDown size={15} strokeWidth={1.8} aria-hidden="true" />
                    </span>
                  </div>
                ))}
                {importDraftFields.length === 0 && <div className="fw2-nt-fields-empty">暂无字段</div>}
              </div>

              {shelfHost && (
                <div className="fw2-nt-import-shelf">
                  <PublicTemplateShelf
                    host={shelfHost}
                    choose={(raw, name, count) => {
                      importSequence.current++
                      setImportBusy(false)
                      setTemplateBlocked(false)
                      setImportError('')
                      setImportFile({ name, fields: count, raw })
                      setImportTemplateId('')
                      try {
                        setImportDraftFields(viewFieldsFromPortable(importFields(raw)))
                      } catch (error) {
                        setImportDraftFields([])
                        setImportError((error as Error).message || '字段模板无效。')
                      }
                    }}
                  />
                </div>
              )}
            </div>
            {renderSubFooter({
              summary: `已选 ${importDraftFields.length} 个字段`,
              label: '导入模板',
              busyLabel: '正在导入…',
              onPrimary: handleConfirmImport,
              busy: importBusy,
              disabled: importDraftFields.length === 0 || templateBlocked,
            })}
          </section>
        )}

        {visibleError && <p className="fw2-nt-error" role="alert">{visibleError}</p>}
      </div>
    </div>
  )
}