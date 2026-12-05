import http, { type IncomingMessage } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createStatelessMcpHandler, normalizeAcceptHeader } from './http-handler.js';
import type { SeedanceToolExecutor } from './types.js';

describe('@seedance/mcp stateless Streamable HTTP handler', () => {
  let server: http.Server;
  let baseUrl: string;
  let preParsedServer: http.Server;
  let preParsedBaseUrl: string;

  const executor: SeedanceToolExecutor = {
    executeTool: async (name, args) => {
      // Simulate tiny async delay to verify concurrency isolation
      await new Promise((r) => setTimeout(r, 5));
      return { executed: name, args };
    },
  };

  beforeAll(async () => {
    const handler = createStatelessMcpHandler(executor);
    server = http.createServer((req, res) => {
      void handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test HTTP server');
    baseUrl = `http://127.0.0.1:${addr.port}/mcp`;

    // Second server simulating Fastify reply.hijack() passing pre-parsed JSON body
    const preParsedHandler = createStatelessMcpHandler(executor);
    preParsedServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsedBody: unknown = undefined;
        if (raw.trim().length > 0) {
          try {
            parsedBody = JSON.parse(raw);
          } catch {
            parsedBody = undefined;
          }
        }
        void preParsedHandler(req, res, parsedBody);
      });
    });
    await new Promise<void>((resolve) => preParsedServer.listen(0, '127.0.0.1', resolve));
    const addr2 = preParsedServer.address();
    if (!addr2 || typeof addr2 === 'string') throw new Error('Failed to bind pre-parsed HTTP server');
    preParsedBaseUrl = `http://127.0.0.1:${addr2.port}/mcp`;
  });

  afterAll(async () => {
    await Promise.all([
      new Promise<void>((resolve) => server.close(() => resolve())),
      new Promise<void>((resolve) => preParsedServer.close(() => resolve())),
    ]);
  });

  it('normalizeAcceptHeader mutates both headers.accept and rawHeaders (including empty backfill and dedupe)', () => {
    const req1 = {
      headers: { 'content-type': 'application/json' },
      rawHeaders: [],
    } as unknown as IncomingMessage;
    const norm1 = normalizeAcceptHeader(req1);
    expect(norm1).toContain('application/json');
    expect(norm1).toContain('text/event-stream');
    expect(req1.headers.accept).toBe(norm1);
    expect(req1.rawHeaders).toContain('Accept');
    expect(req1.rawHeaders).toContain(norm1);

    const req2 = {
      headers: { accept: 'application/json' },
      rawHeaders: ['accept', 'application/json', 'Accept', 'application/json'],
    } as unknown as IncomingMessage;
    const norm2 = normalizeAcceptHeader(req2);
    expect(norm2).toContain('application/json');
    expect(norm2).toContain('text/event-stream');
    const acceptKeyCount = req2.rawHeaders.filter(
      (v, idx) => idx % 2 === 0 && v.toLowerCase() === 'accept'
    ).length;
    expect(acceptKeyCount).toBe(1);
  });

  it('handles missing, */*, application/json, and text/event-stream Accept headers without 406', async () => {
    const acceptVariants: Array<string | undefined> = [
      undefined,
      '*/*',
      'application/json',
      'text/event-stream',
      'application/json, text/event-stream',
    ];

    for (let i = 0; i < acceptVariants.length; i++) {
      const accept = acceptVariants[i];
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id: i + 1,
        method: 'tools/list',
        params: {},
      });

      const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const url = new URL(baseUrl);
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(payload)),
        };
        if (accept !== undefined) {
          headers['Accept'] = accept;
        }
        const req = http.request(
          {
            hostname: url.hostname,
            port: url.port,
            path: url.pathname,
            method: 'POST',
            headers,
          },
          (resp) => {
            const chunks: Buffer[] = [];
            resp.on('data', (c: Buffer) => chunks.push(c));
            resp.on('end', () =>
              resolve({ status: resp.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
            );
          }
        );
        req.on('error', reject);
        req.write(payload);
        req.end();
      });

      expect(res.status).toBe(200);
      const json = JSON.parse(res.body) as { id: number; result?: { tools?: unknown[] } };
      expect(json.id).toBe(i + 1);
      expect(json.result?.tools).toHaveLength(18);
    }
  });

  it('handles 15 concurrent POST /mcp requests with zero Already connected or 406 errors', async () => {
    const requests = Array.from({ length: 15 }, (_, idx) => {
      const id = idx + 100;
      const rpc =
        idx % 3 === 0
          ? {
              jsonrpc: '2.0',
              id,
              method: 'initialize',
              params: {
                protocolVersion: '2025-03-26',
                capabilities: {},
                clientInfo: { name: `client-${idx}`, version: '1.0.0' },
              },
            }
          : idx % 3 === 1
            ? {
                jsonrpc: '2.0',
                id,
                method: 'tools/call',
                params: {
                  name: 'list_workflows',
                  arguments: { tag: `tag-${idx}` },
                },
              }
            : {
                jsonrpc: '2.0',
                id,
                method: 'prompts/list',
                params: {},
              };

      return fetch(baseUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: idx % 2 === 0 ? '*/*' : 'application/json',
        },
        body: JSON.stringify(rpc),
      }).then(async (r) => ({
        status: r.status,
        expectedId: id,
        body: (await r.json()) as { id: number; result?: unknown; error?: unknown },
      }));
    });

    const results = await Promise.all(requests);
    for (const r of results) {
      expect(r.status).toBe(200);
      expect(r.body.error).toBeUndefined();
      expect(r.body.id).toBe(r.expectedId);
      expect(r.body.result).toBeDefined();
    }
  });

  it('returns immediate 405 on GET and PUT, 200 on DELETE, 202 on notification, and works with pre-parsed body', async () => {
    const getRes = await fetch(baseUrl, { method: 'GET' });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toContain('POST');

    const putRes = await fetch(baseUrl, { method: 'PUT' });
    expect(putRes.status).toBe(405);

    const delRes = await fetch(baseUrl, { method: 'DELETE' });
    expect(delRes.status).toBe(200);

    const notifRes = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notifRes.status).toBe(202);

    // Pre-parsed body path (Fastify hijack simulation)
    const preRes = await fetch(preParsedBaseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: '*/*' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 777,
        method: 'tools/call',
        params: { name: 'list_media_providers', arguments: { kind: 'video' } },
      }),
    });
    expect(preRes.status).toBe(200);
    const preJson = (await preRes.json()) as {
      id: number;
      result?: { content?: Array<{ text?: string }> };
    };
    expect(preJson.id).toBe(777);
    expect(preJson.result?.content?.[0]?.text).toContain('list_media_providers');
  });

  it('M6-T3 regression: stateless HTTP /mcp accepts update_mix_bus track/bus aliases and sync_daw_connector command parity', async () => {
    const mixRes = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 801,
        method: 'tools/call',
        params: {
          name: 'update_mix_bus',
          arguments: {
            projectId: 'proj_http_1',
            track: 'dialogue',
            bus: 'dialogue',
            volumeDb: -3.5,
            pan: -0.15,
            muted: false,
          },
        },
      }),
    });
    expect(mixRes.status).toBe(200);
    const mixBody = (await mixRes.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    expect(mixBody.result?.isError).not.toBe(true);
    expect(mixBody.result?.content?.[0]?.text).toContain('-3.5');

    const syncRes = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: '*/*' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 802,
        method: 'tools/call',
        params: {
          name: 'sync_daw_connector',
          arguments: {
            projectId: 'proj_http_1',
            connectorId: 'conn_osc_1',
            command: 'trackParam',
            trackIndex: 1,
            param: 'volume',
            value: 0.75,
          },
        },
      }),
    });
    expect(syncRes.status).toBe(200);
    const syncBody = (await syncRes.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    expect(syncBody.result?.isError).not.toBe(true);
    expect(syncBody.result?.content?.[0]?.text).toContain('trackParam');

    // Wave 1 regression: reject out-of-range buses, empty buses, volumeDb > 12, and standalone useDawMixdown
    const invalidPayloads = [
      { projectId: 'proj_http_1', buses: { music: { volumeDb: 999, pan: -5 } } },
      { projectId: 'proj_http_1', buses: {} },
      { projectId: 'proj_http_1', buses: [] },
      { projectId: 'proj_http_1', trackId: 'dialogue', volumeDb: 18 },
      { projectId: 'proj_http_1', useDawMixdown: true },
    ];
    for (let i = 0; i < invalidPayloads.length; i++) {
      const badRes = await fetch(baseUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 810 + i,
          method: 'tools/call',
          params: {
            name: 'update_mix_bus',
            arguments: invalidPayloads[i],
          },
        }),
      });
      expect(badRes.status).toBe(200);
      const badBody = (await badRes.json()) as {
        error?: { code?: number; message?: string };
        result?: { isError?: boolean };
      };
      expect(Boolean(badBody.error) || badBody.result?.isError === true).toBe(true);
    }
  });
});
