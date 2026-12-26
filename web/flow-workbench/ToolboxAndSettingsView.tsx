import { useEffect, useState } from 'react'
import {
  SettingSwitch,
  SettingsBadge,
  SettingsBanner,
  SettingsRow,
  SettingsSection,
  SettingsSubpanel,
} from '../settings/SettingsPrimitives'
import { ExtensionsPanel } from './ExtensionsPanel'
import { ProxyPoolPanel } from './ProxyPoolPanel'
import { SchedulerAndNotifyPanel } from './SchedulerAndNotifyPanel'
import type { SettingsSearchNavigationRoute } from '../settings/settings-search'

export type AppSettingsModel = {
  openFlowByDefault: boolean
  autoRecognize: boolean
  skipDeleteConfirm: boolean
  preferSpeedMode: boolean
  runnerMaximize: boolean
  localRunMode: 'automatic' | 'builtin' | 'playwright'
  language: 'zh-CN'
}

export function defaultAppSettings(): AppSettingsModel {
  return {
    openFlowByDefault: true,
    autoRecognize: true,
    skipDeleteConfirm: false,
    preferSpeedMode: false,
    runnerMaximize: false,
    localRunMode: 'automatic',
    language: 'zh-CN',
  }
}

export type EmbeddedSettingsSection = 'prefs' | 'proxies' | 'schedule_notify' | 'extensions'

export type ToolboxAndSettingsViewProps = {
  settings: AppSettingsModel
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  onUpdateSettings: (next: AppSettingsModel, msg: string) => void
  section?: EmbeddedSettingsSection
  searchRoute?: SettingsSearchNavigationRoute | null
}

type BrowserProbeState = {
  checked: boolean
  hint: string
  browsers: Array<{ name: string; path: string; extensionInstalled: boolean; extensionsPage: string }>
}

type EnvHealthState = {
  checked: boolean
  busy: boolean
  ok: boolean
  pythonText: string
  scrapyText: string
  playwrightText: string
  xlsxText: string
  dbText: string
  memoryText: string
  repairCommands: string[]
}

type ConcurrencyAdvice = {
  activeRuns?: number
  recommendedConcurrency?: number
  baseRecommendedConcurrency?: number
  memoryLoadPercent?: number
  totalPhysMb?: number
  availPhysMb?: number
  cpuCount?: number
  shouldThrottle?: boolean
}

function formatGb(mb?: number): string {
  if (typeof mb !== 'number' || !Number.isFinite(mb)) return '—'
  return (mb / 1024).toFixed(1).replace(/\.0$/, '')
}

function LocalConcurrencyAdviceRow({
  invokeHost,
}: {
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
}) {
  const [advice, setAdvice] = useState<ConcurrencyAdvice | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [refreshTick, setRefreshTick] = useState(0)

  useEffect(() => {
    if (!invokeHost) {
      setAdvice(null)
      return
    }
    let alive = true
    setLoading(true)
    setError('')
    void invokeHost('flow_v2_concurrency_advice', {})
      .then(res => {
        if (alive) setAdvice((res && typeof res === 'object' ? res : {}) as ConcurrencyAdvice)
      })
      .catch(e => {
        if (alive) setError(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [invokeHost, refreshTick])

  const active = advice?.activeRuns ?? 0
  const recommended = advice?.recommendedConcurrency ?? 0
  const base = advice?.baseRecommendedConcurrency ?? recommended
  const over = Boolean(advice && recommended > 0 && active > recommended)

  const title = advice ? `本机建议同时运行：${recommended} 个` : '本机建议同时运行数'

  return (
    <SettingsRow
      id="setting-prefs-concurrency-advice"
      title={title}
      status={
        error ? (
          <span>检测失败：{error}</span>
        ) : loading && !advice ? (
          <span>正在检测…</span>
        ) : advice ? (
          <span className="t3s-badge-list">
            <SettingsBadge tone={over ? 'warn' : 'ok'}>
              当前 {active} 个 / 建议 {recommended} 个
            </SettingsBadge>
            <SettingsBadge>硬件基线 {base} 个</SettingsBadge>
            {advice.memoryLoadPercent !== undefined && (
              <SettingsBadge>
                可用 {formatGb(advice.availPhysMb)}GB · 占用 {advice.memoryLoadPercent}%
              </SettingsBadge>
            )}
          </span>
        ) : undefined
      }
      control={
        invokeHost ? (
          <button type="button" onClick={() => setRefreshTick(v => v + 1)} disabled={loading}>
            {loading ? '检测中…' : '重新检测'}
          </button>
        ) : null
      }
    />
  )
}

export function ToolboxAndSettingsView({
  settings,
  invokeHost,
  onUpdateSettings,
  section = 'prefs',
  searchRoute = null,
}: ToolboxAndSettingsViewProps) {
  const [browserProbe, setBrowserProbe] = useState<BrowserProbeState>({
    checked: false,
    hint: '',
    browsers: [],
  })
  const [envHealth, setEnvHealth] = useState<EnvHealthState>({
    checked: false,
    busy: false,
    ok: false,
    pythonText: '',
    scrapyText: '',
    playwrightText: '',
    xlsxText: '',
    dbText: '',
    memoryText: '',
    repairCommands: [],
  })

  async function handleCheckEnvHealth(): Promise<void> {
    if (!invokeHost) {
      setEnvHealth({
        checked: true,
        busy: false,
        ok: false,
        pythonText: '纯浏览器预览模式',
        scrapyText: '需连接桌面宿主',
        playwrightText: '需连接桌面宿主',
        xlsxText: '需连接桌面宿主',
        dbText: 'opensilk.sqlite（桌面态）',
        memoryText: '—',
        repairCommands: [],
      })
      return
    }
    setEnvHealth(prev => ({ ...prev, busy: true }))
    try {
      const res = (await invokeHost('flow_v2_env_health', {})) as {
        ok?: boolean
        python?: { ready?: boolean; version?: string | null; path?: string | null }
        scrapy?: { ready?: boolean; version?: string | null }
        playwright?: { installed?: boolean; version?: string | null; browserReady?: boolean; hint?: string }
        xlsxwriter?: { ready?: boolean; version?: string | null }
        database?: { ready?: boolean; path?: string; engine?: string }
        memory?: {
          memoryLoadPercent?: number
          totalPhysMb?: number
          availPhysMb?: number
          cpuCount?: number
          baseRecommendedConcurrency?: number
          recommendedConcurrency?: number
        }
        repairCommands?: string[]
      }
      setEnvHealth({
        checked: true,
        busy: false,
        ok: Boolean(res.ok),
        pythonText: res.python?.ready
          ? `Python ${res.python.version ?? ''} (${res.python.path ?? '.venv'})`
          : '未检测到 Python 3.12 .venv',
        scrapyText: res.scrapy?.ready ? `Scrapy ${res.scrapy.version ?? ''}` : '未安装 Scrapy',
        playwrightText: res.playwright?.browserReady
          ? `Playwright ${res.playwright.version ?? ''} · ${res.playwright.hint ?? 'Chromium 就绪'}`
          : res.playwright?.hint ?? 'Playwright 或 Chromium 未就绪',
        xlsxText: res.xlsxwriter?.ready ? `XlsxWriter ${res.xlsxwriter.version ?? ''}` : '未安装 XlsxWriter',
        dbText: res.database?.ready ? `${res.database.engine ?? 'rusqlite'} · ${res.database.path ?? ''}` : '数据库不可写',
        memoryText:
          typeof res.memory?.memoryLoadPercent === 'number'
            ? `内存占用 ${res.memory.memoryLoadPercent}% · 可用 ${formatGb(res.memory.availPhysMb)}GB / ${res.memory.totalPhysMb ? Math.max(1, Math.round(res.memory.totalPhysMb / 1024)) : '—'}GB · ${res.memory.cpuCount ?? '—'} 核 · 建议并发 ${res.memory.recommendedConcurrency ?? '—'}（硬件基线 ${res.memory.baseRecommendedConcurrency ?? '—'}）`
            : '—',
        repairCommands: Array.isArray(res.repairCommands) ? res.repairCommands : [],
      })
    } catch (e) {
      setEnvHealth(prev => ({
        ...prev,
        checked: true,
        busy: false,
        ok: false,
        pythonText: `体检失败：${e instanceof Error ? e.message : String(e)}`,
      }))
    }
  }

  function patch(partial: Partial<AppSettingsModel>, msg: string): void {
    onUpdateSettings({ ...settings, ...partial }, msg)
  }

  async function handleProbeBrowsers(): Promise<void> {
    if (!invokeHost) {
      setBrowserProbe({
        checked: true,
        hint: '当前浏览器未安装外部扩展插件，请前往 chrome://extensions 或 edge://extensions 加载。',
        browsers: [
          {
            name: 'Edge / Chrome (本地适配器)',
            path: '未安装扩展',
            extensionInstalled: false,
            extensionsPage: 'edge://extensions',
          },
        ],
      })
      return
    }
    try {
      const res = (await invokeHost('flow_v2_m2_probe_browsers', {})) as {
        hint?: string
        browsers?: BrowserProbeState['browsers']
      }
      setBrowserProbe({
        checked: true,
        hint: res.hint ?? '检测完成',
        browsers: res.browsers ?? [],
      })
    } catch (e) {
      setBrowserProbe({
        checked: true,
        hint: `本机浏览器检测异常：${e instanceof Error ? e.message : String(e)}`,
        browsers: [],
      })
    }
  }

  function handleResetDefaults(): void {
    onUpdateSettings(defaultAppSettings(), '已将全部工作台偏好恢复为默认配置')
  }

  return (
    <div className="t3s-stack" aria-label="工具箱与系统设置页">
      {section === 'prefs' && (
        <>
          <SettingsSection title="并发">
            <LocalConcurrencyAdviceRow invokeHost={invokeHost} />
          </SettingsSection>

          <SettingsSection title="编辑器">
            <SettingsRow
              id="setting-prefs-open-flow-default"
              title="默认展开流程图"
              control={
                <SettingSwitch
                  checked={settings.openFlowByDefault}
                  label="打开流程图"
                  onToggle={checked => patch({ openFlowByDefault: checked }, '已更新流程图默认展开设置')}
                />
              }
            />
            <SettingsRow
              id="setting-prefs-auto-recognize"
              title="自动识别网页内容"
              control={
                <SettingSwitch
                  checked={settings.autoRecognize}
                  label="自动识别网页内容"
                  onToggle={checked =>
                    patch(
                      { autoRecognize: checked },
                      checked
                        ? '已开启自动识别网页内容'
                        : '已关闭自动识别网页内容（新建任务需手动触发）'
                    )
                  }
                />
              }
            />
          </SettingsSection>

          <SettingsSection title="运行与启动">
            <SettingsRow
              id="setting-prefs-local-run-mode"
              title="本地采集默认运行模式"
              control={
                <select
                  className="t3s-select"
                  aria-label="本地采集运行模式"
                  value={settings.localRunMode}
                  onChange={e =>
                    patch(
                      { localRunMode: e.target.value as AppSettingsModel['localRunMode'] },
                      '已更新本地运行模式默认值'
                    )
                  }
                >
                  <option value="automatic">自动选择（系统智能推荐）</option>
                  <option value="builtin">内置浏览器抓取</option>
                  <option value="playwright">独立 Playwright 浏览器</option>
                </select>
              }
            />
            <SettingsRow
              id="setting-prefs-speed-mode"
              title="本地采集优先启动加速模式"
              control={
                <SettingSwitch
                  checked={settings.preferSpeedMode}
                  label="本地采集优先启动加速模式"
                  onToggle={checked => patch({ preferSpeedMode: checked }, '已更新加速模式优先设置')}
                />
              }
            />
            <SettingsRow
              id="setting-prefs-runner-maximize"
              title="启动本地采集窗口自动最大化"
              control={
                <SettingSwitch
                  checked={settings.runnerMaximize}
                  label="启动本地采集窗口自动最大化"
                  onToggle={checked => patch({ runnerMaximize: checked }, '已更新运行窗口最大化设置')}
                />
              }
            />
            <SettingsRow
              id="setting-prefs-env-health"
              title="运行环境一键体检"
              control={
                <button
                  type="button"
                  className="primary"
                  disabled={envHealth.busy}
                  onClick={() => void handleCheckEnvHealth()}
                >
                  {envHealth.busy ? '体检中…' : '立即体检'}
                </button>
              }
            />
            {envHealth.checked && (
              <SettingsSubpanel
                ariaLabel="运行环境一键体检"
                title="体检结果"
                headerAction={
                  <SettingsBadge tone={envHealth.ok ? 'ok' : 'warn'} dot>
                    {envHealth.ok ? '双核就绪' : '存在缺失项'}
                  </SettingsBadge>
                }
              >
                <dl className="t3s-kv">
                  <dt>Python</dt>
                  <dd>{envHealth.pythonText}</dd>
                  <dt>静态引擎</dt>
                  <dd>{envHealth.scrapyText} · 表格导出：{envHealth.xlsxText}</dd>
                  <dt>动态引擎</dt>
                  <dd>{envHealth.playwrightText}</dd>
                  <dt>统一存储</dt>
                  <dd>{envHealth.dbText} · {envHealth.memoryText}</dd>
                </dl>
                {envHealth.repairCommands.length > 0 && (
                  <SettingsBanner tone="warn">
                    修复命令：{envHealth.repairCommands.join(' && ')}
                  </SettingsBanner>
                )}
              </SettingsSubpanel>
            )}
            <SettingsRow
              id="setting-prefs-browser-extension"
              title="本地浏览器插件"
              control={
                <button type="button" onClick={() => void handleProbeBrowsers()}>
                  检测插件状态
                </button>
              }
            />
            {browserProbe.checked && (
              <SettingsSubpanel ariaLabel="本地浏览器插件检测结果" title="插件状态">
                {browserProbe.hint && <p className="t3s-row-status">{browserProbe.hint}</p>}
                {browserProbe.browsers.length > 0 && (
                  <div className="t3s-item-list">
                    {browserProbe.browsers.map(b => (
                      <div key={b.name} className="t3s-item-row">
                        <div className="t3s-item-main">
                          <div className="t3s-item-title">
                            <span>{b.name}</span>
                            <SettingsBadge tone={b.extensionInstalled ? 'ok' : 'neutral'}>
                              {b.extensionInstalled ? '已安装' : '未安装'}
                            </SettingsBadge>
                          </div>
                          <span className="t3s-item-meta">
                            {b.extensionsPage} · {b.path}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </SettingsSubpanel>
            )}
            <SettingsRow
              id="setting-prefs-restore-defaults"
              title="恢复默认偏好"
              control={
                <button type="button" onClick={handleResetDefaults}>
                  恢复默认
                </button>
              }
            />
          </SettingsSection>
        </>
      )}
      {section === 'proxies' && <ProxyPoolPanel invokeHost={invokeHost} />}
      {section === 'schedule_notify' && <SchedulerAndNotifyPanel invokeHost={invokeHost} />}
      {section === 'extensions' && <ExtensionsPanel invokeHost={invokeHost} searchRoute={searchRoute} />}
    </div>
  )
}