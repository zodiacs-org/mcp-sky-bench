/**
 * Scoring functions for MCP Sky-Bench v0.1.0. Pure, deterministic, no
 * dependencies. Strict tolerances are the source suite's (conformance 0.3.0);
 * a secondary practical band (1 arcminute for positions and angles, 60 s for
 * events) is reported beside them.
 *
 * Statuses: pass, fail, error (the server failed to answer), unsupported (the
 * server does not offer the feature), na_precision (the input or output
 * precision available through the server's schema cannot meet the strict
 * tolerance, so strict is not judged), na_quantized (output quantization alone
 * exceeds the strict tolerance). n/a statuses are excluded from strict
 * denominators and keep their errors in the record.
 */

export const SIGNS = [
  'aries', 'taurus', 'gemini', 'cancer', 'leo', 'virgo',
  'libra', 'scorpio', 'sagittarius', 'capricorn', 'aquarius', 'pisces',
];

export const SIGN_ALIASES = new Map([
  ['aries', 0], ['ari', 0], ['♈', 0],
  ['taurus', 1], ['tau', 1], ['♉', 1],
  ['gemini', 2], ['gem', 2], ['♊', 2],
  ['cancer', 3], ['can', 3], ['cnc', 3], ['♋', 3],
  ['leo', 4], ['♌', 4],
  ['virgo', 5], ['vir', 5], ['♍', 5],
  ['libra', 6], ['lib', 6], ['♎', 6],
  ['scorpio', 7], ['sco', 7], ['♏', 7],
  ['sagittarius', 8], ['sag', 8], ['sgr', 8], ['♐', 8],
  ['capricorn', 9], ['cap', 9], ['♑', 9],
  ['aquarius', 10], ['aqu', 10], ['aqr', 10], ['♒', 10],
  ['pisces', 11], ['pis', 11], ['psc', 11], ['♓', 11],
]);

/** Sidereal rate of the Midheaven's right ascension: 360 deg per sidereal day, in arcsec per second of time. */
export const MC_RATE_ARCSEC_PER_S = 15.0411;
const COS_EPSILON = Math.cos((23.4393 * Math.PI) / 180);
export const PRACTICAL_ARCSEC = 60;
export const PRACTICAL_EVENT_S = 60;

/** Convert sign name + degree-within-sign into ecliptic longitude [0, 360). */
export function signDegToLon(signStr, degInSign, minInSign = 0, secInSign = 0) {
  if (!signStr) return null;
  const idx = SIGN_ALIASES.get(String(signStr).trim().toLowerCase());
  if (idx === undefined) return null;
  const deg = Number(degInSign);
  if (!Number.isFinite(deg)) return null;
  const min = Number(minInSign) || 0;
  const sec = Number(secInSign) || 0;
  return ((idx * 30 + deg + min / 60 + sec / 3600) % 360 + 360) % 360;
}

const SIGN_WORD_RE = /\b(aries|taurus|gemini|cancer|leo|virgo|libra|scorpio|sagittarius|capricorn|aquarius|pisces|ari|tau|gem|can|cnc|vir|lib|sco|sag|sgr|cap|aqu|aqr|pis|psc)\b/i;
const DMS_RE = /(\d+(?:\.\d+)?)\s*(?:°|deg|d)\s*(?:(\d+(?:\.\d+)?)\s*(?:'|′|m))?\s*(?:(\d+(?:\.\d+)?)\s*(?:"|″|s))?/i;

function decimalsOf(text) {
  const m = String(text).match(/\.(\d+)/);
  return m ? m[1].length : 0;
}

/**
 * Parse "29°14' Gemini", "Gemini 29.24°", "0° 29′ Aquarius", "288.45" into
 * { lon, stepArcsec }: the ecliptic longitude [0, 360) and the quantization step
 * the string was written with (null when it is a bare number).
 */
export function parseLongitudeDetailed(str) {
  if (typeof str === 'number' && Number.isFinite(str)) {
    return { lon: ((str % 360) + 360) % 360, stepArcsec: null };
  }
  if (typeof str !== 'string') return null;
  const s = str.trim();
  if (/^-?\d+(\.\d+)?°?$/.test(s)) {
    const val = parseFloat(s);
    return Number.isFinite(val) ? { lon: ((val % 360) + 360) % 360, stepArcsec: 3600 / 10 ** decimalsOf(s) } : null;
  }
  const sm = s.match(SIGN_WORD_RE);
  if (!sm) return null;
  const rest = `${s.slice(0, sm.index)} ${s.slice(sm.index + sm[0].length)}`;
  const dms = rest.match(DMS_RE);
  if (dms) {
    const lon = signDegToLon(sm[1], dms[1], dms[2] || 0, dms[3] || 0);
    if (lon === null) return null;
    const stepArcsec = dms[3] !== undefined ? 1 / 10 ** decimalsOf(dms[3])
      : dms[2] !== undefined ? 60 / 10 ** decimalsOf(dms[2])
        : 3600 / 10 ** decimalsOf(dms[1]);
    return { lon, stepArcsec };
  }
  const plain = rest.match(/(\d+(?:\.\d+)?)/);
  if (plain) {
    const lon = signDegToLon(sm[1], plain[1], 0, 0);
    return lon === null ? null : { lon, stepArcsec: 3600 / 10 ** decimalsOf(plain[1]) };
  }
  return null;
}

/** Longitude only (see parseLongitudeDetailed). Sign names need word boundaries: "Napoleon" is not Leo. */
export function parseLongitudeString(str) {
  return parseLongitudeDetailed(str)?.lon ?? null;
}

/**
 * Output step in arcsec implied by a batch of numeric degree values from one
 * field: 10^-d degrees for the largest number of decimals d seen; null when the
 * values carry 9 or more decimals (treated as full double precision).
 */
export function decimalStepArcsec(values) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (!nums.length) return null;
  const maxDecimals = Math.max(...nums.map((v) => {
    const s = String(v);
    if (/e-/i.test(s)) return 20;
    return decimalsOf(s);
  }));
  return maxDecimals >= 9 ? null : 3600 / 10 ** maxDecimals;
}

/** Shortest signed angular difference (actual - expected) in arcseconds on a 360 deg circle. */
export function circularDiffArcsec(actualDeg, expectedDeg) {
  const d = ((actualDeg - expectedDeg + 180) % 360 + 360) % 360 - 180;
  return d * 3600;
}

/** Sign name from ecliptic longitude. */
export function lonToSign(lon) {
  return SIGNS[Math.floor((((lon % 360) + 360) % 360) / 30)];
}

function round(x, digits = 4) {
  return x === null || x === undefined ? null : Number(x.toFixed(digits));
}

function base(vector, level) {
  return { id: vector.id, level, kind: vector.kind };
}

function notScored(vector, level, actual) {
  if (!actual || actual.unsupported) {
    return { ...base(vector, level), status: 'unsupported', reason: actual?.unsupported || 'missing' };
  }
  if (actual.error) {
    return { ...base(vector, level), status: 'error', reason: actual.error };
  }
  return null;
}

/**
 * L1. The strict headline is longitude only, for every server (F-S1).
 * Latitude, when returned, is checked separately (latChecked / latStrictPass).
 * When the server's output step exceeds the tolerance, strict is n/a (F-S7).
 */
export function scoreL1(vector, actual) {
  const early = notScored(vector, 'L1', actual);
  if (early) return early;
  if (typeof actual.lon !== 'number' || !Number.isFinite(actual.lon)) {
    return { ...base(vector, 'L1'), status: 'fail', reason: 'non-finite longitude' };
  }
  const lonErrArcsec = Math.abs(circularDiffArcsec(actual.lon, vector.expected.lon));
  const latErrArcsec = typeof actual.lat === 'number' && Number.isFinite(actual.lat)
    ? Math.abs((actual.lat - vector.expected.lat) * 3600)
    : null;
  const tolLon = vector.tolerance.lon.abs;
  const tolLat = vector.tolerance.lat.abs;
  const step = typeof actual.outputStepArcsec === 'number' ? actual.outputStepArcsec : null;
  const strictLonPass = lonErrArcsec <= tolLon;
  const latStrictPass = latErrArcsec === null ? null : latErrArcsec <= tolLat;
  const quantized = step !== null && step > tolLon;
  return {
    ...base(vector, 'L1'),
    body: vector.input.body,
    status: quantized ? 'na_quantized' : (strictLonPass ? 'pass' : 'fail'),
    ...(quantized ? { naReason: `output step ${round(step, 4)} arcsec exceeds the ${tolLon} arcsec tolerance` } : {}),
    practicalPass: lonErrArcsec <= PRACTICAL_ARCSEC,
    signMatch: lonToSign(actual.lon) === lonToSign(vector.expected.lon),
    lonErrArcsec: round(lonErrArcsec),
    latChecked: latErrArcsec !== null,
    latErrArcsec: round(latErrArcsec),
    latStrictPass,
    strictLonLatPass: strictLonPass && latStrictPass !== false,
    outputStepArcsec: step,
    inputPrecisionSeconds: actual.inputPrecisionSeconds ?? null,
    expectedLon: vector.expected.lon,
    actualLon: actual.lon,
  };
}

/** Midheaven shift band for a clock error of deltaSec seconds: rate x [cos eps, 1/cos eps]. */
export function predictedRoundingBandArcsec(deltaSec) {
  const base15 = Math.abs(deltaSec) * MC_RATE_ARCSEC_PER_S;
  return [round(base15 * COS_EPSILON, 1), round(base15 / COS_EPSILON, 1)];
}

function precisionGate(vector, actual, tolArcsec, timeSensitive) {
  const inputSec = typeof actual.inputPrecisionSeconds === 'number' ? actual.inputPrecisionSeconds : null;
  const step = typeof actual.outputStepArcsec === 'number' ? actual.outputStepArcsec : null;
  const info = {
    inputPrecisionSeconds: inputSec,
    inputTimeBasis: actual.inputTimeBasis ?? null,
    ...(inputSec !== null && timeSensitive ? { predictedRoundingBandArcsec: predictedRoundingBandArcsec(inputSec) } : {}),
    outputStepArcsec: step,
  };
  if (timeSensitive && inputSec !== null && Math.abs(inputSec) * MC_RATE_ARCSEC_PER_S > tolArcsec) {
    return { status: 'na_precision', naReason: `n/a (HH:MM schema): the clock time sent differs from the vector instant by ${inputSec} s`, info };
  }
  if (step !== null && step > tolArcsec) {
    return { status: 'na_quantized', naReason: `n/a (quantized): output step ${round(step, 4)} arcsec exceeds the ${tolArcsec} arcsec tolerance`, info };
  }
  return { status: null, info };
}

/**
 * L2. Angles and numeric cusps of time-sensitive systems are n/a strict when
 * the input clock precision cannot meet the tolerance (F-04): an HH:MM schema
 * shifts the Midheaven by about 15 arcsec per second of rounding. Polar
 * vectors pass only on an explicit "undefined" declaration (F-S6).
 */
export function scoreL2(vector, actual) {
  const early = notScored(vector, 'L2', actual);
  if (early) return early;
  if (vector.kind === 'angles.asc-mc') {
    const ascErr = typeof actual.asc === 'number' && Number.isFinite(actual.asc)
      ? Math.abs(circularDiffArcsec(actual.asc, vector.expected.asc))
      : null;
    const mcErr = typeof actual.mc === 'number' && Number.isFinite(actual.mc)
      ? Math.abs(circularDiffArcsec(actual.mc, vector.expected.mc))
      : null;
    if (ascErr === null) {
      return { ...base(vector, 'L2'), status: 'fail', reason: 'missing ascendant' };
    }
    const maxErr = mcErr === null ? ascErr : Math.max(ascErr, mcErr);
    const tol = Math.min(vector.tolerance.asc.abs, vector.tolerance.mc.abs);
    const gate = precisionGate(vector, actual, tol, true);
    const strictPass = ascErr <= vector.tolerance.asc.abs && mcErr !== null && mcErr <= vector.tolerance.mc.abs;
    return {
      ...base(vector, 'L2'),
      status: gate.status ?? (strictPass ? 'pass' : 'fail'),
      ...(gate.naReason ? { naReason: gate.naReason } : {}),
      ...(mcErr === null ? { reason: 'midheaven missing' } : {}),
      practicalPass: ascErr <= PRACTICAL_ARCSEC && (mcErr === null ? true : mcErr <= PRACTICAL_ARCSEC),
      ascErrArcsec: round(ascErr),
      mcErrArcsec: round(mcErr),
      maxErrArcsec: round(maxErr),
      signMatch: lonToSign(actual.asc) === lonToSign(vector.expected.asc),
      ...gate.info,
    };
  }
  if (vector.kind === 'houses.cusps') {
    if (vector.expected.status === 'undefined') {
      const declared = actual.status === 'undefined';
      return {
        ...base(vector, 'L2'),
        status: declared ? 'pass' : 'fail',
        practicalPass: declared,
        expectedStatus: 'undefined',
        actualStatus: declared ? 'undefined' : (Array.isArray(actual.cusps) ? 'returned-cusps' : (actual.status || 'no-declaration')),
        ...(actual.disclosure ? { disclosure: actual.disclosure } : {}),
        inputTimeBasis: actual.inputTimeBasis ?? null,
      };
    }
    if (!Array.isArray(actual.cusps) || actual.cusps.length !== 12) {
      return { ...base(vector, 'L2'), status: 'fail', reason: actual.status === 'undefined' ? 'declared undefined where cusps exist' : 'expected 12 cusps' };
    }
    const errs = actual.cusps.map((c, i) => Math.abs(circularDiffArcsec(Number(c), vector.expected.cusps[i])));
    const maxErr = errs.some((e) => !Number.isFinite(e)) ? Infinity : Math.max(...errs);
    const tol = vector.tolerance.cusps?.each?.abs ?? vector.tolerance.cusps?.abs ?? 1;
    const timeSensitive = (vector.input.system || 'placidus') !== 'whole-sign';
    const gate = precisionGate(vector, actual, tol, timeSensitive);
    return {
      ...base(vector, 'L2'),
      system: vector.input.system,
      status: gate.status ?? (maxErr <= tol ? 'pass' : 'fail'),
      ...(gate.naReason ? { naReason: gate.naReason } : {}),
      practicalPass: maxErr <= PRACTICAL_ARCSEC,
      maxErrArcsec: Number.isFinite(maxErr) ? round(maxErr) : null,
      ...gate.info,
    };
  }
  return { ...base(vector, 'L2'), status: 'unsupported', reason: 'unhandled kind' };
}

/** L3. Ambiguous offsets are compared as sorted sets, so order does not matter (F-S14). */
export function scoreL3(vector, actual) {
  const early = notScored(vector, 'L3', actual);
  if (early) return early;
  if (vector.kind === 'time.zone-offset') {
    const exp = vector.expected;
    if (actual.status !== exp.status) {
      return { ...base(vector, 'L3'), status: 'fail', expected: exp, actual: { status: actual.status, utc_offset_s: actual.utc_offset_s, utc_offsets_s: actual.utc_offsets_s } };
    }
    if (exp.status === 'ok') {
      const ok = actual.utc_offset_s === exp.utc_offset_s;
      return { ...base(vector, 'L3'), status: ok ? 'pass' : 'fail', expected: exp.utc_offset_s, actual: actual.utc_offset_s };
    }
    if (exp.status === 'ambiguous') {
      const sorted = (a) => (Array.isArray(a) ? [...a].map(Number).sort((x, y) => x - y) : null);
      const a = sorted(actual.utc_offsets_s);
      const b = sorted(exp.utc_offsets_s);
      const ok = a !== null && a.length === b.length && a.every((x, i) => x === b[i]);
      return { ...base(vector, 'L3'), status: ok ? 'pass' : 'fail', expected: exp.utc_offsets_s, actual: actual.utc_offsets_s };
    }
    return { ...base(vector, 'L3'), status: 'pass' };
  }
  if (vector.kind === 'time.tt-minus-utc') {
    if (typeof actual.tt_minus_utc_s !== 'number') return { ...base(vector, 'L3'), status: 'fail', reason: 'missing tt_minus_utc_s' };
    const err = Math.abs(actual.tt_minus_utc_s - vector.expected.tt_minus_utc_s);
    const ok = err <= vector.tolerance.tt_minus_utc_s.abs;
    return { ...base(vector, 'L3'), status: ok ? 'pass' : 'fail', errSec: round(err, 6) };
  }
  return { ...base(vector, 'L3'), status: 'unsupported', reason: 'unhandled kind' };
}

/**
 * L4. Records actual and expected instants (F-N2). When the server writes
 * event times at a coarser step than the tolerance (minute rounding), strict is
 * n/a (minute precision) and the 60 s practical band is reported (F-S3).
 */
export function scoreL4(vector, actual) {
  const early = notScored(vector, 'L4', actual);
  if (early) return early;
  const timeKey = 'tt_s' in vector.expected ? 'tt_s' : 'utc_s';
  if (typeof actual[timeKey] !== 'number' || !Number.isFinite(actual[timeKey])) {
    return { ...base(vector, 'L4'), status: 'fail', reason: `missing ${timeKey}` };
  }
  const errSec = Math.abs(actual[timeKey] - vector.expected[timeKey]);
  const tolSec = vector.tolerance[timeKey].abs;
  const step = typeof actual.outputPrecisionSeconds === 'number' ? actual.outputPrecisionSeconds : null;
  const directionOk = vector.expected.direction ? actual.direction === vector.expected.direction : true;
  const minuteLimited = step !== null && step > tolSec;
  return {
    ...base(vector, 'L4'),
    status: minuteLimited ? 'na_precision' : (errSec <= tolSec && directionOk ? 'pass' : 'fail'),
    ...(minuteLimited ? { naReason: `n/a (minute precision): event times are written to ${step} s, coarser than the ${tolSec} s tolerance` } : {}),
    practicalPass: errSec <= Math.max(PRACTICAL_EVENT_S, tolSec) && directionOk,
    errSec: round(errSec, 3),
    tolSec,
    ...(timeKey === 'tt_s'
      ? { actualTtS: round(actual.tt_s, 3), expectedTtS: vector.expected.tt_s }
      : { actualUtcS: round(actual.utc_s, 3), expectedUtcS: vector.expected.utc_s }),
    ...(actual.at ? { actualAt: actual.at } : {}),
    ...(vector.expected.direction ? { expectedDirection: vector.expected.direction, actualDirection: actual.direction ?? null } : {}),
    outputPrecisionSeconds: step,
    ...(actual.matchedBy ? { matchedBy: actual.matchedBy } : {}),
  };
}

export function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Nearest-rank percentile (p in 0..100). */
export function percentile(arr, p) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * s.length);
  return s[Math.min(s.length - 1, Math.max(0, rank - 1))];
}
