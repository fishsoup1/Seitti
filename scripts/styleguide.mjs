import { build } from 'esbuild';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));

await mkdir('dist-styleguide', { recursive: true });
await build({
  entryPoints: ['web/primitives/styleguide-entry.tsx'],
  bundle: true,
  minify: true,
  target: 'chrome110',
  format: 'iife',
  platform: 'browser',
  jsx: 'automatic',
  outfile: 'dist-styleguide/styleguide.js',
  loader: { '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl' },
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'info',
});

const html = `<!doctype html>
<html lang="zh-CN" data-resolved-appearance="light">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'">
  <title>OpenSilk 样式规范展厅 · v5.1</title>
  <link rel="stylesheet" href="./styleguide.css">
</head>
<body class="os-spec-body">
  <div id="styleguideRoot"></div>
  <script src="./styleguide.js"></script>
</body>
</html>
`;

await writeFile('dist-styleguide/index.html', html, 'utf8');
console.log('styleguide built: dist-styleguide/{index.html,styleguide.css,styleguide.js}');
