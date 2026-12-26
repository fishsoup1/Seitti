import {useEffect,useRef,useState} from 'react'
import {exportFields,importFields,createFieldDraft,savePublicFieldFile} from './portable-fields'
import type {PortableField} from './portable-fields'
import type {FlowTaskLibrary,FlowTaskRecord} from './task-library'
import {useDialogFocusTrap} from './useDialogFocusTrap'

type Props={invokeHost?:(command:string,args?:Record<string,unknown>)=>Promise<unknown>;task?:FlowTaskRecord;library:FlowTaskLibrary;onChange:(lib:FlowTaskLibrary,message:string)=>void;onClose:()=>void}
export function PortableFieldsDialog({task,library,onChange,onClose,invokeHost}:Props){
  const [raw,setRaw]=useState(''),[items,setItems]=useState<PortableField[]>([]),[skip,setSkip]=useState(0)
  const [url,setUrl]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false)
  const seq=useRef(0),first=useRef<HTMLButtonElement>(null),card=useRef<HTMLDivElement>(null)
  useDialogFocusTrap(card,first)
  useEffect(()=>{
    if(task){try{const x=exportFields(task);setItems(x.items);setSkip(x.skipped);setRaw(x.text)}catch(e){setError(e instanceof Error?e.message:'无可用的公开字段。')}}
    return ()=>{seq.current++}
  },[task])
  const saving=useRef(false),latestLibrary=useRef(library)
  const retry=useRef<{raw:string;url:string;task:FlowTaskRecord}|null>(null)
  latestLibrary.current=library
  const close=()=>{if(!saving.current)onClose()}
  async function load(file:File){
    if(saving.current)return
    const n=++seq.current;setBusy(true);setRaw('');setItems([]);setError('')
    try {
      if(file.size>131072)throw Error('字段模板不能超过 128 KiB。')
      const text=await file.text(), fields=importFields(text)
      if(n!==seq.current)return
      setRaw(text);setItems(fields)
    } catch(e){if(n===seq.current)setError(e instanceof SyntaxError?'无法读取 JSON 字段模板。':e instanceof Error?e.message:'字段模板读取失败。')}
    finally {if(n===seq.current)setBusy(false)}
  }
  async function save(){
    if(busy||saving.current)return
    saving.current=true;setBusy(true);setError('')
    try {
      if(task){
        if(!await savePublicFieldFile(raw,invokeHost))return
      } else {
        const draft=retry.current?.raw===raw && retry.current.url===url
          ? retry.current.task : createFieldDraft(latestLibrary.current,raw,url).task
        retry.current={raw,url,task:draft}
        if(invokeHost){
          // Desktop bootstrap reads SQLite, not just browser storage. Reuse
          // the normal save_task contract; imports never invoke a run command.
          const receipt=await invokeHost('flow_v2_m1_store',{op:'save_task',payload:{
            id:draft.id,name:draft.name,group:draft.group,urls:draft.urls,urlSource:draft.urlSource,
            workflow:draft.doc,fields:items.map(f=>f.name),status:'ready',
            settings:{scheduleEnabled:false,autoExportEnabled:false},
          }}) as {ok?:boolean;id?:string}|null
          if(receipt?.ok!==true||receipt.id!==draft.id)throw Error('未确认草稿已保存，可重试。')
        }
        const current=latestLibrary.current
        onChange({...current,groups:[...new Set([...current.groups,draft.group])],
          tasks:[draft,...current.tasks.filter(t=>t.id!==draft.id)],activeTaskId:draft.id},'已创建字段模板草稿，尚未运行')
        retry.current=null
      }
      onClose()
    }catch(e){setError(e instanceof Error?e.message:typeof e==='string'?e:'操作未完成。')}finally{saving.current=false;setBusy(false)}
  }
  return <div className="fw2-modal-backdrop" role="dialog" aria-modal="true" aria-label={task?'导出字段模板':'导入字段模板'}
    onKeyDown={e=>{if(e.key==='Escape'){e.stopPropagation();close()}}}>
    <div ref={card} tabIndex={-1} className="fw2-modal-card"><div className="fw2-pane-head"><strong>{task?'导出字段模板':'导入字段模板'}</strong>
      <button ref={first} type="button" aria-label="关闭字段模板" onClick={close}>×</button></div>
    <div className="fw2-pane-body">
      <div className="fw2-form-row">
        <p>只迁移普通字段名和 CSS 定位；不含原网址、账号、示例数据、清洗或流程步骤。</p>
        {!task&&<label className="fw2-btn-file">选择 .opensilk.json 文件<input aria-label="选择字段模板文件" type="file" disabled={busy} className="fw2-sr-file" accept=".json"
          onChange={e=>{const file=e.currentTarget.files?.[0];e.currentTarget.value='';if(file)void load(file)}}/></label>}
        {busy&&<span role="status">处理中…</span>}
        {!!items.length&&<><strong>{items.length} 个可复用字段{skip?' · 已略过 '+skip+' 个不支持的字段':''}</strong>
          <p>{items.map(f=>f.name).join('、')}</p></>}
        {!task&&!!items.length&&<label>新的起始网址<input type="url" disabled={busy} value={url} onChange={e=>{setUrl(e.target.value);setError('')}}
          placeholder="https://example.org/" aria-label="新的起始网址"/></label>}
        {error&&<p role="alert" className="fw2-issue">{error}</p>}
      </div>
      <div className="fw2-modal-footer"><button type="button" onClick={close}>取消</button>
        <button type="button" className="fw2-primary" disabled={!items.length||busy||(!task&&!url.trim())} onClick={save}>{task?'下载字段模板':'创建新草稿'}</button></div>
    </div></div></div>
}
