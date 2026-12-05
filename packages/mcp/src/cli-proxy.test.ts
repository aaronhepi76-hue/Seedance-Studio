import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEmbeddedToolExecutor } from './embedded-executor.js';
import { createHttpProxyExecutor } from './http-proxy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_DIST_PATH = path.resolve(__dirname, '../dist/cli.js');

const SAMPLE_FOUNTAIN = `Title: Neon Rain
Credit: Written by
Author: Test Director

INT. ROOFTOP BAR - NIGHT

Rain streaks down glass windows. KAI (30s, leather jacket) studies a glowing map.

KAI
(quietly)
We move before midnight.
`;

describe('@seedance/mcp HTTP Proxy, Embedded Executor & Stdio CLI', () => {
  const recordedRequests: Array<{
    method: string;
    url: string;
    body: Record<string, unknown> | undefined;
  }> = [];
  let mockServer: http.Server;
  let mockBaseUrl: string;
  let tempDir: string;

  beforeAll(async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'seedance-mcp-test-'));
    mockServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body: Record<string, unknown> | undefined;
        if (raw.trim()) {
          body = JSON.parse(raw) as Record<string, unknown>;
        }
        recordedRequests.push({
          method: req.method ?? 'GET',
          url: req.url ?? '/',
          body,
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.method === 'POST' && req.url === '/api/projects') {
          res.end(JSON.stringify({ project: { id: 'proj_auto_1', title: body?.['title'] } }));
          return;
        }
        res.end(JSON.stringify({ ok: true, method: req.method, url: req.url, body }));
      });
    });
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const addr = mockServer.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind mock API');
    mockBaseUrl = `http://127.0.0.1:${addr.port}/`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('maps all 18 canonical tools cleanly to STUDIO_API_URL (including auto-creating project for parse_screenplay)', async () => {
    recordedRequests.length = 0;
    const proxy = createHttpProxyExecutor(mockBaseUrl);

    // 1. parse_screenplay WITHOUT projectId -> POST /api/projects then POST /api/projects/proj_auto_1/screenplay/parse
    const parsedAuto = (await proxy.executeTool('parse_screenplay', {
      content: SAMPLE_FOUNTAIN,
      filename: 'neon.fountain',
    })) as Record<string, unknown>;
    expect(parsedAuto['projectId']).toBe('proj_auto_1');
    expect(recordedRequests[0]?.method).toBe('POST');
    expect(recordedRequests[0]?.url).toBe('/api/projects');
    expect(recordedRequests[1]?.url).toBe('/api/projects/proj_auto_1/screenplay/parse');

    // 2..18: every remaining canonical tool
    await proxy.executeTool('parse_screenplay', { projectId: 'p 1', content: SAMPLE_FOUNTAIN });
    await proxy.executeTool('generate_shot_list', { projectId: 'p1', targetModel: 'seedance-2.5' });
    await proxy.executeTool('compile_seedance_prompt', { projectId: 'p1', shotId: 's1' });
    await proxy.executeTool('validate_seedance_shot', { projectId: 'p1', shotId: 's1' });
    await proxy.executeTool('list_workflows', { tag: 'seedance', model: '2.5' });
    await proxy.executeTool('run_workflow', { projectId: 'p1', workflowId: 'screenplay-breakdown', dryRun: true });
    await proxy.executeTool('register_workflow', { manifest: 'apiVersion: seedance-studio/v1' });
    await proxy.executeTool('generate_media', { projectId: 'p1', kind: 'image', providerId: 'local-deterministic', prompt: 'test' });
    await proxy.executeTool('get_media_job', { jobId: 'job/1' });
    await proxy.executeTool('list_media_providers', { kind: 'video' });
    await proxy.executeTool('get_timeline', { projectId: 'p1' });
    await proxy.executeTool('edit_timeline', { projectId: 'p1', operation: 'undo' });
    await proxy.executeTool('render_timeline', { projectId: 'p1', format: 'otio' });
    await proxy.executeTool('export_daw_project', { projectId: 'p1', format: 'dawproject' });
    await proxy.executeTool('sync_daw_connector', { projectId: 'p1', connectorId: 'c1', action: 'play' });
    await proxy.executeTool('update_mix_bus', { projectId: 'p1', trackId: 't1', volumeDb: -3 });
    await proxy.executeTool('get_project_state', { projectId: 'p1', includeAst: false });
    await proxy.executeTool('compose_chat_action', { projectId: 'p1', message: 'Check continuity' });

    const urls = recordedRequests.map((r) => `${r.method} ${r.url}`);
    expect(urls).toContain('POST /api/projects/p%201/screenplay/parse');
    expect(urls).toContain('POST /api/projects/p1/shots/generate');
    expect(urls).toContain('POST /api/projects/p1/shots/s1/compile');
    expect(urls).toContain('POST /api/projects/p1/shots/s1/validate');
    expect(urls).toContain('GET /api/workflows?tag=seedance&model=2.5');
    expect(urls).toContain('POST /api/projects/p1/workflows/screenplay-breakdown/run');
    expect(urls).toContain('POST /api/workflows');
    expect(urls).toContain('POST /api/projects/p1/media/generate');
    expect(urls).toContain('GET /api/media/jobs/job%2F1');
    expect(urls).toContain('GET /api/media/providers?kind=video');
    expect(urls).toContain('GET /api/projects/p1/timeline');
    expect(urls).toContain('POST /api/projects/p1/timeline/edit');
    expect(urls).toContain('POST /api/projects/p1/timeline/render');
    expect(urls).toContain('POST /api/projects/p1/daw/export');
    expect(urls).toContain('POST /api/projects/p1/daw/sync');
    expect(urls).toContain('POST /api/projects/p1/daw/mix');
    expect(urls).toContain('GET /api/projects/p1?includeAst=false');
    expect(urls).toContain('POST /api/projects/p1/chat');
  });

  it('executes full standalone pipeline in embedded executor with zero external server', async () => {
    const embedded = createEmbeddedToolExecutor({ outputDir: tempDir });

    const parsed = (await embedded.executeTool('parse_screenplay', {
      content: SAMPLE_FOUNTAIN,
      format: 'fountain',
    })) as { projectId: string; scenes: unknown[] };
    expect(parsed.projectId).toBeTruthy();
    expect(parsed.scenes.length).toBeGreaterThanOrEqual(1);

    const shotRes = (await embedded.executeTool('generate_shot_list', {
      projectId: parsed.projectId,
      targetModel: 'seedance-2.5',
    })) as { shots: Array<{ shotId: string }> };
    expect(shotRes.shots.length).toBeGreaterThanOrEqual(1);

    const firstShotId = shotRes.shots[0]!.shotId;
    const compiled = (await embedded.executeTool('compile_seedance_prompt', {
      projectId: parsed.projectId,
      shotId: firstShotId,
    })) as { compiledPrompt: string };
    expect(compiled.compiledPrompt.length).toBeGreaterThan(20);

    const validated = (await embedded.executeTool('validate_seedance_shot', {
      projectId: parsed.projectId,
      shotId: firstShotId,
    })) as { valid: boolean };
    expect(typeof validated.valid).toBe('boolean');

    const mediaJob = (await embedded.executeTool('generate_media', {
      projectId: parsed.projectId,
      shotId: firstShotId,
      kind: 'image',
      providerId: 'local-deterministic',
      prompt: 'Neon rooftop storyboard',
    })) as { status: string; asset?: { localPath?: string } };
    expect(mediaJob.status).toBe('completed');
    expect(mediaJob.asset?.localPath && existsSync(mediaJob.asset.localPath)).toBe(true);

    const edited = (await embedded.executeTool('edit_timeline', {
      projectId: parsed.projectId,
      operation: 'add_clip',
    })) as { appliedOperation: string };
    expect(edited.appliedOperation).toBe('auto_assemble_from_shots');

    const daw = (await embedded.executeTool('export_daw_project', {
      projectId: parsed.projectId,
      format: 'dawproject',
    })) as { outputPath: string; fileSizeBytes: number };
    expect(daw.fileSizeBytes).toBeGreaterThan(100);
    expect(existsSync(daw.outputPath)).toBe(true);
  });

  it('spawns dist/cli.js over stdio and emits strictly valid JSON-RPC 2.0 on stdout with zero garbage', async () => {
    expect(existsSync(CLI_DIST_PATH)).toBe(true);

    const child = spawn(process.execPath, [CLI_DIST_PATH], {
      env: { ...process.env, STUDIO_API_URL: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutLines: string[] = [];
    let buffer = '';

    const responsesPromise = new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
      const parsedResponses: Array<Record<string, unknown>> = [];
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        reject(new Error(`Timed out waiting for stdio MCP responses. Got: ${stdoutLines.join('\n')}`));
      }, 10_000);

      child.stdout.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        let idx: number;
        while ((idx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          stdoutLines.push(line);
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            parsedResponses.push(parsed);
            if (parsedResponses.length >= 3) {
              clearTimeout(timer);
              resolve(parsedResponses);
            }
          } catch (err) {
            clearTimeout(timer);
            reject(new Error(`Non-JSON line leaked to stdout: "${line}" (${String(err)})`));
          }
        }
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const messages = [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'stdio-test', version: '1.0.0' },
        },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'list_workflows', arguments: {} },
      },
    ];

    for (const msg of messages) {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    }

    const responses = await responsesPromise;
    child.kill('SIGTERM');

    expect(responses).toHaveLength(3);
    expect(responses[0]?.['jsonrpc']).toBe('2.0');
    expect(responses[0]?.['id']).toBe(1);
    expect(responses[1]?.['id']).toBe(2);
    const listResult = responses[1]?.['result'] as { tools?: unknown[] };
    expect(listResult.tools).toHaveLength(18);
    expect(responses[2]?.['id']).toBe(3);
  });

  it('M6-T3 regression: http-proxy forwards edit_timeline flat fields, update_mix_bus aliases, generate_shot_list targetModelProfile, and sync_daw_connector parity fields', async () => {
    const sent: Array<{ url: string; body?: Record<string, unknown> }> = [];
    const proxy = createHttpProxyExecutor('http://127.0.0.1:4173', {
      fetch: async (input, init) => {
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        sent.push({ url, body });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    await proxy.executeTool('generate_shot_list', {
      projectId: 'p1',
      targetModelProfile: 'seedance-2.0',
    });
    expect(sent[0]?.body?.['targetModel']).toBe('seedance-2.0');

    await proxy.executeTool('edit_timeline', {
      projectId: 'p1',
      op: 'add_marker',
      timeSec: 2.5,
      label: 'PROXY_MARKER',
    });
    expect(sent[1]?.body).toMatchObject({
      op: 'add_marker',
      timeSec: 2.5,
      label: 'PROXY_MARKER',
    });
    expect(sent[1]?.body?.['projectId']).toBeUndefined();

    await proxy.executeTool('update_mix_bus', {
      projectId: 'p1',
      track: 'dialogue',
      bus: 'dialogue',
      volumeDb: -3.5,
      pan: -0.15,
      enableMasterMix: false,
    });
    expect(sent[2]?.body).toMatchObject({
      trackId: 'dialogue',
      volumeDb: -3.5,
      pan: -0.15,
      enableMasterMix: false,
    });

    await proxy.executeTool('sync_daw_connector', {
      projectId: 'p1',
      connectorId: 'conn_osc',
      command: 'trackParam',
      trackIndex: 1,
      param: 'volume',
      value: 0.75,
      bpm: 124,
    });
    expect(sent[3]?.body).toMatchObject({
      connectorId: 'conn_osc',
      command: 'trackParam',
      trackIndex: 1,
      param: 'volume',
      value: 0.75,
      bpm: 124,
    });
  });
});
