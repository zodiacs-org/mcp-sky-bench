/**
 * Runs one adapter against the vector pack and writes
 *   results/<id>.json              scored results and summary
 *   results/<id>/transcript.ndjson one line per JSON-RPC call (F-S19)
 * Every vector and trap result carries `transcriptLine`, the 1-based line of
 * the call that produced it (`transcriptLines` when several calls did).
 */
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { auditTools } from './protocol.mjs';
import { ROOT, RESULTS_DIR, VECTOR_PACK_PATH, readJson } from './paths.mjs';
import { median, percentile, scoreL1, scoreL2, scoreL3, scoreL4 } from './scorer.mjs';
import { detectMinutePrecision } from './time.mjs';

export const HARNESS_VERSION = '0.1.0';
export const RESULT_SCHEMA = 2;

export function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

export function harnessCommit() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || null;
  } catch {
    return null;
  }
}

export function loadVectorPack() {
  return { pack: readJson(VECTOR_PACK_PATH), sha256: sha256File(VECTOR_PACK_PATH) };
}

/**
 * Runs one adapter step. An unexpected payload shape that makes adapter code
 * throw is recorded as an error for that item, not a fatal run; a crashed
 * stdio child (client.fatalError) still ends the run.
 */
async function guarded(client, fn, onError) {
  try {
    return await fn();
  } catch (err) {
    if (client.fatalError) throw err;
    return onError(`adapter exception: ${String(err?.message || err)}`);
  }
}

function linesSince(client, before) {
  const n = client.transcript?.length ?? 0;
  return Array.from({ length: Math.max(0, n - before) }, (_, i) => before + i + 1);
}

function withLines(result, lines) {
  if (!lines.length) return { ...result, transcriptLine: null };
  return { ...result, transcriptLine: lines.at(-1), ...(lines.length > 1 ? { transcriptLines: lines } : {}) };
}

export function countStatus(arr) {
  const by = (s) => arr.filter((x) => x.status === s).length;
  const pass = by('pass');
  const fail = by('fail');
  const error = by('error');
  return {
    pass,
    fail,
    error,
    unsupported: by('unsupported'),
    naPrecision: by('na_precision'),
    naQuantized: by('na_quantized'),
    judged: pass + fail + error,
    practicalPass: arr.filter((x) => x.practicalPass === true).length,
    practicalJudged: arr.filter((x) => typeof x.practicalPass === 'boolean').length,
    total: arr.length,
  };
}

/** "1 deg", "1 arcmin", "0.0001 deg" style label for an output step in arcsec (null: full double). */
export function formatStep(stepArcsec) {
  if (stepArcsec === null || stepArcsec === undefined) return 'full double';
  const deg = stepArcsec / 3600;
  const decimals = Math.round(-Math.log10(deg));
  if (deg >= 1 && Number.isInteger(deg)) return `${deg}°`;
  if (decimals > 0 && Math.abs(deg - 10 ** -decimals) < 1e-12) return `${deg.toFixed(decimals)}°`;
  if (Number.isInteger(stepArcsec / 60)) return `${stepArcsec / 60}′`;
  return `${stepArcsec}″`;
}

function outputPrecisionSummary(l1) {
  const groups = new Map();
  for (const r of l1) {
    if (!('outputStepArcsec' in r)) continue;
    const key = formatStep(r.outputStepArcsec);
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key).add(r.body);
  }
  if (!groups.size) return null;
  if (groups.size === 1) return [...groups.keys()][0];
  return [...groups.entries()]
    .sort((a, b) => b[1].size - a[1].size)
    .map(([k, bodies]) => `${k} (${[...bodies].join(', ')})`)
    .join('; ');
}

function numbers(arr, key) {
  return arr.map((x) => x[key]).filter((x) => typeof x === 'number' && Number.isFinite(x));
}

const r3 = (x) => (x === null ? null : Number(x.toFixed(3)));

export function summarize(results) {
  const { L1, L2, L3, L4, H } = results;
  const l1Errs = numbers(L1, 'lonErrArcsec');
  const l2Errs = numbers(L2, 'maxErrArcsec');
  const l4Errs = numbers(L4, 'errSec');
  return {
    L1: {
      ...countStatus(L1),
      signMatch: L1.filter((x) => x.signMatch === true).length,
      signJudged: L1.filter((x) => typeof x.signMatch === 'boolean').length,
      latChecked: L1.filter((x) => x.latChecked === true).length,
      latStrictPass: L1.filter((x) => x.latStrictPass === true).length,
      strictLonLatPass: L1.filter((x) => x.strictLonLatPass === true).length,
      medianLonArcsec: l1Errs.length ? r3(median(l1Errs)) : null,
      maxLonArcsec: l1Errs.length ? r3(Math.max(...l1Errs)) : null,
      outputPrecision: outputPrecisionSummary(L1),
    },
    L2: {
      ...countStatus(L2),
      medianArcsec: l2Errs.length ? r3(median(l2Errs)) : null,
      maxArcsec: l2Errs.length ? r3(Math.max(...l2Errs)) : null,
    },
    L3: countStatus(L3),
    L4: {
      ...countStatus(L4),
      medianErrSec: l4Errs.length ? r3(median(l4Errs)) : null,
      maxErrSec: l4Errs.length ? r3(Math.max(...l4Errs)) : null,
      outputPrecisionSeconds: L4.find((x) => typeof x.outputPrecisionSeconds === 'number')?.outputPrecisionSeconds ?? null,
    },
    H: countStatus(H),
  };
}

/** Runs one target. `write: false` keeps everything in memory (used by the tests). */
export async function runTarget(id, adapter, { pack, packSha256, write = true, resultsDir = RESULTS_DIR, log = console.log, vantage = process.env.SKY_BENCH_VANTAGE || null } = {}) {
  if (!pack) ({ pack, sha256: packSha256 } = loadVectorPack());
  log(`\n>>> Benchmarking [${id}] ${adapter.label} ...`);
  const client = adapter.createClient();
  const report = {
    id,
    label: adapter.label,
    group: adapter.group,
    registryName: adapter.registryName,
    url: adapter.url || null,
    transport: adapter.transportLabel,
    license: adapter.license,
    licenseEvidence: adapter.licenseEvidence || null,
    ephemerisClaim: adapter.ephemerisClaim,
    suiteVersion: pack.suiteVersion,
    vectorPackSha256: packSha256 || null,
    harness: { name: 'mcp-sky-bench', version: HARNESS_VERSION, resultSchema: RESULT_SCHEMA, commit: harnessCommit(), node: process.version },
    vantage,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    serverInfo: null,
    protocol: null,
    results: { L1: [], L2: [], L3: [], L4: [], H: [] },
    summary: {},
    latencyMs: {},
  };

  try {
    await client.connect();
    report.serverInfo = client.serverInfo || {};
    report.protocol = {
      ...auditTools(client.tools, { handshakeOk: true, readOnlyToolNames: adapter.computeTools || [] }),
      protocolVersion: client.protocolVersion,
      finalUrl: client.finalUrl || null,
    };

    // L1: one call per instant covers ten bodies.
    const l1ByJd = new Map();
    for (const v of pack.vectors.filter((x) => x.level === 'L1')) {
      if (!l1ByJd.has(v.input.jd_tt)) l1ByJd.set(v.input.jd_tt, []);
      l1ByJd.get(v.input.jd_tt).push(v);
    }
    for (const vecs of l1ByJd.values()) {
      const before = client.transcript.length;
      const batch = await guarded(client, () => adapter.fetchL1Batch(client, vecs), (error) => ({ error }));
      const lines = linesSince(client, before);
      for (const v of vecs) {
        let actual;
        if (batch.error || batch.unsupported) actual = batch;
        else {
          const hit = batch.map[String(v.input.body).toLowerCase()];
          actual = hit
            ? { ...hit, inputPrecisionSeconds: batch.inputPrecisionSeconds ?? null, outputStepArcsec: hit.outputStepArcsec ?? batch.outputStepArcsec ?? null }
            : { unsupported: `body ${v.input.body} not returned` };
        }
        report.results.L1.push(withLines(scoreL1(v, actual), lines));
      }
    }

    for (const level of ['L2', 'L3']) {
      const fetch = level === 'L2' ? adapter.fetchL2 : adapter.fetchL3;
      const score = level === 'L2' ? scoreL2 : scoreL3;
      for (const v of pack.vectors.filter((x) => x.level === level)) {
        const before = client.transcript.length;
        const actual = await guarded(client, () => fetch.call(adapter, client, v), (error) => ({ error }));
        report.results[level].push(withLines(score(v, actual), linesSince(client, before)));
      }
    }

    // L4: decide minute precision from every timestamp the server returned, then score.
    const l4 = [];
    for (const v of pack.vectors.filter((x) => x.level === 'L4')) {
      const before = client.transcript.length;
      const actual = await guarded(client, () => adapter.fetchL4(client, v), (error) => ({ error }));
      l4.push({ v, actual, lines: linesSince(client, before) });
    }
    const precision = detectMinutePrecision(l4.flatMap((x) => x.actual?.timestamps || []));
    for (const { v, actual, lines } of l4) {
      const a = actual && !actual.error && !actual.unsupported && actual.outputPrecisionSeconds == null && precision.outputPrecisionSeconds
        ? { ...actual, outputPrecisionSeconds: precision.outputPrecisionSeconds }
        : actual;
      report.results.L4.push(withLines(scoreL4(v, a), lines));
    }
    report.l4TimestampPrecision = precision;

    for (const trap of pack.honestyTraps) {
      const before = client.transcript.length;
      const res = await guarded(client, () => adapter.runHonesty(client, trap), (detail) => ({ status: 'error', detail }));
      const status = res.unsupported ? 'unsupported' : res.status;
      report.results.H.push(withLines({
        id: trap.id,
        title: trap.title,
        status,
        detail: res.detail,
        ...(res.frameDisclosed !== undefined ? { frameDisclosed: res.frameDisclosed } : {}),
        ...(res.evidence ? { evidence: res.evidence } : {}),
      }, linesSince(client, before)));
    }

    report.summary = {
      protocolPass: Object.values(report.protocol.checks).filter(Boolean).length,
      protocolTotal: Object.keys(report.protocol.checks).length,
      ...summarize(report.results),
    };
  } catch (err) {
    report.fatalError = String(err?.message || err);
  } finally {
    await client.close();
    report.finishedAt = new Date().toISOString();
    const lats = client.latenciesMs || [];
    report.latencyMs = {
      calls: lats.length,
      median: lats.length ? Math.round(median(lats)) : null,
      p95: lats.length ? Math.round(percentile(lats, 95)) : null,
      max: lats.length ? Math.max(...lats) : null,
      transport: adapter.transportLabel,
    };
  }

  if (write) {
    fs.mkdirSync(path.join(resultsDir, id), { recursive: true });
    fs.writeFileSync(path.join(resultsDir, id, 'transcript.ndjson'), client.transcript.map((t) => JSON.stringify(t)).join('\n') + (client.transcript.length ? '\n' : ''));
    report.transcript = `results/${id}/transcript.ndjson`;
    fs.writeFileSync(path.join(resultsDir, `${id}.json`), `${JSON.stringify(report, null, 2)}\n`);
  }
  report.transcriptEntries = client.transcript;

  const s = report.summary;
  if (report.fatalError) {
    log(`  FATAL: ${report.fatalError}`);
  } else {
    const frac = (b) => `${b.pass}/${b.judged}${b.naPrecision + b.naQuantized ? ` (+${b.naPrecision + b.naQuantized} n/a)` : ''}`;
    log(`  DONE | Proto=${s.protocolPass}/${s.protocolTotal} | L1 strict lon=${frac(s.L1)} (<=1': ${s.L1.practicalPass}/${s.L1.practicalJudged}, med=${s.L1.medianLonArcsec}", max=${s.L1.maxLonArcsec}") | L2=${frac(s.L2)} | L3=${frac(s.L3)} | L4=${frac(s.L4)} | H=${frac(s.H)} | med latency=${report.latencyMs.median} ms over ${report.latencyMs.calls} calls`);
  }
  return report;
}
