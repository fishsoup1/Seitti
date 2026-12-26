import {useEffect, useRef, useState} from 'react'
import {ordinaryRuleReadError, readOrdinaryRulePrevious} from './ordinary-rule-restore'
import type {OrdinaryRulePreviousRead} from './ordinary-rule-restore'
import {
  compareOrdinaryRulesOnSample,
  formatOrdinaryRegressionValue,
  localHtmlDisplayName,
  ordinaryRegressionFileIssue,
  ordinaryRegressionFreshReadIssue,
  ordinaryRegressionHtmlIssue,
} from './ordinary-rule-regression'
import type {OrdinaryRuleRegressionReport} from './ordinary-rule-regression'
import './ordinary-rule-regression.css'

export type OrdinaryRuleRegressionPaneProps = {
  taskId: string
  offlineDraft?: boolean
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  seen: OrdinaryRulePreviousRead | null
  blocked: boolean
}

type HostFn = OrdinaryRuleRegressionPaneProps['invokeHost']
type Binding = {taskId: string; offlineDraft: boolean; invokeHost: HostFn; seen: OrdinaryRulePreviousRead | null}
type DisplayResult = {report: OrdinaryRuleRegressionReport; fileName: string}
type PaneContent = {
  binding: Binding
  file: File | null
  fileName: string
  busy: boolean
  message: string
  result: DisplayResult | null
}

function sameBinding(a: Binding, b: Binding): boolean {
  return (
    a.taskId === b.taskId &&
    a.offlineDraft === b.offlineDraft &&
    a.invokeHost === b.invokeHost &&
    a.seen === b.seen
  )
}

function emptyContent(binding: Binding): PaneContent {
  return {binding, file: null, fileName: '', busy: false, message: '', result: null}
}

export function OrdinaryRuleRegressionPane({
  taskId,
  offlineDraft = false,
  invokeHost,
  seen,
  blocked,
}: OrdinaryRuleRegressionPaneProps) {
  const binding: Binding = {taskId, offlineDraft, invokeHost, seen}
  const [open, setOpen] = useState(false)
  const [content, setContent] = useState<PaneContent>(() => emptyContent(binding))
  const epoch = useRef(0)
  const latest = useRef({binding, blocked})
  latest.current = {binding, blocked}

  useEffect(() => {
    const boundForEffect: Binding = {taskId, offlineDraft, invokeHost, seen}
    epoch.current++
    setContent(emptyContent(boundForEffect))
    return () => {
      epoch.current++
    }
  }, [taskId, offlineDraft, invokeHost, seen, blocked])

  const previous = seen?.previous ?? null
  const canUse = Boolean(previous && invokeHost && !blocked)
  const unavailableReason = !invokeHost
    ? '无宿主只读读取通道，不可进行版本对照。'
    : !previous
      ? '暂无已保存上一版，不可进行版本对照。'
      : blocked
        ? '规则正在读取、确认恢复或恢复执行中，暂不可对照。'
        : ''

  // Synchronous render-layer binding: never rely on passive effect cleanup alone to hide stale content.
  const bound = sameBinding(content.binding, binding)
  const shownFileName = bound && !blocked ? content.fileName : ''
  const shownBusy = bound && !blocked ? content.busy : false
  const shownMessage = bound && !blocked ? content.message : ''
  const shown = bound && !blocked ? content.result : null
  const r = shown?.report ?? null

  function closePane() {
    epoch.current++
    setContent(emptyContent(latest.current.binding))
    setOpen(false)
  }

  function toggleOpen() {
    if (open) {
      closePane()
    } else {
      epoch.current++
      setContent(emptyContent(latest.current.binding))
      setOpen(true)
    }
  }

  function onPickFile(file: File | undefined) {
    if (!canUse) return
    ++epoch.current
    const base = emptyContent(latest.current.binding)
    if (!file) {
      setContent({...base, message: '未选择文件。'})
      return
    }
    const issue = ordinaryRegressionFileIssue({name: file.name, size: file.size})
    if (issue) {
      setContent({...base, message: issue})
      return
    }
    setContent({
      ...base,
      file,
      fileName: localHtmlDisplayName(file.name),
      message: '已选择本地文件；只有点击「开始对照」才会读取文件并发起一次 fresh 读取。',
    })
  }

  async function runComparison(): Promise<void> {
    const myBinding = latest.current.binding
    const seenAtStart = myBinding.seen
    const file = sameBinding(content.binding, myBinding) ? content.file : null
    if (!canUse || !seenAtStart?.previous || !invokeHost) {
      setContent(prev => (sameBinding(prev.binding, myBinding) ? {...prev, message: unavailableReason || '当前不可进行对照。'} : prev))
      return
    }
    if (!file) {
      setContent(prev => (sameBinding(prev.binding, myBinding) ? {...prev, message: '请先选择一份本地 .htm 或 .html 文件，再点击开始对照。'} : prev))
      return
    }
    const myEpoch = ++epoch.current
    const myTaskId = taskId
    const myOfflineDraft = offlineDraft
    const myHost = invokeHost
    const active = () =>
      epoch.current === myEpoch &&
      sameBinding(latest.current.binding, myBinding) &&
      !latest.current.blocked &&
      Boolean(latest.current.binding.seen?.previous)
    const updateMine = (patch: Partial<Omit<PaneContent, 'binding'>>) => {
      if (!active()) return
      setContent(prev => (sameBinding(prev.binding, myBinding) ? {...prev, ...patch} : prev))
    }

    const displayName = localHtmlDisplayName(file.name)
    updateMine({busy: true, result: null, message: ''})
    let html = ''
    try {
      const fileIssue = ordinaryRegressionFileIssue({name: file.name, size: file.size})
      if (fileIssue) {
        updateMine({message: fileIssue, busy: false})
        return
      }
      html = await file.text()
      if (!active()) return
      const htmlIssue = ordinaryRegressionHtmlIssue(html)
      if (htmlIssue) {
        updateMine({message: htmlIssue, busy: false})
        return
      }

      let fresh: OrdinaryRulePreviousRead
      try {
        fresh = await readOrdinaryRulePrevious(myHost, myTaskId, myOfflineDraft)
      } catch (err) {
        if (!active()) return
        setContent(prev =>
          sameBinding(prev.binding, myBinding)
            ? {
                ...prev,
                busy: false,
                result: null,
                message:
                  `重新读取已保存规则未获确认（可能存在保存冲突或任务已不可用），已清除旧结果。${ordinaryRuleReadError(err)} ` +
                  '可执行操作：请关闭并重新打开任务设置重新读取当前与上一版规则；确认无保存冲突后，再重新选择本地 HTML 文件点击「开始对照」。不会自动替换、恢复或保存。',
              }
            : prev
        )
        return
      }
      if (!active()) return

      const freshIssue = ordinaryRegressionFreshReadIssue(seenAtStart, fresh)
      if (freshIssue || !fresh.previous) {
        if (!active()) return
        setContent(prev =>
          sameBinding(prev.binding, myBinding)
            ? {
                ...prev,
                busy: false,
                result: null,
                file: null,
                fileName: '',
                message:
                  (freshIssue || '重新读取后缺少上一版规则。') +
                  ' 关闭并重新打开任务设置后可重新读取，再重新选择本地 HTML 文件。',
              }
            : prev
        )
        return
      }

      let next: OrdinaryRuleRegressionReport
      try {
        next = compareOrdinaryRulesOnSample(fresh.previous.workflow, fresh.current.workflow, html, document)
      } catch {
        updateMine({result: null, busy: false, message: '本地样本对照未能完成，未生成结果。'})
        return
      }
      if (!active()) return
      updateMine({result: {report: next, fileName: displayName}, message: '', busy: false})
    } catch {
      updateMine({result: null, busy: false, message: '读取本地文件失败，未生成对照结果。'})
    } finally {
      html = ''
    }
  }

  return (
    <div className="orr-regression">
      <div className="orr-entry">
        <button
          type="button"
          className="orr-toggle"
          aria-expanded={open}
          disabled={!open && !canUse}
          onClick={toggleOpen}
        >
          本地样本版本对照
        </button>
        {!open && unavailableReason && <small className="orr-reason">{unavailableReason}</small>}
      </div>

      {open && (
        <div className="orr-panel" role="group" aria-label="本地样本版本对照面板">
          <p className="orr-note">
            用你显式选择的同一份本地 HTML 分别只读重算「上一版」与「当前已保存版」普通规则，不读取原网址、不执行网页脚本、不修改或保存规则。
            即使两版来源网址或列表顺序不同，也只解释这份 HTML 的规则结果，不判断真实业务数据变化。最多核对前 12 行。
          </p>
          <label className="orr-file-label">
            选择本地 HTML 对照文件
            <input
              className="orr-file-input"
              type="file"
              accept=".html,.htm"
              aria-label="选择本地 HTML 对照文件"
              disabled={shownBusy || blocked || !canUse}
              onChange={e => {
                const f = e.currentTarget.files?.[0]
                e.currentTarget.value = ''
                onPickFile(f)
              }}
            />
          </label>
          <p className="orr-line">{shownFileName ? `已选本地文件：${shownFileName}` : '尚未选择本地 HTML 文件（不会自动读取任何文件）'}</p>
          <div className="orr-actions">
            <button
              type="button"
              className="fw2-primary"
              disabled={!canUse || !shownFileName || shownBusy}
              onClick={() => void runComparison()}
            >
              {shownBusy ? '正在对照…' : '开始对照'}
            </button>
            <button type="button" onClick={closePane}>
              收起对照
            </button>
          </div>
          {shownMessage && (
            <p className="orr-status" role="status" aria-live="polite">
              {shownMessage}
            </p>
          )}

          {r && shown && (
            <div className="orr-result" data-comparable={r.comparable ? 'true' : 'false'}>
              <p className="orr-summary">{r.summaryText}</p>
              <p className="orr-line">样本文件：{shown.fileName}</p>
              <div className="orr-side-list">
                <div className="orr-side" data-side="previous" data-state={r.previous.ok ? 'ok' : 'failed'}>
                  <strong className="orr-side-title">上一版规则（{previous?.savedAt ?? '未知时间'}）</strong>
                  {r.previous.ok ? (
                    <p className="orr-line">
                      规则上限内本地命中 {r.previous.total} 行，本次核对前 {r.previous.rows.length} 行；字段：
                      {r.previous.columns.join('、') || '无'}
                    </p>
                  ) : (
                    <p className="orr-fail">上一版不可对照：{r.previous.reason}（失败不等于一致或业务删除）</p>
                  )}
                </div>
                <div className="orr-side" data-side="current" data-state={r.current.ok ? 'ok' : 'failed'}>
                  <strong className="orr-side-title">当前已保存规则（非未保存草稿）</strong>
                  {r.current.ok ? (
                    <p className="orr-line">
                      规则上限内本地命中 {r.current.total} 行，本次核对前 {r.current.rows.length} 行；字段：
                      {r.current.columns.join('、') || '无'}
                    </p>
                  ) : (
                    <p className="orr-fail">当前版不可对照：{r.current.reason}（失败不等于一致或业务删除）</p>
                  )}
                </div>
              </div>

              {r.comparable && (
                <>
                  <p className="orr-line">新增列（当前有、上一版无）：{r.addedColumns.join('、') || '无'}</p>
                  <p className="orr-line">移除列（上一版有、当前无）：{r.removedColumns.join('、') || '无'}</p>
                  <p className="orr-line">对齐列顺序（先上一版顺序再新增列）：{r.columns.join('、') || '无'}</p>
                  {r.totalCountChanged && (
                    <p className="orr-total-note" data-total-changed="true">
                      本地命中数量变化（独立于前 {r.comparedPositions} 行位置样本）：上一版 {r.previous.ok ? r.previous.total : 0} 行 → 当前版 {r.current.ok ? r.current.total : 0} 行
                      （差值 {r.totalCountDelta > 0 ? `+${r.totalCountDelta}` : r.totalCountDelta}）；不声称两规则整体一致，也不解释为业务记录增删。
                    </p>
                  )}
                  {r.fieldOrderChanged && (
                    <p className="orr-order-note" data-order-changed="true">
                      共同字段的相对顺序有调整；已按字段名而非旧列号对齐，重排本身未计为字段值变化。
                    </p>
                  )}
                  {r.entries.length === 0 ? (
                    <p className="orr-no-diff">
                      所核对的 {r.comparedPositions} 个样本位置中共同字段值一致（仅限上述有限样本，不代表全量、两规则整体或业务记录一致）。
                    </p>
                  ) : (
                    <div className="orr-table-wrap">
                      <table className="orr-table" aria-label="规则版本样本差异">
                        <thead>
                          <tr>
                            <th className="orr-cell" scope="col">位置 / 字段</th>
                            <th className="orr-cell" scope="col">上一版</th>
                            <th className="orr-cell" scope="col">当前已保存</th>
                            <th className="orr-cell" scope="col">差异类型</th>
                          </tr>
                        </thead>
                        <tbody>
                          {r.entries.map((entry, idx) => {
                            if (entry.kind === 'value-changed') {
                              return (
                                <tr key={idx}>
                                  <td className="orr-cell">第 {entry.position} 行 · {entry.field}</td>
                                  <td className="orr-cell">{formatOrdinaryRegressionValue(entry.previous)}</td>
                                  <td className="orr-cell">{formatOrdinaryRegressionValue(entry.current)}</td>
                                  <td className="orr-cell">共同字段值变化</td>
                                </tr>
                              )
                            }
                            if (entry.kind === 'missing-position') {
                              return (
                                <tr key={idx}>
                                  <td className="orr-cell">第 {entry.position} 行位置</td>
                                  <td className="orr-cell">{entry.presentIn === 'previous' ? '存在该位置样本' : '缺此位置（不判值）'}</td>
                                  <td className="orr-cell">{entry.presentIn === 'current' ? '存在该位置样本' : '缺此位置（不判值）'}</td>
                                  <td className="orr-cell">缺样本位置（非业务记录增删）</td>
                                </tr>
                              )
                            }
                            return (
                              <tr key={idx}>
                                <td className="orr-cell">第 {entry.position} 行 · {entry.field}</td>
                                <td className="orr-cell">
                                  {entry.presentIn === 'previous' ? formatOrdinaryRegressionValue(entry.value) : '缺此列（非空字符串）'}
                                </td>
                                <td className="orr-cell">
                                  {entry.presentIn === 'current' ? formatOrdinaryRegressionValue(entry.value) : '缺此列（非空字符串）'}
                                </td>
                                <td className="orr-cell">{entry.presentIn === 'current' ? '新增列（上一版无此列）' : '移除列（当前版无此列）'}</td>
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
