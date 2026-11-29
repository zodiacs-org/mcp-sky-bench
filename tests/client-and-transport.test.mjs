import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { HttpMcpClient, StdioMcpClient, extractToolPayload, parseMcpBody } from '../lib/mcp-client.mjs';

/** A tiny scripted JSON-RPC server on a free local port. */
async function fakeServer(handler) {
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    await handler(req, res, raw ? JSON.parse(raw) : null);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

const reply = (res, msg, status = 200, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(msg));
};

function standardMcp(req, res, msg) {
  if (msg.method === 'initialize') return reply(res, { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params.protocolVersion, serverInfo: { name: 'fake' }, capabilities: {} } });
  if (msg.id === undefined) { res.writeHead(202); return res.end(); }
  if (msg.method === 'tools/list') return reply(res, { jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo', inputSchema: { type: 'object', additionalProperties: false } }] } });
  return reply(res, { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"ok":true}' }] } });
}

test('F-S13: the SSE parser returns the message whose id matches and keeps the rest as notifications', () => {
  const body = [
    'event: message',
    'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}',
    '',
    'data: {"jsonrpc":"2.0","id":7,',
    'data: "result":{"ok":true}}',
    '',
    'data: {"jsonrpc":"2.0","id":8,"result":{"other":true}}',
    '',
  ].join('\n');
  const { message, notifications } = parseMcpBody(body, 7);
  assert.deepEqual(message.result, { ok: true });
  assert.equal(notifications.length, 2);
  assert.equal(parseMcpBody('{"jsonrpc":"2.0","id":3,"result":{}}', 3).message.id, 3);
});

test('F-S27: a crashed stdio child rejects at once with child-exited(code) and its stderr', async () => {
  const client = new StdioMcpClient(process.execPath, ['-e', 'process.stderr.write("engine missing\\n"); process.exit(3)'], { timeoutMs: 15000 });
  const t0 = Date.now();
  await assert.rejects(client.connect(), /child-exited\(3\)[\s\S]*engine missing/);
  assert.ok(Date.now() - t0 < 5000, 'no chain of timeouts');
  await client.close();
});

test('F-S12: redirects are followed by re-POSTing, and the final URL is recorded', async () => {
  const fake = await fakeServer((req, res, msg) => {
    if (req.url === '/old') { res.writeHead(307, { Location: '/mcp' }); return res.end(); }
    assert.equal(req.method, 'POST', 'redirect must not downgrade to GET');
    return standardMcp(req, res, msg);
  });
  try {
    const client = new HttpMcpClient(`${fake.base}/old`, { pauseMs: 0 });
    await client.connect();
    assert.equal(client.finalUrl, `${fake.base}/mcp`);
    assert.equal(client.tools.length, 1);
    assert.deepEqual(client.transcript[0].redirects.map((r) => r.status), [307]);
  } finally {
    await fake.close();
  }
});

test('F-N16: MCP-Protocol-Version is sent and initialize is retried once with the advertised version', async () => {
  const seen = [];
  const fake = await fakeServer((req, res, msg) => {
    seen.push({ method: msg.method, header: req.headers['mcp-protocol-version'], body: msg.params?.protocolVersion });
    if (msg.method === 'initialize' && msg.params.protocolVersion !== '2026-07-28') {
      return reply(res, { jsonrpc: '2.0', id: msg.id, error: { code: -32020, message: 'MCP header does not match request body', data: { supported: ['2026-07-28'] } } }, 400);
    }
    return standardMcp(req, res, msg);
  });
  try {
    const client = new HttpMcpClient(fake.base, { pauseMs: 0 });
    await client.connect();
    assert.equal(client.protocolVersion, '2026-07-28');
    assert.deepEqual(seen.filter((s) => s.method === 'initialize').map((s) => s.body), ['2025-03-26', '2026-07-28']);
    assert.equal(seen[0].header, '2025-03-26', 'header sent on initialize too');
    assert.equal(seen.find((s) => s.method === 'tools/list').header, '2026-07-28');
  } finally {
    await fake.close();
  }
});

test('F-07: HTTP 429 is retried once, and a persistent 429 surfaces as rate-limit, not a tool error', async () => {
  let calls = 0;
  let always429 = false;
  const fake = await fakeServer((req, res, msg) => {
    if (msg.method === 'tools/call') {
      calls += 1;
      if (always429 || calls === 1) return reply(res, { error: 'slow down' }, 429, { 'Retry-After': '0' });
    }
    return standardMcp(req, res, msg);
  });
  try {
    const client = new HttpMcpClient(fake.base, { pauseMs: 0, retryPauseMs: 10 });
    await client.connect();
    const ok = extractToolPayload(await client.callTool('echo', {}));
    assert.equal(ok.isError, false);
    assert.equal(client.transcript.filter((t) => t.tool === 'echo').length, 2, 'both attempts are in the transcript');
    always429 = true;
    const limited = extractToolPayload(await client.callTool('echo', {}));
    assert.equal(limited.errorKind, 'rate-limit');
  } finally {
    await fake.close();
  }
});
