import {staticCSS} from './ordinary-static-locator'
import {checkSafeUrl,defaultFlowDoc,validateDocV2} from './dsl'
import type {ActionNode,ExtractField,WorkflowDocV2} from './dsl'
import {parseTemplatePackage,serializeTemplatePackage} from './json-api-har'
import type {M3TemplateItem} from './m3-ecosystem'
import {createTaskInLibrary} from './task-library'
import type {FlowTaskLibrary,FlowTaskRecord} from './task-library'

type Kind='ExtractText'|'ExtractHref'|'ExtractSrc'
type SafeFieldOp='Trim'|'HtmlDecode'
export type PortableField={name:string;kind:Kind;selector:string;cleaners?:SafeFieldOp[]}
const RULE_FORMAT='opensilk.public-fields.v2'
const FORMAT='opensilk-public-fields-v1'
const label=/^[\p{L}\p{N} _.-]{1,48}$/u
const privateLabel=/(?:credential|password|sessionid|token|cookie|secret|api.?key|input|textarea|密码|口令|验证码|密钥)/i
const typeSet=new Set(['ExtractText','ExtractHref','ExtractSrc'])
const atom=/^(?:(?:[a-z][\w-]*)?(?:[.#][\w-]+)+|[a-z][\w-]*)(?::nth-(?:child|of-type)\([1-9]\d{0,2}\))?$/i
function field(name:unknown,kind:unknown,selector:unknown):PortableField{
  if(typeof name!=='string'||!label.test(name)||privateLabel.test(name)||
      typeof kind!=='string'||!typeSet.has(kind)||typeof selector!=='string'||selector.length>220||!selector.length||
      selector.split(/\s*>\s*|\s+/).some(s=>/^(?:input|textarea|select|option|script|noscript|iframe|embed|object|form|style|meta|head|link)(?=[.:#]|$)/i.test(s))||
      privateLabel.test(selector)||selector.split(/\s*>\s*|\s+/).some(s=>!atom.test(s)))
    throw Error('只支持普通文本、链接或图片地址字段，以及简单的 CSS 定位。')
  return {name,kind:kind as Kind,selector}
}
function validateFields(items:PortableField[]) {
  if(!items.length||items.length>64)throw Error('字段模板须包含 1–64 个普通字段。')
  if(new Set(items.map(f=>f.name)).size!==items.length)throw Error('字段重名，请在原任务中区分后再导出。')
  return items
}
// Rust's closed canonical payload uses this exact category; the gallery union
// does not include it, so keep the runtime literal here with a local assertion.
function meta(items:PortableField[]):M3TemplateItem{
  return {id:FORMAT,name:'公开字段模板',category:'接口与结构化',tags:[],desc:'',engineHint:'auto',uses:0,favorite:false,
    updatedAt:'',sampleUrl:'',paramHints:items.map((f,i)=>({key:'f'+(i+1),label:f.name,placeholder:f.kind,defaultValue:f.selector})),
    previewColumns:[],previewRows:[],usageSteps:[],cautionNotes:[]} as unknown as M3TemplateItem
}
export function exportPresentFields(fields:readonly ExtractField[],includeRules=false){
  const items:PortableField[]=[];let skipped=0
  for(const f of fields){
    if(f.selectorKind!=='css'||f.frameChain?.length||f.inIframe||f.iframeSelector||f.semantic||!f.absSelector){skipped++;continue}
    try{const item=field(f.name,f.extractType,f.absSelector)
      if(includeRules){const ops=f.cleaners??[];if(!staticCSS(item.selector)||item.selector.includes('[')||!Array.isArray(ops)||ops.length>20||ops.some(op=>!op||!['Trim','HtmlDecode'].includes(op.type)||Object.keys(op).length!==1)||ops.length&&item.kind!=='ExtractText'){skipped++;continue}item.cleaners=ops.map(op=>op.type as SafeFieldOp)}
      items.push(item)}catch{skipped++}
  }
  validateFields(items);return {items,skipped,text:includeRules?JSON.stringify({format:RULE_FORMAT,fields:items},null,2):serializeTemplatePackage(meta(items))}
}
export function exportFields(task:FlowTaskRecord){
  const fields:ExtractField[]=[]
  function visit(node:ActionNode){
    if(node.type==='extract_data')fields.push(...node.fields)
    else if('children' in node && Array.isArray(node.children)) node.children.forEach(visit)
  }
  visit(task.doc.root);return exportPresentFields(fields)
}
export async function savePublicFieldFile(raw:string,invokeHost?: (cmd:string,args?:Record<string,unknown>)=>Promise<unknown>){
  importFields(raw)
  if(invokeHost){const result=await invokeHost('export_public_fields',{content:raw});if(result==null)return false;if(typeof result!=='string'||!result.trim())throw Error('未收到原生文件保存回执。');return true}
  const href=URL.createObjectURL(new Blob([raw],{type:'application/json'})),a=document.createElement('a')
  a.href=href;a.download='公开字段.opensilk.json';document.body.appendChild(a)
  try{a.click()}finally{a.remove();window.setTimeout(()=>URL.revokeObjectURL(href),1000)}
  return true
}
const same=(a:unknown,b:unknown):boolean=>{
  if(a===b)return true
  if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return false
  const ar=a as Record<string,unknown>,br=b as Record<string,unknown>
  const keys=Object.keys(ar)
  return keys.length===Object.keys(br).length&&keys.every(k=>Object.prototype.hasOwnProperty.call(br,k)&&same(ar[k],br[k]))
}
export function importFields(raw:string):PortableField[]{
  if(new TextEncoder().encode(raw).length>131072)throw Error('字段模板不能超过 128 KiB。')
  const candidate=JSON.parse(raw) as Record<string,unknown>|null
  if(candidate?.format===RULE_FORMAT){
    if(Object.keys(candidate).length!==2||!Array.isArray(candidate.fields)||!candidate.fields.length||candidate.fields.length>64)throw Error('只接受公开字段和无参数的清洗标签。')
    return validateFields(candidate.fields.map((v:unknown)=>{const i=v as Record<string,unknown>|null;if(!i||Object.keys(i).length!==4||!Array.isArray(i.cleaners)||i.cleaners.length>20||i.cleaners.some(o=>o!=='Trim'&&o!=='HtmlDecode')||i.cleaners.length&&i.kind!=='ExtractText')throw Error('字段带有不支持的规则或附加数据。');const f=field(i.name,i.kind,i.selector);if(!staticCSS(f.selector)||f.selector.includes('['))throw Error('带清洗规则的模板只接受普通标签、类名、ID 和有限层级。');return {...f,cleaners:[...i.cleaners] as SafeFieldOp[]}}))
  }
  const pkg=parseTemplatePackage(raw)
  if(pkg.template.id!==FORMAT||!Object.keys(pkg).every(k=>['format','exportedAt','template'].includes(k))||
    typeof pkg.exportedAt!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(pkg.exportedAt)||!Array.isArray(pkg.template.paramHints))
    throw Error('仅接受 Seitti 公开字段模板，不接受完整工作流或运行配置。')
  if(pkg.template.paramHints.length>64)throw Error('最多 64 个字段。')
  const items=validateFields(pkg.template.paramHints.map(p=>field(p?.label,p?.placeholder,p?.defaultValue)))
  if(!same(pkg.template,meta(items))&&!same(pkg.template,{...meta(items),category:'自定义模板'}))throw Error('模板包含样本、运行参数或其他不受支持的内容。')
  return items
}
// Re-encode only the closed public-field schema; never append any workflow settings or source data.
export function serializePublicFields(items:PortableField[]){
 if(!Array.isArray(items)||!items.length||items.length>64)throw Error('保存的字段数量无效。')
 const raw=items.some(i=>i&&Object.hasOwn(i,'cleaners'))?JSON.stringify({format:RULE_FORMAT,fields:items}):serializeTemplatePackage(meta(items))
 if(!same(importFields(raw),items))throw Error('模板含未获确认的字段或规则。');return raw
}
export function createFieldDraft(library:FlowTaskLibrary,raw:string,address:string){
  const items=importFields(raw), url=checkSafeUrl(address.trim())
  const fields:ExtractField[]=items.map((f,i)=>({id:'field_'+(i+1),name:f.name,extractType:f.kind,
    selectorKind:'css',useRelative:false,relativeSelector:'',absSelector:f.selector,cleaners:(f.cleaners??[]).map(type=>({type}))}))
  const name=(url.hostname+' 字段模板').slice(0,80)
  const doc:WorkflowDocV2={version:'2.0',name,enginePolicy:'auto',settings:structuredClone(defaultFlowDoc.settings),
    root:{id:'open',type:'navigate',name:'打开网页',url:url.href,children:[
      {id:'fields',type:'extract_data',name:'读取普通字段',useLoopItem:false,triggers:[],fields}]}}
  return createTaskInLibrary(library,{name,urls:[url.href],urlSource:'manual',baseDoc:validateDocV2(doc)})
}
