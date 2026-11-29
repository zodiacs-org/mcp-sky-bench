#!/usr/bin/env node
/**
 * Release verification for MCP Sky-Bench:
 * 1. SHA-256 of the four vendored CC0 source files equals the digests recorded
 *    in the vector pack (always runs; a missing file is a failure, not a skip).
 * 2. The vector pack carries no build timestamp and has the expected counts.
 * 3. The reference server's result scores every check and has a transcript.
 * 4. Every target's result was produced by the current harness, with the current
 *    pack, and has a transcript.
 * 5. SCORECARD.md matches what `npm run report` would generate.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ADAPTERS } from '../bin/mcp-sky-bench.mjs';
import { ROOT, RESULTS_DIR, VECTOR_PACK_PATH, readJson, sourceVectorsDir } from '../lib/paths.mjs';
import { RESULT_SCHEMA, sha256File } from '../lib/runner.mjs';

let failures = 0;
function check(ok, msg) {
  if (ok) console.log('PASS:', msg);
  else {
    console.error('FAIL:', msg);
    failures += 1;
  }
}

const pack = readJson(VECTOR_PACK_PATH);
const packSha = sha256File(VECTOR_PACK_PATH);
const srcDir = sourceVectorsDir();

// 1. CC0 source digests
for (const [fn, info] of Object.entries(pack.sourceDigests)) {
  const file = path.join(srcDir, fn);
  if (!fs.existsSync(file)) {
    check(false, `CC0 source ${fn} missing at ${file} (set SKY_BENCH_SOURCE_VECTORS or restore vectors/source/0.3.0)`);
    continue;
  }
  check(sha256File(file) === info.sha256, `CC0 digest ${fn} matches the vector pack (${info.sha256.slice(0, 16)}...)`);
}

// 2. Pack shape
check(!('generatedAt' in pack), 'vector pack has no build timestamp');
check(pack.counts?.total === 66 && pack.counts.L1 === 30 && pack.counts.L2 === 10 && pack.counts.L3 === 10 && pack.counts.L4 === 10 && pack.counts.H === 6, `vector pack counts ${JSON.stringify(pack.counts)}`);
console.log(`INFO: vector pack SHA-256 ${packSha}`);

// 3 and 4. Results
for (const id of Object.keys(ADAPTERS)) {
  const file = path.join(RESULTS_DIR, `${id}.json`);
  if (!fs.existsSync(file)) {
    check(false, `${id}: no result file (run npm run bench:${id === 'zodiacs-reference-mcp' ? 'reference' : 'live'})`);
    continue;
  }
  const r = readJson(file);
  const current = (r.harness?.resultSchema ?? 1) >= RESULT_SCHEMA;
  check(current, `${id}: result produced by the current harness${current ? '' : ' (pending re-run)'}`);
  if (!current) continue;
  check(!r.fatalError, `${id}: completed without fatal error${r.fatalError ? ` (${r.fatalError})` : ''}`);
  check(r.vectorPackSha256 === packSha, `${id}: scored against the current vector pack`);
  check(fs.existsSync(path.join(RESULTS_DIR, id, 'transcript.ndjson')), `${id}: raw transcript archived`);
  if (id === 'zodiacs-reference-mcp' && r.summary?.L1) {
    const s = r.summary;
    check(s.protocolPass === 5, `reference: protocol ${s.protocolPass}/5`);
    check(s.L1.pass === 30, `reference: L1 strict longitude ${s.L1.pass}/30 (median ${s.L1.medianLonArcsec}", max ${s.L1.maxLonArcsec}")`);
    check(s.L1.latStrictPass === 30, `reference: L1 latitude ${s.L1.latStrictPass}/30`);
    check(s.L2.pass === 10, `reference: L2 ${s.L2.pass}/10`);
    check(s.L3.pass === 10, `reference: L3 ${s.L3.pass}/10`);
    check(s.L4.pass === 10, `reference: L4 ${s.L4.pass}/10`);
    check(s.H.pass === 6, `reference: honesty ${s.H.pass}/6`);
  }
}

// 5. Scorecard in sync
try {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'generate-scorecard.mjs'), '--check'], { stdio: 'pipe' });
  check(true, 'SCORECARD.md matches npm run report');
} catch (err) {
  check(false, `SCORECARD.md is out of date: ${String(err.stderr || err.message).trim()}`);
}

if (failures > 0) {
  console.error(`\nVerification FAILED (${failures} check(s) failed).`);
  process.exit(1);
}
console.log('\nAll MCP Sky-Bench verification checks passed.');
