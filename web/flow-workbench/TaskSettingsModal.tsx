import {OrdinarySchedulePanel,type OrdinaryScheduleProps} from './OrdinarySchedulePanel'
import {OrdinaryDatabaseExportPanel} from './OrdinaryDatabaseExportPanel'
import {alertChannel,localAlertEvents} from './ordinary-auto-export'
import { OrdinaryRuleRestore } from './OrdinaryRuleRestore'
import type { OrdinaryRuleRestoreProps } from './OrdinaryRuleRestore'
import { nextOrdinaryInterval, ordinaryAnchor, ordinaryInterval, saveOrdinaryInterval } from './ordinary-schedule-plan'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { DEFAULT_USER_AGENT } from './task-library'
import type { FlowTaskSettings, NotificationRuleItem } from './task-library'

export type TaskSettingsTabKey =
  | 'schedule'
  | 'autoExport'
  | 'collect'
  | 'antiBan'
  | 'download'
  | 'notify'

export type TaskSettingsModalProps = {
  ordinaryNotices?: boolean
  ordinaryRuleRestore?: OrdinaryRuleRestoreProps
  ordinarySchedule?: OrdinaryScheduleProps
  taskName: string
  settings: FlowTaskSettings
  initialTab?: TaskSettingsTabKey
  onSave: (next: FlowTaskSettings,stillHere?:()=>boolean,baseline?:FlowTaskSettings) => void|Promise<void>
  onClose: () => void
}

const BUILTIN_UAS = [
  DEFAULT_USER_AGENT,
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
]

export function TaskSettingsModal({
  taskName,
  settings: incomingSettings,
  initialTab = 'schedule', ordinaryNotices=false, ordinaryRuleRestore,ordinarySchedule,
  onSave,
  onClose,
}: TaskSettingsModalProps) {
  const [openedSettings]=useState(()=>structuredClone(incomingSettings)),settings=openedSettings
  const waiting=useRef(false),alive=useRef(true),[pending,setPending]=useState(false)
  const [restorePending,setRestorePending]=useState(false)
  useLayoutEffect(()=>{alive.current=true;return()=>{alive.current=false}},[])
  useEffect(()=>{setRestorePending(false)},[ordinaryRuleRestore?.taskId])
  const [tab, setTab] = useState<TaskSettingsTabKey>(initialTab)
  const [draft, setDraft] = useState<FlowTaskSettings>(() => structuredClone(settings))
  const [editingSchedule, setEditingSchedule] = useState(false)
  const [intervalText, setIntervalText] = useState(String(settings.scheduleMinutes))
  const [editingAutoExport, setEditingAutoExport] = useState(false)
  const [addingUa, setAddingUa] = useState(false)
  const [newUaText, setNewUaText] = useState('')
  const [formError, setFormError] = useState('')
  const [pickedLocalEvent,selectLocalEvent]=useState<string>(localAlertEvents[0]![1])
  const [newNotifyEvent, setNewNotifyEvent] = useState('任务异常退出或零条数据')

  const [, refreshPlanTime] = useState(0)
  const scheduleChanged = ordinaryNotices && (draft.scheduleEnabled !== settings.scheduleEnabled || intervalText !== String(settings.scheduleMinutes))
  const scheduleNeedsAnchor = !!(ordinaryNotices && tab === 'schedule' && draft.scheduleEnabled && ordinaryAnchor(settings.scheduleAnchorUtc) === undefined)
  const nextPlan = ordinaryNotices && draft.scheduleEnabled && !scheduleChanged ? nextOrdinaryInterval(settings.scheduleAnchorUtc, settings.scheduleMinutes) : undefined
  const nextTimestamp = nextPlan?.getTime()
  useEffect(() => {
    if (tab !== 'schedule' || nextTimestamp === undefined) return
    const timer = window.setTimeout(() => refreshPlanTime(t => t + 1), Math.max(1, nextTimestamp - Date.now() + 1))
    return () => window.clearTimeout(timer)
  }, [nextTimestamp, tab])
  const isDirty = scheduleChanged || scheduleNeedsAnchor || JSON.stringify(draft) !== JSON.stringify(settings)

  const uaOptions = useMemo(() => {
    const custom = draft.customUserAgents ?? []
    const cur = draft.userAgent ? [draft.userAgent] : []
    return [...new Set([...BUILTIN_UAS, ...custom, ...cur])]
  }, [draft.customUserAgents, draft.userAgent])

  function patch(partial: Partial<FlowTaskSettings>): void {
    setFormError('')
    setDraft(prev => ({ ...prev, ...partial }))
  }

  function submitSettings(next:FlowTaskSettings){
    if(waiting.current)return;waiting.current=true;setPending(true)
    void (async()=>{try{await onSave(next,()=>alive.current,openedSettings)}catch(e){if(alive.current){const msg=String(e);setFormError(msg.includes('settings-conflict')?'这些设置已被修改，本次未覆盖。请核对后再保存。':msg.includes('unsupported-offline-setting')?'此离线草稿仅支持普通文件格式、命名和冲突偏好；没有改动任务设置。':msg.includes('unsupported-ordinary-setting')?'本机普通任务只保存间隔计划、文件导出和工作台通知设置；其他配置未更改。':'任务库未确认设置已保存。当前修改仍在，可重试。')}}finally{waiting.current=false;if(alive.current)setPending(false)}})()
  }
  function handleSaveTab(): void {
    if(waiting.current)return
    setFormError('')
    if (!(draft.userAgent ?? '').trim()) {
      setFormError('浏览器版本 (User-Agent) 不能为空。')
      return
    }
    if (!draft.downloadDir.trim()) {
      setFormError('文件保存路径不能为空。')
      return
    }
    if (ordinaryNotices && (scheduleChanged || scheduleNeedsAnchor)) {
      const result = saveOrdinaryInterval(draft, settings, intervalText)
      if (!result.settings) { setFormError(result.error ?? '定时设置无效。'); return }
      submitSettings(result.settings)
      return
    }
    submitSettings(draft)
  }

  function handleCancelChanges(): void {
    setDraft(structuredClone(settings))
    setIntervalText(String(settings.scheduleMinutes))
    setFormError('')
    setEditingSchedule(false)
    setEditingAutoExport(false)
    setAddingUa(false)
  }

  function handleAddCustomUa(): void {
    const clean = newUaText.trim()
    if (!clean) {
      setFormError('自定义 UA 不能为空。')
      return
    }
    const existing = draft.customUserAgents ?? []
    patch({
      customUserAgents: [...new Set([...existing, clean])],
      userAgent: clean,
    })
    setNewUaText('')
    setAddingUa(false)
  }

  function handleCreateNotification(): void {
    if(ordinaryNotices&&draft.notificationRules?.some(r=>r.event===pickedLocalEvent&&r.channel===alertChannel))return
    const rule: NotificationRuleItem = {
      id: `ntf_${Date.now().toString(36)}`,
      event: ordinaryNotices?pickedLocalEvent:newNotifyEvent.trim() || '任务运行异常预警',
      channel: ordinaryNotices?alertChannel:'本机桌面通知',
      enabled: true,
    }
    patch({
      notificationRules: [...(draft.notificationRules ?? []), rule],
    })
  }

  return (
    <div className="fw2-modal-backdrop" aria-busy={pending || restorePending} role="dialog" aria-modal="true" aria-label="任务设置弹窗">
      <div className="fw2-modal-card fw2-modal-wide">
        <div className="fw2-pane-head">
          <strong>{taskName} - 设置</strong>
          <button type="button" aria-label="关闭任务设置" onClick={onClose}>
            ×
          </button>
        </div>

        <div className="fw2-settings-shell">
          <nav className="fw2-settings-nav" aria-label="任务设置分类">
            {(
              [
                ['schedule', '定时配置'],
                ['autoExport', '自动导出'],
                ['collect', '采集设置'],
                ['antiBan', '智能防封'],
                ['download', '下载设置'],
                ['notify', '预警通知'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                data-active={tab === key}
                onClick={() => setTab(key)}
              >
                {label}
              </button>
            ))}
          </nav>

          <div className="fw2-pane-body">
            {formError && (
              <div className="fw2-issue" data-level="error" role="alert">
                {formError}
              </div>
            )}

            {ordinaryRuleRestore && (
              <OrdinaryRuleRestore
                {...ordinaryRuleRestore}
                onPendingChange={value => {
                  if (alive.current) setRestorePending(value)
                  ordinaryRuleRestore.onPendingChange?.(value)
                }}
              />
            )}

            {/* Tab 1: 定时配置 */}
            {tab === 'schedule' && (
              <div className="fw2-form-row" aria-label="定时配置页签">
                <strong>定时采集</strong>
                <div className="fw2-cand">
                  <div className="fw2-cand-head">
                    <span>
                      本地采集：
                      {draft.scheduleEnabled
                        ? `每 ${draft.scheduleMinutes} 分钟`
                        : draft.scheduleSummary || '未设置'}
                    </span>
                    <button type="button" onClick={() => setEditingSchedule(v => !v)}>
                      编辑
                    </button>
                  </div>
                  {ordinaryNotices && draft.scheduleEnabled && <small>
                    {nextPlan ? <>{ordinarySchedule?'间隔参考时间（仅配置）：':'下次计划时间（本机，不自动启动）：'}<time dateTime={nextPlan.toISOString()}>{nextPlan.toLocaleString()}</time></> : '保存后计算下次计划时间。'}
                  </small>}
                  {editingSchedule && (
                    <div className="fw2-inline">
                      <label className="fw2-check">
                        <input
                          type="checkbox"
                          checked={draft.scheduleEnabled}
                          onChange={e =>
                            patch({
                              scheduleEnabled: e.target.checked,
                              scheduleSummary: e.target.checked
                                ? `每 ${draft.scheduleMinutes} 分钟`
                                : '未设置',
                            })
                          }
                        />
                        <span>{ordinaryNotices ? '启用本地间隔计划' : '启用本地定时'}</span>
                      </label>
                      <label className="fw2-inline">
                        <span>间隔（分钟）</span>
                        <input
                          type="number"
                          min={1}
                          max={10080}
                          value={ordinaryNotices ? intervalText : draft.scheduleMinutes}
                          onChange={e => {
                            if (ordinaryNotices) {
                              const raw=e.target.value; setIntervalText(raw); setFormError('')
                              const n=ordinaryInterval(raw)
                              if (n !== undefined) patch({scheduleMinutes:n,scheduleSummary:draft.scheduleEnabled ? '每 '+n+' 分钟' : '未设置'})
                              return
                            }
                            const mins = Math.max(1, Number(e.target.value) || 15)
                            patch({
                              scheduleMinutes: mins,
                              scheduleSummary: draft.scheduleEnabled ? `每 ${mins} 分钟` : '未设置',
                            })
                          }}
                        />
                      </label>
                    </div>
                  )}
                </div>
                {ordinarySchedule&&<>
                  <OrdinarySchedulePanel key={ordinarySchedule.taskId} {...ordinarySchedule} savedEnabled={settings.scheduleEnabled} savedMinutes={settings.scheduleMinutes} dirty={isDirty||pending||restorePending}/>
                  <OrdinaryDatabaseExportPanel key={`db-${ordinarySchedule.taskId}`} taskId={ordinarySchedule.taskId} invokeHost={ordinarySchedule.invokeHost}/>
                </>}
              </div>
            )}

            {/* Tab 2: 自动导出 */}
            {tab === 'autoExport' && (
              <div className="fw2-form-row" aria-label="自动导出页签">
                <strong>自动导出</strong>
                <div className="fw2-cand">
                  <strong>本地采集</strong>
                  <div className="fw2-cand-head">
                    <span>
                      导出到本地文件：
                      {draft.autoExportEnabled
                        ? `本地文件 / ${draft.filenameTemplate}.${draft.autoExportFormat.toLowerCase()}`
                        : draft.autoExportLocalSummary || '未设置'}
                    </span>
                    <button type="button" onClick={() => setEditingAutoExport(v => !v)}>
                      编辑
                    </button>
                  </div>
                  {editingAutoExport && (
                    <div className="fw2-inline">
                      <label className="fw2-check">
                        <input
                          type="checkbox"
                          checked={draft.autoExportEnabled}
                          onChange={e => patch({ autoExportEnabled: e.target.checked })}
                        />
                        <span>采集完成后自动导出</span>
                      </label>
                      <select
                        aria-label="自动导出文件格式"
                        value={draft.autoExportFormat}
                        onChange={e =>
                          patch({
                            autoExportFormat: e.target.value as FlowTaskSettings['autoExportFormat'],
                          })
                        }
                      >
                        <option value="Xlsx">Excel(xlsx)</option>
                        <option value="Csv">CSV文件</option>
                        <option value="Json">JSON</option>
                        <option value="Html">HTML文件</option>
                        <option value="Xml">Xml</option>
                        <option value="Sqlite">SQLite</option>
                      </select>
                      <label className="fw2-check">
                        <input
                          type="checkbox"
                          checked={draft.exportEmptyFile}
                          onChange={e => patch({ exportEmptyFile: e.target.checked })}
                        />
                        <span>0 条也导出空文件</span>
                      </label>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Tab 3: 采集设置 */}
            {tab === 'collect' && (
              <div className="fw2-form-row" aria-label="采集设置页签">
                <label className="fw2-check">
                  <input
                    type="checkbox"
                    checked={Boolean(draft.disableImages)}
                    onChange={e => patch({ disableImages: e.target.checked })}
                  />
                  <span>不加载网页图片</span>
                </label>
                <label className="fw2-check">
                  <input
                    type="checkbox"
                    checked={Boolean(draft.blockAds)}
                    onChange={e => patch({ blockAds: e.target.checked })}
                  />
                  <span>屏蔽网页广告</span>
                </label>
                <label className="fw2-check">
                  <input
                    type="checkbox"
                    checked={draft.autoSkipInvalidClick !== false}
                    onChange={e => patch({ autoSkipInvalidClick: e.target.checked })}
                  />
                  <span>自动跳过无效的循环点击</span>
                </label>
                <label className="fw2-check">
                  <input
                    type="checkbox"
                    checked={Boolean(draft.openBuiltInBrowserOnRun)}
                    onChange={e => patch({ openBuiltInBrowserOnRun: e.target.checked })}
                  />
                  <span>启动内置浏览器执行自动打开浏览器</span>
                </label>
                <label className="fw2-check">
                  <input
                    type="checkbox"
                    checked={Boolean(draft.closeWindowOnComplete)}
                    onChange={e => patch({ closeWindowOnComplete: e.target.checked })}
                  />
                  <span>完成关闭采集窗口</span>
                </label>
                <label className="fw2-check">
                  <input
                    type="checkbox"
                    checked={draft.popupOnLoginOrCaptcha !== false}
                    onChange={e => patch({ popupOnLoginOrCaptcha: e.target.checked })}
                  />
                  <span>采集过程中遇到登录、验证码时右下角弹窗提醒</span>
                </label>

                <div className="fw2-inline">
                  <span>浏览器版本</span>
                  <select
                    aria-label="浏览器版本"
                    value={draft.userAgent ?? DEFAULT_USER_AGENT}
                    onChange={e => patch({ userAgent: e.target.value })}
                  >
                    {uaOptions.map(ua => (
                      <option key={ua} value={ua}>
                        {ua}
                      </option>
                    ))}
                  </select>
                  <button type="button" onClick={() => setAddingUa(v => !v)}>
                    添加自定义 UA
                  </button>
                </div>

                {addingUa && (
                  <div className="fw2-inline">
                    <input
                      aria-label="自定义 UA 输入框"
                      placeholder="输入完整 User-Agent 字符串"
                      value={newUaText}
                      onChange={e => setNewUaText(e.target.value)}
                    />
                    <button type="button" className="fw2-primary" onClick={handleAddCustomUa}>
                      确认添加
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Tab 4: 智能防封 (FR-SET-05) */}
            {tab === 'antiBan' && (
              <div className="fw2-form-row" aria-label="智能防封页签">
                <label className="fw2-check">
                  <input
                    type="checkbox"
                    checked={Boolean(draft.useProxy)}
                    onChange={e => patch({ useProxy: e.target.checked })}
                  />
                  <span>使用代理IP</span>
                </label>
                <label className="fw2-check">
                  <input
                    type="checkbox"
                    checked={Boolean(draft.rotateUa)}
                    onChange={e => patch({ rotateUa: e.target.checked })}
                  />
                  <span>定时切换浏览器版本</span>
                </label>
                <label className="fw2-check">
                  <input
                    type="checkbox"
                    checked={Boolean(draft.clearCookiesPeriodically)}
                    onChange={e => patch({ clearCookiesPeriodically: e.target.checked })}
                  />
                  <span>定时清除Cookie</span>
                </label>
                <label
                  className="fw2-check"
                  title="优先用 Patchright 与隐身 Chromium 参数启动，复用任务专属浏览器配置目录，并附加 Canvas 噪声与 WebRTC 防泄漏"
                >
                  <input
                    type="checkbox"
                    checked={draft.stealthMode !== false}
                    onChange={e => patch({ stealthMode: e.target.checked })}
                  />
                  <span>隐身浏览器（Patchright + 持久化环境 + Canvas 噪声）</span>
                </label>
                <label
                  className="fw2-check"
                  title="检测到 Cloudflare / Turnstile 挑战页时自动尝试通过，连续失败才转人工确认"
                >
                  <input
                    type="checkbox"
                    checked={draft.detectCloudflare !== false}
                    onChange={e => patch({ detectCloudflare: e.target.checked })}
                  />
                  <span>自动处理 Cloudflare（自动过盾，失败转人工确认）</span>
                </label>
                <label
                  className="fw2-check"
                  title="静态引擎使用 curl_cffi 模拟 Chrome 的 TLS / HTTP2 指纹，并自动生成匹配的浏览器请求头"
                >
                  <input
                    type="checkbox"
                    checked={draft.httpImpersonate !== false}
                    onChange={e => patch({ httpImpersonate: e.target.checked })}
                  />
                  <span>静态请求 TLS 指纹伪装（curl_cffi）</span>
                </label>
                <label
                  className="fw2-check"
                  title="静态 Scrapy 与 Playwright 浏览器引擎均按响应延迟、封禁状态与 Retry-After 动态调整每域请求间隔；响应慢或遇 403/429/5xx 自动放慢，站点健康时逐步提速"
                >
                  <input
                    type="checkbox"
                    checked={draft.autoThrottle !== false}
                    onChange={e => patch({ autoThrottle: e.target.checked })}
                  />
                  <span>自适应限速 AutoThrottle（双引擎）</span>
                </label>
                <label
                  className="fw2-check"
                  title="开发模式：首次运行抓取并录制响应到任务缓存目录，之后命中缓存的请求直接回放，不再访问目标站点（静态引擎回放 HTTP 响应，浏览器引擎通过请求路由回放）；未命中的请求仍会正常抓取并录制"
                >
                  <input
                    type="checkbox"
                    checked={Boolean(draft.responseCache)}
                    onChange={e => patch({ responseCache: e.target.checked })}
                  />
                  <span>响应录制回放（双引擎 · 开发模式）</span>
                </label>
                <label
                  className="fw2-check"
                  title="静态引擎保存待处理请求、页内偏移与去重集合；浏览器引擎保存已完成循环项 / 页内提取 / URL 列表项的断点键、累计计数与去重集合；停止、失败或周期保存后，再次启动自动从断点继续，正常完成后自动清理"
                >
                  <input
                    type="checkbox"
                    checked={draft.queueCheckpoint !== false}
                    onChange={e => patch({ queueCheckpoint: e.target.checked })}
                  />
                  <span>队列级断点续采（双引擎）</span>
                </label>
                <label
                  className="fw2-check"
                  title="浏览器引擎：录制有界网络请求（最多 1000 条 / 20 MiB）与文本响应，并捕获当前页 ARIA 语义快照，保存到工作区 observations/<task_id> 便于排查接口与页面结构"
                >
                  <input
                    type="checkbox"
                    checked={draft.networkRecord !== false}
                    onChange={e => patch({ networkRecord: e.target.checked })}
                  />
                  <span>网络录制与 ARIA 快照（浏览器引擎）</span>
                </label>
              </div>
            )}

            {/* Tab 5: 下载设置 (FR-SET-06) */}
            {tab === 'download' && (
              <div className="fw2-form-row" aria-label="下载设置页签">
                <strong>文件下载设置</strong>
                <div className="fw2-issue" data-level="warning">
                  文件下载仅支持本地采集，云采集配置后不生效。
                </div>
                <div className="fw2-inline">
                  <span>文件保存路径</span>
                  <input
                    aria-label="文件保存路径"
                    value={draft.downloadDir}
                    onChange={e => patch({ downloadDir: e.target.value })}
                  />
                  <button
                    type="button"
                    onClick={() => patch({ downloadDir: 'D:\\OpenSilk下载' })}
                  >
                    选择路径
                  </button>
                </div>
                <strong>启动本地采集任务时</strong>
                <label className="fw2-check">
                  <input
                    type="radio"
                    name="downloadMode"
                    checked={draft.downloadMode === 'ask'}
                    onChange={() => patch({ downloadMode: 'ask' })}
                  />
                  <span>每次询问我是否下载</span>
                </label>
                <label className="fw2-check">
                  <input
                    type="radio"
                    name="downloadMode"
                    checked={draft.downloadMode === 'always'}
                    onChange={() => patch({ downloadMode: 'always' })}
                  />
                  <span>默认下载文件</span>
                </label>
                <label className="fw2-check">
                  <input
                    type="radio"
                    name="downloadMode"
                    checked={draft.downloadMode === 'never'}
                    onChange={() => patch({ downloadMode: 'never' })}
                  />
                  <span>不下载文件</span>
                </label>
              </div>
            )}

            {/* Tab 6: 预警通知 */}
            {tab === 'notify' && (
              <div className="fw2-form-row" aria-label="预警通知页签">
                <strong>运行通知规则</strong>
                <small>{ordinaryNotices?'所选情况会在工作台铃铛留下本地记录，不弹系统通知。':'任务异常退出、零条数据或触发人工验证暂停时发出本地通知。'}</small>
                {(draft.notificationRules ?? []).length === 0 ? (
                  <div className="fw2-empty-state">当前还未启用任何事件通知规则。</div>
                ) : (
                  (draft.notificationRules ?? []).map(r => (
                    <div key={r.id} className="fw2-cand">
                      <div className="fw2-cand-head">
                        {ordinaryNotices&&r.channel===alertChannel?<label><input type="checkbox" aria-label={'启用'+r.event+'预警'} checked={r.enabled} onChange={e=>patch({notificationRules:draft.notificationRules?.map(x=>x.id===r.id?{...x,enabled:e.target.checked}:x)})}/>{r.event}</label>:<strong>{r.event}</strong>}
                        <span className="fw2-badge" data-tone="ok">
                          {r.channel}
                        </span>
                      </div>
                    </div>
                  ))
                )}
                {ordinaryNotices?<select aria-label="本地预警事件" value={pickedLocalEvent} onChange={e=>selectLocalEvent(e.target.value)}>{localAlertEvents.map(([k,label])=><option key={k}>{label}</option>)}</select>:<input
                  aria-label="预警通知事件名称"
                  value={newNotifyEvent}
                  onChange={e => setNewNotifyEvent(e.target.value)}
                />}
                <div className="fw2-inline">
                  <button type="button" className="fw2-primary" disabled={ordinaryNotices&&draft.notificationRules?.some(r=>r.channel===alertChannel&&r.event===pickedLocalEvent)} onClick={handleCreateNotification}>
                    + 新建通知
                  </button>
                </div>
              </div>
            )}

            <div className="fw2-modal-footer">
              <span className="fw2-breadcrumb">
                {isDirty ? '有未保存的设置更改' : '当前设置已保存'}
              </span>
              <div className="fw2-inline">
                <button type="button" onClick={handleCancelChanges}>
                  取消
                </button>
                <button
                  type="button"
                  className="fw2-primary"
                  disabled={!isDirty}
                  onClick={handleSaveTab}
                >
                  保存
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
