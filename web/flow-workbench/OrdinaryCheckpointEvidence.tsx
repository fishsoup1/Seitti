import {useEffect,useRef,useState} from 'react'
import {
  canRequestCheckpointEvidence,
  CHECKPOINT_DISCLAIMER,
  CHECKPOINT_FAILURE_TEXT,
  CHECKPOINT_FINDING_TEXT,
  parseCheckpointEvidenceReceipt,
  type CheckpointEvidenceReceipt,
} from './ordinary-checkpoint-evidence'
import {
  assessCheckpointFreshness,
  CHECKPOINT_PENDING_CHANGED_NOTICE,
  checkpointFreshnessNotice,
  checkpointPendingProgressChanged,
  checkpointProgressKey,
  checkpointSnapshotTitle,
  readCheckpointProgress,
  type CheckpointFreshness,
  type CheckpointFreshnessReason,
  type CheckpointProgress,
  type CheckpointSnapshot,
} from './ordinary-checkpoint-freshness'

type Host = (command: string, args?: Record<string, unknown>) => Promise<unknown>

type Props = {
  host?: Host
  runId?: string
  owner?: string
  runOwner?: string
  state?: string
  next?: number
  rows?: number
  request?: string
}

type RequestBinding = {
  host: Host
  runId: string
  owner: string
  runOwner: string
  snapshot: CheckpointSnapshot
}

type EvidenceView =
  | {kind: 'loading'; binding: RequestBinding}
  | {kind: 'result'; binding: RequestBinding; receipt: CheckpointEvidenceReceipt}
  | {kind: 'error'; binding: RequestBinding}

function countText(value: number | null): number | '未知' {
  return value === null ? '未知' : value
}

function CheckpointResult({
  receipt,
  freshness,
  freshnessReason,
}: {
  receipt: CheckpointEvidenceReceipt
  freshness: CheckpointFreshness
  freshnessReason: CheckpointFreshnessReason
}) {
  const {verification} = receipt
  const baseTitle = verification === 'consistent'
    ? '检查点记录一致'
    : verification === 'inconsistent'
      ? '检查点记录不一致'
      : '无法核验检查点记录'
  const title = checkpointSnapshotTitle(baseTitle, freshness, freshnessReason)
  const freshnessNotice = checkpointFreshnessNotice(freshness, freshnessReason)
  const note = verification === 'consistent'
    ? '仅表示本次本机提交进度记录快照中的账本元数据自洽。'
    : verification === 'inconsistent'
      ? '本机提交进度记录与记录单元账本存在差异。'
      : '证据不足，无法确认本次本机提交记录是否自洽。'
  return (
    <div
      className="fw2-issue"
      data-verification={verification}
      data-freshness={freshness}
      role="group"
      aria-label={title}
    >
      <p><strong>{title}</strong></p>
      {freshnessNotice && <p>{freshnessNotice}</p>}
      <p>{note}</p>
      {verification !== 'unknown' && (
        <ul aria-label="检查点核验计数">
          <li>提交进度记录：{countText(receipt.expectedCommitted)}</li>
          <li>已核验连续提交单元：{countText(receipt.verifiedPrefix)}</li>
          <li>记录中的提交单元：{countText(receipt.observedUnits)}</li>
          <li>记录行数：{countText(receipt.observedRows)}</li>
        </ul>
      )}
      {verification !== 'consistent' && receipt.findings.length > 0 && (
        <ul aria-label="检查点记录差异">
          {receipt.findings.map(code => <li key={code}>{CHECKPOINT_FINDING_TEXT[code]}</li>)}
        </ul>
      )}
      <p>{CHECKPOINT_DISCLAIMER}</p>
      <small>该结果不会自动刷新。</small>
    </div>
  )
}

export function OrdinaryCheckpointEvidence({
  host,
  runId,
  owner,
  runOwner,
  state: runState,
  next,
  rows,
  request,
}: Props) {
  const [view, setView] = useState<EvidenceView | null>(null)
  const requestGeneration = useRef(0)
  const inFlight = useRef(false)
  const progress = readCheckpointProgress({next, rows, state: runState, request})
  const eligible = canRequestCheckpointEvidence(host, runId, owner, runOwner, runState)
  const progressTracker = useRef<{key: string | null | undefined; epoch: number}>({key: undefined, epoch: 0})
  const activeKey = eligible ? checkpointProgressKey(progress) : null
  if (progressTracker.current.key !== activeKey) {
    progressTracker.current = {key: activeKey, epoch: progressTracker.current.epoch + 1}
  }
  const epoch = progressTracker.current.epoch
  const current = useRef<{host?: Host; runId?: string; owner?: string; runOwner?: string; runState?: string; progress: CheckpointProgress | null; epoch: number}>({
    host,
    runId,
    owner,
    runOwner,
    runState,
    progress,
    epoch,
  })
  current.current = {host, runId, owner, runOwner, runState, progress, epoch}

  useEffect(() => {
    requestGeneration.current += 1
    inFlight.current = false
    setView(null)
    return () => {
      requestGeneration.current += 1
      inFlight.current = false
    }
  }, [host, runId, owner, runOwner, eligible])

  if (!eligible) return null

  const visible = view &&
    view.binding.host === host &&
    view.binding.runId === runId &&
    view.binding.owner === owner &&
    view.binding.runOwner === runOwner
    ? view
    : null
  const loading = visible?.kind === 'loading'
  const assessment = visible?.kind === 'result'
    ? assessCheckpointFreshness(visible.binding.snapshot, {progress, epoch}, visible.receipt)
    : null
  const pendingProgressChanged = visible?.kind === 'loading'
    ? checkpointPendingProgressChanged(visible.binding.snapshot, {progress, epoch})
    : false

  async function verify(): Promise<void> {
    const snapshot = current.current
    if (
      inFlight.current ||
      !canRequestCheckpointEvidence(
        snapshot.host,
        snapshot.runId,
        snapshot.owner,
        snapshot.runOwner,
        snapshot.runState,
      )
    ) {
      return
    }
    const requestHost = snapshot.host as Host
    const requestRunId = snapshot.runId as string
    const requestOwner = snapshot.owner as string
    const requestRunOwner = snapshot.runOwner as string
    const binding: RequestBinding = {
      host: requestHost,
      runId: requestRunId,
      owner: requestOwner,
      runOwner: requestRunOwner,
      snapshot: {progress: snapshot.progress, epoch: snapshot.epoch},
    }
    const generation = requestGeneration.current + 1
    requestGeneration.current = generation
    inFlight.current = true
    setView({kind: 'loading', binding})

    const isCurrent = () =>
      requestGeneration.current === generation &&
      current.current.host === requestHost &&
      current.current.runId === requestRunId &&
      current.current.owner === requestOwner &&
      current.current.runOwner === requestRunOwner &&
      canRequestCheckpointEvidence(
        current.current.host,
        current.current.runId,
        current.current.owner,
        current.current.runOwner,
        current.current.runState,
      )

    try {
      const raw = await requestHost('ordinary_task_action', {
        op: 'checkpoint-evidence',
        id: requestRunId,
        spec: {owner: requestOwner},
        confirmed: false,
      })
      if (!isCurrent()) return
      const receipt = parseCheckpointEvidenceReceipt(raw, requestRunId, requestOwner)
      setView(receipt
        ? {kind: 'result', binding, receipt}
        : {kind: 'error', binding})
    } catch {
      if (isCurrent()) setView({kind: 'error', binding})
    } finally {
      if (requestGeneration.current === generation) inFlight.current = false
    }
  }

  return (
    <div className="fw2-form-row">
      <div className="fw2-inline">
        <button type="button" aria-disabled={loading || undefined} aria-busy={loading || undefined} onClick={() => void verify()}>
          核验检查点记录
        </button>
      </div>
      <div aria-live="polite" aria-atomic="true">
        {visible?.kind === 'loading' && (
          <>
            <p>正在核验检查点记录…</p>
            {pendingProgressChanged && <p>{CHECKPOINT_PENDING_CHANGED_NOTICE}</p>}
          </>
        )}
        {visible?.kind === 'error' && <p>{CHECKPOINT_FAILURE_TEXT}</p>}
        {visible?.kind === 'result' && assessment && (
          <CheckpointResult
            receipt={visible.receipt}
            freshness={assessment.freshness}
            freshnessReason={assessment.reason}
          />
        )}
      </div>
    </div>
  )
}