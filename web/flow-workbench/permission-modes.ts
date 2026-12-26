/**
 * t3code runtime mode contract (runtimeModeConfig.ts):
 * Supervised -> Auto-accept edits -> Auto -> Full access, default Full access.
 * Legacy OpenSilk draft keys are normalized so old localStorage values keep working.
 */
export type PermissionMode = 'approval-required' | 'auto-accept-edits' | 'auto' | 'full-access'

export type PermissionModeMeta = {
  mode: PermissionMode
  label: string
  description: string
}

export const DEFAULT_PERMISSION_MODE: PermissionMode = 'full-access'

export const PERMISSION_MODE_LIST: PermissionModeMeta[] = [
  {
    mode: 'approval-required',
    label: '受监督',
    description: '执行命令和修改文件前先询问。',
  },
  {
    mode: 'auto-accept-edits',
    label: '自动接受编辑',
    description: '自动批准文件编辑，其他操作仍会询问。',
  },
  {
    mode: 'auto',
    label: '自动',
    description: '由模型审查并批准常规操作，风险操作仍会询问。',
  },
  {
    mode: 'full-access',
    label: '完全访问',
    description: '允许执行命令和修改文件，无需确认。',
  },
]

export function normalizePermissionMode(raw: unknown): PermissionMode {
  switch (raw) {
    case 'approval-required':
    case 'auto-accept-edits':
    case 'auto':
    case 'full-access':
      return raw
    case 'strict_readonly':
    case 'confirm_writes':
      return 'approval-required'
    case 'full_access':
      return 'full-access'
    default:
      return DEFAULT_PERMISSION_MODE
  }
}

export function isPermissionMode(raw: unknown): raw is PermissionMode {
  return (
    raw === 'approval-required' ||
    raw === 'auto-accept-edits' ||
    raw === 'auto' ||
    raw === 'full-access'
  )
}

export function getPermissionModeMeta(mode: PermissionMode): PermissionModeMeta {
  return (
    PERMISSION_MODE_LIST.find(m => m.mode === mode) ??
    PERMISSION_MODE_LIST.find(m => m.mode === DEFAULT_PERMISSION_MODE)!
  )
}