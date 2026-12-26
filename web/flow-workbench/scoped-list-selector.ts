export type ScopedListSelector = {css:string; xpath:string}

// Common site design: multiple sections reuse exactly the same row markup.
// A candidate's selector must select that section's cohort, not its neighbours.
export function isolateListSelector(parent: Element, cohort: readonly Element[], css: string, xpath: string, cache: Map<string, Element[]>): ScopedListSelector|null {
  const doc=parent.ownerDocument
  const read=(query:string) => { let list=cache.get(query); if(!list){try{list=Array.from(doc.querySelectorAll(query))}catch{return []}cache.set(query,list)}return list }
  const exact=(els:Element[])=>els.length===cohort.length && els.every((el,i)=>el===cohort[i])
  if(exact(read(css)))return {css,xpath}
  // Prefer a stable, unique ID; otherwise use the smallest unambiguous structural path.
  let c='',x='',node:Element|null=parent
  while(node && node.localName!=='html') {
    const tag=node.localName;if(!/^[a-z][a-z0-9-]*$/.test(tag))return null
    const id=node.id
    if(/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(id) && read('#'+id).length===1){c='#'+id+c;x="//*[@id='"+id+"']"+x;break}
    const up:Element|null=node.parentElement
    const siblings=up?Array.from(up.children).filter(el=>el.localName===tag):[node]
    const i=siblings.indexOf(node)+1
    const cssSeg=tag+(siblings.length>1?':nth-of-type('+i+')':'')
    const xpSeg=tag+(siblings.length>1?'['+i+']':'')
    c=(node.localName==='body'?'':' > ')+cssSeg+c;x=(node.localName==='body'?'//':'/')+xpSeg+x
    if(node.localName==='body')break
    node=up
  }
  const ci=css.indexOf(' > '), xi=xpath.indexOf('/',2)
  if(ci<0||xi<0||!c||!x)return null
  const scopedCss=c+css.slice(ci), scopedXPath=x+xpath.slice(xi)
  return exact(read(scopedCss))?{css:scopedCss,xpath:scopedXPath}:null
}
