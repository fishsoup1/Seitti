import type {ExtractField,FlowSample,WorkflowDocV2,CleanerOp} from './dsl'
import {projectOrdinary,ordinaryAddress,ordinaryCleaners} from './ordinary-task-projection'
import {loadInertMarkup} from './ordinary-scroll'
const FORMAT='opensilk.local-field-config.v1'
const FORMAT2='opensilk.local-field-config.v2'
const FORMAT3='opensilk.local-field-config.v3'
const privateWords=/credential|password|passwd|username|account|cookie|session|token|secret|api[ _.-]?key|private[ _.-]?key|密钥|密码|凭据|口令|账号|帐号|账户|验证码/i
const metaPrivateWords=/password|credential|passwd|username|session|token|secret|account|cookie|authorization|authorisation|api[-_. ]?key|private[-_. ]?key|密码|账号|帐号|账户|密钥|凭据|口令|验证码/i
const row=/^(?:article|section|div|li|tr)\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/
const col=/^(?:h[1-6]|p|span|strong|time|td)\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/
const rowExact=/^(?:h[1-6]|p|span|strong|time|td)\[class="[A-Za-z_][A-Za-z0-9_-]{0,32}"\]$/
const pageCol=/^(?:h[1-6]|p|span|strong|time)(?:[.#][A-Za-z_][A-Za-z0-9_-]{0,32}|\[(?:id|class)="[A-Za-z_][A-Za-z0-9_-]{0,32}"\])$/
const link=/^a\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/
const nameChars=/^[A-Za-z0-9\u3400-\u9fff _\.\-（）]+$/u
const metaNameChars=/^[A-Za-z0-9\u3400-\u9fff _.\-]+$/u
const literalChars=/^[A-Za-z0-9\u3400-\u9fff _\-.,，。！？：；（）()【】\[\]元￥¥—]*$/u
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v)
const keys=(v:unknown,k:string[])=>object(v)&&Object.keys(v).length===k.length&&k.every(n=>Object.hasOwn(v,n))
const bounded=(v:unknown,max:number)=>typeof v==='string'&&Array.from(v).length<=max
const exact=(v:unknown,r:RegExp):v is string=>typeof v==='string'&&r.exec(v)?.[0]===v
const isExactRow=(v:unknown):v is string=>exact(v,rowExact)&&!metaPrivateWords.test(v)
const isRuleCol=(v:unknown):v is string=>exact(v,col)||isExactRow(v)
const isTd=(s:string)=>s.startsWith('td.')||s.startsWith('td[class="')
const listMatchesTd=(list:string,sel:string)=>list.startsWith('tr.')===isTd(sel)
const colFor=(scope:'row'|'page',v:unknown):v is string=>scope==='page'?exact(v,pageCol):isRuleCol(v)
const exactRowParts=(s:string)=>{const cut=s.indexOf('['),tokenStart=s.indexOf('class="')+7;return {tag:s.slice(0,cut),token:s.slice(tokenStart,-2)}}
const allowedName=(v:unknown):v is string=>bounded(v,48)&&typeof v==='string'&&v.length>0&&v.trim()===v&&exact(v,nameChars)&&!privateWords.test(v)&&!['constructor','prototype','__proto__'].includes(v.toLowerCase())
const allowedMetaName=(v:unknown):v is string=>bounded(v,48)&&typeof v==='string'&&v.length>0&&v.trim()===v&&exact(v,metaNameChars)&&!metaPrivateWords.test(v)&&!['constructor','prototype','__proto__'].includes(v.toLowerCase())
function literal(v:unknown):v is string{return bounded(v,40)&&typeof v==='string'&&exact(v,literalChars)&&!privateWords.test(v)}
export type LocalField={name:string;selector:string;cleaners:CleanerOp[];missing?:'未提供'|'—';scope?:'row'|'page'}
export type LocalFieldKind='text'|'href'|'page-url'|'page-title'|'run-time'|'fixed'
export type LocalTextV3={name:string;kind:'text';selector:string;cleaners:CleanerOp[];scope:'row'|'page';missing?:'未提供'|'—'}
export type LocalHrefV3={name:string;kind:'href';selector:string}
export type LocalMetaV3={name:string;kind:'page-url'|'page-title'|'run-time'}
export type LocalFixedV3={name:string;kind:'fixed';literal:string}
export type LocalV3Field=LocalTextV3|LocalHrefV3|LocalMetaV3|LocalFixedV3
export type LocalConfigV12={format:typeof FORMAT|typeof FORMAT2;list:string;fields:LocalField[]}
export type LocalConfigV3={format:typeof FORMAT3;list:string;fields:LocalV3Field[]}
export type LocalConfig=LocalConfigV12|LocalConfigV3
export type LocalFieldChoice={id:string;clean:boolean;missing:boolean;fixed?:boolean}
export type LocalFieldOption={id:string;name:string;kind:LocalFieldKind;scope?:'row'|'page';hasClean:boolean;hasMissing:boolean;hasFixed:boolean}
const fail=()=>{throw Error('仅支持经过明确选择的普通本地字段配置；含不允许的数据、定位或规则。')}
function parseCleaner(v:unknown):CleanerOp{
 if(!object(v))return fail()
 if((v.type==='Trim'||v.type==='HtmlDecode')&&keys(v,['type']))return {type:v.type}
 if(v.type==='Replace'&&keys(v,['type','find','replace'])&&literal(v.find)&&v.find.length>0&&literal(v.replace))return {type:'Replace',find:v.find,replace:v.replace}
 if(v.type==='AddPrefix'&&keys(v,['type','prefix'])&&literal(v.prefix))return {type:'AddPrefix',prefix:v.prefix}
 if(v.type==='AddSuffix'&&keys(v,['type','suffix'])&&literal(v.suffix))return {type:'AddSuffix',suffix:v.suffix}
 return fail()
}
export function parseLocalFieldConfig(raw:string):LocalConfig{
 if(typeof raw!=='string'||new TextEncoder().encode(raw).length>131072)throw Error('本地字段配置文件大小无效。')
 const q:unknown=JSON.parse(raw)
 if(!object(q)||!keys(q,['format','list','fields'])||(q.format!==FORMAT&&q.format!==FORMAT2&&q.format!==FORMAT3)||!exact(q.list,row)||privateWords.test(q.list)||!Array.isArray(q.fields)||!q.fields.length||q.fields.length>12)return fail()
 const list=q.list,format=q.format
 if(format===FORMAT3){
  let hasMeta=false,hrefs=0
  const fs:LocalV3Field[]=q.fields.map((x:unknown)=>{
   if(!object(x))return fail()
   if(x.kind==='text'){
    const scope=x.scope,sel=x.selector;if(scope!=='row'&&scope!=='page')return fail()
    if(!(keys(x,['name','kind','selector','cleaners','scope'])||(scope==='row'&&keys(x,['name','kind','selector','cleaners','scope','missing'])))||!allowedName(x.name)||!colFor(scope,sel)||privateWords.test(sel)||!Array.isArray(x.cleaners)||x.cleaners.length>8||x.missing!==undefined&&!['未提供','—'].includes(x.missing as string)||(scope==='page'?isTd(sel):!listMatchesTd(list,sel)))return fail()
    return {name:x.name,kind:'text',selector:sel,cleaners:x.cleaners.map(parseCleaner),scope,...(x.missing===undefined?{}:{missing:x.missing as LocalTextV3['missing']})}
   }
   if(x.kind==='href'){
    hasMeta=true;hrefs++
    if(hrefs>1||!keys(x,['name','kind','selector'])||!allowedMetaName(x.name)||!exact(x.selector,link)||metaPrivateWords.test(x.selector))return fail()
    return {name:x.name,kind:'href',selector:x.selector}
   }
   if(x.kind==='fixed'){
    hasMeta=true
    if(!keys(x,['name','kind','literal'])||!allowedMetaName(x.name)||typeof x.literal!=='string'||!literal(x.literal))return fail()
    return {name:x.name,kind:'fixed',literal:x.literal}
   }
   if(x.kind==='page-url'||x.kind==='page-title'||x.kind==='run-time'){
    hasMeta=true
    if(!keys(x,['name','kind'])||!allowedMetaName(x.name))return fail()
    return {name:x.name,kind:x.kind}
   }
   return fail()
  })
  if(!hasMeta||new Set(fs.map(f=>f.name)).size!==fs.length)return fail()
  return {format:FORMAT3,list,fields:fs}
 }
 const fs:LocalField[]=q.fields.map((x:unknown)=>{
  if(!object(x))return fail()
  const rawScope=format===FORMAT?'row':x.scope,base=format===FORMAT?['name','selector','cleaners']:['name','selector','cleaners','scope'],sel=x.selector;if(rawScope!=='row'&&rawScope!=='page')return fail()
  const scope:'row'|'page'=rawScope
  if(!(keys(x,base)||(scope==='row'&&keys(x,[...base,'missing'])))||!allowedName(x.name)||typeof sel!=='string')return fail()
  if(!(format===FORMAT?exact(sel,col):colFor(scope,sel))||privateWords.test(sel)||!Array.isArray(x.cleaners)||x.cleaners.length>8||x.missing!==undefined&&!['未提供','—'].includes(x.missing as string)||(scope==='page'?isTd(sel):!listMatchesTd(list,sel)))return fail()
  return {name:x.name,selector:sel,cleaners:x.cleaners.map(parseCleaner),...(format===FORMAT2?{scope}:{}),...(x.missing===undefined?{}:{missing:x.missing as LocalField['missing']})}
 })
 if(new Set(fs.map(f=>f.name)).size!==fs.length)return fail()
 return {format,list,fields:fs}
}
const rootList=(doc:WorkflowDocV2)=>{const n=doc.root.children[0];return n?.type==='loop'&&n.loopType==='VariableItemList'&&n.children.length===1&&n.children[0]?.type==='extract_data'?{loop:n,extract:n.children[0]}:null}
function source(doc:WorkflowDocV2){
 const p=projectOrdinary(doc),entry=rootList(doc)
 if(!entry||!entry.extract.useLoopItem||!exact(p.list,row)||privateWords.test(p.list)||p.format||p.viewport||p.sourceVariable||p.rowRules?.length||doc.settings.dedupFields.length||entry.extract.triggers.length)throw Error('仅支持已设置的单层普通本机列表。此文件不迁移流程、分页、条件或运行设置。')
 return {p,...entry}
}
export function localFieldOptions(doc:WorkflowDocV2){
 const {p,extract}=source(doc);return extract.fields.flatMap((f,i):LocalFieldOption[]=>{
  const s=p.fields[i];if(!s)return []
  const meta=s.extract
  if(meta==='href')return allowedMetaName(s.name)&&exact(s.selector,link)&&!metaPrivateWords.test(s.selector)?[{id:f.id,name:f.name,kind:'href',hasClean:false,hasMissing:false,hasFixed:false}]:[]
  if(meta){
   if(!allowedMetaName(s.name))return []
   return [{id:f.id,name:f.name,kind:meta,hasClean:false,hasMissing:false,hasFixed:meta==='fixed'}]
  }
  return allowedName(s.name)&&!privateWords.test(s.selector)&&(s.scope==='page'?exact(s.selector,pageCol)&&!isTd(s.selector)&&s.missingText===undefined:isRuleCol(s.selector)&&listMatchesTd(p.list,s.selector))?[{id:f.id,name:f.name,kind:'text',scope:s.scope==='page'?'page':'row',hasClean:f.cleaners.length>0,hasMissing:s.scope!=='page'&&f.allowDefault===true,hasFixed:false}]:[]
 })
}
export function exportLocalFieldConfig(doc:WorkflowDocV2,picks:readonly LocalFieldChoice[]){
 const {p,extract}=source(doc),options=localFieldOptions(doc),byOpt=new Map(options.map(o=>[o.id,o]))
 if(!picks.length||picks.length>12||new Set(picks.map(x=>x.id)).size!==picks.length||picks.some(x=>!byOpt.has(x.id)))throw Error('请选择至少一个普通本地字段。')
 const byId=new Map(picks.map(c=>[c.id,c])),legacy:LocalField[]=[],v3:LocalV3Field[]=[];let hasMeta=false
 for(let i=0;i<extract.fields.length;i++){
  const f=extract.fields[i]!,s=p.fields[i]!,pick=byId.get(f.id);if(!pick)continue
  const opt=byOpt.get(f.id)!
  if(opt.kind==='text'){
   if(pick.fixed===true)throw Error('只有固定值元字段可以包含固定字面值。')
   const cleaners:CleanerOp[]=pick.clean?ordinaryCleaners(f.cleaners).map(o=>o.type==='Replace'?{type:o.type,find:o.find??'',replace:o.replace??''}:o.type==='AddPrefix'?{type:o.type,prefix:o.prefix??''}:o.type==='AddSuffix'?{type:o.type,suffix:o.suffix??''}:o):[]
   const scope=s.scope==='page'?'page':'row',missing=pick.missing&&s.missingText!==undefined&&s.scope!=='page'?s.missingText as LocalField['missing']:undefined
   legacy.push({name:s.name,selector:s.selector,cleaners,scope,...(missing===undefined?{}:{missing})})
   v3.push({name:s.name,kind:'text',selector:s.selector,cleaners,scope,...(missing===undefined?{}:{missing})})
   continue
  }
  hasMeta=true
  if(opt.kind==='href'){
   if(pick.clean||pick.missing||pick.fixed)throw Error('链接路径字段不支持清洗、缺项标记或固定字面值。')
   if(!allowedMetaName(s.name)||!exact(s.selector,link)||metaPrivateWords.test(s.selector))throw Error('链接路径字段「'+s.name+'」不在本地配置白名单内。')
   v3.push({name:s.name,kind:'href',selector:s.selector})
   continue
  }
  if(pick.clean||pick.missing)throw Error('元字段不支持文字清洗或缺项标记。')
  if(opt.kind==='fixed'){
   if(pick.fixed!==true)throw Error('固定值字段「'+s.name+'」需明确确认包含固定字面值。')
   const lit=extract.fields[i]!.fixedValue
   if(typeof lit!=='string'||!literal(lit))throw Error('固定值字段「'+s.name+'」的字面值不在本地配置白名单内。')
   v3.push({name:s.name,kind:'fixed',literal:lit})
  }else{
   if(pick.fixed===true)throw Error('只有固定值元字段可以包含固定字面值。')
   v3.push({name:s.name,kind:opt.kind})
  }
 }
 const format=hasMeta?FORMAT3:legacy.some(f=>f.scope==='page'||isExactRow(f.selector))?FORMAT2:FORMAT
 const fields=hasMeta?v3:format===FORMAT2?legacy:legacy.map(({scope:_,...f})=>f)
 const v=parseLocalFieldConfig(JSON.stringify({format,list:p.list,fields}));return JSON.stringify(v,null,2)
}
export function planLocalFieldConfig(doc:WorkflowDocV2,raw:string,sample:FlowSample|null,owner:Document,trustedCurrent=false){
 const config=parseLocalFieldConfig(raw),{p,extract}=source(doc)
 if(!ordinaryAddress(doc.root.url)||!sample?.html||sample.url!==doc.root.url||p.list!==config.list)throw Error('先读取当前同一普通列表的本机样本；不移植不同列表。')
 if(extract.fields.length+config.fields.length>12||config.fields.some(f=>extract.fields.some(k=>k.name.trim()===f.name)))throw Error('字段重名或超过 12 列，不覆盖现有字段。')
 const inert=owner.implementation.createHTMLDocument('');loadInertMarkup(inert,sample.html,owner,'structure');const rows=Array.from(inert.querySelectorAll(config.list))
 if(!rows.length||rows.length>250||rows.some(r=>rows.some(q=>q!==r&&r.contains(q))))throw Error('本机样本列表为空、过大或有嵌套，未修改。')
 const rev=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.exec(v)?.[0]===v
 const pageProof=sample.ordinaryPageText
 const validPageShape=!!pageProof&&rev(pageProof.revision)&&Array.isArray(pageProof.selectors)
 const linkProof=sample.ordinaryLinkField
 const validLinkShape=object(linkProof)&&keys(linkProof,['revision','selector'])&&rev(linkProof.revision)&&exact(linkProof.selector,link)&&!metaPrivateWords.test(linkProof.selector)
 const rowProof=sample.ordinaryRowText
 const rowSelectors=object(rowProof)?rowProof.selectors:undefined
 const validRowShape=object(rowProof)&&keys(rowProof,['revision','selectors'])&&rev(rowProof.revision)&&Array.isArray(rowSelectors)&&rowSelectors.length>=1&&rowSelectors.length<=6&&new Set(rowSelectors).size===rowSelectors.length&&rowSelectors.every(s=>isExactRow(s))
 const validProof=validPageShape&&(linkProof===undefined||(validLinkShape&&linkProof!.revision===pageProof!.revision))&&(rowProof===undefined||(validRowShape&&rowProof!.revision===pageProof!.revision))
 const validLinkProof=validLinkShape&&(pageProof===undefined||(validPageShape&&pageProof!.revision===linkProof!.revision))&&(rowProof===undefined||(validRowShape&&rowProof!.revision===linkProof!.revision))
 const validRowProof=trustedCurrent===true&&validRowShape&&(pageProof===undefined||(validPageShape&&pageProof!.revision===rowProof!.revision))&&(linkProof===undefined||(validLinkShape&&linkProof!.revision===rowProof!.revision))
 const fields:LocalV3Field[]=config.format===FORMAT3?config.fields:config.fields.map(f=>({name:f.name,kind:'text',selector:f.selector,cleaners:f.cleaners,scope:f.scope??'row',...(f.missing===undefined?{}:{missing:f.missing})}))
 const exactRows=fields.filter((f):f is LocalTextV3=>{
  if(f.kind!=='text'||f.scope!=='row')return false
  return isExactRow(f.selector)
 })
 if(exactRows.length){
  if(!validRowProof)throw Error('行内精确字段「'+exactRows[0]!.name+'」需要当前本机发布方页面证明，未修改。')
  const proven=rowSelectors as string[]
  for(const f of exactRows)if(!proven.includes(f.selector))throw Error('行内精确字段「'+f.name+'」没有当前发布方明确定位证明，未修改。')
 }
 const hrefs=fields.filter(f=>f.kind==='href')
 if(hrefs.length>1)throw Error('同一配置只能追加一个明示链接字段，未修改。')
 if(hrefs.length&&extract.fields.some(f=>f.extractType==='ExtractHref'))throw Error('当前任务已有链接字段，不覆盖现有字段。')
 for(const f of fields){
  if(f.kind==='page-title'){
   if(!validProof||!pageProof!.selectors.includes('title'))throw Error('页面标题字段「'+f.name+'」没有当前发布方公开 title 的定位证据，未修改。')
   continue
  }
  if(f.kind==='href'){
   if(!validLinkProof||linkProof!.selector!==f.selector)throw Error('链接字段「'+f.name+'」没有当前发布方明示的 a.class 链接路径证据，未修改。')
   continue
  }
  if(f.kind!=='text')continue
  if(f.scope==='page'){
   if(!validProof||!pageProof!.selectors.includes(f.selector))throw Error('整页字段「'+f.name+'」没有当前发布方声明且唯一匹配的静态页证据，未修改。')
   continue
  }
  const exact=isExactRow(f.selector),parts=exact?exactRowParts(f.selector):null
  let found=0
  for(const r of rows){
   const matches=r.querySelectorAll(f.selector)
   if(parts){
    if(matches.length!==1)throw Error('行内精确字段「'+f.name+'」未在每行唯一对应（缺失、多类名、额外空格或歧义），未修改。')
    const hit=matches[0]!,loose=r.querySelectorAll(parts.tag+'.'+parts.token)
    if(loose.length!==1||loose[0]!==hit||loose[0]!.getAttribute('class')!==parts.token)throw Error('行内精确字段「'+f.name+'」遇到多类名、额外空格、缺失或歧义，未修改。')
    found++
   }else{
    if(matches.length>1||(!matches.length&&f.missing===undefined))throw Error('字段「'+f.name+'」未在每行唯一对应，未修改。')
    found+=matches.length
   }
  }
  if(!found)throw Error('当前样本不存在该字段，未修改。')
 }
 const d=structuredClone(doc),n=rootList(d)!;const used=new Set(n.extract.fields.map(f=>f.id));let k=1
 for(const f of fields){
  let id='local_field_'+k++;while(used.has(id))id='local_field_'+k++;used.add(id)
  if(f.kind==='text'){
   const page=f.scope==='page';const next:ExtractField={id,name:f.name,extractType:'ExtractText',selectorKind:'css',useRelative:!page,relativeSelector:page?'':f.selector,absSelector:page?f.selector:config.list+' '+f.selector,cleaners:f.cleaners,...(f.missing===undefined?{}:{allowDefault:true,defaultValue:f.missing})};n.extract.fields.push(next)
  }else if(f.kind==='href'){
   n.extract.fields.push({id,name:f.name,extractType:'ExtractHref',selectorKind:'css',useRelative:true,relativeSelector:f.selector,absSelector:config.list+' '+f.selector,cleaners:[]})
  }else if(f.kind==='fixed'){
   n.extract.fields.push({id,name:f.name,extractType:'GenerateFixedValue',selectorKind:'css',useRelative:false,relativeSelector:'',absSelector:'',cleaners:[],fixedValue:f.literal})
  }else{
   const extractType=f.kind==='page-url'?'ExtractPageURL':f.kind==='page-title'?'ExtractPageTitle':'GenerateCurrentDateTime'
   n.extract.fields.push({id,name:f.name,extractType,selectorKind:'css',useRelative:false,relativeSelector:'',absSelector:'',cleaners:[]})
  }
 }
 projectOrdinary(d);return {doc:d,config,boundRows:rows.length}
}
export async function saveLocalFieldConfig(raw:string,host?:(cmd:string,args?:Record<string,unknown>)=>Promise<unknown>){
 const v=parseLocalFieldConfig(raw),text=JSON.stringify(v,null,2)
 if(host){const r=await host('export_local_field_config',{content:text,confirmed:true});if(r==null)return false;if(typeof r!=='string'||!r.trim())throw Error('未收到本地保存回执。');return true}
 const href=URL.createObjectURL(new Blob([text],{type:'application/json'})),a=document.createElement('a');a.href=href;a.download='本地字段配置.opensilk.json';document.body.appendChild(a);try{a.click()}finally{a.remove();window.setTimeout(()=>URL.revokeObjectURL(href),1000)}return true
}