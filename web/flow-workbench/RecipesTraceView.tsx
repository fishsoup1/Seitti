import{useShelfMarks,type ShelfHost}from'./public-template-shelf'
import { useMemo, useState } from 'react'
import type { WorkflowDocV2 } from './dsl'
import type { OfflineRunReport } from './offline-eval'
import {
  BUILTIN_WORKFLOW_RECIPES,
  applyRecipeToWorkflow,
  compareWorkflowBranches,
  createBranchSnapshot,
  packageWorkflowAsRecipe,
} from './recipes-and-trace'
import type {
  WorkflowBranchSnapshot,
  WorkflowRecipe,
  WorkflowRecipeCategory,
} from './recipes-and-trace'

export type RecipesTraceViewProps = {
  shelfHost?:ShelfHost
  doc: WorkflowDocV2
  currentSampleUrl: string
  liveReport: OfflineRunReport
  trialCacheSize: number
  baselineBranch: WorkflowBranchSnapshot | null
  customRecipes: WorkflowRecipe[]
  favoriteRecipeIds: string[]
  onSetBaselineBranch: (snap: WorkflowBranchSnapshot) => void
  onAddCustomRecipe: (pkg: WorkflowRecipe) => void
  onToggleFavoriteRecipe: (id: string) => void
  onCreateTaskFromRecipe: (rcp: WorkflowRecipe, nextDoc: WorkflowDocV2) => void
  onApplyRecipe: (rcp: WorkflowRecipe, nextDoc: WorkflowDocV2) => void
  onRollbackToBaseline: (doc: WorkflowDocV2) => void
}

export function RecipesTraceView({
  doc,shelfHost,
  currentSampleUrl,
  liveReport,
  trialCacheSize,
  baselineBranch,
  customRecipes,
  favoriteRecipeIds,
  onSetBaselineBranch,
  onAddCustomRecipe,
  onToggleFavoriteRecipe,
  onCreateTaskFromRecipe,
  onApplyRecipe,
  onRollbackToBaseline,
}: RecipesTraceViewProps) {
  const shelf=useShelfMarks(shelfHost)
  const [recipeCategory, setRecipeCategory] = useState<'all' | WorkflowRecipeCategory>('all')
  const [recipeSearch, setRecipeSearch] = useState('')
  const [newRecipeTitle, setNewRecipeTitle] = useState('自定义采集配方')

  const branchDiff = useMemo(
    () => (baselineBranch ? compareWorkflowBranches(baselineBranch, liveReport) : null),
    [baselineBranch, liveReport]
  )

  return (
    <div className="fw2-subview" aria-label="子流程配方库与因果追踪">
      <div className="fw2-runner-grid">
        <section className="fw2-pane">
          <div className="fw2-pane-head">
            <strong>可复用采集配方库（Recipes）与分支对比</strong>
            <button
              type="button"
              onClick={() => {
                const snap = createBranchSnapshot(`基线 ${doc.name}`, doc, liveReport)
                onSetBaselineBranch(snap)
              }}
            >
              冻结当前为对比基线
            </button>
          </div>
          <div className="fw2-pane-body">
            {branchDiff && baselineBranch && (
              <div className="fw2-smart-card">
                <div className="fw2-cand-head">
                  <strong>
                    分支对比（相对「{branchDiff.baselineLabel}」）：行数变化{' '}
                    {branchDiff.rowCountDelta >= 0
                      ? `+${branchDiff.rowCountDelta}`
                      : branchDiff.rowCountDelta}{' '}
                    · 空值率 {Math.round(branchDiff.nullRatioBefore * 100)}% →{' '}
                    {Math.round(branchDiff.nullRatioAfter * 100)}%
                  </strong>
                  <button
                    type="button"
                    onClick={() => onRollbackToBaseline(structuredClone(baselineBranch.doc))}
                  >
                    回退至该基线
                  </button>
                </div>
                {branchDiff.cellDiffs.slice(0, 4).map((d, idx) => (
                  <div key={idx} className="fw2-breadcrumb">
                    第 {d.rowIndex} 行 [{d.column}]：{d.before || '(空)'} → {d.after || '(空)'}
                  </div>
                ))}
              </div>
            )}

            <div className="fw2-inline">
              <input
                aria-label="新配方名称"
                value={newRecipeTitle}
                onChange={e => setNewRecipeTitle(e.target.value)}
              />
              <button
                type="button"
                onClick={() => {
                  const pkg = packageWorkflowAsRecipe(
                    doc,
                    newRecipeTitle,
                    '用户从当前流程保存的子流程配方'
                  )
                  onAddCustomRecipe(pkg)
                }}
              >
                + 打包为本次会话配方
              </button>
            </div>

            <div className="fw2-inline">
              <select
                aria-label="按模板分类筛选"
                value={recipeCategory}
                onChange={e => setRecipeCategory(e.target.value as typeof recipeCategory)}
              >
                <option value="all">
                  全部本地模板 ({customRecipes.length + BUILTIN_WORKFLOW_RECIPES.length})
                </option>
                <option value="catalog">商品/图书目录</option>
                <option value="scroll_feed">无限滚动流</option>
                <option value="news">新闻资讯</option>
                <option value="jobs">招聘岗位</option>
                <option value="table_notice">数据表格/公告</option>
                <option value="form_search">交互表单检索</option>
                <option value="detail_drill">二级详情钻取</option>
                <option value="article_markdown">正文 Markdown</option>
                <option value="quotes_feed">短评/名言流</option>
                <option value="custom">我的自定义配方</option>
              </select>
              <input
                aria-label="搜索模板"
                placeholder="搜索模板名或标签…"
                value={recipeSearch}
                onChange={e => setRecipeSearch(e.target.value)}
              />
            </div>

            {shelfHost&&shelf.error&&<p role="alert">{shelf.error}</p>}
            {[...customRecipes, ...BUILTIN_WORKFLOW_RECIPES]
              .filter(rcp => {
                if (recipeCategory !== 'all' && rcp.category !== recipeCategory) return false
                const q = recipeSearch.trim().toLowerCase()
                if (!q) return true
                return (
                  rcp.title.toLowerCase().includes(q) ||
                  rcp.description.toLowerCase().includes(q) ||
                  (rcp.tags ?? []).some(t => t.toLowerCase().includes(q))
                )
              })
              .map(rcp => {
                const isFav = (shelfHost?shelf.marks:favoriteRecipeIds).includes(rcp.id)
                return (
                  <div key={rcp.id} className="fw2-cand">
                    <div className="fw2-cand-head">
                      <strong>
                        {isFav ? '★ ' : ''}
                        {rcp.title}
                      </strong>
                      <div className="fw2-inline">
                        <button type="button" disabled={!!shelfHost&&shelf.busy} onClick={() => shelfHost?void shelf.mark(rcp.id):onToggleFavoriteRecipe(rcp.id)}>
                          {shelfHost?(isFav?'已收藏':'收藏'):(isFav?'本次已收藏':'本次收藏')}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            const next = applyRecipeToWorkflow(
                              doc,
                              rcp,
                              rcp.defaultUrl ?? currentSampleUrl
                            )
                            onCreateTaskFromRecipe(rcp, next)
                          }}
                        >
                          新建任务使用
                        </button>
                        <button
                          type="button"
                          className="fw2-primary"
                          onClick={() => {
                            const next = applyRecipeToWorkflow(doc, rcp, currentSampleUrl)
                            onApplyRecipe(rcp, next)
                          }}
                        >
                          套用此配方
                        </button>
                      </div>
                    </div>
                    <small>{rcp.description}</small>
                  </div>
                )
              })}
          </div>
        </section>

        <section className="fw2-pane">
          <div className="fw2-pane-head">
            <strong>因果级执行追踪（Causal Trace · 缓存池 {trialCacheSize} 项）</strong>
          </div>
          <div className="fw2-pane-body">
            <div className="fw2-smart-card" aria-label="本次离线样本字段定位观察">
              {liveReport.fieldObservationTrace ? (
                <>
                  <div>
                    <strong>{`本次离线样本 ${liveReport.fieldObservationTrace.totalLocatorResults} 次字段定位，${liveReport.fieldObservationTrace.missedLocatorResults} 次未命中`}</strong>
                  </div>
                  <div className="fw2-breadcrumb">
                    {liveReport.fieldObservationTrace.totalLocatorResults === 0
                      ? '本次没有字段定位结果，无法判断命中情况。'
                      : liveReport.fieldObservationTrace.firstMissOrdinal === null
                        ? '首次观察到未命中：无（本次已返回的字段定位全部命中）'
                        : `首次观察到未命中：第 ${liveReport.fieldObservationTrace.firstMissOrdinal} 次，字段 ${
                            liveReport.fieldObservationTrace.firstMissFieldName ?? '未知'
                          }（节点 ${liveReport.fieldObservationTrace.firstMissNodeId ?? '未知'}）`}
                  </div>
                  <div className="fw2-breadcrumb">
                    {`清洗改写 ${liveReport.fieldObservationTrace.cleanerChangedResults} 条（独立计数，不计入定位未命中）。`}
                  </div>
                </>
              ) : (
                <>
                  <div>
                    <strong>本次离线样本字段定位统计：未知（旧报表未携带定位观察元数据）</strong>
                  </div>
                  <div className="fw2-breadcrumb">首次观察到未命中：未知（旧报表未携带定位观察元数据）</div>
                </>
              )}
              <div>
                <small>
                  旧明细仅保留已完成清洗的前 60 条观察，界面仅展示其中前 24 条；第 25–60 条仍有明细但未展示。定位次数包含 allowSkip 跳过事件，序号与 #stepIndex 不同。
                </small>
              </div>
              <div>
                <small>
                  仅代表本次离线样本静态试跑观察，不代表数据行被丢弃、根因、全部工作流或线上观测。
                </small>
              </div>
            </div>
            {!(liveReport.causalTrace && liveReport.causalTrace.length > 0) ? (
              <small>尚无字段级追踪事件。</small>
            ) : (
              liveReport.causalTrace.slice(0, 24).map(tr => (
                <div key={tr.stepIndex} className="fw2-cand">
                  <div className="fw2-cand-head">
                    <strong>
                      #{tr.stepIndex} {tr.fieldName}
                    </strong>
                    <span className="fw2-badge" data-tone={tr.hitTier === 'Miss' ? 'warn' : 'ok'}>
                      {tr.hitTier}
                    </span>
                  </div>
                  <div className="fw2-breadcrumb">
                    样本摘要 #{tr.pageHash} ·{' '}
                    {tr.changedByCleaner
                      ? `清洗：${tr.rawPreview} → ${tr.cleanedPreview}`
                      : `原值：${tr.cleanedPreview}`}
                  </div>
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  )
}
