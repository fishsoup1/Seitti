import { Badge, Button } from '../primitives'
import { SettingsBanner, SettingsEmpty, SettingsSubpanel } from '../settings/SettingsPrimitives'
import { AnchoredPopover } from './AiAnchoredPopover'
import {
  assessRuntimeItem,
  formatRuntimeSkillDraftBlock,
  runtimeItemKey,
  useMarketRuntimeController,
  type ExtensionInvokeHost,
  type MarketRuntimeItem,
} from './market-runtime-front'
import './market-runtime.css'

export type MarketRuntimeSkillPickerProps = {
  invokeHost?: ExtensionInvokeHost
  contextKey?: string
  onAppendToDraft: (blockText: string, item: MarketRuntimeItem) => boolean
  onClose: () => void
}

function SkillRuntimeRow({
  item,
  selected,
  disabled,
  onPreview,
}: {
  item: MarketRuntimeItem
  selected: boolean
  disabled: boolean
  onPreview: (item: MarketRuntimeItem) => void
}) {
  const assessment = assessRuntimeItem(item)
  const badgeTone = assessment.allowed ? 'ok' : assessment.policyAllowed ? 'warn' : 'neutral'
  return (
    <div className="os-mr-row" data-selected={selected || undefined} data-runtime-purpose={assessment.expectedPurpose}>
      <div className="os-mr-row-head">
        <span className="os-mr-name">{item.displayName}</span>
        <Badge tone={badgeTone}>{item.purpose === 'skill-draft' ? 'Skill' : '元数据'}</Badge>
      </div>
      <code className="os-mr-code">{item.id} · v{item.version}</code>
      <p className="os-mr-status">
        {assessment.statusLabel}
        {item.reason ? ` · ${item.reason}` : ''}
      </p>
      {assessment.expectedPurpose === 'skill-draft' ? (
        <div className="os-mr-inline-actions">
          <Button
            variant="secondary"
            size="xs"
            aria-label={`预览 ${item.displayName}`}
            disabled={disabled || !assessment.allowed}
            onClick={() => onPreview(item)}
          >
            预览
          </Button>
        </div>
      ) : assessment.expectedPurpose === 'local-table-check' ? (
        <p className="os-mr-status">本机表头工具请在扩展市场「本机使用」页操作。</p>
      ) : null}
    </div>
  )
}

export function MarketRuntimeSkillPicker({
  invokeHost,
  contextKey,
  onAppendToDraft,
  onClose,
}: MarketRuntimeSkillPickerProps) {
  const rt = useMarketRuntimeController(invokeHost, {
    contextKey,
    onSkillAppend: (skillText, item) => onAppendToDraft(formatRuntimeSkillDraftBlock(item, skillText), item),
  })
  const entry = rt.previewEntry

  return (
    <AnchoredPopover
      anchorSelector='[data-popover-anchor="runtime-skills"]'
      align="start"
      side="top"
      className="ai-popover os-mr-popover"
      role="dialog"
      ariaLabel="本机自制技能"
    >
      <div className="os-mr-stack">
        <div className="os-mr-head">
          <strong className="os-mr-title">本机自制技能</strong>
          <div className="os-mr-inline-actions">
            <Button
              variant="ghost"
              size="xs"
              disabled={rt.listBusy || rt.useBusy}
              onClick={() => void rt.refreshList()}
            >
              {rt.listBusy ? '刷新中…' : '刷新列表'}
            </Button>
            <Button
              variant="ghost"
              size="xs"
              aria-label="关闭本机技能选择"
              onClick={() => {
                void rt.cancelPreview()
                onClose()
              }}
            >
              关闭
            </Button>
          </div>
        </div>

        <p className="os-mr-note">
          仅仓内自制无脚本 Skill；预览完整真实快照，明确确认后只追加到当前可见 AI 草稿，不自动发送，不改变原技能勾选、自动匹配或权限。
        </p>

        {rt.error && <SettingsBanner tone="bad" role="alert">{rt.error}</SettingsBanner>}
        {rt.notice && !entry && <SettingsBanner tone="ok" role="status">{rt.notice}</SettingsBanner>}

        <div className="os-mr-list" aria-label="本机技能运行时列表">
          {rt.listBusy && !rt.listLoaded && <p className="os-mr-status">正在读取本机运行时列表…</p>}
          {!rt.listBusy && rt.listLoaded && rt.items.length === 0 && (
            <SettingsEmpty inline title="本机运行时未返回可审阅条目，可手动刷新重试" />
          )}
          {rt.items.map(item => (
            <SkillRuntimeRow
              key={runtimeItemKey(item)}
              item={item}
              selected={entry?.item.id === item.id && entry.item.version === item.version}
              disabled={rt.useBusy || rt.listBusy || !invokeHost}
              onPreview={itemToPreview => void rt.prepare(itemToPreview)}
            />
          ))}
        </div>

        {entry && (
          <SettingsSubpanel
            ariaLabel="本机技能预览"
            title="本机技能预览（纯文本快照，不渲染脚本）"
            className="os-mr-preview"
          >
            <div className="os-mr-stack">
              <dl className="os-mr-meta">
                <div className="os-mr-meta-item">
                  <dt className="os-mr-dt">显示名称</dt>
                  <dd className="os-mr-dd">{entry.preview.displayName}</dd>
                </div>
                <div className="os-mr-meta-item">
                  <dt className="os-mr-dt">稳定 ID</dt>
                  <dd className="os-mr-dd"><code className="os-mr-code">{entry.preview.id}</code></dd>
                </div>
                <div className="os-mr-meta-item">
                  <dt className="os-mr-dt">版本</dt>
                  <dd className="os-mr-dd">v{entry.preview.version}</dd>
                </div>
                <div className="os-mr-meta-item">
                  <dt className="os-mr-dt">用途</dt>
                  <dd className="os-mr-dd">{entry.preview.purpose}（追加到可见 AI 草稿）</dd>
                </div>
                <div className="os-mr-meta-item os-mr-meta-wide">
                  <dt className="os-mr-dt">内容指纹 digest</dt>
                  <dd className="os-mr-dd"><code className="os-mr-code">{entry.preview.digest}</code></dd>
                </div>
                <div className="os-mr-meta-item os-mr-meta-wide">
                  <dt className="os-mr-dt">本机状态 currentState</dt>
                  <dd className="os-mr-dd"><code className="os-mr-code">{entry.preview.currentState}</code></dd>
                </div>
                <div className="os-mr-meta-item">
                  <dt className="os-mr-dt">本机凭证短期时限</dt>
                  <dd className="os-mr-dd">{entry.preview.expiresInSec} 秒（过期需重新预览）</dd>
                </div>
                <div className="os-mr-meta-item">
                  <dt className="os-mr-dt">本机上下文 contextId</dt>
                  <dd className="os-mr-dd"><code className="os-mr-code">{entry.preview.contextId}</code></dd>
                </div>
              </dl>

              <pre className="os-mr-snapshot" aria-label="Skill 完整文本快照">
                <code className="os-mr-snapshot-code">{entry.preview.skillText}</code>
              </pre>

              <p className="os-mr-note">准备不等于授权。确认仅把上方原文追加到可见草稿并注明来源与版本，不会触发 AI 发送或外部动作。</p>
            </div>
            <div className="os-mr-actions">
              <Button variant="secondary" size="sm" disabled={rt.useBusy || rt.listBusy} onClick={() => void rt.cancelPreview()}>
                取消预览
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={rt.useBusy || rt.listBusy || !invokeHost}
                onClick={() => void rt.confirmUse()}
              >
                {rt.useBusy ? '确认中…' : '确认添加到可见草稿'}
              </Button>
            </div>
          </SettingsSubpanel>
        )}
      </div>
    </AnchoredPopover>
  )
}
