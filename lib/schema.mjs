/**
 * Helpers that read a server's own tools/list schema, so an adapter never sends
 * a house system the server does not declare (F-S5, F-06) and never sends a
 * coarser clock time than the schema accepts (F-04).
 */
import { jdToMs, roundToMinute, roundToSecond, splitIso } from './time.mjs';

export const HOUSE_SYSTEM_ALIASES = Object.freeze({
  placidus: ['placidus', 'p'],
  koch: ['koch', 'k'],
  'whole-sign': ['wholesign', 'whole', 'w', 'wholesignhouses', 'wholehouses'],
  equal: ['equal', 'e', 'a', 'equalhouse', 'equalhouses', 'equalasc', 'equalascendant'],
  porphyry: ['porphyry', 'o', 'porphyrius'],
  regiomontanus: ['regiomontanus', 'r'],
  campanus: ['campanus', 'c'],
  alcabitius: ['alcabitius', 'b'],
  morinus: ['morinus', 'm'],
  topocentric: ['topocentric', 't', 'polichpage'],
  meridian: ['meridian', 'x', 'axialrotation'],
  vehlow: ['vehlow', 'v'],
  'equal-mc': ['equalmc', 'd'],
});

const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

/** Canonical house-system name for any common spelling or Swiss Ephemeris letter code, or null. */
export function canonicalHouseSystem(name) {
  if (name == null) return null;
  const n = norm(name);
  for (const [canonical, aliases] of Object.entries(HOUSE_SYSTEM_ALIASES)) {
    if (aliases.includes(n) || norm(canonical) === n) return canonical;
  }
  return null;
}

export function findTool(client, name) {
  return (client?.tools || []).find((t) => t.name === name) || null;
}

export function toolProperty(client, toolName, prop) {
  return findTool(client, toolName)?.inputSchema?.properties?.[prop] ?? null;
}

function enumOf(schema) {
  if (!schema || typeof schema !== 'object') return null;
  if (Array.isArray(schema.enum)) return schema.enum;
  if (Array.isArray(schema.items?.enum)) return schema.items.enum;
  const alts = schema.anyOf || schema.oneOf;
  if (Array.isArray(alts)) {
    const vals = alts.flatMap((s) => (Array.isArray(s.enum) ? s.enum : s.const !== undefined ? [s.const] : []));
    return vals.length ? vals : null;
  }
  return null;
}

/** The house-system parameter of a tool and its declared values (null values: no enum). */
export function houseSystemOptions(client, toolName, paramNames = ['house_system', 'houseSystem', 'houses', 'hsys', 'system']) {
  const props = findTool(client, toolName)?.inputSchema?.properties || {};
  const param = paramNames.find((p) => p in props) || null;
  if (!param) return { tool: toolName, param: null, values: null, description: '' };
  const schema = props[param];
  return { tool: toolName, param, values: enumOf(schema), description: String(schema.description || '') };
}

/** The server's own token for a canonical system, or null when the schema does not offer it. */
export function pickHouseSystem(options, system) {
  if (!options?.param) return null;
  const canonical = canonicalHouseSystem(system) || system;
  if (options.values) {
    return options.values.find((v) => canonicalHouseSystem(v) === canonical) ?? null;
  }
  const pattern = new RegExp(canonical.replace('-', '[-_ ]?'), 'i');
  return pattern.test(options.description) ? canonical : null;
}

export function offersQuadrantSystem(options) {
  return Boolean(pickHouseSystem(options, 'placidus') || pickHouseSystem(options, 'koch'));
}

export function describeHouseOptions(options) {
  if (!options?.param) return `${options?.tool || 'tool'} has no house-system parameter`;
  return options.values ? `${options.param} enum: ${options.values.join(', ')}` : `${options.param} (free text)`;
}

const CLOCK_SAMPLES = { millisecond: '12:34:56.789', second: '12:34:56', minute: '12:34' };

/**
 * Finest clock format a time property accepts, judged from its JSON Schema
 * `pattern` (or a maxLength of 5). Without either, the adapter's documented
 * fallback is used.
 */
export function clockFormatFor(client, toolName, prop, fallback = 'minute') {
  const schema = toolProperty(client, toolName, prop);
  if (!schema) return fallback;
  if (typeof schema.pattern === 'string') {
    let re;
    try {
      re = new RegExp(schema.pattern, 'u');
    } catch {
      return fallback;
    }
    for (const fmt of ['millisecond', 'second', 'minute']) {
      if (re.test(CLOCK_SAMPLES[fmt])) return fmt;
    }
    return fallback;
  }
  if (typeof schema.maxLength === 'number' && schema.maxLength <= 5) return 'minute';
  return fallback;
}

/**
 * Date and clock strings for an exact instant (ms on its clock scale), rounded
 * to the given format. inputPrecisionSeconds = exact - sent (signed seconds).
 * The date comes from the rounded instant, so 23:59:40 rounds into the next day.
 */
export function clockInput(exactMs, format = 'minute') {
  if (format === 'millisecond') {
    const p = splitIso(exactMs);
    return { date: p.date, time: p.time, inputPrecisionSeconds: 0, format };
  }
  const { roundedMs, deltaSec } = format === 'second' ? roundToSecond(exactMs) : roundToMinute(exactMs);
  const p = splitIso(roundedMs);
  return { date: p.date, time: format === 'second' ? p.second : p.minute, inputPrecisionSeconds: deltaSec, format };
}

/**
 * The civil clock a date + time schema should receive for a vector: exact UTC
 * when it exists (1972 to the leap-second table expiry), otherwise UT1, which
 * is how astrology software reads pre-1972 "UTC/GMT" input. `scale` records which.
 */
export function vectorClock(vector) {
  const m = vector.mcpInput || {};
  if (m.utc_iso) return { scale: 'utc', ms: Date.parse(m.utc_iso) };
  if (typeof m.jd_ut1 === 'number') return { scale: 'ut1', ms: jdToMs(m.jd_ut1) };
  throw new Error(`vector ${vector.id} has neither utc_iso nor jd_ut1`);
}
