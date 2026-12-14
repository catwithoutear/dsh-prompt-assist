#!/usr/bin/env node
/**
 * Automatically align @catwithoutear/dsh-prompt-assist metadata (package.json,
 * package-lock.json, verification/dsh-versions.json, README.md, README_ZH.md)
 * with a newly published @deepseek-ai/dsh release so scheduled CI can run the
 * Docker + Playwright verification gate and open an automated Pull Request.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const apply = process.argv.includes('--apply');
const includeCanary = process.argv.includes('--include-canary');
const registry = process.env.DSH_NPM_REGISTRY || 'https://registry.npmjs.org';

function argOf(flag) {
  const i = process.argv.indexOf(flag);
  return i === -1 ? '' : (process.argv[i + 1] ?? '');
}
const targetArg = argOf('--target');
const jsonOut = argOf('--json-out');

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseVersion(text) {
  const m = VERSION_RE.exec(String(text ?? '').trim().replace(/^v/, ''));
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

function compareVersions(left, right) {
  const a = typeof left === 'string' ? parseVersion(left) : left;
  const b = typeof right === 'string' ? parseVersion(right) : right;
  if (!a || !b) throw new Error(`invalid version: ${left} / ${right}`);
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (!a.prerelease.length && !b.prerelease.length) return 0;
  if (!a.prerelease.length) return 1;
  if (!b.prerelease.length) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      if (Number(x) !== Number(y)) return Number(x) - Number(y);
    } else if (x !== y) {
      return xn ? -1 : yn ? 1 : (x < y ? -1 : 1);
    }
  }
  return 0;
}

function isCanary(version) {
  return /-(?:alpha|beta)(?:[.-]|$)/i.test(version);
}

function needsNode24(version) {
  if (version.startsWith('0.2.2-alpha.')) return true;
  const v = parseVersion(version);
  if (!v) return false;
  return v.major > 0 || v.minor >= 3 || (v.minor === 2 && v.patch >= 3);
}

function parseRanges(text) {
  return String(text ?? '').split('||').map(s => s.trim()).filter(Boolean).map(part => {
    const m = /^>=\s*(\S+)\s+<\s*(\S+)$/.exec(part);
    if (!m) throw new Error(`Unsupported engines.dsh clause: ${part}`);
    return { min: m[1], max: m[2] };
  });
}

function satisfies(version, ranges) {
  return ranges.some(r => compareVersions(version, r.min) >= 0 && compareVersions(version, r.max) < 0);
}

function computeNextEngines(oldEngines, targetVersion) {
  const ranges = parseRanges(oldEngines);
  if (satisfies(targetVersion, ranges)) return oldEngines;
  const tv = parseVersion(targetVersion);
  const ceiling = `${tv.major}.${tv.minor}.${tv.patch + 1}-0`;
  const last = ranges.at(-1);
  const lv = parseVersion(last.min);
  if (lv.major === tv.major && lv.minor === tv.minor && compareVersions(targetVersion, last.min) >= 0) {
    ranges[ranges.length - 1] = { min: last.min, max: ceiling };
  } else {
    ranges.push({ min: targetVersion, max: ceiling });
  }
  return ranges.map(r => `>=${r.min} <${r.max}`).join(' || ');
}

function ensurePeerClause(existing, targetCaret) {
  const parts = String(existing ?? '').split('||').map(s => s.trim()).filter(Boolean);
  if (parts.includes(targetCaret)) return existing;
  return [...parts, targetCaret].join(' || ');
}

const pkgPath = resolve(root, 'package.json');
const lockPath = resolve(root, 'package-lock.json');
const versionsPath = resolve(here, 'dsh-versions.json');
const readmeEnPath = resolve(root, 'README.md');
const readmeZhPath = resolve(root, 'README_ZH.md');

const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
const versionsDoc = JSON.parse(await readFile(versionsPath, 'utf8'));

let target = targetArg;
let schemasteryVer = '';
if (!target) {
  const res = await fetch(`${registry.replace(/\/+$/, '')}/@deepseek-ai%2fdsh`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    console.error(`Registry HTTP ${res.status}`);
    process.exit(3);
  }
  const data = await res.json();
  const candidates = Object.keys(data.versions ?? {})
    .filter(v => parseVersion(v) && (includeCanary || !isCanary(v)))
    .sort(compareVersions);
  target = candidates.at(-1) ?? '';
  schemasteryVer = data.versions?.[target]?.dependencies?.['@deepseek-ai/schemastery'] ?? '';
}

if (!target || !parseVersion(target)) {
  console.error(`Invalid or empty target DSH version: ${target}`);
  process.exit(2);
}

const oldEngines = pkg.engines.dsh;
const oldVersions = [...versionsDoc.versions];
const alreadyListed = oldVersions.includes(target);
const nextEngines = computeNextEngines(oldEngines, target);
const nextVersions = alreadyListed
  ? oldVersions
  : [...oldVersions, target].sort(compareVersions);

const report = {
  checkedAt: new Date().toISOString(),
  targetDshVersion: target,
  alreadyListed,
  previousEnginesDsh: oldEngines,
  nextEnginesDsh: nextEngines,
  previousVerified: oldVersions,
  nextVerified: nextVersions,
  updated: false,
};

if ((!alreadyListed || nextEngines !== oldEngines) && apply) {
  pkg.engines.dsh = nextEngines;
  const typertCaret = `^${target}`;
  pkg.peerDependencies['@deepseek-ai/dsh-typert-protocol'] = ensurePeerClause(
    pkg.peerDependencies['@deepseek-ai/dsh-typert-protocol'], typertCaret);
  pkg.devDependencies['@deepseek-ai/dsh-typert-protocol'] = ensurePeerClause(
    pkg.devDependencies['@deepseek-ai/dsh-typert-protocol'], typertCaret);
  if (schemasteryVer) {
    const cleanSchema = schemasteryVer.replace(/^[~^]/, '');
    pkg.peerDependencies['@deepseek-ai/schemastery'] = ensurePeerClause(
      pkg.peerDependencies['@deepseek-ai/schemastery'], `^${cleanSchema}`);
    pkg.devDependencies['@deepseek-ai/schemastery'] = ensurePeerClause(
      pkg.devDependencies['@deepseek-ai/schemastery'], `^${cleanSchema}`);
  }
  await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

  try {
    const lock = JSON.parse(await readFile(lockPath, 'utf8'));
    if (lock.packages?.['']) {
      lock.packages[''].engines.dsh = nextEngines;
      lock.packages[''].peerDependencies = { ...pkg.peerDependencies };
      lock.packages[''].devDependencies = { ...pkg.devDependencies };
      await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
    }
  } catch { /* optional lock sync */ }

  versionsDoc.versions = nextVersions;
  if (needsNode24(target)) {
    versionsDoc.nodeImages = versionsDoc.nodeImages ?? {};
    versionsDoc.nodeImages[target] = 'node:24-bookworm-slim';
  }
  await writeFile(versionsPath, `${JSON.stringify(versionsDoc, null, 2)}\n`);

  const oldListEn = oldVersions.map(v => `\`${v}\``).join(', ');
  const newListEn = nextVersions.map(v => `\`${v}\``).join(', ');
  const oldListZh = oldVersions.map(v => `\`${v}\``).join('、');
  const newListZh = nextVersions.map(v => `\`${v}\``).join('、');

  const en = await readFile(readmeEnPath, 'utf8');
  await writeFile(readmeEnPath, en.replaceAll(oldEngines, nextEngines).replaceAll(oldListEn, newListEn));
  const zh = await readFile(readmeZhPath, 'utf8');
  await writeFile(readmeZhPath, zh.replaceAll(oldEngines, nextEngines).replaceAll(oldListZh, newListZh));

  report.updated = true;
}

if (jsonOut) await writeFile(jsonOut, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
process.exit(alreadyListed && nextEngines === oldEngines ? 0 : (report.updated ? 0 : 1));
