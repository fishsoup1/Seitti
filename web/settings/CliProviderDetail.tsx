import { useEffect, useRef, useState } from 'react'
import {
  cliModelLabel,
  modelFavKey,
  type CliAuthView,
  type CliInstallResult,
  type CliProviderView,
  type CliUpdateView,
  type ModelJailbreakConfig,
  type ModelJailbreakMap,
  type ProviderAuthApi,
} from './model-prefs'
import { ProviderLogo } from './ProviderLogos'
import { Star, Check } from 'lucide-react'
import { SettingsRow, SettingsSection } from './SettingsPrimitives'

export type CliProviderDetailProps = {
  provider: CliProviderView
  authApi: ProviderAuthApi
  favoriteKeys: ReadonlyArray<string>
  jailbreakConfigs: ModelJailbreakMap
  onSaveJailbreak: (modelKey: string, config: ModelJailbreakConfig) => Promise<boolean>
  onRemoveJailbreak: (modelKey: string) => Promise<boolean>
  onToggleFavorite: (favKey: string) => void
  onCliUpdated: (next: CliProviderView[]) => void
  onToast: (msg: string, error?: boolean) => void
}

const ACTIVE_STATUSES = new Set([
  'opening_browser',
  'waiting_browser',
  'waiting_device_code',
  'waiting_code',
])

function errorText(err: unknown, fallback: string): string {
  if (typeof err === 'string' && err.trim()) return err.slice(0, 180)
  if (err instanceof Error && err.message.trim()) return err.message.slice(0, 180)
  return fallback
}

export function CliProviderDetail({
  provider,
  authApi,
  favoriteKeys,
  onToggleFavorite,
  onCliUpdated,
  onToast,
}: CliProviderDetailProps) {
  const [method, setMethod] = useState<'browser' | 'device'>('browser')
  const [session, setSession] = useState<CliAuthView | null>(null)
  const [codeInput, setCodeInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [modelQuery, setModelQuery] = useState('')
  const [installResult, setInstallResult] = useState<CliInstallResult | null>(null)
  const [updateInfo, setUpdateInfo] = useState<CliUpdateView | null>(null)
  const [updateResult, setUpdateResult] = useState<CliInstallResult | null>(null)
  const [updateAction, setUpdateAction] = useState<'check' | 'update' | null>(null)
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const clearPoll = () => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current)
      pollTimerRef.current = null
    }
  }

  useEffect(() => {
    clearPoll()
    setSession(null)
    setMethod('browser')
    setCodeInput('')
    setError(null)
    setModelQuery('')
    setInstallResult(null)
    setUpdateInfo(null)
    setUpdateResult(null)
    setUpdateAction(null)
    return clearPoll
  }, [provider.id])

  useEffect(() => {
    if (!session || !ACTIVE_STATUSES.has(session.status)) {
      clearPoll()
      return
    }
    const sid = session.sessionId
    let cancelled = false
    // Serialized polling: wait for each poll to finish before scheduling the next one so slow CLI
    // probes never stack up behind the 900ms interval.
    const poll = async () => {
      try {
        const next = await authApi.cliAuthPoll(sid)
        if (cancelled) return
        setSession(next)
        if (next.status === 'succeeded') {
          clearPoll()
          // Never mark the provider authenticated from the poll reply alone: wait for the real
          // `auth status --verify` probe + live model list so the UI can't show a fake "已认证".
          onToast(next.message || `${provider.label} 授权成功`)
          void authApi
            .cliList(true)
            .then(list => {
              if (!cancelled) onCliUpdated(list)
            })
            .catch(err => {
              if (!cancelled) onToast(errorText(err, `${provider.label} 状态确认失败，请点击刷新检测`), true)
            })
          return
        }
        if (next.status === 'failed' || next.status === 'cancelled') {
          clearPoll()
          return
        }
      } catch {
        if (!cancelled) clearPoll()
        return
      }
      if (!cancelled) {
        pollTimerRef.current = setTimeout(() => void poll(), 900)
      }
    }
    pollTimerRef.current = setTimeout(() => void poll(), 900)
    return () => {
      cancelled = true
      clearPoll()
    }
  }, [session?.sessionId, session?.status, authApi, onCliUpdated, onToast, provider.id, provider.label])

  const handleRefresh = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const next = await authApi.cliList(true)
      onCliUpdated(next)
      onToast(`已刷新 ${provider.label} 状态`)
    } catch (err) {
      setError(errorText(err, '检测 CLI 状态失败。'))
    } finally {
      setBusy(false)
    }
  }

  const handleStartAuth = async (targetMethod: 'browser' | 'device') => {
    if (busy) return
    setBusy(true)
    setError(null)
    setCodeInput('')
    try {
      const started = await authApi.cliAuthStart(provider.id, targetMethod)
      setSession(started)
      if (started.status === 'succeeded') {
        const next = await authApi.cliList(true)
        onCliUpdated(next)
      }
    } catch (err) {
      const msg = errorText(err, '启动网页登录失败。')
      setError(msg)
      onToast(msg, true)
    } finally {
      setBusy(false)
    }
  }

  const handleOpenBrowser = async (url: string) => {
    try {
      await authApi.openExternalUrl(url)
    } catch (err) {
      const msg = errorText(err, '未能打开系统浏览器。')
      setError(msg)
      onToast(msg, true)
    }
  }

  const handleCopy = (text: string, label: string) => {
    if (!navigator.clipboard) return
    void navigator.clipboard
      .writeText(text)
      .then(() => onToast(`已复制${label}`))
      .catch(() => undefined)
  }

  const handleSubmitCode = async () => {
    if (!session || !codeInput.trim() || busy) return
    setBusy(true)
    setError(null)
    try {
      const next = await authApi.cliAuthSubmit(session.sessionId, codeInput.trim())
      setCodeInput('')
      setSession(next)
    } catch (err) {
      const msg = errorText(err, '提交授权码失败。')
      setError(msg)
      onToast(msg, true)
    } finally {
      setBusy(false)
    }
  }

  const handleCancelAuth = async () => {
    if (!session || busy) return
    setBusy(true)
    try {
      const next = await authApi.cliAuthCancel(session.sessionId)
      setSession(next)
      clearPoll()
    } catch (err) {
      setError(errorText(err, '取消登录失败。'))
    } finally {
      setBusy(false)
    }
  }

  const handleLogout = async () => {
    if (busy) return
    const ok =
      typeof window.confirm === 'function'
        ? window.confirm(`确定退出本机 ${provider.label} 账号登录？`)
        : true
    if (!ok) return
    setBusy(true)
    setError(null)
    try {
      const next = await authApi.cliLogout(provider.id)
      setSession(null)
      onCliUpdated(next)
      onToast(`已退出 ${provider.label}`)
    } catch (err) {
      const msg = errorText(err, '退出登录失败。')
      setError(msg)
      onToast(msg, true)
    } finally {
      setBusy(false)
    }
  }

  const handleSetPreferred = async (slug: string, isCurrent: boolean) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const next = isCurrent
        ? await authApi.cliPrefer(null, null)
        : await authApi.cliPrefer(provider.id, slug)
      onCliUpdated(next)
      onToast(isCurrent ? '已取消默认 CLI 模型' : `已将 ${provider.label} / ${slug} 设为 AI 采集默认`)
    } catch (err) {
      const msg = errorText(err, '保存默认 CLI 失败。')
      setError(msg)
      onToast(msg, true)
    } finally {
      setBusy(false)
    }
  }

  const handleInstall = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    setInstallResult(null)
    try {
      const result = await authApi.cliInstall(provider.id)
      setInstallResult(result)
      onToast(result.message, !result.ok)
      const next = await authApi.cliList(true)
      onCliUpdated(next)
    } catch (err) {
      const msg = errorText(err, '安装 CLI 失败。')
      setError(msg)
      onToast(msg, true)
    } finally {
      setBusy(false)
    }
  }

  const handleCheckUpdate = async () => {
    if (updateAction) return
    setUpdateAction('check')
    setError(null)
    setUpdateResult(null)
    try {
      const info = await authApi.cliCheckUpdate(provider.id)
      setUpdateInfo(info)
      onToast(info.message)
    } catch (err) {
      const msg = errorText(err, '检查更新失败。')
      setError(msg)
      onToast(msg, true)
    } finally {
      setUpdateAction(null)
    }
  }

  const handleUpdate = async () => {
    if (updateAction) return
    setUpdateAction('update')
    setError(null)
    try {
      const result = await authApi.cliUpdate(provider.id)
      setUpdateResult(result)
      onToast(result.message, !result.ok)
      const next = await authApi.cliList(true)
      onCliUpdated(next)
      if (result.ok) {
        setUpdateInfo(prev =>
          prev
            ? {
                ...prev,
                updateAvailable: false,
                currentVersion: prev.latestVersion ?? prev.currentVersion,
                latestVersion: prev.latestVersion ?? prev.currentVersion,
                message: result.message,
              }
            : prev
        )
      }
    } catch (err) {
      const msg = errorText(err, '更新 CLI 失败。')
      setError(msg)
      onToast(msg, true)
    } finally {
      setUpdateAction(null)
    }
  }

  const isAuthRunning = Boolean(session && ACTIVE_STATUSES.has(session.status))
  const statusLabel = !provider.installed
    ? '未安装'
    : provider.authenticated
      ? '已认证'
      : '未登录'
  const lastLine = session?.outputTail.length
    ? session.outputTail[session.outputTail.length - 1]
    : null

  return (
    <div className="t3p-detail-stack t3p-cli-detail" aria-label={`${provider.label} 网页认证设置`}>
      <div className="t3p-cli-hero">
        <span className="t3p-item-icon"><ProviderLogo brand={provider.id} /></span>
        <h2>{provider.label}</h2>
        <span className="t3p-model-table-status"><span className={provider.authenticated ? 't3p-status-dot t3p-dot-ok' : 't3p-status-dot t3p-dot-off'} aria-hidden="true" />{statusLabel}</span>
          <div className="t3p-head-actions">
            <button
              type="button"
              className="quiet"
              disabled={busy}
              onClick={() => void handleRefresh()}
            >
              刷新检测
            </button>
            {provider.installed &&
              provider.authenticated &&
              ['codex', 'claude', 'antigravity', 'cursor', 'copilot', 'doubao', 'grok', 'kiro', 'amp'].includes(provider.id) && (
              <button
                type="button"
                className="quiet t3p-delete-btn"
                disabled={busy}
                onClick={() => void handleLogout()}
              >
                退出登录
              </button>
            )}
          </div>
      </div>
      {!provider.authenticated && <SettingsSection
        id="setting-model-cli-detail"
        title="连接详情"
      >
        <SettingsRow
          id="setting-model-cli-status"
          title="连接状态"
          status={
            !provider.installed
              ? '未安装'
              : provider.authenticated
                ? `${provider.accountHint ?? '本机账号已登录'}${provider.version ? ` · ${provider.version}` : ''}`
                : `已安装${provider.version ? ` ${provider.version}` : ''} · 未登录`
          }
          control={
            <span className="t3p-status-pill">
              <span
                className={
                  provider.authenticated ? 't3p-status-dot t3p-dot-ok' : 't3p-status-dot t3p-dot-off'
                }
                aria-hidden="true"
              />
              <span>{statusLabel}</span>
            </span>
          }
        />

        {!provider.installed && (
          <SettingsRow
            id="setting-model-cli-install"
            title="安装 CLI"
            control={
              <div className="t3p-install-box">
                <code className="t3p-install-cmd">{provider.installHint}</code>
                <button
                  type="button"
                  className="primary"
                  disabled={busy}
                  onClick={() => void handleInstall()}
                >
                  {busy ? '安装中…' : '安装 CLI'}
                </button>
                <button
                  type="button"
                  className="quiet"
                  onClick={() => handleCopy(provider.installHint, '安装命令')}
                >
                  复制
                </button>
              </div>
            }
          />
        )}
        {!provider.installed && installResult && (
          <div className="t3p-update-result">
            <p
              role="status"
              className={
                installResult.ok
                  ? 't3p-auth-msg t3p-auth-msg-ok'
                  : 't3p-auth-msg t3p-auth-msg-bad'
              }
            >
              {installResult.message}
            </p>
            {installResult.outputTail.length > 0 && (
              <pre className="t3p-auth-tail">{installResult.outputTail.join('\n')}</pre>
            )}
          </div>
        )}
        {!provider.installed && error && (
          <p role="alert" className="t3p-inline-error">
            {error}
          </p>
        )}
      </SettingsSection>}

      {provider.installed && (
        <SettingsSection id="setting-model-cli-version" title="版本与更新">
          <SettingsRow
            id="setting-model-cli-current-version"
            title="当前版本"
            status={provider.binaryPath}
            control={
              <span className="t3p-status-pill">
                <span className="t3p-status-dot t3p-dot-ok" aria-hidden="true" />
                <span>{provider.version ?? '已安装'}</span>
              </span>
            }
          />
          <SettingsRow
            id="setting-model-cli-check-update"
            title="检查更新"
            status={updateInfo?.message}
            control={
              <div className="t3p-update-controls">
                <button
                  type="button"
                  className="quiet"
                  disabled={Boolean(updateAction)}
                  onClick={() => void handleCheckUpdate()}
                >
                  {updateAction === 'check' ? '检查中…' : '检查更新'}
                </button>
                {updateInfo?.updateAvailable && updateInfo.latestVersion && (
                  <button
                    type="button"
                    className="primary"
                    disabled={Boolean(updateAction)}
                    onClick={() => void handleUpdate()}
                  >
                    {updateAction === 'update' ? '更新中…' : `更新到 ${updateInfo.latestVersion}`}
                  </button>
                )}
                {updateInfo && !updateInfo.checkSupported && updateInfo.updateCommand && (
                  <button
                    type="button"
                    className="primary"
                    disabled={Boolean(updateAction)}
                    onClick={() => void handleUpdate()}
                  >
                    {updateAction === 'update' ? '更新中…' : '更新 CLI'}
                  </button>
                )}
              </div>
            }
          />
          {updateResult && (
            <div className="t3p-update-result">
              <p
                role="status"
                className={
                  updateResult.ok
                    ? 't3p-auth-msg t3p-auth-msg-ok'
                    : 't3p-auth-msg t3p-auth-msg-bad'
                }
              >
                {updateResult.message}
              </p>
              {updateResult.outputTail.length > 0 && (
                <pre className="t3p-auth-tail">{updateResult.outputTail.join('\n')}</pre>
              )}
            </div>
          )}
        </SettingsSection>
      )}

      {provider.installed && (
        <SettingsSection id="setting-model-cli-auth" title="账号认证" hideTitle>
          <div className="t3p-auth-card">
            {provider.supportsDeviceAuth && !isAuthRunning && (
              <div className="t3p-auth-methods" role="group" aria-label="登录方式">
                <button
                  type="button"
                  className="t3p-auth-method-btn"
                  aria-pressed={method === 'browser'}
                  onClick={() => setMethod('browser')}
                >
                  浏览器 OAuth 登录
                </button>
                <button
                  type="button"
                  className="t3p-auth-method-btn"
                  aria-pressed={method === 'device'}
                  onClick={() => setMethod('device')}
                >
                  设备码登录
                </button>
              </div>
            )}

            <div className="t3p-auth-actions">
              <div className="t3p-auth-summary"><strong>账号认证</strong><span>/</span><span>{provider.authenticated ? '已登录' : '未登录'}</span></div>
              {!isAuthRunning ? (
                <button
                  type="button"
                  className="primary"
                  data-cli-login-btn={provider.id}
                  disabled={busy}
                  onClick={() => void handleStartAuth(method)}
                >
                  {provider.id === 'doubao'
                    ? provider.authenticated
                      ? '重新扫码登录'
                      : '扫码登录'
                    : provider.authenticated
                      ? '重新网页登录'
                      : '网页登录'}
                </button>
              ) : (
                <>
                  {session?.authUrl && (
                    <>
                      <button
                        type="button"
                        className="primary"
                        onClick={() => void handleOpenBrowser(session.authUrl!)}
                      >
                        打开浏览器
                      </button>
                      <button
                        type="button"
                        className="quiet"
                        onClick={() => handleCopy(session.authUrl!, '登录链接')}
                      >
                        复制登录链接
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="quiet"
                    disabled={busy}
                    onClick={() => void handleCancelAuth()}
                  >
                    取消
                  </button>
                </>
              )}
            </div>

            {session?.deviceCode && (
              <div className="t3p-device-code-row">
                <span className="t3p-device-code" data-cli-device-code="true">
                  {session.deviceCode}
                </span>
                <button
                  type="button"
                  className="quiet"
                  onClick={() => handleCopy(session.deviceCode!, '设备码')}
                >
                  复制设备码
                </button>
              </div>
            )}

            {session?.needsCodeInput && isAuthRunning && (
              <div className="t3p-auth-code-form">
                <input
                  type="text"
                  className="t3p-input t3p-mono"
                  aria-label="粘贴网页授权码"
                  placeholder="粘贴浏览器显示的授权码"
                  autoComplete="off"
                  spellCheck={false}
                  value={codeInput}
                  onChange={e => setCodeInput(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && codeInput.trim()) {
                      e.preventDefault()
                      void handleSubmitCode()
                    }
                  }}
                />
                <button
                  type="button"
                  className="primary"
                  disabled={busy || !codeInput.trim()}
                  onClick={() => void handleSubmitCode()}
                >
                  提交授权码
                </button>
              </div>
            )}

            {session && (
              <p
                role="status"
                className={
                  session.status === 'succeeded'
                    ? 't3p-auth-msg t3p-auth-msg-ok'
                    : session.status === 'failed'
                      ? 't3p-auth-msg t3p-auth-msg-bad'
                      : 't3p-auth-msg'
                }
              >
                {session.message}
              </p>
            )}

            {lastLine && isAuthRunning && <pre className="t3p-auth-tail">{lastLine}</pre>}
            {error && (
              <p role="alert" className="t3p-inline-error">
                {error}
              </p>
            )}
          </div>
        </SettingsSection>
      )}

      <section className="t3p-model-table" aria-label="可用模型" id="setting-model-cli-models" tabIndex={-1}>
        <h2>可用模型（{provider.models.length} 个）</h2>
        <input type="search" className="t3p-model-search t3p-input" aria-label="搜索模型" placeholder="搜索模型" value={modelQuery} onChange={e => setModelQuery(e.target.value)} />
        <div className="t3p-model-table-grid" role="table" aria-label="可用模型列表">
          <div className="t3p-model-table-head" role="row">
            <span role="columnheader">模型</span><span role="columnheader">状态</span><span role="columnheader">操作</span>
          </div>
          {provider.models.filter(slug => `${cliModelLabel(provider, slug)} ${slug}`.toLocaleLowerCase().includes(modelQuery.trim().toLocaleLowerCase())).map(slug => {
            const label = cliModelLabel(provider, slug)
            const favKey = modelFavKey(`cli:${provider.id}`, slug)
            const starred = favoriteKeys.includes(favKey)
            const isDefault = provider.preferred && provider.preferredModel === slug
            return (
              <div key={slug} role="row" className="t3p-model-table-row" data-cli-model-slug={slug} data-default={isDefault}>
                <div role="cell" className="t3p-model-table-name">
                  <button type="button" className="t3p-model-star" aria-pressed={starred} aria-label={starred ? `取消收藏 ${label}` : `收藏 ${label}`} onClick={() => onToggleFavorite(favKey)}>{starred ? '★' : '☆'}</button>
                  <span className="t3p-model-slug" title={slug}>{label}</span>{isDefault && <span className="t3p-model-default-pill">默认</span>}
                </div>
                <span role="cell" className="t3p-model-table-status"><span className={provider.authenticated ? 't3p-status-dot t3p-dot-ok' : 't3p-status-dot t3p-dot-off'} aria-hidden="true" />{provider.authenticated ? '可用' : '未登录'}</span>
                <span role="cell"><button type="button" className="t3p-op-text-btn" disabled={busy || !provider.authenticated} title={isDefault ? '取消默认' : '设为默认'} aria-label={isDefault ? `取消默认 ${label}` : `设为默认 ${label}`} onClick={() => void handleSetPreferred(slug, isDefault)}>{isDefault ? <><Check size={14} aria-hidden="true" /> 当前默认</> : <><Star size={14} aria-hidden="true" /> 设为默认</>}</button></span>
              </div>
            )
          })}
        </div>
        {provider.models.length === 0 && <p className="t3p-detail-empty">{provider.authenticated ? '未能读取模型列表，请刷新检测。' : '完成账号登录后会自动读取可用模型。'}</p>}
        {provider.models.length > 0 && !provider.models.some(slug => `${cliModelLabel(provider, slug)} ${slug}`.toLocaleLowerCase().includes(modelQuery.trim().toLocaleLowerCase())) && <p className="t3p-detail-empty">没有匹配的模型</p>}
      </section>
    </div>
  )
}
