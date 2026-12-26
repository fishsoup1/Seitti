"""Run only explicitly reviewed, publisher-owned local static details. No generic page actions."""
from ordinary_task_core import StopRun,check,running,commit_page
from ordinary_detail_job_shape import verify_reviewed_parent,compose_detail_record

def run(c,j,s):
    from ordinary_page_view import view
    from ordinary_detail_preview import preview
    plan=s['detailBatch']
    while True:
        i=running(c,j)
        if i==len(plan['items']):break
        check(0<=i<len(plan['items']),'invalid-declared-detail-job')
        # A fresh ordinary, bounded source receipt before each selected target. Never
        # derive or expand targets from returned links; compare the complete review.
        observed=view({'origin':s['origin'],'path':plan['sourcePath'],'siteId':s['siteId'],'inspectable':True})
        try:parent_rows=verify_reviewed_parent(s,observed)
        except ValueError:raise StopRun('detail-source-changed')
        running(c,j)
        item=plan['items'][i]
        actual=preview({'origin':s['origin'],'sourcePath':plan['sourcePath'],'targetPath':item['target'],'siteId':s['siteId'],'fields':plan['detailFields']})
        running(c,j)
        try:row=compose_detail_record(s,i,parent_rows[i],actual['values'])
        except (ValueError,KeyError):raise StopRun('detail-result-unconfirmed')
        commit_page(c,j,i,engine='static-detail',data=[row])
    return {'kind':'static-detail','version':'1'}
