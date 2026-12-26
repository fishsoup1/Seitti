import type {ExtractDataNode} from './dsl-types'
import {ordinaryAddress} from './ordinary-task-projection'
import {staticLocator} from './ordinary-static-locator'
export const localDetailContext=(v:string):boolean=>{try{return ['localhost','127.0.0.1','[::1]'].includes(new URL(v).hostname)}catch{return false}}
export function detailTarget(v:string,base:string):string|null{
 const home=ordinaryAddress(base)
 if(!home||!v||v!==v.trim()||v.length>350||!(/^(?:http:\/\/127\.0\.0\.1:[0-9]{5})?\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.html$/.test(v)||/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.html$/.test(v)))return null
 try{const t=ordinaryAddress(new URL(v,home).href);return t&&t.origin===home.origin&&t.href!==home.href?t.href:null}catch{return null}
}
export function detailInput(base:string,url:string,siteId:string,rule:ExtractDataNode){
 const home=ordinaryAddress(base),to=detailTarget(url,base)
 if(!home||!to||!/^[A-Za-z0-9_-]{3,64}$/.test(siteId))throw Error('请填写有效的本机发布方编号。')
 if(!rule.fields?.length||rule.fields.length>6)throw Error('单条详情可预览 1 至 6 个明确的公开文字字段。')
 const fields=rule.fields.map(f=>{
  const safeKeys=['id','name','extractType','selectorKind','useRelative','relativeSelector','absSelector','cleaners']
  if(Object.entries(f).some(([k,v])=>v!==undefined&&!safeKeys.includes(k))||!Array.isArray(f.cleaners)||f.cleaners.length||f.useRelative!==false||f.relativeSelector||!['css','xpath'].includes(f.selectorKind))throw Error('详情样本仅支持未配置清洗或备用定位的整页文字字段；请先在字段中调整。')
  const selector=f.extractType==='ExtractPageTitle'?'title':f.extractType==='ExtractText'?staticLocator(f.selectorKind,f.absSelector,'page'):null
  if(!selector||selector!=='title'&&!/^(?:h[1-6]|p|strong|span|time)(?:[.#][A-Za-z_][A-Za-z0-9_-]{0,32}|\[(?:id|class)="[A-Za-z_][A-Za-z0-9_-]{0,32}"\])$/.test(selector))throw Error('请使用页面标题，或具有明确类名或 ID 的单个公开文字标签。')
  if(!f.name||f.name.length>48||f.name.trim()!==f.name||/[\u0000-\u001f\u007f]/.test(f.name)||/password|credential|cookie|sessionid|token|secret|验证码|密码|密钥/i.test(f.name+' '+selector)||['prototype','constructor','__proto__'].includes(f.name))throw Error('详情字段名称无效。')
  return{name:f.name,selector}
 });if(new Set(fields.map(f=>f.name)).size!==fields.length)throw Error('请先区分同名详情字段。')
 return{origin:home.origin,sourcePath:home.pathname,targetPath:new URL(to).pathname,siteId,fields}
}
export function detailOutput(v:unknown,fields:{name:string}[]){
 const a=v as {columns?:unknown,values?:Record<string,unknown>},keys=fields.map(f=>f.name)
 if(!a||typeof a!=='object'||Object.keys(a).length!==2||!Array.isArray(a.columns)||a.columns.length!==keys.length||!a.values||Array.isArray(a.values)||typeof a.values!=='object'||Object.keys(a.values).length!==keys.length)throw Error('返回的字段与本次选择不一致，未显示。')
 const cols=a.columns as unknown[],vals=a.values
 if(keys.some((k,i)=>cols[i]!==k||!Object.hasOwn(vals,k)||typeof vals[k]!=='string'||(vals[k] as string).length>2048))throw Error('返回的字段与本次选择不一致，未显示。')
 return{columns:keys,values:Object.fromEntries(keys.map(k=>[k,vals[k] as string]))}
}
export function publicDetailError(e:unknown){const k=e instanceof Error?e.message:String(e);const messages:Record<string,string>={
 'detail-link-not-granted':'发布方未授权这条来源与详情之间的关联。','page-fields-not-granted':'发布方未授权本条所选字段。','disallowed-by-publisher':'发布方不允许读取此页。','publisher-grant-mismatch':'发布方编号或页面清单不匹配。','permission':'站点拒绝读取，已停止。','authentication':'页面要求登录，已停止。','rate-limit':'站点要求限流，已停止。','redirect':'页面要求跳转，未跟随。','detail-field-not-single-plain-text':'字段未唯一命中纯文本，请核对定位。','detail-not-static':'此页不是受支持的静态详情。','ordinary-state-unconfirmed':'页面未声明可公开读取。','detail-field-size-limit':'字段超过单条预览上限。'}
 return messages[k]||'未能读取本条公开详情，不会尝试其他读取方式。'
}
