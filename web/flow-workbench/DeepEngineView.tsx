import { useMemo, useState } from 'react'
import type { FlowSample, WorkflowDocV2 } from './dsl'
import {
  analyzeHarApiArchaeology,
  extractEntitiesZeroLlm,
  extractMergedHtmlTable,
  findSimilarElements,
} from './deep-extractors'
import { compileToFlowScript, parseFlowScript, replaySingleStep } from './scope-and-script'
import type { SingleStepReplayReport } from './scope-and-script'
import { compactDomForModel } from './session-tree'

export type DeepEngineViewProps = {
  doc: WorkflowDocV2
  samples: readonly FlowSample[]
  currentSampleHtml: string
  selectedNodeId: string
  onCommitDoc: (nextDoc: WorkflowDocV2, note: string) => void
  onLoadTableRows: (columns: string[], rows: Record<string, string>[], note: string) => void
}

const DEMO_PAGED_HAR = JSON.stringify(
  {
    log: {
      entries: [
        {
          request: {
            method: 'GET',
            url: 'https://api.catalog.invalid/v1/books?page=1&category=systems&token=redact-me',
          },
          response: {
            status: 200,
            content: {
              mimeType: 'application/json',
              text: JSON.stringify({
                items: [
                  { sku: 'BK-101', title: '分布式存储内核', price: 89.0 },
                  { sku: 'BK-102', title: '共识算法精解', price: 108.5 },
                ],
              }),
            },
          },
        },
        {
          request: {
            method: 'GET',
            url: 'https://api.catalog.invalid/v1/books?page=2&category=systems&token=redact-me',
          },
          response: {
            status: 200,
            content: {
              mimeType: 'application/json',
              text: JSON.stringify({
                items: [{ sku: 'BK-103', title: '向量检索引擎', price: 96.0 }],
              }),
            },
          },
        },
      ],
    },
  },
  null,
  2
)

export function DeepEngineView({
  doc,
  samples,
  currentSampleHtml,
  selectedNodeId,
  onCommitDoc,
  onLoadTableRows,
}: DeepEngineViewProps) {
  const autoScript = useMemo(() => compileToFlowScript(doc), [doc])
  const [scriptDraft, setScriptDraft] = useState<string>(() => autoScript)
  const [scriptError, setScriptError] = useState('')
  const [replayReport, setReplayReport] = useState<SingleStepReplayReport | null>(null)
  const [seedSelector, setSeedSelector] = useState('li.book-card, article.product_pod, li')
  const [harInput, setHarInput] = useState(DEMO_PAGED_HAR)

  const unfoldedTable = useMemo(
    () => extractMergedHtmlTable(currentSampleHtml),
    [currentSampleHtml]
  )
  const similarGroup = useMemo(
    () => findSimilarElements(currentSampleHtml, seedSelector),
    [currentSampleHtml, seedSelector]
  )
  const entities = useMemo(
    () => extractEntitiesZeroLlm(currentSampleHtml),
    [currentSampleHtml]
  )
  const compaction = useMemo(
    () => compactDomForModel(currentSampleHtml, 2),
    [currentSampleHtml]
  )
  const harReport = useMemo(() => {
    try {
      return { ok: true as const, items: analyzeHarApiArchaeology(harInput) }
    } catch (e) {
      return {
        ok: false as const,
        error: e instanceof Error ? e.message : String(e),
        items: [],
      }
    }
  }, [harInput])

  function handleSyncFromDoc(): void {
    setScriptDraft(compileToFlowScript(doc))
    setScriptError('')
  }

  function handleApplyScript(): void {
    try {
      const parsed = parseFlowScript(scriptDraft, doc)
      setScriptError('')
      onCommitDoc(parsed, '已从 FlowScript 声明式脚本双向编译更新流程图')
    } catch (e) {
      setScriptError(e instanceof Error ? e.message : String(e))
    }
  }

  function handleSingleStepReplay(): void {
    try {
      const res = replaySingleStep(doc, samples, selectedNodeId)
      setReplayReport(res)
      setScriptError('')
    } catch (e) {
      setScriptError(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <div className="fw2-subview" aria-label="深水区提取引擎与双向脚本">
      <div className="fw2-runner-grid">
        <section className="fw2-pane">
          <div className="fw2-pane-head">
            <strong>FlowScript 双向脚本编译器 & 单步秒级重放</strong>
            <div className="fw2-inline">
              <button type="button" onClick={handleSyncFromDoc}>
                从流程图同步
              </button>
              <button type="button" className="fw2-primary" onClick={handleApplyScript}>
                编译回流程图
              </button>
              <button type="button" onClick={handleSingleStepReplay}>
                ⚡ 单步重放 ({selectedNodeId})
              </button>
            </div>
          </div>
          <div className="fw2-pane-body">
            {scriptError && (
              <div className="fw2-issue" data-level="error">
                {scriptError}
              </div>
            )}
            <textarea
              aria-label="FlowScript 脚本编辑区"
              rows={9}
              value={scriptDraft}
              onChange={e => setScriptDraft(e.target.value)}
            />
            {replayReport && (
              <div className="fw2-smart-card" aria-label="单步重放结果">
                <strong>
                  单步重放「{replayReport.nodeName}」完成（耗时 {replayReport.elapsedMs}ms · 产出{' '}
                  {replayReport.rows.length} 行）
                </strong>
                <div className="fw2-breadcrumb">
                  {replayReport.rows[0]
                    ? JSON.stringify(replayReport.rows[0])
                    : replayReport.logs.join(' · ')}
                </div>
              </div>
            )}

            <hr />
            <strong>2D 合并单元格表格展开器（colSpan / rowSpan 还原）</strong>
            {unfoldedTable.rowCount === 0 ? (
              <small>当前样本未包含 &lt;table&gt; 元素。</small>
            ) : (
              <div className="fw2-cand">
                <div className="fw2-cand-head">
                  <span>
                    检出表格：{unfoldedTable.rowCount} 行 × {unfoldedTable.columns.length} 列
                    {unfoldedTable.hadMergedCells ? '（已展开合并单元格）' : ''}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      onLoadTableRows(
                        unfoldedTable.columns,
                        unfoldedTable.rows,
                        `已展开并载入表格数据（${unfoldedTable.rowCount} 行）`
                      )
                    }
                  >
                    载入表格至预览
                  </button>
                </div>
                <div className="fw2-breadcrumb">列头：{unfoldedTable.columns.join(' | ')}</div>
              </div>
            )}

            <hr />
            <strong>单样本跨容器同类发现（find_similar）与零 LLM 实体提取</strong>
            <div className="fw2-inline">
              <input
                aria-label="单样本种子选择器"
                value={seedSelector}
                onChange={e => setSeedSelector(e.target.value)}
              />
            </div>
            {similarGroup && (
              <div className="fw2-cand">
                <div className="fw2-cand-head">
                  <strong>
                    发现全页同类节点 {similarGroup.peerCount} 项（推荐 CSS：{similarGroup.suggestedCss}）
                  </strong>
                </div>
                <div className="fw2-breadcrumb">推荐 XPath：{similarGroup.suggestedXPath}</div>
              </div>
            )}
            <div className="fw2-breadcrumb">
              零 LLM 实体直提（共 {entities.length} 项）：
              {entities
                .slice(0, 6)
                .map(e => `[${e.kind}] ${e.value}`)
                .join(' · ') || '当前样本无邮箱/金额/日期实体'}
            </div>
          </div>
        </section>

        <section className="fw2-pane">
          <div className="fw2-pane-head">
            <strong>HAR 三阶段接口考古重构器（Inspect → Trace → Reconstruct）</strong>
            <span className="fw2-badge" data-tone="ok">
              DOM 折叠省流 {compaction.reductionPercent}%
            </span>
          </div>
          <div className="fw2-pane-body">
            <textarea
              aria-label="HAR JSON 考古输入"
              rows={8}
              value={harInput}
              onChange={e => setHarInput(e.target.value)}
            />
            {!harReport.ok ? (
              <div className="fw2-issue" data-level="error">
                {harReport.error}
              </div>
            ) : harReport.items.length === 0 ? (
              <small>未在 HAR 中发现包含结构化数组响应的接口记录。</small>
            ) : (
              harReport.items.map((ep, idx) => (
                <div key={idx} className="fw2-cand">
                  <div className="fw2-cand-head">
                    <strong>{ep.routeTemplate}</strong>
                    {ep.reconstructedWorkflow && (
                      <button
                        type="button"
                        className="fw2-primary"
                        onClick={() =>
                          onCommitDoc(
                            ep.reconstructedWorkflow!,
                            `已从 HAR 考古重构分页接口工作流（${ep.paginationStyle}）`
                          )
                        }
                      >
                        一键应用重构工作流
                      </button>
                    )}
                  </div>
                  <div className="fw2-breadcrumb">
                    翻页模式：{ep.paginationStyle}
                    {ep.paginationParam ? ` (${ep.paginationParam})` : ''} · 数组路径：
                    {ep.itemsJsonPath} · 样本记录：{ep.totalSampleRows} 条（自动剥离敏感 Token）
                  </div>
                  <div className="fw2-breadcrumb">
                    推断字段契约：
                    {ep.schema
                      .map(
                        s =>
                          `${s.name}:${s.inferredType}${s.isPrimaryKeyCandidate ? '(PK)' : ''}`
                      )
                      .join(', ')}
                  </div>
                  <pre className="fw2-dsl-box">{ep.sqliteDdl}</pre>
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  )
}
