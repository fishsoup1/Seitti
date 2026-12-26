"""Bounded result-only export from committed ordinary rows. No remote client or caller-supplied filesystem path."""
from __future__ import annotations
import csv,hashlib,html,json,os,re,sqlite3,stat,tempfile
from datetime import datetime
from pathlib import Path
from ordinary_task_core import StopRun,check,dumps,job,plan
FORMATS={'Csv':'csv','Json':'json','Jsonl':'jsonl','Xlsx':'xlsx','Sqlite':'sqlite','Xml':'xml','Html':'html','Markdown':'md'}
MAX_BYTES=192*1024*1024
_SAFE_NAME_RE=re.compile(r'[^A-Za-z0-9\u4e00-\u9fff _-]')
_FORMULA_RE=re.compile(r'^\s*[=+\-@]|^[\t\r\n]')
_MD_ESC_RE=re.compile(r'([\\|\[\]()*_~\x60])')
_XML_BAD_RE=re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]')
def validate(e):
    check(isinstance(e,dict) and set(e)=={'format','template','empty'} and isinstance(e['format'],str) and e['format'] in FORMATS and type(e['empty']) is bool,'invalid-ordinary-auto-export')
    t=e['template'];check(isinstance(t,str) and 1<=len(t)<=72 and re.fullmatch(r'(?:(?:\{(?:task|date|time|runId)\})|[A-Za-z0-9\u4e00-\u9fff _-])+',t),'invalid-ordinary-export-name')
def _reparse(p):return p.is_symlink() or bool(getattr(p.lstat(),'st_file_attributes',0)&getattr(stat,'FILE_ATTRIBUTE_REPARSE_POINT',1024))
def _save(c,j,s,out):
    p=plan(s,job(c,j));p['autoExport']=out
    with c:c.execute('UPDATE os_ordinary_job SET page_plan=? WHERE id=?',(dumps(p),j))
def _stage_before_retry(folder,j,receipt):
    name=receipt.get('stageName');identity=receipt.get('stageIdentity')
    if not (isinstance(name,str) and re.fullmatch(r'\.opensilk-'+re.escape(j)+r'-[A-Za-z0-9_]{5,32}\.part',name) and isinstance(identity,list) and len(identity)==2):return None
    p=folder/name
    try:st=p.lstat()
    except FileNotFoundError:return None
    # Never remove a replacement, link or unrelated file accidentally placed at the recorded pathname.
    return p if stat.S_ISREG(st.st_mode) and not _reparse(p) and [st.st_dev,st.st_ino]==identity else None
def _safe_name(s,j,time_,e):
    safe=_SAFE_NAME_RE.sub('_',s['name']).strip(' ._')[:45] or '任务'
    date=datetime.fromtimestamp(time_);name=e['template']
    for k,v in {'task':safe,'date':date.strftime('%Y-%m-%d'),'time':date.strftime('%H%M%S'),'runId':j}.items():name=name.replace('{'+k+'}',v)
    return j+'_'+(name.strip(' ._')[:110] or '任务')+'.'+FORMATS[e['format']]
def _cells(c,j,cols):
    for r, in c.execute('SELECT data FROM os_ordinary_row WHERE job=? ORDER BY idx,seq',(j,)):
        v=json.loads(r);check(isinstance(v,dict) and set(v)==set(cols) and all(isinstance(v.get(k),str) for k in cols),'export-row-shape')
        yield [v[k] for k in cols]
def _quote(x):return "'"+x if _FORMULA_RE.match(x) else x
def _write(tmp,c,j,cols,fmt):
    if fmt=='Xlsx':
        try:import xlsxwriter
        except ImportError:raise StopRun('export-xlsx-unavailable')
        with xlsxwriter.Workbook(str(tmp),{'constant_memory':True,'strings_to_formulas':False,'strings_to_urls':False,'tmpdir':str(tmp.parent)}) as bk:
            ws=bk.add_worksheet('采集结果');ws.freeze_panes(1,0)
            for col,v in enumerate(cols):check(ws.write_string(0,col,v)==0,'export-cell-limit')
            for i,items in enumerate(_cells(c,j,cols),1):
                for col,v in enumerate(items):check(ws.write_string(i,col,v)==0,'export-cell-limit')
        return
    if fmt=='Sqlite':
        check(len({k.casefold() for k in cols})==len(cols) and all('\x00' not in k for k in cols),'export-sqlite-column-conflict')
        db=sqlite3.connect(tmp)
        try:
            sql=','.join('"'+k.replace('"','""')+'" TEXT NOT NULL' for k in cols)
            with db:
                db.execute('CREATE TABLE records ('+sql+')');db.executemany('INSERT INTO records VALUES ('+','.join('?' for _ in cols)+')',_cells(c,j,cols))
        finally:db.close()
        return
    from xml.sax.saxutils import escape,quoteattr
    def md(t):
        t=html.escape(t,quote=True);t=_MD_ESC_RE.sub(r'\\\1',t)
        return t.replace('\r',' ').replace('\n','<br>')
    if fmt=='Xml':
        check(not any(_XML_BAD_RE.search(v) for v in cols),'export-xml-invalid-text')
    with tmp.open('w',encoding='utf-8-sig' if fmt=='Csv' else 'utf-8',newline='') as f:
        if fmt=='Csv':
            wr=csv.writer(f,lineterminator='\r\n',quoting=csv.QUOTE_ALL);wr.writerow([_quote(k) for k in cols])
        elif fmt=='Json':f.write('[')
        elif fmt=='Xml':f.write('<?xml version="1.0" encoding="utf-8"?>\n<records>\n')
        elif fmt=='Html':f.write('<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"><title>采集结果</title><table><thead><tr>'+''.join('<th>'+html.escape(k)+'</th>' for k in cols)+'</tr></thead><tbody>\n')
        elif fmt=='Markdown':f.write('| '+' | '.join(map(md,cols))+' |\n| '+' | '.join('---' for _ in cols)+' |\n')
        for i,items in enumerate(_cells(c,j,cols)):
            if fmt=='Csv':wr.writerow([_quote(x) for x in items])
            elif fmt in ('Json','Jsonl'):f.write((',' if fmt=='Json' and i else '')+dumps(dict(zip(cols,items)))+('\n' if fmt=='Jsonl' else ''))
            elif fmt=='Xml':
                check(not any(_XML_BAD_RE.search(v) for v in items),'export-xml-invalid-text')
                f.write('<record>'+''.join('<field name='+quoteattr(k)+'>'+escape(v)+'</field>' for k,v in zip(cols,items))+'</record>\n')
            elif fmt=='Html':f.write('<tr>'+''.join('<td>'+html.escape(v)+'</td>' for v in items)+'</tr>\n')
            elif fmt=='Markdown':f.write('| '+' | '.join(map(md,items))+' |\n')
            if i%64==0:check(f.tell()<=MAX_BYTES,'export-size-limit')
        if fmt=='Json':f.write(']\n')
        if fmt=='Xml':f.write('</records>\n')
        if fmt=='Html':f.write('</tbody></table>\n')
def _signature(path):
    st=path.lstat();check(stat.S_ISREG(st.st_mode) and not _reparse(path) and st.st_size<=MAX_BYTES,'export-file-conflict')
    with path.open('rb') as f:return st.st_size,hashlib.file_digest(f,'sha256').hexdigest()
def publish(c,dbpath,j):
    # Caller holds the same per-run OS lock as start/resume; concurrent retries cannot race.
    r=job(c,j);s=json.loads(r['spec']);e=s.get('autoExport');check(e and r['state']=='completed','export-not-ready')
    p=plan(s,r);prior=p.get('autoExport',{});count=c.execute('SELECT count(*) FROM os_ordinary_row WHERE job=?',(j,)).fetchone()[0]
    if prior.get('state') in ('saved','skipped'):return
    done={'state':'pending','rows':count,'format':e['format']}
    if count==0 and not e['empty']:_save(c,j,s,{**done,'state':'skipped'});return
    tmp=None
    try:
        check(c.execute('SELECT coalesce(sum(length(CAST(data AS BLOB))),0) FROM os_ordinary_row WHERE job=?',(j,)).fetchone()[0]<=64*1024*1024,'export-size-limit')
        folder=Path(dbpath).parent/'exports';folder.mkdir(exist_ok=True)
        check(folder.is_dir() and not _reparse(folder),'export-directory-unavailable')
        filename=_safe_name(s,j,r['updated'],e);target=folder/filename;previous_stage=_stage_before_retry(folder,j,prior)
        if target.exists() or target.is_symlink():
            check(prior.get('phase')=='publishing' and prior.get('filename')==filename,'export-file-conflict')
            size,digest=_signature(target);check((size,digest)==(prior.get('bytes'),prior.get('digest')),'export-file-conflict')
            if previous_stage is not None:previous_stage.unlink()
        else:
            if previous_stage is not None:previous_stage.unlink()
            fd,name=tempfile.mkstemp(prefix='.opensilk-'+j+'-',suffix='.part',dir=folder);os.close(fd);tmp=Path(name);st=tmp.lstat();stage={'stageName':tmp.name,'stageIdentity':[st.st_dev,st.st_ino]}
            _save(c,j,s,{**done,**stage,'phase':'writing','filename':filename})
            _write(tmp,c,j,[f['name'] for f in s['fields']],e['format']);size,digest=_signature(tmp)
            with tmp.open('rb+') as f:f.flush();os.fsync(f.fileno())
            _save(c,j,s,{**done,**stage,'phase':'publishing','filename':filename,'bytes':size,'digest':digest})
            # Link publication is atomic and refuses all collisions, including a racing unrelated file.
            try:os.link(tmp,target)
            except FileExistsError:raise StopRun('export-file-conflict')
        _save(c,j,s,{**done,'state':'saved','path':str(target),'bytes':size,'digest':digest})
    except (StopRun,OSError,sqlite3.Error,ValueError,UnicodeError) as ex:
        _save(c,j,s,{**done,'state':'failed','error':ex.reason if isinstance(ex,StopRun) else 'export-write-failed'})
    except Exception:
        _save(c,j,s,{**done,'state':'failed','error':'export-write-failed'})
    finally:
        if tmp is not None:
            try:tmp.unlink(missing_ok=True)
            except OSError:pass
