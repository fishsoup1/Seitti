#!/usr/bin/env node
/**
 * OpenSilk O0 OSS License & Compliance Gate (M0)
 * Verifies:
 * 1. Zero AGPL-3.0 references or EasySpider leftovers in source/build/third-party/lockfile.
 * 2. Zero commercial competitor domain hardcoding in source/scripts.
 * 3. Every direct dependency in package.json, Cargo.toml, and third-party/ is registered in docs/OSS_LICENSES.md.
 */
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const errors = [];

async function exists(relPath) {
  try {
    await stat(path.join(ROOT, relPath));
    return true;
  } catch {
    return false;
  }
}

async function walkFiles(relDir) {
  const out = [];
  const absDir = path.join(ROOT, relDir);
  if (!(await exists(relDir))) return out;
  const entries = await readdir(absDir, { withFileTypes: true });
  for (const entry of entries) {
    const childRel = path.join(relDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walkFiles(childRel)));
    } else if (entry.isFile()) {
      out.push(childRel);
    }
  }
  return out;
}

function parseCargoDirectDeps(tomlText) {
  const deps = new Set();
  let inDepSection = false;
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const sectionMatch = line.match(/^\[([^\]]+)\]$/);
    if (sectionMatch) {
      const sec = sectionMatch[1];
      inDepSection =
        sec === "dependencies" ||
        sec === "build-dependencies" ||
        sec === "dev-dependencies" ||
        sec.endsWith(".dependencies") ||
        sec.endsWith(".build-dependencies");
      continue;
    }
    if (!inDepSection) continue;
    const keyMatch = line.match(/^([A-Za-z0-9_-]+)\s*=/);
    if (keyMatch) deps.add(keyMatch[1]);
  }
  return [...deps].sort();
}

// 1. Forbidden directory / file checks
if (await exists("third-party/easyspider")) {
  errors.push("Forbidden AGPL-3.0 directory still exists: third-party/easyspider");
}

// 2. Scan source, scripts, third-party for AGPL & competitor domain hardcoding
const scanRoots = ["src", "web", "scripts", "third-party"];
const selfScript = path.normalize("scripts/check-licenses.mjs");
const agplRe = /\bAGPL(?:-[0-9.]+)?\b|Affero General Public License/i;
const easySpiderAssetRe = /third-party[\\/]easyspider/i;
const competitorDomainRe = /(?:https?:\/\/)?(?:[a-z0-9-]+\.)*(?:bazhuayu\.com|octoparse\.com|octoparse\.jp)\b/i;

for (const dir of scanRoots) {
  for (const relFile of await walkFiles(dir)) {
    if (path.normalize(relFile) === selfScript) continue;
    if (/\.(ico|png|jpg|jpeg|webp|woff2?|ttf|exe|dll|zip|sqlite)$/i.test(relFile)) continue;
    const content = await readFile(path.join(ROOT, relFile), "utf8");
    if (agplRe.test(content)) {
      errors.push(`Forbidden AGPL reference detected in ${relFile}`);
    }
    if (easySpiderAssetRe.test(content)) {
      errors.push(`Forbidden third-party/easyspider reference detected in ${relFile}`);
    }
    if (competitorDomainRe.test(content)) {
      errors.push(`Forbidden competitor domain reference detected in ${relFile}`);
    }
  }
}

// 3. Check package-lock.json has zero AGPL packages
const lockJson = JSON.parse(await readFile(path.join(ROOT, "package-lock.json"), "utf8"));
for (const [pkgPath, meta] of Object.entries(lockJson.packages || {})) {
  if (!pkgPath) continue;
  const lic = String(meta?.license || "");
  if (/AGPL/i.test(lic)) {
    errors.push(`AGPL package found in package-lock.json: ${pkgPath} (${lic})`);
  }
}

// 4. Verify docs/OSS_LICENSES.md exists and registers every direct dependency & third-party component
const ledgerPath = path.join(ROOT, "docs/OSS_LICENSES.md");
if (!(await exists("docs/OSS_LICENSES.md"))) {
  errors.push("Missing authoritative license ledger: docs/OSS_LICENSES.md");
} else {
  const ledger = await readFile(ledgerPath, "utf8");
  const pkgJson = JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf8"));
  const npmDeps = [
    ...Object.keys(pkgJson.dependencies || {}),
    ...Object.keys(pkgJson.devDependencies || {}),
  ].sort();

  for (const dep of npmDeps) {
    if (!ledger.includes(`\`${dep}\``)) {
      errors.push(`Unregistered npm dependency in docs/OSS_LICENSES.md: ${dep}`);
    }
  }

  const cargoToml = await readFile(path.join(ROOT, "Cargo.toml"), "utf8");
  const cargoDeps = parseCargoDirectDeps(cargoToml);
  for (const crate of cargoDeps) {
    if (!ledger.includes(`\`${crate}\``)) {
      errors.push(`Unregistered Cargo crate in docs/OSS_LICENSES.md: ${crate}`);
    }
  }

  const tpEntries = await readdir(path.join(ROOT, "third-party"), { withFileTypes: true });
  for (const entry of tpEntries) {
    if (!entry.isDirectory()) continue;
    if (!ledger.includes(`\`${entry.name}\``)) {
      errors.push(`Unregistered third-party directory in docs/OSS_LICENSES.md: third-party/${entry.name}`);
    }
  }
}

if (errors.length > 0) {
  console.error("OpenSilk OSS license & compliance check FAILED:");
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log("OpenSilk OSS license & compliance check PASSED (0 AGPL references, 0 competitor domains, all dependencies registered).");
