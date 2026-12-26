import { useEffect, useMemo, useRef, useState } from 'react'
import { Search, X } from 'lucide-react'
import { Icon } from '../Icon'
import type { KeyboardEvent } from 'react'
import type { EngineChoice, PermissionMode, PromptStashEntry } from './ai-composer-logic'
import { ComposerPermissionsSection } from './AiComposerPermissions'
import { AnchoredPopover } from './AiAnchoredPopover'

export type SkillOption = {
  id: string
  name: string
  description?: string
  tags?: string[]
  triggers?: string[]
  enabled: boolean
  builtin?: boolean
  path?: string
  bodyChars?: number
  category?: string
}

/** 技能分类兜底归到「其他」；同名技能达到 2 个以上时自动升级为独立页签。 */
const SKILL_CATEGORY_OTHER = '其他'
const SKILL_CATEGORY_ORDER = [
  '采集框架',
  '逆向工程',
  '抓包调试',
  'JS 工具',
  '验证码',
  '微信小程序',
  '电商采集',
  '分页滚动',
  '接口数据',
  '技能工具',
]

/**
 * 按技能自身元数据归类：优先 frontmatter `category`，其次 id 前缀，再按 tags 领域标签。
 * 不按内置/工作区来源分组——同领域技能（如 5 个 crawl-*、5 个 har-*）归入同一类。
 */
export function skillCategory(skill: SkillOption): string {
  const explicit = skill.category?.trim()
  if (explicit) return explicit
  const id = skill.id.toLowerCase()
  if (id.startsWith('crawl-')) return '采集框架'
  if (id.startsWith('har-')) return '抓包调试'
  if (id.startsWith('js-')) return 'JS 工具'
  if (id.startsWith('captcha-')) return '验证码'
  if (id.startsWith('wechat-')) return '微信小程序'
  const tags = (skill.tags ?? []).map(t => t.trim().toLowerCase())
  const has = (...names: string[]) => names.some(name => tags.includes(name.toLowerCase()))
  if (has('采集框架')) return '采集框架'
  if (has('抓包')) return '抓包调试'
  if (has('验证码')) return '验证码'
  if (has('微信小程序')) return '微信小程序'
  if (has('JS')) return 'JS 工具'
  if (has('逆向')) return '逆向工程'
  if (has('电商')) return '电商采集'
  if (has('分页')) return '分页滚动'
  if (has('JSON', 'API')) return '接口数据'
  if (has('Skill', '元工具')) return '技能工具'
  const firstTag = skill.tags?.map(t => t.trim()).find(Boolean)
  return firstTag || SKILL_CATEGORY_OTHER
}

export type SkillCategoryTab = { id: string; label: string; count: number }

export function groupSkillCategories(skills: SkillOption[]): SkillCategoryTab[] {
  const buckets = new Map<string, number>()
  for (const skill of skills) {
    const label = skillCategory(skill)
    buckets.set(label, (buckets.get(label) ?? 0) + 1)
  }
  const named: SkillCategoryTab[] = []
  let otherCount = 0
  for (const [label, count] of buckets) {
    if (count < 2) otherCount += count
    else named.push({ id: label, label, count })
  }
  const rank = (label: string) => {
    const idx = SKILL_CATEGORY_ORDER.indexOf(label)
    return idx < 0 ? SKILL_CATEGORY_ORDER.length : idx
  }
  named.sort(
    (a, b) => b.count - a.count || rank(a.label) - rank(b.label) || a.label.localeCompare(b.label, 'zh-Hans-CN')
  )
  if (otherCount > 0) named.push({ id: SKILL_CATEGORY_OTHER, label: SKILL_CATEGORY_OTHER, count: otherCount })
  return named
}

const ENGINE_OPTIONS: Array<{ id: EngineChoice; label: string; detail: string }> = [
  { id: 'auto', label: '自动引擎', detail: '静态页走 Scrapy，动态交互自动切 Playwright' },
  { id: 'playwright', label: 'Playwright 动态', detail: '完整浏览器渲染、点击翻页与滚动加载' },
  { id: 'scrapy', label: 'Scrapy 静态', detail: '高并发纯 HTTP 与 JSON API 高速抓取' },
]

/** Mirrors t3code `ComposerAttachButton` MenuPopup (`ComposerAttachmentStrip.tsx:883-917`) */
export function AttachMenuPopover({
  busyCapture,
  onPickFiles,
  onOpenRefs,
  onCaptureLogin,
}: {
  busyCapture: boolean
  onPickFiles: () => void
  onOpenRefs: () => void
  onCaptureLogin: () => void
}) {
  return (
    <AnchoredPopover
      anchorSelector='[data-popover-anchor="attach"]'
      align="start"
      className="ai-popover ai-attach-popover"
      role="menu"
      ariaLabel="附加采集上下文"
    >
      <button type="button" role="menuitem" className="ai-split-item" onClick={onPickFiles}>
        <span className="ai-split-item-title">附加本地文件…</span>
        <span className="ai-split-item-desc">导入 .har / .html / .json / .txt 样本（也支持拖入或粘贴）</span>
      </button>
      <button type="button" role="menuitem" className="ai-split-item" onClick={onOpenRefs}>
        <span className="ai-split-item-title">@ 引用任务或采集模板…</span>
        <span className="ai-split-item-desc">将工作台已有任务或模板作为本次规划基准</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="ai-split-item"
        disabled={busyCapture}
        onClick={onCaptureLogin}
      >
        <span className="ai-split-item-title">{busyCapture ? '登录窗口打开中…' : '预登录捕获站点会话…'}</span>
        <span className="ai-split-item-desc">拉起可见浏览器手动登录并持久化域名 storageState</span>
      </button>
    </AnchoredPopover>
  )
}

/** Mirrors t3code `BranchToolbarEnvModeSelector` SelectPopup (Left-aligned) */
export function EnginePickerPopover({
  engineHint,
  onSelectEngine,
}: {
  engineHint: EngineChoice
  onSelectEngine: (next: EngineChoice) => void
}) {
  return (
    <AnchoredPopover
      anchorSelector='[data-popover-anchor="engine"]'
      align="start"
      className="ai-popover ai-engine-popover"
      role="dialog"
      ariaLabel="选择运行环境"
    >
      <div className="ai-cmd-menu-head">
        <span>运行环境</span>
        <span className="ai-cmd-menu-hint">Alt+E</span>
      </div>
      <div className="ai-split-list" role="listbox" aria-label="执行引擎列表">
        {ENGINE_OPTIONS.map(opt => {
          const active = engineHint === opt.id
          return (
            <button
              key={opt.id}
              type="button"
              role="option"
              aria-selected={active}
              className="ai-split-item"
              data-selected={active}
              onClick={() => onSelectEngine(opt.id)}
            >
              <span className="ai-t3-sub-head">
                <span className="ai-split-item-title">{opt.label}</span>
                {active && <span className="ai-t3-check">✓</span>}
              </span>
              <span className="ai-split-item-desc">{opt.detail}</span>
            </button>
          )
        })}
      </div>
    </AnchoredPopover>
  )
}

/**
 * Compact Drawer-style Skills Picker (`BranchPicker` ComboboxPopup + Hover Detail Flyout):
 * - Single-line compact rows (8-10 visible at once, zero horizontal overflow).
 * - Full description, tags, and auto-match triggers appear ONLY in the side detail flyout
 *   when hovering or keyboard-highlighting a row.
 */
export function SkillsPickerPopover({
  skills,
  selectedSkillIds,
  autoMatchSkills,
  onToggleSkill,
  onToggleAutoMatch,
  onClearSkills,
}: {
  skills: SkillOption[]
  selectedSkillIds: string[]
  autoMatchSkills: boolean
  onToggleSkill: (skillId: string) => void
  onToggleAutoMatch: (next: boolean) => void
  onClearSkills: () => void
}) {
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState<string>('all')
  const [highlightIdx, setHighlightIdx] = useState(-1)
  const [previewSkillId, setPreviewSkillId] = useState<string | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    searchRef.current?.focus({ preventScroll: true })
  }, [])

  const categoryTabs = useMemo(() => groupSkillCategories(skills), [skills])

  useEffect(() => {
    if (category === 'all') return
    if (!categoryTabs.some(tab => tab.id === category)) setCategory('all')
  }, [category, categoryTabs])

  const scoped = useMemo(() => {
    if (category === 'all') return skills
    if (category === SKILL_CATEGORY_OTHER) {
      const named = new Set(
        categoryTabs.filter(tab => tab.id !== SKILL_CATEGORY_OTHER).map(tab => tab.label)
      )
      return skills.filter(s => !named.has(skillCategory(s)))
    }
    return skills.filter(s => skillCategory(s) === category)
  }, [skills, category, categoryTabs])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return scoped
    return scoped.filter(s => {
      const hay = [
        s.name,
        s.id,
        s.description ?? '',
        ...(s.tags ?? []),
        ...(s.triggers ?? []),
      ]
        .join(' ')
        .toLowerCase()
      return hay.includes(q)
    })
  }, [scoped, query])

  useEffect(() => {
    setHighlightIdx(-1)
    setPreviewSkillId(null)
  }, [query, category])

  const previewSkill = useMemo(
    () => (previewSkillId ? filtered.find(s => s.id === previewSkillId) ?? null : null),
    [filtered, previewSkillId]
  )

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'ArrowDown' && filtered.length > 0) {
      e.preventDefault()
      const nextIdx = (highlightIdx + 1) % filtered.length
      setHighlightIdx(nextIdx)
      setPreviewSkillId(filtered[nextIdx]?.id ?? null)
      return
    }
    if (e.key === 'ArrowUp' && filtered.length > 0) {
      e.preventDefault()
      const nextIdx = highlightIdx <= 0 ? filtered.length - 1 : highlightIdx - 1
      setHighlightIdx(nextIdx)
      setPreviewSkillId(filtered[nextIdx]?.id ?? null)
      return
    }
    if (e.key === 'Enter' && filtered.length > 0) {
      e.preventDefault()
      const targetIdx = highlightIdx >= 0 ? Math.min(highlightIdx, filtered.length - 1) : 0
      const item = filtered[targetIdx]
      if (item) onToggleSkill(item.id)
    }
  }

  return (
    <AnchoredPopover
      anchorSelector='[data-popover-anchor="skills"]'
      align="end"
      className="ai-popover ai-skills-popover"
      role="dialog"
      ariaLabel="选择按需技能"
      onMouseLeave={() => setPreviewSkillId(null)}
    >
      {/* Hover-Only Side Detail Flyout Drawer (opens on the left so it never clips off the right viewport edge) */}
      {previewSkill && (
        <div
          className="ai-skill-detail-flyout"
          role="region"
          aria-label={`技能详情：${previewSkill.name}`}
          data-skill-detail-flyout="true"
        >
          <div className="ai-skill-detail-head">
            <span className="ai-skill-detail-title">{previewSkill.name}</span>
            <span className="ai-skill-detail-badge">
              {selectedSkillIds.includes(previewSkill.id)
                ? '已挂载'
                : previewSkill.builtin
                  ? '内置'
                  : '工作区'}
            </span>
          </div>
          <div className="ai-skill-detail-meta">
            <code>${previewSkill.id}</code>
            {typeof previewSkill.bodyChars === 'number' && previewSkill.bodyChars > 0 && (
              <span>约 {previewSkill.bodyChars >= 1000 ? `${(previewSkill.bodyChars / 1000).toFixed(1)}k` : previewSkill.bodyChars} 字</span>
            )}
          </div>
          <p className="ai-skill-detail-desc">
            {previewSkill.description?.trim() || '暂无详细说明，挂载后将在运行期按需注入 SKILL.md 指导正文。'}
          </p>
          {Array.isArray(previewSkill.tags) && previewSkill.tags.length > 0 && (
            <div className="ai-skill-detail-chips">
              {previewSkill.tags.slice(0, 6).map(tag => (
                <span key={tag} className="ai-skill-chip">
                  #{tag}
                </span>
              ))}
            </div>
          )}
          {Array.isArray(previewSkill.triggers) && previewSkill.triggers.length > 0 && (
            <div className="ai-skill-detail-triggers">
              <span className="ai-skill-detail-label">自动触发词</span>
              <span>{previewSkill.triggers.slice(0, 8).join(' · ')}</span>
            </div>
          )}
          <div className="ai-skill-detail-foot">点击该行切换挂载 · Enter 确认</div>
        </div>
      )}

      <div className="ai-skills-drawer-main">
        <div className="ai-cmd-menu-head">
          <span>按需技能（{skills.length}）</span>
          {selectedSkillIds.length > 0 ? (
            <button type="button" className="ai-ctx-control" onClick={onClearSkills}>
              清空已选 ({selectedSkillIds.length})
            </button>
          ) : (
            <span className="ai-cmd-menu-hint">悬浮查看详情 · Alt+K</span>
          )}
        </div>

        <div className="ai-t3-search-wrap ai-skills-search">
          <Icon icon={Search} />
          <input
            ref={searchRef}
            type="text"
            className="ai-t3-search-input"
            aria-label="搜索技能"
            placeholder="搜索技能名、ID 或触发词…"
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
          />
        </div>

        <div className="ai-skills-tabs" role="tablist" aria-label="技能分类筛选">
          <button
            key="all"
            type="button"
            role="tab"
            aria-selected={category === 'all'}
            className="ai-skills-tab"
            data-active={category === 'all'}
            onClick={() => setCategory('all')}
          >
            全部
            <span className="ai-skills-tab-count">{skills.length}</span>
          </button>
          {categoryTabs.map(tab => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={category === tab.id}
              className="ai-skills-tab"
              data-active={category === tab.id}
              onClick={() => setCategory(tab.id)}
            >
              {tab.label}
              <span className="ai-skills-tab-count">{tab.count}</span>
            </button>
          ))}
        </div>

        <div className="ai-skills-drawer-list" role="listbox" aria-label="技能列表">
          {filtered.length === 0 ? (
            <div className="ai-cmd-menu-empty">
              {query.trim() ? '无匹配技能' : '该分类暂无技能'}
            </div>
          ) : (
            filtered.map((sk, idx) => {
              const active = selectedSkillIds.includes(sk.id)
              const highlighted = idx === highlightIdx || previewSkillId === sk.id
              return (
                <button
                  key={sk.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className="ai-skill-row"
                  data-selected={active}
                  data-highlighted={highlighted || undefined}
                  onMouseEnter={() => {
                    setHighlightIdx(idx)
                    setPreviewSkillId(sk.id)
                  }}
                  onFocus={() => {
                    setHighlightIdx(idx)
                    setPreviewSkillId(sk.id)
                  }}
                  onClick={() => onToggleSkill(sk.id)}
                >
                  <span className="ai-skill-check" data-checked={active || undefined} aria-hidden="true">
                    {active ? '✓' : ''}
                  </span>
                  <span className="ai-skill-row-name">{sk.name}</span>
                  <span className="ai-skill-row-tag">
                    {active ? '已挂载' : sk.builtin ? '内置' : sk.id}
                  </span>
                </button>
              )
            })
          )}
        </div>

        <label
          className="ai-picker-switch-row"
          title="开启后，未手动勾选技能时仍按任务关键词自动发现 workspace/skills/*/SKILL.md"
        >
          <span>按关键词自动匹配技能</span>
          <input
            type="checkbox"
            className="ai-picker-switch"
            checked={autoMatchSkills}
            onChange={e => onToggleAutoMatch(e.target.checked)}
          />
        </label>
      </div>
    </AnchoredPopover>
  )
}

/** Mirrors t3code `ComposerContextPermissions` (Right-aligned shared 4-segment Permissions menu) */
export function PermissionsPopover({
  permissionMode,
  onChangePermissionMode,
  onClose,
}: {
  permissionMode: PermissionMode
  onChangePermissionMode: (next: PermissionMode) => void
  onClose: () => void
}) {
  return (
    <AnchoredPopover
      anchorSelector='[data-popover-anchor="permission"]'
      align="end"
      className="ai-popover ai-perm-popover"
      role="menu"
      ariaLabel="运行权限"
    >
      <ComposerPermissionsSection
        permissionMode={permissionMode}
        onChange={onChangePermissionMode}
        onClose={onClose}
      />
    </AnchoredPopover>
  )
}

/**
 * Mirrors t3code `ComposerStashMenu` (`ComposerStashMenu.tsx:131-360`):
 * Attached drawer above the composer holding stashed prompts (`Alt+S` to stash, Enter to restore, × to delete).
 */
export function ComposerStashDrawer({
  entries,
  onRestore,
  onDelete,
  onClose,
}: {
  entries: PromptStashEntry[]
  onRestore: (entry: PromptStashEntry) => void
  onDelete: (id: string) => void
  onClose: () => void
}) {
  const [highlightIdx, setHighlightIdx] = useState(0)

  useEffect(() => {
    const onKey = (ev: globalThis.KeyboardEvent) => {
      if (entries.length === 0) return
      if (ev.key === 'ArrowDown') {
        ev.preventDefault()
        setHighlightIdx(i => (i + 1) % entries.length)
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault()
        setHighlightIdx(i => (i - 1 + entries.length) % entries.length)
      } else if (ev.key === 'Enter' && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey) {
        const target = entries[Math.min(highlightIdx, entries.length - 1)]
        if (target) {
          ev.preventDefault()
          onRestore(target)
        }
      } else if (ev.key === 'Backspace' && (ev.ctrlKey || ev.metaKey)) {
        const target = entries[Math.min(highlightIdx, entries.length - 1)]
        if (target) {
          ev.preventDefault()
          onDelete(target.id)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [entries, highlightIdx, onRestore, onDelete])

  return (
    <div className="ai-popover ai-stash-drawer" role="dialog" aria-label="暂存草稿箱">
      <div className="ai-cmd-menu-head">
        <span>暂存草稿（Stash · {entries.length}）</span>
        <button type="button" className="ai-ctx-control" onClick={onClose}>
          收起
        </button>
      </div>
      <div className="ai-split-list">
        {entries.length === 0 ? (
          <div className="ai-cmd-menu-empty">暂无暂存草稿。在输入框按 Alt+S 可将当前内容暂存。</div>
        ) : (
          entries.map((entry, idx) => (
            <div
              key={entry.id}
              className="ai-stash-row"
              data-highlighted={idx === highlightIdx || undefined}
              onMouseEnter={() => setHighlightIdx(idx)}
            >
              <button
                type="button"
                className="ai-stash-restore"
                onClick={() => onRestore(entry)}
              >
                <span className="ai-split-item-title">{entry.prompt.slice(0, 90)}</span>
                {entry.attachmentNames.length > 0 && (
                  <span className="ai-split-item-desc">附件：{entry.attachmentNames.join(', ')}</span>
                )}
              </button>
              <button
                type="button"
                className="ai-attach-x"
                aria-label="删除暂存草稿"
                onClick={() => onDelete(entry.id)}
              >
                <Icon icon={X} size={14} />
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  )
}
