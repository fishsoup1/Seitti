import { useEffect, useMemo, useRef, useState } from 'react'
import {
  SettingSwitch,
  SettingsBadge,
  SettingsBanner,
  SettingsEmpty,
  SettingsRow,
  SettingsSection,
  SettingsSubpanel,
} from '../settings/SettingsPrimitives'
import {
  buildPreviewExpectation,
  defaultVersionOf,
  invokeMarket,
  marketErrorMessage,
  permissionsText,
  previewConfirmPayload,
  previewMutationAction,
  stateToken,
  validateEnabledReceipt,
  validateSubscriptionReceipt,
  validateUninstallReceipt,
  validateVersionMutationReceipt,
  verifyMarketPreviewResponse,
  type ExtensionInvokeHost,
  type MarketCatalogItem,
  type MarketInstalledResponse,
  type MarketInstalledRow,
  type MarketListResponse,
  type MarketPreview,
  type MarketPreviewResponse,
  type MarketSearchResponse,
  type PreviewExpectation,
} from './extension-market-front'
import './extension-market.css'
import { MarketLocalRuntimePanel } from './MarketLocalRuntimePanel'

export type ExtensionMarketPanelProps = {
  invokeHost?: ExtensionInvokeHost
}

type MarketTab = 'discover' | 'installed' | 'local'
type ErrorSource = 'none' | 'search' | 'refresh' | 'preview' | 'write'
type FilterState = { query: string; category: string; kind: string }

type PreviewEntry = {
  preview: MarketPreview
  hostGen: number
  evidenceEpoch: number
  filterEpoch: number
  key: string
  expectation: PreviewExpectation
}

type PreviewRequest = {
  seq: number
  key: string
  hostGen: number
  filterEpoch: number
  evidenceEpoch: number
  expectation: PreviewExpectation
}

type UninstallSnapshot = {
  id: string
  version: string
  digest: string
  currentState: string
  displayName: string
  hostGen: number
  evidenceEpoch: number
}

type WriteOwner = {
  seq: number
  hostGen: number
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/

function uniqueCategories(items: MarketCatalogItem[]): string[] {
  return Array.from(new Set(items.map(item => item.category).filter(Boolean))).sort((a, b) => a.localeCompare(b, 'zh-CN'))
}

function previewTargetKey(id: string, version: string, digest: string): string {
  return `${id}::${version}::${digest}`
}

function PreviewPanel({
  preview,
  busy,
  onConfirm,
  onCancel,
}: {
  preview: MarketPreview
  busy: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  const action = previewMutationAction(preview.action)
  const actionName = preview.action === 'downgrade' ? '回退' : preview.actionLabel
  return (
    <div role="dialog" aria-label="版本预览" className="os-em-preview">
      <SettingsSubpanel ariaLabel="版本预览详情" title={`版本预览：${preview.displayName}`}>
        <dl className="os-em-preview-grid">
          <div>
            <dt>中文名</dt>
            <dd>{preview.displayName}</dd>
          </div>
          <div>
            <dt>稳定 ID</dt>
            <dd>
              <code>{preview.id}</code>
            </dd>
          </div>
          <div>
            <dt>类型</dt>
            <dd>
              {preview.kindLabel}
              {preview.transportLabel ? ` · ${preview.transportLabel}` : ''}
            </dd>
          </div>
          <div>
            <dt>版本</dt>
            <dd>v{preview.version}</dd>
          </div>
          <div>
            <dt>分类</dt>
            <dd>{preview.category}</dd>
          </div>
          <div>
            <dt>来源</dt>
            <dd>{preview.source}</dd>
          </div>
          <div>
            <dt>许可证</dt>
            <dd>{preview.license}</dd>
          </div>
          <div className="os-em-preview-wide">
            <dt>内容指纹（sha256）</dt>
            <dd>
              <code>{preview.digest}</code>
            </dd>
          </div>
          <div>
            <dt>请求权限</dt>
            <dd>{permissionsText(preview.permissions?.requested)}</dd>
          </div>
          <div>
            <dt>声明权限</dt>
            <dd>{permissionsText(preview.permissions?.declared)}</dd>
          </div>
          <div className="os-em-preview-wide">
            <dt>权限说明</dt>
            <dd>{preview.permissions?.note ?? ''}</dd>
          </div>
          <div>
            <dt>当前状态</dt>
            <dd>
              {preview.current
                ? `已安装 v${preview.current.version}（${preview.current.enabledLabel || (preview.current.enabled ? '本地启用标记' : '本地禁用（默认）')}）`
                : '未安装'}
            </dd>
          </div>
          <div>
            <dt>确认操作</dt>
            <dd>{actionName}</dd>
          </div>
        </dl>
        {preview.notes && <p className="t3s-row-status">版本说明：{preview.notes}</p>}
        <div className="os-em-snapshot-block">
          <span className="t3s-field-label">
            内容快照（{preview.contentKind === 'skill-md' ? 'SKILL.md' : 'MCP 声明 JSON'}）
          </span>
          <pre className="os-em-snapshot">
            <code>{preview.snapshot}</code>
          </pre>
        </div>
        {!action && (
          <p className="t3s-row-status" role="status">
            {preview.action === 'blocked'
              ? '当前已安装记录无法与离线目录安全对应，仅提供只读预览，不开放确认写入。'
              : '当前已是所选版本，仅提供只读预览，不开放确认写入。'}
          </p>
        )}
        <div className="t3s-form-actions">
          <button type="button" disabled={busy} onClick={onCancel}>
            取消
          </button>
          <button type="button" className="primary" disabled={busy || !action} onClick={onConfirm}>
            {`确认${actionName}`}
          </button>
        </div>
      </SettingsSubpanel>
    </div>
  )
}

export function ExtensionMarketPanel({ invokeHost }: ExtensionMarketPanelProps) {
  const [tab, setTab] = useState<MarketTab>('discover')
  const [items, setItems] = useState<MarketCatalogItem[]>([])
  const [installed, setInstalled] = useState<MarketInstalledRow[]>([])
  const [subscriptions, setSubscriptions] = useState<string[]>([])
  const [categories, setCategories] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('')
  const [kind, setKind] = useState('')
  const [selectedVersions, setSelectedVersions] = useState<Record<string, string>>({})
  const [previewEntry, setPreviewEntry] = useState<PreviewEntry | null>(null)
  const [previewBusyKey, setPreviewBusyKey] = useState('')
  const [uninstallConfirm, setUninstallConfirm] = useState<UninstallSnapshot | null>(null)
  const [writeBusy, setWriteBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [searching, setSearching] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const invokeHostRef = useRef<ExtensionInvokeHost | undefined>(invokeHost)
  const renderHostRef = useRef<ExtensionInvokeHost | undefined>(invokeHost)
  const lastSearchHostRef = useRef<ExtensionInvokeHost | undefined>(invokeHost)
  const mountedRef = useRef(true)
  const hostGenRef = useRef(1)
  const evidenceEpochRef = useRef(1)
  const previewSeqRef = useRef(0)
  const filterEpochRef = useRef(0)
  const itemsSeqRef = useRef(0)
  const refreshSeqRef = useRef(0)
  const writeSeqRef = useRef(0)
  const filterReadyRef = useRef(false)
  const refreshingRef = useRef(false)
  const writeLockRef = useRef(false)
  const writeOwnerRef = useRef<WriteOwner | null>(null)
  const previewEntryRef = useRef<PreviewEntry | null>(null)
  const previewRequestRef = useRef<PreviewRequest | null>(null)
  const uninstallConfirmRef = useRef<UninstallSnapshot | null>(null)
  const selectedVersionsRef = useRef<Record<string, string>>({})
  const itemsRef = useRef<MarketCatalogItem[]>([])
  const installedRef = useRef<MarketInstalledRow[]>([])
  const subscriptionsRef = useRef<string[]>([])
  const filterRef = useRef<FilterState>({ query: '', category: '', kind: '' })
  const errorSourceRef = useRef<ErrorSource>('none')

  // Host replacement takes effect during render so no late callback from the old host can apply.
  if (renderHostRef.current !== invokeHost) {
    renderHostRef.current = invokeHost
    hostGenRef.current += 1
    evidenceEpochRef.current += 1
    previewSeqRef.current += 1
    refreshSeqRef.current += 1
    itemsSeqRef.current += 1
    previewEntryRef.current = null
    previewRequestRef.current = null
    uninstallConfirmRef.current = null
    writeOwnerRef.current = null
    writeLockRef.current = false
    refreshingRef.current = false
  }
  invokeHostRef.current = invokeHost

  const installedById = useMemo(() => new Map(installed.map(row => [row.id, row])), [installed])
  const subscribedSet = useMemo(() => new Set(subscriptions), [subscriptions])

  function updateRefreshing(value: boolean) {
    refreshingRef.current = value
    setRefreshing(value)
  }

  function showError(source: ErrorSource, message: string) {
    errorSourceRef.current = source
    setError(message)
  }

  function clearError() {
    errorSourceRef.current = 'none'
    setError('')
  }

  function commitItems(next: MarketCatalogItem[]) {
    itemsRef.current = next
    setItems(next)
  }

  function commitInstalled(next: MarketInstalledRow[]) {
    installedRef.current = next
    setInstalled(next)
  }

  function commitSubscriptions(next: string[]) {
    subscriptionsRef.current = next
    setSubscriptions(next)
  }

  function commitSelectedVersions(next: Record<string, string>) {
    selectedVersionsRef.current = next
    setSelectedVersions(next)
  }

  function invalidateAllEvidence() {
    evidenceEpochRef.current += 1
    previewSeqRef.current += 1
    previewEntryRef.current = null
    previewRequestRef.current = null
    uninstallConfirmRef.current = null
    setPreviewEntry(null)
    setPreviewBusyKey('')
    setUninstallConfirm(null)
  }

  function applyVersionDefaults(catalogItems: MarketCatalogItem[]) {
    const prev = selectedVersionsRef.current
    const next = { ...prev }
    let changed = false
    for (const item of catalogItems) {
      const versions = item.versions ?? []
      const current = next[item.id]
      if (!current || !versions.some(entry => entry.version === current)) {
        const fallback = defaultVersionOf(item)
        if (fallback && next[item.id] !== fallback) {
          next[item.id] = fallback
          changed = true
        }
      }
    }
    if (changed) commitSelectedVersions(next)
  }

  function reconcileUninstallConfirm(installedRows: MarketInstalledRow[]) {
    const snapshot = uninstallConfirmRef.current
    if (!snapshot || snapshot.hostGen !== hostGenRef.current) return
    const stillCurrent = installedRows.some(
      row =>
        row.id === snapshot.id &&
        row.version === snapshot.version &&
        row.digest === snapshot.digest &&
        (row.currentState || stateToken(row)) === snapshot.currentState,
    )
    if (!stillCurrent) {
      uninstallConfirmRef.current = null
      setUninstallConfirm(null)
    }
  }

  async function refreshAll(): Promise<string | null> {
    const host = invokeHostRef.current
    if (!host || !mountedRef.current) return null
    const hostGen = hostGenRef.current
    invalidateAllEvidence()
    const refreshSeq = ++refreshSeqRef.current
    const itemsSeq = ++itemsSeqRef.current
    const filterEpoch = filterEpochRef.current
    const filter: FilterState = { ...filterRef.current }
    setSearching(false)
    updateRefreshing(true)
    clearError()
    let refreshError: string | null = null
    const isCurrent = () => mountedRef.current && hostGenRef.current === hostGen && refreshSeqRef.current === refreshSeq
    try {
      const [listRes, installedRes] = await Promise.all([
        invokeMarket<MarketListResponse>(host, 'market_list'),
        invokeMarket<MarketInstalledResponse>(host, 'market_installed'),
      ])
      if (!isCurrent()) return null
      const catalogItems = Array.isArray(listRes.items) ? listRes.items : []
      const installedRows = Array.isArray(installedRes.installed)
        ? installedRes.installed
        : Array.isArray(listRes.installed)
          ? listRes.installed
          : []
      const subscriptionIds = Array.isArray(installedRes.subscriptions)
        ? installedRes.subscriptions
        : Array.isArray(listRes.subscriptions)
          ? listRes.subscriptions
          : []
      setCategories(uniqueCategories(catalogItems))
      commitInstalled(installedRows)
      commitSubscriptions(subscriptionIds)
      applyVersionDefaults(catalogItems)
      reconcileUninstallConfirm(installedRows)
      if (!isCurrent()) return null
      if (filterEpochRef.current !== filterEpoch || itemsSeqRef.current !== itemsSeq) {
        return null
      }
      if (filter.query.trim() || filter.category || filter.kind) {
        const searchRes = await invokeMarket<MarketSearchResponse>(host, 'market_search', {
          query: filter.query.trim(),
          category: filter.category,
          kind: filter.kind,
        })
        if (!isCurrent()) return null
        if (filterEpochRef.current !== filterEpoch || itemsSeqRef.current !== itemsSeq) {
          return null
        }
        commitItems(Array.isArray(searchRes.items) ? searchRes.items : [])
      } else {
        commitItems(catalogItems)
      }
    } catch (e) {
      refreshError = marketErrorMessage(e)
      if (
        isCurrent() &&
        filterEpochRef.current === filterEpoch &&
        itemsSeqRef.current === itemsSeq
      ) {
        showError('refresh', refreshError)
      }
    } finally {
      if (mountedRef.current && hostGenRef.current === hostGen && refreshSeqRef.current === refreshSeq) {
        refreshingRef.current = false
        setRefreshing(false)
      }
    }
    return refreshError
  }

  async function runFilterSearch(host: ExtensionInvokeHost, filter: FilterState) {
    if (!mountedRef.current) return
    const hostGen = hostGenRef.current
    const filterEpoch = filterEpochRef.current
    const seq = ++itemsSeqRef.current
    setSearching(true)
    try {
      const res = await invokeMarket<MarketSearchResponse>(host, 'market_search', {
        query: filter.query.trim(),
        category: filter.category,
        kind: filter.kind,
      })
      if (
        !mountedRef.current ||
        hostGenRef.current !== hostGen ||
        filterEpochRef.current !== filterEpoch ||
        itemsSeqRef.current !== seq
      ) {
        return
      }
      commitItems(Array.isArray(res.items) ? res.items : [])
      if (errorSourceRef.current === 'search') clearError()
    } catch (e) {
      if (
        !mountedRef.current ||
        hostGenRef.current !== hostGen ||
        filterEpochRef.current !== filterEpoch ||
        itemsSeqRef.current !== seq
      ) {
        return
      }
      showError('search', marketErrorMessage(e))
    } finally {
      if (mountedRef.current && hostGenRef.current === hostGen && itemsSeqRef.current === seq) {
        setSearching(false)
      }
    }
  }

  function beginWrite(): WriteOwner | null {
    if (!invokeHostRef.current || writeLockRef.current || writeOwnerRef.current) return null
    const owner: WriteOwner = { seq: ++writeSeqRef.current, hostGen: hostGenRef.current }
    writeLockRef.current = true
    writeOwnerRef.current = owner
    setWriteBusy(true)
    invalidateAllEvidence()
    refreshSeqRef.current += 1
    updateRefreshing(false)
    clearError()
    setNotice('')
    return owner
  }

  function isWriteOwner(owner: WriteOwner): boolean {
    return (
      mountedRef.current &&
      hostGenRef.current === owner.hostGen &&
      writeOwnerRef.current === owner
    )
  }

  function releaseWrite(owner: WriteOwner) {
    if (writeOwnerRef.current !== owner) return
    writeOwnerRef.current = null
    writeLockRef.current = false
    if (mountedRef.current && hostGenRef.current === owner.hostGen) setWriteBusy(false)
  }

  async function handleWriteFailure(message: string, owner: WriteOwner) {
    if (!isWriteOwner(owner)) return
    const refreshError = await refreshAll()
    if (!isWriteOwner(owner)) return
    showError('write', refreshError ? `${message}；状态核对刷新失败：${refreshError}` : message)
  }

  async function openPreview(item: MarketCatalogItem) {
    const host = invokeHostRef.current
    if (!host || !mountedRef.current) return
    if (writeLockRef.current || refreshingRef.current || tab !== 'discover') return
    const versionStr = selectedVersionsRef.current[item.id] ?? defaultVersionOf(item)
    const rawVersion = (item.versions ?? []).find(entry => entry.version === versionStr)
    let expectation: PreviewExpectation
    try {
      expectation = buildPreviewExpectation(item, rawVersion)
    } catch (e) {
      invalidateAllEvidence()
      showError('preview', `无法预览：${marketErrorMessage(e)}`)
      return
    }
    const key = previewTargetKey(
      expectation.item.id,
      expectation.version.version,
      expectation.version.digest,
    )
    const hostGen = hostGenRef.current
    const filterEpoch = filterEpochRef.current
    const existing = previewRequestRef.current
    if (
      existing &&
      existing.key === key &&
      existing.hostGen === hostGen &&
      existing.filterEpoch === filterEpoch &&
      existing.evidenceEpoch === evidenceEpochRef.current
    ) {
      return
    }
    invalidateAllEvidence()
    const evidenceEpoch = evidenceEpochRef.current
    const seq = ++previewSeqRef.current
    const request: PreviewRequest = {
      seq,
      key,
      hostGen,
      filterEpoch,
      evidenceEpoch,
      expectation,
    }
    previewRequestRef.current = request
    setPreviewBusyKey(key)
    clearError()
    setNotice('')
    try {
      const res = await invokeMarket<MarketPreviewResponse>(host, 'market_preview', {
        id: expectation.item.id,
        version: expectation.version.version,
      })
      const verified = await verifyMarketPreviewResponse(res, expectation)
      const current = previewRequestRef.current
      if (
        !mountedRef.current ||
        hostGenRef.current !== hostGen ||
        previewSeqRef.current !== seq ||
        !current ||
        current.seq !== seq ||
        filterEpochRef.current !== filterEpoch ||
        evidenceEpochRef.current !== evidenceEpoch
      ) {
        return
      }
      const entry: PreviewEntry = {
        preview: verified,
        hostGen,
        evidenceEpoch,
        filterEpoch,
        key,
        expectation,
      }
      previewEntryRef.current = entry
      setPreviewEntry(entry)
      previewRequestRef.current = null
      setPreviewBusyKey('')
    } catch (e) {
      const current = previewRequestRef.current
      if (
        !mountedRef.current ||
        hostGenRef.current !== hostGen ||
        previewSeqRef.current !== seq ||
        !current ||
        current.seq !== seq ||
        filterEpochRef.current !== filterEpoch ||
        evidenceEpochRef.current !== evidenceEpoch
      ) {
        return
      }
      previewRequestRef.current = null
      previewEntryRef.current = null
      setPreviewEntry(null)
      setPreviewBusyKey('')
      showError('preview', marketErrorMessage(e))
    }
  }

  function cancelPreview() {
    if (writeLockRef.current) return
    invalidateAllEvidence()
    if (errorSourceRef.current === 'preview') clearError()
  }

  function changeTab(nextTab: MarketTab) {
    if (nextTab === tab) return
    invalidateAllEvidence()
    if (errorSourceRef.current === 'preview') clearError()
    setTab(nextTab)
  }

  function changeSelectedVersion(item: MarketCatalogItem, nextVersion: string) {
    if (writeLockRef.current) return
    const current = selectedVersionsRef.current[item.id] ?? defaultVersionOf(item)
    if (current === nextVersion) return
    commitSelectedVersions({ ...selectedVersionsRef.current, [item.id]: nextVersion })
    invalidateAllEvidence()
    if (errorSourceRef.current === 'preview') clearError()
  }

  function changeFilter(patch: Partial<FilterState>) {
    const next: FilterState = { ...filterRef.current, ...patch }
    filterRef.current = next
    filterEpochRef.current += 1
    itemsSeqRef.current += 1
    invalidateAllEvidence()
    setSearching(false)
    clearError()
    setQuery(next.query)
    setCategory(next.category)
    setKind(next.kind)
  }

  async function confirmPreview() {
    const host = invokeHostRef.current
    if (!host || writeLockRef.current) return
    const entry = previewEntryRef.current
    if (!entry) return
    const preview = entry.preview
    const action = preview.action
    if (action !== 'install' && action !== 'upgrade' && action !== 'downgrade') return
    const actionName = previewMutationAction(action)
    if (!actionName) return
    if (
      !mountedRef.current ||
      entry.hostGen !== hostGenRef.current ||
      entry.evidenceEpoch !== evidenceEpochRef.current ||
      entry.filterEpoch !== filterEpochRef.current ||
      tab !== 'discover'
    ) {
      invalidateAllEvidence()
      showError('preview', '预览证据已失效，请重新预览后再确认')
      return
    }
    const currentItem = itemsRef.current.find(item => item.id === preview.id)
    const selectedVersion = selectedVersionsRef.current[preview.id] ?? (currentItem ? defaultVersionOf(currentItem) : '')
    if (
      !currentItem ||
      selectedVersion !== preview.version ||
      preview.version !== entry.expectation.version.version ||
      preview.digest !== entry.expectation.version.digest
    ) {
      invalidateAllEvidence()
      showError('preview', '所选版本已变化，旧预览已失效，请重新预览')
      return
    }
    const latestInstalled = installedRef.current.find(row => row.id === preview.id) ?? null
    if (preview.current === null) {
      if (latestInstalled !== null) {
        invalidateAllEvidence()
        showError('preview', '本机状态已变化，旧预览已失效，请刷新后重新预览')
        return
      }
    } else if (
      !latestInstalled ||
      latestInstalled.version !== preview.current.version ||
      latestInstalled.digest !== preview.current.digest ||
      latestInstalled.enabled !== preview.current.enabled ||
      (latestInstalled.currentState || stateToken(latestInstalled)) !== preview.currentState
    ) {
      invalidateAllEvidence()
      showError('preview', '本机状态已变化，旧预览已失效，请刷新后重新预览')
      return
    }
    const payload = previewConfirmPayload(preview)
    if (
      payload.id !== entry.expectation.item.id ||
      payload.version !== entry.expectation.version.version ||
      payload.digest !== entry.expectation.version.digest ||
      payload.expectedState !== preview.currentState ||
      payload.previewToken !== preview.previewToken ||
      payload.confirmed !== true
    ) {
      invalidateAllEvidence()
      showError('preview', '预览确认参数与已核验证据不一致，已拒绝')
      return
    }
    const expectedEnabled = action === 'install' ? false : preview.current?.enabled === true
    const owner = beginWrite()
    if (!owner) return
    try {
      let res: unknown
      try {
        res = await invokeMarket(host, actionName, payload)
      } catch (e) {
        await handleWriteFailure(marketErrorMessage(e), owner)
        return
      }
      if (!isWriteOwner(owner)) return
      try {
        validateVersionMutationReceipt(res, {
          action,
          id: preview.id,
          version: preview.version,
          digest: preview.digest,
          kind: preview.kind,
          enabled: expectedEnabled,
        })
      } catch (e) {
        await handleWriteFailure(`写入回执异常：${marketErrorMessage(e)}`, owner)
        return
      }
      if (!isWriteOwner(owner)) return
      const label = preview.actionLabel
      const suffix =
        action === 'install'
          ? '本机快照，默认本地禁用，未接入运行时'
          : '本机快照，仅本机标记，未接入运行时'
      setNotice(`已${label}「${preview.displayName}」${preview.version}（${suffix}）`)
      const refreshError = await refreshAll()
      if (isWriteOwner(owner) && refreshError) {
        showError('write', `已提交「${preview.displayName}」变更，但重新读取本机状态失败：${refreshError}`)
      }
    } finally {
      releaseWrite(owner)
    }
  }

  async function toggleSubscription(item: MarketCatalogItem) {
    const host = invokeHostRef.current
    if (!host || writeLockRef.current) return
    if (typeof item?.id !== 'string' || item.id.length === 0) {
      showError('write', '目录项信息异常，无法更新订阅')
      return
    }
    const next = !subscriptionsRef.current.includes(item.id)
    const owner = beginWrite()
    if (!owner) return
    try {
      let res: unknown
      try {
        res = await invokeMarket(host, 'market_set_subscription', {
          id: item.id,
          subscribed: next,
          confirmed: true,
        })
      } catch (e) {
        await handleWriteFailure(marketErrorMessage(e), owner)
        return
      }
      if (!isWriteOwner(owner)) return
      try {
        validateSubscriptionReceipt(res, { id: item.id, subscribed: next })
      } catch (e) {
        await handleWriteFailure(`写入回执异常：${marketErrorMessage(e)}`, owner)
        return
      }
      if (!isWriteOwner(owner)) return
      setNotice(next ? `已订阅「${item.displayName}」（仅本机关注）` : `已取消订阅「${item.displayName}」`)
      const refreshError = await refreshAll()
      if (isWriteOwner(owner) && refreshError) {
        showError('write', `订阅变更已提交，但重新读取本机状态失败：${refreshError}`)
      }
    } finally {
      releaseWrite(owner)
    }
  }

  async function changeEnabled(row: MarketInstalledRow, enabled: boolean) {
    const host = invokeHostRef.current
    if (!host || writeLockRef.current) return
    const computedState = stateToken(row)
    const expectedState = row.currentState || computedState
    if (
      typeof row.id !== 'string' ||
      row.id.length === 0 ||
      typeof row.version !== 'string' ||
      row.version.length === 0 ||
      !SHA256_HEX_PATTERN.test(row.digest) ||
      (row.currentState && row.currentState !== computedState)
    ) {
      showError('write', '已安装记录信息异常，请刷新后重试')
      return
    }
    const latest = installedRef.current.find(entry => entry.id === row.id)
    if (
      !latest ||
      latest.version !== row.version ||
      latest.digest !== row.digest ||
      (latest.currentState || stateToken(latest)) !== expectedState
    ) {
      showError('write', '本机安装状态已变化，请刷新后重试')
      return
    }
    const owner = beginWrite()
    if (!owner) return
    try {
      let res: unknown
      try {
        res = await invokeMarket(host, 'market_set_enabled', {
          id: row.id,
          enabled,
          expectedState,
          confirmed: true,
        })
      } catch (e) {
        await handleWriteFailure(marketErrorMessage(e), owner)
        return
      }
      if (!isWriteOwner(owner)) return
      try {
        validateEnabledReceipt(res, {
          id: row.id,
          version: row.version,
          digest: row.digest,
          kind: row.kind,
          enabled,
        })
      } catch (e) {
        await handleWriteFailure(`写入回执异常：${marketErrorMessage(e)}`, owner)
        return
      }
      if (!isWriteOwner(owner)) return
      setNotice(
        enabled
          ? `已将「${row.displayName}」标记为本机启用（仅本机状态标记，不代表 AI 或工具调用授权，未接入运行时）`
          : `已禁用「${row.displayName}」本机状态（仅本地记录，未接入运行时）`,
      )
      const refreshError = await refreshAll()
      if (isWriteOwner(owner) && refreshError) {
        showError('write', `启停状态已提交，但重新读取本机状态失败：${refreshError}`)
      }
    } finally {
      releaseWrite(owner)
    }
  }

  function askUninstall(row: MarketInstalledRow) {
    if (!invokeHostRef.current || writeLockRef.current) return
    const computedState = stateToken(row)
    const expectedState = row.currentState || computedState
    if (
      typeof row.id !== 'string' ||
      row.id.length === 0 ||
      typeof row.version !== 'string' ||
      row.version.length === 0 ||
      !SHA256_HEX_PATTERN.test(row.digest) ||
      (row.currentState && row.currentState !== computedState)
    ) {
      showError('write', '已安装记录信息异常，请刷新后重试')
      return
    }
    const latest = installedRef.current.find(entry => entry.id === row.id)
    if (
      !latest ||
      latest.version !== row.version ||
      latest.digest !== row.digest ||
      (latest.currentState || stateToken(latest)) !== expectedState
    ) {
      showError('write', '本机安装状态已变化，请刷新后重试')
      return
    }
    invalidateAllEvidence()
    const snapshot: UninstallSnapshot = {
      id: row.id,
      version: row.version,
      digest: row.digest,
      currentState: expectedState,
      displayName: row.displayName,
      hostGen: hostGenRef.current,
      evidenceEpoch: evidenceEpochRef.current,
    }
    uninstallConfirmRef.current = snapshot
    setUninstallConfirm(snapshot)
  }

  function cancelUninstall() {
    if (writeLockRef.current) return
    invalidateAllEvidence()
  }

  async function confirmUninstall() {
    const host = invokeHostRef.current
    if (!host || writeLockRef.current) return
    const snapshot = uninstallConfirmRef.current
    if (
      !snapshot ||
      snapshot.hostGen !== hostGenRef.current ||
      snapshot.evidenceEpoch !== evidenceEpochRef.current
    ) {
      uninstallConfirmRef.current = null
      setUninstallConfirm(null)
      showError('write', '卸载确认已失效，请重新点击卸载并确认')
      return
    }
    const latest = installedRef.current.find(entry => entry.id === snapshot.id)
    if (
      !latest ||
      latest.version !== snapshot.version ||
      latest.digest !== snapshot.digest ||
      (latest.currentState || stateToken(latest)) !== snapshot.currentState
    ) {
      invalidateAllEvidence()
      showError('write', '本机安装状态已变化，旧卸载确认已失效，请刷新后重新确认')
      return
    }
    const owner = beginWrite()
    if (!owner) return
    try {
      let res: unknown
      try {
        res = await invokeMarket(host, 'market_uninstall', {
          id: snapshot.id,
          expectedState: snapshot.currentState,
          confirmed: true,
        })
      } catch (e) {
        await handleWriteFailure(marketErrorMessage(e), owner)
        return
      }
      if (!isWriteOwner(owner)) return
      try {
        validateUninstallReceipt(res, { id: snapshot.id })
      } catch (e) {
        await handleWriteFailure(`写入回执异常：${marketErrorMessage(e)}`, owner)
        return
      }
      if (!isWriteOwner(owner)) return
      setNotice(`已卸载「${snapshot.displayName}」（仅清除本机市场记录与关注状态）`)
      const refreshError = await refreshAll()
      if (isWriteOwner(owner) && refreshError) {
        showError('write', `卸载已提交，但重新读取本机状态失败：${refreshError}`)
      }
    } finally {
      releaseWrite(owner)
    }
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      hostGenRef.current += 1
      evidenceEpochRef.current += 1
      previewSeqRef.current += 1
      filterEpochRef.current += 1
      refreshSeqRef.current += 1
      itemsSeqRef.current += 1
      previewEntryRef.current = null
      previewRequestRef.current = null
      uninstallConfirmRef.current = null
      writeOwnerRef.current = null
      writeLockRef.current = false
      refreshingRef.current = false
    }
  }, [])

  useEffect(() => {
    itemsRef.current = []
    setItems([])
    installedRef.current = []
    setInstalled([])
    subscriptionsRef.current = []
    setSubscriptions([])
    setCategories([])
    selectedVersionsRef.current = {}
    setSelectedVersions({})
    previewEntryRef.current = null
    setPreviewEntry(null)
    previewRequestRef.current = null
    setPreviewBusyKey('')
    uninstallConfirmRef.current = null
    setUninstallConfirm(null)
    writeOwnerRef.current = null
    writeLockRef.current = false
    setWriteBusy(false)
    refreshingRef.current = false
    setRefreshing(false)
    setSearching(false)
    clearError()
    setNotice('')
    if (!invokeHost) return
    void refreshAll()
  }, [invokeHost])

  useEffect(() => {
    if (!invokeHost) return
    if (lastSearchHostRef.current !== invokeHost) {
      lastSearchHostRef.current = invokeHost
      filterReadyRef.current = true
      return
    }
    if (!filterReadyRef.current) {
      filterReadyRef.current = true
      return
    }
    void runFilterSearch(invokeHost, { ...filterRef.current })
  }, [invokeHost, query, category, kind])

  if (!invokeHost) {
    return (
      <div className="t3s-stack" aria-label="扩展市场（离线）">
        <SettingsEmpty inline title="扩展市场需连接 Tauri 桌面宿主后生效" />
      </div>
    )
  }

  const activePreviewEntry =
    previewEntry &&
    previewEntry.hostGen === hostGenRef.current &&
    previewEntry.evidenceEpoch === evidenceEpochRef.current &&
    previewEntry.filterEpoch === filterEpochRef.current
      ? previewEntry
      : null
  const activeUninstall =
    uninstallConfirm &&
    uninstallConfirm.hostGen === hostGenRef.current &&
    uninstallConfirm.evidenceEpoch === evidenceEpochRef.current
      ? uninstallConfirm
      : null

  return (
    <div className="t3s-stack os-em-panel" aria-label="扩展市场（离线）">
      <div className="os-em-head">
        <div className="t3s-segmented" role="tablist" aria-label="扩展市场视图">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'discover'}
            onClick={() => changeTab('discover')}
          >
            发现
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'installed'}
            onClick={() => changeTab('installed')}
          >
            已安装（{installed.length}）
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'local'}
            onClick={() => changeTab('local')}
          >
            本机使用
          </button>
        </div>
        <span className="os-em-note">离线内置目录（非在线市场）</span>
      </div>

      {error && (
        <SettingsBanner tone="bad" role="alert">
          {error}
        </SettingsBanner>
      )}
      {notice && (
        <SettingsBanner tone="ok" role="status">
          {notice}
        </SettingsBanner>
      )}

      {activePreviewEntry && (
        <PreviewPanel
          preview={activePreviewEntry.preview}
          busy={writeBusy}
          onConfirm={() => void confirmPreview()}
          onCancel={cancelPreview}
        />
      )}

      {tab === 'local' ? (
        <MarketLocalRuntimePanel invokeHost={invokeHost} />
      ) : tab === 'discover' ? (
        <>
          <div className="os-em-toolbar">
            <label className="t3s-field os-em-search-field">
              <span className="t3s-field-label">搜索</span>
              <input
                type="search"
                className="t3s-input"
                aria-label="搜索离线扩展"
                placeholder="名称、ID 或用途"
                value={query}
                onChange={e => changeFilter({ query: e.target.value })}
              />
            </label>
            <label className="t3s-field">
              <span className="t3s-field-label">分类</span>
              <select
                className="t3s-select"
                aria-label="按分类筛选"
                value={category}
                onChange={e => changeFilter({ category: e.target.value })}
              >
                <option value="">全部分类</option>
                {categories.map(name => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label className="t3s-field">
              <span className="t3s-field-label">类型</span>
              <select
                className="t3s-select"
                aria-label="按类型筛选"
                value={kind}
                onChange={e => changeFilter({ kind: e.target.value })}
              >
                <option value="">全部类型</option>
                <option value="skill">技能</option>
                <option value="mcp">MCP 声明</option>
              </select>
            </label>
          </div>

          <SettingsSection
            title={`发现（离线内置 ${items.length} 项）`}
            headerAction={
              <button type="button" disabled={refreshing} onClick={() => void refreshAll()}>
                刷新
              </button>
            }
          >
            {items.length === 0 ? (
              <SettingsEmpty
                inline
                title={refreshing ? '正在读取离线目录…' : searching ? '正在搜索离线扩展…' : '没有匹配的离线扩展'}
              />
            ) : (
              items.map(item => {
                const inst = installedById.get(item.id)
                const selected = selectedVersions[item.id] ?? defaultVersionOf(item)
                const selectedMeta = item.versions.find(entry => entry.version === selected)
                const subscribed = subscribedSet.has(item.id)
                const targetKey = selectedMeta
                  ? previewTargetKey(item.id, selectedMeta.version, selectedMeta.digest)
                  : ''
                const previewBusy = previewBusyKey !== '' && previewBusyKey === targetKey
                return (
                  <SettingsRow
                    key={item.id}
                    title={
                      <>
                        <span>{item.displayName}</span>
                        <code>{item.id}</code>
                        <SettingsBadge>{item.kindLabel}</SettingsBadge>
                        <SettingsBadge>{item.category}</SettingsBadge>
                        {inst && <SettingsBadge tone="ok">本机已安装 v{inst.version}</SettingsBadge>}
                      </>
                    }
                    status={
                      <>
                        {item.summary} · 来源：{item.source} · 许可证：{item.license}
                        {item.transportLabel ? ` · ${item.transportLabel}` : ''}
                        {selectedMeta ? ` · 已选 v${selectedMeta.version}：${selectedMeta.notes}` : ''}
                      </>
                    }
                    control={
                      <div className="t3s-item-actions os-em-row-actions">
                        <select
                          className="t3s-select"
                          aria-label={`选择 ${item.displayName} 版本`}
                          value={selected}
                          disabled={writeBusy}
                          onChange={e => changeSelectedVersion(item, e.target.value)}
                        >
                          {item.versions.map(entry => (
                            <option key={entry.version} value={entry.version}>
                              v{entry.version}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          disabled={writeBusy || refreshing || !selectedMeta || previewBusy}
                          aria-label={`预览 ${item.displayName}`}
                          onClick={() => void openPreview(item)}
                        >
                          预览
                        </button>
                        <button
                          type="button"
                          className={subscribed ? 'quiet' : undefined}
                          disabled={writeBusy}
                          aria-label={subscribed ? `取消订阅 ${item.displayName}` : `订阅 ${item.displayName}`}
                          onClick={() => void toggleSubscription(item)}
                        >
                          {subscribed ? '取消订阅' : '订阅'}
                        </button>
                      </div>
                    }
                  />
                )
              })
            )}
          </SettingsSection>
        </>
      ) : (
        <SettingsSection
          title={`已安装（本机 ${installed.length} 项）`}
          headerAction={
            <button type="button" disabled={refreshing} onClick={() => void refreshAll()}>
              刷新
            </button>
          }
        >
          <p className="t3s-row-status os-em-installed-note">
            本机已安装 · 未接入运行时；安装默认本地禁用。启用/禁用仅记录本地引用状态标记，不执行内容、不注入 AI、不授予 AI 或工具调用权限，也不代表工具调用授权。卸载仅清除本机市场记录。
          </p>
          {installed.length === 0 ? (
            <SettingsEmpty inline title="尚未安装本机扩展" />
          ) : (
            installed.map(row => {
              const subscribed = subscribedSet.has(row.id) || row.subscribed
              const rowState = row.currentState || stateToken(row)
              const confirming =
                activeUninstall !== null &&
                activeUninstall.id === row.id &&
                activeUninstall.version === row.version &&
                activeUninstall.digest === row.digest &&
                activeUninstall.currentState === rowState
              return (
                <SettingsRow
                  key={row.id}
                  title={
                    <>
                      <span>{row.displayName}</span>
                      <code>{row.id}</code>
                      <SettingsBadge>v{row.version}</SettingsBadge>
                      <SettingsBadge tone={row.enabled ? 'ok' : 'neutral'} dot>
                        {row.enabledLabel || (row.enabled ? '本地启用标记' : '本地禁用（默认）')}
                      </SettingsBadge>
                      {subscribed && <SettingsBadge tone="brand">已订阅（仅本机关注）</SettingsBadge>}
                    </>
                  }
                  status={
                    `${row.kindLabel} · 本机已安装 · 未接入运行时 · 内容指纹：${row.digest.slice(0, 16)}… · ` +
                    (row.enabled
                      ? '本地启用（仅本机状态标记，不代表 AI 或工具调用授权）'
                      : '本地禁用（默认，未接入运行时）')
                  }
                  control={
                    <div className="t3s-item-actions">
                      <SettingSwitch
                        checked={row.enabled}
                        disabled={writeBusy}
                        label={`本地启用状态：${row.displayName}`}
                        onToggle={next => void changeEnabled(row, next)}
                      />
                      {confirming ? (
                        <>
                          <button
                            type="button"
                            className="stop"
                            disabled={writeBusy}
                            onClick={() => void confirmUninstall()}
                          >
                            确认卸载
                          </button>
                          <button
                            type="button"
                            className="quiet"
                            disabled={writeBusy}
                            onClick={cancelUninstall}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="stop"
                          disabled={writeBusy}
                          onClick={() => askUninstall(row)}
                        >
                          卸载
                        </button>
                      )}
                    </div>
                  }
                />
              )
            })
          )}
        </SettingsSection>
      )}
    </div>
  )
}