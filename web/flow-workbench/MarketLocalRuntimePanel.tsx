import { useEffect, useId, useMemo, useState } from 'react'
import { Badge, Button } from '../primitives'
import {
  SettingsBanner,
  SettingsEmpty,
  SettingsRow,
  SettingsSection,
  SettingsSubpanel,
} from '../settings/SettingsPrimitives'
import {
  LOCAL_TABLE_TOOL_ID,
  assessRuntimeItem,
  parseRuntimeHeaderLines,
  runtimeHeaderValidationError,
  runtimeItemKey,
  useMarketRuntimeController,
  type ExtensionInvokeHost,
} from './market-runtime-front'
import './market-runtime.css'

export type MarketLocalRuntimePanelProps = {
  invokeHost?: ExtensionInvokeHost
  contextKey?: string
}

function RuntimeMetaList({ entry, purposeLabel }: {
  entry: NonNullable<ReturnType<typeof useMarketRuntimeController>['previewEntry']>
  purposeLabel: string
}) {
  return (
    <dl className="os-mr-meta">
      <div className="os-mr-meta-item">
        <dt className="os-mr-dt">名称</dt>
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
        <dd className="os-mr-dd">{entry.preview.purpose}（{purposeLabel}）</dd>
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
        <dd className="os-mr-dd">{entry.preview.expiresInSec} 秒</dd>
      </div>
      <div className="os-mr-meta-item">
        <dt className="os-mr-dt">本机上下文 contextId</dt>
        <dd className="os-mr-dd"><code className="os-mr-code">{entry.preview.contextId}</code></dd>
      </div>
    </dl>
  )
}

function MetadataListSection({ rt }: {
  rt: ReturnType<typeof useMarketRuntimeController>
}) {
  return (
    <SettingsSection
      title={`本机运行时列表（${rt.items.length}）`}
      headerAction={
        <Button variant="secondary" size="xs" disabled={rt.listBusy} onClick={() => void rt.refreshList()}>
          {rt.listBusy ? '刷新中…' : '刷新列表'}
        </Button>
      }
    >
      <p className="os-mr-note os-mr-group-note">
        仅白名单内已安装、已启用且 eligible 的自制 Skill 与本机工具可预览；其他 online / 第三方或禁用、未安装条目仅作元数据审阅，绝不表示已可运行。
      </p>
      {rt.listBusy && !rt.listLoaded && <p className="os-mr-group-note os-mr-status">正在读取本机运行时列表…</p>}
      {rt.listLoaded && rt.items.length === 0 && !rt.listBusy && (
        <SettingsEmpty inline title="本机运行时列表为空或读取失败，请点击刷新列表重试" />
      )}
      {rt.items.map(item => {
        const assessment = assessRuntimeItem(item)
        const tone = assessment.allowed ? 'ok' : assessment.policyAllowed ? 'warn' : 'neutral'
        return (
          <SettingsRow
            key={runtimeItemKey(item)}
            title={
              <>
                <span>{item.displayName}</span>
                <code className="os-mr-inline-code">{item.id}</code>
                <Badge tone={tone}>v{item.version}</Badge>
                <Badge>{item.kind === 'skill' ? 'Skill' : 'MCP 声明'}</Badge>
              </>
            }
            status={`${assessment.statusLabel} · ${assessment.stateLabel}${item.reason ? ` · 说明：${item.reason}` : ''} · 指纹 ${item.digest.slice(0, 16)}…`}
          />
        )
      })}
    </SettingsSection>
  )
}

export function MarketLocalRuntimePanel({ invokeHost, contextKey }: MarketLocalRuntimePanelProps) {
  const inputId = useId()
  const [headerText, setHeaderText] = useState('')
  const [selectedToolKey, setSelectedToolKey] = useState('')
  const rt = useMarketRuntimeController(invokeHost, { contextKey })

  useEffect(() => {
    setHeaderText('')
    setSelectedToolKey('')
  }, [rt.contextId])

  const headers = useMemo(() => parseRuntimeHeaderLines(headerText), [headerText])
  const headerError = useMemo(() => runtimeHeaderValidationError(headers), [headers])
  const toolCandidates = useMemo(
    () => rt.items.filter(item => item.id === LOCAL_TABLE_TOOL_ID),
    [rt.items],
  )
  const toolItem = toolCandidates.find(item => runtimeItemKey(item) === selectedToolKey) ?? toolCandidates[0]
  const toolAssessment = toolItem ? assessRuntimeItem(toolItem) : null
  const busy = rt.previewBusy || rt.useBusy || rt.listBusy
  const entry = rt.previewEntry

  function changeHeaders(next: string) {
    if (next === headerText) return
    setHeaderText(next)
    rt.invalidateForInputChange('表头已修改：旧预览、未用凭证与旧检查结果已失效并清除，请重新预览精确参数。')
  }

  return (
    <div className="os-mr-local" aria-label="本机使用面板">
      <p className="os-mr-note">
        本机只读表头检查完全在本机计算，不读取页面、URL 或文件，不连接第三方 MCP 服务器；表头仅来自下方手动输入。
      </p>
      {rt.error && <SettingsBanner tone="bad" role="alert">{rt.error}</SettingsBanner>}
      {rt.notice && !entry && <SettingsBanner tone="ok" role="status">{rt.notice}</SettingsBanner>}

      <MetadataListSection rt={rt} />

      <SettingsSection title="固定本机表头检查工具" headerAction={<Badge tone="brand">只读 · 本机计算</Badge>}>
        <div className="os-mr-subpanel-body">
          {!toolItem ? (
            <SettingsEmpty
              inline
              title={rt.listLoaded
                ? `${LOCAL_TABLE_TOOL_ID} 不在当前列表中，不可运行`
                : '等待本机工具条目加载后才能预览'}
            />
          ) : (
            <>
              <p className="os-mr-status">
                绑定工具：{toolItem.displayName}（<code className="os-mr-code">{toolItem.id}</code>）v{toolItem.version} ·{' '}
                {toolAssessment?.statusLabel}
                {toolItem.reason ? ` · ${toolItem.reason}` : ''}
              </p>
              {toolCandidates.length > 1 && (
                <div className="os-mr-inline-actions">
                  {toolCandidates.map(candidate => (
                    <Button
                      key={runtimeItemKey(candidate)}
                      size="xs"
                      variant={candidate === toolItem ? 'primary' : 'secondary'}
                      onClick={() => {
                        const nextKey = runtimeItemKey(candidate)
                        if (nextKey === runtimeItemKey(toolItem)) return
                        setSelectedToolKey(nextKey)
                        rt.invalidateForInputChange('已切换工具版本：旧预览、未用凭证与旧检查结果已失效并清除，请重新预览精确参数。')
                      }}
                    >
                      v{candidate.version}
                    </Button>
                  ))}
                </div>
              )}

              <label className="os-mr-field" htmlFor={inputId}>
                <span className="t3s-field-label">手动输入表头（每行一列）</span>
                <textarea
                  id={inputId}
                  className="t3s-textarea os-mr-header-input"
                  aria-label="手动输入表头（每行一列）"
                  placeholder={'例如：\n名称\n价格\n\n名称（空白行会明确保留为空字段）'}
                  value={headerText}
                  onChange={event => changeHeaders(event.target.value)}
                />
              </label>

              <p className="os-mr-status">
                当前解析 {headers.length} 列（数组最多 32 项，每项 ≤128 UTF-8 字节，拒绝控制字符；允许空白）。参数只在本机预览/确认 IPC 中传递，不对外发送。
              </p>
              <ol className="os-mr-header-list" aria-label="逐行表头解析预览">
                {headers.map((header, index) => (
                  <li className="os-mr-header-item" key={`${index}:${header}`}>
                    <span>{index + 1}.</span>
                    <code className="os-mr-code">{header === '' ? '[空字段]' : JSON.stringify(header)}</code>
                  </li>
                ))}
              </ol>
              {headerError && <p className="os-mr-error-text" role="alert">表头参数无效：{headerError}</p>}
            </>
          )}

          {!entry && (
            <div className="os-mr-actions">
              <Button
                variant="primary"
                size="sm"
                disabled={!toolItem || !toolAssessment?.allowed || Boolean(headerError) || busy || !invokeHost}
                onClick={() => {
                  if (toolItem) void rt.prepare(toolItem, headers)
                }}
              >
                {rt.previewBusy ? '正在生成本机预览…' : '预览本机表头检查'}
              </Button>
            </div>
          )}
        </div>
      </SettingsSection>

      {entry && (
        <SettingsSubpanel
          ariaLabel="本机表头检查参数预览"
          title="确认前的精确参数预览（准备不等于授权）"
          className="os-mr-preview"
        >
          <div className="os-mr-stack">
            <RuntimeMetaList entry={entry} purposeLabel="本机只读表头检查" />
            <div>
              <p className="os-mr-status">已审阅 headers 精确数组（共 {entry.preview.headers?.length ?? 0} 项，保持原顺序与空白）：</p>
              <ol className="os-mr-header-list">
                {(entry.preview.headers ?? []).map((header, index) => (
                  <li className="os-mr-header-item" key={`preview-${index}`}>
                    <span>{index + 1}.</span>
                    <code className="os-mr-code">{header === '' ? '[空字段]' : JSON.stringify(header)}</code>
                  </li>
                ))}
              </ol>
            </div>
            <p className="os-mr-note">仅点击「确认运行本机检查」后才会提交同一组 headers 到本机确定性检查；失效或后台版本冲突需重新预览。</p>
          </div>
          <div className="os-mr-actions">
            <Button variant="secondary" size="sm" disabled={rt.useBusy || rt.listBusy} onClick={() => void rt.cancelPreview()}>
              取消预览
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={rt.useBusy || rt.listBusy || !invokeHost}
              onClick={() => void rt.confirmUse(headers)}
            >
              {rt.useBusy ? '正在本机检查…' : '确认运行本机检查'}
            </Button>
          </div>
        </SettingsSubpanel>
      )}

      {rt.toolResult && (
        <SettingsSubpanel ariaLabel="本机表头检查结果" title="本机表头检查结果" className="os-mr-result">
          <SettingsBanner tone="info">内置本机表头检查，非第三方MCP连接，未联网</SettingsBanner>
          <div className="os-mr-stack">
            <p className="os-mr-result-line">工具：<code className="os-mr-code">{rt.toolResult.result.toolName}</code></p>
            <p className="os-mr-result-line">
              列数（1 基列索引范围 1–{rt.toolResult.result.columnCount}）：{rt.toolResult.result.columnCount}
            </p>
            <p className="os-mr-result-line">
              空白索引（1 基）：{rt.toolResult.result.blankIndices.length > 0
                ? `[${rt.toolResult.result.blankIndices.join(', ')}]`
                : '[]（无空白列）'}
            </p>
            <div className="os-mr-result-line">
              重复组（1 基索引）：
              {rt.toolResult.result.duplicateGroups === null ? (
                <span>null（该版本未检查重复）</span>
              ) : rt.toolResult.result.duplicateGroups.length === 0 ? (
                <span>[]（未发现重复列头）</span>
              ) : (
                <ul className="os-mr-dup-list">
                  {rt.toolResult.result.duplicateGroups.map((group, groupIndex) => (
                    <li key={`group-${groupIndex}`}>
                      <code className="os-mr-code">{group.header}</code>：列索引 [{group.indices.join(', ')}]
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </SettingsSubpanel>
      )}
    </div>
  )
}
