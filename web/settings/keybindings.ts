export type KeybindingCommandId =
  | 'app.quickFinder'
  | 'app.toggleSidebar'
  | 'app.openSettings'
  | 'app.openAbout'
  | 'app.quit'
  | 'nav.newTask'
  | 'nav.aiCollect'
  | 'nav.tasks'
  | 'nav.dataCenter'
  | 'nav.toolbox'
  | 'tools.runConvert'
  | 'settings.focusSearch'
  | 'settings.close'

export type KeybindingScope = 'global' | 'tools' | 'settings'
export type KeybindingGroupId = '全局与导航' | '工作区切换' | '工具箱与设置'

export type KeybindingSpec = {
  readonly command: KeybindingCommandId
  readonly label: string
  readonly group: KeybindingGroupId
  readonly scope: KeybindingScope
  readonly scopeLabel: string
  readonly defaultKey: string
}

export type KeybindingRow = KeybindingSpec & {
  readonly key: string | null
  readonly source: 'default' | 'custom' | 'unassigned'
}

export type KeybindingEventLike = {
  readonly key: string
  readonly code: string
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly altKey: boolean
  readonly shiftKey: boolean
  readonly isComposing?: boolean
  readonly keyCode?: number
  readonly getModifierState?: (keyArg: string) => boolean
}

export const KEYBINDINGS_STORAGE_KEY = 'opensilk:keybindings:v1'

export const DEFAULT_KEYBINDING_SPECS: ReadonlyArray<KeybindingSpec> = [
  {
    command: 'app.quickFinder',
    label: '快速查找 / 命令面板',
    group: '全局与导航',
    scope: 'global',
    scopeLabel: '全局',
    defaultKey: 'mod+k',
  },
  {
    command: 'app.toggleSidebar',
    label: '展开 / 收起侧栏',
    group: '全局与导航',
    scope: 'global',
    scopeLabel: '全局',
    defaultKey: 'mod+b',
  },
  {
    command: 'app.openSettings',
    label: '打开系统设置',
    group: '全局与导航',
    scope: 'global',
    scopeLabel: '全局',
    defaultKey: 'mod+,',
  },
  {
    command: 'app.openAbout',
    label: '打开关于与帮助',
    group: '全局与导航',
    scope: 'global',
    scopeLabel: '全局',
    defaultKey: 'f1',
  },
  {
    command: 'app.quit',
    label: '退出 Seitti',
    group: '全局与导航',
    scope: 'global',
    scopeLabel: '全局',
    defaultKey: 'mod+q',
  },
  {
    command: 'nav.newTask',
    label: '新建爬虫',
    group: '工作区切换',
    scope: 'global',
    scopeLabel: '全局',
    defaultKey: 'mod+n',
  },
  {
    command: 'nav.aiCollect',
    label: '新建对话',
    group: '工作区切换',
    scope: 'global',
    scopeLabel: '全局',
    defaultKey: 'mod+1',
  },
  {
    command: 'nav.tasks',
    label: '切换到任务中心',
    group: '工作区切换',
    scope: 'global',
    scopeLabel: '全局',
    defaultKey: 'mod+3',
  },
  {
    command: 'nav.dataCenter',
    label: '切换到数据中心',
    group: '工作区切换',
    scope: 'global',
    scopeLabel: '全局',
    defaultKey: 'mod+4',
  },
  {
    command: 'nav.toolbox',
    label: '切换到采集工具箱',
    group: '工作区切换',
    scope: 'global',
    scopeLabel: '全局',
    defaultKey: 'mod+5',
  },
  {
    command: 'tools.runConvert',
    label: '采集工具箱：执行转换',
    group: '工具箱与设置',
    scope: 'tools',
    scopeLabel: '在采集工具箱中',
    defaultKey: 'mod+enter',
  },
  {
    command: 'settings.focusSearch',
    label: '设置：聚焦搜索框',
    group: '工具箱与设置',
    scope: 'settings',
    scopeLabel: '在系统设置中',
    defaultKey: '/',
  },
  {
    command: 'settings.close',
    label: '设置：关闭并返回',
    group: '工具箱与设置',
    scope: 'settings',
    scopeLabel: '在系统设置中',
    defaultKey: 'esc',
  },
]

const SPEC_BY_COMMAND = new Map<KeybindingCommandId, KeybindingSpec>(
  DEFAULT_KEYBINDING_SPECS.map(spec => [spec.command, spec])
)

const CODE_TO_KEY_MAP: Readonly<Record<string, string>> = {
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  BracketLeft: '[',
  BracketRight: ']',
  Minus: '-',
  Equal: '=',
  Backquote: '`',
  Space: 'space',
}

export function isMacPlatform(platform = ''): boolean {
  const value =
    platform || (typeof navigator !== 'undefined' ? navigator.platform || navigator.userAgent : '')
  return /mac|iphone|ipad|ipod/i.test(value)
}

function normalizeKeyToken(raw: string): string | null {
  const normalized = raw.trim().toLowerCase()
  if (
    !normalized ||
    normalized === 'meta' ||
    normalized === 'control' ||
    normalized === 'ctrl' ||
    normalized === 'shift' ||
    normalized === 'alt' ||
    normalized === 'option' ||
    normalized === 'os'
  ) {
    return null
  }
  if (normalized === ' ' || normalized === 'spacebar' || normalized === 'space') return 'space'
  if (normalized === 'escape' || normalized === 'esc') return 'esc'
  if (normalized === 'arrowup') return 'arrowup'
  if (normalized === 'arrowdown') return 'arrowdown'
  if (normalized === 'arrowleft') return 'arrowleft'
  if (normalized === 'arrowright') return 'arrowright'
  if (normalized === 'enter' || normalized === 'return') return 'enter'
  if (normalized === 'tab' || normalized === 'backspace' || normalized === 'delete') return normalized
  if (normalized === 'home' || normalized === 'end' || normalized === 'insert') return normalized
  if (normalized === 'pageup' || normalized === 'pagedown') return normalized
  if (/^f\d{1,2}$/.test(normalized)) return normalized
  if (normalized.length === 1) return normalized
  return null
}

export function normalizeChord(chord: string): string | null {
  const tokens = chord
    .split('+')
    .map(part => part.trim().toLowerCase())
    .filter(Boolean)
  if (tokens.length === 0) return null
  let mod = false
  let ctrl = false
  let meta = false
  let alt = false
  let shift = false
  let key: string | null = null
  for (const token of tokens) {
    if (token === 'mod' || token === 'cmdorctrl') mod = true
    else if (token === 'ctrl' || token === 'control') ctrl = true
    else if (token === 'meta' || token === 'cmd' || token === 'command') meta = true
    else if (token === 'alt' || token === 'option') alt = true
    else if (token === 'shift') shift = true
    else {
      const normalized = normalizeKeyToken(token)
      if (!normalized) return null
      key = normalized
    }
  }
  if (!key) return null
  const out: string[] = []
  if (mod) out.push('mod')
  if (ctrl) out.push('ctrl')
  if (meta) out.push('meta')
  if (alt) out.push('alt')
  if (shift) out.push('shift')
  out.push(key)
  return out.join('+')
}

export function keybindingFromKeyboardEvent(
  event: KeybindingEventLike,
  platform = ''
): string | null {
  if (event.isComposing || event.keyCode === 229) return null
  if (typeof event.getModifierState === 'function' && event.getModifierState('AltGraph')) {
    return null
  }
  let rawKey = event.key
  if (rawKey === 'Dead' && event.code.startsWith('Key')) {
    rawKey = event.code.slice(3).toLowerCase()
  } else if (rawKey.length === 1 && !/\p{ASCII}/u.test(rawKey) && event.code.startsWith('Key')) {
    rawKey = event.code.slice(3).toLowerCase()
  } else if (CODE_TO_KEY_MAP[event.code] && (event.altKey || rawKey === 'Dead')) {
    rawKey = CODE_TO_KEY_MAP[event.code] ?? rawKey
  }
  const keyToken = normalizeKeyToken(rawKey)
  if (!keyToken) return null

  const parts: string[] = []
  if (isMacPlatform(platform)) {
    if (event.metaKey) parts.push('mod')
    if (event.ctrlKey) parts.push('ctrl')
  } else {
    if (event.ctrlKey) parts.push('mod')
    if (event.metaKey) parts.push('meta')
  }
  if (event.altKey) parts.push('alt')
  if (event.shiftKey) parts.push('shift')
  parts.push(keyToken)
  return parts.join('+')
}

const KEY_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  esc: 'Esc',
  enter: 'Enter',
  space: 'Space',
  tab: 'Tab',
  backspace: 'Backspace',
  delete: 'Delete',
  arrowup: '↑',
  arrowdown: '↓',
  arrowleft: '←',
  arrowright: '→',
  home: 'Home',
  end: 'End',
  pageup: 'PgUp',
  pagedown: 'PgDn',
  insert: 'Ins',
}

export function formatShortcutParts(chord: string | null, platform = ''): string[] {
  if (!chord) return []
  const mac = isMacPlatform(platform)
  const parts = chord.split('+').filter(Boolean)
  return parts.map(part => {
    const low = part.toLowerCase()
    if (low === 'mod') return mac ? '⌘' : 'Ctrl'
    if (low === 'ctrl') return mac ? '⌃' : 'Ctrl'
    if (low === 'meta') return mac ? '⌘' : 'Win'
    if (low === 'alt') return mac ? '⌥' : 'Alt'
    if (low === 'shift') return mac ? '⇧' : 'Shift'
    if (KEY_DISPLAY_LABELS[low]) return KEY_DISPLAY_LABELS[low] ?? part
    if (/^f\d{1,2}$/.test(low)) return low.toUpperCase()
    return low.length === 1 ? low.toUpperCase() : part
  })
}

export function formatShortcutString(chord: string | null, platform = ''): string {
  const parts = formatShortcutParts(chord, platform)
  if (parts.length === 0) return '未绑定'
  return isMacPlatform(platform) ? parts.join('') : parts.join(' + ')
}

type OverridesMap = Partial<Record<KeybindingCommandId, string | null>>

function sanitizeOverrides(raw: unknown): OverridesMap {
  if (!raw || typeof raw !== 'object') return {}
  const src = raw as Record<string, unknown>
  const out: OverridesMap = {}
  for (const spec of DEFAULT_KEYBINDING_SPECS) {
    if (!Object.prototype.hasOwnProperty.call(src, spec.command)) continue
    const val = src[spec.command]
    if (val === null) {
      out[spec.command] = null
    } else if (typeof val === 'string') {
      const normalized = normalizeChord(val)
      if (normalized && normalized !== spec.defaultKey) {
        out[spec.command] = normalized
      }
    }
  }
  return out
}

function readOverrides(): OverridesMap {
  try {
    if (typeof localStorage === 'undefined') return {}
    const raw = localStorage.getItem(KEYBINDINGS_STORAGE_KEY)
    if (!raw) return {}
    return sanitizeOverrides(JSON.parse(raw))
  } catch {
    return {}
  }
}

function writeOverrides(next: OverridesMap): void {
  try {
    if (typeof localStorage !== 'undefined') {
      if (Object.keys(next).length === 0) {
        localStorage.removeItem(KEYBINDINGS_STORAGE_KEY)
      } else {
        localStorage.setItem(KEYBINDINGS_STORAGE_KEY, JSON.stringify(next))
      }
    }
  } catch {
    // Ignore storage errors
  }
}

let overrides: OverridesMap = readOverrides()
const listeners = new Set<() => void>()

function emit(): void {
  listeners.forEach(fn => fn())
}

export function getResolvedKeybindings(map: OverridesMap = overrides): KeybindingRow[] {
  return DEFAULT_KEYBINDING_SPECS.map(spec => {
    const hasOverride = Object.prototype.hasOwnProperty.call(map, spec.command)
    if (!hasOverride) {
      return {
        ...spec,
        key: spec.defaultKey,
        source: 'default' as const,
      }
    }
    const custom = map[spec.command]
    if (custom === null || custom === undefined) {
      return {
        ...spec,
        key: null,
        source: 'unassigned' as const,
      }
    }
    return {
      ...spec,
      key: custom,
      source: custom === spec.defaultKey ? ('default' as const) : ('custom' as const),
    }
  })
}

export function getKeybindingFor(command: KeybindingCommandId): string | null {
  const spec = SPEC_BY_COMMAND.get(command)
  if (!spec) return null
  if (!Object.prototype.hasOwnProperty.call(overrides, command)) return spec.defaultKey
  const val = overrides[command]
  return val === null || val === undefined ? null : val
}

export function setCustomKeybinding(command: KeybindingCommandId, key: string | null): KeybindingRow[] {
  const spec = SPEC_BY_COMMAND.get(command)
  if (!spec) return getResolvedKeybindings()
  const next: OverridesMap = { ...overrides }
  if (key === null) {
    next[command] = null
  } else {
    const normalized = normalizeChord(key)
    if (!normalized) return getResolvedKeybindings()
    if (normalized === spec.defaultKey) {
      delete next[command]
    } else {
      next[command] = normalized
    }
  }
  overrides = next
  writeOverrides(overrides)
  emit()
  return getResolvedKeybindings()
}

export function resetKeybinding(command: KeybindingCommandId): KeybindingRow[] {
  if (!Object.prototype.hasOwnProperty.call(overrides, command)) return getResolvedKeybindings()
  const next: OverridesMap = { ...overrides }
  delete next[command]
  overrides = next
  writeOverrides(overrides)
  emit()
  return getResolvedKeybindings()
}

export function resetAllKeybindings(): KeybindingRow[] {
  overrides = {}
  writeOverrides(overrides)
  emit()
  return getResolvedKeybindings()
}

export function getChangedKeybindingCount(): number {
  return Object.keys(overrides).length
}

export function subscribeKeybindings(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function scopesOverlap(a: KeybindingScope, b: KeybindingScope): boolean {
  return a === 'global' || b === 'global' || a === b
}

export function findKeybindingConflicts(
  rows: ReadonlyArray<KeybindingRow>
): Map<KeybindingCommandId, string[]> {
  const conflicts = new Map<KeybindingCommandId, string[]>()
  for (let i = 0; i < rows.length; i += 1) {
    const a = rows[i]
    if (!a || !a.key) continue
    for (let j = i + 1; j < rows.length; j += 1) {
      const b = rows[j]
      if (!b || !b.key) continue
      if (a.key === b.key && scopesOverlap(a.scope, b.scope)) {
        const listA = conflicts.get(a.command) ?? []
        listA.push(b.label)
        conflicts.set(a.command, listA)
        const listB = conflicts.get(b.command) ?? []
        listB.push(a.label)
        conflicts.set(b.command, listB)
      }
    }
  }
  return conflicts
}

export function matchKeybindingEvent(
  event: KeybindingEventLike,
  rows: ReadonlyArray<KeybindingRow>,
  activeScope: KeybindingScope,
  platform = ''
): KeybindingCommandId | null {
  const chord = keybindingFromKeyboardEvent(event, platform)
  if (!chord) return null
  // Prefer scoped match over global match when both exist
  let globalMatch: KeybindingCommandId | null = null
  for (const row of rows) {
    if (!row.key || row.key !== chord) continue
    if (row.scope === activeScope && activeScope !== 'global') return row.command
    if (row.scope === 'global' && !globalMatch) globalMatch = row.command
  }
  return globalMatch
}
