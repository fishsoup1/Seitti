import {readFile,writeFile,readdir} from 'node:fs/promises'
import {strict as assert} from 'node:assert'
import {createHash} from 'node:crypto'
const lock=JSON.parse(await readFile('./package-lock.json','utf8'))
const groups=new Map(), manifest=[]
for(const [key,p] of Object.entries(lock.packages)){
  if(!key||p.dev||key==='node_modules/@tauri-apps/api')continue
  const approvedDiff=key==='node_modules/diff'&&p.license==='BSD-3-Clause'
  const officialSheetJs=key==='node_modules/xlsx'
    && p.version==='0.20.3' && p.license==='Apache-2.0'
    && p.resolved==='https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz'
    && p.integrity==='sha512-oLDq3jw7AcLqKWH2AhCpVTZl8mf6X2YReP+Neh0SJUzV/BdZYjth94tG5toiMB1PPrYtxOCfaoUCkvtuH+3AJA=='
  const approvedLucide=(key==='node_modules/lucide-react'&&p.version==='1.94.0'&&p.license==='ISC'
    && p.resolved==='https://registry.npmmirror.com/lucide-react/-/lucide-react-1.94.0.tgz'
    && p.integrity==='sha512-24k8ZpNKUwjFWDVjNwywaE6Do7tWZNidqAk2oRWxvRd8u6xVOnmrcqUHpnwAJey76Kv3HHGZb0F/doLvuunJSQ==')
    || (key==='node_modules/lucide'&&p.version==='1.94.0'&&p.license==='ISC'
    && p.resolved==='https://registry.npmmirror.com/lucide/-/lucide-1.94.0.tgz'
    && p.integrity==='sha512-6a4rhydWOAAtbpOF2hZ8ngxpKsTk7Cy6M7KUcDVp+FZgSp13HvSsOAr8DMZoboFz4rwC/PnDe2A8LCsLkiV53A==')
  assert.ok(['MIT','0BSD'].includes(p.license)||approvedDiff||officialSheetJs||approvedLucide,'unexpected runtime licence for '+key)
  assert.ok((p.resolved.startsWith('https://registry.npmjs.org/')||officialSheetJs||approvedLucide)&&p.integrity.startsWith('sha512-'))
  const texts=await Promise.all((await readdir(key)).sort().filter(x=>/^(license|notice|copyright)/i.test(x))
    .map(f=>readFile(key+'/'+f,'utf8').then(t=>t.trim().replaceAll('\r\n','\n'))))
  assert.ok(texts.length,'missing license for '+key)
  const legal=texts.join('\n\n')
  const name=key.slice('node_modules/'.length)+'@'+p.version+' · '+p.license
  if(!groups.has(legal))groups.set(legal,[])
  groups.get(legal).push(name)
  manifest.push([name,p.resolved,p.integrity].join('\n'))
}
// This is the unmodified browser build from the official npm tarball, not
// js-beautify's Node CLI. It can be embedded without loading CLI dependencies.
const upstream='third-party/toolbox-js-beautify/'
const source=JSON.parse(await readFile(upstream+'SOURCE.json','utf8'))
assert.equal(source.name,'js-beautify')
assert.equal(source.license,'MIT')
assert.ok(/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(source.integrity))
assert.equal(source.url,'https://registry.npmjs.org/js-beautify/-/js-beautify-'+source.version+'.tgz')
for(const file of ['beautifier.cjs','LICENSE']){
  const bytes=await readFile(upstream+file)
  assert.equal(createHash('sha256').update(bytes).digest('hex'),source.files[file].sha256)
}
const vendored='js-beautify@'+source.version+' · MIT · official browser bundle'
const vendoredLicense=(await readFile(upstream+'LICENSE','utf8')).trim().replaceAll('\r\n','\n')
if(!groups.has(vendoredLicense))groups.set(vendoredLicense,[])
groups.get(vendoredLicense).push(vendored)
manifest.push([vendored,source.url,source.integrity].join('\n'))
const licenses=[...groups].map(([body,names])=>names.join('\n')+'\n\n'+body).join('\n\n')
const heading='OpenSilk · toolbox & runtime · unmodified npm packages\n'
const file='third-party/visual-workflow.NOTICE.txt'
const output=heading+'\n'+licenses+'\n\nPackage sources & integrity\n\n'+manifest.join('\n\n')+'\n'
if(process.argv.includes('--write'))await writeFile(file,output)
assert.equal(await readFile(file,'utf8').then(x=>x.replaceAll('\r\n','\n')),output)
console.log('Runtime notices verified:',manifest.length)
