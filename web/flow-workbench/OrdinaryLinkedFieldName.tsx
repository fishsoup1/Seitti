import {useEffect,useRef,useState} from 'react'

// Keep an incomplete or colliding typed name out of the rule until committed.
export function OrdinaryLinkedFieldName({value,label,className,commit}:{value:string;label:string;className?:string;commit:(v:string)=>boolean}){
 const [draft,set]=useState(value),cancel=useRef(false)
 useEffect(()=>{set(value)},[value])
 return <input type="text" className={className} aria-label={label} value={draft} onChange={e=>set(e.target.value)} onBlur={()=>{
  if(cancel.current){cancel.current=false;set(value);return}
  const next=draft.trim();if(next===value||!commit(next)){set(value);return}set(next)
 }} onKeyDown={e=>{if(e.nativeEvent.isComposing)return;if(e.key==='Enter'||e.key==='Escape'){e.preventDefault();e.stopPropagation();cancel.current=e.key==='Escape';e.currentTarget.blur()}}}/>
}
