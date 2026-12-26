"""Explicit one-page, publisher-declared static list view. Returns ordinary public cells, never HTML or links."""
import re
import unicodedata
from ordinary_task_core import StopRun,authorize,owner_get,check,dumps
from ordinary_detail_preview import public_path
TOK=r'[a-zA-Z_][a-zA-Z0-9_-]{0,32}'
ROW=re.compile(r'(?:article|section|div|li|tr)\.'+TOK)
FIELD=re.compile(r'(?:h[1-6]|p|span|strong|time|td)\.'+TOK)
ROW_EXACT=re.compile(r'(?:h[1-6]|p|span|strong|time|td)\[class="'+TOK+r'"\]')
PAGE_FIELD=re.compile(r'(?:h[1-6]|p|span|strong|time)(?:[.#][A-Za-z_][A-Za-z0-9_-]{0,32}|\[(?:id|class)="[A-Za-z_][A-Za-z0-9_-]{0,32}"\])')
RESERVED=re.compile(r'credential|password|cookie|sessionid|secret|token|private.?key|密码|密钥|验证码',re.I)
PROOF_PRIVATE=re.compile(r'credential|password|passwd|username|account|cookie|session|token|secret|api[ _.-]?key|private[ _.-]?key|authorization|authorisation|密钥|密码|凭据|口令|账号|帐号|账户|验证码',re.I)
def row_text_proof(cfg,row_hits):
    # Extend each already-declared exact single-token column independently; sensitive/non-migrating columns never get proof.
    if not row_hits or len(cfg['fields'])>6:return None
    out=[]
    for i,f in enumerate(cfg['fields']):
        if not FIELD.fullmatch(f['selector']):continue
        tag,token=f['selector'].split('.',1)
        if any(row_hits[r][i].get('class')!=token for r in range(len(row_hits))):continue
        selector=tag+'[class="'+token+'"]'
        if not ROW_EXACT.fullmatch(selector) or PROOF_PRIVATE.search(selector) or selector in out:continue
        out.append(selector)
    return out if 0<len(out)<=6 else None
def title_proof(doc):
    # Only the real document head's single plain-text title is proof; never return its value.
    heads=doc.xpath('/html/head');titles=doc.xpath('//title')
    if doc.tag!='html' or len(heads)!=1 or len(titles)!=1:return False
    head=heads[0];t=titles[0]
    if head.getparent() is not doc or t.getparent() is not head or len(t):return False
    text=t.text or ''
    return isinstance(text,str) and len(text)<=350 and not any(unicodedata.category(c) in ('Cc','Cs') for c in text)
def view_grant(grant,s):
    m=grant.get('publicViews');v=m.get(s['paths'][0]) if isinstance(m,dict) else None
    check(isinstance(v,dict) and {'list','fields'}<=set(v)<={'list','fields','next','detailLink'} and isinstance(v['list'],str) and ROW.fullmatch(v['list']) and not RESERVED.search(v['list']),'view-not-granted')
    fs=v['fields'];check(isinstance(fs,list) and 1<=len(fs)<=6,'view-not-granted')
    seen=set();selectors=set()
    for f in fs:
        check(isinstance(f,dict) and set(f)=={'name','selector'} and isinstance(f['name'],str) and re.fullmatch(r'[A-Za-z0-9_\u3400-\u9fff][ A-Za-z0-9_\u3400-\u9fff.-]{0,39}',f['name']) and f['name']==f['name'].strip() and f['name'] not in ('constructor','__proto__','prototype') and isinstance(f['selector'],str) and FIELD.fullmatch(f['selector']) and not RESERVED.search(f['name']+' '+f['selector']),'view-not-granted')
        check(v['list'].startswith('tr.')==f['selector'].startswith('td.'),'view-not-granted')
        check(f['name'] not in seen and f['selector'] not in selectors,'view-not-granted');seen.add(f['name']);selectors.add(f['selector'])
    if 'next' in v:
        from ordinary_page_pager import edge
        edge(grant,s['paths'][0])
        if v['next']['selector'].startswith('a.'):
            from ordinary_pager_chain import declared_chain
            s['_pagerPaths']=declared_chain(grant,s['paths'][0],v['next']['selector'])
    s['_view']=v
    if 'detailLink' in v:
        from ordinary_detail_declaration import declared_detail
        try:s['_detail']=declared_detail(grant,s['paths'][0],v['detailLink'])
        except ValueError:raise StopRun('view-detail-not-granted')
        check(not v.get('next') or v['next']['selector']!=s['_detail']['selector'],'view-detail-not-granted')
    # Existing publisher declaration, not a discovery mechanism. Return only selectors
    # proven unique outside the approved list, never their text or the page markup.
    page=grant.get('publicPageText');options=page.get(s['paths'][0]) if isinstance(page,dict) else None
    if isinstance(options,list) and 1<=len(options)<=64 and all(isinstance(x,str) for x in options) and len(set(options))==len(options):
        s['_view_page_text']=[x for x in options if x=='title' or (PAGE_FIELD.fullmatch(x) and not RESERVED.search(x) and not re.search(r'passwd|username|account|session|api.?key|凭据|口令|账号|帐号|账户',x,re.I))]
def view(v,*,frame_proof=None):
    base={'origin','path','siteId'}
    check(isinstance(v,dict) and set(v) in (base,base|{'inspectable'},base|{'inspect'}) and ('inspectable' not in v or v['inspectable'] is True),'invalid-view-request')
    if 'inspect' in v:
        from ordinary_element_facts import valid_request
        valid_request(v['inspect'])
    origin,path,site=v['origin'],v['path'],v['siteId']
    check(isinstance(origin,str) and re.fullmatch(r'http://127\.0\.0\.1:[0-9]{5}',origin) and 49152<=int(origin.rsplit(':',1)[1])<=65535 and public_path(path) and isinstance(site,str) and re.fullmatch(r'[A-Za-z0-9_-]{3,64}',site),'invalid-view-request')
    s={'origin':origin,'siteId':site,'timeoutMs':2500,'paths':[path],'fields':[],'viewOnly':True}
    if frame_proof is not None:s['_frameProof']=frame_proof
    authority=authorize(s)
    raw=owner_get(s,path,'text/html',98304,document=True)
    from lxml import html,etree
    parser=html.HTMLParser(no_network=True,huge_tree=False,recover=True)
    try:doc=html.document_fromstring(raw,parser=parser)
    except (etree.Error,ValueError):raise StopRun('view-not-static')
    # libxml2's HTML4 grammar labels normal HTML5 sectioning tags as unknown; no other parse error is accepted.
    check(all(e.type_name=='HTML_UNKNOWN_TAG' and re.fullmatch(r'Tag (?:article|section|main|aside|header|footer|time|nav|figure|figcaption) invalid',e.message) for e in parser.error_log),'view-not-static')
    elems=doc.xpath('//*');check(len(elems)<=1600,'view-size-limit')
    cfg=s['_view'];nxt=cfg.get('next');link=None;caption=''
    from ordinary_append_task import BUTTON,inspect
    append=nxt and BUTTON.fullmatch(nxt['selector'])
    if append:
        inspect(doc,nxt['selector'],nxt,cfg['list'],True);link=doc.cssselect(nxt['selector'])[0];caption=' '.join(link.itertext()).strip()
    elif nxt:
        matches=doc.cssselect(nxt['selector']);check(len(matches)==1 and matches[0].get('href')==nxt['target'] and not matches[0].get('target') and 'download' not in matches[0].attrib and 'disabled' not in matches[0].attrib and matches[0].get('aria-disabled','').lower()!='true' and all(isinstance(c,etree._Comment) for c in matches[0]),'next-link-not-granted');link=matches[0];caption=' '.join(''.join(link.itertext()).split());check(1<=len(caption)<=48,'next-link-not-granted')
    items=doc.cssselect(cfg['list']);check(len(items)<=120,'view-size-limit')
    # Resolve only the explicitly declared same-page row link metadata. No target
    # request here; the native detail read rechecks its relation and field grant.
    detail=s.get('_detail');detail_links=set();detail_targets=[];detail_public=None
    if detail is not None:
        for row in items:
            found=row.cssselect(detail['selector']);check(len(found)==1,'view-detail-not-granted');a=found[0]
            target=a.get('href');check(a is not link and a not in detail_links and a.tag=='a' and public_path(target) and target in detail['targetFields'] and 'target' not in a.attrib and 'download' not in a.attrib and 'disabled' not in a.attrib and a.get('aria-disabled','').lower()!='true' and all(isinstance(c,etree._Comment) for c in a),'view-detail-not-granted')
            detail_links.add(a);detail_targets.append(target)
        check(set(doc.cssselect(detail['selector']))==detail_links,'view-detail-not-granted')
        if detail_targets:
            detail_public={'name':detail['name'],'selector':detail['selector'],'targets':detail_targets,'fields':[{'target':p,'selectors':list(detail['targetFields'][p])} for p in dict.fromkeys(detail_targets)]}
    for el in elems:
        if append and el is link:continue
        # Never fetch nested assets or accept a page that asks a browser to act. Roots cannot hide nonpublic content.
        check(el.tag not in ('base','script','style','iframe','frame','frameset','object','embed','form','input','button','textarea','select','link','svg','math','template','noscript','canvas','audio','video') and not any(k.lower().startswith('on') or k.lower() in ('src','srcset','action','http-equiv','style','hidden','aria-hidden','inert') for k in el.attrib),'view-not-static')
        check(el.tag!='a' or 'href' not in el.attrib or el is link or el in detail_links,'view-not-static')
    cfg=s['_view']
    table_mode=cfg['list'].startswith('tr.');table_owner=None
    recordset=set(items);rows=[];row_hits=[]
    for row in items:
        check(not any(a in recordset for a in row.iterancestors()),'view-ambiguous-row')
        if table_mode:
            parent=row.getparent();table=parent.getparent() if parent is not None and parent.tag=='tbody' else parent
            check(table is not None and table.tag=='table' and not list(table.iterancestors('table')),'view-ambiguous-table')
            if table_owner is None:
                table_owner=table
                check(not table.xpath('.//table') and not table.xpath('.//td[@rowspan and @rowspan!="1"]|.//td[@colspan and @colspan!="1"]|.//th[@rowspan and @rowspan!="1"]|.//th[@colspan and @colspan!="1"]'),'view-ambiguous-table')
            check(table is table_owner,'view-ambiguous-table')
        vals=[];hits_row=[]
        for f in cfg['fields']:
            hits=row.cssselect(f['selector']);check(len(hits)==1 and all(isinstance(c,etree._Comment) for c in hits[0]),'view-field-not-single')
            if table_mode:check(hits[0].getparent() is row,'view-ambiguous-table')
            val=' '.join(''.join(hits[0].itertext()).split());check(len(val)<=350,'view-size-limit');vals.append(val);hits_row.append(hits[0])
        rows.append(vals);row_hits.append(hits_row)
    out={'path':path,'list':cfg['list'],'fields':cfg['fields'],'rows':rows}
    if nxt:out['next']={**nxt,'label':caption}
    if detail_public is not None:out['detail']=detail_public
    chain=[]
    for candidate in s.get('_pagerPaths',()):
        if candidate not in authority['allowed'] or not authority['rules'].can_fetch('OpenSilkOrdinary',origin+candidate):break
        chain.append(candidate)
    if len(chain)>1 and len(dumps({**out,'pagerPaths':chain}).encode('utf8'))<=65536:out['pagerPaths']=chain
    check(len(dumps(out).encode('utf8'))<=65536,'view-size-limit')
    if 'inspectable' in v or 'inspect' in v:
        verified=[]
        for selector in s.get('_view_page_text',()):
            if selector=='title':
                if title_proof(doc):verified.append('title')
                continue
            matches=doc.cssselect(selector)
            if len(matches)!=1:continue
            target=matches[0]
            if target in recordset or any(a in recordset for a in target.iterancestors()) or any(a in recordset for a in target.iterdescendants()):continue
            if not all(isinstance(c,etree._Comment) for c in target):continue
            verified.append(selector)
        if verified and len(dumps({**out,'pageTextSelectors':verified}).encode('utf8'))<=65536:out['pageTextSelectors']=verified
        from ordinary_element_facts import revision,probe
        key=revision(doc,out,items,link)
        row_selectors=row_text_proof(cfg,row_hits) if frame_proof is None else None
        if row_selectors:
            proof_out={**out,'rowTextSelectors':row_selectors}
            proof_key=revision(doc,proof_out,items,link)
            if len(dumps({**proof_out,'inspectionKey':proof_key}).encode('utf8'))<=65536:
                out=proof_out;key=proof_key
        if 'inspect' in v:
            req=v['inspect'];check(req['revision']==key,'inspect-revision-changed')
            return probe(raw,doc,link,out,req,origin+path)
        revised={**out,'inspectionKey':key}
        if len(dumps(revised).encode('utf8'))<=65536:return revised # Do not break a previously valid near-limit view just to attach optional inspection.
    return out
