import {useEffect,useState} from 'react'
import type {WorkflowDocV2,FlowSample} from './dsl'
import {diagnoseOrdinaryRules,patchOrdinaryRules} from './ordinary-rule-review'
import {projectOrdinary} from './ordinary-task-projection'
import {verifyLocalReviewPicks,type LocalReviewBinding,type LocalReviewHost,type OrdinaryLocalReport} from './ordinary-local-review'
import {DECLARED_PAGER_PAIR_KEY,nativeReviewContextKey,patchOrdinaryDeclaredPagerPair,type OrdinaryNativeReviewContext} from './ordinary-declared-pager-review'
import {OrdinaryLocalReviewPanel} from './OrdinaryLocalReviewPanel'
export type LocalRuleReviewService={enabled?:boolean;host?:LocalReviewHost}
export function LocalRuleReview({doc,sample,pending,apply,undo,localReview,nativeContext}:{doc:WorkflowDocV2;sample:FlowSample;pending:boolean;apply:(d:WorkflowDocV2)=>void;undo:(()=>void)|null;localReview?:LocalRuleReviewService;nativeContext?:OrdinaryNativeReviewContext}){
 const [report,set]=useState<{base:WorkflowDocV2;sample:FlowSample;nativeKey:string|null;value:ReturnType<typeof diagnoseOrdinaryRules>}|null>(null),[picks,choose]=useState<Record<string,string>>({}),[note,say]=useState('')
 const [marks,setMarks]=useState<{report:OrdinaryLocalReport;bindings:Record<string,LocalReviewBinding>}|null>(null),[assisted,setAssisted]=useState<{report:OrdinaryLocalReport}|null>(null)
 const localHost=localReview?.enabled&&localReview.host?localReview.host:null
 const nativeKey=nativeReviewContextKey(nativeContext)
 function reset(){set(null);choose({});say('');setMarks(null);setAssisted(null)}
 useEffect(()=>{reset()},[doc,sample])
 useEffect(()=>{reset()},[nativeKey])
 useEffect(()=>{if(nativeKey!==null&&pending)reset()},[pending,nativeKey])
 useEffect(()=>{setMarks(null)},[localHost])
 function check(){choose({});setMarks(null);setAssisted(null);try{const value=diagnoseOrdinaryRules(doc,sample,document,nativeContext);set({base:doc,sample,nativeKey,value});say('已核对 '+value.checked+' 个普通文本字段、'+value.rows+' 行样本，略过 '+value.skipped+' 个非本次字段。'+(value.pagination?'同时核对现有翻页容器和点击定位。':'没有已启用的翻页，不会新增。'))}catch(e){set(null);say((e as Error).message)}}
 const value=report?.base===doc&&report?.sample===sample&&report.nativeKey===nativeKey?report.value:null,count=Object.values(picks).filter(Boolean).length,marked=value&&marks?.report===value?marks.bindings:null
 function acceptBindings(bindings:Record<string,LocalReviewBinding>|null){if(value)setMarks(bindings?{report:value,bindings}:null)}
 function markAssist(){if(value)setAssisted({report:value})}
 function applySelection(){if(!value||pending)return;try{
  if(value.native){
   const fresh=verifyLocalReviewPicks(doc,sample,value,picks,document,nativeContext)
   let patched=doc
   const pairPick=picks[DECLARED_PAGER_PAIR_KEY]
   if(pairPick)patched=patchOrdinaryDeclaredPagerPair(doc,sample,value,DECLARED_PAGER_PAIR_KEY,pairPick,nativeContext)
   const otherPicks:Record<string,string>={}
   for(const [key,choice] of Object.entries(picks))if(key!==DECLARED_PAGER_PAIR_KEY&&choice)otherPicks[key]=choice
   if(Object.keys(otherPicks).length)patched=patchOrdinaryRules(patched,fresh,otherPicks)
   projectOrdinary(patched,[sample.url])
   apply(patched);return
  }
  const assistedNow=assisted?.report===value;const fresh=assistedNow?verifyLocalReviewPicks(doc,sample,value,picks,document):value;const patched=patchOrdinaryRules(doc,fresh,picks);if(assistedNow)projectOrdinary(patched);apply(patched)
 }catch(e){say((e as Error).message)}}
 return <section className="fw2-scroll-review fw2-local-rule-review" aria-label="本地字段与翻页检查"><strong>字段与翻页检查</strong><p>基于当前快照的本地规则，不调用 AI。不访问下一页；每项修改需自行选择，建议只对当前样本有证据。</p>
 <button type="button" disabled={pending} onClick={check}>检查字段和翻页</button>{pending&&<p>请先应用当前步骤的修改。</p>}<output aria-live="polite">{note}</output>
 {value&&<>{nativeContext&&value.native?.status!=='no-pager'&&<p>当前为真实授权视口的普通 native 声明核对：仅依据 GrantedView 的 path、list、fields、next、inspectionKey、pagerPaths，不伪造页面锚点；真实声明的定位与未验证当前页以后分别标明。</p>}{value.native&&value.native.status!=='no-pager'&&<p>{value.native.message}</p>}{!value.issues.length&&<p>所检查的主定位在这份样本中均唯一，未发现上述问题。</p>}
 {value.issues.map(i=><div key={i.key}><strong>{i.title}</strong><p>{i.message}。原定位：{i.before||'（未设置）'}</p>{i.choices.length?<label>处理方式<select aria-label={i.title+'的修改方案'} value={picks[i.key]??''} onChange={e=>choose(prev=>({...prev,[i.key]:e.target.value}))}><option value="">保留原规则</option>{i.choices.map(c=><option key={c.value} value={c.value}>{c.value} · {c.example}{marked?.[i.key]?.value===c.value?'（本机服务推荐）':''}</option>)}</select></label>:<p>没有可验证的替代定位；请手动检查。</p>}</div>)}
 {value.issues.length>0&&<button type="button" disabled={!count||pending} onClick={applySelection}>应用所选 {count} 项到草稿</button>}<button type="button" onClick={()=>{choose({});set(null);setMarks(null);setAssisted(null);say('已放弃未应用的建议。')}}>放弃未应用建议</button>
 {localHost&&<OrdinaryLocalReviewPanel doc={doc} sample={sample} report={value} invoke={localHost} pending={pending} onBindings={acceptBindings} onAssist={markAssist}/>}</>}
 {undo&&<button type="button" onClick={undo}>撤回上次定位修改</button>}</section>
}