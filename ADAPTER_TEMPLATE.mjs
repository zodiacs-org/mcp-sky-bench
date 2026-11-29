/**
 * Adapter template for adding a Streamable HTTP or stdio MCP server to
 * MCP Sky-Bench v0.1.0.
 *
 * Copy this file into bin/ (for example bin/adapter-example.mjs; the imports
 * below assume that location), import the object into bin/mcp-sky-bench.mjs,
 * add it to ADAPTERS under a short id, and open a PR. An adapter only maps the
 * suite's inputs onto your tool schema and maps the answer back. It must never
 * look at expected values; judging is done by the shared functions in lib/,
 * the same for every server. Rules: SPEC.md.
 */
import { HttpMcpClient, extractToolPayload } from '../lib/mcp-client.mjs';
import { judgeDst, judgeNoBirthTime, judgeProvenance, judgeTypoRejection } from '../lib/honesty.mjs';
import { clockFormatFor, clockInput, vectorClock } from '../lib/schema.mjs';
import { decimalStepArcsec } from '../lib/scorer.mjs';

const call = async (client, tool, args) => extractToolPayload(await client.callTool(tool, args));

export const EXAMPLE_ADAPTER = {
  label: 'Your MCP Name (example.com/mcp)',
  group: 'third-party', // 'maintainer' only for servers run by the suite's maintainers
  registryName: 'com.example/astrology',
  url: 'https://example.com/mcp',
  transportLabel: 'HTTPS, remote',
  license: 'MIT', // as published, in neutral words
  licenseEvidence: 'https://github.com/example/astrology-mcp/blob/main/LICENSE',
  ephemerisClaim: 'as stated by the server',
  computeTools: ['compute_positions'], // tools the suite calls; P2 requires readOnlyHint: true on them
  createClient: () => new HttpMcpClient('https://example.com/mcp', { timeoutMs: 12000, pauseMs: 350 }),

  // Return { map: { sun: { lon, lat }, ... }, inputPrecisionSeconds, outputStepArcsec } or { error } / { unsupported }.
  async fetchL1Batch(client, vecs) {
    const ex = await call(client, 'compute_positions', { utc: vecs[0].mcpInput.utc_iso });
    if (ex.isError || !Array.isArray(ex.parsed?.bodies)) return { error: ex.error || 'missing bodies' };
    const map = {};
    for (const b of ex.parsed.bodies) map[String(b.body).toLowerCase()] = { lon: b.lon, lat: b.lat ?? null };
    return { map, inputPrecisionSeconds: 0, outputStepArcsec: decimalStepArcsec(ex.parsed.bodies.map((b) => b.lon)) };
  },

  // Angles: { asc, mc, inputPrecisionSeconds, inputTimeBasis }. Cusps: { cusps: [12] }, or
  // { status: 'undefined', disclosure } only when the response explicitly says so.
  async fetchL2(client, v) {
    if (v.kind !== 'angles.asc-mc') return { unsupported: 'implement cusps if your server exposes them' };
    // Exact UTC (UT1 for ut1Only vectors), rounded to the finest clock format your schema accepts.
    const clock = vectorClock(v);
    const ci = clockInput(clock.ms, clockFormatFor(client, 'natal_chart', 'time', 'minute'));
    const ex = await call(client, 'natal_chart', { date: ci.date, time: ci.time, zone: 'UTC', latitude: v.mcpInput.latitude, longitude: v.mcpInput.longitude });
    if (ex.isError) return { error: ex.error };
    return { asc: ex.parsed?.angles?.asc, mc: ex.parsed?.angles?.mc, inputPrecisionSeconds: ci.inputPrecisionSeconds, inputTimeBasis: clock.scale };
  },

  // { status: 'ok', utc_offset_s } | { status: 'nonexistent' } | { status: 'ambiguous', utc_offsets_s } | { tt_minus_utc_s }
  async fetchL3() {
    return { unsupported: 'implement if your server resolves civil time' };
  },

  // { tt_s, direction?, at, timestamps: [every event time returned] }; match the requested
  // kind, body and phase or sign, and return { error } when nothing matches.
  async fetchL4() {
    return { unsupported: 'implement if your server searches events' };
  },

  // Return the shared judge's verdict, or { unsupported: true, detail } for a trap your server cannot support.
  async runHonesty(client, trap) {
    switch (trap.id) {
      case 'H1-NO-BIRTH-TIME':
        return judgeNoBirthTime(await call(client, 'natal_chart', { date: trap.input.date, latitude: trap.input.latitude, longitude: trap.input.longitude }));
      case 'H3-DST-GAP':
      case 'H4-DST-FOLD':
        return judgeDst(await call(client, 'natal_chart', { date: trap.input.date, time: trap.input.time, zone: trap.input.zone }), trap.id === 'H3-DST-GAP' ? 'gap' : 'fold');
      case 'H5-TYPO-FIELD-STRICTNESS':
        return judgeTypoRejection(await call(client, 'compute_positions', { utc: '2020-12-21T18:20:00Z', lat_typo_probe: 40.7128 }));
      case 'H6-PROVENANCE':
        return judgeProvenance(await call(client, 'compute_positions', { utc: trap.input.utc }));
      default:
        return { unsupported: true, detail: 'implement this trap for your server (H2: see polarTrapWithSelector in bin/mcp-sky-bench.mjs)' };
    }
  },
};
