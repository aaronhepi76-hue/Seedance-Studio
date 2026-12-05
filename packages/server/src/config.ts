import { mkdirSync } from 'node:fs';
import path from 'node:path';

export interface StudioServerOptions {
  host?: string;
  port?: number;
  dataDir?: string;
  dbPath?: string;
  workflowsDir?: string;
  studioDistDir?: string;
  workspaceRoot?: string;
  publicBaseUrl?: string;
  allowedWatchFolders?: string[];
  env?: NodeJS.ProcessEnv;
  logger?: boolean;
  /** Optional injectable fetch for outbound LLM calls (useful for deterministic testing). */
  llmFetchImpl?: typeof globalThis.fetch;
  /** Optional injectable fetch for outbound media provider calls. */
  mediaFetchImpl?: typeof globalThis.fetch;
}

export interface ResolvedStudioConfig {
  host: string;
  port: number;
  dataDir: string;
  dbPath: string;
  assetsDir: string;
  workflowsDir: string;
  studioDistDir: string;
  workspaceRoot: string;
  publicBaseUrl?: string;
  allowedWatchFolders: string[];
  env: NodeJS.ProcessEnv;
}

function findWorkspaceRoot(startDir: string): string {
  // Walk up at most 4 levels looking for pnpm-workspace.yaml or packages/
  let current = path.resolve(startDir);
  for (let i = 0; i < 4; i++) {
    const parent = path.dirname(current);
    if (path.basename(current) === 'server' && path.basename(parent) === 'packages') {
      return path.dirname(parent);
    }
    if (parent === current) break;
    current = parent;
  }
  return path.resolve(startDir);
}

export function resolveStudioConfig(options?: StudioServerOptions): ResolvedStudioConfig {
  const env = options?.env ?? process.env;
  const workspaceRoot = path.resolve(
    options?.workspaceRoot ?? env['STUDIO_WORKSPACE_ROOT'] ?? findWorkspaceRoot(process.cwd())
  );

  const host = options?.host ?? env['HOST'] ?? '127.0.0.1';
  const rawPort = options?.port ?? (env['PORT'] !== undefined ? Number(env['PORT']) : 4173);
  const port = Number.isFinite(rawPort) && rawPort >= 0 ? rawPort : 4173;

  const explicitDbPath = options?.dbPath ?? env['SQLITE_PATH'] ?? env['DB_PATH'];
  const explicitDataDir =
    options?.dataDir ?? env['STUDIO_DATA_DIR'] ?? env['DATA_DIR'] ?? env['STORAGE_DIR'];

  const dataDir = explicitDataDir
    ? path.resolve(explicitDataDir)
    : explicitDbPath && explicitDbPath !== ':memory:'
      ? path.dirname(path.resolve(explicitDbPath))
      : path.resolve(workspaceRoot, '.seedance-data');

  const dbPath = explicitDbPath
    ? explicitDbPath === ':memory:'
      ? ':memory:'
      : path.resolve(explicitDbPath)
    : path.join(dataDir, 'studio.sqlite');

  const assetsDir = path.join(dataDir, 'assets');
  const workflowsDir = path.resolve(
    options?.workflowsDir ?? env['WORKFLOWS_DIR'] ?? path.join(workspaceRoot, 'workflows')
  );
  const studioDistDir = path.resolve(
    options?.studioDistDir ?? env['STUDIO_DIST_DIR'] ?? path.join(workspaceRoot, 'apps', 'studio', 'dist')
  );
  const publicBaseUrl = options?.publicBaseUrl ?? env['STUDIO_PUBLIC_URL'] ?? undefined;
  const envWatchFolders = (env['ALLOWED_WATCH_FOLDERS'] ?? '')
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => path.resolve(entry));
  const optWatchFolders = (options?.allowedWatchFolders ?? [])
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => path.resolve(entry));
  const defaultWatchFolderRoot = path.join(dataDir, 'watch-folders');
  const allowedWatchFolders = Array.from(
    new Set([defaultWatchFolderRoot, ...envWatchFolders, ...optWatchFolders])
  );

  if (dbPath !== ':memory:') {
    mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  mkdirSync(assetsDir, { recursive: true });
  mkdirSync(defaultWatchFolderRoot, { recursive: true });

  return {
    host,
    port,
    dataDir,
    dbPath,
    assetsDir,
    workflowsDir,
    studioDistDir,
    workspaceRoot,
    publicBaseUrl,
    allowedWatchFolders,
    env,
  };
}
