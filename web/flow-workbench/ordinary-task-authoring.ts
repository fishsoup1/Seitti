import {reviewDeclared} from './declared-list-recognition'
import {blankWorkflowDoc,type WorkflowDocV2} from './dsl'
import {projectOrdinary,ordinaryAddress,ordinaryNextCSS} from './ordinary-task-projection'
import type {StagedLists,ReviewedList} from './list-choice'
import {applyPaginationToDoc} from './visual-picker-doc'
export function inspectOrdinaryNext(sample:{html:string;url:string},selector:string):{ok:boolean;text:string;path:string;message:string}{
 const bad=(message:string)=>({ok:false,text:'',path:'',message})
 if(!ordinaryAddress(sample.url)||!ordinaryNextCSS(selector))return bad('请输入普通 CSS 定位，例如 a.next。')
 try{
  const t=document.createElement('template');t.innerHTML=sample.html;const d=document.implementation.createHTMLDocument('');d.body.replaceChildren(t.content.cloneNode(true));const hits=d.querySelectorAll(selector)
  if(hits.length!==1)return bad(hits.length?'命中 '+hits.length+' 处，无法确认唯一下一页。':'没有匹配的元素。')
  const a=hits[0]!;if(a.localName!=='a')return bad('匹配的不是静态链接。')
  if(a.hasAttribute('disabled')||a.getAttribute('aria-disabled')?.toLowerCase()==='true')return bad('该链接已禁用，不会继续翻页。')
  const href=a.getAttribute('href')||'',u=new URL(sample.url),literal=href.startsWith(u.origin+'/')?href.slice(u.origin.length):href
  if(!/^\/?(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+[.]html$/.test(literal))return bad('不是同一发布方的普通静态页面。')
  const url=new URL(href,sample.url);if(!ordinaryAddress(url.href)||url.origin!==u.origin||url.href===sample.url)return bad('链接未指向同一发布方的新页面。')
  return {ok:true,path:url.pathname,text:(a.textContent||'').trim().slice(0,80),message:'唯一匹配；正式运行仍须核对发布方授权'}
 }catch{return bad('未能检查这个定位。')}
}
export function ordinaryNextSelector(sample:{html:string;url:string},xpath:string|null):string|null{
 if(!xpath||!ordinaryAddress(sample.url))return null
 try{
  const t=document.createElement('template');t.innerHTML=sample.html;const doc=document.implementation.createHTMLDocument('');doc.body.replaceChildren(t.content.cloneNode(true))
  const hits=doc.evaluate(xpath,doc,null,XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,null);if(hits.snapshotLength!==1)return null
  const a=hits.snapshotItem(0) as Element|null;if(!a||a.localName!=='a'||a.hasAttribute('disabled')||a.getAttribute('aria-disabled')==='true')return null
  const dest=new URL(a.getAttribute('href')||'',sample.url);if(!ordinaryAddress(dest.href)||dest.origin!==new URL(sample.url).origin||dest.href===sample.url)return null
  const candidates:string[]=[];if((a.getAttribute('rel')||'').toLowerCase().split(/\s+/).includes('next'))candidates.push('a[rel~="next"]')
  if(/^[a-zA-Z_][a-zA-Z_0-9-]{0,32}$/.test(a.id))candidates.push('a#'+a.id)
  for(const cl of a.classList)if(/^(?:next|next-page|page-next|pager-next|pagination-next)$/i.test(cl))candidates.push('a.'+cl)
  return candidates.find(s=>doc.querySelectorAll(s).length===1&&doc.querySelector(s)===a&&inspectOrdinaryNext(sample,s).ok)??null
 }catch{return null}
}
export function limitOrdinaryChoice(value:ReviewedList,selector:string|null,max:number):ReviewedList{
 if(max===1)return value
 if(!selector||!Number.isInteger(max)||max<2||max>30)throw Error('未确认普通下一页链接或页数。')
 const d=applyPaginationToDoc(value.doc,{enabled:true,selector,kind:'css',maxPages:max,mode:'fixed'});projectOrdinary(d);return {...value,doc:d}
}
export function ordinaryChoice(stage:StagedLists,index:number):{value:ReviewedList|null;excluded:string[];reason:string}{
 if(stage.declared&&stage.choices[index]?.id==='declared-list'){try{return {value:index===0?reviewDeclared(stage):null,excluded:[],reason:''}}catch(e){return {value:null,excluded:[],reason:e instanceof Error?e.message:'声明不可用。'}}}
 const chosen=stage.choices[index]
 if(!chosen||!ordinaryAddress(stage.sample.url)||stage.sample.url!==stage.base.root.url)return {value:null,excluded:[],reason:''}
 if(stage.base.root.children.length||stage.base.settings.dedupFields.length)return {value:null,excluded:[],reason:'已有规则时不自动改为普通流程；可从新的空白任务建立。'}
 const plain=chosen.fields.filter(f=>f.extractType==='ExtractText'),excluded=chosen.fields.filter(f=>f.extractType!=='ExtractText').map(f=>f.name)
 try{
  const doc:WorkflowDocV2=blankWorkflowDoc(stage.base.name,stage.sample.url);doc.enginePolicy=stage.base.enginePolicy;doc.settings.timeoutSec=stage.base.settings.timeoutSec;doc.root.timeoutSec=stage.base.root.timeoutSec??doc.settings.timeoutSec
  doc.root.children=[{id:'ordinary_listing',type:'loop',name:'循环列表',loopType:'VariableItemList',maxIterations:250,locator:{kind:'css',value:chosen.listCss},children:[{id:'ordinary_fields',type:'extract_data',name:'提取列表数据',useLoopItem:true,triggers:[],fields:plain.map((f,i)=>({id:'ordinary_text_'+(i+1),name:f.name,extractType:'ExtractText',selectorKind:'css',useRelative:true,relativeSelector:f.relativeCss,absSelector:'',cleaners:[{type:'Trim'}]}))}]}]
  const spec=projectOrdinary(doc);const t=document.createElement('template');t.innerHTML=stage.sample.html;const inert=document.implementation.createHTMLDocument('');inert.body.replaceChildren(t.content.cloneNode(true))
  if(inert.querySelector('form,iframe,frame,input[type="password"],meta[http-equiv="refresh"]'))throw Error('当前样本不是支持的普通静态文字页。')
  const items=Array.from(inert.querySelectorAll(spec.list));if(!items.length||items.length>250)throw Error('列表为空或超过本机普通样本上限。')
  const rows=items.slice(0,spec.maxRowsPerPage).map(el=>Object.fromEntries(spec.fields.map(f=>{
   const a=el.querySelectorAll(f.selector);if(a.length!==1||!a[0]!.matches('a,article,section,li,tr,td,p,div,span,h1,h2,h3,h4,h5,h6,strong,time'))throw Error('存在不唯一或不支持的字段，请重新选择列表。')
   const text=a[0]!.cloneNode(true) as Element;text.querySelectorAll('script,style,template').forEach(n=>n.remove());const v=(text.textContent||'').trim().replace(/\s+/g,' ');if(v.length>4096)throw Error('字段超过文字长度上限。');return [f.name,v]
  })))
  return {value:{doc,sample:stage.sample,columns:spec.fields.map(f=>f.name),rows},excluded,reason:''}
 }catch(e){return {value:null,excluded,reason:e instanceof Error?e.message:'此候选不能安全转为固定文字规则。'}}
}
