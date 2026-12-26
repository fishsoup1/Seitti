import {useEffect,useRef,useState} from 'react'
import type {PagerRevision} from './ordinary-pager-revision'
export function OrdinaryPagerRevision({stage,commit,cancel,pick}:{stage:PagerRevision;commit:(cap:number)=>void;cancel:()=>void;pick:()=>void}){
 const ref=useRef<HTMLDialogElement>(null),edge=stage.view.next,old=stage.current,[mode,set]=useState(stage.initial===1?'one':'declared'),[limit,num]=useState(String(stage.initial>1?stage.initial:2)),[err,say]=useState('')
 useEffect(()=>{const d=ref.current;d?.showModal();return()=>d?.close()},[])
 const append=edge?.selector.startsWith('button.'),unit=append?'批':'页',n=mode==='one'?1:Number(limit),valid=mode==='one'||!!edge&&/^\d+$/.test(limit)&&n>=2&&n<=(append?5:30)
 const same=mode==='declared'&&old.target===edge?.target&&old.next===edge.selector&&old.cap===n
 return <dialog ref={ref} className="fw2-list-choice" aria-label="修改已保存的翻页规则" onCancel={e=>{e.preventDefault();cancel()}}>
 <header><small>当前任务 · 翻页识别结果</small><h2>修改翻页规则</h2><p>仅修改翻页，不重新生成现有字段。</p></header>
 <section className="fw2-lc-manual-body"><p>当前：{old.next.startsWith('button.')?'加载更多':'下一页链接'} · <code>{old.next}</code> → <code>{old.target}</code> · 最多 {old.cap} {old.next.startsWith('button.')?'批':'页'}</p>
 <label>新方式 <select aria-label="修改后的翻页方式" value={mode} onChange={e=>{set(e.target.value);say('')}}><option value="one">仅当前页</option>{edge&&<option value="declared">{append?'加载更多（本页声明的控件）':'下一页链接（本页声明的控件）'}</option>}</select></label>
 {mode==='one'?<p>确认后停用此任务的翻页。列表、字段和已采集数据保留。</p>:edge&&<><p>新规则：{edge.label} · <code>{edge.selector}</code> → <code>{edge.target}</code></p><label>含首{unit}最多 <input type="number" aria-label="新翻页上限" min={2} max={append?5:30} value={limit} onChange={e=>{num(e.target.value);say('')}}/> {unit}</label></>}
 {edge&&<button type="button" onClick={pick}>返回页面重新点选控件</button>}{err&&<p role="alert">{err}</p>}</section>
 <footer><button type="button" onClick={cancel}>保留原规则</button><button type="button" data-primary="true" disabled={!valid||same} onClick={()=>{try{commit(n)}catch(e){say(e instanceof Error?e.message:'未改动原规则。')}}}>应用翻页修改</button></footer></dialog>
}
