import { useMemo, useState } from 'react'
import {
  computeNumberEndValue,
  computeNumberRepeatCount,
  expandBatchParam,
} from './batch-url-params'
import type { BatchDateFormat, BatchParamKind, BatchParamSpec } from './batch-url-params'

import { TableColumnImport } from './TableColumnImport'

export type BatchParamModalProps = {
  initial: BatchParamSpec
  isEdit: boolean
  existingNames: readonly string[]
  onSave: (next: BatchParamSpec) => void
  onCancel: () => void
}

export function BatchParamModal({
  initial,
  isEdit,
  existingNames,
  onSave,
  onCancel,
}: BatchParamModalProps) {
  const [draft, setDraft] = useState<BatchParamSpec>(() => ({ ...initial }))
  const [error, setError] = useState('')
  const [importPending,setImportPending]=useState(false)

  const endValue = useMemo(() => computeNumberEndValue(draft), [draft])

  const preview = useMemo(() => {
    try {
      const vals = expandBatchParam(draft, 10000)
      const head = vals.slice(0, 8).join(', ')
      return { ok: true as const, count: vals.length, text: vals.length > 8 ? `${head} …（共 ${vals.length} 项）` : head }
    } catch (e) {
      return { ok: false as const, count: 0, text: e instanceof Error ? e.message : String(e) }
    }
  }, [draft])

  function handleConfirm() {
    const cleanName = draft.name.trim()
    if (!cleanName) {
      setError('参数名称不能为空。')
      return
    }
    if (existingNames.some(n => n === cleanName && (!isEdit || n !== initial.name))) {
      setError(`参数「${cleanName}」已存在，请使用不同名称。`)
      return
    }
    if (!preview.ok) {
      setError(preview.text)
      return
    }
    onSave({ ...draft, name: cleanName })
  }

  return (
    <div className="fw2-modal-backdrop" role="dialog" aria-modal="true" aria-label={isEdit ? '修改参数' : '添加参数'}>
      <div className="fw2-modal-card">
        <div className="fw2-pane-head">
          <strong>{isEdit ? '修改参数' : '添加参数'}</strong>
          <button type="button" className="fw2-quiet" aria-label="关闭参数弹窗" onClick={onCancel}>
            ×
          </button>
        </div>
        <div className="fw2-pane-body">
          <div className="fw2-form-grid">
            <span className="fw2-form-label">参数名称</span>
            <input
              type="text"
              aria-label="参数名称"
              value={draft.name}
              onChange={e => { setDraft(prev => ({ ...prev, name: e.target.value })); setError('') }}
            />

            <span className="fw2-form-label">参数类型</span>
            <div className="fw2-radio-row" role="radiogroup" aria-label="参数类型">
              {(
                [
                  ['number', '数字变更'],
                  ['letter', '字母变更'],
                  ['date', '时间变更'],
                  ['list', '自定义列表'],
                ] as ReadonlyArray<[BatchParamKind, string]>
              ).map(([kind, label]) => (
                <label key={kind} className="fw2-check">
                  <input
                    type="radio"
                    name="batch-param-kind"
                    checked={draft.kind === kind}
                    onChange={() => { setDraft(prev => ({ ...prev, kind })); setError('') }}
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>

            {draft.kind === 'number' && (
              <>
                <span className="fw2-form-label">开始数字</span>
                <div className="fw2-inline">
                  <input
                    type="number"
                    className="fw2-input-sm"
                    aria-label="开始数字"
                    value={draft.startNum}
                    onChange={e => setDraft(prev => ({ ...prev, startNum: Number(e.target.value) || 0 }))}
                  />
                  <label className="fw2-check">
                    <input
                      type="checkbox"
                      checked={draft.zeroPad}
                      onChange={e => setDraft(prev => ({ ...prev, zeroPad: e.target.checked }))}
                    />
                    <span>数字前补零</span>
                  </label>
                </div>

                <span className="fw2-form-label">每次动作</span>
                <div className="fw2-inline">
                  <select
                    className="fw2-select-sm"
                    aria-label="变化方向"
                    value={draft.direction}
                    onChange={e => setDraft(prev => ({ ...prev, direction: e.target.value as 'inc' | 'dec' }))}
                  >
                    <option value="inc">递增</option>
                    <option value="dec">递减</option>
                  </select>
                  <input
                    type="number"
                    min={1}
                    className="fw2-num-sm"
                    aria-label="步长"
                    value={draft.stepNum}
                    onChange={e => setDraft(prev => ({ ...prev, stepNum: Math.max(1, Number(e.target.value) || 1) }))}
                  />
                </div>

                <span className="fw2-form-label">结束条件</span>
                <div className="fw2-inline">
                  <label className="fw2-inline">
                    <span>重复次数</span>
                    <input
                      type="number"
                      min={1}
                      max={10000}
                      className="fw2-num-sm"
                      aria-label="重复次数"
                      value={draft.repeatCount}
                      onChange={e => setDraft(prev => ({ ...prev, repeatCount: Math.max(1, Number(e.target.value) || 1) }))}
                    />
                  </label>
                  <label className="fw2-inline">
                    <span>结束值</span>
                    <input
                      type="number"
                      className="fw2-num-sm"
                      aria-label="结束值"
                      value={endValue}
                      onChange={e => {
                        const targetEnd = Number(e.target.value)
                        if (Number.isFinite(targetEnd)) {
                          const cnt = computeNumberRepeatCount(draft.startNum, draft.direction, draft.stepNum, targetEnd)
                          setDraft(prev => ({ ...prev, repeatCount: cnt }))
                        }
                      }}
                    />
                  </label>
                </div>
              </>
            )}

            {draft.kind === 'letter' && (
              <>
                <span className="fw2-form-label">字母范围</span>
                <div className="fw2-inline">
                  <input
                    maxLength={1}
                    className="fw2-num-sm"
                    aria-label="开始字母"
                    value={draft.startChar}
                    onChange={e => setDraft(prev => ({ ...prev, startChar: e.target.value }))}
                  />
                  <span>至</span>
                  <input
                    maxLength={1}
                    className="fw2-num-sm"
                    aria-label="结束字母"
                    value={draft.endChar}
                    onChange={e => setDraft(prev => ({ ...prev, endChar: e.target.value }))}
                  />
                  <select
                    className="fw2-select-sm"
                    aria-label="字母大小写"
                    value={draft.letterCase}
                    onChange={e => setDraft(prev => ({ ...prev, letterCase: e.target.value as 'lower' | 'upper' }))}
                  >
                    <option value="lower">小写 (a–z)</option>
                    <option value="upper">大写 (A–Z)</option>
                  </select>
                </div>
              </>
            )}

            {draft.kind === 'date' && (
              <>
                <span className="fw2-form-label">日期区间</span>
                <div className="fw2-inline">
                  <input
                    type="date"
                    className="fw2-input-sm"
                    aria-label="开始日期"
                    value={draft.startDate}
                    onChange={e => setDraft(prev => ({ ...prev, startDate: e.target.value }))}
                  />
                  <span>至</span>
                  <input
                    type="date"
                    className="fw2-input-sm"
                    aria-label="结束日期"
                    value={draft.endDate}
                    onChange={e => setDraft(prev => ({ ...prev, endDate: e.target.value }))}
                  />
                </div>

                <span className="fw2-form-label">间隔与格式</span>
                <div className="fw2-inline">
                  <label className="fw2-inline">
                    <span>步长（天）</span>
                    <input
                      type="number"
                      min={1}
                      className="fw2-num-sm"
                      aria-label="间隔天数"
                      value={draft.stepDays}
                      onChange={e => setDraft(prev => ({ ...prev, stepDays: Math.max(1, Number(e.target.value) || 1) }))}
                    />
                  </label>
                  <select
                    className="fw2-select-sm"
                    aria-label="日期格式"
                    value={draft.dateFormat}
                    onChange={e => setDraft(prev => ({ ...prev, dateFormat: e.target.value as BatchDateFormat }))}
                  >
                    <option value="YYYY-MM-DD">YYYY-MM-DD</option>
                    <option value="YYYY/MM/DD">YYYY/MM/DD</option>
                    <option value="YYYYMMDD">YYYYMMDD</option>
                  </select>
                </div>
              </>
            )}

            {draft.kind === 'list' && (
              <>
                <span className="fw2-form-label">列表来源</span>
                <TableColumnImport mode="parameter" onPending={setImportPending} onApply={values=>{setDraft(prev=>({...prev,listText:values.join('\n')}));setError('')}}/>
                <span className="fw2-form-label">列表内容</span>
                <textarea
                  className="fw2-url-textarea"
                  aria-label="自定义参数列表"
                  placeholder="每行一个值，例如关键词、分类 ID 或城市拼音"
                  value={draft.listText}
                  onChange={e => setDraft(prev => ({ ...prev, listText: e.target.value }))}
                />
              </>
            )}
          </div>

          {error && <div className="fw2-issue" data-level="warning">{error}</div>}

          <div className="fw2-modal-footer">
            <span className="fw2-breadcrumb">
              参数预览：{preview.text}
            </span>
            <div className="fw2-inline">
              <button type="button" onClick={onCancel}>
                取消
              </button>
              <button type="button" className="fw2-primary" disabled={draft.kind==='list'&&importPending} onClick={handleConfirm}>
                确定
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
