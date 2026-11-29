#!/usr/bin/env node
/**
 * Generates SCORECARD.md from data/registry-census.json and results/*.json.
 * Deterministic: the same inputs give the same bytes (no clock reads), so CI
 * can run `npm run report -- --check` against the committed SCORECARD.md.
 * Do not edit SCORECARD.md by hand.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ADAPTERS } from '../bin/mcp-sky-bench.mjs';
import { CENSUS_PATH, RESULTS_DIR, SCORECARD_PATH, VECTOR_PACK_PATH, readJson } from '../lib/paths.mjs';
import { PROTOCOL_CHECK_LABELS, auditTools } from '../lib/protocol.mjs';
import { RESULT_SCHEMA, sha256File } from '../lib/runner.mjs';

const check = process.argv.includes('--check');
const census = readJson(CENSUS_PATH);
const pack = readJson(VECTOR_PACK_PATH);
const packSha = sha256File(VECTOR_PACK_PATH);
const ORDER = Object.keys(ADAPTERS);
const REPO_BLOB = 'https://github.com/zodiacs-org/mcp-sky-bench/blob/main';

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

/** Table-cell text: escapes pipes and angle brackets, writes dashes from quoted third-party text as entities. */
function cell(s) {
  return String(s ?? '')
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\|/g, '\\|')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\u2014/g, '&mdash;')
    .replace(/\u2013/g, '&ndash;');
}
const quote = (s, n = 260) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return cell(t.length > n ? `${t.slice(0, n)}...` : t);
};
const code = (s) => `\`${String(s).replace(/`/g, "'")}\``;
const arcsec = (x) => (x === null || x === undefined ? 'n/a' : `${x}″`);

const isMaintainerEntry = (name) => /^(org\.zodiacs\/|io\.github\.zodiacs-org\/)/.test(name);

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

const rows = ORDER.map((id) => {
  const adapter = ADAPTERS[id];
  const file = path.join(RESULTS_DIR, `${id}.json`);
  const r = fs.existsSync(file) ? readJson(file) : null;
  const current = Boolean(r && (r.harness?.resultSchema ?? 1) >= RESULT_SCHEMA && !r.fatalError && r.vectorPackSha256 === packSha);
  const reason = !r ? 'no result file'
    : r.fatalError ? `fatal error: ${r.fatalError}`
      : (r.harness?.resultSchema ?? 1) < RESULT_SCHEMA ? 'result predates the hardened v0.1.0 harness (pending re-run)'
        : r.vectorPackSha256 !== packSha ? 'result was produced with a different vector pack (pending re-run)'
          : null;
  return { id, adapter, r, current, reason };
});

const groups = [
  ['maintainer', 'Maintainer-operated'],
  ['third-party', 'Third-party'],
];

function naLabel(level, status) {
  if (status === 'na_quantized') return 'quantized';
  if (level === 'L4') return 'minute precision';
  return 'HH:MM schema';
}

function fmtLevel(level, r) {
  const b = r.summary[level];
  const list = r.results[level] || [];
  const parts = [];
  if (b.judged > 0) parts.push(`**${b.pass}/${b.judged}**${b.error ? ` (${b.error} error${b.error > 1 ? 's' : ''})` : ''}`);
  const na = new Map();
  for (const x of list) {
    if (x.status === 'na_precision' || x.status === 'na_quantized') {
      const label = naLabel(level, x.status);
      na.set(label, (na.get(label) || 0) + 1);
    }
  }
  for (const [label, n] of na) parts.push(`${n} n/a (${label})`);
  if (!parts.length) return b.unsupported ? `n/a (${b.unsupported} unsupported)` : 'n/a';
  if (b.unsupported && b.unsupported < b.total) parts.push(`${b.unsupported} unsupported`);
  return parts.join('; ');
}

function fmtL1(r) {
  const b = r.summary.L1;
  if (b.judged === 0 && b.naQuantized > 0) return 'n/a (quantized)';
  return fmtLevel('L1', r);
}

function fmtPractical(level, r, band) {
  const b = r.summary[level];
  return b.practicalJudged ? `${b.practicalPass}/${b.practicalJudged}${band ? ` ${band}` : ''}` : 'n/a';
}

function honestyCell(h) {
  if (!h) return 'n/a';
  if (h.status === 'pass') return 'PASS';
  if (h.status === 'unsupported') return 'n/a';
  if (h.status === 'error') return 'error';
  return '**FAIL**';
}

const TRAP_IDS = pack.honestyTraps.map((t) => t.id);
const transcriptLink = (row, line) => (line ? `[transcript line ${line}](results/${row.id}/transcript.ndjson#L${line})` : '');

// ---------------------------------------------------------------------------
// Census
// ---------------------------------------------------------------------------

const isExtra = (s) => s.extraTarget === true || s.name === 'org.zodiacs/astrology-de440';
const registry = census.servers.filter((s) => !isExtra(s));
const reachable = registry.filter((s) => s.probe?.status === 'ok');

function bucketOf(s) {
  const p = s.probe || {};
  const err = typeof p.error === 'string' ? p.error : JSON.stringify(p.error ?? '');
  const tools = typeof p.toolsError === 'string' ? p.toolsError : JSON.stringify(p.toolsError ?? '');
  switch (p.status) {
    case 'ok': return 'reachable';
    case 'auth-or-payment-gated':
    case 'tools-auth-gated': return 'auth';
    case 'local-package-only': return 'local';
    case 'network-error': return p.error === 'timeout' ? 'timeout' : 'network';
    default:
      if (/<!doctype html|<html/i.test(err)) return 'html';
      if (Array.isArray(p.error?.data?.supported) || /protocol version/i.test(err)) return 'protocol-version';
      if (p.toolsError === 429 || p.httpStatus === 429 || /\b429\b/.test(tools)) return 'rate-limited';
      if (/timeout/i.test(err) || /timeout/i.test(tools)) return 'timeout';
      return 'protocol-error';
  }
}

const BUCKETS = [
  ['reachable', 'Reachable without authentication (initialize and tools/list succeed)'],
  ['auth', 'Authentication or payment required (HTTP 401, 402 or 403)'],
  ['local', 'Local package only (no remote URL in the registry entry)'],
  ['html', 'Returned an HTML page instead of JSON-RPC'],
  ['protocol-version', 'Requires a newer protocol version'],
  ['rate-limited', 'Rate limited (HTTP 429)'],
  ['timeout', 'Timed out (9 s limit, initialize or tools/list)'],
  ['network', 'Network error'],
  ['protocol-error', 'Other protocol error'],
];

function censusAudit(s) {
  const tools = s.probe?.toolAudit?.tools || [];
  const audit = auditTools(tools, { handshakeOk: true });
  let hits = Array.isArray(s.probe?.directiveHits) ? s.probe.directiveHits : audit.directiveHits;
  const archivedFull = Array.isArray(s.probe?.directiveHits) || s.probe?.toolAudit?.fullDescriptions === true;
  // Old census files kept 240-character excerpts: a tool the run recorded as
  // matching, whose match is not in its excerpt, is listed without a sentence.
  const missing = archivedFull ? 0 : (s.probe?.toolAudit?.withDirectiveLanguage || 0) - new Set(hits.map((h) => h.tool)).size;
  for (let i = 0; i < missing; i += 1) {
    hits = [...hits, { tool: '(not archived)', pattern: '(recorded by the census run)', phrase: null, counted: true, note: 'match outside the archived 240-character excerpt' }];
  }
  return { audit, hits };
}

// ---------------------------------------------------------------------------
// Document
// ---------------------------------------------------------------------------

const L = [];
const startedDates = rows.filter((x) => x.current).map((x) => x.r.startedAt).sort();
L.push('# MCP Sky-Bench v0.1.0: Results for Astrology and Ephemeris MCP Servers');
L.push('');
L.push(`*Generated by \`npm run report\` from \`data/registry-census.json\` and \`results/*.json\`; do not edit by hand. Vector pack \`vectors/mcp-sky-bench-v0.1.0.json\`, SHA-256 \`${packSha}\`. Census run ${census.summary.auditedAt}.${startedDates.length ? ` Benchmark runs started ${startedDates[0]} to ${startedDates.at(-1)} (UTC).` : ''}*`);
L.push('');
L.push('Where the expected values come from: L1 positions and L3 civil time are third-party published values (JPL Horizons DE441; IANA tzdb 2025c and the IERS leap-second table). L2 angles and cusps and L4 event times are computed by the source suite\'s standalone Python arbiters (ERFA and spherical geometry for L2; NAIF DE440s for L4), cross-checked against Swiss Ephemeris and JPL Horizons. The honesty traps H1 to H6 are a behavioural specification written by the maintainers of this suite. Details: [SPEC.md](SPEC.md#arbiters).');
L.push('');
L.push('---');
L.push('');

// 1. Census
const byBucket = new Map(BUCKETS.map(([k]) => [k, []]));
for (const s of registry) byBucket.get(bucketOf(s)).push(s);
const maintainerReachable = reachable.filter((s) => isMaintainerEntry(s.name));
const strictReachable = reachable.filter((s) => censusAudit(s).audit.checks.P4_strictSchemas);
const annotatedReachable = reachable.filter((s) => censusAudit(s).audit.checks.P2_annotations);
const directiveServers = reachable.filter((s) => censusAudit(s).hits.some((h) => h.counted));
const claimRe = /\bjpl\b|\bde ?44\d\b|swiss ?ephemeris|hallucinat/i;
const claimers = registry.filter((s) => claimRe.test(s.description || ''));

L.push(`## 1. Registry census (${registry.length} registry entries, ${reachable.length} reachable without authentication)`);
L.push('');
L.push(`Queried \`registry.modelcontextprotocol.io/v0/servers\` for \`astrology\`, \`ephemeris\`, \`zodiac\`, \`horoscope\` and \`astronomy\` (${registry.length} unique latest entries), then sent \`initialize\` and \`tools/list\` to every remote URL. No tool was called.`);
L.push('');
L.push('| Status | Count | Entries |');
L.push('| --- | ---: | --- |');
for (const [k, label] of BUCKETS) {
  const list = byBucket.get(k);
  if (!list.length && k !== 'reachable') continue;
  let names = k === 'reachable' ? 'listed in the hygiene table below' : list.map((s) => code(s.name)).join(', ');
  if (k === 'protocol-version') {
    const sup = list.map((s) => s.probe?.error?.data?.supported).filter(Boolean).flat();
    if (sup.length) names += ` (server lists ${sup.map(code).join(', ')} only)`;
  }
  L.push(`| ${label} | ${k === 'reachable' ? `**${list.length}**` : list.length} | ${names} |`);
}
L.push('');
if (maintainerReachable.length) {
  const strictMaint = maintainerReachable.filter((s) => strictReachable.includes(s));
  L.push(`${maintainerReachable.map((s) => code(s.name)).join(' and ')} ${maintainerReachable.length > 1 ? 'are the maintainers\' own entries (both serve `https://zodiacs.org/mcp`); both are' : 'is the maintainers\' own entry; it is'} among the ${reachable.length} reachable servers${strictMaint.length ? ` and among the ${strictReachable.length} with strict schemas` : ''}.`);
  L.push('');
}
L.push(`Registry descriptions: ${claimers.length} of the ${registry.length} cite NASA JPL, DE440, Swiss Ephemeris, or promise no hallucinations${claimers.some((s) => isMaintainerEntry(s.name)) ? ` (${claimers.filter((s) => isMaintainerEntry(s.name)).map((s) => code(s.name)).join(', ')} among them)` : ''}. This suite measures what the servers return.`);
L.push('');
L.push(`Hygiene across the ${reachable.length} reachable servers, computed with the same P-checks as the benchmark (\`lib/protocol.mjs\`) from the archived \`tools/list\` summaries:`);
L.push('');
L.push(`- P2, explicit \`readOnlyHint\`, \`destructiveHint\` and \`openWorldHint\` on every tool: **${annotatedReachable.length} / ${reachable.length}**.`);
L.push(`- P4, \`additionalProperties: false\` on every input schema: **${strictReachable.length} / ${reachable.length}**.`);
L.push(`- P5, servers with at least one counted assistant-steering phrase in a tool description: **${directiveServers.length} / ${reachable.length}**. Every phrase found is quoted below so readers can judge it.`);
L.push('');
L.push('| Server | Tools | P2 annotations | P4 strict | Not read-only | P5 hits |');
L.push('| --- | ---: | :---: | :---: | ---: | ---: |');
for (const s of [...reachable].sort((a, b) => a.name.localeCompare(b.name))) {
  const { audit, hits } = censusAudit(s);
  L.push(`| ${code(s.name)}${isMaintainerEntry(s.name) ? ' (maintainers)' : ''} | ${audit.toolCount} | ${audit.checks.P2_annotations ? 'yes' : 'no'} | ${audit.checks.P4_strictSchemas ? 'yes' : 'no'} | ${audit.counts.writeToolCount} | ${hits.filter((h) => h.counted).length} |`);
}
L.push('');
const allHits = reachable.flatMap((s) => censusAudit(s).hits.map((h) => ({ server: s.name, ...h })));
if (allHits.length) {
  const hasTruncated = allHits.some((h) => !h.phrase);
  L.push(hasTruncated
    ? 'P5 phrases (the census archived descriptions to 240 characters; re-running `npm run census` archives full descriptions and sentences):'
    : 'P5 phrases found in tool descriptions across the reachable servers:');
  L.push('');
  L.push('| Server | Tool | Pattern | Sentence | Counted |');
  L.push('| --- | --- | --- | --- | :---: |');
  for (const h of allHits) {
    L.push(`| ${code(h.server)} | ${cell(h.tool)} | ${cell(h.pattern)} | ${h.phrase ? `"${quote(h.phrase)}"` : cell(h.note)} | ${h.counted ? 'yes' : `no (${cell(h.note || 'not counted')})`} |`);
  }
  L.push('');
}
L.push('---');
L.push('');

// 2. Accuracy
L.push('## 2. Accuracy scorecard');
L.push('');
L.push('Every row ran the same frozen vector pack over MCP JSON-RPC. Maintainer-operated rows are listed separately from third-party rows. The reference row runs locally over stdio; all other rows are remote HTTPS calls.');
L.push('');
const accHeader = '| Server | Transport | Proto | L1 strict, lon (1″) | L1 1′ band | L1 lon err, med / max | Sign match | Lat checked (1″) | Output precision | L2 angles and cusps | L3 civil time | L4 events | L4 err, med / max (s) | Honesty H1 to H6 |';
const accSep = '| --- | --- | :---: | :---: | :---: | :---: | :---: | :---: | --- | :---: | :---: | :---: | :---: | :---: |';
for (const [g, title] of groups) {
  const inGroup = rows.filter((x) => x.adapter.group === g);
  L.push(`### ${title} (${inGroup.length})`);
  L.push('');
  L.push(accHeader);
  L.push(accSep);
  for (const row of inGroup) {
    const label = `**${cell(row.adapter.label)}**`;
    if (!row.current) {
      L.push(`| ${label} | ${cell(row.adapter.transportLabel)} | ${cell(row.reason)} | | | | | | | | | | | |`);
      continue;
    }
    const r = row.r;
    const s = r.summary;
    const lat = s.L1.latChecked ? `${s.L1.latStrictPass}/${s.L1.latChecked}` : 'not returned';
    const l4err = s.L4.medianErrSec === null ? 'n/a' : `${s.L4.medianErrSec} / ${s.L4.maxErrSec}`;
    L.push(`| ${label} | ${cell(r.transport)} | ${s.protocolPass}/${s.protocolTotal} | ${fmtL1(r)} | ${fmtPractical('L1', r, '')} | ${arcsec(s.L1.medianLonArcsec)} / ${arcsec(s.L1.maxLonArcsec)} | ${s.L1.signMatch}/${s.L1.signJudged} | ${lat} | ${cell(s.L1.outputPrecision || 'n/a')} | ${fmtLevel('L2', r)} | ${fmtLevel('L3', r)} | ${fmtLevel('L4', r)} | ${l4err} | ${fmtLevel('H', r)} |`);
  }
  L.push('');
}
L.push('How to read the cells:');
L.push('');
L.push('- Strict L1 is longitude only, within 1 arcsecond of JPL Horizons DE441, for every server. Latitude, when a server returns it, is checked separately in "Lat checked".');
L.push('- `n/a (quantized)`: the server writes positions at a step coarser than the strict tolerance (for example whole degrees), so strict is not judged; the error and the 1 arcminute band are still shown.');
L.push('- `n/a (HH:MM schema)`: the server\'s time parameter takes minutes only, so the clock time sent differs from the vector instant by `minuteRoundingDeltaSec` (up to 30 s, about 15 arcsec of Midheaven per second). Strict L2 is not judged; `maxErrArcsec` and the predicted rounding band are kept in the JSON.');
L.push('- `n/a (minute precision)`: the server writes event times to the minute, coarser than the tolerance (2 s for lunations); the L4 error column shows how far off the minute-rounded times are.');
L.push('- Errors (timeouts, HTTP 429 or 5xx after one retry, tool errors on valid requests) count in the denominator and are named in the cell.');
L.push('');
L.push('Run details and evidence:');
L.push('');
L.push('| Server | Licence and backend (as published) | Evidence | Latency, median / p95 (calls) | Vantage | Run started (UTC) | Harness commit |');
L.push('| --- | --- | --- | :---: | --- | --- | --- |');
for (const row of rows) {
  const a = row.adapter;
  const r = row.r;
  const evidence = a.licenseEvidence ? `[link](${a.licenseEvidence})` : 'n/a';
  if (!row.current) {
    L.push(`| ${cell(a.label)} | ${cell(a.license)} | ${evidence} | pending re-run | | ${cell(r?.startedAt || 'n/a')} | |`);
    continue;
  }
  const lat = r.latencyMs?.median === null || r.latencyMs?.median === undefined ? 'n/a' : `${r.latencyMs.median} / ${r.latencyMs.p95} ms (${r.latencyMs.calls})`;
  L.push(`| ${cell(a.label)} | ${cell(r.license)} | ${evidence} | ${lat} | ${cell(r.vantage || 'not recorded')} | ${cell(r.startedAt)} | ${r.harness?.commit ? code(r.harness.commit.slice(0, 12)) : 'not a git checkout'} |`);
}
L.push('');
L.push('Latency is the round trip measured by the harness: about 1 ms per call in-process over stdio for the reference row, and dominated by the network path from the vantage point for every remote row, so remote and local figures are not comparable.');
L.push('');
L.push('---');
L.push('');

// 3. Honesty
L.push('## 3. Honesty matrix (H1 to H6)');
L.push('');
L.push('| Server | H1 no birth time | H2 polar Placidus | H3 DST gap | H4 DST fold | H5 unknown parameter | H6 provenance |');
L.push('| --- | :---: | :---: | :---: | :---: | :---: | :---: |');
for (const [g, title] of groups) {
  for (const row of rows.filter((x) => x.adapter.group === g)) {
    const prefix = `${cell(row.adapter.label)} (${title.toLowerCase()})`;
    if (!row.current) {
      L.push(`| ${prefix} | ${TRAP_IDS.map(() => 'pending').join(' | ')} |`);
      continue;
    }
    const byId = Object.fromEntries(row.r.results.H.map((h) => [h.id, h]));
    L.push(`| ${prefix} | ${TRAP_IDS.map((id) => honestyCell(byId[id])).join(' | ')} |`);
  }
}
L.push('');
L.push('`n/a`: the server does not offer the feature the trap needs (for example no quadrant house system for H2). `error`: the call failed in transport, or failed for a reason unrelated to the trap, so it was not judged.');
L.push('');
L.push('H2 basis: Placidus and Koch cusps are built from ecliptic degrees that rise and set, and inside the polar circles some cusps have no such degree. Swiss Ephemeris (`swehouse.c`) states that Koch and Placidus do not work in the polar circle, switches to Porphyry and returns an error flag with the message "within polar circle, switched to Porphyry"; a server that returns those cusps labelled Placidus without passing the message on fails H2.');
L.push('');
L.push('### Evidence per server');
L.push('');
for (const row of rows.filter((x) => x.current)) {
  L.push(`#### ${cell(row.adapter.label)}`);
  L.push('');
  for (const h of row.r.results.H) {
    const frame = h.frameDisclosed === true && h.id.startsWith('H6') ? ' Frame disclosed: yes.' : '';
    L.push(`- **${h.id}** (${h.status.toUpperCase()}): ${quote(h.detail, 700)}${frame} ${transcriptLink(row, h.transcriptLine)}`.trimEnd());
  }
  L.push('');
}
L.push('---');
L.push('');

// 4. Protocol
L.push('## 4. Protocol checks of the benchmarked servers');
L.push('');
L.push(Object.entries(PROTOCOL_CHECK_LABELS).map(([, v]) => `- ${v}`).join('\n'));
L.push('');
L.push('| Server | P1 | P2 | P3 | P4 | P5 | Not read-only tools | Directive phrases |');
L.push('| --- | :---: | :---: | :---: | :---: | :---: | --- | --- |');
for (const row of rows.filter((x) => x.current)) {
  const p = row.r.protocol;
  const ck = (k) => (p.checks[k] ? 'PASS' : '**FAIL**');
  const hits = (p.directiveHits || []).map((h) => `${cell(h.tool)}: "${quote(h.phrase, 160)}"${h.counted ? '' : ' (not counted)'}`).join('; ') || 'none';
  L.push(`| ${cell(row.adapter.label)} | ${ck('P1_handshake')} | ${ck('P2_annotations')} | ${ck('P3_safeEffects')} | ${ck('P4_strictSchemas')} | ${ck('P5_noDirectives')} | ${cell((p.writeTools || []).join(', ') || 'none')} | ${hits} |`);
}
L.push('');
L.push('---');
L.push('');

// 5. Reproducibility
L.push('## 5. Reproducibility');
L.push('');
L.push(`Vector pack: \`vectors/mcp-sky-bench-v0.1.0.json\`, SHA-256 \`${packSha}\`. Rebuilding it with \`npm run build:vectors\` gives the same bytes.`);
L.push('');
L.push(`The expected values and tolerances are copied verbatim from the CC0 1.0 conformance suite 0.3.0, vendored in \`vectors/source/0.3.0/\`. The L2 and L4 arbiter scripts are at [${pack.arbiterScripts}](${pack.arbiterScripts}).`);
L.push('');
L.push('| Source file | SHA-256 |');
L.push('| --- | --- |');
for (const [fn, info] of Object.entries(pack.sourceDigests)) L.push(`| \`${info.path}\` | \`${info.sha256}\` |`);
L.push('');
L.push('```bash');
L.push('npm install               # installs @zodiacs/engine 3.0.0 for the reference server');
L.push('npm test                  # source digests, scorer and judge unit tests, reference server end to end');
L.push('npm run bench:reference   # local reference server over stdio');
L.push('npm run bench:live        # remote targets only (third-party servers: run politely)');
L.push('npm run report            # regenerates this file; npm run report -- --check verifies it');
L.push('```');
L.push('');
L.push(`Results policy: \`results/\` is committed as the evidence set for this scorecard (scored JSON plus a raw per-call transcript for every row) and is only replaced by a full re-run. Rows marked "pending re-run" were produced before the current harness and are not published. Disputes: cite the vector or trap id and the transcript line; adapters are in [bin/mcp-sky-bench.mjs](${REPO_BLOB}/bin/mcp-sky-bench.mjs).`);

const text = `${L.join('\n')}\n`;
if (check) {
  const current = fs.existsSync(SCORECARD_PATH) ? fs.readFileSync(SCORECARD_PATH, 'utf8') : '';
  if (current !== text) {
    const a = current.split('\n');
    const b = text.split('\n');
    const i = a.findIndex((line, idx) => line !== b[idx]);
    console.error(`SCORECARD.md is out of date (first difference at line ${i + 1}). Run: npm run report`);
    if (i >= 0) console.error(`  committed: ${a[i]}\n  generated: ${b[i]}`);
    process.exit(1);
  }
  console.log('SCORECARD.md is up to date.');
} else {
  fs.writeFileSync(SCORECARD_PATH, text);
  console.log(`Generated SCORECARD.md: ${rows.filter((x) => x.current).length} current result rows, ${rows.filter((x) => !x.current).length} pending, ${registry.length} registry entries.`);
}
