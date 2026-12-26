import {useRef,useState,useEffect,useLayoutEffect,useCallback,useReducer,useMemo,type ReactNode} from 'react'
import {ArrowLeft,ArrowRight,Search,Plus,Maximize2,Minimize2,PanelRight,PanelRightOpen,RefreshCw,X,Square,MessageSquare,Layers,History,Settings,Globe,Download,NotebookText,EllipsisVertical,Ellipsis,Puzzle,Sparkles,Printer,Camera,Minus,ChevronLeft,ChevronRight,Code,Terminal,GitCompareArrows,FileText,Trash2,MonitorSmartphone,Check} from 'lucide-react'
import {createPortal,flushSync} from 'react-dom'
import {CHROME_DEVTOOLS_EDGE_OPTION_DESC,CHROME_DEVTOOLS_EDGE_OPTION_LABEL,CHROME_DEVTOOLS_ISOLATION_NOTE,CHROME_DEVTOOLS_OPTION_DESC,CHROME_DEVTOOLS_OPTION_LABEL,CHROME_DEVTOOLS_REPEAT,CHROME_DEVTOOLS_STATE_FAILED,DEVTOOLS_CONFIRM_COPY,DEVTOOLS_DISABLED_SITE,DEVTOOLS_DISABLED_STATE,DEVTOOLS_LIFECYCLE_NOTE,DEVTOOLS_NOT_VISIBLE,DEVTOOLS_STALE,DEVTOOLS_STATE_FAILED,IDLE_FIND,IDLE_CAPTURE,IDLE_REFRESH,ZOOM_PRESETS,ZOOM_RESET,VIEWPORT_MODES,captureStatusView,chromeDebugRunning,devToolsAvailability,devToolsTarget,devToolsTicketFor,devToolsTicketMatches,findBarView,findTermError,getTabViewport,isCaptureActive,isRefreshPending,isViewportMode,isZoomPreset,normalizeRefreshReceipt,pageActionUnavailable,refreshButtonLabel,refreshStatusView,removeTabViewport,setTabViewport,viewportBounds,viewportLabel,type CaptureStatus,type DevToolsTicket,type FindStatus,type LogicalBounds,type PageMenuOp,type RefreshReceipt,type ViewportMode} from './browser-sidebar-tools'
import {BROWSE_HISTORY_LIMIT,INITIAL_NAV_TRACKER,MAX_BROWSER_TABS,activateNavigation,askPreviewMatches,beginNavigation,buildAskAiDraft,cancelPendingNavigation,clearNavigationHistory,createBrowseSessionState,findComposer,historyRowPresentation,hostnameForAsk,insertComposerDraft,nextNewTabId,observeNavigation,pageTabItems,reduceBrowseSession,stopPendingNavigation,verifyComposerInsertion,type AskPreview,type NavTrackerState} from './browser-sidebar-session'
import {IDLE_DOWNLOAD,DOWNLOAD_ARM_IDLE,DOWNLOAD_CLEAR_CONFIRM,DOWNLOAD_CLEAR_EMPTY,DOWNLOAD_RESET_CONFIRM,DOWNLOAD_RESET_DONE,downloadBarView,downloadReceiptView,downloadUrlError,downloadsMenuCount,type DownloadInfo} from './browser-sidebar-download'
import {currentFlowDigest,runStatusView,type ChatFlowDigest} from './browser-sidebar-flow'
import {MAX_NEW_TAB_RESULTS,addressHostLabel,classifyNewTabEntry,collectAttachmentCandidates,findAttachmentChip,isAllowedBrowserAddress,planOverlayCutout,searchAttachmentCandidates,usableOverlayPanelRect,zoomStep,type NewTabEntry} from './browser-sidebar-refit'
import {SELECTION_DISABLED_STATE,SELECTION_GEOMETRY_MAX,SELECTION_MAX_LINES,SELECTION_MODE_LABEL,SELECTION_STALE_MESSAGE,insertSelectionDraft,normalizeSelectionText,planSelectionCommentGeometry,selectionAvailability,selectionFailureMessage,selectionTicketFor,selectionTicketMatches,unionSelectionRects,type SelectionCommentGeometry,type SelectionPreview,type SelectionRect,type SelectionTicket,type SelectionTicketContext} from './browser-sidebar-selection'
import {SelectionCommentPanel,type SelectionCommentStatus} from './SelectionCommentPanel'
import './browser-sidebar.css'

type Host=(name:string,args?:Record<string,unknown>)=>Promise<unknown>
type SelectionWireOutcome={ok?:unknown;reason?:unknown;message?:unknown;text?:unknown;rects?:unknown;tab?:unknown;devtoolsEpoch?:unknown}
type S={address:string,back:boolean,forward:boolean,loading:boolean,notice:string,zoom:number,find:FindStatus,capture:CaptureStatus,download:DownloadInfo,tab:number,devtoolsEpoch:number,chromeDebug?:{running?:boolean},refresh?:RefreshReceipt,selection?:SelectionWireOutcome|null}
const SELECTION_NO_SPACE_MESSAGE='选区附近空间不足，无法显示评论浮层；页面保持可见，请调整窗口后再试。'
function selectionInsertFailureText(reason:string):string{
 switch(reason){
   case 'host_invalid':return '当前页面不是可引用的本机页面，草稿未修改。'
   case 'comment_invalid':return '评论包含不可见或控制字符，草稿未修改。'
   case 'maxlength':return '当前草稿已达长度上限，未修改草稿。'
   case 'disabled':case 'readonly':return '当前对话输入框不可编辑，草稿未修改。'
   case 'cap':return '引用内容超过草稿长度上限，未修改草稿。'
   case 'unverified':return '未能确认文字已加入草稿，请查看当前对话输入框。'
   case 'missing':return '未找到当前对话输入框，草稿未修改。'
   default:return '选区无效，草稿未修改。'
 }
}
function parseSelectionOutcome(outcome:SelectionWireOutcome|null|undefined,tab:number,devtoolsEpoch:number):{ok:true;preview:SelectionPreview}|{ok:false;message:string}{
 if(!outcome||typeof outcome!=='object')return {ok:false,message:selectionFailureMessage(null)}
 if(outcome.ok!==true)return {ok:false,message:selectionFailureMessage(outcome.reason)}
 if(outcome.tab!==tab||outcome.devtoolsEpoch!==devtoolsEpoch)return {ok:false,message:SELECTION_STALE_MESSAGE}
 const normalized=normalizeSelectionText(outcome.text)
 if(!normalized.ok)return {ok:false,message:selectionFailureMessage(normalized.reason)}
 if(!Array.isArray(outcome.rects)||outcome.rects.length===0||outcome.rects.length>SELECTION_MAX_LINES)return {ok:false,message:selectionFailureMessage('bounds_invalid')}
 const rects:SelectionRect[]=[]
 for(const raw of outcome.rects){
   if(!Array.isArray(raw)||raw.length!==4)return {ok:false,message:selectionFailureMessage('bounds_invalid')}
   const [left,top,right,bottom]=raw as unknown[]
   if(typeof left!=='number'||typeof top!=='number'||typeof right!=='number'||typeof bottom!=='number')return {ok:false,message:selectionFailureMessage('bounds_invalid')}
   if(![left,top,right,bottom].every(Number.isInteger))return {ok:false,message:selectionFailureMessage('bounds_invalid')}
   if(left<0||top<0||right<=left||bottom<=top||right>SELECTION_GEOMETRY_MAX||bottom>SELECTION_GEOMETRY_MAX)return {ok:false,message:selectionFailureMessage('bounds_invalid')}
   rects.push({left,top,right,bottom})
 }
 return {ok:true,preview:{text:normalized.text,rects}}
}
type HistoryCause={kind:'nav'}|{kind:'poll';pendingId:number}|null
type Overlay=null|'menu'|'ask'|'extensions'
type MenuView='main'|'device'|'history'|'downloads'|'clear'|'settings'
type ExtensionView='main'|'manage'
type NewTabView='home'|'pages'|'changes'|'terminal'
type AskTone={tone:'ok'|'bad';text:string}
type Airspace='hidden'|'cutout'|'full'
type SyncAction={kind:'hide'}|{kind:'show';bounds:LogicalBounds}|{kind:'cutout';bounds:LogicalBounds;cutout:LogicalBounds}

const blank:S={address:'',back:false,forward:false,loading:false,notice:'',zoom:100,find:IDLE_FIND,capture:IDLE_CAPTURE,download:IDLE_DOWNLOAD,tab:1,devtoolsEpoch:0,chromeDebug:{running:false},refresh:IDLE_REFRESH}
let seq=Date.now()*1000
// Serialize lifecycle and navigation. A teardown always runs after its own pending open,
// before any new session's show; stale results never update the subsequent chat.
let queue=Promise.resolve<unknown>(null)
function enqueue(host:Host,request:Record<string,unknown>,gate?:()=>boolean):Promise<S>{
 const n=++seq,exec=()=>gate&&!gate()?Promise.resolve(null as unknown as S):host('browser_sidebar_action',{request,seq:n}) as Promise<S>
 const p=queue.then(exec,exec);queue=p.catch(()=>undefined);return p
}
const widths=[32,36,40,44,48,52,56] as const
const allowed=isAllowedBrowserAddress
const storedWidth=()=>{try{const v=Number(localStorage.getItem('opensilk.browserSidebar.width'));return widths.indexOf(v as typeof widths[number])>=0?v:48}catch{return 48}}

function focusableIn(root:HTMLElement):HTMLElement[]{
 return Array.from(root.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),a[href],[tabindex]:not([tabindex="-1"])')).filter(el=>el.tabIndex>=0&&!el.hasAttribute('hidden')&&el.getAttribute('aria-hidden')!=='true')
}

export type BrowserWorkspaceProps={
 children:ReactNode
 invokeHost?:Host
 sessionKey?:string|null
 obscured?:boolean
 /** Optional minimal precomputed current-chat digest; never full turns or mailbox state. */
 flowDigest?:ChatFlowDigest|null
}

export function BrowserWorkspace({children,invokeHost,sessionKey,obscured=false,flowDigest:inputFlowDigest}:BrowserWorkspaceProps){
 const [open,setOpen]=useState(false),[basis,setBasis]=useState(storedWidth)
 const [tabs,setTabs]=useState<number[]>([1]),[selected,setSelected]=useState(1),[names,setNames]=useState<Record<number,string>>({})
 const [keyboard,setKeyboard]=useState(false)
 const [expanded,setExpanded]=useState(false),[engaged,setEngaged]=useState(false),[busy,setBusy]=useState(false)
 const [overlay,setOverlay]=useState<Overlay>(null),[menuView,setMenuView]=useState<MenuView>('main'),[extView,setExtView]=useState<ExtensionView>('main'),[extensionsHidden,setExtensionsHidden]=useState(false)
 const [menuOpening,setMenuOpening]=useState(false),[zoomPending,setZoomPending]=useState(false),[viewportPending,setViewportPending]=useState(false),[pagePending,setPagePending]=useState(false),[capturePending,setCapturePending]=useState(false),[captureStrip,setCaptureStrip]=useState(false)
 const [devToolsConfirm,setDevToolsConfirm]=useState<DevToolsTicket|null>(null),[devToolsPending,setDevToolsPending]=useState(false),[devToolsChooser,setDevToolsChooser]=useState(false),[devToolsEngine,setDevToolsEngine]=useState<'edge'|'chrome'>('edge')
 const [findOpen,setFindOpen]=useState(false),[findTerm,setFindTerm]=useState(''),[findStarting,setFindStarting]=useState(false),[findStepPending,setFindStepPending]=useState(false),[findError,setFindError]=useState('')
 const [viewports,setViewports]=useState<Record<number,ViewportMode>>({})
 const [browse,dispatchBrowse]=useReducer(reduceBrowseSession,createBrowseSessionState())
 const [narrow,setNarrow]=useState(false),[chatPeek,setChatPeek]=useState(false)
 const [newTabQuery,setNewTabQuery]=useState(''),[newTabView,setNewTabView]=useState<NewTabView>('home'),[newTabMessage,setNewTabMessage]=useState(''),[newTabNotice,setNewTabNotice]=useState(''),[showRunHistory,setShowRunHistory]=useState(false),[attachmentCandidates,setAttachmentCandidates]=useState<ReturnType<typeof collectAttachmentCandidates>>([])
 const [airspace,setAirspace]=useState<Airspace>('hidden'),[cutoutPending,setCutoutPending]=useState(false)
 const [info,setInfo]=useState<S>(blank),[addr,setAddr]=useState(''),[addrFocused,setAddrFocused]=useState(false),[error,setError]=useState('')
 const [refreshError,setRefreshError]=useState(''),[refreshDismissedId,setRefreshDismissedId]=useState(0)
 const [clearConfirm,setClearConfirm]=useState(false),[clearStatus,setClearStatus]=useState('')
 const [downloadUrl,setDownloadUrl]=useState(''),[downloadError,setDownloadError]=useState(''),[downloadPending,setDownloadPending]=useState(false),[savePending,setSavePending]=useState(false),[downloadBar,setDownloadBar]=useState(false),[downloadsClearConfirm,setDownloadsClearConfirm]=useState(false),[resetConfirm,setResetConfirm]=useState(false)
 const [ask,setAsk]=useState<AskPreview|null>(null),[askStatus,setAskStatus]=useState<AskTone|null>(null),[askBusy,setAskBusy]=useState(false)
 const [selectionMode,setSelectionMode]=useState(false),[selectionPreview,setSelectionPreview]=useState<SelectionPreview|null>(null),[selectionTicket,setSelectionTicket]=useState<SelectionTicket|null>(null),[selectionComment,setSelectionComment]=useState(''),[selectionGeometry,setSelectionGeometry]=useState<SelectionCommentGeometry|null>(null),[selectionStatus,setSelectionStatus]=useState<SelectionCommentStatus|null>(null),[selectionNotice,setSelectionNotice]=useState(''),[selectionBusy,setSelectionBusy]=useState(false),[selectionAdded,setSelectionAdded]=useState(false),[selectionReading,setSelectionReading]=useState(false)
 const {history,remember:rememberSources}=browse
 const key=useRef(1),epoch=useRef(0),changing=useRef(false),liveSession=useRef(sessionKey)
 const [active,setActive]=useState(false)
 const destination=document.getElementById('titlebarBrowserSlot')
 const wrap=useRef<HTMLDivElement>(null),slot=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null),menuTrigger=useRef<HTMLButtonElement>(null),extTrigger=useRef<HTMLButtonElement>(null),findInput=useRef<HTMLInputElement>(null),navEdit=useRef<HTMLInputElement>(null),newTabSearch=useRef<HTMLInputElement>(null)
 const sideChatRef=useRef<HTMLButtonElement>(null),changesBtnRef=useRef<HTMLButtonElement>(null),terminalBtnRef=useRef<HTMLButtonElement>(null),pagesBtnRef=useRef<HTMLButtonElement>(null),newTabBackRef=useRef<HTMLButtonElement>(null)
 const popoverRef=useRef<HTMLDivElement>(null),askPanelRef=useRef<HTMLDivElement>(null),extManageBtnRef=useRef<HTMLButtonElement>(null)
 const downloadUrlRef=useRef<HTMLInputElement>(null),downloadClearTriggerRef=useRef<HTMLButtonElement>(null),resetTriggerRef=useRef<HTMLButtonElement>(null),resetCancelRef=useRef<HTMLButtonElement>(null)
 const clearTriggerRef=useRef<HTMLButtonElement>(null),clearCancelRef=useRef<HTMLButtonElement>(null),askOpenRef=useRef<HTMLButtonElement>(null)
 const token=useRef(0),visible=useRef(false),geo=useRef(''),syncRef=useRef<()=>Promise<void>>(async()=>{}),syncOwner=useRef(0),syncFlight=useRef<{owner:number;key:string;promise:Promise<void>}|null>(null),drag=useRef(false),dirty=useRef(false),devToolsOpening=useRef(false)
 const invalidateGeometry=useCallback((nextGeo:string)=>{syncOwner.current++;syncFlight.current=null;geo.current=nextGeo;visible.current=false},[])
 const hideGeometry=useCallback(()=>{syncOwner.current++;syncFlight.current=null;visible.current=false;geo.current='hide'},[])
 const nav=useRef<NavTrackerState>(INITIAL_NAV_TRACKER),navIdRef=useRef(0)
 const findPageAddress=useRef(''),findPageGeneration=useRef(0),findPageTab=useRef(0)
 const hidden=useRef(obscured);hidden.current=obscured
 const host=useRef(invokeHost);host.current=invokeHost
 const selectedRef=useRef(selected);selectedRef.current=selected
 const infoRef=useRef(info);infoRef.current=info
 const overlayRef=useRef<Overlay>(overlay);overlayRef.current=overlay
 const menuOpeningRef=useRef(false)
 const refreshSendPending=useRef(false)
 const engagedRef=useRef(engaged);engagedRef.current=engaged
 const askRef=useRef(ask);askRef.current=ask
 const airspaceRef=useRef(airspace);airspaceRef.current=airspace
 const selectionModeRef=useRef(selectionMode);selectionModeRef.current=selectionMode
 const selectionPreviewRef=useRef(selectionPreview);selectionPreviewRef.current=selectionPreview
 const selectionTicketRef=useRef(selectionTicket);selectionTicketRef.current=selectionTicket
 const selectionGeometryRef=useRef(selectionGeometry);selectionGeometryRef.current=selectionGeometry
 const selectionCommentRef=useRef(selectionComment);selectionCommentRef.current=selectionComment
 const selectionBusyRef=useRef(selectionBusy);selectionBusyRef.current=selectionBusy
 const selectionAddedRef=useRef(selectionAdded);selectionAddedRef.current=selectionAdded
 const selectionReadingRef=useRef(false)
 const selectionPaneKeyRef=useRef('')
 const cancelSelectionRef=useRef<(notice?:string)=>void>(()=>{})
 const viewport=getTabViewport(viewports,selected)
 const chatPeekActive=chatPeek&&(expanded||narrow)
 const menuOpen=overlay==='menu'
 const restAddress=useMemo(()=>addressHostLabel(info.address),[info.address])
 const newTabEntry=useMemo(()=>classifyNewTabEntry(newTabQuery),[newTabQuery])
 const localSearch=useMemo(()=>newTabView==='home'&&newTabEntry.kind==='local'?searchAttachmentCandidates(attachmentCandidates,newTabEntry.query):null,[newTabView,newTabEntry,attachmentCandidates])
 const flowDigest=useMemo(()=>inputFlowDigest?currentFlowDigest(inputFlowDigest,sessionKey??null):null,[inputFlowDigest,sessionKey])
 const hasFlowDigest=inputFlowDigest!=null
 const findView=findBarView(info.find,{starting:findStarting,loading:info.loading,busy:busy||pagePending||findStepPending})
 const findStatus=findError||findView.status
 const findState=findError?'error':findView.state
 const canStep=findView.canStep&&!findError
 const captureView=captureStatusView(info.capture),captureVisible=Boolean(captureView)
 const captureRunning=capturePending||isCaptureActive(info.capture)
 const downloadInfo=info.download??IDLE_DOWNLOAD
 const downloadBarState=downloadBarView(downloadInfo)
 const downloadsCount=downloadsMenuCount(downloadInfo)
 const downloadReceipts=Array.isArray(downloadInfo.receipts)?downloadInfo.receipts:[]
 const downloadMax=Number.isFinite(downloadInfo.max)&&downloadInfo.max>0?downloadInfo.max:12
 const refreshReceipt=normalizeRefreshReceipt(info.refresh,selected)
 const refreshPending=isRefreshPending(refreshReceipt)
 const refreshView=refreshStatusView(info.refresh,{tab:selected,apiError:refreshError})
 const refreshDismissed=refreshReceipt.id>0&&refreshReceipt.id===refreshDismissedId
 const refreshNotice=refreshView&&!(refreshDismissed&&(refreshView.state==='completed'||refreshView.state==='cancelled'))?refreshView:null
 const refreshLabel=refreshButtonLabel(info.refresh,{tab:selected,loading:info.loading})
 const selectionAskAvailability=selectionAvailability({address:info.address,loading:info.loading,tab:info.tab,docEpoch:info.devtoolsEpoch},{visible:true,busy:busy||pagePending||capturePending||selectionReading,selected})
 const selectionCanCommit=Boolean(selectionMode&&selectionTicket&&selectionPreview&&!selectionAdded&&!selectionReading&&selectionTicketMatches(selectionTicket,{session:sessionKey??null,life:token.current,tab:selected,docEpoch:info.devtoolsEpoch,address:info.address,loading:info.loading,visible:!hidden.current&&!obscured&&overlay===null&&airspace!=='hidden'}))

 function resetFind(){setFindOpen(false);setFindStarting(false);setFindStepPending(false);setFindError('');setFindTerm('')}
 const clearAskPreview=useCallback(()=>{setAsk(null);setAskStatus(null);setAskBusy(false)},[])
 const dropSelectionState=useCallback((notice='')=>{
   selectionReadingRef.current=false;selectionPaneKeyRef.current=''
   setSelectionMode(false);setSelectionPreview(null);setSelectionTicket(null);setSelectionComment('');setSelectionGeometry(null);setSelectionStatus(null);setSelectionNotice(notice);setSelectionBusy(false);setSelectionAdded(false);setSelectionReading(false)
 },[])
 const cancelSelection=useCallback((notice='')=>{
   dropSelectionState(notice);invalidateGeometry('')
   requestAnimationFrame(()=>{void syncRef.current()})
 },[dropSelectionState,invalidateGeometry])
 cancelSelectionRef.current=cancelSelection
 const clearMenuExtras=useCallback(()=>{setClearConfirm(false);setClearStatus('');setDownloadsClearConfirm(false);setDownloadError('');setResetConfirm(false);setDevToolsConfirm(null);setDevToolsPending(false);setDevToolsChooser(false)},[])
 const dismissOverlayState=useCallback(()=>{clearAskPreview();clearMenuExtras();setMenuView('main');setExtView('main');setCutoutPending(false);setOverlay(null)},[clearAskPreview,clearMenuExtras])
 const resetNewTabState=useCallback(()=>{setNewTabQuery('');setNewTabView('home');setNewTabMessage('');setNewTabNotice('');setShowRunHistory(false);setAttachmentCandidates([])},[])
 const resetSessionState=useCallback(()=>{
   dispatchBrowse({type:'reset'});nav.current=INITIAL_NAV_TRACKER
   dismissOverlayState();dropSelectionState('');setChatPeek(false);setExtensionsHidden(false);setNewTabNotice('')
   setRefreshError('');setRefreshDismissedId(0)
   setDownloadUrl('');setDownloadError('');setDownloadPending(false);setSavePending(false);setDownloadBar(false);setDownloadsClearConfirm(false);setResetConfirm(false)
 }, [dispatchBrowse, dismissOverlayState, dropSelectionState])
 const closeOverlay=useCallback((restoreFocus=true,target:'menu'|'extensions'|'ask'|'none'='menu')=>{
   dismissOverlayState()
   invalidateGeometry('')
   requestAnimationFrame(()=>{
     if(restoreFocus&&target!=='none'){
       const el=target==='ask'?askOpenRef.current:target==='extensions'?extTrigger.current:menuTrigger.current
       el?.focus({preventScroll:true})
     }
     void syncRef.current()
   })
 },[dismissOverlayState,invalidateGeometry])
 const update=useCallback((v:S,cause:HistoryCause=null)=>{
   setInfo(v);if(v.address){if(!dirty.current)setAddr(v.address);setEngaged(true);const id=key.current;let title=v.address;try{const u=new URL(v.address);title=u.hostname+(u.pathname==='/'?'':u.pathname)}catch{}setNames(old=>old[id]===title?old:{...old,[id]:title})}
   if(cause){
     const tab=key.current
     const observation=cause.kind==='nav'
       ? {kind:'nav' as const,tab,life:token.current,epoch:epoch.current,loading:v.loading,address:v.address}
       : {kind:'poll' as const,pendingId:cause.pendingId,tab,life:token.current,epoch:epoch.current,loading:v.loading,address:v.address}
     const result=observeNavigation(nav.current,observation)
     nav.current=result.state
     if(result.record)dispatchBrowse({type:'record',source:result.record})
   }
 },[dispatchBrowse])
 const run=useCallback(async(request:Record<string,unknown>,opts?:{refresh?:boolean})=>{
   const mine=token.current,revision=epoch.current,h=host.current;if(!h||changing.current){setError('此时无法连接本地浏览器。');return false}
   try{const v=await enqueue(h,request);if(mine===token.current&&revision===epoch.current){const op=typeof request.op==='string'?request.op:'';update(v,op==='open'||op==='back'||op==='forward'||op==='refresh'?{kind:'nav'}:null);if(request.op!=='state'){setError('');if(op==='refresh'){setRefreshError('');setRefreshDismissedId(0)}}return true}}
   catch(e){if(mine===token.current&&revision===epoch.current){if(opts?.refresh){const text=String(e).trim().replace(/^Error:\s*/,'');setRefreshError(text?(/^(刷新|正在刷新|页面正在加载|已停止)/.test(text)?text:`刷新失败：${text}`):'刷新失败，请稍后重试。')}else setError(String(e))}}
   return false
 },[update])
 // An AI route can remain mounted behind another workspace. Do not leave an active titlebar control there.
 useLayoutEffect(()=>{
   const el=wrap.current;if(!el)return
   const check=()=>{const shown=el.getClientRects().length>0&&el.clientWidth>0&&el.clientHeight>0;setActive(shown);if(el.clientWidth>0)setNarrow(el.clientWidth<=760);if(!shown)setOpen(false)}
   const ro=new ResizeObserver(check);ro.observe(el);const mo=new MutationObserver(check)
   for(let p:HTMLElement|null=el.parentElement;p;p=p.parentElement)mo.observe(p,{attributes:true,attributeFilter:['class','hidden','style']})
   check();return ()=>{ro.disconnect();mo.disconnect()}
 },[])
 useLayoutEffect(()=>{
   // A session switch closes the old browser lifetime before this render can start another one.
   if(liveSession.current!==sessionKey){liveSession.current=sessionKey;dirty.current=false;menuOpeningRef.current=false;resetFind();resetNewTabState();setOpen(false);setMenuOpening(false);setViewports({});setZoomPending(false);setViewportPending(false);setPagePending(false);setCapturePending(false);setCaptureStrip(false);setInfo(blank);setAddr('');setAddrFocused(false);setError('');resetSessionState();return}
   if(!open){changing.current=false;epoch.current++;key.current=1;menuOpeningRef.current=false;resetFind();resetNewTabState();setTabs([1]);setSelected(1);setNames({});setExpanded(false);setEngaged(false);setBusy(false);setMenuOpening(false);setViewports({});setZoomPending(false);setViewportPending(false);setPagePending(false);setCapturePending(false);setCaptureStrip(false);setInfo(blank);setAddr('');setAddrFocused(false);setError('');resetSessionState();return}
   const h=host.current,id=++token.current;invalidateGeometry('');dirty.current=false;menuOpeningRef.current=false
   resetFind();resetNewTabState();setMenuOpening(false);setViewports({});setZoomPending(false);setViewportPending(false);setPagePending(false);resetSessionState()
   requestAnimationFrame(()=>newTabSearch.current?.focus({preventScroll:true}))
   if(!h)setError('当前窗口无法连接本地浏览器，请在 Seitti 桌面应用中打开。')
   let geometryRetryFrame=0,geometryRetries=0,geometryOverlay:Overlay=null
   const sync=async()=>{
      const node=slot.current;if(!node||id!==token.current||!h||changing.current)return
      const r=node.getBoundingClientRect()
      const modal=Array.from(document.querySelectorAll('dialog[open],[aria-modal="true"],.ai-backdrop-dismiss')).some(e=>e.getClientRects().length>0)
      const vw=window.innerWidth,vh=window.innerHeight,b=viewportBounds(r.left,r.top,r.right,r.bottom,vw,vh)
      const currentOverlay=overlayRef.current
      if(currentOverlay!==geometryOverlay){geometryOverlay=currentOverlay;geometryRetries=0}
      const selectionActive=currentOverlay===null&&selectionPreviewRef.current!==null&&selectionTicketRef.current!==null&&selectionGeometryRef.current!==null
      const paneKey=[Math.round(r.left),Math.round(r.top),Math.round(r.right),Math.round(r.bottom),vw,vh].join(',')
      if(selectionActive&&selectionPaneKeyRef.current&&paneKey!==selectionPaneKeyRef.current){
        requestAnimationFrame(()=>{if(id===token.current)cancelSelectionRef.current(SELECTION_STALE_MESSAGE)})
        return
      }
      const cutoutMode=currentOverlay==='menu'||currentOverlay==='extensions'||selectionActive
      const pop=cutoutMode&&!selectionActive?popoverRef.current:null
      let panelRect:{left:number;top:number;right:number;bottom:number}|null=pop?pop.getBoundingClientRect():null
      if(selectionActive){
        const g=selectionGeometryRef.current!
        panelRect={left:g.left,top:g.top,right:g.left+g.width,bottom:g.top+g.height}
      }
      const panelUsable=usableOverlayPanelRect(panelRect)
      const xy:[number,number][]=[[r.x+2,r.y+2],[r.right-2,r.y+2],[r.x+2,r.bottom-2],[r.right-2,r.bottom-2],[(r.left+r.right)/2,(r.top+r.bottom)/2]]
      const hitCanvas=([x,y]:[number,number])=>{const hit=document.elementFromPoint(x,y);return !!hit&&(hit===node||node.contains(hit))}
      // A real cutout panel sits above the guest canvas in DOM hit-testing; ignore only sample
      // points that lie inside this exact measured popover, never unrelated overlays or empty rects.
      const inPanel=([x,y]:[number,number])=>panelUsable&&panelRect!==null&&x>=panelRect.left&&x<=panelRect.right&&y>=panelRect.top&&y<=panelRect.bottom
      const outsideSamples=panelUsable?xy.filter(p=>!inPanel(p)):[]
      const front=panelUsable
        ?outsideSamples.length>0&&outsideSamples.every(hitCanvas)
        :cutoutMode
          ?true
          :xy.every(hitCanvas)
      const base=!hidden.current&&engagedRef.current&&!modal&&!document.hidden&&r.width>=90&&r.height>=68&&front
      let action:SyncAction|null
      if(!base||menuOpeningRef.current){
        if(selectionActive){
          // A selection comment panel never fakes proximity by hiding the guest: cancel the comment
          // state and restore the full page instead of sending Hide.
          const message=!document.hidden&&!hidden.current&&engagedRef.current&&r.width>=90&&r.height>=68?SELECTION_NO_SPACE_MESSAGE:SELECTION_STALE_MESSAGE
          requestAnimationFrame(()=>{if(id===token.current)cancelSelectionRef.current(message)})
          action={kind:'show',bounds:b}
        }else action={kind:'hide'}
      }else if(cutoutMode){
        // Opening/switching/flipping the panel must never first blank the guest. Wait for a real
        // measured popover rect; an empty/unmeasured rect must not cut the page or trigger hide.
        if(!panelUsable){
          if(selectionActive){
            requestAnimationFrame(()=>{if(id===token.current)cancelSelectionRef.current(SELECTION_NO_SPACE_MESSAGE)})
            action={kind:'show',bounds:b}
          }else{
            geometryRetries++
            if(geometryRetries<=24){
              if(!geometryRetryFrame)geometryRetryFrame=requestAnimationFrame(()=>{geometryRetryFrame=0;if(id===token.current)void sync()})
              return
            }
            // Geometry never materialized: fail safe to the honest hidden-page fallback instead of
            // leaving an inert, unreachable panel over a native guest we cannot measure.
            action={kind:'hide'}
          }
        }else{
          geometryRetries=0
          const plan=planOverlayCutout(r,panelRect,vw,vh)
          if(plan.kind==='cutout')action={kind:'cutout',bounds:plan.bounds,cutout:plan.cutout}
          else if(selectionActive){
            // A selection comment panel must never hide the whole page to fake proximity.
            requestAnimationFrame(()=>{if(id===token.current)cancelSelectionRef.current(SELECTION_NO_SPACE_MESSAGE)})
            action={kind:'show',bounds:plan.kind==='full'?plan.bounds:b}
          }else if(plan.kind==='full')action={kind:'show',bounds:plan.bounds}
          else action={kind:'hide'}
        }
      }else if(currentOverlay===null){
        action={kind:'show',bounds:b}
      }else{
        action={kind:'hide'}
      }
      if(!action)return
      const geomKey=action.kind==='hide'
        ?'hide'
        :action.kind==='show'
          ?['show',...action.bounds,vw,vh,window.devicePixelRatio].join(',')
          :['cutout',...action.bounds,vw,vh,...action.cutout,window.devicePixelRatio].join(',')
      if(geomKey===geo.current){
        const active=syncFlight.current
        if(active&&active.key===geomKey&&active.owner===syncOwner.current)return active.promise
        // No native geometry change is pending (e.g. an overlay fits beside the guest in an
        // expanded pane); release the mount-time inert gate once this exact geometry is current.
        if(cutoutMode)setCutoutPending(false)
        return
      }
      const mine=++syncOwner.current
      geo.current=geomKey;syncFlight.current=null
      if(action.kind==='hide')visible.current=false
      const request=action.kind==='hide'
        ?{op:'hide'}
        :action.kind==='show'
          ?{op:'show',bounds:action.bounds,viewport:[vw,vh]}
          :{op:'show_cutout',bounds:action.bounds,viewport:[vw,vh],cutout:action.cutout}
      const owns=()=>id===token.current&&syncOwner.current===mine&&geo.current===geomKey
      if(cutoutMode)setCutoutPending(true)
      const promise=(async()=>{
        try{
          await enqueue(h,request,()=>id===token.current&&syncOwner.current===mine&&geo.current===geomKey)
          if(!owns())return
          visible.current=action.kind!=='hide'
          setAirspace(action.kind==='hide'?'hidden':action.kind==='show'?'full':'cutout')
          setCutoutPending(false)
        }catch(e){
          if(owns()){
            visible.current=false
            geo.current=''
            setAirspace('hidden')
            setCutoutPending(false)
            if(action.kind!=='cutout')setError('浏览器未能连接：'+String(e))
            if(selectionActive)cancelSelectionRef.current('无法在页面旁显示选区评论，请稍后重试。')
          }
        }finally{
          if(syncFlight.current?.owner===mine)syncFlight.current=null
        }
      })()
      syncFlight.current={owner:mine,key:geomKey,promise}
      return promise
   }
   syncRef.current=sync;let frame=0
   const schedule=()=>{if(!frame)frame=requestAnimationFrame(()=>{frame=0;void sync()})};schedule()
   const ro=new ResizeObserver(schedule)
   if(slot.current)ro.observe(slot.current)
   const mo=new MutationObserver(schedule);mo.observe(document.body,{attributes:true,attributeFilter:['class','open','hidden','aria-modal'],subtree:true,childList:true})
   window.addEventListener('resize',schedule);document.addEventListener('visibilitychange',schedule)
   // Only pull small navigation metadata; never send page contents to the model.
   let polling=false;const timer=window.setInterval(async()=>{if(!visible.current||polling||document.hidden||!h||changing.current)return;polling=true;const rev=epoch.current,pendingId=nav.current.pending?.id??0;try{const v=await enqueue(h,{op:'state'});if(id===token.current&&rev===epoch.current)update(v,{kind:'poll',pendingId})}catch(e){if(id===token.current&&rev===epoch.current)setError(String(e))}finally{polling=false}},650)
   return ()=>{token.current++;clearInterval(timer);cancelAnimationFrame(frame);cancelAnimationFrame(geometryRetryFrame);mo.disconnect();ro.disconnect();window.removeEventListener('resize',schedule);document.removeEventListener('visibilitychange',schedule);invalidateGeometry('');if(h)void enqueue(h,{op:'close'}).catch(()=>{});syncRef.current=async()=>{}}
 },[open,sessionKey,update,resetSessionState,resetNewTabState])
 useLayoutEffect(()=>{
   if(!open)return
   if(obscured){resetFind();dismissOverlayState();dropSelectionState('');hideGeometry();setAirspace('hidden');if(host.current)void enqueue(host.current,{op:'hide'}).catch(()=>{})}
   else{invalidateGeometry('');void syncRef.current()}
 },[obscured,open,dismissOverlayState,dropSelectionState,invalidateGeometry])
 useLayoutEffect(()=>{if(!open||!host.current||changing.current||hidden.current)return;void syncRef.current()},[overlay,menuOpening,menuView,extView,findOpen,viewport,open,chatPeekActive,selectionMode,selectionPreview,selectionGeometry])
 useEffect(()=>{
   if(!open||!overlay)return
   const pop=popoverRef.current;if(!pop||typeof ResizeObserver==='undefined')return
   const ro=new ResizeObserver(()=>{void syncRef.current()});ro.observe(pop);return ()=>ro.disconnect()
 },[open,overlay])
 useLayoutEffect(()=>{if(open&&!engaged)refreshAttachmentCandidates()},[open,engaged,selected,inputFlowDigest])
 useEffect(()=>{if(chatPeek&&!chatPeekActive)setChatPeek(false)},[chatPeek,chatPeekActive])
 useEffect(()=>{if(!captureVisible&&!captureRunning)setCaptureStrip(false)},[captureVisible,captureRunning])
 useEffect(()=>{
   const id=refreshReceipt.id,state=refreshReceipt.state
   if(id<=0||(state!=='completed'&&state!=='cancelled'))return
   const timer=window.setTimeout(()=>setRefreshDismissedId(id),4000)
   return ()=>window.clearTimeout(timer)
 },[selected,refreshReceipt.id,refreshReceipt.state])
 useEffect(()=>{
   if(!ask)return
   if(info.loading||!askPreviewMatches(ask,{session:sessionKey??null,life:token.current,tab:selected,hostname:hostnameForAsk(info.address),menuOpen:overlay==='ask'})){
     if(overlay==='ask')closeOverlay(false,'none');else clearAskPreview()
   }
 },[ask,sessionKey,selected,info.address,info.loading,overlay,clearAskPreview,closeOverlay])
 useEffect(()=>{
   if(!selectionMode&&!selectionTicket)return
   const cur=infoRef.current
   if(selectionTicket){
     const visible=!hidden.current&&!obscured&&overlayRef.current===null&&airspaceRef.current!=='hidden'
     const still=selectionPreviewRef.current!==null&&selectionTicketMatches(selectionTicket,{session:sessionKey??null,life:token.current,tab:selectedRef.current,docEpoch:cur.devtoolsEpoch,address:cur.address,loading:cur.loading,visible})
     if(!still)cancelSelection(SELECTION_STALE_MESSAGE)
     return
   }
   if(selectionMode){
     const avail=selectionAvailability({address:cur.address,loading:cur.loading,tab:cur.tab,docEpoch:cur.devtoolsEpoch},{visible:true,busy:changing.current,selected:selectedRef.current})
     if(!avail.enabled)cancelSelection(avail.reason)
   }
 },[selectionMode,selectionTicket,selectionPreview,info.address,info.loading,info.devtoolsEpoch,info.tab,selected,sessionKey,overlay,airspace,obscured,cancelSelection])
 useEffect(()=>{
   if(!devToolsConfirm)return
   const cur=infoRef.current
   const still=overlayRef.current==='menu'&&devToolsTicketMatches(devToolsConfirm,{session:sessionKey??null,life:token.current,tab:selectedRef.current,devtoolsEpoch:cur.devtoolsEpoch,address:cur.address,loading:cur.loading})
   if(!still){setDevToolsConfirm(null);setError(DEVTOOLS_STALE)}
 },[devToolsConfirm,info.address,info.devtoolsEpoch,info.loading,selected,sessionKey,overlay])
 useEffect(()=>{try{localStorage.setItem('opensilk.browserSidebar.width',String(basis))}catch{}},[basis])
 useEffect(()=>{
   if(!findOpen){findPageAddress.current=info.address;findPageGeneration.current=info.devtoolsEpoch;findPageTab.current=info.tab;return}
   if(findPageAddress.current!==info.address||info.loading)resetFind()
   if(findPageGeneration.current!==info.devtoolsEpoch||findPageTab.current!==info.tab)resetFind()
 },[findOpen,info.address,info.loading,info.devtoolsEpoch,info.tab])
 useEffect(()=>{
   if(!open||!findOpen||info.find.state!=='working')return
   const h=host.current;if(!h)return
   let cancelled=false,timer=0
   const tick=async()=>{
     if(cancelled)return
     if(!document.hidden&&!hidden.current&&!changing.current&&visible.current){
       const life=token.current,rev=epoch.current
       try{const v=await enqueue(h,{op:'state'});if(!cancelled&&life===token.current&&rev===epoch.current)update(v)}catch(e){if(!cancelled&&life===token.current&&rev===epoch.current)setFindError(String(e))}
     }
     if(!cancelled)timer=window.setTimeout(()=>void tick(),120)
   }
   timer=window.setTimeout(()=>void tick(),80)
   return ()=>{cancelled=true;clearTimeout(timer)}
 },[open,findOpen,info.find.state,info.find.generation,update])
 function focusPopoverRoot(){
   const root=popoverRef.current;if(!root)return
   const auto=root.querySelector<HTMLElement>('[data-autofocus]:not(:disabled)')
   const first=focusableIn(root)[0]
   ;(auto&&!auto.hasAttribute('disabled')?auto:first??root).focus({preventScroll:true})
 }
 useEffect(()=>{
   if(!overlay)return
   const id=requestAnimationFrame(focusPopoverRoot)
   return ()=>cancelAnimationFrame(id)
 },[overlay])
 // The panel is inert while its cutout is pending, so focus can only land once native acknowledges.
 useEffect(()=>{
   if(cutoutPending||(overlay!=='menu'&&overlay!=='extensions'))return
   const root=popoverRef.current;if(!root||root.contains(document.activeElement))return
   const id=requestAnimationFrame(focusPopoverRoot)
   return ()=>cancelAnimationFrame(id)
 },[cutoutPending,overlay])
 useEffect(()=>{
   if(!overlay)return
   const onPointer=(ev:PointerEvent)=>{
     const target=ev.target as Node|null;if(!target)return
     const pop=popoverRef.current;if(pop&&pop.contains(target))return
     const activeTrigger=overlay==='menu'?menuTrigger.current:overlay==='extensions'?extTrigger.current:askOpenRef.current
     if(activeTrigger&&activeTrigger.contains(target))return
     closeOverlay(false,'none')
   }
   document.addEventListener('pointerdown',onPointer,true)
   return ()=>document.removeEventListener('pointerdown',onPointer,true)
 },[overlay,closeOverlay])
 function onPopoverKeyDown(e:React.KeyboardEvent<HTMLDivElement>){
   if(e.key!=='Tab')return
   const root=popoverRef.current;if(!root)return
   const f=focusableIn(root);if(f.length===0){e.preventDefault();root.focus();return}
   const first=f[0]!,last=f[f.length-1]!,active=document.activeElement
   if(e.shiftKey&&(active===first||active===root||!root.contains(active))){e.preventDefault();last.focus()}
   else if(!e.shiftKey&&(active===last||active===root||!root.contains(active))){e.preventDefault();first.focus()}
 }
 function refreshAttachmentCandidates(){
   const next=collectAttachmentCandidates(wrap.current);setAttachmentCandidates(next);return next
 }
 async function activate(id:number,nextTabs:number[],discard?:number){
   const h=host.current;if(!h){setError('当前窗口无法连接本地浏览器。');return}if(changing.current)return
   const life=token.current;changing.current=true;invalidateGeometry('');resetFind();resetNewTabState();dropSelectionState('');setBusy(true);epoch.current++;setMenuOpening(false);setZoomPending(false);setViewportPending(false);setPagePending(false);setCapturePending(false);setCaptureStrip(false);setDownloadBar(false);setDownloadPending(false);setSavePending(false);setDownloadsClearConfirm(false);setDownloadError('');setRefreshError('');setRefreshDismissedId(0)
   dismissOverlayState();setChatPeek(false);nav.current=cancelPendingNavigation(nav.current)
   try{
     const state=await enqueue(h,{op:'select_tab',id})
     if(life!==token.current)return
     key.current=id;setSelected(id);dirty.current=false;setInfo(state);setAddr(state.address);setAddrFocused(false);setEngaged(Boolean(state.address||state.loading));setError('')
     nav.current=activateNavigation(id,state.address)
     update(state)
     // Never advertise removal before the closed private tab has been released.
     setTabs(t=>t.includes(id)?t:[...t,id])
     if(discard!==undefined){await enqueue(h,{op:'drop_tab',id:discard});if(life!==token.current)return;setNames(m=>{const n={...m};delete n[discard];return n});setViewports(m=>removeTabViewport(m,discard))}
     setTabs(nextTabs)
   }catch(e){if(life===token.current)setError(String(e))}
   finally{if(life===token.current){changing.current=false;setBusy(false);invalidateGeometry('');requestAnimationFrame(()=>{void syncRef.current();if(engagedRef.current)navEdit.current?.focus({preventScroll:true});else newTabSearch.current?.focus({preventScroll:true})})}}
 }
 function addTab(){const n=nextNewTabId(tabs);if(n!==null)void activate(n,[...tabs,n])}
 function removeTab(id:number){
   if(tabs.length===1){close();return}const rest=tabs.filter(x=>x!==id)
   const target=id===selected?rest[Math.min(tabs.indexOf(id),rest.length-1)]:selected;if(target!==undefined)void activate(target,rest,id)
 }
 function beginNav(){const id=++navIdRef.current;nav.current=beginNavigation(nav.current,{id,tab:key.current,life:token.current,epoch:epoch.current});return id}
 function cancelNav(id:number){const p=nav.current.pending;if(p&&p.id===id)nav.current=cancelPendingNavigation(nav.current)}
 async function openAddress(raw:string){
   if(changing.current)return
   if(!host.current){setError('当前窗口无法连接本地浏览器，请在 Seitti 桌面应用中打开。');return}
   const input=raw.trim(),val=!input.includes('://')&&!input.includes(':')?'https://'+input:input
   if(!allowed(val)){setError('请输入 HTTPS 网址，或带端口的本地测试地址。');return}
   const rev=epoch.current,life=token.current,was=engaged;resetFind();resetNewTabState();dropSelectionState('');setChatPeek(false);dismissOverlayState();setRefreshError('');setRefreshDismissedId(0);setEngaged(true)
   await new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()))
   if(life!==token.current||rev!==epoch.current)return
   await syncRef.current();if(!visible.current){setError('当前浏览区域不可见。');if(!was){setEngaged(false);requestAnimationFrame(()=>{void syncRef.current()})}return}
   dirty.current=false;setAddr(val)
   const navId=beginNav()
   const ok=await run({op:'open',address:val})
   if(!ok){cancelNav(navId);if(!was&&life===token.current&&rev===epoch.current){setEngaged(false);requestAnimationFrame(()=>{void syncRef.current()})}}
 }
 async function navigate(e:React.FormEvent){e.preventDefault();dirty.current=false;setAddrFocused(false);navEdit.current?.blur();await openAddress(addr)}
 async function submitNewTabSearch(e:React.FormEvent){
   e.preventDefault()
   const entry=classifyNewTabEntry(newTabQuery)
   if(entry.kind==='empty'){newTabSearch.current?.focus();return}
   if(entry.kind==='url'){await openAddress(entry.value);return}
   if(entry.kind==='invalid'){setNewTabMessage(entry.message);return}
   const candidates=refreshAttachmentCandidates()
   const found=searchAttachmentCandidates(candidates,entry.query)
   if(found.results.length>0)setNewTabMessage(`找到 ${found.results.length} 个匹配的当前对话附件。`)
   else setNewTabMessage(candidates.length>0?`没有匹配“${entry.query.slice(0,60)}”的当前对话附件。`:'当前对话没有已附带的文件。')
 }
 function onNewTabQueryChange(value:string){
   const next=value.slice(0,128)
   setNewTabQuery(next);setNewTabMessage('');setNewTabNotice('');setError('')
   if(newTabView!=='home')setNewTabView('home')
   refreshAttachmentCandidates()
 }
 function locateAttachment(label:string){
   const chip=findAttachmentChip(wrap.current,label)
   if(!chip){setNewTabMessage('未在当前对话中找到这个附件，对话内容可能已变化。');refreshAttachmentCandidates();return}
   setNewTabMessage('')
   const root=wrap.current
   const isNarrow=expanded||narrow||(root?root.clientWidth<=760:false)
   if(isNarrow){
     const h=host.current
     if(h&&!changing.current&&!hidden.current){hideGeometry();setAirspace('hidden');dropSelectionState('');void enqueue(h,{op:'hide'}).catch(()=>{})}
     flushSync(()=>{if(root&&root.clientWidth<=760)setNarrow(true);setChatPeek(true)})
   }
   requestAnimationFrame(()=>{try{(chip as HTMLElement).scrollIntoView?.({block:'center',behavior:'smooth'})}catch{}})
 }
 async function stepHistory(op:'back'|'forward'){
   if(changing.current)return
   dirty.current=false;setAddrFocused(false);resetFind();dropSelectionState('');setRefreshError('');setRefreshDismissedId(0)
   const id=beginNav();const ok=await run({op});if(!ok)cancelNav(id)
 }
 async function reloadPage(){
   if(changing.current)return
   const cur=infoRef.current
   if(cur.loading){nav.current=stopPendingNavigation(nav.current);void run({op:'stop'});return}
   // Duplicate explicit refresh while the previous receipt is still pending is refused locally;
   // native dispatch enforces the same rule against its own authoritative per-tab receipt.
   if(refreshSendPending.current||isRefreshPending(normalizeRefreshReceipt(cur.refresh,selectedRef.current)))return
   refreshSendPending.current=true;resetFind();dropSelectionState('');setRefreshError('')
   const id=beginNav();const ok=await run({op:'refresh'},{refresh:true});refreshSendPending.current=false;if(!ok)cancelNav(id)
 }
 const addressInput=<input ref={navEdit} type="text" inputMode="url" spellCheck={false} autoComplete="off" aria-label="网页地址" placeholder="输入网址" value={addrFocused?addr:restAddress} onFocus={()=>{setAddrFocused(true);if(!dirty.current)setAddr(info.address);requestAnimationFrame(()=>navEdit.current?.select())}} onBlur={()=>{dirty.current=false;setAddrFocused(false);setAddr(info.address)}} onChange={e=>{dirty.current=true;setAddr(e.target.value);setError('')}} onKeyDown={e=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();dirty.current=false;setAddr(info.address);setAddrFocused(false);navEdit.current?.blur()}}}/>
 async function toggleMenu(){
   if(menuOpeningRef.current)return
   if(overlayRef.current==='menu'){closeOverlay(true,'menu');return}
   if(changing.current||busy||pagePending||capturePending||isCaptureActive(infoRef.current.capture))return
   if(!host.current){setError('当前窗口无法连接本地浏览器，请在 Seitti 桌面应用中打开。');return}
   // Menu/extensions never blank the native guest before mounting. The popover mounts first and
   // the single geometry owner applies one measured cutout on the same bounds (no hide/show cycle).
   resetFind();setError('');setCutoutPending(true)
   flushSync(()=>{dropSelectionState('');clearAskPreview();clearMenuExtras();setExtView('main');setMenuView('main');setOverlay('menu')})
 }
 async function toggleExtensions(){
   if(menuOpeningRef.current||extensionsHidden)return
   if(overlayRef.current==='extensions'){closeOverlay(true,'extensions');return}
   if(changing.current||busy||pagePending||capturePending||isCaptureActive(infoRef.current.capture))return
   if(!host.current){setError('当前窗口无法连接本地浏览器，请在 Seitti 桌面应用中打开。');return}
   resetFind();setError('');setCutoutPending(true)
   flushSync(()=>{dropSelectionState('');clearAskPreview();clearMenuExtras();setExtView('main');setMenuView('main');setOverlay('extensions')})
 }
 async function openFindBar(){
   if(pagePending||busy||changing.current||menuOpening)return
   const h=host.current;if(!h){setError('当前窗口无法连接本地浏览器，请在 Seitti 桌面应用中打开。');return}
   const life=token.current,rev=epoch.current,tab=selectedRef.current
   setError('');setPagePending(true)
   try{
     // Hide before mounting the host find bar so the native child cannot cover the trusted input.
     dropSelectionState('')
     hideGeometry();setAirspace('hidden')
     let native:S
     try{native=await enqueue(h,{op:'hide'})}catch(e){
       if(life===token.current&&rev===epoch.current){setError('无法打开页面查找：'+String(e));invalidateGeometry('');setAirspace('hidden');void syncRef.current()}
       return
     }
     if(life!==token.current||rev!==epoch.current||changing.current||hidden.current)return
     if(native.tab!==tab||native.tab!==key.current||!Number.isSafeInteger(native.devtoolsEpoch)||native.devtoolsEpoch<=0){
       setError('页面或标签已变化，请重新打开页面查找。');void syncRef.current();return
     }
     if(native.loading){update(native);setError('页面加载中，无法在页面中查找。');void syncRef.current();return}
     if(!native.address){update(native);setError('当前标签页没有已加载的同源网页，无法在页面中查找。');void syncRef.current();return}
     // The Hide receipt is the live native page, not the possibly stale rendered snapshot. Publish it
     // with its tab/document ownership and bind the find bar before it can accept a search.
     update(native)
     findPageAddress.current=native.address;findPageGeneration.current=native.devtoolsEpoch;findPageTab.current=native.tab
     flushSync(()=>{dismissOverlayState();setMenuOpening(false);resetFind();setFindOpen(true)})
     await syncRef.current()
     if(life!==token.current||rev!==epoch.current||changing.current)return
     if(!visible.current){resetFind();setError(pageActionUnavailable('find'));void syncRef.current();return}
     let live:S
     try{live=await enqueue(h,{op:'state'})}catch(e){
       if(life===token.current&&rev===epoch.current){resetFind();setError('无法打开页面查找：'+String(e));void syncRef.current()}
       return
     }
     if(life!==token.current||rev!==epoch.current||changing.current||hidden.current)return
     if(live.tab===tab&&live.loading){update(live);resetFind();setError('页面加载中，无法在页面中查找。');void syncRef.current();return}
     if(live.tab===tab&&!live.address){update(live);resetFind();setError('当前标签页没有已加载的同源网页，无法在页面中查找。');void syncRef.current();return}
     if(live.tab!==tab||live.tab!==key.current||live.devtoolsEpoch!==native.devtoolsEpoch||live.address!==native.address||live.loading||!Number.isSafeInteger(live.devtoolsEpoch)||live.devtoolsEpoch<=0){
       if(live.tab===tab)update(live)
       resetFind();setError('页面或标签已变化，请重新打开页面查找。');void syncRef.current();return
     }
     update(live)
     findPageAddress.current=live.address;findPageGeneration.current=live.devtoolsEpoch;findPageTab.current=live.tab
     requestAnimationFrame(()=>findInput.current?.focus())
   }finally{if(life===token.current)setPagePending(false)}
 }
 async function findRequest(request:Record<string,unknown>,searching:boolean):Promise<boolean>{
   const h=host.current;if(!h||changing.current){setFindError('此时无法连接本地浏览器。');return false}
   const life=token.current,rev=epoch.current
   if(searching)setFindStarting(true)
   try{
     const v=await enqueue(h,request)
     if(life!==token.current||rev!==epoch.current)return false
     update(v);setError('');setFindError('');return true
   }catch(e){
     if(life===token.current&&rev===epoch.current){const msg=String(e);setFindError(msg);setError(msg)}
     return false
   }finally{if(searching&&life===token.current&&rev===epoch.current)setFindStarting(false)}
 }
 async function submitFind(e:React.FormEvent){
   e.preventDefault();if(findStarting||findStepPending||busy||pagePending||changing.current)return
   const term=findTerm,bad=findTermError(term)
   if(bad){setFindError(bad);return}
   if(!info.address||info.loading){setFindError(info.loading?'页面加载中，无法在页面中查找。':'当前标签页没有已加载的同源网页，无法在页面中查找。');return}
   await findRequest({op:'find',term},true)
 }
 async function stepFind(next:boolean){
   if(findStarting||findStepPending||busy||changing.current||!canStep)return
   setFindStepPending(true)
   try{await findRequest({op:next?'find_next':'find_previous'},false)}finally{setFindStepPending(false)}
 }
 async function closeFindBar(){
   if(!findOpen)return
   const life=token.current,rev=epoch.current
   resetFind()
   const h=host.current
   if(h&&!changing.current){
     try{const v=await enqueue(h,{op:'find_stop'});if(life===token.current&&rev===epoch.current)update(v)}catch(e){if(life===token.current&&rev===epoch.current)setError(String(e))}
   }
   requestAnimationFrame(()=>{void syncRef.current();navEdit.current?.focus({preventScroll:true})})
 }
 async function applyZoom(percent:number){
   if(!isZoomPreset(percent)){setError('不支持的缩放比例。');return}
   if(zoomPending||busy||changing.current)return
   const h=host.current;if(!h){setError('当前窗口无法连接本地浏览器，请在 Seitti 桌面应用中打开。');return}
   const life=token.current
   setZoomPending(true);setError('')
   try{await run({op:'set_zoom',percent})}finally{if(life===token.current)setZoomPending(false)}
 }
 async function applyViewport(next:ViewportMode){
   if(!isViewportMode(next)){setError('不支持的设备视口。');return}
   if(next===viewport||viewportPending||busy||changing.current)return
   const h=host.current;if(!h){setError('当前窗口无法连接本地浏览器，请在 Seitti 桌面应用中打开。');return}
   const life=token.current,rev=epoch.current,tab=selected
   setViewportPending(true);setError('');resetFind();dropSelectionState('')
   // Resize only after the native child is hidden; a shrinking WebView therefore never spills outside its host frame.
   hideGeometry();setAirspace('hidden')
   try{await enqueue(h,{op:'hide'})}catch(e){
     if(life===token.current&&rev===epoch.current){setError('无法切换设备视口：'+String(e));invalidateGeometry('');setAirspace('hidden');void syncRef.current()}
     if(life===token.current)setViewportPending(false)
     return
   }
   if(life!==token.current||rev!==epoch.current||changing.current||hidden.current){
     if(life===token.current)setViewportPending(false)
     return
   }
   setViewports(m=>setTabViewport(m,tab,next));setViewportPending(false)
 }
 async function chooseViewport(mode:ViewportMode){
   if(viewportPending||busy||changing.current)return
   await applyViewport(mode)
   if(overlayRef.current==='menu')closeOverlay(true,'menu')
 }
 async function pageAction(op:PageMenuOp){
   if(op!=='print')return
   if(pagePending||busy||changing.current||menuOpening)return
   const h=host.current;if(!h){setError('当前窗口无法连接本地浏览器，请在 Seitti 桌面应用中打开。');return}
   const life=token.current,rev=epoch.current,tab=selected
   setError('');setPagePending(true)
   try{
     // Close the panel in the same commit, then restore the measured native child before opening the print preview.
     invalidateGeometry('')
     flushSync(()=>{resetFind();dismissOverlayState();setMenuOpening(false)})
     requestAnimationFrame(()=>menuTrigger.current?.focus({preventScroll:true}))
     await syncRef.current()
     if(life!==token.current||rev!==epoch.current||changing.current||selected!==tab)return
     if(!visible.current){setError(pageActionUnavailable(op));return}
     await run({op})
   }finally{if(life===token.current)setPagePending(false)}
 }
 async function capturePage(){
   if(pagePending||capturePending||busy||changing.current||menuOpening)return
   if(isCaptureActive(infoRef.current.capture))return
   const h=host.current;if(!h){setError('当前窗口无法连接本地浏览器，请在 Seitti 桌面应用中打开。');return}
   const current=infoRef.current
   if(!current.address||current.loading){setError('页面加载完成后才能截取网页截图。');return}
   const life=token.current,rev=epoch.current,tab=selectedRef.current
   setError('');setCapturePending(true)
   try{
     // Reserve the status strip and close the panel in one commit so bounds stay fixed during capture.
     invalidateGeometry('')
     flushSync(()=>{resetFind();dismissOverlayState();setMenuOpening(false);setCaptureStrip(true)})
     requestAnimationFrame(()=>menuTrigger.current?.focus({preventScroll:true}))
     await syncRef.current()
     if(life!==token.current||rev!==epoch.current||changing.current||selectedRef.current!==tab)return
     if(!visible.current){setError(pageActionUnavailable('capture'));return}
     await run({op:'capture'})
   }finally{if(life===token.current)setCapturePending(false)}
 }
 async function saveDownload(id:number){
   if(savePending||downloadPending||busy||changing.current)return
   const h=host.current;if(!h){setError('当前窗口无法连接本地浏览器，请在 Seitti 桌面应用中打开。');return}
   const life=token.current
   setSavePending(true);setError('')
   try{const ok=await run({op:'save_download',id});if(ok&&life===token.current){setDownloadBar(true);setDownloadsClearConfirm(false)}}finally{if(life===token.current)setSavePending(false)}
 }
 async function armDownload(e:React.FormEvent){
   e.preventDefault()
   if(downloadPending||savePending||busy||pagePending||captureRunning||changing.current||menuOpening)return
   const current=infoRef.current,raw=downloadUrl.trim()
   if(!current.address||current.loading){setDownloadError(current.loading?'页面加载中，暂时无法允许下载。':'当前标签页没有已加载的同源网页，无法允许下载。');return}
   let origin='';try{const u=new URL(current.address);origin=u.protocol==='https:'||u.protocol==='http:'?u.origin:''}catch{origin=''}
   const bad=downloadUrlError(raw,origin)
   if(bad){setDownloadError(bad);return}
   const h=host.current;if(!h){setDownloadError('当前窗口无法连接本地浏览器，请在 Seitti 桌面应用中打开。');return}
   const life=token.current,rev=epoch.current,tab=selectedRef.current
   setDownloadError('');setDownloadPending(true)
   try{
     // Close the panel and reserve the fixed-height status strip in one commit; bounds then stay
     // stable while the short-lived native ticket is armed for this exact tab view epoch.
     invalidateGeometry('')
     flushSync(()=>{resetFind();dismissOverlayState();setMenuOpening(false);setDownloadBar(true)})
     requestAnimationFrame(()=>menuTrigger.current?.focus({preventScroll:true}))
     await syncRef.current()
     if(life!==token.current||rev!==epoch.current||changing.current||selectedRef.current!==tab)return
     if(!visible.current){setDownloadBar(false);setDownloadError('当前浏览区域不可见，无法允许下载。');return}
     const ok=await run({op:'arm_download',url:raw})
     if(ok)setDownloadUrl('');else setDownloadBar(false)
   }finally{if(life===token.current)setDownloadPending(false)}
 }
 async function loadArmedDownload(){
   if(downloadPending||savePending||busy||pagePending||changing.current)return
   const h=host.current;if(!h){setError('当前窗口无法连接本地浏览器，请在 Seitti 桌面应用中打开。');return}
   const life=token.current
   setDownloadPending(true);setError('')
   try{const ok=await run({op:'load_armed_download'});if(ok&&life===token.current)setDownloadUrl('')}finally{if(life===token.current)setDownloadPending(false)}
 }
 async function cancelArmedDownload(){
   if(downloadPending||savePending||busy||changing.current)return
   const life=token.current
   setDownloadPending(true);setError('')
   try{await run({op:'cancel_download_arm'})}finally{if(life===token.current)setDownloadPending(false)}
 }
 async function clearDownloads(){
   if(downloadPending||savePending||busy||changing.current)return
   const life=token.current
   setDownloadPending(true);setError('')
   try{const ok=await run({op:'clear_downloads'});if(ok&&life===token.current){setDownloadsClearConfirm(false);requestAnimationFrame(focusPopoverRoot)}}finally{if(life===token.current)setDownloadPending(false)}
 }
 function startResetConfirm(){setResetConfirm(true);setClearStatus('');requestAnimationFrame(()=>resetCancelRef.current?.focus())}
 function cancelResetSession(){setResetConfirm(false);requestAnimationFrame(()=>resetTriggerRef.current?.focus())}
 async function resetSession(){
   if(downloadPending||savePending||busy||changing.current)return
   const h=host.current;if(!h){setError('当前窗口无法连接本地浏览器，请在 Seitti 桌面应用中打开。');return}
   const life=token.current
   setDownloadPending(true);setError('')
   try{
     const v=await enqueue(h,{op:'reset_session'})
     if(life!==token.current)return
     // The native side already released the owned ephemeral webviews/profiles and cleared this
     // browser's history/downloads; drop every frontend session artifact and stay on a blank tab.
     changing.current=false;epoch.current++;key.current=1;dirty.current=false
     resetFind();resetNewTabState();setTabs([1]);setSelected(1);setNames({});setExpanded(false);setEngaged(false);setBusy(false);setMenuOpening(false);setViewports({});setZoomPending(false);setViewportPending(false);setPagePending(false);setCapturePending(false);setCaptureStrip(false);setInfo(v);setAddr('');setAddrFocused(false);setError('');resetSessionState()
     setClearStatus('');setNewTabNotice(DOWNLOAD_RESET_DONE)
     hideGeometry()
     requestAnimationFrame(()=>newTabSearch.current?.focus({preventScroll:true}))
   }catch(e){if(life===token.current)setError(String(e))}
   finally{if(life===token.current)setDownloadPending(false)}
 }
 function revealAskPanel(){requestAnimationFrame(()=>askPanelRef.current?.scrollIntoView?.({block:'nearest'}))}
 function chooseSelectionMode(){
   if(changing.current||busy||pagePending||capturePending||selectionReadingRef.current)return
   const cur=infoRef.current
   const avail=selectionAvailability({address:cur.address,loading:cur.loading,tab:cur.tab,docEpoch:cur.devtoolsEpoch},{visible:true,busy:busy||pagePending||capturePending||selectionReadingRef.current,selected:selectedRef.current})
   if(!avail.enabled){setAskStatus({tone:'bad',text:avail.reason});revealAskPanel();return}
   const target=selectionTicketFor({session:sessionKey??null,life:token.current,tab:selectedRef.current,docEpoch:cur.devtoolsEpoch,address:cur.address,loading:cur.loading,visible:true})
   if(!target){setAskStatus({tone:'bad',text:SELECTION_DISABLED_STATE});revealAskPanel();return}
   const h=host.current
   if(!h){setError('当前窗口无法连接本地浏览器，请在 Seitti 桌面应用中打开。');return}
   clearAskPreview();dropSelectionState('');setError('')
   invalidateGeometry('')
   flushSync(()=>{clearMenuExtras();setMenuView('main');setExtView('main');setCutoutPending(false);setSelectionMode(true);setOverlay(null)})
   requestAnimationFrame(()=>{void syncRef.current();askOpenRef.current?.focus({preventScroll:true})})
 }
 async function toggleAskPreview(){
   if(menuOpeningRef.current)return
   if(overlayRef.current==='ask'){closeOverlay(true,'ask');return}
   if(changing.current||busy||pagePending||capturePending)return
   if(!info.address||info.loading){setError('页面加载完成后才能使用询问 AI。');return}
   const built=buildAskAiDraft(info.address)
   if(!built){setError('当前网站名无法安全加入草稿。');return}
   const h=host.current;if(!h){setError('当前窗口无法连接本地浏览器，请在 Seitti 桌面应用中打开。');return}
   const life=token.current,rev=epoch.current,tab=selectedRef.current
   clearAskPreview();dropSelectionState('');setError('')
   hideGeometry();setAirspace('hidden');menuOpeningRef.current=true;setMenuOpening(true)
   try{await enqueue(h,{op:'hide'})}catch(e){
     menuOpeningRef.current=false
     if(life===token.current&&rev===epoch.current){setError('无法展开询问 AI 预览：'+String(e));invalidateGeometry('');setAirspace('hidden');void syncRef.current()}
     if(life===token.current)setMenuOpening(false)
     return
   }
   if(life!==token.current||rev!==epoch.current||changing.current||hidden.current){menuOpeningRef.current=false;if(life===token.current)setMenuOpening(false);return}
   resetFind()
   flushSync(()=>{clearMenuExtras();setMenuView('main');setExtView('main');setOverlay('ask');setAsk({session:sessionKey??null,life,tab,hostname:built.hostname,text:built.text,added:false})})
   menuOpeningRef.current=false;setMenuOpening(false)
   revealAskPanel()
 }
 async function addAskToDraft(){
   if(!ask||askBusy||ask.added)return
   const context={session:sessionKey??null,life:token.current,tab:selectedRef.current,hostname:hostnameForAsk(infoRef.current.address),menuOpen:overlayRef.current==='ask'}
   if(infoRef.current.loading||!askPreviewMatches(ask,context)){clearAskPreview();setError('对话或页面已变化，请重新打开询问 AI 预览。');return}
   const composer=findComposer(wrap.current)
   if(!composer){setAskStatus({tone:'bad',text:'未找到当前对话输入框，草稿未修改。'});revealAskPanel();return}
   const result=insertComposerDraft(composer,ask.text)
   if(!result.ok){
     const text=result.reason==='maxlength'?'当前草稿已达长度上限，未修改草稿。':result.reason==='disabled'||result.reason==='readonly'?'当前对话输入框不可编辑，草稿未修改。':'未找到可编辑的当前对话输入框，草稿未修改。'
     setAskStatus({tone:'bad',text});revealAskPanel();return
   }
   setAskBusy(true)
   await new Promise<void>(resolve=>{if(typeof requestAnimationFrame==='function')requestAnimationFrame(()=>resolve());else setTimeout(resolve,0)})
   const latest=askRef.current
   const still=liveSession.current===sessionKey&&!!latest&&latest.session===(sessionKey??null)&&latest.life===token.current&&latest.tab===selectedRef.current&&latest.hostname===ask.hostname&&overlayRef.current==='ask'&&!infoRef.current.loading&&hostnameForAsk(infoRef.current.address)===ask.hostname
   const verified=still&&verifyComposerInsertion(composer,result.before,result.next,ask.text)
   setAskBusy(false)
   if(!still)return
   if(!verified){setAskStatus({tone:'bad',text:'未能确认文字已加入草稿，请查看当前对话输入框。'});revealAskPanel();return}
   setAsk(prev=>prev&&prev.life===ask.life&&prev.tab===ask.tab&&prev.hostname===ask.hostname?{...prev,added:true}:prev)
   setAskStatus({tone:'ok',text:'已加入当前对话草稿（未发送），请在对话中手动发送。'});revealAskPanel()
 }
 function selectionContextNow():SelectionTicketContext{
   const cur=infoRef.current
   return {session:sessionKey??null,life:token.current,tab:selectedRef.current,docEpoch:cur.devtoolsEpoch,address:cur.address,loading:cur.loading,visible:!hidden.current&&!obscured&&overlayRef.current===null&&airspaceRef.current!=='hidden'&&liveSession.current===sessionKey}
 }
 async function readSelection(){
   if(!selectionModeRef.current||selectionReadingRef.current||changing.current||busy||pagePending||!host.current)return
   const h=host.current,life=token.current,rev=epoch.current,cur=infoRef.current
   const ticket=selectionTicketFor({session:sessionKey??null,life,tab:selectedRef.current,docEpoch:cur.devtoolsEpoch,address:cur.address,loading:cur.loading,visible:true})
   if(!ticket){setSelectionNotice(SELECTION_DISABLED_STATE);return}
   if(!visible.current||hidden.current||document.hidden||overlayRef.current!==null){setSelectionNotice(SELECTION_STALE_MESSAGE);return}
   selectionReadingRef.current=true;setSelectionReading(true);setSelectionNotice('');setSelectionStatus(null)
   try{
     const v=await enqueue(h,{op:'read_selection',tab:ticket.tab,devtools_epoch:ticket.docEpoch})
     if(life!==token.current||rev!==epoch.current||liveSession.current!==sessionKey||!selectionModeRef.current)return
     if(!selectionTicketMatches(ticket,selectionContextNow())){cancelSelection(SELECTION_STALE_MESSAGE);return}
     const parsed=parseSelectionOutcome(v.selection,ticket.tab,ticket.docEpoch)
     if(parsed.ok===false){
       setSelectionPreview(null);setSelectionTicket(null);setSelectionGeometry(null);selectionPaneKeyRef.current='';setSelectionStatus(null);setSelectionNotice(parsed.message);return
     }
     const node=slot.current
     if(!node){setSelectionNotice(SELECTION_DISABLED_STATE);return}
     const r=node.getBoundingClientRect(),vw=window.innerWidth,vh=window.innerHeight
     const anchor=unionSelectionRects(parsed.preview.rects)
     const plan=planSelectionCommentGeometry({anchor,pane:{left:r.left,top:r.top,right:r.right,bottom:r.bottom},viewport:{width:vw,height:vh}})
     if(plan.kind!=='placed'){
       setSelectionPreview(null);setSelectionTicket(null);setSelectionGeometry(null);selectionPaneKeyRef.current='';setSelectionStatus(null);setSelectionNotice(SELECTION_NO_SPACE_MESSAGE);return
     }
     const geom=plan.geometry
     const hole=planOverlayCutout(r,{left:geom.left,top:geom.top,right:geom.left+geom.width,bottom:geom.top+geom.height},vw,vh)
     if(hole.kind!=='cutout'){
       setSelectionPreview(null);setSelectionTicket(null);setSelectionGeometry(null);selectionPaneKeyRef.current='';setSelectionStatus(null);setSelectionNotice(SELECTION_NO_SPACE_MESSAGE);return
     }
     selectionPaneKeyRef.current=[Math.round(r.left),Math.round(r.top),Math.round(r.right),Math.round(r.bottom),vw,vh].join(',')
     setSelectionComment('');setSelectionAdded(false);setSelectionStatus(null);setSelectionNotice('')
     setSelectionTicket(ticket);setSelectionPreview(parsed.preview);setSelectionGeometry(geom)
     requestAnimationFrame(()=>{void syncRef.current();wrap.current?.querySelector<HTMLTextAreaElement>('[data-selection-comment-input]')?.focus({preventScroll:true})})
   }catch{
     if(life===token.current&&rev===epoch.current&&selectionModeRef.current){
       setSelectionPreview(null);setSelectionTicket(null);setSelectionGeometry(null);selectionPaneKeyRef.current='';setSelectionStatus(null);setSelectionNotice(selectionFailureMessage(null))
     }
   }finally{
     if(life===token.current){selectionReadingRef.current=false;setSelectionReading(false)}
   }
 }
 async function confirmSelectionDraft(){
   const ticket=selectionTicketRef.current,preview=selectionPreviewRef.current
   if(!ticket||!preview||selectionBusyRef.current||selectionAddedRef.current||!selectionModeRef.current)return
   const live=selectionContextNow()
   if(!selectionTicketMatches(ticket,live)){cancelSelection(SELECTION_STALE_MESSAGE);return}
   const h=host.current
   if(!h){setSelectionStatus({tone:'bad',text:'当前窗口无法连接本地浏览器，草稿未修改。'});return}
   const life=token.current,rev=epoch.current,comment=selectionCommentRef.current
   selectionBusyRef.current=true;setSelectionBusy(true)
   try{
     // Re-fetch current native identity/loaded state (text-free Snapshot) before touching the draft.
     let fresh:S
     try{fresh=await enqueue(h,{op:'state'})}catch{
       if(life===token.current&&rev===epoch.current&&selectionModeRef.current)setSelectionStatus({tone:'bad',text:'无法确认当前页面状态，草稿未修改。'})
       return
     }
     if(life!==token.current||rev!==epoch.current||liveSession.current!==sessionKey||!selectionModeRef.current||selectionAddedRef.current||selectionTicketRef.current!==ticket||selectionPreviewRef.current!==preview)return
     const node=slot.current,pane=node?.getBoundingClientRect()
     const paneKey=pane?[Math.round(pane.left),Math.round(pane.top),Math.round(pane.right),Math.round(pane.bottom),window.innerWidth,window.innerHeight].join(','):''
     const freshOk=fresh&&!fresh.selection&&fresh.tab===ticket.tab&&fresh.devtoolsEpoch===ticket.docEpoch&&fresh.address===ticket.address&&fresh.loading===false&&paneKey!==''&&paneKey===selectionPaneKeyRef.current&&selectionTicketMatches(ticket,selectionContextNow())&&airspaceRef.current!=='hidden'
     if(!freshOk){cancelSelection(SELECTION_STALE_MESSAGE);return}
     const composer=findComposer(wrap.current)
     if(!composer){setSelectionStatus({tone:'bad',text:'未找到当前对话输入框，草稿未修改。'});return}
     const result=insertSelectionDraft(composer,{text:preview.text,comment,address:ticket.address})
     if(!result.ok){setSelectionStatus({tone:'bad',text:selectionInsertFailureText(result.reason)});return}
     await new Promise<void>(resolve=>{if(typeof requestAnimationFrame==='function')requestAnimationFrame(()=>resolve());else setTimeout(resolve,0)})
     const latestTicket=selectionTicketRef.current,latestPreview=selectionPreviewRef.current
     const still=life===token.current&&rev===epoch.current&&liveSession.current===sessionKey&&selectionModeRef.current&&!selectionAddedRef.current&&latestTicket===ticket&&latestPreview===preview&&selectionTicketMatches(ticket,selectionContextNow())
     const appended=result.next.slice(result.before.length)
     const verified=still&&verifyComposerInsertion(composer,result.before,result.next,appended)
     if(!still)return
     if(!verified){setSelectionStatus({tone:'bad',text:'未能确认文字已加入草稿，请查看当前对话输入框。'});return}
     selectionAddedRef.current=true;setSelectionAdded(true)
     setSelectionStatus({tone:'ok',text:'已加入当前对话草稿（未发送），请在对话中手动发送。'})
   }finally{
     selectionBusyRef.current=false;setSelectionBusy(false)
   }
 }
 function openSideChat(){
   const composer=findComposer(wrap.current)
   if(!composer){setError('未找到当前对话输入框，无法返回草稿。');return}
   setError('')
   const isNarrow=expanded||narrow||(wrap.current?wrap.current.clientWidth<=760:false)
   if(isNarrow){
     const h=host.current
     if(h&&!changing.current&&!hidden.current){hideGeometry();setAirspace('hidden');dropSelectionState('');void enqueue(h,{op:'hide'}).catch(()=>{})}
     flushSync(()=>{if(wrap.current&&wrap.current.clientWidth<=760)setNarrow(true);setChatPeek(true)})
   }
   let focused=false
   try{composer.focus?.({preventScroll:false});focused=true}catch{focused=false}
   if(!focused){try{composer.focus?.();focused=true}catch{focused=false}}
   const activeEl=document.activeElement as Element|null
   if(activeEl!==(composer as unknown as Element))setError('无法聚焦当前对话输入框，请点击对话输入框重试。')
 }
 function exitChatPeek(){
   setChatPeek(false)
   requestAnimationFrame(()=>{if(sideChatRef.current?.isConnected)sideChatRef.current.focus();else newTabSearch.current?.focus()})
 }
 function returnToNewTabHome(from:NewTabView){
   setNewTabView('home');setNewTabMessage('');setShowRunHistory(false)
   const target=from==='pages'?pagesBtnRef:from==='changes'?changesBtnRef:terminalBtnRef
   requestAnimationFrame(()=>target.current?.focus({preventScroll:true}))
 }
 function openNewTabView(view:Exclude<NewTabView,'home'>){
   setNewTabMessage('');setShowRunHistory(false);setNewTabView(view)
   requestAnimationFrame(()=>newTabBackRef.current?.focus({preventScroll:true}))
 }
 function switchFromPages(id:number){
   if(id===selected){returnToNewTabHome('pages');return}
   if(busy||changing.current)return
   void activate(id,tabs)
 }
 function backToMenu(focus:'find'|'device'|'history'|'downloads'|'clear'|'settings'|'devtools'='find'){
   clearMenuExtras();setMenuView('main')
   requestAnimationFrame(()=>{
     const row=popoverRef.current?.querySelector<HTMLElement>(`[data-menu-row="${focus}"]`)
     ;(row&&!row.hasAttribute('disabled')?row:popoverRef.current)?.focus({preventScroll:true})
   })
 }
 function openMenuView(view:'history'|'downloads'|'clear'|'settings'){
   if(changing.current)return
   clearMenuExtras();setMenuView(view)
   requestAnimationFrame(focusPopoverRoot)
   if(view==='downloads'&&host.current&&!changing.current)void run({op:'state'})
 }
 function openDeviceView(){clearMenuExtras();setMenuView('device');requestAnimationFrame(focusPopoverRoot)}
 function backToExtensions(){
   setExtView('main');requestAnimationFrame(()=>extManagerFocus())
 }
 function extManagerFocus(){extManageBtnRef.current?.focus({preventScroll:true})}
 function hideExtensionsFromToolbar(){setExtensionsHidden(true);closeOverlay(true,'menu')}
 function cancelDownloadsClear(){setDownloadsClearConfirm(false);requestAnimationFrame(()=>downloadClearTriggerRef.current?.focus())}
 function onPaneKeyDownCapture(e:React.KeyboardEvent<HTMLElement>){
   if(e.key!=='Escape')return
   if(findOpen){e.preventDefault();e.stopPropagation();void closeFindBar();return}
   if(selectionMode){e.preventDefault();e.stopPropagation();cancelSelection();return}
   if(overlay){
     e.preventDefault();e.stopPropagation()
     if(clearConfirm){cancelClearHistory();return}
     if(downloadsClearConfirm){cancelDownloadsClear();return}
     if(resetConfirm){cancelResetSession();return}
     if(overlay==='menu'&&menuView==='main'&&devToolsConfirm){cancelDevToolsConfirm();return}
      if(overlay==='menu'&&menuView==='main'&&devToolsChooser){backToMenu('devtools');return}
     if(overlay==='menu'&&menuView!=='main'){
       if(menuView==='device')backToMenu('device')
       else if(menuView==='history')backToMenu('history')
       else if(menuView==='downloads')backToMenu('downloads')
       else if(menuView==='clear')backToMenu('clear')
       else backToMenu('settings')
       return
     }
     if(overlay==='extensions'&&extView==='manage'){backToExtensions();return}
     closeOverlay(true,overlay);return
   }
   if(!engaged){
     if(newTabQuery){e.preventDefault();e.stopPropagation();setNewTabQuery('');setNewTabMessage('');requestAnimationFrame(()=>newTabSearch.current?.focus({preventScroll:true}));return}
     if(newTabView!=='home'){e.preventDefault();e.stopPropagation();returnToNewTabHome(newTabView)}
   }
 }
 function toggleRemember(){dispatchBrowse({type:'setRemember',remember:!rememberSources})}
 function startClearConfirm(){setClearStatus('');setClearConfirm(true);requestAnimationFrame(()=>clearCancelRef.current?.focus())}
 function cancelClearHistory(){setClearConfirm(false);requestAnimationFrame(()=>clearTriggerRef.current?.focus())}
 function confirmClearHistory(){
   nav.current=clearNavigationHistory(nav.current,{tab:key.current,address:infoRef.current.address,loading:infoRef.current.loading})
   dispatchBrowse({type:'clear'});setClearConfirm(false);setClearStatus('已清除本次浏览记录（不会删除磁盘文件）。')
   requestAnimationFrame(focusPopoverRoot)
 }
 async function revisitSource(url:string){
   if(busy||pagePending||changing.current||menuOpening)return
   if(!allowed(url)){setError('该浏览来源无法安全复访。');return}
   dismissOverlayState();setMenuOpening(false);invalidateGeometry('')
   await openAddress(url)
 }
 function close(){invalidateGeometry('');menuOpeningRef.current=false;resetFind();resetNewTabState();setOpen(false);setAddr('');setAddrFocused(false);setInfo(blank);setError('');dirty.current=false;setMenuOpening(false);setViewports({});setZoomPending(false);setViewportPending(false);setPagePending(false);setCapturePending(false);setCaptureStrip(false);resetSessionState();requestAnimationFrame(()=>trigger.current?.focus())}
 // S7: native DevTools only opens for the active private loopback page after the explicit two-step
 // confirmation (menu row -> confirm subpanel -> 打开). The ticket is pinned to
 // session/life/tab/devtoolsEpoch/address; the menu popover stays the single cutout owner until 打开.
 function beginDevToolsChooser(){
   if(changing.current||busy||pagePending||captureRunning||menuOpening||overlayRef.current!=='menu')return
   const cur=infoRef.current
   const view=devToolsAvailability(cur,{visible:airspace!=='hidden',busy:busy||menuOpening||pagePending||captureRunning||devToolsPending,selected:selectedRef.current})
   if(!view.enabled){setError(view.reason);return}
   setError('')
   setDevToolsConfirm(null)
   setDevToolsChooser(true)
   requestAnimationFrame(focusPopoverRoot)
 }
 function cancelDevToolsConfirm(){
   if(devToolsPending)return
   backToMenu('devtools')
 }
 async function confirmDevTools(){
   const ticket=devToolsConfirm
   if(!ticket||devToolsOpening.current||busy||pagePending||changing.current||menuOpeningRef.current)return
   const h=host.current
   if(!h){setError('当前窗口无法连接本地浏览器，请在 Seitti 桌面应用中打开。');return}
   const life=token.current,rev=epoch.current,tab=selectedRef.current,session=sessionKey??null
   const cur=infoRef.current
   if(!devToolsTicketMatches(ticket,{session,life,tab,devtoolsEpoch:cur.devtoolsEpoch,address:cur.address,loading:cur.loading})||!devToolsTarget(cur.address)){dismissOverlayState();setError(DEVTOOLS_STALE);return}
   devToolsOpening.current=true;setDevToolsPending(true);setError('')
   try{
     invalidateGeometry('')
     flushSync(()=>{resetFind();dismissOverlayState();setMenuOpening(false)})
     requestAnimationFrame(()=>menuTrigger.current?.focus({preventScroll:true}))
     await syncRef.current()
     if(liveSession.current!==session)return
     if(life!==token.current||rev!==epoch.current||changing.current||selectedRef.current!==tab){setError(DEVTOOLS_STALE);return}
     if(hidden.current||document.hidden||!visible.current||!geo.current.startsWith('show,')){setError(DEVTOOLS_NOT_VISIBLE);return}
     // Re-read live native facts instead of trusting the rendered snapshot: a same-origin document
     // replacement, rebuild or session reset since the confirm must cancel here, never reach native.
     let live:S
     try{live=await enqueue(h,{op:'state'})}catch{
       // Host gone or permission denied: refuse to open, and only report in the still-current lifetime.
       if(life===token.current&&rev===epoch.current&&!changing.current&&selectedRef.current===tab&&liveSession.current===session)setError(DEVTOOLS_STATE_FAILED)
       return
     }
     if(liveSession.current!==session)return
     if(life!==token.current||rev!==epoch.current||changing.current||selectedRef.current!==tab){setError(DEVTOOLS_STALE);return}
     if(hidden.current||document.hidden||!visible.current||!geo.current.startsWith('show,')){setError(DEVTOOLS_NOT_VISIBLE);return}
     if(!devToolsTicketMatches(ticket,{session,life:token.current,tab,devtoolsEpoch:live.devtoolsEpoch,address:live.address,loading:live.loading})){setError(DEVTOOLS_STALE);return}
     if(!devToolsTarget(live.address)){setError(DEVTOOLS_DISABLED_SITE);return}
     await run({op:'open_devtools',tab:ticket.tab,devtools_epoch:ticket.devtoolsEpoch})
   }finally{
     devToolsOpening.current=false
     if(life===token.current)setDevToolsPending(false)
   }
 }
 function renderDevToolsConfirm(){
   if(devToolsEngine==='chrome')return renderChromeDevToolsConfirm()
   const ticket=devToolsConfirm
   if(!ticket)return null
   const target=devToolsTarget(ticket.address)
   return <>
     {renderPopoverHead('返回浏览菜单','开发者工具',()=>backToMenu('devtools'))}
     <div className="os-browse-popover-scroll" role="group" aria-label="确认打开原生开发者工具">
       <p className="os-browse-devtools-target">本机页面：<span>{target?.label??''}</span></p>
       <p id="os-browse-devtools-copy" className="os-browse-devtools-copy">{DEVTOOLS_CONFIRM_COPY}</p>
       <p className="os-browse-devtools-note">{DEVTOOLS_LIFECYCLE_NOTE}</p>
       <div className="os-browse-devtools-actions">
         <button id="os-browse-devtools-open" type="button" className="os-browse-btn os-browse-devtools-open" aria-describedby="os-browse-devtools-copy" disabled={devToolsPending||busy||pagePending||changing.current} title="关闭菜单，等当前本机页面恢复可见后再打开原生窗口" onClick={()=>void confirmDevTools()}>{devToolsPending?'正在打开…':'打开'}</button>
         <button id="os-browse-devtools-cancel" type="button" className="os-browse-btn" disabled={devToolsPending} title="取消，不调用原生开发者工具" onClick={cancelDevToolsConfirm}>取消</button>
       </div>
     </div>
   </>
 }
 // S8 chooser: entry click opens this panel; nothing launches until the user picks an engine and
 // then explicitly confirms in that engine's own subpanel. Chrome is default/recommended.
 function renderDevToolsChooser(){
   const running=chromeDebugRunning(info)
   return <>
     {renderPopoverHead('返回浏览菜单','开发者工具',()=>backToMenu('devtools'))}
     <div className="os-browse-popover-scroll" role="group" aria-label="选择调试方式">
       <p className="os-browse-devtools-lead">选择查看当前本机页面的调试方式：</p>
       <button id="os-browse-devtools-chrome" type="button" className="os-browse-devtools-option os-browse-devtools-option-primary" title={CHROME_DEVTOOLS_OPTION_LABEL} onClick={()=>chooseDevToolsEngine('chrome')}>
         <span className="os-browse-devtools-option-head"><span className="os-browse-devtools-option-title">{CHROME_DEVTOOLS_OPTION_LABEL}</span><span className="os-browse-devtools-badge">推荐</span></span>
         <span className="os-browse-devtools-option-desc">{CHROME_DEVTOOLS_OPTION_DESC}</span>
       </button>
       <button id="os-browse-devtools-edge" type="button" className="os-browse-devtools-option" title={CHROME_DEVTOOLS_EDGE_OPTION_LABEL} onClick={()=>chooseDevToolsEngine('edge')}>
         <span className="os-browse-devtools-option-head"><span className="os-browse-devtools-option-title">{CHROME_DEVTOOLS_EDGE_OPTION_LABEL}</span></span>
         <span className="os-browse-devtools-option-desc">{CHROME_DEVTOOLS_EDGE_OPTION_DESC}</span>
       </button>
       {running&&<p id="os-browse-devtools-chrome-running" className="os-browse-menu-hint">{CHROME_DEVTOOLS_REPEAT}</p>}
     </div>
   </>
 }
 function renderChromeDevToolsConfirm(){
   const ticket=devToolsConfirm
   if(!ticket)return null
   const target=devToolsTarget(ticket.address)
   return <>
     {renderPopoverHead('返回浏览菜单','在 Google Chrome 中调试',()=>backToMenu('devtools'))}
     <div className="os-browse-popover-scroll" role="group" aria-label="确认在 Google Chrome 中调试">
       <p className="os-browse-devtools-target">本机页面：<span>{target?.label??''}</span></p>
       <p id="os-browse-chrome-devtools-copy" className="os-browse-devtools-copy">{CHROME_DEVTOOLS_OPTION_DESC}</p>
       <p className="os-browse-devtools-note">{CHROME_DEVTOOLS_ISOLATION_NOTE}</p>
       <div className="os-browse-devtools-actions">
         <button id="os-browse-chrome-devtools-open" type="button" className="os-browse-btn os-browse-devtools-open" aria-describedby="os-browse-chrome-devtools-copy" disabled={devToolsPending||busy||pagePending||changing.current} title="关闭菜单，确认后由本机验证 Chrome 并启动独立调试窗口；失败时不回退 Edge" onClick={()=>void confirmChromeDevTools()}>{devToolsPending?'正在启动…':'打开'}</button>
         <button id="os-browse-chrome-devtools-cancel" type="button" className="os-browse-btn" disabled={devToolsPending} title="取消，不启动独立 Chrome" onClick={cancelDevToolsConfirm}>取消</button>
       </div>
     </div>
   </>
 }
 function chooseDevToolsEngine(engine:'edge'|'chrome'){
   if(changing.current||busy||pagePending||captureRunning||menuOpening||devToolsPending||overlayRef.current!=='menu')return
   const cur=infoRef.current
   const view=devToolsAvailability(cur,{visible:airspace!=='hidden',busy:busy||menuOpening||pagePending||captureRunning||devToolsPending,selected:selectedRef.current})
   if(!view.enabled){setError(view.reason);return}
   if(engine==='chrome'&&chromeDebugRunning(cur)){setError(CHROME_DEVTOOLS_REPEAT);return}
   const ticket=devToolsTicketFor(cur,{session:sessionKey??null,life:token.current,selected:selectedRef.current})
   if(!ticket){setError(DEVTOOLS_DISABLED_STATE);return}
   setError('')
   setDevToolsEngine(engine)
   setDevToolsChooser(false)
   setDevToolsConfirm(ticket)
   requestAnimationFrame(focusPopoverRoot)
 }
 async function confirmChromeDevTools(){
   const ticket=devToolsConfirm
   if(!ticket||devToolsEngine!=='chrome'||devToolsOpening.current||busy||pagePending||changing.current||menuOpeningRef.current)return
   const h=host.current
   if(!h){setError('当前窗口无法连接本地浏览器，请在 Seitti 桌面应用中打开。');return}
   const life=token.current,rev=epoch.current,tab=selectedRef.current,session=sessionKey??null
   const cur=infoRef.current
   if(!devToolsTicketMatches(ticket,{session,life,tab,devtoolsEpoch:cur.devtoolsEpoch,address:cur.address,loading:cur.loading})||!devToolsTarget(cur.address)){dismissOverlayState();setError(DEVTOOLS_STALE);return}
   if(chromeDebugRunning(cur)){dismissOverlayState();setError(CHROME_DEVTOOLS_REPEAT);return}
   devToolsOpening.current=true;setDevToolsPending(true);setError('')
   try{
     invalidateGeometry('')
     flushSync(()=>{resetFind();dismissOverlayState();setMenuOpening(false)})
     requestAnimationFrame(()=>menuTrigger.current?.focus({preventScroll:true}))
     await syncRef.current()
     if(liveSession.current!==session)return
     if(life!==token.current||rev!==epoch.current||changing.current||selectedRef.current!==tab){setError(DEVTOOLS_STALE);return}
     if(hidden.current||document.hidden||!visible.current||!geo.current.startsWith('show,')){setError(DEVTOOLS_NOT_VISIBLE);return}
     // Re-read live native facts instead of trusting the rendered snapshot: a document replacement,
     // rebuild, session reset or an already-open independent Chrome cancels here, never reaching native.
     let live:S
     try{live=await enqueue(h,{op:'state'})}catch{
       if(life===token.current&&rev===epoch.current&&!changing.current&&selectedRef.current===tab&&liveSession.current===session)setError(CHROME_DEVTOOLS_STATE_FAILED)
       return
     }
     if(liveSession.current!==session)return
     if(life!==token.current||rev!==epoch.current||changing.current||selectedRef.current!==tab){setError(DEVTOOLS_STALE);return}
     if(hidden.current||document.hidden||!visible.current||!geo.current.startsWith('show,')){setError(DEVTOOLS_NOT_VISIBLE);return}
     if(!devToolsTicketMatches(ticket,{session,life:token.current,tab,devtoolsEpoch:live.devtoolsEpoch,address:live.address,loading:live.loading})){setError(DEVTOOLS_STALE);return}
     if(!devToolsTarget(live.address)){setError(DEVTOOLS_DISABLED_SITE);return}
     if(chromeDebugRunning(live)){setError(CHROME_DEVTOOLS_REPEAT);return}
     // Only the ownership ticket travels; native reads the real URL from the live Tab itself.
     await run({op:'open_chrome_devtools',tab:ticket.tab,devtools_epoch:ticket.devtoolsEpoch})
   }finally{
     devToolsOpening.current=false
     if(life===token.current)setDevToolsPending(false)
   }
 }
 function renderHistoryList(){
   if(history.length===0)return <p className="os-browse-empty">暂无已完成的浏览记录。开启“记住本次浏览来源”后，仅显示网站入口。</p>
   return <ul className="os-browse-history-list">{history.map(item=>{
     const view=historyRowPresentation(item)
     return <li key={item.url} className="os-browse-history-item">
       <div className="os-browse-history-main">
         <span className="os-browse-history-label">{view.label}</span>
         {view.badge&&<span className="os-browse-redacted">{view.badge}</span>}
       </div>
       <button type="button" className="os-browse-btn os-browse-history-open" aria-label={view.ariaLabel} title={view.title} disabled={busy||pagePending} onClick={()=>void revisitSource(item.url)}>打开</button>
     </li>
   })}</ul>
 }
 function renderDownloadsContent(){
   const rows=downloadReceipts.map(r=>downloadReceiptView(r)).filter((v):v is NonNullable<ReturnType<typeof downloadReceiptView>>=>v!==null)
   const busyDownload=downloadPending||savePending||busy||changing.current
   return <>
     <form className="os-browse-download-form" onSubmit={e=>void armDownload(e)} aria-label="允许本次下载">
       <label className="os-browse-download-label" htmlFor="os-browse-download-url">允许本次下载</label>
       <div className="os-browse-download-row">
         <input id="os-browse-download-url" ref={downloadUrlRef} type="text" className="os-browse-download-input" inputMode="url" spellCheck={false} autoComplete="off" placeholder="同源 .txt / .csv / .json 地址" value={downloadUrl} onChange={e=>{setDownloadUrl(e.target.value);setDownloadError('')}} aria-label="允许下载的同源地址" disabled={downloadPending}/>
         <button id="os-browse-download-arm" type="submit" className="os-browse-btn os-browse-download-action" title="仅允许这一个同源地址在短时间内下载一次；确认载入前不会发起请求" disabled={busyDownload||pagePending||captureRunning||!info.address||info.loading}>允许本次下载</button>
       </div>
       {downloadError?<p className="os-browse-download-error" role="alert">{downloadError}</p>:<p className="os-browse-hint" title={DOWNLOAD_ARM_IDLE}>仅同源、无查询参数和锚点；验证通过后才能另存。</p>}
     </form>
     <div className="os-browse-list-title">本次下载记录</div>
     {rows.length===0?<p className="os-browse-empty">{DOWNLOAD_CLEAR_EMPTY}</p>:<ul className="os-browse-download-list">{rows.map(v=><li key={v.id} className="os-browse-download-item" data-tone={v.tone}>
       <div className="os-browse-download-main">
         <span className="os-browse-download-name" title={v.fileName}>{v.fileName}</span>
         <span className="os-browse-download-state" data-tone={v.tone}>{v.stateText}</span>
         <span className="os-browse-download-bytes">{v.bytesText}</span>
         {v.message&&<span className="os-browse-download-message" title={v.message}>{v.message}</span>}
       </div>
       {v.canSave&&<button id={`os-browse-download-save-${v.id}`} type="button" className="os-browse-btn os-browse-download-save" disabled={busyDownload} title="通过系统另存为对话框保存已通过验证的内容；取消不会写入任何文件" onClick={()=>void saveDownload(v.id)}>{savePending?'正在保存…':'另存为…'}</button>}
     </li>)}</ul>}
     <div className="os-browse-setting-row os-browse-download-clear">
       {!downloadsClearConfirm
         ? <button ref={downloadClearTriggerRef} id="os-browse-download-clear" type="button" className="os-browse-btn os-browse-clear-trigger" title="清除本次内存中的下载记录（不会删除已另存到磁盘的文件）" disabled={rows.length===0||busyDownload} onClick={()=>setDownloadsClearConfirm(true)}>清除下载记录</button>
         : <div className="os-browse-confirm" role="group" aria-label="确认清除本次下载记录">
             <span className="os-browse-confirm-text">{DOWNLOAD_CLEAR_CONFIRM}</span>
             <div className="os-browse-confirm-actions">
               <button id="os-browse-download-clear-confirm" type="button" className="os-browse-btn os-browse-clear-confirm" disabled={busyDownload} onClick={()=>void clearDownloads()}>确认清除</button>
               <button type="button" className="os-browse-btn" onClick={cancelDownloadsClear}>取消</button>
             </div>
           </div>}
     </div>
   </>
 }
 function renderHistoryContent(){
   return <>{renderHistoryList()}</>
 }
 function renderClearContent(){
   return <>
     <p className="os-browse-local-note">仅清除本次私有会话的数据，不会影响系统浏览器或磁盘文件。</p>
     <div className="os-browse-setting-row os-browse-setting-clear">
       {!clearConfirm
         ? <button ref={clearTriggerRef} id="os-browse-clear-history" type="button" className="os-browse-btn os-browse-clear-trigger" title="清除本次会话的网站入口记录（仅内存，不会删除磁盘文件）" disabled={history.length===0} onClick={startClearConfirm}>清除本次记录</button>
         : <div id="os-browse-clear-confirm" className="os-browse-confirm" role="group" aria-label="确认清除本次浏览记录">
             <span className="os-browse-confirm-text">确定清除本次浏览记录？取消将保持不变；只清除内存记录，不会删除磁盘文件。</span>
             <div className="os-browse-confirm-actions">
               <button type="button" className="os-browse-btn os-browse-clear-confirm" onClick={confirmClearHistory}>确认清除</button>
               <button ref={clearCancelRef} type="button" className="os-browse-btn" onClick={cancelClearHistory}>取消</button>
             </div>
           </div>}
     </div>
     <div className="os-browse-setting-row os-browse-setting-clear">
       {!resetConfirm
         ? <button ref={resetTriggerRef} id="os-browse-reset-session-menu" type="button" className="os-browse-btn os-browse-clear-trigger" title="重置本次私有侧栏浏览会话：释放临时浏览数据并打开全新的空白标签页（不会影响系统浏览器或用户文件）" disabled={downloadPending||savePending||busy||changing.current} onClick={startResetConfirm}>重置本次浏览会话</button>
         : <div className="os-browse-confirm" role="group" aria-label="确认重置本次浏览会话">
             <span className="os-browse-confirm-text">{DOWNLOAD_RESET_CONFIRM}</span>
             <div className="os-browse-confirm-actions">
               <button id="os-browse-reset-session-confirm-menu" type="button" className="os-browse-btn os-browse-clear-confirm" disabled={downloadPending||savePending||busy||changing.current} onClick={()=>void resetSession()}>{downloadPending?'正在重置…':'确认重置'}</button>
               <button ref={resetCancelRef} type="button" className="os-browse-btn" onClick={cancelResetSession}>取消</button>
             </div>
           </div>}
     </div>
     {clearStatus&&<p className="os-browse-setting-status" role="status" aria-live="polite">{clearStatus}</p>}
   </>
 }
 function renderSettingsContent(){
   return <>
     <div className="os-browse-setting-row">
       <div className="os-browse-setting-copy">
         <span id="os-browse-remember-label" className="os-browse-setting-label">记住本次浏览来源</span>
         <span className="os-browse-setting-hint">仅按网站入口记录本次会话导航，不保留路径、查询、锚点。</span>
       </div>
       <button type="button" role="switch" aria-checked={rememberSources} aria-labelledby="os-browse-remember-label" className="os-browse-switch" title={rememberSources?'关闭后不再记录新的浏览来源':'仅按网站入口记录本次成功完成的导航'} onClick={toggleRemember}>
         <span className="os-browse-switch-knob" aria-hidden="true"/><span>{rememberSources?'已开启':'已关闭'}</span>
       </button>
     </div>
     <div className="os-browse-setting-row">
       <div className="os-browse-setting-copy">
         <span id="os-browse-ext-visible-label" className="os-browse-setting-label">在工具栏显示扩展程序</span>
         <span className="os-browse-setting-hint">扩展按钮位于地址栏右侧。</span>
       </div>
       <button type="button" role="switch" aria-checked={!extensionsHidden} aria-labelledby="os-browse-ext-visible-label" className="os-browse-switch" onClick={()=>setExtensionsHidden(v=>!v)}>
         <span className="os-browse-switch-knob" aria-hidden="true"/><span>{extensionsHidden?'已隐藏':'已显示'}</span>
       </button>
     </div>
     <p className="os-browse-privacy-note">此私有浏览器不导入密码或登录状态。</p>
   </>
 }
 function renderMenuMain(){
   if(devToolsConfirm)return renderDevToolsConfirm()
   if(devToolsChooser)return renderDevToolsChooser()
   const zoomMinPreset=ZOOM_PRESETS[0]??75,zoomMaxPreset=ZOOM_PRESETS[ZOOM_PRESETS.length-1]??200
   const zoomAtMin=info.zoom<=zoomMinPreset,zoomAtMax=info.zoom>=zoomMaxPreset
   const actionsBusy=busy||menuOpening
   const devToolsView=devToolsAvailability(info,{visible:airspace!=='hidden',busy:actionsBusy||pagePending||captureRunning||devToolsPending,selected})
   return <>
     <div className="os-browse-popover-scroll">
       <button id="os-browse-find-open" data-menu-row="find" type="button" className="os-browse-menu-row os-browse-page-action" title="打开查找条，在当前网页中查找文字" disabled={actionsBusy||pagePending||!info.address||info.loading} onClick={()=>void openFindBar()}><Search aria-hidden="true" size={14}/><span>在页面中查找</span></button>
       <button id="os-browse-print" data-menu-row="print" type="button" className="os-browse-menu-row os-browse-page-action" title="打开浏览器原生打印预览，取消不会打印或保存" disabled={actionsBusy||pagePending||!info.address||info.loading} onClick={()=>void pageAction('print')}><Printer aria-hidden="true" size={14}/><span>打印当前网页</span></button>
       <div className="os-browse-menu-sep" role="separator"/>
       <div className="os-browse-menu-row os-browse-zoom-row">
         <span className="os-browse-menu-label">缩放</span>
         <div className="os-browse-zoom-controls" role="group" aria-label="网页缩放">
           <button type="button" className="os-browse-zoom-btn" aria-label="缩小" title={`缩小到 ${zoomStep(info.zoom,-1)}%`} disabled={actionsBusy||zoomPending||zoomAtMin} onClick={()=>void applyZoom(zoomStep(info.zoom,-1))}><Minus aria-hidden="true" size={13}/></button>
           <span className="os-browse-zoom-value" aria-live="polite" aria-label="当前缩放比例">{info.zoom}%</span>
           <button type="button" className="os-browse-zoom-btn" aria-label="放大" title={`放大到 ${zoomStep(info.zoom,1)}%`} disabled={actionsBusy||zoomPending||zoomAtMax} onClick={()=>void applyZoom(zoomStep(info.zoom,1))}><Plus aria-hidden="true" size={13}/></button>
           <button type="button" className="os-browse-zoom-reset" title="将当前标签缩放恢复为 100%" disabled={actionsBusy||zoomPending||info.zoom===ZOOM_RESET} onClick={()=>void applyZoom(ZOOM_RESET)}>复位</button>
         </div>
       </div>
       <div className="os-browse-menu-sep" role="separator"/>
       <button id="os-browse-menu-device" data-menu-row="device" type="button" className="os-browse-menu-row" title="选择自动、390px 或 768px 设备视口" disabled={actionsBusy||viewportPending} onClick={openDeviceView}><MonitorSmartphone aria-hidden="true" size={14}/><span className="os-browse-menu-grow">设备工具栏</span><span className="os-browse-menu-value">{viewportLabel(viewport)}</span><ChevronRight aria-hidden="true" size={13}/></button>
       <div className="os-browse-menu-sep" role="separator"/>
       <button id="os-browse-capture" data-menu-row="capture" type="button" className="os-browse-menu-row os-browse-page-action" title="截取当前网页可见区域，并通过系统对话框另存为 PNG 图片" disabled={actionsBusy||pagePending||captureRunning||!info.address||info.loading} onClick={()=>void capturePage()}><Camera aria-hidden="true" size={14}/><span>{captureRunning?'正在截图…':'截取截图'}</span></button>
       <div className="os-browse-menu-sep" role="separator"/>
       <button id="os-browse-menu-download-open" data-menu-row="downloads" type="button" className="os-browse-menu-row" title="本次会话的下载记录与“允许本次下载”" onClick={()=>openMenuView('downloads')}><Download aria-hidden="true" size={14}/><span className="os-browse-menu-grow">下载</span>{downloadsCount>0&&<span className="os-browse-count" aria-label={`共 ${downloadsCount} 条记录`}>{downloadsCount}</span>}<ChevronRight aria-hidden="true" size={13}/></button>
       <button id="os-browse-menu-history-open" data-menu-row="history" type="button" className="os-browse-menu-row" title="本次会话的网站入口记录（默认不记录）" onClick={()=>openMenuView('history')}><History aria-hidden="true" size={14}/><span className="os-browse-menu-grow">历史</span>{history.length>0&&<span className="os-browse-count" aria-label={`共 ${history.length} 条记录`}>{history.length}</span>}<ChevronRight aria-hidden="true" size={13}/></button>
       <button id="os-browse-menu-clear-open" data-menu-row="clear" type="button" className="os-browse-menu-row" title="清除本次私有会话的数据" onClick={()=>openMenuView('clear')}><Trash2 aria-hidden="true" size={14}/><span className="os-browse-menu-grow">清除浏览数据</span><ChevronRight aria-hidden="true" size={13}/></button>
       <button id="os-browse-menu-settings-open" data-menu-row="settings" type="button" className="os-browse-menu-row" title="浏览设置与隐私说明" onClick={()=>openMenuView('settings')}><Settings aria-hidden="true" size={14}/><span className="os-browse-menu-grow">浏览器设置</span><ChevronRight aria-hidden="true" size={13}/></button>
       <div className="os-browse-menu-sep" role="separator"/>
       <button id="os-browse-devtools" data-menu-row="devtools" type="button" className="os-browse-menu-row os-browse-devtools-row" title={devToolsView.enabled?'选择调试方式并确认（推荐在 Google Chrome 中）':devToolsView.reason} disabled={!devToolsView.enabled} onClick={beginDevToolsChooser}><Code aria-hidden="true" size={14}/><span className="os-browse-menu-grow">开发者工具</span></button>
       {!devToolsView.enabled&&<p id="os-browse-devtools-reason" className="os-browse-menu-hint">{devToolsView.reason}</p>}
     </div>
     <div className="os-browse-menu-status" role="status" aria-live="polite">{zoomPending?'正在应用缩放…':viewportPending?'正在切换设备视口…':`当前标签 ${info.zoom}% · 视口 ${viewportLabel(viewport)}`}</div>
   </>
 }
 function renderMenuDevice(){
   return <>
     <div className="os-browse-popover-head">
       <button data-autofocus data-panel-back type="button" className="os-browse-popover-back" aria-label="返回浏览菜单" title="返回浏览菜单" onClick={()=>backToMenu('device')}><ChevronLeft aria-hidden="true" size={14}/></button>
       <span className="os-browse-panel-title">设备工具栏</span>
     </div>
     <div className="os-browse-popover-scroll" role="group" aria-label="设备视口">
       {VIEWPORT_MODES.map(mode=><button key={mode} type="button" className="os-browse-menu-row" aria-pressed={viewport===mode} title={mode==='auto'?'填满侧栏并随区域缩放':`将网页限制在 ${mode}px 宽，区域不足时自动收窄`} disabled={busy||viewportPending} onClick={()=>void chooseViewport(mode)}><MonitorSmartphone aria-hidden="true" size={14}/><span className="os-browse-menu-grow">{mode==='auto'?'自动':viewportLabel(mode)}</span><span className="os-browse-menu-value">{mode==='auto'?'填满区域':`${mode}px 宽`}</span>{viewport===mode&&<Check aria-hidden="true" size={14}/>}</button>)}
     </div>
   </>
 }
 function renderMenuSubpanel(view:'history'|'downloads'|'clear'|'settings'){
   const title=view==='history'?'历史':view==='downloads'?'下载':view==='clear'?'清除浏览数据':'浏览器设置'
   const meta=view==='history'?`${history.length} / ${BROWSE_HISTORY_LIMIT}`:view==='downloads'?`${downloadsCount} / ${downloadMax}`:''
   return <>
     <div className="os-browse-popover-head">
       <button data-autofocus data-panel-back type="button" className="os-browse-popover-back" aria-label="返回浏览菜单" title="返回浏览菜单" onClick={()=>backToMenu(view)}><ChevronLeft aria-hidden="true" size={14}/></button>
       <span className="os-browse-panel-title">{title}</span>
       {meta&&<span className="os-browse-panel-meta">{meta}</span>}
     </div>
     <div className="os-browse-popover-scroll" id={`os-browse-menu-${view}`}>
       {view==='history'&&renderHistoryContent()}
       {view==='downloads'&&renderDownloadsContent()}
       {view==='clear'&&renderClearContent()}
       {view==='settings'&&renderSettingsContent()}
     </div>
   </>
 }
 function renderPopoverHead(backLabel:string,title:string,onBack:()=>void,meta?:string){
   return <div className="os-browse-popover-head">
     <button data-autofocus data-panel-back type="button" className="os-browse-popover-back" aria-label={backLabel} title={backLabel} onClick={onBack}><ChevronLeft aria-hidden="true" size={14}/></button>
     <span className="os-browse-panel-title">{title}</span>
     {meta&&<span className="os-browse-panel-meta">{meta}</span>}
   </div>
 }
 function renderExtensionsPanel(){
   if(extView==='manage')return <>
     {renderPopoverHead('返回扩展程序','管理扩展程序',backToExtensions,'0 个')}
     <div className="os-browse-popover-scroll">
       <div className="os-browse-ext-manage">
         <p className="os-browse-ext-manage-title">当前私有工作区未安装扩展程序。</p>
         <p className="os-browse-local-note">此私有浏览器不加载扩展程序，不支持安装、启用或授权。</p>
       </div>
     </div>
   </>
   return <>
     <div className="os-browse-ext-head"><span className="os-browse-ext-title">扩展程序</span><span className="os-browse-ext-count">0 个</span></div>
     <div className="os-browse-ext-empty"><Puzzle aria-hidden="true" size={18}/><span>暂无扩展程序</span></div>
     <div className="os-browse-ext-footer">
       <button ref={extManageBtnRef} type="button" className="os-browse-ext-link" onClick={()=>{setExtView('manage');requestAnimationFrame(focusPopoverRoot)}}>管理扩展</button>
       <button type="button" className="os-browse-ext-link" disabled title="当前私有浏览器不支持浏览或安装扩展程序" aria-label="商店（当前不可用）">商店</button>
       <button type="button" className="os-browse-ext-link os-browse-ext-hide" onClick={hideExtensionsFromToolbar}>从工具栏隐藏</button>
     </div>
   </>
 }
 function renderNewTabHeader(from:Exclude<NewTabView,'home'>,title:string,meta?:string){
   return <div className="os-browse-blank-view-head">
     <button ref={newTabBackRef} type="button" className="os-browse-back-btn" aria-label="返回新标签页" title="返回新标签页" onClick={()=>returnToNewTabHome(from)}><ChevronLeft aria-hidden="true" size={14}/><span>返回</span></button>
     <h2 className="os-browse-view-title">{title}</h2>
     {meta&&<span className="os-browse-panel-meta">{meta}</span>}
   </div>
 }
 function renderPagesView(){
   const items=pageTabItems(tabs,names,selected)
   return <section className="os-browse-blank-view" id="os-browse-blank-pages" aria-label="已打开的页面">
     {renderNewTabHeader('pages','页面',`${tabs.length} / ${MAX_BROWSER_TABS}`)}
     <ul className="os-browse-pages-list">{items.map(item=><li key={item.id} className="os-browse-pages-item">
       <button type="button" className="os-browse-page-row" disabled={busy} aria-current={item.current?'page':undefined} title={item.current?'当前页面':'切换到该页面'} onClick={()=>switchFromPages(item.id)}>
         <span className="os-browse-page-index" aria-hidden="true">{item.index+1}</span><Globe aria-hidden="true" size={13}/><span className="os-browse-page-label">{item.label}</span>{item.current&&<span className="os-browse-current">当前</span>}
       </button>
     </li>)}</ul>
     {tabs.length===1&&<p className="os-browse-empty">暂无其他已打开的页面。</p>}
   </section>
 }
 function renderChangesView(){
   const digest=flowDigest
   return <section className="os-browse-blank-view" id="os-browse-blank-changes" aria-label="变更">
     {renderNewTabHeader('changes','变更','流程修订 · 只读')}
     {!hasFlowDigest
       ? <p className="os-browse-empty">当前对话尚未接入流程摘要。</p>
       : !digest
         ? <p className="os-browse-empty">当前对话标识不可用，无法绑定流程摘要。</p>
         : <>
             <p className="os-browse-view-lead">当前对话的流程选择器修订摘要，不访问 Git。</p>
             <div className="os-browse-metric-grid">
               <div className="os-browse-metric"><span className="os-browse-metric-label">实际变更回合</span><strong className="os-browse-metric-value">{digest.flow.changedRepairTurns}</strong><span className="os-browse-metric-meta">已检查 {digest.flow.inspectedRepairTurns}</span></div>
               <div className="os-browse-metric"><span className="os-browse-metric-label">受影响目标</span><strong className="os-browse-metric-value">{digest.flow.affectedTargets}</strong><span className="os-browse-metric-meta">去重计数</span></div>
               <div className="os-browse-metric"><span className="os-browse-metric-label">新增</span><strong className="os-browse-metric-value">{digest.flow.setCount}</strong></div>
               <div className="os-browse-metric"><span className="os-browse-metric-label">替换</span><strong className="os-browse-metric-value">{digest.flow.replacedCount}</strong></div>
               <div className="os-browse-metric"><span className="os-browse-metric-label">清除</span><strong className="os-browse-metric-value">{digest.flow.clearedCount}</strong></div>
               <div className="os-browse-metric"><span className="os-browse-metric-label">扫描范围</span><strong className="os-browse-metric-value">{digest.scope.turnsScanned}<span className="os-browse-metric-unit"> / {digest.scope.turnsTotal}</span></strong><span className="os-browse-metric-meta">最近扫描 / 回合总数</span></div>
             </div>
             {digest.flow.inspectedRepairTurns===0&&<p className="os-browse-empty">当前对话暂无可统计的流程修订。</p>}
             {digest.flow.partial&&<p className="os-browse-local-note" data-tone="bad">摘要达到扫描上限，结果可能不完整。</p>}
             <p className="os-browse-local-note">只读统计，不显示选择器、原始值或运行 ID，也不读取 Git。</p>
           </>}
   </section>
 }
 function renderTerminalView(){
   const digest=flowDigest
   return <section className="os-browse-blank-view" id="os-browse-blank-terminal" aria-label="终端">
     {renderNewTabHeader('terminal','终端','非命令终端')}
     <div className="os-browse-terminal-note">
       <Terminal aria-hidden="true" size={17}/>
       <div><strong>当前应用不提供命令执行</strong><p>这里没有命令提示符，也不能运行脚本；只可查看当前对话的运行记录。</p></div>
     </div>
     <button type="button" className="os-browse-runs-toggle" aria-expanded={showRunHistory} aria-controls="os-browse-run-history" onClick={()=>setShowRunHistory(v=>!v)}>
       <History aria-hidden="true" size={14}/><span>查看本次运行记录</span>{digest&&<span className="os-browse-count" aria-label={`共 ${digest.runs.total} 次运行`}>{digest.runs.total}</span>}<ChevronRight aria-hidden="true" size={14} className="os-browse-runs-chevron" data-open={showRunHistory}/>
     </button>
     {showRunHistory&&<div id="os-browse-run-history" className="os-browse-run-panel">
       {!hasFlowDigest
         ? <p className="os-browse-empty">当前对话尚未接入运行摘要。</p>
         : !digest
           ? <p className="os-browse-empty">当前对话标识不可用，无法读取运行记录。</p>
           : digest.runs.total===0
             ? <p className="os-browse-empty">当前对话暂无运行记录。</p>
             : <>
                 <div className="os-browse-panel-head"><span className="os-browse-panel-title">本次运行记录</span><span className="os-browse-panel-meta">共 {digest.runs.total} 次 · 最近 {digest.runs.recent.length} 次</span></div>
                 <ol className="os-browse-run-list">{digest.runs.recent.map(run=>{
                   const statusView=runStatusView(run.status)
                   return <li key={run.ordinal} className="os-browse-run-row" data-tone={statusView.tone}>
                     <span className="os-browse-run-ordinal">第 {run.ordinal} 次</span>
                     <span className="os-browse-run-status"><i aria-hidden="true"/>{statusView.label}</span>
                     <span className="os-browse-run-steps">{run.stepsUsed===null?'步数未记录':`${run.stepsUsed} 步`}</span>
                   </li>
                 })}</ol>
                 {digest.runs.partial&&<p className="os-browse-local-note" data-tone="bad">部分记录无法解析，已跳过。</p>}
               </>}
     </div>}
     <p className="os-browse-local-note">仅显示类型化生命周期摘要，不展示运行 ID、命令文本、选择器或其他对话信息。</p>
   </section>
 }
 function renderNewTabSubview(){
   if(newTabView==='pages')return renderPagesView()
   if(newTabView==='changes')return renderChangesView()
   return renderTerminalView()
 }
 function renderSearchBody(entry:NewTabEntry){
   if(entry.kind==='url')return <div className="os-browse-newtab-action">
     <button type="button" className="os-browse-url-open" title="按 Enter 打开此地址" onClick={()=>void openAddress(entry.value)}><Globe aria-hidden="true" size={14}/><span>打开 {entry.label||entry.value}</span><span className="os-browse-keyhint">Enter</span></button>
     <p className="os-browse-local-note">只打开你输入的地址，不会发起关键词搜索。</p>
   </div>
   if(entry.kind==='invalid')return <p className="os-browse-local-note" data-tone="bad" role="alert">{entry.message}</p>
   if(entry.kind!=='local'||!localSearch)return null
   return <div className="os-browse-newtab-results" aria-label="当前对话附带文件结果">
     {newTabMessage&&<p className="os-browse-local-note" role="status" aria-live="polite">{newTabMessage}</p>}
     {localSearch.results.length>0&&<ul className="os-browse-result-list">{localSearch.results.map(candidate=><li key={candidate.label} className="os-browse-result-row">
       <FileText aria-hidden="true" size={14}/><span className="os-browse-result-name" title={candidate.label}>{candidate.label}</span>
       <button type="button" className="os-browse-result-go" onClick={()=>locateAttachment(candidate.label)}>定位到对话</button>
     </li>)}</ul>}
     {localSearch.results.length===0&&!newTabMessage&&<p className="os-browse-local-note">当前对话没有匹配的附带文件。</p>}
     {localSearch.truncated&&<p className="os-browse-local-note">结果较多，仅显示前 {MAX_NEW_TAB_RESULTS} 项。</p>}
     <p className="os-browse-local-note">只查找当前对话已附带的文件名，不会搜索项目或本机文件。</p>
   </div>
 }
 function renderNewTabBody(){
   if(newTabView!=='home')return renderNewTabSubview()
   if(newTabEntry.kind!=='empty')return renderSearchBody(newTabEntry)
   return <section className="os-browse-newtab-open" aria-label="打开">
     <div className="os-browse-newtab-headrow">
       <h2 className="os-browse-newtab-heading">打开</h2>
       <span className="os-browse-newtab-more" aria-hidden="true"><Ellipsis size={16}/></span>
     </div>
     <div className="os-browse-tiles">
       <button ref={sideChatRef} type="button" className="os-browse-tile" title="返回当前对话草稿并聚焦，不会发送" onClick={openSideChat}><MessageSquare aria-hidden="true" size={18}/><span className="os-browse-tile-title">侧边聊天</span></button>
       <button ref={changesBtnRef} type="button" className="os-browse-tile" title="查看当前对话的只读流程修订摘要，不访问 Git" onClick={()=>openNewTabView('changes')}><GitCompareArrows aria-hidden="true" size={18}/><span className="os-browse-tile-title">变更</span></button>
       <button ref={terminalBtnRef} type="button" className="os-browse-tile" title="当前应用不能执行命令，仅可查看当前对话的运行记录" onClick={()=>openNewTabView('terminal')}><Terminal aria-hidden="true" size={18}/><span className="os-browse-tile-title">终端</span></button>
       <button ref={pagesBtnRef} type="button" className="os-browse-tile" title="查看并切换已打开的页面" onClick={()=>openNewTabView('pages')}><Layers aria-hidden="true" size={18}/><span className="os-browse-tile-title">页面</span></button>
     </div>
   </section>
 }
 return <div className="os-browse-space" ref={wrap} data-width={basis} data-keyboard={keyboard} onPointerDownCapture={()=>setKeyboard(false)} onKeyDownCapture={e=>{if(e.key==='Tab'||(e.target===trigger.current&&(e.key==='Enter'||e.key===' ')))setKeyboard(true)}} data-expanded={expanded} data-open={open?'yes':'no'} data-chat={chatPeekActive?'yes':'no'}>
   {active&&destination&&createPortal(<button type="button" id="titlebarBrowser" className="titlebar-btn" aria-controls="os-browser-pane" aria-expanded={open} ref={trigger} title={open?'收起右侧浏览器':'打开右侧浏览器'} aria-label={open?'收起右侧浏览器':'打开右侧浏览器'} onClick={()=>{if(open)close();else setOpen(true)}}><PanelRightOpen aria-hidden="true" size={14}/></button>,destination)}
   {chatPeekActive&&<div className="os-browse-return" role="region" aria-label="对话草稿">
     <span className="os-browse-return-text">正在查看当前对话草稿（未发送）；返回浏览不会丢失已打开的标签页。</span>
     <button type="button" className="os-browse-return-btn" onClick={exitChatPeek}><PanelRightOpen aria-hidden="true" size={13}/>返回浏览</button>
   </div>}
   <div className="os-browse-body">
   <div className="os-browse-main">{children}</div>
   {open&&<aside id="os-browser-pane" className="os-browse-pane" aria-label="浏览器" onKeyDownCapture={onPaneKeyDownCapture}>
    <div className="os-browse-grip" role="separator" aria-orientation="vertical" aria-label="浏览器宽度" title="拖动或用方向键调整宽度" aria-valuemin={32} aria-valuemax={56} aria-valuenow={basis} tabIndex={0}
       onKeyDown={e=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;e.preventDefault();const n=widths.indexOf(basis as typeof widths[number]);setBasis(widths[e.key==='Home'?0:e.key==='End'?6:Math.max(0,Math.min(6,n+(e.key==='ArrowLeft'?1:-1)))]??40)}}
       onPointerDown={e=>{drag.current=true;e.currentTarget.setPointerCapture(e.pointerId)}} onPointerUp={()=>drag.current=false} onPointerCancel={()=>drag.current=false}
       onPointerMove={e=>{if(!drag.current||!wrap.current)return;const r=wrap.current.getBoundingClientRect(),v=(r.right-e.clientX)/r.width*100;setBasis(widths.reduce((a,b)=>Math.abs(b-v)<Math.abs(a-v)?b:a))}}/>
    <header className="os-browse-header" aria-label="标签栏">
      <div className="os-browse-tabs" role="tablist" aria-label="浏览器标签页">
       {tabs.map((id,i)=>{
         const label=names[id]||'新标签页'
         const loaded=Boolean(names[id])
         return <div key={id} className="os-browse-chip" role="presentation" data-current={id===selected}>
           <button type="button" role="tab" className="os-browse-tab" aria-selected={selected===id} aria-controls="os-browse-page" title={label} disabled={busy} onClick={()=>{if(id!==selected)void activate(id,tabs);else if(engaged)navEdit.current?.focus({preventScroll:true});else newTabSearch.current?.focus({preventScroll:true})}} onKeyDown={e=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;e.preventDefault();const j=e.key==='Home'?0:e.key==='End'?tabs.length-1:(i+(e.key==='ArrowLeft'?-1:1)+tabs.length)%tabs.length;const target=tabs[j];if(target!==undefined)void activate(target,tabs)}}>
             {loaded?<Globe aria-hidden="true" className="os-browse-tab-icon" size={13}/>:<NotebookText aria-hidden="true" className="os-browse-tab-icon" size={13}/>}<span className="os-browse-tab-label">{label}</span>
           </button>
           <button className="os-browse-icon os-browse-x" type="button" aria-label={'关闭标签页：'+label} title="关闭标签页" disabled={busy} onClick={()=>removeTab(id)}><X aria-hidden="true" size={12}/></button>
         </div>
       })}
       <button type="button" className="os-browse-icon os-browse-plus" aria-label="新建标签页" title={tabs.length===MAX_BROWSER_TABS?'最多打开 4 个标签页':'新建标签页'} disabled={busy||tabs.length===MAX_BROWSER_TABS} onClick={addTab}><Plus aria-hidden="true" size={14}/></button>
      </div>
      <div className="os-browse-chrome">
       <button className="os-browse-icon os-browse-expand" type="button" title={expanded?'还原分栏':'展开浏览器'} aria-label={expanded?'还原分栏':'展开浏览器'} aria-pressed={expanded} onClick={()=>setExpanded(v=>!v)}>{expanded?<Minimize2 aria-hidden="true" size={13}/>:<Maximize2 aria-hidden="true" size={13}/>}</button>
       <button type="button" className="os-browse-icon os-browse-collapse" aria-label="关闭浏览器" title="关闭浏览器" onClick={close}><PanelRight aria-hidden="true" size={14}/></button>
      </div>
    </header>
    {engaged&&<form className="os-browse-tools" aria-label="网页导航" onSubmit={navigate}>
      <div className="os-browse-nav">
        <button className="os-browse-icon" type="button" aria-label="浏览器后退" title="后退" disabled={!info.back||busy} onClick={()=>void stepHistory('back')}><ArrowLeft aria-hidden="true" size={14}/></button>
        <button className="os-browse-icon" type="button" aria-label="浏览器前进" title="前进" disabled={!info.forward||busy} onClick={()=>void stepHistory('forward')}><ArrowRight aria-hidden="true" size={14}/></button>
        <button className="os-browse-icon os-browse-refresh" type="button" aria-label={refreshLabel} title={refreshLabel} data-refresh-state={refreshView?.state??'idle'} disabled={busy||(!info.address&&!info.loading)||(refreshPending&&!info.loading)} onClick={()=>void reloadPage()}>{info.loading?<Square aria-hidden="true" size={11}/>:refreshView?.state==='completed'?<Check aria-hidden="true" size={13}/>:<RefreshCw aria-hidden="true" size={13}/>}</button>
      </div>
      {refreshNotice&&<span id="os-browse-refresh-status" className="os-browse-refresh-status" data-tone={refreshNotice.tone} data-refresh-state={refreshNotice.state} role="status" aria-live="polite" title={refreshNotice.text}>{refreshNotice.text}</span>}
      <button ref={askOpenRef} id="os-browse-ask-open" type="button" className={selectionMode?'os-browse-ask-chip os-browse-selection-chip':'os-browse-ask-chip'} aria-pressed={selectionMode} aria-expanded={!selectionMode&&overlay==='ask'} aria-controls={!selectionMode&&overlay==='ask'?'os-browse-ask':undefined} title={selectionMode?(selectionPreview?'取消选区引用并关闭评论浮层，不会修改草稿':'先在页面中拖选文字，再点击这里读取当前选区；不会自动发送'):'预览仅包含当前网站名的询问草稿，不会自动发送'} disabled={selectionMode?(selectionReading||airspace==='hidden'||busy||pagePending||!info.address||info.loading):(busy||pagePending||!info.address||info.loading)} onClick={()=>{if(selectionMode){if(selectionReading)return;if(selectionPreview||selectionTicket)cancelSelection();else void readSelection()}else void toggleAskPreview()}}><Sparkles aria-hidden="true" size={12}/><span>{selectionMode?SELECTION_MODE_LABEL:'询问 AI'}</span></button>
      <div className="os-browse-address">
        <Globe aria-hidden="true" className="os-browse-address-site" size={12}/>
        {addressInput}
      </div>
      <div className="os-browse-chrome">
        {!extensionsHidden&&<button ref={extTrigger} id="os-browse-extensions" type="button" className="os-browse-icon os-browse-ext-trigger" aria-label="扩展程序" title="扩展程序" aria-expanded={overlay==='extensions'} aria-controls={overlay==='extensions'?'os-browse-extensions-popover':undefined} disabled={busy||menuOpening} onClick={()=>void toggleExtensions()}><Puzzle aria-hidden="true" size={14}/></button>}
        <button ref={menuTrigger} id="os-browse-menu-trigger" type="button" className="os-browse-icon os-browse-menu" aria-label="浏览菜单" title={menuOpen?'收起浏览菜单':'浏览菜单'} aria-expanded={menuOpen} aria-controls="os-browse-toolbar" disabled={busy||menuOpening||pagePending||captureRunning} onClick={()=>void toggleMenu()}><EllipsisVertical aria-hidden="true" size={15}/></button>
      </div>
    </form>}
    {overlay==='menu'&&<div id="os-browse-toolbar" ref={popoverRef} className="os-browse-popover os-browse-menu" role="dialog" aria-label="浏览菜单" data-panel="menu" data-pending={cutoutPending?'yes':'no'} aria-busy={cutoutPending||undefined} inert={cutoutPending} tabIndex={-1} onKeyDown={onPopoverKeyDown}>
      {menuView==='main'&&renderMenuMain()}
      {menuView==='device'&&renderMenuDevice()}
      {menuView==='history'&&renderMenuSubpanel('history')}
      {menuView==='downloads'&&renderMenuSubpanel('downloads')}
      {menuView==='clear'&&renderMenuSubpanel('clear')}
      {menuView==='settings'&&renderMenuSubpanel('settings')}
    </div>}
    {overlay==='extensions'&&<div id="os-browse-extensions-popover" ref={popoverRef} className="os-browse-popover os-browse-ext-popover" role="dialog" aria-label="扩展程序" data-panel="extensions" data-pending={cutoutPending?'yes':'no'} aria-busy={cutoutPending||undefined} inert={cutoutPending} tabIndex={-1} onKeyDown={onPopoverKeyDown}>
      {renderExtensionsPanel()}
    </div>}
    {overlay==='ask'&&<div id="os-browse-ask" ref={popoverRef} className="os-browse-popover os-browse-ask-popover" role="dialog" aria-label="询问 AI 预览" data-panel="ask" tabIndex={-1} onKeyDown={onPopoverKeyDown}>
      <div className="os-browse-popover-head">
        <span className="os-browse-panel-title">询问 AI 预览（仅网站名）</span>
        <button type="button" className="os-browse-icon os-browse-ask-close" aria-label="关闭询问 AI 预览" title="关闭询问 AI 预览" onClick={()=>{closeOverlay(true,'ask')}}><X aria-hidden="true" size={13}/></button>
      </div>
      <div className="os-browse-popover-scroll" ref={askPanelRef}>
        <div className="os-browse-ask-modes" role="group" aria-label="询问 AI 方式">
          <button type="button" id="os-browse-ask-mode-site" className="os-browse-ask-mode" aria-pressed="true" title="仅将当前网站名加入对话草稿，不改动已有草稿">网站名草稿</button>
          <button type="button" id="os-browse-ask-mode-selection" className="os-browse-ask-mode" aria-pressed="false" disabled={!selectionAskAvailability.enabled} title={selectionAskAvailability.enabled?'保留当前网页可见，在页面中拖选文字后点击“引用选区”并添加评论；不会自动发送':selectionAskAvailability.reason} onClick={()=>chooseSelectionMode()}>引用网页选区</button>
        </div>
        {!selectionAskAvailability.enabled&&<p className="os-browse-ask-note" id="os-browse-ask-selection-reason">{selectionAskAvailability.reason}</p>}
        <div className="os-browse-ask-text" data-ask-preview="true">{ask?.text}</div>
        <p className="os-browse-ask-note">仅将网站名加入当前对话草稿，不改动已有草稿，也不会自动发送。</p>
        <div className="os-browse-ask-actions">
          <button id="os-browse-ask-add" type="button" className="os-browse-btn os-browse-ask-add" aria-disabled={askBusy||Boolean(ask?.added)} title={ask?.added?'已加入当前对话草稿，请手动发送':'加入当前对话草稿，不会发送'} onClick={()=>void addAskToDraft()}>{askBusy?'正在加入…':ask?.added?'已加入草稿':'加入当前对话草稿'}</button>
          <button type="button" className="os-browse-btn" onClick={()=>{closeOverlay(true,'ask')}}>取消</button>
        </div>
        {askStatus&&<p className="os-browse-ask-status" data-tone={askStatus.tone} role="status" aria-live="polite">{askStatus.text}</p>}
      </div>
    </div>}
    {selectionNotice&&<p id="os-browse-selection-status" className="os-browse-selection-status" role="status" aria-live="polite">{selectionNotice}</p>}
    {selectionMode&&selectionPreview&&selectionTicket&&selectionGeometry&&overlay===null&&<SelectionCommentPanel preview={selectionPreview} ticket={selectionTicket} comment={selectionComment} geometry={selectionGeometry} canCommit={selectionCanCommit} busy={selectionBusy} status={selectionStatus} onCommentChange={value=>{setSelectionComment(value);if(selectionStatus?.tone==='bad')setSelectionStatus(null)}} onCancel={()=>cancelSelection()} onConfirm={()=>void confirmSelectionDraft()}/>}
    {engaged&&captureStrip&&<div id="os-browse-capture-status" className="os-browse-capture-status" data-tone={captureView?.tone} role="status" aria-live="polite" title={captureView?.text}>{captureView&&<span className="os-browse-capture-text">{captureView.text}</span>}</div>}
    {downloadBar&&downloadBarState.mode!=='none'&&<div id="os-browse-download-status" className="os-browse-downloadbar" data-mode={downloadBarState.mode} data-tone={downloadBarState.tone} role="status" aria-live="polite">
      <span className="os-browse-downloadbar-text" title={downloadBarState.text}>{downloadBarState.text}</span>
      <span className="os-browse-downloadbar-actions">
        {downloadBarState.mode==='arm'
          ? <>
              <button id="os-browse-download-load" type="button" className="os-browse-btn os-browse-downloadbar-go" disabled={downloadPending||savePending||busy||changing.current} title="确认后在当前标签页载入已允许的同源地址并发起这一次下载；直接取消不会发起请求" onClick={()=>void loadArmedDownload()}>载入并下载</button>
              <button id="os-browse-download-cancel" type="button" className="os-browse-btn" disabled={downloadPending||savePending||busy||changing.current} title="撤销本次下载允许，不发起任何请求" onClick={()=>void cancelArmedDownload()}>取消允许</button>
            </>
          : <button id="os-browse-download-close" type="button" className="os-browse-btn" aria-label="关闭下载状态提示" title="关闭下载状态提示（不会删除记录或已保存到磁盘的文件）" onClick={()=>setDownloadBar(false)}>关闭</button>}
      </span>
    </div>}
    {findOpen&&<div id="os-browse-findbar" className="os-browse-findbar" role="search" aria-label="在页面中查找" data-find-state={findState} data-match-count={findView.count} data-active-index={findView.active} data-find-generation={findView.generation}>
      <form className="os-browse-find-form" onSubmit={submitFind}>
        <input id="os-browse-find-input" ref={findInput} type="text" spellCheck={false} autoComplete="off" aria-label="查找内容" placeholder="查找页面文字" value={findTerm} onChange={e=>{setFindTerm(e.target.value);setFindError('')}} onKeyDown={e=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();void closeFindBar()}}}/>
        <button id="os-browse-find-go" type="submit" className="os-browse-btn os-browse-page-action" title="在当前网页中查找输入的文字" disabled={!findView.canSearch}>查找</button>
        <button id="os-browse-find-prev" type="button" className="os-browse-btn os-browse-page-action" title="跳到上一处匹配" disabled={!canStep} onClick={()=>void stepFind(false)}>上一处</button>
        <button id="os-browse-find-next" type="button" className="os-browse-btn os-browse-page-action" title="跳到下一处匹配" disabled={!canStep} onClick={()=>void stepFind(true)}>下一处</button>
        <button id="os-browse-find-close" type="button" className="os-browse-btn os-browse-page-action" title="停止页面内查找并关闭查找条" onClick={()=>void closeFindBar()}>关闭</button>
      </form>
      <span id="os-browse-find-status" className="os-browse-find-status" role="status" aria-live="polite">{findStatus}</span>
    </div>}
    {(error||info.notice)&&<div className="os-browse-notice" role="status">{error||info.notice}</div>}
    <div className="os-browse-stage" data-viewport={viewport} data-airspace={airspace}>
      <div className="os-browse-canvas" id="os-browse-page" role="tabpanel" ref={slot}>
        {!engaged&&<div className="os-browse-blank">
          <div className="os-browse-home-stack">
            <form className="os-browse-newtab-search" role="search" aria-label="新标签页搜索" onSubmit={submitNewTabSearch}>
              <Search aria-hidden="true" size={16}/><input ref={newTabSearch} type="text" spellCheck={false} autoComplete="off" aria-label="搜索当前对话的附带文件或输入网址" placeholder="搜索已附带文件或输入 URL" value={newTabQuery} onFocus={refreshAttachmentCandidates} onChange={e=>onNewTabQueryChange(e.target.value)}/>
            </form>
            {newTabNotice&&<p className="os-browse-newtab-notice" role="status" aria-live="polite">{newTabNotice}</p>}
            {renderNewTabBody()}
          </div>
        </div>}
      </div>
      {engaged&&(overlay==='ask'||menuOpening||((overlay==='menu'||overlay==='extensions')&&airspace==='hidden'))&&<div className="os-browse-airspace-note" role="status" aria-live="polite" data-airspace={overlay==='ask'?'ask':menuOpening?'opening':'fallback'}>{overlay==='menu'||overlay==='extensions'?(menuOpening?'正在保留页面并打开浮层…':'当前窗口无法同时显示页面与浮层，已暂时隐藏页面'):'页面已暂时隐藏，以便显示浮层'}</div>}
    </div>
   </aside>}
   </div>
 </div>
}