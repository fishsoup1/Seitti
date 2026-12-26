import type {GrantedView} from './ordinary-view-fields'
export type ElementCursor={role:'row'|'next';index:number;revision:string;selector:string}
export type PublicElementFacts={tag:string;path:string;text:string;complete:boolean}
const tags=new Set('html head title meta body main header footer nav aside figure figcaption section article ul ol li div span p h1 h2 h3 h4 h5 h6 strong em b i time a button table thead tbody tfoot tr td th br'.split(' '))
export function publicFacts(raw:unknown,c:ElementCursor,v:GrantedView):PublicElementFacts{
 const fail=()=>{throw Error('当前元素回执无效，未显示。')}
 if(!raw||typeof raw!=='object'||Array.isArray(raw))return fail()
 const f=raw as Record<string,unknown>;if(Object.keys(f).length!==7||Object.keys(f).some(k=>!['revision','role','index','path','order','join','complete'].includes(k))||f.revision!==c.revision||f.revision!==v.inspectionKey||f.role!==c.role||f.index!==c.index||!Array.isArray(f.path)||!f.path.length||f.path.length>28||!Array.isArray(f.order)||typeof f.complete!=='boolean'||(f.join!=='space'&&f.join!=='compact'))return fail()
 if(f.path.some(n=>!Array.isArray(n)||n.length!==2||typeof n[0]!=='string'||!tags.has(n[0])||!Number.isSafeInteger(n[1])||n[1]<1||n[1]>1600))return fail()
 const a=f.path as [string,number][],last=a.at(-1)![0],expect=c.role==='row'?v.list:v.next?.selector
 if(!expect||expect!==c.selector||last!==expect.split('.')[0]||a[0]![0]!=='html'||a[0]![1]!==1)return fail()
 let text:string
 if(c.role==='next'){if(c.index!==0||!v.next||f.order.length||!f.complete)return fail();text=v.next.label}
 else{const row=v.rows[c.index];if(!row||row.length!==f.order.length||!f.order.every(i=>Number.isSafeInteger(i)&&i>=0&&i<row.length)||new Set(f.order).size!==row.length)return fail();text=(f.order as number[]).map(i=>row[i]).join(f.join==='space'?' ':'').replace(/\s+/gu,' ').trim()}
 const chars=Array.from(text);return {tag:last.toUpperCase(),path:a.map(([tag,n])=>tag+'['+n+']').join(' › '),text:chars.slice(0,180).join('')+(chars.length>180?'…':''),complete:f.complete}
}
