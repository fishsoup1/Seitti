import {useEffect,useRef,useState} from 'react'

type Host=(command:string,args?:Record<string,unknown>)=>Promise<unknown>
type ScopeName='metadata'|'status'
type Ttl='1h'|'24h'|'7d'
type GrantSummary={grantId:string;taskRef:string;version:number;scopes:ScopeName[];createdAt:number;expiresAt:number;timeValid:boolean}
type IssuedGrant={grantId:string;receiptId:string;taskRef:string;version:number;kind:'ordinary-run';scopes:ScopeName[];expiresAt:number;token:string}
type Props={host?:Host;owner?:string;runId?:string;runOwner?:string}

const OWNER_PATTERN=/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/
const RUN_PATTERN=/^[a-f0-9]{32}$/
const GRANT_ID_PATTERN=/^grant-[a-f0-9]{32}$/
const TASK_REF_PATTERN=/^run-[a-f0-9]{32}$/
const RECEIPT_ID_PATTERN=/^receipt-[a-f0-9]{32}$/
const TOKEN_PATTERN=/^[a-f0-9]{64}$/
const LIST_KEYS=['grants','companionCliAvailable'] as const
const GRANT_KEYS=['grantId','taskRef','version','scopes','createdAt','expiresAt','timeValid'] as const
const ISSUE_KEYS=['grantId','receiptId','taskRef','version','kind','scopes','expiresAt','token'] as const
const TOOL_METADATA='opensilk_list_authorized_tasks'
const TOOL_STATUS='opensilk_get_task_status'
const DISCLAIMER='仅授权当前选定的冻结运行 ID 及其当前源版本快照；暂停后恢复同一运行且源版本未改变时，只要授权未过期、未被撤销，仍可读取；任何新的运行（包括后续运行、重新运行，即使使用相同规则或任务配置）都不会自动获得授权；过期或被撤销后立即失效，不是全局授权。不包含采集数据行、原始日志、采集执行、文件、网络或本机路径。'
const TRUST_NOTE='外部本机客户端获得的数据可能按其自身设置发送给模型；只在你信任该客户端并核对运行短 ID 与授权范围后才授权。'
const CLI_NOTE='上面是可手动合并进本机客户端配置的完整 mcpServers JSON 示例（仅包含一个服务条目 opensilk-local-readonly，可按需合并到现有 mcpServers 中）；请只手动合并，不要覆盖现有客户端配置，并把 command 替换为你本机配套 opensilk-cli.exe 的实际位置。若同目录未发现该文件，请先构建已有 companion；本面板不会创建新产品、构建、下载或自动写入/配置任何客户端。'
const MAX_LIST_GRANTS=256
const ERROR_TEXT:Record<string,string>={
  'not-approved':'已取消或未批准，未授予外部只读授权。',
  'cancelled':'已取消，未授予外部只读授权。',
  'preview-expired':'审批已超时，未授予外部只读授权；如仍需授权请重新发起。',
  'source-unavailable':'当前运行的来源或任务库不可用（可能已变更、缺失或已撤销），未授予或未修改授权。',
  'invalid-request':'请求无效，未授予或未修改授权。',
  'invalid-argument':'参数无效或当前运行不可用，未授予或未修改授权。',
  'grant-approval-busy':'已有授权确认对话框正在进行，请先处理当前弹窗。',
  'window-inactive':'工作台窗口不可见或已失活，未授予授权。',
  'workspace-changed':'工作区已改变，未授予授权。',
  'ordinary-mcp-read-grant-workbench-only':'只允许从本机工作台窗口操作。',
  'ordinary-mcp-read-grant-window-unavailable':'工作台窗口不可用，未授予授权。',
  'ordinary-mcp-read-grant-unavailable':'本机授权入口暂不可用，未授予或未修改授权。',
  'ordinary-mcp-read-grant-workspace-changed':'工作区已改变，未授予授权。',
  'storage-failure':'本机授权存储暂时不可用，未授予或未修改授权。',
  'grant-limit-reached':'当前授权数量已达上限，请先撤销不再需要的授权。',
}
function isRecord(value:unknown):value is Record<string,unknown>{return !!value&&typeof value==='object'&&!Array.isArray(value)}
function exactKeys(value:Record<string,unknown>,keys:readonly string[]):boolean{const actual=Object.keys(value);return actual.length===keys.length&&keys.every(key=>Object.prototype.hasOwnProperty.call(value,key))}
function validInteger(value:unknown):value is number{return typeof value==='number'&&Number.isSafeInteger(value)&&value>0}
function validScopes(value:unknown):value is ScopeName[]{return Array.isArray(value)&&value.length>=1&&value.length<=2&&new Set(value).size===value.length&&value.every(scope=>scope==='metadata'||scope==='status')}
function safeErrorText(error:unknown):string{
  let code=''
  if(error instanceof Error){code=typeof error.message==='string'?error.message:''}
  else if(typeof error==='string'){code=error}
  else if(typeof error==='number'||typeof error==='boolean'||typeof error==='bigint'){code=String(error)}
  if(code&&Object.prototype.hasOwnProperty.call(ERROR_TEXT,code)){
    const text=ERROR_TEXT[code]
    if(typeof text==='string')return text
  }
  return '操作未完成，未显示任何凭据或本机路径。'
}
function scopeChinese(scopes:ScopeName[]):string{
  const parts:string[]=[]
  if(scopes.includes('metadata'))parts.push('去敏元数据')
  if(scopes.includes('status'))parts.push('运行状态')
  return parts.join(' + ')
}
function safeTimestampMs(seconds:unknown):number|null{
  if(!validInteger(seconds))return null
  const ms=seconds*1000
  if(!Number.isSafeInteger(ms))return null
  try{
    const date=new Date(ms)
    const iso=date.toISOString()
    if(!iso||!Number.isFinite(date.getTime()))return null
    return ms
  }catch{return null}
}
function formatUtc(seconds:number):string{
  const ms=safeTimestampMs(seconds)
  if(ms===null)return '未知时间'
  try{return new Date(ms).toISOString().replace('T',' ').replace('.000Z',' UTC')}catch{return '未知时间'}
}
function safeDateTimeAttr(seconds:number):string{
  const ms=safeTimestampMs(seconds)
  if(ms===null)return ''
  try{return new Date(ms).toISOString()}catch{return ''}
}
function sameScopes(actual:ScopeName[],expected:ScopeName[]):boolean{
  return actual.length===expected.length&&expected.every((scope,index)=>actual[index]===scope)
}
function parseGrantRow(value:unknown):GrantSummary|null{
  if(!isRecord(value)||!exactKeys(value,GRANT_KEYS))return null
  if(typeof value.grantId!=='string'||!GRANT_ID_PATTERN.test(value.grantId))return null
  if(typeof value.taskRef!=='string'||!TASK_REF_PATTERN.test(value.taskRef))return null
  if(value.version!==1||!validScopes(value.scopes)||typeof value.timeValid!=='boolean')return null
  const createdAt=value.createdAt
  const expiresAt=value.expiresAt
  if(!validInteger(createdAt)||!validInteger(expiresAt))return null
  if(safeTimestampMs(createdAt)===null||safeTimestampMs(expiresAt)===null)return null
  if(expiresAt<=createdAt)return null
  return {grantId:value.grantId,taskRef:value.taskRef,version:value.version,scopes:value.scopes,createdAt,expiresAt,timeValid:value.timeValid}
}
function parseListResponse(value:unknown):{grants:GrantSummary[];companionCliAvailable:boolean}|null{
  if(!isRecord(value)||!exactKeys(value,LIST_KEYS)||!Array.isArray(value.grants)||typeof value.companionCliAvailable!=='boolean')return null
  if(value.grants.length>MAX_LIST_GRANTS)return null
  const grants:GrantSummary[]=[]
  for(const row of value.grants){const parsed=parseGrantRow(row);if(!parsed)return null;grants.push(parsed)}
  return {grants,companionCliAvailable:value.companionCliAvailable}
}
function parseIssuedResponse(value:unknown,expectedScopes:ScopeName[]):IssuedGrant|null{
  if(!isRecord(value)||!exactKeys(value,['issued'])||!isRecord(value.issued)||!exactKeys(value.issued,ISSUE_KEYS))return null
  const issued=value.issued
  if(typeof issued.grantId!=='string'||!GRANT_ID_PATTERN.test(issued.grantId))return null
  if(typeof issued.receiptId!=='string'||!RECEIPT_ID_PATTERN.test(issued.receiptId))return null
  if(typeof issued.taskRef!=='string'||!TASK_REF_PATTERN.test(issued.taskRef))return null
  const expiresAt=issued.expiresAt
  if(issued.version!==1||issued.kind!=='ordinary-run'||!validScopes(issued.scopes)||!validInteger(expiresAt)||safeTimestampMs(expiresAt)===null)return null
  if(!sameScopes(issued.scopes,expectedScopes))return null
  if(typeof issued.token!=='string'||!TOKEN_PATTERN.test(issued.token))return null
  return {grantId:issued.grantId,receiptId:issued.receiptId,taskRef:issued.taskRef,version:issued.version,kind:'ordinary-run',scopes:issued.scopes,expiresAt,token:issued.token}
}
function parseRevokeResponse(value:unknown):boolean|null{
  if(!isRecord(value)||!exactKeys(value,['revoked'])||typeof value.revoked!=='boolean')return null
  return value.revoked
}
export function buildGrantConfigText(issued:IssuedGrant):string{
  return JSON.stringify({mcpServers:{'opensilk-local-readonly':{command:'opensilk-cli.exe',args:['--mode','mcp-task-query'],env:{OPENSILK_MCP_TOKEN:issued.token}}}},null,2)
}
export function canShowMcpReadGrant(host:unknown,owner:unknown,runId:unknown,runOwner:unknown):host is Host{
  return typeof host==='function'&&typeof owner==='string'&&OWNER_PATTERN.test(owner)&&typeof runId==='string'&&RUN_PATTERN.test(runId)&&runOwner===owner
}

export function OrdinaryMcpReadGrantPanel({host,owner,runId,runOwner}:Props){
  const eligible=canShowMcpReadGrant(host,owner,runId,runOwner)
  const [open,setOpen]=useState(false)
  const [metadata,setMetadata]=useState(false)
  const [status,setStatus]=useState(false)
  const [ttl,setTtl]=useState<Ttl>('24h')
  const [grants,setGrants]=useState<GrantSummary[]|null>(null)
  const [companion,setCompanion]=useState<boolean|null>(null)
  const [listLoading,setListLoading]=useState(false)
  const [listError,setListError]=useState('')
  const [issuing,setIssuing]=useState(false)
  const [issueNotice,setIssueNotice]=useState('')
  const [receipt,setReceipt]=useState<IssuedGrant|null>(null)
  const [tokenVisible,setTokenVisible]=useState(false)
  const [copyNotice,setCopyNotice]=useState('')
  const [revokingId,setRevokingId]=useState<string|null>(null)
  const [revokeNotice,setRevokeNotice]=useState('')
  const alive=useRef(true)
  const openRef=useRef(false)
  const current=useRef({host,owner,runId,runOwner})
  current.current={host,owner,runId,runOwner}
  const receiptRef=useRef<IssuedGrant|null>(null)
  receiptRef.current=receipt
  const listGeneration=useRef(0)
  const issueGeneration=useRef(0)
  const revokeGeneration=useRef(0)
  const secretGeneration=useRef(0)

  function sameBinding(snapshot:{host?:Host;owner?:string;runId?:string;runOwner?:string}):boolean{
    const now=current.current
    return now.host===snapshot.host&&now.owner===snapshot.owner&&now.runId===snapshot.runId&&now.runOwner===snapshot.runOwner&&canShowMcpReadGrant(now.host,now.owner,now.runId,now.runOwner)
  }
  function clearSecret(){
    receiptRef.current=null
    secretGeneration.current+=1
    setReceipt(null)
    setTokenVisible(false)
    setCopyNotice('')
  }
  function invalidatePending(){
    listGeneration.current+=1
    issueGeneration.current+=1
    revokeGeneration.current+=1
  }

  useEffect(()=>{
    alive.current=true
    return()=>{
      alive.current=false
      openRef.current=false
      receiptRef.current=null
      secretGeneration.current+=1
      invalidatePending()
    }
  },[])

  useEffect(()=>{
    openRef.current=false
    invalidatePending()
    receiptRef.current=null
    secretGeneration.current+=1
    setOpen(false)
    setMetadata(false)
    setStatus(false)
    setTtl('24h')
    setGrants(null)
    setCompanion(null)
    setListLoading(false)
    setListError('')
    setIssuing(false)
    setIssueNotice('')
    setReceipt(null)
    setTokenVisible(false)
    setCopyNotice('')
    setRevokingId(null)
    setRevokeNotice('')
  },[host,owner,runId,runOwner])

  function loadGrants(){
    const snapshot=current.current
    if(!alive.current||!openRef.current||!canShowMcpReadGrant(snapshot.host,snapshot.owner,snapshot.runId,snapshot.runOwner))return
    const requestHost=snapshot.host as Host
    const generation=listGeneration.current+1
    listGeneration.current=generation
    setListLoading(true)
    setListError('')
    void requestHost('ordinary_mcp_read_grant_action',{request:{action:'list',owner:snapshot.owner,runId:snapshot.runId}})
      .then(raw=>{
        if(!alive.current||generation!==listGeneration.current||!openRef.current||!sameBinding(snapshot))return
        const parsed=parseListResponse(raw)
        if(!parsed){setGrants(null);setCompanion(null);setListError('未能确认已授权列表，未显示任何本机路径或凭据。');return}
        setGrants(parsed.grants)
        setCompanion(parsed.companionCliAvailable)
      })
      .catch(error=>{
        if(!alive.current||generation!==listGeneration.current||!openRef.current||!sameBinding(snapshot))return
        setGrants(null)
        setCompanion(null)
        setListError(safeErrorText(error))
      })
      .finally(()=>{
        if(alive.current&&generation===listGeneration.current)setListLoading(false)
      })
  }

  function toggleOpen(){
    if(openRef.current){
      openRef.current=false
      invalidatePending()
      setOpen(false)
      setGrants(null)
      setCompanion(null)
      setListLoading(false)
      setListError('')
      setMetadata(false)
      setStatus(false)
      setTtl('24h')
      setIssuing(false)
      setIssueNotice('')
      setRevokingId(null)
      setRevokeNotice('')
      clearSecret()
    }else{
      openRef.current=true
      setOpen(true)
      loadGrants()
    }
  }

  async function issueGrant(){
    const snapshot=current.current
    const selectedScopes:ScopeName[]=[]
    if(metadata)selectedScopes.push('metadata')
    if(status)selectedScopes.push('status')
    if(!alive.current||!openRef.current||issuing||selectedScopes.length===0||!canShowMcpReadGrant(snapshot.host,snapshot.owner,snapshot.runId,snapshot.runOwner))return
    const requestHost=snapshot.host as Host
    const generation=issueGeneration.current+1
    issueGeneration.current=generation
    clearSecret()
    setIssueNotice('')
    setIssuing(true)
    try{
      const raw=await requestHost('ordinary_mcp_read_grant_action',{request:{action:'issue',owner:snapshot.owner,runId:snapshot.runId,metadata,status,ttl}})
      if(!alive.current||generation!==issueGeneration.current||!openRef.current||!sameBinding(snapshot))return
      const issued=parseIssuedResponse(raw,selectedScopes)
      if(!issued){clearSecret();setIssueNotice('未能确认授权回执（范围、版本或时间校验未通过），未显示任何凭据，请刷新列表核对。');loadGrants();return}
      secretGeneration.current+=1
      receiptRef.current=issued
      setReceipt(issued)
      setTokenVisible(false)
      setCopyNotice('')
      loadGrants()
    }catch(error){
      if(!alive.current||generation!==issueGeneration.current||!openRef.current||!sameBinding(snapshot))return
      clearSecret()
      setIssueNotice(safeErrorText(error))
    }finally{
      if(alive.current&&generation===issueGeneration.current)setIssuing(false)
    }
  }

  async function revokeGrant(grantId:string){
    const snapshot=current.current
    if(!alive.current||!openRef.current||revokingId||!canShowMcpReadGrant(snapshot.host,snapshot.owner,snapshot.runId,snapshot.runOwner))return
    const requestHost=snapshot.host as Host
    const generation=revokeGeneration.current+1
    revokeGeneration.current=generation
    setRevokingId(grantId)
    setRevokeNotice('')
    try{
      const raw=await requestHost('ordinary_mcp_read_grant_action',{request:{action:'revoke',owner:snapshot.owner,runId:snapshot.runId,grantId}})
      if(!alive.current||generation!==revokeGeneration.current||!openRef.current||!sameBinding(snapshot))return
      const revoked=parseRevokeResponse(raw)
      if(revoked===null){setRevokeNotice('未能确认撤销结果，请刷新列表核对。');return}
      if(receiptRef.current?.grantId===grantId)clearSecret()
      setRevokeNotice(revoked?'已撤销该授权。':'该授权已不存在或不属于当前运行，列表已刷新。')
      loadGrants()
    }catch(error){
      if(!alive.current||generation!==revokeGeneration.current||!openRef.current||!sameBinding(snapshot))return
      setRevokeNotice(safeErrorText(error))
    }finally{
      if(alive.current&&generation===revokeGeneration.current)setRevokingId(null)
    }
  }

  async function copyConfig(){
    const secret=receiptRef.current
    const snapshot=current.current
    if(!secret||!openRef.current||!alive.current)return
    const epoch=secretGeneration.current
    const text=buildGrantConfigText(secret)
    try{
      if(typeof navigator==='undefined'||!navigator.clipboard||typeof navigator.clipboard.writeText!=='function')throw new Error('clipboard-unavailable')
      await navigator.clipboard.writeText(text)
      if(!alive.current||!openRef.current||!sameBinding(snapshot)||epoch!==secretGeneration.current||receiptRef.current?.grantId!==secret.grantId)return
      setCopyNotice('已复制本机配置到剪贴板。')
    }catch{
      if(!alive.current||!openRef.current||!sameBinding(snapshot)||epoch!==secretGeneration.current||receiptRef.current?.grantId!==secret.grantId)return
      setTokenVisible(true)
      setCopyNotice('复制失败，请手动选中下方配置文本后复制。')
    }
  }

  if(!eligible)return null

  return (
    <div className="fw2-form-row" aria-label="外部只读授权入口">
      <div className="fw2-inline">
        <button type="button" aria-expanded={open} onClick={toggleOpen}>外部只读授权</button>
      </div>
      {open&&<div className="fw2-form-row" aria-label="外部只读授权">
        <p><strong>仅这次运行，不含后续运行</strong> · 选定运行短 ID：<code>{runId?.slice(0,8)}</code></p>
        <p>{DISCLAIMER}</p>
        <p>{TRUST_NOTE}</p>
        <div className="fw2-inline">
          <label className="fw2-check"><input type="checkbox" checked={metadata} onChange={event=>setMetadata(event.target.checked)}/>去敏元数据（仅别名、版本、任务类型）</label>
          <label className="fw2-check"><input type="checkbox" checked={status} onChange={event=>setStatus(event.target.checked)}/>运行状态（仅当前阶段，不含数据行/日志）</label>
        </div>
        <div className="fw2-inline">
          <label>授权期限 <select aria-label="授权期限" value={ttl} onChange={event=>setTtl(event.target.value as Ttl)}><option value="1h">1 小时</option><option value="24h">24 小时</option><option value="7d">7 天</option></select></label>
          <button className="fw2-primary" type="button" disabled={issuing||(!metadata&&!status)} onClick={()=>void issueGrant()}>{issuing?'正在等待本机确认…':'发放外部只读授权'}</button>
        </div>
        <small>仅按勾选范围授权，未勾选/未授权的范围不受支持。点击后由本机原生确认框决定是否签发。</small>
        {issueNotice&&<p role="alert">{issueNotice}</p>}

        <div className="fw2-form-row" aria-label="当前运行已授权列表">
          <div className="fw2-inline">
            <strong>当前运行已授权</strong>
            <button type="button" disabled={listLoading} onClick={()=>loadGrants()}>刷新列表</button>
          </div>
          {listLoading&&<p>正在读取已授权列表…</p>}
          {listError&&<p role="alert">{listError}</p>}
          {!listLoading&&!listError&&grants!==null&&grants.length===0&&<p>当前运行尚无外部只读授权。</p>}
          {grants?.map(grant=><div className="fw2-form-row" key={grant.grantId}>
            <div className="fw2-inline">
              <code className="fw2-manual-url">{grant.grantId}</code>
              <span>别名 <code>{grant.taskRef}</code> · 版本 {grant.version}</span>
              <span>范围：{scopeChinese(grant.scopes)}</span>
              <span>{grant.timeValid?'时间有效（仅时间判断，不代表来源快照仍有效）':'已过期（仅时间判断）'}</span>
              <span>创建 {formatUtc(grant.createdAt)} · 到期 {formatUtc(grant.expiresAt)}</span>
              <button type="button" disabled={revokingId===grant.grantId} aria-label={'撤销外部只读授权 '+grant.grantId} onClick={()=>void revokeGrant(grant.grantId)}>{revokingId===grant.grantId?'正在撤销…':'撤销'}</button>
            </div>
          </div>)}
          {revokeNotice&&<p role="status">{revokeNotice}</p>}
        </div>

        {receipt&&<div className="fw2-form-row" aria-label="本次授权回执（仅显示一次）">
          <strong>本次授权已签发（凭据仅显示一次，关闭、切换运行或重新发放后清除）</strong>
          <p>运行短 ID：<code>{runId?.slice(0,8)}</code> · 别名 <code>{receipt.taskRef}</code> · 版本 {receipt.version} · 到期 <time dateTime={safeDateTimeAttr(receipt.expiresAt)}>{formatUtc(receipt.expiresAt)}</time></p>
          <p>已授权范围：{scopeChinese(receipt.scopes)}</p>
          <ul aria-label="可用外部只读工具">
            <li><code>{TOOL_METADATA}</code>：{receipt.scopes.includes('metadata')?'已授权':'未授权，不支持'}</li>
            <li><code>{TOOL_STATUS}</code>：{receipt.scopes.includes('status')?'已授权':'未授权，不支持'}</li>
          </ul>
          <p>仅支持上述两个已有只读工具；不提供运行/停止、数据行、原始日志、文件、SQL、网络端口、自动写入或自动配置客户端或代码执行。</p>
          {companion===false&&<p role="status">未发现同目录 opensilk-cli.exe；请先构建已有配套 CLI，并在客户端中填写其本机实际位置（本面板不会构建、下载或自动写入客户端）。</p>}
          {companion===true&&<p role="status">同目录发现 opensilk-cli.exe 文件（仅表示文件存在，不代表已安装、已配置或可连接）。</p>}
          {companion===null&&<p>尚未确认配套 CLI 是否位于同目录；请按客户端要求填写其本机实际位置。</p>}
          <div className="fw2-inline">
            <button type="button" onClick={()=>{setTokenVisible(visible=>!visible);setCopyNotice('')}}>{tokenVisible?'隐藏':'显示'}</button>
            <button type="button" onClick={()=>void copyConfig()}>复制本机配置</button>
          </div>
          {tokenVisible&&<>
            <p>令牌（仅本次显示）：<code className="fw2-manual-url">{receipt.token}</code></p>
            <p>可手动合并的完整 mcpServers JSON 示例（仅手动合并，不要覆盖现有客户端配置）：</p>
            <pre className="fw2-regex-preview" aria-label="本机 MCP 配置示例">{buildGrantConfigText(receipt)}</pre>
          </>}
          {copyNotice&&<p role="status">{copyNotice}</p>}
          <p>{CLI_NOTE}</p>
        </div>}
      </div>}
    </div>
  )
}