#!/usr/bin/env node
/**
 * House-style lint: no em dashes (U+2014) or en dashes (U+2013) in prose or
 * code, and no absolute paths from one machine. Scans the root Markdown files,
 * package.json, ADAPTER_TEMPLATE.mjs, bin/, lib/, scripts/, tests/,
 * reference-server/ and .github/. Exits 1 and lists every hit.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../lib/paths.mjs';

const DIRS = ['bin', 'lib', 'scripts', 'tests', 'reference-server', '.github'];
const FILES = ['package.json', 'ADAPTER_TEMPLATE.mjs'];
const DASH = /[\u2013\u2014]/;
const MACHINE_PATH = new RegExp(['/Us', 'ers/[A-Za-z0-9._-]+/', '|/Vol', 'umes/'].join(''));

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) return d.name === 'node_modules' ? [] : walk(p);
    return /\.(m?js|json|md|ya?ml|txt)$/.test(d.name) ? [p] : [];
  });
}

const targets = [
  ...fs.readdirSync(ROOT).filter((f) => f.endsWith('.md')).map((f) => path.join(ROOT, f)),
  ...FILES.map((f) => path.join(ROOT, f)).filter((f) => fs.existsSync(f)),
  ...DIRS.flatMap((d) => walk(path.join(ROOT, d))),
];

let hits = 0;
for (const file of targets) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, i) => {
    const problems = [];
    if (DASH.test(line)) problems.push('em/en dash');
    if (MACHINE_PATH.test(line)) problems.push('machine-specific absolute path');
    if (problems.length) {
      hits += 1;
      console.error(`${path.relative(ROOT, file)}:${i + 1}: ${problems.join(', ')}: ${line.trim().slice(0, 160)}`);
    }
  });
}
if (hits) {
  console.error(`\n${hits} line(s) violate the house style.`);
  process.exit(1);
}
console.log(`House-style lint passed (${targets.length} files).`);
