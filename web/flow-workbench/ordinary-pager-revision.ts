import {ordinaryPagerLocator} from './ordinary-pager-locator'
import type {WorkflowDocV2} from './dsl'
import {ordinaryAddress,projectOrdinary} from './ordinary-task-projection'
import type {GrantedView} from './ordinary-view-fields'
export type PagerRevision={base:WorkflowDocV2;seal:string;viewSeal:string;view:GrantedView;url:string;owner:string;current:{next:string;target:string;cap:number};initial:number}
const grantedLayout=(v:GrantedView)=>JSON.stringify([v.path,v.list,v.fields,v.next??null,v.pagerPaths??null])
export function beginPagerRevision(d:WorkflowDocV2,urls:readonly string[],url:string,owner:string,v:GrantedView,initial?:number):PagerRevision{
 const p=projectOrdinary(d,urls),a=ordinaryAddress(url),cur=p.pagination
 if(!owner||d.root.url!==url||urls.length!==1||urls[0]!==url||!a||a.pathname!==v.path||p.list!==v.list||!cur?.declaredTarget)throw Error('当前任务不是这个页面已保存的普通声明式翻页，未改动。')
 if(p.fields.some(f=>f.scope==='page'||!v.fields.some(c=>c.selector===f.selector)))throw Error('当前声明不包含原任务的全部字段定位；请先核对字段，不替换翻页。')
 return {base:d,seal:JSON.stringify(d),viewSeal:grantedLayout(v),view:v,url,owner,current:{next:cur.next,target:cur.declaredTarget,cap:cur.maxPages},initial:initial??(v.next?Math.min(cur.maxPages,v.next.selector.startsWith('button.')?5:30):1)}
}
export function revisePager(input:PagerRevision,current:WorkflowDocV2,urls:readonly string[],url:string,owner:string,view:GrantedView|null,cap:number){
 if(current!==input.base||input.seal!==JSON.stringify(current)||input.url!==url||input.owner!==owner||view!==input.view||grantedLayout(view)!==input.viewSeal||urls.length!==1||urls[0]!==url)throw Error('当前任务、页面授权或草稿已变化，未覆盖旧规则。')
 const d=structuredClone(current),p=d.root.children[0];if(!p||p.type!=='loop'||p.loopType!=='FixedItem'||p.children.length!==2)throw Error('翻页结构已变化。')
 const list=p.children[0]!,tail=p.children[1]!;if(tail.type!=='click'||list.type!=='loop'||!Number.isInteger(cap))throw Error('不是可更改的普通翻页。')
 if(cap===1){
  // Disabling pagination must never silently discard a user-defined exit rule, name or non-default terminal settings.
  if(p.ordinaryPageExit||p.name!=='循环翻页'||tail.name!=='点击翻页'||p.id!=='step_loop_page'||tail.id!=='step_click_next'||(tail.ajaxTimeoutSec!==undefined&&tail.ajaxTimeoutSec!==10))throw Error('当前翻页有自定义节点或退出配置，不能用「仅当前页」丢弃它。')
  d.root.children=[list]
 }else{
  if(p.ordinaryApprovedPagerPaths)throw Error('该规则已锁定固定路径；请在本页选择并重新审阅固定路径，或明确仅当前页。')
  const edge=view.next,u=ordinaryAddress(url);if(!u||!edge||typeof edge.target!=='string'||edge.target.length>160||edge.target===u.pathname||ordinaryAddress(u.origin+edge.target)?.pathname!==edge.target||!/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.html$/.test(edge.target)||!/^(?:a|button)\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/.test(edge.selector)||cap<2||cap>(edge.selector.startsWith('button.')?5:30))throw Error('只能采用本次页面声明的控件、路径和有效上限。')
  const sameEdge=p.ordinaryDeclaredTarget===edge.target&&p.locator&&ordinaryPagerLocator(p.locator.kind,p.locator.value,true)===edge.selector
  if(sameEdge&&p.maxIterations===cap)throw Error('翻页规则没有变化。')
  if(!sameEdge){p.locator={kind:'css',value:edge.selector};tail.locator={...p.locator}}
  p.maxIterations=cap;p.ordinaryDeclaredTarget=edge.target
 }
 projectOrdinary(d,urls);return d
}
