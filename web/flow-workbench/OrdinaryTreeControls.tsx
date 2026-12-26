import {useEffect,useLayoutEffect,useRef,useState} from 'react'
import type {ActionNode,WorkflowDocV2} from './dsl'
import {OrdinaryCutDestination} from './OrdinaryCutDestination'
import {beginDetachedCut,finishDetachedCut,type DetachedCut} from './ordinary-detached-cut'
import {applyTreePaste,canTreePaste,prepareTreeClip,removeTreeNode,renameTreeNode,ordinaryTitleStep,treeEditable,undoTreeEdit,type TreeClip,type TreeUndo} from './ordinary-tree'
type Props={panelId:string;doc:WorkflowDocV2;scope:string;node:ActionNode|null;dirty:boolean;pending:boolean;apply:(d:WorkflowDocV2,dirty:boolean,undo?:boolean)=>void;close:()=>void;showCut:(t:DetachedCut|null)=>void}
export function OrdinaryTreeControls({panelId,doc,scope,node,dirty,pending,apply,close,showCut}:Props){
 const dismiss=useRef<HTMLButtonElement>(null)
 const [clip,C]=useState<TreeClip|null>(null),[history,H]=useState<{undo:TreeUndo;dirty:boolean}[]>([]),[cut,cutSet]=useState<DetachedCut|null>(null)
 const last=history.at(-1),liveCut=cut?.base===doc&&cut.clip.scope===scope?cut:null
 useLayoutEffect(()=>{showCut(liveCut);return()=>showCut(null)},[liveCut,showCut])
 const [op,O]=useState<''|'rename'|'delete'>(''),[val,V]=useState(''),[stamp,S]=useState(''),[msg,M]=useState('')
 useEffect(()=>{O('');V('');S('');M('');if(node)dismiss.current?.focus({preventScroll:true})},[node?.id])
 useEffect(()=>{C(null);H([]);cutSet(null);O('');M('')},[scope])
 const check=()=>{if(pending)throw Error('当前步骤有尚未应用的参数，请先点「应用」。')}
 const run=(fn:()=>void)=>{try{fn()}catch(e){M(e instanceof Error?e.message:String(e))}}
 function accept(r:{doc:WorkflowDocV2;undo:TreeUndo}){apply(r.doc,true);H(h=>[...h.slice(-11),{undo:r.undo,dirty}]);O('')}
 const stage=(mode:TreeClip['mode'])=>run(()=>{check();if(!node)return;if(mode==='cut'){const t=beginDetachedCut(doc,scope,node.id);C(null);cutSet(t);M('')}else{C(prepareTreeClip(doc,scope,node.id,'copy'));M('已复制到任务内部剪贴板。请选择目标步骤。')}O('')})
 const paste=(where:'inside'|'after')=>run(()=>{check();if(!node||!clip)return;accept(applyTreePaste(doc,scope,clip,node.id,where));if(clip.mode==='cut')C(null);M('已更改草稿，尚未保存。')})
 const can=node&&treeEditable(doc,node.id),root=node?.id===doc.root.id
 if(!node&&!clip&&!last)return null
 return <section id={panelId} className="fw2-ordinary-tree-bar" aria-label="步骤操作" onKeyDown={e=>{if(liveCut||!node||e.key!=='Escape')return;e.preventDefault();e.stopPropagation();if(op){O('');V('');S('');dismiss.current?.focus({preventScroll:true})}else close()}}>
 {liveCut&&<OrdinaryCutDestination cut={liveCut} cancel={()=>{cutSet(null);M('已取消剪切，源步骤和字段标识不变。')}} commit={(id,where)=>run(()=>{check();const r=finishDetachedCut(doc,scope,liveCut,id,where);accept(r);cutSet(null);close();M('已移动普通步骤，可撤销。')})}/>}
 {node&&<header><strong>{node.name||'未命名步骤'}</strong><button type="button" ref={dismiss} aria-label="关闭步骤操作" onClick={close}>×</button></header>}
 {node&&op===''&&<div className="fw2-tree-buttons">
 <button type="button" disabled={!can&&!root&&!ordinaryTitleStep(doc,node.id)} onClick={()=>run(()=>{check();O('rename');V(node.name)})}>修改名称</button>
 <button type="button" disabled={!can} onClick={()=>stage('copy')}>复制步骤</button>
 <button type="button" disabled={!can} onClick={()=>stage('cut')}>剪切步骤</button>
 <button type="button" disabled={!can} onClick={()=>run(()=>{check();S(prepareTreeClip(doc,scope,node.id,'copy').snapshot);O('delete')})}>删除步骤</button>
 {clip&&<><button type="button" disabled={!canTreePaste(doc,scope,clip,node.id,'inside')} onClick={()=>paste('inside')}>粘贴到内部</button><button type="button" disabled={!canTreePaste(doc,scope,clip,node.id,'after')} onClick={()=>paste('after')}>粘贴到后面</button></>}
 </div>}
 {node&&op==='rename'&&<form onSubmit={e=>{e.preventDefault();run(()=>{check();accept(renameTreeNode(doc,node.id,val));M('步骤名称已修改，尚未保存。')})}}>
 <label>新步骤名 <input autoFocus maxLength={60} value={val} onChange={e=>V(e.target.value)}/></label><button type="submit">确认改名</button><button type="button" onClick={()=>O('')}>取消改名</button></form>}
 {node&&op==='delete'&&<div><p>从当前草稿移除「{node.name}」及其子步骤？不会删除已采集的数据。</p>
 <button type="button" onClick={()=>run(()=>{check();const r=removeTreeNode(doc,node.id,stamp);accept(r);C(null);close();M('已从草稿移除子树，可撤销。')})}>确认删除子树</button>
 <button type="button" onClick={()=>O('')}>保留步骤</button></div>}
 {clip&&<button type="button" onClick={()=>{C(null);M('已清空本任务剪贴板，原步骤不变。')}}>取消{clip.mode==='cut'?'剪切':'复制'}</button>}
 {last&&<button type="button" onClick={()=>run(()=>{check();const d=undoTreeEdit(doc,last.undo);apply(d,last.dirty,true);H(h=>h.slice(0,-1));O('');M('已撤销本次大纲编辑。')})}>撤销大纲编辑</button>}
 {msg&&<small role="status">{msg}</small>}</section>
}