import {HAR_FILE_LIMIT,readHar} from './har-evidence'
import type {HarRow} from './har-evidence'
import './har-evidence.css'

type Host={stamp:()=>string;use:(sample:string,kind:'html'|'json'|null)=>void|false}
// The file input is user-operated. Standalone dialog; no file paths, arbitrary
// command/URL bridge, storage, preview DOM insertion or model invocation.
export function mountHarEvidence(doc:Document,host:Host){
  const near=doc.getElementById('sampleFile')
  if(!near)return
  const make=<K extends keyof HTMLElementTagNameMap>(tag:K,text='')=>{
    const el=doc.createElement(tag);el.textContent=text;return el
  }
  const open=make('button','导入 HAR');open.type='button';open.id='harEvidenceOpen';open.className='quiet';open.setAttribute('aria-haspopup','dialog')
  near.after(open)
  const box=make('dialog');box.className='har-evidence';box.setAttribute('aria-label','导入 HAR 样本')
  const head=make('header');const title=make('strong','导入 HAR 样本')
  const close=make('button','关闭');close.type='button';close.onclick=()=>box.close();head.append(title,close)
  const note=make('p','仅在本机选择一条响应作为样本。不重放请求、不导入请求头或查询参数。')
  const file=make('input');file.type='file';file.accept='.har,application/json';file.setAttribute('aria-label','HAR 文件')
  const status=make('p');status.setAttribute('role','status')
  const list=make('select');list.setAttribute('aria-label','HAR 响应');list.hidden=true
  const use=make('button','使用选中的响应');use.type='button';use.disabled=true
  box.append(head,note,file,status,list,use);doc.body.append(box)
  let token=0,stamp='',rows:HarRow[]=[]
  function reset(){
    token++;rows=[];list.replaceChildren();list.hidden=true;use.disabled=true;status.textContent=''
  }
  function selectCurrent(){
    const row=rows[Number(list.value)]
    use.disabled=!row?.sample
    status.textContent=row?.reason??''
  }
  open.onclick=()=>{
    try{if(box.open)return;stamp=host.stamp();reset();file.value='';box.showModal()}
    catch(e){open.title=e instanceof Error?e.message:'无法打开导入'}
  }
  box.addEventListener('close',()=>{if(!box.open){reset();file.value='';stamp=''}})
  list.onchange=selectCurrent
  file.onchange=async()=>{
    reset();const epoch=token
    const picked=file.files?.[0];if(!picked)return
    try{
      if(picked.size>HAR_FILE_LIMIT)throw Error('HAR 不能超过 16 MiB。')
      status.textContent='正在读取本机文件…'
      const buffer=await picked.arrayBuffer()
      if(epoch!==token||!box.open)return
      rows=readHar(buffer)
      const placeholder=make('option','请选择响应');placeholder.value='-1';list.append(placeholder)
      for(const [i,row] of rows.entries()){
        const option=make('option',[row.method,row.status||'—',row.target,row.kind?.toUpperCase()??row.reason].join(' · '))
        option.value=String(i);option.disabled=!row.sample;list.append(option)
      }
      list.value='-1';list.hidden=false
      const good=rows.filter(row=>row.sample).length
      status.textContent=good?'找到 '+good+' 条可用响应，请选择。':'没有可用的 HTML / JSON 响应；可检查导出时是否保存了正文。'
    }catch(e){if(epoch===token&&box.open)status.textContent=e instanceof Error?e.message:'无法读取 HAR'}
  }
  use.onclick=()=>{
    const row=rows[Number(list.value)]
    if(!box.open||use.disabled||!row?.sample)return
    try{
      if(stamp!==host.stamp())throw Error('工作台已变化，请关闭后重新选择文件。')
      if(host.use(row.sample,row.kind)!==false)box.close()
    }catch(e){status.textContent=e instanceof Error?e.message:'无法导入样本'}
  }
}
