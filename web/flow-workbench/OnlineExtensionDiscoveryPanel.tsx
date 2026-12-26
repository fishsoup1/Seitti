import { useEffect, useMemo, useRef, useState } from 'react'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsEmpty,
  SettingsRow,
  SettingsSection,
  SettingsSubpanel,
} from '../settings/SettingsPrimitives'
import type { ExtensionInvokeHost, OnlineCatalogItem, OnlinePreviewResponse, OnlineSource } from './online-extension-discovery-front'
import {
  ONLINE_ORIGINS,
  ONLINE_SOURCES,
  filterOnlineItemsLocal,
  onlineErrorMessage,
  onlineLicenseLabel,
  onlineStatusLabel,
  onlineStatusTone,
  onlineVersionKindLabel,
  queryOnlineCatalog,
  queryOnlinePreview,
} from './online-extension-discovery-front'
import type { OnlinePackageTarget } from './online-extension-install-front'
import { OnlineExtensionInstallPanel } from './OnlineExtensionInstallPanel'
import './online-extension-discovery.css'

export type OnlineExtensionDiscoveryPanelProps = {
  invokeHost?: ExtensionInvokeHost
}

type PreviewView = {
  item: OnlineCatalogItem
  response: OnlinePreviewResponse
}

function mergeUniqueItems(existing: OnlineCatalogItem[], incoming: OnlineCatalogItem[]): OnlineCatalogItem[] {
  const seen = new Set(existing.map(item => item.entryKey))
  const merged = [...existing]
  for (const item of incoming) {
    if (seen.has(item.entryKey)) continue
    seen.add(item.entryKey)
    merged.push(item)
  }
  return merged
}

export function OnlineExtensionDiscoveryPanel({ invokeHost }: OnlineExtensionDiscoveryPanelProps) {
  const [source, setSource] = useState<OnlineSource>('mcp-registry')
  const [items, setItems] = useState<OnlineCatalogItem[]>([])
  const [catalogToken, setCatalogToken] = useState('')
  const [nextToken, setNextToken] = useState<string | null>(null)
  const [fetchedAt, setFetchedAt] = useState('')
  const [dataMode, setDataMode] = useState<'public' | 'fixture' | null>(null)
  const [hasLoaded, setHasLoaded] = useState(false)

  const [query, setQuery] = useState('')
  const [kindFilter, setKindFilter] = useState<'' | 'skill' | 'mcp'>('')
  const [previewView, setPreviewView] = useState<PreviewView | null>(null)
  const [panelView, setPanelView] = useState<'catalog' | 'records'>('catalog')
  const [installTarget, setInstallTarget] = useState<OnlinePackageTarget | null>(null)
  const [installSeq, setInstallSeq] = useState(0)

  const [refreshBusy, setRefreshBusy] = useState(false)
  const [nextBusy, setNextBusy] = useState(false)
  const [previewBusyKey, setPreviewBusyKey] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const sourceRef = useRef<OnlineSource>(source)
  const generationRef = useRef(0)
  const reviewSeqRef = useRef(0)
  const inFlightNextRef = useRef(false)
  const seenTokensRef = useRef<Set<string>>(new Set())
  const consumedTokensRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    sourceRef.current = source
  }, [source])

  useEffect(() => {
    return () => {
      generationRef.current += 1
      reviewSeqRef.current += 1
      inFlightNextRef.current = false
    }
  }, [])

  const visibleItems = useMemo(
    () => filterOnlineItemsLocal(items, query, kindFilter),
    [items, query, kindFilter],
  )

  function isGenerationCurrent(gen: number, expectedSource: OnlineSource): boolean {
    return generationRef.current === gen && sourceRef.current === expectedSource
  }

  function clearCatalogState() {
    setItems([])
    setCatalogToken('')
    setNextToken(null)
    setFetchedAt('')
    setDataMode(null)
    setHasLoaded(false)
  }

  function handleSelectSource(nextSource: OnlineSource) {
    if (nextSource === source) return
    sourceRef.current = nextSource
    generationRef.current += 1
    reviewSeqRef.current += 1
    inFlightNextRef.current = false
    seenTokensRef.current = new Set()
    consumedTokensRef.current = new Set()
    setSource(nextSource)
    clearCatalogState()
    setPreviewView(null)
    setInstallTarget(null)
    setPanelView('catalog')
    setRefreshBusy(false)
    setNextBusy(false)
    setPreviewBusyKey('')
    setQuery('')
    setKindFilter('')
    setError('')
    setNotice('已切换公开来源，尚未请求该来源。请点击「刷新公开目录」明确获取公开元数据。')
  }

  async function handleRefresh() {
    const reqSource = source
    const gen = ++generationRef.current
    reviewSeqRef.current += 1
    inFlightNextRef.current = false
    seenTokensRef.current = new Set()
    consumedTokensRef.current = new Set()
    setPreviewView(null)
    setInstallTarget(null)
    setPreviewBusyKey('')
    setNextBusy(false)
    setError('')
    setNotice('')
    setRefreshBusy(true)
    try {
      const res = await queryOnlineCatalog(invokeHost, 'refresh', reqSource)
      if (!isGenerationCurrent(gen, reqSource)) return
      clearCatalogState()
      setItems(res.items)
      setCatalogToken(res.catalogToken)
      setNextToken(res.nextToken)
      setFetchedAt(res.fetchedAt)
      setDataMode(res.dataMode)
      setHasLoaded(true)
      if (res.nextToken !== null) seenTokensRef.current.add(res.nextToken)
      if (res.dataMode === 'fixture') {
        setNotice('当前返回为 fixture 测试数据，仅用于流程核验，不代表真实在线目录结果。')
      } else {
        setNotice(`已获取 ${res.items.length} 条公开元数据（仅元数据，未下载、未安装、未授权）。`)
      }
    } catch (e) {
      if (!isGenerationCurrent(gen, reqSource)) return
      setError(onlineErrorMessage(e))
    } finally {
      if (isGenerationCurrent(gen, reqSource)) setRefreshBusy(false)
    }
  }

  async function handleNext() {
    if (!nextToken || inFlightNextRef.current || nextBusy || refreshBusy) return
    if (!invokeHost) {
      setError('目录服务尚不可用：未连接 Tauri 桌面宿主。')
      return
    }
    const cursor = nextToken
    if (consumedTokensRef.current.has(cursor)) {
      setError('分页凭证 cursorToken 为一次性凭证，检测到重复分页请求，已拒绝发送。')
      return
    }
    const reqSource = source
    const gen = generationRef.current
    consumedTokensRef.current.add(cursor)
    inFlightNextRef.current = true
    setNextBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await queryOnlineCatalog(invokeHost, 'next', reqSource, cursor)
      if (!isGenerationCurrent(gen, reqSource)) return
      const nextCursor = res.nextToken
      if (nextCursor !== null && seenTokensRef.current.has(nextCursor)) {
        setNextToken(null)
        setError('后端返回了重复的分页凭证（cursorToken 重复），已拒绝本次分页追加并停止分页。')
        return
      }
      setItems(prev => mergeUniqueItems(prev, res.items))
      setCatalogToken(res.catalogToken)
      setNextToken(nextCursor)
      if (nextCursor !== null) seenTokensRef.current.add(nextCursor)
      setNotice(`已追加本页公开元数据（本页返回 ${res.items.length} 条，已按 entryKey 去重，版本原文保持不变）。`)
    } catch (e) {
      if (!isGenerationCurrent(gen, reqSource)) return
      consumedTokensRef.current.delete(cursor)
      setError(onlineErrorMessage(e))
    } finally {
      if (isGenerationCurrent(gen, reqSource)) {
        inFlightNextRef.current = false
        setNextBusy(false)
      }
    }
  }

  function handleOpenInstallReview(item: OnlineCatalogItem) {
    reviewSeqRef.current += 1
    setPreviewView(null)
    setPreviewBusyKey('')
    setPanelView('catalog')
    setInstallTarget({
      source,
      catalogToken,
      entryKey: item.entryKey,
      version: item.version,
      kind: item.kind,
    })
    setInstallSeq(seq => seq + 1)
  }

  function handleOpenRecordsView() {
    if (panelView === 'records' && installTarget === null) return
    reviewSeqRef.current += 1
    setPreviewView(null)
    setPreviewBusyKey('')
    setInstallTarget(null)
    setInstallSeq(seq => seq + 1)
    setPanelView('records')
  }

  function handleBackToCatalogView() {
    reviewSeqRef.current += 1
    setPreviewView(null)
    setPreviewBusyKey('')
    setInstallTarget(null)
    setPanelView('catalog')
  }

  async function handleReview(item: OnlineCatalogItem) {
    const reqSource = source
    const gen = generationRef.current
    const seq = ++reviewSeqRef.current
    setInstallTarget(null)
    setPreviewBusyKey(item.entryKey)
    setError('')
    setNotice('')
    try {
      const res = await queryOnlinePreview(invokeHost, {
        source: reqSource,
        catalogToken,
        entryKey: item.entryKey,
        version: item.version,
      })
      if (!isGenerationCurrent(gen, reqSource) || reviewSeqRef.current !== seq) return
      setPreviewView({ item, response: res })
    } catch (e) {
      if (!isGenerationCurrent(gen, reqSource) || reviewSeqRef.current !== seq) return
      setError(onlineErrorMessage(e))
    } finally {
      if (isGenerationCurrent(gen, reqSource) && reviewSeqRef.current === seq) {
        setPreviewBusyKey('')
      }
    }
  }

  function handleClosePreview() {
    reviewSeqRef.current += 1
    setPreviewBusyKey('')
    setPreviewView(null)
    setInstallTarget(null)
  }

  return (
    <div className="t3s-stack os-od-panel" aria-label="在线公开扩展目录" id="setting-ext-online-root" tabIndex={-1}>
      <SettingsBanner tone="info">
        在线公开目录与默认「市场（离线）」相互独立。Agent Skills 是格式标准，不是总市场；本目录仅收录三项真实公开来源的元数据。
        目录收录或来自官方仓库不代表工具安全或自动授权；所有条目均风险未审查，许可未核实或仅为来源声明。
      </SettingsBanner>

      <div className="t3s-segmented os-od-subview-bar" role="tablist" aria-label="在线目录视图切换">
        <button
          type="button"
          role="tab"
          aria-selected={panelView === 'catalog'}
          onClick={handleBackToCatalogView}
        >
          公开目录
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={panelView === 'records'}
          onClick={handleOpenRecordsView}
        >
          本机安装/登记记录
        </button>
      </div>

      {panelView === 'catalog' && (
        <>
          <div className="os-od-source-bar" role="tablist" aria-label="公开目录来源">
            {ONLINE_SOURCES.map(entry => (
              <button
                key={entry.id}
                type="button"
                role="tab"
                aria-selected={source === entry.id}
                onClick={() => handleSelectSource(entry.id)}
              >
                {entry.label}
              </button>
            ))}
          </div>

          <div className="os-od-origin-line">
            <span className="os-od-muted">固定来源站点（仅文本标识，不打开外部链接）：</span>
            <code className="os-od-code">{ONLINE_ORIGINS[source]}</code>
          </div>
        </>
      )}

      {!invokeHost && (
        <SettingsBanner tone="warn">
          目录服务尚不可用：当前未连接 Tauri 桌面宿主。下方离线市场与其他入口不受影响。
        </SettingsBanner>
      )}

      {panelView === 'records' && (
        <OnlineExtensionInstallPanel
          key={`records-${installSeq}`}
          invokeHost={invokeHost}
          target={null}
          initialView="records"
          onClose={handleBackToCatalogView}
        />
      )}

      {panelView === 'catalog' && dataMode === 'fixture' && (
        <SettingsBanner tone="warn" role="status">
          测试数据（fixture）：当前目录来自后端 fixture 测试夹具，不是真实在线结果。
        </SettingsBanner>
      )}
      {panelView === 'catalog' && error && (
        <SettingsBanner tone="bad" role="alert">
          {error}
        </SettingsBanner>
      )}
      {panelView === 'catalog' && notice && (
        <SettingsBanner tone="info" role="status">
          {notice}
        </SettingsBanner>
      )}

      {panelView === 'catalog' && installTarget && (
        <OnlineExtensionInstallPanel
          key={`target-${installSeq}`}
          invokeHost={invokeHost}
          target={installTarget}
          initialView="review"
          onClose={() => setInstallTarget(null)}
        />
      )}

      {panelView === 'catalog' && previewView && (
        <div className="os-od-review" aria-label="公开元数据审阅">
          <SettingsSubpanel
            ariaLabel="公开元数据审阅详情"
            title={`审阅公开元数据：${previewView.response.preview.displayName || previewView.response.preview.name}`}
            headerAction={
              <button type="button" onClick={handleClosePreview}>
                关闭审阅
              </button>
            }
          >
            {previewView.response.dataMode === 'fixture' && (
              <SettingsBanner tone="warn">测试数据（fixture）· 非真实在线审阅结果</SettingsBanner>
            )}
            <SettingsBanner tone="warn">
              未安装、未接入运行时、待来源/许可证/安全审阅。本期仅展示公开元数据，不提供下载、安装或启用按钮。
            </SettingsBanner>
            <dl className="os-od-preview-grid">
              <div className="os-od-preview-field">
                <dt className="os-od-dt">原始名称 / 显示名</dt>
                <dd className="os-od-dd">{previewView.response.preview.name} / {previewView.response.preview.displayName}</dd>
              </div>
              <div className="os-od-preview-field">
                <dt className="os-od-dt">类型</dt>
                <dd className="os-od-dd">{previewView.item.kind === 'skill' ? 'Skill' : 'MCP'}</dd>
              </div>
              <div className="os-od-preview-field os-od-wide">
                <dt className="os-od-dt">版本原文（不伪造 semver）</dt>
                <dd className="os-od-dd">
                  <code className="os-od-code">{previewView.response.preview.version}</code>
                  {' · '}
                  {onlineVersionKindLabel(previewView.response.preview.versionKind)}
                </dd>
              </div>
              <div className="os-od-preview-field">
                <dt className="os-od-dt">来源状态（不误称安全）</dt>
                <dd className="os-od-dd">{onlineStatusLabel(previewView.response.preview.status)} · 风险未审查</dd>
              </div>
              <div className="os-od-preview-field">
                <dt className="os-od-dt">许可状态</dt>
                <dd className="os-od-dd">
                  {onlineLicenseLabel(previewView.response.preview.licenseStatus, previewView.response.preview.licenseLabel)}
                </dd>
              </div>
              <div className="os-od-preview-field">
                <dt className="os-od-dt">发布者命名空间</dt>
                <dd className="os-od-dd">{previewView.response.preview.publisher ?? '未提供（未核实）'}</dd>
              </div>
              <div className="os-od-preview-field">
                <dt className="os-od-dt">传输 / 协议标签</dt>
                <dd className="os-od-dd">{previewView.response.preview.transportLabels.join('、') || '未声明'}</dd>
              </div>
              <div className="os-od-preview-field os-od-wide">
                <dt className="os-od-dt">条目身份与来源 origin</dt>
                <dd className="os-od-dd">
                  entryKey=<code className="os-od-code">{previewView.response.entryKey}</code> · origin={previewView.response.origin}
                </dd>
              </div>
            </dl>
            <p className="os-od-text">描述（纯文本）：{previewView.response.preview.description || '（无描述）'}</p>
            <div className="os-od-text">
              声明与注意事项：
              {previewView.response.preview.notices.length === 0 ? (
                <span> 无额外声明（风险仍未审查）</span>
              ) : (
                <ul className="os-od-notices">
                  {previewView.response.preview.notices.map((text, index) => (
                    <li key={`${index}-${text.slice(0, 12)}`}>{text}</li>
                  ))}
                </ul>
              )}
            </div>
            <div className="os-od-meta-block">
              <span className="t3s-field-label">公开元数据原文（普通文本 pre，不渲染 HTML/Markdown）</span>
              <pre className="os-od-metadata-pre">{previewView.response.preview.metadataText}</pre>
            </div>
            <p className="os-od-muted">
              能力状态：未安装、未接入运行时；安装/下载/启用能力本期未开放（installAvailable 原文值：
              {String(previewView.response.preview.installAvailable)}，即使为 true 也不开放安装）。
            </p>
          </SettingsSubpanel>
        </div>
      )}

      {panelView === 'catalog' && (
      <>
      <div className="os-od-toolbar">
        <label className="t3s-field os-od-search">
          <span className="t3s-field-label">本机搜索（仅过滤已获取元数据）</span>
          <input
            type="search"
            className="t3s-input"
            aria-label="本机筛选在线公开目录"
            placeholder="仅本机过滤，不发送搜索词或外网请求"
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
        </label>
        <label className="t3s-field">
          <span className="t3s-field-label">类型</span>
          <select
            className="t3s-select"
            aria-label="按在线目录类型筛选"
            value={kindFilter}
            onChange={e => setKindFilter(e.target.value === 'skill' || e.target.value === 'mcp' ? e.target.value : '')}
          >
            <option value="">全部类型</option>
            <option value="skill">Skill</option>
            <option value="mcp">MCP</option>
          </select>
        </label>
        <div className="t3s-form-actions os-od-refresh-action">
          <button
            type="button"
            className="primary"
            aria-busy={refreshBusy}
            onClick={() => void handleRefresh()}
          >
            刷新公开目录
          </button>
        </div>
      </div>

      <SettingsSection
        title={`公开元数据（已取 ${items.length} 项 · 本机显示 ${visibleItems.length} 项）`}
        headerAction={
          <span className="os-od-muted">
            {dataMode === 'fixture' ? 'fixture 测试数据' : dataMode === 'public' ? '公开元数据（未审查风险）' : '尚未请求在线数据'}
          </span>
        }
      >
        <p className="t3s-row-status os-od-note">
          状态说明：active 仅为来源侧状态，不代表安全、已审核或已授权。Skill 版本为精确 Git 提交，MCP 版本为 registry 版本原文。
          {fetchedAt ? ` 抓取时间原文：${fetchedAt}` : ''}
        </p>
        {items.length === 0 ? (
          <SettingsEmpty
            inline
            title={refreshBusy ? '正在获取公开元数据…' : hasLoaded ? '当前已取目录为空' : '尚未获取公开目录（首次进入不会自动请求）'}
          />
        ) : visibleItems.length === 0 ? (
          <SettingsEmpty inline title="没有符合本机搜索条件的已获取条目" />
        ) : (
          visibleItems.map(item => (
            <SettingsRow
              key={item.entryKey}
              title={
                <>
                  <span>{item.displayName || item.name}</span>
                  <code>{item.name}</code>
                  <SettingsBadge>{item.kind === 'skill' ? 'Skill' : 'MCP'}</SettingsBadge>
                  <SettingsBadge tone={onlineStatusTone(item.status)}>{item.status}</SettingsBadge>
                  <SettingsBadge tone="warn">风险未审查</SettingsBadge>
                  {dataMode === 'fixture' && <SettingsBadge tone="warn">fixture 测试数据</SettingsBadge>}
                </>
              }
              status={
                <div className="os-od-row-status">
                  <div>
                    版本原文：<code className="os-od-code">{item.version}</code>（{onlineVersionKindLabel(item.versionKind)}）
                    {' · '}状态：{onlineStatusLabel(item.status)}
                  </div>
                  <div>
                    {onlineLicenseLabel(item.licenseStatus, item.licenseLabel)}
                    {' · '}发布者命名空间：{item.publisher ?? '未提供（未核实）'}
                  </div>
                  <div>描述：{item.description || '（无描述）'}</div>
                  {item.transportLabels.length > 0 && <div>传输/协议标签：{item.transportLabels.join('、')}</div>}
                </div>
              }
              control={
                <div className="t3s-item-actions os-od-row-actions">
                  <button
                    type="button"
                    disabled={previewBusyKey === item.entryKey}
                    aria-busy={previewBusyKey === item.entryKey}
                    aria-label={`审阅公开元数据 ${item.displayName || item.name}`}
                    onClick={() => void handleReview(item)}
                  >
                    审阅公开元数据
                  </button>
                  <button
                    type="button"
                    aria-label={
                      item.kind === 'skill'
                        ? `审阅安装包 ${item.displayName || item.name}`
                        : `审阅登记声明 ${item.displayName || item.name}`
                    }
                    onClick={() => handleOpenInstallReview(item)}
                  >
                    {item.kind === 'skill' ? '审阅安装包' : '审阅登记声明'}
                  </button>
                </div>
              }
            />
          ))
        )}
        <div className="os-od-pager">
          <button
            type="button"
            disabled={!nextToken || nextBusy || refreshBusy}
            aria-busy={nextBusy}
            onClick={() => void handleNext()}
          >
            加载下一页
          </button>
          <span className="os-od-muted">
            {nextToken
              ? '分页凭证由后端生成（不透明一次性 token），仅在点击后发送。'
              : '当前没有可用的下一页凭证（cursorToken 不由 URL 生成）。'}
          </span>
        </div>
      </SettingsSection>
      </>
      )}
    </div>
  )
}
