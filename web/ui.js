import "./layers.css";
import {SystemTools} from "./SystemTools";
import {mountToolbox} from "./Toolbox";
import {toolboxCommands} from "./toolboxCatalog";
import {prettyJSON,jsonArrayToLines,jsonLinesToArray,unixMillis,dateMillis} from "./toolboxUtilities";
import {callHost, finishTest} from "./bridge";
import {createTaskFinder} from "./task-finder";
import {pinEntry,restorePalette,visibleEntries,visitEntry} from "./palette-model";
import {smoke} from "./smoke";
import "./ui.css";
import "./workspace-shell.css";
import "./workspace-layout.css";
import "./side-dock/quota-view.css";
import {buildQuotaPanel,hasQuotaPayload} from "./side-dock/quota-view";
import "./settings/settings-t3.css";
import "./settings/runtime-environments.css";
import "./remote-control.css";
import {createRoot} from "react-dom/client";
import {createElement} from "react";
import {
  Activity, ArrowLeft, ArrowLeftRight, ArrowRight, BookOpen, Bot, Calendar, ChartColumn, ChevronDown,
  Code, Database, Ellipsis, FileText, Folder, GitBranch, GitPullRequest, Globe, Info,
  Keyboard, LayoutGrid, MessageSquare, Monitor, Palette, PanelLeft, Plug, Plus, RotateCw,
  Search, Settings, Server, SlidersHorizontal, Sparkles, SquarePen, SquareTerminal, Target, Trash2, X,
  createElement as createLucideElement,
} from "lucide";
import {invoke} from "@tauri-apps/api/core";
import {FlowWorkbench} from "./flow-workbench";
import {ToolboxAndSettingsView} from "./flow-workbench/ToolboxAndSettingsView";
import {getAppSettings,hydrateAppSettings,subscribeAppSettings,updateAppSettings} from "./flow-workbench/app-settings-store";
import {applyDeviceSettingsToDocument,bindSystemColorSchemeListener,getAppToastDurationMs,getDeviceSettings,subscribeDeviceSettings,updateDeviceSettings} from "./settings/device-settings";
import {formatShortcutParts,formatShortcutString,getKeybindingFor,getResolvedKeybindings,matchKeybindingEvent,resetAllKeybindings,resetKeybinding,setCustomKeybinding,subscribeKeybindings} from "./settings/keybindings";
import {searchSettingsIndex} from "./settings/settings-search";
import {GeneralSettingsPanel} from "./settings/GeneralSettingsPanel";
import {AppearanceSettingsPanel} from "./settings/AppearanceSettingsPanel";
import {KeybindingsSettingsPanel} from "./settings/KeybindingsSettingsPanel";
import {AboutSettingsPanel} from "./settings/AboutSettingsPanel";
import {createRuntimePanelController,applyRuntimeSettingsRoute} from "./settings/runtime-panel-route";
import {createRuntimeEnvironmentApi} from "./settings/runtime-environments";
import {ProviderSettingsPanel} from "./settings/ProviderSettingsPanel";
import {RecycleBinSettingsPanel} from "./settings/RecycleBinSettingsPanel";
import {RemoteControlPanel} from "./settings/RemoteControlPanel";
import {notifyCliProvidersUpdated,notifyModelsUpdated} from "./settings/model-prefs";
import {
  deleteAiSession,
  formatSessionRelativeTime,
  getAiSessionsState,
  selectAiSession,
  startNewAiSession,
  subscribeAiSessions,
  unassignProjectSessions,
} from "./flow-workbench/ai-sessions";
import {
  createProjectFolder,
  deleteProjectFolder,
  getProjectFoldersState,
  setActiveProjectFolder,
  subscribeProjectFolders,
  updateProjectFolder,
} from "./flow-workbench/project-folders";
import { shortPythonLabel } from "./flow-workbench/project-runtime";

const $=id=>document.getElementById(id), by=(selector,parent=document)=>[...parent.querySelectorAll(selector)];
const icons={
  settings:Settings,
  search:Search,
  dock:PanelLeft,
  compose:SquarePen,
  info:Info,
  swap:ArrowLeftRight,
  back:ArrowLeft,
  forward:ArrowRight,
  jobs:SquareTerminal,
  box:LayoutGrid,
  book:BookOpen,
  code:Code,
  close:X,
  file:FileText,
  grid:LayoutGrid,
  spark:Sparkles,
  sliders:SlidersHorizontal,
  palette:Palette,
  keyboard:Keyboard,
  bot:Bot,
  activity:Activity,
  globe:Globe,
  calendar:Calendar,
  plug:Plug,
  folder:Folder,
  chevron:ChevronDown,
  chat:MessageSquare,
  database:Database,
  monitor:Monitor,
  server:Server,
  rotate:RotateCw,
  trash:Trash2,
  gear:Settings,
  branch:GitBranch,
  target:Target,
  chart:ChartColumn,
  pr:GitPullRequest,
  plus:Plus,
  dots:Ellipsis
};
const icon=key=>createLucideElement(icons[key]||icons.file,{
  width:16,height:16,'stroke-width':1.75,'aria-hidden':'true',focusable:'false'
}).outerHTML;
by('[data-ico]').forEach(el=>el.insertAdjacentHTML('afterbegin',icon(el.dataset.ico)));
for(const button of by('#sidebar nav button')){
  const caption=Array.from(button.childNodes).find(node=>node.nodeType===Node.TEXT_NODE&&node.textContent.trim());
  if(!caption)continue;
  const label=caption.textContent.trim();
  const span=document.createElement('span');span.className='side-label';span.textContent=label;
  caption.replaceWith(span);
  if(!button.hasAttribute('aria-label'))button.setAttribute('aria-label',label);
  if(!button.title)button.title=label;
}
const el=(tag,text,cls)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e};
let toastTimer;
function toast(text,error=false){
  if(!text||!error&&!getDeviceSettings().inAppNotificationsEnabled)return;
  const node=$('toast');
  const tone=error?'error':'';
  if(!node.hidden&&node.textContent===text&&node.className===tone)return;
  node.textContent=text;node.hidden=false;node.className=tone;
  clearTimeout(toastTimer);toastTimer=setTimeout(()=>{node.hidden=true},getAppToastDurationMs(getDeviceSettings().appToastDuration,error));
}
const message=e=>e?.message??String(e);
function bind(id,fn){
  if($(id))$(id).onclick=async event=>{try{await fn(event)}catch(e){toast(message(e),true)}};
}

let boot=null, flowV2Root=null, systemRoot=null, prefsRoot=null, prefsHydrated=false;
let generalRoot=null, appearanceRoot=null, keybindingsRoot=null, modelRoot=null, aboutRoot=null, trashRoot=null, remoteRoot=null;
let syncingDeleteConfirm=false;
let currentPage='flowV2', settingsGroup='general', activeNavId='toAiCollect';
// Settings opens as a route-style modal over the live page (mirrors t3code AppRouteModal).
let settingsOpen=false, settingsOpener=null, settingsCloseTimer=0, settingsBackdropPress=false, settingsInertNodes=[];
let currentSubView='ai-collect';
let flowSubViewReq={subView:'ai-collect',seq:0};
const DEFAULT_NEW_TASK_ROUTE={topTab:'custom',urlSource:'manual'};
let currentNewTaskRoute={...DEFAULT_NEW_TASK_ROUTE};
function normalizeNewTaskRoute(value){
  const topTab=value&&['custom','templates','import'].includes(value.topTab)?value.topTab:'custom';
  if(topTab!=='custom')return {topTab,urlSource:'manual'};
  const urlSource=value&&['manual','file','task','batch'].includes(value.urlSource)?value.urlSource:'manual';
  return {topTab,urlSource};
}
const SIDEBAR_MODE_KEY='opensilk:sidebar-mode:v1';
const CLASSIC_SUBVIEWS=new Set(['home-templates','regex','xpath-gate']);
let sidebarMode='smart';
let compactBeforeVisualPick=null;
const NAV_IDS=['toTasks','toTemplates','toDataCenter','toResources','toTools','toSystem'];
// Route-level nav ids that have no id-bearing button of their own map onto the mode rows.
const MODE_TAB_FOR_NAV={new:'modeClassic',toAiCollect:'modeSmart'};
const PREFS_GROUPS=new Set(['prefs','proxies','schedule','extensions']);
const SETTINGS_TABS={
  general:'settingsGeneralTab',
  appearance:'settingsAppearanceTab',
  keybindings:'settingsKeybindingsTab',
  model:'settingsModelTab',
  prefs:'settingsWorkbenchTab',
  proxies:'settingsProxyTab',
  schedule:'settingsScheduleTab',
  extensions:'settingsExtTab',
  env:'settingsEnvTab',
  trash:'settingsTrashTab',
  runtime:'settingsRuntimeTab',
  device:'settingsDeviceTab',
  about:'settingsAboutTab',
};

const modelApi={
  profiles:()=>invoke('draft_model_profiles'),
  save:change=>invoke('draft_model_save',{change}),
  remove:(revision,profileId)=>invoke('draft_model_remove',{revision,profileId}),
  prefer:(revision,target)=>invoke('draft_model_prefer',{revision,target}),
};
const modelJailbreakApi={
  list:()=>invoke('model_jailbreak_list'),
  save:(modelKey,config)=>invoke('model_jailbreak_save',{modelKey,config}),
  remove:modelKey=>invoke('model_jailbreak_remove',{modelKey}),
};
const providerAuthApi={
  cliList:(refresh=false)=>invoke('provider_cli_list', refresh ? {refresh:true} : undefined),
  cliAuthStart:(providerId,method)=>invoke('provider_cli_auth_start',{providerId,method}),
  cliAuthPoll:sessionId=>invoke('provider_cli_auth_poll',{sessionId}),
  cliAuthSubmit:(sessionId,code)=>invoke('provider_cli_auth_submit',{sessionId,code}),
  cliAuthCancel:sessionId=>invoke('provider_cli_auth_cancel',{sessionId}),
  cliLogout:providerId=>invoke('provider_cli_logout',{providerId}),
  cliPrefer:(providerId,model)=>invoke('provider_cli_prefer',{providerId,model}),
  cliInstall:providerId=>invoke('provider_cli_install',{providerId}),
  cliCheckUpdate:providerId=>invoke('provider_cli_check_update',{providerId}),
  cliUpdate:providerId=>invoke('provider_cli_update',{providerId}),
  openrouterStart:()=>invoke('provider_openrouter_oauth_start'),
  openrouterPoll:sessionId=>invoke('provider_openrouter_oauth_poll',{sessionId}),
  openrouterCancel:sessionId=>invoke('provider_openrouter_oauth_cancel',{sessionId}),
  openExternalUrl:url=>invoke('provider_open_external_url',{url}),
  testHttp:profileId=>invoke('provider_test_http',{profileId}),
};
const runtimeEnvironmentApi=createRuntimeEnvironmentApi((command,args)=>invoke(command,args));
const runtimePanelHost=$('settingsRuntimeRoot');
const runtimePanel=runtimePanelHost?createRuntimePanelController(runtimePanelHost,runtimeEnvironmentApi):null;

const settingsMeta={
  general:'通用',
  appearance:'外观',
  keybindings:'快捷键',
  model:'模型连接',
  prefs:'采集与运行',
  proxies:'代理池',
  schedule:'定时任务',
  extensions:'技能与 MCP',
  env:'工作区与环境',
  trash:'回收站',
  runtime:'运行环境',
  device:'显示器与电源',
  about:'关于',
};

function syncSettingsEnv(){
  if($('settingsWorkspacePath'))$('settingsWorkspacePath').textContent=boot?.root||'未定位';
  if($('settingsPythonPath'))$('settingsPythonPath').textContent=boot?.python||'未找到 Python（请设置环境变量 CC_SCRAPY_PYTHON 为 python.exe 完整路径）';
  const pyBadge=$('settingsPythonBadge');
  if(pyBadge){
    pyBadge.textContent=boot?.python?'已就绪':'未定位';
    pyBadge.dataset.tone=boot?.python?'ok':'warn';
  }
}
function syncShortcutHints(){
  const finderKey=getKeybindingFor('app.quickFinder');
  const finderKbd=$('finder')?.querySelector('kbd');
  if(finderKbd)finderKbd.textContent=finderKey?formatShortcutParts(finderKey).join(' '):'';
  const finderBtn=$('finder');
  if(finderBtn)finderBtn.title='搜索任务、对话、页面与工具'+(finderKey?`　${formatShortcutString(finderKey)}`:'');
  const sidebarKey=getKeybindingFor('app.toggleSidebar');
  const sidebarLabel=formatShortcutString(sidebarKey);
  const compact=document.body.classList.contains('compact');
  if($('collapse'))$('collapse').title=(compact?'展开侧栏':'折叠侧栏')+(sidebarKey?`　${sidebarLabel}`:'');
  by('.expand').forEach(b=>{b.title='展开侧栏'+(sidebarKey?`　${sidebarLabel}`:'')});
  const closeKey=getKeybindingFor('settings.close');
  if($('systemBack'))$('systemBack').title='关闭设置'+(closeKey?` (${formatShortcutString(closeKey)})`:'');
  const tipMap=[
    ['app.openSettings','toSystem','系统设置'],
    ['nav.tasks','toTasks','任务中心'],
    ['nav.dataCenter','toDataCenter','数据中心'],
    ['nav.newTask','modeClassic','新建爬虫'],
    ['nav.aiCollect','modeSmart','新建对话'],
    ['nav.toolbox','toTools','采集工具箱'],
  ];
  for(const [cmd,id,base] of tipMap){
    const btn=$(id);
    if(!btn)continue;
    const k=getKeybindingFor(cmd);
    btn.title=k?`${base}　${formatShortcutString(k)}`:base;
  }
  const aboutDl=$('about')?.querySelector('dl');
  if(aboutDl){
    const featured=['app.quickFinder','app.toggleSidebar','app.openSettings','nav.newTask'];
    const rows=getResolvedKeybindings().filter(r=>featured.includes(r.command));
    aboutDl.replaceChildren(...rows.flatMap(r=>{
      const dt=el('dt',r.label);
      const dd=document.createElement('dd');
      const parts=formatShortcutParts(r.key);
      if(parts.length)dd.append(...parts.map(p=>el('kbd',p)));
      else dd.textContent='未绑定';
      return [dt,dd];
    }));
  }
}
function handleDeviceChange(patch,msg){
  updateDeviceSettings(patch);
  if(msg)toast(msg);
}
function handleConfirmDeleteChange(confirmDelete){
  if(syncingDeleteConfirm)return;
  syncingDeleteConfirm=true;
  try{
    updateDeviceSettings({confirmTaskDelete:confirmDelete});
    const current=getAppSettings();
    if(current.skipDeleteConfirm===confirmDelete){
      const updated=updateAppSettings({...current,skipDeleteConfirm:!confirmDelete});
      void invoke('flow_v2_m1_store',{op:'save_setting',payload:{key:'app_settings',value:updated}}).catch(()=>undefined);
    }
  }finally{
    syncingDeleteConfirm=false;
  }
}
function renderGeneralPanel(){
  if(settingsGroup!=='general'||!$('settingsGeneralRoot'))return;
  if(!generalRoot)generalRoot=createRoot($('settingsGeneralRoot'));
  generalRoot.render(createElement(GeneralSettingsPanel,{
    settings:getDeviceSettings(),
    onChange:handleDeviceChange,
    onCompactChange:compact=>setCompact(compact),
    onConfirmDeleteChange:handleConfirmDeleteChange,
  }));
}
function renderAppearancePanel(){
  if(settingsGroup!=='appearance'||!$('settingsAppearanceRoot'))return;
  if(!appearanceRoot)appearanceRoot=createRoot($('settingsAppearanceRoot'));
  appearanceRoot.render(createElement(AppearanceSettingsPanel,{
    settings:getDeviceSettings(),
    onChange:handleDeviceChange,
  }));
}
function renderKeybindingsPanel(){
  if(settingsGroup!=='keybindings'||!$('settingsKeybindingsRoot'))return;
  if(!keybindingsRoot)keybindingsRoot=createRoot($('settingsKeybindingsRoot'));
  keybindingsRoot.render(createElement(KeybindingsSettingsPanel,{
    rows:getResolvedKeybindings(),
    onSetBinding:(command,key)=>{setCustomKeybinding(command,key);renderKeybindingsPanel();},
    onResetBinding:command=>{resetKeybinding(command);renderKeybindingsPanel();},
    onResetAll:()=>{resetAllKeybindings();toast('已重置全部快捷键');renderKeybindingsPanel();},
  }));
}
function renderModelPanel(){
  if(settingsGroup!=='model'||!$('settingsModelRoot'))return;
  if(!modelRoot)modelRoot=createRoot($('settingsModelRoot'));
  modelRoot.render(createElement(ProviderSettingsPanel,{
    api:modelApi,
    authApi:providerAuthApi,
    jailbreakApi:modelJailbreakApi,
    onToast:(msg,err)=>toast(msg,err),
    onSnapshotChange:snap=>notifyModelsUpdated(snap),
    onCliProvidersChange:list=>notifyCliProvidersUpdated(list),
  }));
}
function renderAboutPanel(){
  if(settingsGroup!=='about'||!$('settingsAboutRoot'))return;
  if(!aboutRoot)aboutRoot=createRoot($('settingsAboutRoot'));
  aboutRoot.render(createElement(AboutSettingsPanel,{
    version:'0.3.0',

    licenseText:$('about')?.querySelector('pre')?.textContent||'',
  }));
}
function renderRuntimePanel(){
  applyRuntimeSettingsRoute(settingsGroup==='runtime',{
    tab:$('settingsRuntimeTab'),
    section:$('settingsRuntimeSection'),
  },runtimePanel,(msg,err)=>toast(msg,err));
}
function renderTrashPanel(){
  if(settingsGroup!=='trash'||!$('settingsTrashRoot'))return;
  if(!trashRoot)trashRoot=createRoot($('settingsTrashRoot'));
  trashRoot.render(createElement(RecycleBinSettingsPanel,{
    invokeHost:invoke,
    onToast:(msg,err)=>toast(msg,err),
  }));
}
function renderRemoteControlPanel(){
  if(settingsGroup!=='env'||!$('settingsRemoteControlRoot'))return;
  if(!remoteRoot)remoteRoot=createRoot($('settingsRemoteControlRoot'));
  remoteRoot.render(createElement(RemoteControlPanel,{
    invokeHost:invoke,
    onToast:(msg,err)=>toast(msg,err),
  }));
}
function renderPrefsPanel(){
  if(!PREFS_GROUPS.has(settingsGroup)||!$('settingsPrefsRoot'))return;
  if(!prefsRoot)prefsRoot=createRoot($('settingsPrefsRoot'));
  const section=settingsGroup==='schedule'?'schedule_notify':settingsGroup;
  prefsRoot.render(createElement(ToolboxAndSettingsView,{
    section,
    settings:getAppSettings(),
    invokeHost:invoke,
    searchRoute:settingsGroup==='extensions'?settingsSearchRoute:null,
    onUpdateSettings:(next,msg)=>{
      const updated=updateAppSettings(next);
      void invoke('flow_v2_m1_store',{op:'save_setting',payload:{key:'app_settings',value:updated}}).catch(()=>undefined);
      renderPrefsPanel();
      toast(msg);
    }
  }));
}
function hydratePrefsOnce(){
  if(prefsHydrated)return;
  prefsHydrated=true;
  void invoke('flow_v2_m1_store',{op:'bootstrap',payload:{}}).then(res=>{
    const saved=res?.settings?.app_settings;
    if(saved&&typeof saved==='object')hydrateAppSettings(saved);
  }).catch(()=>undefined);
}
function unmountInactiveSettingsRoots(){
  if(settingsGroup!=='general')generalRoot?.render(null);
  if(settingsGroup!=='appearance')appearanceRoot?.render(null);
  if(settingsGroup!=='keybindings')keybindingsRoot?.render(null);
  if(settingsGroup!=='model')modelRoot?.render(null);
  if(settingsGroup!=='about')aboutRoot?.render(null);
  if(settingsGroup!=='trash')trashRoot?.render(null);
  if(settingsGroup!=='runtime')runtimePanel?.clear();
  if(!PREFS_GROUPS.has(settingsGroup))prefsRoot?.render(null);
  if(settingsGroup!=='device')systemRoot?.render(null);
  if(settingsGroup!=='env')remoteRoot?.render(null);
}
function showSettingsGroup(group){
  if(typeof cancelPendingSettingsJump==='function')cancelPendingSettingsJump();
  settingsSearchRoute=null;
  settingsGroup=Object.hasOwn(settingsMeta,group)?group:'general';
  const general=settingsGroup==='general',appearance=settingsGroup==='appearance',kb=settingsGroup==='keybindings';
  const model=settingsGroup==='model',device=settingsGroup==='device',env=settingsGroup==='env',trash=settingsGroup==='trash',runtime=settingsGroup==='runtime',about=settingsGroup==='about';
  const prefs=PREFS_GROUPS.has(settingsGroup);
  for(const [key,id] of Object.entries(SETTINGS_TABS)){
    if($(id))$(id).setAttribute('aria-pressed',String(settingsGroup===key));
  }
  if($('settingsGeneralSection'))$('settingsGeneralSection').hidden=!general;
  if($('settingsAppearanceSection'))$('settingsAppearanceSection').hidden=!appearance;
  if($('settingsKeybindingsSection'))$('settingsKeybindingsSection').hidden=!kb;
  $('settingsModelSection').hidden=!model;
  if($('settingsPrefsSection'))$('settingsPrefsSection').hidden=!prefs;
  if($('settingsDeviceSection'))$('settingsDeviceSection').hidden=!device;
  if($('settingsEnvSection'))$('settingsEnvSection').hidden=!env;
  if($('settingsTrashSection'))$('settingsTrashSection').hidden=!trash;
  if($('settingsRuntimeSection'))$('settingsRuntimeSection').hidden=!runtime;
  if($('settingsAboutSection'))$('settingsAboutSection').hidden=!about;
  $('settingsTitle').textContent=settingsMeta[settingsGroup]||settingsMeta.general;
  unmountInactiveSettingsRoots();
  if(general)renderGeneralPanel();
  if(appearance)renderAppearancePanel();
  if(kb)renderKeybindingsPanel();
  if(about)renderAboutPanel();
  if(runtime)renderRuntimePanel();
  if(trash)renderTrashPanel();
  if(env){syncSettingsEnv();renderRemoteControlPanel();}
  if(prefs){
    hydratePrefsOnce();
    renderPrefsPanel();
  }
  if(device){
    if(!systemRoot)systemRoot=createRoot($('systemRoot'));
    systemRoot.render(createElement(SystemTools));
  }
  if(model)renderModelPanel();
}
subscribeDeviceSettings(next=>{
  applyDeviceSettingsToDocument(document,next);
  syncAboutBrandLogo();
  if(settingsOpen){
    if(settingsGroup==='general')renderGeneralPanel();
    if(settingsGroup==='appearance')renderAppearancePanel();
  }
});
subscribeKeybindings(()=>{
  syncShortcutHints();
  if(settingsOpen&&settingsGroup==='keybindings')renderKeybindingsPanel();
});
subscribeAppSettings(next=>{
  if(!syncingDeleteConfirm){
    const wantConfirm=!next.skipDeleteConfirm;
    if(getDeviceSettings().confirmTaskDelete!==wantConfirm){
      syncingDeleteConfirm=true;
      try{updateDeviceSettings({confirmTaskDelete:wantConfirm});}finally{syncingDeleteConfirm=false;}
    }
  }
  if(settingsOpen&&PREFS_GROUPS.has(settingsGroup))renderPrefsPanel();
});
applyDeviceSettingsToDocument(document,getDeviceSettings());
syncAboutBrandLogo();
bindSystemColorSchemeListener();

function navIdForSubView(subView){
  if(subView==='home-templates'||subView==='visual-pick')return 'new';
  if(subView==='ai-collect')return 'toAiCollect';
  if(subView==='tasks'||subView==='monitor'||subView==='runner'||subView==='export')return 'toTasks';
  if(subView==='templates')return 'toTemplates';
  if(subView==='resources')return 'toResources';
  if(subView==='data-center')return 'toDataCenter';
  if(subView==='regex'||subView==='xpath-gate'||subView==='recipes-trace'||subView==='deep-tools')return 'toTools';
    return 'new';
}
function renderFlowWorkbench(){
  if(!flowV2Root)flowV2Root=createRoot($('flowV2Root'));
  flowV2Root.render(createElement(FlowWorkbench,{visible:currentPage==='flowV2',requestedView:flowSubViewReq,invokeHost:invoke,onToast:toast}));
}
function loadSidebarMode(){
  try{return localStorage.getItem(SIDEBAR_MODE_KEY)==='classic'?'classic':'smart';}
  catch{return 'smart';}
}
function saveSidebarMode(mode){
  try{localStorage.setItem(SIDEBAR_MODE_KEY,mode);}catch{}
}
function syncNavActive(){
  const activeSid=getAiSessionsState().activeSessionId;
  for(const id of NAV_IDS){
    const node=$(id);
    if(!node)continue;
    node.classList.toggle('active',activeNavId===id);
  }
  for(const [nav,id] of Object.entries(MODE_TAB_FOR_NAV)){
    $(id)?.classList.toggle('active',activeNavId===nav);
  }
  for(const row of by('#sidebar .side-session-row')){
    row.classList.toggle('active',activeNavId==='toAiCollect'&&activeSid!==null&&row.dataset.sessionId===activeSid);
  }
}
let projectDialogFolderId=null, projectDeleteArmed=false, projectProbeSeq=0;
let projectsCollapsed=false, projectSortMode='default';
let recentCollapsed=false, recentSortMode='default';

// 标题栏中部显示当前路由地址：子视图 → 可点击的面包屑路径；「新建对话」沿用 项目 / 会话标题 的动态地址。
const SUBVIEW_CRUMBS={
  'visual-pick':[{label:'新建爬虫',go:()=>openFlowSubView('home-templates','new')},{label:'可视化点选'}],
  templates:[{label:'模板中心'}],
  tasks:[{label:'任务中心'}],
  monitor:[{label:'任务中心',go:()=>openFlowSubView('tasks','toTasks')},{label:'监控大屏'}],
  runner:[{label:'任务中心',go:()=>openFlowSubView('tasks','toTasks')},{label:'运行控制台'}],
  export:[{label:'任务中心',go:()=>openFlowSubView('tasks','toTasks')},{label:'导出与定时调度'}],
  resources:[{label:'资料速查'}],
  'data-center':[{label:'数据中心'}],
  regex:[{label:'采集工具箱',go:()=>openPage('tools','toTools')},{label:'正则测试'}],
  'xpath-gate':[{label:'采集工具箱',go:()=>openPage('tools','toTools')},{label:'XPath 静态闸门'}],
  'recipes-trace':[{label:'采集工具箱',go:()=>openPage('tools','toTools')},{label:'配方库与因果追踪'}],
  'deep-tools':[{label:'采集工具箱',go:()=>openPage('tools','toTools')},{label:'深度提取引擎'}]
};
function newTaskCrumbSegments(){
  const {topTab,urlSource}=currentNewTaskRoute;
  const goHome=()=>openFlowSubView('home-templates','new');
  const root={label:'新建爬虫',go:goHome};
  if(topTab==='templates')return [root,{label:'模板任务'}];
  if(topTab==='import')return [root,{label:'导入任务'}];
  if(urlSource==='manual')return [root,{label:'自定义采集'}];
  const label=urlSource==='file'?'文件导入':urlSource==='task'?'从任务导入':'批量生成';
  return [root,{label:'自定义采集',go:goHome},{label}];
}
function titlebarCrumbSegments(){
  const root=[{label:'Seitti · 个人采集工作台'}];
  if(currentPage==='tools')return [{label:'采集工具箱'}];
  if(currentPage!=='flowV2')return root;
  if(currentSubView==='home-templates')return newTaskCrumbSegments();
  if(currentSubView!=='ai-collect')return SUBVIEW_CRUMBS[currentSubView]||root;
  const sessions=getAiSessionsState();
  const active=sessions.activeSessionId?sessions.sessions.find(s=>s.id===sessions.activeSessionId):null;
  if(active){
    const folder=active.projectId?getProjectFoldersState().folders.find(f=>f.id===active.projectId):null;
    return [{label:(folder?folder.name+' / ':'')+active.title}];
  }
  const folderState=getProjectFoldersState();
  const activeFolder=folderState.activeFolderId?folderState.folders.find(f=>f.id===folderState.activeFolderId):null;
  return [{label:activeFolder?`${activeFolder.name} / 新建对话`:'新建对话'}];
}
function syncTitlebarCrumb(){
  const crumb=$('titlebarCrumb');
  if(!crumb)return;
  const segments=titlebarCrumbSegments();
  const text=segments.map(s=>s.label).join(' / ');
  const key=segments.map(s=>s.label+(s.go?'*':'')).join('|');
  if(crumb.dataset.crumbKey!==key){
    crumb.dataset.crumbKey=key;
    crumb.textContent='';
    segments.forEach((seg,i)=>{
      if(i>0){
        const sep=document.createElement('span');
        sep.className='titlebar-crumb-sep';
        sep.setAttribute('aria-hidden','true');
        sep.textContent='/';
        crumb.appendChild(sep);
      }
      const last=i===segments.length-1;
      if(seg.go&&!last){
        const link=document.createElement('button');
        link.type='button';
        link.className='titlebar-crumb-link';
        link.textContent=seg.label;
        link.title='前往'+seg.label;
        link.addEventListener('click',e=>{e.preventDefault();e.stopPropagation();seg.go();});
        crumb.appendChild(link);
      }else{
        const current=document.createElement('span');
        current.className='titlebar-crumb-current';
        if(last)current.setAttribute('aria-current','page');
        current.textContent=seg.label;
        crumb.appendChild(current);
      }
    });
  }
  const route=currentPage==='flowV2'?currentSubView:currentPage;
  if(crumb.dataset.route!==route)crumb.dataset.route=route;
  if(crumb.title!==text)crumb.title=text;
}

const HISTORY_LIMIT=60;
const navHistory={entries:[],index:-1,applying:false};
function historyRouteSnapshot(){
  const route={
    page:currentPage,
    subView:currentSubView,
    navId:activeNavId,
    sessionId:getAiSessionsState().activeSessionId,
    projectId:getProjectFoldersState().activeFolderId,
  };
  if(currentPage==='flowV2'&&currentSubView==='home-templates')route.newTaskRoute={...currentNewTaskRoute};
  return route;
}
function historyRouteKey(route){
  const newTask=route.newTaskRoute?route.newTaskRoute.topTab+':'+route.newTaskRoute.urlSource:'';
  return [route.page,route.subView,route.navId||'',route.sessionId||'',route.projectId||'',newTask].join('|');
}
function syncHistoryButtons(){
  const back=$('navBack'),forward=$('navForward');
  if(back){
    const disabled=navHistory.index<=0;
    back.disabled=disabled;
    back.setAttribute('aria-disabled',String(disabled));
  }
  if(forward){
    const disabled=navHistory.index<0||navHistory.index>=navHistory.entries.length-1;
    forward.disabled=disabled;
    forward.setAttribute('aria-disabled',String(disabled));
  }
}
function recordHistory(){
  if(navHistory.applying)return;
  const route=historyRouteSnapshot();
  const key=historyRouteKey(route);
  const current=navHistory.entries[navHistory.index];
  if(current&&historyRouteKey(current)===key)return;
  if(navHistory.index<navHistory.entries.length-1)navHistory.entries.splice(navHistory.index+1);
  navHistory.entries.push(route);
  if(navHistory.entries.length>HISTORY_LIMIT)navHistory.entries.shift();
  navHistory.index=navHistory.entries.length-1;
  syncHistoryButtons();
}
function applyHistoryRoute(route){
  navHistory.applying=true;
  try{
    if(getProjectFoldersState().activeFolderId!==route.projectId)setActiveProjectFolder(route.projectId);
    if(getAiSessionsState().activeSessionId!==route.sessionId){
      if(route.sessionId)selectAiSession(route.sessionId);
      else startNewAiSession();
    }
    currentSubView=route.subView;
    if(route.page==='flowV2'&&route.subView==='home-templates'){
      currentNewTaskRoute=normalizeNewTaskRoute(route.newTaskRoute);
    }
    flowSubViewReq={subView:route.subView,seq:flowSubViewReq.seq+1,...(route.page==='flowV2'&&route.subView==='home-templates'?{newTaskRoute:{...currentNewTaskRoute}}:{})};
    openPage(route.page,route.navId);
  }finally{
    navHistory.applying=false;
  }
  syncHistoryButtons();
}
function navigateHistory(delta){
  const next=navHistory.index+delta;
  if(next<0||next>=navHistory.entries.length)return;
  navHistory.index=next;
  applyHistoryRoute(navHistory.entries[next]);
}
function syncHistorySessionFromStore(){
  if(navHistory.applying)return;
  const entry=navHistory.entries[navHistory.index];
  if(!entry||entry.page!=='flowV2'||entry.subView!=='ai-collect')return;
  const state=getAiSessionsState();
  if(entry.sessionId===null&&state.activeSessionId){
    entry.sessionId=state.activeSessionId;
  }else if(entry.sessionId&&!state.sessions.some(session=>session.id===entry.sessionId)){
    entry.sessionId=state.activeSessionId;
  }
}

function createSidebarSessionRow(session){
  const row=el('div',undefined,'side-session-row');
  row.setAttribute('role','listitem');
  row.dataset.sessionId=session.id;
  const btn=el('button',undefined,'side-session-btn');
  btn.type='button';
  const project=session.projectId?getProjectFoldersState().folders.find(f=>f.id===session.projectId):null;
  btn.title=(session.url?`${session.title}\n${session.url}`:session.title)+(project?`\n项目：${project.name}`:'');
  const title=el('span',session.title,'side-session-title');
  btn.append(title);
  btn.onclick=()=>{
    const folders=getProjectFoldersState().folders;
    const targetFolder=session.projectId&&folders.some(f=>f.id===session.projectId)?session.projectId:null;
    if(getProjectFoldersState().activeFolderId!==targetFolder)setActiveProjectFolder(targetFolder);
    selectAiSession(session.id);
    openFlowSubView('ai-collect','toAiCollect');
  };
  const del=el('button','×','side-session-del');
  del.type='button';
  del.setAttribute('aria-label',`删除会话：${session.title}`);
  del.title='删除会话';
  del.onclick=e=>{
    e.stopPropagation();
    deleteAiSession(session.id);
  };
  row.append(btn,del);
  return row;
}

function syncProjectsHeader(){
  const head=$('projectsHead'),toggle=$('projectsToggle'),list=$('projectFolderList'),sort=$('projectSortToggle');
  if(head)head.dataset.collapsed=String(projectsCollapsed);
  if(toggle){
    toggle.setAttribute('aria-expanded',String(!projectsCollapsed));
    toggle.setAttribute('aria-label',projectsCollapsed?'展开项目':'折叠项目');
  }
  if(list)list.hidden=projectsCollapsed;
  if(sort){
    const byName=projectSortMode==='name';
    sort.setAttribute('aria-pressed',String(byName));
    sort.setAttribute('aria-label',byName?'项目排序：按名称':'项目排序：默认顺序');
    sort.title=byName?'项目排序：按名称（点击恢复默认顺序）':'项目排序：默认顺序（点击按名称排序）';
  }
}
function renderProjectFolders(state=getProjectFoldersState()){
  const list=$('projectFolderList');
  if(!list)return;
  const {folders,activeFolderId}=state;
  const ordered=projectSortMode==='name'?[...folders].sort((a,b)=>a.name.localeCompare(b.name,'zh-Hans-CN')):folders;
  syncProjectsHeader();
  if(ordered.length===0){
    list.replaceChildren();
    list.hidden=true;
    syncNavActive();
    syncTitlebarCrumb();
    return;
  }
  list.hidden=projectsCollapsed;
  const nodes=ordered.map(folder=>{
    const active=activeFolderId===folder.id;
    const group=el('section',undefined,'side-project-group');
    group.setAttribute('role','listitem');
    group.dataset.projectId=folder.id;
    const row=el('div',undefined,'side-project-row'+(active?' active':''));
    row.dataset.projectId=folder.id;
    const main=el('button',undefined,'side-project-main');
    main.type='button';
    main.setAttribute('aria-pressed',String(active));
    const envTitle=folder.pythonPath?`项目 Python：${folder.pythonPath}`:'使用全局默认 Python 环境';
    main.title=`${folder.name}\n${envTitle}`;
    const ico=el('span',undefined,'side-project-ico');ico.setAttribute('aria-hidden','true');ico.innerHTML=icon('folder');
    main.append(ico,el('span',folder.name,'side-project-name'));
    if(folder.pythonPath){
      const env=el('span',shortPythonLabel(folder.pythonPath),'side-project-env custom');
      env.title=envTitle;
      main.append(env);
    }
    main.onclick=()=>{setActiveProjectFolder(active?null:folder.id);recordHistory();};
    const add=el('button',undefined,'side-project-act');
    add.type='button';add.title='在此文件夹新建 AI 采集';add.setAttribute('aria-label',`在「${folder.name}」中新建采集`);add.innerHTML=icon('plus');
    add.onclick=e=>{
      e.stopPropagation();
      setActiveProjectFolder(folder.id);
      startNewAiSession();
      openFlowSubView('ai-collect','toAiCollect');
    };
    const settings=el('button',undefined,'side-project-act');
    settings.type='button';settings.title='项目设置：Python 环境与默认权限';settings.setAttribute('aria-label',`项目设置：${folder.name}`);settings.innerHTML=icon('dots');
    settings.onclick=e=>{
      e.stopPropagation();
      openProjectDialog(folder.id);
    };
    row.append(main,add,settings);
    group.append(row);
    return group;
  });
  list.replaceChildren(...nodes);
  syncNavActive();
  syncTitlebarCrumb();
}

function setProjectPythonStatus(text,state=''){
  const node=$('projectPythonStatus');
  if(!node)return;
  node.textContent=text;
  node.dataset.state=state;
}
function resetProjectDeleteArmed(){
  projectDeleteArmed=false;
  const btn=$('projectDelete');
  if(btn){btn.textContent='删除文件夹';btn.classList.remove('armed');}
}
function openProjectDialog(folderId=null){
  const folder=folderId?getProjectFoldersState().folders.find(f=>f.id===folderId):null;
  projectDialogFolderId=folder?.id??null;
  projectDeleteArmed=false;
  resetProjectDeleteArmed();
  $('projectDialogTitle').textContent=folder?'项目文件夹设置':'新建项目文件夹';
  $('projectNameInput').value=folder?.name??'';
  $('projectPythonInput').value=folder?.pythonPath??'';
  if($('projectPermissionSelect'))$('projectPermissionSelect').value=folder?.permissionMode??'';
  $('projectDelete').hidden=!folder;
  setProjectPythonStatus(folder?.pythonPath?'已指定项目解释器；留空可恢复全局默认环境。':'留空时使用全局默认 Python 环境。');
  const dialog=$('projectDialog');
  if(dialog&&!dialog.open)dialog.showModal();
  setTimeout(()=>$('projectNameInput')?.focus(),0);
}
function closeProjectDialog(){
  const dialog=$('projectDialog');
  if(dialog?.open)dialog.close();
  projectDialogFolderId=null;
  projectDeleteArmed=false;
}
async function probeProjectPython(){
  const path=$('projectPythonInput').value.trim();
  const seq=++projectProbeSeq;
  setProjectPythonStatus(path?'正在检测解释器…':'正在检测全局默认 Python 环境…','pending');
  try{
    const res=await invoke('flow_v2_probe_python',{path:path||null});
    if(seq!==projectProbeSeq)return;
    if(res?.ready){
      const pkgs=['scrapy','playwright','xlsxwriter'].filter(k=>res[k]);
      setProjectPythonStatus(`可用 · Python ${res.version||''}${pkgs.length?` · ${pkgs.join(' / ')}`:''}`,'ok');
    }else{
      setProjectPythonStatus(res?.error||'该 Python 解释器不可用','bad');
    }
  }catch(e){
    if(seq!==projectProbeSeq)return;
    setProjectPythonStatus('检测失败：'+message(e),'bad');
  }
}
function saveProjectDialog(){
  const name=$('projectNameInput')?.value.trim()??'';
  const pythonPath=$('projectPythonInput')?.value.trim()??'';
  const permissionRaw=$('projectPermissionSelect')?.value??'';
  const permissionMode=permissionRaw||null;
  if(!name){setProjectPythonStatus('请填写文件夹名称。','bad');$('projectNameInput')?.focus();return;}
  try{
    if(projectDialogFolderId){
      updateProjectFolder(projectDialogFolderId,{name,pythonPath,permissionMode});
      toast(`已更新项目文件夹「${name}」`);
    }else{
      createProjectFolder(name,pythonPath,permissionMode);
      toast(`已创建项目文件夹「${name}」`);
    }
    closeProjectDialog();
  }catch(e){
    setProjectPythonStatus(message(e),'bad');
  }
}

function createSidebarRecentHead(box){
  const head=el('div',undefined,'side-projects-head side-recent-head');
  const toggle=el('button',undefined,'side-projects-toggle side-recent-toggle');
  toggle.type='button';
  toggle.setAttribute('aria-controls',box.id);
  const label=el('span','最近');
  const chevron=el('span',undefined,'side-projects-chevron');
  chevron.setAttribute('aria-hidden','true');
  chevron.innerHTML=icon('chevron');
  toggle.append(label,chevron);
  const sort=el('button',undefined,'side-mini-btn side-recent-sort');
  sort.type='button';
  sort.innerHTML=icon('sliders');
  sort.onclick=()=>{recentSortMode=recentSortMode==='name'?'default':'name';renderAiSessions();};
  const add=el('button',undefined,'side-mini-btn side-recent-new');
  add.type='button';
  add.innerHTML=icon('plus');
  add.title='新建对话';
  add.setAttribute('aria-label','新建对话');
  add.onclick=()=>{startNewAiSession();openFlowSubView('ai-collect','toAiCollect');};
  head.append(toggle,el('span',undefined,'push'),sort,add);
  const sync=()=>{
    head.dataset.collapsed=String(recentCollapsed);
    toggle.setAttribute('aria-expanded',String(!recentCollapsed));
    toggle.setAttribute('aria-label',recentCollapsed?'展开最近对话':'折叠最近对话');
    box.hidden=recentCollapsed;
    const byName=recentSortMode==='name';
    sort.setAttribute('aria-pressed',String(byName));
    sort.setAttribute('aria-label',byName?'最近排序：按名称':'最近排序：默认顺序');
    sort.title=byName?'最近排序：按名称（点击恢复默认顺序）':'最近排序：默认顺序（按更新时间，点击按名称排序）';
  };
  toggle.onclick=()=>{recentCollapsed=!recentCollapsed;sync();};
  box.hidden=recentCollapsed;
  sync();
  return head;
}
let aiSessionsRenderSig='';
function renderAiSessions(state=getAiSessionsState()){
  const list=$('aiSessionList');
  if(!list)return;
  const sessions=state.sessions.slice().sort(recentSortMode==='name'
    ?(a,b)=>(a.title||'').localeCompare(b.title||'','zh-Hans-CN')
    :(a,b)=>b.updatedAt-a.updatedAt);
  if(sessions.length===0){
    const emptySig='empty';
    if(aiSessionsRenderSig!==emptySig){
      aiSessionsRenderSig=emptySig;
      list.replaceChildren();
      list.hidden=true;
    }
    syncNavActive();
    syncTitlebarCrumb();
    return;
  }
  const folders=getProjectFoldersState().folders;
  const folderNameById=new Map(folders.map(f=>[f.id,f.name]));
  const nextSig=`${recentSortMode}|${recentCollapsed}|${state.activeSessionId??''}|`+sessions.map(s=>`${s.id}\0${s.title}\0${s.url}\0${s.projectId??''}\0${s.projectId?(folderNameById.get(s.projectId)??''):''}`).join('\x1e');
  if(nextSig===aiSessionsRenderSig){
    syncNavActive();
    syncTitlebarCrumb();
    return;
  }
  aiSessionsRenderSig=nextSig;
  list.hidden=false;
  const box=el('div',undefined,'side-recent-list');
  box.id='recentSessionList';
  box.setAttribute('role','list');
  box.append(...sessions.map(createSidebarSessionRow));
  const head=createSidebarRecentHead(box);
  list.replaceChildren(head,box);
  syncNavActive();
  syncTitlebarCrumb();
}
function setSidebarMode(mode){
  sidebarMode=mode==='classic'?'classic':'smart';
  const sidebar=$('sidebar');
  if(sidebar)sidebar.dataset.mode=sidebarMode;
  $('modeSmart')?.setAttribute('aria-selected',String(sidebarMode==='smart'));
  $('modeClassic')?.setAttribute('aria-selected',String(sidebarMode==='classic'));
  if($('smartNavPanel'))$('smartNavPanel').hidden=sidebarMode!=='smart';
  saveSidebarMode(sidebarMode);
}
function openFlowSubView(subView,navId,ordinaryRun,focusTask,newTaskRoute){
  currentSubView=subView;
  if(subView==='home-templates')currentNewTaskRoute=normalizeNewTaskRoute(newTaskRoute);
  flowSubViewReq={subView,seq:flowSubViewReq.seq+1,...(subView==='data-center'&&ordinaryRun?{ordinaryRun}:{}),...(subView==='tasks'&&focusTask?{focusTask}:{}),...(subView==='home-templates'?{newTaskRoute:{...currentNewTaskRoute}}:{})};
  openPage('flowV2',navId||navIdForSubView(subView));
}
function blurFocusedWithin(container){
  const focused=document.activeElement;
  if(focused instanceof HTMLElement&&container?.contains(focused))focused.blur();
}
function openSettings(opener){
  if(settingsOpen){showSettingsGroup(settingsGroup);return;}
  // A shortcut can open settings while a native dialog is up: popups opened before the modal must not stay above it.
  for(const dialog of document.querySelectorAll('dialog[open]'))dialog.close();
  // Dismiss any page-level popover before the modal takes over (t3code's closeOpenPopups()).
  document.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));
  settingsOpener=opener??(document.activeElement instanceof HTMLElement&&document.activeElement!==document.body?document.activeElement:null);
  settingsOpen=true;
  clearTimeout(settingsCloseTimer);settingsCloseTimer=0;
  const modal=$('systemModal'),popup=$('system');
  modal.classList.remove('is-closing');
  modal.hidden=false;popup.hidden=false;
  if(settingsInertNodes.length===0){
    settingsInertNodes=[...document.body.children].filter(node=>node!==modal&&node.id!=='toast'&&node.tagName!=='SCRIPT'&&!node.hasAttribute('inert'));
    for(const node of settingsInertNodes){node.setAttribute('inert','');node.setAttribute('aria-hidden','true');}
  }
  showSettingsGroup(settingsGroup);
  popup.focus({preventScroll:true});
}
function closeSettings(reason='dismiss'){
  if(typeof cancelPendingSettingsJump==='function')cancelPendingSettingsJump();
  settingsSearchRoute=null;
  if(!settingsOpen)return;
  const modal=$('systemModal'),popup=$('system');
  // Closing unmounts a focused field without its blur event; blur first so commit-on-blur rows save.
  blurFocusedWithin(popup);
  settingsOpen=false;
  const finish=()=>{
    if(settingsOpen)return;
    settingsCloseTimer=0;
    modal.classList.remove('is-closing');
    modal.hidden=true;popup.hidden=true;
    for(const node of settingsInertNodes){node.removeAttribute('inert');node.removeAttribute('aria-hidden');}
    settingsInertNodes=[];
    generalRoot?.render(null);appearanceRoot?.render(null);keybindingsRoot?.render(null);
    modelRoot?.render(null);aboutRoot?.render(null);trashRoot?.render(null);prefsRoot?.render(null);systemRoot?.render(null);remoteRoot?.render(null);runtimePanel?.dispose();
    const opener=settingsOpener;settingsOpener=null;
    // Pointer dismissals do not restore focus, so no stray focus ring is painted on the opener.
    if(reason!=='backdrop'&&opener?.isConnected&&opener!==document.body){try{opener.focus({preventScroll:true});}catch{}}
  };
  const reduceMotion=typeof window.matchMedia==='function'&&window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if(typeof window.matchMedia!=='function'||reduceMotion){finish();return;}
  modal.classList.add('is-closing');
  clearTimeout(settingsCloseTimer);
  settingsCloseTimer=setTimeout(finish,160);
}
function syncSidebarForSubView(sv){
  if(sv==='visual-pick'){
    if(compactBeforeVisualPick===null){
      compactBeforeVisualPick=document.body.classList.contains('compact');
      if(!compactBeforeVisualPick)setCompact(true);
    }
    return;
  }
  if(compactBeforeVisualPick!==null){
    const restore=compactBeforeVisualPick;
    compactBeforeVisualPick=null;
    if(!restore)setCompact(false);
  }
}
function openPage(page,navOverride){
  if(page==='system'){openSettings();return;}
  currentPage=page;
  activeNavId=navOverride||(page==='tools'?'toTools':navIdForSubView(currentSubView));
  $('workflow').hidden=page!=='flowV2';
  $('flowV2').hidden=page!=='flowV2';
  $('tools').hidden=page!=='tools';
  if(page==='tools'){
    syncSidebarForSubView('');
  }else if(page==='flowV2'){
    if(currentSubView==='ai-collect'){
      setSidebarMode('smart');
    }else if(currentSubView==='visual-pick'||CLASSIC_SUBVIEWS.has(currentSubView)){
      setSidebarMode('classic');
    }
    syncSidebarForSubView(currentSubView);
  }
  syncNavActive();
  syncTitlebarCrumb();
  renderFlowWorkbench();
  recordHistory();
}

window.addEventListener('opensilk:flow-subview-changed',e=>{
  const sv=e?.detail?.subView;
  if(typeof sv!=='string'||currentPage!=='flowV2')return;
  currentSubView=sv;
  if(sv==='home-templates')currentNewTaskRoute=normalizeNewTaskRoute(e?.detail?.newTaskRoute);
  const nav=navIdForSubView(sv);
  activeNavId=nav;
  if(sv==='ai-collect'){
    setSidebarMode('smart');
  }else if(sv==='visual-pick'||CLASSIC_SUBVIEWS.has(sv)){
    setSidebarMode('classic');
  }
  syncSidebarForSubView(sv);
  syncNavActive();
  syncTitlebarCrumb();
  recordHistory();
});
window.addEventListener('opensilk:open-global-settings',()=>openSettings());
window.addEventListener('opensilk:open-model-settings',()=>{settingsGroup='model';openSettings();});

// t3code AppRouteModal: a press that starts on the backdrop only dismisses when its click also lands there
// (dragging from the backdrop into the popup must not close it).
const settingsViewportEl=$('settingsViewport');
settingsViewportEl?.addEventListener('pointerdown',e=>{settingsBackdropPress=e.target===settingsViewportEl;});
settingsViewportEl?.addEventListener('pointerup',e=>{if(e.target!==settingsViewportEl)settingsBackdropPress=false;});
settingsViewportEl?.addEventListener('click',e=>{
  const dismiss=settingsBackdropPress&&e.target===settingsViewportEl;
  settingsBackdropPress=false;
  if(dismiss)closeSettings('backdrop');
});

// Usage modal: centered, spacious allowance cards read from local CLI/app logins.
const usageModal=$('usageModal');
let usageModalSeq=0;
let usagePollTimer=0;
let lastUsageViewKey='';
function cancelUsagePoll(){
  if(usagePollTimer){clearTimeout(usagePollTimer);usagePollTimer=0;}
}
function scheduleUsagePoll(seq,left){
  cancelUsagePoll();
  if(left<=0)return;
  usagePollTimer=setTimeout(()=>{
    usagePollTimer=0;
    if(seq!==usageModalSeq||!usageModal||usageModal.hidden)return;
    void loadUsageModal(false,{silent:true,pollLeft:left-1});
  },1200);
}
function closeUsageModal(returnFocus=true){
  if(!usageModal||usageModal.hidden)return;
  usageModalSeq+=1;
  cancelUsagePoll();
  lastUsageViewKey='';
  usageModal.hidden=true;
  $('toUsage')?.setAttribute('aria-expanded','false');
  const refreshBtn=$('usageModalRefresh');
  if(refreshBtn){refreshBtn.disabled=false;refreshBtn.textContent='刷新';}
  if(returnFocus)$('toUsage')?.focus();
}
async function loadUsageModal(refresh=false,options={}){
  const silent=!!options.silent;
  const pollLeft=options.pollLeft??10;
  cancelUsagePoll();
  const body=$('usageModalBody');
  if(!usageModal||!body)return;
  const seq=++usageModalSeq;
  const refreshBtn=$('usageModalRefresh');
  const keepContent=!!body.querySelector('.panel-quota');
  const prevScroll=body.scrollTop;
  if(!silent){
    if(refreshBtn){refreshBtn.disabled=true;refreshBtn.textContent='刷新中…';}
    if(!keepContent)body.replaceChildren(el('p','读取中…','usage-modal-loading'));
  }
  try{
    const quotas=await invoke('flow_v2_usage_quotas',{refresh});
    if(seq!==usageModalSeq||usageModal.hidden)return;
    if(quotas?.refreshing)scheduleUsagePoll(seq,pollLeft);
    if(!hasQuotaPayload(quotas)){
      if(!silent||!keepContent){
        body.replaceChildren(el('p','尚未检测到已登录的套餐账号。请登录 Codex / Gemini / Claude / 豆包等客户端后刷新。','usage-modal-empty'));
        lastUsageViewKey='';
      }
    }else{
      const viewKey=JSON.stringify({data:quotas.data,errors:quotas.errors});
      if(!silent||viewKey!==lastUsageViewKey){
        body.replaceChildren(buildQuotaPanel(quotas));
        body.scrollTop=prevScroll;
        lastUsageViewKey=viewKey;
      }
    }
  }catch(error){
    if(seq!==usageModalSeq||usageModal.hidden)return;
    if(silent)return;
    body.replaceChildren(el('p',`读取失败：${message(error)}`,'usage-modal-empty'));
  }finally{
    if(!silent&&seq===usageModalSeq&&refreshBtn){refreshBtn.disabled=false;refreshBtn.textContent='刷新';}
  }
}
function openUsageModal(){
  if(!usageModal)return;
  lastUsageViewKey='';
  usageModal.hidden=false;
  $('toUsage')?.setAttribute('aria-expanded','true');
  $('usageModalPopup')?.focus();
  const body=$('usageModalBody');
  body?.replaceChildren(el('p','读取中…','usage-modal-loading'));
  void loadUsageModal(false);
}
$('usageModalBackdrop')?.addEventListener('click',()=>closeUsageModal());
$('usageModalClose')?.addEventListener('click',()=>closeUsageModal());
$('usageModalRefresh')?.addEventListener('click',()=>{void loadUsageModal(true);});
document.addEventListener('keydown',e=>{
  if(e.key!=='Escape')return;
  if(usageModal&&!usageModal.hidden){
    e.preventDefault();e.stopPropagation();
    closeUsageModal();
  }
},true);

bind('modeSmart',()=>{startNewAiSession();openFlowSubView('ai-collect','toAiCollect');});
bind('modeClassic',()=>openFlowSubView('home-templates','new'));
bind('toTasks',()=>openFlowSubView('tasks','toTasks'));
bind('toTemplates',()=>openFlowSubView('templates','toTemplates'));
bind('toResources',()=>openFlowSubView('resources','toResources'));
bind('toDataCenter',()=>openFlowSubView('data-center','toDataCenter'));
bind('toTools',()=>openPage('tools','toTools'));
bind('toSystem',e=>openSettings(e?.currentTarget));
bind('toUsage',()=>openUsageModal());
bind('systemBack',e=>closeSettings(e?.detail===0?'keyboard':'pointer'));
bind('settingsGeneralTab',()=>showSettingsGroup('general'));
bind('settingsAppearanceTab',()=>showSettingsGroup('appearance'));
bind('settingsKeybindingsTab',()=>showSettingsGroup('keybindings'));
bind('settingsModelTab',()=>showSettingsGroup('model'));
bind('settingsWorkbenchTab',()=>showSettingsGroup('prefs'));
bind('settingsProxyTab',()=>showSettingsGroup('proxies'));
bind('settingsScheduleTab',()=>showSettingsGroup('schedule'));
bind('settingsExtTab',()=>showSettingsGroup('extensions'));
bind('settingsDeviceTab',()=>showSettingsGroup('device'));
bind('settingsEnvTab',()=>showSettingsGroup('env'));
bind('settingsTrashTab',()=>showSettingsGroup('trash'));
bind('settingsRuntimeTab',()=>showSettingsGroup('runtime'));
bind('settingsAboutTab',()=>showSettingsGroup('about'));
bind('settingsCopyWorkspace',()=>{
  const text=$('settingsWorkspacePath')?.textContent||'';
  if(text&&navigator.clipboard)void navigator.clipboard.writeText(text).then(()=>toast('已复制工作区路径')).catch(()=>undefined);
});
bind('settingsCopyPython',()=>{
  const text=$('settingsPythonPath')?.textContent||'';
  if(text&&navigator.clipboard)void navigator.clipboard.writeText(text).then(()=>toast('已复制 Python 路径')).catch(()=>undefined);
});

const settingsSearchInput=$('settingsRailSearch'),settingsSearchResults=$('settingsSearchResults'),settingsSearchClear=$('settingsSearchClear'),settingsSearchKbd=$('settingsSearchKbd');
let settingsSearchIndex=0;
function clearSettingsSearch(){
  if(typeof cancelPendingSettingsJump==='function')cancelPendingSettingsJump();
  settingsSearchRoute=null;
  if(settingsSearchInput)settingsSearchInput.value='';
  if(settingsSearchClear)settingsSearchClear.hidden=true;
  if(settingsSearchKbd)settingsSearchKbd.hidden=false;
  if(settingsSearchResults){settingsSearchResults.hidden=true;settingsSearchResults.replaceChildren();}
  const groups=document.querySelector('#system .settings-groups');
  if(groups)groups.hidden=false;
  settingsSearchIndex=0;
}
let settingsSearchRoute=null,settingsSearchRouteSeq=0;
const SETTINGS_SEARCH_EXTENSION_TABS=new Set(['market','manual','knowledge','online']);
function makeSettingsSearchRoute(route){
  if(!route||route.kind!=='extensions-tab'||!SETTINGS_SEARCH_EXTENSION_TABS.has(route.tab))return null;
  return {kind:'extensions-tab',tab:route.tab,seq:++settingsSearchRouteSeq};
}
const SETTINGS_SEARCH_HOST_IDS={
  general:'settingsGeneralSection',appearance:'settingsAppearanceSection',keybindings:'settingsKeybindingsSection',
  model:'settingsModelSection',prefs:'settingsPrefsSection',proxies:'settingsPrefsSection',
  schedule:'settingsPrefsSection',extensions:'settingsPrefsSection',env:'settingsEnvSection',
  trash:'settingsTrashSection',runtime:'settingsRuntimeSection',device:'settingsDeviceSection',about:'settingsAboutSection',
};
const SETTINGS_SEARCH_JUMP_TIMEOUT_MS=1500;
const SETTINGS_SEARCH_JUMP_RETRY_MS=50;
let settingsJumpSession=null,settingsPulseTimer=0,settingsPulseNode=null;
function isSettingsSearchNodeVisible(node){
  if(!node||!node.isConnected)return false;
  const getStyle=typeof window!=='undefined'&&typeof window.getComputedStyle==='function'
    ?el=>{try{return window.getComputedStyle(el);}catch{return null;}}
    :null;
  for(let cur=node;cur;cur=cur.parentElement){
    if(cur.hasAttribute('hidden'))return false;
    if(getStyle&&cur.nodeType===1){
      const style=getStyle(cur);
      if(style&&(style.display==='none'||style.visibility==='hidden'||style.visibility==='collapse'))return false;
    }
  }
  return true;
}
function settingsSearchHostFor(section){
  const hostId=SETTINGS_SEARCH_HOST_IDS[section];
  return hostId?document.getElementById(hostId):null;
}
function settingsSearchModalVisible(){
  const modal=document.getElementById('systemModal'),popup=document.getElementById('system');
  return !(modal&&modal.hidden)&&!(popup&&popup.hidden);
}
function settingsSearchRouteVisible(section){
  if(!settingsSearchModalVisible())return false;
  const host=settingsSearchHostFor(section);
  return !host||isSettingsSearchNodeVisible(host);
}
function findSettingsSearchTarget(section,targetId){
  if(!targetId||!settingsSearchRouteVisible(section))return null;
  const host=settingsSearchHostFor(section),popup=document.getElementById('system');
  const node=document.getElementById(targetId);
  if(!node||!isSettingsSearchNodeVisible(node))return null;
  if(host){if(!host.contains(node))return null;}
  else if(popup&&!popup.contains(node))return null;
  return node;
}
function cleanupSettingsJumpSession(session){
  if(session.timer){clearTimeout(session.timer);session.timer=0;}
  if(session.observer){session.observer.disconnect();session.observer=null;}
  if(session.onUserInput){
    document.removeEventListener('pointerdown',session.onUserInput,true);
    document.removeEventListener('keydown',session.onUserInput,true);
    session.onUserInput=null;
  }
}
function clearSettingsSearchPulse(){
  if(settingsPulseTimer){clearTimeout(settingsPulseTimer);settingsPulseTimer=0;}
  if(settingsPulseNode){settingsPulseNode.classList.remove('settings-search-target-pulse');settingsPulseNode=null;}
}
function cancelPendingSettingsJump(){
  const session=settingsJumpSession;
  if(!session)return;
  settingsJumpSession=null;
  session.cancelled=true;
  cleanupSettingsJumpSession(session);
}
function focusSettingsSearchFallback(section){
  if(!settingsSearchRouteVisible(section))return;
  const title=document.getElementById('settingsTitle'),popup=document.getElementById('system');
  const fallback=title&&isSettingsSearchNodeVisible(title)?title:(popup&&isSettingsSearchNodeVisible(popup)?popup:null);
  if(fallback&&typeof fallback.focus==='function'){
    try{fallback.focus({preventScroll:true});}catch{try{fallback.focus();}catch{}}
  }
}
function focusSettingsSearchNode(node){
  clearSettingsSearchPulse();
  try{node.scrollIntoView({block:'center'});}catch{}
  try{node.focus({preventScroll:true});}catch{try{node.focus();}catch{}}
  node.classList.remove('settings-search-target-pulse');
  void node.offsetWidth;
  node.classList.add('settings-search-target-pulse');
  settingsPulseNode=node;
  settingsPulseTimer=setTimeout(()=>{node.classList.remove('settings-search-target-pulse');if(settingsPulseNode===node)settingsPulseNode=null;settingsPulseTimer=0;},1400);
}
function jumpToSettingsSearchItem(item){
  if(!item||!item.section)return;
  cancelPendingSettingsJump();
  clearSettingsSearch();
  clearSettingsSearchPulse();
  showSettingsGroup(item.section);
  if(item.route&&item.section==='extensions'){
    const route=makeSettingsSearchRoute(item.route);
    if(route){
      settingsSearchRoute=route;
      if(typeof renderPrefsPanel==='function')renderPrefsPanel();
    }
  }
  if(!item.targetId)return;
  const targetId=item.targetId,fallbackTargetId=item.fallbackTargetId||'',section=item.section;
  const fallbackTargetIds=Array.isArray(item.fallbackTargetIds)?item.fallbackTargetIds:[];
  const session={cancelled:false,timer:0,observer:null,onUserInput:null,done:false};
  settingsJumpSession=session;
  const deadline=Date.now()+SETTINGS_SEARCH_JUMP_TIMEOUT_MS;
  const finish=node=>{
    if(session.done||session.cancelled||settingsJumpSession!==session)return;
    session.done=true;
    settingsJumpSession=null;
    cleanupSettingsJumpSession(session);
    if(node)focusSettingsSearchNode(node);
    else focusSettingsSearchFallback(section);
  };
  const findDeadlineFallback=()=>{
    const candidates=[fallbackTargetId,...fallbackTargetIds];
    for(const candidate of candidates){
      if(!candidate)continue;
      const parentNode=findSettingsSearchTarget(section,candidate);
      if(parentNode)return parentNode;
    }
    return null;
  };
  const tick=()=>{
    if(session.timer){clearTimeout(session.timer);session.timer=0;}
    if(session.done||session.cancelled||settingsJumpSession!==session)return;
    if(!settingsSearchRouteVisible(section)){
      settingsJumpSession=null;session.done=true;cleanupSettingsJumpSession(session);return;
    }
    const node=findSettingsSearchTarget(section,targetId);
    if(node){finish(node);return;}
    const remaining=deadline-Date.now();
    if(remaining<=0){finish(findDeadlineFallback());return;}
    session.timer=setTimeout(tick,Math.min(SETTINGS_SEARCH_JUMP_RETRY_MS,remaining));
  };
  session.onUserInput=e=>{
    if(e.type==='keydown'&&(e.key==='Shift'||e.key==='Control'||e.key==='Alt'||e.key==='Meta'))return;
    cancelPendingSettingsJump();
  };
  document.addEventListener('pointerdown',session.onUserInput,true);
  document.addEventListener('keydown',session.onUserInput,true);
  if(typeof MutationObserver==='function'){
    const host=settingsSearchHostFor(section)||document.getElementById('system')||document.body;
    if(host){
      session.observer=new MutationObserver(()=>{
        if(session.done||session.cancelled||settingsJumpSession!==session)return;
        if(!settingsSearchRouteVisible(section)){
          settingsJumpSession=null;session.done=true;cleanupSettingsJumpSession(session);return;
        }
        const node=findSettingsSearchTarget(section,targetId);
        if(node)finish(node);
      });
      session.observer.observe(host,{childList:true,subtree:true,attributes:true,attributeFilter:['hidden','class','aria-label']});
    }
  }
  tick();
}
function updateSettingsSearchSelection(nextIdx){
  if(!settingsSearchResults)return;
  const items=by('button',settingsSearchResults);
  if(!items.length){settingsSearchIndex=0;return;}
  settingsSearchIndex=(nextIdx+items.length)%items.length;
  items.forEach((b,i)=>{b.setAttribute('aria-selected',String(i===settingsSearchIndex));b.classList.toggle('active',i===settingsSearchIndex);});
  items[settingsSearchIndex].scrollIntoView({block:'nearest'});
}
function renderSettingsSearch(){
  if(!settingsSearchInput||!settingsSearchResults)return;
  const q=String(settingsSearchInput.value||'').trim();
  if(settingsSearchClear)settingsSearchClear.hidden=!q;
  if(settingsSearchKbd)settingsSearchKbd.hidden=Boolean(q);
  const groups=document.querySelector('#system .settings-groups');
  if(!q){
    settingsSearchResults.hidden=true;
    settingsSearchResults.replaceChildren();
    if(groups)groups.hidden=false;
    return;
  }
  if(groups)groups.hidden=true;
  const found=searchSettingsIndex(q);
  settingsSearchResults.hidden=false;
  if(!found.length){
    settingsSearchResults.replaceChildren(el('p','未找到匹配的设置项','settings-search-empty'));
    settingsSearchIndex=0;
    return;
  }
  const nodes=found.map((item,idx)=>{
    const btn=el('button',undefined,'settings-search-item');
    btn.type='button';
    btn.setAttribute('role','option');
    btn.dataset.searchSection=item.section;
    if(item.targetId)btn.dataset.searchTarget=item.targetId;
    btn.append(el('span',item.title,'settings-search-item-title'),el('small',item.sectionLabel,'settings-search-item-sec'));
    btn.onclick=()=>jumpToSettingsSearchItem(item);
    btn.onpointermove=()=>{if(settingsSearchIndex!==idx)updateSettingsSearchSelection(idx);};
    return btn;
  });
  settingsSearchResults.replaceChildren(...nodes);
  updateSettingsSearchSelection(0);
}
if(settingsSearchInput){
  settingsSearchInput.addEventListener('input',renderSettingsSearch);
  settingsSearchInput.addEventListener('keydown',e=>{
    if(e.isComposing)return;
    if(e.key==='ArrowDown'){e.preventDefault();updateSettingsSearchSelection(settingsSearchIndex+1);}
    else if(e.key==='ArrowUp'){e.preventDefault();updateSettingsSearchSelection(settingsSearchIndex-1);}
    else if(e.key==='Enter'){
      e.preventDefault();
      const items=by('button',settingsSearchResults);
      items[settingsSearchIndex]?.click();
    }else if(e.key==='Escape'){
      if(settingsSearchInput.value){e.preventDefault();e.stopPropagation();clearSettingsSearch();}
    }
  });
}
if(settingsSearchClear)settingsSearchClear.onclick=()=>{clearSettingsSearch();settingsSearchInput?.focus();};

const converters={
  'JSON · 格式化':prettyJSON,
  'JSON · 压缩':s=>prettyJSON(s,true),
  'JSON 数组 → JSONL':jsonArrayToLines,
  'JSONL → JSON 数组':jsonLinesToArray,
  'URL · 编码':s=>encodeURIComponent(s),
  'URL · 解码':s=>decodeURIComponent(s),
  'URL · 参数拆分':s=>JSON.stringify([...new URL(s).searchParams.entries()],null,2),
  'Base64 · UTF-8 编码':s=>{const bytes=new TextEncoder().encode(s);let str='';for(let i=0;i<bytes.length;i+=4096)str+=String.fromCharCode(...bytes.subarray(i,i+4096));return btoa(str)},
  'Base64 · UTF-8 解码':s=>new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(atob(s),c=>c.charCodeAt(0))),
  '文本 · 去重并移除空行':s=>[...new Set(s.split(/\r?\n/).filter(x=>x.trim()))].join('\n'),
  'Unix 时间 → ISO 8601':s=>new Date(unixMillis(s)).toISOString(),
  '日期 → 毫秒时间戳':s=>String(dateMillis(s))
};
const toolbox=mountToolbox({converters});

// Sidebar layout & resize
const rail=$('sidebar'),grip=$('grip');
function setCompact(value){
  document.body.classList.toggle('compact',value);
  const toggle=$('collapse'),label=value?'展开侧栏':'折叠侧栏';
  toggle.setAttribute('aria-expanded',String(!value));
  toggle.setAttribute('aria-label',label);
  const k=getKeybindingFor('app.toggleSidebar');
  toggle.title=label+(k?`　${formatShortcutString(k)}`:'');
  railWidth();
}
function railWidth(){
  const hi=Math.min(324,Math.max(194,innerWidth-806));
  grip.setAttribute('aria-valuemin','194');
  grip.setAttribute('aria-valuemax',String(hi));
  grip.setAttribute('aria-valuenow',String(rail.offsetWidth||194));
  return hi;
}
function resizeRail(width){
  document.body.style.setProperty('--rail',Math.max(194,Math.min(railWidth(),width))+'px');
  railWidth();
}
grip.onpointerdown=e=>{if(e.button!==0)return;grip.setPointerCapture(e.pointerId);grip.classList.add('drag')};
grip.onpointermove=e=>{if(grip.hasPointerCapture(e.pointerId))resizeRail(e.clientX)};
grip.onlostpointercapture=()=>grip.classList.remove('drag');
grip.ondblclick=()=>{document.body.style.removeProperty('--rail');railWidth()};
grip.onkeydown=e=>{
  if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();resizeRail(rail.offsetWidth+(e.key==='ArrowLeft'?-12:12))}
  else if(e.key==='Home')grip.ondblclick();
};
window.addEventListener('resize',railWidth);
railWidth();
$('collapse').onclick=()=>setCompact(!document.body.classList.contains('compact'));
by('.expand').forEach(b=>{b.onclick=()=>setCompact(false)});

function syncAboutBrandLogo(){
  const logo=$('aboutBrandLogo');
  if(!logo)return;
  logo.src=document.documentElement.dataset.resolvedAppearance==='light'?'./seitti-logo-black.svg':'./seitti-logo-white.svg';
}
function showInfo(){
  $('workspacePath').textContent=boot?.root||'未定位';
  $('pythonPath').textContent=boot?.python||'请将 CC_SCRAPY_PYTHON 设为 python.exe 完整路径';
  syncAboutBrandLogo();
  $('about').showModal();
}
$('dismissAbout')?.addEventListener('click',()=>$('about').close());
$('newProjectFolder')?.addEventListener('click',()=>openProjectDialog(null));
$('projectDialogClose')?.addEventListener('click',closeProjectDialog);
$('projectCancel')?.addEventListener('click',closeProjectDialog);
$('projectSave')?.addEventListener('click',saveProjectDialog);
$('projectPickPython')?.addEventListener('click',async()=>{
  try{
    const picked=await invoke('flow_v2_pick_python');
    if(!picked)return;
    if($('projectPythonInput'))$('projectPythonInput').value=picked;
    await probeProjectPython();
  }catch(e){setProjectPythonStatus('选择失败：'+message(e),'bad');}
});
$('projectProbePython')?.addEventListener('click',()=>{void probeProjectPython();});
$('projectUseDefaultPython')?.addEventListener('click',()=>{
  if($('projectPythonInput'))$('projectPythonInput').value='';
  projectProbeSeq++;
  setProjectPythonStatus('已恢复全局默认 Python 环境。');
});
$('projectDelete')?.addEventListener('click',()=>{
  if(!projectDialogFolderId)return;
  if(!projectDeleteArmed){
    projectDeleteArmed=true;
    const btn=$('projectDelete');
    if(btn){btn.textContent='再次点击确认删除';btn.classList.add('armed');}
    return;
  }
  const target=projectDialogFolderId;
  const folder=getProjectFoldersState().folders.find(f=>f.id===target);
  unassignProjectSessions(target);
  deleteProjectFolder(target);
  closeProjectDialog();
  toast(`已删除项目文件夹「${folder?.name||''}」，其中会话已移至未归类`);
});
$('projectDialog')?.addEventListener('click',e=>{
  const d=$('projectDialog');if(!d)return;
  const r=d.getBoundingClientRect();
  if(e.target===d&&(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom))d.close();
});
$('projectDialog')?.addEventListener('close',()=>{
  projectDialogFolderId=null;
  projectDeleteArmed=false;
});
$('projectNameInput')?.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();saveProjectDialog();}});
$('projectPythonInput')?.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();void probeProjectPython();}});
$('projectsToggle')?.addEventListener('click',()=>{projectsCollapsed=!projectsCollapsed;syncProjectsHeader();});
$('projectSortToggle')?.addEventListener('click',()=>{projectSortMode=projectSortMode==='name'?'default':'name';renderProjectFolders();});
subscribeProjectFolders(state=>{
  renderProjectFolders(state);
  renderAiSessions();
});
renderProjectFolders(getProjectFoldersState());
subscribeAiSessions(state=>{syncHistorySessionFromStore();renderAiSessions(state);});
renderAiSessions(getAiSessionsState());

syncHistoryButtons();
$('navBack')?.addEventListener('click',()=>navigateHistory(-1));
$('navForward')?.addEventListener('click',()=>navigateHistory(1));

// Ctrl+K Quick Finder — Antigravity-style scoped search over sessions, pages and tools.
const palette=$('palette'),query=$('query'),matches=$('matches'),pinTarget=$('palettePin'),paletteScope=$('paletteScope');
const taskFinder=createTaskFinder(invoke,id=>openFlowSubView('tasks','toTasks',undefined,id),()=>{if(palette.open)findMatches(true)});
function queryTasks(){taskFinder.search(query.value,paletteScope?.value||'all',[...paletteState.pinned,...paletteState.recent])}
palette.addEventListener('close',()=>taskFinder.reset());
const toolEntries=toolboxCommands().map(({id,label,keys,mode,action})=>({id:'tool:'+id,kind:'tool',label,keys,
  detail:'采集工具箱',ico:'box',open:()=>{openPage('tools','toTools');toolbox.select(mode,action);return true}}));
toolEntries.push(...[
  {id:'xpath-gate',label:'XPath 静态闸门',keys:'xpath 选择器 路径 稳定性 静态检查'},
  {id:'regex',label:'正则测试器',keys:'正则 正则表达式 regex regexp 匹配 高亮 替换'}
].map(({id,label,keys})=>({id:'tool:'+id,kind:'tool',label,keys,detail:'采集工具箱',ico:'box',
  open:()=>{openFlowSubView(id,'toTools');return true}})));
const pageKeywords={modeClassic:'新建爬虫 自定义 采集 home',modeSmart:'新建对话 AI 对话 智能 采集 agent',
  toTasks:'任务 中心 监控 调度 运行器 定时 tasks runner schedule export',
  toTemplates:'模板 模板中心 新建模板 存为模板 收藏 复用 template templates',
  toResources:'资料速查 资料 文档 Markdown 正文 搜索 参考库',
  toDataCenter:'数据 中心 仓库 SQLite 质量 语料 data center sqlite',
  toTools:'工具箱 正则 XPath JSON cURL curl URL toolbox 转换',toSystem:'设置 偏好 模型 API 环境 settings model'};
let selectedMatch=0,paletteState={pinned:[],recent:[]},paletteStorage='';
function preparePaletteState(){
  if(paletteStorage||!boot?.root)return;
  let namespace=0x811c9dc5;
  for(const char of boot.root)namespace=Math.imul(namespace^char.charCodeAt(0),0x01000193);
  paletteStorage='cc-scrapy:finder:v1:'+(namespace>>>0).toString(36);
  try{paletteState=restorePalette(localStorage.getItem(paletteStorage))}catch{}
}
function savePaletteState(){try{if(paletteStorage)localStorage.setItem(paletteStorage,JSON.stringify(paletteState))}catch{}}
function notePaletteVisit(id){preparePaletteState();paletteState=visitEntry(paletteState,id);savePaletteState()}
function refreshPin(){
  const id=by('button',matches)[selectedMatch]?.dataset.finderId, pinned=!!id&&paletteState.pinned.includes(id);
  pinTarget.disabled=!id;
  pinTarget.setAttribute('aria-pressed',String(pinned));
  pinTarget.setAttribute('aria-label',pinned?'取消固定当前项':'固定当前项');
  pinTarget.title=(pinned?'取消固定':'固定此项')+' · Alt+P';
  pinTarget.textContent=pinned?'★':'☆';
}
function selectMatch(index){
  const items=by('button',matches);
  if(!items.length){selectedMatch=0;query.removeAttribute('aria-activedescendant');refreshPin();return}
  selectedMatch=(index+items.length)%items.length;
  items.forEach((b,i)=>{b.classList.toggle('picked',i===selectedMatch);b.setAttribute('aria-selected',String(i===selectedMatch))});
  query.setAttribute('aria-activedescendant',items[selectedMatch].id);
  items[selectedMatch].scrollIntoView({block:'nearest'});
  refreshPin();
}
function sessionFinderEntries(){
  const folders=getProjectFoldersState().folders;
  return getAiSessionsState().sessions.map(session=>{
    const project=session.projectId?folders.find(folder=>folder.id===session.projectId):null;
    return {
      id:'session:'+session.id,
      kind:'session',
      label:session.title,
      detail:project?project.name:'',
      keys:`${session.title} ${project?.name||''} ${session.url}`,
      ico:'chat',
      time:formatSessionRelativeTime(session.updatedAt),
      open:()=>{
        const currentFolders=getProjectFoldersState().folders;
        const targetFolder=session.projectId&&currentFolders.some(folder=>folder.id===session.projectId)?session.projectId:null;
        if(getProjectFoldersState().activeFolderId!==targetFolder)setActiveProjectFolder(targetFolder);
        selectAiSession(session.id);
        openFlowSubView('ai-collect','toAiCollect');
        return true;
      },
    };
  });
}
function syncPaletteScope(){
  if(!paletteScope||!query)return;
  const scope=paletteScope.value||'all';
  query.placeholder=scope==='task'?'搜索任务名称、分组或 ID…':scope==='session'?'搜索会话…':scope==='page'?'搜索页面…':scope==='tool'?'搜索工具…':'搜索任务、会话、页面或工具…';
}
function findMatches(keep=false){
  const previous=keep?by('button',matches)[selectedMatch]?.dataset.finderId:null;
  const labelOf=target=>target.querySelector('.side-mode-label,.t3-dock-label,.side-label')?.textContent.trim()||target.getAttribute('aria-label')||target.title||[...target.childNodes].map(n=>n.textContent.trim()).filter(Boolean).join(' ');
  const fromButton=(id,kind,detail,keys='')=>{
    const t=$(id);
    return {id:kind+':'+id,kind,label:labelOf(t),detail,keys,ico:t.dataset.ico||'file',open:()=>{t.click();return true}};
  };
  const entries=[
    ...taskFinder.rows(),
    ...sessionFinderEntries(),
    ...Object.keys(pageKeywords).map(id=>fromButton(id,'page','页面',pageKeywords[id])),
    ...toolEntries
  ];
  const ranked=visibleEntries(entries,query.value,paletteState,paletteScope?.value||'all');
  const nodes=ranked.map((row,i)=>{
    const button=el('button');
    button.id='choice-'+i;
    button.dataset.finderId=row.id;
    button.dataset.finderKind=row.kind;
    button.setAttribute('role','option');
    button.tabIndex=-1;
    const rowIcon=el('span',undefined,'match-ico');
    rowIcon.setAttribute('aria-hidden','true');
    rowIcon.innerHTML=icon(row.ico||'file');
    button.append(rowIcon,el('span',row.label,'match-label'));
    if(paletteState.pinned.includes(row.id)){const badge=el('span','★','finder-star');badge.setAttribute('aria-label','已固定');button.append(badge)}
    if(row.kind==='session'){
      if(row.detail){
        const meta=el('span',undefined,'match-meta');
        const metaIco=el('span',undefined,'match-meta-ico');
        metaIco.setAttribute('aria-hidden','true');
        metaIco.innerHTML=icon('folder');
        meta.append(metaIco,el('span',row.detail));
        button.append(meta);
      }
      button.append(el('span',row.time||'','match-time'));
    }else{
      button.append(el('small',row.detail,'match-detail'));
    }
    button.onclick=async()=>{palette.close();try{if(await row.open())notePaletteVisit(row.id)}catch(error){toast(message(error),true)}};
    button.onpointermove=()=>{if(selectedMatch!==i)selectMatch(i)};
    return button;
  });
  matches.replaceChildren(...(nodes.length?nodes:[el('p',taskFinder.error()||'没有匹配的结果','empty')]));
  const retained=previous?ranked.findIndex(row=>row.id===previous):-1;
  selectMatch(Math.max(0,retained));
}
function toggleFinderPin(){
  const id=by('button',matches)[selectedMatch]?.dataset.finderId;
  if(!id)return;
  const next=pinEntry(paletteState,id);
  if(next===paletteState)return;
  paletteState=next;savePaletteState();findMatches(true);query.focus();
}
function openPicker(){
  if(palette.open)return;
  preparePaletteState();
  query.value='';
  if(paletteScope)paletteScope.value='all';
  syncPaletteScope();
  palette.showModal();query.focus();queryTasks();findMatches();
}
query.oninput=()=>{queryTasks();findMatches()};
query.onkeydown=e=>{
  if(e.isComposing)return;
  if(e.altKey&&e.key.toLowerCase()==='p'){e.preventDefault();toggleFinderPin()}
  else if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();selectMatch(selectedMatch+(e.key==='ArrowDown'?1:-1))}
  else if(e.key==='Enter'){e.preventDefault();matches.querySelector('button.picked')?.click()}
};
paletteScope?.addEventListener('change',()=>{syncPaletteScope();queryTasks();findMatches();query.focus()});
pinTarget.onclick=toggleFinderPin;
$('finder').onclick=openPicker;
$('dismiss').onclick=()=>palette.close();
for(const d of [palette,$('about')]){
  d.addEventListener('click',e=>{
    const r=d.getBoundingClientRect();
    if(e.target===d&&(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom))d.close();
  });
}
let quitHoldTimer=null, quitArmedUntil=0;
function quitShortcutLabel(){
  const key=getKeybindingFor('app.quit');
  return key?formatShortcutString(key):'Ctrl+Q';
}
function performAppQuit(){
  void invoke('win_quit').catch(e=>toast(message(e),true));
}
// t3code Confirmations: direct / hold (1s) / double-press within 2.5s.
function requestAppQuit(){
  const mode=getDeviceSettings().confirmQuitMode;
  const label=quitShortcutLabel();
  if(mode==='direct'){performAppQuit();return;}
  if(mode==='double-click'){
    const now=Date.now();
    if(now<=quitArmedUntil){quitArmedUntil=0;performAppQuit();return;}
    quitArmedUntil=now+2500;
    toast(`再按一次 ${label} 退出 Seitti`);
    return;
  }
  if(quitHoldTimer)return;
  toast(`按住 ${label} 1 秒退出 Seitti`);
  quitHoldTimer=setTimeout(()=>{quitHoldTimer=null;performAppQuit();},1000);
}
function cancelQuitHold(){
  if(!quitHoldTimer)return;
  clearTimeout(quitHoldTimer);
  quitHoldTimer=null;
}
window.addEventListener('keyup',e=>{
  if(!quitHoldTimer)return;
  if(e.key.toLowerCase()==='q'||e.key==='Control'||e.key==='Meta')cancelQuitHold();
},true);
window.addEventListener('blur',cancelQuitHold);

document.addEventListener('keydown',e=>{
  if(e.isComposing||e.keyCode===229)return;
  const target=e.target;
  if(target&&target.closest&&target.closest('[data-keybinding-capture="true"]'))return;
  if(settingsOpen&&target instanceof Node&&target!==document&&target!==document.body&&!$('system').contains(target))return;
  const quitMatch=matchKeybindingEvent({
    key:e.key,code:e.code,ctrlKey:e.ctrlKey,metaKey:e.metaKey,altKey:e.altKey,shiftKey:e.shiftKey,
    isComposing:e.isComposing,keyCode:e.keyCode,
  },getResolvedKeybindings(),'global');
  if(quitMatch==='app.quit'){
    e.preventDefault();
    if(!e.repeat)requestAppQuit();
    return;
  }
  if(document.querySelector('dialog[open]')){
    if(e.ctrlKey||e.metaKey){
      e.stopImmediatePropagation();
      if(['s','b','k','enter'].includes(e.key.toLowerCase()))e.preventDefault();
    }
    return;
  }
  // Esc pressed inside a foreign layer (outside the dialog surface) must not close the modal.
  if(settingsOpen&&target instanceof Node&&target!==document&&target!==document.body&&!$('system').contains(target))return;
  if(!settingsOpen&&!e.defaultPrevented){
    const browserHistoryKey=e.key==='BrowserBack'||e.key==='BrowserForward';
    const altArrowKey=e.altKey&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey&&(e.key==='ArrowLeft'||e.key==='ArrowRight');
    if(browserHistoryKey||altArrowKey){
      const editing=Boolean(target&&target.matches&&target.matches('input,textarea,select,[contenteditable="true"]'));
      if(!editing){
        e.preventDefault();
        navigateHistory(e.key==='ArrowLeft'||e.key==='BrowserBack'?-1:1);
        return;
      }
    }
  }
  const activeScope=settingsOpen?'settings':currentPage==='tools'?'tools':'global';
  const matched=matchKeybindingEvent({
    key:e.key,code:e.code,ctrlKey:e.ctrlKey,metaKey:e.metaKey,altKey:e.altKey,shiftKey:e.shiftKey,
    isComposing:e.isComposing,keyCode:e.keyCode,
  },getResolvedKeybindings(),activeScope);
  if(!matched)return;
  // The open settings modal owns the keyboard; background page shortcuts stay suspended until it closes.
  if(settingsOpen&&matched!=='settings.focusSearch'&&matched!=='settings.close')return;
  const isEditable=Boolean(target&&target.matches&&target.matches('input,textarea,select,[contenteditable="true"]'));
  if((matched==='settings.focusSearch'||matched==='settings.close')&&isEditable&&e.key!=='Escape')return;
  if(matched==='settings.focusSearch'&&isEditable)return;
  if(matched==='tools.runConvert')return;
  // Nested layers inside the modal (search text, nav menu, model filter/add form) consume Esc before the modal closes;
  // held repeats are ignored too.
  if(matched==='settings.close'&&(e.defaultPrevented||e.repeat||(target===settingsSearchInput&&settingsSearchInput?.value)||document.querySelector('.t3s-nav-menu')||target?.matches?.('.t3p-add-model-input')||(target?.matches?.('.t3p-models-filter')&&target.value)))return;
  if(matched==='app.quickFinder'){e.preventDefault();openPicker();}
  else if(matched==='app.toggleSidebar'){e.preventDefault();setCompact(!document.body.classList.contains('compact'));}
  else if(matched==='app.openSettings'){e.preventDefault();openSettings();}
  else if(matched==='app.openAbout'){e.preventDefault();showInfo();}
  else if(matched==='nav.newTask'){e.preventDefault();openFlowSubView('home-templates','new');}
  else if(matched==='nav.aiCollect'){e.preventDefault();startNewAiSession();openFlowSubView('ai-collect','toAiCollect');}
  else if(matched==='nav.tasks'){e.preventDefault();openFlowSubView('tasks','toTasks');}
  else if(matched==='nav.dataCenter'){e.preventDefault();openFlowSubView('data-center','toDataCenter');}
  else if(matched==='nav.toolbox'){e.preventDefault();openPage('tools','toTools');}
  else if(matched==='settings.focusSearch'){e.preventDefault();settingsSearchInput?.focus();settingsSearchInput?.select();}
  else if(matched==='settings.close'){e.preventDefault();closeSettings('keyboard');}
},true);

/* Frameless titlebar: drag region + caption buttons bridge to the Rust window commands. */
function wireTitlebar(){
  const bar=$('titlebar'),drag=$('titlebarDrag'),maxBtn=$('winMax');
  if(!bar||!window.__TAURI_INTERNALS__)return;
  const call=cmd=>invoke(cmd).catch(()=>null);
  const syncMax=async()=>{
    const max=await call('win_is_maximized');
    if(typeof max!=='boolean')return;
    bar.dataset.maximized=String(max);
    const label=max?'还原':'最大化';
    maxBtn?.setAttribute('aria-label',label);
    if(maxBtn)maxBtn.title=label;
  };
  drag?.addEventListener('mousedown',e=>{
    if(e.button!==0||e.target.closest('button'))return;
    e.preventDefault();
    if(e.detail===2){void call('win_toggle_maximize').then(syncMax);return;}
    if(e.detail<=1)void call('win_drag');
  });
  $('winMin')?.addEventListener('click',()=>void call('win_minimize'));
  maxBtn?.addEventListener('click',()=>void call('win_toggle_maximize').then(syncMax));
  $('winClose')?.addEventListener('click',()=>void call('win_close'));
  window.addEventListener('resize',()=>{clearTimeout(wireTitlebar.timer);wireTitlebar.timer=setTimeout(syncMax,120);});
  void syncMax();
}

async function start(){
  wireTitlebar();
  const saved=getDeviceSettings();
  if(saved.sidebarCompactByDefault)setCompact(true);
  syncShortcutHints();
  setSidebarMode(loadSidebarMode());
  renderAiSessions(getAiSessionsState());
  const landing=saved.defaultLandingPage;
  openFlowSubView(landing,navIdForSubView(landing));
  boot=await callHost('init');
  document.body.dataset.bootReady='1';
}

start().then(()=>{
  if(boot.testStage) return smoke({$,by,rail,grip,palette,query,matches,boot,callHost,finishTest});
}).catch(e=>{
  toast(message(e),true);
  if(boot?.testStage) finishTest({ok:false,error:message(e)});
});
