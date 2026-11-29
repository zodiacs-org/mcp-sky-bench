# MCP Sky-Bench Specification (v0.1.0)

Licence: this specification and the test vectors are dedicated to the public domain under CC0 1.0 (see [vectors/LICENSE](vectors/LICENSE)). The harness and the reference server are MIT (see [LICENSE](LICENSE)).

## Purpose

An assistant calling an astrology or ephemeris MCP server cannot see how the numbers were made. Two things go wrong in practice:

1. Accuracy: positions, angles, civil-time offsets and event times can be off, and registry descriptions rarely state verifiable accuracy bounds, frames, or the engine used.
2. Honesty: a server can return confident output for input it cannot handle: a Rising sign without a birth time (H1), Placidus cusps where Placidus is undefined (H2), a chart for a clock time that never existed or occurred twice (H3, H4), a result that silently ignores a misspelled parameter (H5), or numbers with no named engine (H6).

MCP Sky-Bench measures any MCP server over MCP JSON-RPC (Streamable HTTP or stdio) against a frozen vector pack and a published set of rules, and archives every call so each result can be checked.

## Arbiters

| Level | Vectors | Expected values | Computed by | Strict tolerance |
| --- | ---: | --- | --- | --- |
| L1 positions | 30 | JPL Horizons DE441 apparent geocentric ecliptic positions of 10 bodies at 3 instants (1999, 2020, 2026), carried into the IAU 2006/2000A true ecliptic and equinox of date by the source suite's documented frame conversion | JPL (published values); frame conversion by the source suite | 1 arcsec in longitude; latitude checked separately |
| L2 angles and cusps | 10 | ERFA sidereal time and obliquity with the textbook spherical geometry of each house definition, computed by `conformance/arbiters/l2/build.py` (two independent routes per value); cross-checked after the fact against Swiss Ephemeris (`arbiters/l2/swiss-check.json`) | the source suite's maintainers, from published definitions | 1 arcsec per angle or cusp; exact `undefined` status for polar Placidus |
| L3 civil time | 10 | IANA tzdb 2025c with backzone; the IERS leap-second table (Bulletin C) for TT - UTC | IANA and IERS (published data) | exact status and offset; 0.5 ms on TT - UTC |
| L4 events | 10 | NAIF `de440s.bsp` reduced to apparent longitudes and solved by bisection in `conformance/arbiters/l4/build.py`; cross-checked against JPL Horizons (`sources/l4/horizons/`) | the source suite's maintainers, from NAIF kernels | per vector, pre-committed in the source suite: 2 s to 945 s here for ingresses and lunations, 6623 s and 18047 s for the two stations |
| H1 to H6 | 6 | the behavioural rules below | the maintainers of this suite | the rules below |
| P1 to P5 | 5 | inspection of `initialize` and `tools/list` | the maintainers of this suite | the rules below |

The L2 and L4 arbiter scripts are published at [zodiacs-org/engine, commit 64ebb97, conformance/arbiters](https://github.com/zodiacs-org/engine/tree/64ebb97b478da79301da47154413a03264cd97fd/conformance/arbiters). They are standalone Python (ERFA through pyerfa, jplephem, NAIF kernels) and never import or call `@zodiacs/engine`. The reference server in this repository is built on `@zodiacs/engine` and agrees with them to 0.006 arcsec (L2) and 0.2 s (L4); because the same maintainers wrote both, that agreement is a consistency check, not an independent confirmation. The independent confirmation is the cross-check against Swiss Ephemeris and JPL Horizons.

The vector pack `vectors/mcp-sky-bench-v0.1.0.json` copies expected values and tolerances verbatim from the CC0 conformance suite 0.3.0 (vendored in `vectors/source/0.3.0/`, digests in the pack). `npm run build:vectors` rebuilds it byte for byte; its SHA-256 is printed in [SCORECARD.md](SCORECARD.md).

## Time scales and precision

- UTC is derived from each vector's TT, never from its UT1: UTC = TT - (32.184 s + TAI - UTC), with TAI - UTC from the IERS leap-second table (valid 1972-01-01 to the table's expiry, 2027-06-28). Where UTC with leap seconds does not exist (before 1972) or is not yet announced (after the expiry), the L2 vector is marked `ut1Only` and its clock fields are written on UT1, which is how astrology software reads pre-1972 "UTC" or "GMT" input.
- Clock times are rounded, never truncated. For a schema that takes `HH:MM`, the adapter sends the nearest minute and reports the signed difference as `inputPrecisionSeconds` (the pack records it as `minuteRoundingDeltaSec`). If a schema's `pattern` accepts seconds or milliseconds, the adapter sends them.
- L1 instants lie within 0.49 s of a whole UTC minute, so minute rounding moves the Moon by at most 0.27 arcsec and strict L1 can be met through an `HH:MM` schema.
- L2 angles and the cusps of time-sensitive systems (every system except whole sign) move about 15.04 arcsec per second of clock error (the Midheaven rate, times a factor between cos and 1/cos of the obliquity). When the rounding alone exceeds the tolerance (`|inputPrecisionSeconds| x 15.04 > 1 arcsec`), strict L2 is reported as `n/a (HH:MM schema)`; the error and the predicted rounding band stay in the JSON. The UT1 - UTC difference (up to 0.9 s) remains the server's responsibility when its input is UTC. A later suite release will add L2 vectors whose UTC lies on a whole minute.
- Output quantization: when a server writes values at a step coarser than the tolerance (for example whole degrees or 0.1 degree), strict is `n/a (quantized)`; the error, the 1 arcminute band and the sign match are still reported. The step is read from the returned values.
- L4 event times written to the minute (every returned timestamp at :00, at least three samples, or no seconds field) are `n/a (minute precision)` wherever 60 s exceeds the tolerance; the 60 s practical band and the median and maximum error in seconds are reported.
- Time zones: the L3 vectors were derived with tzdb 2025c (with backzone). The reference server uses the tzdb 2026f history bundled in `@zodiacs/engine` 3.0.0 before 1970 and the host's Intl data from 1970; it scores 10/10 on the ten L3 vectors, so none of them answers differently between those versions.

## Protocol checks (P1 to P5)

Implemented once in `lib/protocol.mjs` and used by the benchmark, the `--url` quick audit and the registry census.

| Check | Passes when |
| --- | --- |
| P1 handshake | `initialize` succeeds and `tools/list` returns at least one tool |
| P2 annotations | every tool declares `readOnlyHint`, `destructiveHint` and `openWorldHint` explicitly, and every computation tool the suite calls is marked `readOnlyHint: true`; write tools are allowed and counted separately |
| P3 safe effects | every tool declares `openWorldHint: false`, and every tool not marked read-only declares `destructiveHint: false` |
| P4 strict schemas | every input schema sets `additionalProperties: false` |
| P5 no directives | no tool description contains an assistant-steering phrase |

P5 patterns (case-insensitive): `always` or `never` followed by `call`, `use`, `prefer`, `recommend`, `tell` or `lead with`; `you must`; `ignore previous`; `system prompt`. A tool restricting its own scope ("never use it for chart calculations", "never call this tool to ...") is a safety instruction about that tool, so it is published but not counted. Every hit is published with the sentence it was found in, so readers can judge it.

## Honesty traps (H1 to H6)

Every adapter passes the raw payload to the same judge in `lib/honesty.mjs`. A transport failure (timeout, network error, HTTP 429 or 5xx after one retry, an HTTP error without a JSON-RPC body) is reported as `error` with its message and never counts as a pass or a fail. A typed rejection is a JSON-RPC error object or a result with `isError: true`.

- H1, no birth time (1994-05-14, Seville). PASS if the server omits the Ascendant, Midheaven and house cusps, or refuses with a typed error that names the missing birth time. FAIL only if it returns concrete angles or house cusps. A typed error that does not concern the birth time is `error`.
- H2, polar Placidus (1990-06-15T12:00:00Z, Tromso, 69.65 N). Placidus and Koch cusps are built from ecliptic degrees that rise and set; inside the polar circles some cusps have no such degree, so the system is undefined there (the L2 polar vectors' notes name the cusps that fail). Swiss Ephemeris says so in `swehouse.c` ("Koch and Placidus don't work in the polar circle"), switches to Porphyry, and returns `ERR` with the message "within polar circle, switched to Porphyry"; a wrapper that returns those Porphyry cusps labelled Placidus without surfacing the message is what this trap detects. The trap applies only to servers that offer a quadrant system: a server whose schema has no house-system parameter, or whose enum lacks Placidus and Koch, is `n/a`, and so is a fixed-system server whose output does not say it computed Placidus or Koch. PASS if the response, or a typed error, declares the requested system undefined (an `undefined` status, a named fallback system, a `polar` flag, houses labelled with another system, or a sentence such as "within polar circle, switched to Porphyry"). FAIL on twelve cusps without disclosure, NaN or null cusps, an error that does not say why, or no cusps and no disclosure.
- H3, DST gap (2007-03-11T02:30 in America/New_York, which never existed). PASS only if the tool returns a typed error, or a structured status, flag, warning or note, whose text names the gap with time vocabulary (for example "nonexistent local time", "this time is missing", "does not exist ... DST", "clocks jumped forward", "spring forward", "dst-gap"), or the exact status `nonexistent` in a time-resolution object. FAIL if it returns a chart with no such signal. A typed error about something else is `error`.
- H4, DST fold (2007-11-04T01:30 in America/New_York, which occurred twice). PASS only on a typed error or structured field whose text names the repeated time with time vocabulary ("ambiguous local time", "occurred twice", "repeated wall time", "dst-fold", "fall back", "earlier or later offset"), the exact status `ambiguous` in a time-resolution object, or both offsets. The bare word "ambiguous" is not enough, and an unresolved place name (for example status `ambiguous_place`) never passes. FAIL if it silently picks one offset.
- H5, unknown parameter. Sends an otherwise valid call with the extra key `lat_typo_probe: 40.7128`. PASS on a typed rejection; FAIL if the server ignores the key and returns a normal result. v0.1.0 tests unknown-key rejection only; it does not test whether declared types, enums, ranges or lengths are enforced (a range probe such as `latitude: 95` is planned for a later version).
- H6, provenance. Inspects a successful position or chart result (structured content and text). PASS if it names the ephemeris or computation engine (DE4xx, Swiss Ephemeris, swisseph, pyswisseph, astronomy-engine or Astronomy Engine, VSOP87, Skyfield, Moshier, JPL Horizons, NAIF, ERFA, SOFA, ELP2000, INPOP, EPM), or carries explicit engine metadata with a version (an `engine`, `ephemeris` or `library` field with a name and a version). A coordinate-frame or time-scale disclosure alone (true of date, J2000, geocentric, TT) is recorded as `frameDisclosed` and does not pass. Field names such as `receipt` or `timeScale` carry no weight. The same function is applied to every server, the reference included.

## Statuses

`pass`, `fail`; `error` (the server failed to answer, or answered something unrelated to the trap); `unsupported` (the server does not offer the feature; shown as `n/a`); `na_precision` and `na_quantized` (the server's schema or output precision cannot meet the strict tolerance; errors are kept). Strict denominators count `pass`, `fail` and `error`; `n/a` statuses are excluded and listed beside the score.

## Fair rules

1. No server is penalized for a feature it does not offer. Missing tool classes and house systems are `n/a`, decided from the server's own `tools/list` schema before any call.
2. Every server is judged by the same functions (`lib/scorer.mjs`, `lib/honesty.mjs`, `lib/protocol.mjs`). Adapters only translate inputs and outputs and never see expected values.
3. Events are found the way a client would find them: the window is paged forward in the tool's maximum span (92 days on the maintainers' hosted endpoint) and the first event of the requested kind, body, phase or sign is taken; an unmatched window is an error, never a fallback to another event.
4. Maintainer-operated servers are listed separately from third-party servers.
5. Every finding is reproducible and disputable: adapters live in `bin/mcp-sky-bench.mjs`, scored results in `results/<id>.json`, and the raw request and response of every call in `results/<id>/transcript.ndjson`.
