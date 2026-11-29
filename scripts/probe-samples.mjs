#!/usr/bin/env node
/**
 * Sends one polite synthetic call (2020-12-21T18:20:00Z) to each reachable
 * no-auth server in the cohort, to record the exact response shapes adapters
 * are written against. Writes data/sample-responses.json (or the path given as
 * the first argument): previews for reading, plus the full parsed payload and
 * text so adapter logic can be tested offline.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HttpMcpClient, extractToolPayload } from '../lib/mcp-client.mjs';
import { ROOT } from '../lib/paths.mjs';

const OUT_PATH = process.argv[2] ? path.resolve(process.argv[2]) : path.join(ROOT, 'data', 'sample-responses.json');

const TARGETS = [
  {
    id: 'zodiacs-mcp',
    url: 'https://zodiacs.org/mcp',
    calls: [
      { tool: 'get_sky', args: { instant: '2020-12-21T18:20:00Z' } },
      { tool: 'get_natal_chart', args: { birthDate: '1994-08-30', time: '16:28', zone: 'UTC', latitude: 30.0, longitude: 136.6757 } },
    ],
  },
  {
    id: 'zodiacs-de440',
    url: 'https://zodiacs.org/mcp/de440',
    calls: [
      { tool: 'get_sky', args: { instant: '2020-12-21T18:20:00Z' } },
    ],
  },
  {
    id: 'astralread',
    url: 'https://astralread.com/mcp',
    calls: [
      { tool: 'natal_chart', args: { birth_date: '2020-12-21', birth_time: '18:20', latitude: 51.5074, longitude: -0.1278, timezone: 'UTC', house_system: 'placidus' } },
    ],
  },
  {
    id: 'natalchart-ai',
    url: 'https://www.natalchart.ai/mcp',
    calls: [
      { tool: 'sky', args: { date: '2020-12-21' } },
      { tool: 'natal_chart', args: { birth: { date: '2020-12-21', time: '18:20', latitude: 51.5074, longitude: -0.1278, timezone: 'UTC' } } },
    ],
  },
  {
    id: 'homouniversalis',
    url: 'https://homouniversalis.ai/mcp?pillar=ephemeris',
    calls: [
      { tool: 'calculate_7_wisdoms_seed_of_life', args: { birth_date: '2020-12-21', birth_time: '18:20', lat: 51.5074, lon: -0.1278, tz: 'UTC' } },
    ],
  },
  {
    id: 'lunonis',
    url: 'https://lunonis.com/mcp',
    calls: [
      { tool: 'natal_chart', args: { date: '2020-12-21', time: '18:20', place: 'London, United Kingdom' } },
    ],
  },
  {
    id: 'zodiaccompatibility',
    url: 'https://zodiaccompatibility.org/api/mcp',
    calls: [
      { tool: 'get_birth_chart', args: { birthDate: '2020-12-21', birthTime: '18:20', timeZone: 'UTC', latitude: 51.5074, longitude: -0.1278 } },
    ],
  },
  {
    id: 'roxyapi',
    url: 'https://roxyapi.com/mcp/astrology',
    calls: [
      { tool: 'post_astrology_planets', args: { date: '2020-12-21', time: '18:20', latitude: 51.5074, longitude: -0.1278, timezone: 'UTC' } },
    ],
  },
  {
    id: 'cyclecalcs',
    url: 'https://www.cyclecalcs.com/mcp',
    calls: [
      { tool: 'astro_positions', args: { bodies: ['sun', 'moon', 'jupiter', 'saturn'], date: '2020-12-21T18:20:00Z' } },
    ],
  },
  {
    id: 'erux',
    url: 'https://api.erux.ai/mcp',
    calls: [
      { tool: 'calculate_chart', args: { date: '2020-12-21', time: '18:20', city: 'London', country: 'UK', system: 'western' } },
    ],
  },
];

const out = {};
for (const t of TARGETS) {
  const client = new HttpMcpClient(t.url, { timeoutMs: 12000, pauseMs: 150 });
  try {
    await client.connect();
    out[t.id] = { url: t.url, serverInfo: client.serverInfo, samples: [] };
    for (const c of t.calls) {
      const res = await client.callTool(c.tool, c.args);
      const ex = extractToolPayload(res);
      out[t.id].samples.push({
        tool: c.tool,
        httpStatus: res.status,
        ms: res.ms,
        isError: ex.isError,
        error: ex.error || null,
        parsedPreview: ex.parsed ? JSON.stringify(ex.parsed).slice(0, 900) : null,
        textPreview: ex.text ? ex.text.slice(0, 700) : null,
        parsed: ex.parsed ?? null,
        text: ex.text ? ex.text.slice(0, 200_000) : null,
      });
    }
  } catch (err) {
    out[t.id] = { url: t.url, connectError: String(err?.message || err) };
  }
}

fs.writeFileSync(OUT_PATH, `${JSON.stringify(out, null, 2)}\n`);
for (const [id, v] of Object.entries(out)) {
  if (v.connectError) {
    console.log(`=== ${id} === CONNECT ERROR: ${v.connectError}`);
    continue;
  }
  console.log(`=== ${id} (${v.serverInfo?.version || '?'}) ===`);
  for (const s of v.samples) {
    console.log(`  ${s.tool} | http=${s.httpStatus} ${s.ms}ms | isError=${s.isError} | err=${s.error || ''}`);
    console.log(`    preview: ${(s.parsedPreview || s.textPreview || '').slice(0, 320)}`);
  }
}
