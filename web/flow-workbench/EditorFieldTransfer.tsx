import {useEffect,useRef,useState} from 'react'
import type {ExtractField,FlowSample,WorkflowDocV2} from './dsl'
import {LocalFieldConfigPane} from './LocalFieldConfigPane'
import {savePublicFieldFile} from './portable-fields'
import {exportEditorFields,planEditorFields} from './editor-field-transfer'
type Staged=ReturnType<typeof planEditorFields>
export function EditorFieldTransfer({doc,sample,localSample,fields,invokeHost,pending,trustedCurrent=false,changed,undo,close}:{doc:WorkflowDocV2;sample:FlowSample|null;localSample?:FlowSample|null;fields:ExtractField[];pending:boolean;invokeHost?:(k:string,a?:Record<string,unknown>)=>Promise<unknown>;trustedCurrent?:boolean;changed:(v:WorkflowDocV2)=>void;undo:(()=>void)|null;close:()=>void}){
 const [stage,set]=useState<{from:WorkflowDocV2;sample:FlowSample|null;plan:Staged}|null>(null),[exp,exporting]=useState<ReturnType<typeof exportEditorFields>|null>(null),[busy,wait]=useState(false),[msg,say]=useState(''),[fileName,named]=useState('')
 const [withRules,carry]=useState(false),[local,setLocal]=useState(false)
 const seq=useRef(0),saving=useRef(false)
 useEffect(()=>{set(null);exporting(null);carry(false);say('');named('');wait(false);return()=>{seq.current++}},[doc,sample])
 async function read(f:File|null){if(saving.current)return;const n=++seq.current;set(null);exporting(null);say('');named(f?.name??'');if(!f){wait(false);return}wait(true)
  try{if(f.size>131072)throw Error('字段模板不能超过 128 KiB。');const raw=await f.text();if(n!==seq.current)return;set({from:doc,sample,plan:planEditorFields(doc,raw,sample,document)})}catch(e){if(n===seq.current)say(e instanceof SyntaxError?'无法读取 JSON 字段模板。':(e as Error).message)}finally{if(n===seq.current)wait(false)}
 }
 function prepare(){set(null);say('');named('');try{exporting(exportEditorFields(doc,fields,sample,document,withRules))}catch(e){exporting(null);say((e as Error).message)}}
 async function save(){if(!exp||saving.current)return;const n=++seq.current;saving.current=true;wait(true)
  try{const ok=await savePublicFieldFile(exp.text,invokeHost);if(n===seq.current)say(ok?(invokeHost?'已收到原生保存回执。':'已提交浏览器下载。'):'已取消保存，未写入。')}catch(e){if(n===seq.current)say('未确认保存：'+(e as Error).message)}finally{saving.current=false;if(n===seq.current)wait(false)}
 }
 const ready=stage?.from===doc&&stage?.sample===sample?stage.plan:null
 if(local)return <LocalFieldConfigPane doc={doc} sample={localSample===undefined?sample:localSample} pending={pending} invokeHost={invokeHost} trustedCurrent={trustedCurrent===true} changed={changed} undo={undo} back={()=>setLocal(false)} close={close}/>
 return <section className="fw2-scroll-review" aria-label="当前编辑器字段模板"><strong>字段模板</strong><p>默认只迁移公开字段名、类型和定位，不带网址、样本或任务设置。</p><button type="button" disabled={busy} onClick={()=>setLocal(true)}>本地字段配置（单独选择）</button><label><input type="checkbox" checked={withRules} disabled={busy} onChange={e=>{carry(e.target.checked);exporting(null);say('')}}/>同时迁移无参数的文本清洗（去空格、HTML 解码）</label>
 <button type="button" disabled={busy||!fields.length} onClick={prepare}>预览可导出字段</button>
 <label>选择字段模板文件<input type="file" accept=".json" disabled={busy} onChange={e=>{const f=e.currentTarget.files?.[0]??null;e.currentTarget.value='';void read(f)}}/></label>
 {exp&&<><p>可导出 {exp.items.length} 项{withRules?'（含所选清洗；带其他清洗的字段已略过）':''}，略过 {exp.skipped} 项：{exp.items.map(f=>f.name).join('、')}</p>{exp.converted>0&&<p>其中 {exp.converted} 项由普通 XPath 转成 CSS，已在当前快照逐行核对；其他页面仍需复核。</p>}<button type="button" disabled={busy} onClick={()=>void save()}>保存字段模板文件</button></>}
 {pending&&<p>先应用当前步骤的修改，再导入或撤回字段。</p>}
 {ready&&<><p>{fileName} · 待追加 {ready.added.length} 项：{ready.added.join('、')}。{ready.rules?('一并迁移 '+ready.rules+' 步文本清洗。'):''}{ready.boundRows?'已核实 '+ready.boundRows+' 行逐行唯一定位。':'整页字段，不执行定位。'}现有字段不被覆盖；旧预览暂时清空，可立即撤回。</p><button type="button" disabled={busy||pending} onClick={()=>changed(ready.doc)}>追加到当前草稿</button></>}
 {undo&&<button type="button" disabled={busy} onClick={undo}>撤回上次字段导入</button>}
 <button type="button" disabled={busy} onClick={close}>关闭字段模板</button><output aria-live="polite">{msg}</output></section>
}
