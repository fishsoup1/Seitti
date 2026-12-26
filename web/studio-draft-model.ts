import {invoke} from '@tauri-apps/api/core'
import {structuralChoices} from './studio-draft'
import type {Mapping,Study} from './studio-draft'
import {elements,modelMessage,mountModelSettings,protocols} from './studio-model-settings'
import type {ProfileApi,Snapshot,Target} from './studio-model-settings'

type Evidence={source:'html'|'json';fields:string[];rows:number;choices:{name:string;mode:string;hits:number}[]}
type Request={revision:string;target:Target;evidence:Evidence}
type Active={study:Study;list:string;stamp:number}
type Candidate=ReturnType<typeof structuralChoices>['choices'][number]
export type ModelApi=ProfileApi&{suggest:(request:Request)=>Promise<unknown>}
const native:ModelApi={
  profiles:()=>invoke('draft_model_profiles'),
  save:change=>invoke('draft_model_save',{change}),
  remove:(revision,profileId)=>invoke('draft_model_remove',{revision,profileId}),
  prefer:(revision,target)=>invoke('draft_model_prefer',{revision,target}),
  suggest:request=>invoke('draft_suggest',{request})
}
function readPicks(result:unknown,count:number,length:number){
  const error=Error('建议格式不合要求，保留现有映射。')
  if(!result||typeof result!=='object'||Object.keys(result).length!==1||!Object.hasOwn(result,'picks'))throw error
  const picks=(result as {picks:unknown}).picks
  if(!Array.isArray(picks)||picks.length!==count||picks.some(v=>!Number.isSafeInteger(v)||v<0||v>length))throw error
  const used=picks.filter(Boolean)
  if(new Set(used).size!==used.length)throw error
  return picks as number[]
}
const optionId=(target:Target)=>JSON.stringify([target.profileId,target.model])

export function mountDraftModel(doc:Document,current:()=>Active|null,fill:(mapped:Mapping[])=>void,api:ModelApi=native){
  const {make,button,option}=elements(doc)
  const block=make('details','','draftModel'),controls=make('div','','draftModelControls')
  const select=make('select','','draftModelId')
  const useDefault=button('设为默认','draftModelDefault')
  const portText=make('small','','draftModelService')
  const explain=make('small','','draftModelEvidence')
  const ask=button('请求映射建议','draftAsk'),accept=button('填入建议','draftAccept')
  const share=make('div','','draftStructure'),note=make('div','','draftModelNote')
  let settingsRevision:string|undefined
  const settings=mountModelSettings(doc,api,s=>{settingsRevision=s.revision;use(s)})
  doc.getElementById('settingsModelRoot')!.append(settings.settings)
  note.setAttribute('role','status')
  select.setAttribute('aria-label','模型连接和模型')
  controls.append(select,useDefault)
  block.append(make('summary','模型辅助（可选）'),controls,portText,
    explain,share,ask,note,accept)
  doc.getElementById('draftRequest')!.after(block)

  let session=0,version=0,busy=false,configBusy=false,snapshot:Snapshot|null=null
  let shape:ReturnType<typeof structuralChoices>|null=null, reviewed:Mapping[]|null=null
  const targets=new Map<string,Target>()
  const available=()=>{const c=share.querySelectorAll<HTMLInputElement>('input');return shape?.choices.filter((_,i)=>c[i]?.checked)??[]}
  const active=(v:number,a:Active)=>v===version&&current()?.stamp===a.stamp&&block.open
  function update(){
    const selected=targets.get(select.value)
    const profile=snapshot?.profiles.find(p=>p.id===selected?.profileId)
    portText.textContent=profile
      ?protocols[profile.protocol].title+' · '+profile.endpoint+' · 服务可能计费或记录请求'
      :snapshot?.profiles.length?'请明确选择一条连接和模型。':'还未配置模型。可在左侧「设置 → 模型连接」添加，或继续本地识别。'
    useDefault.disabled=!selected||busy||configBusy
    useDefault.textContent=snapshot?.preferred&&optionId(snapshot.preferred)===select.value?'取消默认':'设为默认'
    select.disabled=busy||configBusy||!snapshot?.profiles.length
    ask.disabled=busy||configBusy||!selected||!available().length
  }
  function changed(){version++;reviewed=null;accept.hidden=true;note.textContent='';update()}
  function use(s:Snapshot){
    const prev=select.value
    snapshot=s;targets.clear()
    select.replaceChildren(option(s.profiles.length?'请选择模型':'尚未配置模型',''),
      ...s.profiles.map(profile=>{
        const group=make('optgroup')
        group.label=profile.label
        for(const model of profile.models){
          const target={profileId:profile.id,model}
          const id=optionId(target)
          targets.set(id,target);group.append(option(model,id))
        }
        return group
      }))
    select.value=targets.has(prev)?prev:(s.preferred?optionId(s.preferred):'')
    if(settingsRevision!==s.revision){settingsRevision=s.revision;settings.use(s)}
    changed()
  }
  function reset(newDialog=false){
    shape=null;share.replaceChildren();ask.hidden=true;explain.textContent=''
    if(newDialog){
      session++;configBusy=false;snapshot=null;block.open=false
      targets.clear();select.replaceChildren(option('尚未配置模型',''))
    }
    changed()
  }
  function preview(){
    reset()
    const a=current()
    if(!a||!block.open){explain.textContent='先识别本地样本，再提交所选字段结构。';return}
    try{
      shape=structuralChoices(a.study,a.list)
      explain.textContent=a.study.mode.toUpperCase()+' · '+shape.rows+' 条 · '+a.study.requested.join('、')+'。只发送勾选结构，不含样本值。'
      for(const c of shape.choices){
        const label=make('label'),input=make('input')
        input.type='checkbox';input.checked=true;input.onchange=changed
        label.append(input,make('span',c.name),make('small',c.mode+' · '+c.hits+'/'+shape.rows))
        share.append(label)
      }
      ask.hidden=false;changed()
    }catch(e){explain.textContent=e instanceof Error?e.message:'缺少可共享的字段结构。'}
  }
  async function load(change:()=>Promise<Snapshot>){
    if(configBusy)return
    const id=session
    configBusy=true;update()
    try{
      const s=await change()
      if(session===id)use(s)
    }catch(e){
      if(session===id) note.textContent=modelMessage(e,'读取模型设置失败，请重新读取。')
    }finally{
      if(session===id){configBusy=false;update()}
    }
  }
  block.ontoggle=()=>{
    if(!block.open){changed();return}
    preview()
    if(!snapshot)void load(api.profiles)
  }
  select.onchange=changed
  useDefault.onclick=()=>{
    const target=targets.get(select.value)
    if(!target||!snapshot)return
    const {revision,preferred}=snapshot
    void load(()=>api.prefer(revision,preferred&&optionId(preferred)===select.value?null:target))
  }
  ask.onclick=async()=>{
    const a=current(),target=targets.get(select.value)
    if(!a||!target||!block.open||ask.disabled||!shape||!snapshot)return
    changed()
    const v=version,choices:Candidate[]=available()
    const evidence:Evidence={source:a.study.mode,fields:[...a.study.requested],rows:shape.rows,
      choices:choices.map(({name,mode,hits})=>({name,mode,hits}))}
    const request={revision:snapshot.revision,target,evidence}
    busy=true;update()
    note.textContent='等待本机确认和模型建议…'
    try{
      const result=await api.suggest(request)
      if(!active(v,a))return
      const picks=readPicks(result,evidence.fields.length,choices.length)
      reviewed=evidence.fields.map((name,i)=>{
        const match=choices[picks[i]!-1]
        return {name,selector:match?.path??'',mode:match?.mode??'text'}
      })
      note.textContent=reviewed.map(f=>f.name+' → '+(f.selector?f.selector+(f.mode==='text'?'':' · '+f.mode):'请手动选择')).join('\n')
      accept.hidden=!reviewed.some(f=>f.selector)
    }catch(e){if(active(v,a))note.textContent=modelMessage(e,'没有获得有效建议，保留原映射。')}
    finally{
      busy=false;update()
      if(v===version&&!active(v,a))note.textContent='样本已变化，请重新识别。'
    }
  }
  accept.onclick=()=>{if(current()&&block.open&&reviewed&&!accept.hidden)fill(reviewed)}
  reset(true)
  return {reset,preview,invalidate:changed,showSettings:settings.activate,hideSettings:settings.clearKey}
}
