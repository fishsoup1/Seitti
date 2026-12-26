import { isPermissionMode } from './permission-modes.ts'
import type { PermissionMode } from './permission-modes.ts'

export type ProjectFolder = {
  id: string
  name: string
  pythonPath: string
  /** Project-level override for new sessions; null inherits the device default. */
  permissionMode: PermissionMode | null
  createdAt: number
  updatedAt: number
}

export type ProjectFoldersState = {
  folders: ProjectFolder[]
  activeFolderId: string | null
}

const STORAGE_KEY = 'opensilk:project-folders:v1'
const MAX_FOLDERS = 40

type Listener = (state: ProjectFoldersState) => void
const listeners = new Set<Listener>()

let loaded = false
let cachedState: ProjectFoldersState = { folders: [], activeFolderId: null }

function getStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage
  } catch {
    return null
  }
  return null
}

function createId(): string {
  return `proj_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
}

function sanitizeFolder(raw: unknown): ProjectFolder | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : ''
  const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 40) : ''
  if (!id || !name) return null
  const now = Date.now()
  return {
    id,
    name,
    pythonPath: typeof r.pythonPath === 'string' ? r.pythonPath.trim() : '',
    permissionMode: isPermissionMode(r.permissionMode) ? r.permissionMode : null,
    createdAt: typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : now,
    updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : now,
  }
}

function loadFromStorage(): ProjectFoldersState {
  const storage = getStorage()
  if (!storage) return { folders: [], activeFolderId: null }
  try {
    const raw = storage.getItem(STORAGE_KEY)
    if (!raw) return { folders: [], activeFolderId: null }
    const parsed = JSON.parse(raw) as { folders?: unknown; activeFolderId?: unknown }
    const folders = Array.isArray(parsed.folders)
      ? parsed.folders
          .map(sanitizeFolder)
          .filter((f): f is ProjectFolder => f !== null)
          .slice(0, MAX_FOLDERS)
      : []
    const activeFolderId =
      typeof parsed.activeFolderId === 'string' && folders.some(f => f.id === parsed.activeFolderId)
        ? parsed.activeFolderId
        : null
    return { folders, activeFolderId }
  } catch {
    return { folders: [], activeFolderId: null }
  }
}

function ensureLoaded(): ProjectFoldersState {
  if (!loaded) {
    cachedState = loadFromStorage()
    loaded = true
  }
  return cachedState
}

function saveAndNotify(next: ProjectFoldersState): void {
  cachedState = next
  loaded = true
  const storage = getStorage()
  if (storage) {
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(next))
    } catch {
      // Ignore quota errors
    }
  }
  for (const listener of listeners) {
    try {
      listener(cachedState)
    } catch {
      // Keep notifying other subscribers
    }
  }
}

export function getProjectFoldersState(): ProjectFoldersState {
  return ensureLoaded()
}

export function subscribeProjectFolders(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getProjectFolder(id: string | null | undefined): ProjectFolder | null {
  if (!id) return null
  return ensureLoaded().folders.find(f => f.id === id) ?? null
}

export function createProjectFolder(
  name: string,
  pythonPath = '',
  permissionMode: PermissionMode | null = null
): ProjectFolder {
  const clean = name.trim().slice(0, 40)
  if (!clean) throw new Error('项目文件夹名称不能为空。')
  const current = ensureLoaded()
  if (current.folders.some(f => f.name === clean)) {
    throw new Error(`项目文件夹「${clean}」已存在。`)
  }
  if (current.folders.length >= MAX_FOLDERS) {
    throw new Error(`最多创建 ${MAX_FOLDERS} 个项目文件夹。`)
  }
  const now = Date.now()
  const folder: ProjectFolder = {
    id: createId(),
    name: clean,
    pythonPath: pythonPath.trim(),
    permissionMode: permissionMode && isPermissionMode(permissionMode) ? permissionMode : null,
    createdAt: now,
    updatedAt: now,
  }
  saveAndNotify({ folders: [...current.folders, folder], activeFolderId: folder.id })
  return folder
}

export function updateProjectFolder(
  id: string,
  patch: Partial<Pick<ProjectFolder, 'name' | 'pythonPath' | 'permissionMode'>>
): ProjectFolder {
  const current = ensureLoaded()
  const existing = current.folders.find(f => f.id === id)
  if (!existing) throw new Error('未找到该项目文件夹。')
  const nextName = patch.name !== undefined ? patch.name.trim().slice(0, 40) : existing.name
  if (!nextName) throw new Error('项目文件夹名称不能为空。')
  if (current.folders.some(f => f.id !== id && f.name === nextName)) {
    throw new Error(`项目文件夹「${nextName}」已存在。`)
  }
  const updated: ProjectFolder = {
    ...existing,
    name: nextName,
    pythonPath: patch.pythonPath !== undefined ? patch.pythonPath.trim() : existing.pythonPath,
    permissionMode:
      patch.permissionMode !== undefined
        ? patch.permissionMode && isPermissionMode(patch.permissionMode)
          ? patch.permissionMode
          : null
        : existing.permissionMode,
    updatedAt: Date.now(),
  }
  saveAndNotify({
    folders: current.folders.map(f => (f.id === id ? updated : f)),
    activeFolderId: current.activeFolderId,
  })
  return updated
}

export function deleteProjectFolder(id: string): void {
  const current = ensureLoaded()
  if (!current.folders.some(f => f.id === id)) return
  saveAndNotify({
    folders: current.folders.filter(f => f.id !== id),
    activeFolderId: current.activeFolderId === id ? null : current.activeFolderId,
  })
}

export function setActiveProjectFolder(id: string | null): void {
  const current = ensureLoaded()
  const nextId = id && current.folders.some(f => f.id === id) ? id : null
  if (current.activeFolderId === nextId) return
  saveAndNotify({ folders: current.folders, activeFolderId: nextId })
}

export function resetProjectFoldersForTest(): void {
  const storage = getStorage()
  if (storage) {
    try {
      storage.removeItem(STORAGE_KEY)
    } catch {
      // Ignore
    }
  }
  loaded = false
  cachedState = { folders: [], activeFolderId: null }
  listeners.clear()
}