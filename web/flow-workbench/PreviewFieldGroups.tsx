import type {ExtractField,WorkflowDocV2} from './dsl'
import {detailRecipe} from './detail-sample'
export function PreviewFieldGroups({doc,fields,first,detail}:{doc:WorkflowDocV2;fields:ExtractField[];first:()=>void;detail:()=>void}){
 const next=detailRecipe(doc)
 return <section aria-label="全部字段总览" className="fw2-detail-sample"><strong>字段总览</strong><p>这里只列出草稿已配置的字段，不合并不同页面的数据，也不访问详情。</p>
 <h4>页面 1 · {fields.length} 个字段</h4>{fields.length?<ul>{fields.map(f=><li key={f.id}>{f.name}</li>)}</ul>:<p>尚未配置字段。</p>}<button type="button" onClick={first}>查看一级数据</button>
 {next&&<><h4>下一级详情 · {next.rule.fields.length} 个字段</h4><ul>{next.rule.fields.map(f=><li key={f.id}>{f.name}</li>)}</ul><button type="button" onClick={detail}>查看详情分组</button></>}</section>
}
