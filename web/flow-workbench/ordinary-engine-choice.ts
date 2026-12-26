export type ManualChoice='embedded'|'playwright'|'scrapy'
export const manualUnavailable='此任务尚未接入可核实所选引擎的普通运行入口。本次未启动，也不会改用自动或其他引擎。'
export function isManualChoice(value:string):value is ManualChoice{return value==='embedded'||value==='playwright'||value==='scrapy'}
