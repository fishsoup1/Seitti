import type{FlowTaskSettings}from './task-library'
export type ExportPreference=Pick<FlowTaskSettings,'autoExportEnabled'|'autoExportFormat'|'filenameTemplate'|'exportEmptyFile'|'conflictPolicy'> & Pick<FlowTaskSettings,'notificationRules'>
export type OrdinaryAutoExport={format:FlowTaskSettings['autoExportFormat'];template:string;empty:boolean}
const alertEvents={run_failed:'任务执行失败',run_blocked:'发布方要求停止',run_empty:'完成但零条结果'} as const
export type LocalAlertKind=keyof typeof alertEvents
export const localAlertEvents=Object.entries(alertEvents) as [LocalAlertKind,string][]
export const alertChannel='工作台本地消息'
export function ordinaryAlerts(settings?:ExportPreference):LocalAlertKind[]{
 return localAlertEvents.filter(([_,event])=>settings?.notificationRules?.some(r=>r.enabled===true&&r.channel===alertChannel&&r.event===event)).map(([kind])=>kind)
}
export function ordinaryAutoExport(s?:ExportPreference):OrdinaryAutoExport|undefined{
 if(!s?.autoExportEnabled)return
 if(s.conflictPolicy!=='rename')throw Error('普通本机任务只会新建结果文件；请在任务设置选择重名时改名，不会覆盖或追加现有文件。')
 if(!['Csv','Json','Jsonl','Xlsx','Sqlite','Xml','Html','Markdown'].includes(s.autoExportFormat)||typeof s.exportEmptyFile!=='boolean'||typeof s.filenameTemplate!=='string'||s.filenameTemplate.length<1||s.filenameTemplate.length>72||!/^(?:(?:\{(?:task|date|time|runId)\})|[A-Za-z0-9\u4e00-\u9fff _-])+$/.test(s.filenameTemplate))throw Error('请使用本地文件名或 {task}、{date}、{time}、{runId}，不接受目录路径。')
 return{format:s.autoExportFormat,template:s.filenameTemplate,empty:s.exportEmptyFile}
}
