import {draftMappings,makeDraft,sourceCount,studySample} from './studio-draft'
import type {DraftIR,Mapping,ReadMode,Study} from './studio-draft'
import './studio-draft.css'
import {mountDraftModel} from './studio-draft-model'
import type {ModelApi} from './studio-draft-model'

type State={stamp:string;sample:string;blocked:string;prior:Parameters<typeof studySample>[3]}
type Host={model?:ModelApi;get:()=>State;validate:(ir:DraftIR)=>Promise<unknown>;apply:(ir:DraftIR,plan:unknown,base:State)=>void}
type Ready={ir:DraftIR;plan:unknown}
const modes:[ReadMode,string][]=[['text','文本'],['href','链接 href'],['src','图片 src'],['alt','替代文本 alt'],
  ['datetime','日期 datetime'],['title','标题属性'],['data-id','编号 data-id']]

export function mountDraftPanel(doc:Document,host:Host){
  function get<T extends HTMLElement>(id:string){return doc.getElementById(id) as T}
  const dialog=get<HTMLDialogElement>('draftDialog'),prompt=get<HTMLInputElement>('draftPrompt')
  const list=get<HTMLInputElement>('draftList'),listOptions=get<HTMLDataListElement>('draftListOptions')
  const map=get('draftMapping'),fields=get('draftFields'),meta=get('draftMeta'),notice=get('draftNotice')
  const irText=get('draftIR'),summary=get('draftSummary'),state=get('draftStatus')
  const review=get<HTMLButtonElement>('draftReview'),send=get<HTMLButtonElement>('draftApply')
  let base:State|null=null,study:Study|null=null,ready:Ready|null=null,version=0,pending=false
  const lines=()=>[...fields.querySelectorAll<HTMLElement>('.draft-field')].map(row=>({
    name:row.dataset.name!,
    selector:row.querySelector('input')!.value.trim(),
    mode:(row.querySelector('select')?.value??'text') as ReadMode
  }))
  function display(text:string,error=false){state.dataset.error=String(error);state.textContent=text}
  function clearReady(){
    model.invalidate();version++;ready=null;pending=false;send.disabled=true;review.disabled=!study
    irText.textContent='结构化草稿将在校验后显示。'
    summary.textContent='待校验'
  }
  function clearMappings(){
    model.reset();study=null;fields.replaceChildren();listOptions.replaceChildren();list.value='';map.hidden=true
    clearReady()
  }
  const active=()=>dialog.open&&base!==null
  const current=()=>{
    const now=host.get()
    return !!base&&now.stamp===base.stamp&&now.sample===base.sample
  }
  const message=(e:unknown)=>(e instanceof Error?e.message:String(e)).slice(0,300)
  const model=mountDraftModel(doc,()=>active()&&current()&&study?{study,list:list.value.trim(),stamp:version}:null,
    mapped=>{
      const rows=[...fields.querySelectorAll<HTMLElement>('.draft-field')]
      if(rows.length!==mapped.length||rows.some((row,i)=>row.dataset.name!==mapped[i]!.name))return
      mapped.forEach((f,i)=>{
        if(!f.selector)return
        const row=rows[i]!
        row.querySelector('input')!.value=f.selector
        const dropdown=row.querySelector('select')
        if(dropdown)dropdown.value=f.mode
      })
      clearReady();display('建议已填入，请核对字段并重新校验。')
    },host.model)
  const tag=dialog.querySelector('.section-head .tag')
  if(tag)tag.textContent='默认本地'
  function renderMappings(){
    if(!study)return
    const choice=draftMappings(study,list.value.trim())
    fields.replaceChildren(...choice.map((field,i)=>{
      const row=doc.createElement('div')
      row.className='draft-field'
      row.dataset.name=field.name
      const name=doc.createElement('b')
      name.textContent=field.name
      const input=doc.createElement('input')
      input.value=field.selector
      input.placeholder=study!.mode==='json'?'如 data.name':'如 h2 a 或 .price'
      input.required=true;input.maxLength=study!.mode==='json'?200:140;input.spellcheck=false;input.autocomplete='off'
      input.setAttribute('aria-label',field.name+'的映射')
      const options=doc.createElement('datalist')
      options.id='draftFieldOptions-'+i
      input.setAttribute('list',options.id)
      options.replaceChildren(...field.options.map(s=>new Option(s.matched+'/'+s.checked+' 行有值',s.path)))
      const dropdown=doc.createElement('select')
      dropdown.setAttribute('aria-label',field.name+'的读取方式')
      dropdown.replaceChildren(...modes.map(([key,value])=>new Option(value,key)))
      dropdown.value=field.mode
      dropdown.onchange=()=>{clearReady();display('映射已调整，请重新校验。')}
      input.oninput=()=>{clearReady();display('映射已调整，请重新校验。')}
      input.onchange=()=>{
        const options=field.options.filter(x=>x.path===input.value)
        if(options.length===1)dropdown.value=options[0]!.mode
      }
      row.append(name,input,options)
      if(study!.mode==='html')row.append(dropdown)
      return row
    }))
    get('draftListHint').textContent=(study.mode==='html'?'列表项 CSS':'JSON 数组路径')+
      (sourceCount(study,list.value.trim())?' · '+sourceCount(study,list.value.trim())+' 条样本':' · 请选择或填写')
    fields.dataset.mode=study.mode
    model.preview()
  }
  async function validate(){
    if(!active()||!study||pending)return
    clearReady()
    if(!current()){display('工作台已变化，请关闭后用最新样本重新开始。',true);return}
    const id=version
    try{
      const draft=makeDraft(study,list.value.trim(),lines() satisfies Mapping[])
      pending=true;review.disabled=true;display('正在校验规则结构…')
      const plan=await host.validate(draft.ir)
      if(id!==version||!active())return
      if(!current()){display('工作台已变化，请使用最新样本重新生成。',true);return}
      if(!plan||typeof plan!=='object')throw Error('没有取得有效的规则校验结果。')
      ready={ir:draft.ir,plan}
      irText.textContent=JSON.stringify(draft.ir,null,2)
      summary.textContent='已校验 · '+draft.rows+' 条样本 / '+draft.coverage.length+' 个字段'
      const sampled=Math.min(draft.rows,20)
      const partial=draft.coverage.some(n=>n<sampled)
      const blocked=host.get().blocked
      display(blocked||(partial?'部分字段只在部分检查行有值，建议审阅后手动试跑。':'规则校验通过。确认应用后，可手动点击本地试跑。'),!!blocked)
      send.disabled=!!blocked
    }catch(e){if(id===version&&active())display(message(e),true)}
    finally{if(id===version){pending=false;review.disabled=!study}}
  }
  function identify(){
    if(!active()||!base)return
    clearMappings()
    if(!current()){display('工作台已变化，请关闭后重新打开。',true);return}
    try{
      study=studySample(doc,base.sample,prompt.value,base.prior)
      map.hidden=false;list.value=study.list
      list.placeholder=study.mode==='html'?'如 article.book':'如 data.items 或 $'
      listOptions.replaceChildren(...study.lists.map(s=>new Option(s.count+' 条样本',s.path)))
      renderMappings()
      review.disabled=false
      if(!study.list)display('请选择真正的列表，系统不会在多组可能的样本中代选。')
      else if(lines().some(f=>!f.selector))display('有字段无法从样本确认，请补齐空白映射。')
      else void validate()
    }catch(e){display(message(e),true)}
  }
  get('draftOpen').onclick=()=>{
    if(dialog.open)return
    model.reset(true)
    base=host.get()
    clearMappings()
    prompt.value=''
    meta.textContent=base.sample.trim()?'默认本地识别，不调用 AI。可另选模型辅助映射。':'当前没有样本 · 请先在工作台载入或粘贴'
    notice.textContent=base.blocked||'应用会打开一份未保存的新草稿，不改写已保存规则，也不会立即试跑。'
    display('')
    dialog.showModal()
    prompt.focus()
  }
  get<HTMLFormElement>('draftRequest').onsubmit=e=>{e.preventDefault();identify()}
  get('draftClose').onclick=()=>dialog.close()
  prompt.oninput=()=>{if(study)clearMappings();display('')}
  list.oninput=()=>{model.reset();clearReady();display('列表已调整，请确认字段映射。')}
  list.onchange=()=>{renderMappings();clearReady();display('请检查新列表下的字段映射。')}
  review.onclick=()=>void validate()
  send.onclick=()=>{
    if(!base||!ready||!active()||send.disabled)return
    const blocked=host.get().blocked
    if(!current()||blocked){clearReady();display(blocked||'工作台已变化，请重新校验。',true);return}
    try{host.apply(ready.ir,ready.plan,base);dialog.close()}
    catch(e){display(message(e),true)}
  }
  dialog.addEventListener('close',()=>{if(dialog.open)return;model.reset(true);base=null;prompt.value='';clearMappings();display('');notice.textContent=''})
  return {showSettings:model.showSettings,hideSettings:model.hideSettings}
}
