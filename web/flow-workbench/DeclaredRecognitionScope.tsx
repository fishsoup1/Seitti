import type {GrantedView} from './ordinary-view-fields'
export function DeclaredRecognitionScope({view,limit,change}:{view:GrantedView;limit:number;change:(n:number)=>void}){
 const batch=view.next!.selector.startsWith('button.'),unit=batch?'批':'页'
 return <div className="fw2-lc-scope fw2-lc-declared-scope"><label><input type="checkbox" checked={limit>1} onChange={e=>change(e.target.checked?2:1)}/>启用翻页采集</label>
 {limit>1?<label>含首{unit}最多 <select aria-label={'识别结果'+unit+'数上限'} value={limit} onChange={e=>change(Number(e.target.value))}>{(batch?[2,3,4,5]:[2,3,5,10,20,30]).map(n=><option key={n} value={n}>{n} {unit}</option>)}</select></label>:<small>仅当前页</small>}
 </div>
}
