import { useEffect, useRef, useState } from 'react'
import {
  SettingSwitch,
  SettingsBadge,
  SettingsBanner,
  SettingsEmpty,
  SettingsRow,
  SettingsSection,
  SettingsSubpanel,
} from '../settings/SettingsPrimitives'
import { ExtensionMarketPanel } from './ExtensionMarketPanel'
import { ProjectKnowledgePanel } from './ProjectKnowledgePanel'
import { OnlineExtensionDiscoveryPanel } from './OnlineExtensionDiscoveryPanel'
import type { SettingsSearchNavigationRoute } from '../settings/settings-search'

type SkillMetaRow = {
  id: string
  name: string
  description: string
  tags: string[]
  triggers: string[]
  enabled: boolean
  builtin: boolean
  path: string
  bodyChars: number
}

type McpToolRow = {
  name: string
  description: string
  policy: 'allowed' | 'requires_confirm' | 'blocked'
  policyReason: string
}

type McpServerRow = {
  id: string
  name: string
  transport: 'stdio' | 'http'
  command: string
  args: string[]
  url: string
  envKeys: string[]
  hasSecrets: boolean
  readOnlyOnly: boolean
  timeoutSec: number
  enabled: boolean
  lastTools: McpToolRow[]
  lastProbeAt: string
  lastError: string
}

type LifecycleEventRow = {
  id: number
  eventName: string
  taskId: string
  runId: string
  engine: string
  payload: Record<string, unknown>
  createdAt: string
}

export type ExtensionsPanelProps = {
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  searchRoute?: SettingsSearchNavigationRoute | null
}

export function ExtensionsPanel({ invokeHost, searchRoute = null }: ExtensionsPanelProps) {
  const [mode, setMode] = useState<'market' | 'manual' | 'knowledge' | 'online'>('market')
  const appliedRouteSeqRef = useRef(0)
  useEffect(() => {
    const route = searchRoute
    if (!route || route.kind !== 'extensions-tab') return
    const seq = Number(route.seq)
    if (!Number.isFinite(seq) || seq <= appliedRouteSeqRef.current) return
    if (route.tab === 'market' || route.tab === 'manual' || route.tab === 'knowledge' || route.tab === 'online') {
      appliedRouteSeqRef.current = seq
      setMode(route.tab)
    }
  }, [searchRoute])
  return (
    <div className="os-em-shell" aria-label="扩展管理">
      <div className="os-em-modebar">
        <div className="t3s-segmented" role="tablist" aria-label="扩展管理模式">
          <button
            id="setting-ext-tab-market"
            type="button"
            role="tab"
            tabIndex={0}
            aria-selected={mode === 'market'}
            onClick={() => setMode('market')}
          >
            市场（离线）
          </button>
          <button
            id="setting-ext-tab-manual"
            type="button"
            role="tab"
            tabIndex={0}
            aria-selected={mode === 'manual'}
            onClick={() => setMode('manual')}
          >
            本机手工管理
          </button>
          <button
            id="setting-ext-tab-knowledge"
            type="button"
            role="tab"
            tabIndex={0}
            aria-selected={mode === 'knowledge'}
            onClick={() => setMode('knowledge')}
          >
            项目知识
          </button>
          <button
            id="setting-ext-tab-online"
            type="button"
            role="tab"
            tabIndex={0}
            aria-selected={mode === 'online'}
            onClick={() => setMode('online')}
          >
            在线目录
          </button>
        </div>
      </div>
      {mode === 'market' ? (
        <ExtensionMarketPanel invokeHost={invokeHost} />
      ) : mode === 'manual' ? (
        <ManualExtensionsPanel invokeHost={invokeHost} />
      ) : mode === 'knowledge' ? (
        <ProjectKnowledgePanel invokeHost={invokeHost} />
      ) : (
        <OnlineExtensionDiscoveryPanel invokeHost={invokeHost} />
      )}
    </div>
  )
}

function ManualExtensionsPanel({ invokeHost }: ExtensionsPanelProps) {
  const [skills, setSkills] = useState<SkillMetaRow[]>([])
    const [servers, setServers] = useState<McpServerRow[]>([])
  const [events, setEvents] = useState<LifecycleEventRow[]>([])
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)

  // Skill editor state
  const [editingSkillId, setEditingSkillId] = useState('')
  const [skillName, setSkillName] = useState('')
  const [skillDesc, setSkillDesc] = useState('')
  const [skillTags, setSkillTags] = useState('')
  const [skillTriggers, setSkillTriggers] = useState('')
  const [skillBody, setSkillBody] = useState('')

  // MCP server form state
  const [mcpName, setMcpName] = useState('')
  const [mcpTransport, setMcpTransport] = useState<'stdio' | 'http'>('stdio')
  const [mcpCommand, setMcpCommand] = useState('')
  const [mcpArgs, setMcpArgs] = useState('')
  const [mcpUrl, setMcpUrl] = useState('')
  const [mcpEnvText, setMcpEnvText] = useState('')
  const [mcpReadOnly, setMcpReadOnly] = useState(true)

  async function callExt(action: string, payload: Record<string, unknown> = {}) {
    if (!invokeHost) {
      setNotice('技能与 MCP 扩展需连接 Tauri 桌面宿主后生效。')
      return null
    }
    return (await invokeHost('flow_v2_extensions', { action, payload })) as Record<string, unknown>
  }

  async function refreshAll() {
    if (!invokeHost) return
    setBusy(true)
    try {
      const [sk, ms, ev] = await Promise.all([
        callExt('list_skills'),
        callExt('list_mcp_servers'),
        callExt('list_lifecycle_events', { limit: 15 }),
      ])
      if (sk && Array.isArray(sk.skills)) {
        setSkills(sk.skills as SkillMetaRow[])
      }
      if (ms && Array.isArray(ms.servers)) {
        setServers(ms.servers as McpServerRow[])
      }
      if (ev && Array.isArray(ev.events)) {
        setEvents(ev.events as LifecycleEventRow[])
      }
    } catch (e) {
      setNotice(`读取扩展配置失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    void refreshAll()
  }, [invokeHost])

  async function handleEditSkill(id: string) {
    try {
      const res = await callExt('read_skill', { id })
      const doc = res?.skill as (SkillMetaRow & { body?: string }) | undefined
      if (!doc) return
      setEditingSkillId(doc.id)
      setSkillName(doc.name)
      setSkillDesc(doc.description)
      setSkillTags((doc.tags ?? []).join(', '))
      setSkillTriggers((doc.triggers ?? []).join(', '))
      setSkillBody(doc.body ?? '')
    } catch (e) {
      setNotice(`读取 SKILL.md 失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  async function handleSaveSkill() {
    const id = editingSkillId.trim().toLowerCase()
    if (!id || !skillBody.trim()) {
      setNotice('请填写合法的 Skill ID（小写字母/数字/-/_）和 Markdown 正文。')
      return
    }
    setBusy(true)
    try {
      await callExt('save_skill', {
        id,
        name: skillName.trim() || id,
        description: skillDesc.trim(),
        tags: skillTags,
        triggers: skillTriggers,
        enabled: true,
        body: skillBody,
      })
      setNotice(`已保存 Skill「${id}」至本地 SKILL.md`)
      await refreshAll()
    } catch (e) {
      setNotice(`保存 Skill 失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }

  async function handleToggleSkill(row: SkillMetaRow) {
    try {
      await callExt('toggle_skill', { id: row.id, enabled: !row.enabled })
      await refreshAll()
    } catch (e) {
      setNotice(`切换 Skill 状态失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  async function handleDeleteSkill(id: string) {
    try {
      await callExt('delete_skill', { id })
      if (editingSkillId === id) {
        setEditingSkillId('')
        setSkillBody('')
      }
      setNotice(`已删除 Skill：${id}`)
      await refreshAll()
    } catch (e) {
      setNotice(`删除 Skill 失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  async function handleSaveMcpServer() {
    if (!mcpName.trim()) {
      setNotice('请填写 MCP Server 名称。')
      return
    }
    const env: Record<string, string> = {}
    for (const line of mcpEnvText.split(/\r?\n/)) {
      const idx = line.indexOf('=')
      if (idx > 0) {
        const k = line.slice(0, idx).trim()
        const v = line.slice(idx + 1).trim()
        if (k) env[k] = v
      }
    }
    const args = mcpArgs
      .split(/\s+/)
      .map(s => s.trim())
      .filter(Boolean)
    setBusy(true)
    try {
      await callExt('upsert_mcp_server', {
        name: mcpName.trim(),
        transport: mcpTransport,
        command: mcpCommand.trim(),
        args,
        url: mcpUrl.trim(),
        env: Object.keys(env).length > 0 ? env : undefined,
        readOnlyOnly: mcpReadOnly,
        timeoutSec: 15,
        enabled: true,
      })
      setMcpName('')
      setMcpCommand('')
      setMcpArgs('')
      setMcpUrl('')
      setMcpEnvText('')
      setNotice('已保存 MCP Server（敏感环境变量已隔离写入系统凭据管理器）。')
      await refreshAll()
    } catch (e) {
      setNotice(`保存 MCP Server 失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }

  async function handleProbeMcp(id: string) {
    setBusy(true)
    try {
      const res = await callExt('probe_mcp_server', { id })
      if (res?.ok) {
        const tools = Array.isArray(res.tools) ? res.tools.length : 0
        setNotice(`MCP 探活成功（${res.latencyMs ?? 0}ms），发现 ${tools} 个工具并已完成内核安全评级。`)
      } else {
        setNotice(`MCP 探活失败：${String(res?.error ?? '未知错误')}`)
      }
      await refreshAll()
    } catch (e) {
      setNotice(`探活异常：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }

  async function handleDeleteMcp(id: string) {
    try {
      await callExt('delete_mcp_server', { id })
      setNotice('已移除 MCP Server 及其凭据引用。')
      await refreshAll()
    } catch (e) {
      setNotice(`删除 MCP Server 失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  return (
    <div className="t3s-stack" aria-label="技能与 MCP 扩展体系">
      {notice && <SettingsBanner>{notice}</SettingsBanner>}

      <SettingsSection
        id="setting-ext-manual-skills"
        title={`按需技能知识库（${skills.length} 项）`}
        headerAction={
          <button type="button" disabled={busy} onClick={() => void refreshAll()}>
            刷新
          </button>
        }
      >
        {skills.map(sk => (
          <SettingsRow
            key={sk.id}
            title={
              <>
                <span>{sk.name}</span>
                <code>{sk.id}</code>
                <SettingsBadge tone={sk.enabled ? 'ok' : 'neutral'} dot>
                  {sk.enabled ? '已启用' : '已停用'}
                </SettingsBadge>
              </>
            }
            status={`${sk.description || '无描述'} · 触发词：${sk.triggers.join(' / ') || '无'} · ${sk.bodyChars} 字符`}
            control={
              <div className="t3s-item-actions">
                <button type="button" className="quiet" onClick={() => void handleEditSkill(sk.id)}>
                  编辑
                </button>
                <button type="button" className="quiet" onClick={() => void handleToggleSkill(sk)}>
                  {sk.enabled ? '停用' : '启用'}
                </button>
                {!sk.builtin && (
                  <button type="button" className="stop" onClick={() => void handleDeleteSkill(sk.id)}>
                    删除
                  </button>
                )}
              </div>
            }
          />
        ))}

        <SettingsSubpanel id="setting-ext-manual-skill-editor" ariaLabel="新增或编辑 SKILL.md" title="新增 / 编辑 SKILL.md">
          <div className="t3s-form-grid">
            <label className="t3s-field">
              <span className="t3s-field-label">Skill ID</span>
              <input
                type="text"
                className="t3s-input t3s-input-mono"
                placeholder="例如：custom-table-guide"
                value={editingSkillId}
                onChange={e => setEditingSkillId(e.target.value)}
              />
            </label>
            <label className="t3s-field">
              <span className="t3s-field-label">显示名称</span>
              <input
                type="text"
                className="t3s-input"
                placeholder="例如：表格采集指南"
                value={skillName}
                onChange={e => setSkillName(e.target.value)}
              />
            </label>
            <label className="t3s-field t3s-field-full">
              <span className="t3s-field-label">简短摘要</span>
              <input
                type="text"
                className="t3s-input"
                placeholder="用于按需索引的简短说明"
                value={skillDesc}
                onChange={e => setSkillDesc(e.target.value)}
              />
            </label>
            <label className="t3s-field">
              <span className="t3s-field-label">标签（逗号分隔）</span>
              <input
                type="text"
                className="t3s-input"
                placeholder="表格, 财经"
                value={skillTags}
                onChange={e => setSkillTags(e.target.value)}
              />
            </label>
            <label className="t3s-field">
              <span className="t3s-field-label">触发关键词（逗号分隔）</span>
              <input
                type="text"
                className="t3s-input"
                placeholder="价格, 规格"
                value={skillTriggers}
                onChange={e => setSkillTriggers(e.target.value)}
              />
            </label>
            <label className="t3s-field t3s-field-full">
              <span className="t3s-field-label">Markdown 正文</span>
              <textarea
                className="t3s-textarea"
                rows={4}
                placeholder="# 采集方法论正文（Markdown）"
                value={skillBody}
                onChange={e => setSkillBody(e.target.value)}
              />
            </label>
          </div>
          <div className="t3s-form-actions">
            <button type="button" className="primary" disabled={busy} onClick={() => void handleSaveSkill()}>
              保存 SKILL.md
            </button>
          </div>
        </SettingsSubpanel>
      </SettingsSection>

      <SettingsSection
        id="setting-ext-manual-mcp"
        title={`跨进程 MCP 客户端（${servers.length} 个服务）`}
      >
        {servers.map(srv => (
          <SettingsRow
            key={srv.id}
            title={
              <>
                <span>{srv.name}</span>
                <SettingsBadge>{srv.transport.toUpperCase()}</SettingsBadge>
                {srv.readOnlyOnly && <SettingsBadge tone="ok">只读白名单</SettingsBadge>}
                {srv.hasSecrets && <SettingsBadge>凭据已加密隔离</SettingsBadge>}
              </>
            }
            status={
              `${srv.transport === 'stdio' ? `${srv.command} ${srv.args.join(' ')}` : srv.url}` +
              `${srv.lastProbeAt ? ` · 上次探活：${srv.lastProbeAt}` : ''}` +
              `${srv.lastError ? ` · 异常：${srv.lastError}` : ''}`
            }
            control={
              <div className="t3s-item-actions">
                <button type="button" disabled={busy} onClick={() => void handleProbeMcp(srv.id)}>
                  探活 & 发现工具
                </button>
                <button type="button" className="stop" onClick={() => void handleDeleteMcp(srv.id)}>
                  删除
                </button>
              </div>
            }
          >
            {srv.lastTools.length > 0 && (
              <div className="t3s-badge-list">
                {srv.lastTools.map(t => (
                  <SettingsBadge
                    key={t.name}
                    tone={t.policy === 'allowed' ? 'ok' : t.policy === 'requires_confirm' ? 'warn' : 'bad'}
                    title={t.policyReason || t.description}
                  >
                    {t.name} ({t.policy})
                  </SettingsBadge>
                ))}
              </div>
            )}
          </SettingsRow>
        ))}

        <SettingsSubpanel id="setting-ext-manual-mcp-add" ariaLabel="添加 MCP Server" title="新增 MCP Server">
          <div className="t3s-form-grid">
            <label className="t3s-field">
              <span className="t3s-field-label">服务名称</span>
              <input
                type="text"
                className="t3s-input"
                placeholder="例如：本地表格解析 MCP"
                value={mcpName}
                onChange={e => setMcpName(e.target.value)}
              />
            </label>
            <label className="t3s-field">
              <span className="t3s-field-label">传输协议</span>
              <select
                className="t3s-select"
                aria-label="MCP 传输协议"
                value={mcpTransport}
                onChange={e => setMcpTransport(e.target.value as 'stdio' | 'http')}
              >
                <option value="stdio">stdio（独立子进程）</option>
                <option value="http">http（本地 JSON-RPC）</option>
              </select>
            </label>
            {mcpTransport === 'stdio' ? (
              <>
                <label className="t3s-field">
                  <span className="t3s-field-label">可执行程序</span>
                  <input
                    type="text"
                    className="t3s-input t3s-input-mono"
                    placeholder="python / node / uvx"
                    value={mcpCommand}
                    onChange={e => setMcpCommand(e.target.value)}
                  />
                </label>
                <label className="t3s-field">
                  <span className="t3s-field-label">启动参数（空格分隔）</span>
                  <input
                    type="text"
                    className="t3s-input t3s-input-mono"
                    placeholder="-m my_mcp"
                    value={mcpArgs}
                    onChange={e => setMcpArgs(e.target.value)}
                  />
                </label>
              </>
            ) : (
              <label className="t3s-field t3s-field-full">
                <span className="t3s-field-label">服务地址</span>
                <input
                  type="url"
                  className="t3s-input t3s-input-mono"
                  placeholder="http://127.0.0.1:8787/mcp"
                  value={mcpUrl}
                  onChange={e => setMcpUrl(e.target.value)}
                />
              </label>
            )}
            <label className="t3s-field t3s-field-full">
              <span className="t3s-field-label">敏感环境变量（可选，每行 KEY=VALUE，存系统凭据库）</span>
              <textarea
                className="t3s-textarea"
                rows={2}
                placeholder="API_TOKEN=xxx"
                value={mcpEnvText}
                onChange={e => setMcpEnvText(e.target.value)}
              />
            </label>
          </div>
          <div className="t3s-form-actions">
            <div className="t3s-inline-check">
              <SettingSwitch
                checked={mcpReadOnly}
                label="强制只读策略"
                onToggle={setMcpReadOnly}
              />
              <span>强制只读策略（写入/副作用工具需人工确认）</span>
            </div>
            <button type="button" className="primary" disabled={busy} onClick={() => void handleSaveMcpServer()}>
              保存 MCP Server
            </button>
          </div>
        </SettingsSubpanel>
      </SettingsSection>

      <SettingsSection
        id="setting-ext-manual-events"
        title={`任务生命周期事件日志（最近 ${events.length} 条）`}
      >
        {events.length === 0 ? (
          <SettingsEmpty
            inline
            title="尚无生命周期事件"
          />
        ) : (
          <div className="t3s-log-list">
            {events.slice(0, 8).map(ev => (
              <div key={ev.id} className="t3s-log-row">
                <span>[{ev.createdAt}]</span>
                <code>{ev.eventName}</code>
                <span>{ev.engine || 'local'} · run={ev.runId || '-'}</span>
              </div>
            ))}
          </div>
        )}
      </SettingsSection>
    </div>
  )
}
