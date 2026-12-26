import type {FlowSample,WorkflowDocV2} from './dsl'
import type {StagedLists,ReviewedList} from './list-choice'
import {appendGrantedFields,setDeclaredPager,type GrantedView} from './ordinary-view-fields'

// Only retain the native, verified public view while recognition is open. No links or active
// markup are put back into the inert sample. Applying a candidate never opens a target.
export function declaredList(base:WorkflowDocV2,sample:FlowSample,view:GrantedView|null,urls:readonly string[]):StagedLists|null{
 if(!view?.next||!view.rows.length||base.root.children.length||base.settings.dedupFields.length||urls.length!==1||urls[0]!==sample.url||base.root.url!==sample.url||new URL(sample.url).pathname!==view.path)return null
 return {base,sample,declared:{view,urls:[...urls]},choices:[{id:'declared-list',title:'页面公开列表',breadcrumb:'',itemCount:view.rows.length,listXPath:'',listCss:view.list,fields:view.fields.map((f,i)=>({name:f.name,relativeCss:f.selector,extractType:'ExtractText',relativeXPath:'',sampleText:view.rows[0]?.[i]||''})),paginationKind:'none',paginationXPath:null,paginationCandidates:[],scrollHint:'Static'}]}
}
export function reviewDeclared(s:StagedLists):ReviewedList{
 const d=s.declared;if(!d)throw Error('没有受确认的页面声明。')
 const v=d.view,a=appendGrantedFields(s.base,d.urls,s.sample.url,v,v.fields.map((_,i)=>i))
 const columns=v.fields.map(f=>f.name),rows=a.rows.map(row=>Object.fromEntries(columns.map((k,i)=>[k,row[i]!])));
 return {doc:a.doc,sample:s.sample,columns,rows}
}
export function scopeDeclared(s:StagedLists,v:ReviewedList,cap:number):ReviewedList{
 if(cap===1)return v
 if(!s.declared||s.sample!==v.sample)throw Error('页面已变化，请重新识别。')
 return {...v,doc:setDeclaredPager(v.doc,s.declared.urls,s.sample.url,s.declared.view,cap)}
}
