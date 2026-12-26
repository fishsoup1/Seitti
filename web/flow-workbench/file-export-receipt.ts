import {renderM1ExportPreview,serializeM1HtmlFiles,type M1ExportFormat,type M1ProjectedData} from './m1-export'
export function exportSnippet(fmt:M1ExportFormat,data:M1ProjectedData,name:string,bom:boolean):string{
 const cols=data.columns.slice(0,12),rows=data.rows.slice(0,3).map(r=>r.slice(0,cols.length).map(v=>v.length>150?v.slice(0,149)+'…':v))
 const note='预览 '+rows.length+'/'+data.rows.length+' 行、'+cols.length+'/'+data.columns.length+' 列（长值限显）'
 if(fmt==='xlsx')return note+'\nSheet1\n'+[cols,...rows].map(r=>r.join('　')).join('\n').slice(0,1400)
 if(fmt==='html')return note+'\n仅显示第一个 HTML 文件：\n'+(serializeM1HtmlFiles(cols,rows.slice(0,1),{taskName:name,baseName:name})[0]?.content??'').slice(0,1400)
 return note+'\n'+renderM1ExportPreview(fmt,{columns:cols,rows},{taskName:name,baseName:name,includeBom:bom}).slice(0,1400)
}
export function splitCount(count:number,each:number){
 if(!Number.isInteger(each)||each<1||each>10000||!Number.isInteger(count)||count<1||count>100000||Math.ceil(count/each)>256)throw Error('每份可填 1–10,000 行；每批最多 100,000 行、256 份。')
 return Math.ceil(count/each)
}
export function confirmedReceipt(value:unknown,fmt:M1ExportFormat,count:number,each?:number){
 const fail=()=>{throw Error('未确认文件已完整写出。请先检查所选目录，不要重复导出。')}
 if(!value||typeof value!=='object')return fail()
 const v=value as Record<string,unknown>
 if(v.cancelled===true)return null
 const path=v.savedPath,folder=v.folderPath,files=v.fileCount,rows=v.rowsExported
 if(v.ok!==true||v.format!==fmt||typeof path!=='string'||!path.trim()||typeof folder!=='string'||!folder.trim()||rows!==count||files!==(each===undefined?(fmt==='html'?count:1):splitCount(count,each))||(each===undefined?v.splitRows!==undefined:v.splitRows!==each))return fail()
 return {savedPath:path,folderPath:folder,fileCount:Number(files),rowsExported:count,message:typeof v.message==='string'&&v.message.trim()?v.message:'导出完成，共 '+files+' 个文件：'+path}
}
