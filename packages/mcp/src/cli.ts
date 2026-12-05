#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createEmbeddedToolExecutor } from './embedded-executor.js';
import { createHttpProxyExecutor } from './http-proxy.js';
import { createSeedanceMcpServer } from './server.js';

function debugLog(message: string): void {
  if (process.env['SEEDANCE_MCP_DEBUG'] === '1') {
    process.stderr.write(`[seedance-mcp] ${message}\n`);
  }
}

export async function startStdioServer(): Promise<void> {
  const apiUrl = process.env['STUDIO_API_URL']?.trim();
  const executor = apiUrl
    ? createHttpProxyExecutor(apiUrl)
    : createEmbeddedToolExecutor();

  debugLog(
    apiUrl
      ? `Starting Seedance MCP stdio server (HTTP proxy -> ${apiUrl})`
      : 'Starting Seedance MCP stdio server (embedded standalone mode)'
  );

  const server = createSeedanceMcpServer(executor);
  const transport = new StdioServerTransport();

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try {
      await server.close();
    } catch {
      // ignore close errors on exit
    }
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());

  await server.connect(transport);
}

function isDirectCliInvocation(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const resolvedEntry = pathToFileURL(realpathSync(entry)).href;
    return import.meta.url === resolvedEntry;
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
}

if (isDirectCliInvocation()) {
  startStdioServer().catch((err) => {
    const msg = err instanceof Error ? err.stack ?? err.message : String(err);
    process.stderr.write(`[seedance-mcp] Fatal error: ${msg}\n`);
    process.exit(1);
  });
}
