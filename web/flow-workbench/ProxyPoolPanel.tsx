import { useEffect, useState } from 'react'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsRow,
  SettingsSection,
  SettingsSubpanel,
} from '../settings/SettingsPrimitives'

type ProxyNodeRow = {
  id: string
  protocol: string
  endpoint: string
  region: string
  hasAuth: boolean
  healthScore: number
  failCount: number
  cooldownRemainingMs: number
  enabled: boolean
  status: 'healthy' | 'cooling' | 'disabled'
  latencyMs?: number
  source: string
  lastError: string
}

type DynamicSourceRow = {
  id: string
  name: string
  apiUrl: string
  format: string
  jsonPath: string
  ttlSec: number
  enabled: boolean
  lastCount: number
  lastError: string
}

type ProxyStats = {
  total: number
  healthy: number
  cooling: number
  disabled: number
}

export type ProxyPoolPanelProps = {
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
}

export function ProxyPoolPanel({ invokeHost }: ProxyPoolPanelProps) {
  const [proxies, setProxies] = useState<ProxyNodeRow[]>([])
  const [sources, setSources] = useState<DynamicSourceRow[]>([])
  const [stats, setStats] = useState<ProxyStats>({ total: 0, healthy: 0, cooling: 0, disabled: 0 })
  const [bulkText, setBulkText] = useState('')
  const [defaultProtocol, setDefaultProtocol] = useState<'http' | 'https' | 'socks5'>('http')
  const [region, setRegion] = useState('')
  const [srcName, setSrcName] = useState('')
  const [srcUrl, setSrcUrl] = useState('')
  const [srcFmt, setSrcFmt] = useState<'text' | 'json'>('text')
  const [srcJsonPath, setSrcJsonPath] = useState('data.list')
  const [srcTtl, setSrcTtl] = useState('300')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')

  async function callPool(action: string, payload: Record<string, unknown> = {}) {
    if (!invokeHost) {
      setNotice('代理池需连接桌面宿主后生效。')
      return null
    }
    return (await invokeHost('flow_v2_proxy_pool', { action, payload })) as Record<string, unknown>
  }

  async function refreshList() {
    if (!invokeHost) return
    try {
      const res = await callPool('list')
      if (!res) return
      setProxies(Array.isArray(res.proxies) ? (res.proxies as ProxyNodeRow[]) : [])
      setSources(Array.isArray(res.dynamicSources) ? (res.dynamicSources as DynamicSourceRow[]) : [])
      if (res.stats && typeof res.stats === 'object') {
        setStats(res.stats as ProxyStats)
      }
    } catch (e) {
      setNotice(`读取代理池失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  useEffect(() => {
    void refreshList()
  }, [invokeHost])

  async function handleImportStatic() {
    if (!bulkText.trim()) return
    setBusy(true)
    try {
      const res = await callPool('import_static', { text: bulkText, defaultProtocol, region })
      if (res) {
        setNotice(`已导入 ${res.imported ?? 0} 个，更新 ${res.updated ?? 0} 个节点（账密仅存 Windows 凭据库）`)
        setBulkText('')
        await refreshList()
      }
    } catch (e) {
      setNotice(`导入失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }

  async function handleProbeAll() {
    setBusy(true)
    try {
      const res = await callPool('probe_all', { timeoutMs: 3000 })
      if (res) {
        setNotice(`已完成 ${res.checked ?? 0} 个节点测活与健康评分`)
        await refreshList()
      }
    } catch (e) {
      setNotice(`批量测活失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }

  async function handleAddDynamicSource() {
    if (!srcUrl.trim()) return
    setBusy(true)
    try {
      await callPool('upsert_dynamic_source', {
        source: {
          id: '',
          name: srcName.trim() || '自定义代理 API',
          apiUrl: srcUrl.trim(),
          format: srcFmt,
          jsonPath: srcJsonPath.trim(),
          ttlSec: Math.max(15, Number(srcTtl) || 300),
          defaultProtocol,
          region: region.trim(),
          enabled: true,
        },
      })
      setSrcName('')
      setSrcUrl('')
      setNotice('已保存动态代理提取 API 配置')
      await refreshList()
    } catch (e) {
      setNotice(`保存动态代理源失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="t3s-stack" aria-label="本地代理池治理">
      {notice && <SettingsBanner>{notice}</SettingsBanner>}

      <SettingsSection id="setting-proxy-overview" title="代理池总览与静态导入">
        <SettingsRow
          id="setting-proxy-status"
          title="代理池状态"
          status={
            <span className="t3s-badge-list">
              <SettingsBadge>总计 {stats.total}</SettingsBadge>
              <SettingsBadge tone="ok" dot>健康 {stats.healthy}</SettingsBadge>
              <SettingsBadge tone="warn" dot>冷却 {stats.cooling}</SettingsBadge>
            </span>
          }
          control={
            <button type="button" disabled={busy} onClick={() => void handleProbeAll()}>
              一键测活
            </button>
          }
        />

        <SettingsSubpanel id="setting-proxy-static-import" ariaLabel="批量导入静态代理" title="批量导入静态代理">
          <textarea
            className="t3s-textarea"
            aria-label="静态代理列表"
            rows={3}
            placeholder="http://user:pass@127.0.0.1:8080&#10;socks5://127.0.0.1:1080"
            value={bulkText}
            onChange={e => setBulkText(e.target.value)}
          />
          <div className="t3s-form-grid">
            <label className="t3s-field">
              <span className="t3s-field-label">默认协议</span>
              <select
                className="t3s-select"
                aria-label="默认代理协议"
                value={defaultProtocol}
                onChange={e => setDefaultProtocol(e.target.value as 'http' | 'https' | 'socks5')}
              >
                <option value="http">HTTP</option>
                <option value="https">HTTPS</option>
                <option value="socks5">SOCKS5</option>
              </select>
            </label>
            <label className="t3s-field">
              <span className="t3s-field-label">地区标签</span>
              <input
                type="text"
                className="t3s-input"
                aria-label="代理地区标签"
                placeholder="例如：cn-east / us"
                value={region}
                onChange={e => setRegion(e.target.value)}
              />
            </label>
          </div>
          <div className="t3s-form-actions">
            <button type="button" className="primary" disabled={busy} onClick={() => void handleImportStatic()}>
              导入节点
            </button>
          </div>
        </SettingsSubpanel>

        {proxies.length > 0 && (
          <SettingsSubpanel
            id="setting-proxy-managed-list"
            ariaLabel="已托管代理节点"
            title={`已托管代理节点（共 ${proxies.length} 个）`}
          >
            <div className="t3s-item-list">
              {proxies.map(p => (
                <div key={p.id} className="t3s-item-row">
                  <div className="t3s-item-main">
                    <div className="t3s-item-title">
                      <SettingsBadge tone={p.status === 'healthy' ? 'ok' : p.status === 'cooling' ? 'warn' : 'neutral'} dot>
                        {p.status === 'healthy' ? '健康' : p.status === 'cooling' ? `冷却 ${Math.ceil(p.cooldownRemainingMs / 1000)}s` : '已禁用'}
                      </SettingsBadge>
                      <code>{p.endpoint}</code>
                      {p.region && <SettingsBadge>{p.region}</SettingsBadge>}
                    </div>
                    <span className="t3s-item-meta">
                      评分 {p.healthScore}
                      {typeof p.latencyMs === 'number' ? ` · ${p.latencyMs}ms` : ''}
                      {p.hasAuth ? ' · 已加密认证' : ''}
                      {p.lastError ? ` · ${p.lastError}` : ''}
                    </span>
                  </div>
                  <div className="t3s-item-actions">
                    <button
                      type="button"
                      className="quiet"
                      onClick={() => void callPool('probe', { id: p.id, timeoutMs: 3000 }).then(() => refreshList())}
                    >
                      测活
                    </button>
                    <button
                      type="button"
                      className="quiet"
                      onClick={() => void callPool('toggle', { id: p.id, enabled: !p.enabled }).then(() => refreshList())}
                    >
                      {p.enabled ? '禁用' : '启用'}
                    </button>
                    <button
                      type="button"
                      className="stop"
                      onClick={() => void callPool('delete', { id: p.id }).then(() => refreshList())}
                    >
                      删除
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </SettingsSubpanel>
        )}
      </SettingsSection>

      <SettingsSection id="setting-proxy-dynamic-api" title="动态代理提取 API">
        <SettingsSubpanel ariaLabel="动态代理提取 API">
          <div className="t3s-form-grid">
            <label className="t3s-field">
              <span className="t3s-field-label">源名称</span>
              <input
                type="text"
                className="t3s-input"
                placeholder="例如：私有住宅代理"
                value={srcName}
                onChange={e => setSrcName(e.target.value)}
              />
            </label>
            <label className="t3s-field">
              <span className="t3s-field-label">API 地址</span>
              <input
                type="url"
                className="t3s-input t3s-input-mono"
                placeholder="https://api.example.com/get-proxies"
                value={srcUrl}
                onChange={e => setSrcUrl(e.target.value)}
              />
            </label>
            <label className="t3s-field">
              <span className="t3s-field-label">返回格式</span>
              <select
                className="t3s-select"
                value={srcFmt}
                onChange={e => setSrcFmt(e.target.value as 'text' | 'json')}
              >
                <option value="text">按行文本</option>
                <option value="json">JSON 数组</option>
              </select>
            </label>
            <label className="t3s-field">
              <span className="t3s-field-label">刷新周期（TTL 秒）</span>
              <input
                type="number"
                className="t3s-input t3s-input-mono"
                min={15}
                placeholder="300"
                value={srcTtl}
                onChange={e => setSrcTtl(e.target.value)}
              />
            </label>
            {srcFmt === 'json' && (
              <label className="t3s-field t3s-field-full">
                <span className="t3s-field-label">JSON 路径</span>
                <input
                  type="text"
                  className="t3s-input t3s-input-mono"
                  placeholder="例如：data.list"
                  value={srcJsonPath}
                  onChange={e => setSrcJsonPath(e.target.value)}
                />
              </label>
            )}
          </div>
          <div className="t3s-form-actions">
            <button type="button" className="primary" disabled={busy} onClick={() => void handleAddDynamicSource()}>
              保存提取源
            </button>
          </div>
          {sources.length > 0 && (
            <div className="t3s-item-list">
              {sources.map(s => (
                <div key={s.id} className="t3s-item-row">
                  <div className="t3s-item-main">
                    <div className="t3s-item-title">
                      <span>{s.name}</span>
                      <SettingsBadge>{s.format.toUpperCase()}</SettingsBadge>
                    </div>
                    <span className="t3s-item-meta">
                      TTL {s.ttlSec}s · 最近提取 {s.lastCount} 条
                      {s.lastError ? ` · 异常：${s.lastError}` : ''}
                    </span>
                  </div>
                  <div className="t3s-item-actions">
                    <button
                      type="button"
                      className="quiet"
                      onClick={() => void callPool('refresh_dynamic_source', { id: s.id }).then(() => refreshList())}
                    >
                      立即刷新
                    </button>
                    <button
                      type="button"
                      className="stop"
                      onClick={() => void callPool('delete_dynamic_source', { id: s.id }).then(() => refreshList())}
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
