import {useEffect, useRef, useState} from 'react'
import {Button} from '../primitives'
import type {OrdinaryPage, OrdinaryDataHost} from './ordinary-data-reader'
import {batchCandidates, batchHead, compareSaved, savedOwner, type SavedBatch} from './ordinary-batch-diff'
import {confirmedReceipt} from './file-export-receipt'
import {buildOrdinaryBatchDiffExport, type DiffExportBatchMeta} from './ordinary-batch-diff-export'
import {batchDiffFilterOptions, filterBatchDiffItems} from './ordinary-batch-presence-filter'
import type {BatchRow} from './batch-record-compare'
import {OrdinaryBatchFieldProfile} from './OrdinaryBatchFieldProfile'

type Output = Awaited<ReturnType<typeof compareSaved>>
type ComparedMeta = {
  before: DiffExportBatchMeta
  after: DiffExportBatchMeta
  keys: string[]
  compareFields: string[]
  beforeColumns: string[]
  afterColumns: string[]
}

const labels: Record<string, string> = {completed: '已完成', running: '运行中', paused: '已暂停', stopped: '已停止', failed: '失败', blocked: '已阻止'}

export function OrdinaryBatchDiff({now, host}: {now: OrdinaryPage; host: OrdinaryDataHost}) {
  const owner = now.sourceTaskId, epoch = useRef(0)
  const [open, O] = useState(false)
  const [list, L] = useState<SavedBatch[]>([])
  const [cursor, C] = useState<{through: number; before: number | null} | null>(null)
  const [id, I] = useState('')
  const [base, B] = useState<OrdinaryPage | null>(null)
  const [keys, K] = useState<string[]>([])
  const [fields, F] = useState<string[]>([])
  const [out, R] = useState<Output | null>(null)
  const [meta, setMeta] = useState<ComparedMeta | null>(null)
  const [busy, U] = useState(false)
  const [err, E] = useState('')
  const [filter, Q] = useState('')
  const [page, P] = useState(0)
  const [pick, D] = useState(-1)
  const [detailPage, J] = useState(0)
  const [exporting, setExporting] = useState(false)
  const [exportMsg, setExportMsg] = useState('')
  const [exportErr, setExportErr] = useState('')
  const [explain, setExplain] = useState<{item: BatchRow; lines: string[]} | null>(null)
  const exportToken = useRef(0)
  const exportingRef = useRef(false)

  useEffect(() => () => {
    epoch.current++
    exportToken.current++
    exportingRef.current = false
  }, [])
  useEffect(() => {
    setExplain(null)
  }, [owner, now.id, now.through, now.state])

  if (!savedOwner(owner) || now.state === 'draft') return null
  const task = owner

  function invalidateExport() {
    exportToken.current++
    exportingRef.current = false
    setExporting(false)
    setExportMsg('')
    setExportErr('')
  }

  const reset = () => {
    R(null)
    setMeta(null)
    P(0)
    Q('')
    D(-1)
    J(0)
    E('')
    setExplain(null)
    invalidateExport()
  }

  async function history(first: boolean) {
    const n = ++epoch.current
    U(true)
    E('')
    try {
      const r = await batchCandidates(host, task, first ? null : cursor!.through, first ? null : cursor!.before)
      if (n !== epoch.current) return
      const a = r.jobs.filter(x => x.id !== now.id)
      if (!first && a.some(x => list.some(y => x.id === y.id))) throw Error('结果批次重复，未加载更多。')
      L(first ? a : [...list, ...a])
      C({through: r.through, before: r.before})
    } catch (e) {
      if (n === epoch.current) E(String((e as Error).message || e))
    } finally {
      if (n === epoch.current) U(false)
    }
  }

  function toggle() {
    epoch.current++
    I('')
    B(null)
    K([])
    F([])
    L([])
    C(null)
    reset()
    U(false)
    O(!open)
    if (!open) void history(true)
  }

  async function choose(s: string) {
    const n = ++epoch.current
    I(s)
    B(null)
    K([])
    F([])
    reset()
    U(false)
    if (!s) return
    U(true)
    try {
      const p = await batchHead(host, s, task)
      if (n === epoch.current) B(p)
    } catch (e) {
      if (n === epoch.current) E(String((e as Error).message || e))
    } finally {
      if (n === epoch.current) U(false)
    }
  }

  async function compare() {
    if (!base) return
    const n = ++epoch.current
    const comparedMeta: ComparedMeta = {
      before: {id: base.id, state: base.state, rows: base.through},
      after: {id: now.id, state: now.state, rows: now.through},
      keys: [...keys],
      compareFields: [...fields],
      beforeColumns: [...base.columns],
      afterColumns: [...now.columns],
    }
    reset()
    U(true)
    try {
      const value = await compareSaved(host, task, base, now, keys, fields, () => n === epoch.current)
      if (n === epoch.current) {
        R(value)
        setMeta(comparedMeta)
      }
    } catch (e) {
      if (n === epoch.current) E(String((e as Error).message || e))
    } finally {
      if (n === epoch.current) U(false)
    }
  }

  async function exportFiltered() {
    if (!out || !meta || busy || exportingRef.current) return
    const snapshotShown = filterBatchDiffItems(out.items, filter)
    if (!snapshotShown.length) return
    exportingRef.current = true
    const token = ++exportToken.current
    setExporting(true)
    setExportMsg('')
    setExportErr('')
    try {
      const built = buildOrdinaryBatchDiffExport({
        before: meta.before,
        after: meta.after,
        keys: meta.keys,
        compareFields: meta.compareFields,
        selectedFields: out.fields,
        filter,
        items: snapshotShown,
        beforeRows: out.before,
        afterRows: out.after,
        exportedAt: new Date().toISOString(),
      })
      const raw = await host('flow_v2_m1_export', {
        format: 'json',
        taskName: `${now.name || '普通任务'}-批次差异`,
        payload: built.payload,
        targetPath: null,
        includeBom: false,
        allowEmpty: false,
      })
      if (token !== exportToken.current) return
      const receipt = confirmedReceipt(raw, 'json', built.sourceRowCount)
      if (!receipt) {
        setExportMsg('已取消导出，没有写出文件。')
        return
      }
      setExportMsg(`已导出全部 ${built.groupCount} 组、${built.sourceRowCount} 个来源行（${receipt.rowsExported} 条记录）：${receipt.savedPath}`)
    } catch (e) {
      if (token === exportToken.current) setExportErr(String((e as Error).message || e))
    } finally {
      if (token === exportToken.current) {
        exportingRef.current = false
        setExporting(false)
      }
    }
  }

  const shown = out ? filterBatchDiffItems(out.items, filter) : []
  const sourceRowCount = shown.reduce((sum, item) => sum + item.before.length + item.after.length, 0)
  const item = shown[pick]
  const sides = item
    ? [
        ...item.before.map(i => ['基准', i, out!.before[i - 1]!] as const),
        ...item.after.map(i => ['当前', i, out!.after[i - 1]!] as const),
      ]
    : []
  const canExport = !!out && !!meta && shown.length > 0 && !busy && !exporting

  return (
    <section aria-label="已入库批次对比">
      <button type="button" aria-expanded={open} onClick={toggle}>
        {open ? '收起批次对比' : '比较本任务的两个批次'}
      </button>
      {open && (
        <div>
          <label>
            基准批次{' '}
            <select aria-label="基准批次" value={id} onChange={e => void choose(e.target.value)}>
              <option value="">选择同一任务的另一次运行</option>
              {list.map(x => (
                <option key={x.id} value={x.id}>
                  {new Date(x.updated * 1000).toLocaleString()} · {labels[x.state]} · {x.rows} 行 · {x.id.slice(0, 8)}
                </option>
              ))}
            </select>
          </label>
          {cursor?.before != null && (
            <button type="button" disabled={busy} onClick={() => void history(false)}>
              更早的基准批次
            </button>
          )}
          {cursor && !list.length && !cursor.before && <p>这个任务还没有其他已启动的批次。</p>}
          {!busy && err && !cursor && (
            <button type="button" onClick={() => void history(true)}>
              重读批次列表
            </button>
          )}
          {!busy && err && id && !base && (
            <button type="button" onClick={() => void choose(id)}>
              重读基准批次
            </button>
          )}
          {base && (
            <>
              <p>
                基准：{labels[base.state]}，已入库 {base.through} 行；当前：{labels[now.state]}，已入库 {now.through} 行。仅比较这两个范围，单边出现不等于已删除。
              </p>
              {([
                ['匹配字段', keys, K, fields, base.columns.filter(k => now.columns.includes(k))],
                ['比较字段', fields, F, keys, [...new Set([...base.columns, ...now.columns])]],
              ] as const).map(([title, sel, put, other, candidates]) => (
                <fieldset key={title} disabled={busy}>
                  <legend>{title}</legend>
                  {candidates.map(f => (
                    <label key={f}>
                      <input
                        type="checkbox"
                        checked={sel.includes(f)}
                        disabled={other.includes(f)}
                        onChange={() => {
                          put(sel.includes(f) ? sel.filter(x => x !== f) : [...sel, f])
                          reset()
                        }}
                      />
                      {f}
                    </label>
                  ))}
                </fieldset>
              ))}
              <button type="button" disabled={busy || !keys.length || !fields.length} onClick={() => void compare()}>
                比较已入库记录
              </button>
            </>
          )}
          {busy && <p role="status">正在读取本机批次…</p>}
          {err && <p role="alert">{err}</p>}
          {out && (
            <section aria-label="已入库字段差异">
              <div className="fw2-inline">
                <label>
                  显示差异{' '}
                  <select
                    aria-label="显示差异"
                    value={filter}
                    onChange={e => {
                      Q(e.target.value)
                      P(0)
                      D(-1)
                      J(0)
                      setExplain(null)
                      invalidateExport()
                    }}
                  >
                    <option value="">全部（{out.items.length}）</option>
                    {batchDiffFilterOptions(out.items).map(({value, count}) => (
                      <option key={value} value={value}>
                        {value}（{count}）
                      </option>
                    ))}
                  </select>
                </label>
                <Button variant="secondary" size="sm" disabled={!canExport} onClick={() => void exportFiltered()}>
                  导出当前筛选
                </Button>
                <span>
                  导出全部 {shown.length} 组、{sourceRowCount} 个来源行（不是仅当前页）
                </span>
              </div>
              <p>「仅当前样本 / 仅基准样本」按组有可比较业务键且来源行只出现在对应侧筛选（含该侧单边重复或冲突），不代表现实新增或删除；各分类可重叠，各类计数之和不是总组数。</p>
              {exporting && <p role="status">正在整理当前筛选的全部差异并等待本机保存…</p>}
              {exportMsg && <p role="status">{exportMsg}</p>}
              {exportErr && <p role="alert">{exportErr}</p>}
              <table className="fw2-dc-table">
                <thead>
                  <tr>
                    <th>结果</th>
                    <th>匹配值</th>
                    <th>基准 / 当前行数</th>
                    <th>字段</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.slice(30 * page, 30 * page + 30).map((v, i) => (
                    <tr key={i}>
                      <th>{v.label}</th>
                      <td>{v.key}</td>
                      <td>
                        {v.before.length} / {v.after.length}
                      </td>
                      <td>
                        <button
                          type="button"
                          onClick={() => {
                            D(30 * page + i)
                            J(0)
                            setExplain(null)
                          }}
                        >
                          查看原值
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {shown.length > 30 && (
                <p>
                  <button
                    type="button"
                    disabled={!page}
                    onClick={() => {
                      P(page - 1)
                      D(-1)
                      setExplain(null)
                    }}
                  >
                    上一页差异
                  </button>{' '}
                  {page + 1}/{Math.ceil(shown.length / 30)}{' '}
                  <button
                    type="button"
                    disabled={(page + 1) * 30 >= shown.length}
                    onClick={() => {
                      P(page + 1)
                      D(-1)
                      setExplain(null)
                    }}
                  >
                    下一页差异
                  </button>
                </p>
              )}
              {item && (
                <section aria-label="原始行值">
                  <h4>
                    {item.label} · {item.key}
                  </h4>
                  {typeof item.memo === 'function' && (
                    <div>
                      <button
                        type="button"
                        aria-expanded={explain?.item === item}
                        onClick={() => setExplain({item, lines: item.memo!()})}
                      >
                        解释重复组
                      </button>
                      {explain?.item === item && (
                        <div aria-label="重复组解释">
                          {explain.lines.map((line, i) => (
                            <p key={i}>{line}</p>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                  <table className="fw2-dc-table">
                    <thead>
                      <tr>
                        <th>来源行</th>
                        {out.fields.map(f => (
                          <th key={f}>{f}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {sides.slice(20 * detailPage, 20 * detailPage + 20).map(([side, line, row]) => (
                        <tr key={side + line}>
                          <th>
                            {side} #{line}
                          </th>
                          {out.fields.map(f => (
                            <td key={f} className="fw2-dc-original-cell">
                              {!Object.hasOwn(row, f) ? '〈字段不存在〉' : row[f] === '' ? '〈空字符串〉' : row[f]}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {sides.length > 20 && (
                    <p>
                      <button type="button" disabled={!detailPage} onClick={() => J(detailPage - 1)}>
                        上一页原值
                      </button>{' '}
                      {detailPage + 1}/{Math.ceil(sides.length / 20)}{' '}
                      <button type="button" disabled={(detailPage + 1) * 20 >= sides.length} onClick={() => J(detailPage + 1)}>
                        下一页原值
                      </button>
                    </p>
                  )}
                </section>
              )}
              {meta && (
                <OrdinaryBatchFieldProfile
                  key={JSON.stringify([owner, now.id, now.through, now.state, meta])}
                  meta={meta}
                  beforeRows={out.before}
                  afterRows={out.after}
                  host={host}
                />
              )}
            </section>
          )}
        </div>
      )}
    </section>
  )
}