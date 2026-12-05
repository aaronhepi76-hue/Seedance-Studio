import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { REPO_ROOT } from './server-lifecycle.mjs';

const activeStdioClients = new Set();
let exitHookAdded = false;

function ensureExitHook() {
  if (exitHookAdded) return;
  exitHookAdded = true;
  process.once('exit', () => {
    for (const c of activeStdioClients) {
      try {
        if (c.child && !c.child.killed) c.child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    activeStdioClients.clear();
  });
}

/**
 * Resolve built MCP stdio CLI entrypoint.
 * Priority: packages/mcp/dist/cli.js -> packages/mcp/bin/seedance-studio-mcp.js -> package.json bin/main.
 */
export function resolveMcpCliPath(repoRoot = REPO_ROOT) {
  const pkgDir = path.join(repoRoot, 'packages', 'mcp');
  const candidates = [
    path.join(pkgDir, 'dist', 'cli.js'),
    path.join(pkgDir, 'bin', 'seedance-studio-mcp.js'),
  ];
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  if (fs.existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
      if (typeof pkg.bin === 'string') {
        candidates.push(path.resolve(pkgDir, pkg.bin));
      } else if (pkg.bin && typeof pkg.bin === 'object') {
        for (const rel of Object.values(pkg.bin)) {
          if (typeof rel === 'string') candidates.push(path.resolve(pkgDir, rel));
        }
      }
      if (typeof pkg.main === 'string') {
        candidates.push(path.resolve(pkgDir, pkg.main));
      }
    } catch {
      // ignore malformed package.json
    }
  }

  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  throw new Error(
    `Built packages/mcp stdio entrypoint not found (checked ${candidates.join(', ')}). Run 'pnpm -r build' first.`
  );
}

/**
 * Newline-delimited JSON-RPC 2.0 client over stdio (matching @modelcontextprotocol/sdk StdioServerTransport).
 */
export class McpStdioClient {
  constructor(opts = {}) {
    ensureExitHook();
    this.baseUrl = opts.baseUrl ?? 'http://127.0.0.1:4173';
    this.repoRoot = opts.repoRoot ?? REPO_ROOT;
    this.command = opts.command ?? process.execPath;
    this.args = opts.args ?? null;
    this.env = opts.env ?? {};
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.child = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.stderrLines = [];
    this.notifications = [];
  }

  start() {
    if (this.child) return;
    const args = this.args ?? [resolveMcpCliPath(this.repoRoot)];
    this.child = spawn(this.command, args, {
      cwd: this.repoRoot,
      env: {
        ...process.env,
        STUDIO_API_URL: this.baseUrl,
        ...this.env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    activeStdioClients.add(this);

    const child = this.child;
    child.stdin?.on('error', () => {});

    child.stderr?.on('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (line) {
          this.stderrLines.push(line);
          if (this.stderrLines.length > 100) this.stderrLines.shift();
        }
      }
    });

    this.rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        // Ignore non-JSON log noise on stdout if any, or keep stderr diagnostics
        return;
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, timer } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(timer);
        resolve(msg);
      } else if (!msg.id && msg.method) {
        this.notifications.push(msg);
      }
    });

    const failAllPending = (err) => {
      activeStdioClients.delete(this);
      if (this.child === child) this.child = null;
      try {
        this.rl?.close();
      } catch {
        // ignore
      }
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      this.pending.clear();
    };

    child.on('error', (err) => {
      failAllPending(
        new Error(
          `MCP stdio process error (${err?.message || err}). Stderr:\n${this.stderrLines.slice(-20).join('\n')}`
        )
      );
    });

    child.on('exit', (code, signal) => {
      failAllPending(
        new Error(
          `MCP stdio process exited (code=${code}, signal=${signal}) while request was pending. Stderr:\n${this.stderrLines.slice(-20).join('\n')}`
        )
      );
    });
  }

  request(method, params = {}, opts = {}) {
    this.start();
    const id = this.nextId++;
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    const payload = { jsonrpc: '2.0', id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `MCP stdio request "${method}" (id=${id}) timed out after ${timeoutMs}ms. Stderr:\n${this.stderrLines.slice(-20).join('\n')}`
          )
        );
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  notify(method, params = {}) {
    this.start();
    const payload = { jsonrpc: '2.0', method, params };
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async initialize(protocolVersion = '2024-11-05') {
    const res = await this.request('initialize', {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'seedance-e2e', version: '1.0.0' },
    });
    assert.ok(!res.error, `MCP stdio initialize failed: ${JSON.stringify(res.error)}`);
    this.notify('notifications/initialized', {});
    return res.result;
  }

  async listTools() {
    const res = await this.request('tools/list', {});
    assert.ok(!res.error, `MCP stdio tools/list failed: ${JSON.stringify(res.error)}`);
    return res.result?.tools ?? [];
  }

  async listResources() {
    const res = await this.request('resources/list', {});
    return res.error ? { error: res.error, resources: [] } : { resources: res.result?.resources ?? [] };
  }

  async listPrompts() {
    const res = await this.request('prompts/list', {});
    return res.error ? { error: res.error, prompts: [] } : { prompts: res.result?.prompts ?? [] };
  }

  async callTool(name, args = {}) {
    return this.request('tools/call', { name, arguments: args });
  }

  async close() {
    if (!this.child) return;
    const child = this.child;
    this.child = null;
    activeStdioClients.delete(this);
    try {
      this.rl?.close();
    } catch {
      // ignore
    }
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    if (child.exitCode === null) {
      await new Promise((resolve) => {
        const t1 = setTimeout(() => {
          try {
            if (child.exitCode === null) child.kill('SIGTERM');
          } catch {
            // ignore
          }
          const t2 = setTimeout(() => {
            try {
              if (child.exitCode === null) child.kill('SIGKILL');
            } catch {
              // ignore
            }
            resolve();
          }, 1000);
          child.once('exit', () => {
            clearTimeout(t2);
            resolve();
          });
        }, 400);
        child.once('exit', () => {
          clearTimeout(t1);
          resolve();
        });
      });
    }
  }
}

/**
 * Stateless Streamable HTTP MCP client (POST /mcp).
 * Handles both application/json and text/event-stream responses, and supports
 * explicit Accept header modes (true | false | 'wildcard' | 'json-only').
 */
export class McpHttpClient {
  constructor(baseUrl, opts = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.endpoint = `${this.baseUrl}/mcp`;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.nextId = 1;
  }

  buildHeaders(withAcceptHeader = true, extraHeaders = {}) {
    const headers = { 'content-type': 'application/json', ...extraHeaders };
    if (withAcceptHeader === true) {
      headers.accept = 'application/json, text/event-stream';
    } else if (withAcceptHeader === 'wildcard') {
      headers.accept = '*/*';
    } else if (withAcceptHeader === 'json-only') {
      headers.accept = 'application/json';
    } else if (withAcceptHeader === false) {
      // Intentionally omit Accept header to test server normalization middleware
      delete headers.accept;
      delete headers.Accept;
    }
    return headers;
  }

  async postRaw(rawBody, { withAcceptHeader = true, extraHeaders = {}, timeoutMs } = {}) {
    const limit = timeoutMs ?? this.timeoutMs;
    const headers = this.buildHeaders(withAcceptHeader, extraHeaders);

    if (withAcceptHeader === false) {
      // Use node:http/https directly because Node 22 fetch() (undici) auto-injects "accept: */*"
      return this._postRawNodeHttp(rawBody, headers, limit);
    }

    const res = await fetch(this.endpoint, {
      method: 'POST',
      headers,
      body: rawBody,
      signal: AbortSignal.timeout(limit),
    });
    const text = await res.text();
    const contentType = res.headers.get('content-type') ?? '';
    return {
      status: res.status,
      ok: res.ok,
      contentType,
      text,
      messages: parseMcpHttpBody(text, contentType),
    };
  }

  _postRawNodeHttp(rawBody, headers, timeoutMs) {
    return new Promise((resolve, reject) => {
      const target = new URL(this.endpoint);
      const transport = target.protocol === 'https:' ? https : http;
      const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
      const reqHeaders = { ...headers, 'content-length': bodyBuf.length };
      delete reqHeaders.accept;
      delete reqHeaders.Accept;

      const req = transport.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || (target.protocol === 'https:' ? 443 : 80),
          path: `${target.pathname}${target.search}`,
          method: 'POST',
          headers: reqHeaders,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            const contentType = String(res.headers['content-type'] ?? '');
            const status = res.statusCode ?? 0;
            resolve({
              status,
              ok: status >= 200 && status < 300,
              contentType,
              text,
              messages: parseMcpHttpBody(text, contentType),
            });
          });
          res.on('error', reject);
        }
      );

      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`MCP HTTP POST ${this.endpoint} timed out after ${timeoutMs}ms`));
      });
      req.on('error', reject);
      req.end(bodyBuf);
    });
  }

  async rpc(method, params = {}, opts = {}) {
    const id = opts.id ?? this.nextId++;
    const payload = { jsonrpc: '2.0', id, method, params };
    const raw = await this.postRaw(JSON.stringify(payload), opts);
    const matched =
      raw.messages.find((m) => m && m.id === id) ??
      raw.messages.find((m) => m && ('result' in m || 'error' in m)) ??
      null;
    return {
      ...raw,
      id,
      message: matched,
      result: matched?.result,
      error: matched?.error,
    };
  }

  initialize(opts = {}) {
    return this.rpc(
      'initialize',
      {
        protocolVersion: opts.protocolVersion ?? '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'seedance-e2e-http', version: '1.0.0' },
      },
      opts
    );
  }

  listTools(opts = {}) {
    return this.rpc('tools/list', {}, opts);
  }

  callTool(name, args = {}, opts = {}) {
    return this.rpc('tools/call', { name, arguments: args }, opts);
  }

  /**
   * Executes multiple JSON-RPC calls concurrently via Promise.all.
   * Each item: { method, params?, withAcceptHeader?, extraHeaders? }
   */
  async runConcurrentBatch(calls, defaults = {}) {
    return Promise.all(
      calls.map((c) => {
        const id = c.id ?? this.nextId++;
        return this.rpc(c.method, c.params ?? {}, {
          id,
          withAcceptHeader: c.withAcceptHeader ?? defaults.withAcceptHeader ?? true,
          extraHeaders: c.extraHeaders ?? defaults.extraHeaders,
          timeoutMs: c.timeoutMs ?? defaults.timeoutMs,
        });
      })
    );
  }
}

export function parseMcpHttpBody(text, contentType = '') {
  const ct = String(contentType).toLowerCase();
  const trimmed = text.trim();
  if (!trimmed) return [];

  if (ct.includes('text/event-stream') || trimmed.startsWith('event:') || trimmed.startsWith('data:')) {
    const messages = [];
    const normalized = text.replace(/\r\n/g, '\n');
    const frames = normalized.split('\n\n');
    for (const frame of frames) {
      const dataLines = frame
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart());
      if (dataLines.length === 0) continue;
      const joined = dataLines.join('\n').trim();
      if (!joined || joined === '[DONE]') continue;
      try {
        messages.push(JSON.parse(joined));
      } catch {
        // Ignore non-JSON SSE control frames
      }
    }
    return messages;
  }

  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

/**
 * Helper to extract parsed JSON or plain text from an MCP CallToolResult.
 */
export function extractMcpToolPayload(rpcResponse) {
  const result = rpcResponse?.result ?? rpcResponse;
  const content = Array.isArray(result?.content) ? result.content : [];
  const textParts = content.filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text);
  const fullText = textParts.join('\n');
  let parsed = null;
  if (fullText.trim().startsWith('{') || fullText.trim().startsWith('[')) {
    try {
      parsed = JSON.parse(fullText);
    } catch {
      parsed = null;
    }
  }
  return {
    isError: Boolean(result?.isError || rpcResponse?.error),
    text: fullText,
    json: parsed ?? result?.structuredContent ?? null,
    raw: result,
  };
}
