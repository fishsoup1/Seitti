import type { FlowSample, WorkflowDocV2 } from './dsl'
import { buildWorkflowFromRecognition, smartRecognizePage } from './smart-xpath'
import { buildOfflineStaticDraft } from './ordinary-offline-static'
import { evaluateOfflineSample } from './offline-eval'
import { applyPaginationToDoc } from './visual-picker-doc'

export type ListCandidate = ReturnType<typeof smartRecognizePage>[number]
export type StagedLists = { declared?:{view:import('./ordinary-view-fields').GrantedView;urls:readonly string[]}; base: WorkflowDocV2; sample: FlowSample; choices: ListCandidate[] }

export function stageLists(base: WorkflowDocV2, sample: FlowSample): StagedLists {
  if (!sample.html || sample.html.length > 1024 * 1024) throw Error('页面样本为空或超过 1 MiB，请改用手动点选。')
  return { base, sample, choices: smartRecognizePage(sample.html) }
}

export function reviewList(stage: StagedLists, index: number) {
  const chosen = stage.choices[index]
  if (!chosen) throw Error('列表选项不存在。')
  // Preview only the supplied document. Seeing a Next link is not consent to follow it.
  const doc = buildOfflineStaticDraft(stage.base, stage.sample, chosen)
    ?? buildWorkflowFromRecognition(stage.base, stage.sample.url, chosen, {
      enablePagination: false, enableScroll: false, preferXPath: true,
    })
  const result = evaluateOfflineSample(doc, [stage.sample])
  return { doc, sample: stage.sample, columns: result.columns, rows: result.rows }
}
export type ReviewedList = ReturnType<typeof reviewList>

// A recommendation on the same snapshot, not a visit or a promise about later pages.
// Only an unambiguous, same-origin HTTP link can enable the simple bounded mode.
export function nextPageChoice(stage: StagedLists,index:number): string|null {
  const choice=stage.choices[index]
  if(choice?.paginationKind!=='nextPage'||!choice.paginationXPath)return null
  try {
    const template=document.createElement('template');template.innerHTML=stage.sample.html
    const d=document.implementation.createHTMLDocument('');d.body.replaceChildren(template.content.cloneNode(true))
    const found=d.evaluate(choice.paginationXPath,d,null,XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,null)
    if(found.snapshotLength!==1)return null
    const el=found.snapshotItem(0) as Element|null
    if(el?.localName!=='a'||el.hasAttribute('disabled')||el.getAttribute('aria-disabled')==='true')return null
    const raw=el.getAttribute('href')?.trim();if(!raw||raw.startsWith('#'))return null
    // Documents may define a base URL; do not infer its destination until separately reviewed.
    if(d.querySelector('base[href]'))return null
    const next=new URL(raw,stage.sample.url),current=new URL(stage.sample.url);next.hash='';current.hash=''
    return /^https?:$/.test(next.protocol)&&!next.username&&!next.password&&next.origin===current.origin&&next.href!==current.href?choice.paginationXPath:null
  } catch {return null}
}
export function limitedRule(v:ReviewedList,selector:string|null,maxPages:number):ReviewedList {
  if(maxPages===1)return v
  if(!selector||!Number.isInteger(maxPages)||maxPages<2||maxPages>20)throw Error('请在 2 至 20 页之间选择上限。')
  return {...v,doc:applyPaginationToDoc(v.doc,{enabled:true,selector,kind:'xpath',maxPages,mode:'fixed'})}
}
