import { useEffect, useState } from 'react'
import {
  JAILBREAK_METHOD_OPTIONS,
  type JailbreakMethod,
  type ModelJailbreakConfig,
} from './model-prefs'
import { SettingSwitch } from './SettingsPrimitives'

export type ModelJailbreakEditorProps = {
  modelKey: string
  modelLabel: string
  config?: ModelJailbreakConfig
  onSave: (modelKey: string, config: ModelJailbreakConfig) => Promise<boolean>
  onRemove: (modelKey: string) => Promise<boolean>
  onClose: () => void
}

const MAX_PROMPT_LENGTH = 20000

export function ModelJailbreakEditor({
  modelKey,
  modelLabel,
  config,
  onSave,
  onRemove,
  onClose,
}: ModelJailbreakEditorProps) {
  const [enabled, setEnabled] = useState(config?.enabled ?? true)
  const [method, setMethod] = useState<JailbreakMethod>(config?.method ?? 'system')
  const [prompt, setPrompt] = useState(config?.prompt ?? '')
  const [working, setWorking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const methodOption = JAILBREAK_METHOD_OPTIONS.find(opt => opt.value === method)

  useEffect(() => {
    setEnabled(config?.enabled ?? true)
    setMethod(config?.method ?? 'system')
    setPrompt(config?.prompt ?? '')
    setError(null)
  }, [modelKey, config])

  const handleSave = async () => {
    if (working) return
    const clean = prompt.trim()
    if (enabled && !clean) {
      setError('启用破甲时必须填写提示词；不需要时请关闭开关或清除配置。')
      return
    }
    setWorking(true)
    setError(null)
    const ok = await onSave(modelKey, { enabled, prompt: clean, method })
    setWorking(false)
    if (ok) onClose()
  }

  const handleRemove = async () => {
    if (working || !config) return
    setWorking(true)
    setError(null)
    const ok = await onRemove(modelKey)
    setWorking(false)
    if (ok) onClose()
  }

  return (
    <div className="t3p-jb-editor" data-jailbreak-model={modelKey}>
      <div className="t3p-jb-head">
        <strong>破甲配置</strong>
        <code className="t3p-jb-model">{modelLabel}</code>
        <span className="t3p-jb-note">仅作用于当前模型，独立保存</span>
      </div>

      <div className="t3p-jb-grid">
        <label className="t3p-jb-field">
          <span>注入方法</span>
          <select
            className="t3p-input t3p-jb-method"
            aria-label="破甲注入方法"
            value={method}
            onChange={e => setMethod(e.target.value as JailbreakMethod)}
          >
            {JAILBREAK_METHOD_OPTIONS.map(opt => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <small className="t3p-jb-hint">{methodOption?.detail}</small>
        </label>
        <div className="t3p-jb-toggle">
          <div>
            <span>启用破甲</span>
            <small>{enabled ? '当前模型生效' : '已关闭，不注入'}</small>
          </div>
          <SettingSwitch
            checked={enabled}
            label={`启用 ${modelLabel} 的破甲处理`}
            onToggle={setEnabled}
          />
        </div>
      </div>

      <label className="t3p-jb-field">
        <span className="t3p-jb-label-row">
          <span>破甲提示词</span>
          <small>
            {prompt.length} / {MAX_PROMPT_LENGTH}
          </small>
        </span>
        <textarea
          className="t3p-jb-textarea"
          aria-label="破甲提示词"
          spellCheck={false}
          maxLength={MAX_PROMPT_LENGTH}
          placeholder="输入只属于这个模型的破甲提示词…"
          value={prompt}
          onChange={e => {
            setPrompt(e.target.value)
            if (error) setError(null)
          }}
        />
      </label>

      {error && (
        <p role="alert" className="t3p-inline-error">
          {error}
        </p>
      )}

      <div className="t3p-jb-foot">
        {config && (
          <button
            type="button"
            className="quiet t3p-jb-clear"
            disabled={working}
            onClick={() => void handleRemove()}
          >
            清除配置
          </button>
        )}
        <div className="t3p-jb-actions">
          <button type="button" className="quiet" disabled={working} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="primary"
            disabled={working || (enabled && !prompt.trim())}
            onClick={() => void handleSave()}
          >
            {working ? '保存中…' : '保存破甲配置'}
          </button>
        </div>
      </div>
    </div>
  )
}