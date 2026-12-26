import {useContext,useEffect,useMemo,useRef,useState} from 'react'
import {Badge,Button,Dialog} from '../primitives'
import {useDialogFocusTrap} from './useDialogFocusTrap'
import {savedOwner} from './ordinary-batch-diff'
import {OrdinaryRowLocateContext,canOfferRowLocate,type OrdinaryRowLocateRequest} from './ordinary-quality-row-location'
import {
  AUDIT_RETURN_NOTICE,
  OrdinaryAuditReturnContext,
  canRestoreSavedReturn,
  type AuditConfigFieldSnapshot,
  type AuditReturnCandidate,
  type SavedAuditReturn,
} from './ordinary-quality-return'
import type {OrdinaryDataHost,OrdinaryPage} from './ordinary-data-reader'
import {
  auditOrdinarySnapshot,
  QUALITY_AUDIT_MAX_EVIDENCE,
  QUALITY_AUDIT_MAX_ROWS,
  type QualityAuditColumnStat,
  type QualityAuditFailedCheck,
  type QualityAuditFieldType,
  type QualityAuditHead,
  type QualityAuditIssueCode,
  type QualityAuditReport,
  type QualityAuditRunState,
  type QualityAuditSpec,
} from './ordinary-quality-audit'
import './ordinary-quality-audit-ui.css'

const RUN_STATES: readonly QualityAuditRunState[] = ['running', 'paused', 'completed', 'stopped', 'failed', 'blocked']
const RUN_STATE_LABELS: Record<string, string> = {
  completed: '已完成',
  running: '运行中',
  paused: '已暂停',
  stopped: '已停止',
  failed: '执行失败',
  blocked: '已阻止',
  draft: '草稿',
}
const TYPE_LABELS: Record<QualityAuditFieldType, string> = {
  text: '文本（不限制内容格式）',
  'strict-decimal': '严格十进制数字',
  'http-url': 'HTTP(S) 网址',
}
const ISSUE_LABELS: Record<QualityAuditIssueCode, string> = {
  'required-empty': '必填字段为空',
  'type-invalid': '类型不符',
  'empty-key': '组合键为空',
  'duplicate-key': '组合键重复（过量行）',
}
const MAX_UNIQUE_KEY_COLUMNS = 8
export const PERCENT_THRESHOLD_MAX_LENGTH = 16
export const PERCENT_THRESHOLD_MAX_DECIMALS = 6

type TypeChoice = QualityAuditFieldType | ''
type Eligibility = {ok: true; owner: string} | {ok: false; reason: string}
type AuditSession = {
  page: OrdinaryPage
  head: QualityAuditHead
  owner: string
  host: OrdinaryDataHost
  restore?: SavedAuditReturn
}
export type PercentThresholdParse = {ok: true; value: number | null} | {ok: false}

/**
 * Exact decimal percentage -> 0..1 ratio conversion, without float pre-rounding.
 * Blank means unset; "0" is an explicit zero threshold, not unset.
 * Bounded input length and at most 6 decimal places prevent unbounded BigInt work.
 */
export function parsePercentThreshold(input: string): PercentThresholdParse {
  if (typeof input !== 'string') return {ok: false}
  const text = input.trim()
  if (text === '') return {ok: true, value: null}
  if (text.length > PERCENT_THRESHOLD_MAX_LENGTH) return {ok: false}
  const match = /^(\d{1,3})(?:\.(\d{1,6}))?$/.exec(text)
  if (!match) return {ok: false}
  const intPart = match[1]!
  const fracPart = match[2] ?? ''
  const scale = fracPart.length
  const digits = BigInt(intPart + fracPart)
  if (digits > 100n * 10n ** BigInt(scale)) return {ok: false}
  const all = intPart + fracPart
  const shift = scale + 2
  const raw = all.length <= shift
    ? `0.${'0'.repeat(shift - all.length)}${all}`
    : `${all.slice(0, all.length - shift)}.${all.slice(all.length - shift)}`
  let [intOut, fracOut = ''] = raw.split('.')
  intOut = intOut!.replace(/^0+(?=\d)/, '')
  fracOut = fracOut.replace(/0+$/, '')
  const ratioText = fracOut ? `${intOut}.${fracOut}` : intOut!
  const value = Number(ratioText)
  if (!Number.isFinite(value) || value < 0 || value > 1) return {ok: false}
  if (digits !== 0n && value === 0) return {ok: false}
  return {ok: true, value}
}

export function formatPercent(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—'
  const percent = ratio * 100
  if (percent === 0) return '0%'
  if (Number(percent.toFixed(4)) === 0) return '<0.0001%'
  return `${percent.toFixed(4).replace(/\.?0+$/, '')}%`
}

function runStateLabel(state: string): string {
  return RUN_STATE_LABELS[state] ?? state
}

function fetchUnitLabel(fetchUnit: QualityAuditHead['fetchUnit']): string {
  if (fetchUnit === 'batch') return '按批'
  if (fetchUnit === 'detail') return '按条详情'
  return '未标注'
}

function failedCheckLabel(check: QualityAuditFailedCheck): string {
  switch (check.code) {
    case 'required-empty':
      return check.column ? `必填字段为空：${check.column}` : '存在必填字段为空'
    case 'type-invalid':
      return check.column ? `类型不符：${check.column}` : '存在字段类型不符'
    case 'empty-key':
      return '组合键存在空键行'
    case 'duplicate-key':
      return '组合键存在重复过量行（超出首行的行数）'
    case 'overall-empty-ratio':
      return '整体空值率超过声明阈值'
    case 'field-empty-ratio':
      return check.column ? `字段空值率超过声明阈值：${check.column}` : '存在字段空值率超过声明阈值'
  }
}

function verifyPageSnapshot(
  now: OrdinaryPage | null | undefined,
  selectedId: string,
  host: OrdinaryDataHost | undefined,
  busy: boolean,
): Eligibility {
  if (busy) return {ok: false, reason: '正在刷新、翻页或导出，暂不能审核'}
  if (!host) return {ok: false, reason: '未连接本机宿主，暂不能审核'}
  if (!now || now.id !== selectedId) return {ok: false, reason: '当前结果不是所选运行，暂不能审核'}
  if (!/^[a-f0-9]{32}$/.test(now.id)) return {ok: false, reason: '运行编号无效，暂不能审核'}
  if (!savedOwner(now.sourceTaskId)) return {ok: false, reason: '未确认任务归属，暂不能审核'}
  if (now.state === 'draft') return {ok: false, reason: '草稿运行不审核'}
  if (!RUN_STATES.includes(now.state as QualityAuditRunState)) return {ok: false, reason: '运行状态无效，暂不能审核'}
  if (now.fetchUnit !== undefined && now.fetchUnit !== 'batch' && now.fetchUnit !== 'detail') return {ok: false, reason: '运行单位无效，暂不能审核'}
  const maxColumns = now.fetchUnit === 'detail' ? 16 : 12
  if (!Array.isArray(now.columns) || now.columns.length < 1 || now.columns.length > maxColumns) return {ok: false, reason: '字段定义无效，暂不能审核'}
  if (now.columns.some(column => typeof column !== 'string' || !column.trim()) || new Set(now.columns).size !== now.columns.length) return {ok: false, reason: '字段定义无效，暂不能审核'}
  if (!Number.isSafeInteger(now.through) || now.through < 0 || now.through > QUALITY_AUDIT_MAX_ROWS) return {ok: false, reason: '已入库范围无效，暂不能审核'}
  return {ok: true, owner: now.sourceTaskId}
}

function buildHead(now: OrdinaryPage, owner: string): QualityAuditHead {
  return {
    id: now.id,
    sourceTaskId: owner,
    columns: [...now.columns],
    through: now.through,
    state: now.state as QualityAuditRunState,
    ...(now.fetchUnit ? {fetchUnit: now.fetchUnit} : {}),
  }
}

type SpecBuild =
  | {ok: true; spec: QualityAuditSpec; summary: string}
  | {ok: false; reason: string}

function buildSpec(
  columns: readonly string[],
  types: ReadonlyMap<string, TypeChoice>,
  required: ReadonlyMap<string, boolean>,
  keyColumns: ReadonlyMap<string, boolean>,
  overallText: string,
  fieldTexts: ReadonlyMap<string, string>,
): SpecBuild {
  const fields = columns
    .filter(column => Boolean(types.get(column)))
    .map(column => ({column, type: types.get(column) as QualityAuditFieldType}))
  if (fields.length < 1) return {ok: false, reason: '请至少为一个字段明确选择类型（不会按字段名猜测）。'}
  const requiredFields = columns.filter(column => required.get(column) === true && Boolean(types.get(column)))
  const uniqueKey = columns.filter(column => keyColumns.get(column) === true)
  if (uniqueKey.length > MAX_UNIQUE_KEY_COLUMNS) return {ok: false, reason: `组合键最多选择 ${MAX_UNIQUE_KEY_COLUMNS} 列。`}
  const overall = parsePercentThreshold(overallText)
  if (!overall.ok) return {ok: false, reason: '整体空值率阈值必须是 0–100 的严格十进制数字（最多 6 位小数，%），或留空表示未设。'}
  const fieldMaxEmptyRatio = new Map<string, number>()
  for (const column of columns) {
    const raw = fieldTexts.get(column) ?? ''
    if (raw.trim() === '') continue
    const parsed = parsePercentThreshold(raw)
    if (!parsed.ok) return {ok: false, reason: `字段「${column}」空值率阈值必须是 0–100 的严格十进制数字（最多 6 位小数，%），或留空表示未设。`}
    if (parsed.value !== null) fieldMaxEmptyRatio.set(column, parsed.value)
  }
  const thresholds: NonNullable<QualityAuditSpec['thresholds']> = {}
  if (overall.value !== null) thresholds.maxEmptyRatio = overall.value
  if (fieldMaxEmptyRatio.size > 0) {
    // Null-prototype record keeps legal field names such as "__proto__" as own keys.
    const record = Object.create(null) as Record<string, number>
    for (const [column, value] of fieldMaxEmptyRatio) record[column] = value
    thresholds.fieldMaxEmptyRatio = record
  }
  const spec: QualityAuditSpec = {
    fields,
    ...(requiredFields.length > 0 ? {requiredFields} : {}),
    ...(uniqueKey.length > 0 ? {uniqueKey} : {}),
    ...(Object.keys(thresholds).length > 0 ? {thresholds} : {}),
  }
  const thresholdParts = [
    overall.value !== null ? `整体 ≤ ${formatPercent(overall.value)}` : '整体阈值未设',
    ...columns
      .filter(column => fieldMaxEmptyRatio.has(column))
      .map(column => `${column} ≤ ${formatPercent(fieldMaxEmptyRatio.get(column)!)}`),
  ]
  const summary = `将声明检查：${fields.length} 列类型 · 必填 ${requiredFields.length} 列 · 组合键 ${uniqueKey.length > 0 ? uniqueKey.join(' + ') : '未设'} · ${thresholdParts.join(' · ')}`
  return {ok: true, spec, summary}
}

function typeLabel(type: QualityAuditFieldType | null): string {
  return type === null ? '未配置（不检查类型）' : TYPE_LABELS[type]
}

function columnEmptyCell(stat: QualityAuditColumnStat): string {
  return `${stat.emptyCount} / ${stat.denominator}`
}

function initialFieldMap(restore: SavedAuditReturn | undefined, columns: readonly string[]): Map<string, AuditConfigFieldSnapshot> {
  const map = new Map<string, AuditConfigFieldSnapshot>()
  if (restore) {
    for (const field of restore.config.fields) {
      if (columns.includes(field.column)) map.set(field.column, field)
    }
  }
  return map
}

export function OrdinaryQualityAuditPanel({
  now,
  selectedId,
  host,
  busy = false,
}: {
  now: OrdinaryPage
  selectedId: string
  host?: OrdinaryDataHost
  busy?: boolean
}) {
  const [session, setSession] = useState<AuditSession | null>(null)
  const entryRef = useRef<HTMLDivElement>(null)
  const wasOpenRef = useRef(false)
  const auditReturn = useContext(OrdinaryAuditReturnContext)
  const returnRequest = auditReturn?.request ?? null
  const consumeReturnRequest = auditReturn?.consumeRequest
  const eligibility = verifyPageSnapshot(now, selectedId, host, busy)
  // Any snapshot refresh, busy state, run/owner change or host change invalidates immediately.
  useEffect(() => {
    setSession(null)
  }, [now, host, selectedId, busy])
  useEffect(() => {
    if (!returnRequest || !consumeReturnRequest) return
    consumeReturnRequest(returnRequest.token)
    if (!eligibility.ok || !host || busy || selectedId !== returnRequest.record.binding.id) return
    if (!canRestoreSavedReturn(returnRequest.record, host, now, selectedId)) return
    setSession({
      page: now,
      head: buildHead(now, eligibility.owner),
      owner: eligibility.owner,
      host,
      restore: returnRequest.record,
    })
  }, [returnRequest, consumeReturnRequest])
  const activeSession = session && eligibility.ok && session.page === now && session.owner === eligibility.owner && session.host === host
    ? session
    : null
  useEffect(() => {
    const isOpen = activeSession !== null
    if (wasOpenRef.current && !isOpen) entryRef.current?.querySelector<HTMLButtonElement>('button')?.focus()
    wasOpenRef.current = isOpen
  }, [activeSession])
  return (
    <div className="oqau-entry" ref={entryRef}>
      <Button
        variant="secondary"
        size="sm"
        className="oqau-entry-btn"
        disabled={!eligibility.ok}
        aria-haspopup="dialog"
        aria-expanded={activeSession !== null}
        title={eligibility.ok ? '审核本次已入库固定快照' : eligibility.reason}
        onClick={() => {
          if (!eligibility.ok || !host) return
          auditReturn?.invalidate()
          setSession({page: now, head: buildHead(now, eligibility.owner), owner: eligibility.owner, host})
        }}
      >
        质量审核
      </Button>
      {!eligibility.ok && (
        <span className="oqau-entry-reason" role="note">
          {eligibility.reason}
        </span>
      )}
      {activeSession && (
        <QualityAuditDialog
          head={activeSession.head}
          pageName={activeSession.page.name}
          owner={activeSession.owner}
          host={activeSession.host}
          restore={activeSession.restore}
          onClose={() => setSession(null)}
        />
      )}
    </div>
  )
}

function QualityAuditDialog({
  head,
  pageName,
  owner,
  host,
  restore,
  onClose,
}: {
  head: QualityAuditHead
  pageName: string
  owner: string
  host: OrdinaryDataHost
  restore?: SavedAuditReturn
  onClose: () => void
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const firstFieldRef = useRef<HTMLSelectElement>(null)
  const initialFields = useMemo(() => initialFieldMap(restore, head.columns), [restore, head.columns])
  const [types, setTypes] = useState<Map<string, TypeChoice>>(() => new Map<string, TypeChoice>(head.columns.map(column => [column, initialFields.get(column)?.type ?? ''])))
  const [required, setRequired] = useState<Map<string, boolean>>(() => new Map(head.columns.filter(column => initialFields.get(column)?.required).map(column => [column, true] as const)))
  const [keyColumns, setKeyColumns] = useState<Map<string, boolean>>(() => new Map(head.columns.filter(column => initialFields.get(column)?.keyColumn).map(column => [column, true] as const)))
  const [overallThreshold, setOverallThreshold] = useState(() => restore?.config.overallThreshold ?? '')
  const [fieldThresholds, setFieldThresholds] = useState<Map<string, string>>(() => new Map(head.columns.map(column => [column, initialFields.get(column)?.threshold ?? ''])))
  const [busy, setBusy] = useState(false)
  const [report, setReport] = useState<QualityAuditReport | null>(() => restore?.report ?? null)
  const [restoredReport, setRestoredReport] = useState(Boolean(restore))
  const [error, setError] = useState<string | null>(null)
  const rowLocate = useContext(OrdinaryRowLocateContext)
  const auditReturn = useContext(OrdinaryAuditReturnContext)
  const aliveRef = useRef(true)
  const busyRef = useRef(false)
  const epochRef = useRef(0)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      epochRef.current++
      busyRef.current = false
    }
  }, [])

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open && typeof dialog.showModal === 'function') dialog.showModal()
  }, [])
  useDialogFocusTrap(dialogRef, firstFieldRef)

  const specBuild = useMemo(
    () => buildSpec(head.columns, types, required, keyColumns, overallThreshold, fieldThresholds),
    [head.columns, types, required, keyColumns, overallThreshold, fieldThresholds],
  )
  const keyCount = head.columns.filter(column => keyColumns.get(column) === true).length

  function invalidateResult(): void {
    auditReturn?.invalidate()
    epochRef.current++
    busyRef.current = false
    setBusy(false)
    setReport(null)
    setRestoredReport(false)
    setError(null)
  }

  function close(): void {
    auditReturn?.invalidate()
    epochRef.current++
    busyRef.current = false
    onClose()
  }

  function closeForLocate(): void {
    epochRef.current++
    busyRef.current = false
    onClose()
  }

  function locateEvidenceRow(itemRow: number): void {
    if (!report || busy || !rowLocate || !canOfferRowLocate(rowLocate, host, head, itemRow, report.fixedThrough)) return
    const request: OrdinaryRowLocateRequest = {
      row: itemRow,
      id: head.id,
      owner: head.sourceTaskId,
      through: head.through,
      columns: [...head.columns],
    }
    const candidate: AuditReturnCandidate = {
      binding: request,
      report,
      config: {
        overallThreshold,
        fields: head.columns.map(column => ({
          column,
          type: types.get(column) ?? '',
          required: required.get(column) === true,
          keyColumn: keyColumns.get(column) === true,
          threshold: fieldThresholds.get(column) ?? '',
        })),
      },
    }
    closeForLocate()
    rowLocate.locate(request, candidate)
  }

  async function startAudit(): Promise<void> {
    if (busyRef.current || !specBuild.ok) return
    auditReturn?.invalidate()
    const token = ++epochRef.current
    busyRef.current = true
    setBusy(true)
    setReport(null)
    setRestoredReport(false)
    setError(null)
    try {
      const result = await auditOrdinarySnapshot(
        host,
        owner,
        head,
        specBuild.spec,
        () => aliveRef.current && token === epochRef.current,
      )
      if (!aliveRef.current || token !== epochRef.current) return
      setReport(result)
    } catch (cause) {
      if (!aliveRef.current || token !== epochRef.current) return
      setReport(null)
      const message = String(cause instanceof Error ? cause.message : cause).trim()
      setError(message || '审核失败，未生成审核结果。')
    } finally {
      if (aliveRef.current && token === epochRef.current) {
        busyRef.current = false
        setBusy(false)
      }
    }
  }

  const reportStatusLabel = report?.status === 'meets-checks'
    ? '声明检查通过'
    : report?.status === 'needs-review'
      ? '需复核'
      : '无数据'
  const reportTone = report?.status === 'meets-checks' ? 'ok' : report?.status === 'needs-review' ? 'warn' : 'neutral'

  return (
    <Dialog
      ref={dialogRef}
      size="lg"
      className="oqau-dialog"
      aria-label="已入库数据质量审核"
      title="质量审核"
      onCancel={event => {
        event.preventDefault()
        close()
      }}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          close()
        }
      }}
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={() => close()}>
            关闭
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={!specBuild.ok || busy}
            aria-busy={busy}
            onClick={() => void startAudit()}
          >
            {busy ? '正在审核…' : '开始审核'}
          </Button>
        </>
      }
    >
      <div className="oqau-body">
        <section className="oqau-section oqau-scope" aria-label="本次审核范围">
          <h3 className="oqau-h3">审核本次已入库 {head.through} 条</h3>
          {head.through > 0 ? (
            <p className="oqau-note">
              检查范围：第 1–{head.through} 条（全部已入库已提交行；仅覆盖本次固定快照，不代表网站全量）。
            </p>
          ) : (
            <p className="oqau-note">检查范围：本次已入库 0 条，没有可检查的行；不代表网站全量。</p>
          )}
          <p className="oqau-note">
            任务：{pageName} · 宿主状态：{runStateLabel(head.state)} · 运行单位：{fetchUnitLabel(head.fetchUnit)} · 字段 {head.columns.length} 列。
          </p>
          <p className="oqau-note">目标覆盖：未知（本站全量及未入库目标不在本次检查范围内）。</p>
        </section>

        <section className="oqau-section" aria-label="字段配置">
          <h3 className="oqau-h3">字段配置</h3>
          <p className="oqau-note">类型需逐列手动选择，不会按字段名猜测类型或主键；文本表示不限制内容格式。</p>
          <div className="oqau-table-wrap">
            <table className="oqau-table">
              <thead>
                <tr>
                  <th scope="col">字段</th>
                  <th scope="col">类型</th>
                  <th scope="col">必填</th>
                  <th scope="col">组合键</th>
                  <th scope="col">空值率阈值（%）</th>
                </tr>
              </thead>
              <tbody>
                {head.columns.map((column, index) => {
                  const type = types.get(column) ?? ''
                  return (
                    <tr key={column}>
                      <th scope="row">{column}</th>
                      <td>
                        <select
                          ref={index === 0 ? firstFieldRef : undefined}
                          className="oqau-input"
                          aria-label={`字段 ${column} 类型`}
                          value={type}
                          onChange={event => {
                            const value = event.target.value as TypeChoice
                            invalidateResult()
                            setTypes(previous => {
                              const next = new Map(previous)
                              next.set(column, value)
                              return next
                            })
                            if (!value) {
                              setRequired(previous => {
                                const next = new Map(previous)
                                next.delete(column)
                                return next
                              })
                            }
                          }}
                        >
                          <option value="">请选择（不检查类型）</option>
                          {Object.entries(TYPE_LABELS).map(([value, label]) => (
                            <option key={value} value={value}>{label}</option>
                          ))}
                        </select>
                      </td>
                      <td>
                        <input
                          type="checkbox"
                          className="oqau-check"
                          aria-label={`字段 ${column} 必填`}
                          checked={required.get(column) === true}
                          disabled={!type}
                          title={!type ? '请先为该字段选择类型' : undefined}
                          onChange={event => {
                            const checked = event.target.checked
                            invalidateResult()
                            setRequired(previous => {
                              const next = new Map(previous)
                              next.set(column, checked)
                              return next
                            })
                          }}
                        />
                      </td>
                      <td>
                        <input
                          type="checkbox"
                          className="oqau-check"
                          aria-label={`字段 ${column} 组合键`}
                          checked={keyColumns.get(column) === true}
                          disabled={keyColumns.get(column) !== true && keyCount >= MAX_UNIQUE_KEY_COLUMNS}
                          onChange={event => {
                            const checked = event.target.checked
                            if (checked && keyCount >= MAX_UNIQUE_KEY_COLUMNS) return
                            invalidateResult()
                            setKeyColumns(previous => {
                              const next = new Map(previous)
                              next.set(column, checked)
                              return next
                            })
                          }}
                        />
                      </td>
                      <td>
                        <input
                          className="oqau-input oqau-threshold-input"
                          aria-label={`字段 ${column} 空值率阈值（%）`}
                          inputMode="decimal"
                          maxLength={PERCENT_THRESHOLD_MAX_LENGTH}
                          placeholder="留空不设"
                          value={fieldThresholds.get(column) ?? ''}
                          onChange={event => {
                            const value = event.target.value
                            invalidateResult()
                            setFieldThresholds(previous => {
                              const next = new Map(previous)
                              next.set(column, value)
                              return next
                            })
                          }}
                        />
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          {keyCount >= MAX_UNIQUE_KEY_COLUMNS && (
            <p className="oqau-note">组合键最多 {MAX_UNIQUE_KEY_COLUMNS} 列，其余未选列已禁用。</p>
          )}
          <label className="oqau-field-label">
            整体空值率阈值（%）
            <input
              className="oqau-input oqau-threshold-input"
              aria-label="整体空值率阈值（%）"
              inputMode="decimal"
              maxLength={PERCENT_THRESHOLD_MAX_LENGTH}
              placeholder="留空不设"
              value={overallThreshold}
              onChange={event => {
                const value = event.target.value
                invalidateResult()
                setOverallThreshold(value)
              }}
            />
          </label>
          {specBuild.ok ? (
            <p className="oqau-note oqau-config-summary">{specBuild.summary}</p>
          ) : (
            <p className="oqau-config-invalid">{specBuild.reason}</p>
          )}
        </section>

        {busy && (
          <p className="oqau-loading" role="status">
            正在只读读取固定已入库快照并审核…修改配置或关闭面板会取消本次审核并丢弃迟到结果。
          </p>
        )}

        {error !== null && (
          <div className="oqau-error" role="alert">
            <strong>审核失败，未生成审核结果。</strong>
            <p>{error}</p>
          </div>
        )}

        {report && (
          <section className="oqau-section" aria-label="审核报告" aria-live="polite">
            <div className="oqau-report-head">
              <h3 className="oqau-h3">审核报告</h3>
              <Badge tone={reportTone}>{reportStatusLabel}</Badge>
            </div>
            {restoredReport && <p className="oqau-note">{AUDIT_RETURN_NOTICE}</p>}
            {report.status === 'no-data' ? (
              <p className="oqau-note">本次已入库 0 条，无可检查行；空值率以「—」展示。</p>
            ) : report.status === 'meets-checks' ? (
              <p className="oqau-note">声明检查通过：仅表示本次声明的检查项在已检查范围内通过，不代表未声明的业务含义或网站全量覆盖。</p>
            ) : (
              <div className="oqau-failed-wrap">
                <p className="oqau-note">需复核：以下声明检查项未通过，本次结果不构成通过声明。</p>
                <ul className="oqau-failed">
                  {report.failedChecks.map((check, index) => (
                    <li key={`${check.code}-${check.column ?? ''}-${index}`}>{failedCheckLabel(check)}</li>
                  ))}
                </ul>
              </div>
            )}
            <p className="oqau-note">
              {report.fixedThrough > 0
                ? `已检查范围：第 1–${report.fixedThrough} 条（固定已入库快照），已审核 ${report.checkedRows} 行；仅覆盖本次已入库数据，不是当前列表页样本，也不代表网站全量。`
                : `已检查范围：已入库 0 条，已审核 ${report.checkedRows} 行；不代表网站全量。`}
            </p>
            <p className="oqau-note">
              宿主状态：{runStateLabel(report.runState)} · 目标覆盖：未知；{report.runState === 'completed' ? '已完成仅为宿主运行状态，不代表目标全部覆盖。' : '宿主尚未完成，已入库仅为已提交部分。'}
            </p>
            <p className="oqau-note">
              宿主当前已入库 {report.hostTotalAtEnd} 条 · 未纳入新增 {report.outsideFixedSnapshotRows} 条（未纳入本次审核）。
            </p>
            <dl className="oqau-metrics">
              <div className="oqau-metric">
                <dt>已审核行数</dt>
                <dd>{report.checkedRows} / {report.fixedThrough}</dd>
              </div>
              <div className="oqau-metric">
                <dt>空值数 / 分母 / 比例</dt>
                <dd>
                  {report.overall.emptyCells} / {report.overall.totalCells} / {formatPercent(report.overall.emptyRatio)}
                </dd>
              </div>
              <div className="oqau-metric">
                <dt>有效非空行</dt>
                <dd>{report.overall.rowsWithNonEmptyField}</dd>
              </div>
              <div className="oqau-metric">
                <dt>必填空值 / 类型违规</dt>
                <dd>{report.overall.requiredEmptyCells} / {report.overall.typeInvalidCells}</dd>
              </div>
              <div className="oqau-metric">
                <dt>整体空值率阈值</dt>
                <dd>
                  {report.overall.maxEmptyRatio === null
                    ? '未设'
                    : `≤ ${formatPercent(report.overall.maxEmptyRatio)}${report.status === 'no-data' ? '（无数据，不判定）' : report.overall.emptyRatioExceeded ? '（已超过）' : '（未超过）'}`}
                </dd>
              </div>
              <div className="oqau-metric">
                <dt>组合键空行 / 重复过量行</dt>
                <dd>
                  {report.uniqueKey === null
                    ? '未设置组合键'
                    : `${report.uniqueKey.columns.join(' + ')}：空键行 ${report.uniqueKey.emptyKeyRows}；重复过量行 ${report.uniqueKey.duplicateExcessRows}`}
                </dd>
              </div>
            </dl>

            <h4 className="oqau-h4">逐列明细</h4>
            <div className="oqau-table-wrap">
              <table className="oqau-table">
                <thead>
                  <tr>
                    <th scope="col">字段</th>
                    <th scope="col">类型</th>
                    <th scope="col">必填</th>
                    <th scope="col">空值数 / 分母</th>
                    <th scope="col">空值率</th>
                    <th scope="col">阈值</th>
                    <th scope="col">必填空值</th>
                    <th scope="col">类型违规</th>
                  </tr>
                </thead>
                <tbody>
                  {report.columns.map(column => (
                    <tr key={column.column}>
                      <th scope="row">{column.column}</th>
                      <td>{typeLabel(column.type)}</td>
                      <td>{column.required ? '是' : '否'}</td>
                      <td>{columnEmptyCell(column)}</td>
                      <td>{formatPercent(column.emptyRatio)}</td>
                      <td>
                        {column.emptyRatioThreshold === null
                          ? '未设'
                          : `${formatPercent(column.emptyRatioThreshold)}${report.status === 'no-data' ? '（无数据，不判定）' : column.emptyRatioThresholdExceeded ? '（超阈）' : ''}`}
                      </td>
                      <td>{column.requiredEmptyCount}</td>
                      <td>{column.typeInvalidCount}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <h4 className="oqau-h4">脱敏证据（最多 {QUALITY_AUDIT_MAX_EVIDENCE} 条）</h4>
            <p className="oqau-note">
              共 {report.evidence.total} 条，展示 {report.evidence.items.length} 条{report.evidence.truncated ? `（已截断，仅展示前 ${report.evidence.limit} 条）` : ''}；仅含行号、列名与原因，不展示原始值。
            </p>
            {report.evidence.items.length > 0 ? (
              <div className="oqau-table-wrap">
                <table className="oqau-table">
                  <thead>
                    <tr>
                      <th scope="col">行号</th>
                      <th scope="col">列名</th>
                      <th scope="col">原因</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.evidence.items.map((item, index) => (
                      <tr key={`${item.row}-${item.code}-${index}`}>
                        <td>
                          {canOfferRowLocate(rowLocate, host, head, item.row, report.fixedThrough) ? (
                            <Button
                              variant="secondary"
                              size="xs"
                              aria-label={`定位第 ${item.row} 行`}
                              title={`定位第 ${item.row} 行`}
                              onClick={() => locateEvidenceRow(item.row)}
                            >
                              第 {item.row} 行
                            </Button>
                          ) : `第 ${item.row} 行`}
                        </td>
                        <td>{item.columns.join('、')}</td>
                        <td>{ISSUE_LABELS[item.code]}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="oqau-note">异常证据：0 条。</p>
            )}
          </section>
        )}
      </div>
    </Dialog>
  )
}