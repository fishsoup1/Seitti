import { useEffect, useMemo, useRef, useState } from 'react'
import { limitedRule, nextPageChoice, reviewList, type ReviewedList, type StagedLists } from './list-choice'
import {scopeDeclared} from './declared-list-recognition'
import {DeclaredRecognitionScope} from './DeclaredRecognitionScope'
import {OrdinaryPagingExit,writeOrdinaryPager,type PageExit} from './OrdinaryPagingExit'
import {OrdinaryViewportOptions} from './OrdinaryViewportOptions'
import type {ViewportPlan} from './ordinary-viewport'
import {canManuallyReview} from './ordinary-manual-fields'
import {ManualInertFields} from './ManualInertFields'
import {OrdinaryNextReview} from './OrdinaryNextReview'
import {LocalRecognitionFeedback} from './LocalRecognitionFeedback'
import {ordinaryChoice,ordinaryNextSelector,limitOrdinaryChoice} from './ordinary-task-authoring'
import './list-choice.css'

export function ListChoiceDialog({ stage, onApply, onCancel, onLocalFeedback, onExportLocalReport, localFeedbackKey }: {
  onLocalFeedback?: (issue:string)=>Promise<string>; onExportLocalReport?: (issue:string,recordedAtUtc:string)=>Promise<unknown>; localFeedbackKey?: unknown; stage: StagedLists; onApply: (value: ReviewedList) => void; onCancel: () => void
}) {
  const [selected, select] = useState(0)
  const manualEligible=canManuallyReview(stage);const [manual,setManual]=useState(!stage.choices.length&&manualEligible)
  const [moreRows,setMoreRows]=useState(false),[showContents,setShowContents]=useState(false),[showHelp,setShowHelp]=useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const [pageLimit,setPageLimit]=useState(1),[scopeError,setScopeError]=useState('')
  const [overrideNext,setOverrideNext]=useState<string|null>(null)
  const [viewport,setViewport]=useState<ViewportPlan|null>(null)
  const [exitRule,setExitRule]=useState<PageExit|null>(null)
  const next=useMemo(()=>nextPageChoice(stage,selected),[stage,selected])
  useEffect(() => { const el=dialog.current; if (!el) return; el.showModal(); return () => el.close() }, [])
  const ordinary=useMemo(()=>ordinaryChoice(stage,selected),[stage,selected])
  const [ordinaryToggle,setOrdinaryToggle]=useState<boolean|null>(null)
  const useOrdinary=!!ordinary.value && (ordinaryToggle??ordinary.excluded.length===0)
  const ordinaryNext=useMemo(()=>ordinaryNextSelector(stage.sample,next),[stage.sample,next]);const fixedNext=overrideNext||ordinaryNext;const offeredNext=useOrdinary?fixedNext:next
  const preview=useMemo(()=>{
   if(useOrdinary||stage.declared)return {value:ordinary.value,error:ordinary.reason}
   try{return {value:reviewList(stage,selected),error:''}}catch(e){return {value:null,error:e instanceof Error?e.message:'无法生成此列表的小样。'}}
  },[stage,selected,useOrdinary,ordinary.value])
  const v=preview.value
  return <dialog ref={dialog} className="fw2-list-choice" aria-modal="true" aria-label="选择要采集的列表"
    onCancel={e=>{e.preventDefault();onCancel()}}>
    <header><small>规则编辑 · 当前页面</small><h2>选择要采集的列表</h2><p>先比对字段和样本。选定前不会改变当前规则，也不会启动采集。</p></header>
    {manual&&manualEligible?<div className="fw2-lc-manual-body"><ManualInertFields stage={stage} apply={onApply} cancel={()=>{if(stage.choices.length)setManual(false);else onCancel()}}/><LocalRecognitionFeedback save={onLocalFeedback} exportReport={onExportLocalReport} sessionKey={localFeedbackKey}/></div>:<><div className="fw2-lc-body">
      <fieldset><legend>候选列表 · {stage.choices.length}</legend>
        {stage.choices.map((c,i)=><label key={c.id} data-active={i===selected}><input type="radio" name="fw2-collection-list" checked={selected===i} onChange={()=>{select(i);setViewport(null);setMoreRows(false);setShowContents(false);setShowHelp(false);setPageLimit(1);setOrdinaryToggle(null);setOverrideNext(null);setExitRule(null)}}/>
          <span><b>{c.fields.find(f=>f.sampleText?.trim())?.sampleText?.slice(0,48) || '列表 '+(i+1)}</b>
          <small>列表 {i+1} · {c.itemCount} 个条目 · {c.fields.length} 个字段</small></span></label>)}
      </fieldset>
      <section aria-label="当前列表小样"><h3>字段与样本</h3>
        {v && v.rows.length>0 ? <><p>{v.rows.length} 条匹配 · {v.columns.length} 个字段，预览前 {Math.min(moreRows?10:3,v.rows.length)} 条</p>
        <button type="button" aria-expanded={showContents} onClick={()=>setShowContents(v=>!v)}>核对已识别字段</button>{showContents&&<fieldset aria-label="已识别内容，只读"><legend>当前列表包含</legend>{v.columns.map((name,i)=><label key={i}><input type="checkbox" disabled checked/>{name}</label>)}<button type="button" aria-expanded={showHelp} onClick={()=>setShowHelp(v=>!v)}>为什么不能在这里勾选？</button>{showHelp&&<small>这里核对识别到的字段，不修改规则。使用此列表后，可在编辑器改名、增删或调整字段。</small>}</fieldset>}
        <div className="fw2-lc-scroll" tabIndex={0} aria-label="样本数据"><table><thead><tr>{v.columns.map(k=><th key={k}>{k}</th>)}</tr></thead>
        <tbody>{v.rows.slice(0,moreRows?10:3).map((r,j)=><tr key={j}>{v.columns.map(k=><td key={k}>{String(r[k]??'').slice(0,160) || '—'}</td>)}</tr>)}</tbody></table></div>{v.rows.length>3&&<button type="button" aria-expanded={moreRows} onClick={()=>setMoreRows(v=>!v)}>{moreRows?'收起额外样本':'查看更多样本（最多 10 条）'}</button>}</>:
          <p role="status">{preview.error || '没有提取到样本，请切换列表或手动点选。'}</p>}
        {ordinary.value&&!stage.declared&&<label><input type="checkbox" checked={useOrdinary} onChange={e=>{setOrdinaryToggle(e.target.checked);setPageLimit(1)}}/>使用本机固定文字规则<small>{ordinary.excluded.length?'此模式不包含：'+ordinary.excluded.join('、'):'仅保存表中展示的普通 CSS 文字字段，不含交互或自动运行。'}</small></label>}
        {useOrdinary&&!stage.declared&&<OrdinaryViewportOptions key={'viewport'+selected} value={viewport} change={setViewport}/>}
        {stage.declared?.view.next&&<details className="fw2-lc-declared-detail"><summary>查看翻页识别结果</summary><p>{stage.declared.view.next.label} · <code>{stage.declared.view.next.selector}</code> → <code>{stage.declared.view.next.target}</code></p></details>}
        {useOrdinary&&!stage.declared&&<OrdinaryNextReview key={selected} sample={stage.sample} selected={fixedNext} onApply={setOverrideNext}/>}
        {useOrdinary&&!stage.declared&&ordinary.value&&pageLimit>1&&<OrdinaryPagingExit key={'exit'+selected} fields={ordinary.value.columns.map((name,i)=>({id:'ordinary_text_'+(i+1),name}))} saved={exitRule} onApply={setExitRule}/>}
        {ordinary.reason&&<small>{ordinary.reason}</small>}
        {manualEligible&&<button type="button" onClick={()=>setManual(true)}>没有所需的数据，手动选择</button>}
        <LocalRecognitionFeedback save={onLocalFeedback} exportReport={onExportLocalReport} sessionKey={localFeedbackKey}/>
      </section>
    </div>
    {scopeError&&<p role="alert">{scopeError}</p>}<footer>{stage.declared?<DeclaredRecognitionScope view={stage.declared.view} limit={pageLimit} change={n=>{setScopeError('');setPageLimit(n)}}/>:offeredNext ? <label className="fw2-lc-scope">正式采集范围 <select aria-label="正式采集页数上限" value={pageLimit} onChange={e=>setPageLimit(Number(e.target.value))}>
      <option value={1}>仅当前页</option>{[2,3,5,10,20].map(n=><option key={n} value={n}>最多 {n} 页</option>)}</select></label> : <span>仅当前页 · 未确认下一页链接</span>}<button type="button" onClick={onCancel}>取消</button>
    <button type="button" data-primary="true" disabled={!v?.rows.length} onClick={()=>{if(v?.rows.length){if(stage.declared){try{onApply(scopeDeclared(stage,v,pageLimit))}catch(e){setScopeError(e instanceof Error?e.message:'未应用范围。')}return}const r=useOrdinary?limitOrdinaryChoice(v,fixedNext,pageLimit):limitedRule(v,next,pageLimit);let final=r;if(useOrdinary&&pageLimit>1&&exitRule)final={...r,doc:writeOrdinaryPager(r.doc,exitRule)};if(useOrdinary&&viewport)final={...final,doc:{...final.doc,ordinaryViewport:{...viewport}}};onApply(final)}}}>使用此列表</button></footer></>}
  </dialog>
}
