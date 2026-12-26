import './ordinary-scroll-review.css'
import {useEffect,useRef,useState} from 'react'
import {checkedScrollPlan,defaultScrollPlan,loadInertMarkup,reviewOrdinaryScroll,type ScrollPlan,type ScrollResult} from './ordinary-scroll'
import type {WorkflowDocV2} from './dsl-types'
const frameMarkup='<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'"><style>html{font:13px/1.6 system-ui;color:#242424;background:#fff}body{margin:7px}article,li,tr,[data-sample-row]{min-height:24px}table{border-collapse:collapse}td,th{padding:4px} [data-scroll-box]{height:110px;overflow:auto;outline:1px solid #888}</style></head><body></body></html>'
const reasons:Record<ScrollResult['reason'],string>={limit:'已到次数上限',unchanged:'滚动位置和内容未再变化',marker:'已找到退出标记',cancel:'已手动停止',timeout:'已到总超时'}
function initial(v:ScrollPlan|undefined){try{return checkedScrollPlan(v??defaultScrollPlan)}catch{return {...defaultScrollPlan}}}
export function clearScrollReviewPlan(doc:WorkflowDocV2,nodeId:string):WorkflowDocV2{
 const cur=doc.localScrollReviewPlans
 if(!cur||!Object.prototype.hasOwnProperty.call(cur,nodeId))return doc
 const next=structuredClone(doc),plans={...cur}
 delete plans[nodeId]
 if(Object.keys(plans).length)next.localScrollReviewPlans=plans
 else delete next.localScrollReviewPlans
 return next
}
export function OrdinaryScrollReview({saved,apply,clear}:{saved?:ScrollPlan;apply:(p:ScrollPlan)=>void;clear?:()=>void}){
 const [plan,setPlan]=useState<ScrollPlan>(()=>initial(saved)),[state,setState]=useState(''),[sample,setSample]=useState(''),[busy,setBusy]=useState(false),[fileBusy,setFileBusy]=useState(false)
 const frame=useRef<HTMLIFrameElement>(null), html=useRef(''),controller=useRef<AbortController|null>(null),epoch=useRef(0)
 useEffect(()=>()=>{epoch.current++;controller.current?.abort();html.current=''},[])
 function edit(p:Partial<ScrollPlan>){setPlan(old=>({...old,...p}));setState('')}
 function fill(doc:Document,text:string,p?:ScrollPlan){loadInertMarkup(doc,text,document);if(p?.scope==='element'){const els=doc.querySelectorAll(p.container);if(els.length===1)(els[0] as HTMLElement).dataset.scrollBox=''}}
 async function choose(f?:File){const v=++epoch.current;controller.current?.abort();setBusy(false);setFileBusy(false);if(!f)return
  setSample('');html.current='';setState('');frame.current?.contentDocument?.body?.replaceChildren()
  try{if(!/\.html?$/i.test(f.name)||f.size>180000)throw Error('请选择不超过 180 KB 的 .html 或 .htm 样本。');setFileBusy(true);const text=await f.text();if(v!==epoch.current)return;const doc=frame.current?.contentDocument;if(!doc?.body)throw Error('预览未就绪，请重选。');fill(doc,text);html.current=text;setSample(f.name);setState('样本已就绪。')}
  catch(e){if(v===epoch.current)setState(String((e as Error).message))}finally{if(v===epoch.current)setFileBusy(false)}}
 async function run(){if(controller.current)return;const v=epoch.current;let a:AbortController|undefined
  try{const p=checkedScrollPlan(plan),doc=frame.current?.contentDocument;if(!html.current||!doc?.body)throw Error('请先选择本地 HTML 样本。');fill(doc,html.current,p);if(doc.scrollingElement)doc.scrollingElement.scrollTop=0
   a=new AbortController();controller.current=a;setBusy(true);setState('正在验证…');const r=await reviewOrdinaryScroll(doc,p,a.signal)
   if(v===epoch.current)setState(reasons[r.reason]+'。动作 '+r.steps+' 次；位置 '+r.startTop+' → '+r.endTop+' px；条目 '+r.rows+'。')
  }catch(e){if(v===epoch.current)setState((e as Error).message)}finally{if(a&&controller.current===a)controller.current=null;if(v===epoch.current)setBusy(false)}}
 return <section aria-label="本地滚动验证" className="fw2-scroll-review">
 <div className="fw2-vpick-config-group-title">滚动样本验证</div><p>用本地 HTML 比较滚到底与逐屏滚动。保留文字和结构，不加载原网页、样式或脚本；不会启动采集。</p>
 <fieldset disabled={busy||fileBusy}><label>验证范围<select aria-label="验证范围" value={plan.scope} onChange={e=>edit({scope:e.target.value as ScrollPlan['scope']})}><option value="page">整页</option><option value="element">指定容器</option></select></label>
 {plan.scope==='element'&&<label>容器选择器<input value={plan.container} placeholder="#list 或 .list" onChange={e=>edit({container:e.target.value})}/></label>}
 <label>滚动方式<select aria-label="滚动方式" value={plan.motion} onChange={e=>edit({motion:e.target.value as ScrollPlan['motion']})}><option value="bottom">直接到底</option><option value="screen">逐屏滚动</option></select></label>
 {([['maxSteps','最多动作次数',1,50],['intervalMs','动作间隔（毫秒）',30,3000],['timeoutMs','总超时（毫秒）',50,30000]] as const).map(([key,label,min,max])=><label key={key}>{label}<input type="number" min={min} max={max} value={plan[key]||''} onChange={e=>edit({[key]:Number(e.target.value)})}/></label>)}
 <label><input type="checkbox" checked={plan.stopUnchanged} onChange={e=>edit({stopUnchanged:e.target.checked})}/>位置和内容不再变化时停止</label>
 <label>退出标记（可选）<input value={plan.stopMarker} placeholder="#done 或 .done" onChange={e=>edit({stopMarker:e.target.value})}/></label>
 <label>本地 HTML 样本<input type="file" accept=".html,.htm" onChange={e=>{const f=e.currentTarget.files?.[0];e.currentTarget.value='';void choose(f)}}/></label>
 <span>{sample}</span></fieldset>
 <iframe title="隔离的滚动样本" ref={frame} sandbox="allow-same-origin" srcDoc={frameMarkup} className="fw2-scroll-review-frame"/>
 <div><button type="button" className="fw2-quiet" disabled={!sample||busy||fileBusy} onClick={()=>void run()}>验证样本滚动</button>{busy&&<button type="button" onClick={()=>controller.current?.abort()}>停止验证</button>}
 <button type="button" className="fw2-quiet" disabled={busy||fileBusy} onClick={()=>{try{const p=checkedScrollPlan(plan);apply(p);setState('方案已应用到草稿。点击编辑器「保存」后保留；不改变正式运行设置。')}catch(e){setState((e as Error).message)}}}>应用预览方案</button>
 <button type="button" className="fw2-quiet" disabled={busy||fileBusy} onClick={()=>{setPlan(initial(saved));setState('未应用的修改已撤回。')}}>撤回未应用修改</button>
 <button type="button" className="fw2-quiet" disabled={busy||fileBusy||!saved||!clear} onClick={()=>{if(!saved||!clear)return;clear();setState('当前步骤的预览方案已从草稿清除；点击「保存」后保留，未保存关闭不会写入。')}}>清除当前步骤的预览方案</button></div>
 <output aria-live="polite">{state}</output></section>
}
