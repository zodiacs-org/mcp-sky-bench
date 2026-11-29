/**
 * Lightweight MCP JSON-RPC 2.0 client for Streamable HTTP (JSON and SSE
 * responses) and local stdio child processes.
 *
 * Every request is appended to `transcript` as
 *   { seq, method, tool, request, httpStatus, ms, finalUrl, rawResult, ... }
 * so a run can be archived and disputed call by call.
 *
 * HTTP: redirects are followed by re-POSTing (never downgraded to GET), the
 * MCP-Protocol-Version header is sent, initialize is retried once with a
 * version the server advertises, and HTTP 429 / 5xx / timeouts are retried once.
 * stdio: stderr is captured and a child that exits rejects every pending call
 * at once with child-exited(<code>) and the last stderr lines.
 */
import { spawn } from 'node:child_process';
import readline from 'node:readline';

export const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
export const CLIENT_INFO = { name: 'mcp-sky-bench', version: '0.1.0' };
const REDIRECT_STATUSES = new Set([301, 302, 307, 308]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Parses a Streamable HTTP response body (plain JSON, a JSON batch, or SSE).
 * Returns the JSON-RPC message whose id matches `requestId` and keeps every
 * other message (notifications, unrelated ids) in `notifications`.
 */
export function parseMcpBody(text, requestId) {
  const trimmed = (text || '').trim();
  const out = { message: null, notifications: [] };
  if (!trimmed) return out;
  const consider = (msg) => {
    if (!msg || typeof msg !== 'object') return;
    const isResponse = ('result' in msg || 'error' in msg) && (msg.jsonrpc === '2.0' || 'id' in msg);
    if (isResponse && out.message === null && (requestId === undefined || msg.id == null || String(msg.id) === String(requestId))) {
      out.message = msg;
    } else {
      out.notifications.push(msg);
    }
  };
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      (Array.isArray(parsed) ? parsed : [parsed]).forEach(consider);
      return out;
    } catch {
      // fall through to SSE parsing
    }
  }
  const events = trimmed.split(/\r?\n\r?\n/);
  for (const ev of events) {
    const data = ev.split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n')
      .trim();
    if (!data || data === '[DONE]') continue;
    try {
      consider(JSON.parse(data));
    } catch {
      // ignore non-JSON SSE payloads
    }
  }
  return out;
}

/** Versions a server says it supports, read from a rejected initialize. */
export function advertisedVersions(res) {
  const err = res?.body?.error;
  const found = [];
  const data = err?.data;
  for (const key of ['supported', 'supportedVersions', 'supportedProtocolVersions', 'versions']) {
    if (Array.isArray(data?.[key])) found.push(...data[key]);
  }
  if (typeof res?.body?.result?.protocolVersion === 'string') found.push(res.body.result.protocolVersion);
  const text = [err?.message, typeof data === 'string' ? data : JSON.stringify(data ?? ''), res?.raw?.slice(0, 2000)].join(' ');
  for (const m of text.matchAll(/\b(20\d{2}-\d{2}-\d{2})\b/g)) found.push(m[1]);
  return [...new Set(found.filter((v) => typeof v === 'string'))];
}

function initializeParams(protocolVersion) {
  return { protocolVersion, capabilities: {}, clientInfo: CLIENT_INFO };
}

class TranscriptMixin {
  record(entry) {
    const seq = this.transcript.length + 1;
    this.transcript.push({ seq, ...entry });
    return seq;
  }
}

export class HttpMcpClient extends TranscriptMixin {
  constructor(url, {
    timeoutMs = 15000,
    pauseMs = 250,
    retries = 1,
    retryPauseMs = 2500,
    maxRedirects = 3,
    protocolVersion = DEFAULT_PROTOCOL_VERSION,
    userAgent = 'mcp-sky-bench/0.1.0 (conformance harness; read-only)',
  } = {}) {
    super();
    this.url = url;
    this.requestedUrl = url;
    this.finalUrl = url;
    this.transport = 'streamable-http';
    this.timeoutMs = timeoutMs;
    this.pauseMs = pauseMs;
    this.retries = retries;
    this.retryPauseMs = retryPauseMs;
    this.maxRedirects = maxRedirects;
    this.requestedProtocolVersion = protocolVersion;
    this.protocolVersion = null;
    this.userAgent = userAgent;
    this.sessionId = null;
    this.nextId = 1;
    this.serverInfo = null;
    this.instructions = '';
    this.capabilities = null;
    this.tools = [];
    this.latenciesMs = [];
    this.transcript = [];
    this.calls = 0;
  }

  /** One HTTP exchange, following redirects by re-POSTing to Location. */
  async post(payload, { headerVersion } = {}) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'User-Agent': this.userAgent,
    };
    const version = headerVersion || this.protocolVersion;
    if (version) headers['MCP-Protocol-Version'] = version;
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const t0 = performance.now();
    let url = this.url;
    const redirects = [];
    try {
      for (let hop = 0; ; hop += 1) {
        const res = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: controller.signal,
          redirect: 'manual',
        });
        const location = res.headers.get('location');
        if (REDIRECT_STATUSES.has(res.status) && location && hop < this.maxRedirects) {
          await res.arrayBuffer().catch(() => {});
          const next = new URL(location, url).href;
          redirects.push({ status: res.status, from: url, to: next });
          if (res.status === 301 || res.status === 308) this.url = next;
          url = next;
          continue;
        }
        const text = await res.text();
        const ms = Math.round(performance.now() - t0);
        const sid = res.headers.get('mcp-session-id');
        if (sid) this.sessionId = sid;
        this.finalUrl = url;
        const { message, notifications } = parseMcpBody(text, payload.id);
        return {
          ok: res.ok,
          status: res.status,
          ms,
          body: message,
          notifications,
          raw: text,
          finalUrl: url,
          redirects,
          contentType: res.headers.get('content-type') || '',
          retryAfter: res.headers.get('retry-after'),
        };
      }
    } catch (err) {
      const ms = Math.round(performance.now() - t0);
      return { ok: false, status: 0, ms, error: err?.name === 'AbortError' ? 'timeout' : String(err?.message || err), finalUrl: url, redirects };
    } finally {
      clearTimeout(timer);
    }
  }

  async rpc(method, params = {}, { notification = false, retry = true, headerVersion } = {}) {
    if (this.pauseMs > 0 && this.calls > 0) await sleep(this.pauseMs);
    this.calls += 1;
    const id = notification ? undefined : this.nextId++;
    const payload = notification
      ? { jsonrpc: '2.0', method, ...(params ? { params } : {}) }
      : { jsonrpc: '2.0', id, method, params };
    let res;
    for (let attempt = 0; ; attempt += 1) {
      res = await this.post(payload, { headerVersion });
      this.record({
        method,
        ...(method === 'tools/call' ? { tool: params?.name } : {}),
        attempt: attempt + 1,
        request: payload,
        httpStatus: res.status,
        ms: res.ms,
        finalUrl: res.finalUrl,
        ...(res.redirects?.length ? { redirects: res.redirects } : {}),
        rawResult: res.body ?? null,
        ...(res.body ? {} : { rawText: typeof res.raw === 'string' ? res.raw.slice(0, 20000) : null }),
        ...(res.notifications?.length ? { notifications: res.notifications } : {}),
        ...(res.error ? { error: res.error } : {}),
      });
      const retryable = res.error === 'timeout' || res.status === 429 || res.status >= 500 || (res.status === 0 && Boolean(res.error));
      if (notification || !retry || !retryable || attempt >= this.retries) break;
      const after = Number(res.retryAfter);
      await sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 15000) : this.retryPauseMs);
    }
    if (!notification) this.latenciesMs.push(res.ms);
    res.transcriptLine = this.transcript.length;
    return res;
  }

  async connect() {
    let init = await this.rpc('initialize', initializeParams(this.requestedProtocolVersion), { headerVersion: this.requestedProtocolVersion });
    if (!init.ok || !init.body?.result) {
      const alternatives = advertisedVersions(init).filter((v) => v !== this.requestedProtocolVersion);
      if (alternatives.length) {
        const retryVersion = alternatives.sort().at(-1);
        init = await this.rpc('initialize', initializeParams(retryVersion), { headerVersion: retryVersion });
      }
    }
    if (!init.ok || !init.body?.result) {
      const detail = init.error || JSON.stringify(init.body?.error || (init.raw || '').slice(0, 180));
      throw new Error(`initialize failed (HTTP ${init.status}): ${detail}`);
    }
    const result = init.body.result;
    this.protocolVersion = result.protocolVersion || this.requestedProtocolVersion;
    this.serverInfo = result.serverInfo || {};
    this.instructions = result.instructions || '';
    this.capabilities = result.capabilities || null;
    await this.rpc('notifications/initialized', undefined, { notification: true }).catch(() => {});
    this.tools = [];
    let cursor;
    for (let page = 0; page < 20; page += 1) {
      const list = await this.rpc('tools/list', cursor ? { cursor } : {});
      const r = list.body?.result;
      if (!r) {
        if (page === 0) this.toolsListError = list.error || list.body?.error || `HTTP ${list.status}`;
        break;
      }
      this.tools.push(...(r.tools || []));
      cursor = r.nextCursor;
      if (!cursor) break;
    }
    return { serverInfo: this.serverInfo, tools: this.tools };
  }

  async callTool(name, args = {}) {
    return this.rpc('tools/call', { name, arguments: args });
  }

  async close() {}
}

export class StdioMcpClient extends TranscriptMixin {
  constructor(command, args = [], { timeoutMs = 15000, cwd, env, protocolVersion = DEFAULT_PROTOCOL_VERSION } = {}) {
    super();
    this.command = command;
    this.args = args;
    this.cwd = cwd;
    this.env = env;
    this.transport = 'stdio';
    this.timeoutMs = timeoutMs;
    this.requestedProtocolVersion = protocolVersion;
    this.protocolVersion = null;
    this.nextId = 1;
    this.pending = new Map();
    this.latenciesMs = [];
    this.serverInfo = null;
    this.instructions = '';
    this.capabilities = null;
    this.tools = [];
    this.transcript = [];
    this.stderrTail = [];
    this.exited = null;
    this.closing = false;
    this.fatalError = null;
  }

  stderrLines(n = 8) {
    return this.stderrTail.slice(-n).join('\n');
  }

  rejectAll(err) {
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
  }

  async connect() {
    this.proc = spawn(this.command, this.args, { stdio: ['pipe', 'pipe', 'pipe'], cwd: this.cwd, env: this.env });
    this.proc.stdin.on('error', () => {}); // EPIPE after exit is reported through 'exit'
    readline.createInterface({ input: this.proc.stderr }).on('line', (line) => {
      this.stderrTail.push(line);
      if (this.stderrTail.length > 50) this.stderrTail.shift();
    });
    this.proc.on('error', (err) => {
      this.exited = { code: null, error: String(err?.message || err) };
      this.fatalError = `child-error(${this.exited.error})`;
      this.rejectAll(new Error(this.fatalError));
    });
    this.proc.on('exit', (code, signal) => {
      this.exited = { code, signal };
      if (this.closing) return;
      const tail = this.stderrLines();
      this.fatalError = `child-exited(${code ?? signal})${tail ? `: ${tail}` : ''}`;
      this.rejectAll(new Error(this.fatalError));
    });
    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.id != null && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        p.resolve({ ok: true, status: 200, ms: Math.round(performance.now() - p.t0), body: msg, raw: line });
      }
    });

    let init = await this.rpc('initialize', initializeParams(this.requestedProtocolVersion));
    if (!init.body?.result) {
      const alternatives = advertisedVersions(init).filter((v) => v !== this.requestedProtocolVersion);
      if (alternatives.length) init = await this.rpc('initialize', initializeParams(alternatives.sort().at(-1)));
    }
    if (!init.body?.result) {
      throw new Error(`initialize failed: ${init.error || JSON.stringify(init.body?.error)}${this.stderrLines() ? ` | stderr: ${this.stderrLines()}` : ''}`);
    }
    const result = init.body.result;
    this.protocolVersion = result.protocolVersion || this.requestedProtocolVersion;
    this.serverInfo = result.serverInfo || {};
    this.instructions = result.instructions || '';
    this.capabilities = result.capabilities || null;
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const list = await this.rpc('tools/list', {});
    this.tools = list.body?.result?.tools || [];
    return { serverInfo: this.serverInfo, tools: this.tools };
  }

  rpc(method, params = {}) {
    if (this.exited && !this.closing) {
      return Promise.reject(new Error(this.fatalError || `child-exited(${this.exited.code})`));
    }
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0', id, method, params };
    const t0 = performance.now();
    const finish = (res) => {
      this.record({
        method,
        ...(method === 'tools/call' ? { tool: params?.name } : {}),
        request: payload,
        httpStatus: null,
        ms: res.ms,
        rawResult: res.body ?? null,
        ...(res.error ? { error: res.error } : {}),
      });
      this.latenciesMs.push(res.ms);
      res.transcriptLine = this.transcript.length;
      return res;
    };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(finish({ ok: false, status: 0, ms: this.timeoutMs, error: 'timeout' }));
      }, this.timeoutMs);
      this.pending.set(id, {
        t0,
        resolve: (res) => {
          clearTimeout(timer);
          resolve(finish(res));
        },
        reject: (err) => {
          clearTimeout(timer);
          this.record({ method, ...(method === 'tools/call' ? { tool: params?.name } : {}), request: payload, httpStatus: null, ms: Math.round(performance.now() - t0), rawResult: null, error: err.message });
          reject(err);
        },
      });
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  async callTool(name, args = {}) {
    return this.rpc('tools/call', { name, arguments: args });
  }

  async close() {
    this.closing = true;
    this.rl?.close();
    if (this.proc && !this.exited) {
      const done = new Promise((r) => this.proc.once('exit', r));
      this.proc.stdin.end();
      this.proc.kill();
      await Promise.race([done, sleep(2000)]);
    }
  }
}

/**
 * Normalizes one tools/call response. `errorKind` separates transport failures
 * (transport, timeout, rate-limit, http-5xx, http, empty) from typed rejections
 * by the server (rpc: a JSON-RPC error object; tool: result.isError true), so
 * the honesty judges never mistake a network problem for a refusal.
 */
export function extractToolPayload(res) {
  const base = { httpStatus: res?.status ?? null, transcriptLine: res?.transcriptLine ?? null };
  if (!res) return { ...base, isError: true, errorKind: 'transport', error: 'no-response' };
  if (res.error) {
    return { ...base, isError: true, errorKind: res.error === 'timeout' ? 'timeout' : 'transport', error: res.error };
  }
  const rawText = typeof res.raw === 'string' ? res.raw.slice(0, 2000) : '';
  if (!res.ok && (res.status === 429 || res.status >= 500)) {
    return { ...base, isError: true, errorKind: res.status === 429 ? 'rate-limit' : 'http-5xx', error: `http-${res.status}`, text: rawText };
  }
  if (res.body?.error) {
    return { ...base, isError: true, errorKind: 'rpc', rpcError: res.body.error, error: res.body.error.message || JSON.stringify(res.body.error) };
  }
  if (!res.ok) {
    return { ...base, isError: true, errorKind: 'http', error: `http-${res.status}`, text: rawText };
  }
  const result = res.body?.result;
  if (!result) return { ...base, isError: true, errorKind: 'empty', error: 'empty-result' };
  const isError = Boolean(result.isError);
  let text = '';
  if (Array.isArray(result.content)) {
    text = result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  }
  let parsed = result.structuredContent ?? null;
  if (!parsed && text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      const start = text.indexOf('{');
      if (start > 0) {
        try {
          parsed = JSON.parse(text.slice(start));
        } catch {
          parsed = null;
        }
      }
    }
  }
  return {
    ...base,
    isError,
    errorKind: isError ? 'tool' : null,
    ...(isError ? { error: text.slice(0, 2000) || 'tool error' } : {}),
    parsed,
    text,
    rawResult: result,
  };
}
