import {cloneNodeWithFreshIds,type ActionNode,type WorkflowDocV2} from './dsl'
import {copiedOutlineId,locateParent} from './flow-tree-edit'
export {copiedOutlineId} from './flow-tree-edit'
const passive=(n:ActionNode):boolean=>n.type==='extract_data'?!n.mergeWithParentRow&&!n.triggers.length&&n.fields.length>0&&n.fields.length<=64&&n.fields.every(f=>['ExtractText','ExtractHref','ExtractPageURL','GenerateFixedValue','ExtractMultiLineMerge'].includes(f.extractType)&&!f.inIframe&&!f.frameChain?.length):n.type==='loop'&&n.loopType==='VariableItemList'&&!!n.locator?.value&&!n.locator.inIframe&&!n.locator.frameChain?.length&&n.children.length>0&&n.children.every(passive)
export function outlineChoices(doc:WorkflowDocV2){
 const out:{id:string;label:string;copyRoot:boolean}[]=[]
 function scan(ns:ActionNode[],path:string,depth:number){if(depth>8)return;ns.forEach((n,i)=>{const p=path+(i+1);if(passive(n))out.push({id:n.id,label:p+' '+n.name,copyRoot:copiedOutlineId(n.id)&&n.name.endsWith('（副本）')});if(n.type==='loop'&&n.loopType==='VariableItemList')scan(n.children,p+'.',depth+1)})}
 scan(doc.root.children,'',0);return out
}
function containerId(root:ActionNode,children:ActionNode[]):string|null{
 if(root.type!=='navigate'&&root.type!=='loop')return null
 if(root.children===children)return root.id
 for(const n of root.children){const hit=containerId(n,children);if(hit)return hit}
 return null
}
export type CopyReceipt={id:string;copy:string;rootId:string;parentId:string;afterSiblingId:string}
export function duplicateOrdinaryNode(doc:WorkflowDocV2,id:string){
 if(!outlineChoices(doc).some(x=>x.id===id))throw Error('请选择普通列表或无触发器的提取步骤。')
 const root=structuredClone(doc.root),a=locateParent(root,id);if(!a)throw Error('找不到原步骤。')
 const n=a.arr[a.idx]!
 const size=(node:ActionNode):number=>1+(node.type==='navigate'||node.type==='loop'?node.children.reduce((s,c)=>s+size(c),0):node.type==='condition'?node.branches.reduce((s,b)=>s+b.children.reduce((t,c)=>t+size(c),0),0):0)
 if(size(root)+size(n)>256)throw Error('当前大纲超过本地复制上限 256 个步骤。')
 const copy=cloneNodeWithFreshIds(n,'osdup'+crypto.randomUUID().replaceAll('-','').slice(0,12));copy.name=n.name.slice(0,80)+'（副本）'
 const parentId=containerId(root,a.arr);if(!parentId)throw Error('找不到同级大纲。')
 a.arr.splice(a.idx+1,0,copy);return {doc:{...doc,root},receipt:{id:copy.id,copy:JSON.stringify(copy),rootId:root.id,parentId,afterSiblingId:id}}
}
export function undoOrdinaryCopy(doc:WorkflowDocV2,r:CopyReceipt){
 const root=structuredClone(doc.root),a=locateParent(root,r.id)
 if(root.id!==r.rootId||!a||a.arr[a.idx-1]?.id!==r.afterSiblingId||containerId(root,a.arr)!==r.parentId||JSON.stringify(a.arr[a.idx])!==r.copy)throw Error('副本已变化，不覆盖后续修改。')
 a.arr.splice(a.idx,1);return {...doc,root}
}

export type RemoveReceipt={rootId:string;parentId:string;index:number;afterIds:string[];node:ActionNode}
function plainContainer(doc:WorkflowDocV2,id:string){
 if(id===doc.root.id)return doc.root
 const l=locateParent(doc.root,id),n=l?.arr[l.idx];return n?.type==='loop'&&n.loopType==='VariableItemList'?n:null
}
export function removeOutlineCopy(doc:WorkflowDocV2,id:string){
 if(!outlineChoices(doc).some(c=>c.id===id&&c.copyRoot))throw Error('只能移除本工具建立的普通副本。')
 const next={...doc,root:structuredClone(doc.root)},a=locateParent(next.root,id);if(!a)throw Error('副本不存在。')
 const parentId=containerId(next.root,a.arr);if(!parentId)throw Error('找不到同级大纲。')
 const [node]=a.arr.splice(a.idx,1);if(!node)throw Error('副本不存在。')
 return {doc:next,receipt:{rootId:next.root.id,parentId,index:a.idx,afterIds:a.arr.map(n=>n.id),node}}
}
export function restoreOutlineCopy(doc:WorkflowDocV2,r:RemoveReceipt){
 const next={...doc,root:structuredClone(doc.root)},p=plainContainer(next,r.parentId)
 if(next.root.id!==r.rootId||!p||locateParent(next.root,r.node.id)||JSON.stringify(p.children.map(n=>n.id))!==JSON.stringify(r.afterIds))throw Error('同级大纲已变化，不覆盖后续修改。')
 p.children.splice(r.index,0,structuredClone(r.node));return next
}

