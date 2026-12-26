// Strict, lossless parsing only for ordinary tasks. An ambiguous source is never treated as zero or a guessed date.
function decimal(s:string):[number,string,string]|null{
 s=s.trim();if(s.length>96)return null;const m=/^[¥￥$€£]?\s*([+-]?)((?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+))(?:\.([0-9]+))?$/.exec(s);if(!m)return null
 const integer=m[2]!.replaceAll(',','').replace(/^0+(?=.)/,''),fraction=(m[3]??'').replace(/0+$/,'');return [integer==='0'&&!fraction?0:m[1]==='-'?-1:1,integer,fraction]
}
function instant(s:string):bigint|null{
 const m=/^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:[ T]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]{1,6}))?)?(?:Z|([+-])([0-9]{2}):([0-9]{2}))?)?$/.exec(s.trim());if(!m)return null
 const y=Number(m[1]),mo=Number(m[2]),d=Number(m[3]),hr=Number(m[4]??0),mi=Number(m[5]??0),sc=Number(m[6]??0),oh=Number(m[9]??0),om=Number(m[10]??0);const leap=y%4===0&&(y%100!==0||y%400===0);if(y<1||mo<1||mo>12||d<1||d>[31,leap?29:28,31,30,31,30,31,31,30,31,30,31][mo-1]!||hr>23||mi>59||sc>59||oh>23||om>59)return null
 const ms=Date.parse(m[1]+'-'+m[2]+'-'+m[3]+'T'+(m[4]??'00')+':'+(m[5]??'00')+':'+(m[6]??'00')+'Z');if(!Number.isFinite(ms))return null
 return BigInt(ms-(m[8]==='-'?-1:1)*(oh*60+om)*60000)*1000n+BigInt((m[7]??'').padEnd(6,'0'))
}
const cmp=<T extends string|number|bigint>(a:T,b:T)=>a===b?0:a<b?-1:1
export const ordinaryTyped=(op:string)=>/^(Int|Date)(GreaterThan|LessThan)(OrEqual)?$/.test(op)
export function ordinaryReferenceValid(op:string,ref:string){return !ordinaryTyped(op)||(op.startsWith('Int')?decimal(ref)!==null:instant(ref)!==null)}
export function compareOrdinaryTyped(op:string,val:string,ref:string):boolean|null{
 let c:number;if(op.startsWith('Int')){const a=decimal(val),b=decimal(ref);if(!a||!b)return null;const pad=Math.max(a[2].length,b[2].length)
 c=cmp(a[0],b[0])||a[0]*(cmp(a[1].length,b[1].length)||cmp(a[1],b[1])||cmp(a[2].padEnd(pad,'0'),b[2].padEnd(pad,'0')))}
 else{const a=instant(val),b=instant(ref);if(a===null||b===null)return null;c=cmp(a,b)}
 return op.includes('Greater')?(op.endsWith('Equal')?c>=0:c>0):(op.endsWith('Equal')?c<=0:c<0)
}
