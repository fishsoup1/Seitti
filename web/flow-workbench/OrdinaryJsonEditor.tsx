import {useLayoutEffect,useRef,useState} from 'react'
import {useRuleReceipt,type OrdinaryRuleWriter} from './ordinary-rule-receipt'
import {baseline,forgetEdit,readEdit,writeEdit,type JsonEditForm} from './ordinary-edit-session'
import type {FlowTaskRecord} from './task-library'
import type {WorkflowDocV2} from './dsl-types'
import {isPlainJsonBase,projectPublicJson,type PublicJsonField} from './ordinary-json-rule'
export function OrdinaryJsonEditor({visible,task,back,save,persist}:{persist?:OrdinaryRuleWriter;visible:boolean;task:FlowTaskRecord;back:()=>void;save:(d:WorkflowDocV2,s:null,run:boolean)=>void}){
 const receipt=useRuleReceipt(persist,task.id,visible,task.doc)
 const [initial]=useState(()=>readEdit(task)),[form,setForm]=useState(initial.form),[conflict,setConflict]=useState(initial.conflict),[notRetained,markNotRetained]=useState(false),[note,N]=useState('');const {path,fields}=form
 const revision=JSON.stringify([task.id,task.createdAt,task.updatedAt,task.doc.root.url,task.urls,baseline(task)]),rev=useRef(revision)
 useLayoutEffect(()=>{if(rev.current===revision)return;rev.current=revision;const next=readEdit(task);setForm(next.form);setConflict(next.conflict);markNotRetained(false);if(next.conflict)N('')},[revision])
 const changed=JSON.stringify(form)!==JSON.stringify(baseline(task))
 function edit(next:JsonEditForm){setForm(next);N('');markNotRetained(!writeEdit(task,next))}
 function discard(){forgetEdit(task);setConflict(null);setForm(baseline(task));markNotRetained(false);N('')}
 function leave(){if(notRetained&&changed&&!window.confirm('此修改未暂存。放弃未暂存的修改并返回？'))return;back()}
 if(!visible)return null
 const editable=isPlainJsonBase(task.doc);const d:WorkflowDocV2={...task.doc,root:{...task.doc.root,jsonApi:{enabled:true,itemsPath:path,publicFields:fields.map(f=>({...f}))}}};let ok=false,err=''
 if(editable)try{projectPublicJson(d,task.urls);ok=true}catch(e){err=e instanceof Error?e.message:String(e)}
 function patch(i:number,x:Partial<PublicJsonField>){edit({...form,fields:fields.map((f,k)=>i===k?{...f,...x}:f)})}
 function submit(run:boolean){receipt.after(d,confirmed=>{if(persist)forgetEdit(task);save(confirmed,null,run);if(!run)N('已保存 JSON 规则，未启动采集。')},N)}
 return <section inert={receipt.pending} aria-busy={receipt.pending} aria-label="静态 JSON 规则" className="fw2-pane-body"><header><button type="button" onClick={leave}>返回任务列表</button><h2>{task.name} · JSON 字段</h2><p>只读取发布方明确列出的本机 JSON 和字段。此处不访问网址，保存也不启动。</p></header>
 {!editable?<p role="alert">此地址、查询参数或已有步骤不属于普通公开 JSON 规则。原任务不变，不会改用其他运行器。</p>:conflict?<div role="alert"><p>这项任务已有更新的规则。旧草稿未覆盖它，也未启动采集。</p><button type="button" onClick={()=>{setConflict(null);edit(conflict)}}>以旧草稿继续编辑</button> <button type="button" onClick={discard}>使用已保存规则</button></div>:<><label>记录数组位置<input aria-label="记录数组位置" placeholder="顶层数组留空，例如 /data/items" maxLength={180} value={path} onChange={e=>edit({...form,path:e.target.value})}/></label>
 <fieldset><legend>输出列（按此顺序）</legend>{fields.map((f,i)=><div key={i}><label>列名<input aria-label={'第 '+(i+1)+' 个 JSON 列名'} maxLength={48} value={f.name} onChange={e=>patch(i,{name:e.target.value})}/></label><label>行内路径<input aria-label={'第 '+(i+1)+' 个 JSON 字段路径'} placeholder="/title" maxLength={180} value={f.path} onChange={e=>patch(i,{path:e.target.value})}/></label><button type="button" disabled={fields.length===1} aria-label={'删除第 '+(i+1)+' 个 JSON 字段'} onClick={()=>edit({...form,fields:fields.filter((_,k)=>k!==i)})}>移除</button></div>)}<button type="button" disabled={fields.length>=12} onClick={()=>edit({...form,fields:[...fields,{name:'',path:''}]})}>添加输出列</button></fieldset><p>只读普通 GET：.json 文件或 /api/ 路径。可显式列出 page、limit、offset 数字，不会递增或猜测其它页。记录必须是对象数组；键缺失、重复或选到嵌套对象时整页不入库。明确的 null 输出空文本，字符串前导零保留。</p>{err&&<p role="status">{err}</p>}
 <button type="button" disabled={!ok} onClick={()=>submit(false)}>保存 JSON 规则</button> <button type="button" disabled={!ok} onClick={()=>submit(true)}>保存并准备采集</button>{changed&&<button type="button" onClick={discard}>丢弃未保存修改</button>}{notRetained&&changed&&<p role="alert">此修改未暂存；请在离开前保存或丢弃。</p>}{note&&<p role="status">{note}</p>}</>}
 </section>
}
