import {importFields}from'./portable-fields'
import type{FlowTaskRecord}from'./task-library'
import type{ShelfHost}from'./public-template-shelf'
function equal(a:unknown,b:unknown):boolean{if(a===b)return true;if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return false;const x=a as Record<string,unknown>,y=b as Record<string,unknown>;return Object.keys(x).length===Object.keys(y).length&&Object.keys(x).every(k=>Object.hasOwn(y,k)&&equal(x[k],y[k]))}
export async function savePublicTemplateDraft(h:ShelfHost|undefined,task:FlowTaskRecord,raw:string|null,list?:{row:string;rel:string[]}){
 if(!h)throw Error('未连接本机任务库。模板仍保留，未创建任务。')
 const fields=raw?importFields(raw):[];const v=await h('flow_v2_m1_store',{op:'ordinary_template_draft',payload:{id:task.id,name:task.name,group:task.group,urls:task.urls,urlSource:task.urlSource,fields,...(list?{list}:!raw?{urlOnly:true}:{})}}) as {id:string;workflow:unknown;ok:boolean;fields:string[]}
 if(!v||v.ok!==true||v.id!==task.id||!equal(v.fields,fields.map(f=>f.name))||!equal(v.workflow,task.doc))throw Error('普通字段草稿未得到一致的保存回执。可重试，未启动采集。')
}
