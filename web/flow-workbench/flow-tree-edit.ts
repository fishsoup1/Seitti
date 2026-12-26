import type { ActionNode, WorkflowDocV2 } from './dsl'

export const copiedOutlineId=(id:string)=>/_osdup[0-9a-z]+_/.test(id)

export type FlowDropPosition = 'before' | 'after' | 'inside'

function findNode(node: ActionNode, id: string): ActionNode | null {
  if (node.id === id) return node
  if (node.type === 'navigate' || node.type === 'loop') {
    for (const child of node.children) {
      const hit = findNode(child, id)
      if (hit) return hit
    }
  } else if (node.type === 'condition') {
    for (const branch of node.branches) {
      for (const child of branch.children) {
        const hit = findNode(child, id)
        if (hit) return hit
      }
    }
  }
  return null
}

export function flowNodeContains(node: ActionNode, id: string): boolean {
  return Boolean(findNode(node, id))
}

type NodeLocation = { arr: ActionNode[]; idx: number }

export function locateParent(node: ActionNode, id: string): NodeLocation | null {
  if (node.type === 'navigate' || node.type === 'loop') {
    const idx = node.children.findIndex(child => child.id === id)
    if (idx !== -1) return { arr: node.children, idx }
    for (const child of node.children) {
      const hit = locateParent(child, id)
      if (hit) return hit
    }
  } else if (node.type === 'condition') {
    for (const branch of node.branches) {
      const idx = branch.children.findIndex(child => child.id === id)
      if (idx !== -1) return { arr: branch.children, idx }
      for (const child of branch.children) {
        const hit = locateParent(child, id)
        if (hit) return hit
      }
    }
  }
  return null
}

/**
 * Moves a flow step relative to another node, mutating a cloned workflow only.
 * `inside` drops into a loop/navigate/condition container; `before`/`after` move
 * into the target's sibling list. Dropping onto the root means after 打开网页
 * (before/inside) or the end of the root flow (after).
 */
export function moveFlowNode(
  doc: WorkflowDocV2,
  sourceId: string,
  targetId: string,
  position: FlowDropPosition
): WorkflowDocV2 | null {
  if (!sourceId || !targetId || sourceId === targetId || sourceId === doc.root.id) return null
  const root = structuredClone(doc.root)
  const source = findNode(root, sourceId)
  if (!source) return null
  if (flowNodeContains(source, targetId)) return null

  const sourceLoc = locateParent(root, sourceId)
  if (!sourceLoc) return null
  const [moved] = sourceLoc.arr.splice(sourceLoc.idx, 1)
  if (!moved) return null

  if (targetId === root.id) {
    if (position === 'before') root.children.unshift(moved)
    else root.children.push(moved)
    return { ...doc, root }
  }

  if (position === 'inside') {
    const container = findNode(root, targetId)
    if (!container) return null
    if (container.type === 'loop' || container.type === 'navigate') {
      container.children.push(moved)
      return { ...doc, root }
    }
    if (container.type === 'condition' && container.branches[0]) {
      container.branches[0].children.push(moved)
      return { ...doc, root }
    }
    return null
  }

  const targetLoc = locateParent(root, targetId)
  if (!targetLoc) return null
  targetLoc.arr.splice(position === 'before' ? targetLoc.idx : targetLoc.idx + 1, 0, moved)
  return { ...doc, root }
}