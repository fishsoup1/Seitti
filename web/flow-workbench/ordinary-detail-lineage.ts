import type {OrdinaryPage} from './ordinary-data-reader'

export type OrdinaryDetailLineage =
  | {kind:'recovery';from:string}
  | {kind:'legacy-replay';from:string}
  | {kind:'unverified'}
  | {kind:'none'}

const RUN_ID=/^[a-f0-9]{32}$/
const OWNER_ID=/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/
const validRunId=(v:unknown):v is string=>typeof v==='string'&&RUN_ID.test(v)

/**
 * Pure lineage classification of one already-validated OrdinaryPage.
 * - Only fetchUnit === 'detail' carries lineage labels; non-detail ignores both markers.
 * - 'recovery' requires exact operation + matching valid source IDs + non-empty valid owner,
 *   current run valid and different from the source batch (no self-reference).
 * - Legacy neutral label ('原审阅运行 …') requires a valid non-self replayedFrom and NO partial/unknown new flags.
 * - Partial/null/wrong-type/unknown/mismatched new flags return 'unverified' and never expose IDs.
 */
export function ordinaryDetailLineage(page:OrdinaryPage):OrdinaryDetailLineage{
 if(!page||page.fetchUnit!=='detail')return {kind:'none'}
 const hasOperation=Object.hasOwn(page,'operation')||page.operation!==undefined
 const hasRecoveryFrom=Object.hasOwn(page,'detailRecoveryFrom')||page.detailRecoveryFrom!==undefined
 if(!hasOperation&&!hasRecoveryFrom){
  if(page.replayedFrom===undefined)return {kind:'none'}
  if(validRunId(page.replayedFrom)&&validRunId(page.id)&&page.replayedFrom!==page.id)return {kind:'legacy-replay',from:page.replayedFrom}
  return {kind:'unverified'}
 }
 if(
  page.operation==='detail-recovery'&&
  validRunId(page.id)&&
  typeof page.sourceTaskId==='string'&&OWNER_ID.test(page.sourceTaskId)&&
  validRunId(page.detailRecoveryFrom)&&
  validRunId(page.replayedFrom)&&
  page.detailRecoveryFrom===page.replayedFrom&&
  page.detailRecoveryFrom!==page.id
 )return {kind:'recovery',from:page.detailRecoveryFrom}
 return {kind:'unverified'}
}
