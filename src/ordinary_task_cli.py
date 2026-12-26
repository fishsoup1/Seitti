"""Product-owned ordinary local-task entry; isolated from the historical general driver.

Use: python -I -B <this_file> --db <dedicated.sqlite> create --spec <task.json>
Then: ... start <id> --confirm  /  resume <id> --confirm  /  pause|stop|status|rows <id>.
"""
import argparse,json,os,re,sqlite3,sys,time
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parent))
from ordinary_task_core import StopRun,check,valid,authorize,db,create,job,status,rows,control,exclusive,finish,dumps,history,sample,result_page,task_history

def signal_path(path,j):
    check(re.fullmatch(r'[0-9a-f]{32}',j),'invalid-task-id')
    return Path(path).with_name('.stop-'+j+'.requested')
def request_signal(path,j):
    if os.name!='nt' or os.environ.get('OPENSILK_ORDINARY_MANAGED_WINDOWS')!='1':return
    try:fd=os.open(signal_path(path,j),os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600)
    except FileExistsError:return
    with os.fdopen(fd,'wb') as out:out.write(('OpenSilkStopV1:'+j).encode('ascii'));out.flush();os.fsync(out.fileno())
def settle_stop(c,path,j):
    r=job(c,j)
    if r['state']=='running' and r['request']=='stop':
        try:
            with exclusive(path,j):
                r=job(c,j)
                if r['state']=='running' and r['request']=='stop':finish(c,j,'requested-stop')
        except StopRun as e:
            if e.reason!='already-running':raise
    # Keep the tiny immutable stop receipt. Never delete or overwrite a file via an observed pathname.
    return status(c,j)

def run(c,path,j,mode):
    with exclusive(path,j):
        r=job(c,j);s=valid(json.loads(r['spec']))
        check(r['state'] in (('draft',) if mode=='start' else ('paused','running')),'start-or-resume-not-allowed')
        # The OS lock proves there is no active peer if a killed process left 'running'.
        # Honor an outstanding stop after abrupt exit rather than clearing it on Resume.
        if r['state']=='running' and r['request']=='stop':finish(c,j,'requested-stop');return status(c,j)
        from ordinary_row_policy import needs_reference,dateval
        reference=r['reference_utc']
        if needs_reference(s) or any(f.get('extract')=='run-time' for f in s['fields']):
            from datetime import datetime,timezone
            if not reference:
                check(mode=='start','missing-date-reference')
                reference=datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z')
            check(isinstance(reference,str) and re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z',reference) and dateval(reference) is not None,'invalid-date-reference')
            s['_referenceUtc']=reference
        with c:c.execute("UPDATE os_ordinary_job SET state='running',request='',reason='',updated=?,reference_utc=? WHERE id=?",(time.time(),reference,j))
        try:
            from ordinary_append_task import active as is_append
            if is_append(s):s['_appendEnd']=time.monotonic()+30
            if s.get('format')=='declared-frame':
                from ordinary_frame_job import run as run_frame
                proof=run_frame(c,j,s)
            elif s.get('format')=='declared-detail':
                from ordinary_detail_job import run as run_detail
                proof=run_detail(c,j,s)
            else:
                s['_grant']=authorize(s)
                if s['engine']=='playwright' or (s['engine']=='auto' and 'viewport' in s):
                    from ordinary_task_adapters import playwright_run
                    proof=playwright_run(c,j,s)
                else:
                    from ordinary_task_adapters import scrapy_run
                    proof=scrapy_run(c,j,s)
            with c:c.execute('UPDATE os_ordinary_job SET proof=? WHERE id=?',(dumps(proof),j))
            finish(c,j,'done')
        except KeyboardInterrupt:finish(c,j,'requested-pause')
        except StopRun as e:finish(c,j,e.reason)
        except TimeoutError:finish(c,j,'request-timeout')
        except (ConnectionError,OSError):finish(c,j,'ordinary-transport-failed')
        except Exception:finish(c,j,'ordinary-adapter-failed')
        if 'autoExport' in s and job(c,j)['state']=='completed':
            from ordinary_local_export import publish
            publish(c,path,j)
        return status(c,j)

def _recovery_module():
    try:
        import ordinary_detail_recovery as m
    except ModuleNotFoundError:
        sys.path.insert(0,str(Path(__file__).resolve().parent/'ordinary_detail_recovery_module'))
        import ordinary_detail_recovery as m
    return m

def main(argv=None):
    parser=argparse.ArgumentParser();parser.add_argument('--db',required=True);args=parser.add_subparsers(dest='cmd',required=True)
    group=args.add_parser('create').add_mutually_exclusive_group(required=True);group.add_argument('--spec');group.add_argument('--spec-stdin',action='store_true')
    args.add_parser('page-view').add_argument('--spec-stdin',action='store_true',required=True)
    args.add_parser('detail-preview').add_argument('--spec-stdin',action='store_true',required=True)
    for name in ('frame-list','frame-preview'):args.add_parser(name).add_argument('--spec-stdin',action='store_true',required=True)
    for name in ('detail-replay-review','detail-replay-create'):
        q=args.add_parser(name);q.add_argument('id');q.add_argument('--query-stdin',required=True,action='store_true')
    for name in ('detail-recovery-review','detail-recovery-create'):
        q=args.add_parser(name);q.add_argument('id');q.add_argument('--query-stdin',required=True,action='store_true')
    args.add_parser('list');args.add_parser('task-history').add_argument('--query-stdin',required=True,action='store_true')
    page=args.add_parser('page');page.add_argument('id');page.add_argument('--query-stdin',required=True,action='store_true')
    for name in ('start','resume','pause','stop','status','rows','sample','retry-export'):
        sub=args.add_parser(name);sub.add_argument('id')
        if name in ('start','resume'):
            confirm=sub.add_mutually_exclusive_group();confirm.add_argument('--confirm',action='store_true');confirm.add_argument('--confirm-stdin',action='store_true')
    a=parser.parse_args(argv)
    if a.cmd=='page-view':
        raw=sys.stdin.buffer.read(513);check(0<len(raw)<=512,'invalid-view-request')
        from ordinary_page_view import view
        print(dumps(view(json.loads(raw.decode('utf8')))),flush=True);return 0
    if a.cmd in ('frame-list','frame-preview'):
        data=sys.stdin.buffer.read(2049);check(0<len(data)<=2048,'invalid-frame-request')
        from ordinary_frame_view import list_frames,preview
        try:v=json.loads(data.decode('utf8'))
        except (ValueError,UnicodeError):raise StopRun('invalid-frame-request')
        print(dumps((list_frames if a.cmd=='frame-list' else preview)(v)),flush=True);return 0
    if a.cmd=='detail-preview':
        data=sys.stdin.buffer.read(8193);check(0<len(data)<=8192,'invalid-detail-sample')
        from ordinary_detail_preview import preview
        print(dumps(preview(json.loads(data.decode('utf-8')))),flush=True);return 0
    path=Path(a.db);check(a.cmd in ('create','list','task-history') or path.is_file(),'task-database-not-found');con=db(path)
    try:
        if a.cmd=='create':
            if a.spec_stdin:
                data=sys.stdin.buffer.read(65537);check(0<len(data)<=65536,'spec-too-large')
            else:
                source=Path(a.spec);check(source.stat().st_size<=65536,'spec-too-large');data=source.read_bytes()
            try:s=json.loads(data.decode('utf-8-sig'))
            except (ValueError,UnicodeError):raise StopRun('invalid-task-json')
            out=status(con,create(con,s))
        elif a.cmd in ('detail-replay-review','detail-replay-create'):
            from ordinary_detail_replay import review_detail_replay,new_detail_replay_spec
            raw=sys.stdin.buffer.read(1025);check(0<len(raw)<=1024,'detail-replay-not-available')
            try:q=json.loads(raw.decode('utf8'))
            except (ValueError,UnicodeError):raise StopRun('detail-replay-not-available')
            make=a.cmd=='detail-replay-create';check(isinstance(q,dict) and set(q)==({'owner','revision','confirmed'} if make else {'owner'}),'detail-replay-not-available')
            r=job(con,a.id);check(q['owner']==r['source_task_id'],'detail-replay-not-available')
            old=json.loads(r['spec'])
            try:
                if make:
                    approved=new_detail_replay_spec(old,a.id,r['state'],q['owner'],q['revision'],q['confirmed']);out=status(con,create(con,approved,replayed_from=a.id))
                else:out=review_detail_replay(old,a.id,r['state'],q['owner'])
            except ValueError:raise StopRun('detail-replay-not-available')
        elif a.cmd in ('detail-recovery-review','detail-recovery-create'):
            m=_recovery_module()
            raw=sys.stdin.buffer.read(1025);check(0<len(raw)<=1024,'detail-recovery-not-available')
            try:q=json.loads(raw.decode('utf8'))
            except (ValueError,UnicodeError):raise StopRun('detail-recovery-not-available')
            make=a.cmd=='detail-recovery-create';check(isinstance(q,dict) and set(q)==({'owner','revision','rowIndices','confirmed'} if make else {'owner'}),'detail-recovery-not-available')
            try:
                if make:
                    new_id=m.create_detail_recovery(con,a.id,q['owner'],q['revision'],q['rowIndices'],q['confirmed']);out=m.with_recovery_lineage(con,new_id,status(con,new_id))
                else:out=m.review_detail_recovery(con,a.id,q['owner'])
            except ValueError:raise StopRun('detail-recovery-not-available')
        elif a.cmd in ('start','resume'):
            given=a.confirm or (a.confirm_stdin and sys.stdin.buffer.read(9)==b'CONFIRM')
            check(given,'explicit-start-required');out=run(con,path,a.id,a.cmd)
        elif a.cmd in ('pause','stop'):
            control(con,a.id,a.cmd);out=status(con,a.id)
            if a.cmd=='stop' and out['state']=='running' and out['request']=='stop':request_signal(path,a.id)
        elif a.cmd=='retry-export':
            from ordinary_local_export import publish
            with exclusive(path,a.id):publish(con,path,a.id)
            out=status(con,a.id)
        elif a.cmd=='list':out={'jobs':history(con)}
        elif a.cmd in ('page','task-history'):
            data=sys.stdin.buffer.read(1025);check(0<len(data)<=1024,'invalid-page-query')
            try:q=json.loads(data.decode('utf8'))
            except (ValueError,UnicodeError):raise StopRun('invalid-page-query')
            out=result_page(con,a.id,q) if a.cmd=='page' else task_history(con,q)
            if a.cmd=='page':
                out=_recovery_module().with_recovery_lineage(con,a.id,out)
        elif a.cmd=='sample':out={'rows':sample(con,a.id),'columns':[f['name'] for f in json.loads(job(con,a.id)['spec'])['fields']]}
        elif a.cmd=='rows':out={'id':a.id,'rows':rows(con,a.id)}
        else:
            out=_recovery_module().with_recovery_lineage(con,a.id,settle_stop(con,path,a.id))
        print(dumps(out),flush=True)
        return 4 if a.cmd in ('start','resume') and out['state'] in ('blocked','failed') else 0
    finally:con.close()
if __name__=='__main__':
    try:sys.stdout.reconfigure(encoding='utf-8');raise SystemExit(main())
    except StopRun as e:print(dumps({'error':e.reason}),flush=True);raise SystemExit(2)
    except (OSError,ValueError,sqlite3.DatabaseError):print(dumps({'error':'invalid-local-file-or-input'}),flush=True);raise SystemExit(2)
