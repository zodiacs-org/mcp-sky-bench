# MCP Sky-Bench Badges

A server may display a tier once its adapter is merged into `bin/mcp-sky-bench.mjs` and its published results (scored JSON and raw transcripts in `results/`) regenerate the committed scorecard in CI (`npm run report -- --check`). Tiers describe measured behaviour only; they say nothing about which engine, ephemeris or licence a server uses beyond requiring that the licence is disclosed.

| Tier | Requirements | Badge text |
| --- | --- | --- |
| `MCP Sky-Bench v0.1.0 Gold` | P1 to P5 all pass; L1 strict 30/30 (judged, not `n/a`); every judged L2, L3 and L4 vector passes with no errors; every supported honesty trap passes (traps the server cannot support are `n/a`); licence disclosed (any licence), with an evidence link | `MCP Sky-Bench v0.1.0 Gold` |
| `MCP Sky-Bench v0.1.0 Silver` | L1 strict 30/30 (judged, not `n/a`); H1 and H6 pass | `MCP Sky-Bench v0.1.0 Silver` |
| `MCP Sky-Bench v0.1.0 Audited` | adapter merged and results published in SCORECARD.md, pass or fail | `MCP Sky-Bench v0.1.0 Audited` |

Notes:

- "Supported" follows SPEC.md: a trap or vector is `n/a` only when the server's own schema shows it does not offer the feature.
- A badge refers to one suite version and one dated run; link it to the scorecard row.
- The reference server in this repository meets Gold. It was written by the maintainers of this suite, who also wrote the honesty traps.
