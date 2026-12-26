export type VisibleDraftField = {
  name: string
  selector: string
  selectorType: 'css' | 'xpath'
  extract: 'text'
}

export type VisibleDraftResult = {
  ir: {
    version: string
    name: string
    localOnly: boolean
    startUrl: string
    nodes: Array<{
      type: string
      id: string
      url?: string
      itemSelector?: string
      selectorType?: 'css' | 'xpath'
      fields?: VisibleDraftField[]
    }>
  }
  sourceUrl: string
  sample: string
  inFrame: boolean
  rows: string[][]
  matched: number
  positional: boolean
  fields: VisibleDraftField[]
}

export function visibleDraft(value: unknown, doc?: Document): VisibleDraftResult
