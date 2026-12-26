// Closed translation for ordinary static HTML. This is not an XPath evaluator.
const tag='(?:a|article|main|nav|section|ul|ol|li|table|tbody|tr|td|p|div|span|h[1-6]|strong|time)'
const word='[A-Za-z_][A-Za-z0-9_-]{0,32}'
const atom='(?:'+tag+'(?:[.#]'+word+'|\\[(?:id|class)="'+word+'"\\])?|[.#]'+word+')'
const css=new RegExp('^'+atom+'(?:(?: +> +| +)'+atom+'){0,3}$')
const step=new RegExp('^('+tag+')(?:\\[@(id|class)=(["\\\'])('+word+')\\3\\])?$')
export function staticCSS(value:unknown):value is string{return typeof value==='string'&&value.length<=120&&css.test(value)&&value.trim()===value}
export function staticLocator(kind:unknown,value:unknown,scope:'page'|'row',next=false):string|null{
 if(kind==='css')return staticCSS(value)||next&&value==='a[rel~="next"]'?value as string:null
 if(kind!=='xpath'||typeof value!=='string'||value.length>160)return null
 const start=scope==='row'?'.//':'//';if(!value.startsWith(start))return null
 const parts=value.slice(start.length).split(/(\/{1,2})/);if(!parts.length||parts.length>7||(scope==='row'&&parts.length!==1))return null
 let sel='';for(let i=0;i<parts.length;i++){const x=parts[i]!;if(i%2){sel+=x==='/'?' > ':' ';continue}
  const m=step.exec(x);if(!m||m[0]!==x)return null;sel+=m[1]+(m[2]?'['+m[2]+'="'+m[4]+'"]':'')}
 return staticCSS(sel)?sel:null
}
