// Formal opt-in for a public static DOM; intentionally separate from editor-only sample plans.
export type ViewportPlan={container?:string;motion:'screen'|'bottom';maxSteps:number;intervalMs:number;timeoutMs:number;stopUnchanged:boolean;stopMarker:string}
export const viewportDefaults:ViewportPlan={motion:'screen',maxSteps:3,intervalMs:250,timeoutMs:10000,stopUnchanged:true,stopMarker:''}
export function validateViewport(p:ViewportPlan):ViewportPlan{
 const integer=(n:number,l:number,h:number)=>Number.isInteger(n)&&n>=l&&n<=h
 if(!p||Object.keys(p).filter(k=>k!=='container').sort().join(',')!=='intervalMs,maxSteps,motion,stopMarker,stopUnchanged,timeoutMs'||('container' in p&&(typeof p.container!=='string'||!/^[.#][A-Za-z_][A-Za-z0-9_-]{0,32}$/.test(p.container)))||!['screen','bottom'].includes(p.motion)||!integer(p.maxSteps,1,50)||!integer(p.intervalMs,30,3000)||!integer(p.timeoutMs,300,30000)||typeof p.stopUnchanged!=='boolean'||typeof p.stopMarker!=='string'||(p.stopMarker!==''&&!/^[.#][A-Za-z_][A-Za-z0-9_-]{0,32}$/.test(p.stopMarker)))throw Error('请核对滚动次数（1–50）、间隔（30–3000ms）、时限（300–30000ms）及简单的 #id 或 .类名。')
 return {...p}
}
