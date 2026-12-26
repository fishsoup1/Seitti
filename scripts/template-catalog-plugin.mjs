import { build } from 'esbuild'
import { dirname } from 'node:path'
import { deflateRawSync } from 'node:zlib'

// Compile the same catalog factory used in development. No network fetch or
// additional files are needed by the desktop WebView.
export const templateCatalogPlugin = {
  name: 'template-catalog',
  setup(builder) {
    builder.onLoad({ filter: /[\\/]flow-workbench[\\/]template-catalog\.ts$/ }, async ({ path }) => {
      const source = await build({
        entryPoints: [path], bundle: true, write: false, platform: 'node', format: 'esm',
      })
      const { createBuiltinCatalog, ...categories } = await import(
        'data:text/javascript;base64,' + Buffer.from(source.outputFiles[0].contents).toString('base64')
      )
      const catalog = createBuiltinCatalog()
      const blocks = []
      const summaries = []
      const blockSize = 32
      for (let start = 0; start < catalog.length; start += blockSize) {
        const details = catalog.slice(start, start + blockSize).map(item => {
          const { recipe, usageSteps, cautionNotes, previewRows, ...summary } = item
          summaries.push(summary)
          return { recipe, usageSteps, cautionNotes, previewRows }
        })
        blocks.push(deflateRawSync(JSON.stringify(details)).toString('base64'))
      }
      return {
        resolveDir: dirname(path),
        contents: [
          "import { packedCatalog } from './template-catalog-reader'",
          ...Object.entries(categories).map(([name, value]) => `export const ${name} = ${JSON.stringify(value)}`),
          `export const createBuiltinCatalog = packedCatalog(${JSON.stringify(deflateRawSync(JSON.stringify(summaries)).toString('base64'))}, ${JSON.stringify(blocks)}, ${blockSize})`,
        ].join('\n'),
      }
    })
  },
}

