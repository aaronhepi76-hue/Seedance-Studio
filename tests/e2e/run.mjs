#!/usr/bin/env node
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserDriver } from './lib/browser-driver.mjs';
import { HttpClient } from './lib/http-client.mjs';
import { McpHttpClient } from './lib/mcp-client.mjs';
import { REPO_ROOT, startServer } from './lib/server-lifecycle.mjs';
import { TIER1_TESTS } from './tiers/tier1-feature-coverage.mjs';
import { TIER2_TESTS } from './tiers/tier2-boundary-cases.mjs';
import { TIER3_TESTS } from './tiers/tier3-pairwise-combinations.mjs';
import { TIER4_TESTS } from './tiers/tier4-real-world-scenarios.mjs';

export const ALL_TIERS = Object.freeze({
  1: TIER1_TESTS,
  2: TIER2_TESTS,
  3: TIER3_TESTS,
  4: TIER4_TESTS,
});

const TIER_TITLES = Object.freeze({
  1: 'Tier 1: Feature Coverage',
  2: 'Tier 2: Boundary & Corner Cases',
  3: 'Tier 3: Cross-Feature Pairwise Combinations',
  4: 'Tier 4: Real-World Application Scenarios',
});

function printHelp() {
  console.log(`Seedance Director Studio — Opaque-Box 4-Tier E2E Test Runner

Usage:
  node tests/e2e/run.mjs [options]

Options:
  --tier=1|2|3|4|all      Select tier(s) (comma-separated e.g. --tier=1,2; default: all)
  --list                  List matching tests without starting server (exit 0)
  --self-test             Run self-contained harness verification against ephemeral mock server
  --base-url=<url>        Run against an already-running server (implies --skip-server-spawn)
  --skip-server-spawn     Do not spawn packages/server (uses --base-url or http://127.0.0.1:4173)
  --filter=<substring>    Run only tests whose ID or name contains <substring> (case-insensitive)
  --verbose               Stream verbose diagnostics and child server logs
  --json                  Emit structured JSON summary to stdout
  --report=<path>         Write structured JSON report to <path>
  --help, -h              Show this help message

Exit codes:
  0  All executed tests passed (or --list / --help succeeded)
  1  One or more tests failed, or server failed to boot
  2  Invalid CLI arguments`);
}

export function parseCliArgs(argv) {
  const opts = {
    tiers: [1, 2, 3, 4],
    tierSpec: 'all',
    list: false,
    selfTest: false,
    baseUrl: null,
    skipServerSpawn: false,
    filter: null,
    verbose: false,
    json: false,
    report: null,
    help: false,
  };

  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--list') {
      opts.list = true;
    } else if (arg === '--self-test') {
      opts.selfTest = true;
    } else if (arg === '--skip-server-spawn') {
      opts.skipServerSpawn = true;
    } else if (arg === '--verbose') {
      opts.verbose = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg.startsWith('--tier=')) {
      const raw = arg.slice('--tier='.length).trim().toLowerCase();
      opts.tierSpec = raw;
      if (raw === 'all') {
        opts.tiers = [1, 2, 3, 4];
      } else {
        const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
        if (parts.length === 0) throw new Error(`Invalid --tier value: "${raw}"`);
        const nums = [];
        for (const p of parts) {
          if (!/^[1-4]$/.test(p)) {
            throw new Error(`Invalid tier "${p}" in --tier=${raw}. Allowed: 1, 2, 3, 4, all.`);
          }
          const n = Number(p);
          if (!nums.includes(n)) nums.push(n);
        }
        opts.tiers = nums.sort((a, b) => a - b);
      }
    } else if (arg.startsWith('--base-url=')) {
      const val = arg.slice('--base-url='.length).trim();
      if (!/^https?:\/\/.+/i.test(val)) {
        throw new Error(`Invalid --base-url value: "${val}"`);
      }
      opts.baseUrl = val;
      opts.skipServerSpawn = true;
    } else if (arg.startsWith('--filter=')) {
      opts.filter = arg.slice('--filter='.length).trim();
    } else if (arg.startsWith('--report=')) {
      const val = arg.slice('--report='.length).trim();
      if (!val) throw new Error('--report requires a non-empty file path');
      opts.report = val;
    } else {
      throw new Error(`Unknown CLI option: "${arg}"`);
    }
  }
  return opts;
}

export function selectTests(opts) {
  let tests = [];
  for (const tierNum of opts.tiers) {
    tests.push(...ALL_TIERS[tierNum]);
  }
  if (opts.filter) {
    const needle = opts.filter.toLowerCase();
    tests = tests.filter(
      (tc) =>
        tc.id.toLowerCase().includes(needle) ||
        tc.name.toLowerCase().includes(needle) ||
        tc.area.toLowerCase().includes(needle) ||
        tc.features.some((f) => f.toLowerCase().includes(needle))
    );
  }
  return tests;
}

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Argument error: ${err.message}`);
    process.exit(2);
  }

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  if (opts.selfTest) {
    const { runSelfTest } = await import('./self-test.mjs');
    const summary = await runSelfTest({ verbose: opts.verbose, json: opts.json });
    if (opts.report) {
      await fsp.mkdir(path.dirname(path.resolve(opts.report)), { recursive: true });
      await fsp.writeFile(opts.report, JSON.stringify(summary, null, 2));
    }
    process.exit(summary.ok ? 0 : 1);
  }

  const selected = selectTests(opts);

  if (opts.list) {
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            total: selected.length,
            tiers: opts.tiers.map((n) => ({
              tier: n,
              title: TIER_TITLES[n],
              count: selected.filter((x) => x.tier === n).length,
            })),
            tests: selected.map((tc) => ({
              tier: tc.tier,
              id: tc.id,
              area: tc.area,
              features: tc.features,
              name: tc.name,
            })),
          },
          null,
          2
        )
      );
    } else {
      for (const tierNum of opts.tiers) {
        const group = selected.filter((x) => x.tier === tierNum);
        if (group.length === 0) continue;
        console.log(`\n=== ${TIER_TITLES[tierNum]} (${group.length} tests) ===`);
        for (const tc of group) {
          console.log(`  [${tc.id}] (${tc.features.join(',')}) ${tc.name}`);
        }
      }
      console.log(`\nTotal discovered: ${selected.length} tests across tier(s) [${opts.tiers.join(', ')}]`);
    }
    process.exit(0);
  }

  if (selected.length === 0) {
    const errMsg = `No tests matched --tier=${opts.tierSpec}${opts.filter ? ` --filter=${opts.filter}` : ''}`;
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            error: errMsg,
            totals: { passed: 0, failed: 0, skipped: 0 },
            results: [],
          },
          null,
          2
        )
      );
    } else {
      console.error(errMsg);
    }
    process.exit(1);
  }

  const startMs = Date.now();
  let server = null;
  let browserDriver = null;
  let bootFailed = false;
  const results = [];

  try {
    server = await startServer({
      baseUrl: opts.baseUrl,
      skipServerSpawn: opts.skipServerSpawn,
      verbose: opts.verbose,
      repoRoot: REPO_ROOT,
    });

    const http = new HttpClient(server.baseUrl, { verbose: opts.verbose });
    const mcpHttp = new McpHttpClient(server.baseUrl);
    const getBrowser = async () => {
      if (!browserDriver) {
        browserDriver = new BrowserDriver();
      }
      return browserDriver;
    };

    const ctx = {
      baseUrl: server.baseUrl,
      http,
      mcpHttp,
      getBrowser,
      repoRoot: REPO_ROOT,
      verbose: opts.verbose,
      server,
    };

    if (!opts.json) {
      console.log(
        `Running ${selected.length} E2E test(s) against ${server.baseUrl} (${server.managed ? 'managed ephemeral server' : 'external server'})...`
      );
    }

    for (const tc of selected) {
      const t0 = Date.now();
      try {
        await tc.run(ctx);
        const durationMs = Date.now() - t0;
        results.push({ tier: tc.tier, id: tc.id, name: tc.name, status: 'passed', durationMs });
        if (!opts.json) {
          console.log(`  PASS [${tc.id}] ${tc.name} (${durationMs}ms)`);
        }
      } catch (err) {
        const durationMs = Date.now() - t0;
        const message = err?.stack || err?.message || String(err);
        results.push({ tier: tc.tier, id: tc.id, name: tc.name, status: 'failed', durationMs, error: message });
        if (!opts.json) {
          console.error(`  FAIL [${tc.id}] ${tc.name} (${durationMs}ms)\n       ${err?.message || String(err)}`);
          if (opts.verbose && err?.stack) {
            console.error(err.stack);
          }
        }
      }
    }
  } catch (bootErr) {
    bootFailed = true;
    const durationMs = Date.now() - startMs;
    const summary = {
      ok: false,
      tier: opts.tierSpec,
      durationMs,
      totals: { passed: 0, failed: 1, skipped: selected.length },
      bootError: bootErr?.message || String(bootErr),
      results,
    };
    if (opts.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.error(`FATAL: E2E harness failed to initialize server:\n${bootErr?.message || String(bootErr)}`);
    }
    if (opts.report) {
      await fsp.mkdir(path.dirname(path.resolve(opts.report)), { recursive: true });
      await fsp.writeFile(opts.report, JSON.stringify(summary, null, 2));
    }
  } finally {
    if (browserDriver) {
      await browserDriver.shutdown().catch(() => {});
    }
    if (server) {
      await server.stop().catch(() => {});
    }
  }

  if (bootFailed) {
    process.exit(1);
  }

  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.filter((r) => r.status === 'failed').length;
  const durationMs = Date.now() - startMs;
  const summary = {
    ok: failed === 0 && passed > 0,
    tier: opts.tierSpec,
    durationMs,
    totals: { passed, failed, skipped: 0 },
    results,
  };

  if (opts.report) {
    await fsp.mkdir(path.dirname(path.resolve(opts.report)), { recursive: true });
    await fsp.writeFile(opts.report, JSON.stringify(summary, null, 2));
  }

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`\nSummary: ${passed} passed, ${failed} failed (${results.length} total) in ${(durationMs / 1000).toFixed(2)}s`);
  }

  process.exit(summary.ok ? 0 : 1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
