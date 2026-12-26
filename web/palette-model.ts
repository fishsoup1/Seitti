
export type PaletteKind = "page" | "workflow" | "task" | "example" | "app" | "tool" | "session";
export type PaletteScope = "all" | "session" | "page" | "tool" | "task";
export type Entry = { id:string; label:string; detail:string; kind:PaletteKind; keys?:string };
export type PaletteState = { pinned:string[]; recent:string[] };
const valid = /^(?:page|workflow|task|example|app|tool|session):[a-zA-Z0-9_.-]{1,128}$/;
function ids(value:unknown, limit:number):string[]{
  return Array.isArray(value) ? [...new Set(value.filter((id):id is string=>typeof id==="string"&&valid.test(id)))].slice(0,limit) : [];
}
export function restorePalette(raw:string|null):PaletteState {
  try{const d=raw&&raw.length<16000?JSON.parse(raw):null;return {pinned:ids(d?.pinned,16),recent:ids(d?.recent,12)}}
  catch{return {pinned:[],recent:[]}}
}
export function pinEntry(state:PaletteState,id:string):PaletteState {
  if(!valid.test(id))return state;
  return {...state,pinned:state.pinned.includes(id)?state.pinned.filter(x=>x!==id):ids([id,...state.pinned],16)};
}
export function visitEntry(state:PaletteState,id:string):PaletteState {
  return valid.test(id)?{...state,recent:ids([id,...state.recent],12)}:state;
}
const fold=(x:string)=>x.normalize("NFKC").toLowerCase();
export function visibleEntries<T extends Entry>(entries:T[],input:string,state:PaletteState,scope:PaletteScope="all"):T[]{
  const raw=fold(input.slice(0,160).trim()),prefix=raw[0];
  const prefixScope=prefix==="@"?"workflow":prefix==="/"?"page":prefix===">"?"tool":null;
  const term=(prefixScope?raw.slice(1):raw).trim();
  const words=term.split(/\s+/).filter(Boolean);
  const kindAllowed=(entry:T)=>prefixScope
    ? prefixScope==="workflow"?["workflow","task"].includes(entry.kind):prefixScope==="page"?["page","app"].includes(entry.kind):entry.kind==="tool"
    : scope==="task"?entry.kind==="task"
    : scope==="session"?entry.kind==="session"
    : scope==="page"?["page","app"].includes(entry.kind)
    : scope==="tool"?entry.kind==="tool"
    : entry.kind!=="tool"||!!term||state.pinned.includes(entry.id)||state.recent.includes(entry.id);
  return entries.map((entry,order)=>{
    const allowed=kindAllowed(entry);
    const label=fold(entry.label), hay=label+" "+fold(entry.detail+" "+(entry.keys||""));
    // Short language aliases should not collide: "js" is not "json".
    const match=allowed&&words.every(word=>entry.kind==="tool"&&/^[a-z]{1,2}$/.test(word)?
      hay.split(/[^a-z\d]+/).includes(word):hay.includes(word));
    const pinned=state.pinned.indexOf(entry.id), recent=state.recent.indexOf(entry.id);
    const relevance=term?(label===term?0:label.startsWith(term)?1:label.includes(term)||words.every(word=>label.includes(word))?2:3):0;
    return {entry,order,match,relevance,pinned:pinned<0?999:pinned,recent:recent<0?999:recent}
  }).filter(row=>row.match)
    .sort((a,b)=>a.relevance-b.relevance||a.pinned-b.pinned||a.recent-b.recent||a.order-b.order)
    .slice(0,60).map(row=>row.entry);
}
