import { useEffect, useMemo, useRef, useState } from 'react'
import { Plus, Search, Star } from 'lucide-react'
import { Icon } from '../Icon'
import type { KeyboardEvent } from 'react'
import { REASONING_OPTIONS } from './ai-composer-logic'
import type { ReasoningLevel, ServiceTier } from './ai-composer-logic'
import { cliModelLabel, type CliProviderView } from '../settings/model-prefs'
import {
  PROVIDER_BRAND_LABELS,
  ProviderLogo,
  inferProviderBrand,
  normalizeRailBrand,
  type ProviderBrand,
} from '../settings/ProviderLogos'
import { AnchoredPopover } from './AiAnchoredPopover'
import type { AnchoredPopoverMotion } from './AiAnchoredPopover'

export type ModelProfileEntry = {
  id: string
  label: string
  protocol: string
  endpoint: string
  models: string[]
  keySaved: boolean
  contextWindow?: number
  modelContextWindows?: Record<string, number>
}

export type ModelSnapshot = {
  revision: string
  profiles: ModelProfileEntry[]
  preferred: { profileId: string; model: string } | null
}

type RailTab = 'favorites' | ProviderBrand

const CORE_RAIL_BRANDS: ReadonlyArray<ProviderBrand> = [
  'openai',
  'claude',
  'antigravity',
  'gemini',
  'qwen',
  'doubao',
  'deepseek',
  'openrouter',
  'ollama',
]

// Popularity order used to sort both the signed-in group and the rest of the provider rail.
const RAIL_BRAND_POPULARITY: ReadonlyArray<ProviderBrand> = [
  ...CORE_RAIL_BRANDS,
  'xai',
  'kimi',
  'zhipu',
  'minimax',
  'copilot',
  'cursor',
  'opencode',
  'siliconflow',
  'groq',
  'mistral',
  'perplexity',
  'kiro',
  'amp',
  'cline',
  'droid',
  'lmstudio',
  'custom',
  'codex',
  'anthropic',
  'grok',
]

export function ProviderGlyph({ protocol, brand }: { protocol: string; brand?: string }) {
  return <ProviderLogo brand={brand ?? inferProviderBrand({ protocol })} />
}

/**
 * Full t3code 3-Pane Docked Provider & Model Picker:
 * - Faithful to `ProviderModelPicker.tsx`, `ModelPickerSidebar.tsx`, `ModelPickerContent.tsx`,
 *   `ModelListRow.tsx`, and `ComposerModelEffort.tsx`.
 * - Picking a model keeps the docked popup open and moves keyboard focus to the Reasoning column.
 * - Typing in Search searches globally across ALL providers and collapses the sidebar rail.
 * - Right column supports ArrowUp/ArrowDown + type-ahead letter jump, plus a real nested side submenu (`OptionMenuRow`).
 * - Footer hosts `[ Standard | ⚡ Fast ]` segmented radio group + a real nested `PermissionsMenu` popup (`ComposerPermissionsSection`).
 */
export function ModelPickerPopover({
  snapshot,
  cliProviders = [],
  favorites,
  hiddenModels = [],
  disabledProviders = [],
  reasoning,
  serviceTier,
  onPickModel,
  onPickCli,
  onToggleFavorite,
  onChangeReasoning,
  onChangeServiceTier,
  onOpenSettings,
  onRequestClose,
  onRequestEscape,
  motion,
}: {
  snapshot: ModelSnapshot | null
  cliProviders?: CliProviderView[]
  favorites: string[]
  hiddenModels?: string[]
  disabledProviders?: string[]
  reasoning: ReasoningLevel
  serviceTier: ServiceTier
  switching?: boolean
  onPickModel: (profileId: string, model: string) => void
  onPickCli?: (providerId: string, model: string) => void
  onToggleFavorite: (favKey: string) => void
  onChangeReasoning: (next: ReasoningLevel) => void
  onChangeServiceTier: (next: ServiceTier) => void
  onOpenSettings: () => void
  onRequestClose: () => void
  onRequestEscape?: () => void
  motion?: AnchoredPopoverMotion
}) {
  const preferredCli = useMemo(
    () => cliProviders.find(c => c.installed && c.authenticated && c.preferred) ?? null,
    [cliProviders]
  )
  const firstReadyCli = useMemo(
    () => cliProviders.find(c => c.installed && c.authenticated) ?? null,
    [cliProviders]
  )

  const allItems = useMemo(() => {
    const hiddenSet = new Set(hiddenModels)
    const disabledSet = new Set(disabledProviders)
    const rows: Array<{
      favKey: string
      kind: 'http' | 'cli'
      profileId: string
      profileLabel: string
      protocol: string
      brand: ProviderBrand
      railBrand: ProviderBrand
      model: string
      modelLabel: string
    }> = []
    for (const cli of cliProviders) {
      if (!cli.installed || !cli.authenticated) continue
      const brand = inferProviderBrand({ id: cli.id })
      const railBrand = normalizeRailBrand(brand)
      for (const m of cli.models) {
        rows.push({
          favKey: `cli:${cli.id}:${m}`,
          kind: 'cli',
          profileId: cli.id,
          profileLabel: cli.label,
          protocol: cli.id,
          brand,
          railBrand,
          model: m,
          modelLabel: cliModelLabel(cli, m),
        })
      }
    }
    for (const p of snapshot?.profiles ?? []) {
      if (disabledSet.has(p.id)) continue
      const brand = inferProviderBrand({
        label: p.label,
        endpoint: p.endpoint,
        protocol: p.protocol,
      })
      const railBrand = normalizeRailBrand(brand)
      for (const m of p.models ?? []) {
        const favKey = `${p.id}:${m}`
        if (hiddenSet.has(favKey)) continue
        rows.push({
          favKey,
          kind: 'http',
          profileId: p.id,
          profileLabel: p.label || p.id,
          protocol: p.protocol.toLowerCase(),
          brand,
          railBrand,
          model: m,
          modelLabel: m,
        })
      }
    }
    return rows
  }, [snapshot, cliProviders, hiddenModels, disabledProviders])

  const activeModelTarget = useMemo<{
    kind: 'http' | 'cli'
    profileId: string
    model: string
  } | null>(() => {
    if (preferredCli) {
      return {
        kind: 'cli',
        profileId: preferredCli.id,
        model: preferredCli.preferredModel || preferredCli.models[0] || '',
      }
    }
    if (snapshot?.preferred) {
      return {
        kind: 'http',
        profileId: snapshot.preferred.profileId,
        model: snapshot.preferred.model,
      }
    }
    const firstHttp = snapshot?.profiles[0]
    if (firstHttp?.models?.[0]) {
      return { kind: 'http', profileId: firstHttp.id, model: firstHttp.models[0] }
    }
    if (firstReadyCli?.models?.[0]) {
      return { kind: 'cli', profileId: firstReadyCli.id, model: firstReadyCli.models[0] }
    }
    return null
  }, [preferredCli, snapshot, firstReadyCli])

  // Always jump straight to the active model's provider rail tab (never default to Favorites).
  const activeProto = useMemo<ProviderBrand>(() => {
    if (preferredCli) {
      return normalizeRailBrand(inferProviderBrand({ id: preferredCli.id }))
    }
    const pref = snapshot?.preferred
    const matched = pref ? snapshot?.profiles.find(p => p.id === pref.profileId) : snapshot?.profiles[0]
    if (matched) {
      return normalizeRailBrand(
        inferProviderBrand({
          label: matched.label,
          endpoint: matched.endpoint,
          protocol: matched.protocol,
        })
      )
    }
    if (firstReadyCli) {
      return normalizeRailBrand(inferProviderBrand({ id: firstReadyCli.id }))
    }
    return allItems[0]?.railBrand ?? 'openai'
  }, [snapshot, preferredCli, firstReadyCli, allItems])

  const [railTab, setRailTab] = useState<RailTab>(() => activeProto)
  const [search, setSearch] = useState('')
  const [highlightedIdx, setHighlightedIdx] = useState(0)

  const userPickedTabRef = useRef(false)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const railRef = useRef<HTMLDivElement | null>(null)
  const modelsListRef = useRef<HTMLDivElement | null>(null)
  const effortColRef = useRef<HTMLDivElement | null>(null)

  const isSearching = search.trim().length > 0
  const showSidebar = !isSearching
  const motionSuspended = Boolean(
    motion && (motion.inert || motion.ariaHidden || motion.phase === 'exit')
  )
  const motionWasSuspendedRef = useRef(motionSuspended)

  // Auto-focus search input on mount (t3code ProviderModelPicker desktop behavior)
  useEffect(() => {
    searchInputRef.current?.focus({ preventScroll: true })
  }, [])

  // A close -> reopen inside the exit window keeps the same DOM session; restore focus without replaying intro.
  useEffect(() => {
    if (motionWasSuspendedRef.current && !motionSuspended) {
      searchInputRef.current?.focus({ preventScroll: true })
    }
    motionWasSuspendedRef.current = motionSuspended
  }, [motionSuspended])

  // Follow async cliProviders / snapshot arrival until the user explicitly picks a tab
  useEffect(() => {
    if (!userPickedTabRef.current) {
      setRailTab(activeProto)
    }
  }, [activeProto])

  const selectRailTab = (tab: RailTab) => {
    userPickedTabRef.current = true
    setRailTab(tab)
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => searchInputRef.current?.focus({ preventScroll: true }))
    } else {
      searchInputRef.current?.focus({ preventScroll: true })
    }
  }

  const configuredBrands = useMemo(
    () => new Set<ProviderBrand>(allItems.map(it => it.railBrand)),
    [allItems]
  )

  const railBrands = useMemo<ProviderBrand[]>(() => {
    const out: ProviderBrand[] = []
    const seen = new Set<ProviderBrand>()
    for (const b of CORE_RAIL_BRANDS) {
      seen.add(b)
      out.push(b)
    }
    for (const it of allItems) {
      if (!seen.has(it.railBrand)) {
        seen.add(it.railBrand)
        out.push(it.railBrand)
      }
    }
    const rank = (brand: ProviderBrand) => {
      const idx = RAIL_BRAND_POPULARITY.indexOf(brand)
      return idx < 0 ? RAIL_BRAND_POPULARITY.length : idx
    }
    // Signed-in / configured providers sit at the top, ordered by popularity; the rest follow.
    return out.sort((a, b) => {
      const aConfigured = configuredBrands.has(a) ? 0 : 1
      const bConfigured = configuredBrands.has(b) ? 0 : 1
      return aConfigured - bConfigured || rank(a) - rank(b)
    })
  }, [allItems, configuredBrands])

  // Global cross-provider search with ranking; tab-scoped with favorites-first sort (`ModelPickerContent.tsx:702-737`)
  const visibleItems = useMemo(() => {
    const favSet = new Set(favorites)
    const q = search.trim().toLowerCase()
    if (q) {
      const scored = allItems
        .map((it, idx) => {
          const modelLow = it.model.toLowerCase()
          const modelLabelLow = it.modelLabel.toLowerCase()
          const labelLow = it.profileLabel.toLowerCase()
          const brandName = PROVIDER_BRAND_LABELS[it.brand].toLowerCase()
          let rank = -1
          if (modelLabelLow === q || modelLow === q) rank = 0
          else if (modelLabelLow.startsWith(q) || modelLow.startsWith(q)) rank = 1
          else if (modelLabelLow.includes(q) || modelLow.includes(q)) rank = 2
          else if (labelLow.includes(q) || it.protocol.includes(q) || it.brand.includes(q) || brandName.includes(q)) {
            rank = 3
          }
          if (rank < 0) return null
          return { it, idx, rank, starred: favSet.has(it.favKey) ? 0 : 1 }
        })
        .filter((x): x is NonNullable<typeof x> => x !== null)
      scored.sort((a, b) => a.rank - b.rank || a.starred - b.starred || a.idx - b.idx)
      return scored.map(x => x.it)
    }
    if (railTab === 'favorites') {
      return allItems.filter(it => favSet.has(it.favKey))
    }
    const tabItems = allItems.filter(it => it.railBrand === railTab)
    const starred: typeof tabItems = []
    const rest: typeof tabItems = []
    for (const it of tabItems) {
      if (favSet.has(it.favKey)) starred.push(it)
      else rest.push(it)
    }
    return [...starred, ...rest]
  }, [allItems, favorites, railTab, search])

  // Jump highlight & scroll straight to the active model when opening, switching tabs, or receiving async CLI list
  const lastJumpKeyRef = useRef<string | null>(null)
  const targetKey = activeModelTarget
    ? `${activeModelTarget.kind}:${activeModelTarget.profileId}:${activeModelTarget.model}`
    : ''
  useEffect(() => {
    const jumpKey = `${railTab}\0${search}\0${visibleItems.length > 0 ? '1' : '0'}\0${!userPickedTabRef.current ? targetKey : ''}`
    if (lastJumpKeyRef.current === jumpKey) return
    lastJumpKeyRef.current = jumpKey

    const activeIdx =
      !isSearching && activeModelTarget
        ? visibleItems.findIndex(
            it =>
              it.kind === activeModelTarget.kind &&
              it.profileId === activeModelTarget.profileId &&
              it.model === activeModelTarget.model
          )
        : -1
    const nextIdx = activeIdx >= 0 ? activeIdx : 0
    setHighlightedIdx(nextIdx)

    const scrollActive = () => {
      if (!isSearching && activeIdx >= 0) {
        const rows = modelsListRef.current?.querySelectorAll<HTMLElement>('.ai-t3-model-row')
        rows?.[activeIdx]?.scrollIntoView?.({ block: 'nearest' })
      }
      railRef.current
        ?.querySelector<HTMLElement>('button[data-active="true"]')
        ?.scrollIntoView?.({ block: 'nearest' })
    }
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(scrollActive)
    } else {
      scrollActive()
    }
  }, [railTab, search, isSearching, visibleItems, activeModelTarget, targetKey])

  const scrollRowIntoView = (idx: number) => {
    const rows = modelsListRef.current?.querySelectorAll<HTMLElement>('.ai-t3-model-row')
    rows?.[idx]?.scrollIntoView?.({ block: 'nearest' })
  }

  const focusEffort = (rows: 'levels' | 'any') => {
    const col = effortColRef.current
    if (!col) return
    const selected =
      col.querySelector<HTMLButtonElement>('[data-effort-level][aria-checked="true"]:not(:disabled)') ??
      col.querySelector<HTMLButtonElement>('[data-effort-level]:not(:disabled)') ??
      (rows === 'any' ? col.querySelector<HTMLButtonElement>('[data-effort-row]:not(:disabled)') : null)
    selected?.focus({ preventScroll: true })
    selected?.scrollIntoView?.({ block: 'nearest' })
  }

  const commitModelPick = (
    item: { kind: 'http' | 'cli'; profileId: string; model: string },
    idx?: number
  ) => {
    if (idx !== undefined) setHighlightedIdx(idx)
    if (item.kind === 'cli') {
      const cli = cliProviders.find(c => c.id === item.profileId)
      const supported = cli?.modelEfforts?.[item.model]
      if (supported && supported.length > 0 && !supported.includes(reasoning)) {
        const nextLevel = supported.includes('medium') ? 'medium' : supported[0]
        if (nextLevel) onChangeReasoning(nextLevel as ReasoningLevel)
      }
      onPickCli?.(item.profileId, item.model)
    } else {
      onPickModel(item.profileId, item.model)
    }
    // Docked picker stays open and shifts focus to the Reasoning levels (`ProviderModelPicker.tsx:225-234`)
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => focusEffort('levels'))
    } else {
      setTimeout(() => focusEffort('levels'), 0)
    }
  }

  // Alt+1..9 model jump shortcuts + Alt+ArrowUp/Down provider cycling (`ModelPickerContent.tsx:902-956`)
  useEffect(() => {
    if (motionSuspended) return undefined
    const onWinKey = (ev: globalThis.KeyboardEvent) => {
      if (ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey && /^[1-9]$/.test(ev.key)) {
        const idx = Number(ev.key) - 1
        const item = visibleItems[idx]
        if (item) {
          ev.preventDefault()
          ev.stopPropagation()
          commitModelPick(item, idx)
        }
        return
      }
      if (
        ev.altKey &&
        !ev.ctrlKey &&
        !ev.metaKey &&
        !ev.shiftKey &&
        (ev.key === 'ArrowDown' || ev.key === 'ArrowUp')
      ) {
        const tabs: RailTab[] = ['favorites', ...railBrands]
        if (tabs.length === 0) return
        ev.preventDefault()
        ev.stopPropagation()
        const cur = tabs.indexOf(railTab)
        const delta = ev.key === 'ArrowDown' ? 1 : -1
        const next = tabs[(cur < 0 ? 0 : cur + delta + tabs.length) % tabs.length]
        if (next) {
          setSearch('')
          selectRailTab(next)
        }
      }
    }
    window.addEventListener('keydown', onWinKey, true)
    return () => window.removeEventListener('keydown', onWinKey, true)
  }, [visibleItems, railBrands, railTab, reasoning, cliProviders, motionSuspended])

  const handleSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'ArrowDown' && visibleItems.length > 0) {
      e.preventDefault()
      const next = (highlightedIdx + 1) % visibleItems.length
      setHighlightedIdx(next)
      scrollRowIntoView(next)
      return
    }
    if (e.key === 'ArrowUp' && visibleItems.length > 0) {
      e.preventDefault()
      const next = (highlightedIdx - 1 + visibleItems.length) % visibleItems.length
      setHighlightedIdx(next)
      scrollRowIntoView(next)
      return
    }
    if (
      showSidebar &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      ((e.key === 'ArrowLeft' && !e.shiftKey && search.length === 0) || (e.key === 'Tab' && e.shiftKey))
    ) {
      const btn =
        railRef.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]:not(:disabled)') ??
        railRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')
      if (btn) {
        e.preventDefault()
        btn.focus({ preventScroll: true })
      }
      return
    }
    if (
      e.key === 'ArrowRight' &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      e.currentTarget.selectionStart === search.length
    ) {
      e.preventDefault()
      const safeIdx = Math.min(highlightedIdx, Math.max(0, visibleItems.length - 1))
      const highlighted = visibleItems[safeIdx]
      const alreadyActive =
        highlighted &&
        activeModelTarget !== null &&
        highlighted.kind === activeModelTarget.kind &&
        highlighted.profileId === activeModelTarget.profileId &&
        highlighted.model === activeModelTarget.model
      if (highlighted && !alreadyActive) {
        commitModelPick(highlighted, safeIdx)
      } else {
        focusEffort('any')
      }
      return
    }
    if (e.key === 'Enter' && visibleItems.length > 0) {
      e.preventDefault()
      const safeIdx = Math.min(highlightedIdx, visibleItems.length - 1)
      const item = visibleItems[safeIdx]
      if (item) commitModelPick(item, safeIdx)
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      if (onRequestEscape) onRequestEscape()
      else onRequestClose()
    }
  }

  // Mirrors t3code `moveBetweenRows` (`ComposerModelEffort.tsx:246-274`): Up/Down + type-ahead letter jump
  const handleEffortKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const arrow = e.key === 'ArrowDown' || e.key === 'ArrowUp'
    if (
      !arrow &&
      (e.key.length !== 1 || e.key.trim() === '' || e.ctrlKey || e.altKey || e.metaKey || e.nativeEvent.isComposing)
    ) {
      return
    }
    const rows = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[data-effort-row]:not(:disabled)'))
    const idx = rows.findIndex(r => r === document.activeElement)
    const next = arrow
      ? rows[Math.min(rows.length - 1, Math.max(0, idx + (e.key === 'ArrowDown' ? 1 : -1)))]
      : [...rows.slice(idx + 1), ...rows.slice(0, idx + 1)].find(r =>
          (r.dataset.effortLevel ?? '').toLowerCase().startsWith(e.key.toLowerCase())
        )
    if (!next) return
    e.preventDefault()
    e.stopPropagation()
    next.focus({ preventScroll: true })
    next.scrollIntoView?.({ block: 'nearest' })
  }

  const currentModelName =
    preferredCli?.preferredModel ||
    snapshot?.preferred?.model ||
    snapshot?.profiles[0]?.models?.[0] ||
    firstReadyCli?.models?.[0] ||
    '未选择'

  const activeCliForEfforts =
    preferredCli ??
    (!snapshot?.preferred && !snapshot?.profiles[0]?.models?.[0] ? firstReadyCli : null)
  const currentModelLabel =
    activeCliForEfforts && currentModelName
      ? cliModelLabel(activeCliForEfforts, currentModelName)
      : currentModelName
  const activeModelEfforts = useMemo<string[] | null>(() => {
    if (!activeCliForEfforts?.modelEfforts) return null
    if (!Object.prototype.hasOwnProperty.call(activeCliForEfforts.modelEfforts, currentModelName)) {
      return null
    }
    return activeCliForEfforts.modelEfforts[currentModelName] ?? null
  }, [activeCliForEfforts, currentModelName])
  const effortOptions = useMemo(() => {
    if (activeModelEfforts === null) return REASONING_OPTIONS
    return REASONING_OPTIONS.filter(opt => activeModelEfforts.includes(opt.id))
  }, [activeModelEfforts])

  return (
    <AnchoredPopover
      anchorSelector='[data-popover-anchor="model"]'
      align="end"
      className="ai-popover ai-t3-model-picker"
      role="dialog"
      ariaLabel="选择模型"
      data-model-picker-content="true"
      motion={motion}
    >
      <div className="ai-t3-picker-body" data-searching={isSearching || undefined}>
        {/* Far-Left Provider Icon Rail (`ModelPickerSidebar.tsx` — hidden during global search) */}
        {showSidebar && (
          <div
            ref={railRef}
            className="ai-t3-rail"
            role="toolbar"
            aria-orientation="vertical"
            aria-label="模型提供商分组"
            data-model-picker-sidebar="true"
            onKeyDown={e => {
              if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
              if (e.key === 'ArrowRight') {
                e.preventDefault()
                searchInputRef.current?.focus({ preventScroll: true })
                return
              }
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                const buttons = Array.from(
                  e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')
                )
                if (buttons.length === 0) return
                const idx = buttons.findIndex(b => b === document.activeElement)
                const delta = e.key === 'ArrowDown' ? 1 : -1
                const next = buttons[(idx < 0 ? 0 : idx + delta + buttons.length) % buttons.length]
                if (next) {
                  e.preventDefault()
                  next.focus({ preventScroll: true })
                  next.scrollIntoView?.({ block: 'nearest' })
                }
              }
            }}
          >
            <button
              type="button"
              aria-pressed={railTab === 'favorites'}
              aria-label="收藏模型"
              title="收藏模型"
              className="ai-t3-rail-btn"
              data-active={railTab === 'favorites'}
              onClick={() => selectRailTab('favorites')}
            >
              <Icon icon={Star} fill={railTab === 'favorites' ? 'currentColor' : 'none'} />
            </button>

            <div className="ai-t3-rail-sep" />

            <div className="ai-t3-rail-brands" role="group" aria-label="模型品牌列表">
              {railBrands.map(tab => (
                <button
                  key={tab}
                  type="button"
                  aria-pressed={railTab === tab}
                  aria-label={PROVIDER_BRAND_LABELS[tab]}
                  title={PROVIDER_BRAND_LABELS[tab]}
                  className="ai-t3-rail-btn"
                  data-active={railTab === tab}
                  data-configured={configuredBrands.has(tab)}
                  onClick={() => selectRailTab(tab)}
                >
                  <ProviderLogo brand={tab} />
                </button>
              ))}
            </div>

            <button
              type="button"
              className="ai-t3-rail-btn"
              aria-label="添加或管理模型连接"
              title="前往系统设置添加模型连接"
              onClick={() => {
                onRequestClose()
                onOpenSettings()
              }}
            >
              <Icon icon={Plus} />
            </button>
          </div>
        )}

        {/* Middle Column: Global Search + Starred Models List (`ModelPickerContent.tsx` + `ModelListRow.tsx`) */}
        <div className="ai-t3-models-col">
          <div className="ai-t3-search-wrap">
            <Icon icon={Search} />
            <input
              ref={searchInputRef}
              type="text"
              className="ai-t3-search-input"
              aria-label="搜索模型"
              placeholder="搜索模型…"
              value={search}
              onChange={e => setSearch(e.target.value)}
              onKeyDown={handleSearchKeyDown}
            />
          </div>

          <div ref={modelsListRef} className="ai-t3-models-list" role="listbox" aria-label="可用模型列表">
            {visibleItems.length === 0 ? (
              <div className="ai-t3-empty">
                {railTab === 'favorites' && !isSearching ? (
                  <span>还没有收藏</span>
                ) : (
                  <>
                    <span>
                      {isSearching
                        ? '无匹配模型'
                        : `尚未配置 ${railTab === 'favorites' ? '收藏' : PROVIDER_BRAND_LABELS[railTab]} 连接`}
                    </span>
                    {!isSearching && (
                      <button
                        type="button"
                        className="ai-ctx-control"
                        onClick={() => {
                          onRequestClose()
                          onOpenSettings()
                        }}
                      >
                        + 前往配置模型
                      </button>
                    )}
                  </>
                )}
              </div>
            ) : (
              visibleItems.map((it, idx) => {
                const active =
                  it.kind === 'cli'
                    ? preferredCli
                      ? preferredCli.id === it.profileId &&
                        (preferredCli.preferredModel || preferredCli.models[0]) === it.model
                      : !snapshot?.preferred &&
                        !snapshot?.profiles[0]?.models?.[0] &&
                        firstReadyCli?.id === it.profileId &&
                        firstReadyCli.models[0] === it.model
                    : !preferredCli &&
                      snapshot?.preferred?.profileId === it.profileId &&
                      snapshot?.preferred?.model === it.model
                const starred = favorites.includes(it.favKey)
                const highlighted = idx === highlightedIdx
                const starOnHover = railTab === 'favorites' && !isSearching
                return (
                  <div
                    key={it.favKey}
                    className="ai-t3-model-row"
                    data-selected={active}
                    data-highlighted={highlighted || undefined}
                    onMouseEnter={() => setHighlightedIdx(idx)}
                    onMouseMove={() => {
                      if (highlightedIdx !== idx) setHighlightedIdx(idx)
                    }}
                    onClick={ev => {
                      if ((ev.target as Element | null)?.closest('button')) return
                      commitModelPick(it, idx)
                    }}
                  >
                    <button
                      type="button"
                      role="option"
                      aria-selected={active}
                      className="ai-t3-model-pick"
                      onClick={() => commitModelPick(it, idx)}
                    >
                      <span className="ai-t3-model-lead">
                        <span className="ai-t3-row-glyph">
                          <ProviderLogo brand={it.brand} />
                        </span>
                        <span className="ai-t3-model-name" title={it.model}>{it.modelLabel}</span>
                        {active && <span className="ai-t3-check">✓</span>}
                      </span>
                      {!(!isSearching && railTab !== 'favorites' && it.kind === 'cli') && (
                        <span className="ai-t3-model-sub">{it.profileLabel}</span>
                      )}
                    </button>
                    <button
                      type="button"
                      className="ai-t3-star-btn"
                      aria-label={starred ? `取消收藏 ${it.modelLabel}` : `收藏 ${it.modelLabel}`}
                      data-starred={starred}
                      data-hover-only={(!starred || starOnHover) || undefined}
                      onClick={ev => {
                        ev.stopPropagation()
                        onToggleFavorite(it.favKey)
                      }}
                    >
                      {starred ? '★' : '☆'}
                    </button>
                    {idx < 9 && <kbd className="ai-t3-jump-kbd">Alt+{idx + 1}</kbd>}
                  </div>
                )
              })
            )}
          </div>
        </div>

        {/* Right Column: Reasoning Effort + Nested Side OptionMenuRow (`ComposerModelEffort.tsx`) */}
        <div
          ref={effortColRef}
          className="ai-t3-reasoning-col"
          data-model-picker-effort="true"
          onKeyDownCapture={handleEffortKeyDown}
          onKeyDown={e => {
            if (e.key !== 'ArrowLeft' || e.altKey || e.ctrlKey || e.metaKey) return
            e.preventDefault()
            e.stopPropagation()
            searchInputRef.current?.focus({ preventScroll: true })
          }}
        >
          <div className="ai-t3-reasoning-head">
            <span>Reasoning</span>
            <span className="ai-t3-reasoning-model" title={currentModelName}>
              {currentModelLabel}
            </span>
          </div>

          <div className="ai-t3-reasoning-list" role="radiogroup" aria-label="Reasoning">
            {activeModelEfforts !== null && activeModelEfforts.length === 0 ? (
              <p className="ai-t3-effort-fixed">此模型使用固定推理预算</p>
            ) : (
              effortOptions.map(opt => {
                const active = reasoning === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-effort-row="true"
                    data-effort-level={opt.label}
                    tabIndex={active ? 0 : -1}
                    title={opt.description}
                    className="ai-t3-reason-row"
                    data-selected={active}
                    onClick={() => onChangeReasoning(opt.id)}
                  >
                    <span>{opt.label}</span>
                    {active ? (
                      <span className="ai-t3-check">✓</span>
                    ) : opt.isDefault ? (
                      <span className="ai-t3-default-hint">默认</span>
                    ) : null}
                  </button>
                )
              })
            )}
          </div>
        </div>
      </div>

      {/* Footer Bar: [ Standard | ⚡ Fast ] */}
      <div className="ai-t3-picker-footer">
        <div className="ai-t3-tier-group" role="radiogroup" aria-label="响应速度档位">
          <button
            type="button"
            role="radio"
            aria-checked={serviceTier === 'standard'}
            className="ai-t3-tier-btn"
            data-active={serviceTier === 'standard'}
            onClick={() => onChangeServiceTier('standard')}
          >
            Standard
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={serviceTier === 'fast'}
            className="ai-t3-tier-btn"
            data-active={serviceTier === 'fast'}
            onClick={() => onChangeServiceTier('fast')}
          >
            ⚡ Fast
          </button>
        </div>
      </div>
    </AnchoredPopover>
  )
}
