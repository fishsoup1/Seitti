import { useEffect, useMemo, useState } from 'react'
import {
  COMPOSER_SUBMIT_KEY_OPTIONS,
  DEFAULT_DEVICE_SETTINGS,
  getDeviceSettings,
  subscribeDeviceSettings,
  updateDeviceSettings,
  type ComposerSubmitKeyMode,
} from './device-settings'
import { formatComposerSubmitKeyLabel } from '../flow-workbench/composer-submit-key'
import {
  findKeybindingConflicts,
  formatShortcutParts,
  keybindingFromKeyboardEvent,
  type KeybindingCommandId,
  type KeybindingGroupId,
  type KeybindingRow,
} from './keybindings'
import { SettingResetButton, SettingsRow, SettingsSection } from './SettingsPrimitives'

export type KeybindingsSettingsPanelProps = {
  rows: ReadonlyArray<KeybindingRow>
  onSetBinding: (command: KeybindingCommandId, key: string | null) => void
  onResetBinding: (command: KeybindingCommandId) => void
  onResetAll: () => void
}

type FilterMode = 'all' | 'custom' | 'conflict'

const GROUP_ORDER: ReadonlyArray<KeybindingGroupId> = ['全局与导航', '工作区切换', '工具箱与设置']

export function KeybindingsSettingsPanel({
  rows,
  onSetBinding,
  onResetBinding,
  onResetAll,
}: KeybindingsSettingsPanelProps) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<FilterMode>('all')
  const [recordingCommand, setRecordingCommand] = useState<KeybindingCommandId | null>(null)
  const [deviceSettings, setDeviceSettings] = useState(() => getDeviceSettings())

  useEffect(() => subscribeDeviceSettings(next => setDeviceSettings(next)), [])

  const conflicts = useMemo(() => findKeybindingConflicts(rows), [rows])
  const customCount = useMemo(() => rows.filter(r => r.source !== 'default').length, [rows])
  const conflictCount = conflicts.size

  const visibleRows = useMemo(() => {
    const q = query.trim().toLowerCase()
    return rows.filter(row => {
      if (filter === 'custom' && row.source === 'default') return false
      if (filter === 'conflict' && !conflicts.has(row.command)) return false
      if (!q) return true
      const keyText = formatShortcutParts(row.key).join(' ').toLowerCase()
      return (
        row.label.toLowerCase().includes(q) ||
        row.command.toLowerCase().includes(q) ||
        row.scopeLabel.toLowerCase().includes(q) ||
        keyText.includes(q) ||
        (row.key ?? '').toLowerCase().includes(q)
      )
    })
  }, [rows, query, filter, conflicts])

  const grouped = useMemo(() => {
    return GROUP_ORDER.map(group => ({
      group,
      items: visibleRows.filter(row => row.group === group),
    })).filter(entry => entry.items.length > 0)
  }, [visibleRows])

  const changeSubmitKey = (composerSubmitKey: ComposerSubmitKeyMode) => {
    setDeviceSettings(updateDeviceSettings({ composerSubmitKey }))
  }

  const submitKeyLabel = formatComposerSubmitKeyLabel(deviceSettings.composerSubmitKey)

  return (
    <div className="t3s-stack" aria-label="快捷键设置">
      <SettingsSection title="对话发送">
        <SettingsRow
          id="setting-composer-submit-key"
          title="AI 对话发送键"
          status={
            deviceSettings.composerSubmitKey === 'enter'
              ? '按 Enter 发送，Shift+Enter 换行。'
              : `按 ${submitKeyLabel} 发送，单按 Enter 换行。`
          }
          resetAction={
            deviceSettings.composerSubmitKey !== DEFAULT_DEVICE_SETTINGS.composerSubmitKey ? (
              <SettingResetButton
                ariaLabel="恢复默认 AI 对话发送键"
                onClick={() =>
                  changeSubmitKey(DEFAULT_DEVICE_SETTINGS.composerSubmitKey)
                }
              />
            ) : null
          }
          control={
            <select
              className="t3s-select"
              aria-label="AI 对话发送键"
              value={deviceSettings.composerSubmitKey}
              onChange={e =>
                changeSubmitKey(e.target.value as ComposerSubmitKeyMode)
              }
            >
              {COMPOSER_SUBMIT_KEY_OPTIONS.map(opt => (
                <option key={opt.id} value={opt.id}>
                  {opt.id === 'enter' ? opt.label : formatComposerSubmitKeyLabel(opt.id)}
                </option>
              ))}
            </select>
          }
        />
      </SettingsSection>

      <div className="t3s-kb-toolbar">
        <input
          type="search"
          className="t3s-kb-search"
          placeholder="搜索快捷键、命令或按键…"
          aria-label="搜索快捷键"
          value={query}
          onChange={e => setQuery(e.target.value)}
        />
        <div className="t3s-kb-filters" role="tablist" aria-label="筛选快捷键">
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'all'}
            onClick={() => setFilter('all')}
          >
            全部 ({rows.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'custom'}
            onClick={() => setFilter('custom')}
          >
            已自定义 ({customCount})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'conflict'}
            onClick={() => setFilter('conflict')}
          >
            冲突 ({conflictCount})
          </button>
        </div>
        <button
          type="button"
          className="quiet"
          disabled={customCount === 0}
          onClick={() => {
            setRecordingCommand(null)
            onResetAll()
          }}
        >
          重置全部
        </button>
      </div>

      {grouped.length === 0 ? (
        <div className="t3s-empty">
          <strong>未找到匹配的快捷键</strong>
          <p>请尝试清空筛选条件或输入其他关键词。</p>
          <button
            type="button"
            onClick={() => {
              setQuery('')
              setFilter('all')
            }}
          >
            显示全部快捷键
          </button>
        </div>
      ) : (
        grouped.map(({ group, items }) => (
          <SettingsSection key={group} title={group}>
            {items.map(row => {
              const isRecording = recordingCommand === row.command
              const conflictList = conflicts.get(row.command)
              const parts = formatShortcutParts(row.key)
              return (
                <SettingsRow
                  key={row.command}
                  id={`kb-${row.command}`}
                  title={
                    <span className="t3s-kb-title">
                      <span>{row.label}</span>
                      {row.source !== 'default' && (
                        <span className="t3s-kb-badge">
                          {row.source === 'unassigned' ? '未绑定' : '已自定义'}
                        </span>
                      )}
                    </span>
                  }
                  resetAction={
                    row.source !== 'default' ? (
                      <SettingResetButton
                        ariaLabel={`恢复「${row.label}」默认快捷键`}
                        onClick={() => {
                          setRecordingCommand(null)
                          onResetBinding(row.command)
                        }}
                      />
                    ) : null
                  }
                  control={
                    <div className="t3s-kb-actions">
                      {conflictList && conflictList.length > 0 && (
                        <span className="t3s-kb-conflict" title={`与「${conflictList.join('、')}」冲突`}>
                          与「{conflictList[0]}」冲突
                        </span>
                      )}
                      {isRecording ? (
                        <input
                          type="text"
                          readOnly
                          autoFocus
                          data-keybinding-capture="true"
                          className="t3s-kb-recorder"
                          aria-label={`正在录制「${row.label}」快捷键`}
                          placeholder="按下快捷键… (Esc 取消)"
                          value=""
                          onBlur={() => setRecordingCommand(null)}
                          onKeyDown={event => {
                            event.preventDefault()
                            event.stopPropagation()
                            const keyLow = event.key.toLowerCase()
                            if (keyLow === 'escape') {
                              setRecordingCommand(null)
                              return
                            }
                            if (
                              (keyLow === 'backspace' || keyLow === 'delete') &&
                              !event.ctrlKey &&
                              !event.metaKey &&
                              !event.altKey &&
                              !event.shiftKey
                            ) {
                              onSetBinding(row.command, null)
                              setRecordingCommand(null)
                              return
                            }
                            const chord = keybindingFromKeyboardEvent({
                              key: event.key,
                              code: event.code,
                              ctrlKey: event.ctrlKey,
                              metaKey: event.metaKey,
                              altKey: event.altKey,
                              shiftKey: event.shiftKey,
                              isComposing: event.nativeEvent.isComposing,
                              keyCode: event.nativeEvent.keyCode,
                            })
                            if (!chord) return
                            onSetBinding(row.command, chord)
                            setRecordingCommand(null)
                          }}
                        />
                      ) : (
                        <button
                          type="button"
                          className="t3s-kb-btn"
                          aria-label={`修改「${row.label}」快捷键，当前为 ${parts.length > 0 ? parts.join(' + ') : '未绑定'}`}
                          onClick={() => setRecordingCommand(row.command)}
                        >
                          {parts.length > 0 ? (
                            <span className="t3s-kbd-group">
                              {parts.map((part, idx) => (
                                <kbd key={`${part}-${idx}`} className="t3s-kbd">
                                  {part}
                                </kbd>
                              ))}
                            </span>
                          ) : (
                            <span className="t3s-kb-unassigned">未绑定</span>
                          )}
                        </button>
                      )}
                      {row.key !== null && !isRecording && (
                        <button
                          type="button"
                          className="t3s-kb-clear"
                          aria-label={`解除「${row.label}」快捷键绑定`}
                          title="解除绑定"
                          onClick={() => onSetBinding(row.command, null)}
                        >
                          ×
                        </button>
                      )}
                    </div>
                  }
                />
              )
            })}
          </SettingsSection>
        ))
      )}
    </div>
  )
}
