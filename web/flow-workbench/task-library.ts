import { checkSafeUrl, defaultFlowDoc, validateDocV2 } from './dsl'
import type { ActionNode, FlowSample, StoreLike, WorkflowDocV2 } from './dsl'

export type UrlSourceKind = 'manual' | 'file' | 'task' | 'batch'

export type TaskConflictPolicy = 'rename' | 'overwrite' | 'append'

export type NotificationRuleItem = {
  id: string
  event: string
  channel: string
  enabled: boolean
}

export type FlowTaskSettings = {
  scheduleEnabled: boolean
  scheduleMinutes: number
  scheduleAnchorUtc?: string
  scheduleSummary?: string
  cloudScheduleSummary?: string
  autoExportEnabled: boolean
  autoExportFormat: 'Csv' | 'Json' | 'Jsonl' | 'Html' | 'Markdown' | 'Xlsx' | 'Xml' | 'Sqlite'
  autoExportLocalSummary?: string
  autoExportDbSummary?: string
  autoBackupToCloud?: boolean
  filenameTemplate: string
  conflictPolicy: TaskConflictPolicy
  exportEmptyFile: boolean
  // Tab 3: 采集设置（PRD 5.3 默认值）
  cloudNoSplit?: boolean
  disableImages?: boolean
  blockAds?: boolean
  autoSkipInvalidClick?: boolean
  openBuiltInBrowserOnRun?: boolean
  cloudErrorScreenshot?: boolean
  closeWindowOnComplete?: boolean
  popupOnLoginOrCaptcha?: boolean
  userAgent?: string
  customUserAgents?: string[]
  cloudIpRegion?: string
  // Tab 4: 智能防封
  useProxy?: boolean
  rotateUa?: boolean
  clearCookiesPeriodically?: boolean
  stealthMode?: boolean
  detectCloudflare?: boolean
  httpImpersonate?: boolean
  autoThrottle?: boolean
  responseCache?: boolean
  queueCheckpoint?: boolean
  networkRecord?: boolean
  // Tab 5: 下载设置
  downloadDir: string
  downloadMode: 'ask' | 'always' | 'never'
  // Tab 6: 预警通知
  notifyOnError: boolean
  notificationRules?: NotificationRuleItem[]
}

export type FlowTaskRecord = {
  id: string
  name: string
  group: string
  urls: string[]
  urlSource: UrlSourceKind
  doc: WorkflowDocV2
  settings: FlowTaskSettings
  createdAt: string
  updatedAt: string
  /** 最近一次运行状态（来自 SQLite runs 表，仅 bootstrap 水合后有值）。 */
  lastRunStatus?: string | null
  /** 最近一次运行抓取条数。 */
  lastRunCount?: number | null
  /** 最近一次运行结束时间。 */
  lastRunAt?: string | null
  /** 历史运行聚合：总次数 / 成功次数 / 累计抓取条数。 */
  totalRuns?: number
  okRuns?: number
  totalCaptured?: number
}

export type FlowTaskLibrary = {
  version: 1
  groups: string[]
  tasks: FlowTaskRecord[]
  activeTaskId: string | null
}

export type BatchUrlSpec =
  | {
      mode: 'number'
      template: string
      start: number
      end: number
      step?: number
      padWidth?: number
    }
  | {
      mode: 'letter'
      template: string
      startChar: string
      endChar: string
    }
  | {
      mode: 'date'
      template: string
      startDate: string
      endDate: string
      stepDays?: number
    }

export const TASK_LIBRARY_KEY = 'cc-scrapy.flow-v2.task-library'
export const TASK_TRASH_KEY = 'cc-scrapy.flow-v2.task-trash'
export const TASK_LIBRARY_EMPTY_KEY = 'cc-scrapy.flow-v2.task-library-empty'
export const TASK_TRASH_CHANGED_EVENT = 'opensilk:task-trash-changed'
export const TASK_TRASH_RESTORED_EVENT = 'opensilk:task-trash-restored'
export const TASK_TRASH_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const TASK_TRASH_LIMIT = 200
export const DEFAULT_TASK_GROUP = '默认任务组'

export type TaskTrashEntry = {
  task: FlowTaskRecord
  originalIndex: number
  deletedAt: string
  deletedAtMs: number
  batchId: string
}

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

export function defaultTaskSettings(): FlowTaskSettings {
  return {
    scheduleEnabled: false,
    scheduleMinutes: 15,
    scheduleSummary: '未设置',
    cloudScheduleSummary: '未设置',
    autoExportEnabled: false,
    autoExportFormat: 'Xlsx',
    autoExportLocalSummary: '未设置',
    autoExportDbSummary: '未设置',
    autoBackupToCloud: false,
    filenameTemplate: '{task}_{date}',
    conflictPolicy: 'rename',
    exportEmptyFile: false,
    cloudNoSplit: false,
    disableImages: false,
    blockAds: false,
    autoSkipInvalidClick: true,
    openBuiltInBrowserOnRun: false,
    cloudErrorScreenshot: false,
    closeWindowOnComplete: false,
    popupOnLoginOrCaptcha: true,
    userAgent: DEFAULT_USER_AGENT,
    customUserAgents: [],
    cloudIpRegion: '默认节点',
    useProxy: false,
    rotateUa: false,
    clearCookiesPeriodically: false,
    stealthMode: true,
    detectCloudflare: true,
    httpImpersonate: true,
    autoThrottle: true,
    responseCache: false,
    queueCheckpoint: true,
    networkRecord: true,
    downloadDir: 'D:\\OpenSilk下载',
    downloadMode: 'ask',
    notifyOnError: true,
    notificationRules: [],
  }
}

function nowIso(): string {
  return new Date().toISOString().slice(0, 19).replace('T', ' ')
}

function genId(prefix: string): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 10)
      : Math.random().toString(36).slice(2, 12)
  return `${prefix}_${rand}`
}

export function parseManualUrls(raw: string, maxUrls = 10000): string[] {
  const cleaned = raw.replace(/^\uFEFF/, '')
  const lines = cleaned
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
  if (lines.length === 0) {
    throw new Error('请至少输入 1 条有效 HTTP(S) 网址。')
  }
  if (lines.length > maxUrls) {
    throw new Error(`单次最多导入 ${maxUrls} 条网址（当前 ${lines.length} 条）。`)
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    let href: string
    try {
      href = checkSafeUrl(line).href
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      throw new Error(`第 ${i + 1} 行网址无效：${msg}`)
    }
    if (!seen.has(href)) {
      seen.add(href)
      out.push(href)
    }
  }
  return out
}

export function parseImportedUrlFile(text: string, maxUrls = 10000): string[] {
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
  if (lines.length === 0) {
    throw new Error('导入文件内容为空，请提供每行一个网址的 TXT 或 CSV 文件。')
  }
  const firstCell = (line: string): string => {
    if (line.startsWith('"')) {
      const end = line.indexOf('"', 1)
      if (end > 0) return line.slice(1, end).replace(/""/g, '"').trim()
    }
    const comma = line.indexOf(',')
    return (comma >= 0 ? line.slice(0, comma) : line).replace(/^"|"$/g, '').trim()
  }
  const cells = lines.map(firstCell).filter(Boolean)
  if (cells.length > 0 && /^(?:url|urls|link|href|网址|链接)$/i.test(cells[0]!)) {
    cells.shift()
  }
  if (cells.length === 0) {
    throw new Error('文件中未找到有效网址行。')
  }
  return parseManualUrls(cells.join('\n'), maxUrls)
}

export function importUrlsFromTask(task: FlowTaskRecord): string[] {
  if (!task.urls.length) {
    throw new Error(`任务「${task.name}」不包含可导入的网址。`)
  }
  return parseManualUrls(task.urls.join('\n'))
}

export function generateBatchUrls(spec: BatchUrlSpec, maxUrls = 500): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const pushUrl = (candidate: string) => {
    const href = checkSafeUrl(candidate).href
    if (!seen.has(href)) {
      seen.add(href)
      out.push(href)
    }
  }

  if (spec.mode === 'number') {
    if (!spec.template.includes('{n}')) {
      throw new Error('数字批量模板必须包含 {n} 占位符，例如 https://example.invalid/page-{n}.html')
    }
    const step = Math.trunc(spec.step ?? 1)
    if (!Number.isFinite(spec.start) || !Number.isFinite(spec.end) || step <= 0) {
      throw new Error('起止数字与步长必须为有效正整数。')
    }
    if (spec.end < spec.start) {
      throw new Error('结束值不能小于起始值。')
    }
    const count = Math.floor((spec.end - spec.start) / step) + 1
    if (count > maxUrls) {
      throw new Error(`单次批量生成最多 ${maxUrls} 条（当前将生成 ${count} 条）。`)
    }
    const pad = Math.max(0, Math.min(8, Math.trunc(spec.padWidth ?? 0)))
    for (let n = spec.start; n <= spec.end; n += step) {
      const token = pad > 0 ? String(n).padStart(pad, '0') : String(n)
      pushUrl(spec.template.replaceAll('{n}', token))
    }
    return out
  }

  if (spec.mode === 'letter') {
    if (!spec.template.includes('{a}')) {
      throw new Error('字母批量模板必须包含 {a} 占位符，例如 https://example.invalid/index-{a}.html')
    }
    const s = spec.startChar.trim()
    const e = spec.endChar.trim()
    if (!/^[a-zA-Z]$/.test(s) || !/^[a-zA-Z]$/.test(e)) {
      throw new Error('起始与结束字符必须为单个英文字母 (a-z 或 A-Z)。')
    }
    const sCode = s.charCodeAt(0)
    const eCode = e.charCodeAt(0)
    const sameCase = (s >= 'a' && e >= 'a') || (s <= 'Z' && e <= 'Z')
    if (!sameCase || eCode < sCode) {
      throw new Error('起止字母需同为大写或小写，且结束字母不能早于起始字母。')
    }
    for (let c = sCode; c <= eCode; c++) {
      pushUrl(spec.template.replaceAll('{a}', String.fromCharCode(c)))
    }
    return out
  }

  if (!spec.template.includes('{date}')) {
    throw new Error('日期批量模板必须包含 {date} 占位符，例如 https://example.invalid/news/{date}')
  }
  const startMs = Date.parse(`${spec.startDate}T00:00:00Z`)
  const endMs = Date.parse(`${spec.endDate}T00:00:00Z`)
  const stepDays = Math.trunc(spec.stepDays ?? 1)
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || stepDays <= 0) {
    throw new Error('请输入有效的 YYYY-MM-DD 起止日期与正整数间隔天数。')
  }
  if (endMs < startMs) {
    throw new Error('结束日期不能早于起始日期。')
  }
  const dayMs = 86_400_000
  const count = Math.floor((endMs - startMs) / (stepDays * dayMs)) + 1
  if (count > maxUrls) {
    throw new Error(`单次日期批量生成最多 ${maxUrls} 条（当前将生成 ${count} 条）。`)
  }
  for (let ms = startMs; ms <= endMs; ms += stepDays * dayMs) {
    const token = new Date(ms).toISOString().slice(0, 10)
    pushUrl(spec.template.replaceAll('{date}', token))
  }
  return out
}

export function defaultTaskLibrary(seedDoc: WorkflowDocV2 = defaultFlowDoc): FlowTaskLibrary {
  const now = nowIso()
  const seed: FlowTaskRecord = {
    id: 'task_default_books',
    name: seedDoc.name,
    group: DEFAULT_TASK_GROUP,
    urls: [seedDoc.root.url],
    urlSource: 'manual',
    doc: structuredClone(seedDoc),
    settings: defaultTaskSettings(),
    createdAt: now,
    updatedAt: now,
  }
  return {
    version: 1,
    groups: [DEFAULT_TASK_GROUP],
    tasks: [seed],
    activeTaskId: seed.id,
  }
}

export function loadTaskLibrary(
  store: StoreLike,
  fallbackDoc: WorkflowDocV2 = defaultFlowDoc,
  key = TASK_LIBRARY_KEY
): FlowTaskLibrary {
  const raw = store.getItem(key)
  if (!raw) return defaultTaskLibrary(fallbackDoc)
  try {
    const parsed = JSON.parse(raw) as Partial<FlowTaskLibrary>
    if (parsed.version !== 1 || !Array.isArray(parsed.tasks)) {
      return defaultTaskLibrary(fallbackDoc)
    }
    const groups = Array.isArray(parsed.groups) && parsed.groups.length > 0
      ? [...new Set([DEFAULT_TASK_GROUP, ...parsed.groups.filter((g): g is string => typeof g === 'string' && g.trim().length > 0)])]
      : [DEFAULT_TASK_GROUP]
    const tasks: FlowTaskRecord[] = []
    for (const t of parsed.tasks) {
      if (!t || typeof t !== 'object' || !t.id || !t.doc) continue
      try {
        const checkedDoc = validateDocV2(t.doc, { allowIncomplete: true })
        tasks.push({
          id: String(t.id),
          name: String(t.name || checkedDoc.name).slice(0, 80),
          group: groups.includes(String(t.group)) ? String(t.group) : DEFAULT_TASK_GROUP,
          urls: Array.isArray(t.urls) && t.urls.length > 0 ? t.urls.map(String) : [checkedDoc.root.url],
          urlSource: t.urlSource ?? 'manual',
          doc: checkedDoc,
          settings: { ...defaultTaskSettings(), ...(t.settings ?? {}) },
          createdAt: String(t.createdAt || nowIso()),
          updatedAt: String(t.updatedAt || nowIso()),
        })
      } catch {
        // skip corrupted task entry
      }
    }
    if (tasks.length === 0) return defaultTaskLibrary(fallbackDoc)
    const activeTaskId =
      parsed.activeTaskId && tasks.some(t => t.id === parsed.activeTaskId)
        ? parsed.activeTaskId
        : tasks[0]!.id
    return { version: 1, groups, tasks, activeTaskId }
  } catch {
    return defaultTaskLibrary(fallbackDoc)
  }
}

export function saveTaskLibrary(
  store: StoreLike,
  lib: FlowTaskLibrary,
  key = TASK_LIBRARY_KEY
): FlowTaskLibrary {
  store.setItem(key, JSON.stringify(lib))
  return lib
}

export function addTaskGroup(lib: FlowTaskLibrary, name: string): FlowTaskLibrary {
  const clean = name.trim().slice(0, 40)
  if (!clean) throw new Error('任务组名称不能为空。')
  if (lib.groups.includes(clean)) throw new Error(`任务组「${clean}」已存在。`)
  return { ...lib, groups: [...lib.groups, clean] }
}


export function createTaskInLibrary(
  lib: FlowTaskLibrary,
  input: {
    name?: string
    group?: string
    urls: string[]
    urlSource: UrlSourceKind
    baseDoc?: WorkflowDocV2
  }
): { library: FlowTaskLibrary; task: FlowTaskRecord } {
  const urls = parseManualUrls(input.urls.join('\n'))
  const primaryUrl = urls[0]!
  const hostName = new URL(primaryUrl).hostname || '新采集任务'
  const taskName = (input.name?.trim() || `${hostName} 采集任务`).slice(0, 80)
  const group = input.group?.trim() || DEFAULT_TASK_GROUP
  const groups = lib.groups.includes(group) ? lib.groups : [...lib.groups, group]

  const templateDoc = structuredClone(input.baseDoc ?? defaultFlowDoc)
  templateDoc.name = taskName
  templateDoc.root.url = primaryUrl
  const checkedDoc = validateDocV2(templateDoc, { allowIncomplete: true })

  const now = nowIso()
  const task: FlowTaskRecord = {
    id: genId('task'),
    name: taskName,
    group,
    urls,
    urlSource: input.urlSource,
    doc: checkedDoc,
    settings: defaultTaskSettings(),
    createdAt: now,
    updatedAt: now,
  }
  return {
    task,
    library: {
      ...lib,
      groups,
      tasks: [task, ...lib.tasks],
      activeTaskId: task.id,
    },
  }
}

export function updateTaskInLibrary(
  lib: FlowTaskLibrary,
  taskId: string,
  patch: Partial<Pick<FlowTaskRecord,
    | 'name' | 'group' | 'urls' | 'doc' | 'settings'
    | 'lastRunStatus' | 'lastRunCount' | 'lastRunAt' | 'totalRuns' | 'okRuns' | 'totalCaptured'>>
): FlowTaskLibrary {
  const now = nowIso()
  return {
    ...lib,
    tasks: lib.tasks.map(t => {
      if (t.id !== taskId) return t
      const nextDoc = patch.doc ? validateDocV2(patch.doc, { allowIncomplete: true }) : t.doc
      return {
        ...t,
        ...patch,
        name: (patch.name ?? nextDoc.name ?? t.name).trim().slice(0, 80) || t.name,
        doc: nextDoc,
        updatedAt: now,
      }
    }),
  }
}

export function duplicateTaskInLibrary(
  lib: FlowTaskLibrary,
  taskId: string
): { library: FlowTaskLibrary; task: FlowTaskRecord } {
  const src = lib.tasks.find(t => t.id === taskId)
  if (!src) throw new Error('未找到要复制的任务。')
  const now = nowIso()
  const copyName = `${src.name}（副本）`.slice(0, 80)
  const copyDoc = structuredClone(src.doc)
  copyDoc.name = copyName
  const task: FlowTaskRecord = {
    ...structuredClone(src),
    id: genId('task'),
    name: copyName,
    doc: validateDocV2(copyDoc),
    createdAt: now,
    updatedAt: now,
  }
  return {
    task,
    library: {
      ...lib,
      tasks: [task, ...lib.tasks],
      activeTaskId: task.id,
    },
  }
}

export function deleteTaskInLibrary(lib: FlowTaskLibrary, taskId: string): FlowTaskLibrary {
  const remaining = lib.tasks.filter(t => t.id !== taskId)
  return {
    ...lib,
    tasks: remaining,
    activeTaskId:
      lib.activeTaskId === taskId ? (remaining[0]?.id ?? null) : lib.activeTaskId,
  }
}

function normalizeTrashedTask(raw: unknown): FlowTaskRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const t = raw as Partial<FlowTaskRecord>
  if (!t.id || !t.doc) return null
  try {
    const checkedDoc = validateDocV2(t.doc as WorkflowDocV2, { allowIncomplete: true })
    const rawSource = t.urlSource
    const urlSource: UrlSourceKind =
      rawSource === 'file' || rawSource === 'task' || rawSource === 'batch' ? rawSource : 'manual'
    return {
      id: String(t.id),
      name: String(t.name || checkedDoc.name).slice(0, 80),
      group: String(t.group || DEFAULT_TASK_GROUP),
      urls: Array.isArray(t.urls) && t.urls.length > 0 ? t.urls.map(String) : [checkedDoc.root.url],
      urlSource,
      doc: checkedDoc,
      settings: { ...defaultTaskSettings(), ...(t.settings ?? {}) },
      createdAt: String(t.createdAt || nowIso()),
      updatedAt: String(t.updatedAt || nowIso()),
      lastRunStatus: t.lastRunStatus ?? null,
      lastRunCount: typeof t.lastRunCount === 'number' ? t.lastRunCount : null,
      lastRunAt: t.lastRunAt ?? null,
      totalRuns: typeof t.totalRuns === 'number' ? t.totalRuns : 0,
      okRuns: typeof t.okRuns === 'number' ? t.okRuns : 0,
      totalCaptured: typeof t.totalCaptured === 'number' ? t.totalCaptured : 0,
    }
  } catch {
    return null
  }
}

export function loadTaskTrash(store: StoreLike, nowMs = Date.now()): TaskTrashEntry[] {
  const raw = store.getItem(TASK_TRASH_KEY)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const entries: TaskTrashEntry[] = []
    for (const row of parsed) {
      if (!row || typeof row !== 'object') continue
      const r = row as Partial<TaskTrashEntry>
      const deletedAtMs = typeof r.deletedAtMs === 'number' && Number.isFinite(r.deletedAtMs) ? r.deletedAtMs : 0
      if (!deletedAtMs || nowMs - deletedAtMs > TASK_TRASH_TTL_MS) continue
      const task = normalizeTrashedTask(r.task)
      if (!task) continue
      entries.push({
        task,
        originalIndex: typeof r.originalIndex === 'number' && Number.isFinite(r.originalIndex) ? Math.max(0, Math.trunc(r.originalIndex)) : 0,
        deletedAt: typeof r.deletedAt === 'string' && r.deletedAt ? r.deletedAt : new Date(deletedAtMs).toISOString(),
        deletedAtMs,
        batchId: typeof r.batchId === 'string' && r.batchId ? r.batchId : `legacy_${deletedAtMs}`,
      })
    }
    entries.sort((a, b) => b.deletedAtMs - a.deletedAtMs)
    return entries.slice(0, TASK_TRASH_LIMIT)
  } catch {
    return []
  }
}

export function saveTaskTrash(store: StoreLike, entries: TaskTrashEntry[]): void {
  try {
    store.setItem(TASK_TRASH_KEY, JSON.stringify(entries.slice(0, TASK_TRASH_LIMIT)))
  } catch {
    // Storage may be unavailable or full; deletion still remains valid for this session.
  }
}

export function makeTaskTrashEntries(
  library: FlowTaskLibrary,
  ids: string[],
  batchId: string,
  nowMs = Date.now()
): TaskTrashEntry[] {
  const wanted = new Set(ids)
  const entries: TaskTrashEntry[] = []
  library.tasks.forEach((task, originalIndex) => {
    if (!wanted.has(task.id)) return
    entries.push({
      task: structuredClone(task),
      originalIndex,
      deletedAt: new Date(nowMs).toISOString(),
      deletedAtMs: nowMs,
      batchId,
    })
  })
  return entries
}

export function restoreTasksFromTrash(
  library: FlowTaskLibrary,
  entries: TaskTrashEntry[]
): { library: FlowTaskLibrary; restoredCount: number } {
  const groups = [...library.groups]
  const tasks = [...library.tasks]
  let activeTaskId = library.activeTaskId
  let restoredCount = 0
  const sorted = [...entries].sort((a, b) => a.originalIndex - b.originalIndex)
  for (const entry of sorted) {
    if (tasks.some(t => t.id === entry.task.id)) continue
    const group = entry.task.group || DEFAULT_TASK_GROUP
    if (!groups.includes(group)) groups.push(group)
    const at = Math.max(0, Math.min(tasks.length, entry.originalIndex))
    tasks.splice(at, 0, structuredClone(entry.task))
    if (!activeTaskId) activeTaskId = entry.task.id
    restoredCount += 1
  }
  return {
    library: { version: 1, groups, tasks, activeTaskId },
    restoredCount,
  }
}

export function readBrowserTaskTrash(): TaskTrashEntry[] {
  if (typeof window === 'undefined') return []
  try {
    return loadTaskTrash(window.localStorage)
  } catch {
    return []
  }
}

export function writeBrowserTaskTrash(entries: TaskTrashEntry[], notify = true): void {
  if (typeof window === 'undefined') return
  saveTaskTrash(window.localStorage, entries)
  const raw = JSON.stringify(entries)
  if (window.localStorage.getItem(TASK_TRASH_KEY) !== raw) {
    throw new Error('回收站未能写入本地存储。')
  }
  if (notify) {
    window.dispatchEvent(new CustomEvent(TASK_TRASH_CHANGED_EVENT, { detail: { entries } }))
  }
}

export function notifyTaskTrashRestored(entries: TaskTrashEntry[]): void {
  if (typeof window === 'undefined' || entries.length === 0) return
  window.dispatchEvent(new CustomEvent(TASK_TRASH_RESTORED_EVENT, { detail: { entries } }))
  window.dispatchEvent(new CustomEvent(TASK_TRASH_CHANGED_EVENT, { detail: { entries: readBrowserTaskTrash() } }))
}

export function formatTaskDeletedTime(deletedAtMs: number): string {
  const diff = Math.max(0, Date.now() - deletedAtMs)
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  const d = new Date(deletedAtMs)
  return `${d.getMonth() + 1}月${d.getDate()}日`
}

export function taskFieldNames(doc: FlowTaskRecord['doc']): string[] {
  const out: string[] = []
  const walk = (node: ActionNode): void => {
    if (node.type === 'extract_data') {
      node.fields.forEach(f => {
        if (f.name) out.push(f.name)
      })
    }
    if (node.type === 'navigate' || node.type === 'loop') node.children.forEach(walk)
    if (node.type === 'condition') node.branches.forEach(b => b.children.forEach(walk))
  }
  walk(doc.root)
  return out
}


export function markTaskLibraryEmpty(empty: boolean): void {
  try {
    if (typeof localStorage === 'undefined') return
    if (empty) localStorage.setItem(TASK_LIBRARY_EMPTY_KEY, '1')
    else localStorage.removeItem(TASK_LIBRARY_EMPTY_KEY)
  } catch {
    // ignore storage access errors in headless/private contexts
  }
}

export function isTaskLibraryMarkedEmpty(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(TASK_LIBRARY_EMPTY_KEY) === '1'
  } catch {
    return false
  }
}

export function filterTasksInLibrary(
  lib: FlowTaskLibrary,
  options: { group?: string; query?: string }
): FlowTaskRecord[] {
  const q = (options.query ?? '').trim().toLowerCase()
  const grp = options.group && options.group !== 'ALL' ? options.group : ''
  return lib.tasks.filter(t => {
    if (grp && t.group !== grp) return false
    if (!q) return true
    return (
      t.id.toLowerCase().includes(q) ||
      t.name.toLowerCase().includes(q) ||
      t.group.toLowerCase().includes(q) ||
      t.urls.some(u => u.toLowerCase().includes(q))
    )
  })
}

export function buildDemoFixtureSamples(preset: 'catalog30' | 'scroll25' | 'form'): FlowSample[] {
  if (preset === 'catalog30') {
    const mkPage = (pageNo: number) => {
      const start = (pageNo - 1) * 10 + 1
      const items = Array.from({ length: 10 }, (_, idx) => {
        const n = start + idx
        const sku = String(n).padStart(3, '0')
        const cats = ['系统架构', '数据工程', '前端工程', '数据库', '质量工程']
        const cat = cats[(n - 1) % cats.length]!
        const price = (48 + ((n * 7) % 55)).toFixed(2)
        return `<li class="product-card" data-sku="BK-${sku}">
  <img class="cover" src="https://fixture.local/img/bk-${sku}.png" alt="技术图书 #${n}" />
  <span class="category">${cat}</span>
  <h3 class="title"><a href="https://fixture.local/detail/${n}">工程实战指南 第 ${n} 卷</a></h3>
  <span class="price">¥ ${price}</span>
  <p class="desc">涵盖第 ${n} 章核心架构原理、性能调优与离线回归验收方法。</p>
</li>`
      }).join('\n')
      const next =
        pageNo < 3
          ? `<a class="next" rel="next" href="https://fixture.local/list-page-${pageNo + 1}.html">下一页</a>`
          : '<span class="done">末页</span>'
      const url =
        pageNo === 1
          ? 'https://fixture.local/list.html'
          : `https://fixture.local/list-page-${pageNo}.html`
      return {
        url,
        html: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="description" content="本地 3 页 30 条商品夹具第 ${pageNo} 页"><meta name="keywords" content="目录,分页,夹具"><title>商品目录 · 第 ${pageNo} 页</title></head><body><main><h1>商品目录 · 第 ${pageNo} 页</h1><ul class="catalog-list">${items}</ul><nav class="pager">${next}</nav></main></body></html>`,
      }
    }
    return [mkPage(1), mkPage(2), mkPage(3)]
  }

  if (preset === 'scroll25') {
    const items = Array.from({ length: 25 }, (_, i) => {
      const n = i + 1
      const batch = i < 10 ? 0 : i < 20 ? 1 : 2
      return `<article class="feed-item" data-scroll-batch="${batch}"><h3 class="title"><a href="https://fixture.local/feed/${n}">动态 #${String(n).padStart(2, '0')}：工程流水线更新</a></h3><span class="tag">${batch === 0 ? '首批' : `滚动第${batch}批`}</span><span class="score">${80 + (n % 20)}</span></article>`
    }).join('\n')
    return [
      {
        url: 'https://fixture.local/scroll.html',
        html: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>无限滚动夹具</title></head><body><main data-infinite-scroll="true"><div class="feed-list">${items}</div><div class="infinite-scroll-sentinel" data-lazy-load="true">加载更多</div></main></body></html>`,
      },
    ]
  }

  return [
    {
      url: 'https://fixture.local/form.html',
      html: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>交互筛选夹具</title></head><body><main><div class="status-banner">数据已就绪</div><form><input id="search-input" type="text" value="" /><select id="category-select"><option value="all">全部</option><option value="tech">技术</option><option value="design">设计</option></select></form><div id="hover-card" class="hover-card"><span class="hover-extra">精选认证</span></div><ul id="result-list" class="result-list" data-filter-list="true"><li class="result-item" data-cat="tech"><a class="detail-link" href="https://fixture.local/detail-1.html">Rust 异步内核</a><span class="badge">技术</span></li><li class="result-item" data-cat="design"><a class="detail-link" href="https://fixture.local/detail-1.html">四栏工作台规范</a><span class="badge">设计</span></li><li class="result-item" data-cat="tech"><a class="detail-link" href="https://fixture.local/detail-1.html">Playwright 稳定定位</a><span class="badge">技术</span></li></ul></main></body></html>`,
    },
    {
      url: 'https://fixture.local/detail-1.html',
      html: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>详情页 · Rust 异步内核</title></head><body><main class="detail-page"><h1 class="detail-title">Rust 异步内核</h1><p class="detail-author">作者：CC 工程组</p><a class="back-link" href="https://fixture.local/form.html">返回列表</a></main></body></html>`,
    },
  ]
}

export function hydrateTaskLibraryFromBootstrap(
  raw: unknown,
  fallbackDoc: () => WorkflowDocV2
): FlowTaskLibrary | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  const groups = new Set<string>([DEFAULT_TASK_GROUP])
  if (Array.isArray(obj.groups)) {
    for (const g of obj.groups) {
      const name =
        typeof g === 'string'
          ? g.trim()
          : g && typeof g === 'object' && typeof (g as Record<string, unknown>).name === 'string'
            ? ((g as Record<string, unknown>).name as string).trim()
            : ''
      if (name) groups.add(name)
    }
  }
  const rawTasks = Array.isArray(obj.tasks) ? obj.tasks : []
  if (rawTasks.length === 0) {
    if(Number(obj.archivedCount)>0)return {version:1,groups:[...groups],tasks:[],activeTaskId:null}
    if (groups.size <= 1) return null
    // Explicit empty persisted groups must not materialize a synthetic task.
    return {version:1,groups:Array.from(groups),tasks:[],activeTaskId:null}
  }

  const tasks: FlowTaskRecord[] = []
  for (const item of rawTasks) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const id = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : ''
    const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : ''
    if (!id || !name) continue
    const group =
      typeof row.group_name === 'string' && row.group_name.trim()
        ? row.group_name.trim()
        : DEFAULT_TASK_GROUP
    groups.add(group)

    let doc = fallbackDoc()
    if (row.workflow && typeof row.workflow === 'object') {
      try {
        validateDocV2(row.workflow as WorkflowDocV2, { allowIncomplete: true })
        doc = { ...(row.workflow as WorkflowDocV2), name }
      } catch {
        doc = { ...doc, name }
      }
    } else {
      doc = { ...doc, name }
    }

    const urls = Array.isArray(row.urls)
      ? row.urls.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
      : [doc.root.url]
    const rawSource = typeof row.url_source === 'string' ? row.url_source : 'manual'
    const urlSource: UrlSourceKind =
      rawSource === 'file' || rawSource === 'task' || rawSource === 'batch' ? rawSource : 'manual'
    const settings: FlowTaskSettings = {
      ...defaultTaskSettings(),
      ...(row.settings && typeof row.settings === 'object'
        ? (row.settings as Partial<FlowTaskSettings>)
        : {}),
    }
    const ts = nowIso()
    const num = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null
    tasks.push({
      id,
      name,
      group,
      urls: urls.length > 0 ? urls : [doc.root.url],
      urlSource,
      doc,
      settings,
      createdAt: typeof row.created_at === 'string' && row.created_at ? row.created_at : ts,
      updatedAt: typeof row.updated_at === 'string' && row.updated_at ? row.updated_at : ts,
      lastRunStatus: typeof row.last_run_status === 'string' ? row.last_run_status : null,
      lastRunCount: num(row.last_run_count),
      lastRunAt: typeof row.last_run_at === 'string' ? row.last_run_at : null,
      totalRuns: num(row.total_runs) ?? 0,
      okRuns: num(row.ok_runs) ?? 0,
      totalCaptured: num(row.total_items) ?? 0,
    })
  }

  if (tasks.length === 0) return null
  return {
    version: 1,
    groups: Array.from(groups),
    tasks,
    activeTaskId: tasks[0]!.id,
  }
}
