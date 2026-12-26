import './ordinary-scroll-review.css'
import {useEffect,useRef,useState} from 'react'
import type {FlowSample} from './dsl'
import {loadInertMarkup} from './ordinary-scroll'
import {createReadGate,runReadWait,type WaitReport} from './ordinary-optional-wait'
const page='<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; base-uri \'none\'; form-action \'none\'"></head><body></body></html>'
const words:Record<string,string>={done:'本地步骤结束','element-timeout':'普通元素等待超时',cancelled:'已手动停止',ambiguous:'定位命中多个元素',unknown:'无法确认普通页面状态',authentication:'需要认证',permission:'访问受限','rate-limit':'已限流',challenge:'需要人工处理'}
export function LocalOptionalWait({sample}:{sample:FlowSample}){
 const [open,setOpen]=useState(false),[selector,sel]=useState('.stock'),[next,nx]=useState('.title'),[timeout,ms]=useState(300),[skip,sk]=useState(false),[busy,wait]=useState(false),[out,show]=useState<WaitReport|null>(null),[msg,say]=useState(''),iframe=useRef<HTMLIFrameElement>(null),job=useRef<AbortController|null>(null),epoch=useRef(0)
 useEffect(()=>{show(null);say('');wait(false);return()=>{epoch.current++;job.current?.abort();job.current=null}},[sample])
 function close(){epoch.current++;job.current?.abort();job.current=null;setOpen(false);show(null);say('');wait(false)}
 async function run(){if(job.current)return;show(null);say('');const ref=iframe.current,doc=ref?.contentDocument,id=++epoch.current,ac=new AbortController()
  try{if(!ref||!doc?.body||ref.getAttribute('sandbox')!=='allow-same-origin')throw Error('隔离样本未就绪。')
   loadInertMarkup(doc,sample.html,document);const gate=createReadGate('ready')
   job.current=ac;wait(true);const report=await runReadWait(doc,[{label:'先检查的字段',selector,optional:skip,onTimeout:skip?'skip':'stop',timeoutMs:timeout},{label:'后续必读字段',selector:next,optional:false,onTimeout:'stop',timeoutMs:timeout}],()=>{if(ref.contentDocument!==doc||iframe.current!==ref)gate.observe('unknown');return gate.read()},ac.signal)
   if(id===epoch.current)show(report)
  }catch(e){if(id===epoch.current)say((e as Error).message)}finally{if(id===epoch.current){wait(false);job.current=null}}
 }
 return <section className="fw2-scroll-review" aria-label="可选元素等待策略"><button type="button" className="fw2-quiet" aria-expanded={open} onClick={()=>{if(open)close();else setOpen(true)}}>{open?'收起等待策略':'验证可选元素等待'}</button>{open&&<>
 <p>仅在隔离的本地文本样本验证两个读取步骤，不启动正式任务。默认等待超时即停止，只有明确标为可选的普通元素才允许跳过。</p>
 <fieldset disabled={busy}><label>先检查的元素<input value={selector} onChange={e=>sel(e.target.value)}/></label><label>后续必读元素<input value={next} onChange={e=>nx(e.target.value)}/></label>
 <label>每步超时（毫秒）<input type="number" min={30} max={10000} value={timeout||''} onChange={e=>ms(Number(e.target.value))}/></label>
 <label><input type="checkbox" checked={skip} onChange={e=>sk(e.target.checked)}/>首个元素为可选，正常页面等待超时才跳过</label></fieldset>
 <iframe ref={iframe} sandbox="allow-same-origin" srcDoc={page} title="等待策略隔离样本" className="fw2-optional-wait-frame"/>
 <button type="button" disabled={busy} onClick={()=>void run()}>验证两个读取步骤</button>{busy&&<button type="button" onClick={()=>job.current?.abort()}>停止等待</button>}
 <output aria-live="polite">{msg||(!out?'':(out.status==='complete'?'已结束':'已停止')+'：'+(words[out.reason]??out.reason)+'。'+out.events.map(e=>e.label+'：'+(e.outcome==='read'?'已读取':e.outcome==='skipped'?'已跳过':'已停止')).join('；'))}</output>
 {out?.values.map((v,i)=><p key={i}>{v.label}：{v.text||'（无文字）'}</p>)}</>}</section>
}
