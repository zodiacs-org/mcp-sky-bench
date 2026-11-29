/**
 * --url quick audit: connects to any Streamable HTTP MCP endpoint, runs the
 * P1 to P5 protocol checks from lib/protocol.mjs, and lists every tool's
 * schema strictness, annotations and directive hits. No adapter is needed and
 * no tool is called: only initialize, notifications/initialized and tools/list.
 */
import { HttpMcpClient } from './mcp-client.mjs';
import { PROTOCOL_CHECK_LABELS, auditTools } from './protocol.mjs';

export function validateAuditUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Not a URL: ${raw}`);
  }
  const local = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error(`Use an https:// endpoint (plain http:// is accepted only for localhost): ${raw}`);
  }
  return url.href;
}

export async function quickAudit(rawUrl, { timeoutMs = 15000 } = {}) {
  const url = validateAuditUrl(rawUrl);
  const client = new HttpMcpClient(url, { timeoutMs, pauseMs: 200 });
  const report = {
    kind: 'mcp-sky-bench.quick-audit.v1',
    url,
    startedAt: new Date().toISOString(),
    finalUrl: null,
    protocolVersion: null,
    serverInfo: null,
    instructionsLength: 0,
    connectError: null,
    toolCount: 0,
    checks: null,
    counts: null,
    tools: [],
    directiveHits: [],
    writeTools: [],
    calls: [],
  };
  try {
    await client.connect();
  } catch (err) {
    report.connectError = String(err?.message || err);
  }
  report.finalUrl = client.finalUrl;
  report.protocolVersion = client.protocolVersion;
  report.serverInfo = client.serverInfo;
  report.instructionsLength = (client.instructions || '').length;
  if (client.toolsListError) report.toolsListError = client.toolsListError;
  const audit = auditTools(client.tools, { handshakeOk: !report.connectError });
  report.toolCount = audit.toolCount;
  report.checks = audit.checks;
  report.counts = audit.counts;
  report.writeTools = audit.writeTools;
  report.directiveHits = audit.directiveHits;
  report.tools = client.tools.map((t) => {
    const ann = t.annotations || {};
    const schema = t.inputSchema || {};
    return {
      name: t.name,
      title: t.title || ann.title || null,
      readOnlyHint: ann.readOnlyHint ?? null,
      destructiveHint: ann.destructiveHint ?? null,
      openWorldHint: ann.openWorldHint ?? null,
      idempotentHint: ann.idempotentHint ?? null,
      additionalProperties: schema.additionalProperties ?? null,
      required: Array.isArray(schema.required) ? schema.required : [],
      properties: schema.properties ? Object.keys(schema.properties) : [],
      directiveHits: audit.directiveHits.filter((h) => h.tool === t.name).map(({ tool, ...h }) => h),
    };
  });
  report.calls = client.transcript.map(({ seq, method, httpStatus, ms, finalUrl, error }) => ({ seq, method, httpStatus, ms, finalUrl, ...(error ? { error } : {}) }));
  report.finishedAt = new Date().toISOString();
  return report;
}

const mark = (v) => (v === true ? 'yes' : v === false ? 'no' : '-');

export function formatQuickAudit(r) {
  const out = [];
  out.push(`MCP Sky-Bench quick audit: ${r.url}`);
  if (r.finalUrl && r.finalUrl !== r.url) out.push(`  final URL after redirects: ${r.finalUrl}`);
  if (r.connectError) out.push(`  connection: FAILED (${r.connectError})`);
  const info = r.serverInfo || {};
  out.push(`  server: ${info.name || '?'} ${info.version || ''}`.trimEnd() + (r.protocolVersion ? `, protocol ${r.protocolVersion}` : ''));
  out.push(`  tools: ${r.toolCount}${r.writeTools.length ? ` (not read-only: ${r.writeTools.join(', ')})` : ''}`);
  out.push('');
  out.push('Protocol checks');
  for (const [k, label] of Object.entries(PROTOCOL_CHECK_LABELS)) {
    out.push(`  ${r.checks?.[k] ? 'PASS' : 'FAIL'}  ${label}`);
  }
  if (r.tools.length) {
    out.push('');
    out.push('Tools (readOnly / destructive / openWorld / additionalProperties:false)');
    const width = Math.min(40, Math.max(...r.tools.map((t) => t.name.length)));
    for (const t of r.tools) {
      out.push(`  ${t.name.padEnd(width)}  ${mark(t.readOnlyHint)} / ${mark(t.destructiveHint)} / ${mark(t.openWorldHint)} / ${mark(t.additionalProperties === false)}  required: ${t.required.join(', ') || '(none)'}`);
    }
  }
  out.push('');
  if (r.directiveHits.length) {
    out.push('Directive phrases (P5), quoted so you can judge them');
    for (const h of r.directiveHits) {
      out.push(`  [${h.counted ? 'counted' : 'not counted'}] ${h.tool}: "${h.phrase}"${h.note ? ` (${h.note})` : ''}`);
    }
  } else {
    out.push('Directive phrases (P5): none found');
  }
  return out.join('\n');
}
