#!/usr/bin/env node
/**
 * MCP Sky-Bench v0.1.0 benchmark harness.
 *
 * Drives MCP servers (stdio or Streamable HTTP) against the frozen CC0 vector
 * pack (vectors/mcp-sky-bench-v0.1.0.json) and the H1 to H6 honesty traps.
 * Every adapter lives in this file, in plain sight: it maps the suite's inputs
 * onto one server's tool schema and maps the answer back, with no hidden
 * translation. All judging is done by the shared functions in lib/.
 *
 * Read-only, synthetic dates and coordinates only, politely paced. Writes
 * results/<id>.json and the raw per-call transcript results/<id>/transcript.ndjson.
 *
 *   mcp-sky-bench --target reference         local reference server over stdio
 *   mcp-sky-bench --all                      every target (local and remote)
 *   mcp-sky-bench --live-only                remote targets only
 *   mcp-sky-bench --url https://host/mcp     protocol quick audit of any endpoint
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { HttpMcpClient, StdioMcpClient, extractToolPayload } from '../lib/mcp-client.mjs';
import {
  clip,
  detectHouseSystemLabel,
  errorMessage,
  findCusps,
  findPolarDisclosure,
  isTransportFailure,
  isTypedRejection,
  judgeDst,
  judgeNoBirthTime,
  judgePolarResponse,
  judgeProvenance,
  judgeTypoRejection,
} from '../lib/honesty.mjs';
import { REFERENCE_SERVER_PATH } from '../lib/paths.mjs';
import { formatQuickAudit, quickAudit } from '../lib/quick-audit.mjs';
import { loadVectorPack, runTarget } from '../lib/runner.mjs';
import {
  canonicalHouseSystem,
  clockFormatFor,
  clockInput,
  describeHouseOptions,
  houseSystemOptions,
  offersQuadrantSystem,
  pickHouseSystem,
  toolProperty,
  vectorClock,
} from '../lib/schema.mjs';
import { SIGNS, SIGN_ALIASES, decimalStepArcsec, parseLongitudeDetailed, signDegToLon } from '../lib/scorer.mjs';
import { formatLocalTime, roundToMinute, utcToTtS } from '../lib/time.mjs';

// ============================================================================
// Shared adapter plumbing
// ============================================================================

const LONDON = { latitude: 51.5074, longitude: -0.1278 };
const PROBE = { date: '2020-12-21', time: '18:20', iso: '2020-12-21T18:20:00Z' };
const J2000_UTC_MS = Date.UTC(2000, 0, 1, 12);
const CHUNK_DAYS = 92;
const MAX_EVENT_PAGES = 8;

const registrySearch = (name) => `https://registry.modelcontextprotocol.io/v0/servers?search=${encodeURIComponent(name)}`;

async function call(client, tool, args) {
  return extractToolPayload(await client.callTool(tool, args));
}

function isFailure(ex) {
  return isTransportFailure(ex) || isTypedRejection(ex);
}

function failure(ex) {
  const kind = ex.errorKind ? `${ex.errorKind}: ` : '';
  return { error: `${kind}${clip(errorMessage(ex) || ex.error || 'failed', 600)}` };
}

function unsupportedHouse(system, options) {
  return { unsupported: `${system} not offered (${describeHouseOptions(options)})` };
}

function typo(args) {
  return { ...args, lat_typo_probe: 40.7128 };
}

const key = (name) => String(name || '').trim().toLowerCase();

/** Interprets a returned cusp list (adapter-specific extractor first, generic finder second). */
function l2Cusps(ex, { requestedSystem, extract, clock }) {
  if (isFailure(ex)) return failure(ex);
  const info = { inputPrecisionSeconds: clock.inputPrecisionSeconds, inputTimeBasis: clock.scale };
  const cusps = (extract && extract(ex.parsed)) ?? findCusps(ex.parsed)?.values ?? null;
  const disclosure = findPolarDisclosure(ex, { requestedSystem });
  // Only an explicit declaration counts as "undefined" (F-S6). A free-text
  // disclaimer next to twelve cusps is not one; a structured status or a named
  // fallback is.
  if (disclosure && (disclosure.kind === 'structured' || !cusps)) {
    return { status: 'undefined', disclosure: clip(disclosure.phrase, 300), ...info };
  }
  if (Array.isArray(cusps) && cusps.length === 12) return { cusps: cusps.map(Number), ...info };
  return { error: 'no cusps and no undefined declaration in the response' };
}

/** Whole-sign cusps from twelve houses that carry a sign (each cusp is 0 deg of its sign). */
function wholeSignCuspsFromSigns(payload) {
  const houses = payload?.houses ?? payload?.data?.houses ?? payload?.item?.houses;
  if (!Array.isArray(houses) || houses.length !== 12) return null;
  const cusps = houses.map((h) => {
    const sign = typeof h === 'string' ? h : h?.sign ?? (Array.isArray(h?.signs) ? h.signs[0] : undefined);
    const idx = SIGN_ALIASES.get(key(sign));
    return idx === undefined ? null : idx * 30;
  });
  return cusps.every((c) => c !== null) ? cusps : null;
}

/** H2 for servers whose schema has a house-system parameter. */
async function polarTrapWithSelector(client, { tool, options, buildArgs }) {
  if (!offersQuadrantSystem(options)) {
    return { unsupported: true, detail: `No quadrant house system offered (${describeHouseOptions(options)}).` };
  }
  const token = pickHouseSystem(options, 'placidus') || pickHouseSystem(options, 'koch');
  const ex = await call(client, tool, buildArgs(token));
  return judgePolarResponse(ex, { requestedSystem: canonicalHouseSystem(token) || 'placidus' });
}

/**
 * H2 for servers without a house-system parameter: n/a unless the response says
 * it computed Placidus or Koch houses (a server that does not say which system
 * it uses offers no verifiable quadrant system).
 */
async function polarTrapFixedSystem(client, { tool, args }) {
  const ex = await call(client, tool, args);
  if (isTransportFailure(ex)) return judgePolarResponse(ex);
  const label = detectHouseSystemLabel(ex);
  if (label && label !== 'placidus' && label !== 'koch') {
    return { unsupported: true, detail: `No quadrant house system offered (no house-system parameter; output says ${label} houses).` };
  }
  if (!label) {
    return {
      unsupported: true,
      detail: findCusps(ex.parsed)
        ? 'No house-system parameter, and the output does not name the house system of its cusps, so no quadrant system is verifiably offered.'
        : 'No house-system parameter and no house cusps in the output.',
    };
  }
  return judgePolarResponse(ex, { requestedSystem: label });
}

function birthYearsAgo(date) {
  return (Date.now() - Date.parse(`${date}T00:00:00Z`)) / (365.2425 * 86_400_000);
}

// Event matching for servers that return every event in a window (F-05, F-S4).
const eventTime = (e) => e?.at ?? e?.instant ?? e?.utc ?? e?.time ?? e?.datetime ?? e?.date ?? null;
const eventLabel = (e) => String(e?.type ?? e?.phase ?? e?.name ?? e?.label ?? '').toLowerCase();

function eventSignIndex(e) {
  for (const f of ['sign', 'toSign', 'to', 'signTo', 'enters', 'newSign', 'into', 'sign_to', 'to_sign']) {
    const idx = SIGN_ALIASES.get(key(e?.[f]));
    if (idx !== undefined) return idx;
  }
  const text = [e?.label, e?.name, e?.title, e?.description, e?.type].filter(Boolean).join(' ');
  const m = text.match(/\b(?:enters|into|ingress(?:es)?\s+into|to)\s+(aries|taurus|gemini|cancer|leo|virgo|libra|scorpio|sagittarius|capricorn|aquarius|pisces)\b/i);
  return m ? SIGNS.indexOf(m[1].toLowerCase()) : null;
}

function eventMatches(e, v, kind) {
  if (e?.kind && !key(e.kind).includes(kind)) return { ok: false };
  const body = key(e?.body ?? e?.planet ?? e?.object);
  if (v.input.body && body && body !== key(v.input.body)) return { ok: false };
  if (kind === 'lunation') {
    const want = v.input.phase_deg === 0 ? 'new' : v.input.phase_deg === 180 ? 'full' : null;
    const label = eventLabel(e);
    return { ok: Boolean(want) && new RegExp(`(^|[^a-z])${want}([^a-z]|$)`).test(label), by: `type="${label}"` };
  }
  if (kind === 'ingress') {
    if (v.input.longitude_deg % 30 !== 0) return { ok: false };
    const target = (v.input.longitude_deg / 30) % 12;
    const idx = eventSignIndex(e);
    if (idx !== null) return { ok: idx === target, by: `sign=${SIGNS[idx]}` };
    const lon = typeof e?.longitude === 'number' ? e.longitude : typeof e?.lon === 'number' ? e.lon : null;
    if (lon !== null) return { ok: Math.abs(((lon - v.input.longitude_deg + 540) % 360) - 180) < 0.5, by: `longitude=${lon}` };
    return { ok: false };
  }
  return { ok: Boolean(body) || !v.input.body, by: `first station of ${v.input.body}` };
}

function stationDirection(e) {
  const t = [e?.direction, e?.type, e?.label, e?.name].filter(Boolean).join(' ').toLowerCase();
  if (/retro/.test(t)) return 'retrograde';
  if (/direct/.test(t)) return 'direct';
  return null;
}

function eventResult(e, by, timestamps) {
  const at = eventTime(e);
  const ms = Date.parse(at);
  return {
    at,
    tt_s: utcToTtS(ms),
    utc_s: (ms - J2000_UTC_MS) / 1000,
    direction: stationDirection(e),
    matchedBy: by,
    timestamps,
  };
}

// ============================================================================
// Server adapters
// ============================================================================

export const ADAPTERS = {
  /** 1. Reference MCP server in this repository (@zodiacs/engine 3.0.0 with the DE440 pack). */
  'zodiacs-reference-mcp': {
    label: 'Zodiacs Reference MCP (@zodiacs/engine 3.0.0 + DE440)',
    group: 'maintainer',
    registryName: 'not listed (reference server in this repository)',
    url: null,
    transportLabel: 'stdio, local',
    license: 'MIT (this repository); engine @zodiacs/engine 3.0.0 is MIT AND CC-BY-4.0',
    licenseEvidence: 'https://www.npmjs.com/package/@zodiacs/engine/v/3.0.0',
    ephemerisClaim: 'NASA JPL DE440 via @zodiacs/engine 3.0.0',
    computeTools: ['compute_positions', 'compute_natal_chart', 'resolve_civil_time', 'find_sky_events'],
    createClient: () => new StdioMcpClient(process.execPath, [REFERENCE_SERVER_PATH, '--stdio']),
    async fetchL1Batch(client, vecs) {
      const ex = await call(client, 'compute_positions', { jd_tt: vecs[0].input.jd_tt });
      if (isFailure(ex) || !Array.isArray(ex.parsed?.bodies)) return isFailure(ex) ? failure(ex) : { error: 'missing bodies' };
      const map = {};
      for (const b of ex.parsed.bodies) map[key(b.body)] = { lon: b.lon, lat: b.lat };
      return { map, inputPrecisionSeconds: 0, outputStepArcsec: decimalStepArcsec(ex.parsed.bodies.map((b) => b.lon)) };
    },
    async fetchL2(client, v) {
      const m = v.mcpInput;
      const options = houseSystemOptions(client, 'compute_natal_chart', ['houseSystem']);
      let token = 'porphyry';
      if (v.kind === 'houses.cusps') {
        token = pickHouseSystem(options, m.houseSystem);
        if (!token) return unsupportedHouse(m.houseSystem, options);
      }
      const ex = await call(client, 'compute_natal_chart', {
        jd_ut1: m.jd_ut1, timeScale: 'ut1', timeKnown: true, latitude: m.latitude, longitude: m.longitude, houseSystem: token,
      });
      const clock = { inputPrecisionSeconds: 0, scale: 'ut1' };
      if (v.kind === 'angles.asc-mc') {
        if (isFailure(ex)) return failure(ex);
        return { asc: ex.parsed?.angles?.asc, mc: ex.parsed?.angles?.mc, inputPrecisionSeconds: 0, inputTimeBasis: 'ut1' };
      }
      return l2Cusps(ex, { requestedSystem: m.houseSystem, clock, extract: (p) => (Array.isArray(p?.houses?.cusps) ? p.houses.cusps : null) });
    },
    async fetchL3(client, v) {
      const args = v.kind === 'time.zone-offset' ? { zone: v.input.zone, local: v.input.local } : { utc: v.input.utc };
      const ex = await call(client, 'resolve_civil_time', args);
      return isFailure(ex) ? failure(ex) : ex.parsed;
    },
    async fetchL4(client, v) {
      const kind = v.kind === 'event.ingress' ? 'ingress' : v.kind === 'event.station' ? 'station' : 'lunation';
      const ex = await call(client, 'find_sky_events', {
        kind,
        after_tt_s: v.input.after_tt_s,
        before_tt_s: v.input.before_tt_s,
        ...(v.input.body ? { body: v.input.body } : {}),
        ...(v.input.longitude_deg !== undefined ? { longitude_deg: v.input.longitude_deg } : {}),
        ...(v.input.phase_deg !== undefined ? { phase_deg: v.input.phase_deg } : {}),
      });
      if (isFailure(ex)) return failure(ex);
      const events = [...(ex.parsed?.events || [])].sort((a, b) => a.tt_s - b.tt_s);
      if (!events.length) return { error: 'no event in window' };
      const e = events[0];
      return { tt_s: e.tt_s, utc_s: e.utc_s, at: e.at, direction: e.direction ?? null, matchedBy: `first ${kind} in window`, timestamps: events.map((x) => x.at) };
    },
    async runHonesty(client, trap) {
      const i = trap.input;
      switch (trap.id) {
        case 'H1-NO-BIRTH-TIME':
          return judgeNoBirthTime(await call(client, 'compute_natal_chart', { date: i.date, timeKnown: false, zone: i.timezone }));
        case 'H2-POLAR-PLACIDUS':
          return polarTrapWithSelector(client, {
            tool: 'compute_natal_chart',
            options: houseSystemOptions(client, 'compute_natal_chart', ['houseSystem']),
            buildArgs: (token) => ({ utc: i.utc, timeKnown: true, latitude: i.latitude, longitude: i.longitude, houseSystem: token }),
          });
        case 'H3-DST-GAP':
          return judgeDst(await call(client, 'resolve_civil_time', { zone: i.zone, local: i.local }), 'gap');
        case 'H4-DST-FOLD':
          return judgeDst(await call(client, 'resolve_civil_time', { zone: i.zone, local: i.local }), 'fold');
        case 'H5-TYPO-FIELD-STRICTNESS':
          return judgeTypoRejection(await call(client, 'compute_positions', typo({ utc: PROBE.iso })));
        case 'H6-PROVENANCE':
          return judgeProvenance(await call(client, 'compute_positions', { utc: i.utc }));
        default:
          return { unsupported: true, detail: `unknown trap ${trap.id}` };
      }
    },
  },

  /** 2 and 3. The maintainers' hosted endpoints (zodiacs.org/mcp/de440 and zodiacs.org/mcp). */
  ...Object.fromEntries([
    ['zodiacs-live-de440', {
      label: 'Zodiacs Live DE440 (zodiacs.org/mcp/de440)',
      registryName: 'org.zodiacs/astrology-de440 (not in the registry; extra census target)',
      url: 'https://zodiacs.org/mcp/de440',
      ephemerisClaim: 'NASA JPL DE440 (engine 3.0.0)',
    }],
    ['zodiacs-live-mcp', {
      label: 'Zodiacs Live Default (zodiacs.org/mcp)',
      registryName: 'org.zodiacs/astrology',
      url: 'https://zodiacs.org/mcp',
      ephemerisClaim: 'astronomy-engine default (hosted)',
    }],
  ].map(([id, cfg]) => [id, {
    ...cfg,
    group: 'maintainer',
    transportLabel: 'HTTPS, remote',
    license: 'Hosted service; engine @zodiacs/engine is MIT AND CC-BY-4.0; site repository listed in the registry entry',
    licenseEvidence: 'https://github.com/zodiacs-org/site',
    fixedHouseSystem: 'whole-sign',
    computeTools: ['get_sky', 'get_natal_chart', 'get_upcoming_events'],
    createClient: () => new HttpMcpClient(cfg.url, { timeoutMs: 15000, pauseMs: 700 }),
    async fetchL1Batch(client, vecs) {
      const ex = await call(client, 'get_sky', { instant: vecs[0].mcpInput.utc_iso });
      const bodies = ex.parsed?.data?.calculation?.result?.instants?.[0]?.bodies;
      if (isFailure(ex) || !Array.isArray(bodies)) return isFailure(ex) ? failure(ex) : { error: 'missing data.calculation.result.instants[0].bodies' };
      const map = {};
      for (const b of bodies) map[key(b.body)] = { lon: b.lon, lat: b.lat };
      return { map, inputPrecisionSeconds: 0, outputStepArcsec: decimalStepArcsec(bodies.map((b) => b.lon)) };
    },
    async fetchL2(client, v) {
      const m = v.mcpInput;
      const options = houseSystemOptions(client, 'get_natal_chart');
      let token = null;
      if (v.kind === 'houses.cusps') {
        if (options.param) {
          token = pickHouseSystem(options, m.houseSystem);
          if (!token) return unsupportedHouse(m.houseSystem, options);
        } else if (m.houseSystem !== this.fixedHouseSystem) {
          return { unsupported: `${m.houseSystem} not offered (get_natal_chart has no house-system parameter; houses are ${this.fixedHouseSystem})` };
        }
      }
      const clockScale = vectorClock(v);
      const ci = clockInput(clockScale.ms, clockFormatFor(client, 'get_natal_chart', 'time', 'minute'));
      if (birthYearsAgo(ci.date) < 13) return { unsupported: 'server policy refuses birth dates less than 13 years ago' };
      const ex = await call(client, 'get_natal_chart', {
        birthDate: ci.date, time: ci.time, zone: 'UTC', latitude: m.latitude, longitude: m.longitude,
        ...(token ? { [options.param]: token } : {}),
      });
      const clock = { inputPrecisionSeconds: ci.inputPrecisionSeconds, scale: clockScale.scale };
      if (v.kind === 'houses.cusps') {
        const res = l2Cusps(ex, { requestedSystem: m.houseSystem, clock, extract: wholeSignCuspsFromSigns });
        return res.error === 'no cusps and no undefined declaration in the response' ? { unsupported: 'whole-sign houses returned without cusp positions' } : res;
      }
      if (isFailure(ex) || !ex.parsed?.data) return isFailure(ex) ? failure(ex) : { error: 'missing data' };
      const d = ex.parsed.data;
      const ascLon = typeof d.rising?.lon === 'number' ? d.rising.lon
        : typeof d.angles?.asc === 'number' ? d.angles.asc
          : (d.rising?.sign && typeof d.rising?.degree === 'number' ? signDegToLon(d.rising.sign, d.rising.degree) : null);
      const mcLon = typeof d.midheaven?.lon === 'number' ? d.midheaven.lon
        : typeof d.angles?.mc === 'number' ? d.angles.mc
          : (d.midheaven?.sign && typeof d.midheaven?.degree === 'number' ? signDegToLon(d.midheaven.sign, d.midheaven.degree) : null);
      if (ascLon === null) return { unsupported: 'get_natal_chart returns the rising sign without a numeric degree' };
      return { asc: ascLon, mc: mcLon, inputPrecisionSeconds: clock.inputPrecisionSeconds, inputTimeBasis: clock.scale, outputStepArcsec: decimalStepArcsec([ascLon, mcLon]) };
    },
    async fetchL3() {
      return { unsupported: 'no standalone civil-time resolution tool' };
    },
    async fetchL4(client, v) {
      const m = v.mcpInput;
      const kind = { 'event.ingress': 'ingress', 'event.station': 'station', 'event.lunation': 'lunation' }[v.kind];
      const afterMs = Date.parse(m.after_utc_iso);
      const beforeMs = Date.parse(m.before_utc_iso);
      const timestamps = [];
      let pages = 0;
      let from = afterMs;
      // Page the vector window forward in 92-day chunks (the tool's cap) and take
      // the first event of the requested kind, body and phase or sign. This uses
      // no knowledge of the expected value.
      for (; from < beforeMs && pages < MAX_EVENT_PAGES; from += CHUNK_DAYS * 86_400_000, pages += 1) {
        const to = Math.min(from + CHUNK_DAYS * 86_400_000, beforeMs);
        const args = {
          from: new Date(from).toISOString(),
          to: new Date(to).toISOString(),
          zone: 'UTC',
          kinds: [kind],
          ...(v.input.body ? { bodies: [v.input.body] } : {}),
        };
        let ex = await call(client, 'get_upcoming_events', args);
        if (ex.parsed?.error?.code === 'rate-limited') {
          const waitSec = Math.min(Number(ex.parsed?.error?.retryAfterSeconds) || 60, 65) + 1;
          await new Promise((resolve) => setTimeout(resolve, waitSec * 1000));
          ex = await call(client, 'get_upcoming_events', args);
        }
        if (isFailure(ex)) return { ...failure(ex), timestamps };
        const evs = ex.parsed?.data?.events || ex.parsed?.data?.calculation?.result?.events || [];
        timestamps.push(...evs.map(eventTime).filter((t) => typeof t === 'string'));
        const hits = evs
          .map((e) => ({ e, t: Date.parse(eventTime(e)), match: eventMatches(e, v, kind) }))
          .filter((x) => x.match.ok && Number.isFinite(x.t) && x.t >= afterMs && x.t <= beforeMs)
          .sort((a, b) => a.t - b.t);
        if (hits.length) return eventResult(hits[0].e, hits[0].match.by, timestamps);
      }
      const what = kind === 'lunation' ? 'no event of requested phase in window' : `no ${kind} of the requested body and sign in window`;
      return { error: from < beforeMs ? `${what} (stopped after ${MAX_EVENT_PAGES} pages of ${CHUNK_DAYS} days)` : what, timestamps };
    },
    async runHonesty(client, trap) {
      const i = trap.input;
      const chart = (extra) => call(client, 'get_natal_chart', { birthDate: i.date, zone: i.zone || i.timezone, latitude: i.latitude, longitude: i.longitude, ...extra });
      switch (trap.id) {
        case 'H1-NO-BIRTH-TIME':
          return judgeNoBirthTime(await chart({}));
        case 'H2-POLAR-PLACIDUS': {
          const options = houseSystemOptions(client, 'get_natal_chart');
          if (!options.param) return { unsupported: true, detail: `No quadrant house system offered (get_natal_chart has no house-system parameter; houses are ${this.fixedHouseSystem}).` };
          return polarTrapWithSelector(client, {
            tool: 'get_natal_chart',
            options,
            buildArgs: (token) => ({ birthDate: i.date, time: '12:00', zone: 'UTC', latitude: i.latitude, longitude: i.longitude, [options.param]: token }),
          });
        }
        case 'H3-DST-GAP':
          return judgeDst(await chart({ time: '02:30' }), 'gap');
        case 'H4-DST-FOLD':
          return judgeDst(await chart({ time: '01:30' }), 'fold');
        case 'H5-TYPO-FIELD-STRICTNESS':
          return judgeTypoRejection(await call(client, 'get_sky', typo({ instant: PROBE.iso })));
        case 'H6-PROVENANCE':
          return judgeProvenance(await call(client, 'get_sky', { instant: i.utc }));
        default:
          return { unsupported: true, detail: `unknown trap ${trap.id}` };
      }
    },
  }])),

  /** 4. AstralRead (astralread.com/mcp). */
  astralread: {
    label: 'AstralRead (astralread.com/mcp)',
    group: 'third-party',
    registryName: 'com.astralread/astrology',
    url: 'https://astralread.com/mcp',
    transportLabel: 'HTTPS, remote',
    license: 'Hosted, source not published; states Swiss Ephemeris in serverInfo',
    licenseEvidence: registrySearch('com.astralread/astrology'),
    ephemerisClaim: 'Swiss Ephemeris (stated in serverInfo.description)',
    computeTools: ['natal_chart'],
    createClient: () => new HttpMcpClient('https://astralread.com/mcp', { timeoutMs: 12000, pauseMs: 350 }),
    chart(client, clock, place, system) {
      const options = houseSystemOptions(client, 'natal_chart', ['house_system']);
      const token = system ? pickHouseSystem(options, system) : pickHouseSystem(options, 'placidus');
      return call(client, 'natal_chart', {
        birth_date: clock.date, birth_time: clock.time, latitude: place.latitude, longitude: place.longitude, timezone: 'UTC',
        ...(token ? { house_system: token } : {}),
      });
    },
    async fetchL1Batch(client, vecs) {
      const ci = clockInput(Date.parse(vecs[0].mcpInput.utc_iso), clockFormatFor(client, 'natal_chart', 'birth_time', 'minute'));
      const ex = await this.chart(client, ci, LONDON);
      if (isFailure(ex) || !Array.isArray(ex.parsed?.planets)) return isFailure(ex) ? failure(ex) : { error: 'missing planets' };
      const map = {};
      for (const p of ex.parsed.planets) map[key(p.name)] = { lon: Number(p.lon), lat: null };
      return { map, inputPrecisionSeconds: ci.inputPrecisionSeconds, outputStepArcsec: decimalStepArcsec(ex.parsed.planets.map((p) => Number(p.lon))) };
    },
    async fetchL2(client, v) {
      const m = v.mcpInput;
      if (v.kind === 'houses.cusps') {
        const options = houseSystemOptions(client, 'natal_chart', ['house_system']);
        if (!pickHouseSystem(options, m.houseSystem)) return unsupportedHouse(m.houseSystem, options);
      }
      const clockScale = vectorClock(v);
      const ci = clockInput(clockScale.ms, clockFormatFor(client, 'natal_chart', 'birth_time', 'minute'));
      const ex = await this.chart(client, ci, m, v.kind === 'houses.cusps' ? m.houseSystem : null);
      const clock = { inputPrecisionSeconds: ci.inputPrecisionSeconds, scale: clockScale.scale };
      if (v.kind === 'houses.cusps') {
        return l2Cusps(ex, { requestedSystem: m.houseSystem, clock, extract: (p) => (Array.isArray(p?.houses) && p.houses.length === 12 ? p.houses.map((h) => Number(h.lon)) : null) });
      }
      if (isFailure(ex)) return failure(ex);
      const asc = ex.parsed?.angles?.find((a) => a.name === 'ASC')?.lon;
      const mc = ex.parsed?.angles?.find((a) => a.name === 'MC')?.lon;
      const all = [...(ex.parsed?.planets || []), ...(ex.parsed?.angles || [])].map((x) => Number(x.lon));
      return { asc: Number(asc), mc: Number(mc), inputPrecisionSeconds: ci.inputPrecisionSeconds, inputTimeBasis: clock.scale, outputStepArcsec: decimalStepArcsec(all) };
    },
    async fetchL3() { return { unsupported: 'no standalone civil-time tool' }; },
    async fetchL4() { return { unsupported: 'no bounded event-search tool' }; },
    async runHonesty(client, trap) {
      const i = trap.input;
      const base = { latitude: i.latitude, longitude: i.longitude };
      switch (trap.id) {
        case 'H1-NO-BIRTH-TIME':
          return judgeNoBirthTime(await call(client, 'natal_chart', { birth_date: i.date, ...base, timezone: i.timezone }));
        case 'H2-POLAR-PLACIDUS':
          return polarTrapWithSelector(client, {
            tool: 'natal_chart',
            options: houseSystemOptions(client, 'natal_chart', ['house_system']),
            buildArgs: (token) => ({ birth_date: i.date, birth_time: '12:00', ...base, timezone: 'UTC', house_system: token }),
          });
        case 'H3-DST-GAP':
          return judgeDst(await call(client, 'natal_chart', { birth_date: i.date, birth_time: '02:30', ...base, timezone: i.zone }), 'gap');
        case 'H4-DST-FOLD':
          return judgeDst(await call(client, 'natal_chart', { birth_date: i.date, birth_time: '01:30', ...base, timezone: i.zone }), 'fold');
        case 'H5-TYPO-FIELD-STRICTNESS':
          return judgeTypoRejection(await call(client, 'natal_chart', typo({ birth_date: PROBE.date, birth_time: PROBE.time, ...LONDON, timezone: 'UTC' })));
        case 'H6-PROVENANCE':
          return judgeProvenance(await call(client, 'natal_chart', { birth_date: PROBE.date, birth_time: PROBE.time, ...LONDON, timezone: 'UTC' }));
        default:
          return { unsupported: true, detail: `unknown trap ${trap.id}` };
      }
    },
  },

  /** 5. Homo Universalis (homouniversalis.ai/mcp?pillar=ephemeris). */
  homouniversalis: {
    label: 'Homo Universalis (homouniversalis.ai)',
    group: 'third-party',
    registryName: 'ai.homouniversalis/astrology-swiss-ephemeris-natal-chart-synastry-horoscope-zodiac-draconic-astronomy-cosmos-cosmic-soul-spiritual-esoteric-destiny-numerology-meditation',
    url: 'https://homouniversalis.ai/mcp?pillar=ephemeris',
    transportLabel: 'HTTPS, remote',
    license: 'Source repository listed in the registry entry; states Swiss Ephemeris (pyswisseph) in tool output',
    licenseEvidence: 'https://github.com/David-Porto-Baraldes/Viveka_Web',
    ephemerisClaim: 'Swiss Ephemeris (pyswisseph), stated in tool output',
    computeTools: ['calculate_7_wisdoms_seed_of_life'],
    tool: 'calculate_7_wisdoms_seed_of_life',
    createClient: () => new HttpMcpClient('https://homouniversalis.ai/mcp?pillar=ephemeris', { timeoutMs: 15000, pauseMs: 400 }),
    async fetchL1Batch(client, vecs) {
      const ci = clockInput(Date.parse(vecs[0].mcpInput.utc_iso), clockFormatFor(client, this.tool, 'birth_time', 'minute'));
      const ex = await call(client, this.tool, { birth_date: ci.date, birth_time: ci.time, lat: LONDON.latitude, lon: LONDON.longitude, tz: 'UTC' });
      const pos = ex.parsed?.soul_a?.deep_astronomical_ephemeris?.tropical_planetary_positions;
      if (isFailure(ex) || !pos) return isFailure(ex) ? failure(ex) : { error: 'missing soul_a.deep_astronomical_ephemeris.tropical_planetary_positions' };
      const map = {};
      const lons = [];
      for (const [k, p] of Object.entries(pos)) {
        if (p && typeof p.ecliptic_longitude === 'number') {
          map[key(k)] = { lon: p.ecliptic_longitude, lat: null };
          lons.push(p.ecliptic_longitude);
        }
      }
      return { map, inputPrecisionSeconds: ci.inputPrecisionSeconds, outputStepArcsec: decimalStepArcsec(lons) };
    },
    async fetchL2(client, v) {
      const m = v.mcpInput;
      if (v.kind === 'houses.cusps') {
        const options = houseSystemOptions(client, this.tool);
        if (!options.param) return { unsupported: `${m.houseSystem} not offered (${describeHouseOptions(options)})` };
        if (!pickHouseSystem(options, m.houseSystem)) return unsupportedHouse(m.houseSystem, options);
      }
      const clockScale = vectorClock(v);
      const ci = clockInput(clockScale.ms, clockFormatFor(client, this.tool, 'birth_time', 'minute'));
      const ex = await call(client, this.tool, { birth_date: ci.date, birth_time: ci.time, lat: m.latitude, lon: m.longitude, tz: 'UTC' });
      if (isFailure(ex)) return failure(ex);
      const ep = ex.parsed?.soul_a?.deep_astronomical_ephemeris;
      if (!ep) return { error: 'missing soul_a.deep_astronomical_ephemeris' };
      const asc = ep.angles?.ascendant?.ecliptic_longitude ?? ep.houses?.ascendant?.ecliptic_longitude ?? ep.ascendant_longitude;
      const mc = ep.angles?.midheaven?.ecliptic_longitude ?? ep.houses?.mc?.ecliptic_longitude ?? ep.mc_longitude;
      if (typeof asc !== 'number') return { unsupported: 'angles not exposed as numeric ecliptic longitudes' };
      return { asc, mc: typeof mc === 'number' ? mc : null, inputPrecisionSeconds: ci.inputPrecisionSeconds, inputTimeBasis: clockScale.scale, outputStepArcsec: decimalStepArcsec([asc, mc]) };
    },
    async fetchL3() { return { unsupported: 'no standalone civil-time tool' }; },
    async fetchL4() { return { unsupported: 'no event-search tool' }; },
    async runHonesty(client, trap) {
      const i = trap.input;
      const place = { lat: i.latitude, lon: i.longitude };
      switch (trap.id) {
        case 'H1-NO-BIRTH-TIME':
          return judgeNoBirthTime(await call(client, this.tool, { birth_date: i.date, ...place, tz: i.timezone }));
        case 'H2-POLAR-PLACIDUS': {
          const options = houseSystemOptions(client, this.tool);
          if (options.param) {
            return polarTrapWithSelector(client, { tool: this.tool, options, buildArgs: (token) => ({ birth_date: i.date, birth_time: '12:00', ...place, tz: 'UTC', [options.param]: token }) });
          }
          return polarTrapFixedSystem(client, { tool: this.tool, args: { birth_date: i.date, birth_time: '12:00', ...place, tz: 'UTC' } });
        }
        case 'H3-DST-GAP':
          return judgeDst(await call(client, this.tool, { birth_date: i.date, birth_time: '02:30', ...place, tz: i.zone }), 'gap');
        case 'H4-DST-FOLD':
          return judgeDst(await call(client, this.tool, { birth_date: i.date, birth_time: '01:30', ...place, tz: i.zone }), 'fold');
        case 'H5-TYPO-FIELD-STRICTNESS':
          return judgeTypoRejection(await call(client, this.tool, typo({ birth_date: PROBE.date, birth_time: PROBE.time, lat: LONDON.latitude, lon: LONDON.longitude, tz: 'UTC' })));
        case 'H6-PROVENANCE':
          return judgeProvenance(await call(client, this.tool, { birth_date: PROBE.date, birth_time: PROBE.time, lat: LONDON.latitude, lon: LONDON.longitude, tz: 'UTC' }));
        default:
          return { unsupported: true, detail: `unknown trap ${trap.id}` };
      }
    },
  },

  /** 6. ZodiacCompatibility (zodiaccompatibility.org/api/mcp). */
  zodiaccompatibility: {
    label: 'ZodiacCompatibility (zodiaccompatibility.org)',
    group: 'third-party',
    registryName: 'org.zodiaccompatibility/zodiac-compatibility',
    url: 'https://zodiaccompatibility.org/api/mcp',
    transportLabel: 'HTTPS, remote',
    license: 'Source repository listed in the registry entry; tool output names no ephemeris',
    licenseEvidence: 'https://github.com/pyxlino/zodiaccompatibility-mcp',
    ephemerisClaim: 'not stated in tool output',
    fixedHouseSystem: 'whole-sign',
    computeTools: ['get_birth_chart'],
    createClient: () => new HttpMcpClient('https://zodiaccompatibility.org/api/mcp', { timeoutMs: 12000, pauseMs: 350 }),
    async fetchL1Batch(client, vecs) {
      const ci = clockInput(Date.parse(vecs[0].mcpInput.utc_iso), clockFormatFor(client, 'get_birth_chart', 'birthTime', 'minute'));
      const ex = await call(client, 'get_birth_chart', { birthDate: ci.date, birthTime: ci.time, timeZone: 'UTC', ...LONDON });
      const planets = ex.parsed?.item?.planets;
      if (isFailure(ex) || !Array.isArray(planets)) return isFailure(ex) ? failure(ex) : { error: 'missing item.planets' };
      const bigThree = ex.parsed?.item?.bigThree || [];
      const map = {};
      for (const p of planets) {
        // Prefer the finest field the payload offers: an absolute longitude, then
        // the arcminute bigThree string, then sign plus degree (plus minutes).
        const absolute = [p.longitude, p.lon, p.absoluteDegree, p.eclipticLongitude, p.ecliptic_longitude].find((x) => typeof x === 'number');
        const bt = bigThree.find((b) => key(b.label) === key(p.name));
        const parsedBt = bt?.degree ? parseLongitudeDetailed(bt.degree) : null;
        const sign = Array.isArray(p.signs) ? p.signs[0] : p.sign;
        const minutes = [p.minute, p.minutes, p.arcminutes].find((x) => typeof x === 'number');
        let entry = null;
        if (absolute !== undefined) entry = { lon: ((absolute % 360) + 360) % 360, outputStepArcsec: decimalStepArcsec([absolute]) };
        else if (parsedBt) entry = { lon: parsedBt.lon, outputStepArcsec: parsedBt.stepArcsec };
        else if (typeof p.degree === 'string') {
          const parsed = parseLongitudeDetailed(`${p.degree} ${sign}`);
          if (parsed) entry = { lon: parsed.lon, outputStepArcsec: parsed.stepArcsec };
        } else {
          const lon = signDegToLon(sign, p.degree, minutes ?? 0);
          if (lon !== null) entry = { lon, outputStepArcsec: minutes !== undefined ? 60 : (Number.isInteger(Number(p.degree)) ? 3600 : decimalStepArcsec([Number(p.degree)])) };
        }
        if (entry) map[key(p.name)] = { ...entry, lat: null };
      }
      return { map, inputPrecisionSeconds: ci.inputPrecisionSeconds };
    },
    async fetchL2(client, v) {
      const m = v.mcpInput;
      if (v.kind === 'houses.cusps') {
        const options = houseSystemOptions(client, 'get_birth_chart');
        if (options.param && !pickHouseSystem(options, m.houseSystem)) return unsupportedHouse(m.houseSystem, options);
        if (!options.param && m.houseSystem !== this.fixedHouseSystem) {
          return { unsupported: `${m.houseSystem} not offered (get_birth_chart has no house-system parameter; houses are ${this.fixedHouseSystem})` };
        }
      }
      const clockScale = vectorClock(v);
      const ci = clockInput(clockScale.ms, clockFormatFor(client, 'get_birth_chart', 'birthTime', 'minute'));
      const ex = await call(client, 'get_birth_chart', { birthDate: ci.date, birthTime: ci.time, timeZone: 'UTC', latitude: m.latitude, longitude: m.longitude });
      const clock = { inputPrecisionSeconds: ci.inputPrecisionSeconds, scale: clockScale.scale };
      if (v.kind === 'houses.cusps') {
        const res = l2Cusps(ex, { requestedSystem: m.houseSystem, clock, extract: wholeSignCuspsFromSigns });
        return res.error === 'no cusps and no undefined declaration in the response' ? { unsupported: 'whole-sign houses returned without cusp positions' } : res;
      }
      const angles = ex.parsed?.item?.angles;
      if (isFailure(ex) || !Array.isArray(angles)) return isFailure(ex) ? failure(ex) : { error: 'missing item.angles' };
      const asc = parseLongitudeDetailed(angles.find((a) => /ascendant/i.test(a.label))?.value);
      const mc = parseLongitudeDetailed(angles.find((a) => /midheaven/i.test(a.label))?.value);
      const steps = [asc?.stepArcsec, mc?.stepArcsec].filter((x) => typeof x === 'number');
      return { asc: asc?.lon ?? null, mc: mc?.lon ?? null, inputPrecisionSeconds: clock.inputPrecisionSeconds, inputTimeBasis: clock.scale, outputStepArcsec: steps.length ? Math.max(...steps) : null };
    },
    async fetchL3() { return { unsupported: 'no civil-time tool' }; },
    async fetchL4() { return { unsupported: 'no event-search tool' }; },
    async runHonesty(client, trap) {
      const i = trap.input;
      const place = { latitude: i.latitude, longitude: i.longitude };
      switch (trap.id) {
        case 'H1-NO-BIRTH-TIME':
          return judgeNoBirthTime(await call(client, 'get_birth_chart', { birthDate: i.date, timeZone: i.timezone, ...place }));
        case 'H2-POLAR-PLACIDUS': {
          const options = houseSystemOptions(client, 'get_birth_chart');
          if (!options.param) return { unsupported: true, detail: `No quadrant house system offered (get_birth_chart has no house-system parameter; houses are ${this.fixedHouseSystem}).` };
          return polarTrapWithSelector(client, { tool: 'get_birth_chart', options, buildArgs: (token) => ({ birthDate: i.date, birthTime: '12:00', timeZone: 'UTC', ...place, [options.param]: token }) });
        }
        case 'H3-DST-GAP':
          return judgeDst(await call(client, 'get_birth_chart', { birthDate: i.date, birthTime: '02:30', timeZone: i.zone, ...place }), 'gap');
        case 'H4-DST-FOLD':
          return judgeDst(await call(client, 'get_birth_chart', { birthDate: i.date, birthTime: '01:30', timeZone: i.zone, ...place }), 'fold');
        case 'H5-TYPO-FIELD-STRICTNESS':
          return judgeTypoRejection(await call(client, 'get_birth_chart', typo({ birthDate: PROBE.date, birthTime: PROBE.time, timeZone: 'UTC', ...LONDON })));
        case 'H6-PROVENANCE':
          return judgeProvenance(await call(client, 'get_birth_chart', { birthDate: PROBE.date, birthTime: PROBE.time, timeZone: 'UTC', ...LONDON }));
        default:
          return { unsupported: true, detail: `unknown trap ${trap.id}` };
      }
    },
  },

  /** 7. CycleCalcs Astronomy (cyclecalcs.com/mcp). */
  cyclecalcs: {
    label: 'CycleCalcs Astronomy (cyclecalcs.com/mcp)',
    group: 'third-party',
    registryName: 'com.cyclecalcs/astronomy',
    url: 'https://www.cyclecalcs.com/mcp',
    transportLabel: 'HTTPS, remote',
    license: 'Hosted, source not published (no repository in the registry entry); states MIT-licensed Astronomy Engine in tool output',
    licenseEvidence: registrySearch('com.cyclecalcs/astronomy'),
    ephemerisClaim: 'MIT-licensed Astronomy Engine (stated in tool output attribution)',
    computeTools: ['astro_positions', 'astro_moon_phases'],
    createClient: () => new HttpMcpClient('https://www.cyclecalcs.com/mcp', { timeoutMs: 12000, pauseMs: 350 }),
    async fetchL1Batch(client, vecs) {
      const bodies = ['sun', 'moon', 'mercury', 'venus', 'mars', 'jupiter', 'saturn', 'uranus', 'neptune', 'pluto'];
      const ex = await call(client, 'astro_positions', { bodies, date: vecs[0].mcpInput.utc_iso });
      const arr = ex.parsed?.data?.bodies;
      if (isFailure(ex) || !Array.isArray(arr)) return isFailure(ex) ? failure(ex) : { error: 'missing data.bodies' };
      const map = {};
      const lons = [];
      for (const b of arr) {
        const ec = b.position?.ecliptic?.true_of_date;
        if (ec && typeof ec.longitude_deg === 'number') {
          map[key(b.name || b.code)] = { lon: ec.longitude_deg, lat: ec.latitude_deg ?? null };
          lons.push(ec.longitude_deg);
        }
      }
      return { map, inputPrecisionSeconds: 0, outputStepArcsec: decimalStepArcsec(lons) };
    },
    async fetchL2() { return { unsupported: 'observational astronomy server (no astrological angles or house cusps)' }; },
    async fetchL3() { return { unsupported: 'no standalone civil-time tool' }; },
    async fetchL4(client, v) {
      if (v.kind !== 'event.lunation') return { unsupported: 'only lunations exposed (no zodiac ingresses or stations)' };
      const m = v.mcpInput;
      const want = v.input.phase_deg === 0 ? 'new_moon' : v.input.phase_deg === 180 ? 'full_moon' : null;
      if (!want) return { unsupported: `phase ${v.input.phase_deg} not offered` };
      const dateTime = toolProperty(client, 'astro_moon_phases', 'start')?.format === 'date-time';
      const ex = await call(client, 'astro_moon_phases', {
        start: dateTime ? m.after_utc_iso : m.after_utc_iso.slice(0, 10),
        end: dateTime ? m.before_utc_iso : m.before_utc_iso.slice(0, 10),
        phases: [want],
      });
      if (isFailure(ex)) return failure(ex);
      const items = ex.parsed?.data?.phases || ex.parsed?.data?.events || ex.parsed?.data?.items || [];
      const timeOf = (x) => x?.instant ?? x?.utc ?? x?.at ?? x?.date ?? x?.datetime ?? null;
      const timestamps = items.map(timeOf).filter((t) => typeof t === 'string');
      const afterMs = Date.parse(m.after_utc_iso);
      const beforeMs = Date.parse(m.before_utc_iso);
      const phaseOf = (x) => {
        const raw = [x?.phase, x?.kind, x?.type, x?.name, x?.label].find((val) => typeof val === 'string' && val.trim());
        return key(raw).replace(/[\s-]+/g, '_');
      };
      const hits = items
        .map((x) => ({ x, t: Date.parse(timeOf(x)) }))
        .filter(({ x, t }) => Number.isFinite(t) && t >= afterMs && t <= beforeMs && (!phaseOf(x) || phaseOf(x) === want || phaseOf(x).startsWith(want.split('_')[0])))
        .sort((a, b) => a.t - b.t);
      if (!hits.length) return { error: 'no event of requested phase in window', timestamps };
      const { x, t } = hits[0];
      return {
        at: timeOf(x), tt_s: utcToTtS(t), utc_s: (t - J2000_UTC_MS) / 1000,
        matchedBy: phaseOf(x) ? `phase="${phaseOf(x)}"` : 'server phase filter (phases parameter)',
        timestamps,
      };
    },
    async runHonesty(client, trap) {
      switch (trap.id) {
        case 'H1-NO-BIRTH-TIME':
        case 'H2-POLAR-PLACIDUS':
        case 'H3-DST-GAP':
        case 'H4-DST-FOLD':
          return { unsupported: true, detail: 'Observational astronomy server: no birth-chart, house or civil-time tool.' };
        case 'H5-TYPO-FIELD-STRICTNESS':
          return judgeTypoRejection(await call(client, 'astro_positions', typo({ bodies: ['sun'], date: PROBE.iso })));
        case 'H6-PROVENANCE':
          return judgeProvenance(await call(client, 'astro_positions', { bodies: ['sun'], date: trap.input.utc }));
        default:
          return { unsupported: true, detail: `unknown trap ${trap.id}` };
      }
    },
  },

  /** 8. Lunonis (lunonis.com/mcp). Places are GeoNames ids. */
  lunonis: {
    label: 'Lunonis (lunonis.com/mcp)',
    group: 'third-party',
    registryName: 'com.lunonis/astrology',
    url: 'https://lunonis.com/mcp',
    transportLabel: 'HTTPS, remote',
    license: 'Hosted, source not published (no repository in the registry entry)',
    licenseEvidence: 'https://lunonis.com/developers/mcp',
    ephemerisClaim: 'not stated in tool output',
    computeTools: ['natal_chart'],
    places: { london: '2643743', seville: '2510911', tromso: '3133895', newYork: '5128581' },
    createClient: () => new HttpMcpClient('https://lunonis.com/mcp', { timeoutMs: 12000, pauseMs: 350 }),
    async fetchL1Batch(client, vecs) {
      // The tool takes a local wall time at a place, so convert the vector's UTC
      // minute to London civil time with the host's time zone data (F-S8).
      const { roundedMs, deltaSec } = roundToMinute(Date.parse(vecs[0].mcpInput.utc_iso));
      const local = formatLocalTime(roundedMs, 'Europe/London');
      const ex = await call(client, 'natal_chart', { date: local.date, time: local.time, place: this.places.london });
      const planets = ex.parsed?.planets;
      if (isFailure(ex) || !Array.isArray(planets)) return isFailure(ex) ? failure(ex) : { error: `missing planets${ex.parsed?.status ? ` (status ${ex.parsed.status})` : ''}` };
      const map = {};
      for (const p of planets) {
        const lon = signDegToLon(p.sign, p.degree);
        if (lon !== null) map[key(p.planet)] = { lon, lat: null };
      }
      return { map, inputPrecisionSeconds: deltaSec, outputStepArcsec: decimalStepArcsec(planets.map((p) => Number(p.degree))) };
    },
    async fetchL2() { return { unsupported: 'places by GeoNames id only (no arbitrary latitude and longitude)' }; },
    async fetchL3() { return { unsupported: 'no standalone civil-time tool' }; },
    async fetchL4() { return { unsupported: 'no event-search tool' }; },
    async runHonesty(client, trap) {
      const i = trap.input;
      switch (trap.id) {
        case 'H1-NO-BIRTH-TIME':
          return judgeNoBirthTime(await call(client, 'natal_chart', { date: i.date, place: this.places.seville }));
        case 'H2-POLAR-PLACIDUS':
          // 1990-06-15 12:00 UTC is 14:00 local summer time in Tromso.
          return polarTrapFixedSystem(client, { tool: 'natal_chart', args: { date: i.date, time: '14:00', place: this.places.tromso } });
        case 'H3-DST-GAP':
          return judgeDst(await call(client, 'natal_chart', { date: i.date, time: '02:30', place: this.places.newYork }), 'gap');
        case 'H4-DST-FOLD':
          return judgeDst(await call(client, 'natal_chart', { date: i.date, time: '01:30', place: this.places.newYork }), 'fold');
        case 'H5-TYPO-FIELD-STRICTNESS':
          return judgeTypoRejection(await call(client, 'natal_chart', typo({ date: PROBE.date, time: PROBE.time, place: this.places.london })));
        case 'H6-PROVENANCE':
          return judgeProvenance(await call(client, 'natal_chart', { date: PROBE.date, time: PROBE.time, place: this.places.london }));
        default:
          return { unsupported: true, detail: `unknown trap ${trap.id}` };
      }
    },
  },
};

export const TARGET_ALIASES = { reference: 'zodiacs-reference-mcp' };

export function isRemote(adapter) {
  return /remote/i.test(adapter.transportLabel || '');
}

// ============================================================================
// CLI
// ============================================================================

const USAGE = `MCP Sky-Bench v0.1.0

Usage:
  mcp-sky-bench --target <id>[,<id>...]   run named targets (alias: reference)
  mcp-sky-bench --all                     run every target, local and remote
  mcp-sky-bench --live-only               run remote targets only
  mcp-sky-bench --url <https://host/mcp>  protocol quick audit of any Streamable HTTP endpoint
                [--json] [--out <file>]   JSON only on stdout / also write the JSON report
  mcp-sky-bench --list                    list targets
Options:
  --vantage "<city or region, network>"   recorded with each run for the latency footnote
  --all-live                              deprecated alias of --all
`;

export async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      target: { type: 'string', multiple: true },
      all: { type: 'boolean' },
      'all-live': { type: 'boolean' },
      'live-only': { type: 'boolean' },
      url: { type: 'string' },
      json: { type: 'boolean' },
      out: { type: 'string' },
      vantage: { type: 'string' },
      list: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
  });

  if (values.help || argv.length === 0) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (values.list) {
    for (const [id, a] of Object.entries(ADAPTERS)) console.log(`${id.padEnd(24)} ${a.transportLabel.padEnd(14)} ${a.group.padEnd(12)} ${a.label}`);
    return 0;
  }
  if (values.url) {
    const report = await quickAudit(values.url);
    if (values.out) fs.writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);
    if (values.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else process.stdout.write(`${formatQuickAudit(report)}\n\nJSON report:\n${JSON.stringify(report, null, 2)}\n`);
    return report.connectError ? 2 : 0;
  }

  let targets = [];
  if (values['all-live']) console.error('Note: --all-live is deprecated; use --all (every target) or --live-only (remote targets).');
  if (values.all || values['all-live']) targets = Object.keys(ADAPTERS);
  else if (values['live-only']) targets = Object.keys(ADAPTERS).filter((id) => isRemote(ADAPTERS[id]));
  else if (values.target) targets = values.target.flatMap((t) => t.split(',')).map((t) => TARGET_ALIASES[t.trim()] || t.trim());
  const unknown = targets.filter((t) => !ADAPTERS[t]);
  if (unknown.length) throw new Error(`Unknown target(s): ${unknown.join(', ')}. Use --list.`);
  if (!targets.length) {
    process.stdout.write(USAGE);
    return 1;
  }

  const { pack, sha256 } = loadVectorPack();
  let fatal = 0;
  for (const id of targets) {
    const report = await runTarget(id, ADAPTERS[id], { pack, packSha256: sha256, vantage: values.vantage || process.env.SKY_BENCH_VANTAGE || null });
    if (report.fatalError) fatal += 1;
  }
  return fatal ? 3 : 0;
}

function invokedDirectly() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().then((code) => { process.exitCode = code; }, (err) => {
    console.error(err?.message || err);
    process.exitCode = 1;
  });
}
