import type {WorkflowDocV2,FlowSample,ExtractField,ExtractDataNode} from './dsl'
import {exportPresentFields,importFields} from './portable-fields'
import {loadInertMarkup} from './ordinary-scroll'
import {matchStaticElements} from './ordinary-snapshot-review'

export function planEditorFields(base:WorkflowDocV2,raw:string,sample:FlowSample|null,owner:Document){
 const items=importFields(raw),doc=structuredClone(base),root=doc.root
 if(root.children.length>1||root.jsonApi?.enabled)throw Error('当前流程不是单个普通提取步骤；不修改原草稿。')
 let step:ExtractDataNode,rows:Element[]|undefined,structure:Document|undefined
 const first=root.children[0]
 if(!first){step={id:'fields_import_1',type:'extract_data',name:'提取普通字段',useLoopItem:false,fields:[],triggers:[]};root.children.push(step)}
 else if(first.type==='extract_data')step=first
 else if(first.type==='loop'&&first.loopType==='VariableItemList'&&first.locator&&first.children.length===1&&first.children[0]?.type==='extract_data'&&first.children[0].useLoopItem){
  step=first.children[0]
  if(!sample?.html)throw Error('列表内追加字段前，请先取得当前页样本以核实逐行定位。')
  structure=owner.implementation.createHTMLDocument('');loadInertMarkup(structure,sample.html,owner,'structure')
  rows=matchStaticElements(structure,first.locator.kind,first.locator.value,null)
  if(!rows.length||rows.length>250)throw Error('列表须在本地样本内命中 1–250 行才能核对，不修改草稿。')
 }else throw Error('仅支持空草稿、单个普通提取步骤，或单层普通列表；不修改原流程。')
 if(step.triggers.length||step.fields.length+items.length>64)throw Error('有条件规则或超过 64 个字段，不自动合并。')
 const names=new Set(step.fields.map(f=>f.name.trim())),ids=new Set(step.fields.map(f=>f.id));let idx=1
 const selectorCache=rows&&structure?new Map<string,string>():undefined
 let rowIndex:Map<Element,number>|undefined,duplicateRows=false
 for(const item of items){
  if(names.has(item.name.trim()))throw Error('字段「'+item.name+'」已存在，不覆盖；请先改名。')
  names.add(item.name.trim())
  let relative=''
  if(rows&&structure){
   const cached=selectorCache!.get(item.selector)
   if(cached!==undefined)relative=cached
   else{
    const hits=Array.from(structure.querySelectorAll(item.selector))
    if(hits.length!==rows.length)throw Error('字段「'+item.name+'」不能逐行唯一对应，不导入。')
    if(!rowIndex){rowIndex=new Map();for(let i=0;i<rows.length;i++){const row=rows[i]!;if(rowIndex.has(row))duplicateRows=true;else rowIndex.set(row,i)}}
    if(duplicateRows)throw Error('字段「'+item.name+'」有跨行或重叠命中，不导入。')
    const positions:Element[]=new Array(rows.length),filled=new Uint8Array(rows.length)
    for(const hit of hits){
     let owner=-1,cur:Element|null=hit
     while(cur){const at=rowIndex.get(cur);if(at!==undefined){if(owner===-1)owner=at;else if(owner!==at){owner=-2;break}}cur=cur.parentElement}
     if(owner<0||filled[owner])throw Error('字段「'+item.name+'」有跨行或重叠命中，不导入。')
     filled[owner]=1;positions[owner]=hit
    }
    for(let i=0;i<filled.length;i++)if(!filled[i])throw Error('字段「'+item.name+'」有跨行或重叠命中，不导入。')
    if(rows.every((r,i)=>positions[i]===r))relative=':scope'
    else{
     const parts=item.selector.trim().replace(/\s*>\s*/g,' > ').split(/\s+/)
     for(let n=parts.length-1;n>=0;n--){if(parts[n]==='>')continue;const suffix=parts.slice(n).join(' ');if(rows.every((r,i)=>{const q=r.querySelectorAll(suffix);return q.length===1&&q[0]===positions[i]})){relative=suffix;break}}
    }
    if(!relative)throw Error('无法证明「'+item.name+'」在每个列表行里都唯一，不导入。')
    selectorCache!.set(item.selector,relative)
   }
  }
  let id='field_import_'+idx++;while(ids.has(id))id='field_import_'+idx++;ids.add(id)
  const field:ExtractField={id,name:item.name,extractType:item.kind,useRelative:!!rows,selectorKind:'css',absSelector:item.selector,relativeSelector:relative,cleaners:(item.cleaners??[]).map(type=>({type}))}
  step.fields.push(field)
 }
 return {doc,added:items.map(i=>i.name),rules:items.reduce((n,x)=>n+(x.cleaners?.length??0),0),boundRows:rows?.length??0}
}

/** Convert only a simple row-relative XPath whose candidate ordinary CSS is an exact, unique equivalent on this one snapshot. No XPath is put into the portable format. */
export function exportEditorFields(doc:WorkflowDocV2,fields:ExtractField[],sample:FlowSample|null,owner:Document,includeRules=false){
 let converted=0
 const first=doc.root.children.length===1?doc.root.children[0]:null
 const loc=first?.type==='loop'&&first.loopType==='VariableItemList'&&first.children.length===1&&first.children[0]?.type==='extract_data'?first.locator:undefined
 let view:Document|undefined,rows:Element[]=[]
 if(loc&&sample?.html&&fields.some(f=>f.selectorKind==='xpath')){try{view=owner.implementation.createHTMLDocument('');loadInertMarkup(view,sample.html,owner,'structure');rows=matchStaticElements(view,loc.kind,loc.value,null)}catch{rows=[]}}
 const atom=(el:Element)=>{
  const tag=el.localName
  if(!/^[a-z][a-z0-9]*$/.test(tag))return []
  return [...el.classList].filter(c=>/^[a-zA-Z_][\w-]{0,30}$/.test(c)).slice(0,4).map(c=>tag+'.'+c).concat(tag)
 }
 const result=fields.map(f=>{
  if(!view||!rows.length||rows.length>250||f.selectorKind!=='xpath'||!f.useRelative||!['ExtractText','ExtractSrc','ExtractHref'].includes(f.extractType)||f.inIframe||f.frameChain?.length||f.iframeSelector||f.semantic||f.useBackup||f.multiple)return f
  try{const v=view,group=rows.map(r=>matchStaticElements(v,'xpath',f.relativeSelector||'.',r))
   if(group.some((hits,i)=>hits.length!==1||!rows[i]!.contains(hits[0]!)))return f
   const targets=group.map(h=>h[0]!),first=targets[0]!,options:string[]=[]
   const firstRow=rows[0]!,prefixes=atom(firstRow)
   if(first===firstRow)options.push(...prefixes)
   else for(const tag of atom(first)){for(const prefix of prefixes)options.push(prefix+(first.parentElement===firstRow?' > ':' ')+tag)}
   for(const selector of options){const found=Array.from(v.querySelectorAll(selector))
    if(found.length===targets.length&&found.every((el,i)=>el===targets[i])){const next={...f,selectorKind:'css' as const,absSelector:selector};try{exportPresentFields([next],includeRules);converted++;return next}catch{/* try another ordinary selector */}}
   }
  }catch{/* ambiguous or unsupported: omit rather than invent a selector */}
  return f
 })
 return {...exportPresentFields(result,includeRules),converted}
}

