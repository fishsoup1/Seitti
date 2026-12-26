"""Explicit, fixed declared-frame job. No real iframe/browser execution."""
from ordinary_task_core import StopRun, check, running, commit_page
from ordinary_frame_job_shape import compose_frame_records

def run(c,j,s):
    i=running(c,j)
    if i==1:return {'engine':'static-frame','kind':'static-frame','version':'1'}
    check(i==0,'invalid-declared-frame-job')
    from ordinary_frame_view import preview
    p=s['framePlan']; f=p['frame']
    observed=preview({'origin':s['origin'],'siteId':s['siteId'],'path':p['parentPath'],'revision':p['revision'],'selector':f['selector'],'target':f['target']})
    running(c,j)
    try:data=compose_frame_records(s,observed)
    except ValueError:raise StopRun('frame-result-unconfirmed')
    commit_page(c,j,0,engine='static-frame',data=data,seen=len(data))
    return {'engine':'static-frame','kind':'static-frame','version':'1'}
