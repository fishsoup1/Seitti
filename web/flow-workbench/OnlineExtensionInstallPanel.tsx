import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '../primitives'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsEmpty,
  SettingsRow,
  SettingsSection,
  SettingsSubpanel,
} from '../settings/SettingsPrimitives'
import { ONLINE_ORIGINS } from './online-extension-discovery-front'
import type { OnlineSource } from './online-extension-discovery-front'
import type {
  ExtensionInvokeHost,
  OnlinePackageDeclaration,
  OnlinePackageFile,
  OnlinePackageReadResponse,
  OnlinePackageTarget,
  OnlineStoredPackage,
  PreparedOnlinePackage,
} from './online-extension-install-front'
import {
  assessOnlinePackageReview,
  confirmOnlinePackageReview,
  isOnlinePackageReviewExpired,
  isSameOnlineStoredPackageSnapshot,
  listOnlinePackages,
  onlinePackageErrorMessage,
  onlinePackageLicenseStatusLabel,
  onlinePackageSourceLabel,
  onlineStoredPackageStatusLabel,
  prepareOnlinePackageReview,
  readOnlinePackage,
  removeOnlinePackage,
  revokeOnlinePackageReview,
} from './online-extension-install-front'
import './online-extension-install.css'

export type OnlineExtensionInstallPanelProps = {
  invokeHost?: ExtensionInvokeHost
  target?: OnlinePackageTarget | null
  initialView?: 'review' | 'records'
  onClose?: () => void
}

type InstallView = 'review' | 'records'

function PackageFileList({ files }: { files: OnlinePackageFile[] }) {
  if (files.length === 0) {
    return <p className="os-oi-note">文件清单为空（MCP 登记声明不下载任何文件或程序；Skill 无文件不可安装）。</p>
  }
  return (
    <div className="os-oi-file-list">
      {files.map((file, index) => (
        <div key={`${index}:${file.path}`} className="os-oi-file" data-path={file.path}>
          <div className="os-oi-file-meta">
            <code className="os-oi-code">{file.path}</code>
            <span>大小 {file.size} B</span>
            <span>
              SHA256：<code className="os-oi-code">{file.sha256}</code>
            </span>
          </div>
          <pre className="os-oi-pre">{file.text}</pre>
        </div>
      ))}
    </div>
  )
}

function DeclarationSummary({ declaration }: { declaration: OnlinePackageDeclaration }) {
  return (
    <dl className="os-oi-grid">
      <div className="os-oi-field">
        <dt className="os-oi-dt">声明名称 declaration.name</dt>
        <dd className="os-oi-dd"><code className="os-oi-code">{declaration.name}</code></dd>
      </div>
      <div className="os-oi-field">
        <dt className="os-oi-dt">声明版本 declaration.version</dt>
        <dd className="os-oi-dd"><code className="os-oi-code">{declaration.version}</code></dd>
      </div>
      <div className="os-oi-field">
        <dt className="os-oi-dt">声明状态 declaration.status</dt>
        <dd className="os-oi-dd">
          <code className="os-oi-code">{declaration.status}</code>
          {declaration.status !== 'active' ? '（非 active，禁止登记）' : '（来源 active 状态，非安全认证）'}
        </dd>
      </div>
      <div className="os-oi-field">
        <dt className="os-oi-dt">传输标签 transportLabels</dt>
        <dd className="os-oi-dd">{declaration.transportLabels.join('、') || '未声明'}</dd>
      </div>
      <div className="os-oi-field">
        <dt className="os-oi-dt">发布者 publisher</dt>
        <dd className="os-oi-dd">{declaration.publisher ?? '未提供（未核实）'}</dd>
      </div>
      <div className="os-oi-field os-oi-wide">
        <dt className="os-oi-dt">声明描述（纯文本 pre）</dt>
        <dd className="os-oi-dd">
          <pre className="os-oi-pre">{declaration.description || '（无描述）'}</pre>
        </dd>
      </div>
    </dl>
  )
}

export function OnlineExtensionInstallPanel({
  invokeHost,
  target = null,
  initialView,
  onClose,
}: OnlineExtensionInstallPanelProps) {
  const resolvedInitialView: InstallView = initialView ?? (target ? 'review' : 'records')
  const [view, setView] = useState<InstallView>(resolvedInitialView)

  const [prepareBusy, setPrepareBusy] = useState(false)
  const [confirmBusy, setConfirmBusy] = useState(false)
  const [reviewEntry, setReviewEntry] = useState<PreparedOnlinePackage | null>(null)
  const [successRecord, setSuccessRecord] = useState<OnlineStoredPackage | null>(null)
  const [reviewError, setReviewError] = useState('')
  const [reviewNotice, setReviewNotice] = useState('')

  const [records, setRecords] = useState<OnlineStoredPackage[]>([])
  const [recordsLoaded, setRecordsLoaded] = useState(false)
  const [recordsVerified, setRecordsVerified] = useState(false)
  const [recordsBusy, setRecordsBusy] = useState(false)
  const [recordsError, setRecordsError] = useState('')
  const [recordsNotice, setRecordsNotice] = useState('')
  const [recordsNoticeTone, setRecordsNoticeTone] = useState<'ok' | 'info' | 'warn'>('ok')
  const [readBusyId, setReadBusyId] = useState('')
  const [readDetail, setReadDetail] = useState<OnlinePackageReadResponse | null>(null)
  const [readError, setReadError] = useState('')
  const [removeTarget, setRemoveTarget] = useState<OnlineStoredPackage | null>(null)
  const [removeBusy, setRemoveBusy] = useState(false)

  const mountedRef = useRef(true)
  const generationRef = useRef(0)
  const reviewSeqRef = useRef(0)
  const listSeqRef = useRef(0)
  const readSeqRef = useRef(0)
  const removeSeqRef = useRef(0)
  const confirmLockRef = useRef(false)
  const removeLockRef = useRef<symbol | null>(null)
  const reviewEntryRef = useRef<PreparedOnlinePackage | null>(null)
  const invokeHostRef = useRef<ExtensionInvokeHost | undefined>(invokeHost)
  const consumedTokensRef = useRef<Set<string>>(new Set())
  const revokedTokensRef = useRef<Set<string>>(new Set())
  const initialLoadDoneRef = useRef(false)
  const loadRecordsListRef = useRef<() => Promise<void>>(async () => {})
  const prevTargetKeyRef = useRef('')
  const prevHostRef = useRef<ExtensionInvokeHost | undefined>(invokeHost)
  const recordsRef = useRef<OnlineStoredPackage[]>([])
  const recordsVerifiedRef = useRef(false)
  const readPendingRef = useRef(false)
  const readPendingItemRef = useRef<OnlineStoredPackage | null>(null)
  const readDetailRef = useRef<OnlinePackageReadResponse | null>(null)
  const removeTargetRef = useRef<OnlineStoredPackage | null>(null)
  const pendingReloadRef = useRef(false)
  const viewRef = useRef<InstallView>(resolvedInitialView)

  invokeHostRef.current = invokeHost
  viewRef.current = view
  const targetKey = target
    ? `${target.source}\n${target.catalogToken}\n${target.entryKey}\n${target.version}\n${target.kind}`
    : ''

  useEffect(() => {
    invokeHostRef.current = invokeHost
  }, [invokeHost])

  function bestEffortRevoke(source: OnlineSource, token: string): Promise<boolean | null> {
    const host = invokeHostRef.current
    if (!host || consumedTokensRef.current.has(token) || revokedTokensRef.current.has(token)) {
      return Promise.resolve(null)
    }
    revokedTokensRef.current.add(token)
    return revokeOnlinePackageReview(host, source, token)
      .then(res => res.revoked)
      .catch(() => null)
  }

  function clearReviewLocal(revokeUnconsumed: boolean): Promise<boolean | null> {
    const prev = reviewEntryRef.current
    reviewEntryRef.current = null
    setReviewEntry(null)
    if (revokeUnconsumed && prev?.response.review.reviewToken) {
      return bestEffortRevoke(prev.response.source, prev.response.review.reviewToken)
    }
    return Promise.resolve(null)
  }

  function discardPendingRead(): void {
    readSeqRef.current += 1
    readPendingRef.current = false
    readPendingItemRef.current = null
    if (mountedRef.current) setReadBusyId('')
  }

  function reconcileRecordsEvidence(items: OnlineStoredPackage[]): void {
    const detail = readDetailRef.current
    if (detail) {
      const latest = items.find(item => item.id === detail.record.id)
      if (!latest || !isSameOnlineStoredPackageSnapshot(latest, detail.record)) {
        readDetailRef.current = null
        setReadDetail(null)
        setReadError('本机记录列表已更新：原查看记录不存在或快照不一致，已关闭旧详情；请从最新列表重新选择。')
      }
    }
    const target = removeTargetRef.current
    if (target) {
      const latest = items.find(item => item.id === target.id)
      if (!latest || !isSameOnlineStoredPackageSnapshot(latest, target)) {
        removeTargetRef.current = null
        setRemoveTarget(null)
        setRecordsNoticeTone('info')
        setRecordsNotice('本机记录列表已更新：原移除确认目标不存在或快照不一致，已关闭原确认；请从最新列表重新选择。')
      }
    }
    if (readPendingRef.current) {
      const pending = readPendingItemRef.current
      const latest = pending ? items.find(item => item.id === pending.id) : undefined
      if (!pending || !latest || !isSameOnlineStoredPackageSnapshot(latest, pending)) {
        readSeqRef.current += 1
        readPendingRef.current = false
        readPendingItemRef.current = null
        setReadBusyId('')
      }
    }
  }

  async function loadRecordsList(): Promise<void> {
    const host = invokeHostRef.current
    if (!host) {
      recordsVerifiedRef.current = false
      setRecordsVerified(false)
      setRecordsError('本机记录服务尚不可用：未连接 Tauri 桌面宿主（本机后端未连接），未发起任何 IPC。')
      return
    }
    if (removeLockRef.current !== null) {
      pendingReloadRef.current = true
      setRecordsBusy(true)
      return
    }
    const gen = generationRef.current
    const seq = ++listSeqRef.current
    const hostAtStart = host
    discardPendingRead()
    setRecordsBusy(true)
    setRecordsError('')
    try {
      const res = await listOnlinePackages(host)
      if (
        !mountedRef.current ||
        generationRef.current !== gen ||
        listSeqRef.current !== seq ||
        invokeHostRef.current !== hostAtStart
      ) {
        return
      }
      recordsRef.current = res.items
      setRecords(res.items)
      setRecordsLoaded(true)
      recordsVerifiedRef.current = true
      setRecordsVerified(true)
      reconcileRecordsEvidence(res.items)
    } catch (error) {
      if (
        !mountedRef.current ||
        generationRef.current !== gen ||
        listSeqRef.current !== seq ||
        invokeHostRef.current !== hostAtStart
      ) {
        return
      }
      recordsVerifiedRef.current = false
      setRecordsVerified(false)
      if (readPendingRef.current) {
        readSeqRef.current += 1
        readPendingRef.current = false
        readPendingItemRef.current = null
        setReadBusyId('')
      }
      setRecordsError(onlinePackageErrorMessage(error))
    } finally {
      if (
        mountedRef.current &&
        generationRef.current === gen &&
        listSeqRef.current === seq &&
        invokeHostRef.current === hostAtStart
      ) {
        setRecordsBusy(false)
      }
    }
  }
  loadRecordsListRef.current = loadRecordsList

  useEffect(() => {
    mountedRef.current = true
    if (!initialLoadDoneRef.current) {
      initialLoadDoneRef.current = true
      prevTargetKeyRef.current = targetKey
      if (resolvedInitialView === 'records') {
        void loadRecordsListRef.current()
      }
    }
    return () => {
      mountedRef.current = false
      generationRef.current += 1
      reviewSeqRef.current += 1
      listSeqRef.current += 1
      readSeqRef.current += 1
      removeSeqRef.current += 1
      confirmLockRef.current = false
      readPendingRef.current = false
      readPendingItemRef.current = null
      pendingReloadRef.current = false
      const prev = reviewEntryRef.current
      reviewEntryRef.current = null
      if (prev?.response.review.reviewToken) {
        void bestEffortRevoke(prev.response.source, prev.response.review.reviewToken)
      }
    }
  }, [])

  useEffect(() => {
    if (prevHostRef.current === invokeHost) return
    prevHostRef.current = invokeHost
    generationRef.current += 1
    reviewSeqRef.current += 1
    listSeqRef.current += 1
    readSeqRef.current += 1
    removeSeqRef.current += 1
    readPendingRef.current = false
    readPendingItemRef.current = null
    pendingReloadRef.current = false
    recordsRef.current = []
    recordsVerifiedRef.current = false
    readDetailRef.current = null
    removeTargetRef.current = null
    setRecords([])
    setRecordsLoaded(false)
    setRecordsBusy(false)
    setRecordsError('')
    setRecordsNotice('')
    setRecordsVerified(false)
    setReadBusyId('')
    setReadDetail(null)
    setReadError('')
    setRemoveTarget(null)
    if (viewRef.current === 'records') {
      void loadRecordsListRef.current()
    }
  }, [invokeHost])

  useEffect(() => {
    if (prevTargetKeyRef.current === targetKey) return
    prevTargetKeyRef.current = targetKey
    generationRef.current += 1
    reviewSeqRef.current += 1
    listSeqRef.current += 1
    readSeqRef.current += 1
    removeSeqRef.current += 1
    readPendingRef.current = false
    readPendingItemRef.current = null
    pendingReloadRef.current = false
    readDetailRef.current = null
    removeTargetRef.current = null
    recordsRef.current = []
    recordsVerifiedRef.current = false
    void clearReviewLocal(true)
    setPrepareBusy(false)
    setConfirmBusy(false)
    confirmLockRef.current = false
    setSuccessRecord(null)
    setReviewError('')
    setReviewNotice('')
    setRecords([])
    setRecordsLoaded(false)
    setRecordsBusy(false)
    setRecordsError('')
    setRecordsNotice('')
    setRecordsVerified(false)
    setReadDetail(null)
    setRemoveTarget(null)
    setReadError('')
    setReadBusyId('')
    if (targetKey) {
      setView('review')
      viewRef.current = 'review'
    } else if (viewRef.current === 'records') {
      void loadRecordsListRef.current()
    }
  }, [targetKey])

  const assessment = useMemo(
    () => (reviewEntry ? assessOnlinePackageReview(reviewEntry.response) : null),
    [reviewEntry],
  )

  function switchInternalView(nextView: InstallView) {
    if (nextView === view) return
    generationRef.current += 1
    reviewSeqRef.current += 1
    listSeqRef.current += 1
    readSeqRef.current += 1
    removeSeqRef.current += 1
    readPendingRef.current = false
    readPendingItemRef.current = null
    pendingReloadRef.current = false
    readDetailRef.current = null
    removeTargetRef.current = null
    recordsRef.current = []
    recordsVerifiedRef.current = false
    void clearReviewLocal(true)
    confirmLockRef.current = false
    setPrepareBusy(false)
    setConfirmBusy(false)
    setReviewError('')
    setReviewNotice('')
    setRecords([])
    setRecordsLoaded(false)
    setRecordsBusy(false)
    setRecordsError('')
    setRecordsNotice('')
    setRecordsVerified(false)
    setReadDetail(null)
    setRemoveTarget(null)
    setReadError('')
    setReadBusyId('')
    // 不重置 removeBusy / removeLockRef：进行中的本机移除由原操作持锁收尾。
    setView(nextView)
    viewRef.current = nextView
    if (nextView === 'records') {
      void loadRecordsListRef.current()
    }
  }

  async function handleRequestPrepare() {
    if (!target || prepareBusy || confirmBusy) return
    const host = invokeHostRef.current
    if (!host) {
      setReviewError('本机审阅服务尚不可用：未连接 Tauri 桌面宿主（本机后端未连接），未发起审阅 IPC。')
      return
    }
    const reqTarget: OnlinePackageTarget = { ...target }
    const gen = generationRef.current
    const seq = ++reviewSeqRef.current
    const revokeOld = clearReviewLocal(true)
    setSuccessRecord(null)
    setReviewError('')
    setReviewNotice('')
    setPrepareBusy(true)
    void revokeOld.catch(() => null)
    try {
      const res = await prepareOnlinePackageReview(host, reqTarget)
      if (!mountedRef.current || generationRef.current !== gen || reviewSeqRef.current !== seq) {
        if (res.review.reviewToken) void bestEffortRevoke(res.source, res.review.reviewToken)
        return
      }
      const entry: PreparedOnlinePackage = { response: res, preparedAt: Date.now() }
      reviewEntryRef.current = entry
      setReviewEntry(entry)
    } catch (error) {
      if (!mountedRef.current || generationRef.current !== gen || reviewSeqRef.current !== seq) return
      setReviewError(onlinePackageErrorMessage(error))
    } finally {
      if (mountedRef.current && generationRef.current === gen && reviewSeqRef.current === seq) {
        setPrepareBusy(false)
      }
    }
  }

  async function handleCancelReview() {
    reviewSeqRef.current += 1
    const hadReview = reviewEntryRef.current !== null
    const revokePromise = clearReviewLocal(true)
    setPrepareBusy(false)
    setReviewError('')
    setSuccessRecord(null)
    if (!hadReview) return
    const revoked = await revokePromise
    if (!mountedRef.current) return
    setReviewNotice(
      revoked === true
        ? '已取消审阅并撤销本机未用审阅凭证（market_online_package_revoke），不会自动安装或登记。'
        : '已取消审阅并清除本地预览（凭证未确认撤销或已失效），不会自动安装或登记。',
    )
  }

  async function handleConfirmReview() {
    const entry = reviewEntryRef.current
    if (!entry || confirmLockRef.current) return
    const host = invokeHostRef.current
    if (!host) {
      setReviewError('未连接 Tauri 桌面宿主（本机后端未连接），无法确认；未发起 IPC。')
      return
    }
    const currentAssessment = assessOnlinePackageReview(entry.response)
    if (!currentAssessment.confirmable) {
      setReviewError(`前端独立核验阻断，禁止确认：${currentAssessment.blockReasons.join('；')}`)
      return
    }
    const token = entry.response.review.reviewToken as string
    if (consumedTokensRef.current.has(token)) {
      setReviewError('该本机审阅凭证已提交或已消费，拒绝重复确认；如需再次操作请重新请求审阅。')
      return
    }
    if (isOnlinePackageReviewExpired(entry)) {
      reviewSeqRef.current += 1
      await clearReviewLocal(true)
      if (!mountedRef.current) return
      setReviewError('本机审阅凭证已过期，旧审阅已清除，本次未提交任何安装或登记；请重新请求审阅。')
      return
    }

    const gen = generationRef.current
    const seq = reviewSeqRef.current
    confirmLockRef.current = true
    // 一旦提交即视为已消费：重复确认、取消后撤销、失败自动重试均不允许复用同一 token。
    consumedTokensRef.current.add(token)
    setConfirmBusy(true)
    setReviewError('')
    setReviewNotice('')
    try {
      const res = await confirmOnlinePackageReview(host, entry.response)
      if (!mountedRef.current || generationRef.current !== gen || reviewSeqRef.current !== seq) return
      reviewEntryRef.current = null
      setReviewEntry(null)
      setSuccessRecord(res.record)
      if (res.record.status === 'isolated-skill') {
        setReviewNotice(
          `已隔离安装纯文本包（仅本机文本存储，未启动脚本、未接入运行或自动匹配）：${res.record.name} · ${res.record.version}。`,
        )
        setRecords(prev => {
          if (!recordsLoaded) return prev
          const exists = prev.some(item => item.id === res.record.id)
          return exists ? prev.map(item => (item.id === res.record.id ? res.record : item)) : [res.record, ...prev]
        })
      } else {
        setReviewNotice(
          `已完成登记声明（未连接）：${res.record.name}@${res.record.version}。未下载软件、未连接 endpoint、未触发 OAuth、未调用工具，未进入旧运行权限。`,
        )
        setRecords(prev => {
          if (!recordsLoaded) return prev
          const exists = prev.some(item => item.id === res.record.id)
          return exists ? prev.map(item => (item.id === res.record.id ? res.record : item)) : [res.record, ...prev]
        })
      }
    } catch (error) {
      if (!mountedRef.current || generationRef.current !== gen || reviewSeqRef.current !== seq) return
      reviewEntryRef.current = null
      setReviewEntry(null)
      setReviewError(
        `${onlinePackageErrorMessage(error)}。确认未成功，不自动重试同一凭证；原有本机记录保持原样，未展示伪造成功。`,
      )
    } finally {
      confirmLockRef.current = false
      if (mountedRef.current) setConfirmBusy(false)
    }
  }

  function handleClosePanel() {
    generationRef.current += 1
    reviewSeqRef.current += 1
    listSeqRef.current += 1
    readSeqRef.current += 1
    removeSeqRef.current += 1
    readPendingRef.current = false
    readPendingItemRef.current = null
    void clearReviewLocal(true)
    if (onClose) {
      if (mountedRef.current) {
        setRecordsBusy(false)
        setReadBusyId('')
      }
      onClose()
    } else {
      switchInternalView('records')
    }
  }

  async function handleReadRecord(item: OnlineStoredPackage) {
    if (readPendingRef.current || removeLockRef.current !== null) return
    const host = invokeHostRef.current
    if (!host) {
      setRecordsError('本机记录服务尚不可用：未连接 Tauri 桌面宿主（本机后端未连接），未发起读取 IPC。')
      return
    }
    if (!recordsVerifiedRef.current) {
      setReadError('本机记录列表尚未通过最新刷新核验，已禁止查看旧快照；请先点击「刷新本机记录」。')
      return
    }
    const current = recordsRef.current.find(record => record.id === item.id)
    if (!current || !isSameOnlineStoredPackageSnapshot(current, item)) {
      readDetailRef.current = null
      setReadDetail(null)
      setReadError('所选本机记录已变化或不存在，已拒绝查看；请刷新本机记录后重新选择。')
      return
    }
    const gen = generationRef.current
    const seq = ++readSeqRef.current
    const hostAtStart = host
    readPendingRef.current = true
    readPendingItemRef.current = current
    setReadBusyId(current.id)
    setReadError('')
    setRecordsNotice('')
    removeTargetRef.current = null
    setRemoveTarget(null)
    try {
      const res = await readOnlinePackage(host, current)
      if (
        !mountedRef.current ||
        generationRef.current !== gen ||
        readSeqRef.current !== seq ||
        invokeHostRef.current !== hostAtStart
      ) {
        return
      }
      const latest = recordsRef.current.find(record => record.id === res.record.id)
      if (!latest || !isSameOnlineStoredPackageSnapshot(latest, res.record)) {
        readDetailRef.current = null
        setReadDetail(null)
        setReadError('本机记录在查看期间已变化或不存在，已丢弃本次读取结果；请刷新本机记录后重试。')
        return
      }
      readDetailRef.current = res
      setReadDetail(res)
    } catch (error) {
      if (
        !mountedRef.current ||
        generationRef.current !== gen ||
        readSeqRef.current !== seq ||
        invokeHostRef.current !== hostAtStart
      ) {
        return
      }
      readDetailRef.current = null
      setReadDetail(null)
      setReadError(onlinePackageErrorMessage(error))
    } finally {
      if (readSeqRef.current === seq) {
        readPendingRef.current = false
        readPendingItemRef.current = null
        if (mountedRef.current) setReadBusyId('')
      }
    }
  }

  function handleRequestRemove(item: OnlineStoredPackage) {
    if (readPendingRef.current || removeLockRef.current !== null) return
    if (!recordsVerifiedRef.current) {
      setRecordsError('本机记录列表尚未通过最新刷新核验，禁止选择过期记录；请先点击「刷新本机记录」。')
      return
    }
    const current = recordsRef.current.find(record => record.id === item.id)
    if (!current || !isSameOnlineStoredPackageSnapshot(current, item)) {
      removeTargetRef.current = null
      setRemoveTarget(null)
      setRecordsError('所选本机记录已变化或不存在，无法提出卸载/移除确认；请先刷新本机记录。')
      return
    }
    removeTargetRef.current = current
    setRemoveTarget(current)
    setRecordsError('')
    setRecordsNotice('')
    setReadError('')
  }

  async function recheckUnknownRemoveResult(
    target: OnlineStoredPackage,
    host: ExtensionInvokeHost,
    gen: number,
    failureMessage: string,
  ): Promise<void> {
    const seq = ++listSeqRef.current
    setRecordsBusy(true)
    try {
      const res = await listOnlinePackages(host)
      if (
        !mountedRef.current ||
        generationRef.current !== gen ||
        listSeqRef.current !== seq ||
        invokeHostRef.current !== host ||
        viewRef.current !== 'records'
      ) {
        return
      }
      const latestTarget = res.items.find(record => record.id === target.id)
      recordsRef.current = res.items
      setRecords(res.items)
      setRecordsLoaded(true)
      recordsVerifiedRef.current = true
      setRecordsVerified(true)
      setReadError('')
      reconcileRecordsEvidence(res.items)
      if (!latestTarget) {
        setRecordsError('')
        setRecordsNoticeTone('warn')
        setRecordsNotice(
          `本机列表已核验，该记录当前不存在（原目标 id=${target.id}；此前移除回执异常：${failureMessage}，移除结果未确认；本次仅自动只读重查，未自动重试或提交写入，不构成此前操作的完成回执）。`,
        )
      } else {
        setRecordsError('')
        setRecordsNoticeTone('warn')
        setRecordsNotice(
          `本机列表已核验：目标记录仍存在（id=${latestTarget.id}，version=${latestTarget.version}，currentState=${latestTarget.currentState}，artifactDigest=${latestTarget.artifactDigest}，status=${latestTarget.status}）。此前移除回执异常：${failureMessage}，移除结果未确认；原确认已废弃，若要移除须重新选择并显式二次确认，不会静默复用旧确认。`,
        )
      }
    } catch (error) {
      if (
        !mountedRef.current ||
        generationRef.current !== gen ||
        listSeqRef.current !== seq ||
        invokeHostRef.current !== host ||
        viewRef.current !== 'records'
      ) {
        return
      }
      recordsVerifiedRef.current = false
      setRecordsVerified(false)
      setRecordsNotice('')
      setRecordsError(
        `此前移除结果未确认（${failureMessage}）；本机列表自动只读重查失败（${onlinePackageErrorMessage(error)}）：移除结果未知、列表未核验。已废弃旧确认与对应详情，旧列表快照操作保持禁用；不会自动重试移除或提交写入，请点击「刷新本机记录」显式重试读取。`,
      )
    } finally {
      if (
        mountedRef.current &&
        generationRef.current === gen &&
        listSeqRef.current === seq &&
        invokeHostRef.current === host &&
        viewRef.current === 'records'
      ) {
        setRecordsBusy(false)
      }
    }
  }

  async function handleConfirmRemove() {
    const snapshot = removeTargetRef.current
    if (!snapshot || removeLockRef.current !== null) return
    const host = invokeHostRef.current
    if (!host) {
      setRecordsError('本机记录服务尚不可用：未连接 Tauri 桌面宿主（本机后端未连接），未发起移除 IPC。')
      return
    }
    if (!recordsVerifiedRef.current) {
      setRecordsError('最近一次刷新未成功：当前本机记录列表尚未核验，禁止用过期记录确认卸载/移除；请先点击「刷新本机记录」。')
      return
    }
    if (readPendingRef.current) return
    const item = recordsRef.current.find(record => record.id === snapshot.id)
    if (!item || !isSameOnlineStoredPackageSnapshot(item, snapshot)) {
      removeTargetRef.current = null
      setRemoveTarget(null)
      setRecordsError('确认目标已变化或不存在，已关闭原确认；请刷新本机记录后重新选择。')
      return
    }
    const gen = generationRef.current
    const hostAtStart = host
    const seq = ++removeSeqRef.current
    const lockToken = Symbol('online-package-remove')
    removeLockRef.current = lockToken
    setRemoveBusy(true)
    setRecordsError('')
    setRecordsNotice('')
    // 移除开始即废弃旧 list/read 证据，避免旧响应复活已移除记录或重新打开旧详情。
    listSeqRef.current += 1
    setRecordsBusy(false)
    readSeqRef.current += 1
    readPendingRef.current = false
    readPendingItemRef.current = null
    setReadBusyId('')
    if (readDetailRef.current?.record.id === item.id) {
      readDetailRef.current = null
      setReadDetail(null)
    }
    let settledCurrent = false
    let unknownRecheck: { target: OnlineStoredPackage; failureMessage: string } | null = null
    try {
      const res = await removeOnlinePackage(host, item)
      if (
        !mountedRef.current ||
        generationRef.current !== gen ||
        removeSeqRef.current !== seq ||
        invokeHostRef.current !== hostAtStart
      ) {
        return
      }
      settledCurrent = true
      const nextRecords = recordsRef.current.filter(record => record.id !== res.removedId)
      recordsRef.current = nextRecords
      setRecords(nextRecords)
      if (readDetailRef.current?.record.id === res.removedId) {
        readDetailRef.current = null
        setReadDetail(null)
      }
      if (removeTargetRef.current?.id === res.removedId) {
        removeTargetRef.current = null
        setRemoveTarget(null)
      }
      setRecordsNoticeTone('ok')
      setRecordsNotice(
        item.status === 'isolated-skill'
          ? `已卸载本条隔离文本包本机记录（${item.name} ${item.version}，removedId=${res.removedId}）。仅移除该条记录，其他项、源内容与旧项目均不受影响。`
          : `已移除本条登记声明（未连接）记录（${item.name}@${item.version}，removedId=${res.removedId}）。未安装或卸载任何软件，未连接外部服务，其他记录不受影响。`,
      )
    } catch (error) {
      if (
        !mountedRef.current ||
        generationRef.current !== gen ||
        removeSeqRef.current !== seq ||
        invokeHostRef.current !== hostAtStart
      ) {
        return
      }
      settledCurrent = true
      const failureMessage = onlinePackageErrorMessage(error)
      unknownRecheck = { target: item, failureMessage }
      // 异常/丢回执时写可能已落地：立即废弃旧确认与对应详情，禁止继续使用旧列表快照。
      removeTargetRef.current = null
      setRemoveTarget(null)
      if (readDetailRef.current?.record.id === item.id) {
        readDetailRef.current = null
        setReadDetail(null)
      }
      recordsVerifiedRef.current = false
      setRecordsVerified(false)
      setRecordsNotice('')
      setRecordsError(
        `移除结果未确认：${failureMessage}。本机记录可能已变更，已废弃旧确认与对应详情并暂停旧列表快照操作；不会自动重试移除或提交任何写入，正在仅对本机列表做一次只读重查。`,
      )
    } finally {
      if (removeLockRef.current === lockToken) {
        removeLockRef.current = null
        if (mountedRef.current) {
          setRemoveBusy(false)
          if (unknownRecheck) {
            pendingReloadRef.current = false
            if (
              generationRef.current === gen &&
              removeSeqRef.current === seq &&
              invokeHostRef.current === hostAtStart &&
              viewRef.current === 'records'
            ) {
              void recheckUnknownRemoveResult(
                unknownRecheck.target,
                hostAtStart,
                gen,
                unknownRecheck.failureMessage,
              )
            }
          } else if (pendingReloadRef.current) {
            pendingReloadRef.current = false
            void loadRecordsListRef.current()
          } else if (!settledCurrent && viewRef.current === 'records' && invokeHostRef.current === hostAtStart) {
            void loadRecordsListRef.current()
          }
        }
      }
    }
  }

  const reviewR = reviewEntry?.response.review ?? null

  return (
    <div className="os-oi-panel t3s-stack" aria-label="在线包隔离安装与声明登记">
      {!invokeHost && (
        <SettingsBanner tone="warn">
          未连接 Tauri 桌面宿主（本机后端未连接）：不会发起安装/登记 IPC，也不伪造本机审阅或安装状态。
        </SettingsBanner>
      )}

      {view === 'review' ? (
        <>
          <div className="os-oi-bar">
            <Button variant="ghost" size="xs" onClick={() => switchInternalView('records')}>
              本机安装/登记记录
            </Button>
            {onClose && (
              <Button variant="secondary" size="xs" onClick={handleClosePanel}>
                返回公开目录
              </Button>
            )}
          </div>

          {reviewError && <SettingsBanner tone="bad" role="alert">{reviewError}</SettingsBanner>}
          {reviewNotice && <SettingsBanner tone={successRecord ? 'ok' : 'info'} role="status">{reviewNotice}</SettingsBanner>}

          {!target ? (
            <SettingsEmpty
              inline
              title="尚未选定精确公开条目。请在「公开目录」已加载条目上点击 Skill「审阅安装包」或 MCP「审阅登记声明」选定精确 entryKey 与版本。"
            />
          ) : (
            <SettingsSubpanel
              ariaLabel="已选定的精确审阅目标"
              title={`审阅目标：${target.kind === 'skill' ? 'Skill 隔离文本包' : 'MCP 登记声明（未连接）'}`}
            >
              <dl className="os-oi-grid">
                <div className="os-oi-field">
                  <dt className="os-oi-dt">来源</dt>
                  <dd className="os-oi-dd">
                    {onlinePackageSourceLabel(target.source)}
                    {' · '}
                    <code className="os-oi-code">{ONLINE_ORIGINS[target.source]}</code>
                  </dd>
                </div>
                <div className="os-oi-field">
                  <dt className="os-oi-dt">精确条目 entryKey</dt>
                  <dd className="os-oi-dd"><code className="os-oi-code">{target.entryKey}</code></dd>
                </div>
                <div className="os-oi-field os-oi-wide">
                  <dt className="os-oi-dt">精确版本（不伪造 semver）</dt>
                  <dd className="os-oi-dd">
                    <code className="os-oi-code">{target.version}</code>
                    {' · '}
                    {target.kind === 'skill' ? 'Skill pinned commit（Git 精确提交）' : 'MCP exact registry version（Registry 精确版本）'}
                  </dd>
                </div>
              </dl>
              <p className="os-oi-note">
                选定精确 entry + version 不会自动请求。另一次明确点击「请求本机审阅」才向本机 Tauri 发送审阅请求；仅传
                source/catalogToken/entryKey/version，绝不传任意 URL、搜索词、路径、命令、凭据或内容。
              </p>
              <div className="os-oi-actions">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!invokeHost || prepareBusy || confirmBusy}
                  onClick={() => void handleRequestPrepare()}
                >
                  {prepareBusy ? '正在请求本机审阅…' : '请求本机审阅'}
                </Button>
                {(reviewEntry !== null || prepareBusy) && (
                  <Button variant="secondary" size="sm" disabled={confirmBusy} onClick={() => void handleCancelReview()}>
                    取消审阅
                  </Button>
                )}
              </div>
            </SettingsSubpanel>
          )}

          {reviewEntry && reviewR && assessment && (
            <SettingsSubpanel
              ariaLabel="在线包审阅结果"
              title={`审阅结果：${reviewR.displayName || reviewR.name}（${assessment.actionLabel}）`}
            >
              <div className="os-oi-stack">
                {reviewEntry.response.dataMode === 'fixture' && (
                  <SettingsBanner tone="warn">
                    测试数据（fixture）：本次审阅内容来自后端 fixture 测试夹具，不是真实在线包审阅结果。
                  </SettingsBanner>
                )}

                {reviewR.kind === 'mcp' ? (
                  <SettingsBanner tone="warn">
                    登记声明（未连接）：仅登记 active 精确公开声明，不下载程序、不连接 endpoint、不触发 OAuth、不发现或调用工具、不进入旧运行权限。
                    许可未核实（未安装任何软件）。界面不显示真实 endpoint、commands 或 keys。
                  </SettingsBanner>
                ) : (
                  <SettingsBanner tone="info">
                    隔离文本包边界：仅将纯文本文件写入本机隔离记录，不启动脚本、未接入运行或自动匹配，不进入旧 Skill/MCP 权限或离线市场「已安装」。
                    以下 SHA256 与许可状态来自本机后端审阅回执，前端仅做机械核验，不自行判许可或伪造摘要/签名。
                  </SettingsBanner>
                )}

                {assessment.contradictory && (
                  <SettingsBanner tone="bad" role="status">
                    自相矛盾响应已阻断：后端返回 eligible=true，但前端核对 kind/source/status/licenseId/licenseStatus、路径白名单或凭证未通过。
                  </SettingsBanner>
                )}

                {!assessment.confirmable ? (
                  <SettingsBanner tone={reviewR.action === 'current' ? 'info' : 'warn'} role="status">
                    已阻断确认（禁确认）：{reviewR.reason ? `后端原因：${reviewR.reason}。` : ''}
                    {assessment.blockReasons.length > 0 ? assessment.blockReasons.join('；') : '未满足确认条件。'}
                  </SettingsBanner>
                ) : assessment.isReplace ? (
                  <SettingsBanner tone="warn" role="status">
                    明确替换确认：{assessment.actionLabel}——本机已存在同条目记录，本次将再次审阅后的精确版本替换原隔离文本包/声明（版本
                    {' '}{reviewR.version}）。不会触碰其他条目，确认后仅提交一次本机替换。
                  </SettingsBanner>
                ) : (
                  <SettingsBanner tone="ok" role="status">
                    {reviewR.kind === 'skill'
                      ? `机械核验通过：${reviewR.licenseId} 逐技能许可白名单与纯文本文件白名单通过；隔离安装文本（不启动脚本、未接入运行）。`
                      : 'active 精确公开声明核验通过：可执行「登记声明（未连接）」，不涉及任何软件安装或连接。'}
                  </SettingsBanner>
                )}

                <dl className="os-oi-grid">
                  <div className="os-oi-field">
                    <dt className="os-oi-dt">来源 source / origin</dt>
                    <dd className="os-oi-dd">
                      {reviewEntry.response.source} · <code className="os-oi-code">{reviewEntry.response.origin}</code>
                    </dd>
                  </div>
                  <div className="os-oi-field">
                    <dt className="os-oi-dt">名称 / entryKey</dt>
                    <dd className="os-oi-dd">
                      {reviewR.name}（{reviewR.displayName}） · <code className="os-oi-code">{reviewR.entryKey}</code>
                    </dd>
                  </div>
                  <div className="os-oi-field os-oi-wide">
                    <dt className="os-oi-dt">精确版本</dt>
                    <dd className="os-oi-dd">
                      <code className="os-oi-code">{reviewR.version}</code>
                      {' · '}
                      {reviewR.versionKind === 'git-commit' ? 'Skill pinned commit' : 'MCP exact registry version'}
                    </dd>
                  </div>
                  <div className="os-oi-field">
                    <dt className="os-oi-dt">许可状态 / licenseId</dt>
                    <dd className="os-oi-dd">
                      {onlinePackageLicenseStatusLabel(reviewR.licenseStatus)} · licenseId={reviewR.licenseId ?? 'null'}
                      {reviewR.kind === 'mcp' ? '（许可未核实，未安装软件）' : ''}
                    </dd>
                  </div>
                  <div className="os-oi-field">
                    <dt className="os-oi-dt">审阅动作 action / 有效期</dt>
                    <dd className="os-oi-dd">
                      <code className="os-oi-code">{reviewR.action}</code> · {reviewR.expiresInSec} 秒
                      {reviewR.reviewToken ? ' · 已签发一次性本机凭证' : ' · 无可用凭证'}
                    </dd>
                  </div>
                  <div className="os-oi-field os-oi-wide">
                    <dt className="os-oi-dt">整包 SHA256（artifactDigest）</dt>
                    <dd className="os-oi-dd">
                      <code className="os-oi-code">{reviewR.artifactDigest ?? 'null（无整包摘要）'}</code>
                    </dd>
                  </div>
                  <div className="os-oi-field os-oi-wide">
                    <dt className="os-oi-dt">expectedState / 后端 reason</dt>
                    <dd className="os-oi-dd">
                      <code className="os-oi-code">{reviewR.expectedState || '（空）'}</code>
                      {' · '}
                      {reviewR.reason || '（无附加说明）'}
                    </dd>
                  </div>
                </dl>

                {reviewR.declaration && (
                  <div className="os-oi-section">
                    <p className="os-oi-subtitle">公开声明原文（仅纯文本元数据，无 endpoint / commands / keys）：</p>
                    <DeclarationSummary declaration={reviewR.declaration} />
                  </div>
                )}

                {reviewR.kind === 'skill' && (
                  <div className="os-oi-section">
                    <p className="os-oi-subtitle">
                      全文件逐个路径 / 大小 / SHA256 / 许可与文本原文（共 {reviewR.files.length} 个；纯文本 pre，不渲染 Markdown/外链/图片）：
                    </p>
                    <PackageFileList files={reviewR.files} />
                  </div>
                )}

                <div className="os-oi-actions">
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={!assessment.confirmable || !invokeHost || confirmBusy || prepareBusy}
                    onClick={() => void handleConfirmReview()}
                  >
                    {confirmBusy ? '正在提交本机确认…' : assessment.confirmLabel}
                  </Button>
                  <Button variant="secondary" size="sm" disabled={confirmBusy} onClick={() => void handleCancelReview()}>
                    取消审阅
                  </Button>
                </div>
              </div>
            </SettingsSubpanel>
          )}

          {successRecord && (
            <div className="os-oi-success" aria-label="本机成功回执" role="status">
              <SettingsSubpanel ariaLabel="本机成功回执详情" title="本机后端确认回执（已核对身份 / 版本 / 摘要 / 状态）">
                <dl className="os-oi-grid">
                  <div className="os-oi-field">
                    <dt className="os-oi-dt">记录 ID</dt>
                    <dd className="os-oi-dd"><code className="os-oi-code">{successRecord.id}</code></dd>
                  </div>
                  <div className="os-oi-field">
                    <dt className="os-oi-dt">状态 status</dt>
                    <dd className="os-oi-dd">
                      <code className="os-oi-code">{successRecord.status}</code>（{onlineStoredPackageStatusLabel(successRecord.status)}）
                    </dd>
                  </div>
                  <div className="os-oi-field">
                    <dt className="os-oi-dt">版本</dt>
                    <dd className="os-oi-dd"><code className="os-oi-code">{successRecord.version}</code></dd>
                  </div>
                  <div className="os-oi-field">
                    <dt className="os-oi-dt">currentState</dt>
                    <dd className="os-oi-dd"><code className="os-oi-code">{successRecord.currentState}</code></dd>
                  </div>
                  <div className="os-oi-field os-oi-wide">
                    <dt className="os-oi-dt">整包 SHA256</dt>
                    <dd className="os-oi-dd"><code className="os-oi-code">{successRecord.artifactDigest}</code></dd>
                  </div>
                </dl>
              </SettingsSubpanel>
            </div>
          )}
        </>
      ) : (
        <SettingsSection
          title={`本机安装/登记记录（${records.length} 项 · 纯本机记录）`}
          headerAction={
            <div className="os-oi-actions">
              {onClose && (
                <Button variant="ghost" size="xs" onClick={handleClosePanel}>
                  返回公开目录
                </Button>
              )}
              <Button
                variant="secondary"
                size="xs"
                disabled={recordsBusy || removeBusy}
                onClick={() => void loadRecordsList()}
              >
                {recordsBusy ? '正在读取…' : '刷新本机记录'}
              </Button>
            </div>
          }
        >
          <p className="os-oi-note os-oi-section-pad">
            仅展示本机隔离文本包与登记声明（未连接）记录（market_online_package_list，localOnly=true）。不改变原市场离线「已安装」，
            不表示 MCP 已安装或已运行。打开本视图时才读取本地记录。
          </p>
          {recordsError && <SettingsBanner tone="bad" role="alert">{recordsError}</SettingsBanner>}
          {!recordsVerified && !recordsBusy && !recordsError.includes('移除结果') && (records.length > 0 || recordsLoaded) && (
            <SettingsBanner tone="warn" role="status">
              最近一次刷新未成功：当前列表为上次读取快照，已禁用查看、移除与确认；请点击「刷新本机记录」重新核验后再操作。
            </SettingsBanner>
          )}
          {recordsNotice && <SettingsBanner tone={recordsNoticeTone} role="status">{recordsNotice}</SettingsBanner>}
          {readError && <SettingsBanner tone="bad" role="alert">{readError}</SettingsBanner>}

          {records.length === 0 ? (
            <SettingsEmpty
              inline
              title={
                recordsBusy
                  ? '正在读取本机安装/登记记录…'
                  : recordsLoaded
                    ? '本机暂无隔离安装或登记声明记录'
                    : '尚未读取本机记录（需连接 Tauri 桌面宿主）'
              }
            />
          ) : (
            records.map(item => (
              <SettingsRow
                key={item.id}
                title={
                  <>
                    <span>{item.displayName || item.name}</span>
                    <code>{item.name}</code>
                    <SettingsBadge>{item.kind === 'skill' ? 'Skill' : 'MCP'}</SettingsBadge>
                    <SettingsBadge tone={item.status === 'isolated-skill' ? 'neutral' : 'warn'}>
                      {onlineStoredPackageStatusLabel(item.status)}
                    </SettingsBadge>
                  </>
                }
                status={
                  <div className="os-oi-row-status">
                    <div>
                      来源 {item.source} · 版本 <code className="os-oi-code">{item.version}</code> · status=
                      <code className="os-oi-code">{item.status}</code>
                    </div>
                    <div>摘要 SHA256：<code className="os-oi-code">{item.artifactDigest}</code></div>
                    <div>
                      currentState=<code className="os-oi-code">{item.currentState}</code> · 文件 {item.fileCount} 个 / {item.totalBytes} B ·{' '}
                      {item.licenseId ? `许可 ${item.licenseId}` : '许可未核实（未安装软件）'} · {item.recordedAt}
                    </div>
                  </div>
                }
                control={
                  <div className="os-oi-actions">
                    <Button
                      variant="secondary"
                      size="xs"
                      disabled={!recordsVerified || Boolean(readBusyId) || removeBusy}
                      aria-label={`查看已审阅内容 ${item.id}`}
                      onClick={() => void handleReadRecord(item)}
                    >
                      查看已审阅内容
                    </Button>
                    <Button
                      variant="danger"
                      size="xs"
                      disabled={!recordsVerified || Boolean(readBusyId) || removeBusy}
                      aria-label={item.status === 'isolated-skill' ? `卸载记录 ${item.id}` : `移除记录 ${item.id}`}
                      onClick={() => handleRequestRemove(item)}
                    >
                      {item.status === 'isolated-skill' ? '卸载' : '移除'}
                    </Button>
                  </div>
                }
              />
            ))
          )}

          {removeTarget && (
            <div className="os-oi-section-pad">
              <SettingsSubpanel
                ariaLabel="卸载或移除二次确认"
                title={removeTarget.status === 'isolated-skill' ? '卸载二次确认（隔离文本包）' : '移除二次确认（登记声明未连接）'}
              >
                <p className="os-oi-text">
                  仅{removeTarget.status === 'isolated-skill' ? '卸载' : '移除'}记录 id=
                  <code className="os-oi-code">{removeTarget.id}</code>（{removeTarget.name} · {removeTarget.version}）。
                  范围仅限当前这一条本机记录，不会删除其他项、源内容、源仓库或旧项目，也不会连接外部服务。
                </p>
                <div className="os-oi-actions">
                  <Button
                    variant="danger"
                    size="sm"
                    disabled={!recordsVerified || removeBusy}
                    onClick={() => void handleConfirmRemove()}
                  >
                    {removeBusy
                      ? '正在提交…'
                      : removeTarget.status === 'isolated-skill' ? '确认卸载此记录' : '确认移除此记录'}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={removeBusy}
                    onClick={() => {
                      removeTargetRef.current = null
                      setRemoveTarget(null)
                    }}
                  >
                    取消
                  </Button>
                </div>
              </SettingsSubpanel>
            </div>
          )}

          {readDetail && (
            <div className="os-oi-section-pad">
              <SettingsSubpanel
                ariaLabel="本机已审阅内容只读查看"
                title={`已审阅内容（只读）：${readDetail.record.displayName || readDetail.record.name}`}
                headerAction={
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      readSeqRef.current += 1
                      readPendingRef.current = false
                      readPendingItemRef.current = null
                      readDetailRef.current = null
                      setReadDetail(null)
                      setReadBusyId('')
                    }}
                  >
                    关闭查看
                  </Button>
                }
              >
                <div className="os-oi-stack">
                  <SettingsBanner tone="info">
                    本机已存真实原文（localOnly=true，已核对 record id/version/artifactDigest/currentState 一致）。纯文本 pre 展示，
                    不执行/运行任何脚本或程序，不连接 endpoint，不渲染 Markdown、外链或图片。
                  </SettingsBanner>
                  <dl className="os-oi-grid">
                    <div className="os-oi-field">
                      <dt className="os-oi-dt">记录 ID / 版本</dt>
                      <dd className="os-oi-dd">
                        <code className="os-oi-code">{readDetail.record.id}</code> ·{' '}
                        <code className="os-oi-code">{readDetail.record.version}</code>
                      </dd>
                    </div>
                    <div className="os-oi-field">
                      <dt className="os-oi-dt">状态</dt>
                      <dd className="os-oi-dd">{onlineStoredPackageStatusLabel(readDetail.record.status)}</dd>
                    </div>
                    <div className="os-oi-field os-oi-wide">
                      <dt className="os-oi-dt">artifactDigest / currentState</dt>
                      <dd className="os-oi-dd">
                        <code className="os-oi-code">{readDetail.record.artifactDigest}</code> ·{' '}
                        <code className="os-oi-code">{readDetail.record.currentState}</code>
                      </dd>
                    </div>
                  </dl>
                  {readDetail.declaration && <DeclarationSummary declaration={readDetail.declaration} />}
                  <PackageFileList files={readDetail.files} />
                </div>
              </SettingsSubpanel>
            </div>
          )}
        </SettingsSection>
      )}
    </div>
  )
}
