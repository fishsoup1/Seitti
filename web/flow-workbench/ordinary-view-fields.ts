import type {WorkflowDocV2,ExtractField} from './dsl-types'
import {applyPaginationToDoc} from './visual-picker-doc'
import {pickedListCSS} from './ordinary-picked-list-xpath'
import {ordinaryAddress,projectOrdinary} from './ordinary-task-projection'
import {sameApprovedPrefix} from './ordinary-approved-pager'
import type {DeclaredDetails} from './ordinary-declared-details'
export type ViewColumn={name:string;selector:string;extract?:'href'}
export type GrantedView={inspectionKey?:string;pageTextSelectors?:string[];rowTextSelectors?:string[];pagerPaths?:string[];detail?:DeclaredDetails;path:string;list:string;fields:ViewColumn[];rows:string[][];next?:{selector:string;target:string;label:string}}
export function setDeclaredPager(current:WorkflowDocV2,urls:readonly string[],url:string,v:GrantedView,cap:number,approvedPaths?:string[]){
 const base=projectOrdinary(current,urls),edge=v.next;if(!edge||current.root.url!==url||urls.length!==1||urls[0]!==url||v.list!==base.list||!Number.isInteger(cap)||cap<2||cap>(edge.selector.startsWith('button.')?5:30))throw Error('先把此来源的普通列表加入草稿；翻页可选 2 至 30 页，加载更多可选 2 至 5 批。')
 if(ordinaryAddress(url)?.pathname!==v.path)throw Error('声明与当前来源不一致。')
 if(approvedPaths!==undefined&&!sameApprovedPrefix(approvedPaths,v.pagerPaths,v.path,edge.target,cap,edge.selector))throw Error('请先审阅发布方声明的完整固定路径。')
 if(base.pagination&&(!base.pagination.declaredTarget||base.pagination.declaredTarget!==edge.target||base.pagination.next!==edge.selector))throw Error('已有不同翻页规则，未覆盖。')
 if(base.pagination?.approvedPaths&&approvedPaths===undefined)throw Error('已锁定固定路径；请在该页重新审阅路径或明确仅采当前页。')
 if(!base.pagination&&[current.root,...current.root.children.flatMap(n=>[n,...('children' in n&&Array.isArray(n.children)?n.children:[])])].some(n=>n.id==='step_click_next'||n.id==='step_loop_page'))throw Error('现有步骤占用分页编号，未更改原流程。')
 const d=applyPaginationToDoc(current,{enabled:true,selector:edge.selector,kind:'css',maxPages:cap,mode:'fixed'}),loop=d.root.children[0];if(loop?.type!=='loop')throw Error('分页容器不完整。')
 loop.ordinaryDeclaredTarget=edge.target;if(approvedPaths!==undefined)loop.ordinaryApprovedPagerPaths=[...approvedPaths];projectOrdinary(d,urls);return d
}
export function withDeclaredLinkField(v:GrantedView):GrantedView{
 const d=v.detail
 if(v.fields.some(f=>f.extract==='href'))return v
 if(!d||!/^a\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/.test(d.selector)||d.targets.length!==v.rows.length||!v.rows.length||v.next)return v
 // Paths are inert strings. No navigation or URL construction.
 if(d.targets.some(t=>typeof t!=='string'||!/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.html$/.test(t)||t.length>160||t===v.path||/password|credential|passwd|username|session|token|secret|account|cookie|authorization|authorisation|api[-_. ]?key|private[-_. ]?key/i.test(t)))return v
 let name=d.name
 if(v.fields.some(f=>f.name===name))name=name+'链接'
 if(name.length>48||v.fields.some(f=>f.name===name||f.selector===d.selector))return v
 return {...v,fields:[...v.fields,{name,selector:d.selector,extract:'href'}],rows:v.rows.map((r,i)=>[...r,d.targets[i]!])}
}
export function appendGrantedFields(current:WorkflowDocV2,urls:readonly string[],url:string,v:GrantedView,indices:readonly number[]){
 v=withDeclaredLinkField(v)
 if(current.root.url!==url||!urls.includes(url)||!v.rows.length||!Array.isArray(indices)||!indices.length||indices.length>6||new Set(indices).size!==indices.length||indices.some(i=>!Number.isInteger(i)||!v.fields[i]))throw Error('所选样本与当前任务来源不一致，未改草稿。')
 const d=structuredClone(current),r=d.root,old=r.children[0]
 if(r.children.length>1)throw Error('已有多个步骤，不能改写原流程。')
 if(!old){let seq=0;const newId=()=>{let i='view_'+ ++seq;if(i===r.id)i='view_'+ ++seq;return i};r.children=[{id:newId(),type:'loop',name:'循环列表',loopType:'VariableItemList',locator:{kind:'css',value:v.list},maxIterations:250,children:[{id:newId(),type:'extract_data',name:'提取文字',useLoopItem:true,fields:[],triggers:[]}]}]}
 let list=r.children[0],reserved:string[]=[]
 if(old){const before=projectOrdinary(d,urls),p=before.pagination
  if(p){if(!p.declaredTarget||!v.next||p.next!==v.next.selector||p.declaredTarget!==v.next.target||old.type!=='loop'||old.loopType!=='FixedItem'||old.children.length!==2)throw Error('现有翻页与当前页面声明不一致，未更改原配置。')
   reserved=[old.id,old.children[1]!.id];list=old.children[0]!
  }
 }
 const x=list?.type==='loop'?list.children[0]:undefined
 if(!list||list.type!=='loop'||list.loopType!=='VariableItemList'||(list.locator?.kind==='css'?list.locator.value:list.locator?.kind==='xpath'?pickedListCSS(list.locator.value):null)!==v.list||list.children.length!==1||x?.type!=='extract_data'||!x.useLoopItem||x.triggers.length||d.settings.dedupFields.length||d.ordinaryViewport)throw Error('已有其他列表、触发器或去重设置；不会替换当前草稿。')
 if(x.fields.some(f=>!['ExtractText','ExtractHref'].includes(f.extractType)||!f.useRelative||f.selectorKind!=='css'||f.cleaners.length||f.allowDefault||!v.fields.some(g=>g.selector===f.relativeSelector&&(g.extract==='href')===(f.extractType==='ExtractHref'))))throw Error('现有字段超出这份本机声明，未更改原配置。')
 const ids=new Set([r.id,list.id,x.id,...reserved,...x.fields.map(f=>f.id)]);let n=0;const added:string[]=[]
 for(const i of indices){const col=v.fields[i]!
  if(x.fields.some(f=>f.relativeSelector===col.selector))continue
  if(x.fields.some(f=>f.name===col.name)||x.fields.length>=12)throw Error('新字段重名或超过 12 列，未覆盖现有字段。')
  let id='view_field_'+ ++n;while(ids.has(id))id='view_field_'+ ++n;ids.add(id)
  const f:ExtractField={id,name:col.name,extractType:col.extract==='href'?'ExtractHref':'ExtractText',selectorKind:'css',useRelative:true,relativeSelector:col.selector,absSelector:v.list+' '+col.selector,cleaners:[]};x.fields.push(f);added.push(f.name)
 }
 if(!added.length)throw Error('所选字段已在草稿中，没有重复添加。')
 const projection=projectOrdinary(d,urls),map=x.fields.map(f=>v.fields.findIndex(g=>g.selector===f.relativeSelector)),rows=v.rows.slice(0,projection.maxRowsPerPage).map(row=>map.map(i=>row[i]!))
 return {doc:d,rows,added,step:x.id}
}
