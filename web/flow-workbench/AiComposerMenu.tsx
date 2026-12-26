import { useState } from 'react'

export type CommandTriggerKind = '@' | '$' | '/'

export type ComposerMenuItem = {
  id: string
  kind: CommandTriggerKind
  label: string
  detail: string
  badge?: string
  active?: boolean
}

export type AiComposerMenuProps = {
  kind: CommandTriggerKind
  query: string
  items: ComposerMenuItem[]
  selectedIndex: number
  onSelect: (item: ComposerMenuItem) => void
  onHover: (index: number) => void
  onClose: () => void
}

const MENU_TITLE: Record<CommandTriggerKind, string> = {
  '@': '引用采集目标 / 模板',
  '$': '按需挂载 SKILL.md 技能',
  '/': '快捷斜杠命令',
}

/**
 * Compact attached drawer menu for `@`, `$`, and `/` triggers.
 * For `$` skills (which can have long Markdown descriptions), rows stay single-line
 * and reveal full description cleanly only on hover / highlight.
 */
export function AiComposerMenu({
  kind,
  query,
  items,
  selectedIndex,
  onSelect,
  onHover,
  onClose,
}: AiComposerMenuProps) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)
  const previewItem =
    kind === '$' && hoveredIdx !== null && items[hoveredIdx]
      ? items[hoveredIdx]
      : null

  return (
    <div
      className="ai-cmd-menu"
      role="listbox"
      aria-label={MENU_TITLE[kind]}
      onMouseLeave={() => setHoveredIdx(null)}
    >
      <div className="ai-cmd-menu-head">
        <span>{MENU_TITLE[kind]}</span>
        <span className="ai-cmd-menu-hint">
          {query ? `筛选：${query}` : '↑↓ 选择 · Enter 确认 · Esc 关闭'}
        </span>
      </div>
      {items.length === 0 ? (
        <div className="ai-cmd-menu-empty">无匹配项，按 Esc 关闭</div>
      ) : (
        <div className="ai-cmd-menu-list">
          {items.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={idx === selectedIndex}
              className="ai-cmd-item"
              data-active={idx === selectedIndex}
              onMouseEnter={() => {
                onHover(idx)
                setHoveredIdx(idx)
              }}
              onMouseDown={e => {
                e.preventDefault()
                onSelect(item)
              }}
            >
              <span className="ai-cmd-item-main">
                <span className="ai-cmd-item-label">
                  {item.active ? '✓ ' : ''}
                  {item.label}
                </span>
                {kind !== '$' && item.detail && (
                  <span className="ai-cmd-item-detail">{item.detail}</span>
                )}
              </span>
              {item.badge && <span className="ai-cmd-item-badge">{item.badge}</span>}
            </button>
          ))}
        </div>
      )}
      {previewItem && previewItem.detail && (
        <div className="ai-cmd-hover-preview" role="status">
          <strong>{previewItem.badge || previewItem.label}</strong>
          <span>{previewItem.detail}</span>
        </div>
      )}
      <div className="ai-cmd-menu-foot">
        <button type="button" className="ai-ctx-control" onClick={onClose}>
          关闭
        </button>
      </div>
    </div>
  )
}
