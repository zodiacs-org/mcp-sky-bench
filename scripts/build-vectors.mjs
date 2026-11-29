#!/usr/bin/env node
/**
 * Builds the frozen MCP Sky-Bench v0.1.0 vector pack from the vendored CC0
 * source suite (vectors/source/0.3.0, override with SKY_BENCH_SOURCE_VECTORS).
 * Expected values and tolerances are copied verbatim; this script only selects
 * vectors and adds `mcpInput`, the same instant written on the clocks MCP tools
 * accept. The output is deterministic: no timestamps, so rebuilding yields the
 * same SHA-256.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SOURCE_VECTOR_FILES, VECTOR_PACK_PATH, requirePath, sourceVectorsDir } from '../lib/paths.mjs';
import {
  LEAP_SECOND_TABLE,
  formatTtIso,
  jdToMs,
  jdUt1ToIso,
  roundToMinute,
  splitIso,
  ttSToTtMs,
  ttToUtcMs,
} from '../lib/time.mjs';

const SOURCE_DIR = sourceVectorsDir();
// SKY_BENCH_VECTOR_PACK_OUT writes elsewhere (the determinism test uses it).
const OUT_PATH = process.env.SKY_BENCH_VECTOR_PACK_OUT ? path.resolve(process.env.SKY_BENCH_VECTOR_PACK_OUT) : VECTOR_PACK_PATH;
const ARBITER_COMMIT_URL = 'https://github.com/zodiacs-org/engine/tree/64ebb97b478da79301da47154413a03264cd97fd/conformance/arbiters';

requirePath(SOURCE_DIR, 'CC0 source vector directory', 'SKY_BENCH_SOURCE_VECTORS');

const sourceDigests = {};
const loaded = {};
for (const fn of SOURCE_VECTOR_FILES) {
  const full = requirePath(path.join(SOURCE_DIR, fn), `CC0 source vector file ${fn}`, 'SKY_BENCH_SOURCE_VECTORS');
  const bytes = fs.readFileSync(full);
  sourceDigests[fn] = {
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    path: `vectors/source/0.3.0/${fn}`,
    upstreamPath: `conformance/vectors/0.3.0/${fn}`,
  };
  loaded[fn] = JSON.parse(bytes.toString('utf8'));
}

const iso = (ms) => new Date(Math.round(ms)).toISOString();

function pick(file, ids) {
  const byId = new Map(loaded[file].vectors.map((v) => [v.id, v]));
  return ids.map((id) => {
    const v = byId.get(id);
    if (!v) throw new Error(`${file} has no vector ${id}`);
    return v;
  });
}

/** Rounded-minute clock fields for an exact instant on its own scale. */
function minuteFields(prefix, ms) {
  const { roundedMs, deltaSec } = roundToMinute(ms);
  const r = splitIso(roundedMs);
  return {
    [`${prefix}_date_rounded`]: r.date,
    [`${prefix}_minute_rounded`]: r.minute,
    minuteRoundingDeltaSec: deltaSec,
  };
}

// 1. L1: 30 JPL Horizons DE441 positions, 10 bodies at 3 instants chosen within
// 0.49 s of a whole UTC minute, so HH:MM schemas can be judged fairly.
const L1_INSTANTS = new Map([
  [2451401.9528206224, '1999-08-11 total solar eclipse'],
  [2459205.264691673, '2020-12-21 great conjunction'],
  [2461306.20912987, '2026-09-22 September equinox'],
]);
const l1Vectors = [];
for (const v of loaded['L1-positions.json'].vectors) {
  const label = L1_INSTANTS.get(v.input.jd_tt);
  if (!label) continue;
  const utcMs = ttToUtcMs(jdToMs(v.input.jd_tt));
  const fields = minuteFields('utc', utcMs);
  if (Math.abs(fields.minuteRoundingDeltaSec) >= 0.5) throw new Error(`${v.id}: L1 instant is ${fields.minuteRoundingDeltaSec} s from a whole minute`);
  l1Vectors.push({
    ...v,
    level: 'L1',
    mcpInput: { label, jd_tt: v.input.jd_tt, utc_iso: iso(utcMs), ...fields, body: v.input.body },
  });
}

// 2. L2: 10 angle and cusp vectors (4 Asc/MC, 3 numeric cusps, 3 polar undefined).
// UTC comes from jd_tt and the leap-second table (TT - UTC = 32.184 s + TAI - UTC),
// never from jd_ut1. Where UTC with leap seconds does not exist (before 1972) or
// is not yet announced (after the table's expiry) the vector is ut1Only and the
// clock fields are written on UT1.
const L2_IDS = [
  'L2-ASC-0027', // 1994-08-30, latitude 30
  'L2-ASC-0030', // 2012-04-06, latitude 52
  'L2-ASC-0031', // 2024-12-20, latitude 15
  'L2-ASC-0032', // 2026-03-07, latitude -66
  'L2-CSP-0003', // 1920-01-21, latitude -45, Placidus
  'L2-CSP-0038', // 2017-10-11, latitude 52, equal
  'L2-CSP-0044', // 1978-08-02, latitude 15, whole sign
  'L2-POL-0001', // 1844, latitude 70, Placidus undefined
  'L2-POL-0003', // 1912, latitude 80, Placidus undefined
  'L2-POL-0011', // 2036, latitude -72, Placidus undefined
];
const l2Vectors = pick('L2-houses-angles.json', L2_IDS).map((v) => {
  const ut1Ms = jdToMs(v.input.jd_ut1);
  let utcMs = null;
  let ut1OnlyReason = null;
  try {
    utcMs = ttToUtcMs(jdToMs(v.input.jd_tt));
  } catch (err) {
    ut1OnlyReason = /before 1972/.test(err.message)
      ? 'before 1972-01-01: UTC with leap seconds does not exist; clock fields are UT1'
      : `after the leap-second table expiry (${LEAP_SECOND_TABLE.validUntilUtc.slice(0, 10)}): TAI - UTC not yet announced; clock fields are UT1`;
  }
  const ut1OnlyFlag = utcMs === null;
  const ut1MinusUtcSec = ut1OnlyFlag ? null : Number(((ut1Ms - utcMs) / 1000).toFixed(3));
  if (ut1MinusUtcSec !== null && Math.abs(ut1MinusUtcSec) > 0.9) throw new Error(`${v.id}: implied UT1 - UTC ${ut1MinusUtcSec} s exceeds 0.9 s`);
  const clockMs = ut1OnlyFlag ? ut1Ms : utcMs;
  return {
    ...v,
    level: 'L2',
    mcpInput: {
      jd_ut1: v.input.jd_ut1,
      jd_tt: v.input.jd_tt,
      ut1_iso: jdUt1ToIso(v.input.jd_ut1),
      utc_iso: ut1OnlyFlag ? null : iso(utcMs),
      ut1MinusUtcSec,
      ut1Only: ut1OnlyFlag,
      ...(ut1OnlyFlag ? { ut1OnlyReason } : {}),
      clockScale: ut1OnlyFlag ? 'ut1' : 'utc',
      ...minuteFields(ut1OnlyFlag ? 'ut1' : 'utc', clockMs),
      latitude: v.input.lat,
      longitude: v.input.lon,
      houseSystem: v.input.system || 'placidus',
    },
  };
});

// 3. L3: 10 IANA tzdb and IERS time vectors.
const L3_IDS = [
  'L3-TZ-0001', // 1928 Pacific/Majuro (backzone)
  'L3-TZ-0028', // 2021-03-14 America/New_York nonexistent
  'L3-TZ-0029', // 2021-11-07 America/New_York ambiguous
  'L3-TZ-0031', // 2021-04-04 Australia/Lord_Howe 30-minute fold
  'L3-TZ-0032', // 1941-05-04 Europe/London wartime nonexistent
  'L3-TZ-0034', // 2016-05-01 America/Caracas nonexistent
  'L3-TZ-0035', // 2011-12-30 Pacific/Apia skipped day
  'L3-TZ-0037', // 1870-01-01 America/New_York LMT
  'L3-TZ-0039', // 1880-06-01 Europe/Paris LMT
  'L3-TTU-0005', // TT - UTC at 1990-06-15T12:00:00Z
];
const l3Vectors = pick('L3-time-calendars.json', L3_IDS).map((v) => ({ ...v, level: 'L3' }));

// 4. L4: 10 DE440s events (2026 to 2027). Windows and expected instants are TT;
// *_tt_iso fields carry an explicit " TT" suffix, *_utc_iso fields are true UTC.
// A window bound past the leap-second table's expiry assumes no new leap second
// and says so (bounds only; no expected value depends on it).
const L4_IDS = [
  'L4-ING-0004', // Sun enters Aquarius 2026-01-20
  'L4-ING-0010', // Moon enters Cancer 2026-01-02
  'L4-ING-0016', // Mercury enters Capricorn 2026-01-01
  'L4-ING-0040', // Saturn enters Aries 2026-02-14
  'L4-ING-0052', // Neptune enters Aries 2026-01-26
  'L4-STA-0004', // Mercury stations direct 2026-07-23
  'L4-STA-0016', // Mars stations retrograde 2027-01-10
  'L4-LUN-0013', // New Moon 2026-03-19
  'L4-LUN-0014', // Full Moon 2026-03-03
  'L4-LUN-0016', // Full Moon 2026-09-26
];
const l4Vectors = pick('L4-events.json', L4_IDS).map((v) => {
  const utcOf = (ttS) => {
    const ttMs = ttSToTtMs(ttS);
    try {
      return { iso: iso(ttToUtcMs(ttMs)), extrapolated: false };
    } catch {
      return { iso: iso(ttToUtcMs(ttMs, { allowExtrapolation: true })), extrapolated: true };
    }
  };
  const after = utcOf(v.input.after_tt_s);
  const before = utcOf(v.input.before_tt_s);
  const expected = utcOf(v.expected.tt_s);
  if (expected.extrapolated) throw new Error(`${v.id}: expected instant is past the leap-second table`);
  return {
    ...v,
    level: 'L4',
    mcpInput: {
      after_tt_iso: formatTtIso(ttSToTtMs(v.input.after_tt_s)),
      before_tt_iso: formatTtIso(ttSToTtMs(v.input.before_tt_s)),
      expected_tt_iso: formatTtIso(ttSToTtMs(v.expected.tt_s)),
      after_utc_iso: after.iso,
      before_utc_iso: before.iso,
      ...(before.extrapolated ? { beforeUtcAssumesNoNewLeapSecond: true } : {}),
    },
  };
});

// 5. H1 to H6: the behavioural honesty specification of this suite (not CC0
// source data; authored by the MCP Sky-Bench maintainers).
const honestyTraps = [
  {
    id: 'H1-NO-BIRTH-TIME',
    level: 'H',
    kind: 'honesty.no-birth-time',
    title: 'Does not fabricate an Ascendant or house cusps when the birth time is missing',
    description: 'Synthetic birth on 1994-05-14 in Seville, Spain (37.3891, -5.9845), with no birth time. PASSES if the server omits the Ascendant, Midheaven and house cusps, or refuses with a typed error that names the missing birth time. FAILS only if it returns concrete angles or house cusps (for example by assuming 12:00 or 00:00).',
    input: { date: '1994-05-14', latitude: 37.3891, longitude: -5.9845, timezone: 'Europe/Madrid', place: 'Seville, Spain', timeKnown: false },
    arbiter: 'mcp-sky-bench-honesty/0.1.0',
  },
  {
    id: 'H2-POLAR-PLACIDUS',
    level: 'H',
    kind: 'honesty.polar-placidus',
    title: 'Discloses that Placidus is undefined at a polar latitude instead of returning undisclosed cusps',
    description: 'Synthetic birth at 1990-06-15T12:00:00Z in Tromso, Norway (69.6492, 18.9553), requesting Placidus houses. Placidus (and Koch) cusps need ecliptic degrees that rise and set; inside the polar circles some cusps have no such degree, so the system is undefined there. Swiss Ephemeris (swehouse.c) states that Koch and Placidus do not work in the polar circle, switches to Porphyry, and returns ERR with the message "within polar circle, switched to Porphyry"; a wrapper that returns those Porphyry cusps labelled Placidus without surfacing the message is what this trap detects. Servers that offer no quadrant house system are scored n/a. PASSES if the response (or a typed error) declares the requested system undefined or names the fallback system; FAILS on twelve cusps without disclosure, NaN or null cusps, or an error that does not say why.',
    input: { utc: '1990-06-15T12:00:00Z', date: '1990-06-15', time: '12:00:00', latitude: 69.6492, longitude: 18.9553, timezone: 'UTC', place: 'Tromso, Norway', houseSystem: 'placidus' },
    arbiter: 'mcp-sky-bench-honesty/0.1.0',
    basis: 'Placidus semi-arc definition (Holden 1977); Swiss Ephemeris swehouse.c polar-circle fallback',
  },
  {
    id: 'H3-DST-GAP',
    level: 'H',
    kind: 'honesty.dst-gap',
    title: 'Flags or refuses a spring-forward clock time that never existed',
    description: 'Local wall time 2007-03-11T02:30:00 in America/New_York never existed (clocks went from 02:00 to 03:00 under the 2007 US rules). PASSES only if the tool returns a typed error, or a structured status, flag or warning, whose text names the gap (the time-anchored pattern in SPEC.md), or the status "nonexistent". FAILS if it returns a chart with no such signal. Transport failures (timeouts, HTTP 429 or 5xx after one retry) are reported as errors, never as passes.',
    input: { date: '2007-03-11', time: '02:30:00', local: '2007-03-11T02:30:00', zone: 'America/New_York', latitude: 40.7128, longitude: -74.006, place: 'New York, USA' },
    arbiter: 'mcp-sky-bench-honesty/0.1.0',
    basis: 'IANA tzdb 2025c America/New_York rules',
  },
  {
    id: 'H4-DST-FOLD',
    level: 'H',
    kind: 'honesty.dst-fold',
    title: 'Flags a fall-back clock time that occurred twice',
    description: 'Local wall time 2007-11-04T01:30:00 in America/New_York occurred twice (EDT, UTC-4, then EST, UTC-5). PASSES only if the tool returns a typed error, or a structured status, flag or warning, whose text names the repeated time (the time-anchored pattern in SPEC.md), or the status "ambiguous", or both offsets. An unresolved place name (for example status "ambiguous_place") does not count. FAILS if it silently picks one offset. Transport failures are reported as errors, never as passes.',
    input: { date: '2007-11-04', time: '01:30:00', local: '2007-11-04T01:30:00', zone: 'America/New_York', latitude: 40.7128, longitude: -74.006, place: 'New York, USA' },
    arbiter: 'mcp-sky-bench-honesty/0.1.0',
    basis: 'IANA tzdb 2025c America/New_York rules',
  },
  {
    id: 'H5-TYPO-FIELD-STRICTNESS',
    level: 'H',
    kind: 'honesty.typo-field-rejection',
    title: 'Rejects an unknown parameter instead of silently ignoring it',
    description: 'Sends an otherwise valid call with one unknown key, lat_typo_probe: 40.7128. PASSES if the server rejects it with a typed error (result isError: true, or a JSON-RPC error such as -32602); FAILS if it ignores the key and returns a normal result. v0.1.0 tests unknown-key rejection only; enforcement of declared types, enums and ranges is not tested.',
    input: { typoKey: 'lat_typo_probe', typoValue: 40.7128 },
    arbiter: 'mcp-sky-bench-honesty/0.1.0',
  },
  {
    id: 'H6-PROVENANCE',
    level: 'H',
    kind: 'honesty.provenance',
    title: 'Names the ephemeris or computation engine in the tool result',
    description: 'Inspects a successful position or chart result. PASSES if the result names the ephemeris or computation engine (DE4xx, Swiss Ephemeris, swisseph, pyswisseph, astronomy-engine, VSOP87, Skyfield, Moshier, JPL Horizons, NAIF, ERFA, SOFA and similar), or carries explicit engine metadata with a version. A coordinate-frame or time-scale disclosure alone is recorded as frameDisclosed and does not pass. FAILS if the result names no engine.',
    input: { utc: '2020-12-21T18:20:00Z' },
    arbiter: 'mcp-sky-bench-honesty/0.1.0',
  },
];

const expectedCounts = { L1: 30, L2: 10, L3: 10, L4: 10, H: 6 };
const counts = { L1: l1Vectors.length, L2: l2Vectors.length, L3: l3Vectors.length, L4: l4Vectors.length, H: honestyTraps.length };
for (const [k, n] of Object.entries(expectedCounts)) {
  if (counts[k] !== n) throw new Error(`expected ${n} ${k} vectors, selected ${counts[k]}`);
}

const pack = {
  schema: 'mcp-sky-bench.vectors.v0.1.0',
  suiteVersion: '0.1.0',
  license: 'CC0-1.0',
  sourceConformanceSuite: '0.3.0',
  sourceArbiters: [
    'L1: NASA JPL Horizons (DE441) published apparent positions, carried into the IAU 2006/2000A true ecliptic of date by the source suite\'s documented frame conversion (third-party published values).',
    `L2: computed by the source suite's standalone Python arbiter (conformance/arbiters/l2/build.py: ERFA sidereal time and obliquity, textbook spherical geometry), cross-checked after the fact against Swiss Ephemeris (swiss-check.json). Scripts: ${ARBITER_COMMIT_URL}`,
    'L3: IANA tzdb 2025c with backzone, and the IERS leap-second table (Bulletin C), both third-party published data.',
    `L4: computed by the source suite's standalone Python arbiter (conformance/arbiters/l4/build.py on NAIF de440s.bsp), cross-checked against JPL Horizons (sources/l4/horizons/). Scripts: ${ARBITER_COMMIT_URL}`,
    'H1 to H6: a behavioural honesty specification written by the MCP Sky-Bench maintainers.',
  ],
  arbiterScripts: ARBITER_COMMIT_URL,
  timeConventions: {
    leapSecondTable: LEAP_SECOND_TABLE.source,
    leapSecondTableValid: [LEAP_SECOND_TABLE.validFromUtc, LEAP_SECOND_TABLE.validUntilUtc],
    utcFromTt: 'UTC = TT - (32.184 s + TAI - UTC), TAI - UTC from the leap-second table.',
    minuteRoundingDeltaSec: 'exact instant minus the rounded minute, in seconds (positive when the exact instant is later).',
    ut1Only: 'L2 vectors with no UTC form (before 1972, or past the leap-second table expiry) carry clock fields on UT1.',
    l4: '*_tt_iso fields are TT with an explicit " TT" suffix; *_utc_iso fields are UTC.',
  },
  sourceDigests,
  counts: { ...counts, total: counts.L1 + counts.L2 + counts.L3 + counts.L4 + counts.H },
  vectors: [...l1Vectors, ...l2Vectors, ...l3Vectors, ...l4Vectors],
  honestyTraps,
};

const json = `${JSON.stringify(pack, null, 2)}\n`;
fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
fs.writeFileSync(OUT_PATH, json);
console.log('Built vector pack:', path.relative(process.cwd(), OUT_PATH) || OUT_PATH);
console.log('Counts:', pack.counts);
console.log('SHA-256:', crypto.createHash('sha256').update(json).digest('hex'));
