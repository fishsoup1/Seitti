import {Fragment, useState} from 'react'
import type {OrdinaryDataHost} from './ordinary-data-reader'
import {
  buildOrdinaryBatchFieldProfile,
  FIELD_PROFILE_CATEGORIES,
  FIELD_PROFILE_CATEGORY_LABELS,
  type FieldProfileCounts,
  type FieldProfileMeta,
  type FieldProfileReport,
  type FieldProfileRow,
  type FieldProfileSide,
} from './ordinary-batch-field-profile'

function deltaText(delta: FieldProfileCounts | null): string {
  if (!delta) return '不判定'
  const parts = FIELD_PROFILE_CATEGORIES.filter(category => delta[category] !== 0).map(
    category => `${FIELD_PROFILE_CATEGORY_LABELS[category]} ${delta[category]! > 0 ? '+' : ''}${delta[category]}`,
  )
  return parts.length ? parts.join('、') : '0'
}

function SideCells({side}: {side: FieldProfileSide}) {
  return (
    <>
      <td>{side.schemaPresent ? '存在' : '不存在'}</td>
      <td>{side.denominator === 0 ? '0 行（无可比较值，不判定）' : `${side.denominator} 行`}</td>
      {FIELD_PROFILE_CATEGORIES.map(category => (
        <td key={category}>{side.counts[category]}</td>
      ))}
    </>
  )
}

type FieldProfileSession = {
  host: OrdinaryDataHost
  meta: FieldProfileMeta
  beforeRows: readonly FieldProfileRow[]
  afterRows: readonly FieldProfileRow[]
  open: boolean
  attempted: boolean
  report: FieldProfileReport | null
  error: string
}

function freshSession(
  host: OrdinaryDataHost,
  meta: FieldProfileMeta,
  beforeRows: readonly FieldProfileRow[],
  afterRows: readonly FieldProfileRow[],
): FieldProfileSession {
  return {host, meta, beforeRows, afterRows, open: false, attempted: false, report: null, error: ''}
}

/**
 * Default-collapsed field-shape summary. Report and open state are bound synchronously to the
 * exact meta, projection and host references; a changed input is immediately closed and reset.
 * The single synchronous computation happens only when the user expands the fresh details.
 */
export function OrdinaryBatchFieldProfile({
  meta,
  beforeRows,
  afterRows,
  host,
}: {
  meta: FieldProfileMeta
  beforeRows: readonly FieldProfileRow[]
  afterRows: readonly FieldProfileRow[]
  host: OrdinaryDataHost
}) {
  const [session, setSession] = useState<FieldProfileSession>(() => freshSession(host, meta, beforeRows, afterRows))
  const current =
    session.host === host &&
    session.meta === meta &&
    session.beforeRows === beforeRows &&
    session.afterRows === afterRows
      ? session
      : freshSession(host, meta, beforeRows, afterRows)
  if (current !== session) setSession(current)

  function toggle() {
    if (current.open) {
      setSession({...current, open: false})
      return
    }
    let report = current.report
    let error = current.error
    if (!current.attempted) {
      try {
        report = buildOrdinaryBatchFieldProfile({
          meta: current.meta,
          beforeRows: current.beforeRows,
          afterRows: current.afterRows,
        })
        error = ''
      } catch (cause) {
        report = null
        error = cause instanceof Error && cause.message.trim() ? cause.message : '字段形态对照未生成。'
      }
    }
    setSession({...current, open: true, attempted: true, report, error})
  }

  return (
    <details open={current.open}>
      <summary
        onClick={event => {
          event.preventDefault()
          toggle()
        }}
      >
        字段形态对照（仅本次所选比较字段）
      </summary>
      {current.open && (
        <div>
          {current.error ? (
            <p role="alert">{current.error}</p>
          ) : current.report ? (
            <>
              <p>
                仅依据两份已提交固定投影（基准固定 {current.report.before.through} 行、当前固定 {current.report.after.through} 行，含重复记录），只统计本次所选比较字段，不含匹配键。每列按原文互斥分为缺列、空白（trim 后为空）、严格有限十进制、合法无凭据 HTTP(S) 网址、其他文本，五类计数之和等于该侧分母。形态变化不是已确认的业务类型、字段语义或网站覆盖变化；缺列 ≠ 空值；0 行时不判定。本对照不受上方组级筛选影响；绝对数量差仅为当前减基准的计数差（非比例），不代表异常。
              </p>
              <div className="fw2-dc-table-wrap">
                <table className="fw2-dc-table" aria-label="字段形态对照表">
                  <thead>
                    <tr>
                      <th>字段</th>
                      <th>侧</th>
                      <th>字段结构/是否存在</th>
                      <th>分母</th>
                      {FIELD_PROFILE_CATEGORIES.map(category => (
                        <th key={category}>{FIELD_PROFILE_CATEGORY_LABELS[category]}</th>
                      ))}
                      <th>绝对数量差（当前 − 基准，非比例）</th>
                    </tr>
                  </thead>
                  <tbody>
                    {current.report.columns.map(column => (
                      <Fragment key={column.field}>
                        <tr>
                          <th rowSpan={2}>{column.field}</th>
                          <td>基准</td>
                          <SideCells side={column.before} />
                          <td rowSpan={2}>{deltaText(column.delta)}</td>
                        </tr>
                        <tr>
                          <td>当前</td>
                          <SideCells side={column.after} />
                        </tr>
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          ) : null}
        </div>
      )}
    </details>
  )
}