import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, Copy } from 'lucide-react'
import { checkSafeUrl } from './dsl'
import { chooseColumn, readTableFile } from './tabular-import'
import type { TableSheet } from './tabular-import'

export type UrlFilePreviewMeta = { duplicates: number; invalid: number; loaded: boolean }

type Props = {
  file: File
  skipHeader: boolean
  autoDedupe: boolean
  onSkipHeaderChange: (value: boolean) => void
  onAutoDedupeChange: (value: boolean) => void
  onValuesChange: (values: string[], meta: UrlFilePreviewMeta) => void
  onBusyChange?: (busy: boolean) => void
  onErrorChange?: (message: string) => void
}

type PreviewRow = { displayNo: number; text: string; status: 'valid' | 'duplicate' | 'invalid' }

function columnLetter(index: number): string {
  let n = index + 1
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

export function UrlFilePreview({
  file,
  skipHeader,
  autoDedupe,
  onSkipHeaderChange,
  onAutoDedupeChange,
  onValuesChange,
  onBusyChange,
  onErrorChange,
}: Props) {
  const [sheets, setSheets] = useState<TableSheet[]>([])
  const [sheet, setSheet] = useState(0)
  const [column, setColumn] = useState(0)
  const [busy, setBusy] = useState(false)
  const [previewRows, setPreviewRows] = useState<PreviewRow[]>([])
  const turn = useRef(0)
  const valuesRef = useRef(onValuesChange)
  const busyRef = useRef(onBusyChange)
  const errorRef = useRef(onErrorChange)
  const skipRef = useRef(onSkipHeaderChange)
  valuesRef.current = onValuesChange
  busyRef.current = onBusyChange
  errorRef.current = onErrorChange
  skipRef.current = onSkipHeaderChange

  const rows = sheets[sheet]?.rows ?? []
  const width = useMemo(() => rows.reduce((n, row) => Math.max(n, row.length), 0), [rows])

  useEffect(() => {
    const token = ++turn.current
    setSheets([])
    setSheet(0)
    setColumn(0)
    setBusy(true)
    onValuesChange([], { duplicates: 0, invalid: 0, loaded: false })
    busyRef.current?.(true)
    errorRef.current?.('')
    void (async () => {
      try {
        if (file.size > 4 * 1024 * 1024) throw Error('文件超过 4 MiB，请拆分后导入。')
        const list = readTableFile(file.name, new Uint8Array(await file.arrayBuffer()))
        if (token !== turn.current) return
        const first = list[0]
        if (!first) throw Error('未找到可读取的数据（公式不作为输入）。')
        const pick = chooseColumn(first.rows, 'url')
        setSheets(list)
        setSheet(0)
        setColumn(pick.column)
        skipRef.current(pick.header)
      } catch (e) {
        if (token !== turn.current) return
        const message = e instanceof Error ? e.message : '表格读取失败。'
        errorRef.current?.(message)
      } finally {
        if (token === turn.current) {
          setBusy(false)
          busyRef.current?.(false)
        }
      }
    })()
    return () => { turn.current++ }
  }, [file])

  useEffect(() => {
    if (!rows.length) {
      setPreviewRows([])
      valuesRef.current([], { duplicates: 0, invalid: 0, loaded: false })
      return
    }
    const values: string[] = []
    const seen = new Set<string>()
    const previewRows: PreviewRow[] = []
    let duplicates = 0
    let invalid = 0
    for (let i = skipHeader ? 1 : 0; i < rows.length; i++) {
      const raw = rows[i]?.[column]?.trim()
      if (!raw) continue
      let href: string
      try {
        href = checkSafeUrl(raw).href
      } catch {
        invalid++
        previewRows.push({ displayNo: previewRows.length + 1, text: raw, status: 'invalid' })
        continue
      }
      if (autoDedupe && seen.has(href)) {
        duplicates++
        previewRows.push({ displayNo: previewRows.length + 1, text: href, status: 'duplicate' })
        continue
      }
      seen.add(href)
      values.push(href)
      previewRows.push({ displayNo: previewRows.length + 1, text: href, status: 'valid' })
      if (values.length > 10000) {
        errorRef.current?.('网址数量超过单次上限 10,000 条。')
        valuesRef.current([], { duplicates: 0, invalid: 0, loaded: false })
        return
      }
    }
    const nextError = values.length === 0 ? '所选列没有可导入的网址。' : ''
    errorRef.current?.(nextError)
    setPreviewRows(previewRows)
    valuesRef.current(values, { duplicates, invalid, loaded: true })
  }, [rows, column, skipHeader, autoDedupe])

  function selectSheet(next: number) {
    const list = sheets[next]
    if (!list) return
    const pick = chooseColumn(list.rows, 'url')
    setSheet(next)
    setColumn(pick.column)
    skipRef.current(pick.header)
  }

  return (
    <div className="fw2-nt-file-preview">
      {busy && <div className="fw2-nt-file-loading" role="status">正在读取表格…</div>}
      {!busy && sheets.length > 0 && (
        <>
          <div className="fw2-nt-file-controls">
            <span className="fw2-nt-subselect-sm">
              <select aria-label="工作表" value={sheet} onChange={event => selectSheet(Number(event.target.value))}>
                {sheets.map((item, index) => <option key={`${item.name}-${index}`} value={index}>{item.name}</option>)}
              </select>
              <ChevronDown size={16} strokeWidth={1.8} aria-hidden="true" />
            </span>
            <span className="fw2-nt-subselect-sm fw2-nt-subselect-col">
              <select aria-label="数据列" value={column} onChange={event => setColumn(Number(event.target.value))}>
                {Array.from({ length: width }, (_, index) => {
                  const header = rows[0]?.[index]?.trim()
                  return (
                    <option key={index} value={index}>
                      {columnLetter(index)}{header && skipHeader ? ` · ${header.slice(0, 40)}` : ' 列'}
                    </option>
                  )
                })}
              </select>
              <ChevronDown size={16} strokeWidth={1.8} aria-hidden="true" />
            </span>
            <div className="fw2-nt-file-checks">
              <label className="fw2-nt-file-check">
                <input
                  type="checkbox"
                  aria-label="自动去重"
                  checked={autoDedupe}
                  onChange={event => onAutoDedupeChange(event.target.checked)}
                />
                自动去重
              </label>
              <label className="fw2-nt-file-check">
                <input
                  type="checkbox"
                  aria-label="跳过表头"
                  checked={skipHeader}
                  onChange={event => onSkipHeaderChange(event.target.checked)}
                />
                跳过表头
              </label>
            </div>
          </div>
          <div className="fw2-nt-file-rows" role="group" aria-label="表格导入预览">
            {previewRows.slice(0, 40).map(row => (
              <div key={`${row.displayNo}-${row.text}`} className={`fw2-nt-file-row is-${row.status}`}>
                <span className="fw2-nt-file-no">{row.displayNo}</span>
                <span className="fw2-nt-file-url">{row.text}</span>
                <span className={`fw2-nt-file-badge is-${row.status}`}>
                  {row.status === 'valid' && <Check size={15} strokeWidth={2.2} aria-hidden="true" />}
                  {row.status === 'duplicate' && <Copy size={14} strokeWidth={1.8} aria-hidden="true" />}
                  {row.status === 'invalid' && <span aria-hidden="true">!</span>}
                  {row.status === 'valid' ? '有效' : row.status === 'duplicate' ? '重复' : '无效'}
                </span>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  )
}