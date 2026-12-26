import { getDeviceSettings } from '../settings/device-settings'
import { getAiSessionsState } from './ai-sessions'
import { normalizePermissionMode } from './permission-modes'
import type { PermissionMode } from './permission-modes'
import { getProjectFolder, getProjectFoldersState } from './project-folders'
import type { ProjectFolder } from './project-folders'

function resolveFolderForSession(sessionId?: string | null): ProjectFolder | null {
  const sessions = getAiSessionsState()
  const sid = sessionId ?? sessions.activeSessionId
  const session = sid ? sessions.sessions.find(s => s.id === sid) : null
  const folderState = getProjectFoldersState()
  const folderId = session?.projectId ?? folderState.activeFolderId
  return getProjectFolder(folderId)
}

/**
 * Resolves the Python interpreter configured for the active project folder.
 * An explicit session (while starting a new turn) wins over the global active selection.
 */
export function resolveProjectPythonPath(sessionId?: string | null): string {
  return resolveFolderForSession(sessionId)?.pythonPath.trim() ?? ''
}

/** Project override, or null when the folder inherits the device default. */
export function resolveProjectPermissionOverride(sessionId?: string | null): PermissionMode | null {
  return resolveFolderForSession(sessionId)?.permissionMode ?? null
}

/** Resolves the active sidebar folder (ignores the selected session) for a brand-new thread. */
export function resolveActiveFolderPermissionMode(): PermissionMode {
  const folder = getProjectFolder(getProjectFoldersState().activeFolderId)
  return folder?.permissionMode ?? normalizePermissionMode(getDeviceSettings().defaultPermissionMode)
}

/** t3code inheritance order: project override -> device default -> full access. */
export function resolveDefaultPermissionMode(sessionId?: string | null): PermissionMode {
  return (
    resolveProjectPermissionOverride(sessionId) ??
    normalizePermissionMode(getDeviceSettings().defaultPermissionMode)
  )
}

export function shortPythonLabel(pythonPath: string): string {
  const clean = pythonPath.trim()
  if (!clean) return '默认环境'
  const normalized = clean.replace(/\\/g, '/')
  const parts = normalized.split('/').filter(Boolean)
  const exe = parts[parts.length - 1] ?? clean
  const parent = parts[parts.length - 2]
  if (parent === 'Scripts' || parent === 'bin') {
    const envName = parts[parts.length - 3] ?? parent
    return envName === '.venv' || envName === 'venv' ? '项目 .venv' : envName
  }
  return exe
}