import { validateDocV2 } from './dsl'
import type { WorkflowDocV2 } from './dsl'
import { computeContentDigest } from './recipes-and-trace'

export type SessionTreeEntry = {
  id: string
  parentId: string | null
  branchName: string
  label: string
  createdAtIso: string
  rowCount: number
  nullRatio: number
  doc: WorkflowDocV2
}

export type DomCompactionResult = {
  compactedHtml: string
  originalChars: number
  compactedChars: number
  reductionPercent: number
  collapsedGroups: number
}

/**
 * 1. Pi-style Append-Only Tree-Structured `.jsonl` Session History (`id` + `parentId` DAG).
 */
export class SessionTreeDag {
  private entries: SessionTreeEntry[] = []
  private headId: string | null = null

  constructor(initialDoc?: WorkflowDocV2, label = '初始主干') {
    if (initialDoc) {
      this.appendCommit('main', label, initialDoc, { rowCount: 0, nullRatio: 0 })
    }
  }

  get currentHeadId(): string | null {
    return this.headId
  }

  listAll(): readonly SessionTreeEntry[] {
    return this.entries
  }

  getEntry(id: string): SessionTreeEntry | undefined {
    return this.entries.find(e => e.id === id)
  }

  appendCommit(
    branchName: string,
    label: string,
    doc: WorkflowDocV2,
    metrics: { rowCount: number; nullRatio: number },
    explicitParentId?: string | null
  ): SessionTreeEntry {
    const checked = validateDocV2(doc)
    const parentId = explicitParentId !== undefined ? explicitParentId : this.headId
    const id = `node_${this.entries.length + 1}_${computeContentDigest(
      `${parentId ?? 'root'}:${label}:${JSON.stringify(checked)}`
    ).slice(0, 6)}`
    const entry: SessionTreeEntry = {
      id,
      parentId,
      branchName: branchName.trim() || 'main',
      label: label.trim() || '规则变更',
      createdAtIso: new Date().toISOString().slice(0, 19).replace('T', ' '),
      rowCount: metrics.rowCount,
      nullRatio: metrics.nullRatio,
      doc: structuredClone(checked),
    }
    this.entries.push(entry)
    this.headId = id
    return entry
  }

  forkBranch(
    fromNodeId: string,
    newBranchName: string,
    label: string,
    doc: WorkflowDocV2,
    metrics: { rowCount: number; nullRatio: number }
  ): SessionTreeEntry {
    const base = this.getEntry(fromNodeId)
    if (!base) throw new Error(`找不到分支源节点：${fromNodeId}`)
    return this.appendCommit(newBranchName, label, doc, metrics, base.id)
  }

  checkout(nodeId: string): SessionTreeEntry {
    const target = this.getEntry(nodeId)
    if (!target) throw new Error(`找不到历史树节点：${nodeId}`)
    this.headId = target.id
    return target
  }

  getLineage(nodeId?: string | null): SessionTreeEntry[] {
    const start = nodeId ?? this.headId
    if (!start) return []
    const byId = new Map(this.entries.map(e => [e.id, e]))
    const chain: SessionTreeEntry[] = []
    let cur = byId.get(start)
    let guard = 0
    while (cur && guard++ < 500) {
      chain.unshift(cur)
      cur = cur.parentId ? byId.get(cur.parentId) : undefined
    }
    return chain
  }

  toJsonl(): string {
    return this.entries.map(e => JSON.stringify(e)).join('\n') + (this.entries.length ? '\n' : '')
  }

  static fromJsonl(jsonlText: string): SessionTreeDag {
    const dag = new SessionTreeDag()
    const lines = jsonlText
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(Boolean)
    for (const line of lines) {
      const parsed = JSON.parse(line) as SessionTreeEntry
      validateDocV2(parsed.doc)
      dag.entries.push(parsed)
      dag.headId = parsed.id
    }
    return dag
  }
}

/**
 * 2. Pi-style Deterministic DOM Context Compactor (`compactDomForModel`):
 *    Folds repetitive sibling elements (e.g. 50 `<li>` items -> 2 representatives + `data-repeat-count="50"`)
 *    and strips scripts/SVGs/long inline blobs, cutting prompt size by 85-95%.
 */
export function compactDomForModel(html: string, maxRepetitiveSiblings = 2): DomCompactionResult {
  const originalChars = html.length
  const doc = new DOMParser().parseFromString(html, 'text/html')

  for (const noisy of Array.from(
    doc.querySelectorAll('script, style, noscript, svg, path, canvas, iframe')
  )) {
    noisy.remove()
  }

  let collapsedGroups = 0
  const shapeKey = (el: Element): string => {
    const childTags = Array.from(el.children)
      .slice(0, 6)
      .map(c => c.localName)
      .join(',')
    return `${el.localName}|${childTags}`
  }

  for (const parent of Array.from(doc.querySelectorAll('body, body *'))) {
    const kids = Array.from(parent.children)
    if (kids.length <= maxRepetitiveSiblings + 1) continue

    const groups = new Map<string, Element[]>()
    for (const k of kids) {
      const sk = shapeKey(k)
      const list = groups.get(sk) ?? []
      list.push(k)
      groups.set(sk, list)
    }

    for (const [, cohort] of groups.entries()) {
      if (cohort.length > maxRepetitiveSiblings) {
        collapsedGroups++
        cohort[0]!.setAttribute('data-repeat-count', String(cohort.length))
        for (const extra of cohort.slice(maxRepetitiveSiblings)) {
          extra.remove()
        }
      }
    }
  }

  // Trim overly long attributes & text nodes
  for (const el of Array.from(doc.querySelectorAll('body *'))) {
    for (const attr of Array.from(el.attributes)) {
      if (attr.name === 'style' || attr.value.startsWith('data:')) {
        el.removeAttribute(attr.name)
      } else if (attr.value.length > 96) {
        el.setAttribute(attr.name, attr.value.slice(0, 96) + '…')
      }
    }
  }

  const compactedHtml = (doc.body?.innerHTML ?? '')
    .replace(/\s+/g, ' ')
    .replace(/>\s+</g, '><')
    .trim()
  const compactedChars = compactedHtml.length
  const reductionPercent =
    originalChars > 0
      ? Math.max(0, Math.round(((originalChars - compactedChars) / originalChars) * 1000) / 10)
      : 0

  return {
    compactedHtml,
    originalChars,
    compactedChars,
    reductionPercent,
    collapsedGroups,
  }
}
