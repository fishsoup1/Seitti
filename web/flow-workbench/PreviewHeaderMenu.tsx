import {useLayoutEffect,useRef,type ReactNode} from 'react'
import {createPortal} from 'react-dom'
/** A menu for a narrow table header must escape both the sticky header and the scrolling viewport. */
export function PreviewHeaderMenu({anchor,close,children}:{anchor:HTMLElement|null;close:()=>void;children:ReactNode}){
 const root=useRef<HTMLDivElement>(null),cb=useRef(close);cb.current=close
 useLayoutEffect(()=>{const r=root.current;if(!r||!anchor)return
  const position=()=>{const a=anchor.getBoundingClientRect(),w=Math.min(190,innerWidth-16),h=Math.min(r.scrollHeight,innerHeight-16)
   r.style.width=w+'px';r.style.left=Math.max(8,Math.min(innerWidth-w-8,a.right-w))+'px'
   const top=a.bottom+4+h<=innerHeight-8?a.bottom+4:a.top-4-h
   r.style.top=Math.max(8,Math.min(innerHeight-h-8,top))+'px'}
  const outside=(e:PointerEvent)=>{if(!r.contains(e.target as Node)&&!anchor.contains(e.target as Node))cb.current()}
  const key=(e:KeyboardEvent)=>{if(e.key==='Escape'){e.stopPropagation();e.preventDefault();cb.current();anchor.focus()}}
  position();r.querySelector('button')?.focus({preventScroll:true})
  window.addEventListener('resize',position);document.addEventListener('scroll',position,true);document.addEventListener('pointerdown',outside,true);document.addEventListener('keydown',key,true)
  return ()=>{window.removeEventListener('resize',position);document.removeEventListener('scroll',position,true);document.removeEventListener('pointerdown',outside,true);document.removeEventListener('keydown',key,true)}
 },[anchor])
 if(!anchor)return null
 return createPortal(<div className="fw2 fw2-header-popover" ref={root}><div className="fw2-vpick-add-menu" role="menu" aria-label="添加字段菜单">{children}</div></div>,document.body)
}
