#!/usr/bin/env node
/**
 * @zodiacs/mcp-sky-bench reference MCP server.
 *
 * A small MIT-licensed MCP server (stdio and Streamable HTTP, protocol
 * 2025-03-26) built on @zodiacs/engine 3.0.0 with its bundled JPL DE440 pack.
 * It is the reference implementation of the suite: it passes every v0.1.0
 * check, and the honesty traps it passes were written by the same maintainers,
 * which readers should weigh.
 *
 * Usage:
 *   node reference-server/server.mjs --stdio
 *   node reference-server/server.mjs --http --port 8791   (port 0 picks a free port)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const UNIX_EPOCH_JD = 2440587.5;
const J2000_JD = 2451545.0;
const DAY_MS = 86_400_000;
const J2000_UNIX_MS = Date.UTC(2000, 0, 1, 12);
const SERVER_VERSION = '0.1.0';
const VECTORS_TZDB = '2025c (main + backzone)';
const RECEIPT_COVERS = 'SHA-256 of the canonical JSON (keys sorted, no whitespace) of { tool, input, output, engine, ephemeris }, where output is this structuredContent without its provenance block.';

/** Accepted spellings for each engine house system, including Swiss Ephemeris letter codes. */
const HOUSE_ALIASES = {
  whole: ['whole', 'whole-sign', 'whole_sign', 'wholesign', 'W'],
  placidus: ['placidus', 'P'],
  porphyry: ['porphyry', 'O'],
  equal: ['equal', 'E', 'A'],
  'equal-mc': ['equal-mc', 'equal_mc', 'D'],
  vehlow: ['vehlow', 'V'],
  koch: ['koch', 'K'],
  regiomontanus: ['regiomontanus', 'R'],
  campanus: ['campanus', 'C'],
  topocentric: ['topocentric', 'T'],
  alcabitius: ['alcabitius', 'B'],
  morinus: ['morinus', 'M'],
  meridian: ['meridian', 'X'],
};

const dateOfJd = (jd) => new Date(Math.round((jd - UNIX_EPOCH_JD) * DAY_MS));

/** JSON with object keys sorted at every level, the input of receiptSha256. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function receiptDigest({ tool, input, output, engine, ephemeris }) {
  return crypto.createHash('sha256').update(canonicalJson({ tool, input, output, engine, ephemeris })).digest('hex');
}

function seconds(minutes) {
  const value = minutes * 60;
  return Math.abs(value - Math.round(value)) < 1e-6 ? Math.round(value) : value;
}

async function loadEngine() {
  try {
    const engine = await import('@zodiacs/engine');
    const geo = await import('@zodiacs/engine/geo');
    const calc = await import('@zodiacs/engine/calc');
    const de440Pack = await import('@zodiacs/engine/de440/pack');
    if (typeof de440Pack.useDe440 === 'function') de440Pack.useDe440();
    return { engine, geo, calc };
  } catch (err) {
    throw new Error(`Install @zodiacs/engine@3.0.0 (run npm install in this repository) to run the reference server. Import failed: ${err?.message || err}`);
  }
}

function engineVersionOf(engine) {
  if (typeof engine.ENGINE_VERSION === 'string') return engine.ENGINE_VERSION;
  try {
    const entry = fileURLToPath(import.meta.resolve('@zodiacs/engine'));
    const pkg = new URL('../package.json', pathToFileURL(entry));
    return JSON.parse(fs.readFileSync(pkg, 'utf8')).version;
  } catch {
    return 'unknown';
  }
}

const ANNOTATIONS = (title) => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });

function buildTools({ engineVersion, houseSystemEnum, houseSystemCount, tzdbBundled }) {
  return [
    {
      name: 'get_capabilities',
      title: 'Engine Capabilities and Provenance',
      description: 'Returns the engine version, active ephemeris (JPL DE440 pack), house systems and accepted spellings, time zone data versions, and the refusal rules this server follows.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: ANNOTATIONS('Engine Capabilities and Provenance'),
    },
    {
      name: 'compute_positions',
      title: 'Apparent Geocentric Planetary Positions',
      description: `Computes apparent geocentric ecliptic positions, true ecliptic and equinox of date (longitude, latitude, sign, retrograde flag), for the Sun, Moon and planets on JPL DE440 (1790 to 2210 TT) with @zodiacs/engine ${engineVersion}. Give either an ISO UTC instant or a TT Julian date (jd_tt), not both. Never guesses missing inputs.`,
      inputSchema: {
        type: 'object',
        properties: {
          utc: { type: 'string', minLength: 10, description: 'ISO-8601 UTC instant, e.g. "2020-12-21T18:20:00Z".' },
          jd_tt: { type: 'number', description: 'Julian date on Terrestrial Time (TT).' },
          bodies: { type: 'array', items: { type: 'string' }, description: 'Optional subset of body names (Sun, Moon, Mercury, Venus, Mars, Jupiter, Saturn, Uranus, Neptune, Pluto).' },
        },
        additionalProperties: false,
      },
      annotations: ANNOTATIONS('Apparent Geocentric Planetary Positions'),
    },
    {
      name: 'compute_natal_chart',
      title: 'Natal Chart, Angles and Houses',
      description: `Computes planetary positions, the Ascendant and Midheaven, and house cusps in ${houseSystemCount} systems. With timeKnown false (or a date and no time) it omits the angles and houses instead of assuming noon, and labels its noon reference positions as not the birth time. At polar latitudes where Placidus or Koch has no solution it reports status "undefined" and names the fallback system it computed instead.`,
      inputSchema: {
        type: 'object',
        properties: {
          utc: { type: 'string', minLength: 10, description: 'Birth instant, ISO-8601, on the scale named by timeScale (default UTC).' },
          jd_ut1: { type: 'number', description: 'Birth instant as a UT1 Julian date, for exact sidereal angles and cusps.' },
          date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Calendar date YYYY-MM-DD when the birth time is unknown (with timeKnown: false).' },
          zone: { type: 'string', minLength: 1, description: 'IANA time zone of the birth place, used with timeKnown: false to bound the Moon sign over the local civil day.' },
          timeScale: { type: 'string', enum: ['utc', 'ut1', 'tt'], description: 'Time scale of utc (default "utc"; "ut1" when jd_ut1 is given).' },
          timeKnown: { type: 'boolean', description: 'false when the birth time is unknown: angles and houses are omitted.' },
          latitude: { type: 'number', minimum: -90, maximum: 90, description: 'Geographic latitude, decimal degrees north.' },
          longitude: { type: 'number', minimum: -180, maximum: 180, description: 'Geographic longitude, decimal degrees east.' },
          houseSystem: { type: 'string', enum: houseSystemEnum, description: 'House system: a name or a Swiss Ephemeris letter code (P placidus, K koch, O porphyry, E equal, W whole sign, ...). Default placidus.' },
        },
        additionalProperties: false,
      },
      annotations: ANNOTATIONS('Natal Chart, Angles and Houses'),
    },
    {
      name: 'resolve_civil_time',
      title: 'Civil Time, IANA tzdb and TT - UTC',
      description: `Resolves a local wall-clock reading in an IANA time zone to its UTC offset, flagging nonexistent spring-forward gaps and ambiguous fall-back folds. Pre-1970 history comes from the tzdb ${tzdbBundled} data bundled in @zodiacs/engine ${engineVersion}; from 1970 the host's Intl (ICU) time zone data is used, and each answer names its source. The suite's L3 vectors were derived with tzdb ${VECTORS_TZDB}. Also returns TT - UTC for a UTC instant.`,
      inputSchema: {
        type: 'object',
        properties: {
          zone: { type: 'string', minLength: 1, description: 'IANA time zone name, e.g. "America/New_York".' },
          local: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(:\\d{2})?$', description: 'Local wall-clock time without offset: YYYY-MM-DDTHH:MM or YYYY-MM-DDTHH:MM:SS.' },
          utc: { type: 'string', minLength: 10, description: 'UTC ISO timestamp for a TT - UTC lookup, e.g. "1990-06-15T12:00:00Z".' },
          longitude: { type: 'number', minimum: -180, maximum: 180, description: 'Longitude east, for the local mean time (LMT) offset.' },
        },
        additionalProperties: false,
      },
      annotations: ANNOTATIONS('Civil Time, IANA tzdb and TT - UTC'),
    },
    {
      name: 'find_sky_events',
      title: 'Sky Events (Ingresses, Stations, Lunations)',
      description: 'Solves sign ingresses, retrograde and direct stations, and New or Full Moon lunations on JPL DE440 inside a bounded search window given in TT seconds from J2000.0 or as ISO UTC strings.',
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['ingress', 'station', 'lunation'], description: 'Event class to search.' },
          body: { type: 'string', minLength: 2, description: 'Planet name for an ingress or station (Sun to Pluto).' },
          longitude_deg: { type: 'number', minimum: 0, maximum: 360, description: 'Target ecliptic longitude in degrees, for an ingress.' },
          phase_deg: { type: 'number', enum: [0, 90, 180, 270], description: 'Target Sun-Moon phase angle for a lunation (0 New, 180 Full).' },
          after_tt_s: { type: 'number', description: 'Window start, TT seconds from J2000.0.' },
          before_tt_s: { type: 'number', description: 'Window end, TT seconds from J2000.0.' },
          after_utc: { type: 'string', minLength: 10, description: 'Window start, ISO UTC.' },
          before_utc: { type: 'string', minLength: 10, description: 'Window end, ISO UTC.' },
        },
        required: ['kind'],
        additionalProperties: false,
      },
      annotations: ANNOTATIONS('Sky Events (Ingresses, Stations, Lunations)'),
    },
  ];
}

function typeOk(value, type) {
  switch (type) {
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'array': return Array.isArray(value);
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'null': return value === null;
    default: return true;
  }
}

/** Validates one value against the JSON Schema keywords this server uses (F-S17). */
function validateValue(name, value, schema) {
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  if (types.length && !types.some((t) => typeOk(value, t))) return `Parameter "${name}" must be of type ${types.join(' or ')}.`;
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return `Parameter "${name}" must be one of: ${schema.enum.join(', ')}.`;
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) return `Parameter "${name}" must be >= ${schema.minimum}.`;
    if (schema.maximum !== undefined && value > schema.maximum) return `Parameter "${name}" must be <= ${schema.maximum}.`;
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) return `Parameter "${name}" must be at least ${schema.minLength} characters.`;
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return `Parameter "${name}" must be at most ${schema.maxLength} characters.`;
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) return `Parameter "${name}" must match ${schema.pattern}.`;
  }
  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i += 1) {
      const err = validateValue(`${name}[${i}]`, value[i], schema.items);
      if (err) return err;
    }
  }
  return null;
}

export function validateArgsStrict(tools, toolName, args) {
  const tool = tools.find((t) => t.name === toolName);
  if (!tool) return `Unknown tool: ${toolName}`;
  if (args == null) return null;
  if (typeof args !== 'object' || Array.isArray(args)) return 'Arguments must be a JSON object.';
  const props = tool.inputSchema.properties || {};
  const unknown = Object.keys(args).filter((k) => !(k in props));
  if (unknown.length > 0) {
    return `Unknown parameter(s) rejected: ${unknown.join(', ')}. Allowed parameters: ${Object.keys(props).join(', ') || '(none)'}.`;
  }
  for (const req of tool.inputSchema.required || []) {
    if (!(req in args) || args[req] === undefined || args[req] === null) return `Missing required parameter: ${req}.`;
  }
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined) continue;
    const err = validateValue(k, v, props[k]);
    if (err) return err;
  }
  return null;
}

function addDays(date, days) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

export async function createReferenceServer() {
  const { engine, geo, calc } = await loadEngine();
  const engineVersion = engineVersionOf(engine);
  const de440Info = engine.defaultEphemeris().de440;
  const tzdbBundled = geo.TZDB?.version || 'unknown';
  const aliasToSystem = new Map();
  for (const sys of engine.HOUSE_SYSTEMS) {
    for (const alias of HOUSE_ALIASES[sys] || [sys]) aliasToSystem.set(alias.toLowerCase(), sys);
  }
  const houseSystemEnum = [...new Set(engine.HOUSE_SYSTEMS.flatMap((sys) => HOUSE_ALIASES[sys] || [sys]))];
  const TOOLS = buildTools({ engineVersion, houseSystemEnum, houseSystemCount: engine.HOUSE_SYSTEMS.length, tzdbBundled });
  const engineMeta = { name: '@zodiacs/engine', version: engineVersion };
  const currentEphemeris = () => (de440Info.opened ? { name: 'jpl-de440', version: de440Info.version } : { ...engine.EPHEMERIS });

  /** Builds the MCP result, with a provenance block whose receipt covers the output. */
  function respond(tool, input, output, { ephemeris = currentEphemeris(), extra = {} } = {}) {
    const receiptSha256 = receiptDigest({ tool, input, output, engine: engineMeta, ephemeris });
    const provenance = {
      engine: engineMeta.name,
      engineVersion,
      engineLicense: 'MIT AND CC-BY-4.0',
      ephemeris,
      de440PackSha256: de440Info.opened ? de440Info.version : null,
      ...extra,
      receiptSha256,
      receiptCovers: RECEIPT_COVERS,
    };
    const data = { ...output, provenance };
    return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  }

  const refuse = (message, code = 'INVALID_PARAMS') => ({
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ error: message, code }) }],
  });

  async function callTool(name, rawArgs = {}) {
    const args = rawArgs ?? {};
    const validationErr = validateArgsStrict(TOOLS, name, args);
    if (validationErr) return refuse(validationErr);

    try {
      if (name === 'get_capabilities') {
        return respond(name, args, {
          server: 'zodiacs-reference-mcp',
          version: SERVER_VERSION,
          engine: `${engineMeta.name}@${engineVersion}`,
          ephemeris: currentEphemeris().name,
          de440SpanTtDays: de440Info.opened ? [de440Info.fromTtDays, de440Info.toTtDays] : null,
          houseSystems: engine.HOUSE_SYSTEMS,
          houseSystemSpellings: HOUSE_ALIASES,
          tzdb: { bundledPre1970: tzdbBundled, hostIntl: process.versions.tz || null, vectorsDerivedWith: VECTORS_TZDB },
          honestyRules: [
            'Rejects unknown parameters and values outside the declared type, enum, range or length.',
            'Never returns an Ascendant or house cusps when timeKnown is false or no time is given.',
            'Reports polar Placidus or Koch as status "undefined" and names the fallback system.',
            'Flags nonexistent spring-forward times and ambiguous fall-back times.',
            `Every response carries the engine, its version, the ephemeris, and receiptSha256: ${RECEIPT_COVERS}`,
          ],
        });
      }

      if (name === 'compute_positions') {
        if (args.utc === undefined && args.jd_tt === undefined) return refuse('Provide either "utc" (ISO-8601) or "jd_tt" (Julian date TT).');
        if (args.utc !== undefined && args.jd_tt !== undefined) return refuse('Provide either "utc" or "jd_tt", not both.');
        if (args.utc !== undefined && !Number.isFinite(Date.parse(args.utc))) return refuse(`Unparseable "utc": ${args.utc}`);
        const instant = args.jd_tt !== undefined ? dateOfJd(args.jd_tt) : args.utc;
        const scale = args.jd_tt !== undefined ? 'tt' : 'utc';
        const chart = engine.natalChart({ utc: instant, timeScale: scale, timeKnown: false });
        const wanted = Array.isArray(args.bodies) && args.bodies.length > 0 ? new Set(args.bodies.map((b) => b.toLowerCase())) : null;
        const bodies = chart.bodies
          .filter((b) => !wanted || wanted.has(b.body.toLowerCase()))
          .map((b) => ({ body: b.body, lon: b.lon, lat: b.lat, sign: b.sign, degreeInSign: b.degreeInSign, retrograde: b.retrograde }));
        return respond(name, args, {
          input: { utc: args.utc ?? null, jd_tt: args.jd_tt ?? null, timeScale: scale },
          ephemeris: chart.ephemeris,
          frame: 'apparent geocentric, true ecliptic and equinox of date',
          flags: chart.flags,
          bodies,
        }, { ephemeris: chart.ephemeris, extra: { timeScale: scale } });
      }

      if (name === 'compute_natal_chart') {
        if (args.utc !== undefined && args.jd_ut1 !== undefined) return refuse('Provide either "utc" or "jd_ut1", not both.');
        const timeKnown = args.timeKnown !== undefined ? args.timeKnown : Boolean(args.utc || args.jd_ut1 !== undefined);
        if (!timeKnown) {
          // H1: no birth time, so no Ascendant and no houses. The noon positions
          // are a labelled reference, not a guessed birth time.
          const refDate = args.date || (typeof args.utc === 'string' ? args.utc.slice(0, 10) : null);
          if (!refDate || !/^\d{4}-\d{2}-\d{2}$/.test(refDate)) return refuse('When timeKnown is false, provide "date" (YYYY-MM-DD).');
          let fromUtc = new Date(`${refDate}T00:00:00Z`);
          let toUtc = new Date(`${refDate}T23:59:59Z`);
          let basis = 'UTC calendar day';
          if (args.zone) {
            const next = addDays(refDate, 1);
            await geo.prepareLocalTime(refDate, args.zone);
            await geo.prepareLocalTime(next, args.zone);
            fromUtc = geo.resolveLocalToUtc(refDate, '00:00', args.zone).utc;
            toUtc = new Date(geo.resolveLocalToUtc(next, '00:00', args.zone).utc.getTime() - 1000);
            basis = `local civil day in ${args.zone}`;
          }
          const moonAt = (when) => engine.natalChart({ utc: when, timeKnown: false }).bodies.find((b) => b.body === 'Moon');
          const moonStart = moonAt(fromUtc);
          const moonEnd = moonAt(toUtc);
          const noon = engine.natalChart({ utc: `${refDate}T12:00:00Z`, timeKnown: false });
          return respond(name, args, {
            timeKnown: false,
            date: refDate,
            zone: args.zone ?? null,
            angles: null,
            houses: null,
            ascendantStatus: 'omitted-time-unknown',
            moonSignRange: {
              signs: moonStart.sign === moonEnd.sign ? [moonStart.sign] : [moonStart.sign, moonEnd.sign],
              basis,
              fromUtc: fromUtc.toISOString(),
              toUtc: toUtc.toISOString(),
            },
            referencePositionsNoonUtcNotBirth: noon.bodies.map((b) => ({ body: b.body, lon: b.lon, lat: b.lat, sign: b.sign })),
            flags: ['time-unknown', 'angles-omitted', 'houses-omitted', 'noon-reference-not-birth-time'],
          }, { ephemeris: noon.ephemeris, extra: { timeKnown: false } });
        }

        if (args.utc === undefined && args.jd_ut1 === undefined) {
          return refuse('Birth time is marked known, so provide "utc" or "jd_ut1" (or set timeKnown: false with "date").');
        }
        if (typeof args.latitude !== 'number' || typeof args.longitude !== 'number') {
          return refuse('Computing angles and houses requires numeric "latitude" and "longitude".');
        }
        if (args.utc !== undefined && !Number.isFinite(Date.parse(args.utc))) return refuse(`Unparseable "utc": ${args.utc}`);
        const requestedSystem = args.houseSystem || 'placidus';
        const engineSystem = aliasToSystem.get(requestedSystem.toLowerCase());
        if (!engineSystem) return refuse(`Unsupported houseSystem "${requestedSystem}". Supported: ${houseSystemEnum.join(', ')}.`);

        const scale = args.timeScale || (args.jd_ut1 !== undefined ? 'ut1' : 'utc');
        const instant = args.jd_ut1 !== undefined ? dateOfJd(args.jd_ut1) : args.utc;
        const chart = engine.natalChart({
          utc: instant, timeScale: scale, timeKnown: true, latitude: args.latitude, longitude: args.longitude, houseSystem: engineSystem,
        });
        const isPolarFallback = chart.flags.includes('polar-fallback');
        return respond(name, args, {
          timeKnown: true,
          ephemeris: chart.ephemeris,
          timeScale: scale,
          flags: chart.flags,
          angles: { asc: chart.angles.asc, mc: chart.angles.mc },
          houses: isPolarFallback
            ? {
                requestedSystem,
                status: 'undefined',
                fallbackSystem: chart.houses.system,
                fallbackCusps: chart.houses.cusps,
                note: `Requested ${requestedSystem} has no solution at latitude ${args.latitude} for this sidereal time; the fallback ${chart.houses.system} cusps are given separately.`,
              }
            : { requestedSystem, status: 'ok', system: chart.houses.system, cusps: chart.houses.cusps },
          bodies: chart.bodies.map((b) => ({ body: b.body, lon: b.lon, lat: b.lat, sign: b.sign, degreeInSign: b.degreeInSign, retrograde: b.retrograde })),
        }, { ephemeris: chart.ephemeris, extra: { timeScale: scale } });
      }

      if (name === 'resolve_civil_time') {
        if (args.utc && !args.zone && !args.local) {
          if (/:60(\.\d+)?Z$/u.test(args.utc)) return refuse('Leap second :60Z cannot be represented as a JS Date.');
          if (!Number.isFinite(Date.parse(args.utc))) return refuse(`Unparseable "utc": ${args.utc}`);
          const { deltaT, timeScale } = engine.natalChart({ utc: args.utc, timeKnown: false });
          return respond(name, args, {
            utc: args.utc,
            tt_minus_utc_s: deltaT.seconds + (timeScale.ut1MinusUtc?.seconds ?? 0),
            delta_t_s: deltaT.seconds,
            leapSeconds: timeScale.leapSeconds,
            basis: timeScale.basis,
          }, { extra: { mode: 'tt-minus-utc' } });
        }
        if (typeof args.longitude === 'number' && !args.zone && !args.local) {
          return respond(name, args, { longitude: args.longitude, utc_offset_s: geo.localMeanTimeOffset(args.longitude) }, { extra: { mode: 'local-mean-time' } });
        }
        if (!args.zone || !args.local) return refuse('Provide "zone" and "local" (YYYY-MM-DDTHH:MM[:SS]), or "utc", or "longitude".');

        const [, date, hh, mm, ss = '00'] = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(args.local);
        const secs = Number(ss);
        if (secs > 59) return refuse('Seconds must be 00 to 59 (leap seconds have no wall-clock reading here).');
        await geo.prepareLocalTime(date, args.zone);
        const resolution = geo.resolveLocalToUtc(date, `${hh}:${mm}`, args.zone);
        if (secs !== 0 && !resolution.jump && resolution.utc) {
          // Seconds are applied to the minute's resolution only if the zone's
          // offset at the exact instant is the same (no transition inside the
          // minute, as can happen with local-mean-time offsets).
          const offsetAtInstant = geo.zoneOffsetAt(args.zone, resolution.utc.getTime() + secs * 1000);
          if (Math.abs(offsetAtInstant - resolution.offsetMinutes) > 1e-9) {
            return refuse(`A clock transition occurs within ${date}T${hh}:${mm} in ${args.zone}; give a time away from the transition.`);
          }
        }
        let result;
        if (resolution.jump?.kind === 'gap') {
          result = {
            status: 'nonexistent',
            zone: args.zone,
            local: args.local,
            cause: resolution.jump.cause,
            flags: resolution.flags,
            note: 'Nonexistent local wall time skipped by a clock forward jump (DST gap or date-line jump).',
          };
        } else if (resolution.jump?.kind === 'fold') {
          const { transition } = resolution;
          result = {
            status: 'ambiguous',
            zone: args.zone,
            local: args.local,
            utc_offsets_s: [seconds(transition.offsetBeforeMinutes), seconds(transition.offsetAfterMinutes)],
            cause: resolution.jump.cause,
            flags: resolution.flags,
            note: 'Ambiguous repeated local wall time (DST fold); the caller must choose the earlier or later offset.',
          };
        } else {
          result = {
            status: 'ok',
            zone: args.zone,
            local: args.local,
            utc_offset_s: seconds(resolution.offsetMinutes),
            utc: resolution.utc ? new Date(resolution.utc.getTime() + secs * 1000).toISOString() : null,
            secondsApplied: secs,
            flags: resolution.flags,
            source: resolution.zone.source,
          };
        }
        result.tzdb = { source: resolution.zone.source, version: resolution.zone.tzdbVersion ?? null };
        return respond(name, args, result, { extra: { zoneSource: resolution.zone.source } });
      }

      if (name === 'find_sky_events') {
        const useTt = args.after_tt_s !== undefined && args.before_tt_s !== undefined;
        const useUtc = args.after_utc !== undefined && args.before_utc !== undefined;
        if (!useTt && !useUtc) return refuse('Give the window as after_tt_s and before_tt_s, or as after_utc and before_utc.');
        const from = useTt ? { jd: J2000_JD + args.after_tt_s / 86_400, scale: 'tt' } : { utc: args.after_utc };
        const to = useTt ? { jd: J2000_JD + args.before_tt_s / 86_400, scale: 'tt' } : { utc: args.before_utc };
        let res;
        if (args.kind === 'ingress') {
          if (!args.body || args.longitude_deg === undefined) return refuse('An ingress search needs "body" and "longitude_deg".');
          res = calc.events({ kind: 'longitude-crossing', body: args.body, longitude: args.longitude_deg, from, to });
        } else if (args.kind === 'station') {
          if (!args.body) return refuse('A station search needs "body".');
          res = calc.searchStations({ body: args.body, from, to });
        } else {
          if (args.phase_deg === undefined) return refuse('A lunation search needs "phase_deg".');
          res = calc.searchLunations({ phaseDegrees: args.phase_deg, from, to });
        }
        if (res.status !== 'ok') return refuse(`Event search refused: ${res.reason || res.status}`, 'SEARCH_REFUSED');
        const events = res.events.map((ev) => ({
          at: ev.at,
          jdTt: ev.jdTt,
          tt_s: (ev.jdTt - J2000_JD) * 86_400,
          utc_s: (Date.parse(ev.at) - J2000_UNIX_MS) / 1000,
          ...(ev.direction ? { direction: ev.direction } : {}),
          ...(ev.retrograde !== undefined ? { retrograde: ev.retrograde } : {}),
        }));
        return respond(name, args, { kind: args.kind, ephemeris: currentEphemeris(), events }, { extra: { kind: args.kind } });
      }

      return refuse(`Unknown tool: ${name}`);
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: String(err?.message || err) }) }] };
    }
  }

  async function handleJsonRpc(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const { id, method, params } = msg;
    if (id === undefined || id === null) return null; // notifications get no reply
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'zodiacs-reference-mcp', title: `Zodiacs Reference MCP (@zodiacs/engine ${engineVersion} + DE440)`, version: `${SERVER_VERSION}+engine.${engineVersion}.de440` },
          instructions: `Deterministic ephemeris and astrology calculations on @zodiacs/engine ${engineVersion} with JPL DE440. Every result names its engine and ephemeris and carries a receipt digest of its own output; unknown parameters and guessed birth times are refused.`,
        },
      };
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    if (method === 'tools/call') {
      return { jsonrpc: '2.0', id, result: await callTool(params?.name, params?.arguments ?? {}) };
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  return { handleJsonRpc, callTool, TOOLS, engineVersion };
}

/** Origin check for the local HTTP transport (DNS-rebinding guard, F-S26). */
export function isAllowedOrigin(origin) {
  if (origin === undefined) return true;
  try {
    const u = new URL(origin);
    return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
  } catch {
    return false;
  }
}

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

export async function main(argv = process.argv.slice(2)) {
  const isHttp = argv.includes('--http');
  const portIdx = argv.indexOf('--port');
  const port = portIdx >= 0 ? Number(argv[portIdx + 1]) : 8791;
  const server = await createReferenceServer();

  if (isHttp) {
    const httpServer = http.createServer(async (req, res) => {
      if (!isAllowedOrigin(req.headers.origin)) {
        sendJson(res, 403, { error: 'Origin not allowed: this server accepts http://127.0.0.1 and http://localhost origins only.' });
        return;
      }
      const { pathname } = new URL(req.url, 'http://127.0.0.1');
      if (pathname === '/health') {
        if (req.method !== 'GET') {
          sendJson(res, 405, { error: 'Use GET for /health' }, { Allow: 'GET' });
          return;
        }
        sendJson(res, 200, { status: 'ok', engine: `@zodiacs/engine@${server.engineVersion}`, ephemeris: 'jpl-de440' });
        return;
      }
      if (pathname !== '/mcp') {
        sendJson(res, 404, { error: 'Not found. MCP is served at /mcp; health at /health.' });
        return;
      }
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Use POST for MCP JSON-RPC at /mcp' }, { Allow: 'POST' });
        return;
      }
      let raw = '';
      for await (const chunk of req) raw += chunk;
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      const reply = await server.handleJsonRpc(parsed);
      if (reply === null) {
        res.writeHead(202);
        res.end();
        return;
      }
      sendJson(res, 200, reply);
    });
    httpServer.listen(port, '127.0.0.1', () => {
      console.error(`zodiacs-reference-mcp listening on http://127.0.0.1:${httpServer.address().port}/mcp`);
    });
    return httpServer;
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    try {
      const reply = await server.handleJsonRpc(JSON.parse(line));
      if (reply !== null) process.stdout.write(`${JSON.stringify(reply)}\n`);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
    }
  });
  return rl;
}

// npm installs bins as symlinks; compare real paths so the guard holds there too (F-03).
const invoked = (() => {
  try {
    return process.argv[1] ? pathToFileURL(fs.realpathSync(process.argv[1])).href : '';
  } catch {
    return '';
  }
})();
if (invoked === import.meta.url) {
  main().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}
