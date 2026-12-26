"""Two real, isolated adapters for signed-off ordinary text lists on owner-published loopback pages."""
import contextlib,http.client,time
from urllib.parse import urlsplit
from ordinary_task_core import StopRun,check,confirm_page,running,record_adapter,next_target,finish_rows,wait_navigation,seconds_left,authorize
from ordinary_publisher_retry import before_read,request_wait,ReopenPage
from ordinary_row_policy import Rows
from ordinary_value_cleaners import transform
from ordinary_append_task import active as is_append,inspect_raw,finish_append,deadline as append_left

_PUBLIC_TAGS = ('a','article','section','li','tr','td','p','div','span','h1','h2','h3','h4','h5','h6','strong','time')
_PUBLIC_TEXT_SELECTOR = ':is('+','.join(_PUBLIC_TAGS)+')'

def clean_value(v):
    result=' '.join(v.split());check(len(result)<=4096,'field-value-too-long');return result
def meta_values(s,read_titles):
    fields=[f for f in s['fields'] if f.get('extract') in ('page-url','page-title','fixed','run-time')]
    if not fields:return {}
    title_requested=any(f['extract']=='page-title' for f in fields)
    if title_requested:
        # Only read title after rechecking its explicit publisher declaration.
        approved=s.get('_linkPlan')
        authorize(s)
        if approved is not None:check(s.get('_linkPlan')==approved,'link-not-granted')
    from ordinary_meta_fields import compose_meta_values
    try:return compose_meta_values(fields,s['origin'],s['paths'][0],s.get('_referenceUtc'),read_titles() if title_requested else None)
    except ValueError:raise StopRun('meta-value-unconfirmed')

def link_values(s,body):
    if '_linkPlan' not in s:return None
    # Recheck exact explicit publisher metadata and robots before accepting any inert link value.
    approved=s['_linkPlan']
    authorize(s)
    check(s['_linkPlan']==approved,'link-not-granted')
    from ordinary_link_values import checked_link_values
    try:return checked_link_values(approved,body)
    except ValueError:raise StopRun('link-value-unconfirmed')

def collect_scrapy(res,s):
    from lxml.etree import XPath
    from parsel.csstranslator import css2xpath
    check(not res.css('form,iframe,frame,input[type=password],meta[http-equiv="refresh"]'),'interactive-page')
    links=link_values(s,res.body);source=res.css(s['list']);check(0<len(source)<=250,'no-rows-or-row-limit');check(links is None or len(links)==len(source),'link-value-unconfirmed');data=Rows(s);page_values=meta_values(s,lambda:[''.join(t.xpath('.//text()').getall()) for t in res.css('title')])
    # Use Scrapy's own HTML selector translation, compiling once per page.
    # Plain text results must not retain references to the document tree.
    queries = {f['name']: XPath(css2xpath(f['selector'])) for f in s['fields'] if f['name'] not in page_values}
    text = XPath('.//text()[not(ancestor::script or ancestor::style)]', smart_strings=False)
    for i,r in enumerate(source[:s.get('maxRowsPerPage',250)]):
        record={}
        for f in s['fields']:
            if f['name'] in page_values:record[f['name']]=page_values[f['name']];continue
            find=queries[f['name']]
            hits=find(res.selector.root) if f.get('scope')=='page' else [v for v in find(r.root) if v is not r.root]
            if not hits and 'missingText' in f:
                data.missing_count+=1;record[f['name']]=transform(f['missingText'],f.get('cleaners',()));continue
            check(len(hits)==1,'field-missing-or-ambiguous')
            if f.get('extract')=='href':
                check(links is not None and hits[0].tag=='a' and hits[0].get('href')==links[i],'link-value-unconfirmed');record[f['name']]=links[i];continue
            check(hits[0].tag in _PUBLIC_TAGS,'unsupported-value')
            record[f['name']]=transform(clean_value(' '.join(text(hits[0]))),f.get('cleaners',()))
            if f.get('scope')=='page':page_values[f['name']]=record[f['name']]
        if not data.add(record):break
    return data

def scrapy_next(res,s):
    if 'pagination' not in s:return 'end',''
    hit=res.css(s['pagination']['next'])
    if not hit:return 'end',''
    if len(hit)!=1:return 'pagination-ambiguous',''
    el=hit[0]
    if el.root.tag!='a':return 'next-not-an-anchor',''
    if 'disabled' in el.attrib or el.attrib.get('aria-disabled','').lower()=='true':return 'end',''
    return 'link',el.attrib.get('href','')
def playwright_next(page,s):
    if 'pagination' not in s:return 'end',''
    el=page.locator(s['pagination']['next']);n=el.count()
    if not n:return 'end',''
    if n!=1:return 'pagination-ambiguous',''
    if el.and_(page.locator('a')).count()!=1:return 'next-not-an-anchor',''
    if el.get_attribute('disabled') is not None or (el.get_attribute('aria-disabled') or '').lower()=='true':return 'end',''
    return 'link',el.get_attribute('href') or ''

def scrapy_run(c,j,s):
    import scrapy
    from scrapy.crawler import CrawlerProcess
    from scrapy.settings import Settings
    proof={'engine':'scrapy','adapter':('Scrapy CrawlerProcess / declared JSON fields' if s.get('format')=='public-json' else 'Scrapy CrawlerProcess / HTTP response selectors'),'version':scrapy.__version__}
    failure=[];timeout=s['timeoutMs']/1000
    def capture(reason):
        failure.append(reason);return None
    class Ordinary(scrapy.Spider):
        name='opensilk_ordinary_text'
        def one(self,idx,path,repeat=False):
            if not repeat:wait_navigation(c,j,s,idx,path)
            before_read(c,j,s,path);running(c,j);opts=({'download_timeout':min(5,timeout,append_left(s))} if is_append(s) else {});return scrapy.Request(s['origin']+path,headers=({'HX-Request':'true'} if is_append(s) and idx else {}),dont_filter=repeat,callback=self.read,errback=self.failed,cb_kwargs={'idx':idx,'path':path},meta={'handle_httpstatus_all':True,**opts})
        async def start(self):
            try:
                record_adapter(c,j,proof);s['_actual']='scrapy';target=next_target(c,j,s)
                if target is not None:yield self.one(*target)
            except StopRun as e:capture(e.reason)
        def failed(self,failure_info):
            try:running(c,j)
            except StopRun as e:return capture(e.reason)
            return capture('request-timeout' if 'timeout' in (type(failure_info.value).__name__+str(failure_info.value)).lower() else 'ordinary-http-failed')
        def read(self,res,idx,path):
            try:
                check(res.url==s['origin']+path,'redirect')
                header=lambda k:res.headers.get(k,b'').decode('latin1')
                try:request_wait(c,j,s,path,res.status,header)
                except ReopenPage:
                    yield self.one(idx,path,True);return
                confirm_page(s,res.status,header);check(len(res.body)<=262144 and len(res.body)==int(header('content-length')),'invalid-body-length')
                running(c,j)
                if is_append(s):
                    meta=inspect_raw(res.body,s,path,idx,res.headers.keys());data=collect_scrapy(res,s).data if meta[0] else [];finish_append(c,j,s,idx,path,meta,data)
                elif s.get('format')=='public-json':
                    from ordinary_public_json import collect_json
                    data=collect_json(res.body,s);finish_rows(c,j,s,idx,path,data,lambda:('end',''))
                else:
                    data=collect_scrapy(res,s);finish_rows(c,j,s,idx,path,data,lambda:scrapy_next(res,s))
                target=next_target(c,j,s)
                if target is not None:yield self.one(*target)
            except StopRun as e:capture(e.reason)
            except Exception:capture('ordinary-parse-error')
    settings=Settings({'USER_AGENT':'OpenSilkOrdinary/1','ROBOTSTXT_USER_AGENT':'OpenSilkOrdinary','ROBOTSTXT_OBEY':True,'COOKIES_ENABLED':False,'TELNETCONSOLE_ENABLED':False,'REDIRECT_ENABLED':False,'METAREFRESH_ENABLED':False,'RETRY_ENABLED':False,'HTTPPROXY_ENABLED':False,'DOWNLOAD_MAXSIZE':262144,'DOWNLOAD_TIMEOUT':timeout,'DOWNLOAD_WARNSIZE':262144,'CONCURRENT_REQUESTS':1,'LOG_ENABLED':False,'HTTPCACHE_ENABLED':False,'DOWNLOAD_DELAY':0,'COMPRESSION_ENABLED':False})
    controller=CrawlerProcess(settings=settings);crawler=controller.create_crawler(Ordinary)
    deferred=controller.crawl(crawler);deferred.addErrback(lambda f:capture('scrapy-start-failed'));controller.start(install_signal_handlers=False)
    if failure:raise StopRun(failure[0])
    check(next_target(c,j,s) is None,'scrapy-did-not-finish')
    return proof

def ordinary_body(c,j,s,path,end,fragment=False):
    """Fetch only the single granted path, enforcing headers before consuming at most 256 KiB, no redirects."""
    con=http.client.HTTPConnection('127.0.0.1',urlsplit(s['origin']).port,timeout=seconds_left(end))
    try:
        con.request('GET',path,headers={'User-Agent':'OpenSilkOrdinary/1','Accept':'text/html','Accept-Encoding':'identity',**({'HX-Request':'true'} if fragment else {})});sock=con.sock;sock.settimeout(seconds_left(end));r=con.getresponse();header=lambda k:r.getheader(k,'');request_wait(c,j,s,path,r.status,header);confirm_page(s,r.status,header)
        if is_append(s):
            from ordinary_append_task import headers_ok
            headers_ok(r.headers.keys())
        expect=int(r.getheader('Content-Length'));chunks=[];n=0
        while n<expect:
            running(c,j);sock.settimeout(seconds_left(end));part=r.read1(min(32768,expect-n))
            check(part,'invalid-body-length');chunks.append(part);n+=len(part)
        seconds_left(end);check(n==expect,'invalid-body-length');return b''.join(chunks)
    except TimeoutError:raise StopRun('request-timeout')
    finally:con.close()

# A fixed expression on the script-disabled, isolated document. Only simple
# row-relative text selectors qualify. No task-supplied code or attributes.
_READ_TEXT_BATCH = """(rows, {start, end, selectors, allowed}) =>
    rows.slice(start, end).map(row => selectors.map(selector => {
        const nodes = row.querySelectorAll(selector);
        if (!nodes.length) return null;
        if (nodes.length !== 1) return {error: 'field-missing-or-ambiguous'};
        const node = nodes[0];
        if (!(node instanceof HTMLElement) || !node.matches(allowed))
            return {error: 'unsupported-value'};
        return node.innerText;
    }))"""

def _batch_text(c,j,s,locator,limit,data,end):
    fields=s['fields']
    selectors=[f['selector'] for f in fields]
    for start in range(0,limit,16):
        running(c,j)
        seconds_left(end)
        stop=min(start+16,limit)
        values=locator.evaluate_all(_READ_TEXT_BATCH, {
            'start':start,'end':stop,'selectors':selectors,'allowed':_PUBLIC_TEXT_SELECTOR,
        })
        seconds_left(end)
        check(len(values)==stop-start,'no-rows-or-row-limit')
        for cells in values:
            record={}
            check(len(cells)==len(fields),'field-missing-or-ambiguous')
            for field,value in zip(fields,cells):
                if value is None:
                    check('missingText' in field,'field-missing-or-ambiguous')
                    data.missing_count+=1
                    value=field['missingText']
                elif isinstance(value,dict):
                    raise StopRun(value['error'])
                record[field['name']]=transform(clean_value(value),field.get('cleaners',()))
            if not data.add(record):return
    seconds_left(end)

def playwright_run(c,j,s):
    from playwright.sync_api import sync_playwright,TimeoutError as PWTimeout
    with sync_playwright() as pw:
        browser=pw.chromium.launch(channel='chrome',headless=True)
        ctx=None
        try:
            proof={'engine':'playwright','adapter':'Playwright Chromium DOM / bounded owner HTTP, no redirects','version':browser.version}
            record_adapter(c,j,proof);s['_actual']='playwright'
            append=is_append(s)
            batch_text=not append and 'viewport' not in s and not s.get('rowRules') and all(
                'scope' not in f and 'extract' not in f and ' ' not in f['selector']
                for f in s['fields']
            )
            # One isolated tab per plain text job. Each navigation can consume
            # exactly one already-authorized response. Never forward requests.
            pending=None
            def only(route):
                nonlocal pending
                req=route.request
                if pending is not None and req.url==pending[0] and req.method=='GET' and req.is_navigation_request() and req.frame==page.main_frame:
                    payload=pending[1]
                    pending=None
                    route.fulfill(status=200,headers={'content-type':'text/html; charset=utf-8','content-security-policy':"default-src 'none'; form-action 'none'; frame-src 'none'; base-uri 'none'"},body=payload)
                else:route.abort()
            while (target:=next_target(c,j,s)) is not None:
                idx,path=target;wait_navigation(c,j,s,idx,path);before_read(c,j,s,path);end=time.monotonic()+s['timeoutMs']/1000
                address=s['origin']+path
                if append:running(c,j);end=min(end,time.monotonic()+min(5,append_left(s)))
                try:body=ordinary_body(c,j,s,path,end,append and idx>0)
                except ReopenPage:
                    before_read(c,j,s,path);end=time.monotonic()+s['timeoutMs']/1000;body=ordinary_body(c,j,s,path,end)
                meta=inspect_raw(body,s,path,idx,[]) if append else None
                links=link_values(s,body);running(c,j)
                try:
                    if ctx is None:
                        ctx=browser.new_context(java_script_enabled=False,accept_downloads=False,service_workers='block')
                        page=ctx.new_page()
                        page.set_default_timeout(s['timeoutMs'])
                        ctx.route('**/*',only)
                    pending=(address,body)
                    page.goto(address,wait_until='domcontentloaded',timeout=max(1,int(seconds_left(end)*1000)))
                    seconds_left(end)
                    check(pending is None and page.url==address,'unexpected-navigation')
                    check(not page.locator('form,iframe,frame,input[type="password"],meta[http-equiv="refresh"]').count(),'interactive-page')
                    sc=page.locator(s['list']);count=sc.count();check((0<=count<=120 and count==len(meta[0]) if meta is not None else 0<count<=250),'no-rows-or-row-limit');check(links is None or count==len(links),'link-value-unconfirmed');data=Rows(s);page_values=meta_values(s,lambda:page.locator('title').all_text_contents());last_running_check=0.0
                    def read_one(i):
                        nonlocal last_running_check
                        # In viewport mode the separate scroll budget covers the interval, not the navigation timeout.
                        now=time.monotonic()
                        if 'viewport' not in s:check(now<end,'request-timeout')
                        if i==0 or now-last_running_check>=0.05:
                            running(c,j);last_running_check=now
                        row={};el=sc.nth(i)
                        for f in s['fields']:
                            if 'viewport' not in s:check(time.monotonic()<end,'request-timeout')
                            if f['name'] in page_values:row[f['name']]=page_values[f['name']];continue
                            scope=page if f.get('scope')=='page' else el
                            v=scope.locator(f['selector']);n=v.count()
                            if not n and 'missingText' in f:
                                data.missing_count+=1;row[f['name']]=transform(f['missingText'],f.get('cleaners',()));continue
                            check(n==1,'field-missing-or-ambiguous')
                            if f.get('extract')=='href':
                                check(links is not None and v.and_(page.locator('a')).count()==1 and v.get_attribute('href')==links[i],'link-value-unconfirmed');row[f['name']]=links[i];continue
                            # Select only supported public text elements; never read form values, hidden scripts or other attributes.
                            public=scope.locator(_PUBLIC_TEXT_SELECTOR).and_(v)
                            check(public.count()==1,'unsupported-value');row[f['name']]=transform(clean_value(public.inner_text()),f.get('cleaners',()))
                            if f.get('scope')=='page':page_values[f['name']]=row[f['name']]
                        return data.add(row)
                    report=None
                    if 'viewport' in s:
                        from ordinary_viewport import read_viewport
                        with c:c.execute("UPDATE os_ordinary_job SET reason='reading-viewport' WHERE id=? AND state='running'",(j,))
                        try:report=read_viewport(c,j,page,sc,s,idx,read_one)
                        except PWTimeout:raise StopRun('viewport-timeout')
                        finally:
                            with c:c.execute("UPDATE os_ordinary_job SET reason='' WHERE id=? AND reason='reading-viewport'",(j,))
                    elif batch_text:
                        _batch_text(c,j,s,sc,min(count,s.get('maxRowsPerPage',250)),data,end)
                    else:
                        for i in range(min(count,s.get('maxRowsPerPage',250))):
                            if not read_one(i):break
                    if meta is not None:finish_append(c,j,s,idx,path,meta,data.data)
                    else:
                        finish_rows(c,j,s,idx,path,data,lambda:playwright_next(page,s),report)
                except PWTimeout:raise StopRun('request-timeout')
                finally:
                    pending=None
                    if not batch_text and ctx is not None:
                        ctx.close()
                        ctx=None
            return proof
        finally:
            try:
                if ctx is not None:ctx.close()
            finally:browser.close()
