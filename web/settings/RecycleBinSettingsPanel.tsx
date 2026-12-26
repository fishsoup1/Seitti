import { useEffect, useMemo, useState } from 'react'
import { RotateCcw, Trash2 } from 'lucide-react'
import { Icon } from '../Icon'
import { readNativeTrash, sendRecycle } from '../flow-workbench/task-recycle'
import {
  formatTaskDeletedTime,
  notifyTaskTrashRestored,
  readBrowserTaskTrash,
  taskFieldNames,
  writeBrowserTaskTrash,
} from '../flow-workbench/task-library'
import type { TaskTrashEntry } from '../flow-workbench/task-library'
import { SettingsBanner, SettingsEmpty, SettingsRow, SettingsSection } from './SettingsPrimitives'

export type RecycleBinSettingsPanelProps = {
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  onToast?: (msg: string, error?: boolean) => void
}

function isNativeEntry(entry: TaskTrashEntry): boolean {
  return entry.batchId.startsWith('dbtrash_')
}

function restorePayload(entry: TaskTrashEntry): Record<string, unknown> {
  const task = entry.task
  return {
    id: task.id,
    name: task.name,
    group: task.group,
    batch: entry.batchId,
    ...(!isNativeEntry(entry)
      ? {
          legacy: {
            id: task.id,
            name: task.name,
            group: task.group,
            urls: task.urls,
            urlSource: task.urlSource,
            workflow: task.doc,
            fields: taskFieldNames(task.doc),
            settings: task.settings,
            status: 'ready',
          },
        }
      : {}),
  }
}

export function RecycleBinSettingsPanel({
  invokeHost,
  onToast,
}: RecycleBinSettingsPanelProps) {
  const [trash, setTrash] = useState<TaskTrashEntry[]>(() => readBrowserTaskTrash())
  const [loading, setLoading] = useState(Boolean(invokeHost))
  const [restoring, setRestoring] = useState(false)
  const [confirmClearLegacy, setConfirmClearLegacy] = useState(false)
  const [error, setError] = useState('')

  async function refresh(): Promise<void> {
    setError('')
    const legacy = readBrowserTaskTrash()
    if (!invokeHost) {
      setTrash(legacy)
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const native = await readNativeTrash(invokeHost)
      const nativeIds = new Set(native.map(entry => entry.task.id))
      setTrash([...native, ...legacy.filter(entry => !nativeIds.has(entry.task.id))])
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setTrash(legacy)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invokeHost])

  const legacyEntries = useMemo(() => trash.filter(entry => !isNativeEntry(entry)), [trash])

  async function restoreEntries(entries: TaskTrashEntry[]): Promise<void> {
    if (restoring || loading || entries.length === 0) return
    setError('')
    setRestoring(true)
    try {
      if (invokeHost) {
        await sendRecycle(invokeHost, 'restore', entries.map(restorePayload))
      }
      const ids = new Set(entries.map(entry => entry.task.id))
      const nextLegacy = readBrowserTaskTrash().filter(entry => !ids.has(entry.task.id))
      writeBrowserTaskTrash(nextLegacy, false)
      setTrash(prev => prev.filter(entry => !ids.has(entry.task.id)))
      notifyTaskTrashRestored(entries)
      onToast?.(`已恢复 ${entries.length} 个任务`)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setRestoring(false)
    }
  }

  function clearLegacyCache(): void {
    if (restoring || loading) return
    if (!confirmClearLegacy) {
      setConfirmClearLegacy(true)
      return
    }
    try {
      setError('')
      writeBrowserTaskTrash([], true)
      setTrash(prev => prev.filter(entry => isNativeEntry(entry)))
      setConfirmClearLegacy(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <div className="t3s-stack" aria-label="回收站">
      <SettingsSection
        id="setting-trash-section"
        title="任务回收站"
        headerAction={
          <div className="t3s-trash-actions">
            <button
              type="button"
              className="quiet"
              disabled={loading || restoring}
              onClick={() => void refresh()}
            >
              刷新
            </button>
            {trash.length > 0 && (
              <button
                type="button"
                disabled={loading || restoring}
                onClick={() => void restoreEntries(trash)}
              >
                <Icon icon={RotateCcw} size={14} />
                {restoring ? '恢复中…' : `恢复全部 (${trash.length})`}
              </button>
            )}
          </div>
        }
      >
        {error && <SettingsBanner tone="bad">{error}</SettingsBanner>}
        {loading ? (
          <SettingsEmpty inline role="status" title="正在读取回收站…" />
        ) : trash.length === 0 ? (
          <SettingsEmpty
            inline
            icon={<Icon icon={Trash2} size={22} />}
            title="回收站是空的"
          />
        ) : (
          <>
            {trash.map(entry => (
              <SettingsRow
                key={`${entry.batchId}:${entry.task.id}`}
                title={<span className="t3s-trash-name" title={entry.task.name}>{entry.task.name}</span>}
                status={
                  <span className="t3s-trash-meta">
                    {isNativeEntry(entry) ? '本机回收站' : '旧版缓存'} · {entry.task.group} · 删除于{' '}
                    {formatTaskDeletedTime(entry.deletedAtMs)}
                  </span>
                }
                control={
                  <button
                    type="button"
                    disabled={restoring || loading}
                    onClick={() => void restoreEntries([entry])}
                  >
                    <Icon icon={RotateCcw} size={14} />
                    恢复
                  </button>
                }
              />
            ))}
            {legacyEntries.length > 0 && (
              <div className="t3s-trash-legacy-foot">
                <span>旧版浏览器缓存 {legacyEntries.length} 条，保留 30 天</span>
                <button
                  type="button"
                  className="quiet t3s-danger-text"
                  disabled={restoring || loading}
                  onClick={clearLegacyCache}
                >
                  {confirmClearLegacy ? '确认清理旧版缓存？' : '清理旧版缓存'}
                </button>
              </div>
            )}
          </>
        )}
      </SettingsSection>
    </div>
  )
}