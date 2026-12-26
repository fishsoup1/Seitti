import {useEffect,useRef,useState} from 'react'
import './ordinary-database-export-panel.css'

type InvokeHost=(cmd:string,args?:Record<string,unknown>)=>Promise<unknown>
export type OrdinaryDatabaseExportPanelProps={taskId:string;invokeHost:InvokeHost}
type Engine='mysql'|'postgresql'
type Column={source:string;target:string;type:'text';nullable:boolean}
type Run={runId:string;taskId:string;completedAtMs:number;rowCount:number}
type Config={
  configId:string;revision:number;enabled:boolean;engine:Engine;sourceTaskId:string;sourceRunId:string;
  columns:Column[];hostHint:string;usernameHint:string;tlsCaConfigured:boolean;createdMs:number
}
type JobState='queued'|'running'|'saved'|'already'|'conflict'|'failed'|'stopped'|'unknown'|'missed'
type Job={
  jobId:string;configId:string;configRevision:number;engine:Engine;sourceTaskId:string;sourceRunId:string;
  planDigest:string;payloadDigest:string;batchKey:string;totalRows:number;dueAtMs:number;approvalExpiresAtMs:number;
  state:JobState;createdMs:number;startedMs:number|null;finishedMs:number|null;outcomeCode:string;retrySameSlotAllowed:false
}
type CaSelection={op:'select-ca';owner:string;path:string;digest:string;fileType:'pem'|'crt'}
type TestReport={engine:Engine;schema:string;table:string;preflightPassed:boolean;writeApproved:false}
type TestResult={configId:string;revision:number;report:TestReport}
type Preview={
  reviewId:string;configId:string;configRevision:number;engine:Engine;host:string;port:number;database:string;
  schema:string;table:string;usernameHint:string;columns:Column[];sourceTaskId:string;sourceRunId:string;
  totalRows:number;batchCount:number;payloadDigest:string;planDigest:string;batchKey:string;targetDigest:string;
  sourceDigest:string;dueAtMs:number;approvalExpiresAtMs:number;approvalValidUntilMs:number;createdMs:number;
  writeApproved:false
}
type MappingRow={source:string;selected:boolean;target:string;nullable:boolean}
type SourceEngine='scrapy'|'playwright'
type GrantState='active'|'disabled'|'stopped'
type GrantEffectiveState=GrantState|'expired'
type RecurringGrant={
  grantId:string;owner:string;state:GrantState;effectiveState:GrantEffectiveState;requiresReapproval:boolean;reason:string;
  configId:string;configRevision:number;engine:Engine;sourceEngine:SourceEngine;targetDigest:string;mappingDigest:string;
  scheduleGeneration:number;scheduleRevisionDigest:string;scheduleSpecDigest:string;taskDigest:string;
  approvedAtMs:number;expiresAtMs:number;changedMs:number
}
type RecurringOccurrence={
  generation:number;slot:number;runId:string;grantId:string;jobId:string;configId:string;configRevision:number;engine:Engine;
  planDigest:string;payloadDigest:string;batchKey:string;sourceDigest:string;totalRows:number;createdMs:number;
  state:JobState;outcomeCode:string;startedMs:number|null;finishedMs:number|null
}
type RecurringStatus={op:'recurring-status';owner:string;nowMs:number;grants:RecurringGrant[];occurrences:RecurringOccurrence[];writeApproved:false}
type RecurringPreview={
  owner:string;reviewId:string;configId:string;configRevision:number;engine:Engine;host:string;port:number;database:string;
  schema:string;table:string;usernameHint:string;columns:Column[];sourceTaskId:string;sourceEngine:SourceEngine;
  scheduleGeneration:number;scheduleMinutes:number;scheduleExpiresAtMs:number;scheduleRevisionDigest:string;
  scheduleSpecDigest:string;taskDigest:string;targetDigest:string;mappingDigest:string;createdMs:number;
  approvalExpiresAtMs:number;approvalValidUntilMs:number;writeApproved:false;recurring:true
}
type RecurringRunning={jobId:string;runId:string;slot:number;startedMs:number|null}
type RecurringDisableResult={
  grantId:string;disabled:boolean;changed:boolean;missedQueuedCount:number;futureOnly:true;committedWritesUnaffected:true;
  running:RecurringRunning[];grant:RecurringGrant
}
type Notice={tone:'ok'|'warn'|'error';text:string}
type ActionName='ca'|'save'|'test'|'enable'|'disable'|'preview'|'approve'|'pause'|'resume'|'stop'|'rec-preview'|'rec-approve'|'rec-disable'
type ConfigForm={engine:Engine;runId:string;host:string;port:string;database:string;schema:string;table:string;username:string;password:string}
type FormField='runId'|'host'|'port'|'database'|'schema'|'table'|'username'|'password'|'ca'
type ControlState={paused:boolean;stopped:boolean}

const COMMAND='ordinary_database_export_action'
const PAGE_SIZE=10
const MAX_COLUMNS=128
const MAX_DELAY_SECONDS=86_400
const CONTROL=/[\u0000-\u001f\u007f-\u009f]/
const OWNER_RE=/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/
const OPAQUE_RE=/^[A-Za-z0-9-]{1,64}$/
const HEX64_RE=/^[0-9a-f]{64}$/
const REVIEW_RE=/^[0-9a-f]{32}$/
const HOST_RE=/^[A-Za-z0-9._:%[\]-]+$/
const IDENT_RE=/^[\p{L}_][\p{L}\p{N}_]*$/u
const STATES:JobState[]=['queued','running','saved','already','conflict','failed','stopped','unknown','missed']
const FINISHED_STATES=new Set<JobState>(['saved','already','conflict','failed','stopped','unknown','missed'])
const RUN_KEYS=['runId','taskId','completedAtMs','rowCount'] as const
const CONFIG_KEYS=['configId','revision','enabled','engine','sourceTaskId','sourceRunId','columns','hostHint','usernameHint','tlsCaConfigured','createdMs'] as const
const COLUMN_KEYS=['source','target','type','nullable'] as const
const JOB_KEYS=['jobId','configId','configRevision','engine','sourceTaskId','sourceRunId','planDigest','payloadDigest','batchKey','totalRows','dueAtMs','approvalExpiresAtMs','state','createdMs','startedMs','finishedMs','outcomeCode','retrySameSlotAllowed'] as const
const PREVIEW_KEYS=['reviewId','configId','configRevision','engine','host','port','database','schema','table','usernameHint','columns','sourceTaskId','sourceRunId','totalRows','batchCount','payloadDigest','planDigest','batchKey','targetDigest','sourceDigest','dueAtMs','approvalExpiresAtMs','approvalValidUntilMs','createdMs','writeApproved'] as const
const RECURRING_STATUS_KEYS=['op','owner','nowMs','grants','occurrences','writeApproved'] as const
const GRANT_KEYS=['grantId','owner','state','effectiveState','requiresReapproval','reason','configId','configRevision','engine','sourceEngine','targetDigest','mappingDigest','scheduleGeneration','scheduleRevisionDigest','scheduleSpecDigest','taskDigest','approvedAtMs','expiresAtMs','changedMs'] as const
const OCCURRENCE_KEYS=['generation','slot','runId','grantId','jobId','configId','configRevision','engine','planDigest','payloadDigest','batchKey','sourceDigest','totalRows','createdMs','state','outcomeCode','startedMs','finishedMs'] as const
const RECURRING_PREVIEW_KEYS=['op','owner','reviewId','configId','configRevision','engine','host','port','database','schema','table','usernameHint','columns','sourceTaskId','sourceEngine','scheduleGeneration','scheduleMinutes','scheduleExpiresAtMs','scheduleRevisionDigest','scheduleSpecDigest','taskDigest','targetDigest','mappingDigest','createdMs','approvalExpiresAtMs','approvalValidUntilMs','writeApproved','recurring'] as const
const RECURRING_APPROVE_KEYS=['op','owner','reviewId','writeApproved','grant'] as const
const RECURRING_DISABLE_KEYS=['op','owner','grantId','disabled','changed','missedQueuedCount','futureOnly','committedWritesUnaffected','running','grant'] as const
const RUNNING_KEYS=['jobId','runId','slot','startedMs'] as const
const GRANT_STATES:GrantState[]=['active','disabled','stopped']
const GRANT_EFFECTIVE_STATES:GrantEffectiveState[]=['active','disabled','stopped','expired']
const SOURCE_ENGINES:SourceEngine[]=['scrapy','playwright']
const MAX_RECURRING_ITEMS=100
const MAX_VALID_SECONDS=86_400
const REPORT_KEYS=['engine','schema','table','preflightPassed','writeApproved'] as const
const encoder=new TextEncoder()

const STATE_TEXT:Record<JobState,string>={
  queued:'待执行',running:'执行中',saved:'已保存',already:'已存在',conflict:'冲突',failed:'失败',stopped:'已停止',unknown:'结果未知',missed:'已错过',
}

const GRANT_EFFECTIVE_TEXT:Record<GrantEffectiveState,string>={
  active:'已授权',disabled:'已停用',stopped:'已停止',expired:'已过期',
}

const ERROR_TEXT:Record<string,string>={
  'window-inactive':'工作台窗口当前不可见，未执行操作。',
  'host-shutdown':'本机数据库入库服务正在关闭，未执行操作。',
  'host-lock-failed':'本机数据库入库服务暂时忙碌，请重试。',
  'ordinary-database-export-window-unavailable':'无法确认当前工作台窗口，未执行操作。',
  'ordinary-database-export-workbench-only':'仅可在本机工作台窗口执行数据库入库操作。',
  'ordinary-database-export-unavailable':'本机数据库入库服务不可用。',
  'ordinary-database-export-workspace-changed':'工作区已变化，请重新打开任务设置。',
  'ordinary-database-export-service-unavailable':'本机数据库入库服务暂时不可用。',
  'clock-invalid':'本机时间不可用，未执行操作。',
  'payload-invalid':'请求参数未通过本机校验。',
  'operation-invalid':'不支持的操作，未执行。',
  'owner-invalid':'当前任务标识无效。',
  'owner-unavailable':'当前任务不可用或已被移除。',
  'owner-mismatch':'任务归属校验失败，请重新打开任务设置。',
  'workspace-unavailable':'工作区数据库暂时不可用。',
  'page-invalid':'分页参数无效。',
  'ca-selection-cancelled':'已取消选择证书。',
  'target-ssl-ca-invalid':'TLS CA 证书无效：请选择本机绝对路径的 PEM/CRT 证书文件。',
  'target-ssl-ca-private-key':'TLS CA 文件包含私钥，不能作为 CA 证书。',
  'target-ssl-ca-unselected':'请先通过本机文件选择器重新选择 TLS CA 证书。',
  'target-ssl-ca-changed':'TLS CA 文件在选择后已变化，请重新选择。',
  'invalid-password':'数据库密码无效或为空。',
  'confirmation-required':'需要明确确认后才能执行。',
  'target-table-reserved':'opensilk_ingest_receipts 是系统保留的回执表，不能作为目标表。',
  'config-not-found':'未找到数据库入库配置，请刷新配置列表。',
  'config-revision-stale':'配置版本已变化，请刷新配置列表后重试。',
  'config-revision-conflict':'配置版本已变化，请刷新配置列表后重试。',
  'config-changed':'配置或来源已变化，本次批准已失效，请重新生成预览。',
  'config-disabled':'配置尚未启用，请先明确启用配置。',
  'source-unavailable':'采集结果批次不可用，请刷新后重选。',
  'source-not-completed':'所选采集批次尚未完成。',
  'source-task-mismatch':'所选批次不属于当前任务。',
  'source-identity-invalid':'采集批次标识无效。',
  'source-path-unsafe':'采集结果路径不安全，未读取。',
  'source-shape-invalid':'采集结果结构不符合入库要求。',
  'source-columns-mismatch':'采集字段与配置映射不一致，请重新生成配置。',
  'source-changed':'采集结果在预览后发生变化，请重新生成预览。',
  'source-too-large':'采集结果超过本次入库的大小限制。',
  'source-row-exceeds-byte-budget':'采集结果超过单批字节限制。',
  'source-value-too-large':'存在超过长度限制的文本值。',
  'source-value-null-forbidden':'存在空值，但目标列不允许 NULL。',
  'source-value-type-mismatch':'采集值类型不满足文本列要求。',
  'source-value-invalid-text':'采集值包含无法入库的文本或控制字符。',
  'empty-source-not-allowed':'采集结果为空，未创建入库计划。',
  'invalid-column-count':'字段映射数量无效。',
  'invalid-column-mapping':'字段映射无效或目标列冲突。',
  'invalid-source-column':'来源字段无效。',
  'invalid-target-column':'目标列名无效。',
  'invalid-schema-name':'Schema 名称无效。',
  'invalid-table-name':'目标表名无效。',
  'schema-required':'必须填写 Schema。',
  'target-ssl-ca-invalid-timeout':'TLS CA 校验超时，请重试。',
  'target-host-invalid':'主机地址无效，请填写单一主机名或 IP，不要包含协议或端口。',
  'target-port-invalid':'端口需在 1–65535 之间。',
  'target-database-invalid':'数据库名无效。',
  'target-schema-invalid':'Schema 名称无效。',
  'target-table-invalid':'目标表名无效。',
  'target-user-invalid':'数据库用户名无效。',
  'credential-invalid':'本机保存的凭据无效，请重新创建或更新配置。',
  'credential-too-large':'凭据超过本机保存限制。',
  'credential-vault-failed':'本机凭据保管失败，配置未保存。',
  'preflight-timeout':'连接测试超时，未批准任何写入。',
  'approval-window-invalid':'延后时间或批准有效期无效：延后不超过 24 小时，且有效期不能短于延后时间。',
  'approval-expired':'本次批准已过期，请重新生成预览。',
  'approval-cancelled':'已在原生确认窗口取消，本次未批准写入。',
  'approval-window-inactive':'确认期间窗口状态已变化，本次未批准写入。',
  'review-not-found':'本次预览已失效，请重新生成预览。',
  'review-token-invalid':'本次预览校验失败，请重新生成预览。',
  'review-mismatch':'本次预览与当前配置或来源不匹配，请重新生成预览。',
  'sidecar-unavailable':'本机入库服务数据库不可用。',
  'sidecar-write-failed':'本机入库服务写入失败。',
  'sidecar-invalid':'本机入库服务返回了无效记录。',
  'random-unavailable':'本机随机数服务不可用，未生成预览。',
  'service-closed':'本机数据库入库服务已关闭。',
  'service-paused':'本机数据库入库服务已暂停。',
  'run-stopped':'数据库入库服务已停止。',
  'stop-requested':'数据库入库服务正在停止。',
  'mysql-connect-failed':'无法连接 MySQL，请核对地址、TLS CA、账号或网络。',
  'postgres-connect-failed':'无法连接 PostgreSQL，请核对地址、TLS CA、账号或网络。',
  'mysql-strict-mode-required':'MySQL 未启用严格模式，不能执行入库。',
  'mysql-preflight-failed':'MySQL 目标表预检未通过，未批准写入。',
  'postgres-preflight-failed':'PostgreSQL 目标表预检未通过，未批准写入。',
  'target-table-missing':'目标表不存在；本功能不会自动建表。',
  'target-column-mismatch':'目标表列与字段映射不一致。',
  'target-column-not-null':'目标列不允许 NULL。',
  'target-column-type-unsupported':'目标列类型不受支持。',
  'target-receipt-table-invalid':'目标库回执表结构不符合要求。',
  'export-service-unavailable':'本机数据库入库服务不可用。',
}

const RECURRING_ERROR_TEXT:Record<string,string>={
  'recurring-schedule-disabled':'普通定时采集计划尚未启用；请先在任务设置中单独启用普通定时采集计划，再生成重复入库预览。本面板不会自动开启采集。',
  'recurring-schedule-unavailable':'未找到该任务的普通定时采集计划；请先在任务设置中单独启用普通定时采集计划，本面板不会自动创建或开启采集。',
  'recurring-schedule-invalid':'普通定时采集计划内容无效或版本不受支持，未生成重复入库预览。',
  'recurring-schedule-untrusted':'普通定时采集计划存储不受信任，未生成重复入库预览。',
  'recurring-approval-expired':'普通定时采集计划的批准已过期；请先在任务设置中重新批准该普通定时采集计划。',
  'recurring-unavailable':'本机重复入库执行环境不可用，未生成预览。',
  'recurring-already-approved':'当前任务已存在有效的重复入库授权；请先停用现有授权，再重新生成预览。',
  'recurring-review-stale':'配置、目标、映射、调度或任务版本在预览后已变化，本次预览已失效，请重新生成预览。',
  'recurring-config-changed':'目标配置已变化或不再属于当前任务，本次预览已失效，请重新生成预览。',
  'recurring-config-disabled':'目标配置已停用，不能重复入库；请先明确启用该配置。',
  'recurring-task-unavailable':'无法读取已保存的任务版本，未生成重复入库预览。',
  'recurring-task-invalid':'已保存的任务版本无效，未生成重复入库预览。',
  'recurring-task-changed':'任务原始版本在预览后已变化，本次授权已失效，请重新生成预览。',
  'recurring-path-invalid':'本机重复入库存储路径无效，未执行操作。',
  'recurring-grant-not-found':'未找到对应的重复入库授权，可能已停用或被其他操作变更，请刷新状态。',
  'recurring-grant-inactive':'重复入库授权已失效或未启用。',
  'recurring-grant-disabled':'重复入库授权已停用。',
  'recurring-grant-stopped':'重复入库授权已停止。',
  'recurring-binding-invalid':'重复入库批次与授权绑定不一致，未执行写入。',
  'approval-window-exceeds-schedule':'所选重复入库批准有效期超过普通定时采集计划本身的批准期限；请缩短有效期，或先在任务设置中重新批准该定时计划。',
  'approval-window-invalid':'重复入库批准有效期无效：需在 1 秒至 24 小时之间。',
  'invalid-time':'本机时间无效，未执行操作。',
}

const GRANT_REASON_TEXT:Record<string,string>={
  'user-disabled':'已由用户停用',
  'approval-expired':'批准已过期',
  'config-disabled':'目标配置已停用',
  'config-changed':'配置已变化',
  'target-changed':'目标或映射已变化',
  'task-changed':'任务版本已变化',
  'schedule-unavailable':'普通定时采集计划不可用',
  'schedule-disabled':'普通定时采集计划已停用',
  'schedule-generation-changed':'调度代次已变化',
  'schedule-revision-changed':'调度修订已变化',
  'schedule-spec-changed':'调度规格已变化',
  'schedule-changed':'普通定时采集计划已变化',
  'source-engine-changed':'采集引擎已变化',
}

const OUTCOME_TEXT:Record<string,string>={
  saved:'数据库写入已提交。',
  already:'相同批次已有提交回执，未重复写入。',
  'already-committed':'相同批次已有提交回执，未重复写入。',
  conflict:'本地批次键与远端回执冲突，未覆盖。',
  failed:'数据库写入未成功。',
  stopped:'已按要求停止，事务已回滚。',
  'run-stopped':'已按要求停止，事务已回滚。',
  'stop-unknown':'停止时数据库执行结果未知，请核对目标库与回执。',
  'service-paused':'服务已暂停，事务已回滚。',
  'service-closed':'服务已关闭，事务已回滚。',
  'approval-expired':'批准过期，未执行写入。',
  'config-changed':'配置已变化，未执行写入。',
  'config-disabled':'配置已停用，未执行写入。',
  'source-changed':'采集来源已变化，未执行写入。',
  'source-unavailable':'采集结果不可用，未执行写入。',
  'inactive-window-missed':'窗口不可见期间到期，已错过且不补跑。',
  'inactive-window-unknown':'窗口状态变化导致执行中断，结果未知。',
  'restart-interrupted':'上次运行被中断，结果未知。',
  'execution-timeout':'执行超时，提交或回滚结果未确认。',
  'commit-unknown':'提交结果未确认，请核对目标库与回执。',
  'rollback-failed':'回滚未确认，请立即核对目标库与回执。',
  'grant-disabled':'授权已停用，排队批次标记为已错过，未写入。',
  'schedule-disabled':'普通定时采集计划已停用，未写入。',
  'schedule-unavailable':'普通定时采集计划不可用，未写入。',
  'schedule-changed':'普通定时采集计划已变化，未写入。',
  'schedule-generation-changed':'定时采集调度代次已变化，未写入。',
  'schedule-revision-changed':'定时采集计划修订已变化，未写入。',
  'schedule-spec-changed':'定时采集规格已变化，未写入。',
  'source-engine-changed':'采集引擎已变化，未写入。',
  'target-changed':'目标或映射已变化，未写入。',
  'task-changed':'任务版本已变化，未写入。',
  'target-table-reserved':'目标表是系统保留表，未写入。',
  'mysql-connect-failed':'无法连接 MySQL，未写入。',
  'postgres-connect-failed':'无法连接 PostgreSQL，未写入。',
  'mysql-preflight-failed':'MySQL 预检未通过，未写入。',
  'postgres-preflight-failed':'PostgreSQL 预检未通过，未写入。',
  'target-table-missing':'目标表不存在，未写入。',
  'mx-validation':'目标列或回执表校验失败，未写入。',
  'pg-validation':'目标列或回执表校验失败，未写入。',
  'empty-source-not-allowed':'采集结果为空，未写入。',
  'source-row-exceeds-byte-budget':'采集结果超过单批限制，未写入。',
  'source-value-too-large':'文本值超过限制，未写入。',
  'source-value-null-forbidden':'存在不允许的 NULL，未写入。',
  'source-value-type-mismatch':'值类型不满足文本列要求，未写入。',
  'source-value-invalid-text':'值包含无法入库的文本，未写入。',
}

class InvalidResponseError extends Error{constructor(){super('invalid-response')}}

const isObj=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value)
const exactKeys=(value:Record<string,unknown>,keys:readonly string[])=>Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key))
const byteLength=(value:string)=>encoder.encode(value).length
const positiveInt=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>0
const nonNegativeInt=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0
const timestamp=(value:unknown):value is number=>positiveInt(value)&&Number.isFinite(new Date(value).getTime())
const validSourceId=(value:unknown):value is string=>typeof value==='string'&&OWNER_RE.test(value)
const validOpaque=(value:unknown):value is string=>typeof value==='string'&&OPAQUE_RE.test(value)
const validHex64=(value:unknown):value is string=>typeof value==='string'&&HEX64_RE.test(value)
const validReviewId=(value:unknown):value is string=>typeof value==='string'&&REVIEW_RE.test(value)
const validGrantReason=(value:unknown):value is string=>typeof value==='string'&&byteLength(value)<=256&&!CONTROL.test(value)
const parseEngine=(value:unknown):Engine|null=>value==='mysql'||value==='postgresql'?value:null
const parseSourceEngine=(value:unknown):SourceEngine|null=>typeof value==='string'&&SOURCE_ENGINES.includes(value as SourceEngine)?value as SourceEngine:null
const validField=(value:string,max=255)=>value.length>0&&byteLength(value)<=max&&value.trim()===value&&!CONTROL.test(value)
const validSourceColumn=(value:unknown):value is string=>typeof value==='string'&&value.length>0&&byteLength(value)<=256&&value.trim().length>0&&!CONTROL.test(value)
const defaultPort=(engine:Engine)=>engine==='mysql'?'3306':'5432'
const engineLabel=(engine:Engine)=>engine==='mysql'?'MySQL':'PostgreSQL'
const emptyForm=(runId=''):ConfigForm=>({engine:'mysql',runId,host:'',port:'3306',database:'',schema:'',table:'',username:'',password:''})

function validHost(value:string){
  if(!validField(value,255)||!HOST_RE.test(value))return false
  let colons=0
  for(const char of value)if(char===':')colons++
  return colons!==1
}

function validIdentifier(value:string,engine:Engine){
  if(value.length===0||!IDENT_RE.test(value))return false
  return engine==='mysql'?Array.from(value).length<=64:byteLength(value)<=63
}

function parseColumns(value:unknown,engine:Engine,allowEmpty=false):Column[]|null{
  if(!Array.isArray(value)||value.length>MAX_COLUMNS||(!allowEmpty&&value.length===0))return null
  const sources=new Set<string>(),targets=new Set<string>()
  const columns:Column[]=[]
  for(const item of value){
    if(!isObj(item)||!exactKeys(item,COLUMN_KEYS))return null
    if(!validSourceColumn(item.source)||typeof item.target!=='string'||!validIdentifier(item.target,engine)||item.type!=='text'||typeof item.nullable!=='boolean')return null
    const key=engine==='mysql'?item.target.toLowerCase():item.target
    if(sources.has(item.source)||targets.has(key))return null
    sources.add(item.source);targets.add(key)
    columns.push({source:item.source,target:item.target,type:'text',nullable:item.nullable})
  }
  return columns
}

function sameColumns(left:Column[],right:Column[]){
  return left.length===right.length&&left.every((column,index)=>{
    const other=right[index]
    return !!other&&column.source===other.source&&column.target===other.target&&column.type===other.type&&column.nullable===other.nullable
  })
}

function parseConfig(value:unknown,owner:string):Config|null{
  if(!isObj(value)||!exactKeys(value,CONFIG_KEYS))return null
  const engine=parseEngine(value.engine)
  if(!validOpaque(value.configId)||!positiveInt(value.revision)||typeof value.enabled!=='boolean'||!engine||value.sourceTaskId!==owner||!validSourceId(value.sourceRunId)||typeof value.hostHint!=='string'||typeof value.usernameHint!=='string'||!value.hostHint||!value.usernameHint||byteLength(value.hostHint)>256||byteLength(value.usernameHint)>256||CONTROL.test(value.hostHint)||CONTROL.test(value.usernameHint)||typeof value.tlsCaConfigured!=='boolean'||!timestamp(value.createdMs))return null
  const columns=parseColumns(value.columns,engine)
  if(!columns)return null
  return {configId:value.configId,revision:value.revision,enabled:value.enabled,engine,sourceTaskId:value.sourceTaskId,sourceRunId:value.sourceRunId,columns,hostHint:value.hostHint,usernameHint:value.usernameHint,tlsCaConfigured:value.tlsCaConfigured,createdMs:value.createdMs}
}

function parseRun(value:unknown,owner:string):Run|null{
  if(!isObj(value)||!exactKeys(value,RUN_KEYS))return null
  if(!validSourceId(value.runId)||value.taskId!==owner||!timestamp(value.completedAtMs)||!nonNegativeInt(value.rowCount))return null
  return {runId:value.runId,taskId:value.taskId,completedAtMs:value.completedAtMs,rowCount:value.rowCount}
}

function parseJob(value:unknown,owner:string):Job|null{
  if(!isObj(value)||!exactKeys(value,JOB_KEYS))return null
  const engine=parseEngine(value.engine)
  if(!validOpaque(value.jobId)||!validOpaque(value.configId)||!positiveInt(value.configRevision)||!engine||value.sourceTaskId!==owner||!validSourceId(value.sourceRunId)||!validHex64(value.planDigest)||!validHex64(value.payloadDigest)||!validHex64(value.batchKey)||!nonNegativeInt(value.totalRows)||!timestamp(value.dueAtMs)||!timestamp(value.approvalExpiresAtMs)||value.dueAtMs>value.approvalExpiresAtMs||typeof value.state!=='string'||!STATES.includes(value.state as JobState)||!timestamp(value.createdMs)||!(value.startedMs===null||timestamp(value.startedMs))||!(value.finishedMs===null||timestamp(value.finishedMs))||typeof value.outcomeCode!=='string'||value.outcomeCode.length>128||!/^[a-z0-9-]*$/.test(value.outcomeCode)||value.retrySameSlotAllowed!==false)return null
  return {jobId:value.jobId,configId:value.configId,configRevision:value.configRevision,engine,sourceTaskId:value.sourceTaskId,sourceRunId:value.sourceRunId,planDigest:value.planDigest,payloadDigest:value.payloadDigest,batchKey:value.batchKey,totalRows:value.totalRows,dueAtMs:value.dueAtMs,approvalExpiresAtMs:value.approvalExpiresAtMs,state:value.state as JobState,createdMs:value.createdMs,startedMs:value.startedMs,finishedMs:value.finishedMs,outcomeCode:value.outcomeCode,retrySameSlotAllowed:false}
}

function parseRunsResponse(raw:unknown,owner:string):{items:Run[];hasMore:boolean}|null{
  if(!isObj(raw)||!exactKeys(raw,['op','owner','items','hasMore'])||raw.op!=='list-runs'||raw.owner!==owner||typeof raw.hasMore!=='boolean'||!Array.isArray(raw.items)||raw.items.length>100)return null
  const items:Run[]=[],seen=new Set<string>()
  for(const item of raw.items){
    const run=parseRun(item,owner)
    if(!run||seen.has(run.runId))return null
    seen.add(run.runId);items.push(run)
  }
  return {items,hasMore:raw.hasMore}
}

function parseRunFields(raw:unknown,owner:string,runId:string,rowCount:number):{fields:string[];rowCount:number}|null{
  if(!isObj(raw)||!exactKeys(raw,['op','owner','runId','rowCount','fields'])||raw.op!=='run-fields'||raw.owner!==owner||raw.runId!==runId||raw.rowCount!==rowCount||!nonNegativeInt(raw.rowCount)||!Array.isArray(raw.fields)||raw.fields.length===0||raw.fields.length>MAX_COLUMNS)return null
  const fields:string[]=[],seen=new Set<string>()
  for(const field of raw.fields){
    if(!validSourceColumn(field)||seen.has(field))return null
    seen.add(field);fields.push(field)
  }
  return {fields,rowCount:raw.rowCount}
}

function parsePage<T>(raw:unknown,owner:string,op:'config-list'|'list-receipts',offset:number,limit:number,parseItem:(item:unknown)=>T|null):{items:T[];hasMore:boolean;nextOffset:number|null}|null{
  if(!isObj(raw)||!exactKeys(raw,['op','owner','items','offset','limit','hasMore','nextOffset'])||raw.op!==op||raw.owner!==owner||raw.offset!==offset||raw.limit!==limit||typeof raw.hasMore!=='boolean'||!Array.isArray(raw.items)||raw.items.length>limit)return null
  const expectedNext=raw.hasMore?offset+limit:null
  if(raw.nextOffset!==expectedNext)return null
  const items:T[]=[]
  for(const item of raw.items){
    const parsed=parseItem(item)
    if(parsed===null)return null
    items.push(parsed)
  }
  return {items,hasMore:raw.hasMore,nextOffset:expectedNext}
}

function parseCa(raw:unknown,owner:string):CaSelection|null{
  if(!isObj(raw)||!exactKeys(raw,['op','owner','path','digest','fileType'])||raw.op!=='select-ca'||raw.owner!==owner)return null
  if(typeof raw.path!=='string'||raw.path.length===0||raw.path.length>4096||CONTROL.test(raw.path)||!validHex64(raw.digest)||(raw.fileType!=='pem'&&raw.fileType!=='crt'))return null
  return {op:'select-ca',owner,path:raw.path,digest:raw.digest,fileType:raw.fileType}
}

function parseSavedConfig(raw:unknown,owner:string,op:'create-config'|'update-config',engine:Engine,runId:string,columns:Column[],editing:{configId:string;revision:number}|null):Config|null{
  if(!isObj(raw)||!exactKeys(raw,['op','owner','config'])||raw.op!==op||raw.owner!==owner)return null
  const config=parseConfig(raw.config,owner)
  if(!config||config.enabled||config.engine!==engine||config.sourceRunId!==runId||!sameColumns(config.columns,columns))return null
  if(editing){
    if(config.configId!==editing.configId||config.revision!==editing.revision+1)return null
  }else if(config.revision!==1)return null
  return config
}

function parseConfigResult(raw:unknown,owner:string,op:'enable'|'disable',expected:Config):Config|null{
  if(!isObj(raw)||!exactKeys(raw,['op','owner','config'])||raw.op!==op||raw.owner!==owner)return null
  const config=parseConfig(raw.config,owner)
  if(!config||config.configId!==expected.configId||config.revision!==expected.revision||config.enabled!==(op==='enable')||config.engine!==expected.engine||config.sourceRunId!==expected.sourceRunId||!sameColumns(config.columns,expected.columns))return null
  return config
}

function parseTestResult(raw:unknown,owner:string,config:Config):TestResult|null{
  if(!isObj(raw)||!exactKeys(raw,['op','owner','configId','revision','report','writeApproved'])||raw.op!=='test-connection'||raw.owner!==owner||raw.configId!==config.configId||raw.revision!==config.revision||raw.writeApproved!==false||!isObj(raw.report)||!exactKeys(raw.report,REPORT_KEYS))return null
  const report=raw.report,engine=parseEngine(report.engine)
  if(!engine||engine!==config.engine||typeof report.schema!=='string'||typeof report.table!=='string'||!validIdentifier(report.schema,engine)||!validIdentifier(report.table,engine)||report.table==='opensilk_ingest_receipts'||typeof report.preflightPassed!=='boolean'||report.writeApproved!==false)return null
  return {configId:config.configId,revision:config.revision,report:{engine,schema:report.schema,table:report.table,preflightPassed:report.preflightPassed,writeApproved:false}}
}

function parsePreview(raw:unknown,owner:string,config:Config,delaySeconds:number,validSeconds:number):Preview|null{
  if(!isObj(raw)||!exactKeys(raw,PREVIEW_KEYS))return null
  const engine=parseEngine(raw.engine)
  if(!validReviewId(raw.reviewId)||raw.configId!==config.configId||raw.configRevision!==config.revision||!engine||engine!==config.engine||typeof raw.host!=='string'||!validHost(raw.host)||!positiveInt(raw.port)||raw.port>65535||typeof raw.database!=='string'||!validField(raw.database,255)||typeof raw.schema!=='string'||typeof raw.table!=='string'||!validIdentifier(raw.schema,engine)||!validIdentifier(raw.table,engine)||raw.table==='opensilk_ingest_receipts'||typeof raw.usernameHint!=='string'||!raw.usernameHint||byteLength(raw.usernameHint)>256||CONTROL.test(raw.usernameHint)||raw.sourceTaskId!==owner||raw.sourceRunId!==config.sourceRunId||!nonNegativeInt(raw.totalRows)||!nonNegativeInt(raw.batchCount)||!validHex64(raw.payloadDigest)||!validHex64(raw.planDigest)||!validHex64(raw.batchKey)||!validHex64(raw.targetDigest)||!validHex64(raw.sourceDigest)||!timestamp(raw.dueAtMs)||!timestamp(raw.approvalExpiresAtMs)||!timestamp(raw.approvalValidUntilMs)||!timestamp(raw.createdMs)||raw.writeApproved!==false)return null
  const columns=parseColumns(raw.columns,engine)
  if(!columns||!sameColumns(columns,config.columns))return null
  if(raw.approvalValidUntilMs!==raw.approvalExpiresAtMs||raw.dueAtMs>raw.approvalExpiresAtMs)return null
  if(raw.createdMs+delaySeconds*1000!==raw.dueAtMs||raw.createdMs+validSeconds*1000!==raw.approvalExpiresAtMs)return null
  return {reviewId:raw.reviewId,configId:raw.configId,configRevision:raw.configRevision,engine,host:raw.host,port:raw.port,database:raw.database,schema:raw.schema,table:raw.table,usernameHint:raw.usernameHint,columns,sourceTaskId:raw.sourceTaskId,sourceRunId:raw.sourceRunId,totalRows:raw.totalRows,batchCount:raw.batchCount,payloadDigest:raw.payloadDigest,planDigest:raw.planDigest,batchKey:raw.batchKey,targetDigest:raw.targetDigest,sourceDigest:raw.sourceDigest,dueAtMs:raw.dueAtMs,approvalExpiresAtMs:raw.approvalExpiresAtMs,approvalValidUntilMs:raw.approvalValidUntilMs,createdMs:raw.createdMs,writeApproved:false}
}

function parseApproved(raw:unknown,owner:string,preview:Preview):Job|null{
  if(!isObj(raw)||!exactKeys(raw,['op','owner','reviewId','job'])||raw.op!=='approve'||raw.owner!==owner||raw.reviewId!==preview.reviewId)return null
  const job=parseJob(raw.job,owner)
  if(!job||job.configId!==preview.configId||job.configRevision!==preview.configRevision||job.engine!==preview.engine||job.sourceRunId!==preview.sourceRunId||job.totalRows!==preview.totalRows||job.dueAtMs!==preview.dueAtMs||job.approvalExpiresAtMs!==preview.approvalExpiresAtMs||job.planDigest!==preview.planDigest||job.payloadDigest!==preview.payloadDigest||job.batchKey!==preview.batchKey)return null
  return job
}

function parseGrant(value:unknown,owner:string,nowMs:number|null,required?:{state:GrantState;effective?:GrantEffectiveState}):RecurringGrant|null{
  if(!isObj(value)||!exactKeys(value,GRANT_KEYS))return null
  const state=typeof value.state==='string'&&GRANT_STATES.includes(value.state as GrantState)?value.state as GrantState:null
  const effective=typeof value.effectiveState==='string'&&GRANT_EFFECTIVE_STATES.includes(value.effectiveState as GrantEffectiveState)?value.effectiveState as GrantEffectiveState:null
  const engine=parseEngine(value.engine),sourceEngine=parseSourceEngine(value.sourceEngine)
  if(!validOpaque(value.grantId)||value.owner!==owner||!state||!effective||!engine||!sourceEngine||!validOpaque(value.configId)||!positiveInt(value.configRevision)||!positiveInt(value.scheduleGeneration)||!validGrantReason(value.reason)||typeof value.requiresReapproval!=='boolean'||!validHex64(value.targetDigest)||!validHex64(value.mappingDigest)||!validHex64(value.scheduleRevisionDigest)||!validHex64(value.scheduleSpecDigest)||!validHex64(value.taskDigest)||!timestamp(value.approvedAtMs)||!timestamp(value.expiresAtMs)||!timestamp(value.changedMs)||value.expiresAtMs<value.approvedAtMs)return null
  if(nowMs!==null){
    const computed=state==='active'&&nowMs>value.expiresAtMs?'expired':state
    if(effective!==computed)return null
  }else if(state==='active'){
    if(effective!=='active'&&effective!=='expired')return null
  }else if(effective!==state)return null
  if(effective==='expired'&&state!=='active')return null
  if(value.requiresReapproval!==(effective!=='active'))return null
  if(required&&(state!==required.state||(required.effective&&effective!==required.effective)))return null
  return {grantId:value.grantId,owner:value.owner,state,effectiveState:effective,requiresReapproval:value.requiresReapproval,reason:value.reason,configId:value.configId,configRevision:value.configRevision,engine,sourceEngine,targetDigest:value.targetDigest,mappingDigest:value.mappingDigest,scheduleGeneration:value.scheduleGeneration,scheduleRevisionDigest:value.scheduleRevisionDigest,scheduleSpecDigest:value.scheduleSpecDigest,taskDigest:value.taskDigest,approvedAtMs:value.approvedAtMs,expiresAtMs:value.expiresAtMs,changedMs:value.changedMs}
}

function parseOccurrence(value:unknown,grants:Map<string,RecurringGrant>):RecurringOccurrence|null{
  if(!isObj(value)||!exactKeys(value,OCCURRENCE_KEYS))return null
  const engine=parseEngine(value.engine)
  const state=typeof value.state==='string'&&STATES.includes(value.state as JobState)?value.state as JobState:null
  if(!positiveInt(value.generation)||!positiveInt(value.slot)||!validSourceId(value.runId)||!validOpaque(value.grantId)||!validOpaque(value.jobId)||!validOpaque(value.configId)||!positiveInt(value.configRevision)||!engine||!validHex64(value.planDigest)||!validHex64(value.payloadDigest)||!validHex64(value.batchKey)||!validHex64(value.sourceDigest)||!positiveInt(value.totalRows)||!timestamp(value.createdMs)||!state||typeof value.outcomeCode!=='string'||value.outcomeCode.length>128||!/^[a-z0-9-]*$/.test(value.outcomeCode)||!(value.startedMs===null||timestamp(value.startedMs))||!(value.finishedMs===null||timestamp(value.finishedMs)))return null
  if(value.startedMs!==null&&value.finishedMs!==null&&value.finishedMs<value.startedMs)return null
  const grant=grants.get(value.grantId)
  if(grant&&(grant.configId!==value.configId||grant.configRevision!==value.configRevision||grant.engine!==engine||grant.scheduleGeneration!==value.generation))return null
  return {generation:value.generation,slot:value.slot,runId:value.runId,grantId:value.grantId,jobId:value.jobId,configId:value.configId,configRevision:value.configRevision,engine,planDigest:value.planDigest,payloadDigest:value.payloadDigest,batchKey:value.batchKey,sourceDigest:value.sourceDigest,totalRows:value.totalRows,createdMs:value.createdMs,state,outcomeCode:value.outcomeCode,startedMs:value.startedMs,finishedMs:value.finishedMs}
}

function parseRecurringStatus(raw:unknown,owner:string):RecurringStatus|null{
  if(!isObj(raw)||!exactKeys(raw,RECURRING_STATUS_KEYS)||raw.op!=='recurring-status'||raw.owner!==owner||!timestamp(raw.nowMs)||raw.writeApproved!==false||!Array.isArray(raw.grants)||raw.grants.length>MAX_RECURRING_ITEMS||!Array.isArray(raw.occurrences)||raw.occurrences.length>MAX_RECURRING_ITEMS)return null
  const grants:RecurringGrant[]=[],grantIds=new Set<string>()
  let active=0
  for(const item of raw.grants){
    const grant=parseGrant(item,owner,raw.nowMs)
    if(!grant||grantIds.has(grant.grantId))return null
    if(grant.effectiveState==='active')active++
    if(active>1)return null
    grantIds.add(grant.grantId);grants.push(grant)
  }
  const byId=new Map(grants.map(grant=>[grant.grantId,grant]))
  const occurrences:RecurringOccurrence[]=[],jobIds=new Set<string>()
  for(const item of raw.occurrences){
    const occurrence=parseOccurrence(item,byId)
    if(!occurrence||jobIds.has(occurrence.jobId))return null
    jobIds.add(occurrence.jobId);occurrences.push(occurrence)
  }
  return {op:'recurring-status',owner,nowMs:raw.nowMs,grants,occurrences,writeApproved:false}
}

function parseRecurringPreview(raw:unknown,owner:string,config:Config,validSeconds:number):RecurringPreview|null{
  if(!isObj(raw)||!exactKeys(raw,RECURRING_PREVIEW_KEYS))return null
  const engine=parseEngine(raw.engine),sourceEngine=parseSourceEngine(raw.sourceEngine)
  if(raw.op!=='recurring-preview'||raw.owner!==owner||!validReviewId(raw.reviewId)||raw.configId!==config.configId||raw.configRevision!==config.revision||!engine||engine!==config.engine||!sourceEngine||typeof raw.host!=='string'||!validHost(raw.host)||!positiveInt(raw.port)||raw.port>65535||typeof raw.database!=='string'||!validField(raw.database,255)||typeof raw.schema!=='string'||typeof raw.table!=='string'||!validIdentifier(raw.schema,engine)||!validIdentifier(raw.table,engine)||raw.table==='opensilk_ingest_receipts'||typeof raw.usernameHint!=='string'||!raw.usernameHint||byteLength(raw.usernameHint)>256||CONTROL.test(raw.usernameHint)||raw.sourceTaskId!==owner||!positiveInt(raw.scheduleGeneration)||!positiveInt(raw.scheduleMinutes)||raw.scheduleMinutes>10080||!timestamp(raw.scheduleExpiresAtMs)||!validHex64(raw.scheduleRevisionDigest)||!validHex64(raw.scheduleSpecDigest)||!validHex64(raw.taskDigest)||!validHex64(raw.targetDigest)||!validHex64(raw.mappingDigest)||!timestamp(raw.createdMs)||!timestamp(raw.approvalExpiresAtMs)||!timestamp(raw.approvalValidUntilMs)||raw.writeApproved!==false||raw.recurring!==true)return null
  const columns=parseColumns(raw.columns,engine)
  if(!columns||!sameColumns(columns,config.columns))return null
  if(raw.approvalValidUntilMs!==raw.approvalExpiresAtMs||raw.approvalExpiresAtMs>raw.scheduleExpiresAtMs)return null
  if(raw.createdMs+validSeconds*1000!==raw.approvalExpiresAtMs)return null
  return {owner:raw.owner,reviewId:raw.reviewId,configId:raw.configId,configRevision:raw.configRevision,engine,host:raw.host,port:raw.port,database:raw.database,schema:raw.schema,table:raw.table,usernameHint:raw.usernameHint,columns,sourceTaskId:raw.sourceTaskId,sourceEngine,scheduleGeneration:raw.scheduleGeneration,scheduleMinutes:raw.scheduleMinutes,scheduleExpiresAtMs:raw.scheduleExpiresAtMs,scheduleRevisionDigest:raw.scheduleRevisionDigest,scheduleSpecDigest:raw.scheduleSpecDigest,taskDigest:raw.taskDigest,targetDigest:raw.targetDigest,mappingDigest:raw.mappingDigest,createdMs:raw.createdMs,approvalExpiresAtMs:raw.approvalExpiresAtMs,approvalValidUntilMs:raw.approvalValidUntilMs,writeApproved:false,recurring:true}
}

function parseRecurringApprove(raw:unknown,owner:string,preview:RecurringPreview):RecurringGrant|null{
  if(!isObj(raw)||!exactKeys(raw,RECURRING_APPROVE_KEYS)||raw.op!=='recurring-approve'||raw.owner!==owner||raw.reviewId!==preview.reviewId||raw.writeApproved!==true)return null
  const grant=parseGrant(raw.grant,owner,null,{state:'active',effective:'active'})
  if(!grant||grant.configId!==preview.configId||grant.configRevision!==preview.configRevision||grant.engine!==preview.engine||grant.sourceEngine!==preview.sourceEngine||grant.targetDigest!==preview.targetDigest||grant.mappingDigest!==preview.mappingDigest||grant.scheduleGeneration!==preview.scheduleGeneration||grant.scheduleRevisionDigest!==preview.scheduleRevisionDigest||grant.scheduleSpecDigest!==preview.scheduleSpecDigest||grant.taskDigest!==preview.taskDigest||grant.expiresAtMs!==preview.approvalExpiresAtMs)return null
  return grant
}

function parseRecurringDisable(raw:unknown,owner:string,current:RecurringGrant):RecurringDisableResult|null{
  if(!isObj(raw)||!exactKeys(raw,RECURRING_DISABLE_KEYS)||raw.op!=='recurring-disable'||raw.owner!==owner||raw.grantId!==current.grantId||typeof raw.disabled!=='boolean'||typeof raw.changed!=='boolean'||!nonNegativeInt(raw.missedQueuedCount)||raw.futureOnly!==true||raw.committedWritesUnaffected!==true||!Array.isArray(raw.running)||raw.running.length>MAX_RECURRING_ITEMS)return null
  const grant=parseGrant(raw.grant,owner,null,raw.disabled?{state:'disabled',effective:'disabled'}:{state:'stopped',effective:'stopped'})
  if(!grant||grant.grantId!==current.grantId||grant.configId!==current.configId||grant.configRevision!==current.configRevision||grant.engine!==current.engine||grant.sourceEngine!==current.sourceEngine||grant.targetDigest!==current.targetDigest||grant.mappingDigest!==current.mappingDigest||grant.scheduleGeneration!==current.scheduleGeneration||grant.scheduleRevisionDigest!==current.scheduleRevisionDigest||grant.scheduleSpecDigest!==current.scheduleSpecDigest||grant.taskDigest!==current.taskDigest)return null
  if(raw.disabled!==(grant.state==='disabled'))return null
  if(!raw.changed&&raw.missedQueuedCount!==0)return null
  const running:RecurringRunning[]=[]
  for(const item of raw.running){
    if(!isObj(item)||!exactKeys(item,RUNNING_KEYS)||!validOpaque(item.jobId)||!validSourceId(item.runId)||!positiveInt(item.slot)||!(item.startedMs===null||timestamp(item.startedMs)))return null
    running.push({jobId:item.jobId,runId:item.runId,slot:item.slot,startedMs:item.startedMs})
  }
  return {grantId:raw.grantId,disabled:raw.disabled,changed:raw.changed,missedQueuedCount:raw.missedQueuedCount,futureOnly:true,committedWritesUnaffected:true,running,grant}
}

function parsePause(raw:unknown,owner:string):{paused:boolean;stopped:boolean}|null{
  if(!isObj(raw)||!exactKeys(raw,['op','owner','paused','stopped','epoch'])||raw.op!=='pause'||raw.owner!==owner||raw.paused!==true||typeof raw.stopped!=='boolean'||!nonNegativeInt(raw.epoch))return null
  return {paused:true,stopped:raw.stopped}
}

function parseResume(raw:unknown,owner:string):{control:ControlState;missedCount:number}|null{
  if(!isObj(raw)||!exactKeys(raw,['op','owner','paused','stopped','epoch','missed','missedCount'])||raw.op!=='resume'||raw.owner!==owner||raw.paused!==false||raw.stopped!==false||!nonNegativeInt(raw.epoch)||!Array.isArray(raw.missed)||!nonNegativeInt(raw.missedCount)||raw.missed.length!==raw.missedCount||raw.missed.length>100)return null
  for(const item of raw.missed){const job=parseJob(item,owner);if(!job||!FINISHED_STATES.has(job.state))return null}
  return {control:{paused:false,stopped:false},missedCount:raw.missedCount}
}

function parseStop(raw:unknown,owner:string):{control:ControlState;unknownCount:number}|null{
  if(!isObj(raw)||!exactKeys(raw,['op','owner','paused','stopped','stopRequested','epoch','runningUnknown','runningUnknownCount'])||raw.op!=='stop'||raw.owner!==owner||typeof raw.paused!=='boolean'||raw.stopped!==true||raw.stopRequested!==true||!nonNegativeInt(raw.epoch)||!Array.isArray(raw.runningUnknown)||!nonNegativeInt(raw.runningUnknownCount)||raw.runningUnknown.length!==raw.runningUnknownCount||raw.runningUnknown.length>100)return null
  for(const item of raw.runningUnknown){const job=parseJob(item,owner);if(!job||job.state!=='unknown')return null}
  return {control:{paused:raw.paused,stopped:true},unknownCount:raw.runningUnknownCount}
}

function rawErrorCode(error:unknown){
  const raw=error instanceof Error?error.message:typeof error==='string'?error:''
  const trimmed=raw.trim()
  return /^[a-z0-9-]{1,80}$/.test(trimmed)?trimmed:''
}
function explainError(error:unknown,fallback:string,invalidFallback:string){
  if(error instanceof InvalidResponseError)return invalidFallback
  const code=rawErrorCode(error)
  return (code&&ERROR_TEXT[code])||fallback
}
function recurringExplainError(error:unknown,fallback:string,invalidFallback:string){
  if(error instanceof InvalidResponseError)return invalidFallback
  const code=rawErrorCode(error)
  if(code&&RECURRING_ERROR_TEXT[code])return RECURRING_ERROR_TEXT[code]
  return explainError(error,fallback,invalidFallback)
}
function grantReasonText(reason:string){
  if(!reason)return ''
  return GRANT_REASON_TEXT[reason]??(/^[a-z0-9-]{1,80}$/.test(reason)?`原因码 ${reason}`:'已记录失效原因')
}
function outcomeText(code:string,state:JobState){
  return OUTCOME_TEXT[code]||(state==='saved'?'写入已提交。':'本次入库未确认成功，请核对目标库与本机回执。')
}
function formatTime(ms:number){
  const date=new Date(ms)
  if(Number.isNaN(date.getTime()))return '时间无效'
  return date.toLocaleString('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false})
}
function TimeText({ms}:{ms:number}){
  const date=new Date(ms)
  return <time dateTime={Number.isNaN(date.getTime())?undefined:date.toISOString()} title={Number.isNaN(date.getTime())?undefined:date.toISOString()}>{formatTime(ms)}</time>
}

function analyzeMapping(rows:MappingRow[],engine:Engine){
  const errors=new Map<number,string>()
  let first=''
  if(rows.length===0)first='请先选择已完成批次并读取字段。'
  const selected=rows.map((row,index)=>({row,index})).filter(item=>item.row.selected)
  if(rows.length>0&&selected.length===0)first='至少选择一个字段。'
  if(selected.length>MAX_COLUMNS)first='单次最多映射 128 个字段。'
  const groups=new Map<string,number[]>()
  for(const {row,index} of selected){
    if(!validIdentifier(row.target,engine)){
      const message=engine==='mysql'?'目标列名无效：仅字母、数字、下划线且不能以数字开头，最多 64 个字符。':'目标列名无效：仅字母、数字、下划线且不能以数字开头，最多 63 字节。'
      errors.set(index,message)
      if(!first)first=message
      continue
    }
    const key=engine==='mysql'?row.target.toLowerCase():row.target
    const group=groups.get(key)
    if(group)group.push(index)
    else groups.set(key,[index])
  }
  for(const group of groups.values()){
    if(group.length<2)continue
    const target=rows[group[0]!]?.target??''
    const message=engine==='mysql'?`目标列名冲突：${target}（MySQL 不区分大小写）。`:`目标列名冲突：${target}。`
    for(const index of group)errors.set(index,message)
    if(!first)first=message
  }
  const columns:Column[]=[]
  if(!first&&selected.length>0){
    for(const {row} of selected)columns.push({source:row.source,target:row.target,type:'text',nullable:row.nullable})
  }
  return {errors,first,columns}
}

function validateConfigForm(form:ConfigForm,mappingRunId:string|null,mappings:MappingRow[],mappingProblem:string,ca:CaSelection|null){
  const errors:Partial<Record<FormField,string>>={}
  if(mappingRunId!==form.runId||!mappingRunId||mappings.length===0)errors.runId='请先选择已完成批次并读取字段。'
  if(!validHost(form.host))errors.host='主机地址无效：填写单一主机名或 IP，不要包含协议或端口。'
  if(!/^\d{1,5}$/.test(form.port)||Number(form.port)<1||Number(form.port)>65535)errors.port='端口需为 1–65535 的整数。'
  if(!validField(form.database,255))errors.database='数据库名无效：不能为空，首尾不能有空格。'
  if(!validIdentifier(form.schema,form.engine))errors.schema=form.engine==='mysql'?'Schema 无效：仅字母、数字、下划线且不能以数字开头，最多 64 个字符。':'Schema 无效：仅字母、数字、下划线且不能以数字开头，最多 63 字节。'
  if(form.table==='opensilk_ingest_receipts')errors.table='opensilk_ingest_receipts 是系统保留的回执表，不能作为目标表。'
  else if(!validIdentifier(form.table,form.engine))errors.table=form.engine==='mysql'?'目标表名无效：仅字母、数字、下划线且不能以数字开头，最多 64 个字符。':'目标表名无效：仅字母、数字、下划线且不能以数字开头，最多 63 字节。'
  if(!validField(form.username,255))errors.username='数据库用户名无效：不能为空，首尾不能有空格。'
  if(form.password.length===0||byteLength(form.password)>8192||form.password.includes('\0'))errors.password='请输入数据库密码（最多 8192 字节，不含空字符）。'
  if(!ca)errors.ca='请先通过“选择 TLS CA 证书”选择 PEM/CRT 文件。'
  const keys:FormField[]=['runId','host','port','database','schema','table','username','password','ca']
  const first=keys.map(key=>errors[key]).find(Boolean)||mappingProblem
  return {errors,first}
}

function previewWindow(mode:'now'|'delay',delayMinutes:string,validHours:number){
  const validSeconds=validHours*3600
  if(mode==='now')return {delaySeconds:0,validSeconds,problem:''}
  if(!/^\d{1,4}$/.test(delayMinutes)||Number(delayMinutes)<1||Number(delayMinutes)>MAX_DELAY_SECONDS/60)return {delaySeconds:null,validSeconds,problem:'延后时间请输入 1–1440 的整数分钟。'}
  const delaySeconds=Number(delayMinutes)*60
  if(delaySeconds>validSeconds)return {delaySeconds,validSeconds,problem:'批准有效期不能短于延后时间。'}
  return {delaySeconds,validSeconds,problem:''}
}

export function OrdinaryDatabaseExportPanel({taskId,invokeHost}:OrdinaryDatabaseExportPanelProps){
  const [runs,setRuns]=useState<Run[]>([]),[runsLoading,setRunsLoading]=useState(true),[runsError,setRunsError]=useState(''),[runsHasMore,setRunsHasMore]=useState(false)
  const [selectedRunId,setSelectedRunId]=useState('')
  const [mappings,setMappings]=useState<MappingRow[]>([]),[mappingRunId,setMappingRunId]=useState<string|null>(null),[mappingRows,setMappingRows]=useState<number|null>(null)
  const [fieldsLoading,setFieldsLoading]=useState(false),[fieldsError,setFieldsError]=useState('')
  const [configs,setConfigs]=useState<Config[]>([]),[configLoading,setConfigLoading]=useState(true),[configError,setConfigError]=useState(''),[configOffset,setConfigOffset]=useState(0),[configHasMore,setConfigHasMore]=useState(false),[configNextOffset,setConfigNextOffset]=useState<number|null>(null)
  const [receipts,setReceipts]=useState<Job[]>([]),[receiptLoading,setReceiptLoading]=useState(true),[receiptError,setReceiptError]=useState(''),[receiptOffset,setReceiptOffset]=useState(0),[receiptHasMore,setReceiptHasMore]=useState(false),[receiptNextOffset,setReceiptNextOffset]=useState<number|null>(null)
  const [selectedConfig,setSelectedConfig]=useState<Config|null>(null)
  const [form,setForm]=useState<ConfigForm>(()=>emptyForm())
  const [ca,setCa]=useState<CaSelection|null>(null)
  const [saveConfig,setSaveConfig]=useState(false)
  const [editing,setEditing]=useState<{configId:string;revision:number}|null>(null)
  const [testResult,setTestResult]=useState<TestResult|null>(null)
  const [preview,setPreview]=useState<Preview|null>(null)
  const [lastJob,setLastJob]=useState<Job|null>(null)
  const [delayMode,setDelayMode]=useState<'now'|'delay'>('now'),[delayMinutes,setDelayMinutes]=useState('15'),[validHours,setValidHours]=useState(1)
  const [control,setControl]=useState<ControlState|null>(null)
  const [recurringStatus,setRecurringStatus]=useState<RecurringStatus|null>(null)
  const [recurringLoading,setRecurringLoading]=useState(true)
  const [recurringError,setRecurringError]=useState('')
  const [recurringPreview,setRecurringPreview]=useState<RecurringPreview|null>(null)
  const [recurringValidSeconds,setRecurringValidSeconds]=useState(3600)
  const [message,setMessage]=useState<Notice|null>(null)
  const [busyAction,setBusyAction]=useState<ActionName|null>(null)
  const [clockTick,setClockTick]=useState(0)

  const genRef=useRef(0),aliveRef=useRef(true),busyRef=useRef(false)
  const runsSeq=useRef(0),fieldsSeq=useRef(0),configsSeq=useRef(0),receiptsSeq=useRef(0),approvalSeq=useRef(0)
  const recurringSeq=useRef(0),recurringApprovalSeq=useRef(0)
  const selectedConfigRef=useRef<Config|null>(null)

  const busy=busyAction!==null
  const locked=busy||fieldsLoading
  const mapping=analyzeMapping(mappings,form.engine)
  const formCheck=validateConfigForm(form,mappingRunId,mappings,mapping.first,ca)
  const windowCheck=previewWindow(delayMode,delayMinutes,validHours)
  const previewExpired=!!preview&&Date.now()>preview.approvalExpiresAtMs
  const recurringPreviewExpired=!!recurringPreview&&Date.now()>recurringPreview.approvalExpiresAtMs
  const canSave=!!saveConfig&&!formCheck.first&&!locked
  const canPreview=!!selectedConfig&&selectedConfig.enabled&&!locked&&!windowCheck.problem
  const canRecurringPreview=!!selectedConfig&&selectedConfig.enabled&&!locked&&!recurringLoading&&!!recurringStatus&&recurringValidSeconds>0&&recurringValidSeconds<=MAX_VALID_SECONDS
  const activeRecurringGrant=recurringStatus?.grants.find(grant=>grant.effectiveState==='active')??null

  function active(gen:number){return aliveRef.current&&gen===genRef.current}
  function clearReview(){
    approvalSeq.current++
    setPreview(null)
  }
  function clearRecurringReview(){
    recurringApprovalSeq.current++
    setRecurringPreview(null)
  }
  function storeSelected(config:Config|null){
    selectedConfigRef.current=config
    setSelectedConfig(config)
  }
  function beginAction(action:ActionName){
    if(busyRef.current)return null
    busyRef.current=true
    setBusyAction(action)
    return genRef.current
  }
  function endAction(gen:number){
    if(gen===genRef.current){
      busyRef.current=false
      setBusyAction(null)
    }
  }

  async function loadRuns(gen:number){
    const seq=++runsSeq.current
    setRunsLoading(true);setRunsError('')
    try{
      const raw=await invokeHost(COMMAND,{op:'list-runs',payload:{owner:taskId}})
      if(!active(gen)||seq!==runsSeq.current)return
      const parsed=parseRunsResponse(raw,taskId)
      if(!parsed)throw new InvalidResponseError()
      setRuns(parsed.items);setRunsHasMore(parsed.hasMore)
    }catch(error){
      if(!active(gen)||seq!==runsSeq.current)return
      setRuns([]);setRunsHasMore(false)
      setRunsError(explainError(error,'读取已完成批次失败，请刷新重试。','已完成批次列表格式无效，未显示数据。'))
    }finally{
      if(active(gen)&&seq===runsSeq.current)setRunsLoading(false)
    }
  }

  async function loadConfigs(offset:number,gen:number){
    const seq=++configsSeq.current
    setConfigLoading(true);setConfigError('')
    try{
      const raw=await invokeHost(COMMAND,{op:'config-list',payload:{owner:taskId,offset,limit:PAGE_SIZE}})
      if(!active(gen)||seq!==configsSeq.current)return
      const parsed=parsePage(raw,taskId,'config-list',offset,PAGE_SIZE,item=>parseConfig(item,taskId))
      if(!parsed)throw new InvalidResponseError()
      setConfigs(parsed.items);setConfigOffset(offset);setConfigHasMore(parsed.hasMore);setConfigNextOffset(parsed.nextOffset)
      const current=selectedConfigRef.current
      if(current){
        const found=parsed.items.find(item=>item.configId===current.configId)
        if(found){
          if(found.revision!==current.revision||found.enabled!==current.enabled||found.engine!==current.engine||found.sourceRunId!==current.sourceRunId||!sameColumns(found.columns,current.columns)){
            approvalSeq.current++;setPreview(null);setTestResult(null);clearRecurringReview()
          }
          storeSelected(found)
        }
      }else if(parsed.items.length>0){
        storeSelected(parsed.items[0]??null)
      }
    }catch(error){
      if(!active(gen)||seq!==configsSeq.current)return
      setConfigs([]);setConfigHasMore(false);setConfigNextOffset(null)
      setConfigError(explainError(error,'读取配置列表失败，请刷新重试。','配置列表格式无效，未显示配置。'))
    }finally{
      if(active(gen)&&seq===configsSeq.current)setConfigLoading(false)
    }
  }

  async function loadReceipts(offset:number,gen:number){
    const seq=++receiptsSeq.current
    setReceiptLoading(true);setReceiptError('')
    try{
      const raw=await invokeHost(COMMAND,{op:'list-receipts',payload:{owner:taskId,offset,limit:PAGE_SIZE}})
      if(!active(gen)||seq!==receiptsSeq.current)return
      const parsed=parsePage(raw,taskId,'list-receipts',offset,PAGE_SIZE,item=>{
        const job=parseJob(item,taskId)
        return job&&FINISHED_STATES.has(job.state)?job:null
      })
      if(!parsed)throw new InvalidResponseError()
      setReceipts(parsed.items);setReceiptOffset(offset);setReceiptHasMore(parsed.hasMore);setReceiptNextOffset(parsed.nextOffset)
    }catch(error){
      if(!active(gen)||seq!==receiptsSeq.current)return
      setReceipts([]);setReceiptHasMore(false);setReceiptNextOffset(null)
      setReceiptError(explainError(error,'读取入库回执失败，请刷新重试。','回执列表格式无效，未显示回执。'))
    }finally{
      if(active(gen)&&seq===receiptsSeq.current)setReceiptLoading(false)
    }
  }

  async function loadRecurringStatus(gen:number){
    const seq=++recurringSeq.current
    setRecurringLoading(true);setRecurringError('')
    try{
      const raw=await invokeHost(COMMAND,{op:'recurring-status',payload:{owner:taskId}})
      if(!active(gen)||seq!==recurringSeq.current)return
      const parsed=parseRecurringStatus(raw,taskId)
      if(!parsed)throw new InvalidResponseError()
      setRecurringStatus(parsed)
    }catch(error){
      if(!active(gen)||seq!==recurringSeq.current)return
      setRecurringStatus(null)
      setRecurringError(recurringExplainError(error,'读取重复入库状态失败，请刷新重试。','重复入库状态格式无效，未显示授权或批次；请刷新重试。'))
    }finally{
      if(active(gen)&&seq===recurringSeq.current)setRecurringLoading(false)
    }
  }

  useEffect(()=>{
    const gen=++genRef.current
    aliveRef.current=true;busyRef.current=false;approvalSeq.current++;recurringApprovalSeq.current++
    runsSeq.current++;fieldsSeq.current++;configsSeq.current++;receiptsSeq.current++;recurringSeq.current++
    setBusyAction(null)
    setRuns([]);setRunsLoading(true);setRunsError('');setRunsHasMore(false)
    setSelectedRunId('');setMappings([]);setMappingRunId(null);setMappingRows(null);setFieldsLoading(false);setFieldsError('')
    setConfigs([]);setConfigLoading(true);setConfigError('');setConfigOffset(0);setConfigHasMore(false);setConfigNextOffset(null)
    setReceipts([]);setReceiptLoading(true);setReceiptError('');setReceiptOffset(0);setReceiptHasMore(false);setReceiptNextOffset(null)
    setRecurringStatus(null);setRecurringLoading(true);setRecurringError('');setRecurringPreview(null);setRecurringValidSeconds(3600)
    selectedConfigRef.current=null;setSelectedConfig(null);setTestResult(null);setPreview(null);setLastJob(null)
    setEditing(null);setSaveConfig(false);setCa(null);setForm(emptyForm());setMappings([]);setMessage(null);setControl(null)
    setDelayMode('now');setDelayMinutes('15');setValidHours(1)
    if(!validSourceId(taskId)){
      setRunsLoading(false);setRunsError('任务标识无效，不能读取数据库入库数据。')
      setConfigLoading(false);setReceiptLoading(false);setRecurringLoading(false)
      return()=>{if(genRef.current===gen)aliveRef.current=false}
    }
    void loadRuns(gen)
    void loadConfigs(0,gen)
    void loadReceipts(0,gen)
    void loadRecurringStatus(gen)
    return()=>{if(genRef.current===gen)aliveRef.current=false}
    // The effect is keyed by taskId/invokeHost; loaders intentionally read the current owner.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[taskId,invokeHost])

  useEffect(()=>{
    if(!preview&&!recurringPreview)return
    const timer=window.setInterval(()=>setClockTick(v=>v+1),1000)
    return()=>window.clearInterval(timer)
  },[preview,recurringPreview])

  useEffect(()=>{
    if(!recurringPreview||busyRef.current)return
    if(Date.now()>recurringPreview.approvalExpiresAtMs){
      recurringApprovalSeq.current++
      setRecurringPreview(null)
      setMessage({tone:'error',text:'重复入库预览已过期，已清除待审预览，请重新生成预览。'})
    }
  },[recurringPreview,clockTick])

  function refreshAll(){
    if(locked)return
    const gen=genRef.current
    clearReview();clearRecurringReview();setMessage(null)
    void loadRuns(gen)
    void loadConfigs(configOffset,gen)
    void loadReceipts(receiptOffset,gen)
    void loadRecurringStatus(gen)
  }

  async function changeRun(runId:string){
    if(locked)return
    const run=runs.find(item=>item.runId===runId)||null
    clearReview();clearRecurringReview();setMessage(null);setFieldsError('');setFieldsLoading(false)
    const seq=++fieldsSeq.current
    setSelectedRunId(runId)
    setMappings([]);setMappingRunId(null);setMappingRows(null)
    setForm(previous=>({...previous,runId}))
    if(!run)return
    setFieldsLoading(true)
    const gen=genRef.current
    try{
      const raw=await invokeHost(COMMAND,{op:'run-fields',payload:{owner:taskId,runId}})
      if(!active(gen)||seq!==fieldsSeq.current)return
      const parsed=parseRunFields(raw,taskId,runId,run.rowCount)
      if(!parsed)throw new InvalidResponseError()
      setMappings(parsed.fields.map(source=>({source,selected:true,target:source,nullable:true})))
      setMappingRunId(parsed.rowCount===run.rowCount?runId:null)
      setMappingRows(parsed.rowCount)
    }catch(error){
      if(!active(gen)||seq!==fieldsSeq.current)return
      setMappings([]);setMappingRunId(null);setMappingRows(null)
      setFieldsError(explainError(error,'读取批次字段失败，请重新选择该批次。','批次字段格式无效，未载入映射。'))
    }finally{
      if(active(gen)&&seq===fieldsSeq.current)setFieldsLoading(false)
    }
  }

  function updateForm(patch:Partial<ConfigForm>){
    clearReview();clearRecurringReview()
    setForm(previous=>({...previous,...patch}))
  }
  function changeEngine(engine:Engine){
    clearReview();clearRecurringReview()
    setForm(previous=>({...previous,engine,port:previous.port===defaultPort(previous.engine)?defaultPort(engine):previous.port}))
  }
  function updateMapping(index:number,patch:Partial<MappingRow>){
    clearReview();clearRecurringReview();setMessage(null)
    setMappings(previous=>previous.map((row,rowIndex)=>rowIndex===index?{...row,...patch}:row))
  }

  async function selectCa(){
    if(busyRef.current)return
    const gen=beginAction('ca')
    if(gen===null)return
    setMessage(null);clearReview();clearRecurringReview()
    try{
      const raw=await invokeHost(COMMAND,{op:'select-ca',payload:{owner:taskId}})
      if(!active(gen))return
      const parsed=parseCa(raw,taskId)
      if(!parsed)throw new InvalidResponseError()
      setCa(parsed)
      setMessage({tone:'ok',text:`已选择 TLS CA 证书：${parsed.path}（${parsed.fileType.toUpperCase()}）。`})
    }catch(error){
      if(!active(gen))return
      const code=rawErrorCode(error)
      if(code==='ca-selection-cancelled')setMessage({tone:'warn',text:'已取消选择证书，当前 CA 未更改。'})
      else setMessage({tone:'error',text:explainError(error,'选择 TLS CA 证书失败，请重试。','选择 TLS CA 证书响应无效，未更改当前 CA。')})
    }finally{endAction(gen)}
  }

  async function saveConfigAction(){
    if(busyRef.current||!saveConfig||formCheck.first||!ca)return
    const gen=beginAction('save')
    if(gen===null)return
    const editingSnapshot=editing
    const op=editingSnapshot?'update-config':'create-config'
    const payloadColumns=mapping.columns.map(column=>({source:column.source,target:column.target,nullable:column.nullable}))
    const connection={
      engine:form.engine,runId:form.runId,host:form.host,port:Number(form.port),database:form.database,
      schema:form.schema,table:form.table,username:form.username,password:form.password,sslCaPath:ca.path,columns:payloadColumns,
    }
    const payload=editingSnapshot?{owner:taskId,configId:editingSnapshot.configId,revision:editingSnapshot.revision,...connection}:{owner:taskId,...connection}
    setMessage(null);clearReview();clearRecurringReview()
    try{
      const raw=await invokeHost(COMMAND,{op,payload})
      if(!active(gen))return
      const config=parseSavedConfig(raw,taskId,op,form.engine,form.runId,mapping.columns,editingSnapshot)
      if(!config)throw new InvalidResponseError()
      setForm(previous=>({...previous,password:''}));setCa(null);setSaveConfig(false);setEditing(null);setTestResult(null)
      approvalSeq.current++;setPreview(null);recurringApprovalSeq.current++;setRecurringPreview(null);storeSelected(config)
      setMessage({tone:'ok',text:op==='create-config'?'配置已创建（默认停用）。密码与 CA 已清空；请先测试连接，再明确启用。':`配置已更新为修订 ${config.revision}（默认停用）。密码与 CA 已清空，请重新测试连接并启用。`})
      await loadConfigs(0,gen)
    }catch(error){
      if(!active(gen))return
      setForm(previous=>({...previous,password:''}));setCa(null)
      setMessage({tone:'error',text:explainError(error,'配置未保存，请核对连接字段后重试。','本机返回格式无效，未确认配置是否保存；密码与 CA 已清空。')})
    }finally{endAction(gen)}
  }

  function selectConfig(config:Config){
    if(locked)return
    clearReview();clearRecurringReview();setMessage(null);setTestResult(null);setLastJob(null)
    setEditing(null);setSaveConfig(false);setForm(previous=>({...previous,password:''}));setCa(null)
    storeSelected(config)
  }

  function editConfig(config:Config){
    if(locked)return
    clearReview();clearRecurringReview();setMessage(null);setTestResult(null);setLastJob(null)
    fieldsSeq.current++;setFieldsLoading(false);setFieldsError('')
    storeSelected(config)
    setEditing({configId:config.configId,revision:config.revision})
    setForm({engine:config.engine,runId:config.sourceRunId,host:'',port:defaultPort(config.engine),database:'',schema:'',table:'',username:'',password:''})
    setCa(null);setSaveConfig(false)
    setMappings(config.columns.map(column=>({source:column.source,selected:true,target:column.target,nullable:column.nullable})))
    setMappingRunId(config.sourceRunId);setMappingRows(null)
    setSelectedRunId(runs.some(run=>run.runId===config.sourceRunId)?config.sourceRunId:'')
  }
  function cancelEdit(){
    if(locked)return
    clearReview();clearRecurringReview();setEditing(null);setSaveConfig(false);setForm(previous=>({...previous,password:''}));setCa(null);setMessage(null)
  }

  async function testConnection(){
    if(busyRef.current||!selectedConfig)return
    const config=selectedConfig
    const gen=beginAction('test')
    if(gen===null)return
    setMessage(null);setTestResult(null);clearReview()
    try{
      const raw=await invokeHost(COMMAND,{op:'test-connection',payload:{owner:taskId,configId:config.configId,configRevision:config.revision,confirmed:true}})
      if(!active(gen))return
      const result=parseTestResult(raw,taskId,config)
      if(!result)throw new InvalidResponseError()
      setTestResult(result)
      setMessage({tone:result.report.preflightPassed?'ok':'warn',text:result.report.preflightPassed?'连接测试通过：TLS 与目标表预检完成，不代表批准写入。':'连接测试返回：目标表预检未通过，不代表批准写入。'})
    }catch(error){
      if(!active(gen))return
      setTestResult(null)
      setMessage({tone:'error',text:explainError(error,'连接测试失败，未批准任何写入。','连接测试响应无效，未确认结果，也未批准写入。')})
    }finally{endAction(gen)}
  }

  async function setEnabled(enabled:boolean){
    if(busyRef.current||!selectedConfig)return
    const config=selectedConfig,op=enabled?'enable':'disable'
    const gen=beginAction(op)
    if(gen===null)return
    setMessage(null);setTestResult(null);clearReview();clearRecurringReview()
    try{
      const raw=await invokeHost(COMMAND,{op,payload:{owner:taskId,configId:config.configId,revision:config.revision}})
      if(!active(gen))return
      const updated=parseConfigResult(raw,taskId,op,config)
      if(!updated)throw new InvalidResponseError()
      storeSelected(updated)
      setMessage({tone:'ok',text:enabled?'配置已启用。仍需生成预览、确认批准并完成原生确认后才会写入。':'配置已停用；尚未执行的计划不会写入。'})
      await loadConfigs(configOffset,gen)
    }catch(error){
      if(!active(gen))return
      setMessage({tone:'error',text:explainError(error,enabled?'启用配置失败，请刷新后重试。':'停用配置失败，请刷新后重试。','本机返回格式无效，未确认配置状态，请刷新。')})
    }finally{endAction(gen)}
  }

  async function requestPreview(){
    if(busyRef.current||!selectedConfig||!selectedConfig.enabled||windowCheck.problem||windowCheck.delaySeconds===null)return
    const config=selectedConfig,delaySeconds=windowCheck.delaySeconds,validSeconds=windowCheck.validSeconds
    const gen=beginAction('preview')
    if(gen===null)return
    clearReview();setMessage(null);setLastJob(null)
    const seq=approvalSeq.current
    try{
      const raw=await invokeHost(COMMAND,{op:'preview',payload:{owner:taskId,configId:config.configId,configRevision:config.revision,delaySeconds,validSeconds}})
      if(!active(gen)||seq!==approvalSeq.current)return
      const parsed=parsePreview(raw,taskId,config,delaySeconds,validSeconds)
      if(!parsed)throw new InvalidResponseError()
      setPreview(parsed)
    }catch(error){
      if(!active(gen)||seq!==approvalSeq.current)return
      setMessage({tone:'error',text:explainError(error,'生成预览失败，未提交批准。','预览响应无效，未生成可批准计划。')})
    }finally{endAction(gen)}
  }

  function cancelPreview(){
    if(!preview)return
    clearReview();setMessage({tone:'warn',text:busyAction==='approve'?'已取消预览；未完成的批准回包不再应用。':'已取消本次预览，未提交批准。'})
  }

  async function approve(){
    if(busyRef.current||!preview)return
    if(Date.now()>preview.approvalExpiresAtMs){
      clearReview();setMessage({tone:'error',text:'本次批准预览已过期，请重新生成预览。'})
      return
    }
    const pending=preview
    const gen=beginAction('approve')
    if(gen===null)return
    const seq=approvalSeq.current
    setMessage(null)
    try{
      const raw=await invokeHost(COMMAND,{op:'approve',payload:{owner:taskId,reviewId:pending.reviewId}})
      if(!active(gen)||seq!==approvalSeq.current)return
      const job=parseApproved(raw,taskId,pending)
      if(!job)throw new InvalidResponseError()
      approvalSeq.current++;setPreview(null);setLastJob(job)
      setMessage({tone:'ok',text:`已批准本次单次数据库入库；当前状态：${STATE_TEXT[job.state]}。`})
      await loadReceipts(0,gen)
    }catch(error){
      if(!active(gen)||seq!==approvalSeq.current)return
      const code=rawErrorCode(error)
      if(code==='approval-cancelled'){
        setMessage({tone:'warn',text:'已在原生确认窗口取消，本次未批准写入。'})
      }else{
        const terminal=['approval-expired','review-not-found','review-token-invalid','review-mismatch','config-changed','config-disabled','source-changed','approval-window-inactive','window-inactive']
        if(error instanceof InvalidResponseError||terminal.includes(code)){
          approvalSeq.current++;setPreview(null)
        }
        setMessage({tone:'error',text:explainError(error,'未确认批准结果，请核对回执与目标库。','批准响应无效，未确认写入结果，请核对回执与目标库。')})
      }
    }finally{endAction(gen)}
  }

  async function runControl(op:'pause'|'resume'|'stop'){
    if(busyRef.current)return
    const gen=beginAction(op)
    if(gen===null)return
    setMessage(null);clearReview();clearRecurringReview()
    try{
      const raw=await invokeHost(COMMAND,{op,payload:op==='stop'?{owner:taskId,confirmed:true}:{owner:taskId}})
      if(!active(gen))return
      if(op==='pause'){
        const parsed=parsePause(raw,taskId)
        if(!parsed)throw new InvalidResponseError()
        setControl(parsed)
        setMessage({tone:'ok',text:'已暂停所有数据库入库计划。'})
      }else if(op==='resume'){
        const parsed=parseResume(raw,taskId)
        if(!parsed)throw new InvalidResponseError()
        setControl(parsed.control)
        setMessage({tone:'ok',text:parsed.missedCount>0?`已恢复所有数据库入库计划；${parsed.missedCount} 个已到期计划标记为错过，不补跑。`:'已恢复所有数据库入库计划。'})
        await loadReceipts(0,gen)
      }else{
        const parsed=parseStop(raw,taskId)
        if(!parsed)throw new InvalidResponseError()
        setControl(parsed.control)
        setMessage({tone:'ok',text:parsed.unknownCount>0?`已停止所有数据库入库计划；${parsed.unknownCount} 个运行中任务标记为结果未知。`:'已停止所有数据库入库计划。'})
        await loadReceipts(0,gen)
      }
    }catch(error){
      if(!active(gen))return
      const fallback=op==='pause'?'暂停所有数据库入库计划失败，请重试。':op==='resume'?'恢复所有数据库入库计划失败，请重试。':'停止所有数据库入库计划失败，请重试。'
      setMessage({tone:'error',text:explainError(error,fallback,'控制响应无效，未确认全局服务状态，请刷新。')})
    }finally{endAction(gen)}
  }

  async function requestRecurringPreview(){
    if(busyRef.current||!recurringStatus||recurringLoading||!selectedConfig||!selectedConfig.enabled||!positiveInt(recurringValidSeconds)||recurringValidSeconds>MAX_VALID_SECONDS)return
    const config=selectedConfig,validSeconds=recurringValidSeconds
    const gen=beginAction('rec-preview')
    if(gen===null)return
    clearRecurringReview();setMessage(null)
    const seq=recurringApprovalSeq.current
    try{
      const raw=await invokeHost(COMMAND,{op:'recurring-preview',payload:{owner:taskId,configId:config.configId,configRevision:config.revision,validSeconds}})
      if(!active(gen)||seq!==recurringApprovalSeq.current)return
      const parsed=parseRecurringPreview(raw,taskId,config,validSeconds)
      if(!parsed)throw new InvalidResponseError()
      if(Date.now()>parsed.approvalExpiresAtMs){
        setRecurringPreview(null)
        setMessage({tone:'error',text:'重复入库预览已过期，已清除待审预览，请重新生成预览。'})
        return
      }
      setRecurringPreview(parsed)
    }catch(error){
      if(!active(gen)||seq!==recurringApprovalSeq.current)return
      setMessage({tone:'error',text:recurringExplainError(error,'生成重复入库预览失败，未提交授权。','重复入库预览响应无效，未生成可批准授权。')})
    }finally{endAction(gen)}
  }

  function cancelRecurringPreview(){
    if(!recurringPreview)return
    clearRecurringReview();setMessage({tone:'warn',text:busyAction==='rec-approve'?'已取消重复入库预览；未完成的授权回包不再应用。':'已取消重复入库预览，未提交授权。'})
  }

  async function approveRecurring(){
    if(busyRef.current||!recurringPreview)return
    if(Date.now()>recurringPreview.approvalExpiresAtMs){
      clearRecurringReview();setMessage({tone:'error',text:'重复入库预览已过期，已清除待审预览，请重新生成预览。'})
      return
    }
    const pending=recurringPreview
    const gen=beginAction('rec-approve')
    if(gen===null)return
    const seq=recurringApprovalSeq.current
    setMessage(null)
    try{
      const raw=await invokeHost(COMMAND,{op:'recurring-approve',payload:{owner:taskId,reviewId:pending.reviewId}})
      if(!active(gen)||seq!==recurringApprovalSeq.current)return
      const grant=parseRecurringApprove(raw,taskId,pending)
      if(!grant)throw new InvalidResponseError()
      recurringApprovalSeq.current++;setRecurringPreview(null)
      setMessage({tone:'ok',text:`已授权采集完成后重复入库（授权 ${grant.grantId}）；等待新的已完成普通定时采集批次，尚未写入任何数据。`})
      await loadRecurringStatus(gen)
    }catch(error){
      if(!active(gen)||seq!==recurringApprovalSeq.current)return
      const code=rawErrorCode(error)
      if(code==='approval-cancelled'){
        setMessage({tone:'warn',text:'已在原生确认窗口取消，本次未授权重复入库。'})
      }else{
        const terminal=['approval-expired','review-not-found','review-token-invalid','review-mismatch','recurring-review-stale','recurring-config-changed','recurring-config-disabled','recurring-schedule-disabled','recurring-approval-expired','recurring-task-changed','recurring-already-approved','approval-window-inactive','window-inactive']
        if(error instanceof InvalidResponseError||terminal.includes(code))clearRecurringReview()
        setMessage({tone:'error',text:recurringExplainError(error,'未确认重复入库授权结果，请刷新状态核对。','重复入库授权响应无效，未确认授权；请刷新状态核对。')})
        if(['recurring-already-approved','recurring-config-changed','recurring-config-disabled','recurring-review-stale'].includes(code))await loadRecurringStatus(gen)
      }
    }finally{endAction(gen)}
  }

  async function disableRecurring(grant:RecurringGrant){
    if(busyRef.current||grant.effectiveState!=='active')return
    const gen=beginAction('rec-disable')
    if(gen===null)return
    clearRecurringReview();setMessage(null)
    try{
      const raw=await invokeHost(COMMAND,{op:'recurring-disable',payload:{owner:taskId,grantId:grant.grantId,confirmed:true}})
      if(!active(gen))return
      const parsed=parseRecurringDisable(raw,taskId,grant)
      if(!parsed)throw new InvalidResponseError()
      const runningNote=parsed.running.length>0?`当前仍有 ${parsed.running.length} 个批次正在写入，停用不会终止或回滚这些写入；如需立即停止，请使用下方“停止所有数据库入库计划”。`:'当前没有运行中的重复入库批次。'
      if(parsed.disabled){
        const changedNote=parsed.changed?'':'（该授权此前已停用，本次无变更）'
        setMessage({tone:'ok',text:`已停用重复入库授权 ${parsed.grantId}${changedNote}：未来调度不再入库；实际 ${parsed.missedQueuedCount} 个排队中批次标记为已错过，不补跑；已提交写入不受影响，不会回滚已提交写入。${runningNote}`})
      }else{
        setMessage({tone:'warn',text:`重复入库授权未变更（当前有效状态：${GRANT_EFFECTIVE_TEXT[parsed.grant.effectiveState]}）；实际 ${parsed.missedQueuedCount} 个排队中批次标记为已错过。已提交写入不受影响，不会回滚已提交写入。${runningNote}`})
      }
      await loadRecurringStatus(gen)
      await loadReceipts(0,gen)
    }catch(error){
      if(!active(gen))return
      setMessage({tone:'error',text:recurringExplainError(error,'停用重复入库授权失败，请刷新状态后重试。','停用响应无效，未确认授权状态，请刷新状态后重试。')})
    }finally{endAction(gen)}
  }

  const pageText=(offset:number,count:number)=>count===0?'0 条':`第 ${offset+1}–${offset+count} 条`
  const busyText=(action:ActionName,label:string)=>busyAction===action?`${label}…`:label

  return (
    <section className="fw2-ordinary-db-export fw2-cand" aria-label="数据库入库导出" aria-busy={locked}>
      <div className="fw2-ordinary-db-head">
        <div className="fw2-ordinary-db-headmain">
          <strong className="fw2-ordinary-db-title">数据库入库（单次既有批次与可选重复定时入库）</strong>
          <p className="fw2-ordinary-db-note">第 1–3 节仍为当前仅单次已完成批次的既有流程；第 4 节“采集完成后重复入库”默认未授权，需单独显式授权，不会自动开启采集。初次仅只读读取批次、配置、回执与重复入库状态，不连接数据库、不弹框、不批准写入。</p>
        </div>
        <div className="fw2-ordinary-db-actions">
          <button type="button" aria-label="刷新数据库入库数据" onClick={refreshAll} disabled={locked||runsLoading||configLoading||receiptLoading||recurringLoading}>刷新</button>
        </div>
      </div>

      {message&&<div className="fw2-issue" data-level={message.tone==='ok'?'info':message.tone==='warn'?'warning':'error'} role={message.tone==='error'?'alert':'status'}>{message.text}</div>}

      <section className="fw2-ordinary-db-sub" aria-label="已完成采集批次与字段映射">
        <div className="fw2-ordinary-db-subhead">
          <strong className="fw2-ordinary-db-title">1. 已完成批次与字段映射</strong>
          <span className="fw2-ordinary-db-row-meta">仅列出状态为已完成的采集批次</span>
        </div>
        {runsError&&<div className="fw2-issue" data-level="error" role="alert">{runsError}</div>}
        {runsLoading?<p className="fw2-ordinary-db-note" role="status">正在读取已完成批次…</p>:runs.length===0&&!runsError?<p className="fw2-ordinary-db-note">暂无可用的已完成采集批次。</p>:runs.length>0&&(
          <>
            <label className="fw2-ordinary-db-field">
              <span className="fw2-ordinary-db-label">已完成批次（完成时间 · 总行数 · 批次标识）</span>
              <select className="fw2-ordinary-db-input" aria-label="已完成批次" value={selectedRunId} disabled={locked} onChange={event=>void changeRun(event.target.value)}>
                <option value="">请选择已完成批次</option>
                {runs.map(run=><option key={run.runId} value={run.runId}>{formatTime(run.completedAtMs)} · {run.rowCount} 行 · {run.runId}</option>)}
              </select>
            </label>
            {runsHasMore&&<p className="fw2-ordinary-db-note">仅显示最近 100 个已完成批次，请先选择其中一批。</p>}
          </>
        )}
        {fieldsError&&<div className="fw2-issue" data-level="error" role="alert">{fieldsError}</div>}
        {fieldsLoading&&<p className="fw2-ordinary-db-note" role="status">正在读取字段…</p>}
        {!fieldsLoading&&mappingRunId&&mappingRunId===form.runId&&mappings.length>0&&(
          <>
            <p className="fw2-ordinary-db-note">来源批次 {mappingRunId}，共 {mappingRows??'—'} 行、{mappings.length} 个字段。类型固定为 text；请选择字段并显式填写目标列，允许 NULL 可按需调整。</p>
            <div className="fw2-ordinary-db-map" role="group" aria-label="字段映射">
              {mappings.map((row,index)=>{
                const rowError=mapping.errors.get(index)
                return (
                  <div className="fw2-ordinary-db-map-row" key={row.source} data-selected={row.selected}>
                    <label className="fw2-ordinary-db-check fw2-ordinary-db-map-source">
                      <input type="checkbox" checked={row.selected} aria-label={`选择字段 ${row.source}`} disabled={locked} onChange={event=>updateMapping(index,{selected:event.target.checked})}/>
                      <span className="fw2-ordinary-db-code">{row.source}</span>
                    </label>
                    <span className="fw2-badge">text</span>
                    <label className="fw2-ordinary-db-map-target">
                      <span className="fw2-ordinary-db-label">目标列</span>
                      <input className="fw2-ordinary-db-input" aria-label={`目标列 ${row.source}`} value={row.target} placeholder="目标列名" disabled={locked||!row.selected} onChange={event=>updateMapping(index,{target:event.target.value})}/>
                    </label>
                    <label className="fw2-ordinary-db-check">
                      <input type="checkbox" checked={row.nullable} aria-label={`允许空值 ${row.source}`} disabled={locked||!row.selected} onChange={event=>updateMapping(index,{nullable:event.target.checked})}/>
                      <span>允许 NULL</span>
                    </label>
                    {row.selected&&rowError&&<span className="fw2-ordinary-db-field-error" role="alert">{rowError}</span>}
                  </div>
                )
              })}
            </div>
            {mapping.first&&<div className="fw2-issue" data-level="warning" role="alert">{mapping.first}</div>}
          </>
        )}
      </section>

      <section className="fw2-ordinary-db-sub" aria-label="数据库连接与配置">
        <div className="fw2-ordinary-db-subhead">
          <strong className="fw2-ordinary-db-title">2. 数据库连接与配置</strong>
          {editing&&<span className="fw2-badge">正在更新 {editing.configId} · 修订 {editing.revision}</span>}
        </div>
        {editing&&<p className="fw2-ordinary-db-note">更新必须重新填写全部连接字段、数据库密码，并重新通过 select-ca 选择 TLS CA；旧修订将在成功后停用。</p>}
        <div className="fw2-ordinary-db-grid">
          <label className="fw2-ordinary-db-field">
            <span className="fw2-ordinary-db-label">数据库类型</span>
            <select className="fw2-ordinary-db-input" aria-label="数据库类型" value={form.engine} disabled={locked} onChange={event=>changeEngine(event.target.value as Engine)}>
              <option value="mysql">MySQL</option>
              <option value="postgresql">PostgreSQL</option>
            </select>
          </label>
          <label className="fw2-ordinary-db-field">
            <span className="fw2-ordinary-db-label">主机</span>
            <input className="fw2-ordinary-db-input" aria-label="数据库主机" value={form.host} placeholder="db.example.internal" disabled={locked} onChange={event=>updateForm({host:event.target.value})}/>
          </label>
          <label className="fw2-ordinary-db-field">
            <span className="fw2-ordinary-db-label">端口</span>
            <input className="fw2-ordinary-db-input" aria-label="数据库端口" inputMode="numeric" value={form.port} disabled={locked} onChange={event=>updateForm({port:event.target.value})}/>
          </label>
          <label className="fw2-ordinary-db-field">
            <span className="fw2-ordinary-db-label">数据库</span>
            <input className="fw2-ordinary-db-input" aria-label="数据库名" value={form.database} disabled={locked} onChange={event=>updateForm({database:event.target.value})}/>
          </label>
          <label className="fw2-ordinary-db-field">
            <span className="fw2-ordinary-db-label">Schema</span>
            <input className="fw2-ordinary-db-input" aria-label="Schema" value={form.schema} disabled={locked} onChange={event=>updateForm({schema:event.target.value})}/>
          </label>
          <label className="fw2-ordinary-db-field">
            <span className="fw2-ordinary-db-label">目标表</span>
            <input className="fw2-ordinary-db-input" aria-label="目标表" value={form.table} disabled={locked} onChange={event=>updateForm({table:event.target.value})}/>
          </label>
          <label className="fw2-ordinary-db-field">
            <span className="fw2-ordinary-db-label">用户名</span>
            <input className="fw2-ordinary-db-input" aria-label="数据库用户" autoComplete="off" value={form.username} disabled={locked} onChange={event=>updateForm({username:event.target.value})}/>
          </label>
          <label className="fw2-ordinary-db-field">
            <span className="fw2-ordinary-db-label">密码（仅本次 IPC）</span>
            <input className="fw2-ordinary-db-input" aria-label="数据库密码" type="password" autoComplete="new-password" spellCheck={false} value={form.password} disabled={locked} onChange={event=>updateForm({password:event.target.value})}/>
          </label>
          <div className="fw2-ordinary-db-field fw2-ordinary-db-field-wide">
            <span className="fw2-ordinary-db-label">TLS CA 证书（PEM/CRT）</span>
            <div className="fw2-ordinary-db-actions">
              <button type="button" onClick={()=>void selectCa()} disabled={locked}>{busyText('ca','选择 TLS CA 证书')}</button>
              {ca?<><span className="fw2-badge">{ca.fileType.toUpperCase()}</span><span className="fw2-ordinary-db-code">{ca.path}</span></>:<span className="fw2-ordinary-db-row-meta">尚未选择</span>}
            </div>
          </div>
        </div>
        <p className="fw2-ordinary-db-note">边界：目标 schema 与表必须已存在，本功能不会建表或改表结构；opensilk_ingest_receipts 为系统保留回执表，不能作为目标表。MySQL 需 InnoDB，PostgreSQL 需同库 schema；标识符不能带点号、引号或空格。</p>
        <div className="fw2-ordinary-db-actions">
          <label className="fw2-ordinary-db-check">
            <input type="checkbox" aria-label="创建/更新配置" checked={saveConfig} disabled={locked} onChange={event=>{clearReview();clearRecurringReview();setSaveConfig(event.target.checked)}}/>
            <span>创建/更新配置</span>
          </label>
          <button type="button" className={canSave?'primary':undefined} onClick={()=>void saveConfigAction()} disabled={!canSave}>{editing?busyText('save','更新配置'):busyText('save','创建配置')}</button>
          {editing&&<button type="button" onClick={cancelEdit} disabled={locked}>取消修改</button>}
        </div>
        {saveConfig&&formCheck.first&&<div className="fw2-issue" data-level="warning" role="status">{formCheck.first}</div>}
        {editing&&<p className="fw2-ordinary-db-note">原连接提示：主机 {selectedConfig?.hostHint??'—'}，用户 {selectedConfig?.usernameHint??'—'}；更新必须重新输入实际地址、账号、密码与 CA。</p>}
      </section>

      <section className="fw2-ordinary-db-sub" aria-label="配置列表与连接测试">
        <div className="fw2-ordinary-db-subhead">
          <strong className="fw2-ordinary-db-title">3. 配置列表、测试连接与启用</strong>
          <div className="fw2-ordinary-db-actions">
            <span className="fw2-ordinary-db-pager-info">{pageText(configOffset,configs.length)} · 第 {Math.floor(configOffset/PAGE_SIZE)+1} 页</span>
            <button type="button" aria-label="上一页配置" onClick={()=>{if(!locked){clearReview();void loadConfigs(Math.max(0,configOffset-PAGE_SIZE),genRef.current)}}} disabled={locked||configLoading||configOffset===0}>上一页</button>
            <button type="button" aria-label="下一页配置" onClick={()=>{if(!locked&&configNextOffset!==null){clearReview();void loadConfigs(configNextOffset,genRef.current)}}} disabled={locked||configLoading||!configHasMore||configNextOffset===null}>下一页</button>
          </div>
        </div>
        {configError&&<div className="fw2-issue" data-level="error" role="alert">{configError}</div>}
        {configLoading?<p className="fw2-ordinary-db-note" role="status">正在读取配置…</p>:configs.length===0&&!configError?<p className="fw2-ordinary-db-note">暂无数据库入库配置。</p>:configs.length>0&&(
          <ul className="fw2-ordinary-db-list" aria-label="数据库入库配置列表">
            {configs.map(config=>{
              const selected=selectedConfig?.configId===config.configId
              return (
                <li className="fw2-ordinary-db-row" key={config.configId} data-selected={selected}>
                  <div className="fw2-ordinary-db-row-main">
                    <span className="fw2-badge">{engineLabel(config.engine)}</span>
                    <span className="fw2-badge">{config.enabled?'已启用':'未启用'}</span>
                    <span className="fw2-ordinary-db-code">{config.configId}</span>
                    <span className="fw2-ordinary-db-row-meta">修订 {config.revision} · 批次 {config.sourceRunId} · 主机 {config.hostHint} · 用户 {config.usernameHint} · CA {config.tlsCaConfigured?'已配置':'未确认'}</span>
                    <span className="fw2-ordinary-db-row-meta">{config.columns.map(column=>`${column.source} → ${column.target}（text，${column.nullable?'NULL':'NOT NULL'}）`).join('；')}</span>
                  </div>
                  <div className="fw2-ordinary-db-actions">
                    <button type="button" aria-label={`选择配置 ${config.configId}`} onClick={()=>selectConfig(config)} disabled={locked||selected}>{selected?'当前配置':'选择'}</button>
                    <button type="button" aria-label={`修改配置 ${config.configId}`} onClick={()=>editConfig(config)} disabled={locked}>修改配置</button>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
        {selectedConfig?(
          <>
            <div className="fw2-ordinary-db-summary" aria-label="当前选中配置">
              <div className="fw2-ordinary-db-row-main">
                <span className="fw2-badge">{engineLabel(selectedConfig.engine)}</span>
                <span className="fw2-badge">{selectedConfig.enabled?'已启用':'未启用'}</span>
                <span className="fw2-ordinary-db-code">{selectedConfig.configId}</span>
                <span className="fw2-ordinary-db-row-meta">修订 {selectedConfig.revision} · 主机提示 {selectedConfig.hostHint} · 用户提示 {selectedConfig.usernameHint} · 批次 {selectedConfig.sourceRunId}</span>
              </div>
              <div className="fw2-ordinary-db-actions">
                <button type="button" onClick={()=>void testConnection()} disabled={locked}>{busyText('test','测试连接')}</button>
                {selectedConfig.enabled
                  ? <button type="button" onClick={()=>void setEnabled(false)} disabled={locked}>{busyText('disable','停用配置')}</button>
                  : <button type="button" className="primary" onClick={()=>void setEnabled(true)} disabled={locked}>{busyText('enable','启用配置')}</button>}
              </div>
              {testResult&&testResult.configId===selectedConfig.configId&&testResult.revision===selectedConfig.revision&&(
                <div className="fw2-issue" data-level={testResult.report.preflightPassed?'info':'warning'} role="status">
                  {testResult.report.preflightPassed?'连接测试通过：TLS 与目标表预检完成，不代表批准写入。':'连接测试返回预检未通过，不代表批准写入。'}{' '}
                  {engineLabel(testResult.report.engine)} · Schema {testResult.report.schema} · 表 {testResult.report.table} · writeApproved=false
                </div>
              )}
            </div>

            <div className="fw2-ordinary-db-preview-setup" role="group" aria-label="本次单次入库执行时机">
              <label className="fw2-ordinary-db-check">
                <input type="radio" name={`ordinary-db-delay-${taskId}`} checked={delayMode==='now'} disabled={locked} onChange={()=>{clearReview();setDelayMode('now')}}/>
                <span>立即执行</span>
              </label>
              <label className="fw2-ordinary-db-check">
                <input type="radio" name={`ordinary-db-delay-${taskId}`} checked={delayMode==='delay'} disabled={locked} onChange={()=>{clearReview();setDelayMode('delay')}}/>
                <span>延后执行</span>
              </label>
              {delayMode==='delay'&&(
                <label className="fw2-ordinary-db-field fw2-ordinary-db-inline-field">
                  <span className="fw2-ordinary-db-label">延后分钟数（1–1440）</span>
                  <input className="fw2-ordinary-db-input" aria-label="延后分钟数" inputMode="numeric" value={delayMinutes} disabled={locked} onChange={event=>{clearReview();setDelayMinutes(event.target.value)}}/>
                </label>
              )}
              <label className="fw2-ordinary-db-field fw2-ordinary-db-inline-field">
                <span className="fw2-ordinary-db-label">批准有效期</span>
                <select className="fw2-ordinary-db-input" aria-label="批准有效期" value={validHours} disabled={locked} onChange={event=>{clearReview();setValidHours(Number(event.target.value))}}>
                  <option value={1}>1 小时</option>
                  <option value={4}>4 小时</option>
                  <option value={12}>12 小时</option>
                  <option value={24}>24 小时</option>
                </select>
              </label>
              <button type="button" onClick={()=>void requestPreview()} disabled={!canPreview||!!windowCheck.problem}>{busyText('preview','生成预览')}</button>
            </div>
            {!selectedConfig.enabled&&<p className="fw2-ordinary-db-note">请先明确启用当前配置，再生成预览。测试连接通过不代表已启用或已批准写入。</p>}
            {windowCheck.problem&&<div className="fw2-issue" data-level="warning" role="status">{windowCheck.problem}</div>}
            {preview&&(
              <div className="fw2-ordinary-db-summary" role="region" aria-label="入库预览">
                <div className="fw2-ordinary-db-row-main">
                  <span className="fw2-badge">预览 · 尚未批准</span>
                  <strong className="fw2-ordinary-db-title">本次单次入库</strong>
                </div>
                <dl className="fw2-ordinary-db-kv">
                  <div className="fw2-ordinary-db-kv-row"><dt className="fw2-ordinary-db-kv-term">目标</dt><dd className="fw2-ordinary-db-kv-desc">{engineLabel(preview.engine)} · {preview.host}:{preview.port} · 数据库 {preview.database} · {preview.schema}.{preview.table}（用户提示 {preview.usernameHint}）</dd></div>
                  <div className="fw2-ordinary-db-kv-row"><dt className="fw2-ordinary-db-kv-term">映射与行数</dt><dd className="fw2-ordinary-db-kv-desc">{preview.columns.map(column=>`${column.source} → ${column.target}（text，${column.nullable?'NULL':'NOT NULL'}）`).join('；')} · 共 {preview.totalRows} 行（{preview.batchCount} 批）</dd></div>
                  <div className="fw2-ordinary-db-kv-row"><dt className="fw2-ordinary-db-kv-term">计划执行时间</dt><dd className="fw2-ordinary-db-kv-desc"><TimeText ms={preview.dueAtMs}/></dd></div>
                  <div className="fw2-ordinary-db-kv-row"><dt className="fw2-ordinary-db-kv-term">批准有效期至</dt><dd className="fw2-ordinary-db-kv-desc"><TimeText ms={preview.approvalExpiresAtMs}/></dd></div>
                  <div className="fw2-ordinary-db-kv-row"><dt className="fw2-ordinary-db-kv-term">来源</dt><dd className="fw2-ordinary-db-kv-desc">任务 {preview.sourceTaskId} · 批次 {preview.sourceRunId} · 配置修订 {preview.configRevision}</dd></div>
                  <div className="fw2-ordinary-db-kv-row"><dt className="fw2-ordinary-db-kv-term">批准状态</dt><dd className="fw2-ordinary-db-kv-desc">未批准写入（writeApproved=false）；需点击确认，并在原生确认窗口再次确认。</dd></div>
                </dl>
                {previewExpired&&<div className="fw2-issue" data-level="error" role="alert">批准预览已过期，请重新生成预览。</div>}
                <div className="fw2-ordinary-db-actions">
                  <button type="button" className="primary" onClick={()=>void approve()} disabled={locked||previewExpired}>{busyText('approve','确认批准写入')}</button>
                  <button type="button" onClick={cancelPreview}>取消预览</button>
                </div>
              </div>
            )}
            {lastJob&&<div className="fw2-issue" data-level={lastJob.state==='saved'||lastJob.state==='already'?'info':'warning'} role="status">最近批准结果：{STATE_TEXT[lastJob.state]} · {formatTime(lastJob.finishedMs??lastJob.dueAtMs)} · {lastJob.totalRows} 行 · {outcomeText(lastJob.outcomeCode,lastJob.state)}</div>}
          </>
        ):<p className="fw2-ordinary-db-note">从配置列表选择一个配置后，可测试连接、明确启用并生成预览。</p>}
      </section>

      <section className="fw2-ordinary-db-sub" aria-label="采集完成后重复入库">
        <div className="fw2-ordinary-db-subhead">
          <strong className="fw2-ordinary-db-title">4. 采集完成后重复入库（未来普通定时采集批次）</strong>
          {recurringStatus&&<span className="fw2-badge">{activeRecurringGrant?'已授权':'未授权'}</span>}
        </div>
        <p className="fw2-ordinary-db-note">与上方单次已完成批次相互独立：默认未授权；只有手动生成预览并在原生确认窗口确认后才授权。每次未来普通定时采集结束后只写所选映射列；需先在任务设置中单独启用普通定时采集计划，本面板不会自动开启采集、不会自动补跑历史或自动写入。已授权仅表示等待新的已完成采集批次，不代表已经入库。</p>
        {recurringError&&<div className="fw2-issue" data-level="error" role="alert">{recurringError}</div>}
        {recurringLoading?<p className="fw2-ordinary-db-note" role="status">正在读取重复入库状态…</p>:recurringStatus&&(
          <>
            <p className="fw2-ordinary-db-note">状态时间：<TimeText ms={recurringStatus.nowMs}/>；授权与近历史批次均按本机只读返回显示。</p>
            {recurringStatus.grants.length===0?<p className="fw2-ordinary-db-note">尚未授权采集完成后重复入库。</p>:(
              <ul className="fw2-ordinary-db-list" aria-label="重复入库授权列表">
                {recurringStatus.grants.map(grant=>(
                  <li className="fw2-ordinary-db-row" key={grant.grantId}>
                    <div className="fw2-ordinary-db-row-main">
                      <span className="fw2-badge">{GRANT_EFFECTIVE_TEXT[grant.effectiveState]}</span>
                      <span className="fw2-ordinary-db-code">{grant.grantId}</span>
                      <span className="fw2-ordinary-db-row-meta">配置 {grant.configId} 修订 {grant.configRevision} · {engineLabel(grant.engine)} · 来源引擎 {grant.sourceEngine} · 调度代次 {grant.scheduleGeneration}</span>
                      <span className="fw2-ordinary-db-row-meta">批准 <TimeText ms={grant.approvedAtMs}/> · 有效期至 <TimeText ms={grant.expiresAtMs}/> · 最近变更 <TimeText ms={grant.changedMs}/></span>
                      {grant.reason&&<span className="fw2-ordinary-db-row-meta">失效原因：{grantReasonText(grant.reason)}</span>}
                    </div>
                    {grant.effectiveState==='active'&&(
                      <div className="fw2-ordinary-db-actions">
                        <button type="button" aria-label={`停用重复入库授权 ${grant.grantId}`} onClick={()=>void disableRecurring(grant)} disabled={locked}>{busyText('rec-disable','停用重复入库')}</button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {activeRecurringGrant&&<p className="fw2-ordinary-db-note">当前已有有效授权 {activeRecurringGrant.grantId}；如需更换目标配置或有效期，请先停用该授权再重新生成预览。</p>}
            {recurringStatus.occurrences.length===0?<p className="fw2-ordinary-db-note">暂无重复入库批次回执。</p>:(
              <details className="fw2-ordinary-db-details">
                <summary className="fw2-ordinary-db-details-summary">近历史重复入库批次（{recurringStatus.occurrences.length} 条，默认折叠）</summary>
                <ul className="fw2-ordinary-db-list" aria-label="重复入库批次列表">
                  {recurringStatus.occurrences.map(occurrence=>(
                    <li className="fw2-ordinary-db-row" key={occurrence.jobId}>
                      <div className="fw2-ordinary-db-row-main">
                        <span className="fw2-badge">{STATE_TEXT[occurrence.state]}</span>
                        <span className="fw2-ordinary-db-code">{occurrence.jobId}</span>
                        <span className="fw2-ordinary-db-row-meta"><TimeText ms={occurrence.finishedMs??occurrence.createdMs}/> · {occurrence.totalRows} 行 · 配置 {occurrence.configId} 修订 {occurrence.configRevision} · 来源批次 {occurrence.runId}</span>
                        <span className="fw2-ordinary-db-row-meta">授权 {occurrence.grantId} · 调度代次 {occurrence.generation} · 槽位 {occurrence.slot} · {engineLabel(occurrence.engine)}</span>
                        <span className="fw2-ordinary-db-row-meta">{outcomeText(occurrence.outcomeCode,occurrence.state)}</span>
                      </div>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </>
        )}
        <p className="fw2-ordinary-db-note">授权停用仅阻止未来批次，不会终止正在写入的批次，也不会回滚已提交写入；当前正在写入时请使用第 6 节“停止所有数据库入库计划”。</p>
        <div className="fw2-ordinary-db-preview-setup" role="group" aria-label="重复入库授权设置">
          <label className="fw2-ordinary-db-field fw2-ordinary-db-inline-field">
            <span className="fw2-ordinary-db-label">重复入库批准有效期</span>
            <select className="fw2-ordinary-db-input" aria-label="重复入库批准有效期" value={recurringValidSeconds} disabled={locked} onChange={event=>{clearRecurringReview();setRecurringValidSeconds(Number(event.target.value))}}>
              <option value={3600}>1 小时</option>
              <option value={14400}>4 小时</option>
              <option value={43200}>12 小时</option>
              <option value={86400}>24 小时</option>
            </select>
          </label>
          <button type="button" onClick={()=>void requestRecurringPreview()} disabled={!canRecurringPreview}>{busyText('rec-preview','生成重复入库预览')}</button>
        </div>
        {!selectedConfig?<p className="fw2-ordinary-db-note">请先在上方选择一个已启用配置；重复入库绑定该配置的当前修订、目标、映射与任务原始版本。</p>:!selectedConfig.enabled&&<p className="fw2-ordinary-db-note">当前选中配置未启用，不能生成重复入库预览。启用配置不会自动启用普通定时采集计划，也不会自动授权。</p>}
        {recurringPreview&&(
          <div className="fw2-ordinary-db-summary" role="region" aria-label="重复入库预览">
            <div className="fw2-ordinary-db-row-main">
              <span className="fw2-badge">预览 · 尚未授权</span>
              <strong className="fw2-ordinary-db-title">采集完成后重复入库</strong>
            </div>
            <dl className="fw2-ordinary-db-kv">
              <div className="fw2-ordinary-db-kv-row"><dt className="fw2-ordinary-db-kv-term">目标</dt><dd className="fw2-ordinary-db-kv-desc">{engineLabel(recurringPreview.engine)} · {recurringPreview.host}:{recurringPreview.port} · 数据库 {recurringPreview.database} · {recurringPreview.schema}.{recurringPreview.table}（用户提示 {recurringPreview.usernameHint}）· 配置 {recurringPreview.configId} 修订 {recurringPreview.configRevision}</dd></div>
              <div className="fw2-ordinary-db-kv-row"><dt className="fw2-ordinary-db-kv-term">映射列</dt><dd className="fw2-ordinary-db-kv-desc">{recurringPreview.columns.map(column=>`${column.source} → ${column.target}（text，${column.nullable?'NULL':'NOT NULL'}）`).join('；')} · 未来每次行数未知，不做预估</dd></div>
              <div className="fw2-ordinary-db-kv-row"><dt className="fw2-ordinary-db-kv-term">来源</dt><dd className="fw2-ordinary-db-kv-desc">任务 {recurringPreview.sourceTaskId} · 来源引擎 {recurringPreview.sourceEngine}</dd></div>
              <div className="fw2-ordinary-db-kv-row"><dt className="fw2-ordinary-db-kv-term">普通定时采集</dt><dd className="fw2-ordinary-db-kv-desc">调度代次 {recurringPreview.scheduleGeneration} · 间隔 {recurringPreview.scheduleMinutes} 分钟 · 调度批准至 <TimeText ms={recurringPreview.scheduleExpiresAtMs}/></dd></div>
              <div className="fw2-ordinary-db-kv-row"><dt className="fw2-ordinary-db-kv-term">原任务版本（SHA256）</dt><dd className="fw2-ordinary-db-kv-desc"><span className="fw2-ordinary-db-code">{recurringPreview.taskDigest}</span></dd></div>
              <div className="fw2-ordinary-db-kv-row"><dt className="fw2-ordinary-db-kv-term">批准有效期至</dt><dd className="fw2-ordinary-db-kv-desc"><TimeText ms={recurringPreview.approvalExpiresAtMs}/>（本地时间）</dd></div>
              <div className="fw2-ordinary-db-kv-row"><dt className="fw2-ordinary-db-kv-term">授权状态</dt><dd className="fw2-ordinary-db-kv-desc">尚未授权（writeApproved=false）；需点击确认，并在原生确认窗口再次确认。授权成功仅表示等待新的已完成采集批次，不代表已经入库。</dd></div>
            </dl>
            <p className="fw2-ordinary-db-note">每次未来普通定时采集结束后只写入上述映射列；默认不补跑历史批次、不补跑窗口不可见期间错过的调度、状态未知不重试。</p>
            {recurringPreviewExpired&&<div className="fw2-issue" data-level="error" role="alert">重复入库预览已过期，已不可批准，请重新生成预览。</div>}
            <div className="fw2-ordinary-db-actions">
              <button type="button" className="primary" onClick={()=>void approveRecurring()} disabled={locked||recurringPreviewExpired}>{busyText('rec-approve','确认批准重复入库')}</button>
              <button type="button" onClick={cancelRecurringPreview}>取消重复入库预览</button>
            </div>
          </div>
        )}
      </section>

      <section className="fw2-ordinary-db-sub" aria-label="入库回执">
        <div className="fw2-ordinary-db-subhead">
          <strong className="fw2-ordinary-db-title">5. 入库回执</strong>
          <div className="fw2-ordinary-db-actions">
            <span className="fw2-ordinary-db-pager-info">{pageText(receiptOffset,receipts.length)} · 第 {Math.floor(receiptOffset/PAGE_SIZE)+1} 页</span>
            <button type="button" aria-label="上一页回执" onClick={()=>{if(!locked){clearReview();void loadReceipts(Math.max(0,receiptOffset-PAGE_SIZE),genRef.current)}}} disabled={locked||receiptLoading||receiptOffset===0}>上一页</button>
            <button type="button" aria-label="下一页回执" onClick={()=>{if(!locked&&receiptNextOffset!==null){clearReview();void loadReceipts(receiptNextOffset,genRef.current)}}} disabled={locked||receiptLoading||!receiptHasMore||receiptNextOffset===null}>下一页</button>
          </div>
        </div>
        {receiptError&&<div className="fw2-issue" data-level="error" role="alert">{receiptError}</div>}
        {receiptLoading?<p className="fw2-ordinary-db-note" role="status">正在读取回执…</p>:receipts.length===0&&!receiptError?<p className="fw2-ordinary-db-note">暂无已结束的数据库入库回执。</p>:receipts.length>0&&(
          <ul className="fw2-ordinary-db-list" aria-label="入库回执列表">
            {receipts.map(job=>(
              <li className="fw2-ordinary-db-row" key={job.jobId}>
                <div className="fw2-ordinary-db-row-main">
                  <span className="fw2-badge">{STATE_TEXT[job.state]}</span>
                  <span className="fw2-ordinary-db-code">{job.jobId}</span>
                  <span className="fw2-ordinary-db-row-meta"><TimeText ms={job.finishedMs??job.dueAtMs}/> · {job.totalRows} 行 · 配置 {job.configId} 修订 {job.configRevision} · 批次 {job.sourceRunId}</span>
                  <span className="fw2-ordinary-db-row-meta">{outcomeText(job.outcomeCode,job.state)}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="fw2-ordinary-db-sub" aria-label="所有数据库入库计划全局控制">
        <div className="fw2-ordinary-db-subhead">
          <strong className="fw2-ordinary-db-title">6. 全局控制（所有数据库入库计划）</strong>
          {control&&<span className="fw2-badge">{control.stopped?'所有计划已停止':control.paused?'所有计划已暂停':'所有计划运行中'}</span>}
        </div>
        <div className="fw2-ordinary-db-actions">
          <button type="button" aria-label="暂停所有数据库入库计划" onClick={()=>void runControl('pause')} disabled={locked}>{busyText('pause','暂停所有数据库入库计划')}</button>
          <button type="button" aria-label="恢复所有数据库入库计划" onClick={()=>void runControl('resume')} disabled={locked}>{busyText('resume','恢复所有数据库入库计划')}</button>
          <button type="button" className="stop" aria-label="停止所有数据库入库计划" onClick={()=>void runControl('stop')} disabled={locked}>{busyText('stop','停止所有数据库入库计划')}</button>
        </div>
        <p className="fw2-ordinary-db-note">以下操作作用于本机所有数据库入库计划，不是仅停止或恢复当前单次批次。停止后不会伪装单次任务已取消。</p>
      </section>
    </section>
  )
}