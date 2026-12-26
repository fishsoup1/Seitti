export type Protocol='openai'|'anthropic'|'gemini'|'ollama'
export type Target={profileId:string;model:string}
export type Profile={id:string;label:string;protocol:Protocol;endpoint:string;models:string[];keySaved:boolean}
export type Snapshot={revision:string;profiles:Profile[];preferred:Target|null;warning?:string|null}
export type Change={revision:string;profileId:string|null;label:string;protocol:Protocol;endpoint:string;models:string[];key:string|null}
export type ProfileApi={
  profiles:()=>Promise<Snapshot>
  save:(change:Change)=>Promise<Snapshot>
  remove:(revision:string,profileId:string)=>Promise<Snapshot>
  prefer:(revision:string,target:Target|null)=>Promise<Snapshot>
}
export const protocols={
  openai:{title:'OpenAI 兼容',short:'OpenAI',base:'https://api.openai.com/v1/'},
  anthropic:{title:'Anthropic Messages',short:'Anthropic',base:'https://api.anthropic.com/v1/'},
  gemini:{title:'Gemini generateContent',short:'Gemini',base:'https://generativelanguage.googleapis.com/v1beta/'},
  ollama:{title:'Ollama 原生',short:'Ollama',base:'http://127.0.0.1:11434/'}
} satisfies Record<Protocol,{title:string;short:string;base:string}>

export function elements(doc:Document){
  const make=<T extends keyof HTMLElementTagNameMap>(tag:T,text='',id='')=>{
    const el=doc.createElement(tag)
    if(text)el.textContent=text
    if(id)el.id=id
    return el
  }
  const button=(text:string,id:string)=>{
    const el=make('button',text,id);el.type='button';return el
  }
  const option=(text:string,value:string)=>{
    const el=make('option',text);el.value=value;return el
  }
  return {make,button,option}
}

export function modelMessage(error:unknown,fallback:string){
  return typeof error==='string'?error.slice(0,180):fallback
}

export function mountModelSettings(doc:Document,api:ProfileApi,onChange:(s:Snapshot)=>void){
  const {make,button,option}=elements(doc)
  const settings=make('div','','draftModelSettings')
  settings.className='model-studio-grid'

  const directory=make('aside')
  directory.className='model-provider-list'
  const dirHead=make('div')
  dirHead.className='model-dir-head'
  const dirTitle=make('strong','已保存连接')
  const refresh=button('刷新','draftModelReload')
  refresh.className='quiet'
  dirHead.append(dirTitle,refresh)

  const line=make('div','','draftModelSetupActions')
  const picker=make('select','','draftModelProfile')
  picker.setAttribute('aria-label','选择要编辑的模型连接')
  line.append(picker)

  const createBtn=button('＋ 新增连接','draftModelNewBtn')
  createBtn.className='model-create-btn'
  const cards=make('div')
  cards.className='model-profile-cards'
  directory.append(dirHead,createBtn,line,cards)

  const editorCard=make('div')
  editorCard.className='model-editor-card'
  const editorHead=make('div')
  editorHead.className='model-editor-head'
  const editorHeading=make('h3','新增连接')
  editorHead.append(editorHeading)

  const form=make('form','','draftModelSettingsForm')
  form.autocomplete='off'
  const name=make('input','','draftModelName')
  const protocol=make('select','','draftModelProtocol')
  const endpoint=make('input','','draftModelEndpoint')
  const modelIds=make('textarea','','draftModelNames')
  const key=make('input','','draftModelKey')
  const actions=make('div')
  actions.className='model-form-actions'
  const save=button('保存连接','draftModelSave'),remove=button('移除','draftModelRemove')
  save.type='submit';save.className='primary'
  remove.className='quiet';remove.hidden=true

  name.required=true;name.maxLength=40;name.placeholder='例如：OpenAI / 本地 Ollama'
  endpoint.required=true;endpoint.maxLength=240;endpoint.spellcheck=false;endpoint.type='url'
  modelIds.required=true;modelIds.rows=4;modelIds.maxLength=2432;modelIds.spellcheck=false
  modelIds.placeholder='每行填写一个模型 ID'
  key.type='password';key.autocomplete='new-password';key.spellcheck=false;key.maxLength=2048

  const note=make('p','','draftModelSetupStatus');note.setAttribute('role','status')
  const label=(title:string,el:HTMLElement)=>{
    const l=make('label')
    const head=make('span',title);head.className='model-field-label'
    l.append(head,el)
    return l
  }
  const keyLabel=label('API Key',key)
  protocol.replaceChildren(...Object.entries(protocols).map(([kind,c])=>option(c.title,kind)))
  const actionButtons=make('div');actionButtons.className='model-action-btns';actionButtons.append(remove,save)
  actions.append(actionButtons)

  form.append(
    label('连接名称',name),
    label('接口协议',protocol),
    label('Base URL',endpoint),
    label('模型 ID',modelIds),
    keyLabel,
    actions
  )
  editorCard.append(editorHead,form,note)
  settings.append(directory,editorCard)

  let snapshot:Snapshot|null=null,op=0,busy=false

  createBtn.onclick=()=>{
    if(busy)return
    picker.value=''
    edit('')
    name.focus()
  }

  function syncProto(){
    const proto=(protocol.value as Protocol)||'openai'
    keyLabel.hidden=proto==='ollama'
  }

  function renderCards(){
    const list=snapshot?.profiles??[]
    createBtn.setAttribute('aria-pressed',String(!picker.value))
    if(!list.length){
      const empty=make('p','暂无连接')
      empty.className='model-empty-list'
      cards.replaceChildren(empty)
      return
    }
    cards.replaceChildren(...list.map(p=>{
      const item=button('','')
      item.className='model-profile-item'
      item.setAttribute('aria-pressed',String(picker.value===p.id))
      const topRow=make('div');topRow.className='model-item-top'
      const itemTitle=make('strong',p.label)
      const itemProto=make('span',protocols[p.protocol]?.short??p.protocol)
      itemProto.className='model-item-proto'
      topRow.append(itemTitle,itemProto)
      item.append(topRow)
      item.onclick=()=>{
        if(busy)return
        picker.value=p.id
        picker.dispatchEvent(new (doc.defaultView?.Event??Event)('change'))
      }
      return item
    }))
  }

  function lock(pending:boolean){
    busy=pending
    refresh.disabled=pending
    createBtn.disabled=pending
    picker.disabled=pending||!snapshot
    form.hidden=!snapshot
    const controls=Array.from(form.elements)
    controls.forEach(el=>{if('disabled' in el)el.disabled=pending})
    if(!pending&&picker.value){protocol.disabled=true;endpoint.readOnly=true}
    Array.from(cards.querySelectorAll('button')).forEach(b=>{(b as HTMLButtonElement).disabled=pending})
  }

  function edit(selected:string){
    const p=snapshot?.profiles.find(x=>x.id===selected)
    name.value=p?.label??''
    protocol.value=p?.protocol??'openai'
    endpoint.value=p?.endpoint??protocols.openai.base
    protocol.disabled=busy||!!p
    endpoint.readOnly=!!p
    modelIds.value=p?.models.join('\n')??''
    key.value=''
    key.placeholder=p?.keySaved?'已保存，留空不更换':'输入 API Key'
    remove.hidden=!p
    editorHeading.textContent=p?p.label:'新增连接'
    syncProto()
    renderCards()
  }

  function use(s:Snapshot,selected=picker.value){
    snapshot=s
    picker.replaceChildren(option('新增连接',''),...s.profiles.map(p=>option(p.label,p.id)))
    picker.value=s.profiles.some(p=>p.id===selected)?selected:''
    edit(picker.value)
    lock(false)
  }

  async function perform(fn:()=>Promise<Snapshot>,status:string){
    if(busy)return
    const mark=++op
    lock(true);note.textContent='处理中…';note.dataset.error='false'
    try{
      const res=await fn()
      if(mark!==op)return
      use(res);onChange(res)
      note.textContent=res.warning||status
      note.dataset.error=res.warning?'true':'false'
    }catch(e){
      if(mark===op){
        note.textContent=modelMessage(e,'无法完成本地模型设置。')
        note.dataset.error='true'
      }
    }finally{if(mark===op)lock(false)}
  }

  function reset(){
    op++;key.value='';note.textContent='';note.dataset.error='false';snapshot=null
    picker.replaceChildren(option('新增连接',''))
    edit('');lock(false)
  }

  protocol.onchange=()=>{
    if(picker.value)return
    endpoint.value=protocols[protocol.value as Protocol].base
    key.value=''
    syncProto()
  }
  picker.onchange=()=>edit(picker.value)
  refresh.onclick=()=>void perform(api.profiles,'已刷新')
  form.onsubmit=e=>{
    e.preventDefault()
    if(!snapshot||busy)return
    const last=snapshot.profiles.find(p=>p.id===picker.value)
    const change:Change={
      revision:snapshot.revision,profileId:last?.id??null,label:name.value,
      protocol:last?.protocol??protocol.value as Protocol,endpoint:endpoint.value,
      models:modelIds.value.split(/[\r\n,，]+/).map(s=>s.trim()).filter(Boolean),
      key:key.value.trim()||null
    }
    key.value=''
    void perform(()=>api.save(change),'已保存')
  }
  remove.onclick=()=>{
    const last=snapshot?.profiles.find(p=>p.id===picker.value)
    if(!last||!snapshot||busy||!doc.defaultView?.confirm('移除此模型连接及其本应用密钥？'))return
    const rev=snapshot.revision
    void perform(()=>api.remove(rev,last.id),'已移除')
  }
  reset()
  return {settings,use,activate:()=>{if(!snapshot&&!busy)refresh.click()},clearKey:()=>{key.value=''}}
}
