import { useEffect, useMemo, useRef, useState } from 'react'
import { chooseColumn, columnValues, readTableFile } from './tabular-import'
import type { TableSheet } from './tabular-import'

type Props = {
  mode:'url'|'parameter'
  onApply:(values:string[])=>void
  onPending?:(pending:boolean)=>void
  hideFilePicker?:boolean
  hideError?:boolean
  autoApplySingleColumn?:boolean
  skipHeader?:boolean
  onSkipHeaderChange?:(value:boolean)=>void
  externalFile?:File|null
  deriveValues?:(rows:string[][],column:number,header:boolean,mode:'url'|'parameter')=>string[]
  onErrorChange?:(message:string)=>void
}
export function TableColumnImport({
  mode,onApply,onPending,hideFilePicker=false,hideError=false,
  autoApplySingleColumn=false,skipHeader=false,onSkipHeaderChange,externalFile=null,
  deriveValues,onErrorChange,
}: Props) {
  const [sheets,setSheets]=useState<TableSheet[]>([]), [sheet,setSheet]=useState(0)
  const [column,setColumn]=useState(0), [header,setHeader]=useState(false)
  const [busy,setBusy]=useState(false), [error,setError]=useState('')
  const turn=useRef(0)
  const onPendingRef=useRef(onPending)
  onPendingRef.current=onPending
  const onErrorRef=useRef(onErrorChange)
  onErrorRef.current=onErrorChange
  useEffect(()=>()=>{turn.current++;onPendingRef.current?.(false)},[])
  const loadedFile=useRef<File|null>(null)
  const derive=deriveValues??columnValues
  const rows=sheets[sheet]?.rows??[]
  const width=useMemo(()=>rows.reduce((n,r)=>Math.max(n,r.length),0),[rows])
  const effectiveHeader=header||skipHeader
  const result=useMemo(()=>{
    if (!rows.length) return {values:[] as string[],error:''}
    try{return {values:derive(rows,column,effectiveHeader,mode),error:''}}
    catch(e){return {values:[] as string[],error:e instanceof Error?e.message:'无法读取所选列。'}}
  },[rows,column,effectiveHeader,mode,derive])
  const displayError=error||result.error
  useEffect(()=>{onErrorRef.current?.(displayError)},[displayError])
  useEffect(()=>{
    if (!externalFile) { loadedFile.current=null; return }
    if (loadedFile.current===externalFile) return
    loadedFile.current=externalFile
    void load(externalFile)
  },[externalFile])
  function selectSheet(list:TableSheet[],i:number) {
    setSheet(i);const pick=chooseColumn(list[i]?.rows??[],mode)
    setColumn(pick.column);setHeader(pick.header)
  }
  function reset(){turn.current++;setSheets([]);setError('');setBusy(false);onPendingRef.current?.(false)}
  async function load(file:File) {
    const token=++turn.current;setError('');setSheets([]);setBusy(true);onPendingRef.current?.(true)
    try {
      if(file.size>4*1024*1024)throw new Error('文件超过 4 MiB，请拆分后导入。')
      const list=readTableFile(file.name,new Uint8Array(await file.arrayBuffer()))
      if(token!==turn.current)return
      const firstRows=list[0]?.rows??[]
      const firstWidth=firstRows.reduce((n,r)=>Math.max(n,r.length),0)
      if(autoApplySingleColumn&&list.length===1&&firstWidth<=1){
        const pick=chooseColumn(firstRows,mode)
        const values=derive(firstRows,0,pick.header||skipHeader,mode)
        if(token!==turn.current)return
        onApply(values);onPendingRef.current?.(false);return
      }
      setSheets(list); selectSheet(list,0)
    }catch(e){
      if(token!==turn.current)return
      setError(e instanceof Error?e.message:'表格读取失败。');onPendingRef.current?.(false)
    }finally{if(token===turn.current)setBusy(false)}
  }
  if(hideFilePicker&&!sheets.length&&!busy&&!displayError)return null
  return <div className="fw2-form-row">
    {!hideFilePicker&&<label className="fw2-btn-file"><span>{mode==='url'?'选择网址文件':'从表格导入一列'}</span>
      <input type="file" className="fw2-sr-file" accept=".xlsx,.csv,.tsv,.txt" aria-label={mode==='url'?'导入网址文件':'导入参数文件'}
        onChange={e=>{const f=e.currentTarget.files?.[0];e.currentTarget.value='';if(f)void load(f)}}/>
    </label>}
    {busy&&<span role="status">正在读取表格…</span>}
    {!!sheets.length&&<div className="fw2-form-row" aria-label="表格导入预览" role="group">
      <div className="fw2-inline">
        {sheets.length>1&&<label>工作表 <select value={sheet} onChange={e=>selectSheet(sheets,Number(e.target.value))}>
          {sheets.map((s,i)=><option key={i} value={i}>{s.name}</option>)}</select></label>}
        <label>数据列 <select value={column} onChange={e=>setColumn(Number(e.target.value))}>
          {Array.from({length:width},(_,i)=><option value={i} key={i}>{'第 '+(i+1)+' 列'}{effectiveHeader&&rows[0]?.[i]?' · '+rows[0][i]!.slice(0,40):''}</option>)}</select></label>
        <label className="fw2-check"><input type="checkbox" checked={effectiveHeader} onChange={e=>{
          const next=e.target.checked;setHeader(next);onSkipHeaderChange?.(next)
        }}/>首行是表头</label>
      </div>
      {!!result.values.length&&<div className="fw2-breadcrumb" aria-live="polite">预览 {result.values.length} 项：{result.values.slice(0,3).map(v=>v.slice(0,64)).join(' · ')}</div>}
      <div className="fw2-inline"><button type="button" className="fw2-primary" disabled={!result.values.length} onClick={()=>{onApply(result.values);reset()}}>应用所选列</button>
        <button type="button" onClick={reset}>取消导入</button></div>
    </div>}
    {!hideError&&displayError&&<div role="alert" className="fw2-issue" data-level="warning">{displayError}</div>}
  </div>
}