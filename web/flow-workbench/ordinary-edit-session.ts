// Per-task, per-window recovery for ordinary public JSON schema drafts only. Never accepts page samples, headers, results, or a full task.
import type {FlowTaskRecord} from './task-library'
import {isPlainJsonBase,ordinaryJsonAddress,type PublicJsonField} from './ordinary-json-rule'
export type JsonEditForm={path:string;fields:PublicJsonField[]}
const prefix='opensilk.cleaned-json-edit.v1:',deny=/password|credential|cookie|session|token|secret|authori[sz]ation|api.?key|private.?key|验证码|密码|密钥|凭据/i
const keys=(o:unknown,ks:string[])=>!!o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===ks.length&&ks.every(k=>Object.hasOwn(o as object,k))
const plain=(s:unknown,n:number,path=false):s is string=>typeof s==='string'&&s.length<=n&&!deny.test(s)&&!(s.split('/').some(x=>['constructor','prototype','__proto__'].includes(x.toLowerCase())))&&(path?/^[A-Za-z0-9_\u4e00-\u9fff/-]*$/:/^[ A-Za-z0-9_\u4e00-\u9fff-]*$/).test(s)
function valid(v:unknown):v is JsonEditForm{const a=v as JsonEditForm;return keys(a,['path','fields'])&&plain(a.path,180,true)&&Array.isArray(a.fields)&&a.fields.length>=1&&a.fields.length<=12&&a.fields.every(f=>keys(f,['name','path'])&&plain(f.name,48)&&plain(f.path,180,true))}
export function baseline(t:FlowTaskRecord):JsonEditForm{return{path:t.doc.root.jsonApi?.itemsPath??'',fields:t.doc.root.jsonApi?.publicFields?.map(({name,path})=>({name,path}))??[{name:'',path:''}]}}
const stamp=(x:unknown)=>typeof x==='string'&&/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})?$/.test(x)
function identity(t:FlowTaskRecord){
 const u=ordinaryJsonAddress(t.doc.root.url);if(!u||!isPlainJsonBase(t.doc))return null;const b=baseline(t);if(!valid(b)||!/^[a-zA-Z0-9_-]{1,96}$/.test(t.id)||!stamp(t.createdAt)||!stamp(t.updatedAt)||!Array.isArray(t.urls)||t.urls.length>30||t.urls.some(x=>ordinaryJsonAddress(x)?.origin!==u.origin))return null
 return{key:prefix+t.id,identity:JSON.stringify([t.id,t.createdAt,t.doc.root.url,t.urls]),version:JSON.stringify([t.updatedAt,b])}
}
export function forgetEdit(t:FlowTaskRecord){try{const i=identity(t);if(i)sessionStorage.removeItem(i.key)}catch{/* ordinary task storage may be unavailable */}}
export function writeEdit(t:FlowTaskRecord,form:JsonEditForm):boolean{
 try{const i=identity(t);if(!i)return false;if(!valid(form)){forgetEdit(t);return false}
 if(JSON.stringify(form)===JSON.stringify(baseline(t))){forgetEdit(t);return true}
 const entry=JSON.stringify({identity:i.identity,version:i.version,form});if(entry.length>24576){forgetEdit(t);return false}sessionStorage.setItem(i.key,entry);return true}catch{return false}
}
export function readEdit(t:FlowTaskRecord):{form:JsonEditForm;conflict:JsonEditForm|null}{
 const base=baseline(t),none={form:base,conflict:null};try{const i=identity(t);if(!i)return none;const raw=sessionStorage.getItem(i.key);if(!raw)return none
 if(raw.length>24576){forgetEdit(t);return none}const v=JSON.parse(raw);if(!keys(v,['identity','version','form'])||v.identity!==i.identity||typeof v.version!=='string'||!valid(v.form)||JSON.stringify(base)===JSON.stringify(v.form)){forgetEdit(t);return none}
 return v.version===i.version?{form:v.form,conflict:null}:{form:base,conflict:v.form}
 }catch{forgetEdit(t);return none}
}
