#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startStudioServer } from './server.js';

export async function runServerCli(): Promise<void> {
  const started = await startStudioServer();
  process.stdout.write(
    `Seedance Director Studio server listening at ${started.address} (db: ${started.config.dbPath})\n`
  );

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await started.close();
    } finally {
      process.exit(0);
    }
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

function isDirectCliInvocation(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
}

if (isDirectCliInvocation()) {
  runServerCli().catch((err) => {
    const msg = err instanceof Error ? err.stack ?? err.message : String(err);
    process.stderr.write(`[seedance-server] Fatal startup error: ${msg}\n`);
    process.exit(1);
  });
}
