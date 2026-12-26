import {useEffect, useRef, useState} from 'react'
import type {WorkflowDocV2} from './dsl-types'
import {
  ORDINARY_RULE_RESTORED_EVENT,
  ordinaryRuleReadError,
  ordinaryRuleRestoreError,
  ordinaryRuleSourceLabel,
  readOrdinaryRulePrevious,
  restoreOrdinaryRule,
} from './ordinary-rule-restore'
import type {
  OrdinaryRulePreviousRead,
  OrdinaryRulePreviousSnapshot,
  OrdinaryRuleRestoreResult,
} from './ordinary-rule-restore'
import {OrdinaryRuleRegressionPane} from './OrdinaryRuleRegressionPane'

export type OrdinaryRuleRestoreProps = {
  taskId: string
  offlineDraft?: boolean
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  onRestored?: (
    taskId: string,
    doc: WorkflowDocV2,
    previous: OrdinaryRulePreviousSnapshot
  ) => void
  onPendingChange?: (pending: boolean) => void
}

export function OrdinaryRuleRestore({
  taskId,
  offlineDraft = false,
  invokeHost,
  onRestored,
  onPendingChange,
}: OrdinaryRuleRestoreProps) {
  const [data, setData] = useState<OrdinaryRulePreviousRead | null>(null)
  const [dataScope, setDataScope] = useState<{
    taskId: string
    offlineDraft: boolean
    invokeHost?: OrdinaryRuleRestoreProps['invokeHost']
  } | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')
  const [reloadSeq, setReloadSeq] = useState(0)
  const alive = useRef(true)
  const epoch = useRef(0)
  const locked = useRef(false)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      epoch.current++
    }
  }, [])

  useEffect(() => {
    const onAnnounced = (event: Event) => {
      const detail = (event as CustomEvent<{taskId?: string}>).detail
      if (detail?.taskId === taskId) setReloadSeq(value => value + 1)
    }
    window.addEventListener(ORDINARY_RULE_RESTORED_EVENT, onAnnounced)
    return () => window.removeEventListener(ORDINARY_RULE_RESTORED_EVENT, onAnnounced)
  }, [taskId])

  useEffect(() => {
    const currentEpoch = ++epoch.current
    locked.current = false
    setPending(false)
    setLoading(true)
    setLoadError('')
    setConfirming(false)
    setData(null)
    void (async () => {
      try {
        const next = await readOrdinaryRulePrevious(invokeHost, taskId, offlineDraft)
        if (!alive.current || currentEpoch !== epoch.current) return
        setData(next)
        setDataScope({taskId, offlineDraft, invokeHost})
      } catch (err) {
        if (!alive.current || currentEpoch !== epoch.current) return
        setLoadError(ordinaryRuleReadError(err))
      } finally {
        if (alive.current && currentEpoch === epoch.current) setLoading(false)
      }
    })()
  }, [taskId, invokeHost, offlineDraft, reloadSeq])

  const previous = data?.previous ?? null

  async function confirmRestore(): Promise<void> {
    if (locked.current || !data?.previous) return
    const seen = data
    const currentEpoch = epoch.current
    locked.current = true
    setPending(true)
    setError('')
    setSuccess('')
    onPendingChange?.(true)
    let result: OrdinaryRuleRestoreResult
    try {
      result = await restoreOrdinaryRule(invokeHost, taskId, offlineDraft, seen)
    } catch (err) {
      const active = alive.current && currentEpoch === epoch.current
      onPendingChange?.(false)
      if (!active) return
      locked.current = false
      setPending(false)
      const code = err instanceof Error ? err.message : String(err)
      setError(ordinaryRuleRestoreError(err))
      if (code.includes('ordinary-rule-conflict')) {
        setConfirming(false)
        setReloadSeq(value => value + 1)
      }
      return
    }
    const active = alive.current && currentEpoch === epoch.current
    if (active) {
      locked.current = false
      setPending(false)
      setConfirming(false)
      setData({
        current: {workflow: result.doc, fields: result.fields},
        previous: result.previous,
      })
      setDataScope({taskId, offlineDraft, invokeHost})
      setSuccess(
        result.changed
          ? '已恢复上一版；恢复前的当前版已保存为新的上一版。'
          : '当前规则已是上一版，未产生更改。'
      )
    }
    onPendingChange?.(false)
    // A committed restore must refresh the task library even if this panel was
    // closed while the request was in flight; state above stays unmounted-safe.
    if (result.changed) onRestored?.(taskId, result.doc, result.previous)
  }

  // Only expose data to the child regression pane when it belongs to the exact current read scope.
  const scopedSeen =
    data &&
    dataScope &&
    dataScope.taskId === taskId &&
    dataScope.offlineDraft === offlineDraft &&
    dataScope.invokeHost === invokeHost
      ? data
      : null

  return (
    <section
      className="fw2-form-row"
      aria-label="上一版普通规则"
      aria-busy={loading || pending}
    >
      <div className="fw2-cand">
        <div className="fw2-cand-head">
          <strong>上一版普通规则</strong>
          <button
            type="button"
            disabled={loading || pending || !previous}
            onClick={() => {
              setConfirming(true)
              setError('')
              setSuccess('')
            }}
          >
            恢复上一版
          </button>
        </div>
        {loading ? (
          <small>正在读取上一版…</small>
        ) : loadError ? (
          <div className="fw2-issue" data-level="error" role="alert">
            {loadError}
          </div>
        ) : previous ? (
          <div>
            <div>
              <small>
                保存时间：{previous.savedAt}（UTC）　来源：
                {ordinaryRuleSourceLabel(previous.source)}　字段数：
                {previous.summary.fieldCount}
              </small>
            </div>
            <div>
              <small>
                字段摘要：{previous.fields.length ? previous.fields.join('、') : '无字段'}
              </small>
            </div>
          </div>
        ) : (
          <div>
            <small>暂无上一版</small>
          </div>
        )}

        {' '}
        <OrdinaryRuleRegressionPane
          key={`${taskId}\u0000${offlineDraft ? 'offline' : 'online'}`}
          taskId={taskId}
          offlineDraft={offlineDraft}
          invokeHost={invokeHost}
          seen={scopedSeen}
          blocked={loading || pending || confirming || !scopedSeen}
        />

        {confirming && previous && !loading && (
          <div className="fw2-cand" role="group" aria-label="确认恢复上一版">
            <strong>确认恢复上一版？</strong>
            <div>
              <small>保存时间：{previous.savedAt}（UTC）</small>
            </div>
            <div>
              <small>
                来源：{ordinaryRuleSourceLabel(previous.source)}　字段数：
                {previous.summary.fieldCount}　字段摘要：
                {previous.fields.length ? previous.fields.join('、') : '无字段'}
              </small>
            </div>
            <div>
              <small>
                恢复会替换当前规则；恢复前的当前版将保存为新的上一版，可再次恢复撤回。恢复不会自动运行任务，也不会覆盖正在编辑的未保存草稿。
              </small>
            </div>
            <div className="fw2-inline">
              <button
                type="button"
                className="fw2-primary"
                disabled={pending}
                onClick={() => void confirmRestore()}
              >
                确认恢复
              </button>
              <button
                type="button"
                disabled={pending}
                onClick={() => {
                  setConfirming(false)
                  setError('')
                }}
              >
                取消
              </button>
            </div>
          </div>
        )}

        {error && (
          <div className="fw2-issue" data-level="error" role="alert">
            {error}
          </div>
        )}
        {success && (
          <div className="fw2-issue" data-level="ok" role="status">
            {success}
          </div>
        )}
      </div>
    </section>
  )
}