import {useEffect, useState} from 'react'
import {compareBatches, readBatches, type BatchRow} from './batch-record-compare'

export function BatchRecordPreview({before, after, pointer}: {before: string; after: string; pointer: string}) {
  const [input, I] = useState<ReturnType<typeof readBatches> | null>(null)
  const [keys, K] = useState<string[]>([])
  const [fields, F] = useState<string[]>([])
  const [out, R] = useState<BatchRow[] | null>(null)
  const [err, E] = useState('')
  const [page, P] = useState(0)
  const [explain, setExplain] = useState<{row: number; lines: string[]} | null>(null)

  useEffect(() => {
    setExplain(null)
  }, [before, after, pointer])

  const update = (list: string[], set: (x: string[]) => void, f: string) => {
    set(list.includes(f) ? list.filter(x => x !== f) : [...list, f])
    R(null)
    E('')
    setExplain(null)
  }
  const read = () => {
    try {
      I(readBatches(before, after, pointer))
      K([])
      F([])
      R(null)
      P(0)
      E('')
      setExplain(null)
    } catch (e) {
      I(null)
      R(null)
      E(String(e))
      setExplain(null)
    }
  }
  const run = () => {
    if (!input) return
    try {
      R(compareBatches(input, keys, fields))
      P(0)
      E('')
      setExplain(null)
    } catch (e) {
      R(null)
      E(String(e))
      setExplain(null)
    }
  }
  const go = (next: number) => {
    P(next)
    setExplain(null)
  }

  return (
    <section aria-label="比较两批记录">
      <p>按显式选择的顶层字段匹配。不会合并行、覆盖历史，或把只在基准中出现的行认作已删除。</p>
      <button type="button" onClick={read}>
        读取候选字段
      </button>
      {input && (
        <>
          <p>
            基准 {input.before.length} 行 · 当前 {input.after.length} 行
          </p>
          {(
            [
              ['匹配字段', keys, K, fields],
              ['比较字段', fields, F, keys],
            ] as const
          ).map(([name, list, set, other]) => (
            <fieldset key={name}>
              <legend>{name}</legend>
              {input.fields.map(f => (
                <label key={f}>
                  <input type="checkbox" disabled={other.includes(f)} checked={list.includes(f)} onChange={() => update(list, set, f)} />
                  {f}
                </label>
              ))}
            </fieldset>
          ))}
          <button type="button" className="fw2-primary" disabled={!keys.length || !fields.length} onClick={run}>
            按字段比较
          </button>
        </>
      )}
      {err && <p role="alert">{err}</p>}
      {out && (
        <section aria-label="记录对比结果">
          <p>{out.length} 个结果组。数字 1 和文字 "1" 不合并；有重复键时保留两边原行号。</p>
          <table className="fw2-table">
            <thead>
              <tr>
                {['判断', '匹配值', '基准行号', '当前行号', '差异'].map(v => (
                  <th key={v}>{v}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {out.slice(page * 30, page * 30 + 30).map((r, i) => {
                const index = page * 30 + i
                return (
                  <tr key={index}>
                    <th scope="row">{r.label}</th>
                    <td>{r.key}</td>
                    <td>{r.before.join('、') || '—'}</td>
                    <td>{r.after.join('、') || '—'}</td>
                    <td>
                      {typeof r.memo === 'function' && (
                        <button
                          type="button"
                          aria-expanded={explain?.row === index}
                          onClick={() => setExplain({row: index, lines: r.memo!()})}
                        >
                          解释重复组
                        </button>
                      )}
                      {explain?.row === index && (
                        <div aria-label="重复组解释">
                          {explain.lines.map((line, j) => (
                            <div key={j}>{line}</div>
                          ))}
                        </div>
                      )}
                      {r.details.length <= 2 ? (
                        r.details.join('；') || '—'
                      ) : (
                        <details>
                          <summary>查看 {r.details.length - 1} 条行值或差异</summary>
                          {r.details.map((d, j) => (
                            <div key={j}>{d}</div>
                          ))}
                        </details>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          {out.length > 30 && (
            <nav aria-label="对比结果分页">
              <button type="button" disabled={!page} onClick={() => go(page - 1)}>
                上一页
              </button>{' '}
              {page + 1}/{Math.ceil(out.length / 30)}{' '}
              <button type="button" disabled={(page + 1) * 30 >= out.length} onClick={() => go(page + 1)}>
                下一页
              </button>
            </nav>
          )}
        </section>
      )}
    </section>
  )
}