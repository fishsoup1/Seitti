// In-memory editing only. The clipboard is private to the current task. No system clipboard or execution.
import {ordinaryAddress,ordinaryCleaners} from './ordinary-task-projection'
import {ordinaryPagerLocator} from './ordinary-pager-locator'
import {validApprovedPagerPaths} from './ordinary-approved-pager'
import {pickedPagerCSS,pickedPagerXPath} from './ordinary-picked-pager-xpath'
import {staticLocator} from './ordinary-static-locator'
import {cloneNodeWithFreshIds,type ActionNode,type ExtractField,type WorkflowDocV2} from './dsl'
type Slot={node:ActionNode;parent:ActionNode|null}
const keys=(v:unknown,items:string)=>!!v&&typeof v==='object'&&!Array.isArray(v)&&Object.entries(v).every(([k,val])=>val===undefined||items.split(' ').includes(k))
const text=(v:unknown,max:number)=>typeof v==='string'&&v.length<=max
const sel=(v:unknown)=>v==='xpath'||v==='css'
export function copyableOrdinaryField(f:ExtractField){return keys(f,'id name extractType selectorKind useRelative relativeSelector absSelector attributeName fixedValue cleaners')&&text(f.name,120)&&sel(f.selectorKind)&&text(f.relativeSelector,1200)&&text(f.absSelector,1200)&&['ExtractText','ExtractHref','ExtractPageURL','GenerateFixedValue','ExtractMultiLineMerge'].includes(f.extractType)&&Array.isArray(f.cleaners)&&f.cleaners.length<=16&&f.cleaners.every(c=>keys(c,'type')&&['Trim','HtmlDecode'].includes(c.type))}
// Only already-configured inert text ops, inside this editor. Not used by tree copying or public file export.
export function ordinaryDuplicateName(name:string,occupied:readonly string[]){
 const used=new Set(occupied)
 for(let i=1;i<=used.size+1;i++){const tail=i===1?'（副本）':'（副本'+i+'）';let head=''
  for(const char of name.trim()||'字段'){if(head.length+char.length+tail.length>48)break;head+=char}
  const candidate=head+tail;if(!used.has(candidate))return candidate}
 throw Error('无法分配未使用的字段名。')
}
export function localLiteralFieldCopy(f:ExtractField){
 if(f.extractType!=='ExtractText'||f.attributeName||f.fixedValue||!copyableOrdinaryField({...f,cleaners:[]}))return null
 const relative=!!f.useRelative,loc=relative?f.relativeSelector:f.absSelector
 if(!staticLocator(f.selectorKind,loc,relative?'row':'page')||f.absSelector&&!staticLocator(f.selectorKind,f.absSelector,'page')||f.relativeSelector&&!staticLocator(f.selectorKind,f.relativeSelector,'row'))return null
 try{const ops=ordinaryCleaners(f.cleaners);if(!ops.some(x=>x.type==='Replace'||x.type==='AddPrefix'||x.type==='AddSuffix'))return null;return {...f,cleaners:ops} as ExtractField}catch{return null}
}
/** Static selectors/formatting only; generated repair metadata is never transferred. */
export function ordinaryFieldCopySource(f:ExtractField){
 const copy={...f};delete copy.adaptiveHeal;delete copy.fingerprint
 return copyableOrdinaryField(copy)?copy:localLiteralFieldCopy(copy)
}
// Same-task, inert field configuration only; not included in public template export.
export function localOptionalFieldCopy(f:ExtractField,projected:boolean){
 if(!projected||f.extractType!=='ExtractText'||f.useRelative!==true||f.allowDefault!==true||
   (f.defaultValue!=='未提供'&&f.defaultValue!=='—')||!keys(f,'id name extractType selectorKind useRelative relativeSelector absSelector cleaners allowDefault defaultValue'))return null
 const stripped={...f};delete stripped.allowDefault;delete stripped.defaultValue
 const ordinary=ordinaryFieldCopySource(stripped);if(!ordinary)return null
 return {...ordinary,allowDefault:true,defaultValue:f.defaultValue} as ExtractField
}
const ordinaryMetaTypes:readonly string[]=['ExtractPageURL','ExtractPageTitle','GenerateCurrentDateTime','GenerateFixedValue']
const ordinaryMetaKeys=['id','name','extractType','selectorKind','useRelative','relativeSelector','absSelector','cleaners','fixedValue']
const ordinaryMetaNamePattern=/^[A-Za-z0-9\u3400-\u9fff _.\-]+$/
const ordinaryMetaPrivatePattern=/password|credential|passwd|username|session|token|secret|account|cookie|authorization|authorisation|api[-_. ]?key|private[-_. ]?key|密码|账号|帐号|账户|密钥|凭据|口令|验证码/i
const ordinaryMetaReserved=['__proto__','prototype','constructor']
// Same-task ordinary metadata only: exact inert field configuration, never tree copy or public templates.
export function ordinaryMetaFieldCopy(f:ExtractField,projected:boolean){
 if(!projected||!f||typeof f!=='object'||Array.isArray(f)||!Object.keys(f).every(k=>ordinaryMetaKeys.includes(k)))return null
 const type=f.extractType as string
 if(!ordinaryMetaTypes.includes(type))return null
 if(typeof f.id!=='string'||!f.id||f.id.length>180||/[\u0000-\u001f]/.test(f.id))return null
 if(typeof f.name!=='string'||!f.name||f.name.length>48||f.name!==f.name.trim()||!ordinaryMetaNamePattern.test(f.name)||ordinaryMetaPrivatePattern.test(f.name)||ordinaryMetaReserved.includes(f.name.toLowerCase()))return null
 if(f.selectorKind!=='css'||f.useRelative!==false||f.relativeSelector!==''||f.absSelector!==''||!Array.isArray(f.cleaners)||f.cleaners.length!==0)return null
 if(type==='GenerateFixedValue'){
  if(typeof f.fixedValue!=='string'||Array.from(f.fixedValue).length>256||/[\p{Cc}\p{Cs}]/u.test(f.fixedValue))return null
 }else if(f.fixedValue!==undefined)return null
 return structuredClone(f)
}
export function ordinaryMetaDuplicateName(name:string,occupied:readonly string[]){
 const used=new Set(occupied),base=name.trim()||'字段'
 for(let i=1;i<=used.size+2;i++){
  const tail=i===1?' 副本':' 副本'+i;let head=''
  for(const char of base){if(head.length+char.length+tail.length>48)break;head+=char}
  const candidate=head+tail
  if(candidate.length<=48&&candidate===candidate.trim()&&ordinaryMetaNamePattern.test(candidate)&&!ordinaryMetaPrivatePattern.test(candidate)&&!ordinaryMetaReserved.includes(candidate.toLowerCase())&&!used.has(candidate))return candidate
 }
 throw Error('无法分配未使用的字段名。')
}
// Ordinary same-task copy source: legal meta fields only while the whole doc projects; ordinary href copy stays disabled.
export function ordinarySameTaskFieldCopySource(f:ExtractField,projected:boolean){
 const type:string|undefined=f&&typeof f==='object'?(f as ExtractField).extractType:undefined
 if(projected&&typeof type==='string'&&ordinaryMetaTypes.includes(type))return ordinaryMetaFieldCopy(f,true)
 if(projected&&type==='ExtractHref')return null
 return ordinaryFieldCopySource(f)??localOptionalFieldCopy(f,projected)
}
// A local filtering rule with no control flow, network or side effects. Other prior run policies are not copied.
function localDiscards(n:Extract<ActionNode,{type:'extract_data'}>){
 const own=new Set(n.fields.map(f=>f.name))
 if(!Array.isArray(n.triggers)||n.triggers.length>12)return false
 for(const r of n.triggers){
  if(!keys(r,'id name enabled priority action loopLevel groups')||typeof r.id!=='string'||!r.id.length||r.id.length>180||!text(r.name,60)||typeof r.enabled!=='boolean'||!Number.isInteger(r.priority)||Math.abs(r.priority)>10000||r.action!=='NotSave'||r.loopLevel!==0||!Array.isArray(r.groups)||!r.groups.length||r.groups.length>8)return false
  for(const g of r.groups){
   if(!keys(g,'conditions')||!Array.isArray(g.conditions)||!g.conditions.length||g.conditions.length>8)return false
   for(const c of g.conditions){
    if(!keys(c,'field op value cleaners')||!own.has(c.field)||!['StringEqual','StringNotEqual','StringContains','StringNotContains','StringEmpty','StringNotEmpty'].includes(c.op)||!text(c.value,120))return false
    if(c.cleaners!==undefined&&(!Array.isArray(c.cleaners)||c.cleaners.length>4||c.cleaners.some(o=>!keys(o,'type')||!['Trim','HtmlDecode'].includes(o.type))))return false
   }
  }
 }
 return true
}
function transferredField(f:ExtractField){return copyableOrdinaryField(f)||!!localLiteralFieldCopy(f)||!!localOptionalFieldCopy(f,true)}
function pagerNext(kind:unknown,value:unknown,declared:unknown){return ordinaryPagerLocator(kind,value,declared!==undefined)}
function boundExit(p:Extract<ActionNode,{type:'loop'}>){
 const x=p.ordinaryPageExit;if(x===undefined)return true
 if(!keys(x,'fieldId op value')||typeof x.fieldId!=='string'||!['empty','eq','contains'].includes(x.op)||!text(x.value,120))return false
 const count=(n:ActionNode):number=>n.type==='extract_data'?n.fields.filter(f=>f.id===x.fieldId).length:n.type==='loop'?n.children.reduce((s,c)=>s+count(c),0):0
 return p.children.reduce((s,n)=>s+count(n),0)===1
}
function ordinaryPager(d:WorkflowDocV2,p:ActionNode):boolean{
 if(!ordinaryAddress(d.root.url)||d.root.children.length!==1||p!==d.root.children[0]||p.type!=='loop'||p.loopType!=='FixedItem'||p.paginationMode!=='fixed'||!Number.isInteger(p.maxIterations)||p.maxIterations!<2||p.maxIterations!>30||!keys(p,'id type name loopType locator maxIterations paginationMode children ordinaryPageExit ordinaryDeclaredTarget ordinaryApprovedPagerPaths')||!p.locator||!keys(p.locator,'kind value'))return false
 const target=p.ordinaryDeclaredTarget;if(target!==undefined&&(typeof target!=='string'||target.length>160||!/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.html$/.test(target)||target===new URL(d.root.url).pathname||!(p.locator.kind==='css'?pickedPagerXPath(p.locator.value):p.locator.kind==='xpath'?pickedPagerCSS(p.locator.value):null)))return false
 const next=pagerNext(p.locator.kind,p.locator.value,target),a=p.children.at(-1);if(p.ordinaryApprovedPagerPaths!==undefined&&!validApprovedPagerPaths(p.ordinaryApprovedPagerPaths,new URL(d.root.url).pathname,target,p.maxIterations,next))return false
 if(!boundExit(p)||next?.startsWith('button.')&&(p.maxIterations!>5||p.ordinaryPageExit))return false
 return !!next&&p.children.length>=1&&p.children.length<=32&&!!a&&a.type==='click'&&keys(a,'id type name useLoopItem ajaxLoad ajaxTimeoutSec locator')&&a.useLoopItem===true&&!a.ajaxLoad&&!!a.locator&&keys(a.locator,'kind value')&&pagerNext(a.locator.kind,a.locator.value,target)===next&&p.children.slice(0,-1).every(c=>passive(c))
}
function passive(n:ActionNode,depth=0):boolean{
 if(depth>12||!text(n.id,180)||!text(n.name,120))return false
 if(n.type==='loop')return keys(n,'id type name loopType locator maxIterations intervalMs dedupOnScroll waitBeforeSec children')&&n.loopType==='VariableItemList'&&!!n.locator&&keys(n.locator,'kind value')&&sel(n.locator.kind)&&text(n.locator.value,1200)&&n.children.length<=256&&n.children.every(c=>passive(c,depth+1))
 return n.type==='extract_data'&&keys(n,'id type name fields triggers useLoopItem mergeWithParentRow waitBeforeSec')&&!n.mergeWithParentRow&&localDiscards(n)&&n.fields.length>0&&n.fields.length<=64&&n.fields.every(transferredField)&&new Set(n.fields.map(f=>f.name)).size===n.fields.length
}
function idx(doc:WorkflowDocV2){const map=new Map<string,Slot>(),seen=new Set<string>();let count=0
 function put(id:string){if(typeof id!=='string'||!id||id.length>180||/[\u0000-\u001f]/.test(id)||seen.has(id))throw Error('步骤或字段标识重复。');seen.add(id)}
 function scan(n:ActionNode,p:ActionNode|null,depth:number){if(++count>256||depth>12)throw Error('大纲过大或过深。');put(n.id);map.set(n.id,{node:n,parent:p});if(n.type==='extract_data'){for(const f of n.fields)put(f.id);if(localDiscards(n))for(const r of n.triggers)put(r.id)}else if(n.type==='loop'||n.type==='navigate')n.children.forEach(c=>scan(c,n,depth+1));else if(n.type==='condition')n.branches.forEach(b=>b.children.forEach(c=>scan(c,n,depth+1)))}
 scan(doc.root,null,0);return map}
function kids(n:ActionNode|null){if(!n||(n.type!=='loop'&&n.type!=='navigate'))throw Error('目标不是容器。');return n.children}
function src(d:WorkflowDocV2,id:string,m=idx(d)){if(d.root.type!=='navigate'||!keys(d.root,'id type name url timeoutSec blockPopup children waitBeforeSec ordinaryWaitAfterSec useLoopUrl ordinaryPublisherRetry ordinaryUrlVariable')||!(d.root.children.every(n=>passive(n))||d.root.children.length===1&&ordinaryPager(d,d.root.children[0]!)))throw Error('此大纲包含普通可编辑数据以外的步骤。')
 const s=m.get(id);if(!s?.parent||!passive(s.node))throw Error('仅支持普通列表和静态字段；条件只允许基于本步骤字段的本地文字过滤。')
 for(let p:ActionNode|null=s.parent;p&&p!==d.root;p=m.get(p.id)?.parent??null)if((p.type!=='loop'||p.loopType!=='VariableItemList')&&!ordinaryPager(d,p))throw Error('不编辑未知容器或含其他执行动作的翻页步骤。')
 return s}
export const treeEditable=(d:WorkflowDocV2,id:string)=>{try{return !!src(d,id)}catch{return false}}
export type TreeClip={scope:string;root:string;id:string;mode:'copy'|'cut';snapshot:string}
export function prepareTreeClip(d:WorkflowDocV2,scope:string,id:string,mode:TreeClip['mode']):TreeClip{const snapshot=JSON.stringify(src(d,id).node);if(snapshot.length>196608)throw Error('子树过大。');return {scope,root:d.root.id,id,mode,snapshot}}
export type TreeUndo={before:WorkflowDocV2['root'];after:string}
function checkTreeChange(d:WorkflowDocV2,doc:WorkflowDocV2){
 const before=idx(d),after=idx(doc)
 if(ordinaryAddress(d.root.url)){
  let fields=0;for(const slot of after.values()){if(slot.node.type==='extract_data')fields+=slot.node.fields.length;let depth=0;for(let parent=slot.parent;parent;parent=after.get(parent.id)?.parent??null)depth++;if(depth>6)throw Error('超过任务库可保存的六层大纲。')}
  if(after.size>128||fields>128)throw Error('超过任务库可保存的 128 个步骤或字段。')
 }
 for(const {node} of after.values())if(node.type==='loop'&&node.ordinaryPageExit!==undefined&&!boundExit(node))throw Error('这次编辑会移除翻页退出条件引用的字段，请先解除或修改条件。')
 for(const id of Object.keys(d.localScrollReviewPlans??{}))if(before.has(id)&&!after.has(id))throw Error('这次编辑会移除滚动样本设置引用的步骤，请先清除该设置。')
 const preview=d.localPreviewDedup?.fieldIds,formal=d.settings?.dedupFields
 if(!ordinaryAddress(d.root.url)||(!preview?.length&&!formal?.length))return
 const fields=(m:Map<string,Slot>)=>{const ids=new Set<string>(),names=new Set<string>();for(const s of m.values())if(s.node.type==='extract_data')for(const f of s.node.fields){ids.add(f.id);names.add(f.name)};return {ids,names}}
 const old=fields(before),now=fields(after)
 if(preview?.some(id=>old.ids.has(id)&&!now.ids.has(id)))throw Error('这次大纲编辑会移除小样去重引用的字段，请先解除引用。')
 const occurrences=(m:Map<string,Slot>,name:string)=>{let n=0;for(const slot of m.values())if(slot.node.type==='extract_data')n+=slot.node.fields.filter(f=>f.name===name).length;return n}
 if(formal?.some(name=>occurrences(before,name)===1&&occurrences(after,name)>1))throw Error('新副本会让正式去重引用的字段名不唯一，请先解除引用。')
 if(formal?.some(name=>old.names.has(name)&&!now.names.has(name)))throw Error('这次大纲编辑会移除正式去重引用的字段，请先解除引用。')
}
function changed(d:WorkflowDocV2,root:WorkflowDocV2['root']){const doc={...d,root};checkTreeChange(d,doc);return {doc,undo:{before:d.root,after:JSON.stringify(root)}}}
function place(d:WorkflowDocV2,scope:string,clip:TreeClip,target:string,where:'inside'|'after'){
 if(clip.scope!==scope||clip.root!==d.root.id)throw Error('剪贴板不属于当前任务。')
 const m=idx(d),a=src(d,clip.id,m),b=m.get(target);if(!b||JSON.stringify(a.node)!==clip.snapshot)throw Error('来源或目标已变化。')
 const pager=d.root.children.length===1&&ordinaryPager(d,d.root.children[0]!)?d.root.children[0]:undefined
 if(pager&&target===d.root.id)throw Error('列表须保留在固定翻页内，请选择翻页容器。')
 const parent=where==='inside'?b.node:b.parent
 if(!parent||(parent.type!=='loop'&&parent.type!=='navigate'))throw Error('目标不是容器。')
 if(pager&&parent===pager){
  if(a.node.type!=='loop'||a.node.loopType!=='VariableItemList'||a.parent!==pager)throw Error('固定翻页只能在末尾翻页前放入本层已有的普通列表。')
  if(clip.mode==='copy'&&pager.children.length>=32)throw Error('固定翻页已达到可编辑步骤上限。')
 }
 if(target!==d.root.id&&!(where==='inside'&&b.node===pager))src(d,target,m)
 for(let cur:Slot|undefined=b;cur;cur=cur.parent?m.get(cur.parent.id):undefined)if(cur.node.id===clip.id&&!(where==='after'&&clip.mode==='copy'&&target===clip.id))throw Error('不能粘贴到自身或其子步骤。剪切请另选位置。')
 if(clip.mode==='cut'&&a.parent===parent){
  const from=parent.children.indexOf(a.node),to=where==='inside'?parent.children.length-(parent===pager?1:0):parent.children.indexOf(b.node)+1
  if(from===to||from+1===to)throw Error('步骤已在该位置。')
 }
 return where==='inside'&&b.node===pager
}
export function canTreePaste(d:WorkflowDocV2,scope:string,clip:TreeClip,target:string,where:'inside'|'after'){
 try{place(d,scope,clip,target,where);return true}catch{return false}
}
export function applyTreePaste(d:WorkflowDocV2,scope:string,clip:TreeClip,target:string,where:'inside'|'after'){
 const beforeAnchor=place(d,scope,clip,target,where)
 const root=structuredClone(d.root),next=idx({...d,root}),source=next.get(clip.id)!,dest=next.get(target)!,list=where==='inside'?kids(dest.node):kids(dest.parent)
 let n:ActionNode
 if(clip.mode==='cut'){const from=kids(source.parent);n=from.splice(from.findIndex(c=>c.id===clip.id),1)[0]!}
 else{n=cloneNodeWithFreshIds(source.node,'osdup'+crypto.randomUUID().replaceAll('-','').slice(0,12));n.name=n.name.slice(0,72)+'（副本）'}
 list.splice(where==='inside'?list.length-(beforeAnchor?1:0):list.findIndex(c=>c.id===target)+1,0,n)
 if(JSON.stringify(root)===JSON.stringify(d.root))throw Error('步骤已在该位置。')
 return changed(d,root)
}
export function removeTreeNode(d:WorkflowDocV2,id:string,expected:string){
 if(JSON.stringify(src(d,id).node)!==expected)throw Error('步骤已变化，请重新确认。')
 const root=structuredClone(d.root),s=idx({...d,root}).get(id)!,list=kids(s.parent);list.splice(list.findIndex(n=>n.id===id),1);return changed(d,root)
}
// Titles are inert metadata. This does not grant cut/copy/delete on action steps.
export function ordinaryTitleStep(d:WorkflowDocV2,id:string){
 try{const m=idx(d),s=m.get(id);if(!s?.parent)return false
 const n=s.node,loc=n.type==='loop'||n.type==='click'?n.locator:undefined
 if(loc&&(!keys(loc,'kind value')||!sel(loc.kind)||!text(loc.value,1200)))return false
 for(let p:ActionNode|null=s.parent;p&&p!==d.root;p=m.get(p.id)?.parent??null)if(p.type!=='loop'||!['VariableItemList','FixedItem','ScrollWeb'].includes(p.loopType))return false
 if(n.type==='loop')return ['FixedItem','ScrollWeb'].includes(n.loopType)&&keys(n,'id type name loopType locator maxIterations intervalMs paginationMode dedupOnScroll scrollMode scrollCount stopWhenUnchanged waitBeforeSec children')
 return n.type==='click'&&s.parent.type==='loop'&&s.parent.loopType==='FixedItem'&&keys(n,'id type name locator useLoopItem ajaxLoad ajaxTimeoutSec openInNewTab waitBeforeSec')
 }catch{return false}
}
export function renameTreeNode(d:WorkflowDocV2,id:string,value:string){
 const name=value.trim();if(!name||name.length>60||Array.from(name).some(c=>c.charCodeAt(0)<32))throw Error('请输入 1–60 个有效字符。')
 if(id!==d.root.id&&!ordinaryTitleStep(d,id))src(d,id)
 const root=structuredClone(d.root),s=idx({...d,root}).get(id);if(!s)throw Error('步骤不存在。');s.node.name=name;return changed(d,root)
}
export function undoTreeEdit(d:WorkflowDocV2,u:TreeUndo){if(JSON.stringify(d.root)!==u.after)throw Error('大纲已另有修改，不覆盖新版本。');const out={...d,root:structuredClone(u.before)};checkTreeChange(d,out);return out}
