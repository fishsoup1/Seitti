#!/usr/bin/env node
// Style gate for docs/DESIGN_SYSTEM.md.
// Enforces the parts of the visual contract that a compiler cannot see:
//   1. every var(--token) used in web/ CSS is defined somewhere in web/ CSS
//   2. every color token in the dark base of theme-colors.css has a light-mode override
//   3. raw color literals (hex / rgb / hsl) only live in token files or inside the paydown budget
//   4. !important count never grows past the recorded budget
//   5. no inline style attributes in web/ sources (strict CSP: style-src 'self')
//   6. no backdrop-filter in web/ CSS (flat solid workbench)
//   7. no legacy --lg-* / --ambient-* tokens in web/ CSS
//   8. raw z-index count never grows past the recorded budget
//   9. theme/appearance selectors outside theme-colors.css never grow past the recorded budget
//   10. WCAG AA contrast holds across dark/light and all 6 built-in themes
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN_SOURCE = 'web/theme-colors.css';
const SOURCE_EXT = /\.(ts|tsx|js|mjs|html)$/;
const RAW_STYLE_ATTR = /(?:^|[\s{,(])style\s*=\s*(?:\{\{|["'])/;
const SET_STYLE_ATTR = /setAttribute\(\s*["']style["']/;

// Tokens that describe geometry or motion (or derive from color tokens) and therefore need no light override.
const THEME_INDEPENDENT = [
  /^--space-/, /^--header-h$/, /^--titlebar-h$/, /^--subrail-w$/, /^--page-pad-/, /^--section-gap$/, /^--card-pad-/,
  /^--row-(gap|xs|sm|md|lg)$/, /^--control-gap$/, /^--seg-h$/, /^--ctl-(sm|md|lg)$/, /^--radius-/,
  /^--z-/, /^--dur-/, /^--ease-/, /^--text-/, /^--fw-/, /^--lh-/, /^--modal-/,
];

const stripComments = css => css.replace(/\/\*[\s\S]*?\*\//g, '');
const stripDataUris = css => css.replace(/url\(\s*(["'])data:[\s\S]*?\1\s*\)/g, 'url(data:)');
const countRawColors = css => (stripDataUris(stripComments(css)).match(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/g) || []).length;
const countImportant = css => (stripComments(css).match(/!important/g) || []).length;
const countRawZIndex = css => (stripComments(css).match(/\bz-index\s*:\s*-?\d+\b/gi) || []).length;
const countThemeSelectors = css => (stripComments(css).match(/\[data-(?:resolved-appearance|theme)(?:=[^\]]+)?\]/g) || []).length;
const hasBackdropFilter = css => /\bbackdrop-filter\s*:/i.test(stripComments(css));
const hasForbiddenTokens = css => /--(?:lg|ambient)-[a-zA-Z0-9-]*/.test(stripComments(css));
const tokensDefinedIn = css => new Set([...stripComments(css).matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)].map(m => m[1]));

function blockBody(css, headerPattern) {
  return (stripComments(css).match(headerPattern) || [])[1] || '';
}

const CONTRAST_THEMES = ['opensilk', 't3-code', 't3-chat', 'grove', 'ocean', 'ember', 'iris'];
const CONTRAST_PAIRS = [
  ['--ink', '--bg', 4.5], ['--fg', '--bg', 4.5], ['--muted', '--bg', 4.5],
  ['--ink', '--card', 4.5], ['--fg', '--card', 4.5], ['--muted', '--card', 4.5],
  ['--sidebar-ink', '--rail-surface', 4.5], ['--on-primary', '--primary', 4.5],
  ['--on-primary-hover', '--primary-hover', 4.5], ['--code-ink', '--glass-well', 4.5],
  ['--dim', '--bg', 3.0], ['--sidebar-icon', '--rail-surface', 3.0],
  ['--ok', '--bg', 3.0], ['--warn', '--bg', 3.0], ['--bad', '--bg', 3.0],
];

function parseTokenMap(block) {
  const map = {};
  for (const m of stripComments(block).matchAll(/(--[a-zA-Z0-9-]+)\s*:\s*([^;]+);/g)) map[m[1]] = m[2].trim();
  return map;
}

function resolveHex(map, key, depth = 0) {
  if (depth > 5) return null;
  const val = map[key];
  if (!val) return null;
  const ref = /^var\(\s*(--[a-zA-Z0-9-]+)\s*\)$/.exec(val);
  if (ref) return resolveHex(map, ref[1], depth + 1);
  return /^#[0-9a-fA-F]{3,6}$/.test(val) ? val : null;
}

function contrastRatio(hexA, hexB) {
  const lum = hex => {
    let h = hex.slice(1);
    if (h.length === 3) h = h.split('').map(c => c + c).join('');
    const ch = [0, 2, 4].map(i => {
      const v = parseInt(h.slice(i, i + 2), 16) / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const a = lum(hexA);
  const b = lum(hexB);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function checkThemeContrast(sheet) {
  const out = [];
  const darkBase = parseTokenMap(blockBody(sheet, /:root,:host\{([\s\S]*?)\n\}/));
  const lightBase = { ...darkBase, ...parseTokenMap(blockBody(sheet, /html\[data-resolved-appearance="light"\] body \{([\s\S]*?)\n\}/)) };
  for (const mode of ['dark', 'light']) {
    for (const theme of CONTRAST_THEMES) {
      let map = mode === 'dark' ? { ...darkBase } : { ...lightBase };
      if (theme !== 'opensilk') {
        const pattern = new RegExp(`html\\[data-theme="${theme}"\\]\\[data-resolved-appearance="${mode}"\\] body \\{([\\s\\S]*?)\\n\\}`);
        map = { ...map, ...parseTokenMap(blockBody(sheet, pattern)) };
      }
      for (const [fg, bg, min] of CONTRAST_PAIRS) {
        const c1 = resolveHex(map, fg);
        const c2 = resolveHex(map, bg);
        if (!c1 || !c2) continue;
        const r = contrastRatio(c1, c2);
        if (r < min) out.push(`contrast ${mode}/${theme} ${fg}(${c1}) on ${bg}(${c2}): ${r.toFixed(2)} < ${min}`);
      }
    }
  }
  return out;
}

async function walk(dir, filter, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, filter, out);
    else if (filter(full)) out.push(full);
  }
  return out;
}

export async function runStyleCheck(root = PROJECT_ROOT) {
  const errors = [];
  const notes = [];
  const rel = file => path.relative(root, file).split(path.sep).join('/');

  const cssFiles = await walk(path.join(root, 'web'), f => f.endsWith('.css'));
  const css = new Map();
  for (const file of cssFiles) css.set(rel(file), await readFile(file, 'utf8'));

  // 1. every var(--token) resolves to a definition
  const defined = new Set();
  for (const text of css.values()) for (const name of tokensDefinedIn(text)) defined.add(name);
  const missing = new Set();
  for (const [file, text] of css) {
    for (const match of stripComments(text).matchAll(/var\(\s*(--[a-zA-Z0-9-]+)/g)) {
      if (!defined.has(match[1])) missing.add(`${match[1]} (used in ${file})`);
    }
  }
  for (const entry of missing) errors.push(`undefined token: ${entry}`);

  // 2. dark/light parity for color tokens in the canonical token sheet
  if (!css.has(TOKEN_SOURCE)) {
    errors.push(`missing token source: ${TOKEN_SOURCE}`);
  } else {
    const sheet = css.get(TOKEN_SOURCE);
    const dark = blockBody(sheet, /:root,:host\{([\s\S]*?)\n\}/);
    const light = blockBody(sheet, /html\[data-resolved-appearance="light"\] body \{([\s\S]*?)\n\}/);
    const darkTokens = [...stripComments(dark).matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)].map(m => m[1]);
    const lightTokens = new Set([...stripComments(light).matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)].map(m => m[1]));
    const darkOnly = darkTokens.filter(name => !lightTokens.has(name) && !THEME_INDEPENDENT.some(p => p.test(name)));
    for (const name of darkOnly) errors.push(`dark token without light override: ${name}`);
    for (const err of checkThemeContrast(sheet)) errors.push(err);
  }

  // 3 + 4 + 6 + 7 + 8 + 9. forbidden rules + ratchet budgets (may only go down)
  const budget = JSON.parse(await readFile(path.join(root, 'scripts/style-budget.json'), 'utf8'));
  const colorBudget = budget.colors || {};
  const importantBudget = budget.important || {};
  const zIndexBudget = budget.zIndex || {};
  const themeSelectorBudget = budget.themeSelectors || {};
  let rawTotal = 0;
  let rawBudgetTotal = 0;
  for (const [file, text] of css) {
    if (hasBackdropFilter(text)) errors.push(`backdrop-filter forbidden in ${file}`);
    if (hasForbiddenTokens(text)) errors.push(`forbidden legacy token (--lg-* / --ambient-*) in ${file}`);
    if (file === TOKEN_SOURCE) continue;
    const raw = countRawColors(text);
    const imp = countImportant(text);
    const zRaw = countRawZIndex(text);
    const themeSel = countThemeSelectors(text);
    rawTotal += raw;
    rawBudgetTotal += colorBudget[file] ?? 0;
    if (raw > (colorBudget[file] ?? 0)) errors.push(`raw colors in ${file}: ${raw} > budget ${colorBudget[file] ?? 0}`);
    if (imp > (importantBudget[file] ?? 0)) errors.push(`!important in ${file}: ${imp} > budget ${importantBudget[file] ?? 0}`);
    if (zRaw > (zIndexBudget[file] ?? 0)) errors.push(`raw z-index in ${file}: ${zRaw} > budget ${zIndexBudget[file] ?? 0}`);
    if (themeSel > (themeSelectorBudget[file] ?? 0)) errors.push(`theme/appearance selector outside token sheet in ${file}: ${themeSel} > budget ${themeSelectorBudget[file] ?? 0}`);
    if (raw < (colorBudget[file] ?? 0)) notes.push(`paydown ready: ${file} raw colors ${raw} / budget ${colorBudget[file]}`);
    if (imp < (importantBudget[file] ?? 0)) notes.push(`paydown ready: ${file} !important ${imp} / budget ${importantBudget[file]}`);
    if (zRaw < (zIndexBudget[file] ?? 0)) notes.push(`paydown ready: ${file} raw z-index ${zRaw} / budget ${zIndexBudget[file]}`);
    if (themeSel < (themeSelectorBudget[file] ?? 0)) notes.push(`paydown ready: ${file} theme selectors ${themeSel} / budget ${themeSelectorBudget[file]}`);
  }

  // 5. strict CSP: no inline style attributes in web/ sources
  const sourceFiles = await walk(path.join(root, 'web'), f => SOURCE_EXT.test(f));
  for (const file of sourceFiles) {
    const lines = (await readFile(file, 'utf8')).split('\n');
    lines.forEach((line, index) => {
      if (RAW_STYLE_ATTR.test(line) || SET_STYLE_ATTR.test(line)) {
        errors.push(`inline style attribute: ${rel(file)}:${index + 1}`);
      }
    });
  }

  return { errors, notes, stats: { cssFiles: css.size, sourceFiles: sourceFiles.length, rawTotal, rawBudgetTotal } };
}

async function main() {
  const result = await runStyleCheck();
  for (const note of result.notes) console.log(`style: ${note}`);
  if (result.errors.length) {
    console.error('style gate failed:');
    for (const error of result.errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  const { cssFiles, sourceFiles, rawTotal, rawBudgetTotal } = result.stats;
  console.log(`style gate ok: ${cssFiles} css files, ${sourceFiles} web sources, raw-color debt ${rawTotal}/${rawBudgetTotal}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}