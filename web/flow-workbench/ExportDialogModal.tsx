import { useEffect, useMemo, useState } from 'react'
import {confirmedReceipt,exportSnippet,splitCount} from './file-export-receipt'
import {ParentDetailJoinPanel} from './ParentDetailJoinPanel'
import {needsTextSafeExport,type JoinResult} from './parent-detail-join'
import './parent-detail-join.css'
import {
  projectM1ExportData,
} from './m1-export'
import type {
  M1DatabaseOption,
  M1ExportFormat,
} from './m1-export'

export type ExportDialogModalProps = {
  taskName: string
  allFields: readonly string[]
  rows: readonly Record<string, string>[]
  runId?: string
  lot?: string
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  onOpenAutoExportConfig: () => void
  onExportCompleted: (info: {
    format: M1ExportFormat
    fields: string[]
    fileCount: number
    savedPath: string
    folderPath: string
    runId?: string
    lot?: string
  }) => void
  onClose: () => void
}

const FILE_OPTIONS: Array<{ format: M1ExportFormat; label: string }> = [
  { format: 'xlsx', label: 'Excel(xlsx)' },
  { format: 'csv', label: 'CSV文件' },
  { format: 'html', label: 'HTML文件' },
  { format: 'json', label: 'JSON' },
  { format: 'xml', label: 'Xml' },
]

const DB_OPTIONS: M1DatabaseOption[] = ['SqlServer', 'MySql', 'Oracle', 'PostgreSql']

export function ExportDialogModal({
  taskName,
  allFields: sourceFields,
  rows: sourceRows,
  runId,
  lot,
  invokeHost,
  onOpenAutoExportConfig,
  onExportCompleted,
  onClose,
}: ExportDialogModalProps) {
  const [joinOpen,J]=useState(false),[applied,A]=useState<{result:JoinResult;base:readonly Record<string,string>[];before:string[]}|null>(null)
  const joined=applied?.base===sourceRows?applied.result:null
  const allFields=joined?.fields??sourceFields,rows=joined?.rows??sourceRows
  // Always resets to Excel + all fields on open (FR-EXP-01)
  const [selectedFileFormat, setSelectedFileFormat] = useState<M1ExportFormat | null>('xlsx')
  const [selectedDb, setSelectedDb] = useState<M1DatabaseOption | null>(null)
  const [selectedFields, setSelectedFields] = useState<string[]>(() => [...allFields])
  const [fieldDropdownOpen, setFieldDropdownOpen] = useState(false)
  const [fieldSearch, setFieldSearch] = useState('')
  const [includeBom, setIncludeBom] = useState(true)
  const [split,S]=useState(false),[per,T]=useState('1000')
  const splitActive=split&&selectedFileFormat!=='html'&&selectedFileFormat!==null&&!selectedDb
  const [errorMsg, setErrorMsg] = useState('')
  const [busy, setBusy] = useState(false)
  const [offlinePreview,setOfflinePreview]=useState<string|null>(null)
  useEffect(()=>setOfflinePreview(null),[selectedFileFormat,selectedFields,includeBom,selectedDb,joined])
  const [doneState, setDoneState] = useState<{
    format: M1ExportFormat
    fileCount: number
    rowsExported: number
    savedPath: string
    folderPath: string
    message: string
    previewText: string
    split?: boolean
  } | null>(null)

  const filteredFields = useMemo(() => {
    const q = fieldSearch.trim().toLowerCase()
    if (!q) return [...allFields]
    return allFields.filter(f => f.toLowerCase().includes(q))
  }, [allFields, fieldSearch])

  const allSelected = selectedFields.length === allFields.length && allFields.length > 0

  function toggleField(field: string, checked: boolean): void {
    setErrorMsg('')
    setSelectedFields(prev => {
      if (checked) return prev.includes(field) ? prev : [...prev, field]
      return prev.filter(x => x !== field)
    })
  }

  async function handleConfirmExport(): Promise<void> {
    setErrorMsg('')
    if(joinOpen){setErrorMsg('请先应用或取消详情关联设置。');return}
    if (selectedDb) {
      setErrorMsg(`数据库导出（${selectedDb}）尚未配置连接，请点击「去设置」打开自动导出配置。`)
      return
    }
    if (!selectedFileFormat) {
      setErrorMsg('请选择一种导出文件类型。')
      return
    }
    let projected: ReturnType<typeof projectM1ExportData>
    try {
      if(splitActive){splitCount(rows.length,Number(per));if(selectedFields.length>128||selectedFields.length*rows.length>1000000)throw Error('拆分导出最多 128 列、1,000,000 个单元格。')}
      projected = projectM1ExportData(rows, allFields, selectedFields)
      if(joined&&selectedFileFormat==='csv'&&needsTextSafeExport([projected.columns,...projected.rows]))throw Error('所选列含表格程序可能按公式解释的文本，请改用 JSON 保留原值。')
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e))
      return
    }

    setBusy(true)
    try {
      const previewText=exportSnippet(selectedFileFormat,projected,taskName,includeBom)
      if(!invokeHost){setOfflinePreview(previewText);return}
      const receipt=confirmedReceipt(await invokeHost('flow_v2_m1_export',{
        format:selectedFileFormat,taskName,payload:projected,targetPath:null,includeBom,allowEmpty:false,...(splitActive?{splitRows:Number(per)}:{}),
      }),selectedFileFormat,projected.rows.length,splitActive?Number(per):undefined)
      if(!receipt)return
      setDoneState({format:selectedFileFormat,...receipt,previewText,split:splitActive})
      onExportCompleted({format:selectedFileFormat,fields:projected.columns,fileCount:receipt.fileCount,
        savedPath:receipt.savedPath,folderPath:receipt.folderPath,runId,lot})
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function handleOpenNativePath(revealFolder: boolean): Promise<void> {
    if (!doneState || !invokeHost) return
    try {
      await invokeHost('flow_v2_m1_open_path', {
        path: revealFolder ? doneState.folderPath : doneState.savedPath,
        revealFolder,
      })
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <div
      className="fw2-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="导出本地数据对话框"
      onKeyDown={e => {
        if (e.key === 'Escape') onClose()
      }}
    >
      <div className="fw2-modal-card fw2-export-modal">
        <div className="fw2-pane-head">
          <strong>导出本地数据（{taskName}）</strong>
          <button type="button" aria-label="关闭导出窗口" onClick={onClose}>
            ×
          </button>
        </div>

        <div className="fw2-pane-body">
          {errorMsg && (
            <div className="fw2-issue" data-level="error" role="alert">
              {errorMsg}
            </div>
          )}

          {doneState ? (
            <div className="fw2-form-row" aria-label="导出完成态面板">
              <strong>
                数据量 {doneState.rowsExported}/{rows.length}
              </strong>
              <div className="fw2-issue" data-level="info">
                {doneState.message}
              </div>
              <div className="fw2-inline">
                <button type="button" onClick={() => void handleOpenNativePath(false)}>
                  {doneState.split?'打开分片清单':'打开文件'}
                </button>
                <button type="button" onClick={() => void handleOpenNativePath(true)}>
                  打开文件夹
                </button>
                <button type="button" onClick={onOpenAutoExportConfig}>
                  配置自动导出
                </button>
                <span className="fw2-badge" data-tone="warn">
                  免费领取会员
                </span>
              </div>
              <pre className="fw2-dsl-box">{doneState.previewText.slice(0, 1400)}</pre>
              <div className="fw2-modal-footer">
                <button type="button" onClick={() => setDoneState(null)}>
                  继续导出其他格式
                </button>
                <button type="button" className="fw2-primary" onClick={onClose}>
                  完成关闭
                </button>
              </div>
            </div>
          ) : (
            <>
              {!selectedDb&&sourceRows.length>0&&(joinOpen?<ParentDetailJoinPanel parents={sourceRows} fields={sourceFields} apply={result=>{A({result,base:sourceRows,before:applied?.before??selectedFields});setSelectedFields(result.fields.filter(f=>!sourceFields.includes(f)||selectedFields.includes(f)));J(false);setErrorMsg('')}} cancel={()=>{J(false);setErrorMsg('')}}/>:<div className="fw2-join-tools">{joined?<><p>已关联详情 · 待导出 {joined.rows.length} 行</p><button type="button" onClick={()=>{setSelectedFields(applied?.before??[...sourceFields]);A(null);setErrorMsg('')}}>撤销关联</button></>:<button type="button" onClick={()=>{J(true);setErrorMsg('')}}>关联详情表</button>}</div>)}
              {!invokeHost&&!joinOpen&&!selectedDb&&<section aria-label="本地内容预览"><small>未连接桌面保存窗口，仅可预览，不会写入文件。</small>{offlinePreview&&<pre className="fw2-code-box">{offlinePreview}</pre>}</section>}
              {/* Group 1: 导出文件类型 (D-05 responsive 4-col grid, no overflow at 598px) */}
              <div className="fw2-form-row">
                <strong>导出文件类型</strong>
                <div className="fw2-export-radio-grid" role="radiogroup" aria-label="导出文件类型">
                  {FILE_OPTIONS.map(opt => (
                    <label key={opt.format} className="fw2-check">
                      <input
                        type="radio"
                        name="m1ExportTarget"
                        checked={selectedFileFormat === opt.format && selectedDb === null}
                        onChange={() => {
                          setSelectedFileFormat(opt.format)
                          setSelectedDb(null)
                          setErrorMsg('')
                        }}
                      />
                      <span>{opt.label}</span>
                    </label>
                  ))}
                </div>
              </div>

              {invokeHost&&!joinOpen&&!selectedDb&&selectedFileFormat!=='html'&&<section className="fw2-export-split" aria-label="分片导出"><label><input type="checkbox" checked={split} onChange={e=>S(e.target.checked)}/>按行拆分为多个文件</label>{split&&<div><label>每份行数 <input type="number" aria-label="每份行数" min="1" max="10000" value={per} onChange={e=>T(e.target.value)}/></label><small>{Number(per)>0?('预计 '+Math.ceil(rows.length/Number(per))+' 份。'):''}在所选父目录中新建文件夹，不覆盖已有文件。</small></div>}</section>}
              {/* Group 2: 导出到数据库 (mutually exclusive with Group 1) */}
              <div className="fw2-form-row">
                <strong>导出到数据库</strong>
                <div className="fw2-export-radio-grid" role="radiogroup" aria-label="导出到数据库">
                  {DB_OPTIONS.map(db => (
                    <label key={db} className="fw2-check">
                      <input
                        type="radio"
                        name="m1ExportTarget"
                        checked={selectedDb === db}
                        onChange={() => {
                          setSelectedDb(db)
                          J(false)
                          setSelectedFileFormat(null)
                          setErrorMsg('')
                        }}
                      />
                      <span>{db}</span>
                    </label>
                  ))}
                </div>
              </div>

              {/* D-08 / FR-EXP-13: Database selected hides custom fields and guides to AutoExp */}
              {selectedDb ? (
                <div className="fw2-smart-card" aria-label="数据库导出引导区">
                  <div className="fw2-inline">
                    <span>导出到本地文件: 未配置</span>
                    <button type="button" onClick={onOpenAutoExportConfig}>
                      去设置
                    </button>
                  </div>
                  <small>请使用本机自动导出或导出计划配置文件输出。</small>
                </div>
              ) : (
                <div className="fw2-form-row">
                  <div className="fw2-cand-head">
                    <strong>自定义导出字段</strong>
                    <button
                      type="button"
                      aria-expanded={fieldDropdownOpen}
                      onClick={() => setFieldDropdownOpen(v => !v)}
                    >
                      {allSelected
                        ? '全部'
                        : `已选 ${selectedFields.length}/${allFields.length}`}
                    </button>
                  </div>
                  {fieldDropdownOpen && (
                    <div className="fw2-field-dropdown" aria-label="自定义导出字段列表">
                      <input
                        aria-label="搜索导出字段"
                        placeholder="请输入"
                        value={fieldSearch}
                        onChange={e => setFieldSearch(e.target.value)}
                      />
                      <label className="fw2-check">
                        <input
                          type="checkbox"
                          checked={allSelected}
                          onChange={e =>
                            setSelectedFields(e.target.checked ? [...allFields] : [])
                          }
                        />
                        <span>全选</span>
                      </label>
                      <div className="fw2-export-radio-grid">
                        {filteredFields.map(field => (
                          <label key={field} className="fw2-check">
                            <input
                              type="checkbox"
                              checked={selectedFields.includes(field)}
                              onChange={e => toggleField(field, e.target.checked)}
                            />
                            <span>{field}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  )}
                  {selectedFileFormat === 'csv' && (
                    <label className="fw2-check">
                      <input
                        type="checkbox"
                        checked={includeBom}
                        onChange={e => setIncludeBom(e.target.checked)}
                      />
                      <span>UTF-8 带 BOM（默认开启，兼容 Excel 直接打开中文）</span>
                    </label>
                  )}
                </div>
              )}

              <div className="fw2-modal-footer">
                <button type="button" onClick={onOpenAutoExportConfig}>
                  配置自动导出
                </button>
                <div className="fw2-inline">
                  <button type="button" onClick={onClose}>
                    取 消
                  </button>
                  <button
                    type="button"
                    className="fw2-primary"
                    disabled={busy||joinOpen}
                    onClick={() => void handleConfirmExport()}
                  >
                    {busy ? '导出中…' : invokeHost?'确 定':'预览内容'}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
