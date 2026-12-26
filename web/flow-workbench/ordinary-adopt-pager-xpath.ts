import type {WorkflowDocV2} from './dsl'
import type {ElementCursor} from './ordinary-element-facts'
import type {GrantedView} from './ordinary-view-fields'
import {pickedPagerXPath} from './ordinary-picked-pager-xpath'
import {projectOrdinary,ordinaryAddress} from './ordinary-task-projection'
export function adoptDeclaredPagerXPath(d:WorkflowDocV2,urls:readonly string[],view:GrantedView,c:ElementCursor):WorkflowDocV2 {
 const before=projectOrdinary(d,urls),old=before.pagination,a=ordinaryAddress(d.root.url),edge=view.next,p=d.root.children[0]
 if(!a||urls.length!==1||urls[0]!==d.root.url||view.path!==a.pathname||!view.inspectionKey||c.revision!==view.inspectionKey||c.index!==0||c.role!=='next'||!edge||c.selector!==edge.selector||!old?.declaredTarget||old.declaredTarget!==edge.target||old.next!==edge.selector||before.list!==view.list||!p||p.type!=='loop'||p.loopType!=='FixedItem')throw Error('当前声明式翻页与已核对页面不一致，未改草稿。')
 if(before.fields.some(f=>f.scope==='page'||!view.fields.some(col=>col.selector===f.selector)))throw Error('当前页面不包含已有字段，未改翻页。')
 const xpath=pickedPagerXPath(edge.selector)
 if(!xpath||p.children[1]?.type!=='click')throw Error('不能采用不明确的翻页控件。')
 const next=structuredClone(d),n=next.root.children[0]
 if(!n||n.type!=='loop'||n.children[1]?.type!=='click')throw Error('翻页结构已变化。')
 n.locator={kind:'xpath',value:xpath};n.children[1].locator={...n.locator}
 if(JSON.stringify(projectOrdinary(next,urls))!==JSON.stringify(before))throw Error('定位与原授权范围不等价，未改草稿。')
 return next
}
