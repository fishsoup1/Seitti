import { useEffect, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { Icon } from '../Icon'
import {
  AI_USAGE_TOKEN_FORMAT_OPTIONS,
  APP_TOAST_DURATION_OPTIONS,
  DEFAULT_DEVICE_SETTINGS,
  LANDING_PAGE_OPTIONS,
  NOTIFICATION_MODE_OPTIONS,
  OPTIONAL_NAV_ENTRIES,
  QUIT_CONFIRM_OPTIONS,
  TIMESTAMP_FORMAT_OPTIONS,
  playNotificationChime,
  sendDesktopNotification,
  type AiUsageTokenFormat,
  type AppToastDuration,
  type DeviceSettings,
  type LandingPageId,
  type NavEntryId,
  type NotificationMode,
  type QuitConfirmMode,
  type TimestampFormat,
} from './device-settings'
import { SettingResetButton, SettingSwitch, SettingsRow, SettingsSection } from './SettingsPrimitives'
import { DEFAULT_PERMISSION_MODE, PERMISSION_MODE_LIST } from '../flow-workbench/permission-modes'
import type { PermissionMode } from '../flow-workbench/permission-modes'

export type GeneralSettingsPanelProps = {
  settings: DeviceSettings
  onChange: (patch: Partial<DeviceSettings>, toastMsg?: string) => void
  onCompactChange: (compact: boolean) => void
  onConfirmDeleteChange: (confirmDelete: boolean) => void
}

export function GeneralSettingsPanel({
  settings,
  onChange,
  onCompactChange,
  onConfirmDeleteChange,
}: GeneralSettingsPanelProps) {
  const [permissionNote, setPermissionNote] = useState<string | null>(null)
  const [navMenuOpen, setNavMenuOpen] = useState(false)
  const navMenuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    // Keep the real rail search element/ARIA from index.html; only refine its copy locally.
    if (typeof document === 'undefined') return
    const input = document.getElementById('settingsRailSearch')
    if (input && input.getAttribute('placeholder') !== '搜索设置') {
      input.setAttribute('placeholder', '搜索设置')
    }
  }, [])

  useEffect(() => {
    if (!navMenuOpen) return
    const onPointerDown = (event: MouseEvent) => {
      if (navMenuRef.current && !navMenuRef.current.contains(event.target as Node)) {
        setNavMenuOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setNavMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [navMenuOpen])

  const visibleNavCount = OPTIONAL_NAV_ENTRIES.filter(
    entry => !settings.hiddenNavEntries.includes(entry.id)
  ).length

  const handleNotificationModeChange = async (value: NotificationMode) => {
    setPermissionNote(null)
    const needsSound = value === 'sound' || value === 'notifications-and-sound'
    const needsDesktop = value === 'notifications' || value === 'notifications-and-sound'
    if (needsDesktop) {
      if (typeof Notification === 'undefined') {
        setPermissionNote('当前环境暂不支持桌面通知权限请求，可先选择“提示音”或检查系统通知设置。')
      } else if (Notification.permission === 'default') {
        try {
          const result = await Notification.requestPermission()
          if (result !== 'granted') {
            setPermissionNote('系统未授予桌面通知权限，请在系统设置中允许后再开启。')
            return
          }
        } catch {
          setPermissionNote('无法请求桌面通知权限，可先使用“提示音”。')
          return
        }
      } else if (Notification.permission === 'denied') {
        setPermissionNote('桌面通知已被系统禁用，请在系统通知设置中重新开启。')
        return
      }
    }
    if (needsSound) playNotificationChime()
    onChange({ notificationMode: value }, '已更新任务通知方式')
  }

  const handleTestNotification = () => {
    const mode = settings.notificationMode
    const soundOk = mode === 'sound' || mode === 'notifications-and-sound'
    const desktopOk = mode === 'notifications' || mode === 'notifications-and-sound'
    if (soundOk) playNotificationChime()
    if (desktopOk) {
      const sent = sendDesktopNotification('Seitti 测试提醒', '采集任务完成或需要人工确认时将在此处提醒。')
      if (!sent) setPermissionNote('已触发测试提示；桌面系统通知需要授权后才能弹出。')
      else setPermissionNote(null)
    } else if (soundOk) {
      setPermissionNote('已播放提示音。')
    }
  }

  const toggleNavEntry = (id: NavEntryId) => {
    const hidden = settings.hiddenNavEntries.includes(id)
    const next = hidden
      ? settings.hiddenNavEntries.filter(entry => entry !== id)
      : [...settings.hiddenNavEntries, id]
    onChange({ hiddenNavEntries: next })
  }

  return (
    <div className="t3s-stack" aria-label="通用设置">
      <SettingsSection id="sec-startup" title="启动与会话">
        <SettingsRow
          id="setting-landing-page"
          title="默认启动页"
          resetAction={
            settings.defaultLandingPage !== DEFAULT_DEVICE_SETTINGS.defaultLandingPage ? (
              <SettingResetButton
                ariaLabel="恢复默认启动页"
                onClick={() =>
                  onChange({ defaultLandingPage: DEFAULT_DEVICE_SETTINGS.defaultLandingPage })
                }
              />
            ) : null
          }
          control={
            <select
              className="t3s-select"
              aria-label="默认启动页"
              value={settings.defaultLandingPage}
              onChange={e =>
                onChange(
                  { defaultLandingPage: e.target.value as LandingPageId },
                  '已更新默认启动页（下次启动生效）'
                )
              }
            >
              {LANDING_PAGE_OPTIONS.map(opt => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          }
        />

        <SettingsRow
          id="setting-default-permission"
          title="新会话默认权限"
          resetAction={
            settings.defaultPermissionMode !== DEFAULT_PERMISSION_MODE ? (
              <SettingResetButton
                ariaLabel="恢复默认运行权限"
                onClick={() => onChange({ defaultPermissionMode: DEFAULT_PERMISSION_MODE })}
              />
            ) : null
          }
          control={
            <select
              className="t3s-select"
              aria-label="新会话默认权限"
              value={settings.defaultPermissionMode}
              onChange={e =>
                onChange(
                  { defaultPermissionMode: e.target.value as PermissionMode },
                  '已更新新会话默认权限'
                )
              }
            >
              {PERMISSION_MODE_LIST.map(opt => (
                <option key={opt.mode} value={opt.mode}>
                  {opt.label}
                </option>
              ))}
            </select>
          }
        />
      </SettingsSection>

      <SettingsSection id="sec-notifications" title="通知">
        <SettingsRow
          id="setting-notification-mode"
          title="任务通知"
          status={permissionNote}
          resetAction={
            settings.notificationMode !== DEFAULT_DEVICE_SETTINGS.notificationMode ? (
              <SettingResetButton
                ariaLabel="恢复任务通知默认设置"
                onClick={() => {
                  setPermissionNote(null)
                  onChange({ notificationMode: DEFAULT_DEVICE_SETTINGS.notificationMode })
                }}
              />
            ) : null
          }
          control={
            <div className="t3s-control-pair">
              {settings.notificationMode !== 'off' && (
                <button type="button" className="quiet" onClick={handleTestNotification}>
                  测试提醒
                </button>
              )}
              <select
                className="t3s-select"
                aria-label="任务通知"
                value={settings.notificationMode}
                onChange={e => void handleNotificationModeChange(e.target.value as NotificationMode)}
              >
                {NOTIFICATION_MODE_OPTIONS.map(opt => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          }
        />

        <SettingsRow
          id="setting-in-app-notifications"
          title="应用内通知"
          resetAction={
            settings.inAppNotificationsEnabled !== DEFAULT_DEVICE_SETTINGS.inAppNotificationsEnabled ? (
              <SettingResetButton
                ariaLabel="恢复应用内通知默认设置"
                onClick={() =>
                  onChange({
                    inAppNotificationsEnabled: DEFAULT_DEVICE_SETTINGS.inAppNotificationsEnabled,
                  })
                }
              />
            ) : null
          }
          control={
            <SettingSwitch
              checked={settings.inAppNotificationsEnabled}
              label="应用内通知"
              onToggle={checked => onChange({ inAppNotificationsEnabled: checked })}
            />
          }
        />

        <SettingsRow
          id="setting-app-toast-duration"
          title="应用内通知显示时长"
          resetAction={
            settings.appToastDuration !== DEFAULT_DEVICE_SETTINGS.appToastDuration ? (
              <SettingResetButton
                ariaLabel="恢复应用内通知显示时长默认设置"
                onClick={() =>
                  onChange(
                    { appToastDuration: DEFAULT_DEVICE_SETTINGS.appToastDuration },
                    '已恢复应用内通知显示时长'
                  )
                }
              />
            ) : null
          }
          control={
            <select
              className="t3s-select"
              aria-label="应用内通知显示时长"
              value={settings.appToastDuration}
              onChange={e =>
                onChange(
                  { appToastDuration: e.target.value as AppToastDuration },
                  '已更新应用内通知显示时长'
                )
              }
            >
              {APP_TOAST_DURATION_OPTIONS.map(opt => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          }
        />
      </SettingsSection>

      <SettingsSection id="sec-sidebar" title="侧边栏">
        <SettingsRow
          id="setting-nav-entries"
          title="导航项"
          resetAction={
            settings.hiddenNavEntries.length > 0 ? (
              <SettingResetButton
                ariaLabel="显示全部导航项"
                onClick={() => onChange({ hiddenNavEntries: [] }, '已恢复全部侧边栏导航项')}
              />
            ) : null
          }
          control={
            <div className="t3s-popover-anchor" ref={navMenuRef}>
              <button
                type="button"
                className="t3s-menu-trigger"
                aria-expanded={navMenuOpen}
                aria-haspopup="menu"
                aria-label={`导航项：已开启 ${visibleNavCount}/${OPTIONAL_NAV_ENTRIES.length} 项`}
                onClick={() => setNavMenuOpen(open => !open)}
              >
                <span>
                  已开启 {visibleNavCount}/{OPTIONAL_NAV_ENTRIES.length} 项
                </span>
                <Icon icon={ChevronDown} />
              </button>
              {navMenuOpen && (
                <div className="t3s-nav-menu" role="menu" aria-label="选择侧边栏导航项">
                  {OPTIONAL_NAV_ENTRIES.map(entry => {
                    const checked = !settings.hiddenNavEntries.includes(entry.id)
                    return (
                      <label key={entry.id} className="t3s-nav-menu-item">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleNavEntry(entry.id)}
                        />
                        <span>{entry.label}</span>
                      </label>
                    )
                  })}
                </div>
              )}
            </div>
          }
        />

        <SettingsRow
          id="setting-sidebar-compact"
          title="默认折叠侧栏"
          resetAction={
            settings.sidebarCompactByDefault !== DEFAULT_DEVICE_SETTINGS.sidebarCompactByDefault ? (
              <SettingResetButton
                ariaLabel="恢复侧栏折叠默认设置"
                onClick={() => {
                  onChange({ sidebarCompactByDefault: DEFAULT_DEVICE_SETTINGS.sidebarCompactByDefault })
                  onCompactChange(DEFAULT_DEVICE_SETTINGS.sidebarCompactByDefault)
                }}
              />
            ) : null
          }
          control={
            <SettingSwitch
              checked={settings.sidebarCompactByDefault}
              label="默认折叠侧栏"
              onToggle={checked => {
                onChange({ sidebarCompactByDefault: checked })
                onCompactChange(checked)
              }}
            />
          }
        />
      </SettingsSection>

      <SettingsSection id="sec-confirmations" title="操作确认">
        <SettingsRow
          id="setting-confirm-delete"
          title="删除任务二次确认"
          resetAction={
            settings.confirmTaskDelete !== DEFAULT_DEVICE_SETTINGS.confirmTaskDelete ? (
              <SettingResetButton
                ariaLabel="恢复删除确认默认设置"
                onClick={() => onConfirmDeleteChange(DEFAULT_DEVICE_SETTINGS.confirmTaskDelete)}
              />
            ) : null
          }
          control={
            <SettingSwitch
              checked={settings.confirmTaskDelete}
              label="删除任务二次确认"
              onToggle={checked => onConfirmDeleteChange(checked)}
            />
          }
        />

        <SettingsRow
          id="setting-confirm-quit"
          title="退出快捷键确认"
          resetAction={
            settings.confirmQuitMode !== DEFAULT_DEVICE_SETTINGS.confirmQuitMode ? (
              <SettingResetButton
                ariaLabel="恢复退出确认默认设置"
                onClick={() => onChange({ confirmQuitMode: DEFAULT_DEVICE_SETTINGS.confirmQuitMode })}
              />
            ) : null
          }
          control={
            <select
              className="t3s-select"
              aria-label="退出快捷键确认"
              value={settings.confirmQuitMode}
              onChange={e =>
                onChange(
                  { confirmQuitMode: e.target.value as QuitConfirmMode },
                  '已更新退出确认方式'
                )
              }
            >
              {QUIT_CONFIRM_OPTIONS.map(opt => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          }
        />
      </SettingsSection>

      <SettingsSection id="sec-regional" title="日期与格式">
        <SettingsRow
          id="setting-timestamp-format"
          title="时间戳格式"
          resetAction={
            settings.timestampFormat !== DEFAULT_DEVICE_SETTINGS.timestampFormat ? (
              <SettingResetButton
                ariaLabel="恢复时间戳默认格式"
                onClick={() => onChange({ timestampFormat: DEFAULT_DEVICE_SETTINGS.timestampFormat })}
              />
            ) : null
          }
          control={
            <select
              className="t3s-select"
              aria-label="时间戳格式"
              value={settings.timestampFormat}
              onChange={e =>
                onChange(
                  { timestampFormat: e.target.value as TimestampFormat },
                  '已更新时间戳格式'
                )
              }
            >
              {TIMESTAMP_FORMAT_OPTIONS.map(opt => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          }
        />
      </SettingsSection>

      <SettingsSection id="sec-ai-display" title="AI 对话显示">
        <SettingsRow
          id="setting-ai-usage-token-format"
          title="AI 用量 Token 格式"
          status="仅影响 AI 对话用量明细中的 Token 数量显示；不会改动实际用量记录。"
          resetAction={
            settings.aiUsageTokenFormat !== DEFAULT_DEVICE_SETTINGS.aiUsageTokenFormat ? (
              <SettingResetButton
                ariaLabel="恢复 AI 用量 Token 格式默认设置"
                onClick={() =>
                  onChange(
                    { aiUsageTokenFormat: DEFAULT_DEVICE_SETTINGS.aiUsageTokenFormat },
                    '已恢复 AI 用量 Token 格式'
                  )
                }
              />
            ) : null
          }
          control={
            <select
              className="t3s-select"
              aria-label="AI 用量 Token 格式"
              value={settings.aiUsageTokenFormat}
              onChange={e =>
                onChange(
                  { aiUsageTokenFormat: e.target.value as AiUsageTokenFormat },
                  '已更新 AI 用量 Token 格式'
                )
              }
            >
              {AI_USAGE_TOKEN_FORMAT_OPTIONS.map(opt => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          }
        />

        <SettingsRow
          id="setting-ai-usage-details-default-expanded"
          title="AI 用量明细默认展开"
          resetAction={
            settings.aiUsageDetailsDefaultExpanded !==
            DEFAULT_DEVICE_SETTINGS.aiUsageDetailsDefaultExpanded ? (
              <SettingResetButton
                ariaLabel="恢复 AI 用量明细默认展开设置"
                onClick={() =>
                  onChange(
                    {
                      aiUsageDetailsDefaultExpanded:
                        DEFAULT_DEVICE_SETTINGS.aiUsageDetailsDefaultExpanded,
                    },
                    '已恢复 AI 用量明细默认展开'
                  )
                }
              />
            ) : null
          }
          control={
            <SettingSwitch
              checked={settings.aiUsageDetailsDefaultExpanded}
              label="AI 用量明细默认展开"
              onToggle={checked =>
                onChange(
                  { aiUsageDetailsDefaultExpanded: checked },
                  '已更新 AI 用量明细默认展开'
                )
              }
            />
          }
        />

        <SettingsRow
          id="setting-restore-prompt-on-stop"
          title="停止后恢复原提示词"
          status="仅手动急停且输入框为空、未改动时恢复本轮原文字；不恢复附件或技能，也不会自动发送。"
          resetAction={
            settings.restorePromptOnStop !== DEFAULT_DEVICE_SETTINGS.restorePromptOnStop ? (
              <SettingResetButton
                ariaLabel="恢复停止后恢复原提示词默认设置"
                onClick={() =>
                  onChange(
                    { restorePromptOnStop: DEFAULT_DEVICE_SETTINGS.restorePromptOnStop },
                    '已恢复停止后恢复原提示词默认设置'
                  )
                }
              />
            ) : null
          }
          control={
            <SettingSwitch
              checked={settings.restorePromptOnStop}
              label="停止后恢复原提示词"
              onToggle={checked =>
                onChange(
                  { restorePromptOnStop: checked },
                  checked ? '已开启停止后恢复原提示词' : '已关闭停止后恢复原提示词'
                )
              }
            />
          }
        />
      </SettingsSection>
    </div>
  )
}
