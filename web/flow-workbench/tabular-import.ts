// A deliberately bounded local table reader. No formulas, links or scripts are executed.
import { Unzip, UnzipInflate, zipSync } from 'fflate'
import { parse as parseCsv } from 'csv-parse/browser/esm/sync'
import { read as readWorkbook, utils as xlsxUtils } from 'xlsx'
import type { CellObject } from 'xlsx'
import { checkSafeUrl } from './dsl'

export type TableSheet = { name: string; rows: string[][] }
const MiB = 1024 * 1024
const maxRows = 10001, maxCols = 128, maxCells = 120000
const tooBig = () => new Error('表格过大，请拆分：单表最多 10,000 条数据、128 列。')
function decode(data: Uint8Array): string {
  const enc = data[0] === 0xff && data[1] === 0xfe ? 'utf-16le' : data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' : 'utf-8'
  try { return new TextDecoder(enc, { fatal: true }).decode(data) }
  catch { throw new Error('无法读取文字编码，请另存为 UTF-8 CSV 或 XLSX。') }
}
export function readDelimited(raw: string, ext: string): string[][] {
  const src = raw.replace(/^\uFEFF/, '')
  if (ext === 'txt') {
    const lines = src.split(/\r\n|\n|\r/)
    if (lines.length > maxRows + 1) throw tooBig()
    return lines.filter(v => v.trim()).map(v => [v])
  }
  let n=0, total=0
  try {
    return parseCsv(src, {delimiter:ext==='tsv'?'\t':',',record_delimiter:['\r\n','\n','\r'],relax_column_count:true,skip_empty_lines:true,max_record_size:262144,
      on_record:(row:string[])=>{
        total+=row.length
        if(row.length>maxCols||total>maxCells||row.some(s=>s.length>32768))throw tooBig()
        if(!row.some(s=>s.trim()))return null
        if(++n>maxRows)throw tooBig()
        return row
      }}) as string[][]
  } catch(e) {
    if(e instanceof Error && e.message===tooBig().message)throw e
    throw new Error('无法读取表格，请检查 CSV/TSV 分隔符、引号和单行长度。')
  }
}
function archive(data: Uint8Array): Map<string, Uint8Array> {
  if (data[0]!==80 || data[1]!==75) throw new Error('不是有效的 XLSX 文件，请用 Excel 另存为 .xlsx。')
  const out=new Map<string, Uint8Array>(), seen=new Set<string>()
  let total=0, files=0
  const zip = new Unzip(file => {
    const key=file.name
    if (++files>768) throw tooBig()
    if (/vbaProject\.bin$/i.test(key)) throw new Error('不导入含宏的工作簿。')
    if (!/^(?:\[Content_Types\]\.xml|_rels\/\.rels|xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|styles\.xml|metadata\.xml|sharedStrings\.xml|worksheets\/[^/\\:]+\.xml))$/.test(key)) return
    if (seen.has(key)) throw new Error('工作簿存在重复部件，无法导入。')
    seen.add(key)
    if (file.originalSize && file.originalSize>6*MiB) throw tooBig()
    const parts: Uint8Array[]=[]; let size=0
    file.ondata=(err,chunk,final)=>{
      if (err) throw err
      total+=chunk.length; size+=chunk.length
      if (total>12*MiB || size>6*MiB) throw tooBig()
      parts.push(chunk.slice())
      if (final) {
        const b=new Uint8Array(size); let k=0
        for (const p of parts) { b.set(p,k); k+=p.length }
        out.set(key,b)
      }
    }
    file.start()
  })
  zip.register(UnzipInflate)
  for (let i=0;i<data.length;i+=2048) zip.push(data.subarray(i,i+2048), i+2048>=data.length)
  return out
}
function xml(source: Uint8Array | undefined) {
  if (!source) throw new Error('工作簿缺少必需部件。')
  const body=decode(source)
  if (/<!\s*(?:DOCTYPE|ENTITY)/i.test(body)) throw new Error('不支持含 DTD 的工作簿。')
  const doc=new DOMParser().parseFromString(body,'application/xml')
  if (doc.getElementsByTagNameNS('*','parsererror').length) throw new Error('工作簿 XML 损坏。')
  return doc
}
function readXlsx(data:Uint8Array):TableSheet[] {
  // Only vetted local XML enters the upstream workbook reader: no drawings, media, external books or macros.
  const parts=archive(data)
  for(const bytes of parts.values())xml(bytes)
  if (!parts.has('xl/workbook.xml')||!parts.has('xl/_rels/workbook.xml.rels')||!parts.has('[Content_Types].xml'))throw new Error('工作簿缺少必需部件。')
  const safeZip=zipSync(Object.fromEntries(parts),{level:0})
  const wb=readWorkbook(safeZip,{type:'array',dense:false,cellFormula:true,cellText:true,cellHTML:false})
  const result:TableSheet[]=[];let count=0
  for(const [i,name] of wb.SheetNames.entries()) {
    if(wb.Workbook?.Sheets?.[i]?.Hidden)continue
    const sheet=wb.Sheets[name]
    if(!sheet)continue
    const byRow=new Map<number,string[]>()
    for(const key of Object.keys(sheet)) {
      if(!/^[A-Z]+[1-9][0-9]*$/.test(key))continue
      const {r,c}=xlsxUtils.decode_cell(key)
      if(++count>maxCells||c>=maxCols||r>=maxRows)throw tooBig()
      const cell=sheet[key] as CellObject
      if(cell.f!==undefined||cell.F!==undefined||cell.t==='e'||cell.v==null)continue
      const value=cell.w??String(cell.v)
      if(value.length>32768)throw tooBig()
      if(!value.trim())continue
      const row=byRow.get(r)??[]
      row[c]=value
      byRow.set(r,row)
    }
    const rows=Array.from(byRow).sort((a,b)=>a[0]-b[0]).map(x=>x[1])
    if(rows.length)result.push({name,rows})
  }
  return result
}
export function readTableFile(filename:string,data:Uint8Array):TableSheet[] {
  if (data.length>4*MiB) throw new Error('文件超过 4 MiB，请拆分后导入。')
  const ext=filename.split('.').pop()?.toLowerCase()??''
  if(!['txt','tsv','csv','xlsx'].includes(ext)) throw new Error('请选择 XLSX、CSV、TSV 或 TXT 文件。')
  const sheets=ext==='xlsx'?readXlsx(data):[{name:filename,rows:readDelimited(decode(data),ext)}]
  if(!sheets.some(s=>s.rows.length)) throw new Error('未找到可读取的数据（公式不作为输入）。')
  return sheets
}
export function chooseColumn(rows:string[][], mode:'url'|'parameter') {
  const first=rows[0]??[]
  if(mode==='url'){
    const label=first.findIndex(v=>/^(?:urls?|links?|href|网址|链接|地址|起始网址)$/i.test(v?.trim()??''))
    if(label>=0)return {column:label,header:true}
    for(const row of rows.slice(0,8)){
      const column=row.findIndex(v=>/^https?:\/\//i.test(v?.trim()??''))
      if(column>=0)return {column,header:!/^https?:\/\//i.test(first[column]?.trim()??'')}
    }
  }
  return {column:0,header:false}
}
export function columnValues(rows:string[][], column:number, header:boolean,mode:'url'|'parameter'):string[] {
  const values:string[]=[],seen=new Set<string>()
  for(let i=header?1:0;i<rows.length;i++) {
    const s=rows[i]?.[column]?.trim()
    if(!s)continue
    if(/[\r\n]/.test(s)) throw new Error('第 '+(i+1)+' 条数据含换行，请换列或先整理表格。')
    let val=s
    if(mode==='url'){
      try { val=checkSafeUrl(s).href } catch { throw new Error('第 '+(i+1)+' 条数据不是可导入的 HTTP(S) 网址，请检查所选列和表头。') }
    }
    if(!seen.has(val)){values.push(val);seen.add(val)}
    if(values.length>10000)throw tooBig()
  }
  if(!values.length)throw new Error('所选列没有可导入的值。')
  return values
}