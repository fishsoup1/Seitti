import { useEffect, useRef, useState } from 'react'
import { ProviderLogo, inferProviderBrand } from './ProviderLogos'
import { AddProviderWizard } from './AddProviderWizard'
import { CliProviderDetail } from './CliProviderDetail'

import {
  MAX_MODELS_PER_PROFILE,
  MAX_PROFILES_TOTAL,
  PROTOCOL_META,
  loadDisabledProviderIds,
  loadFavoriteModelKeys,
  loadHiddenModelKeys,
  saveDisabledProviderIds,
  saveHiddenModelKeys,
  sortCliProviders,
  toggleFavoriteModelKey,
  validateProfileLabel,
  type CliProviderView,
  type HttpProbeResult,
  type ModelJailbreakApi,
  type ModelJailbreakConfig,
  type ModelJailbreakMap,
  type Profile,
  type ProfileApi,
  type Protocol,
  type ProviderAuthApi,
  type Snapshot,
  type Target,
} from './model-prefs'
import { ProviderModelsSection } from './ProviderModelsSection'
import { SettingSwitch, SettingsRow, SettingsSection } from './SettingsPrimitives'

export type ProviderSettingsPanelProps = {
  api: ProfileApi
  authApi?: ProviderAuthApi
  jailbreakApi?: ModelJailbreakApi
  onToast: (msg: string, error?: boolean) => void
  onSnapshotChange?: (snapshot: Snapshot) => void
  onCliProvidersChange?: (providers: CliProviderView[]) => void
}

function errorText(err: unknown, fallback: string): string {
  if (typeof err === 'string' && err.trim()) return err.slice(0, 180)
  if (err instanceof Error && err.message.trim()) return err.message.slice(0, 180)
  return fallback
}

export function ProviderSettingsPanel({
  api,
  authApi,
  jailbreakApi,
  onToast,
  onSnapshotChange,
  onCliProvidersChange,
}: ProviderSettingsPanelProps) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [jailbreakConfigs, setJailbreakConfigs] = useState<ModelJailbreakMap>({})
  const [cliProviders, setCliProviders] = useState<CliProviderView[]>([])
  const [selectedCliId, setSelectedCliId] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [isAdding, setIsAdding] = useState(false)
  const [view, setView] = useState<'list' | 'detail'>('list')
  const initializedCliSelection = useRef(false)
  const userSelectedRef = useRef(false)
  useEffect(() => {
    if (initializedCliSelection.current || userSelectedRef.current || !cliProviders.length) return
    initializedCliSelection.current = true
    if (view !== 'list') return
    const first = cliProviders.find(c => c.preferred && c.authenticated) ?? cliProviders.find(c => c.authenticated) ?? cliProviders[0]
    if (!first) return
    setSelectedCliId(prev => prev ?? first.id)
  }, [cliProviders, view])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [probeBusy, setProbeBusy] = useState(false)
  const [probeResult, setProbeResult] = useState<HttpProbeResult | null>(null)
  const [statusMsg, setStatusMsg] = useState<string | null>(null)
  const [statusError, setStatusError] = useState(false)

  const [favoriteKeys, setFavoriteKeys] = useState<string[]>(() => loadFavoriteModelKeys())
  const [hiddenKeys, setHiddenKeys] = useState<string[]>(() => loadHiddenModelKeys())
  const [disabledIds, setDisabledIds] = useState<string[]>(() => loadDisabledProviderIds())

  const [editLabel, setEditLabel] = useState('')
  const [editKey, setEditKey] = useState('')
  const [showEditKey, setShowEditKey] = useState(false)

  const applySnapshot = (next: Snapshot, preferredSelect?: string | null) => {
    setSnapshot(next)
    onSnapshotChange?.(next)
    const targetId =
      preferredSelect !== undefined
        ? preferredSelect
        : selectedId && next.profiles.some(p => p.id === selectedId)
          ? selectedId
          : (next.profiles[0]?.id ?? null)
    setSelectedId(targetId)
    if (preferredSelect && next.profiles.some(p => p.id === preferredSelect)) {
      setIsAdding(false)
    }
    const active = next.profiles.find(p => p.id === targetId)
    setEditLabel(active?.label ?? '')
    setEditKey('')
    setShowEditKey(false)
  }

  const refresh = async (silent = false) => {
    setBusy(true)
    if (!silent) {
      setStatusMsg(null)
      setStatusError(false)
    }
    try {
      const next = await api.profiles()
      applySnapshot(next)
      if (authApi) {
        void authApi
          .cliList(!silent)
          .then(list => {
            const sorted = sortCliProviders(list)
            setCliProviders(sorted)
            onCliProvidersChange?.(sorted)
          })
          .catch(() => undefined)
      }
      if (!silent) {
        setStatusMsg(next.warning ?? '已同步本机模型连接')
        setStatusError(Boolean(next.warning))
      }
    } catch (err) {
      setStatusMsg(errorText(err, '无法读取本地模型连接。'))
      setStatusError(true)
    } finally {
      setBusy(false)
      setLoading(false)
    }
  }

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    if (authApi) {
      void authApi
        .cliList()
        .then(list => {
          if (cancelled || !Array.isArray(list)) return
          const sorted = sortCliProviders(list)
          setCliProviders(sorted)
          onCliProvidersChange?.(sorted)
        })
        .catch(() => undefined)
    }
    void api
      .profiles()
      .then(next => {
        if (cancelled) return
        applySnapshot(next)
        if (next.warning) {
          setStatusMsg(next.warning)
          setStatusError(true)
        }
      })
      .catch(err => {
        if (cancelled) return
        setStatusMsg(errorText(err, '无法读取本地模型连接。'))
        setStatusError(true)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
      setEditKey('')
    }
  }, [api, authApi])

  useEffect(() => {
    if (!jailbreakApi) return
    let cancelled = false
    void jailbreakApi
      .list()
      .then(map => {
        if (!cancelled && map && typeof map === 'object') setJailbreakConfigs(map)
      })
      .catch(err => {
        if (cancelled) return
        setStatusMsg(errorText(err, '无法读取模型破甲配置。'))
        setStatusError(true)
      })
    return () => {
      cancelled = true
    }
  }, [jailbreakApi])

  const handleSaveJailbreak = async (
    modelKey: string,
    config: ModelJailbreakConfig
  ): Promise<boolean> => {
    if (!jailbreakApi) {
      onToast('当前环境不支持模型破甲设置。', true)
      return false
    }
    try {
      const next = await jailbreakApi.save(modelKey, config)
      setJailbreakConfigs(next && typeof next === 'object' ? next : {})
      onToast(config.enabled ? '已保存当前模型的破甲配置' : '已保存当前模型的破甲配置（未启用）')
      return true
    } catch (err) {
      onToast(errorText(err, '保存模型破甲配置失败。'), true)
      return false
    }
  }

  const handleRemoveJailbreak = async (modelKey: string): Promise<boolean> => {
    if (!jailbreakApi) {
      onToast('当前环境不支持模型破甲设置。', true)
      return false
    }
    try {
      const next = await jailbreakApi.remove(modelKey)
      setJailbreakConfigs(next && typeof next === 'object' ? next : {})
      onToast('已清除当前模型的破甲配置')
      return true
    } catch (err) {
      onToast(errorText(err, '清除模型破甲配置失败。'), true)
      return false
    }
  }

  const profiles = snapshot?.profiles ?? []
  const selectedCli: CliProviderView | null =
    !isAdding && selectedCliId
      ? (cliProviders.find(c => c.id === selectedCliId) ?? null)
      : null
  const selectedProfile: Profile | null =
    !isAdding && !selectedCliId && selectedId
      ? (profiles.find(p => p.id === selectedId) ?? null)
      : null

  const selectCli = (item: CliProviderView) => {
    if (busy) return
    userSelectedRef.current = true
    setIsAdding(false)
    setSelectedCliId(item.id)
    setView('detail')
    setProbeResult(null)
    setStatusMsg(null)
    setStatusError(false)
  }

  const selectProfile = (profile: Profile) => {
    if (busy) return
    userSelectedRef.current = true
    setIsAdding(false)
    setSelectedCliId(null)
    setSelectedId(profile.id)
    setView('detail')
    setEditLabel(profile.label)
    setEditKey('')
    setShowEditKey(false)
    setProbeResult(null)
    setStatusMsg(null)
    setStatusError(false)
  }

  const handleTestHttp = async () => {
    if (!authApi || !selectedProfile || probeBusy) return
    setProbeBusy(true)
    setProbeResult(null)
    try {
      const res = await authApi.testHttp(selectedProfile.id)
      setProbeResult(res)
      onToast(res.message, !res.ok)
    } catch (err) {
      const msg = errorText(err, '连通性测试失败。')
      setProbeResult({
        ok: false,
        statusCode: null,
        latencyMs: 0,
        message: msg,
        discoveredModels: [],
      })
      onToast(msg, true)
    } finally {
      setProbeBusy(false)
    }
  }

  const handleOpenRouterAuthorized = async (profileId: string | null) => {
    try {
      const next = await api.profiles()
      setSelectedCliId(null)
      applySnapshot(next, profileId ?? next.profiles.at(-1)?.id ?? null)
      setIsAdding(false)
      setView('detail')
    } catch {
      void refresh(true)
    }
  }

  const handleToggleProviderEnabled = (profileId: string, enabled: boolean) => {
    const next = enabled
      ? disabledIds.filter(id => id !== profileId)
      : Array.from(new Set([...disabledIds, profileId]))
    setDisabledIds(next)
    saveDisabledProviderIds(next)
    onSnapshotChange?.(snapshot as Snapshot)
  }

  const handleSaveProfileChanges = async () => {
    if (!snapshot || !selectedProfile || busy) return
    const labelErr = validateProfileLabel(editLabel)
    if (labelErr) {
      setStatusMsg(labelErr)
      setStatusError(true)
      return
    }
    const keyVal = editKey.trim() || null
    setEditKey('')
    setBusy(true)
    setStatusMsg(null)
    setStatusError(false)
    try {
      const next = await api.save({
        revision: snapshot.revision,
        profileId: selectedProfile.id,
        label: editLabel.trim(),
        protocol: selectedProfile.protocol,
        endpoint: selectedProfile.endpoint,
        models: selectedProfile.models,
        key: selectedProfile.protocol === 'ollama' ? null : keyVal,
      })
      applySnapshot(next, selectedProfile.id)
      setStatusMsg(next.warning ?? '已保存连接设置')
      setStatusError(Boolean(next.warning))
      onToast(next.warning ?? '已保存连接设置', Boolean(next.warning))
    } catch (err) {
      const msg = errorText(err, '保存模型连接失败。')
      setStatusMsg(msg)
      setStatusError(true)
      onToast(msg, true)
    } finally {
      setBusy(false)
    }
  }

  const handleCreateProfile = async (draft: {
    label: string
    protocol: Protocol
    endpoint: string
    models: string[]
    key: string | null
  }): Promise<string | null> => {
    if (!snapshot || busy) return '连接配置尚未加载完成。'
    setBusy(true)
    setStatusMsg(null)
    setStatusError(false)
    const beforeIds = new Set(snapshot.profiles.map(p => p.id))
    try {
      const next = await api.save({
        revision: snapshot.revision,
        profileId: null,
        label: draft.label,
        protocol: draft.protocol,
        endpoint: draft.endpoint,
        models: draft.models,
        key: draft.key,
      })
      const created = next.profiles.find(p => !beforeIds.has(p.id))
      applySnapshot(next, created?.id ?? next.profiles.at(-1)?.id ?? null)
      setIsAdding(false)
      setView('detail')
      onToast(`已添加「${draft.label}」`)
      return null
    } catch (err) {
      return errorText(err, '添加模型提供方失败。')
    } finally {
      setBusy(false)
    }
  }

  const handleDeleteProfile = async () => {
    if (!snapshot || !selectedProfile || busy) return
    const ok =
      typeof window.confirm === 'function'
        ? window.confirm(`确定移除「${selectedProfile.label}」及其保存在本机凭据库中的密钥？`)
        : true
    if (!ok) return
    setBusy(true)
    setStatusMsg(null)
    setStatusError(false)
    try {
      const next = await api.remove(snapshot.revision, selectedProfile.id)
      const remainingDisabled = disabledIds.filter(id => id !== selectedProfile.id)
      setDisabledIds(remainingDisabled)
      saveDisabledProviderIds(remainingDisabled)
      applySnapshot(next, next.profiles[0]?.id ?? null)
      onToast('已移除模型连接')
    } catch (err) {
      const msg = errorText(err, '移除模型连接失败。')
      setStatusMsg(msg)
      setStatusError(true)
      onToast(msg, true)
    } finally {
      setBusy(false)
    }
  }

  const saveModelsForSelected = async (nextModels: string[], toastMsg: string): Promise<boolean> => {
    if (!snapshot || !selectedProfile || busy) return false
    setBusy(true)
    setStatusMsg(null)
    setStatusError(false)
    try {
      const next = await api.save({
        revision: snapshot.revision,
        profileId: selectedProfile.id,
        label: selectedProfile.label,
        protocol: selectedProfile.protocol,
        endpoint: selectedProfile.endpoint,
        models: nextModels,
        key: null,
      })
      applySnapshot(next, selectedProfile.id)
      onToast(toastMsg)
      return true
    } catch (err) {
      const msg = errorText(err, '更新模型列表失败。')
      setStatusMsg(msg)
      setStatusError(true)
      onToast(msg, true)
      return false
    } finally {
      setBusy(false)
    }
  }

  const handleSetPreferred = async (target: Target | null): Promise<boolean> => {
    if (!snapshot || busy) return false
    setBusy(true)
    setStatusMsg(null)
    setStatusError(false)
    try {
      const next = await api.prefer(snapshot.revision, target)
      applySnapshot(next, selectedProfile?.id ?? null)
      onToast(target ? `已将 ${target.model} 设为默认模型` : '已取消默认模型')
      return true
    } catch (err) {
      const msg = errorText(err, '更新默认模型失败。')
      setStatusMsg(msg)
      setStatusError(true)
      onToast(msg, true)
      return false
    } finally {
      setBusy(false)
    }
  }

  const handleCopyEndpoint = () => {
    if (!selectedProfile || !navigator.clipboard) return
    void navigator.clipboard
      .writeText(selectedProfile.endpoint)
      .then(() => onToast('已复制 Base URL'))
      .catch(() => undefined)
  }

  const isDirty = Boolean(
    selectedProfile &&
      (editLabel.trim() !== selectedProfile.label || editKey.trim().length > 0)
  )

  return (
    <div className="t3p-root" aria-label="模型提供方设置">
      <div className="t3p-head" id="setting-model-providers-head" tabIndex={-1}>
        <h2>模型提供方</h2>
        <button
          type="button"
          className="quiet"
          data-provider-refresh="true"
          disabled={busy}
          onClick={() => void refresh(false)}
        >
          {busy ? '同步中…' : '刷新'}
        </button>
      </div>

      <div className="t3p-split-card" data-view={view}>
        <div className="t3p-list" role="region" aria-label="已配置提供方列表" id="setting-model-provider-list" tabIndex={-1}>
          {authApi && cliProviders.length > 0 && (
            <>
              <div className="t3p-list-group-label">CLI</div>
              {cliProviders.map(cli => {
                const selected = !isAdding && selectedCliId === cli.id
                const sub = !cli.installed
                  ? '未安装'
                  : cli.authenticated
                    ? '已认证'
                    : '未登录'
                return (
                  <div
                    key={cli.id}
                    className={
                      selected
                        ? 't3p-item t3p-item-active'
                        : !cli.installed
                          ? 't3p-item t3p-item-disabled'
                          : 't3p-item'
                    }
                  >
                    <button
                      type="button"
                      className="t3p-item-select"
                      data-cli-item={cli.id}
                      aria-pressed={selected}
                      aria-label={`选择 ${cli.label}`}
                      onClick={() => selectCli(cli)}
                    >
                      <span className="t3p-item-icon">
                        <ProviderLogo brand={cli.id} />
                      </span>
                      <span className="t3p-item-body">
                        <span className="t3p-item-top">
                          <strong>{cli.label}</strong>
                          <span className="t3p-cli-badge">CLI</span>
                        </span>
                        <span className="t3p-item-sub">
                          <span
                            className={
                              cli.authenticated
                                ? 't3p-status-dot t3p-dot-ok'
                                : 't3p-status-dot t3p-dot-off'
                            }
                            aria-hidden="true"
                          />
                          <span>{sub}</span>
                        </span>
                      </span>
                    </button>
                  </div>
                )
              })}
              <div className="t3p-list-group-label t3p-list-group-label-spaced">HTTP 接口</div>
            </>
          )}
          {loading && <p className="t3p-list-empty">读取本机连接中…</p>}
          {!loading &&
            profiles.map(p => {
              const enabled = !disabledIds.includes(p.id)
              const selected = !isAdding && !selectedCliId && selectedId === p.id
              const hasDefault = snapshot?.preferred?.profileId === p.id
              const statusSummary = !enabled
                ? '已停用'
                : hasDefault
                  ? `含默认模型 · ${p.models.length} 个模型`
                  : `${p.models.length} 个模型 · 就绪`
              return (
                <div
                  key={p.id}
                  className={
                    selected
                      ? 't3p-item t3p-item-active'
                      : !enabled
                        ? 't3p-item t3p-item-disabled'
                        : 't3p-item'
                  }
                >
                  <button
                    type="button"
                    className="t3p-item-select"
                    data-provider-item={p.id}
                    aria-pressed={selected}
                    aria-label={`选择 ${p.label}`}
                    onClick={() => selectProfile(p)}
                  >
                    <span className="t3p-item-icon">
                      <ProviderLogo
                        brand={inferProviderBrand({
                          label: p.label,
                          endpoint: p.endpoint,
                          protocol: p.protocol,
                        })}
                      />
                    </span>
                    <span className="t3p-item-body">
                      <span className="t3p-item-top">
                        <strong>{p.label}</strong>
                        <span className="t3p-proto-tag">{PROTOCOL_META[p.protocol].short}</span>
                      </span>
                      <span className="t3p-item-sub">
                        <span
                          className={
                            enabled ? 't3p-status-dot t3p-dot-ok' : 't3p-status-dot t3p-dot-off'
                          }
                          aria-hidden="true"
                        />
                        <span>{statusSummary}</span>
                      </span>
                    </span>
                  </button>
                  <div className="t3p-item-switch">
                    <SettingSwitch
                      checked={enabled}
                      label={`启用 ${p.label}`}
                      onToggle={next => handleToggleProviderEnabled(p.id, next)}
                    />
                  </div>
                </div>
              )
            })}

          <button
            type="button"
            className="t3p-add-row"
            data-provider-add="true"
            disabled={busy || profiles.length >= MAX_PROFILES_TOTAL}
            onClick={() => {
              userSelectedRef.current = true
              setIsAdding(true)
              setSelectedCliId(null)
              setView('detail')
              setProbeResult(null)
              setStatusMsg(null)
              setStatusError(false)
            }}
          >
            <span>+ 添加提供方</span>
          </button>
        </div>

        {(view === 'detail' || selectedCli || selectedProfile) && (
        <div className="t3p-detail">
          <div className="t3p-detail-nav">
            <button
              type="button"
              className="quiet t3p-back"
              onClick={() => {
                setIsAdding(false)
                setView('list')
              }}
            >
              ← 模型提供方
            </button>
          </div>
          {selectedCli && authApi ? (
            <CliProviderDetail
              provider={selectedCli}
              authApi={authApi}
              favoriteKeys={favoriteKeys}
              jailbreakConfigs={jailbreakConfigs}
              onSaveJailbreak={handleSaveJailbreak}
              onRemoveJailbreak={handleRemoveJailbreak}
              onToggleFavorite={favKey => {
                const next = toggleFavoriteModelKey(favKey)
                setFavoriteKeys(next)
                if (snapshot) onSnapshotChange?.(snapshot)
              }}
              onCliUpdated={next => {
                const sorted = sortCliProviders(next)
                setCliProviders(sorted)
                onCliProvidersChange?.(sorted)
              }}
              onToast={onToast}
            />
          ) : loading ? (
            <p className="t3p-detail-empty">正在加载模型连接…</p>
          ) : isAdding || !selectedProfile ? (
            <AddProviderWizard
              busy={busy}
              canCancel={profiles.length > 0 || cliProviders.length > 0}
              authApi={authApi}
              onCancel={() => {
                setIsAdding(false)
                setView('list')
              }}
              onOpenRouterAuthorized={pid => void handleOpenRouterAuthorized(pid)}
              onToast={onToast}
              onSubmit={handleCreateProfile}
            />
          ) : (
            <div className="t3p-detail-stack">
              <SettingsSection
                id="setting-model-http-summary"
                title={selectedProfile.label}
                headerAction={
                  <div className="t3p-head-actions">
                    {authApi && (
                      <button
                        type="button"
                        className="quiet"
                        data-provider-probe={selectedProfile.id}
                        disabled={busy || probeBusy}
                        onClick={() => void handleTestHttp()}
                      >
                        {probeBusy ? '测试中…' : '测试连通性'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="quiet t3p-delete-btn"
                      aria-label="删除连接"
                      title="删除此连接及凭据"
                      disabled={busy}
                      onClick={() => void handleDeleteProfile()}
                    >
                      删除
                    </button>
                  </div>
                }
              >
                <SettingsRow
                  id="setting-model-http-status"
                  title="状态"
                  status={
                    selectedProfile.protocol === 'ollama'
                      ? '本机回环连接 · 无需 API Key'
                      : selectedProfile.keySaved
                        ? '密钥已保存'
                        : '未保存 API Key'
                  }
                  control={
                    <span className="t3p-status-pill">
                      <span
                        className={
                          !disabledIds.includes(selectedProfile.id)
                            ? 't3p-status-dot t3p-dot-ok'
                            : 't3p-status-dot t3p-dot-off'
                        }
                        aria-hidden="true"
                      />
                      <span>{!disabledIds.includes(selectedProfile.id) ? '已启用' : '已停用'}</span>
                    </span>
                  }
                />
                <SettingsRow
                  id="setting-model-http-display-name"
                  title="显示名称"
                  control={
                    <input
                      type="text"
                      className="t3p-input"
                      aria-label="显示名称"
                      maxLength={40}
                      value={editLabel}
                      onChange={e => setEditLabel(e.target.value)}
                    />
                  }
                />
                {probeResult && (
                  <div className="t3p-probe-bar" role="status">
                    <span
                      className={
                        probeResult.ok ? 't3p-probe-pill t3p-probe-ok' : 't3p-probe-pill t3p-probe-bad'
                      }
                    >
                      <span
                        className={
                          probeResult.ok
                            ? 't3p-status-dot t3p-dot-ok'
                            : 't3p-status-dot t3p-dot-off'
                        }
                        aria-hidden="true"
                      />
                      <span>{probeResult.message}</span>
                    </span>
                    {probeResult.ok &&
                      probeResult.discoveredModels.some(m => !selectedProfile.models.includes(m)) &&
                      selectedProfile.models.length < MAX_MODELS_PER_PROFILE && (
                        <button
                          type="button"
                          className="quiet"
                          disabled={busy}
                          onClick={() => {
                            const extra = probeResult.discoveredModels.filter(
                              m => !selectedProfile.models.includes(m)
                            )
                            const merged = [...selectedProfile.models, ...extra].slice(
                              0,
                              MAX_MODELS_PER_PROFILE
                            )
                            void saveModelsForSelected(
                              merged,
                              `已导入 ${merged.length - selectedProfile.models.length} 个新模型`
                            )
                          }}
                        >
                          导入发现的模型
                        </button>
                      )}
                  </div>
                )}
              </SettingsSection>

              <SettingsSection id="setting-model-http-credentials" title="连接与凭据">
                <SettingsRow
                  id="setting-model-http-protocol"
                  title="接口协议"
                  control={
                    <span className="t3p-proto-tag t3p-proto-lg">
                      {PROTOCOL_META[selectedProfile.protocol].title}
                    </span>
                  }
                />
                <SettingsRow
                  id="setting-model-http-base-url"
                  title="Base URL"
                  control={
                    <div className="t3p-url-box">
                      <code className="t3p-url-code">{selectedProfile.endpoint}</code>
                      <button type="button" className="quiet" onClick={handleCopyEndpoint}>
                        复制
                      </button>
                    </div>
                  }
                />
                {selectedProfile.protocol !== 'ollama' && (
                  <SettingsRow
                    id="setting-model-http-api-key"
                    title="API Key"
                    control={
                      <div className="t3p-secret-wrap">
                        <input
                          type={showEditKey ? 'text' : 'password'}
                          className="t3p-input t3p-mono"
                          aria-label="API Key"
                          autoComplete="new-password"
                          spellCheck={false}
                          maxLength={2048}
                          placeholder={selectedProfile.keySaved ? '已保存，留空不更换' : '输入 API Key'}
                          value={editKey}
                          onChange={e => setEditKey(e.target.value)}
                        />
                        <button
                          type="button"
                          className="quiet t3p-secret-toggle"
                          aria-label={showEditKey ? '隐藏 API Key' : '显示 API Key'}
                          onClick={() => setShowEditKey(v => !v)}
                        >
                          {showEditKey ? '隐藏' : '显示'}
                        </button>
                      </div>
                    }
                  />
                )}
                {isDirty && (
                  <SettingsRow
                    title="未保存的更改"
                    control={
                      <div className="t3p-dirty-actions">
                        <button
                          type="button"
                          className="quiet"
                          disabled={busy}
                          onClick={() => {
                            setEditLabel(selectedProfile.label)
                            setEditKey('')
                            setShowEditKey(false)
                          }}
                        >
                          放弃修改
                        </button>
                        <button
                          type="button"
                          className="primary"
                          disabled={busy}
                          onClick={() => void handleSaveProfileChanges()}
                        >
                          {busy ? '保存中…' : '保存更改'}
                        </button>
                      </div>
                    }
                  />
                )}
              </SettingsSection>

              <SettingsSection id="setting-model-http-models" title="模型列表">
                <ProviderModelsSection
                  profile={selectedProfile}
                  preferred={snapshot?.preferred ?? null}
                  favoriteKeys={favoriteKeys}
                  hiddenKeys={hiddenKeys}
                  busy={busy}
                  jailbreakConfigs={jailbreakConfigs}
                  onSaveJailbreak={handleSaveJailbreak}
                  onRemoveJailbreak={handleRemoveJailbreak}
                  onAddModel={slug =>
                    saveModelsForSelected([...selectedProfile.models, slug], `已添加模型 ${slug}`)
                  }
                  onRemoveModel={slug =>
                    saveModelsForSelected(
                      selectedProfile.models.filter(m => m !== slug),
                      `已移除模型 ${slug}`
                    )
                  }
                  onReorderModels={nextModels => saveModelsForSelected(nextModels, '已更新模型顺序')}
                  onToggleFavorite={favKey => {
                    const next = toggleFavoriteModelKey(favKey)
                    setFavoriteKeys(next)
                    if (snapshot) onSnapshotChange?.(snapshot)
                  }}
                  onToggleHidden={(favKey, hidden) => {
                    const next = hidden
                      ? Array.from(new Set([...hiddenKeys, favKey]))
                      : hiddenKeys.filter(k => k !== favKey)
                    setHiddenKeys(next)
                    saveHiddenModelKeys(next)
                    if (snapshot) onSnapshotChange?.(snapshot)
                  }}
                  onBulkToggleHidden={nextHidden => {
                    setHiddenKeys(nextHidden)
                    saveHiddenModelKeys(nextHidden)
                    if (snapshot) onSnapshotChange?.(snapshot)
                  }}
                  onSetPreferred={handleSetPreferred}
                />
              </SettingsSection>
            </div>
          )}
        </div>
        )}
      </div>
      {statusMsg && (
        <p
          role="status"
          className={statusError ? 't3p-inline-error t3p-status-foot' : 't3p-status-foot'}
        >
          {statusMsg}
        </p>
      )}
    </div>
  )
}
