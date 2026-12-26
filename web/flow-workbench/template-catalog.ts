import { TEMPLATE_GALLERY_SEEDS } from './template-gallery'
import type { TemplateGallerySeed } from './template-gallery'
import type { M3TemplateItem } from './m3-ecosystem'
import { defaultValuesFor, renderTemplateUrl } from './template-url'
import { templateLogoForSite } from './template-logos'

export { PRIMARY_TEMPLATE_CATEGORIES, SECONDARY_TEMPLATE_CATEGORIES, TEMPLATE_GALLERY_CATEGORIES } from './template-gallery'

function seedToItem(seed: TemplateGallerySeed): M3TemplateItem {
  const paramHints = seed.paramHints.map(p => ({ ...p }))
  let sampleUrl = seed.recipe.urlTemplate
  try {
    sampleUrl = renderTemplateUrl(seed.recipe, defaultValuesFor(paramHints), 1)
  } catch {
    sampleUrl = seed.recipe.urlTemplate
  }
  return {
    id: seed.id,
    name: seed.name,
    category: seed.category,
    tags: [...seed.tags],
    desc: seed.desc,
    engineHint: seed.engineHint,
    uses: 0,
    favorite: false,
    updatedAt: seed.updatedAt,
    sampleUrl,
    paramHints,
    previewColumns: seed.recipe.fields.map(field => field.name),
    previewRows: seed.previewRows.map(row => ({ ...row })),
    usageSteps: [...seed.usageSteps],
    cautionNotes: [...seed.cautionNotes],
    site: seed.site,
    brandGlyph: seed.brandGlyph,
    brandTone: seed.brandTone,
    logo: templateLogoForSite(seed.site),
    likes: seed.likes,
    publishedAt: seed.publishedAt,
    recipe: seed.recipe,
  }
}

export function createBuiltinCatalog(): M3TemplateItem[] {
  return TEMPLATE_GALLERY_SEEDS.map(seedToItem)
}
