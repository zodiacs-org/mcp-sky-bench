/**
 * Time-scale helpers for MCP Sky-Bench, with an explicit IERS leap-second table.
 *
 * TT - UTC = 32.184 s + (TAI - UTC), where TAI - UTC is an exact integer number
 * of seconds published by the IERS in Bulletin C. The table below is the IERS
 * leap-seconds.list (last update 2026-07-06, after Bulletin C 72; expires
 * 2027-06-28). UTC with leap seconds does not exist before 1972-01-01 and is
 * not yet announced after the expiry, so every helper throws a RangeError
 * outside [1972-01-01, 2027-06-28) unless the caller explicitly accepts an
 * extrapolated value (and then records that it did).
 */

export const TT_MINUS_TAI_S = 32.184;
export const UNIX_EPOCH_JD = 2440587.5;
export const J2000_JD = 2451545.0;
/** JD 2451545.0 written as a Unix-style millisecond count (on whatever scale the JD is on). */
export const J2000_UNIX_MS = Date.UTC(2000, 0, 1, 12);
const DAY_MS = 86_400_000;

export const LEAP_SECOND_TABLE = Object.freeze({
  source: 'IERS Bulletin C, as IERS leap-seconds.list (last update 2026-07-06, expires 2027-06-28)',
  validFromUtc: '1972-01-01T00:00:00Z',
  validUntilUtc: '2027-06-28T00:00:00Z',
  /** [first UTC day the value applies, TAI - UTC in seconds] */
  rows: Object.freeze([
    ['1972-01-01', 10], ['1972-07-01', 11], ['1973-01-01', 12], ['1974-01-01', 13],
    ['1975-01-01', 14], ['1976-01-01', 15], ['1977-01-01', 16], ['1978-01-01', 17],
    ['1979-01-01', 18], ['1980-01-01', 19], ['1981-07-01', 20], ['1982-07-01', 21],
    ['1983-07-01', 22], ['1985-07-01', 23], ['1988-01-01', 24], ['1990-01-01', 25],
    ['1991-01-01', 26], ['1992-07-01', 27], ['1993-07-01', 28], ['1994-07-01', 29],
    ['1996-01-01', 30], ['1997-07-01', 31], ['1999-01-01', 32], ['2006-01-01', 33],
    ['2009-01-01', 34], ['2012-07-01', 35], ['2015-07-01', 36], ['2017-01-01', 37],
  ].map((row) => Object.freeze(row))),
});

const ROWS = LEAP_SECOND_TABLE.rows.map(([day, value]) => [Date.parse(`${day}T00:00:00Z`), value]);
const VALID_FROM_MS = Date.parse(LEAP_SECOND_TABLE.validFromUtc);
const VALID_UNTIL_MS = Date.parse(LEAP_SECOND_TABLE.validUntilUtc);

export function isWithinLeapSecondTable(utcMs) {
  return utcMs >= VALID_FROM_MS && utcMs < VALID_UNTIL_MS;
}

function lookup(utcMs) {
  let value = ROWS[0][1];
  for (const [ms, v] of ROWS) {
    if (utcMs >= ms) value = v;
    else break;
  }
  return value;
}

/**
 * TAI - UTC in seconds at a UTC instant (Unix milliseconds).
 * Throws outside the table unless { allowExtrapolation: true }, which carries the
 * last value forward (never backward: there is no UTC with leap seconds before 1972).
 */
export function taiMinusUtcAt(utcMs, { allowExtrapolation = false } = {}) {
  if (!Number.isFinite(utcMs)) throw new TypeError(`UTC instant must be a finite millisecond count, got ${utcMs}`);
  if (utcMs < VALID_FROM_MS) {
    throw new RangeError(`${new Date(utcMs).toISOString()} is before 1972-01-01: UTC with leap seconds does not exist there; use UT1.`);
  }
  if (utcMs >= VALID_UNTIL_MS && !allowExtrapolation) {
    throw new RangeError(`${new Date(utcMs).toISOString()} is after the leap-second table expiry (${LEAP_SECOND_TABLE.validUntilUtc}); TAI - UTC there is not yet announced.`);
  }
  return lookup(utcMs);
}

export function ttMinusUtcAt(utcMs, opts) {
  return TT_MINUS_TAI_S + taiMinusUtcAt(utcMs, opts);
}

export function utcToTtMs(utcMs, opts) {
  return utcMs + ttMinusUtcAt(utcMs, opts) * 1000;
}

/** TT seconds from J2000.0 (JD 2451545.0 TT), the vector pack's tt_s convention. */
export function utcToTtS(utc, opts) {
  const utcMs = typeof utc === 'number' ? utc : Date.parse(utc);
  if (!Number.isFinite(utcMs)) throw new TypeError(`Unparseable UTC instant: ${utc}`);
  return (utcToTtMs(utcMs, opts) - J2000_UNIX_MS) / 1000;
}

/**
 * UTC (Unix ms) for a TT instant given as a Unix-style millisecond count on TT.
 * TT instants inside an inserted leap second map to 23:59:60 UTC, which a JS
 * Date cannot hold; those throw.
 */
export function ttToUtcMs(ttMs, opts = {}) {
  if (!Number.isFinite(ttMs)) throw new TypeError(`TT instant must be a finite millisecond count, got ${ttMs}`);
  const clamped = (ms) => lookup(Math.max(ms, VALID_FROM_MS));
  let utcMs = ttMs - (TT_MINUS_TAI_S + 37) * 1000;
  for (let i = 0; i < 4; i += 1) {
    const dtai = clamped(utcMs);
    const next = ttMs - (TT_MINUS_TAI_S + dtai) * 1000;
    utcMs = next;
    if (clamped(next) === dtai) break;
  }
  taiMinusUtcAt(utcMs, opts); // range assertion with the caller's options
  if (Math.abs(utcToTtMs(utcMs, { allowExtrapolation: true }) - ttMs) > 0.5) {
    throw new RangeError(`TT instant ${formatTtIso(ttMs)} falls inside an inserted leap second (23:59:60 UTC).`);
  }
  return utcMs;
}

/** Julian date (any scale) to a Unix-style millisecond count on the same scale. */
export function jdToMs(jd) {
  return (jd - J2000_JD) * DAY_MS + J2000_UNIX_MS;
}

/** A TT Julian date as an exact ISO-8601 UTC string (millisecond precision). */
export function jdToIsoUtc(jdTt, opts) {
  return new Date(Math.round(ttToUtcMs(jdToMs(jdTt), opts))).toISOString();
}

/** A UT1 Julian date written on the UT1 clock (ISO form with a " UT1" suffix, never "Z"). */
export function jdUt1ToIso(jdUt1) {
  return `${new Date(Math.round(jdToMs(jdUt1))).toISOString().slice(0, 23)} UT1`;
}

/** A TT instant (Unix-style ms on TT) written with an explicit " TT" suffix, never "Z". */
export function formatTtIso(ttMs) {
  return `${new Date(Math.round(ttMs)).toISOString().slice(0, 23)} TT`;
}

/** tt_s (seconds of TT from J2000.0) to Unix-style ms on TT. */
export function ttSToTtMs(ttS) {
  return J2000_UNIX_MS + Math.round(ttS * 1000);
}

/** Nearest whole minute; deltaSec = exact - rounded (positive when the exact instant is later). */
export function roundToMinute(ms) {
  const roundedMs = Math.round(ms / 60_000) * 60_000;
  return { roundedMs, deltaSec: Number(((ms - roundedMs) / 1000).toFixed(3)) };
}

/** Nearest whole second; deltaSec = exact - rounded. */
export function roundToSecond(ms) {
  const roundedMs = Math.round(ms / 1000) * 1000;
  return { roundedMs, deltaSec: Number(((ms - roundedMs) / 1000).toFixed(3)) };
}

/** Calendar date and clock fields of a Unix ms count read on its own scale. */
export function splitIso(ms) {
  const iso = new Date(Math.round(ms)).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 23), second: iso.slice(11, 19), minute: iso.slice(11, 16) };
}

/**
 * Local civil date and wall-clock time of a UTC instant in an IANA zone, from the
 * host's Intl time zone data (F-S8: no hand-written DST rules).
 */
export function formatLocalTime(utc, timeZone) {
  const utcMs = typeof utc === 'number' ? utc : Date.parse(utc);
  if (!Number.isFinite(utcMs)) throw new TypeError(`Unparseable UTC instant: ${utc}`);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(utcMs)).map((p) => [p.type, p.value]),
  );
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const localAsUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
  return {
    date,
    time: `${parts.hour}:${parts.minute}`,
    seconds: parts.second,
    offsetMinutes: Math.round((localAsUtc - Math.floor(utcMs / 1000) * 1000) / 60_000),
    timeZone,
  };
}

const CLOCK_RE = /T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?/;

/**
 * Decides from returned timestamps whether a server rounds event times to the
 * minute. Strings without a seconds field are minute precision outright; with a
 * seconds field, every sample must be :00(.000) and there must be at least
 * `minSamples` of them, so one event that happens to fall on :00 is not enough.
 */
export function detectMinutePrecision(isoStrings, { minSamples = 3 } = {}) {
  const samples = isoStrings.filter((s) => typeof s === 'string' && CLOCK_RE.test(s));
  if (samples.length === 0) return { samples: 0, outputPrecisionSeconds: null };
  let withoutSeconds = 0;
  let wholeMinutes = 0;
  for (const s of samples) {
    const m = s.match(CLOCK_RE);
    if (m[3] === undefined) withoutSeconds += 1;
    else if (m[3] === '00' && (!m[4] || /^0+$/.test(m[4]))) wholeMinutes += 1;
  }
  const minute = withoutSeconds > 0
    ? withoutSeconds + wholeMinutes === samples.length
    : wholeMinutes === samples.length && samples.length >= minSamples;
  return { samples: samples.length, outputPrecisionSeconds: minute ? 60 : null };
}
