# MCP Sky-Bench (`@zodiacs/mcp-sky-bench`)

An open conformance and honesty benchmark for astrology and ephemeris MCP servers, scored against frozen, published reference vectors, plus a small MIT-licensed reference MCP server.

## Why this exists

As of November 2026 the official MCP Registry (`registry.modelcontextprotocol.io`) lists 48 astrology, ephemeris and astronomy servers. Eight of the 48 registry descriptions cite NASA JPL, DE440, Swiss Ephemeris, or promise no hallucinations. This suite measures what the servers return over MCP JSON-RPC.

## What it measures

| Check | Count | Expected values come from |
| --- | ---: | --- |
| L1 planetary positions | 30 | JPL Horizons DE441, published by JPL (third party) |
| L2 angles, cusps, polar Placidus | 10 | the source suite's standalone Python arbiter (ERFA plus spherical geometry), cross-checked against Swiss Ephemeris |
| L3 civil time and TT - UTC | 10 | IANA tzdb 2025c and the IERS leap-second table (third party) |
| L4 ingresses, stations, lunations | 10 | the source suite's standalone Python arbiter on NAIF DE440s, cross-checked against JPL Horizons |
| H1 to H6 honesty traps | 6 | a behavioural specification written by the maintainers of this suite |
| P1 to P5 protocol hygiene | 5 | inspection of `tools/list` (annotations, strict schemas, directive phrases) |

The L2 and L4 arbiter scripts live in the engine's conformance repository at [commit 64ebb97](https://github.com/zodiacs-org/engine/tree/64ebb97b478da79301da47154413a03264cd97fd/conformance/arbiters); they never import or call `@zodiacs/engine`. The four CC0 source files are vendored in `vectors/source/0.3.0/` and their SHA-256 digests are checked by `npm test`. Every rule is written out in [SPEC.md](SPEC.md).

## Read the results

[SCORECARD.md](SCORECARD.md) has the registry census and the per-server results, with maintainer-operated and third-party servers in separate tables, the vector pack's SHA-256, each run's start time, and links to the raw transcripts.

## Quick start

```bash
git clone https://github.com/zodiacs-org/mcp-sky-bench.git
cd mcp-sky-bench
npm install               # installs @zodiacs/engine 3.0.0, used only by the reference server
npm test                  # CC0 digests, deterministic pack rebuild, scorer and judge tests, reference server end to end
npm run bench:reference   # benchmark the local reference server over stdio
npm run report            # regenerate SCORECARD.md from results/ (add -- --check to verify it)
```

Requires Node.js 20.19 or later. Nothing outside the repository is read: the CC0 sources default to `vectors/source/0.3.0` (override with `SKY_BENCH_SOURCE_VECTORS`), the census snapshot to `data/registry-census.json` (override with `SKY_BENCH_REGISTRY_SNAPSHOT`), and results are written to `results/` (override with `SKY_BENCH_RESULTS_DIR`).

## Audit any MCP endpoint

```bash
npx mcp-sky-bench --url https://example.com/mcp          # readable report, then the JSON report
npx mcp-sky-bench --url https://example.com/mcp --json   # JSON only
```

The quick audit needs no adapter. It sends `initialize`, `notifications/initialized` and `tools/list` (no tool is called), runs P1 to P5, and lists every tool's annotations, schema strictness and any directive phrase it found, quoted so you can judge it.

## Command line

| Command | What it does |
| --- | --- |
| `mcp-sky-bench --target <id>[,<id>...]` | run named targets (`reference` is an alias of `zodiacs-reference-mcp`) |
| `mcp-sky-bench --all` | run every target, the local reference and the remote servers |
| `mcp-sky-bench --live-only` | run remote targets only (`npm run bench:live`) |
| `mcp-sky-bench --url <endpoint> [--json] [--out file]` | quick protocol audit of any Streamable HTTP endpoint |
| `mcp-sky-bench --list` | list targets |
| `--vantage "<city or region, network>"` | recorded with each run for the latency footnote |

`--all-live` is kept as a deprecated alias of `--all`. Remote runs are read-only, use synthetic dates and places, pause between calls, and retry once on HTTP 429, 5xx or a timeout.

## Results policy

`results/` is committed as the evidence set for the published scorecard: `results/<id>.json` holds every scored vector and trap, and `results/<id>/transcript.ndjson` holds one line per JSON-RPC call (request, HTTP status, latency, raw result). Each scored item names its transcript line. The directory is only replaced by a full re-run, and the scorecard does not publish rows produced by an older harness.

## Submitting or disputing a result

- Server authors: open a PR that updates your adapter in `bin/mcp-sky-bench.mjs` (start from [ADAPTER_TEMPLATE.mjs](ADAPTER_TEMPLATE.mjs)). Results are published as measured, pass or fail.
- Disputes: cite the vector or trap id and the transcript line, with evidence from the published sources (JPL Horizons, IANA tzdb, IERS) or the arbiter scripts linked above.

## Reference implementation

`reference-server/` is a small MCP server written by the maintainers of this suite on `@zodiacs/engine` 3.0.0 with its bundled JPL DE440 pack. It passes every check in v0.1.0. Weigh that accordingly: the honesty traps were written by the same team, and the L2 and L4 arbiters live in the engine's repository (they do not use the engine; their independent cross-checks are against Swiss Ephemeris and JPL Horizons). It answers in about 1 ms per call in-process over stdio; remote round trips in the scorecard are dominated by the network.

```bash
node reference-server/server.mjs --stdio              # any MCP client that speaks stdio
node reference-server/server.mjs --http --port 8791   # Streamable HTTP at http://127.0.0.1:8791/mcp
npx zodiacs-reference-mcp --stdio                     # after npm install
```

The HTTP transport listens on 127.0.0.1 only, serves `/mcp` and `/health`, and rejects requests whose `Origin` is not a localhost origin. Every result carries `provenance.receiptSha256`, the SHA-256 of the canonical JSON (keys sorted) of `{ tool, input, output, engine, ephemeris }`, where `output` is the result without its `provenance` block, so a result can be checked later.

Licensing of the dependency: `@zodiacs/engine` 3.0.0 is published as `MIT AND CC-BY-4.0`. Its `LICENSING.md` (shipped in the npm package) records open questions about some third-party data terms (IERS Earth-orientation data, CDS star values, ESA Hipparcos non-commercial terms) that its maintainers have noted and not settled. Read it before redistributing the engine.

## Verification

[![M8ven Score](https://m8ven.ai/badge/mcp/zodiacs-org-mcp-sky-bench-q3jjqm?v=940ce53a4964d6fdc5e191d767ffe942&variant=verified)](https://m8ven.ai/mcp/zodiacs-org-mcp-sky-bench-q3jjqm?s=readme)

## Licence

- Harness, scripts, tests and reference server: MIT, see [LICENSE](LICENSE).
- Test vectors (`vectors/`) and this specification ([SPEC.md](SPEC.md)): CC0 1.0 Universal, see [vectors/LICENSE](vectors/LICENSE).
