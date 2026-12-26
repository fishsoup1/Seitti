import { inflateSync, strFromU8 } from 'fflate'
import type { M3TemplateItem } from './m3-ecosystem'

type Detail = Pick<M3TemplateItem, 'recipe' | 'previewRows' | 'usageSteps' | 'cautionNotes'>

function unpack(encoded: string): string {
  const raw = atob(encoded)
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  return strFromU8(inflateSync(bytes))
}

// All items share the four accessors. Listing, sorting and searching never
// read a detail block. Each catalog instance keeps its own mutable data.
export function packedCatalog(encodedIndex: string, blocks: string[], blockSize: number) {
  const index = unpack(encodedIndex)
  return (): M3TemplateItem[] => {
    const items: M3TemplateItem[] = JSON.parse(index)
    const positions = new Map<string, number>()
    const cache: Detail[][] = []
    function field(key: keyof Detail) {
      return {
        enumerable: true,
        get(this: M3TemplateItem) {
          const i = positions.get(this.id)!
          const block = Math.floor(i / blockSize)
          const data = cache[block] ??= JSON.parse(unpack(blocks[block]!)) as Detail[]
          return data[i % blockSize]![key]
        },
      }
    }
    const descriptors = {
      recipe: field('recipe'), previewRows: field('previewRows'),
      usageSteps: field('usageSteps'), cautionNotes: field('cautionNotes'),
    }
    items.forEach((item, i) => {
      positions.set(item.id, i)
      Object.defineProperties(item, descriptors)
    })
    return items
  }
}
