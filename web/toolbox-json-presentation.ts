// JSON-only plain-text presentation for the native textarea mirror.
// The textarea remains the single source of truth for editing, selection,
// IME, undo and clipboard. This module only builds escaped DOM text nodes for
// an aria-hidden mirror layer; it never evaluates or injects markup.

export const JSON_HIGHLIGHT_LIMITS={chars:120000,lines:8000,tokens:24000} as const;

export type JsonMirror={
  update(text:string):boolean;
  clear():void;
  syncScroll():void;
};

function countLines(text:string){
  let lines=1;
  for(let i=0;i<text.length;i++)if(text.charCodeAt(i)===10)lines++;
  return lines;
}

function looksLikeJson(text:string){
  const trimmed=text.trimStart();
  if(!trimmed)return false;
  const first=trimmed.charAt(0);
  return first==="{"||first==="["||first==='"';
}

function isWhitespace(ch:number){
  return ch===32||ch===10||ch===13||ch===9;
}

function span(doc:Document,className:string,value:string){
  const el=doc.createElement("span");
  el.className=className;
  el.textContent=value;
  return el;
}

export function createJsonMirror(textarea:HTMLTextAreaElement,mirror:HTMLPreElement,code:HTMLElement):JsonMirror{
  const doc=textarea.ownerDocument;
  let rendered="";

  const clear=()=>{
    code.replaceChildren();
    mirror.scrollTop=0;
    mirror.scrollLeft=0;
    rendered="";
  };

  const update=(text:string)=>{
    if(rendered&&rendered===text)return true;
    if(
      !text||
      text.length>JSON_HIGHLIGHT_LIMITS.chars||
      countLines(text)>JSON_HIGHLIGHT_LIMITS.lines||
      !looksLikeJson(text)
    ){
      clear();
      return false;
    }
    try{JSON.parse(text)}catch{clear();return false}

    const frag=doc.createDocumentFragment();
    const limit=JSON_HIGHLIGHT_LIMITS.tokens;
    let tokens=0,nodes=0;
    let i=0;
    const n=text.length;
    const full=()=>tokens>=limit||nodes>=limit;
    while(i<n){
      if(full()){clear();return false}
      const ch=text.charAt(i);
      const code0=text.charCodeAt(i);
      if(isWhitespace(code0)){
        let j=i+1;
        while(j<n&&isWhitespace(text.charCodeAt(j)))j++;
        if(full()){clear();return false}
        frag.append(doc.createTextNode(text.slice(i,j)));
        nodes++;
        if(full()){clear();return false}
        i=j;
        continue;
      }
      if(ch==='\"'){
        let j=i+1;
        while(j<n){
          const c=text.charAt(j);
          if(c==="\\"){j+=2;continue}
          if(c==='"'){j++;break}
          j++;
        }
        const raw=text.slice(i,Math.min(j,n));
        let k=j;
        while(k<n&&isWhitespace(text.charCodeAt(k)))k++;
        const isKey=text.charAt(k)===":";
        if(full()){clear();return false}
        frag.append(span(doc,isKey?"toolTokKey":"toolTokString",raw));
        tokens++;nodes++;
        if(full()){clear();return false}
        i=Math.min(j,n);
        continue;
      }
      if(ch==="-"||(ch>="0"&&ch<="9")){
        let j=i+1;
        while(j<n){
          const c=text.charAt(j);
          if((c>="0"&&c<="9")||c==="."||c==="e"||c==="E"||c==="+"||c==="-")j++;
          else break;
        }
        if(full()){clear();return false}
        frag.append(span(doc,"toolTokNumber",text.slice(i,j)));
        tokens++;nodes++;
        if(full()){clear();return false}
        i=j;
        continue;
      }
      if(ch==="{"||ch==="}"||ch==="["||ch==="]"||ch===":"||ch===","){
        if(full()){clear();return false}
        frag.append(span(doc,"toolTokPunct",ch));
        tokens++;nodes++;
        if(full()){clear();return false}
        i++;
        continue;
      }
      if(text.startsWith("true",i)||text.startsWith("false",i)||text.startsWith("null",i)){
        const word=text.startsWith("false",i)?"false":text.startsWith("true",i)?"true":"null";
        if(full()){clear();return false}
        frag.append(span(doc,"toolTokLiteral",word));
        tokens++;nodes++;
        if(full()){clear();return false}
        i+=word.length;
        continue;
      }
      // Valid JSON never reaches this branch, but keep the mirror lossless.
      let j=i+1;
      while(j<n&&!isWhitespace(text.charCodeAt(j))&&!"{}[]:,\"".includes(text.charAt(j)))j++;
      if(full()){clear();return false}
      frag.append(doc.createTextNode(text.slice(i,j)));
      nodes++;
      if(full()){clear();return false}
      i=j;
    }
    code.replaceChildren(frag);
    rendered=text;
    mirror.scrollTop=textarea.scrollTop;
    mirror.scrollLeft=textarea.scrollLeft;
    return true;
  };

  return {
    update,
    clear,
    syncScroll:()=>{
      mirror.scrollTop=textarea.scrollTop;
      mirror.scrollLeft=textarea.scrollLeft;
    }
  };
}