"""Selected, publisher-visible element metadata only. No selectors supplied by a caller; never return HTML or raw attributes."""
import hashlib,re
from ordinary_task_core import check,dumps,StopRun
TAGS=frozenset('html head title meta body main header footer nav aside figure figcaption section article ul ol li div span p h1 h2 h3 h4 h5 h6 strong em b i time a button table thead tbody tfoot tr td th br'.split())
def valid_request(req):
    check(isinstance(req,dict) and set(req)=={'role','index','revision'} and isinstance(req['role'],str) and req['role'] in ('row','next') and type(req['index']) is int and 0<=req['index']<120 and (req['role']=='row' or req['index']==0) and isinstance(req['revision'],str) and re.fullmatch('[a-f0-9]{64}',req['revision']),'invalid-element-inspection')
def revision(doc,out,items,link):
    # Bind only the already granted public structure/values, not hidden strings, attributes or class names.
    # Use one walk so repeated rows do not require repeated sibling scans.
    parents={};locs={};seen={}
    for el in doc.iter():
        if not isinstance(el.tag,str):continue
        parent=el.getparent();by,n=seen.get(parent,({},0));by[el.tag]=by.get(el.tag,0)+1;seen[parent]=(by,n+1)
        locs[el]=(el.tag if el.tag in TAGS else '?',by[el.tag],n+1);parents[el]=parent
    def path(el):
        p=[]
        while el in locs:
            if len(p)>=28:return ['too-deep']
            p.append(locs[el]);el=parents[el]
        return p[::-1]
    selected=[[path(row),*[path(row.cssselect(f['selector'])[0]) for f in out['fields']]] for row in items]
    return hashlib.sha256(dumps([out,selected,path(link) if link is not None else None]).encode('utf8')).hexdigest()
def static_subset(doc,link):
    ordinary={'id','class','lang','dir','role','aria-label','data-row-id'}
    for e in doc.iter():
        if not isinstance(e.tag,str):continue
        check(e.tag in TAGS,'inspect-unsupported-structure');allowed=ordinary
        if e.tag=='meta':check(set(e.attrib)=={'charset'} and e.get('charset','').lower()=='utf-8','inspect-unsupported-structure');continue
        if e is link and e.tag=='a':allowed=ordinary|{'href'}
        if e is link and e.tag=='button':allowed=ordinary|{'type','hx-get','hx-target','hx-swap'}
        if e.tag in ('td','th'):allowed=ordinary|{'colspan','rowspan','scope'}
        if e.tag=='time':allowed=ordinary|{'datetime'}
        check(set(e.attrib)<=allowed,'inspect-unsupported-structure')
# Fixed product introspection, no site script or caller-supplied expression.
_FACT=r"""(el,cfg) => {
 const norm=s=>s.replace(/\s+/gu,' ').trim();
 const ancestors=[];for(let node=el;node;node=node.parentElement){if(ancestors.length>=28)return null;let nth=1;for(let e=node.previousElementSibling;e;e=e.previousElementSibling)if(e.localName===node.localName)nth++;ancestors.unshift([node.localName,nth]);}
 if(cfg.role==='next')return norm(el.innerText)===cfg.label?{path:ancestors,order:[],join:'space',complete:true}:null;
 const cells=[];for(let i=0;i<cfg.selectors.length;i++){const matches=el.querySelectorAll(cfg.selectors[i]);if(matches.length!==1||norm(matches[0].innerText)!==cfg.values[i])return null;cells.push({index:i,el:matches[0]});}
 cells.sort((a,b)=>a.el===b.el?0:(a.el.compareDocumentPosition(b.el)&Node.DOCUMENT_POSITION_FOLLOWING?-1:1));
 const order=cells.map(c=>c.index),parts=order.map(i=>cfg.values[i]),walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);let complete=true;
 while(walker.nextNode()){const n=walker.currentNode;if(!cells.some(c=>c.el.contains(n))&&/\S/u.test(n.nodeValue||'')){complete=false;break;}}
 const text=complete?norm(el.innerText):'';const space=complete&&text===norm(parts.join(' ')),compact=complete&&text===norm(parts.join(''));
 return {path:ancestors,order,join:!space&&compact?'compact':'space',complete:space||compact};
}"""
def probe(raw,doc,link,out,req,addr):
    from playwright.sync_api import sync_playwright,Error as BrowserError
    static_subset(doc,link);role,k=req['role'],req['index']
    if role=='row':check(k<len(out['rows']),'inspect-selection-unavailable')
    else:check(link is not None and out.get('next'),'inspect-selection-unavailable')
    try:
        with sync_playwright() as pw:
            browser=pw.chromium.launch(channel='chrome',headless=True,timeout=7000)
            try:
                ctx=browser.new_context(offline=True,java_script_enabled=False,accept_downloads=False,service_workers='block')
                try:
                    page=ctx.new_page();page.set_default_timeout(2000);served=[];blocked=[]
                    def route(r):
                        q=r.request
                        if not served and q.is_navigation_request() and q.frame==page.main_frame and q.method=='GET' and q.url==addr:
                            served.append(True);r.fulfill(status=200,headers={'content-type':'text/html; charset=utf-8','content-security-policy':"default-src 'none'; form-action 'none'; frame-src 'none'; base-uri 'none'; object-src 'none'"},body=raw)
                        else:blocked.append(True);r.abort()
                    ctx.route('**/*',route);page.goto(addr,wait_until='load',timeout=2400)
                    hits=page.locator(out['list'] if role=='row' else out['next']['selector']);check(hits.count()==(len(out['rows']) if role=='row' else 1),'inspect-render-mismatch')
                    args={'role':role};args.update({'values':out['rows'][k],'selectors':[f['selector'] for f in out['fields']]} if role=='row' else {'label':out['next']['label']})
                    facts=hits.nth(k).evaluate(_FACT,args);check(len(served)==1 and not blocked and page.url==addr and len(ctx.pages)==1 and isinstance(facts,dict),'inspect-render-mismatch')
                finally:ctx.close()
            finally:browser.close()
    except BrowserError as e:raise StopRun('inspect-browser-unavailable') from e
    route=facts['path'];check(isinstance(route,list) and 1<=len(route)<=28 and all(isinstance(n,list) and len(n)==2 and n[0] in TAGS and type(n[1]) is int and 1<=n[1]<=1600 for n in route) and route[0]==['html',1],'inspect-render-mismatch')
    check(route[-1][0]==(out['list'] if role=='row' else out['next']['selector']).split('.')[0] and facts['join'] in ('space','compact') and type(facts['complete']) is bool and sorted(facts['order'])==(list(range(len(out['fields']))) if role=='row' else []),'inspect-render-mismatch')
    return {'revision':req['revision'],'role':role,'index':k,**facts}
