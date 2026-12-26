import { useMemo, useState } from 'react'
import {
  MAX_MODELS_PER_PROFILE,
  groupModelsForDisplay,
  modelFavKey,
  modelJailbreakKey,
  moveModelInList,
  normalizeModelSlug,
  validateModelSlug,
  type ModelJailbreakConfig,
  type ModelJailbreakMap,
  type Profile,
  type Target,
} from './model-prefs'
import { ModelJailbreakEditor } from './ModelJailbreakEditor'
import { SettingSwitch } from './SettingsPrimitives'

export type ProviderModelsSectionProps = {
  profile: Profile
  preferred: Target | null
  favoriteKeys: ReadonlyArray<string>
  hiddenKeys: ReadonlyArray<string>
  busy: boolean
  jailbreakConfigs: ModelJailbreakMap
  onSaveJailbreak: (modelKey: string, config: ModelJailbreakConfig) => Promise<boolean>
  onRemoveJailbreak: (modelKey: string) => Promise<boolean>
  onAddModel: (slug: string) => Promise<boolean>
  onRemoveModel: (slug: string) => Promise<boolean>
  onReorderModels: (nextModels: string[]) => Promise<boolean>
  onToggleFavorite: (favKey: string) => void
  onToggleHidden: (favKey: string, hidden: boolean) => void
  onBulkToggleHidden: (nextHiddenKeys: string[]) => void
  onSetPreferred: (target: Target | null) => Promise<boolean>
}

const FILTER_THRESHOLD = 5

export function ProviderModelsSection({
  profile,
  preferred,
  favoriteKeys,
  hiddenKeys,
  busy,
  jailbreakConfigs,
  onSaveJailbreak,
  onRemoveJailbreak,
  onAddModel,
  onRemoveModel,
  onReorderModels,
  onToggleFavorite,
  onToggleHidden,
  onBulkToggleHidden,
  onSetPreferred,
}: ProviderModelsSectionProps) {
  const [filter, setFilter] = useState('')
  const [isAdding, setIsAdding] = useState(false)
  const [input, setInput] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [expandedJailbreakKey, setExpandedJailbreakKey] = useState<string | null>(null)

  const displayItems = useMemo(
    () =>
      groupModelsForDisplay(profile.models, {
        profileId: profile.id,
        favoriteKeys,
        hiddenKeys,
      }),
    [profile.id, profile.models, favoriteKeys, hiddenKeys]
  )

  const favoriteCount = displayItems.filter(item => item.isFavorite).length
  const hiddenCount = displayItems.filter(item => item.isHidden).length
  const showFilter = profile.models.length > FILTER_THRESHOLD
  const normalizedFilter = filter.trim().toLowerCase()
  const isFiltering = showFilter && normalizedFilter.length > 0

  const visibleItems = useMemo(() => {
    if (!isFiltering) return displayItems
    return displayItems.filter(item => item.slug.toLowerCase().includes(normalizedFilter))
  }, [displayItems, isFiltering, normalizedFilter])

  const allProfileKeys = useMemo(
    () => profile.models.map(slug => modelFavKey(profile.id, slug)),
    [profile.id, profile.models]
  )
  const allHidden =
    allProfileKeys.length > 0 && allProfileKeys.every(key => hiddenKeys.includes(key))

  const handleBulkToggle = () => {
    if (allHidden) {
      const drop = new Set(allProfileKeys)
      onBulkToggleHidden(hiddenKeys.filter(key => !drop.has(key)))
    } else {
      onBulkToggleHidden(Array.from(new Set([...hiddenKeys, ...allProfileKeys])))
    }
  }

  const handleAdd = async () => {
    if (busy) return
    const msg = validateModelSlug(profile.protocol, input, profile.models)
    if (msg) {
      setError(msg)
      return
    }
    const slug = normalizeModelSlug(profile.protocol, input)
    setError(null)
    const ok = await onAddModel(slug)
    if (ok) {
      setInput('')
      setIsAdding(false)
      setFilter('')
    }
  }

  const handleMove = (slug: string, direction: -1 | 1) => {
    if (busy || isFiltering) return
    const ordered = displayItems.map(item => item.slug)
    const next = moveModelInList(ordered, slug, direction)
    if (next) void onReorderModels(next)
  }

  const summaryParts = [`${profile.models.length} 个模型`]
  if (favoriteCount > 0) summaryParts.push(`${favoriteCount} 个收藏`)
  if (hiddenCount > 0) summaryParts.push(`${hiddenCount} 个已隐藏`)

  return (
    <div className="t3p-models">
      <div className="t3p-models-bar">
        {showFilter && (
          <input
            type="search"
            className="t3p-models-filter"
            placeholder="筛选模型…"
            aria-label="筛选模型"
            value={filter}
            onChange={e => setFilter(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape' && filter) {
                e.preventDefault()
                e.stopPropagation()
                setFilter('')
              }
            }}
          />
        )}
        <div className="t3p-models-meta">
          {profile.models.length > 0 && (
            <button type="button" className="quiet t3p-micro-text-btn" onClick={handleBulkToggle}>
              {allHidden ? '全部显示' : '全部隐藏'}
            </button>
          )}
          <span className="t3p-models-count">{summaryParts.join(' · ')}</span>
        </div>
        {!isAdding && (
          <button
            type="button"
            className="quiet t3p-add-model-btn"
            disabled={busy || profile.models.length >= MAX_MODELS_PER_PROFILE}
            onClick={() => {
              setError(null)
              setIsAdding(true)
            }}
          >
            + 添加模型
          </button>
        )}
      </div>

      {isAdding && (
        <div className="t3p-add-model-form">
          <input
            type="text"
            className="t3p-add-model-input"
            aria-label="新模型 ID"
            placeholder="输入准确模型 ID，例如 gpt-4o-mini"
            autoFocus
            spellCheck={false}
            value={input}
            onChange={e => {
              setInput(e.target.value)
              if (error) setError(null)
            }}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                setInput('')
                setError(null)
                setIsAdding(false)
                return
              }
              if (e.key === 'Enter') {
                e.preventDefault()
                void handleAdd()
              }
            }}
          />
          <button type="button" className="primary" disabled={busy} onClick={() => void handleAdd()}>
            添加
          </button>
          <button
            type="button"
            className="quiet"
            onClick={() => {
              setInput('')
              setError(null)
              setIsAdding(false)
            }}
          >
            取消
          </button>
        </div>
      )}

      {error && (
        <p role="alert" className="t3p-inline-error">
          {error}
        </p>
      )}

      <div className="t3p-model-list" role="list" aria-label="模型列表">
        {visibleItems.length === 0 && (
          <p className="t3p-models-empty">{isFiltering ? '未找到匹配的模型。' : '暂未配置模型。'}</p>
        )}
        {visibleItems.map((item, idx) => {
          const prev = visibleItems[idx - 1]
          const startsGroup = prev === undefined || prev.group !== item.group
          const groupTitle =
            item.group === 'favorite'
              ? '已收藏'
              : item.group === 'hidden'
                ? '已在选择器隐藏'
                : favoriteCount > 0 || hiddenCount > 0
                  ? '全部'
                  : null
          const isDefault =
            preferred?.profileId === profile.id && preferred?.model === item.slug
          const canMoveUp = !busy && !isFiltering && prev !== undefined && prev.group === item.group
          const next = visibleItems[idx + 1]
          const canMoveDown =
            !busy && !isFiltering && next !== undefined && next.group === item.group
          const canRemove = !busy && profile.models.length > 1
          const jailbreakKey = modelJailbreakKey(profile.id, item.slug)
          const jailbreakConfig = jailbreakConfigs[jailbreakKey]
          const jailbreakOpen = expandedJailbreakKey === jailbreakKey

          return (
            <div key={item.favKey} role="listitem">
              {startsGroup && groupTitle && <div className="t3p-model-group-label">{groupTitle}</div>}
              <div
                className="t3p-model-row"
                data-model-slug={item.slug}
                data-hidden={item.isHidden ? 'true' : 'false'}
              >
                <button
                  type="button"
                  className="t3p-model-star"
                  aria-pressed={item.isFavorite}
                  aria-label={item.isFavorite ? `取消收藏 ${item.slug}` : `收藏 ${item.slug}`}
                  title={item.isFavorite ? '取消收藏' : '收藏'}
                  onClick={() => onToggleFavorite(item.favKey)}
                >
                  {item.isFavorite ? '★' : '☆'}
                </button>

                <span className="t3p-model-slug-wrap">
                  <code className="t3p-model-slug">{item.slug}</code>
                  {isDefault && <span className="t3p-model-default-pill">默认</span>}
                </span>

                <div className="t3p-model-ops">
                  <button
                    type="button"
                    className="t3p-op-text-btn t3p-jb-btn"
                    data-on={jailbreakConfig?.enabled ? 'true' : 'false'}
                    aria-expanded={jailbreakOpen}
                    aria-label={`配置 ${item.slug} 的破甲处理`}
                    title={
                      jailbreakConfig?.enabled
                        ? '当前模型已启用破甲；点击修改'
                        : '配置当前模型专用的破甲提示词与注入方法'
                    }
                    onClick={() =>
                      setExpandedJailbreakKey(current => (current === jailbreakKey ? null : jailbreakKey))
                    }
                  >
                    破甲
                  </button>
                  <button
                    type="button"
                    className="t3p-op-text-btn"
                    disabled={busy}
                    onClick={() =>
                      void onSetPreferred(isDefault ? null : { profileId: profile.id, model: item.slug })
                    }
                  >
                    {isDefault ? '取消默认' : '设为默认'}
                  </button>
                  {!isFiltering && (
                    <>
                      <button
                        type="button"
                        className="t3p-op-icon-btn"
                        aria-label={`上移 ${item.slug}`}
                        title="上移"
                        disabled={!canMoveUp}
                        onClick={() => handleMove(item.slug, -1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="t3p-op-icon-btn"
                        aria-label={`下移 ${item.slug}`}
                        title="下移"
                        disabled={!canMoveDown}
                        onClick={() => handleMove(item.slug, 1)}
                      >
                        ↓
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="t3p-op-icon-btn t3p-op-remove"
                    aria-label={`移除 ${item.slug}`}
                    title={canRemove ? '移除模型' : '每条连接至少保留 1 个模型'}
                    disabled={!canRemove}
                    onClick={() => void onRemoveModel(item.slug)}
                  >
                    ×
                  </button>
                </div>

                <SettingSwitch
                  checked={!item.isHidden}
                  label={`在选择器中显示 ${item.slug}`}
                  onToggle={checked => onToggleHidden(item.favKey, !checked)}
                />
              </div>
              {jailbreakOpen && (
                <ModelJailbreakEditor
                  modelKey={jailbreakKey}
                  modelLabel={item.slug}
                  config={jailbreakConfig}
                  onSave={onSaveJailbreak}
                  onRemove={onRemoveJailbreak}
                  onClose={() => setExpandedJailbreakKey(null)}
                />
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
