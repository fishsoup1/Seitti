// Retain declarative settings, never a WebView, page, collected value, login state, or running task.
import type {WorkflowDocV2} from './dsl-types'
import type {FlowTaskRecord} from './task-library'
import {ordinaryAddress,projectOrdinary} from './ordinary-task-projection'
import {staticLocator} from './ordinary-static-locator'
type Focus='open'|'list'|'extract'
export type HtmlEdit={doc:WorkflowDocV2;focus:Focus;tab:'basic'|'advanced'|'retry'}
const pfx='opensilk.plain-html-edit.v1:',secret=/password|credential|cookie|sessionid|token|secret|authori[sz]ation|api.?key|private.?key|密码|密钥|凭据|验证码/i
const label=(x:unknown):x is string=>typeof x==='string'&&x.length>=1&&x.length<=80&&/^[ A-Za-z0-9_\u3400-\u9fff·()（）.／/-]+$/.test(x)&&!secret.test(x)
const stamp=(x:unknown)=>typeof x==='string'&&/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})?$/.test(x)
const id=(x:unknown):x is string=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,96}$/.test(x)&&!secret.test(x)
function eligible(d:WorkflowDocV2,urls:string[]):boolean{
 try{
 if(!ordinaryAddress(d?.root?.url)||d.ordinaryViewport||d.localPreviewDedup||!['auto','scrapy','playwright'].includes(d.enginePolicy)||!label(d.name)||typeof d.settings.disableImages!=='boolean'||!Number.isFinite(d.settings.timeoutSec))return false
 const r=d.root,l=r.children[0],x=l?.type==='loop'?l.children[0]:null
 if(!ordinaryAddress(r.url)||!id(r.id)||!label(r.name)||r.blockPopup!==undefined&&typeof r.blockPopup!=='boolean'||r.timeoutSec!==undefined&&typeof r.timeoutSec!=='number'||!l||l.type!=='loop'||l.loopType!=='VariableItemList'||l.children.length!==1||!id(l.id)||!label(l.name)||x?.type!=='extract_data'||!id(x.id)||!label(x.name)||x.triggers.length||!Array.isArray(x.fields)||!x.fields.length||x.fields.some(f=>f.extractType!=='ExtractText'||!Array.isArray(f.cleaners)||f.cleaners.length))return false
 projectOrdinary(d,urls);const raw=JSON.stringify(d);if(raw.length>24576||secret.test(raw))return false
 const ids=[r.id,l.id,x.id,...x.fields.map(f=>f.id)];if(new Set(ids).size!==ids.length)return false
 return x.fields.every(f=>id(f.id)&&label(f.name)&&f.cleaners.length===0&&f.extractType==='ExtractText'&&[f.absSelector,f.relativeSelector].every(s=>typeof s==='string'&&(s===''||!!staticLocator(f.selectorKind,s,'row')||!!staticLocator(f.selectorKind,s,'page'))))
 }catch{return false}
}
function data(t:FlowTaskRecord){
 if(!id(t.id)||!stamp(t.createdAt)||!stamp(t.updatedAt)||!Array.isArray(t.urls)||t.urls.some(u=>typeof u!=='string'||u.length>220)||!eligible(t.doc,t.urls))return null
 return{key:pfx+t.id,source:JSON.stringify([t.createdAt,t.doc.root.url,t.urls]),version:JSON.stringify([t.updatedAt,t.doc])}
}
export function htmlEligible(t:FlowTaskRecord){return Boolean(data(t))}
export function forgetHtml(t:FlowTaskRecord){if(id(t.id))try{sessionStorage.removeItem(pfx+t.id)}catch{/* no backing store */}}
function valid(x:HtmlEdit,t:FlowTaskRecord){return x&&Object.keys(x).length===3&&['open','list','extract'].includes(x.focus)&&['basic','advanced','retry'].includes(x.tab)&&x.doc?.root?.url===t.doc.root.url&&eligible(x.doc,t.urls)}
export function writeHtml(t:FlowTaskRecord,next:HtmlEdit):boolean{
 try{const k=data(t);if(!k||!valid(next,t))return false;const raw=JSON.stringify({source:k.source,version:k.version,edit:next});if(raw.length>65536)return false;sessionStorage.setItem(k.key,raw);return true}catch{return false}
}
export function readHtml(t:FlowTaskRecord):{edit:HtmlEdit;conflict:boolean}|null{
 try{const k=data(t);if(!k)return null;const raw=sessionStorage.getItem(k.key);if(!raw)return null;if(raw.length>65536){forgetHtml(t);return null}const v=JSON.parse(raw);if(!v||Object.keys(v).length!==3||v.source!==k.source||typeof v.version!=='string'||!valid(v.edit,t)||JSON.stringify(v.edit.doc)===JSON.stringify(t.doc)){forgetHtml(t);return null}
 return{edit:v.edit,conflict:k.version!==v.version}
 }catch{forgetHtml(t);return null}
}
