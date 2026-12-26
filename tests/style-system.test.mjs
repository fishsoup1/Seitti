import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runStyleCheck} from '../scripts/check-style.mjs';

test('style gate holds: tokens resolve, dark/light parity, raw-color budget, zero inline styles',async()=>{
  const result=await runStyleCheck();
  assert.deepEqual(result.errors,[]);
  assert.equal(result.stats.rawTotal,result.stats.rawBudgetTotal,'budget must be ratcheted down once debt is paid');
});

test('token sheet is the single source for the flat workbench scale',async()=>{
  const css=await readFile('web/theme-colors.css','utf8');
  for(const token of [
    '--row-xs:28px','--row-sm:32px','--row-md:40px','--row-lg:48px','--seg-h:26px',
    '--radius-xs:6px','--radius-sm:10px','--radius-md:14px','--radius-lg:20px','--radius-xl:26px','--radius-pill:999px',
    '--ctl-sm:var(--row-sm)','--ctl-md:var(--row-md)','--ctl-lg:var(--row-lg)',
    '--overlay-scrim','--sidebar-active','--code-ink','--glass-sheet:#1b1c1f;','--glass-sheet: #ffffff;',
  ]) assert.ok(css.includes(token),token);
  assert.doesNotMatch(css,/--(?:lg|ambient)-/,'no liquid-glass or ambient effect tokens remain');
  // light theme, 6 palettes and contrast levels all live in the token sheet, not in component CSS
  const settings=await readFile('web/settings/settings-t3.css','utf8');
  assert.doesNotMatch(settings,/data-resolved-appearance="light"\] body\s*\{/);
  assert.doesNotMatch(settings,/data-theme="(t3-code|grove|ocean|ember|iris)"/);
  for(const theme of ['t3-code','t3-chat','grove','ocean','ember','iris'])
    assert.match(css,new RegExp(`data-theme="${theme}"`),theme);
});

test('ui.css and workspace-shell.css carry no raw colors and keep their contract selectors',async()=>{
  const ui=await readFile('web/ui.css','utf8');
  const shell=await readFile('web/workspace-shell.css','utf8');
  for(const [name,css] of [['ui.css',ui],['workspace-shell.css',shell]]){
    assert.doesNotMatch(css.replace(/url\(\s*(["'])data:[\s\S]*?\1\s*\)/g,'').replace(/\/\*[\s\S]*?\*\//g,''),
      /#[0-9a-fA-F]{3,8}\b|\brgba?\(/,`${name} must reference tokens only`);
  }
  assert.match(ui,/body > :is\(#workflow,#tools\)/);
  assert.match(shell,/#webLabViewport\{\s*background:var\(--glass-well\);\s*\}/);
  assert.doesNotMatch(shell,/workspaceGlassRoot/);
});

test('design system doc pins the flat workbench contract and the non-negotiables',async()=>{
  const doc=await readFile('docs/DESIGN_SYSTEM.md','utf8');
  assert.match(doc,/经典浅色扁平工作台/);
  assert.doesNotMatch(doc,/liquidglass\.onemorethink\.dev/);
  for(const rule of ['全部实色','不使用液态玻璃','一行一高度','8px','style:check'])
    assert.ok(doc.includes(rule),rule);
});