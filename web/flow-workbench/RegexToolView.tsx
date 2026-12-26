import { useMemo, useState } from 'react'
import type { ExtractField } from './dsl'
import { REGEX_PRESETS, evaluateRegexTool } from './regex-tool'

export type RegexToolViewProps = {
  fields: readonly ExtractField[]
  onApplyToField?: (fieldId: string, mode: 'RegMatch' | 'RegReplace', pattern: string, replaceWith: string) => void
}

export function RegexToolView({ fields, onApplyToField }: RegexToolViewProps) {
  const [pattern, setPattern] = useState(REGEX_PRESETS[0]!.pattern)
  const [flags, setFlags] = useState('g')
  const [sampleText, setSampleText] = useState(REGEX_PRESETS[0]!.sample)
  const [replaceWith, setReplaceWith] = useState('$1')
  const [targetFieldId, setTargetFieldId] = useState<string>(fields[0]?.id ?? '')

  const result = useMemo(
    () => evaluateRegexTool(pattern, flags, sampleText, replaceWith),
    [pattern, flags, sampleText, replaceWith]
  )

  function toggleFlag(ch: string): void {
    setFlags(prev => (prev.includes(ch) ? prev.replace(ch, '') : prev + ch))
  }

  const effectiveFieldId = fields.some(f => f.id === targetFieldId)
    ? targetFieldId
    : (fields[0]?.id ?? '')

  return (
    <div className="fw2-subview fw2-regex-view" aria-label="可视化正则表达式测试工具">
      <section className="fw2-pane">
        <div className="fw2-pane-head">
          <strong>正则表达式测试与字段清洗生成工具</strong>
          <div className="fw2-inline">
            {['g', 'i', 'm', 's'].map(fl => (
              <button
                key={fl}
                type="button"
                data-active={flags.includes(fl)}
                onClick={() => toggleFlag(fl)}
              >
                标志 /{fl}
              </button>
            ))}
          </div>
        </div>
        <div className="fw2-pane-body">
          <div className="fw2-inline">
            {REGEX_PRESETS.map(p => (
              <button
                key={p.id}
                type="button"
                title={p.description}
                onClick={() => {
                  setPattern(p.pattern)
                  setFlags(p.flags)
                  setSampleText(p.sample)
                }}
              >
                {p.label}
              </button>
            ))}
          </div>

          <div className="fw2-split">
            <div className="fw2-form-row">
              <span>正则表达式 (Pattern)</span>
              <input
                aria-label="正则表达式输入框"
                value={pattern}
                onChange={e => setPattern(e.target.value)}
                placeholder="输入正则表达式…"
              />
            </div>
            <div className="fw2-form-row">
              <span>替换模板 (用于正则替换预览 / RegReplace)</span>
              <input
                aria-label="正则替换文本"
                value={replaceWith}
                onChange={e => setReplaceWith(e.target.value)}
                placeholder="如 $1 或空字符串"
              />
            </div>
          </div>

          {!result.ok && (
            <div className="fw2-issue" data-level="error" role="alert">
              {result.error}
            </div>
          )}

          {fields.length > 0 && onApplyToField && (
            <div className="fw2-inline">
              <span>一键回写至当前提取字段：</span>
              <select
                aria-label="目标清洗字段"
                value={effectiveFieldId}
                onChange={e => setTargetFieldId(e.target.value)}
              >
                {fields.map(f => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="fw2-primary"
                disabled={!result.ok || !pattern.trim() || !effectiveFieldId}
                onClick={() => onApplyToField(effectiveFieldId, 'RegMatch', pattern, replaceWith)}
              >
                应用为正则匹配清洗 (RegMatch)
              </button>
              <button
                type="button"
                disabled={!result.ok || !pattern.trim() || !effectiveFieldId}
                onClick={() => onApplyToField(effectiveFieldId, 'RegReplace', pattern, replaceWith)}
              >
                应用为正则替换清洗 (RegReplace)
              </button>
            </div>
          )}
        </div>
      </section>

      <div className="fw2-split">
        <section className="fw2-pane">
          <div className="fw2-pane-head">
            <strong>测试文本与高亮命中（共 {result.matchCount} 处匹配）</strong>
          </div>
          <div className="fw2-pane-body">
            <textarea
              aria-label="正则测试文本"
              rows={5}
              value={sampleText}
              onChange={e => setSampleText(e.target.value)}
            />
            <div className="fw2-regex-preview" aria-label="正则匹配高亮结果">
              {result.segments.map((seg, idx) =>
                seg.isMatch ? (
                  <mark key={idx} className="fw2-regex-hit" title={`匹配 #${seg.matchIndex}`}>
                    {seg.text}
                  </mark>
                ) : (
                  <span key={idx}>{seg.text}</span>
                )
              )}
            </div>
          </div>
        </section>

        <section className="fw2-pane">
          <div className="fw2-pane-head">
            <strong>捕获组明细与替换结果预览</strong>
          </div>
          <div className="fw2-pane-body">
            <div className="fw2-table-wrap">
              <table className="fw2-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>起始位置</th>
                    <th>完整匹配 ($0)</th>
                    <th>捕获组 ($1...)</th>
                  </tr>
                </thead>
                <tbody>
                  {result.matches.slice(0, 40).map((m, idx) => (
                    <tr key={idx}>
                      <td>{idx + 1}</td>
                      <td>{m.index}</td>
                      <td>{m.match}</td>
                      <td>{m.groups.length ? m.groups.join(' | ') : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <strong>替换后文本预览：</strong>
            <pre className="fw2-dsl-box">{result.replaced}</pre>
          </div>
        </section>
      </div>
    </div>
  )
}
