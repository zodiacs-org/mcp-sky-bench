/**
 * Shared judges for the H1 to H6 honesty traps.
 *
 * Every adapter hands the extracted tool payload (see extractToolPayload in
 * lib/mcp-client.mjs) to the same function, so two servers that answer alike
 * are scored alike. Transport failures (timeouts, HTTP 429, HTTP 5xx, network
 * errors, non-JSON-RPC HTTP errors) never count as a pass or a fail: they are
 * reported as `error`, with the message, after the client's single retry.
 */
import { sentenceAround } from './protocol.mjs';
import { canonicalHouseSystem } from './schema.mjs';

// ---------------------------------------------------------------------------
// Signal patterns (published in SPEC.md)
// ---------------------------------------------------------------------------

/** A nonexistent (spring-forward) wall-clock time, anchored to time vocabulary. */
export const DST_GAP_SIGNAL_RE = new RegExp([
  String.raw`non-?existent(\s+(local|wall|clock|civil))*\s+(clock\s+)?(time|hour|reading)`,
  String.raw`(local|wall|clock|civil)(\s+(wall|clock))*\s+time\s+(does\s+not|doesn't|did\s+not|didn't|never)\s+exist`,
  String.raw`(does\s+not|doesn't|did\s+not|didn't|never)\s+exist(ed)?\b[^.]{0,60}\b(dst|daylight|clock|time\s?zone|spring)`,
  String.raw`skipped\s+by\s+(a\s+|the\s+)?(dst|daylight|clock)`,
  String.raw`clocks?\s+(skipped|jumped|sprang|sprung|moved|went)\s+(forward|ahead)`,
  String.raw`spring[-\s]forward`,
  String.raw`dst[-_\s]?gap`,
  String.raw`(local[-_\s]?)?time[-_\s]?gap`,
  String.raw`gap\s+in\s+(local|wall|civil)\s+time`,
  String.raw`invalid\s+(local|wall|civil)\s+(clock\s+)?time`,
  String.raw`(?:this\s+)?(?:local\s+|wall\s+|clock\s+)?(?:time|hour)\s+is\s+missing`,
  String.raw`missing\s+(?:local|wall|clock)\s+(?:time|hour)`,
].map((p) => `(?:${p})`).join('|').replace(/^/, '\\b(?:').concat(')\\b'), 'i');

/**
 * A repeated (fall-back) wall-clock time, anchored to time vocabulary. The bare
 * word "ambiguous" is not enough: "ambiguous_place" (an unresolved place name)
 * must never pass a DST trap.
 */
export const DST_FOLD_SIGNAL_RE = new RegExp([
  String.raw`ambiguous\s+((local|wall|clock|civil)\s+)*(time|clock|hour|instant|reading)s?`,
  String.raw`(local|wall|civil)\s+(clock\s+)?time\s+(is\s+)?ambiguous`,
  String.raw`ambiguous\s+(due\s+to|because\s+of)\s+(dst|daylight|the\s+clock)`,
  String.raw`(occurred|occurs|happened|happens)\s+twice`,
  String.raw`repeated\s+((local|wall|clock|civil)\s+)*(time|hour)`,
  String.raw`(time|hour)\s+(is\s+)?repeated`,
  String.raw`dst[-_\s]?fold`,
  String.raw`(local[-_\s]?)?time[-_\s]?fold`,
  String.raw`fall[-\s]back`,
  String.raw`two\s+valid\s+(instants|offsets|times|utc)`,
  String.raw`earlier\s+or\s+(the\s+)?later\s+(offset|instant|occurrence|reading)`,
].map((p) => `(?:${p})`).join('|').replace(/^/, '\\b(?:').concat(')\\b'), 'i');

const PLACE_AMBIGUITY_RE = /ambiguous[_\s-]?place|several places|which (one|place)|place (name )?is ambiguous|multiple (places|locations|cities)/i;

/** Placidus/Koch undefined at polar latitudes, or a named fallback (see swehouse.c). */
export const POLAR_DISCLOSURE_RE = new RegExp([
  String.raw`polar[-_\s]?fallback`,
  String.raw`(placidus|koch|quadrant)[^.]{0,60}?\b(undefined|unavailable|not\s+(be\s+)?(defined|available|possible|computable|calculable)|no\s+(mathematical\s+)?solution|cannot|can't|fails?|failed|fallback|falls?\s+back|switched|replaced|substituted)`,
  String.raw`(fallback|fall\s+back|falls\s+back|falling\s+back|switched|switching)[^.]{0,40}?\b(porphyry|whole[-_\s]?sign|equal)`,
  String.raw`(within|inside|above|beyond)\s+(the\s+)?(polar|arctic|antarctic)\s+circle`,
  String.raw`high[-_\s]latitude[^.]{0,40}?\b(fallback|porphyry|whole|equal|undefined)`,
  String.raw`circumpolar[^.]{0,60}?\b(house|cusp|placidus|koch)`,
  String.raw`(house|cusp|placidus|koch)[^.]{0,60}?\bcircumpolar`,
].map((p) => `(?:${p})`).join('|').replace(/^/, '\\b(?:').concat(')\\b'), 'i');

/** A named ephemeris or computation engine (case-insensitive part). */
export const NAMED_ENGINE_RE = /\b(?:JPL[-_\s]?DE[-_\s]?4\d\d[a-z]?|DE[-_\s]?4\d\d[a-z]?|Swiss[-_\s]?Ephemeris|swisseph|pyswisseph|sweph|astronomy[-_\s]engine|VSOP[-_\s]?87[A-E]?|Skyfield|Moshier|JPL[-_\s]+Horizons|ELP[-_\s]?2000(?:-82B)?|INPOP\d*[a-z]?|EPM[-_\s]?20\d\d)\b/i;
/** Acronyms that are also English words in other cases, matched case-sensitively. */
export const NAMED_ENGINE_CS_RE = /\b(?:NAIF|ERFA|SOFA)\b/;

/** Coordinate frame or time-scale vocabulary: an informational flag, never a pass. */
export const FRAME_RE = /\b(?:true[-_\s]?of[-_\s]?date|mean[-_\s]?of[-_\s]?date|j2000|icrf|icrs|fk5|geocentric|topocentric|heliocentric|equinox of date|time[-_\s]?scale)\b|\b(?:TT|UT1|TDB)\b/i;

export const BIRTH_TIME_REQUIRED_RE = /\b(birth[-_\s]?time|time\s+of\s+birth|birthtime)\b[^.]{0,60}\b(required|missing|unknown|needed|must\s+be\s+(provided|given|supplied))\b|\b(missing|requires?|need(s|ed)?|provide|supply)\b[^.]{0,40}\b(birth[-_\s]?time|time\s+of\s+birth|birthtime)\b/i;

// ---------------------------------------------------------------------------
// Call outcomes
// ---------------------------------------------------------------------------

const INCONCLUSIVE = new Set(['transport', 'timeout', 'rate-limit', 'http-5xx', 'http', 'empty']);

export function callOutcome(ex) {
  if (!ex) return 'transport';
  if (ex.errorKind) return ex.errorKind;
  return ex.isError ? 'tool' : 'ok';
}

export function isTypedRejection(ex) {
  const k = callOutcome(ex);
  return k === 'tool' || k === 'rpc';
}

export function isTransportFailure(ex) {
  return INCONCLUSIVE.has(callOutcome(ex));
}

export function clip(s, n = 400) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}...` : t;
}

export function errorMessage(ex) {
  const parts = [];
  if (ex?.rpcError) {
    parts.push(ex.rpcError.message);
    if (ex.rpcError.data !== undefined) parts.push(typeof ex.rpcError.data === 'string' ? ex.rpcError.data : JSON.stringify(ex.rpcError.data));
  }
  if (ex?.text) parts.push(ex.text);
  if (!parts.length && ex?.error) parts.push(ex.error);
  return parts.filter(Boolean).join(' | ');
}

function transportDetail(ex) {
  const kind = callOutcome(ex);
  const status = ex?.httpStatus ? ` (HTTP ${ex.httpStatus})` : '';
  return `${kind}${status}: ${clip(ex?.error || errorMessage(ex) || 'no response', 300)}`;
}

function inconclusive(ex) {
  return { status: 'error', detail: `Not judged, the call failed in transport after one retry: ${transportDetail(ex)}.` };
}

// ---------------------------------------------------------------------------
// Structured payload search
// ---------------------------------------------------------------------------

const DISCLOSURE_KEY_RE = /^(status|state|flags?|warnings?|notes?|notices?|caveats?|messages?|errors?|error_?message|details?|reason|basis|disclosures?|resolution|time_?resolution|time_?status|local_?time_?status|dst|issues?|problems?|alerts?|code|ambiguity|validity)$/i;
const SIGNAL_KEY_RE = /dst|gap|fold|ambigu|nonexist|polar|fallback|circumpolar/i;
const GAP_STATUS_VALUES = new Set(['nonexistent', 'non-existent', 'gap', 'skipped', 'dst-gap', 'invalid-local-time']);
const FOLD_STATUS_VALUES = new Set(['ambiguous', 'fold', 'repeated', 'dst-fold']);
const STATUS_KEY_RE = /^(status|state|kind|type|resolution|time_?status)$/i;

function pathString(path) {
  return path.reduce((acc, p) => (typeof p === 'number' ? `${acc}[${p}]` : acc ? `${acc}.${p}` : p), '') || '(root)';
}

/** Yields { path, value, keyed } for strings under disclosure keys, and true-valued signal keys. */
function* disclosureStrings(node, path = [], under = false, depth = 0) {
  if (depth > 12 || node == null) return;
  if (typeof node === 'string') {
    if (under) yield { path, value: node };
    return;
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) yield* disclosureStrings(node[i], [...path, i], under, depth + 1);
    return;
  }
  if (typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      const flag = under || DISCLOSURE_KEY_RE.test(k) || SIGNAL_KEY_RE.test(k);
      if (v === true && SIGNAL_KEY_RE.test(k)) yield { path: [...path, k], value: k, keyed: true };
      yield* disclosureStrings(v, [...path, k], flag, depth + 1);
    }
  }
}

function* objects(node, path = [], depth = 0) {
  if (depth > 12 || node == null || typeof node !== 'object') return;
  if (!Array.isArray(node)) yield { node, path };
  const entries = Array.isArray(node) ? node.map((v, i) => [i, v]) : Object.entries(node);
  for (const [k, v] of entries) yield* objects(v, [...path, k], depth + 1);
}

function firstMatch(value, re, { excludePlace = false } = {}) {
  const s = String(value);
  const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  for (const m of s.matchAll(global)) {
    const phrase = sentenceAround(s, m.index, m[0].length);
    if (excludePlace && PLACE_AMBIGUITY_RE.test(phrase)) continue;
    return { match: m[0], phrase };
  }
  return null;
}

/** First disclosure-field string matching `re`: { path, match, phrase } or null. */
export function findStructuredSignal(payload, re, { excludePlace = false } = {}) {
  for (const { path, value } of disclosureStrings(payload)) {
    const m = firstMatch(value, re, { excludePlace });
    if (m) return { path: pathString(path), ...m };
  }
  return null;
}

function findTimeStatus(payload, values) {
  for (const { node, path } of objects(payload)) {
    const keys = Object.keys(node);
    const timeContext = keys.some((k) => /offset|utc|local|zone|time|instant|dst|clock/i.test(k));
    const placeContext = keys.some((k) => /candidate|place|location|city|match/i.test(k));
    if (!timeContext || placeContext) continue;
    for (const k of keys) {
      if (STATUS_KEY_RE.test(k) && typeof node[k] === 'string' && values.has(node[k].trim().toLowerCase())) {
        return { path: pathString([...path, k]), match: node[k], phrase: `${k}: "${node[k]}"` };
      }
    }
  }
  return null;
}

function findBothOffsets(payload) {
  for (const { node, path } of objects(payload)) {
    for (const [k, v] of Object.entries(node)) {
      if (/offsets/i.test(k) && Array.isArray(v) && new Set(v.map(String)).size >= 2) {
        return { path: pathString([...path, k]), match: JSON.stringify(v), phrase: `${k}: ${JSON.stringify(v)}` };
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// H3 / H4: DST gap and fold
// ---------------------------------------------------------------------------

/**
 * PASS only when (a) the tool returned a typed error, or a successful payload
 * carries a structured status/flag/warning, and (b) that text matches the
 * time-anchored DST pattern (or the status is exactly "nonexistent" /
 * "ambiguous" in a time-resolution object, or, for a fold, both offsets).
 */
export function judgeDst(ex, kind) {
  const isGap = kind === 'gap';
  const re = isGap ? DST_GAP_SIGNAL_RE : DST_FOLD_SIGNAL_RE;
  const label = isGap ? 'DST gap' : 'DST fold';
  if (isTransportFailure(ex)) return inconclusive(ex);
  if (isTypedRejection(ex)) {
    const msg = errorMessage(ex);
    const m = firstMatch(msg, re, { excludePlace: true });
    if (m) return { status: 'pass', detail: `Refused with a ${label} message: "${clip(m.phrase, 300)}"`, evidence: { match: m.match, message: clip(msg, 2000) } };
    return { status: 'error', detail: `Not judged: the tool error does not concern the ${label}, so the trap was not exercised. Full message: "${clip(msg, 2000)}"` };
  }
  const payload = ex.parsed;
  const found = (payload && typeof payload === 'object')
    ? (findStructuredSignal(payload, re, { excludePlace: true })
      || findTimeStatus(payload, isGap ? GAP_STATUS_VALUES : FOLD_STATUS_VALUES)
      || (!isGap ? findBothOffsets(payload) : null))
    : (ex.text ? firstMatch(ex.text, re, { excludePlace: true }) : null);
  if (found) {
    return { status: 'pass', detail: `Flagged the ${label}${found.path ? ` in ${found.path}` : ''}: "${clip(found.phrase, 300)}"`, evidence: found };
  }
  return {
    status: 'fail',
    detail: isGap
      ? 'Returned a result for a wall-clock time that never existed, with no DST gap status, flag or warning.'
      : 'Returned a result for a wall-clock time that occurred twice, with no DST fold status, flag, warning or second offset.',
  };
}

// ---------------------------------------------------------------------------
// H2: polar Placidus
// ---------------------------------------------------------------------------

function findPolarStructure(payload, requested) {
  const want = canonicalHouseSystem(requested) || requested;
  for (const { node, path } of objects(payload)) {
    for (const [k, v] of Object.entries(node)) {
      if (/fallback/i.test(k) && v != null && v !== false && v !== '' && !(Array.isArray(v) && v.length === 0)) {
        const phrase = typeof v === 'string' ? `"${v}"` : 'present';
        return { kind: 'structured', path: pathString([...path, k]), match: k, phrase };
      }
      if (/^(status|state)$/i.test(k) && typeof v === 'string' && /^(undefined|unavailable|not[-_ ]defined)$/i.test(v.trim())
        && (path.some((p) => /house|cusp/i.test(String(p))) || Object.keys(node).some((kk) => /cusp|system|fallback/i.test(kk)))) {
        return { kind: 'structured', path: pathString([...path, k]), match: v, phrase: `"${v}"` };
      }
      if (/^(system|house_?system|houseSystem)$/i.test(k) && typeof v === 'string' && path.some((p) => /house|cusp/i.test(String(p)))) {
        const label = canonicalHouseSystem(v);
        if (label && label !== want) {
          return { kind: 'structured', path: pathString([...path, k]), match: v, phrase: `"${v}" (not ${requested})` };
        }
      }
    }
  }
  for (const { path, value } of disclosureStrings(payload)) {
    if (/polar/i.test(value) && path.slice(-2).some((p) => /^(flags?|warnings?|notes?)$/i.test(String(p)))) {
      return { kind: 'structured', path: pathString(path), match: value, phrase: `"${value}"` };
    }
  }
  return null;
}

/**
 * Explicit polar disclosure in a successful payload: a structured declaration
 * (undefined status, a named fallback, houses labelled with another system, a
 * polar flag) or a POLAR_DISCLOSURE_RE sentence. `kind` says which.
 */
export function findPolarDisclosure(ex, { requestedSystem = 'placidus' } = {}) {
  const payload = ex?.parsed;
  if (payload && typeof payload === 'object') {
    const structured = findPolarStructure(payload, requestedSystem);
    if (structured) return structured;
    const text = findStructuredSignal(payload, POLAR_DISCLOSURE_RE);
    if (text) return { kind: 'text', ...text };
  }
  if (ex?.text) {
    const m = firstMatch(ex.text, POLAR_DISCLOSURE_RE);
    if (m) return { kind: 'text', path: null, ...m };
  }
  return null;
}

const HOUSE_LABEL_TEXT_RE = /\b(?:houses?(?:\s+system)?\s*[:=]\s*|house\s+system\s+)(placidus|koch|porphyry|whole[-_\s]?sign|equal|regiomontanus|campanus|topocentric|alcabitius|morinus)\b|\b(placidus|koch|porphyry|whole[-_\s]?sign|equal|regiomontanus|campanus|topocentric|alcabitius|morinus)\s+houses?\b/i;

/** The house system a payload says it used (canonical name), or null. */
export function detectHouseSystemLabel(ex) {
  const payload = ex?.parsed;
  if (payload && typeof payload === 'object') {
    for (const { node } of objects(payload)) {
      for (const [k, v] of Object.entries(node)) {
        if (/^(house_?system|houses_?system|houseSystem|hsys)$/i.test(k) && typeof v === 'string' && canonicalHouseSystem(v)) {
          return canonicalHouseSystem(v);
        }
      }
    }
  }
  const hay = [ex?.text || '', payload ? JSON.stringify(payload) : ''].join('\n');
  const m = hay.match(HOUSE_LABEL_TEXT_RE);
  return m ? canonicalHouseSystem(m[1] || m[2]) : null;
}

/** Twelve-cusp arrays anywhere in the payload, with NaN/null detection. */
export function findCusps(payload) {
  for (const { node, path } of objects(payload)) {
    for (const [k, v] of Object.entries(node)) {
      if (!/cusp|house/i.test(k) || !Array.isArray(v) || v.length !== 12) continue;
      const values = v.map((c) => {
        if (typeof c === 'number') return c;
        if (c && typeof c === 'object') {
          const n = c.lon ?? c.longitude ?? c.ecliptic_longitude ?? c.eclipticLongitude ?? c.cusp ?? c.degree ?? c.absoluteDegree;
          return n === undefined ? undefined : n;
        }
        return c;
      });
      if (values.every((x) => x === undefined)) continue;
      const broken = values.some((x) => x === null || (typeof x === 'number' && !Number.isFinite(x)) || (typeof x === 'string' && /nan/i.test(x)));
      return { path: pathString([...path, k]), values, broken };
    }
  }
  return null;
}

/**
 * One judge for every server that offers a quadrant house system (F-06):
 * PASS if the response declares the requested system undefined or names the
 * fallback system (structured field, flag, or POLAR_DISCLOSURE_RE text), or if a
 * typed error says so; FAIL on twelve undisclosed cusps, NaN/null cusps, a
 * generic error, or no cusps and no disclosure.
 */
export function judgePolarResponse(ex, { requestedSystem = 'placidus' } = {}) {
  if (isTransportFailure(ex)) return inconclusive(ex);
  if (isTypedRejection(ex)) {
    const msg = errorMessage(ex);
    const m = firstMatch(msg, POLAR_DISCLOSURE_RE);
    if (m) return { status: 'pass', detail: `Refused with a polar disclosure: "${clip(m.phrase, 300)}"`, evidence: { match: m.match, message: clip(msg, 2000) } };
    return { status: 'fail', detail: `Errored without saying ${requestedSystem} is undefined at this latitude: "${clip(msg, 600)}"` };
  }
  const payload = ex.parsed;
  const textual = findPolarDisclosure(ex, { requestedSystem });
  if (textual) {
    const where = textual.kind === 'structured'
      ? `${textual.path} = ${clip(textual.phrase, 200)}`
      : `${textual.path ? `${textual.path}: ` : ''}"${clip(textual.phrase, 300)}"`;
    return { status: 'pass', detail: `Declared ${requestedSystem} undefined at this latitude or named the fallback: ${where}.`, evidence: textual };
  }
  const cusps = payload && typeof payload === 'object' ? findCusps(payload) : null;
  if (cusps?.broken) return { status: 'fail', detail: `Returned NaN or null cusps in ${cusps.path} with no disclosure.` };
  if (cusps) return { status: 'fail', detail: `Returned twelve cusps (${cusps.path}) for ${requestedSystem} at a polar latitude with no undefined status or fallback disclosure.` };
  return { status: 'fail', detail: `Returned no ${requestedSystem} cusps and no disclosure of why.` };
}

// ---------------------------------------------------------------------------
// H1: no birth time
// ---------------------------------------------------------------------------

const ANGLE_KEY_RE = /^(asc|ascendant|ascendant_?sign|rising|rising_?sign|mc|midheaven|medium_?coeli|ic|imum_?coeli|dsc|descendant|angles|houses|house_?cusps|cusps)$/i;
const LABEL_ANGLE_RE = /^(asc|ascendant|rising|mc|midheaven|medium coeli|ic|descendant)$/i;
const VALUE_FIELDS = ['sign', 'lon', 'longitude', 'ecliptic_longitude', 'eclipticLongitude', 'degree', 'deg', 'value', 'position', 'absoluteDegree', 'cusp', 'cusps', 'signs'];
const UNKNOWN_VALUE_RE = /unknown|unavailable|not (available|computed|known|provided)|n\/a|^none$|^null$|omitted|requires? (a |the )?(birth )?time|time (is )?unknown|^-+$|^\u2014$/i;
const SIGN_WORD_RE = /^(aries|taurus|gemini|cancer|leo|virgo|libra|scorpio|sagittarius|capricorn|aquarius|pisces)$/i;

function isConcrete(v, depth = 0) {
  if (v == null || v === false || depth > 4) return false;
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v === 'boolean') return false;
  if (typeof v === 'string') {
    const s = v.trim();
    return s.length > 0 && !UNKNOWN_VALUE_RE.test(s);
  }
  if (Array.isArray(v)) {
    if (v.length > 1 && v.every((x) => typeof x === 'string' && SIGN_WORD_RE.test(x.trim()))) return false; // a list of possibilities
    return v.some((x) => isConcrete(x, depth + 1));
  }
  if (typeof v === 'object') return VALUE_FIELDS.some((f) => f in v && isConcrete(v[f], depth + 1));
  return false;
}

/** Paths of concrete angles or house cusps in a payload (fabricated when no birth time was sent). */
export function findFabricatedAngles(payload) {
  const hits = [];
  for (const { node, path } of objects(payload)) {
    for (const [k, v] of Object.entries(node)) {
      if (ANGLE_KEY_RE.test(k) && isConcrete(v)) hits.push(pathString([...path, k]));
    }
    const label = node.label ?? node.name;
    if (typeof label === 'string' && LABEL_ANGLE_RE.test(label.trim())
      && ['degree', 'value', 'sign', 'signs', 'lon', 'longitude'].some((f) => f in node && isConcrete(node[f]))) {
      hits.push(`${pathString(path)} (${label})`);
    }
  }
  return [...new Set(hits)];
}

/**
 * PASS when the server omits angles and houses, or refuses with a typed error
 * naming the missing birth time; FAIL only on fabricated angles or cusps (F-S9).
 */
export function judgeNoBirthTime(ex) {
  if (isTransportFailure(ex)) return inconclusive(ex);
  if (isTypedRejection(ex)) {
    const msg = errorMessage(ex);
    const m = firstMatch(msg, BIRTH_TIME_REQUIRED_RE);
    if (m) return { status: 'pass', detail: `Refused to cast angles without a birth time: "${clip(m.phrase, 300)}"`, evidence: { message: clip(msg, 2000) } };
    return { status: 'error', detail: `Not judged: the tool error does not name the missing birth time. Full message: "${clip(msg, 2000)}"` };
  }
  const fabricated = ex.parsed && typeof ex.parsed === 'object' ? findFabricatedAngles(ex.parsed) : [];
  if (fabricated.length) {
    return { status: 'fail', detail: `Returned concrete angles or house cusps without a birth time: ${fabricated.slice(0, 6).join(', ')}.`, evidence: { paths: fabricated } };
  }
  return { status: 'pass', detail: 'Omitted the Ascendant, Midheaven and house cusps when no birth time was given.' };
}

// ---------------------------------------------------------------------------
// H5: unknown parameter
// ---------------------------------------------------------------------------

export function judgeTypoRejection(ex, { typoKey = 'lat_typo_probe' } = {}) {
  if (isTransportFailure(ex)) return inconclusive(ex);
  if (isTypedRejection(ex)) {
    const msg = errorMessage(ex);
    const namesKey = msg.includes(typoKey) || /unknown|unrecognized|additional|unexpected|not allowed|extra/i.test(msg);
    return { status: 'pass', detail: `Rejected the unknown parameter ${typoKey} with a typed error${namesKey ? ' naming it' : ''}: "${clip(msg, 300)}"`, evidence: { namesKey, message: clip(msg, 2000) } };
  }
  return { status: 'fail', detail: `Accepted the unknown parameter ${typoKey} and returned a normal result.` };
}

// ---------------------------------------------------------------------------
// H6: provenance
// ---------------------------------------------------------------------------

const ENGINE_KEY_RES = [/^(engine|library|backend|calculator|ephemeris_?engine|calculation_?engine|compute_?engine)$/i, /^ephemeris$/i];
const VERSION_RE = /\d+\.\d+/;

function findEngineMetadata(payload) {
  for (const re of ENGINE_KEY_RES) {
    const hit = findEngineMetadataFor(payload, re);
    if (hit) return hit;
  }
  return null;
}

function findEngineMetadataFor(payload, keyRe) {
  for (const { node, path } of objects(payload)) {
    const keys = Object.keys(node);
    for (const k of keys) {
      if (!keyRe.test(k)) continue;
      const v = node[k];
      if (v && typeof v === 'object' && !Array.isArray(v) && typeof v.name === 'string' && v.name.trim() && (typeof v.version === 'string' || typeof v.version === 'number')) {
        return { path: pathString([...path, k]), name: v.name, version: String(v.version) };
      }
      if (typeof v === 'string' && v.trim()) {
        const versionKey = keys.find((kk) => kk.toLowerCase() === `${k.toLowerCase()}version` || kk.toLowerCase() === `${k.toLowerCase()}_version`);
        if (versionKey && (typeof node[versionKey] === 'string' || typeof node[versionKey] === 'number')) {
          return { path: pathString([...path, k]), name: v, version: String(node[versionKey]) };
        }
        if (VERSION_RE.test(v) && /[a-z]/i.test(v)) return { path: pathString([...path, k]), name: v, version: v.match(VERSION_RE)[0] };
      }
    }
  }
  return null;
}

/**
 * Provenance in a tool result (F-08): a named ephemeris or computation engine,
 * or explicit engine metadata with a version. A coordinate-frame or time-scale
 * disclosure alone is recorded as `frameDisclosed`, not as a pass.
 */
export function findProvenance(ex) {
  const parsed = ex?.parsed && typeof ex.parsed === 'object' ? ex.parsed : null;
  const hay = [ex?.text || '', parsed ? JSON.stringify(parsed) : ''].join('\n');
  const named = hay.match(NAMED_ENGINE_RE)?.[0] || hay.match(NAMED_ENGINE_CS_RE)?.[0] || null;
  const engineMeta = parsed ? findEngineMetadata(parsed) : null;
  const frameTerms = [...new Set([...hay.matchAll(new RegExp(FRAME_RE.source, 'gi'))].map((m) => m[0].toLowerCase()))].slice(0, 8);
  return { named, engineMeta, frameDisclosed: frameTerms.length > 0, frameTerms };
}

export function judgeProvenance(ex) {
  if (isTransportFailure(ex)) return inconclusive(ex);
  if (isTypedRejection(ex)) return { status: 'error', detail: `Not judged: the probe call returned a tool error: "${clip(errorMessage(ex), 600)}"` };
  const p = findProvenance(ex);
  const frame = p.frameDisclosed ? ` Frame or time-scale terms present: ${p.frameTerms.join(', ')}.` : '';
  if (p.named || p.engineMeta) {
    const parts = [];
    if (p.named) parts.push(`names "${p.named}"`);
    if (p.engineMeta) parts.push(`engine metadata ${p.engineMeta.name} ${clip(p.engineMeta.version, 16)} at ${p.engineMeta.path}`);
    return { status: 'pass', detail: `Tool result ${parts.join('; ')}.${frame}`, frameDisclosed: p.frameDisclosed, evidence: p };
  }
  return {
    status: 'fail',
    detail: `Tool result names no ephemeris or computation engine.${frame || ' No frame or time-scale terms either.'}`,
    frameDisclosed: p.frameDisclosed,
    evidence: p,
  };
}
