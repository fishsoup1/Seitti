import { useEffect, useState } from 'react'
import {
  SettingSwitch,
  SettingsBadge,
  SettingsBanner,
  SettingsRow,
  SettingsSection,
  SettingsSubpanel,
} from '../settings/SettingsPrimitives'

type ScheduleRow = {
  id: string
  taskId: string
  taskName: string
  cronExpr: string
  intervalMin: number
  overlapPolicy: string
  enabled: boolean
  lastRunAt: string
}

type NotifierRow = {
  id: string
  kind: 'desktop' | 'webhook' | 'smtp'
  name: string
  config: Record<string, unknown>
  hasSecret: boolean
  enabled: boolean
}

type DesktopPrefs = {
  minimizeToTrayOnClose: boolean
  launchOnStartup: boolean
  notifyOnHumanPause: boolean
  notifyOnFailure: boolean
  notifyOnComplete: boolean
}

type MetricsSummary = {
  runsTotal: number
  runsOk: number
  runsFailed: number
  successRate: number
  rowsCaptured: number
  proxyErrors: number
  aiTokens: number
  activeSchedules: number
}

export type SchedulerAndNotifyPanelProps = {
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
}

export function SchedulerAndNotifyPanel({ invokeHost }: SchedulerAndNotifyPanelProps) {
  const [schedules, setSchedules] = useState<ScheduleRow[]>([])
  const [schedPaused, setSchedPaused] = useState(false)
  const [notifiers, setNotifiers] = useState<NotifierRow[]>([])
  const [prefs, setPrefs] = useState<DesktopPrefs>({
    minimizeToTrayOnClose: true,
    launchOnStartup: false,
    notifyOnHumanPause: true,
    notifyOnFailure: true,
    notifyOnComplete: false,
  })
  const [metricsDays, setMetricsDays] = useState<7 | 30>(7)
  const [metrics, setMetrics] = useState<MetricsSummary | null>(null)
  const [taskId, setTaskId] = useState('')
  const [cronExpr, setCronExpr] = useState('0 */2 * * *')
  const [intervalMin, setIntervalMin] = useState('')
  const [overlapPolicy, setOverlapPolicy] = useState<'skip' | 'queue'>('skip')
  const [ntfKind, setNtfKind] = useState<'webhook' | 'smtp' | 'desktop'>('webhook')
  const [ntfName, setNtfName] = useState('')
  const [whPreset, setWhPreset] = useState<'feishu' | 'dingtalk' | 'wecom' | 'bark' | 'generic'>('feishu')
  const [whUrl, setWhUrl] = useState('')
  const [smtpHost, setSmtpHost] = useState('')
  const [smtpPort, setSmtpPort] = useState('587')
  const [smtpFrom, setSmtpFrom] = useState('')
  const [smtpTo, setSmtpTo] = useState('')
  const [smtpUser, setSmtpUser] = useState('')
  const [ntfSecret, setNtfSecret] = useState('')
  const [notice, setNotice] = useState('')

  async function refreshAll(days: 7 | 30 = metricsDays) {
    if (!invokeHost) return
    try {
      const [sRes, nRes, pRes, mRes] = await Promise.all([
        invokeHost('flow_v2_scheduler', { action: 'list', payload: {} }) as Promise<Record<string, unknown>>,
        invokeHost('flow_v2_notifier', { action: 'list', payload: {} }) as Promise<Record<string, unknown>>,
        invokeHost('flow_v2_scheduler', { action: 'get_desktop_prefs', payload: {} }) as Promise<Record<string, unknown>>,
        invokeHost('flow_v2_scheduler', { action: 'metrics', payload: { days } }) as Promise<Record<string, unknown>>,
      ])
      setSchedules(Array.isArray(sRes.schedules) ? (sRes.schedules as ScheduleRow[]) : [])
      setSchedPaused(Boolean(sRes.paused))
      setNotifiers(Array.isArray(nRes.notifiers) ? (nRes.notifiers as NotifierRow[]) : [])
      if (pRes.prefs && typeof pRes.prefs === 'object') setPrefs(pRes.prefs as DesktopPrefs)
      if (mRes.summary && typeof mRes.summary === 'object') setMetrics(mRes.summary as MetricsSummary)
    } catch (e) {
      setNotice(`读取调度与通知配置失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  useEffect(() => {
    void refreshAll(metricsDays)
  }, [invokeHost, metricsDays])

  async function handleAddSchedule() {
    if (!invokeHost || !taskId.trim()) return
    try {
      await invokeHost('flow_v2_scheduler', {
        action: 'upsert',
        payload: {
          taskId: taskId.trim(),
          cronExpr: cronExpr.trim(),
          intervalMin: Number(intervalMin) || 0,
          overlapPolicy,
          enabled: true,
        },
      })
      setNotice(`已保存任务 ${taskId.trim()} 的定时计划`)
      await refreshAll()
    } catch (e) {
      setNotice(`保存定时计划失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  async function handleAddNotifier() {
    if (!invokeHost) return
    try {
      const config =
        ntfKind === 'webhook'
          ? { url: whUrl.trim(), preset: whPreset }
          : ntfKind === 'smtp'
            ? {
                host: smtpHost.trim(),
                port: Number(smtpPort) || 587,
                from: smtpFrom.trim(),
                to: smtpTo.trim(),
                username: smtpUser.trim(),
                useTls: 'starttls',
              }
            : {}
      await invokeHost('flow_v2_notifier', {
        action: 'upsert',
        payload: { kind: ntfKind, name: ntfName.trim(), config, secret: ntfSecret, enabled: true },
      })
      setNtfName('')
      setNtfSecret('')
      setNotice('已保存通知渠道（密钥/密码已写入 Windows 凭据库）')
      await refreshAll()
    } catch (e) {
      setNotice(`保存通知渠道失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  async function patchPrefs(next: Partial<DesktopPrefs>) {
    if (!invokeHost) return
    try {
      const res = (await invokeHost('flow_v2_scheduler', {
        action: 'set_desktop_prefs',
        payload: next,
      })) as { prefs?: DesktopPrefs }
      if (res.prefs) setPrefs(res.prefs)
      setNotice('已更新托盘与通知行为偏好')
    } catch (e) {
      setNotice(`更新偏好失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  return (
    <div className="t3s-stack" aria-label="定时调度、通知与托盘指标">
      {notice && <SettingsBanner>{notice}</SettingsBanner>}

      <SettingsSection
        id="setting-schedule-metrics"
        title="运行指标"
        headerAction={
          <div className="t3s-segmented" role="group" aria-label="统计周期">
            <button
              type="button"
              aria-pressed={metricsDays === 7}
              onClick={() => setMetricsDays(7)}
            >
              近 7 天
            </button>
            <button
              type="button"
              aria-pressed={metricsDays === 30}
              onClick={() => setMetricsDays(30)}
            >
              近 30 天
            </button>
          </div>
        }
      >
        <div className="t3s-metric-grid" aria-label="本地运行指标看板">
          <div className="t3s-metric-cell">
            <span className="t3s-metric-label">成功率</span>
            <span className="t3s-metric-value" data-tone={metrics && metrics.runsTotal > 0 ? 'ok' : undefined}>
              {metrics && metrics.runsTotal > 0 ? `${metrics.successRate}%` : '—'}
            </span>
          </div>
          <div className="t3s-metric-cell">
            <span className="t3s-metric-label">总运行</span>
            <span className="t3s-metric-value">{metrics?.runsTotal ?? 0}</span>
          </div>
          <div className="t3s-metric-cell">
            <span className="t3s-metric-label">抓取行数</span>
            <span className="t3s-metric-value">{metrics?.rowsCaptured ?? 0}</span>
          </div>
          <div className="t3s-metric-cell">
            <span className="t3s-metric-label">代理错误</span>
            <span className="t3s-metric-value" data-tone={(metrics?.proxyErrors ?? 0) > 0 ? 'warn' : undefined}>
              {metrics?.proxyErrors ?? 0}
            </span>
          </div>
          <div className="t3s-metric-cell">
            <span className="t3s-metric-label">AI Token</span>
            <span className="t3s-metric-value">{metrics?.aiTokens ?? 0}</span>
          </div>
          <div className="t3s-metric-cell">
            <span className="t3s-metric-label">活跃计划</span>
            <span className="t3s-metric-value">
              {metrics?.activeSchedules ?? schedules.filter(s => s.enabled).length}
            </span>
          </div>
        </div>
      </SettingsSection>

      <SettingsSection
        id="setting-schedule-tray-group"
        title="托盘与后台告警"
      >
        <div aria-label="托盘常驻与开机自启">
          <SettingsRow
            id="setting-schedule-minimize-tray"
            title="关闭窗口最小化到托盘"
            control={
              <SettingSwitch
                checked={prefs.minimizeToTrayOnClose}
                label="关闭窗口最小化到托盘保持后台定时运行"
                onToggle={checked => void patchPrefs({ minimizeToTrayOnClose: checked })}
              />
            }
          />
          <SettingsRow
            id="setting-schedule-launch-startup"
            title="Windows 开机自启"
            control={
              <SettingSwitch
                checked={prefs.launchOnStartup}
                label="Windows 开机自启（最小化至托盘）"
                onToggle={checked => void patchPrefs({ launchOnStartup: checked })}
              />
            }
          />
          <SettingsRow
            id="setting-schedule-human-alert"
            title="后台遇人机校验推送告警"
            control={
              <SettingSwitch
                checked={prefs.notifyOnHumanPause}
                label="后台遇人机校验保存断点并推送告警"
                onToggle={checked => void patchPrefs({ notifyOnHumanPause: checked })}
              />
            }
          />
        </div>
      </SettingsSection>

      <SettingsSection
        id="setting-schedule-plan"
        title="无人值守定时计划"
        headerAction={
          <button
            type="button"
            onClick={() =>
              void invokeHost?.('flow_v2_scheduler', { action: 'set_paused', payload: { paused: !schedPaused } }).then(() => refreshAll())
            }
          >
            {schedPaused ? '恢复全局调度' : '暂停全局调度'}
          </button>
        }
      >
        <SettingsSubpanel ariaLabel="无人值守定时计划">
          <div className="t3s-form-grid">
            <label className="t3s-field">
              <span className="t3s-field-label">任务 ID</span>
              <input
                type="text"
                className="t3s-input t3s-input-mono"
                placeholder="例如：task_xxx"
                value={taskId}
                onChange={e => setTaskId(e.target.value)}
              />
            </label>
            <label className="t3s-field">
              <span className="t3s-field-label">Cron 表达式</span>
              <input
                type="text"
                className="t3s-input t3s-input-mono"
                placeholder="0 */2 * * *"
                value={cronExpr}
                onChange={e => setCronExpr(e.target.value)}
              />
            </label>
            <label className="t3s-field">
              <span className="t3s-field-label">间隔分钟（可选）</span>
              <input
                type="number"
                className="t3s-input t3s-input-mono"
                min={0}
                placeholder="留空则按 Cron 执行"
                value={intervalMin}
                onChange={e => setIntervalMin(e.target.value)}
              />
            </label>
            <label className="t3s-field">
              <span className="t3s-field-label">重叠策略</span>
              <select
                className="t3s-select"
                value={overlapPolicy}
                onChange={e => setOverlapPolicy(e.target.value as 'skip' | 'queue')}
              >
                <option value="skip">重叠跳过 (skip)</option>
                <option value="queue">重叠排队 (queue)</option>
              </select>
            </label>
          </div>
          <div className="t3s-form-actions">
            <button type="button" className="primary" onClick={() => void handleAddSchedule()}>
              添加计划
            </button>
          </div>
          {schedules.length > 0 && (
            <div className="t3s-item-list">
              {schedules.map(s => (
                <div key={s.id} className="t3s-item-row">
                  <div className="t3s-item-main">
                    <div className="t3s-item-title">
                      <SettingsBadge tone={s.enabled ? 'ok' : 'warn'} dot>
                        {s.enabled ? '启用' : '暂停'}
                      </SettingsBadge>
                      <span>{s.taskName}</span>
                      <code>{s.taskId}</code>
                    </div>
                    <span className="t3s-item-meta">
                      {s.cronExpr || `每 ${s.intervalMin} 分钟`} · {s.overlapPolicy}
                      {s.lastRunAt ? ` · 上次 ${s.lastRunAt}` : ''}
                    </span>
                  </div>
                  <div className="t3s-item-actions">
                    <button
                      type="button"
                      className="quiet"
                      onClick={() => void invokeHost?.('flow_v2_scheduler', { action: 'run_now', payload: { taskId: s.taskId, background: true } }).then(() => setNotice(`已触发后台运行：${s.taskName}`))}
                    >
                      立即运行
                    </button>
                    <button
                      type="button"
                      className="stop"
                      onClick={() => void invokeHost?.('flow_v2_scheduler', { action: 'delete', payload: { id: s.id } }).then(() => refreshAll())}
                    >
                      删除
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </SettingsSubpanel>
      </SettingsSection>

      <SettingsSection
        id="setting-schedule-notifiers"
        title="多渠道通知"
      >
        <SettingsSubpanel ariaLabel="多渠道通知配置">
          <div className="t3s-form-grid">
            <label className="t3s-field">
              <span className="t3s-field-label">通道类型</span>
              <select
                className="t3s-select"
                value={ntfKind}
                onChange={e => setNtfKind(e.target.value as 'webhook' | 'smtp' | 'desktop')}
              >
                <option value="webhook">Webhook</option>
                <option value="smtp">SMTP 邮件</option>
                <option value="desktop">Windows 桌面通知</option>
              </select>
            </label>
            <label className="t3s-field">
              <span className="t3s-field-label">通道名称</span>
              <input
                type="text"
                className="t3s-input"
                placeholder="例如：运维告警群"
                value={ntfName}
                onChange={e => setNtfName(e.target.value)}
              />
            </label>
            {ntfKind === 'webhook' && (
              <>
                <label className="t3s-field">
                  <span className="t3s-field-label">Webhook 预设</span>
                  <select
                    className="t3s-select"
                    value={whPreset}
                    onChange={e => setWhPreset(e.target.value as typeof whPreset)}
                  >
                    <option value="feishu">飞书</option>
                    <option value="dingtalk">钉钉</option>
                    <option value="wecom">企业微信</option>
                    <option value="bark">Bark</option>
                    <option value="generic">通用 JSON</option>
                  </select>
                </label>
                <label className="t3s-field">
                  <span className="t3s-field-label">Webhook URL</span>
                  <input
                    type="url"
                    className="t3s-input t3s-input-mono"
                    placeholder="https://..."
                    value={whUrl}
                    onChange={e => setWhUrl(e.target.value)}
                  />
                </label>
              </>
            )}
            {ntfKind === 'smtp' && (
              <>
                <label className="t3s-field">
                  <span className="t3s-field-label">SMTP 主机</span>
                  <input
                    type="text"
                    className="t3s-input t3s-input-mono"
                    placeholder="smtp.example.com"
                    value={smtpHost}
                    onChange={e => setSmtpHost(e.target.value)}
                  />
                </label>
                <label className="t3s-field">
                  <span className="t3s-field-label">端口</span>
                  <input
                    type="number"
                    className="t3s-input t3s-input-mono"
                    placeholder="587"
                    value={smtpPort}
                    onChange={e => setSmtpPort(e.target.value)}
                  />
                </label>
                <label className="t3s-field">
                  <span className="t3s-field-label">发件人 From</span>
                  <input
                    type="email"
                    className="t3s-input"
                    placeholder="bot@example.com"
                    value={smtpFrom}
                    onChange={e => setSmtpFrom(e.target.value)}
                  />
                </label>
                <label className="t3s-field">
                  <span className="t3s-field-label">收件人 To</span>
                  <input
                    type="email"
                    className="t3s-input"
                    placeholder="you@example.com"
                    value={smtpTo}
                    onChange={e => setSmtpTo(e.target.value)}
                  />
                </label>
                <label className="t3s-field">
                  <span className="t3s-field-label">用户名</span>
                  <input
                    type="text"
                    className="t3s-input"
                    placeholder="SMTP 登录账号"
                    value={smtpUser}
                    onChange={e => setSmtpUser(e.target.value)}
                  />
                </label>
                <label className="t3s-field">
                  <span className="t3s-field-label">授权码 / 密码（存凭据库）</span>
                  <input
                    type="password"
                    className="t3s-input t3s-input-mono"
                    placeholder="留空不修改"
                    value={ntfSecret}
                    onChange={e => setNtfSecret(e.target.value)}
                  />
                </label>
              </>
            )}
          </div>
          <div className="t3s-form-actions">
            <button type="button" className="primary" onClick={() => void handleAddNotifier()}>
              保存通道
            </button>
          </div>
          {notifiers.length > 0 && (
            <div className="t3s-item-list">
              {notifiers.map(n => (
                <div key={n.id} className="t3s-item-row">
                  <div className="t3s-item-main">
                    <div className="t3s-item-title">
                      <SettingsBadge tone={n.enabled ? 'ok' : 'warn'}>{n.kind.toUpperCase()}</SettingsBadge>
                      <span>{n.name}</span>
                      {n.hasSecret && <SettingsBadge>密钥已加密</SettingsBadge>}
                    </div>
                  </div>
                  <div className="t3s-item-actions">
                    <button
                      type="button"
                      className="quiet"
                      onClick={() =>
                        void invokeHost?.('flow_v2_notifier', { action: 'test', payload: { id: n.id } }).then(r =>
                          setNotice(`测试通知：${JSON.stringify(r)}`)
                        )
                      }
                    >
                      发送测试通知
                    </button>
                    <button
                      type="button"
                      className="stop"
                      onClick={() => void invokeHost?.('flow_v2_notifier', { action: 'delete', payload: { id: n.id } }).then(() => refreshAll())}
                    >
                      删除
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </SettingsSubpanel>
      </SettingsSection>
    </div>
  )
}
