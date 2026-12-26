import {useEffect,useRef,useState} from 'react'
import type {FlowSample,SelectorKind} from './dsl'
import {loadInertMarkup} from './ordinary-scroll'
import {CurrentElementFacts,type ElementCheck} from './CurrentElementFacts'
import {matchStaticElements} from './ordinary-snapshot-review'
type Hits={total:number;items:Element[]}
function inspect(html:string,kind:SelectorKind,selector:string):Hits{
 const doc=document.implementation.createHTMLDocument('');loadInertMarkup(doc,html,document,'structure')
 const matches=matchStaticElements(doc,kind,selector,null)
 return {total:matches.length,items:matches}
}
function describe(el:Element){
  let e:Element|null=el;const path:string[]=[]
  while(e&&e!==el.ownerDocument.documentElement){let nth=1;for(let sib=e.previousElementSibling;sib;sib=sib.previousElementSibling)if(sib.localName===e.localName)nth++
   path.unshift(e.localName+(e.id?'#'+e.id:e.classList.length?'.'+Array.from(e.classList).slice(0,2).join('.'):'')+(nth>1?'['+nth+']':''));e=e.parentElement}
  return {tag:el.localName.toUpperCase(),path:path.join(' › '),text:(el.textContent??'').replace(/\s+/g,' ').trim().slice(0,180)}
}
export function LocalLocatorInspector({kind,selector,sample,current,runtimeNotice}:{kind:SelectorKind;selector:string;sample:FlowSample|null;current?:ElementCheck;runtimeNotice?:string|null}){
 const [open,setOpen]=useState(false),[out,setOut]=useState<Hits|null>(null),[pos,setPos]=useState(0),[status,say]=useState(''),[jump,setJump]=useState('1'),job=useRef(0)
 useEffect(()=>setJump(String(pos+1)),[pos,out])
 useEffect(()=>{setOut(null);setPos(0);say('');return()=>{job.current++}},[kind,selector,sample])
 function reset(){job.current++;setOut(null);setPos(0);say('')}
 function check(html:string,name:string){try{const result=inspect(html,kind,selector);setOut(result);setPos(0);say(name+'：'+(result.total?'命中 '+result.total+' 个元素':'没有匹配到元素')+(runtimeNotice?'（'+runtimeNotice+'）':'')+'。')}catch(e){setOut(null);say((e as Error).message)}}
 async function file(f:File|undefined){reset();if(!f)return;const id=job.current
  if(!/\.html?$/i.test(f.name)||f.size>720000){say('请选择不超过 720 KB 的 HTML 文件。');return}
  try{const html=await f.text();if(id===job.current)check(html,f.name)}catch{if(id===job.current)say('读取文件失败。')}
 }
 const group=Math.floor(pos/250)*250
 const element=out?.items[pos],item=element?describe(element):null,j=Number(jump),possible=!!out&&Number.isInteger(j)&&j>=1&&j<=out.total
 return <section className="fw2-scroll-review" aria-label="定位样本核对"><button type="button" className="fw2-quiet" aria-expanded={open} onClick={()=>{reset();setOpen(!open)}}>{open?'收起定位核对':'核对定位样本'}</button>
 {open&&<>{current&&<CurrentElementFacts check={current}/>}<p>样本核对只检查静态 HTML 中的普通结构、ID、类名和语义标签。不会点选、访问页面或更改草稿，子框架和表单不参与。</p>
 <button type="button" className="fw2-quiet" disabled={!sample||!selector.trim()} onClick={()=>{reset();if(sample)check(sample.html,'已取快照')}}>检查已取快照</button>
 <label>检查本地 HTML<input type="file" accept=".htm,.html" disabled={!selector.trim()} onChange={e=>{const f=e.currentTarget.files?.[0];e.currentTarget.value='';void file(f)}}/></label>
 {!selector.trim()&&<p>先在本步骤填写定位。</p>}<output aria-live="polite">{status}</output>
 {item&&out&&<><div>{out.total>3?<><label>命中项<select aria-label="命中项列表" value={pos} size={Math.min(5,out.total)} onChange={e=>setPos(Number(e.target.value))}>{out.items.slice(group,group+250).map((el,i)=><option key={group+i} value={group+i}>{group+i+1} · {(el.textContent??'').trim().replace(/\s+/g,' ').slice(0,64)||el.localName.toUpperCase()}</option>)}</select></label>{out.total>250&&<><button type="button" disabled={!group} onClick={()=>setPos(group-250)}>上一组命中项</button><button type="button" disabled={group+250>=out.total} onClick={()=>setPos(group+250)}>下一组命中项</button></>}<span>第 {pos+1} / {out.total} 项</span></>:<><button type="button" disabled={pos===0} onClick={()=>setPos(i=>i-1)}>上一项</button><span>第 {pos+1} / {out.total} 项</span><button type="button" disabled={pos+1>=out.items.length} onClick={()=>setPos(i=>i+1)}>下一项</button></>}{out.total>25&&<><label>跳转到第几项<input type="number" min="1" max={out.total} value={jump} onChange={e=>setJump(e.target.value)}/></label><button type="button" disabled={!possible||j===pos+1} onClick={()=>{if(possible)setPos(j-1)}}>跳转</button></>}</div>
 <dl><dt>元素标签</dt><dd>{item.tag}</dd><dt>普通 DOM 层级</dt><dd>{item.path}</dd><dt>文字</dt><dd>{item.text||'（无文字）'}</dd></dl></>}</>}</section>
}
