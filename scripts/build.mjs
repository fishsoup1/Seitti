import {build} from 'esbuild';
import {templateCatalogPlugin} from './template-catalog-plugin.mjs';
import './visual-notices.mjs';
import {mkdir,readFile,readdir,writeFile} from 'node:fs/promises';
import {basename} from 'node:path';
import {fileURLToPath} from 'node:url';
process.chdir(fileURLToPath(new URL('../',import.meta.url)));
await mkdir('dist',{recursive:true});
let html=await readFile('web/index.html','utf8');
for(const file of ['NOTICE','LICENSE']){
  const text=(await readFile('third-party/open-vetta/'+file,'utf8'))
    .replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  html=html.replace('<!--THEME_'+file+'-->',()=>text);
}
if(html.includes('<!--THEME_'))throw Error('Missing Open Vetta attribution');
const notices=await Promise.all(['third-party/visual-workflow.NOTICE.txt','node_modules/@tauri-apps/api/LICENSE-MIT','third-party/resource-branding/NOTICE.txt','third-party/template-logos/NOTICE.txt']
  .map(path=>readFile(path,'utf8')));
if(!html.includes('<!--WORKFLOW_NOTICE-->'))throw Error('Missing workflow notices slot');
html=html.replace('<!--WORKFLOW_NOTICE-->',()=>notices.join('\n\n')
  .replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;'));
const bundle=await build({ plugins:[templateCatalogPlugin], write:false, assetNames:'brand-[name]', entryPoints:['web/ui.js'], bundle:true, minify:true, target:'chrome110',
  format:'iife', platform:'browser', jsx:'automatic', outfile:'dist/app.js',
  loader:{'.svg':'dataurl','.png':'file','.jpg':'file'},
  define:{'process.env.NODE_ENV':'"production"'}, legalComments:'inline', logLevel:'info' });
// Keep the desktop allowlist exact, including only assets emitted by this build.
const outputs=new Map(bundle.outputFiles.map(file=>[basename(file.path),file.contents]));
for(const file of await readdir('third-party/template-logos')){
  if(!/^template-[\w.-]+\.png$/.test(file))continue;
  outputs.set('brand-'+file,await readFile('third-party/template-logos/'+file));
}
const brandStaticFiles=new Map([
  ['favicon.svg','web/favicon.svg'],
  ['seitti-mark-black.svg','web/brand/mark-black.svg'],
  ['seitti-mark-white.svg','web/brand/mark-white.svg'],
  ['seitti-logo-black.svg','web/brand/logo-black.svg'],
  ['seitti-logo-white.svg','web/brand/logo-white.svg'],
]);
for(const [name,path] of brandStaticFiles)outputs.set(name,await readFile(path));
outputs.set('index.html',Buffer.from(html));
for(const name of outputs.keys()){
  if(!['index.html','app.css','app.js','favicon.svg'].includes(name)&&!/^brand-[\w.-]+\.(?:png|jpg)$/.test(name)&&!/^seitti-(?:mark|logo)-(?:black|white)\.svg$/.test(name))
    throw Error('Unexpected bundle asset: '+name);
}
for(const file of await readdir('dist',{withFileTypes:true})){
  if(!file.isFile()||!outputs.has(file.name))throw Error('Unexpected desktop asset: '+file.name);
}
await Promise.all([...outputs].map(async ([name,bytes])=>{
  const file='dist/'+name;
  try {
    if((await readFile(file)).equals(bytes))return;
  } catch(error) {
    if(error.code!=='ENOENT')throw error;
  }
  await writeFile(file,bytes);
}));

