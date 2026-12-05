import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

const activeHandles = new Set();
let signalHandlersInstalled = false;

function installGlobalCleanup() {
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;

  const syncCleanup = () => {
    for (const handle of activeHandles) {
      try {
        if (handle.child && !handle.child.killed) {
          handle.child.kill('SIGKILL');
        }
      } catch {
        // Ignore already-dead process
      }
      if (handle.tempDir && !handle.keepDataDirOnStop) {
        try {
          fs.rmSync(handle.tempDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup
        }
      }
    }
    activeHandles.clear();
  };

  process.once('exit', syncCleanup);
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => {
      syncCleanup();
      process.exit(sig === 'SIGINT' ? 130 : 143);
    });
  }
}

/**
 * Allocate an available ephemeral TCP port on 127.0.0.1.
 * @returns {Promise<number>}
 */
export function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

/**
 * Resolve built packages/server entrypoint dynamically.
 * Priority: package.json bin -> dist/cli.js -> dist/server.js -> dist/index.js -> package.json main.
 * @param {string} [repoRoot]
 * @returns {string}
 */
export function resolveServerEntrypoint(repoRoot = REPO_ROOT) {
  const pkgDir = path.join(repoRoot, 'packages', 'server');
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  const candidates = [];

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
      candidates.push(
        path.join(pkgDir, 'dist', 'cli.js'),
        path.join(pkgDir, 'dist', 'server.js'),
        path.join(pkgDir, 'dist', 'index.js')
      );
      if (typeof pkg.main === 'string') {
        candidates.push(path.resolve(pkgDir, pkg.main));
      }
    } catch {
      // Fall through to standard dist paths
    }
  } else {
    candidates.push(
      path.join(pkgDir, 'dist', 'cli.js'),
      path.join(pkgDir, 'dist', 'server.js'),
      path.join(pkgDir, 'dist', 'index.js')
    );
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }

  throw new Error(
    `Built packages/server entrypoint not found (checked ${candidates.join(', ')}). Run 'pnpm -r build' first.`
  );
}

/**
 * Poll GET /api/health until HTTP 200 and status === "ok".
 */
export async function waitForHealth(baseUrl, { child = null, logLines = [], timeoutMs = 20_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const healthUrl = `${baseUrl.replace(/\/+$/, '')}/api/health`;
  let lastErr = 'no response yet';

  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      const tail = logLines.slice(-40).join('\n');
      throw new Error(
        `Server exited prematurely with code ${child.exitCode} (signal ${child.signalCode}) before becoming healthy.\nRecent output:\n${tail}`
      );
    }

    try {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(2000) });
      if (res.status === 200) {
        const body = await res.json();
        if (body && body.status === 'ok') {
          return body;
        }
        lastErr = `HTTP 200 but unexpected health body: ${JSON.stringify(body)}`;
      } else {
        lastErr = `HTTP ${res.status}`;
      }
    } catch (err) {
      lastErr = err?.message ?? String(err);
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  const tail = logLines.slice(-40).join('\n');
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${healthUrl} (last error: ${lastErr}).\nRecent output:\n${tail}`
  );
}

/**
 * Spawn an isolated packages/server instance on an ephemeral port with isolated temp or caller-specified dataDir.
 * Used both as the main suite server and by restart-persistence tests (T2-F3, T3-09).
 */
export async function spawnIsolatedServer(opts = {}) {
  installGlobalCleanup();
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const entrypoint = opts.entrypoint ?? resolveServerEntrypoint(repoRoot);
  const port = opts.port ?? (await allocateFreePort());
  const ownTempDir = !opts.dataDir;
  const dataDir = opts.dataDir ?? (await fsp.mkdtemp(path.join(os.tmpdir(), 'seedance-e2e-')));
  const keepDataDirOnStop = opts.keepDataDirOnStop ?? !ownTempDir;
  const assetsDir = path.join(dataDir, 'assets');
  const sqlitePath = path.join(dataDir, 'studio.sqlite');
  await fsp.mkdir(assetsDir, { recursive: true });

  const env = {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    STUDIO_DATA_DIR: dataDir,
    SQLITE_PATH: sqlitePath,
    DB_PATH: sqlitePath,
    STORAGE_DIR: assetsDir,
    NODE_ENV: 'test',
    ...(opts.env ?? {}),
  };

  const logLines = [];
  const pushLog = (prefix, chunk) => {
    const lines = String(chunk).split(/\r?\n/);
    for (const line of lines) {
      if (!line) continue;
      const entry = `[server:${port} ${prefix}] ${line}`;
      logLines.push(entry);
      if (logLines.length > 200) logLines.shift();
      if (opts.verbose) {
        process.stderr.write(`${entry}\n`);
      }
    }
  };

  const child = spawn(process.execPath, [entrypoint], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stdout?.on('data', (d) => pushLog('out', d));
  child.stderr?.on('data', (d) => pushLog('err', d));

  const baseUrl = `http://127.0.0.1:${port}`;
  const handle = {
    baseUrl,
    port,
    managed: true,
    dataDir,
    sqlitePath,
    tempDir: ownTempDir ? dataDir : null,
    keepDataDirOnStop,
    child,
    logLines,
    health: null,
    async stop({ removeDataDir = !keepDataDirOnStop } = {}) {
      activeHandles.delete(handle);
      if (child.exitCode === null && !child.killed) {
        child.kill('SIGTERM');
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            try {
              if (child.exitCode === null) child.kill('SIGKILL');
            } catch {
              // ignore
            }
            resolve();
          }, 2500);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      if (removeDataDir && dataDir) {
        await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };

  activeHandles.add(handle);

  try {
    handle.health = await waitForHealth(baseUrl, {
      child,
      logLines,
      timeoutMs: opts.timeoutMs ?? 20_000,
    });
  } catch (err) {
    await handle.stop({ removeDataDir: ownTempDir });
    throw err;
  }

  return handle;
}

/**
 * Start or connect to the Studio server depending on CLI options.
 */
export async function startServer(opts = {}) {
  if (opts.baseUrl || opts.skipServerSpawn) {
    const baseUrl = (opts.baseUrl ?? 'http://127.0.0.1:4173').replace(/\/+$/, '');
    const health = await waitForHealth(baseUrl, { timeoutMs: opts.timeoutMs ?? 10_000 });
    return {
      baseUrl,
      managed: false,
      dataDir: null,
      sqlitePath: null,
      health,
      async stop() {},
    };
  }
  return spawnIsolatedServer(opts);
}
