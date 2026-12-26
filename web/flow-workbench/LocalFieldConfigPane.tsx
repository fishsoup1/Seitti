import {useEffect,useMemo,useRef,useState} from 'react'
import './local-field-config.css'
import type {FlowSample,WorkflowDocV2} from './dsl'
import {exportLocalFieldConfig,localFieldOptions,planLocalFieldConfig,saveLocalFieldConfig,type LocalFieldChoice,type LocalFieldKind,type LocalConfig} from './local-field-config'
const META_LABEL:Partial<Record<LocalFieldKind,string>>={'href':'元字段：链接路径（仅记录类型与固定 a.class 定位，不含目标地址）','page-url':'元字段：页面网址（仅记录类型）','page-title':'元字段：页面标题（仅记录类型）','run-time':'元字段：启动时间（实际启动 UTC，仅记录类型）','fixed':'元字段：固定值（须确认固定字面值）'}
const kindName=(k:LocalFieldKind)=>k==='href'?'链接路径':k==='fixed'?'固定值':k==='page-url'?'页面网址':k==='page-title'?'页面标题':k==='run-time'?'启动时间':'文字'
function ImportSummary({config,boundRows}:{config:LocalConfig;boundRows:number}){
 let page=false,title=false,link=false,exactRow=false,metas:string[]=[]
 if(config.format==='opensilk.local-field-config.v3'){page=config.fields.some(f=>f.kind==='text'&&f.scope==='page');exactRow=config.fields.some(f=>f.kind==='text'&&f.scope==='row'&&f.selector.includes('[class="'));title=config.fields.some(f=>f.kind==='page-title');link=config.fields.some(f=>f.kind==='href');metas=config.fields.filter(f=>f.kind!=='text').map(f=>kindName(f.kind))}
 else{page=config.fields.some(f=>f.scope==='page');exactRow=config.fields.some(f=>f.scope==='row'&&f.selector.includes('[class="'))}
 return <p>拟追加 {config.fields.length} 列；已核对本机样本 {boundRows} 行。{metas.length?'含元字段类型：'+metas.join('、')+'；仅记录字段类型，不写入实际网址、标题、时间取值或链接目标。':''}{page?'整页字段已核对当前发布方声明的唯一定位事实。':''}{exactRow?'行内精确 class 字段已核对当前本机发布方明确定位证据。':''}{title?'页面标题已核对当前发布方 title 证据。':''}{link?'链接字段已核对当前发布方明示的 a.class 路径，不读取或写入链接目标。':''}旧字段不覆盖、不会开始采集。</p>
}
type Props={doc:WorkflowDocV2;sample:FlowSample|null;pending:boolean;invokeHost?:(k:string,a?:Record<string,unknown>)=>Promise<unknown>;trustedCurrent?:boolean;changed:(v:WorkflowDocV2)=>void;undo:(()=>void)|null;back:()=>void;close:()=>void}
export function LocalFieldConfigPane({doc,sample,pending,invokeHost,trustedCurrent=false,changed,undo,back,close}:Props){
 const options=useMemo(()=>{try{return localFieldOptions(doc)}catch{return []}},[doc])
 const trusted=trustedCurrent===true
 const [checked,setChecked]=useState<LocalFieldChoice[]>([]),[out,setOut]=useState(''),[staged,stage]=useState<{from:WorkflowDocV2;sample:FlowSample|null;trusted:boolean;plan:ReturnType<typeof planLocalFieldConfig>}|null>(null),[busy,wait]=useState(false),[msg,say]=useState('')
 const seq=useRef(0),locked=useRef(false)
 useEffect(()=>{setChecked([]);setOut('');stage(null);say('');wait(false);return()=>{seq.current++}},[doc,sample,trusted])
 function toggle(id:string,val:boolean,key?:'clean'|'missing'|'fixed'){
  if(locked.current)return
  setOut('');stage(null);say('')
  setChecked(v=>key?v.map(s=>s.id===id?{...s,[key]:val}:s):val?[...v,{id,clean:false,missing:false,fixed:false}]:v.filter(s=>s.id!==id))
 }
 function preview(){stage(null);say('');try{setOut(exportLocalFieldConfig(doc,checked))}catch(e){setOut('');say((e as Error).message)}}
 async function load(file:File|null){if(locked.current||!file)return;const n=++seq.current,currentTrusted=trusted;setOut('');stage(null);say('');wait(true)
  try{if(file.size>131072)throw Error('本地字段配置不能超过 128 KiB。');const text=await file.text();if(n!==seq.current)return;stage({from:doc,sample,trusted:currentTrusted,plan:planLocalFieldConfig(doc,text,sample,document,currentTrusted)})}
  catch(e){if(n===seq.current)say(e instanceof SyntaxError?'本地配置 JSON 无法读取。':(e as Error).message)}finally{if(n===seq.current)wait(false)}
 }
 async function save(){if(locked.current||!out)return;const n=++seq.current;locked.current=true;wait(true);say('')
  try{const ok=await saveLocalFieldConfig(out,invokeHost);if(n===seq.current)say(ok?(invokeHost?'已收到本地文件保存回执。':'已提交本地配置下载。'):'已取消保存，未写入。')}
  catch(e){if(n===seq.current)say('未确认保存：'+(e as Error).message)}finally{locked.current=false;if(n===seq.current)wait(false)}
 }
 const ready=staged?.from===doc&&staged?.sample===sample&&staged?.trusted===trusted?staged.plan:null
 return <section className="fw2-scroll-review fw2-local-field-config" aria-label="本地字段配置"><strong>本地字段配置</strong>
 <p>仅针对已设置的本机普通列表。逐列选择行内或整页文字定位；可另选该列文字清洗，行内字段可另外选择缺项标记。页面网址、页面标题、启动时间与固定值元字段仅记录类型或已确认的字面值；固定值须勾选确认字面值后才能导出。不会导出网址、样本、任务设置或账号资料；请勿把私有字面配置作为共享模板。</p>
 {!options.length&&<p>当前流程没有受支持的普通列表字段。</p>}
 {options.map(f=>{const v=checked.find(c=>c.id===f.id);return <div key={f.id} role="group" aria-label={f.name+' 本地配置'}><label><input type="checkbox" checked={!!v} disabled={busy} onChange={e=>toggle(f.id,e.target.checked)}/>选择 {f.name}</label>{f.kind==='text'&&f.scope==='page'&&<small>整页唯一文字定位</small>}{f.kind!=='text'&&<small>{META_LABEL[f.kind]}</small>}
 {f.hasClean&&<label><input type="checkbox" checked={!!v?.clean} disabled={busy||!v} onChange={e=>toggle(f.id,e.target.checked,'clean')}/>包含本列清洗文字及顺序</label>}
 {f.hasMissing&&<label><input type="checkbox" checked={!!v?.missing} disabled={busy||!v} onChange={e=>toggle(f.id,e.target.checked,'missing')}/>包含本列缺项标记</label>}
 {f.hasFixed&&<label><input type="checkbox" checked={!!v?.fixed} disabled={busy||!v} onChange={e=>toggle(f.id,e.target.checked,'fixed')}/>包含该列固定字面值</label>}</div>})}
 <button type="button" disabled={busy||pending||!checked.length} onClick={preview}>预览本地字段配置</button>
 {out&&<><pre aria-label="将写入的本地配置">{out}</pre><button type="button" disabled={busy||pending} onClick={()=>void save()}>保存本地字段配置文件</button></>}
 <label>选择本地字段配置文件<input type="file" accept=".json" disabled={busy||pending} onChange={e=>{const f=e.currentTarget.files?.[0]??null;e.currentTarget.value='';void load(f)}}/></label>
 {ready&&<><ImportSummary config={ready.config} boundRows={ready.boundRows}/><pre aria-label="待追加的本地配置">{JSON.stringify(ready.config,null,2)}</pre><button type="button" disabled={busy||pending} onClick={()=>changed(ready.doc)}>追加本地字段配置</button></>}
 {undo&&<button type="button" disabled={busy||pending} onClick={undo}>撤回上次字段导入</button>}
 <button type="button" disabled={busy} onClick={back}>返回公开字段模板</button><button type="button" disabled={busy} onClick={close}>关闭字段模板</button>
 <output aria-live="polite">{msg}</output></section>
}