import {ordinaryAddress} from './ordinary-task-projection'
import {checkFields} from './parent-detail-join'
import type{BatchItem,BatchRecord}from './ordinary-detail-batch'
import type{GrantedView}from './ordinary-view-fields'
export type DeclaredDetails={name:string;selector:string;targets:string[];fields:{target:string;selectors:string[]}[]}
export type DetailReadSpec={origin:string;sourcePath:string;targetPath:string;siteId:string;fields:{name:string;selector:string}[]}
export type DetailChoice={selector:string;name:string}
export type DetailPlan={items:BatchItem<DetailReadSpec>[];fields:DetailChoice[]}
const secret=/password|passwd|credential|username|account|cookie|session|token|secret|authori[sz]ation|api[-_. ]?key|private[-_. ]?key|密码|账号|帐号|账户|密钥|凭据|口令|验证码/i
const full=(re:RegExp,v:unknown):v is string=>typeof v==='string'&&re.exec(v)?.[0]===v
const obj=(a:unknown):a is Record<string,unknown>=>!!a&&typeof a==='object'&&!Array.isArray(a)
const keys=(a:unknown,k:readonly string[]):a is Record<string,unknown>=>obj(a)&&Reflect.ownKeys(a).length===k.length&&k.every(x=>Object.hasOwn(a,x))
const path=(v:unknown):v is string=>full(/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.html$/,v)&&v.length<=160
const selector=(v:unknown):v is string=>full(/^(?:title|(?:h[1-6]|p|span|strong|time)[.#][A-Za-z_][A-Za-z0-9_-]{0,32})$/,v)&&!secret.test(v)
const safeName=(v:unknown,max=48):v is string=>full(/^[A-Za-z0-9\u3400-\u9fff _.-]+$/,v)&&v.length>=1&&v.length<=max&&v.trim()===v&&!secret.test(v)&&!['constructor','prototype','__proto__'].includes(v.toLowerCase())&&!Object.hasOwn(Object.prototype,v)
export function readDeclaredDetails(raw:unknown,parent:string,count:number):DeclaredDetails|null{
 if(!path(parent)||!Number.isInteger(count)||count<1||count>120||!keys(raw,['name','selector','targets','fields'])||!safeName(raw.name,40)||!full(/^a\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/,raw.selector)||secret.test(raw.selector)||!Array.isArray(raw.targets)||raw.targets.length!==count||!raw.targets.every(t=>path(t)&&t!==parent)||!Array.isArray(raw.fields))return null
 const targets=raw.targets.slice() as string[],unique=[...new Set(targets)]
 if(unique.length>64||raw.fields.length!==unique.length)return null
 const fields:DeclaredDetails['fields']=[]
 for(let i=0;i<unique.length;i++){const f=raw.fields[i];if(!keys(f,['target','selectors'])||f.target!==unique[i]||!Array.isArray(f.selectors)||f.selectors.length<1||f.selectors.length>6||!f.selectors.every(selector)||new Set(f.selectors).size!==f.selectors.length)return null;fields.push({target:unique[i]!,selectors:f.selectors.slice() as string[]})}
 return {name:raw.name,selector:raw.selector,targets,fields}
}
export function detailSelectors(view:GrantedView,indices:readonly number[]):string[]{
 if(!view.detail||!indices.length)return []
 const groups=indices.map(i=>view.detail!.fields.find(f=>f.target===view.detail!.targets[i])?.selectors??[])
 return groups[0]!.filter(s=>groups.every(g=>g.includes(s)))
}
const fail=(s:string):never=>{throw Error(s)}
export function buildDetailPlan(view:GrantedView,url:string,siteId:string,indices:readonly number[],choices:readonly DetailChoice[]):DetailPlan{
 const addr=ordinaryAddress(url),detail=readDeclaredDetails(view.detail,view.path,view.rows.length)
 if(!addr||addr.pathname!==view.path||!detail||!full(/^[A-Za-z0-9_-]{3,64}$/,siteId))return fail('当前本机静态来源或发布方未确认。')
 if(!indices.length||indices.length>8||new Set(indices).size!==indices.length||indices.some(i=>!Number.isSafeInteger(i)||i<0||i>=view.rows.length))return fail('请明确选择 1–8 条当前列表记录。')
 const ordered=[...indices].sort((a,b)=>a-b),targets=ordered.map(i=>detail.targets[i]!)
 if(new Set(targets).size!==targets.length)return fail('所选记录含相同详情地址，请仅选择其中一条。')
 const permitted=detailSelectors({...view,detail},ordered)
 if(!choices.length||choices.length>6||choices.some(f=>!safeName(f.name)||!permitted.includes(f.selector))||new Set(choices.map(f=>f.name)).size!==choices.length||new Set(choices.map(f=>f.selector)).size!==choices.length)return fail('请选择这些详情共同授权的公开字段，字段名称不可重复。')
 checkFields(view.fields.map(f=>f.name))
 const fields=choices.map(f=>({name:f.name,selector:f.selector}))
 const items=ordered.map((rowIndex,i)=>({rowIndex,target:targets[i]!,spec:{origin:addr.origin,sourcePath:addr.pathname,targetPath:targets[i]!,siteId,fields:fields.map(f=>({...f}))}}))
 return {items,fields}
}
const labels:Record<BatchRecord['state'],string>={pending:'待读取',reading:'读取中',done:'已读取',failed:'读取失败','not-read':'未读取'}
export function detailBatchResult(view:GrantedView,plan:DetailPlan,records:readonly BatchRecord[]){
 if(records.length!==plan.items.length||!view.detail)throw Error('本次详情回执不完整。')
 const parents=view.fields.map(f=>f.name);checkFields(parents);const detailNames=plan.fields.map(f=>f.name);checkFields(detailNames)
 const used=new Set(parents);function fresh(s:string){let out=s,i=2;while(used.has(out))out=s+' ('+(i++)+')';used.add(out);return out}
 const detailCols=detailNames.map(k=>fresh('详情·'+k)),ord=fresh('详情来源行号'),target=fresh('详情路径'),status=fresh('详情状态'),reason=fresh('详情说明')
 const columns=[...parents,...detailCols,ord,target,status,reason]
 let completed=0
 const rows=records.map((r,i)=>{
  const item=plan.items[i]!;if(r.rowIndex!==item.rowIndex||r.target!==item.target||view.detail!.targets[r.rowIndex]!==r.target||!view.rows[r.rowIndex]||!Object.hasOwn(labels,r.state))throw Error('本次详情记录与所选父行不一致。')
  if(r.state==='done'){if(!r.values||Object.keys(r.values).length!==detailNames.length||detailNames.some(k=>!Object.hasOwn(r.values!,k)||typeof r.values![k]!=='string'))throw Error('详情字段回执不一致。');completed++}
  return Object.fromEntries([...parents.map((k,j)=>[k,view.rows[r.rowIndex]![j]??'']),...detailNames.map((k,j)=>[detailCols[j]!,r.state==='done'?r.values![k]:'']),[ord,String(r.rowIndex+1)],[target,r.target],[status,labels[r.state]],[reason,r.state==='failed'?(r.error??'未能读取'):'']])
 })
 return {columns,rows,completed}
}
