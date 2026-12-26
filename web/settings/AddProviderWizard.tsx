import { useEffect, useRef, useState } from 'react'
import { ProviderLogo } from './ProviderLogos'
import {
  CONSOLE_KEY_URLS,
  MAX_MODELS_PER_PROFILE,
  PROTOCOL_META,
  PROVIDER_PRESETS,
  normalizeModelSlug,
  parseModelSlugsInput,
  validateModelSlug,
  validateProfileLabel,
  type OpenRouterOAuthView,
  type Protocol,
  type ProviderAuthApi,
  type ProviderPreset,
} from './model-prefs'
import { SettingsRow, SettingsSection } from './SettingsPrimitives'

export type AddProviderWizardProps = {
  busy: boolean
  canCancel: boolean
  authApi?: ProviderAuthApi
  onCancel: () => void
  onOpenRouterAuthorized?: (profileId: string | null) => void
  onToast?: (msg: string, error?: boolean) => void
  onSubmit: (draft: {
    label: string
    protocol: Protocol
    endpoint: string
    models: string[]
    key: string | null
  }) => Promise<string | null>
}

export function AddProviderWizard({
  busy,
  canCancel,
  authApi,
  onCancel,
  onOpenRouterAuthorized,
  onToast,
  onSubmit,
}: AddProviderWizardProps) {
  const [step, setStep] = useState<1 | 2>(1)
  const [selectedPresetId, setSelectedPresetId] = useState<string>('openai')
  const [label, setLabel] = useState('')
  const [protocol, setProtocol] = useState<Protocol>('openai')
  const [endpoint, setEndpoint] = useState(PROTOCOL_META.openai.base)
  const [endpointDirty, setEndpointDirty] = useState(false)
  const [apiKey, setApiKey] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [models, setModels] = useState<string[]>([])
  const [modelInput, setModelInput] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [oauth, setOauth] = useState<OpenRouterOAuthView | null>(null)
  const [oauthBusy, setOauthBusy] = useState(false)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const clearPoll = () => {
    if (pollRef.current !== null) {
      clearInterval(pollRef.current)
      pollRef.current = null
    }
  }

  useEffect(() => {
    return clearPoll
  }, [])

  useEffect(() => {
    if (!authApi || !oauth) {
      clearPoll()
      return
    }
    if (
      oauth.status !== 'waiting_browser' &&
      oauth.status !== 'code_received' &&
      oauth.status !== 'exchanging'
    ) {
      clearPoll()
      return
    }
    const sid = oauth.sessionId
    pollRef.current = setInterval(() => {
      void authApi
        .openrouterPoll(sid)
        .then(next => {
          setOauth(next)
          if (next.status === 'succeeded') {
            clearPoll()
            onToast?.(next.message || 'OpenRouter 网页授权成功')
            onOpenRouterAuthorized?.(next.profileId)
          } else if (next.status === 'failed' || next.status === 'cancelled') {
            clearPoll()
          }
        })
        .catch(() => {
          clearPoll()
        })
    }, 900)
    return clearPoll
  }, [authApi, oauth?.sessionId, oauth?.status, onOpenRouterAuthorized, onToast])

  const startOpenRouterOAuth = async () => {
    if (!authApi || oauthBusy) return
    setOauthBusy(true)
    setError(null)
    try {
      const started = await authApi.openrouterStart()
      setOauth(started)
    } catch (err) {
      const msg = typeof err === 'string' ? err : err instanceof Error ? err.message : '无法启动 OpenRouter 网页授权。'
      setError(msg)
      onToast?.(msg, true)
    } finally {
      setOauthBusy(false)
    }
  }

  const cancelOpenRouterOAuth = async () => {
    if (!authApi || !oauth) return
    try {
      const next = await authApi.openrouterCancel(oauth.sessionId)
      setOauth(next)
      clearPoll()
    } catch {
      clearPoll()
    }
  }

  const openExternal = async (url: string) => {
    if (!authApi) return
    try {
      await authApi.openExternalUrl(url)
    } catch (err) {
      const msg = typeof err === 'string' ? err : err instanceof Error ? err.message : '未能打开系统浏览器。'
      onToast?.(msg, true)
    }
  }

  const copyText = (text: string, hint: string) => {
    if (!navigator.clipboard) return
    void navigator.clipboard
      .writeText(text)
      .then(() => onToast?.(`已复制${hint}`))
      .catch(() => undefined)
  }

  const oauthActive = Boolean(
    oauth &&
      (oauth.status === 'waiting_browser' ||
        oauth.status === 'code_received' ||
        oauth.status === 'exchanging')
  )
  const consoleUrl = CONSOLE_KEY_URLS[selectedPresetId] ?? null

  const choosePreset = (preset: ProviderPreset) => {
    setSelectedPresetId(preset.id)
    setLabel(preset.label)
    setProtocol(preset.protocol)
    setEndpoint(preset.endpoint)
    setEndpointDirty(false)
    setApiKey('')
    setShowKey(false)
    setModels([...preset.models])
    setModelInput('')
    setError(null)
    setStep(2)
  }

  const handleProtocolChange = (nextProto: Protocol) => {
    setProtocol(nextProto)
    if (!endpointDirty) {
      setEndpoint(PROTOCOL_META[nextProto].base)
    }
    if (nextProto === 'ollama') {
      setApiKey('')
    }
    setError(null)
  }

  const appendModelsFromInput = (raw: string) => {
    const parsed = parseModelSlugsInput(raw, protocol)
    if (parsed.length === 0) return
    const next = [...models]
    for (const slug of parsed) {
      const err = validateModelSlug(protocol, slug, next)
      if (err) {
        setError(err)
        return
      }
      next.push(normalizeModelSlug(protocol, slug))
    }
    setModels(next)
    setModelInput('')
    setError(null)
  }

  const handleSave = async () => {
    if (busy) return
    const labelErr = validateProfileLabel(label)
    if (labelErr) {
      setError(labelErr)
      return
    }
    let finalModels = [...models]
    if (modelInput.trim()) {
      for (const slug of parseModelSlugsInput(modelInput, protocol)) {
        const mErr = validateModelSlug(protocol, slug, finalModels)
        if (mErr) {
          setError(mErr)
          return
        }
        finalModels.push(normalizeModelSlug(protocol, slug))
      }
    }
    if (finalModels.length === 0) {
      setError('请至少添加 1 个模型 ID。')
      return
    }
    const trimmedEndpoint = endpoint.trim()
    if (!trimmedEndpoint) {
      setError('请填写有效的服务 Base URL。')
      return
    }
    const requiresKey = PROTOCOL_META[protocol].requiresKey
    const trimmedKey = apiKey.trim()
    if (requiresKey && !trimmedKey) {
      setError('请填写此连接的 API Key。')
      return
    }
    setError(null)
    setApiKey('')
    const err = await onSubmit({
      label: label.trim(),
      protocol,
      endpoint: trimmedEndpoint,
      models: finalModels,
      key: requiresKey ? trimmedKey : null,
    })
    if (err) setError(err)
  }

  return (
    <div className="t3p-wizard" aria-label="添加模型提供方">
      <div className="t3p-wizard-head">
        <h3>{step === 1 ? '选择模型提供方' : '配置连接与初始模型'}</h3>
        <span className="t3p-step-pill">步骤 {step} / 2</span>
      </div>

      {step === 1 ? (
        <>
          {authApi && (
            <div className="t3p-oauth-banner" data-openrouter-oauth="true">
              <div className="t3p-oauth-banner-top">
                <div className="t3p-oauth-banner-copy">
                  <strong>OpenRouter 网页一键授权（OAuth PKCE）</strong>
                </div>
                <div className="t3p-oauth-banner-actions">
                  {!oauthActive ? (
                    <button
                      type="button"
                      className="primary"
                      disabled={busy || oauthBusy}
                      onClick={() => void startOpenRouterOAuth()}
                    >
                      {oauthBusy ? '启动中…' : '打开浏览器一键登录 OpenRouter'}
                    </button>
                  ) : (
                    <>
                      {oauth?.authUrl && (
                        <>
                          <button
                            type="button"
                            className="primary"
                            onClick={() => void openExternal(oauth.authUrl!)}
                          >
                            打开浏览器
                          </button>
                          <button
                            type="button"
                            className="quiet"
                            onClick={() => copyText(oauth.authUrl!, '授权链接')}
                          >
                            复制链接
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className="quiet"
                        onClick={() => void cancelOpenRouterOAuth()}
                      >
                        取消
                      </button>
                    </>
                  )}
                </div>
              </div>
              {oauth && (
                <p
                  role="status"
                  className={
                    oauth.status === 'succeeded'
                      ? 't3p-auth-msg t3p-auth-msg-ok'
                      : oauth.status === 'failed'
                        ? 't3p-auth-msg t3p-auth-msg-bad'
                        : 't3p-auth-msg'
                  }
                >
                  {oauth.message}
                </p>
              )}
              {error && (
                <p role="alert" className="t3p-inline-error">
                  {error}
                </p>
              )}
            </div>
          )}

          <div className="t3p-preset-grid" role="group" aria-label="提供方预设">
            {PROVIDER_PRESETS.map(preset => (
              <button
                key={preset.id}
                type="button"
                className="t3p-preset-card"
                data-preset-id={preset.id}
                aria-pressed={selectedPresetId === preset.id}
                onClick={() => choosePreset(preset)}
              >
                <span className="t3p-preset-icon">
                  <ProviderLogo brand={preset.brand} />
                </span>
                <span className="t3p-preset-body">
                  <span className="t3p-preset-top">
                    <strong>{preset.label}</strong>
                    <span className="t3p-proto-tag">{PROTOCOL_META[preset.protocol].short}</span>
                  </span>
                  </span>
              </button>
            ))}
          </div>
          {canCancel && (
            <div className="t3p-wizard-foot">
              <button type="button" className="quiet" onClick={onCancel}>
                取消
              </button>
            </div>
          )}
        </>
      ) : (
        <div className="t3p-wizard-form">
          <SettingsSection title="连接信息" hideTitle>
            <SettingsRow
              title="显示名称"
              control={
                <input
                  type="text"
                  className="t3p-input"
                  aria-label="显示名称"
                  maxLength={40}
                  autoFocus
                  placeholder="例如：OpenAI 或 本地 Ollama"
                  value={label}
                  onChange={e => {
                    setLabel(e.target.value)
                    if (error) setError(null)
                  }}
                />
              }
            />
            <SettingsRow
              title="接口协议"
              control={
                <select
                  className="t3s-select"
                  aria-label="接口协议"
                  value={protocol}
                  onChange={e => handleProtocolChange(e.target.value as Protocol)}
                >
                  {(Object.keys(PROTOCOL_META) as Protocol[]).map(kind => (
                    <option key={kind} value={kind}>
                      {PROTOCOL_META[kind].title}
                    </option>
                  ))}
                </select>
              }
            />
            <SettingsRow
              title="Base URL"
              control={
                <input
                  type="url"
                  className="t3p-input t3p-mono"
                  aria-label="Base URL"
                  maxLength={240}
                  spellCheck={false}
                  value={endpoint}
                  onChange={e => {
                    setEndpointDirty(true)
                    setEndpoint(e.target.value)
                    if (error) setError(null)
                  }}
                />
              }
            />
            {PROTOCOL_META[protocol].requiresKey && (
              <SettingsRow
                title="API Key"
                control={
                  <div className="t3p-secret-wrap">
                    <input
                      type={showKey ? 'text' : 'password'}
                      className="t3p-input t3p-mono"
                      aria-label="API Key"
                      autoComplete="new-password"
                      spellCheck={false}
                      maxLength={2048}
                      placeholder="输入 API Key"
                      value={apiKey}
                      onChange={e => {
                        setApiKey(e.target.value)
                        if (error) setError(null)
                      }}
                    />
                    <button
                      type="button"
                      className="quiet t3p-secret-toggle"
                      aria-label={showKey ? '隐藏 API Key' : '显示 API Key'}
                      onClick={() => setShowKey(v => !v)}
                    >
                      {showKey ? '隐藏' : '显示'}
                    </button>
                  </div>
                }
              >
                {authApi && consoleUrl && (
                  <div className="t3p-key-link-row">
                    <button
                      type="button"
                      className="quiet"
                      onClick={() => void openExternal(consoleUrl)}
                    >
                      前往官网获取 Key ↗
                    </button>
                  </div>
                )}
              </SettingsRow>
            )}
            <SettingsRow
              title="初始模型"
            >
              <div className="t3p-chip-editor">
                {models.length > 0 && (
                  <div className="t3p-chip-list">
                    {models.map(slug => (
                      <span key={slug} className="t3p-chip">
                        <code>{slug}</code>
                        <button
                          type="button"
                          aria-label={`移除初始模型 ${slug}`}
                          onClick={() => setModels(prev => prev.filter(item => item !== slug))}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                <div className="t3p-add-model-form">
                  <input
                    type="text"
                    className="t3p-add-model-input"
                    aria-label="添加初始模型"
                    placeholder="输入模型 ID 或逗号/换行粘贴列表后按 Enter"
                    spellCheck={false}
                    value={modelInput}
                    onChange={e => {
                      setModelInput(e.target.value)
                      if (error) setError(null)
                    }}
                    onKeyDown={e => {
                      if (e.nativeEvent.isComposing) return
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        appendModelsFromInput(modelInput)
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="quiet"
                    disabled={!modelInput.trim() || models.length >= MAX_MODELS_PER_PROFILE}
                    onClick={() => appendModelsFromInput(modelInput)}
                  >
                    添加
                  </button>
                </div>
              </div>
            </SettingsRow>
          </SettingsSection>

          {error && (
            <p role="alert" className="t3p-inline-error">
              {error}
            </p>
          )}

          <div className="t3p-wizard-foot">
            <button type="button" className="quiet" disabled={busy} onClick={() => setStep(1)}>
              上一步
            </button>
            <div className="t3p-wizard-foot-right">
              {canCancel && (
                <button type="button" className="quiet" disabled={busy} onClick={onCancel}>
                  取消
                </button>
              )}
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => void handleSave()}
              >
                {busy ? '保存中…' : '保存并添加'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
