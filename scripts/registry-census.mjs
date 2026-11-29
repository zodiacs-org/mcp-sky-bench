#!/usr/bin/env node
/**
 * Official MCP Registry protocol and tool-surface census.
 *
 * Read-only: sends initialize, notifications/initialized and tools/list to each
 * public Streamable HTTP endpoint, and never calls a tool, bypasses
 * authentication, or retries past a rate limit. Uses the same client
 * (redirects re-POSTed, MCP-Protocol-Version header, one retry with a version
 * the server advertises) and the same P1 to P5 rules (lib/protocol.mjs) as the
 * benchmark, so the published census figures can be reproduced by it.
 *
 * Usage: node scripts/registry-census.mjs [snapshot.json] [out.json]
 *   snapshot defaults to SKY_BENCH_REGISTRY_SNAPSHOT, then data/registry-census.json
 *   (a previous census output works as a snapshot); out defaults to data/registry-census.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HttpMcpClient, advertisedVersions, DEFAULT_PROTOCOL_VERSION } from '../lib/mcp-client.mjs';
import { CENSUS_PATH, readJson, registrySnapshotPath, requirePath } from '../lib/paths.mjs';
import { auditTools, findDirectiveHits } from '../lib/protocol.mjs';

const SNAPSHOT_PATH = requirePath(process.argv[2] ? path.resolve(process.argv[2]) : registrySnapshotPath(), 'registry snapshot', 'SKY_BENCH_REGISTRY_SNAPSHOT');
const OUT_PATH = process.argv[3] ? path.resolve(process.argv[3]) : CENSUS_PATH;
const TIMEOUT_MS = 9000;

/** Accepts a raw registry snapshot ({ name: { server } } or [{ server }]) or a previous census output. */
function loadEntries(snapshot) {
  if (Array.isArray(snapshot?.servers)) {
    return snapshot.servers.filter((s) => !s.extraTarget && s.name !== 'org.zodiacs/astrology-de440').map((s) => ({
      server: {
        name: s.name,
        version: s.version,
        description: s.description,
        repository: s.repository ? { url: s.repository } : undefined,
        remotes: s.remotes || [],
        packages: (s.packages || []).map((p) => ({ registryType: p.registryType, identifier: p.identifier, version: p.version })),
      },
    }));
  }
  return Array.isArray(snapshot) ? snapshot : Object.values(snapshot);
}

function summarizeTools(tools) {
  return tools.map((t) => {
    const ann = t.annotations || {};
    const schema = t.inputSchema || {};
    return {
      name: t.name,
      title: t.title || ann.title || null,
      description: String(t.description || ''),
      required: Array.isArray(schema.required) ? schema.required : [],
      properties: schema.properties ? Object.keys(schema.properties) : [],
      additionalProperties: schema.additionalProperties,
      annotations: { readOnlyHint: ann.readOnlyHint, destructiveHint: ann.destructiveHint, openWorldHint: ann.openWorldHint },
    };
  });
}

function errorDetail(res) {
  if (res.error) return res.error;
  if (res.body?.error) return res.body.error;
  return (res.raw || '').slice(0, 240) || `HTTP ${res.status}`;
}

async function probeServer(item) {
  const s = item.server || item;
  const remotes = (s.remotes || []).filter((r) => r.type === 'streamable-http' || r.type === 'http');
  const base = {
    name: s.name,
    version: s.version,
    description: s.description || '',
    repository: s.repository?.url || null,
    remotes: (s.remotes || []).map((r) => ({ type: r.type, url: r.url })),
    packages: (s.packages || []).map((p) => ({ registryType: p.registryType, identifier: p.identifier, version: p.version })),
    ...(item.extraTarget ? { extraTarget: true } : {}),
    probe: null,
  };
  if (remotes.length === 0) {
    base.probe = { status: 'local-package-only' };
    return base;
  }
  const url = remotes[0].url;
  const client = new HttpMcpClient(url, { timeoutMs: TIMEOUT_MS, pauseMs: 0, retries: 0, userAgent: 'mcp-sky-bench/0.1.0 (read-only conformance census)' });
  const params = (v) => ({ protocolVersion: v, capabilities: {}, clientInfo: { name: 'mcp-sky-bench', version: '0.1.0' } });
  let init = await client.rpc('initialize', params(DEFAULT_PROTOCOL_VERSION), { headerVersion: DEFAULT_PROTOCOL_VERSION });
  if ([401, 402, 403].includes(init.status)) {
    base.probe = { status: 'auth-or-payment-gated', httpStatus: init.status, ms: init.ms, finalUrl: init.finalUrl };
    return base;
  }
  let retriedWith = null;
  if (!init.ok || !init.body?.result) {
    const alt = advertisedVersions(init).filter((v) => v !== DEFAULT_PROTOCOL_VERSION).sort().at(-1);
    if (alt) {
      retriedWith = alt;
      init = await client.rpc('initialize', params(alt), { headerVersion: alt });
    }
  }
  if (!init.ok || !init.body?.result) {
    base.probe = {
      status: init.error ? 'network-error' : 'init-failed',
      httpStatus: init.status,
      ms: init.ms,
      finalUrl: init.finalUrl,
      ...(init.redirects?.length ? { redirects: init.redirects } : {}),
      ...(retriedWith ? { retriedWithProtocolVersion: retriedWith } : {}),
      contentType: init.contentType || null,
      error: errorDetail(init),
    };
    return base;
  }
  const result = init.body.result;
  client.protocolVersion = result.protocolVersion || retriedWith || DEFAULT_PROTOCOL_VERSION;
  await client.rpc('notifications/initialized', undefined, { notification: true });
  const tools = [];
  let listRes = null;
  let cursor;
  for (let page = 0; page < 20; page += 1) {
    listRes = await client.rpc('tools/list', cursor ? { cursor } : {});
    const r = listRes.body?.result;
    if (!r) break;
    tools.push(...(r.tools || []));
    cursor = r.nextCursor;
    if (!cursor) break;
  }
  const ok = Boolean(listRes?.body?.result);
  const summaries = summarizeTools(tools);
  const audit = ok ? auditTools(tools, { handshakeOk: true }) : null;
  base.probe = {
    status: ok ? 'ok' : ([401, 403].includes(listRes?.status) ? 'tools-auth-gated' : 'tools-list-failed'),
    url,
    finalUrl: client.finalUrl,
    httpStatus: init.status,
    initMs: init.ms,
    toolsMs: listRes?.ms ?? null,
    protocolVersion: result.protocolVersion || null,
    ...(retriedWith ? { retriedWithProtocolVersion: retriedWith } : {}),
    serverInfo: result.serverInfo || null,
    hasInstructions: Boolean(result.instructions),
    instructionsLength: (result.instructions || '').length,
    instructionsDirectiveHits: findDirectiveHits(result.instructions || ''),
    capabilities: result.capabilities || null,
    toolAudit: ok ? {
      count: tools.length,
      withReadOnlyHint: summaries.filter((t) => typeof t.annotations.readOnlyHint === 'boolean').length,
      withStrictAdditionalProps: summaries.filter((t) => t.additionalProperties === false).length,
      withDirectiveLanguage: new Set(audit.directiveHits.filter((h) => h.counted).map((h) => h.tool)).size,
      fullDescriptions: true,
      checks: audit.checks,
      counts: audit.counts,
      tools: summaries,
    } : null,
    directiveHits: ok ? audit.directiveHits : [],
    toolsError: ok ? null : errorDetail(listRes || {}),
  };
  return base;
}

// The maintainers' DE440 endpoint is not in the registry; it is probed as an extra target.
const extraTargets = [{
  extraTarget: true,
  server: {
    name: 'org.zodiacs/astrology-de440',
    version: '0.6.9+de440.3.0.0',
    description: 'Zodiacs hosted DE440 endpoint (engine 3.0.0).',
    repository: { url: 'https://github.com/zodiacs-org/site' },
    remotes: [{ type: 'streamable-http', url: 'https://zodiacs.org/mcp/de440' }],
  },
}];

const entries = loadEntries(readJson(SNAPSHOT_PATH));
const allTargets = [...entries, ...extraTargets];
const results = [];
const CONCURRENCY = 6;
for (let i = 0; i < allTargets.length; i += CONCURRENCY) {
  results.push(...await Promise.all(allTargets.slice(i, i + CONCURRENCY).map(probeServer)));
}

const summary = { auditedAt: new Date().toISOString(), registryCount: entries.length, extraTargets: extraTargets.length, byStatus: {} };
for (const r of results) {
  const st = r.probe?.status || 'unknown';
  summary.byStatus[st] = (summary.byStatus[st] || 0) + 1;
}

fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
fs.writeFileSync(OUT_PATH, `${JSON.stringify({ summary, servers: results }, null, 2)}\n`);
console.log('Census summary:', JSON.stringify(summary, null, 2));
for (const r of [...results].sort((a, b) => a.name.localeCompare(b.name))) {
  const p = r.probe || {};
  const ta = p.toolAudit;
  console.log(`  ${r.name} | ${p.status}${ta ? ` | ${ta.count} tools | P2=${ta.checks.P2_annotations} P4=${ta.checks.P4_strictSchemas} P5=${ta.checks.P5_noDirectives}` : ''}`);
}
