import type { IncomingMessage, ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createSeedanceMcpServer } from './server.js';
import type { SeedanceToolExecutor, StatelessMcpHandlerOptions } from './types.js';

export type StatelessMcpHttpHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  parsedBody?: unknown
) => Promise<void>;

const REQUIRED_ACCEPT = 'application/json, text/event-stream';

function computeNormalizedAccept(rawAccept: string | string[] | undefined): string {
  const existing = Array.isArray(rawAccept)
    ? rawAccept.join(', ').trim()
    : (rawAccept ?? '').trim();

  if (!existing || existing === '*/*') {
    return REQUIRED_ACCEPT;
  }

  const lower = existing.toLowerCase();
  const hasJson = lower.includes('application/json');
  const hasSse = lower.includes('text/event-stream');

  if (hasJson && hasSse) {
    return existing;
  }

  const additions: string[] = [];
  if (!hasJson) additions.push('application/json');
  if (!hasSse) additions.push('text/event-stream');

  return `${existing}, ${additions.join(', ')}`;
}

/**
 * Ensures BOTH `req.headers.accept` AND `req.rawHeaders` include
 * `application/json` and `text/event-stream`, because `@hono/node-server`
 * (used internally by `@modelcontextprotocol/sdk`'s StreamableHTTPServerTransport)
 * reads `req.rawHeaders` rather than `req.headers`.
 */
export function normalizeAcceptHeader(req: IncomingMessage): string {
  // Backfill rawHeaders from headers when missing/empty (e.g. synthetic test requests)
  if (!Array.isArray(req.rawHeaders) || req.rawHeaders.length === 0) {
    const reconstructed: string[] = [];
    for (const [key, value] of Object.entries(req.headers ?? {})) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          reconstructed.push(key, item);
        }
      } else {
        reconstructed.push(key, String(value));
      }
    }
    req.rawHeaders = reconstructed;
  }

  // Gather any existing Accept values from both headers and rawHeaders
  const rawAcceptValues: string[] = [];
  for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i]?.toLowerCase() === 'accept') {
      const val = req.rawHeaders[i + 1];
      if (val) rawAcceptValues.push(val);
    }
  }

  const currentAccept =
    rawAcceptValues.length > 0 ? rawAcceptValues.join(', ') : req.headers.accept;
  const normalized = computeNormalizedAccept(currentAccept);

  req.headers.accept = normalized;

  // Replace first Accept pair in rawHeaders and drop duplicates; append if absent
  const nextRawHeaders: string[] = [];
  let wroteAccept = false;
  for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
    const key = req.rawHeaders[i]!;
    const val = req.rawHeaders[i + 1]!;
    if (key.toLowerCase() === 'accept') {
      if (!wroteAccept) {
        nextRawHeaders.push('Accept', normalized);
        wroteAccept = true;
      }
      continue;
    }
    nextRawHeaders.push(key, val);
  }
  if (!wroteAccept) {
    nextRawHeaders.push('Accept', normalized);
  }
  req.rawHeaders = nextRawHeaders;

  return normalized;
}

function writeJsonRpcError(
  res: ServerResponse,
  statusCode: number,
  code: number,
  message: string,
  extraHeaders?: Record<string, string>
): void {
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    error: { code, message },
    id: null,
  });
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload)),
    ...extraHeaders,
  });
  res.end(payload);
}

/**
 * Creates a stateless per-request Streamable HTTP MCP handler compatible with both
 * raw Node `http.createServer` and Fastify (`reply.hijack()` + `parsedBody`).
 *
 * Instantiates a fresh `McpServer` and `StreamableHTTPServerTransport` on every request
 * so concurrent callers never hit "Already connected" or transport reuse errors.
 */
export function createStatelessMcpHandler(
  executor: SeedanceToolExecutor,
  options?: StatelessMcpHandlerOptions
): StatelessMcpHttpHandler {
  return async (req: IncomingMessage, res: ServerResponse, parsedBody?: unknown): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'GET') {
      writeJsonRpcError(
        res,
        405,
        -32000,
        'Method not allowed: stateless MCP server does not support standalone GET SSE streams. Use POST /mcp.',
        { Allow: 'POST, DELETE' }
      );
      return;
    }

    if (method !== 'POST' && method !== 'DELETE') {
      writeJsonRpcError(
        res,
        405,
        -32000,
        `Method not allowed: ${method}. Use POST /mcp or DELETE /mcp.`,
        { Allow: 'POST, DELETE' }
      );
      return;
    }

    if (method === 'POST') {
      normalizeAcceptHeader(req);
    }

    const server = createSeedanceMcpServer(executor, options);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      void transport.close().catch(() => {});
      void server.close().catch(() => {});
    };

    res.once('close', cleanup);
    res.once('finish', cleanup);

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (err) {
      options?.onError?.(err);
      if (!res.headersSent) {
        const message = err instanceof Error ? err.message : 'Internal MCP server error';
        writeJsonRpcError(res, 500, -32603, message);
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      cleanup();
    }
  };
}
