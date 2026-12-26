import { Fragment, createElement, useLayoutEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { marked } from 'marked'

type Token = {
  type: string; raw: string; text?: string; tokens?: Token[]; depth?: number; start?: number | ''
  ordered?: boolean; items?: Token[]; header?: Cell[]; rows?: Cell[][]; href?: string
}
type Cell = { text: string; tokens: Token[] }
type Block = { line: number; token: Token }
const lines = (value: string) => value.split('\n').length - 1

export function resourceBlocks(body: string, format: string | null): Block[] {
  const source = body.replace(/\r\n?/g, '\n').replace(/^[ \t]+$/gm, '')
  if (format === 'txt') {
    const chunks = source.split('\n')
    const result: Block[] = []
    for (let i = 0; i < chunks.length; i += 24) {
      result.push({ line: i + 1, token: { type: 'plain', raw: '', text: chunks.slice(i, i + 24).join('\n') } })
    }
    return result
  }
  let line = 1
  let offset = 0
  return (marked.lexer(source, { gfm: true }) as Token[]).map(token => {
    const found = source.indexOf(token.raw, offset)
    if (found >= 0) {
      line += lines(source.slice(offset, found))
      offset = found + token.raw.length
    } else {
      offset += token.raw.length
    }
    const block = { line, token }
    line += lines(token.raw)
    return block
  }).filter(block => !['space', 'def'].includes(block.token.type))
}

export function resourceAnchor(blocks: Block[], line: number) {
  for (let i = blocks.length - 1; i >= 0; i--) if (blocks[i]!.line <= line) return i
  return -1
}

function headingText(token: Token): string {
  return token.tokens?.map(headingText).join('') || token.text || ''
}

function content(token: Token, mark: (text: string) => ReactNode, openWeb: (url: string) => void): ReactNode {
  const nested = () => token.tokens?.length
    ? token.tokens.map((child, i) => <Fragment key={i}>{content(child, mark, openWeb)}</Fragment>)
    : mark(token.text ?? '')
  const cells = (row: Cell[], tag: 'td' | 'th') => row.map((cell, i) =>
    createElement(tag, { key: i }, (cell.tokens ?? []).map((t, j) => <Fragment key={j}>{content(t, mark, openWeb)}</Fragment>)))
  switch (token.type) {
    case 'heading': return createElement('h' + Math.min(6, Math.max(2, (token.depth ?? 1) + 1)), null, nested())
    case 'paragraph': return <p>{nested()}</p>
    case 'strong': return <strong>{nested()}</strong>
    case 'em': return <em>{nested()}</em>
    case 'del': return <del>{nested()}</del>
    case 'br': return <br />
    case 'hr': return <hr />
    case 'blockquote': return <blockquote>{nested()}</blockquote>
    case 'code': return <pre><code>{mark(token.text ?? '')}</code></pre>
    case 'plain': return <pre className="resource-plain">{mark(token.text ?? '')}</pre>
    case 'codespan': return <code>{mark(token.text ?? '')}</code>
    case 'list': return createElement(token.ordered ? 'ol' : 'ul', { start: typeof token.start === 'number' ? token.start : undefined },
      (token.items ?? []).map((item, i) => <li key={i}>{content(item, mark, openWeb)}</li>))
    case 'table': return <div className="resource-table-scroll"><table><thead><tr>{cells(token.header ?? [], 'th')}</tr></thead>
      <tbody>{token.rows?.map((row, i) => <tr key={i}>{cells(row, 'td')}</tr>)}</tbody></table></div>
    case 'link': return /^https:\/\//i.test(token.href ?? '')
      ? <button type="button" className="resource-inline-link" onClick={() => openWeb(token.href ?? '')}>{nested()}</button>
      : <span>{nested()}</span>
    case 'image': return <span>{mark(token.text ?? '')}</span>
    case 'html': return mark(token.raw)
    default: return nested()
  }
}

const asciiFold = (text: string) => text.replace(/[A-Z]/g, value => value.toLowerCase())

export function ResourceReader({ body, format, line, match, openWeb }: {
  body: string; format: string | null; line: number | null; match: string; openWeb: (url: string) => void
}) {
  const blocks = useMemo(() => resourceBlocks(body, format), [body, format])
  const origin = line ? resourceAnchor(blocks, line) : -1
  const [find, setFind] = useState('')
  const [hitIndex, setHitIndex] = useState(0)
  const hits = useMemo(() => {
    const term = asciiFold(find.trim())
    if (!term) return []
    return blocks.flatMap(({ token }, index) => asciiFold(token.raw || token.text || '').includes(term) ? [index] : [])
  }, [blocks, find])
  const anchor = find.trim() ? hits[hitIndex] ?? -1 : origin
  // Scroll only when the active result changes. Parents may re-render while the
  // reader is manually following the outline; those renders must not steal its position.
  useLayoutEffect(() => {
    if (anchor < 0) return
    const block = document.getElementById('resource-block-' + anchor)
    const target = block?.querySelector('mark') ?? block
    target?.scrollIntoView?.({ block: 'nearest' })
  }, [blocks, anchor, find, match])
  const headings = blocks.flatMap((block, index) => block.token.type === 'heading' ? [{ label: headingText(block.token), index }] : [])
  const scroll = (index: number) => document.getElementById('resource-block-' + index)?.scrollIntoView?.({ block: 'start' })
  const mark = (value: string): ReactNode => {
    const query = asciiFold(find.trim() || match)
    if (!query) return value
    const hit = asciiFold(value).indexOf(query)
    return hit < 0 ? value : <>{value.slice(0, hit)}<mark>{value.slice(hit, hit + query.length)}</mark>{value.slice(hit + query.length)}</>
  }
  const moveMatch = (step: number) => setHitIndex((hitIndex + step + hits.length) % hits.length)
  return <>
    <div className="resource-find" role="search" aria-label="查找当前文档">
      <input type="search" aria-label="查找本文" placeholder="查找本文" maxLength={160} value={find}
        onChange={event => { setFind(event.target.value); setHitIndex(0) }}
        onKeyDown={event => { if (event.key === 'Enter' && hits.length) moveMatch(event.shiftKey ? -1 : 1) }} />
      {find.trim() && <>
        <small role="status">{hits.length ? `${hitIndex + 1} / ${hits.length} 段` : '未找到'}</small>
        <button type="button" disabled={hits.length < 2} onClick={() => moveMatch(-1)}>上一处</button>
        <button type="button" disabled={hits.length < 2} onClick={() => moveMatch(1)}>下一处</button>
      </>}
    </div>
    {headings.length > 1 && <details className="resource-outline">
      <summary>文档大纲</summary>
      <ul>{headings.map(({ label, index }) => <li key={index}><button type="button" onClick={() => scroll(index)}>{label}</button></li>)}</ul>
    </details>}
    <div className="resource-reader">
      {blocks.map(({ token }, index) => <div key={index} id={'resource-block-' + index}
        data-search-hit={index === anchor || undefined}>{content(token, index === anchor ? mark : v => v, openWeb)}</div>)}
    </div>
  </>
}
