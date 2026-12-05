import dgram from 'node:dgram';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createDefaultWorkflowRegistry,
  DAWPresetSchema,
  DAWTransportTypeSchema,
  type WorkflowDefinition,
} from '@seedance/core';
import { decodeOscPacket, encodeStoryboardPng, synthesizeAudioStemWav } from '@seedance/media';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { startStudioServer, type StartedStudioServer } from './server.js';
import { assertContainedInDir, sanitizeFilename } from './services/asset-storage.js';
import { hydrateWorkflowRegistry } from './services/workflow-loader.js';

function rawHttpGet(
  port: number,
  rawPath: string
): Promise<{ statusCode: number; contentType: string; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: rawPath }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode ?? 0,
          contentType: String(res.headers['content-type'] ?? ''),
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
  });
}

const SAMPLE_FOUNTAIN = `Title: Orbital Drift
Credit: Written by
Author: Seedance Studio

INT. AIRLOCK BAY - NIGHT

Blue emergency strobes pulse across steel bulkheads. ELENA (34, flight suit) secures her helmet.

ELENA
(into comms)
Pressure is holding. Open the outer hatch.

EXT. ORBITAL STATION - CONTINUOUS

Earth's horizon glows beneath the station truss.
`;

const SAMPLE_FDX = `<?xml version="1.0" encoding="UTF-8"?>
<FinalDraft DocumentType="Script" Template="No" Version="5">
  <Content>
    <Paragraph Type="Scene Heading"><Text>INT. BRIDGE - NIGHT</Text></Paragraph>
    <Paragraph Type="Action"><Text>Consoles flicker with amber telemetry.</Text></Paragraph>
    <Paragraph Type="Character"><Text>CAPTAIN</Text></Paragraph>
    <Paragraph Type="Dialogue"><Text>Hold steady.</Text></Paragraph>
  </Content>
</FinalDraft>`;

describe('@seedance/server Full Integration Suite (REST, SQLite Restart, Range, FFmpeg, DAW/OSC, SSE, /mcp)', () => {
  let tempDir: string;
  let workflowsDir: string;
  let started: StartedStudioServer;
  let baseUrl: string;

  beforeAll(async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'seedance-server-int-'));
    workflowsDir = path.join(tempDir, 'workflows');
    mkdtempSync(path.join(tempDir, 'probe-'));
    // Write a disk workflow manifest to verify auto-discovery from workflowsDir!
    const { mkdirSync } = await import('node:fs');
    mkdirSync(workflowsDir, { recursive: true });
    writeFileSync(
      path.join(workflowsDir, 'disk-discovered.sdworkflow.yaml'),
      `apiVersion: seedance-studio/v1
kind: WorkflowPlugin
metadata:
  id: disk-discovered-wf
  name: Disk Discovered Workflow
  version: 1.0.0
  description: Auto-discovered from workflows directory
  tags: [custom, disk]
steps:
  - id: list_prov
    name: List Media Providers
    type: builtin_tool
    tool: list_media_providers
    input: {}
`,
      'utf8'
    );

    started = await startStudioServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: tempDir,
      workflowsDir,
      env: {},
    });
    baseUrl = `http://127.0.0.1:${started.port}`;
  });

  afterAll(async () => {
    await started.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('serves /api/health, /api/openapi.json & .yaml (28 ops <= 30), and static PWA fallback without swallowing /api/*', async () => {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      status: string;
      ffmpegAvailable: boolean;
      ffprobeAvailable: boolean;
      providersReady: string[];
    };
    expect(health.status).toBe('ok');
    expect(typeof health.ffmpegAvailable).toBe('boolean');
    expect(health.providersReady).toContain('local-deterministic');

    const oaJsonRes = await fetch(`${baseUrl}/api/openapi.json`);
    expect(oaJsonRes.status).toBe(200);
    const oaJson = (await oaJsonRes.json()) as {
      openapi: string;
      paths: Record<string, Record<string, unknown>>;
    };
    expect(oaJson.openapi).toBe('3.1.0');
    const opCount = Object.values(oaJson.paths).reduce(
      (sum, item) => sum + Object.keys(item).length,
      0
    );
    expect(opCount).toBe(28);
    expect(opCount).toBeLessThanOrEqual(30);

    const oaYamlRes = await fetch(`${baseUrl}/api/openapi.yaml`);
    expect(oaYamlRes.status).toBe(200);
    const oaYaml = YAML.parse(await oaYamlRes.text()) as { openapi: string };
    expect(oaYaml.openapi).toBe('3.1.0');

    // Static PWA fallback
    const manifestRes = await fetch(`${baseUrl}/manifest.webmanifest`);
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get('content-type')).toContain('application/manifest+json');
    const manifest = (await manifestRes.json()) as { share_target?: { action?: string } };
    expect(manifest.share_target?.action).toBe('/share-intake');

    const swRes = await fetch(`${baseUrl}/sw.js`);
    expect(swRes.status).toBe(200);
    expect(swRes.headers.get('content-type')).toContain('application/javascript');

    const missingApi = await fetch(`${baseUrl}/api/does-not-exist`);
    expect(missingApi.status).toBe(404);
    expect(missingApi.headers.get('content-type')).toContain('application/json');

    // Static traversal paths MUST return 400 PATH_TRAVERSAL in fallback mode (using raw HTTP to avoid client URL normalization)
    for (const badPath of [
      '/..%2F..%2Fetc%2Fpasswd',
      '/../../etc/passwd',
      '/assets/..%2F..%2Fsecret.txt',
      '/%2e%2e/%2e%2e/etc/passwd',
      '/..%5C..%5Cetc%5Cpasswd',
      '/..%00/index.html',
    ]) {
      const res = await rawHttpGet(started.port, badPath);
      expect(res.statusCode, `fallback mode ${badPath}`).toBe(400);
      expect(res.contentType).toContain('application/json');
      const parsedErr = JSON.parse(res.body) as { error: { code: string } };
      expect(parsedErr.error.code).toBe('PATH_TRAVERSAL');
    }

    // Malformed percent-encoding MUST return 400 JSON (rejected by Fastify/guard, never 200 HTML)
    const malformedFallback = await rawHttpGet(started.port, '/%E0%A4%A');
    expect(malformedFallback.statusCode).toBe(400);
    expect(malformedFallback.contentType).toContain('application/json');

    // Encoded / uppercase reserved API & MCP prefixes MUST return 404 NOT_FOUND JSON in fallback mode
    for (const reservedPath of ['/api%2Funknown', '/API/unknown', '/mcp%2Funknown', '/MCP/unknown']) {
      const res = await rawHttpGet(started.port, reservedPath);
      expect(res.statusCode, `fallback mode ${reservedPath}`).toBe(404);
      expect(res.contentType).toContain('application/json');
      const parsedErr = JSON.parse(res.body) as { error: { code: string } };
      expect(parsedErr.error.code).toBe('NOT_FOUND');
    }
  });

  it('runs full screenplay (Fountain + FDX) -> shots -> Seedance 2.0/2.5 compile -> validate -> workflows (incl. cycle 400 & rough-cut-assembler)', async () => {
    const createRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Orbital Drift', targetModelProfile: 'seedance-2.5' }),
    });
    expect(createRes.status).toBe(201);
    const { project } = (await createRes.json()) as { project: { id: string } };

    // Parse Fountain
    const parseRes = await fetch(`${baseUrl}/api/projects/${project.id}/screenplay/parse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: SAMPLE_FOUNTAIN, format: 'fountain' }),
    });
    expect(parseRes.status).toBe(200);
    const parsed = (await parseRes.json()) as { scenes: unknown[]; visualBible: { characters: unknown[] } };
    expect(parsed.scenes.length).toBeGreaterThanOrEqual(2);

    // Also verify FDX parse on a secondary project
    const fdxProjRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'FDX Script' }),
    });
    const { project: fdxProj } = (await fdxProjRes.json()) as { project: { id: string } };
    const fdxParse = await fetch(`${baseUrl}/api/projects/${fdxProj.id}/screenplay/parse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: SAMPLE_FDX, format: 'fdx' }),
    });
    expect(fdxParse.status).toBe(200);
    expect(((await fdxParse.json()) as { format: string }).format).toBe('fdx');

    // Generate shot list
    const shotsRes = await fetch(`${baseUrl}/api/projects/${project.id}/shots/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetModel: 'seedance-2.5', pacing: 'balanced' }),
    });
    expect(shotsRes.status).toBe(200);
    const { shots } = (await shotsRes.json()) as { shots: Array<{ shotId: string }> };
    expect(shots.length).toBeGreaterThanOrEqual(2);

    // Compile for Seedance 2.5 and 2.0 + validate
    const firstShotId = shots[0]!.shotId;
    const comp25 = await fetch(
      `${baseUrl}/api/projects/${project.id}/shots/${firstShotId}/compile`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ modelProfileId: 'seedance-2.5' }),
      }
    );
    expect(comp25.status).toBe(200);
    const comp25Data = (await comp25.json()) as { compiledPrompt: string; apiPayload: Record<string, unknown> };
    expect(comp25Data.compiledPrompt.length).toBeGreaterThan(20);
    expect(comp25Data.apiPayload).toBeDefined();

    const comp20 = await fetch(
      `${baseUrl}/api/projects/${project.id}/shots/${firstShotId}/compile`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ modelProfileId: 'seedance-2.0' }),
      }
    );
    expect(comp20.status).toBe(200);

    const valRes = await fetch(
      `${baseUrl}/api/projects/${project.id}/shots/${firstShotId}/validate`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ modelProfileId: 'seedance-2.5', autoFix: true }),
      }
    );
    expect(valRes.status).toBe(200);
    expect(typeof ((await valRes.json()) as { valid: boolean }).valid).toBe('boolean');

    // Workflows: 10 built-ins + disk-discovered-wf
    const wfListRes = await fetch(`${baseUrl}/api/workflows`);
    expect(wfListRes.status).toBe(200);
    const wfList = (await wfListRes.json()) as { workflows: Array<{ metadata: { id: string } }> };
    const wfIds = wfList.workflows.map((w) => w.metadata.id);
    expect(wfIds.length).toBeGreaterThanOrEqual(11);
    expect(wfIds).toContain('disk-discovered-wf');
    expect(wfIds).toContain('rough-cut-assembler');

    // Reject cyclic workflow with 400
    const cyclicRes = await fetch(`${baseUrl}/api/workflows`, {
      method: 'POST',
      headers: { 'content-type': 'text/yaml' },
      body: `apiVersion: seedance-studio/v1
kind: WorkflowPlugin
metadata:
  id: bad-cycle-wf
  name: Cycle
  version: 1.0.0
  description: Has a cycle
steps:
  - id: a
    name: Step A
    type: builtin_tool
    tool: list_workflows
    dependsOn: [b]
    input: {}
  - id: b
    name: Step B
    type: builtin_tool
    tool: list_workflows
    dependsOn: [a]
    input: {}
`,
    });
    expect(cyclicRes.status).toBe(400);

    // Register valid custom workflow & run it
    const customWfRes = await fetch(`${baseUrl}/api/workflows`, {
      method: 'POST',
      headers: { 'content-type': 'text/yaml' },
      body: `apiVersion: seedance-studio/v1
kind: WorkflowPlugin
metadata:
  id: custom-dag-wf
  name: Custom DAG
  version: 1.0.0
  description: Two-step custom DAG
steps:
  - id: s1
    name: Providers
    type: builtin_tool
    tool: list_media_providers
    input: {}
  - id: s2
    name: Timeline
    type: builtin_tool
    tool: get_timeline
    dependsOn: [s1]
    input:
      projectId: "{{projectId}}"
`,
    });
    expect(customWfRes.status).toBe(201);

    const runCustomRes = await fetch(
      `${baseUrl}/api/projects/${project.id}/workflows/custom-dag-wf/run`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ inputs: {} }),
      }
    );
    expect(runCustomRes.status).toBe(200);
    const customTrace = (await runCustomRes.json()) as { status: string; executionOrder: string[] };
    expect(customTrace.status).toBe('completed');
    expect(customTrace.executionOrder).toEqual(['s1', 's2']);

    // Run built-in rough-cut-assembler end-to-end (exercises auto-assemble fallback!)
    const roughCutRes = await fetch(
      `${baseUrl}/api/projects/${project.id}/workflows/rough-cut-assembler/run`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ inputs: { renderFormat: 'otio' } }),
      }
    );
    expect(roughCutRes.status).toBe(200);
    const roughTrace = (await roughCutRes.json()) as { status: string };
    expect(roughTrace.status).toBe('completed');
  });

  it('persists media, Antigravity handoff, timeline undo/redo, and DAW connectors across full server close + restart; verifies HTTP Range, FFmpeg MP4 render, and live UDP OSC loopback', async () => {
    const createRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Restart & Media Feature' }),
    });
    const { project } = (await createRes.json()) as { project: { id: string } };

    // 1. Generate local-deterministic image, audio, and video assets (verify rewritten /api/assets/:id/content URL!)
    const imgJobRes = await fetch(`${baseUrl}/api/projects/${project.id}/media/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'image',
        providerId: 'local-deterministic',
        prompt: 'Cyberpunk rain street wide shot',
      }),
    });
    expect(imgJobRes.status).toBe(201);
    const imgJob = (await imgJobRes.json()) as { status: string; asset: { assetId: string; url: string } };
    expect(imgJob.status).toBe('completed');
    expect(imgJob.asset.url).toBe(`/api/assets/${imgJob.asset.assetId}/content`);

    const wavJobRes = await fetch(`${baseUrl}/api/projects/${project.id}/media/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'audio',
        providerId: 'local-deterministic',
        prompt: 'Ambient city rain',
        durationSec: 2,
      }),
    });
    expect(wavJobRes.status).toBe(201);
    const wavJob = (await wavJobRes.json()) as { asset: { assetId: string; url: string } };

    // 2. Verify HTTP Range streaming (200, 206 prefix/middle/suffix, 416, HEAD, path traversal rejection)
    const fullContentRes = await fetch(`${baseUrl}${wavJob.asset.url}`);
    expect(fullContentRes.status).toBe(200);
    expect(fullContentRes.headers.get('accept-ranges')).toBe('bytes');
    expect(fullContentRes.headers.get('etag')).toBeTruthy();
    const fullBytes = Buffer.from(await fullContentRes.arrayBuffer());
    expect(fullBytes.subarray(0, 4).toString('ascii')).toBe('RIFF');

    const headRes = await fetch(`${baseUrl}${wavJob.asset.url}`, { method: 'HEAD' });
    expect(headRes.status).toBe(200);
    expect(Number(headRes.headers.get('content-length'))).toBe(fullBytes.byteLength);

    const rangePrefix = await fetch(`${baseUrl}${wavJob.asset.url}`, {
      headers: { range: 'bytes=0-15' },
    });
    expect(rangePrefix.status).toBe(206);
    expect(rangePrefix.headers.get('content-range')).toBe(`bytes 0-15/${fullBytes.byteLength}`);
    const prefixBuf = Buffer.from(await rangePrefix.arrayBuffer());
    expect(prefixBuf.equals(fullBytes.subarray(0, 16))).toBe(true);

    const rangeSuffix = await fetch(`${baseUrl}${wavJob.asset.url}`, {
      headers: { range: 'bytes=-32' },
    });
    expect(rangeSuffix.status).toBe(206);
    const suffixBuf = Buffer.from(await rangeSuffix.arrayBuffer());
    expect(suffixBuf.equals(fullBytes.subarray(fullBytes.byteLength - 32))).toBe(true);

    const rangeOob = await fetch(`${baseUrl}${wavJob.asset.url}`, {
      headers: { range: `bytes=${fullBytes.byteLength + 100}-` },
    });
    expect(rangeOob.status).toBe(416);
    expect(rangeOob.headers.get('content-range')).toBe(`bytes */${fullBytes.byteLength}`);
    await rangeOob.body?.cancel();

    const traversalRes = await fetch(`${baseUrl}/api/assets/..%2F..%2Fetc%2Fpasswd/content`);
    expect([400, 404]).toContain(traversalRes.status);
    await traversalRes.body?.cancel();

    // 3. Submit Antigravity handoff job (202 awaiting_handoff) BEFORE server restart!
    const handoffRes = await fetch(`${baseUrl}/api/projects/${project.id}/media/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'image',
        providerId: 'antigravity-native',
        prompt: 'Hero portrait keyframe',
      }),
    });
    expect(handoffRes.status).toBe(202);
    const handoffJob = (await handoffRes.json()) as { jobId: string; status: string };
    expect(handoffJob.status).toBe('awaiting_handoff');

    // 4. Add a clip to timeline (creating undo history) and register a live UDP OSC DAW connector BEFORE restart!
    const tlGet = await fetch(`${baseUrl}/api/projects/${project.id}/timeline`);
    const tlBody = (await tlGet.json()) as {
      timeline: { tracks: Array<{ id: string; kind: string }> };
    };
    const videoTrackId = tlBody.timeline.tracks.find((t) => t.kind === 'video')!.id;

    const addClipRes = await fetch(`${baseUrl}/api/projects/${project.id}/timeline/edit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        operation: 'add_clip',
        trackId: videoTrackId,
        payload: {
          assetId: imgJob.asset.assetId,
          label: 'Opening Frame',
          startSec: 0,
          durationSec: 2,
        },
      }),
    });
    expect(addClipRes.status).toBe(200);
    expect(((await addClipRes.json()) as { canUndo: boolean }).canUndo).toBe(true);

    // Bind real local UDP listener for live OSC loopback test
    const oscSocket = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => oscSocket.bind(0, '127.0.0.1', resolve));
    const oscPort = oscSocket.address().port;

    const connRes = await fetch(`${baseUrl}/api/projects/${project.id}/daw/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Local REAPER OSC',
        dawPreset: 'reaper',
        transport: 'osc',
        host: '127.0.0.1',
        sendPort: oscPort,
      }),
    });
    expect(connRes.status).toBe(201);
    const { connector } = (await connRes.json()) as { connector: { id: string } };

    // === FULL SERVER RESTART AGAINST EXACT SAME DATA_DIR ===
    await started.close();
    started = await startStudioServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: tempDir,
      workflowsDir,
      env: {},
    });
    baseUrl = `http://127.0.0.1:${started.port}`;

    // 5. After restart: complete Antigravity handoff via POST /api/assets/ingest!
    const ingestRes = await fetch(`${baseUrl}/api/assets/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: project.id,
        jobId: handoffJob.jobId,
        kind: 'image',
        filename: 'antigravity_hero.png',
        mimeType: 'image/png',
        dataBase64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64'),
      }),
    });
    expect(ingestRes.status).toBe(201);
    const ingested = (await ingestRes.json()) as {
      asset: { assetId: string; url: string };
      job: { status: string; jobId: string };
    };
    expect(ingested.job.status).toBe('completed');

    const jobPollRes = await fetch(`${baseUrl}/api/media/jobs/${handoffJob.jobId}`);
    expect(jobPollRes.status).toBe(200);
    expect(((await jobPollRes.json()) as { status: string }).status).toBe('completed');

    // 6. After restart: timeline undo & redo survive!
    const undoRes = await fetch(`${baseUrl}/api/projects/${project.id}/timeline/edit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'undo' }),
    });
    expect(undoRes.status).toBe(200);
    const afterUndo = (await undoRes.json()) as { canRedo: boolean; timeline: { tracks: Array<{ id: string; clips: unknown[] }> } };
    expect(afterUndo.canRedo).toBe(true);
    expect(afterUndo.timeline.tracks.find((t) => t.id === videoTrackId)?.clips).toHaveLength(0);

    const redoRes = await fetch(`${baseUrl}/api/projects/${project.id}/timeline/edit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'redo' }),
    });
    expect(redoRes.status).toBe(200);
    const afterRedo = (await redoRes.json()) as { timeline: { tracks: Array<{ id: string; clips: unknown[] }> } };
    expect(afterRedo.timeline.tracks.find((t) => t.id === videoTrackId)?.clips).toHaveLength(1);

    // 7. Real FFmpeg MP4 render + OTIO/FCPXML/EDL/SRT exports
    const renderMp4Res = await fetch(`${baseUrl}/api/projects/${project.id}/timeline/render`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'mp4', resolution: '480p', fps: 24, preset: 'ultrafast' }),
    });
    expect(renderMp4Res.status).toBe(200);
    const mp4Body = (await renderMp4Res.json()) as {
      status: string;
      outputUrl: string;
      probe?: { hasVideo: boolean; durationSec: number };
    };
    expect(mp4Body.status).toBe('completed');
    expect(mp4Body.probe?.hasVideo).toBe(true);
    const mp4Download = await fetch(`${baseUrl}${mp4Body.outputUrl}`);
    expect(mp4Download.status).toBe(200);
    expect((await mp4Download.arrayBuffer()).byteLength).toBeGreaterThan(1000);

    for (const fmt of ['otio', 'fcpxml', 'edl', 'srt'] as const) {
      const expRes = await fetch(`${baseUrl}/api/projects/${project.id}/timeline/render`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ format: fmt }),
      });
      expect(expRes.status).toBe(200);
      expect(((await expRes.json()) as { status: string }).status).toBe('completed');
    }

    // 8. After restart: DAW connector hydrated -> live UDP OSC loopback sync!
    const receivedOscPromise = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('OSC UDP packet timeout')), 3000);
      oscSocket.once('message', (msg) => {
        clearTimeout(timer);
        const decoded = decodeOscPacket(msg);
        resolve('address' in decoded ? decoded.address : '');
      });
    });

    const syncRes = await fetch(`${baseUrl}/api/projects/${project.id}/daw/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectorId: connector.id, action: 'play' }),
    });
    expect(syncRes.status).toBe(200);
    const oscAddress = await receivedOscPromise;
    expect(oscAddress).toContain('/play');
    oscSocket.close();

    // 9. DAW exports (dawproject, stems-zip, rpp, midi), mix bus + mixdown + WAV import + corrupt WAV 400
    for (const dawFmt of ['dawproject', 'stems-zip', 'rpp', 'midi'] as const) {
      const dawExp = await fetch(`${baseUrl}/api/projects/${project.id}/daw/export`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ format: dawFmt, includeSpottingSheet: true }),
      });
      expect(dawExp.status).toBe(200);
      const dawBody = (await dawExp.json()) as { url: string; fileSizeBytes: number };
      expect(dawBody.fileSizeBytes).toBeGreaterThan(20);
      const dl = await fetch(`${baseUrl}${dawBody.url}`);
      expect(dl.status).toBe(200);
      const dlBuf = await dl.arrayBuffer();
      expect(dlBuf.byteLength).toBeGreaterThan(20);
    }

    const mixRes = await fetch(`${baseUrl}/api/projects/${project.id}/daw/mix`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        trackId: 'track_dialogue',
        volumeDb: -3,
        renderMixdown: true,
      }),
    });
    expect(mixRes.status).toBe(200);
    const mixData = (await mixRes.json()) as { mixdownAssetId?: string; mixdownUrl?: string };
    expect(mixData.mixdownAssetId).toBeTruthy();

    // Import valid WAV mixdown & toggle A/B
    const validWav = synthesizeAudioStemWav({ durationSec: 1, subtype: 'music' });
    const importMixRes = await fetch(`${baseUrl}/api/projects/${project.id}/daw/import-mixdown`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        wavBase64: validWav.toString('base64'),
        filename: 'reaper_master.wav',
        activateMasterMix: true,
      }),
    });
    expect(importMixRes.status).toBe(200);
    expect(((await importMixRes.json()) as { masterMixActive: boolean }).masterMixActive).toBe(true);

    const corruptMixRes = await fetch(`${baseUrl}/api/projects/${project.id}/daw/import-mixdown`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        wavBase64: Buffer.from('NOT_A_WAV_FILE').toString('base64'),
        filename: 'corrupt.wav',
      }),
    });
    expect(corruptMixRes.status).toBe(400);

    // 10. Chat SSE streaming over live HTTP
    const sseRes = await fetch(`${baseUrl}/api/projects/${project.id}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({
        message: 'List available workflows',
        provider: 'deterministic-director',
        stream: true,
      }),
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const sseText = await sseRes.text();
    expect(sseText).toContain('event: tool_call');
    expect(sseText).toContain('event: delta');
    expect(sseText).toContain('event: done');

    // 11. Mounted /mcp endpoint: concurrent POSTs with Accept: */* + GET 405 + DELETE 200
    const mcpCalls = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: '*/*' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 500 + i,
            method: 'tools/call',
            params: { name: 'get_project_state', arguments: { projectId: project.id } },
          }),
        }).then(async (r) => ({ status: r.status, json: (await r.json()) as { id: number; error?: unknown } }))
      )
    );
    for (let i = 0; i < mcpCalls.length; i++) {
      expect(mcpCalls[i]!.status).toBe(200);
      expect(mcpCalls[i]!.json.id).toBe(500 + i);
      expect(mcpCalls[i]!.json.error).toBeUndefined();
    }

    const mcpGet = await fetch(`${baseUrl}/mcp`, { method: 'GET' });
    expect(mcpGet.status).toBe(405);
    const mcpDel = await fetch(`${baseUrl}/mcp`, { method: 'DELETE' });
    expect(mcpDel.status).toBe(200);
  });

  it('handles live HTTP chat proposeOnly -> /chat/actions/:actionId/apply -> /chat/undo on locked mutating tools without deadlocking', async () => {
    const createRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Reentrant Lock Film', targetModelProfile: 'seedance-2.5' }),
    });
    expect(createRes.status).toBe(201);
    const { project } = (await createRes.json()) as { project: { id: string } };

    const parseRes = await fetch(`${baseUrl}/api/projects/${project.id}/screenplay/parse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: SAMPLE_FOUNTAIN, format: 'fountain' }),
    });
    expect(parseRes.status).toBe(200);

    // Propose a lock-acquiring tool (generate_shot_list) via HTTP
    const chatRes = await fetch(`${baseUrl}/api/projects/${project.id}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        message: 'Generate a shot list for Seedance 2.5',
        provider: 'deterministic-director',
        proposeOnly: true,
        stream: false,
      }),
    });
    expect(chatRes.status).toBe(200);
    const chatBody = (await chatRes.json()) as {
      applied: boolean;
      proposedActions: Array<{ actionId: string; toolCall: { name: string } }>;
    };
    expect(chatBody.applied).toBe(false);
    expect(chatBody.proposedActions.length).toBeGreaterThanOrEqual(1);
    const actionId = chatBody.proposedActions[0]!.actionId;

    // Verify project still has 0 shots before apply
    const beforeState = (await (await fetch(`${baseUrl}/api/projects/${project.id}`)).json()) as {
      project: { shots: unknown[] };
    };
    expect(beforeState.project.shots).toHaveLength(0);

    // Apply via live HTTP — previously deadlocked permanently on non-reentrant ProjectLockManager!
    const applyRes = await fetch(
      `${baseUrl}/api/projects/${project.id}/chat/actions/${actionId}/apply`,
      { method: 'POST' }
    );
    expect(applyRes.status).toBe(200);
    const applied = (await applyRes.json()) as {
      ok: boolean;
      action: { status: string };
      undoSnapshotId: string;
    };
    expect(applied.ok).toBe(true);
    expect(applied.action.status).toBe('applied');
    expect(applied.undoSnapshotId).toBeTruthy();

    const afterApplyState = (await (await fetch(`${baseUrl}/api/projects/${project.id}`)).json()) as {
      project: { shots: unknown[] };
    };
    expect(afterApplyState.project.shots.length).toBeGreaterThanOrEqual(2);

    // Undo via live HTTP and verify exact restoration
    const undoRes = await fetch(`${baseUrl}/api/projects/${project.id}/chat/undo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ snapshotId: applied.undoSnapshotId }),
    });
    expect(undoRes.status).toBe(200);
    const undone = (await undoRes.json()) as { ok: boolean; restoredSnapshotId: string };
    expect(undone.ok).toBe(true);
    expect(undone.restoredSnapshotId).toBe(applied.undoSnapshotId);

    const afterUndoState = (await (await fetch(`${baseUrl}/api/projects/${project.id}`)).json()) as {
      project: { shots: unknown[] };
    };
    expect(afterUndoState.project.shots).toHaveLength(0);

    // Confirm subsequent mutating request on the same projectId succeeds immediately (lock cleanly released)
    const patchRes = await fetch(`${baseUrl}/api/projects/${project.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Reentrant Lock Film Updated' }),
    });
    expect(patchRes.status).toBe(200);
  });

  it('boots cleanly when studioDistDir contains index.html, manifest.webmanifest, sw.js, and static assets without route collisions', async () => {
    const uiTempDir = mkdtempSync(path.join(tmpdir(), 'seedance-static-ui-'));
    const distDir = path.join(uiTempDir, 'dist');
    mkdirSync(path.join(distDir, 'assets'), { recursive: true });
    writeFileSync(
      path.join(distDir, 'index.html'),
      '<!doctype html><html><body><div id="root">Built Studio UI</div></body></html>',
      'utf8'
    );
    writeFileSync(
      path.join(distDir, 'manifest.webmanifest'),
      JSON.stringify({ name: 'Built Seedance PWA', start_url: '/' }),
      'utf8'
    );
    writeFileSync(
      path.join(distDir, 'sw.js'),
      'self.addEventListener("install", () => {}); // built sw',
      'utf8'
    );
    writeFileSync(path.join(distDir, 'app.js'), 'console.log("studio-app");', 'utf8');
    writeFileSync(path.join(distDir, 'assets', 'style.css'), 'body { color: white; }', 'utf8');

    const uiServer = await startStudioServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: path.join(uiTempDir, 'data'),
      studioDistDir: distDir,
      logger: true,
      env: {},
    });

    try {
      const rootRes = await uiServer.app.inject({ method: 'GET', url: '/' });
      expect(rootRes.statusCode).toBe(200);
      expect(rootRes.body).toContain('Built Studio UI');

      const appJsRes = await uiServer.app.inject({ method: 'GET', url: '/app.js' });
      expect(appJsRes.statusCode).toBe(200);
      expect(appJsRes.body).toContain('studio-app');

      const cssRes = await uiServer.app.inject({ method: 'GET', url: '/assets/style.css' });
      expect(cssRes.statusCode).toBe(200);
      expect(cssRes.body).toContain('color: white');

      const manifestRes = await uiServer.app.inject({
        method: 'GET',
        url: '/manifest.webmanifest',
      });
      expect(manifestRes.statusCode).toBe(200);
      expect(manifestRes.headers['content-type']).toContain('application/manifest+json');
      expect(manifestRes.json<{ name: string }>().name).toBe('Built Seedance PWA');

      const swRes = await uiServer.app.inject({ method: 'GET', url: '/sw.js' });
      expect(swRes.statusCode).toBe(200);
      expect(swRes.headers['content-type']).toContain('application/javascript');
      expect(swRes.headers['service-worker-allowed']).toBe('/');
      expect(swRes.body).toContain('built sw');

      const spaRes = await uiServer.app.inject({ method: 'GET', url: '/projects/123' });
      expect(spaRes.statusCode).toBe(200);
      expect(spaRes.body).toContain('Built Studio UI');

      const missingApi = await uiServer.app.inject({ method: 'GET', url: '/api/nonexistent' });
      expect(missingApi.statusCode).toBe(404);
      expect(missingApi.headers['content-type']).toContain('application/json');

      const missingMcp = await uiServer.app.inject({ method: 'GET', url: '/mcp/nonexistent' });
      expect(missingMcp.statusCode).toBe(404);
      expect(missingMcp.headers['content-type']).toContain('application/json');

      // Built-UI mode: raw HTTP traversal vectors MUST return 400 PATH_TRAVERSAL (never 200 index.html)
      for (const badPath of [
        '/..%2F..%2Fetc%2Fpasswd',
        '/../../etc/passwd',
        '/assets/..%2F..%2Fsecret.txt',
        '/%2e%2e/%2e%2e/etc/passwd',
        '/..%5C..%5Cetc%5Cpasswd',
        '/..%00/index.html',
      ]) {
        const res = await rawHttpGet(uiServer.port, badPath);
        expect(res.statusCode, `built-UI mode ${badPath}`).toBe(400);
        expect(res.contentType).toContain('application/json');
        const parsedErr = JSON.parse(res.body) as { error: { code: string } };
        expect(parsedErr.error.code).toBe('PATH_TRAVERSAL');
      }

      const malformedBuiltUi = await rawHttpGet(uiServer.port, '/%E0%A4%A');
      expect(malformedBuiltUi.statusCode).toBe(400);
      expect(malformedBuiltUi.contentType).toContain('application/json');

      // Built-UI mode: encoded / uppercase reserved API & MCP paths MUST return 404 NOT_FOUND JSON
      for (const reservedPath of [
        '/api%2Funknown',
        '/API/unknown',
        '/mcp%2Funknown',
        '/MCP/unknown',
      ]) {
        const res = await rawHttpGet(uiServer.port, reservedPath);
        expect(res.statusCode, `built-UI mode ${reservedPath}`).toBe(404);
        expect(res.contentType).toContain('application/json');
        const parsedErr = JSON.parse(res.body) as { error: { code: string } };
        expect(parsedErr.error.code).toBe('NOT_FOUND');
      }
    } finally {
      await uiServer.close();
      rmSync(uiTempDir, { recursive: true, force: true });
    }
  });

  it('enforces DAW SSRF guard, mixdownPath containment, connect/track_param actions, 404 scoping, project delete cleanup, and asset path hardening', async () => {
    const p1Res = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'DAW Security Project A' }),
    });
    const { project: projA } = (await p1Res.json()) as { project: { id: string } };

    const p2Res = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'DAW Security Project B' }),
    });
    const { project: projB } = (await p2Res.json()) as { project: { id: string } };

    // 1. SSRF bridgeUrl blocked with 400 SSRF_BLOCKED
    const ssrfConnRes = await fetch(`${baseUrl}/api/projects/${projA.id}/daw/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Metadata SSRF Companion',
        dawPreset: 'reaper',
        transport: 'http-ws-bridge',
        bridgeUrl: 'http://169.254.169.254/latest/meta-data/',
      }),
    });
    expect(ssrfConnRes.status).toBe(400);
    const ssrfErr = (await ssrfConnRes.json()) as { error: { code: string } };
    expect(ssrfErr.error.code).toBe('SSRF_BLOCKED');

    // Localhost Companion bridgeUrl is allowed
    const localBridgeRes = await fetch(`${baseUrl}/api/projects/${projA.id}/daw/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Local Companion Bridge',
        dawPreset: 'reaper',
        transport: 'http-ws-bridge',
        bridgeUrl: 'http://127.0.0.1:8787',
      }),
    });
    expect(localBridgeRes.status).toBe(201);

    // 2. Live OSC connector: connect + track_param succeed and send real UDP OSC packet
    const oscSocket = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => oscSocket.bind(0, '127.0.0.1', resolve));
    const oscPort = oscSocket.address().port;

    const oscConnRes = await fetch(`${baseUrl}/api/projects/${projA.id}/daw/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'OSC Param Test',
        dawPreset: 'reaper',
        transport: 'osc',
        host: '127.0.0.1',
        sendPort: oscPort,
      }),
    });
    expect(oscConnRes.status).toBe(201);
    const { connector: oscConn } = (await oscConnRes.json()) as { connector: { id: string } };

    const connectSync = await fetch(`${baseUrl}/api/projects/${projA.id}/daw/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectorId: oscConn.id, action: 'connect' }),
    });
    expect(connectSync.status).toBe(200);

    const oscPacketPromise = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('OSC track_param timeout')), 3000);
      oscSocket.once('message', (msg) => {
        clearTimeout(timer);
        const decoded = decodeOscPacket(msg);
        resolve('address' in decoded ? decoded.address : '');
      });
    });

    const trackParamSync = await fetch(`${baseUrl}/api/projects/${projA.id}/daw/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        connectorId: oscConn.id,
        action: 'track_param',
        trackIndex: 0,
        param: 'volume',
        value: 0.75,
      }),
    });
    expect(trackParamSync.status).toBe(200);
    expect(await oscPacketPromise).toBe('/track/1/volume');
    oscSocket.close();

    // 3. Unknown connectorId -> 404 (not 500)
    const unknownSync = await fetch(`${baseUrl}/api/projects/${projA.id}/daw/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectorId: 'daw_does_not_exist', action: 'play' }),
    });
    expect(unknownSync.status).toBe(404);

    // 4. Cross-project connector access -> 404
    const crossProjSync = await fetch(`${baseUrl}/api/projects/${projB.id}/daw/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectorId: oscConn.id, action: 'play' }),
    });
    expect(crossProjSync.status).toBe(404);

    // 5. mixdownPath without watchFolderPath -> 400
    const noWatchSync = await fetch(`${baseUrl}/api/projects/${projA.id}/daw/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        connectorId: oscConn.id,
        action: 'import_mixdown',
        mixdownPath: '/etc/passwd',
      }),
    });
    expect(noWatchSync.status).toBe(400);

    // 6. Watch-folder connector: reject /etc/passwd, ../../outside.wav, file symlink & dir symlink escapes with 400 PATH_TRAVERSAL; allow contained WAV and persist timeline!
    const watchRootParent = path.join(started.config.dataDir, 'watch-folders');
    mkdirSync(watchRootParent, { recursive: true });
    const watchDir = mkdtempSync(path.join(watchRootParent, 'seedance-daw-watch-'));
    const outsideDir = mkdtempSync(path.join(tmpdir(), 'seedance-daw-outside-'));
    try {
      const outsideSecretWav = path.join(outsideDir, 'secret.wav');
      writeFileSync(outsideSecretWav, synthesizeAudioStemWav({ durationSec: 1, subtype: 'sfx' }));
      symlinkSync(outsideSecretWav, path.join(watchDir, 'link_to_secret.wav'));
      symlinkSync(outsideDir, path.join(watchDir, 'evil_dir_link'));
      symlinkSync(path.join(outsideDir, 'missing_secret.wav'), path.join(watchDir, 'dangling_escape.wav'));
      symlinkSync(path.join(watchDir, 'loop_b.wav'), path.join(watchDir, 'loop_a.wav'));
      symlinkSync(path.join(watchDir, 'loop_a.wav'), path.join(watchDir, 'loop_b.wav'));

      const wfConnRes = await fetch(`${baseUrl}/api/projects/${projA.id}/daw/connectors`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Watch Folder Bridge',
          dawPreset: 'reaper',
          transport: 'watch-folder',
          watchFolderPath: watchDir,
        }),
      });
      expect(wfConnRes.status).toBe(201);
      const { connector: wfConn } = (await wfConnRes.json()) as { connector: { id: string } };

      const absEscape = await fetch(`${baseUrl}/api/projects/${projA.id}/daw/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          connectorId: wfConn.id,
          action: 'import_mixdown',
          mixdownPath: '/etc/passwd',
        }),
      });
      expect(absEscape.status).toBe(400);
      expect(((await absEscape.json()) as { error: { code: string } }).error.code).toBe(
        'PATH_TRAVERSAL'
      );

      const relEscape = await fetch(`${baseUrl}/api/projects/${projA.id}/daw/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          connectorId: wfConn.id,
          action: 'import_mixdown',
          mixdownPath: '../../outside.wav',
        }),
      });
      expect(relEscape.status).toBe(400);
      expect(((await relEscape.json()) as { error: { code: string } }).error.code).toBe(
        'PATH_TRAVERSAL'
      );

      // File symlink pointing outside watchFolderPath MUST return 400 PATH_TRAVERSAL
      const fileSymlinkEscape = await fetch(`${baseUrl}/api/projects/${projA.id}/daw/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          connectorId: wfConn.id,
          action: 'import_mixdown',
          mixdownPath: 'link_to_secret.wav',
        }),
      });
      expect(fileSymlinkEscape.status).toBe(400);
      expect(((await fileSymlinkEscape.json()) as { error: { code: string } }).error.code).toBe(
        'PATH_TRAVERSAL'
      );

      // Directory symlink pointing outside watchFolderPath MUST return 400 PATH_TRAVERSAL
      const dirSymlinkEscape = await fetch(`${baseUrl}/api/projects/${projA.id}/daw/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          connectorId: wfConn.id,
          action: 'import_mixdown',
          mixdownPath: 'evil_dir_link/secret.wav',
        }),
      });
      expect(dirSymlinkEscape.status).toBe(400);
      expect(((await dirSymlinkEscape.json()) as { error: { code: string } }).error.code).toBe(
        'PATH_TRAVERSAL'
      );

      // Dangling symlink & symlink loop MUST also be rejected with PATH_TRAVERSAL
      expect(() =>
        assertContainedInDir(watchDir, path.join(watchDir, 'dangling_escape.wav'))
      ).toThrow(/managed storage boundary/);
      expect(() => assertContainedInDir(watchDir, path.join(watchDir, 'loop_a.wav'))).toThrow(
        /managed storage boundary/
      );

      const validWavPath = path.join(watchDir, 'final_master.wav');
      writeFileSync(validWavPath, synthesizeAudioStemWav({ durationSec: 1, subtype: 'music' }));
      const okImport = await fetch(`${baseUrl}/api/projects/${projA.id}/daw/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          connectorId: wfConn.id,
          action: 'import_mixdown',
          mixdownPath: validWavPath,
        }),
      });
      expect(okImport.status).toBe(200);
      const importBody = (await okImport.json()) as {
        ok: boolean;
        details: { importedAssetId?: string; masterMixActive?: boolean };
      };
      expect(importBody.ok).toBe(true);
      expect(importBody.details.importedAssetId).toBeTruthy();

      // Confirm timeline persisted with trk_master_mix in SQLite
      const tlAfterImport = (await (
        await fetch(`${baseUrl}/api/projects/${projA.id}/timeline`)
      ).json()) as { timeline: { tracks: Array<{ id: string; kind: string; clips: unknown[] }> } };
      const masterTrack = tlAfterImport.timeline.tracks.find((t) => t.id === 'trk_master_mix');
      expect(masterTrack?.kind).toBe('master_mix');
      expect(masterTrack?.clips.length).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(watchDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }

    // 7. Deleting project cleans up its in-memory DAW connectors
    const delRes = await fetch(`${baseUrl}/api/projects/${projA.id}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    expect(started.service.dawConnectors.get(oscConn.id)).toBeUndefined();

    // 8. sanitizeFilename strips both POSIX and Windows traversal prefixes & persistManagedAsset guards assetId
    expect(sanitizeFilename('..\\..\\evil_win.sh')).toBe('evil_win.sh');
    expect(sanitizeFilename('../../evil.sh')).toBe('evil.sh');
    expect(() =>
      started.service.persistManagedAsset({
        assetId: '../../escape',
        projectId: projB.id,
        kind: 'image',
        mimeType: 'image/png',
        filename: 'test.png',
        url: '/api/assets/x/content',
        fileSizeBytes: 0,
        createdAt: new Date().toISOString(),
      })
    ).toThrow();
  });

  it('scrubs service.config.env secrets in SSE chat error events matching global error handler', async () => {
    const sseTempDir = mkdtempSync(path.join(tmpdir(), 'seedance-sse-env-secret-'));
    const envCanary = 'custom-env-canary-token-987654321';
    const sseSrv = await startStudioServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: sseTempDir,
      env: { OPENAI_API_KEY: envCanary },
      llmFetchImpl: async () => {
        throw new Error(`Upstream TLS handshake failed using token ${envCanary}`);
      },
    });
    try {
      const sseBase = `http://127.0.0.1:${sseSrv.port}`;
      const createRes = await fetch(`${sseBase}/api/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'SSE Scrub Project' }),
      });
      const { project } = (await createRes.json()) as { project: { id: string } };

      const sseRes = await fetch(`${sseBase}/api/projects/${project.id}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify({
          message: 'Generate a shot list',
          provider: 'chatgpt',
          stream: true,
        }),
      });
      expect(sseRes.status).toBe(200);
      const sseBody = await sseRes.text();
      expect(sseBody).toContain('event: error');
      expect(sseBody).toContain('[REDACTED]');
      expect(sseBody).not.toContain(envCanary);
    } finally {
      await sseSrv.close();
      rmSync(sseTempDir, { recursive: true, force: true });
    }
  });

  it('M6-T1 regression: strips boneyard from parse response while persisting scenes, accepts pacing aliases, inline shot compile overrides, flat NLE ops, batch mix buses & recursive workflow discovery', async () => {
    const createRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'M6 T1 Regression', targetModelProfile: 'seedance-2.5' }),
    });
    expect(createRes.status).toBe(201);
    const { project } = (await createRes.json()) as { project: { id: string } };

    // 1. Parse screenplay with boneyard: response strips boneyard text, GET retains scenes
    const scriptWithBoneyard =
      'INT. LAB - NIGHT\n\nMARA\nReady.\n\n/* INT. DELETED VAULT - DAY\nNever should appear */\n\nEXT. ROOFTOP - NIGHT\n\nMARA\nGo.';
    const parseRes = await fetch(`${baseUrl}/api/projects/${project.id}/screenplay/parse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: scriptWithBoneyard, format: 'fountain' }),
    });
    expect(parseRes.status).toBe(200);
    const parseData = (await parseRes.json()) as Record<string, unknown>;
    expect(JSON.stringify(parseData)).not.toContain('DELETED VAULT');
    expect(parseData['boneyardCount']).toBe(1);

    const getRes = await fetch(`${baseUrl}/api/projects/${project.id}`);
    const getData = (await getRes.json()) as {
      project: { scenes: Array<{ pageEighths: number; estimatedDurationSec: number }> };
    };
    expect(getData.project.scenes.length).toBe(2);
    expect(getData.project.scenes[0]!.pageEighths).toBeGreaterThan(0);

    // 2. Generate shots with pacing alias 'cinematic'
    const shotsRes = await fetch(`${baseUrl}/api/projects/${project.id}/shots/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetModelProfile: 'seedance-2.5', pacing: 'cinematic' }),
    });
    expect(shotsRes.status).toBe(200);
    const { shots } = (await shotsRes.json()) as { shots: Array<{ shotId: string }> };
    expect(shots.length).toBeGreaterThanOrEqual(2);

    // 3. Inline compile overrides + costEstimate.tokens alias
    const compRes = await fetch(
      `${baseUrl}/api/projects/${project.id}/shots/${shots[0]!.shotId}/compile`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          modelProfile: 'seedance-2.5',
          draft: true,
          durationSec: 10,
          resolution: '480p',
          return_last_frame: true,
          multimodalRefs: [
            { index: 1, role: 'reference_image', uri: 'https://assets.example.com/mara.png', label: 'Mara' },
          ],
          endState: 'Mara turns toward rain',
        }),
      }
    );
    expect(compRes.status).toBe(200);
    const compData = (await compRes.json()) as {
      compiledPrompt: string;
      apiPayload: { draft?: boolean; return_last_frame?: boolean; resolution: string };
      costEstimate: { tokens: number; billedTokens: number };
    };
    expect(compData.compiledPrompt).toContain('@Image 1');
    expect(compData.apiPayload.draft).toBe(true);
    expect(compData.apiPayload.return_last_frame).toBe(true);
    expect(compData.apiPayload.resolution).toBe('480p');
    expect(compData.costEstimate.tokens).toBeGreaterThan(0);

    // 4. Flat add_clip + short NLE ops (split, trim, slip, set_transition, add_overlay)
    const addRes = await fetch(`${baseUrl}/api/projects/${project.id}/timeline/edit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        op: 'add_clip',
        trackKind: 'video',
        startSec: 0,
        durationSec: 4,
        label: 'Flat Clip A',
      }),
    });
    expect(addRes.status).toBe(200);
    const addData = (await addRes.json()) as {
      timeline: { tracks: Array<{ kind: string; clips: Array<{ id: string }> }> };
    };
    const clipId = addData.timeline.tracks.find((t) => t.kind === 'video')!.clips[0]!.id;
    expect(clipId).toBeTruthy();

    const splitRes = await fetch(`${baseUrl}/api/projects/${project.id}/timeline/edit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'split', clipId, splitTimeSec: 2.0 }),
    });
    expect(splitRes.status).toBe(200);
    const splitData = (await splitRes.json()) as {
      timeline: { tracks: Array<{ kind: string; clips: Array<{ id: string }> }> };
    };
    expect(splitData.timeline.tracks.find((t) => t.kind === 'video')!.clips.length).toBe(2);

    // 5. Batch DAW mix bus update returns keyed buses dict & persists across GET /timeline
    const mixRes = await fetch(`${baseUrl}/api/projects/${project.id}/daw/mix`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        buses: {
          dialogue: { volumeDb: -2, pan: 0 },
          music: { volumeDb: -12, muted: false },
        },
      }),
    });
    expect(mixRes.status).toBe(200);
    const mixData = (await mixRes.json()) as {
      buses: Record<string, { volumeDb: number }>;
    };
    expect(mixData.buses['dialogue']?.volumeDb).toBe(-2);
    expect(mixData.buses['music']?.volumeDb).toBe(-12);

    // 6. Recursive workflow discovery includes custom sample workflow & run returns steps alias
    const wfList = (await (await fetch(`${baseUrl}/api/workflows`)).json()) as {
      workflows: Array<{ metadata: { id: string } }>;
    };
    expect(wfList.workflows.length).toBeGreaterThanOrEqual(11);
    const runRes = await fetch(
      `${baseUrl}/api/projects/${project.id}/workflows/screenplay-breakdown/run`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ inputs: { projectId: project.id, content: scriptWithBoneyard } }),
      }
    );
    expect(runRes.status).toBe(200);
    const runData = (await runRes.json()) as { status: string; steps: unknown[] };
    expect(runData.status).toBe('completed');
    expect(Array.isArray(runData.steps) && runData.steps.length).toBeGreaterThan(0);
  });

  it('M6-T1 Iter2 regression: isolates back-to-back shot compile/validate overrides with zero state bleed and applies combined transitionIn + transitionOut atomically', async () => {
    const createRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Anti-Bleed & Dual Transition', targetModelProfile: 'seedance-2.5' }),
    });
    expect(createRes.status).toBe(201);
    const { project } = (await createRes.json()) as { project: { id: string } };

    const parseRes = await fetch(`${baseUrl}/api/projects/${project.id}/screenplay/parse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        content: 'INT. SUBMARINE BRIDGE - NIGHT\n\nCAPTAIN\nSteady on heading.\n',
        format: 'fountain',
      }),
    });
    expect(parseRes.status).toBe(200);

    const shotsRes = await fetch(`${baseUrl}/api/projects/${project.id}/shots/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetModelProfile: 'seedance-2.5', pacing: 'balanced' }),
    });
    expect(shotsRes.status).toBe(200);
    const { shots } = (await shotsRes.json()) as { shots: Array<{ shotId: string; durationSec: number }> };
    const shotId = shots[0]!.shotId;

    // Step 1: 480p draft:true
    const s1 = (await (
      await fetch(`${baseUrl}/api/projects/${project.id}/shots/${shotId}/compile`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          modelProfile: 'seedance-2.5',
          resolution: '480p',
          draft: true,
          durationSec: 24,
          timedBeats: ['Beat 1', 'Beat 2', 'Beat 3', 'Beat 4'],
        }),
      })
    ).json()) as { apiPayload: { resolution: string; draft?: boolean; duration: number } };
    expect(s1.apiPayload.resolution).toBe('480p');
    expect(s1.apiPayload.draft).toBe(true);
    expect(s1.apiPayload.duration).toBe(24);

    // Step 2 (Defect 3): 1080p omitting draft MUST NOT inherit stale draft:true / 480p
    const s2 = (await (
      await fetch(`${baseUrl}/api/projects/${project.id}/shots/${shotId}/compile`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          modelProfile: 'seedance-2.5',
          resolution: '1080p',
          durationSec: 6,
        }),
      })
    ).json()) as { apiPayload: { resolution: string; draft?: boolean; duration: number } };
    expect(s2.apiPayload.resolution).toBe('1080p');
    expect(s2.apiPayload.draft).toBeUndefined();
    expect(s2.apiPayload.duration).toBe(6);

    // Step 3: 1080p draft_task_id upgrade
    const s3 = (await (
      await fetch(`${baseUrl}/api/projects/${project.id}/shots/${shotId}/compile`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          modelProfile: 'seedance-2.5',
          resolution: '1080p',
          draft: false,
          draft_task_id: 'draft_task_999',
          durationSec: 6,
        }),
      })
    ).json()) as { apiPayload: { resolution: string; draft?: boolean; draft_task_id?: string } };
    expect(s3.apiPayload.resolution).toBe('1080p');
    expect(s3.apiPayload.draft).toBeUndefined();
    expect(s3.apiPayload.draft_task_id).toBe('draft_task_999');

    // Step 4 (Defect 1): edit_video with duration:-1 MUST NOT inherit draft_task_999
    const s4 = (await (
      await fetch(`${baseUrl}/api/projects/${project.id}/shots/${shotId}/compile`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          modelProfile: 'seedance-2.5',
          seedanceTaskMode: 'edit_video',
          ratio: 'adaptive',
          duration: -1,
          multimodalRefs: [{ role: 'reference_video', uri: 'https://example.com/clip.mp4' }],
          prompt: 'Edit @Video 1 at 1-3s to add frost on the periscope',
        }),
      })
    ).json()) as { apiPayload: { duration: number; ratio: string; draft_task_id?: string } };
    expect(s4.apiPayload.duration).toBe(-1);
    expect(s4.apiPayload.ratio).toBe('adaptive');
    expect(s4.apiPayload.draft_task_id).toBeUndefined();

    // Step 5 (Defects 1 & 2): white_model_render MUST NOT inherit draft_task_999 or duration:-1
    const s5 = (await (
      await fetch(`${baseUrl}/api/projects/${project.id}/shots/${shotId}/compile`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          modelProfile: 'seedance-2.5',
          seedanceTaskMode: 'white_model_render',
          multimodalRefs: [
            { role: 'white_model', uri: 'https://example.com/hull_white_model.mp4' },
            { role: 'reference_image', uri: 'https://example.com/brushed_steel.png' },
          ],
          prompt: 'Render @WhiteModel 1 submarine hull with @Image 1 brushed steel texture',
        }),
      })
    ).json()) as {
      apiPayload: { duration: number; draft_task_id?: string; draft?: boolean };
      lintResult: { valid: boolean };
    };
    expect(s5.apiPayload.draft_task_id).toBeUndefined();
    expect(s5.apiPayload.draft).toBeUndefined();
    expect(s5.apiPayload.duration).toBeGreaterThanOrEqual(4);
    expect(s5.lintResult.valid).toBe(true);

    // Step 6 (Defects 1 & 2): green_screen_render MUST NOT inherit draft_task_999 or duration:-1
    const s6 = (await (
      await fetch(`${baseUrl}/api/projects/${project.id}/shots/${shotId}/compile`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          modelProfile: 'seedance-2.5',
          seedanceTaskMode: 'green_screen_render',
          multimodalRefs: [
            { role: 'green_screen', uri: 'https://example.com/captain_gs.mp4' },
            { role: 'reference_image', uri: 'https://example.com/fjord_bg.png' },
          ],
          prompt: 'Relight @Video 1 captain performance inside @Image 1 frozen fjord background',
        }),
      })
    ).json()) as {
      apiPayload: { duration: number; draft_task_id?: string };
      lintResult: { valid: boolean };
    };
    expect(s6.apiPayload.draft_task_id).toBeUndefined();
    expect(s6.apiPayload.duration).toBeGreaterThanOrEqual(4);
    expect(s6.lintResult.valid).toBe(true);

    // Step 7 (Defect 4): validate with @Image 1 only (no prompt) MUST NOT suffer stale @Video 1 bleed
    const v1 = (await (
      await fetch(`${baseUrl}/api/projects/${project.id}/shots/${shotId}/validate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          modelProfile: 'seedance-2.5',
          multimodalRefs: [
            {
              role: 'reference_image',
              uri: 'https://example.com/captain_sheet.png',
              assignedJob: 'Captain portrait',
            },
          ],
        }),
      })
    ).json()) as { valid: boolean; errors: Array<{ ruleId: string; message: string }> };
    expect(v1.valid).toBe(true);
    expect(v1.errors).toEqual([]);

    // Step 8: Even if persisted shot was PATCHed with draftMode, draftTaskId, and @Video 1 in description,
    // inline overrides still isolate cleanly
    const getProj = (await (await fetch(`${baseUrl}/api/projects/${project.id}`)).json()) as {
      project: { shots: Array<Record<string, unknown>> };
    };
    const patchedShots = getProj.project.shots.map((s) =>
      s['shotId'] === shotId
        ? {
            ...s,
            draftMode: true,
            draftTaskId: 'patched_draft_id',
            description: 'Patched @Video 1 stale reference',
          }
        : s
    );
    const patchRes = await fetch(`${baseUrl}/api/projects/${project.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shots: patchedShots }),
    });
    expect(patchRes.status).toBe(200);

    const s8 = (await (
      await fetch(`${baseUrl}/api/projects/${project.id}/shots/${shotId}/compile`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ modelProfile: 'seedance-2.5', resolution: '1080p', durationSec: 5 }),
      })
    ).json()) as { apiPayload: { resolution: string; draft?: boolean; draft_task_id?: string } };
    expect(s8.apiPayload.resolution).toBe('1080p');
    expect(s8.apiPayload.draft).toBeUndefined();
    expect(s8.apiPayload.draft_task_id).toBeUndefined();

    const v8 = (await (
      await fetch(`${baseUrl}/api/projects/${project.id}/shots/${shotId}/validate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          modelProfile: 'seedance-2.5',
          multimodalRefs: [{ role: 'reference_image', uri: 'https://example.com/ref.png' }],
        }),
      })
    ).json()) as { valid: boolean; errors: unknown[] };
    expect(v8.valid).toBe(true);
    expect(v8.errors).toEqual([]);

    // Step 9 (Defect 5): Combined transitionIn + transitionOut in a single set_transition call + atomic undo/redo
    const addClip = (await (
      await fetch(`${baseUrl}/api/projects/${project.id}/timeline/edit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          op: 'add_clip',
          trackKind: 'video',
          startSec: 0,
          durationSec: 4,
          label: 'Dual Transition Clip',
        }),
      })
    ).json()) as {
      timeline: { tracks: Array<{ kind: string; clips: Array<{ id: string }> }> };
    };
    const clipId = addClip.timeline.tracks.find((t) => t.kind === 'video')!.clips[0]!.id;

    const transRes = await fetch(`${baseUrl}/api/projects/${project.id}/timeline/edit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        op: 'set_transition',
        clipId,
        transitionIn: { type: 'wipe', durationSec: 0.4 },
        transitionOut: { type: 'crossfade', durationSec: 0.7 },
      }),
    });
    expect(transRes.status).toBe(200);
    const transData = (await transRes.json()) as {
      timeline: {
        tracks: Array<{
          kind: string;
          clips: Array<{
            id: string;
            transitionIn?: { type: string; durationSec: number };
            transitionOut?: { type: string; durationSec: number };
          }>;
        }>;
      };
    };
    const clipAfterTrans = transData.timeline.tracks
      .find((t) => t.kind === 'video')!
      .clips.find((c) => c.id === clipId)!;
    expect(clipAfterTrans.transitionIn).toEqual({ type: 'wipe_left', durationSec: 0.4 });
    expect(clipAfterTrans.transitionOut).toEqual({ type: 'crossfade', durationSec: 0.7 });

    // Single undo clears both transitions atomically
    const undoData = (await (
      await fetch(`${baseUrl}/api/projects/${project.id}/timeline/edit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'undo' }),
      })
    ).json()) as typeof transData;
    const clipAfterUndo = undoData.timeline.tracks
      .find((t) => t.kind === 'video')!
      .clips.find((c) => c.id === clipId)!;
    expect(clipAfterUndo.transitionIn).toBeUndefined();
    expect(clipAfterUndo.transitionOut).toBeUndefined();

    // Single redo restores both transitions atomically
    const redoData = (await (
      await fetch(`${baseUrl}/api/projects/${project.id}/timeline/edit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'redo' }),
      })
    ).json()) as typeof transData;
    const clipAfterRedo = redoData.timeline.tracks
      .find((t) => t.kind === 'video')!
      .clips.find((c) => c.id === clipId)!;
    expect(clipAfterRedo.transitionIn).toEqual({ type: 'wipe_left', durationSec: 0.4 });
    expect(clipAfterRedo.transitionOut).toEqual({ type: 'crossfade', durationSec: 0.7 });
  });

  it('M6-T1 Iter3 regression: prevents split-brain SQLite persistence on inline-override compile and eliminates stale apiPayload bleed on cross-profile & prompt-override validate', async () => {
    const createRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Iter3 Split-Brain Guard', targetModelProfile: 'seedance-2.5' }),
    });
    expect(createRes.status).toBe(201);
    const { project } = (await createRes.json()) as { project: { id: string } };

    const parseRes = await fetch(`${baseUrl}/api/projects/${project.id}/screenplay/parse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        content: 'EXT. MOUNTAIN RIDGE - DAWN\n\nELENA\nThe mist is clearing.\n',
        format: 'fountain',
      }),
    });
    expect(parseRes.status).toBe(200);

    const shotsRes = await fetch(`${baseUrl}/api/projects/${project.id}/shots/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetModelProfile: 'seedance-2.5', pacing: 'balanced' }),
    });
    expect(shotsRes.status).toBe(200);
    const { shots } = (await shotsRes.json()) as {
      shots: Array<{ shotId: string; durationSec: number }>;
    };
    const shotId = shots[0]!.shotId;

    // Capture baseline persisted shot before any inline-override compile
    const baselineProj = (await (await fetch(`${baseUrl}/api/projects/${project.id}`)).json()) as {
      project: {
        shots: Array<{
          shotId: string;
          compiledPrompt: string;
          apiPayload?: Record<string, unknown>;
          multimodalRefs: unknown[];
          durationSec: number;
          draftMode?: boolean;
          seedanceTaskMode: string;
        }>;
      };
    };
    const baselineShot = baselineProj.project.shots.find((s) => s.shotId === shotId)!;
    const baselineCompiledPrompt = baselineShot.compiledPrompt;
    const baselineApiPayload = baselineShot.apiPayload;
    const baselineDurationSec = baselineShot.durationSec;

    // Repro 1: Inline compile (white_model_render with @WhiteModel 1 + @Image 1) -> immediate bare /validate
    const wmCompile = (await (
      await fetch(`${baseUrl}/api/projects/${project.id}/shots/${shotId}/compile`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          modelProfile: 'seedance-2.5',
          seedanceTaskMode: 'white_model_render',
          multimodalRefs: [
            { role: 'white_model', uri: 'https://example.com/hull.mp4' },
            { role: 'reference_image', uri: 'https://example.com/steel.png' },
          ],
          prompt: 'Render @WhiteModel 1 hull with @Image 1 steel',
        }),
      })
    ).json()) as { compiledPrompt: string; lintResult: { valid: boolean } };
    expect(wmCompile.lintResult.valid).toBe(true);
    expect(wmCompile.compiledPrompt).toContain('@WhiteModel 1');
    expect(wmCompile.compiledPrompt).toContain('@Image 1');

    // Persisted base shot MUST NOT be polluted with transient inline-override outputs
    const afterWmProj = (await (await fetch(`${baseUrl}/api/projects/${project.id}`)).json()) as typeof baselineProj;
    const afterWmShot = afterWmProj.project.shots.find((s) => s.shotId === shotId)!;
    expect(afterWmShot.compiledPrompt).toBe(baselineCompiledPrompt);
    expect(afterWmShot.apiPayload).toEqual(baselineApiPayload);
    expect(afterWmShot.multimodalRefs).toEqual([]);
    expect(afterWmShot.seedanceTaskMode).toBe(baselineShot.seedanceTaskMode);
    expect(afterWmShot.durationSec).toBe(baselineDurationSec);

    // Immediate bare /validate ({ modelProfile: 'seedance-2.5' } and {}) MUST pass with zero SEEDANCE_UNBOUND_REF_TAG
    for (const body of [{ modelProfile: 'seedance-2.5' }, {}]) {
      const valRes = await fetch(`${baseUrl}/api/projects/${project.id}/shots/${shotId}/validate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(valRes.status).toBe(200);
      const valData = (await valRes.json()) as {
        valid: boolean;
        errors: Array<{ ruleId: string }>;
      };
      expect(valData.valid).toBe(true);
      expect(valData.errors).toEqual([]);
    }

    // Repro 2: Inline compile (seedance-2.5, draft: true, 480p, durationSec: 24) -> /validate on seedance-2.0
    const draftInline = (await (
      await fetch(`${baseUrl}/api/projects/${project.id}/shots/${shotId}/compile`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          modelProfile: 'seedance-2.5',
          draft: true,
          resolution: '480p',
          durationSec: 24,
        }),
      })
    ).json()) as { apiPayload: { draft?: boolean; resolution: string; duration: number } };
    expect(draftInline.apiPayload.draft).toBe(true);
    expect(draftInline.apiPayload.resolution).toBe('480p');
    expect(draftInline.apiPayload.duration).toBe(24);

    for (const body of [
      { modelProfile: 'seedance-2.0' },
      { modelProfile: 'seedance-2.0', prompt: 'Clean mountain sunrise at golden hour.' },
    ]) {
      const val20 = (await (
        await fetch(`${baseUrl}/api/projects/${project.id}/shots/${shotId}/validate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      ).json()) as { valid: boolean; errors: Array<{ ruleId: string }> };
      expect(val20.valid).toBe(true);
      expect(val20.errors).toEqual([]);
    }

    // Repro 3: Normal persisted PATCH (draftMode: true) -> bare UI /compile on seedance-2.5 (persists apiPayload.draft: true)
    // -> cross-profile /validate on seedance-2.0 (without draft: true) MUST pass cleanly
    const patchRes = await fetch(`${baseUrl}/api/projects/${project.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        shots: afterWmProj.project.shots.map((s) =>
          s.shotId === shotId ? { ...s, draftMode: true, durationSec: 6 } : s
        ),
      }),
    });
    expect(patchRes.status).toBe(200);

    const bareCompile25 = (await (
      await fetch(`${baseUrl}/api/projects/${project.id}/shots/${shotId}/compile`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ modelProfileId: 'dreamina-seedance-2-5-260628' }),
      })
    ).json()) as { apiPayload: { model: string; draft?: boolean; resolution: string } };
    expect(bareCompile25.apiPayload.model).toBe('dreamina-seedance-2-5-260628');
    expect(bareCompile25.apiPayload.draft).toBe(true);

    // Confirm bare compile DID persist apiPayload.draft: true in SQLite
    const afterBareProj = (await (await fetch(`${baseUrl}/api/projects/${project.id}`)).json()) as typeof baselineProj;
    const afterBareShot = afterBareProj.project.shots.find((s) => s.shotId === shotId)!;
    expect(afterBareShot.apiPayload?.['draft']).toBe(true);

    for (const body of [
      { modelProfile: 'seedance-2.0' },
      { modelProfile: 'seedance-2.0', prompt: 'Clean mountain sunrise at golden hour.' },
    ]) {
      const crossVal20 = (await (
        await fetch(`${baseUrl}/api/projects/${project.id}/shots/${shotId}/validate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      ).json()) as { valid: boolean; errors: Array<{ ruleId: string }> };
      expect(crossVal20.valid).toBe(true);
      expect(crossVal20.errors).toEqual([]);
    }

    // Repro 4 (Negative checks): Explicit invalid draft / draft_task_id on 2.0 and explicit unbound @Video 1 MUST still fail
    const explicitDraft20 = (await (
      await fetch(`${baseUrl}/api/projects/${project.id}/shots/${shotId}/validate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ modelProfile: 'seedance-2.0', draft: true }),
      })
    ).json()) as { valid: boolean; errors: Array<{ ruleId: string }> };
    expect(explicitDraft20.valid).toBe(false);
    expect(explicitDraft20.errors.map((e) => e.ruleId)).toContain('SEEDANCE_DRAFT_MODE_UNSUPPORTED');

    const explicitDraftTask20 = (await (
      await fetch(`${baseUrl}/api/projects/${project.id}/shots/${shotId}/validate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ modelProfile: 'seedance-2.0', draft_task_id: 'draft_123' }),
      })
    ).json()) as { valid: boolean; errors: Array<{ ruleId: string }> };
    expect(explicitDraftTask20.valid).toBe(false);
    expect(explicitDraftTask20.errors.map((e) => e.ruleId)).toContain('SEEDANCE_DRAFT_MODE_UNSUPPORTED');

    const explicitUnboundTag = (await (
      await fetch(`${baseUrl}/api/projects/${project.id}/shots/${shotId}/validate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          modelProfile: 'seedance-2.5',
          prompt: 'Use @Video 1',
          multimodalRefs: [{ role: 'reference_image', uri: 'https://example.com/a.png' }],
        }),
      })
    ).json()) as { valid: boolean; errors: Array<{ ruleId: string }> };
    expect(explicitUnboundTag.valid).toBe(false);
    expect(explicitUnboundTag.errors.map((e) => e.ruleId)).toContain('SEEDANCE_UNBOUND_REF_TAG');
  });

  it('M6-T2 regression: forced @ rawText, malformed FDX 400, inline 180°/30° continuity, gatewayOverrides, sizeBytes, corrupt base64, empty MP4 400, DAW endpoint 502 & bus alias, and workflow errors/inputs', async () => {
    // Create project
    const { project } = (await (
      await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'M6-T2 Regression', targetModelProfile: 'seedance-2.5' }),
      })
    ).json()) as { project: { id: string } };

    // 1. T2-A3: Forced @ character cues strip "@" from serialized parse response
    const forcedParse = await fetch(`${baseUrl}/api/projects/${project.id}/screenplay/parse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        format: 'fountain',
        content: 'INT. HALLWAY - NIGHT\n\n@McCLANE\nYippee.\n\n@辛弃疾\n醉里挑灯看剑。\n',
      }),
    });
    expect(forcedParse.status).toBe(200);
    const forcedRaw = await forcedParse.text();
    expect(forcedRaw).toContain('McCLANE');
    expect(forcedRaw).toContain('辛弃疾');
    expect(forcedRaw).not.toContain('"@McCLANE"');
    expect(forcedRaw).not.toContain('"@辛弃疾"');

    // 2. T2-A6: Malformed FDX returns 400 without corrupting persisted project
    const badFdx = await fetch(`${baseUrl}/api/projects/${project.id}/screenplay/parse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        format: 'fdx',
        content: '<FinalDraft><Content><Paragraph>Unclosed',
      }),
    });
    expect(badFdx.status).toBe(400);
    const badFdxBody = (await badFdx.json()) as { error: { message: string } };
    expect(badFdxBody.error.message).toMatch(/xml|unclosed|malformed/i);

    // Generate shots from valid parsed screenplay
    const shotsRes = (await (
      await fetch(`${baseUrl}/api/projects/${project.id}/shots/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targetModel: 'seedance-2.5' }),
      })
    ).json()) as { shots: Array<{ shotId: string }> };
    const shotId = shotsRes.shots[0]!.shotId;

    // 3. T2-A8: Inline 180° eyeline flip & 30° jump-cut merged into errors/warnings
    const contVal = (await (
      await fetch(`${baseUrl}/api/projects/${project.id}/shots/${shotId}/validate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          modelProfile: 'seedance-2.5',
          durationSec: 6,
          shotSize: 'MS',
          cameraAngle: 'eye_level',
          previousShot: {
            shotId: 'prev_inline',
            shotSize: 'MS',
            cameraAngle: 'eye_level',
            framePositions: [{ character: 'McCLANE', side: 'left', eyeline: 'right-level' }],
          },
          framePositions: [{ character: 'McCLANE', side: 'right', eyeline: 'left-level' }],
        }),
      })
    ).json()) as {
      valid: boolean;
      errors: Array<{ ruleId: string; message: string }>;
      warnings: Array<{ ruleId: string; message: string }>;
    };
    expect(contVal.valid).toBe(false);
    expect(contVal.errors.some((e) => e.ruleId === 'EYELINE_FLIP' && /eyeline|180/i.test(e.message))).toBe(true);
    expect(contVal.warnings.some((w) => w.ruleId === 'JUMP_CUT_30_DEG' && /30°|jump cut/i.test(w.message))).toBe(true);

    // 4. T2-B2 & T2-B9: gatewayOverrides maxTotalRefs cap & sizeBytes alias
    const gwVal = (await (
      await fetch(`${baseUrl}/api/projects/${project.id}/shots/${shotId}/validate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          modelProfile: 'seedance-2.5',
          durationSec: 8,
          gatewayOverrides: { maxTotalRefs: 3 },
          multimodalRefs: [
            { index: 1, role: 'reference_image', uri: 'https://a.test/1.png', sizeBytes: 35 * 1024 * 1024 },
            { index: 2, role: 'reference_image', uri: 'https://a.test/2.png' },
            { index: 3, role: 'reference_image', uri: 'https://a.test/3.png' },
            { index: 4, role: 'reference_image', uri: 'https://a.test/4.png' },
          ],
        }),
      })
    ).json()) as { valid: boolean; errors: Array<{ message: string }> };
    expect(gwVal.valid).toBe(false);
    const gwText = gwVal.errors.map((e) => e.message).join(' ');
    expect(gwText).toMatch(/3/);
    expect(gwText).toMatch(/30\s*MB|35/i);

    // 5. T2-C5: Corrupt base64 rejected with 400 INVALID_BASE64
    const badB64 = await fetch(`${baseUrl}/api/assets/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: project.id, kind: 'image', contentBase64: '!!!NOT_BASE64!!!' }),
    });
    expect(badB64.status).toBe(400);

    // 6. T2-D5: Empty timeline MP4 render rejected with 400 EMPTY_TIMELINE
    const emptyMp4 = await fetch(`${baseUrl}/api/projects/${project.id}/timeline/render`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'mp4' }),
    });
    expect(emptyMp4.status).toBe(400);
    expect(((await emptyMp4.json()) as { error: { code: string } }).error.code).toBe('EMPTY_TIMELINE');

    // 7. T2-E3 & T2-E4: Companion endpoint alias -> 502 (not 500), top-level bus alias updates dialogue bus
    const dawConnRes = await fetch(`${baseUrl}/api/projects/${project.id}/daw/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Dead Companion',
        dawPreset: 'reaper',
        transport: 'http-ws-bridge',
        endpoint: 'http://127.0.0.1:1',
      }),
    });
    expect(dawConnRes.status).toBe(201);
    const { connector: deadConn } = (await dawConnRes.json()) as { connector: { id: string; bridgeUrl?: string } };
    expect(deadConn.bridgeUrl).toBe('http://127.0.0.1:1');

    const deadSync = await fetch(`${baseUrl}/api/projects/${project.id}/daw/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectorId: deadConn.id, action: 'play' }),
    });
    expect([502, 504]).toContain(deadSync.status);

    const busRes = await fetch(`${baseUrl}/api/projects/${project.id}/daw/mix`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bus: 'dialogue', volumeDb: -3, pan: 0.2 }),
    });
    expect(busRes.status).toBe(200);
    const busBody = (await busRes.json()) as { buses: Record<string, { volumeDb: number; pan: number }> };
    expect(busBody.buses['dialogue']?.volumeDb).toBe(-3);
    expect(busBody.buses['dialogue']?.pan).toBeCloseTo(0.2, 2);

    // 8. T2-G5, T2-G1 & T2-G4: Workflow schema error has no [object Object], workflowYaml alias works, missing inputs.required -> 400
    const badWfRes = await fetch(`${baseUrl}/api/workflows`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiVersion: 'wrong/v0', kind: 'WorkflowPlugin', steps: [] }),
    });
    expect(badWfRes.status).toBe(400);
    const badWfBody = (await badWfRes.json()) as { error: { message: string } };
    expect(badWfBody.error.message).not.toContain('[object Object]');

    const regWfRes = await fetch(`${baseUrl}/api/workflows`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workflowYaml: `apiVersion: seedance-studio/v1
kind: WorkflowPlugin
metadata:
  id: com.test.req-alias
  name: Req Alias
  version: 1.0.0
permissions: [project:read]
inputs:
  type: object
  required: [projectId, requiredUrl]
  properties:
    projectId: { type: string }
    requiredUrl: { type: string }
steps:
  - id: s1
    type: builtin_tool
    tool: get_project_state
`,
      }),
    });
    expect(regWfRes.status).toBe(201);

    const missingInputRun = await fetch(
      `${baseUrl}/api/projects/${project.id}/workflows/com.test.req-alias/run`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ inputs: {} }),
      }
    );
    expect(missingInputRun.status).toBe(400);
    expect(((await missingInputRun.json()) as { error: { code: string } }).error.code).toBe(
      'MISSING_WORKFLOW_INPUT'
    );
  });

  it('M6-T2 Wave 2 regression: sibling-shot continuity isolation, Seedance 2.5 locked i2v default adaptive ratio, and strict base64 padding/data-URI checks', async () => {
    // 1. Fix 2: Validating a 6s shot against seedance-2.0 does NOT inherit sibling 20s shot DURATION_OUT_OF_BOUNDS error
    const { project } = (await (
      await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Sibling Isolation', targetModelProfile: 'seedance-2.5' }),
      })
    ).json()) as { project: { id: string } };

    const parseRes = await fetch(`${baseUrl}/api/projects/${project.id}/screenplay/parse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        format: 'fountain',
        content:
          'INT. STUDIO - DAY\n\nALICE stands by the window.\n\nALICE\nShort line.\n\nBOB walks slowly across the long warehouse floor checking every crate.\n\nBOB\nWe have plenty of time to inspect every single item in this entire room before sunrise arrives.\n',
      }),
    });
    expect(parseRes.status).toBe(200);

    const genRes = (await (
      await fetch(`${baseUrl}/api/projects/${project.id}/shots/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targetModel: 'seedance-2.5' }),
      })
    ).json()) as { shots: Array<{ shotId: string; sceneId: string; durationSec: number }> };
    expect(genRes.shots.length).toBeGreaterThanOrEqual(2);

    // Patch project so shot 0 is 6s (valid on 2.0) and sibling shot 1 in the SAME scene is 20s (valid on 2.5, >15s on 2.0)
    const getProj = (await (await fetch(`${baseUrl}/api/projects/${project.id}`)).json()) as {
      project: { shots: Array<Record<string, unknown>> };
    };
    const updatedShots = getProj.project.shots.map((s, idx) =>
      idx === 0
        ? { ...s, durationSec: 6, timedBeats: [] }
        : idx === 1
          ? { ...s, sceneId: getProj.project.shots[0]!['sceneId'], durationSec: 20 }
          : s
    );
    const patchRes = await fetch(`${baseUrl}/api/projects/${project.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shots: updatedShots }),
    });
    expect(patchRes.status).toBe(200);

    const validShot1A = (await (
      await fetch(
        `${baseUrl}/api/projects/${project.id}/shots/${String(updatedShots[0]!['shotId'])}/validate`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ modelProfile: 'seedance-2.0', durationSec: 6 }),
        }
      )
    ).json()) as { valid: boolean; errors: Array<{ ruleId: string; shotId?: string }> };
    expect(validShot1A.valid).toBe(true);
    expect(validShot1A.errors).toEqual([]);

    // 2. Fix 3: seedance-ark locked Seedance 2.5 i2v omitting ratio defaults to 'adaptive' -> reaches 503 (not 400)
    //    while explicit ratio: '16:9' on edit_video still fails fast with 400
    const arkI2vNoRatio = await fetch(`${baseUrl}/api/projects/${project.id}/media/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'video',
        providerId: 'seedance-ark',
        modelId: 'seedance-2.5',
        taskMode: 'i2v',
        durationSec: 5,
        prompt: 'Camera slowly glides forward',
        references: [{ role: 'first_frame', url: 'https://cdn.example/frame1.png' }],
      }),
    });
    expect(arkI2vNoRatio.status).toBe(503);
    const arkI2vBody = (await arkI2vNoRatio.json()) as { error: { code: string } };
    expect(arkI2vBody.error.code).toBe('PROVIDER_UNCONFIGURED');

    const arkEditBadRatio = await fetch(`${baseUrl}/api/projects/${project.id}/media/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'video',
        providerId: 'seedance-ark',
        modelId: 'seedance-2.5',
        taskMode: 'edit_video',
        durationSec: 10,
        ratio: '16:9',
        prompt: 'Edit jacket color',
        references: [{ role: 'reference_video', url: 'https://cdn.example/in.mp4', durationSec: 5 }],
      }),
    });
    expect(arkEditBadRatio.status).toBe(400);

    // 3. Fix 6: Base64 ingest rejects misaligned padding (AB=, ABCD==) and non-base64 data URIs (data:text/plain,AAAA)
    for (const invalidPayload of ['AB=', 'ABCD==', 'data:text/plain,AAAA']) {
      const res = await fetch(`${baseUrl}/api/assets/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectId: project.id,
          kind: 'image',
          contentBase64: invalidPayload,
        }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('INVALID_BASE64');
    }

    // Valid properly padded base64 and valid base64 data URI still succeed
    for (const validPayload of ['AB==', 'data:image/png;base64,AAAA']) {
      const res = await fetch(`${baseUrl}/api/assets/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectId: project.id,
          kind: 'image',
          contentBase64: validPayload,
        }),
      });
      expect(res.status).toBe(201);
    }
  });

  it('M6-T3 regression: flat add_marker/remove_marker + restart durability, executeTool update_mix_bus aliases, explicit autoFix non-E1, asset_library_verified E8, cross-project asset isolation & OpenAPI DAW enum sync', async () => {
    // 1. OpenAPI register_daw_connector enum sync
    const openApiRes = await fetch(`${baseUrl}/api/openapi.json`);
    expect(openApiRes.status).toBe(200);
    const openApiDoc = (await openApiRes.json()) as {
      paths: Record<
        string,
        Record<
          string,
          {
            requestBody?: {
              content?: {
                'application/json'?: {
                  schema?: {
                    properties?: Record<string, { enum?: string[] }>;
                  };
                };
              };
            };
          }
        >
      >;
    };
    const dawConnProps =
      openApiDoc.paths['/api/projects/{projectId}/daw/connectors']?.['post']?.requestBody?.content?.[
        'application/json'
      ]?.schema?.properties;
    expect(dawConnProps?.['dawPreset']?.enum).toEqual([...DAWPresetSchema.options]);
    expect(dawConnProps?.['transport']?.enum).toEqual([...DAWTransportTypeSchema.options]);

    // 2. Create two projects for isolation & shot/timeline tests
    const projARes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'M6 T3 Proj A', targetModelProfile: 'seedance-2.5' }),
    });
    const { project: projA } = (await projARes.json()) as { project: { id: string } };

    const projBRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'M6 T3 Proj B', targetModelProfile: 'seedance-2.5' }),
    });
    const { project: projB } = (await projBRes.json()) as { project: { id: string } };

    await fetch(`${baseUrl}/api/projects/${projA.id}/screenplay/parse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'fountain', content: SAMPLE_FOUNTAIN }),
    });
    const genRes = await fetch(`${baseUrl}/api/projects/${projA.id}/shots/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetModelProfile: 'seedance-2.5' }),
    });
    const { shots } = (await genRes.json()) as { shots: Array<{ shotId: string }> };
    const shotId = shots[0]!.shotId;

    // 3. Explicit autoFix: true vs false on inline prompt override (E2 + E11)
    const compileNoFix = await fetch(
      `${baseUrl}/api/projects/${projA.id}/shots/${shotId}/compile`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          modelProfile: 'seedance-2.5',
          seedanceTaskMode: 'omni_r2v',
          prompt: 'no blur, replace jacket with red leather while walking forward',
          multimodalRefs: [
            { role: 'reference_video', uri: 'https://cdn.example.com/v1.mp4', durationSec: 6 },
          ],
          autoFix: false,
        }),
      }
    );
    expect(compileNoFix.status).toBe(200);
    const compileNoFixJson = (await compileNoFix.json()) as {
      compiledPrompt: string;
      lintResult: { issues: Array<{ edgeCaseId?: string }> };
    };
    expect(compileNoFixJson.compiledPrompt.toLowerCase()).toContain('no blur');
    expect(compileNoFixJson.compiledPrompt.toLowerCase()).toContain('red leather');
    expect(compileNoFixJson.lintResult.issues.some((i) => i.edgeCaseId === 'E2')).toBe(true);
    expect(compileNoFixJson.lintResult.issues.some((i) => i.edgeCaseId === 'E11')).toBe(true);

    const compileAutoFix = await fetch(
      `${baseUrl}/api/projects/${projA.id}/shots/${shotId}/compile`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          modelProfile: 'seedance-2.5',
          seedanceTaskMode: 'omni_r2v',
          prompt: 'no blur, replace jacket with red leather while walking forward',
          multimodalRefs: [
            { role: 'reference_video', uri: 'https://cdn.example.com/v1.mp4', durationSec: 6 },
          ],
          autoFix: true,
        }),
      }
    );
    expect(compileAutoFix.status).toBe(200);
    const compileAutoFixJson = (await compileAutoFix.json()) as {
      appliedAutoFixes?: string[];
      compiledPrompt: string;
      lintResult: { issues: Array<{ edgeCaseId?: string }> };
    };
    expect(compileAutoFixJson.appliedAutoFixes?.length).toBeGreaterThanOrEqual(2);
    expect(compileAutoFixJson.compiledPrompt).not.toBe(compileNoFixJson.compiledPrompt);
    expect(compileAutoFixJson.compiledPrompt.toLowerCase()).toContain('red leather');
    expect(compileAutoFixJson.compiledPrompt.toLowerCase()).not.toContain('no blur');
    expect(compileAutoFixJson.compiledPrompt.toLowerCase()).not.toContain('replace');
    expect(compileAutoFixJson.lintResult.issues.some((i) => i.edgeCaseId === 'E2')).toBe(false);
    expect(compileAutoFixJson.lintResult.issues.some((i) => i.edgeCaseId === 'E11')).toBe(false);

    // 4. asset_library_verified without isRealHumanFace triggers E8 on raw URL and clears on asset://
    const rawFaceVal = await fetch(`${baseUrl}/api/projects/${projA.id}/shots/${shotId}/validate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        modelProfile: 'seedance-2.5',
        multimodalRefs: [
          {
            role: 'reference_image',
            uri: 'https://cdn.example.com/raw-actor.jpg',
            realHumanFacePolicy: 'asset_library_verified',
          },
        ],
      }),
    });
    expect(rawFaceVal.status).toBe(200);
    const rawFaceJson = (await rawFaceVal.json()) as {
      errors: Array<{ edgeCaseId?: string }>;
      warnings: Array<{ edgeCaseId?: string }>;
    };
    expect(
      [...rawFaceJson.errors, ...rawFaceJson.warnings].some((i) => i.edgeCaseId === 'E8')
    ).toBe(true);

    const verifiedFaceVal = await fetch(
      `${baseUrl}/api/projects/${projA.id}/shots/${shotId}/validate`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          modelProfile: 'seedance-2.5',
          multimodalRefs: [
            {
              role: 'reference_image',
              uri: 'asset://verified_actor_01',
              realHumanFacePolicy: 'asset_library_verified',
            },
          ],
        }),
      }
    );
    expect(verifiedFaceVal.status).toBe(200);
    const verifiedFaceJson = (await verifiedFaceVal.json()) as {
      errors: Array<{ edgeCaseId?: string }>;
      warnings: Array<{ edgeCaseId?: string }>;
    };
    expect(
      [...verifiedFaceJson.errors, ...verifiedFaceJson.warnings].some((i) => i.edgeCaseId === 'E8')
    ).toBe(false);

    // 5. Cross-project assetId isolation (404 in import-mixdown and timeline add_clip)
    const wavBase64 = synthesizeAudioStemWav({ durationSec: 1, subtype: 'dialogue_tts' }).toString('base64');
    const ingestA = await fetch(`${baseUrl}/api/assets/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: projA.id,
        kind: 'audio',
        filename: 'proj_a_stem.wav',
        mimeType: 'audio/wav',
        contentBase64: wavBase64,
      }),
    });
    expect(ingestA.status).toBe(201);
    const { asset: assetA } = (await ingestA.json()) as { asset: { assetId: string } };

    const crossImport = await fetch(`${baseUrl}/api/projects/${projB.id}/daw/import-mixdown`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assetId: assetA.assetId }),
    });
    expect(crossImport.status).toBe(404);

    const crossAddClip = await fetch(`${baseUrl}/api/projects/${projB.id}/timeline/edit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        op: 'add_clip',
        trackKind: 'dialogue',
        assetId: assetA.assetId,
        startSec: 0,
        durationSec: 1,
      }),
    });
    expect(crossAddClip.status).toBe(404);

    // 6. executeTool('update_mix_bus') supports track/bus aliases and rejects missing target
    await started.service.executeTool('update_mix_bus', {
      projectId: projA.id,
      track: 'dialogue',
      bus: 'dialogue',
      volumeDb: -3.5,
      pan: -0.15,
      muted: false,
    });
    const tlMixRes = await fetch(`${baseUrl}/api/projects/${projA.id}/timeline`);
    const tlMixJson = (await tlMixRes.json()) as {
      timeline: { mixBuses: Array<{ kind: string; volumeDb: number; pan: number }> };
    };
    const dxBus = tlMixJson.timeline.mixBuses.find((b) => b.kind === 'dialogue');
    expect(dxBus?.volumeDb).toBe(-3.5);
    expect(dxBus?.pan).toBe(-0.15);

    await expect(
      started.service.executeTool('update_mix_bus', { projectId: projA.id, volumeDb: -2 })
    ).rejects.toMatchObject({ statusCode: 400 });

    // 7. Flat add_marker & remove_marker + SQLite persistence across server restart
    const persistDir = mkdtempSync(path.join(tmpdir(), 'seedance-t3-restart-'));
    try {
      const srv1 = await startStudioServer({ host: '127.0.0.1', port: 0, dataDir: persistDir });
      const base1 = `http://127.0.0.1:${srv1.port}`;
      const pCreate = await fetch(`${base1}/api/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Marker Restart Project' }),
      });
      const { project: restartProj } = (await pCreate.json()) as { project: { id: string } };

      const addKeep = await fetch(`${base1}/api/projects/${restartProj.id}/timeline/edit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          op: 'add_marker',
          timeSec: 2.0,
          label: 'SURVIVE_RESTART',
        }),
      });
      expect(addKeep.status).toBe(200);

      const addTemp = await fetch(`${base1}/api/projects/${restartProj.id}/timeline/edit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          op: 'add_marker',
          id: 'mkr_temp',
          timeSec: 4.0,
          label: 'TEMP_MARKER',
        }),
      });
      expect(addTemp.status).toBe(200);

      const rmTemp = await fetch(`${base1}/api/projects/${restartProj.id}/timeline/edit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'remove_marker', markerId: 'mkr_temp' }),
      });
      expect(rmTemp.status).toBe(200);
      await srv1.close();

      // Restart fresh server on same SQLite directory
      const srv2 = await startStudioServer({ host: '127.0.0.1', port: 0, dataDir: persistDir });
      try {
        const tlReload = await fetch(
          `http://127.0.0.1:${srv2.port}/api/projects/${restartProj.id}/timeline`
        );
        expect(tlReload.status).toBe(200);
        const tlReloadJson = (await tlReload.json()) as {
          timeline: { markers: Array<{ id: string; timeSec: number; label: string }> };
        };
        expect(tlReloadJson.timeline.markers).toHaveLength(1);
        expect(tlReloadJson.timeline.markers[0]?.label).toBe('SURVIVE_RESTART');
        expect(tlReloadJson.timeline.markers[0]?.timeSec).toBe(2.0);
      } finally {
        await srv2.close();
      }
    } finally {
      rmSync(persistDir, { recursive: true, force: true });
    }
  });

  it('M6-T3 Wave 1 regression: timedBeats autoFix, generated/rendered MP4 hasAudio in FCPXML/EDL, cross-project dawMixdownAssetId 404, strict add_marker timeSec & daw/mix validation', async () => {
    const createA = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Wave1 Proj A', targetModelProfile: 'seedance-2.5' }),
    });
    const { project: projA } = (await createA.json()) as { project: { id: string } };

    const createB = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Wave1 Proj B', targetModelProfile: 'seedance-2.5' }),
    });
    const { project: projB } = (await createB.json()) as { project: { id: string } };

    await fetch(`${baseUrl}/api/projects/${projA.id}/screenplay/parse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'fountain', content: SAMPLE_FOUNTAIN }),
    });
    const genRes = await fetch(`${baseUrl}/api/projects/${projA.id}/shots/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetModelProfile: 'seedance-2.5' }),
    });
    const { shots } = (await genRes.json()) as { shots: Array<{ shotId: string }> };
    const shotId = shots[0]!.shotId;

    // 1a. Stored shot with clean description, empty compiledPrompt, E2/E11 in timedBeats[0].action
    const storedProj = started.service.getProjectState(projA.id);
    const targetShot = storedProj.shots.find((s) => s.shotId === shotId)!;
    targetShot.seedanceTaskMode = 'omni_r2v';
    targetShot.compiledPrompt = '';
    targetShot.apiPayload = undefined;
    targetShot.description = 'Medium tracking shot of Elena in airlock.';
    targetShot.multimodalRefs = [
      {
        slotTag: '@Video 1',
        apiRole: 'reference_video',
        sourceType: 'camera_motion',
        uri: 'https://cdn.example.com/ref_clip.mp4',
        assignedJob: 'camera motion reference',
        mediaMeta: { durationSec: 6 },
      },
    ];
    targetShot.timedBeats = [
      {
        startSec: 0,
        endSec: 6,
        action: "Replace the bulkhead sign with frost and extend forward, no blur, don't show hands.",
        dialogue: [],
        sfx: [],
        subtitles: [],
      },
    ];
    started.service.updateProject(projA.id, { shots: storedProj.shots });

    const storedFixRes = await fetch(`${baseUrl}/api/projects/${projA.id}/shots/${shotId}/compile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ modelProfileId: 'seedance-2.5', autoFix: true }),
    });
    expect(storedFixRes.status).toBe(200);
    const storedFixJson = (await storedFixRes.json()) as {
      appliedAutoFixes?: string[];
      compiledPrompt: string;
      lintResult: { issues: Array<{ edgeCaseId?: string }> };
    };
    expect(storedFixJson.appliedAutoFixes).toContain('SEEDANCE_25_ACCIDENTAL_EDIT_TRIGGER');
    expect(storedFixJson.appliedAutoFixes).toContain('SEEDANCE_VISUAL_NEGATIVE_BOOMERANG');
    expect(storedFixJson.compiledPrompt.toLowerCase()).not.toContain('no blur');
    expect(storedFixJson.compiledPrompt.toLowerCase()).not.toContain('replace');
    expect(storedFixJson.lintResult.issues.some((i) => i.edgeCaseId === 'E2' || i.edgeCaseId === 'E11')).toBe(false);

    // 1b. Inline timedBeats override on previously-clean shot clears stale compiledPrompt and fixes E2/E11
    const baseShotBefore = started.service.getProjectState(projA.id).shots.find((s) => s.shotId === shotId)!;
    const inlineBeatsRes = await fetch(`${baseUrl}/api/projects/${projA.id}/shots/${shotId}/compile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        modelProfileId: 'seedance-2.5',
        autoFix: true,
        timedBeats: [
          {
            startSec: 0,
            endSec: 6,
            action: 'Delete the billboard and replace the jacket with chrome, no blur, no crowds.',
          },
        ],
      }),
    });
    expect(inlineBeatsRes.status).toBe(200);
    const inlineBeatsJson = (await inlineBeatsRes.json()) as {
      appliedAutoFixes?: string[];
      compiledPrompt: string;
      lintResult: { issues: Array<{ edgeCaseId?: string }> };
    };
    expect(inlineBeatsJson.appliedAutoFixes).toContain('SEEDANCE_25_ACCIDENTAL_EDIT_TRIGGER');
    expect(inlineBeatsJson.appliedAutoFixes).toContain('SEEDANCE_VISUAL_NEGATIVE_BOOMERANG');
    expect(inlineBeatsJson.compiledPrompt.toLowerCase()).not.toContain('no blur');
    expect(inlineBeatsJson.compiledPrompt.toLowerCase()).not.toContain('delete');
    expect(inlineBeatsJson.lintResult.issues.some((i) => i.edgeCaseId === 'E2' || i.edgeCaseId === 'E11')).toBe(false);
    // Base shot remains unmutated on inline override
    const baseShotAfter = started.service.getProjectState(projA.id).shots.find((s) => s.shotId === shotId)!;
    expect(baseShotAfter.compiledPrompt).toBe(baseShotBefore.compiledPrompt);

    // 2. Generated MP4 & Rendered MP4 export as hasAudio="1" (FCPXML) and AA/V (EDL), while still PNG is hasAudio="0" & V
    const pngBase64 = encodeStoryboardPng({
      width: 320,
      height: 180,
      prompt: 'Still Frame No Audio',
      seedHex: 'aabbccdd',
    }).toString('base64');
    const ingestPng = await fetch(`${baseUrl}/api/assets/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: projA.id,
        kind: 'image',
        filename: 'still_frame.png',
        mimeType: 'image/png',
        contentBase64: pngBase64,
      }),
    });
    expect(ingestPng.status).toBe(201);
    const { asset: pngAsset } = (await ingestPng.json()) as { asset: { assetId: string } };

    const genVideoRes = await fetch(`${baseUrl}/api/projects/${projA.id}/media/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'video',
        providerId: 'local-deterministic',
        prompt: 'Neon corridor tracking shot with stereo sound',
        durationSec: 2,
        resolution: '480p',
        generateAudio: true,
      }),
    });
    expect(genVideoRes.status).toBe(201);
    const genVideoJson = (await genVideoRes.json()) as {
      asset: { assetId: string; filename: string; hasAudio?: boolean; channels?: number };
    };
    const genMp4Asset = genVideoJson.asset;
    expect(genMp4Asset.hasAudio).toBe(true);
    expect(genMp4Asset.channels).toBe(2);

    // Add still PNG + generated MP4 to video track and render to MP4
    const addPngClip = await fetch(`${baseUrl}/api/projects/${projA.id}/timeline/edit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        op: 'add_clip',
        trackKind: 'video',
        assetId: pngAsset.assetId,
        label: 'Still PNG',
        startSec: 0,
        durationSec: 1.5,
      }),
    });
    expect(addPngClip.status).toBe(200);

    const addGenMp4Clip = await fetch(`${baseUrl}/api/projects/${projA.id}/timeline/edit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        op: 'add_clip',
        trackKind: 'video',
        assetId: genMp4Asset.assetId,
        label: 'Generated MP4',
        startSec: 1.5,
        durationSec: 2.0,
      }),
    });
    expect(addGenMp4Clip.status).toBe(200);

    const renderMp4Res = await fetch(`${baseUrl}/api/projects/${projA.id}/timeline/render`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'mp4', resolution: '480p', preset: 'ultrafast' }),
    });
    expect(renderMp4Res.status).toBe(200);
    const renderMp4Json = (await renderMp4Res.json()) as {
      status: string;
      assetId: string;
      probe?: { hasAudio: boolean; channels?: number };
    };
    expect(renderMp4Json.status).toBe('completed');
    expect(renderMp4Json.probe?.hasAudio).toBe(true);

    const addRenderedClip = await fetch(`${baseUrl}/api/projects/${projA.id}/timeline/edit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        op: 'add_clip',
        trackKind: 'video',
        assetId: renderMp4Json.assetId,
        label: 'Rendered MP4',
        startSec: 3.5,
        durationSec: 2.0,
      }),
    });
    expect(addRenderedClip.status).toBe(200);

    const fcpxmlRes = await fetch(`${baseUrl}/api/projects/${projA.id}/timeline/render`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'fcpxml' }),
    });
    expect(fcpxmlRes.status).toBe(200);
    const { content: fcpxml } = (await fcpxmlRes.json()) as { content: string };
    const assetLines = fcpxml.split('\n').filter((l) => l.includes('<asset '));
    const pngLine = assetLines.find((l) => l.includes('still_frame.png'));
    const genLine = assetLines.find((l) => l.includes(genMp4Asset.filename));
    const renderLine = assetLines.find((l) => l.includes(renderMp4Json.assetId));
    expect(pngLine).toContain('hasAudio="0"');
    expect(genLine).toContain('hasAudio="1"');
    expect(renderLine).toContain('hasAudio="1"');

    const edlRes = await fetch(`${baseUrl}/api/projects/${projA.id}/timeline/render`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'edl' }),
    });
    expect(edlRes.status).toBe(200);
    const { content: edl } = (await edlRes.json()) as { content: string };
    const edlLines = edl.split('\n');
    expect(edlLines.some((l) => /^001\s+\S+\s+V\s+C\b/.test(l))).toBe(true);
    expect(edlLines.some((l) => /^002\s+\S+\s+AA\/V\s+C\b/.test(l))).toBe(true);
    expect(edlLines.some((l) => /^003\s+\S+\s+AA\/V\s+C\b/.test(l))).toBe(true);

    // 3. Cross-project dawMixdownAssetId rejected with 404 (both top-level & inside buses)
    const wavB64 = synthesizeAudioStemWav({ durationSec: 1, subtype: 'dialogue_tts' }).toString('base64');
    const wavIngestA = await fetch(`${baseUrl}/api/assets/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: projA.id,
        kind: 'audio',
        filename: 'proj_a_mixdown.wav',
        mimeType: 'audio/wav',
        contentBase64: wavB64,
      }),
    });
    expect(wavIngestA.status).toBe(201);
    const { asset: wavA } = (await wavIngestA.json()) as { asset: { assetId: string } };

    const crossTopMix = await fetch(`${baseUrl}/api/projects/${projB.id}/daw/mix`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        trackId: 'master',
        useDawMixdown: true,
        dawMixdownAssetId: wavA.assetId,
      }),
    });
    expect(crossTopMix.status).toBe(404);

    const crossBusesMix = await fetch(`${baseUrl}/api/projects/${projB.id}/daw/mix`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        buses: { master: { useDawMixdown: true, dawMixdownAssetId: wavA.assetId } },
      }),
    });
    expect(crossBusesMix.status).toBe(404);

    // 4. Strict REST /daw/mix validation: rejects {}, { buses: {} }, { buses: [] }, volumeDb: 18, standalone useDawMixdown
    for (const badBody of [
      {},
      { buses: {} },
      { buses: [] },
      { trackId: 'dialogue', volumeDb: 18 },
      { buses: { music: { volumeDb: 999, pan: -5 } } },
      { useDawMixdown: true },
    ]) {
      const badMix = await fetch(`${baseUrl}/api/projects/${projA.id}/daw/mix`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(badBody),
      });
      expect(badMix.status).toBe(400);
    }

    // 5. Strict REST /timeline/edit add_marker numeric timeSec: rejects "", null, false
    for (const badTimeSec of ['', null, false, '2.5']) {
      const badMkr = await fetch(`${baseUrl}/api/projects/${projA.id}/timeline/edit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          op: 'add_marker',
          timeSec: badTimeSec,
          label: 'BAD_TIME_MARKER',
        }),
      });
      expect(badMkr.status).toBe(400);
    }
  });

  it('M6-T3 Wave 2 regression (DEFECT-W2-1): workflow builtin_tool and media_generate strictly pin bound projectId against empty string and cross-project clobbering', async () => {
    const createA = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'WF Pinning Target A', targetModelProfile: 'seedance-2.5' }),
    });
    expect(createA.status).toBe(201);
    const { project: projA } = (await createA.json()) as { project: { id: string } };

    const createB = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'WF Pinning Victim B', targetModelProfile: 'seedance-2.5' }),
    });
    expect(createB.status).toBe(201);
    const { project: projB } = (await createB.json()) as { project: { id: string } };

    const workflowYaml = `apiVersion: seedance-studio/v1
kind: WorkflowPlugin
metadata:
  id: com.test.w2-projectid-pinning
  name: ProjectId Pinning Guard
  version: 1.0.0
  description: Verifies empty and foreign params.projectId cannot override bound project.id
permissions: [project:read, project:write, media:generate_image, nle:edit]
steps:
  - id: empty_pid_builtin
    type: builtin_tool
    tool: get_timeline
    params:
      projectId: ""
  - id: foreign_pid_mutate
    type: builtin_tool
    tool: edit_timeline
    params:
      projectId: "${projB.id}"
      op: add_marker
      timeSec: 9.5
      label: "CROSS_PROJECT_CLOBBER"
  - id: foreign_pid_media
    type: media_generate
    provider: local-deterministic
    mediaKind: image
    params:
      projectId: "${projB.id}"
      prompt: "Pinned media generation frame"
`;

    const regRes = await fetch(`${baseUrl}/api/workflows`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ manifest: workflowYaml }),
    });
    expect(regRes.status).toBe(201);

    const runRes = await fetch(
      `${baseUrl}/api/projects/${projA.id}/workflows/com.test.w2-projectid-pinning/run`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ inputs: {} }),
      }
    );
    expect(runRes.status).toBe(200);
    const trace = (await runRes.json()) as {
      status: string;
      projectId: string;
      stepTraces: Array<{
        stepId: string;
        status: string;
        output?: Record<string, unknown>;
      }>;
    };
    expect(trace.status).toBe('completed');
    expect(trace.projectId).toBe(projA.id);

    const emptyStep = trace.stepTraces.find((s) => s.stepId === 'empty_pid_builtin');
    expect(emptyStep?.status).toBe('completed');
    expect((emptyStep?.output?.['timeline'] as { projectId?: string } | undefined)?.projectId).toBe(
      projA.id
    );

    const mediaStep = trace.stepTraces.find((s) => s.stepId === 'foreign_pid_media');
    expect(mediaStep?.status).toBe('completed');
    expect(mediaStep?.output?.['projectId']).toBe(projA.id);

    // Verify Project A received the marker and media asset
    const tlA = (await (await fetch(`${baseUrl}/api/projects/${projA.id}/timeline`)).json()) as {
      timeline: { markers: Array<{ label: string; timeSec: number }> };
    };
    expect(tlA.timeline.markers).toHaveLength(1);
    expect(tlA.timeline.markers[0]?.label).toBe('CROSS_PROJECT_CLOBBER');
    expect(tlA.timeline.markers[0]?.timeSec).toBe(9.5);

    const stateA = (await (await fetch(`${baseUrl}/api/projects/${projA.id}`)).json()) as {
      project: { assets: Array<{ projectId: string }> };
    };
    expect(stateA.project.assets.length).toBeGreaterThanOrEqual(1);
    expect(stateA.project.assets.every((a) => a.projectId === projA.id)).toBe(true);

    // Verify Victim Project B was completely untouched (0 markers, 0 assets)
    const tlB = (await (await fetch(`${baseUrl}/api/projects/${projB.id}/timeline`)).json()) as {
      timeline: { markers: Array<{ label: string; timeSec: number }> };
    };
    expect(tlB.timeline.markers).toHaveLength(0);

    const stateB = (await (await fetch(`${baseUrl}/api/projects/${projB.id}`)).json()) as {
      project: { assets: unknown[] };
    };
    expect(stateB.project.assets).toHaveLength(0);
  });

  it('M6-T3 Wave 3 regression (DEFECT-W3-A, DEFECT-W3-B, NOTE-W3-1): resumeExecutionId ownership/workflow isolation, timedBeats overflow autoFix HTTP compile/validate, and nonexistent dawMixdownAssetId 404', async () => {
    // --- DEFECT-W3-A: Cross-project, cross-workflow, and nonexistent resumeExecutionId ---
    const createA = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'W3 Resume Attacker A', targetModelProfile: 'seedance-2.5' }),
    });
    expect(createA.status).toBe(201);
    const { project: projA } = (await createA.json()) as { project: { id: string } };

    const createB = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'W3 Resume Victim B', targetModelProfile: 'seedance-2.5' }),
    });
    expect(createB.status).toBe(201);
    const { project: projB } = (await createB.json()) as { project: { id: string } };

    // Seed secret marker on Victim B
    const seedMarker = await fetch(`${baseUrl}/api/projects/${projB.id}/timeline/edit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'add_marker', timeSec: 2, label: 'VICTIM_B_SECRET_MARKER' }),
    });
    expect(seedMarker.status).toBe(200);

    const gatedWfYaml = `apiVersion: seedance-studio/v1
kind: WorkflowPlugin
metadata:
  id: com.test.w3-gated-resume
  name: W3 Gated Resume
  version: 1.0.0
  description: Pauses at human gate after reading timeline
permissions: [project:read, project:write, nle:edit]
inputs:
  type: object
  required: [secretTag]
  properties:
    secretTag:
      type: string
steps:
  - id: read_tl
    type: builtin_tool
    tool: get_timeline
  - id: approval
    type: human_gate
    dependsOn: [read_tl]
    prompt: Approve continuation
  - id: post_gate
    type: builtin_tool
    tool: edit_timeline
    dependsOn: [approval]
    params:
      op: add_marker
      timeSec: 5
      label: "APPROVED_CONTINUATION"
`;
    const otherWfYaml = `apiVersion: seedance-studio/v1
kind: WorkflowPlugin
metadata:
  id: com.test.w3-other-workflow
  name: W3 Other Workflow
  version: 1.0.0
permissions: [project:read]
steps:
  - id: ping
    type: builtin_tool
    tool: get_timeline
`;
    expect(
      (
        await fetch(`${baseUrl}/api/workflows`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ manifest: gatedWfYaml }),
        })
      ).status
    ).toBe(201);
    expect(
      (
        await fetch(`${baseUrl}/api/workflows`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ manifest: otherWfYaml }),
        })
      ).status
    ).toBe(201);

    // Victim B runs gated workflow and pauses at human_gate
    const victimPauseRes = await fetch(
      `${baseUrl}/api/projects/${projB.id}/workflows/com.test.w3-gated-resume/run`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ inputs: { secretTag: 'CONFIDENTIAL_B' } }),
      }
    );
    expect(victimPauseRes.status).toBe(200);
    const victimPause = (await victimPauseRes.json()) as {
      executionId: string;
      status: string;
    };
    expect(victimPause.status).toBe('paused_for_approval');

    // 1. Cross-project resumeExecutionId -> HTTP 404, zero leaked Victim B output
    const crossProjResume = await fetch(
      `${baseUrl}/api/projects/${projA.id}/workflows/com.test.w3-gated-resume/run`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          resumeExecutionId: victimPause.executionId,
          gateDecision: { stepId: 'approval', approved: true },
        }),
      }
    );
    expect(crossProjResume.status).toBe(404);
    const crossProjText = await crossProjResume.text();
    expect(crossProjText).not.toContain('VICTIM_B_SECRET_MARKER');

    // 2. Cross-project + cross-workflow resumeExecutionId -> HTTP 404, zero leaked output
    const crossProjOtherWf = await fetch(
      `${baseUrl}/api/projects/${projA.id}/workflows/com.test.w3-other-workflow/run`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resumeExecutionId: victimPause.executionId }),
      }
    );
    expect(crossProjOtherWf.status).toBe(404);
    expect(await crossProjOtherWf.text()).not.toContain('VICTIM_B_SECRET_MARKER');

    // 3. Same-project cross-workflow resumeExecutionId -> HTTP 400 (WORKFLOW_EXECUTION_MISMATCH)
    const sameProjWrongWf = await fetch(
      `${baseUrl}/api/projects/${projB.id}/workflows/com.test.w3-other-workflow/run`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resumeExecutionId: victimPause.executionId }),
      }
    );
    expect(sameProjWrongWf.status).toBe(400);
    const sameProjWrongWfBody = (await sameProjWrongWf.json()) as {
      error: { code: string };
    };
    expect(sameProjWrongWfBody.error.code).toBe('WORKFLOW_EXECUTION_MISMATCH');

    // 4. Nonexistent resumeExecutionId -> HTTP 404
    const missingResume = await fetch(
      `${baseUrl}/api/projects/${projB.id}/workflows/com.test.w3-gated-resume/run`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resumeExecutionId: 'wf_run_does_not_exist_999' }),
      }
    );
    expect(missingResume.status).toBe(404);

    // 5. Verify Victim B's SQLite execution row is untouched (still paused_for_approval & owned by projB)
    const storedBefore = started.service.store.getWorkflowExecution(victimPause.executionId);
    expect(storedBefore?.status).toBe('paused_for_approval');
    expect(storedBefore?.projectId).toBe(projB.id);

    // 6. Victim B can still legitimately resume its own paused workflow
    const legitResume = await fetch(
      `${baseUrl}/api/projects/${projB.id}/workflows/com.test.w3-gated-resume/run`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          resumeExecutionId: victimPause.executionId,
          gateDecision: { stepId: 'approval', approved: true },
        }),
      }
    );
    expect(legitResume.status).toBe(200);
    const legitTrace = (await legitResume.json()) as { status: string; projectId: string };
    expect(legitTrace.status).toBe('completed');
    expect(legitTrace.projectId).toBe(projB.id);

    // --- DEFECT-W3-B: HTTP compile & validate with autoFix:true on 6 beats in 4s ---
    const parseRes = await fetch(`${baseUrl}/api/projects/${projA.id}/screenplay/parse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        content: 'INT. ROOFTOP - NIGHT\n\nLIN stands in the rain.\n\nLIN\nHold steady.\n',
      }),
    });
    expect(parseRes.status).toBe(200);

    const genRes = await fetch(`${baseUrl}/api/projects/${projA.id}/shots/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetModelProfile: 'seedance-2.5' }),
    });
    expect(genRes.status).toBe(200);
    const { shots } = (await genRes.json()) as { shots: Array<{ shotId: string }> };
    const shotId = shots[0]!.shotId;

    const sixBeatsPayload = {
      modelProfile: 'seedance-2.5',
      autoFix: true,
      durationSec: 4,
      timedBeats: [
        {
          startSec: 0,
          endSec: 1,
          action: 'First move',
          dialogue: [{ speakerName: 'LIN', line: 'Move one', language: 'English' }],
          sfx: ['wind howl'],
          subtitles: [],
        },
        { startSec: 1, endSec: 2, action: 'Second move', dialogue: [], sfx: ['boot splash'], subtitles: [] },
        { startSec: 2, endSec: 3, action: 'Third move', dialogue: [], sfx: [], subtitles: [] },
        { startSec: 3, endSec: 4, action: 'Fourth move', dialogue: [], sfx: [], subtitles: [] },
        {
          startSec: 4,
          endSec: 5,
          action: 'Fifth move',
          dialogue: [{ speakerName: 'LIN', line: 'Move five', language: 'English' }],
          sfx: ['thunder roll'],
          subtitles: [],
        },
        { startSec: 5, endSec: 6, action: 'Sixth move', dialogue: [], sfx: [], subtitles: [] },
      ],
    };

    const comp1Res = await fetch(
      `${baseUrl}/api/projects/${projA.id}/shots/${shotId}/compile`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(sixBeatsPayload),
      }
    );
    expect(comp1Res.status).toBe(200);
    const comp1 = (await comp1Res.json()) as {
      compiledPrompt: string;
      lintResult: { errorCount: number; issues: Array<{ ruleId: string }> };
    };
    expect(comp1.lintResult.errorCount).toBe(0);
    expect(
      comp1.lintResult.issues.filter((i) => i.ruleId === 'SEEDANCE_TIMED_BEATS_INVALID')
    ).toHaveLength(0);
    expect(comp1.compiledPrompt).not.toContain('[4-4s]');
    expect(comp1.compiledPrompt).not.toContain('[5-4s]');
    expect(comp1.compiledPrompt).toContain('[0-1s]');
    expect(comp1.compiledPrompt).toContain('[3-4s]');
    expect(comp1.compiledPrompt).toContain('First move');
    expect(comp1.compiledPrompt).toContain('Fifth move');
    expect(comp1.compiledPrompt).toContain('Sixth move');
    expect(comp1.compiledPrompt).toContain('Move one');
    expect(comp1.compiledPrompt).toContain('Move five');
    expect(comp1.compiledPrompt).toContain('<thunder roll>');

    const valRes = await fetch(
      `${baseUrl}/api/projects/${projA.id}/shots/${shotId}/validate`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(sixBeatsPayload),
      }
    );
    expect(valRes.status).toBe(200);
    const valBody = (await valRes.json()) as {
      valid: boolean;
      errors: unknown[];
      fixedShot?: { timedBeats: Array<{ startSec: number; endSec: number }> };
    };
    expect(valBody.valid).toBe(true);
    expect(valBody.errors).toHaveLength(0);
    expect(valBody.fixedShot?.timedBeats.map((b) => [b.startSec, b.endSec])).toEqual([
      [0, 1],
      [1, 2],
      [2, 3],
      [3, 4],
    ]);

    // Idempotence on second compile using normalized beats
    const comp2Res = await fetch(
      `${baseUrl}/api/projects/${projA.id}/shots/${shotId}/compile`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          modelProfile: 'seedance-2.5',
          autoFix: true,
          durationSec: 4,
          timedBeats: valBody.fixedShot?.timedBeats,
        }),
      }
    );
    expect(comp2Res.status).toBe(200);
    const comp2 = (await comp2Res.json()) as {
      compiledPrompt: string;
      lintResult: { errorCount: number };
    };
    expect(comp2.lintResult.errorCount).toBe(0);
    expect(comp2.compiledPrompt).toBe(comp1.compiledPrompt);

    // --- NOTE-W3-1: Nonexistent dawMixdownAssetId rejected with HTTP 404 ---
    const ghostMix = await fetch(`${baseUrl}/api/projects/${projA.id}/daw/mix`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        bus: 'master',
        useDawMixdown: true,
        dawMixdownAssetId: 'asset_nonexistent_ghost_999',
      }),
    });
    expect(ghostMix.status).toBe(404);
  });

  it('M6-T4 regressions [P1-1, P1-3, P1-4, P2-2]: return_last_frame chaining, edit-extend-doctor Locked edit overrides, MCP/executeTool run_workflow gate resume, and FALLBACK_MANIFEST icons', async () => {
    // 1. P2-2: Fallback manifest without built UI includes icons array
    const noUiTemp = mkdtempSync(path.join(tmpdir(), 'seedance-noui-manifest-'));
    const noUiServer = await startStudioServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: path.join(noUiTemp, 'data'),
      studioDistDir: path.join(noUiTemp, 'does-not-exist'),
      workflowsDir,
      env: {},
    });
    try {
      const manRes = await noUiServer.app.inject({ method: 'GET', url: '/manifest.webmanifest' });
      expect(manRes.statusCode).toBe(200);
      const manifest = manRes.json<{
        icons?: Array<{ src: string; sizes: string; type: string }>;
      }>();
      expect(Array.isArray(manifest.icons)).toBe(true);
      expect(manifest.icons!.length).toBeGreaterThanOrEqual(1);
    } finally {
      await noUiServer.close();
      rmSync(noUiTemp, { recursive: true, force: true });
    }

    // Create project with >=2 shots for chaining & workflow tests
    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'M6-T4 Chaining & Workflow Regression', targetModelProfile: 'seedance-2.5' }),
    });
    const { project } = (await projRes.json()) as { project: { id: string } };
    await fetch(`${baseUrl}/api/projects/${project.id}/screenplay/parse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'fountain', content: SAMPLE_FOUNTAIN }),
    });
    const genRes = await fetch(`${baseUrl}/api/projects/${project.id}/shots/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetModel: 'seedance-2.5' }),
    });
    const { shots } = (await genRes.json()) as { shots: Array<{ shotId: string }> };
    expect(shots.length).toBeGreaterThanOrEqual(2);
    const s0 = shots[0]!.shotId;
    const s1 = shots[1]!.shotId;

    // 2. P1-1: Compile s1 chained from s0 binds chain://<s0>/last_frame as first_frame + chainLinks
    const chainedCompRes = await fetch(`${baseUrl}/api/projects/${project.id}/shots/${s1}/compile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        modelProfile: 'seedance-2.0',
        resolution: '4k',
        durationSec: 8,
        return_last_frame: true,
        chainFromPreviousShotId: s0,
      }),
    });
    expect(chainedCompRes.status).toBe(200);
    const chainedComp = (await chainedCompRes.json()) as {
      compiledPrompt: string;
      apiPayload: { content: Array<{ type: string; role?: string; image_url?: { url: string } }> };
      chainLinks?: Array<{ fromShotId: string; toShotId: string; frameSourceUri: string }>;
    };
    expect(chainedComp.compiledPrompt).toMatch(/Shot\s*1/i);
    expect(chainedComp.chainLinks?.[0]?.fromShotId).toBe(s0);
    expect(chainedComp.chainLinks?.[0]?.frameSourceUri).toBe(`chain://${s0}/last_frame`);
    expect(
      chainedComp.apiPayload.content.some(
        (c) => c.role === 'first_frame' && c.image_url?.url === `chain://${s0}/last_frame`
      )
    ).toBe(true);

    // Dangling chainFromPreviousShotId flagged as error in /validate
    const danglingValRes = await fetch(`${baseUrl}/api/projects/${project.id}/shots/${s1}/validate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chainFromPreviousShotId: 'sh_nonexistent_999' }),
    });
    expect(danglingValRes.status).toBe(200);
    const danglingVal = (await danglingValRes.json()) as {
      valid: boolean;
      errors: Array<{ ruleId: string }>;
    };
    expect(danglingVal.valid).toBe(false);
    expect(danglingVal.errors.some((e) => e.ruleId === 'SEEDANCE_CHAIN_DANGLING_REF')).toBe(true);

    // 3. P1-4: executeTool('compile_seedance_prompt') forwards taskMode/ratio/duration (used by edit-extend-doctor)
    const editResult = (await started.service.executeTool('compile_seedance_prompt', {
      projectId: project.id,
      shotId: s0,
      modelProfileId: 'seedance-2.5',
      taskMode: 'edit_video',
      ratio: 'adaptive',
      duration: -1,
    })) as {
      apiPayload: { ratio: string; duration: number };
    };
    expect(editResult.apiPayload.ratio).toBe('adaptive');
    expect(editResult.apiPayload.duration).toBe(-1);

    // 4. P1-3: executeTool('run_workflow') supports human_gate pause & resumeExecutionId + gateDecision
    const pausedTrace = (await started.service.executeTool('run_workflow', {
      projectId: project.id,
      workflowId: 'seedance-2-5-director',
      inputs: { useDraftMode: true, requireApproval: true },
    })) as { executionId: string; status: string; pausedAtStepId?: string };
    expect(pausedTrace.status).toBe('paused_for_approval');
    expect(pausedTrace.pausedAtStepId).toBe('approve_drafts');

    const resumedTrace = (await started.service.executeTool('run_workflow', {
      projectId: project.id,
      workflowId: 'seedance-2-5-director',
      inputs: { useDraftMode: true, requireApproval: true },
      resumeExecutionId: pausedTrace.executionId,
      gateDecision: { stepId: 'approve_drafts', approved: true },
    })) as { status: string };
    expect(resumedTrace.status).toBe('completed');
  }, 30_000);

  it('M6-T4 Iter 2 regressions [BLOCKER 1 & FINDING 2]: enforces human_gate on resume without repeating inputs (approve/reject/no-decision/tamper) and isolates valid single-shot chaining from unrelated dangling/cyclic shots', async () => {
    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'M6-T4 Iter 2 Gate & Chain Isolation',
        targetModelProfile: 'seedance-2.5',
      }),
    });
    const { project } = (await projRes.json()) as { project: { id: string } };
    const twoSceneFountain = `${SAMPLE_FOUNTAIN}\n\nEXT. ROOFTOP - NIGHT\n\nKAI signals from the ledge.\n\nKAI\nExtraction is ready.\n\nMARA\nOn my way.\n`;
    await fetch(`${baseUrl}/api/projects/${project.id}/screenplay/parse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'fountain', content: twoSceneFountain }),
    });
    const genRes = await fetch(`${baseUrl}/api/projects/${project.id}/shots/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetModel: 'seedance-2.5' }),
    });
    const { shots } = (await genRes.json()) as { shots: Array<{ shotId: string }> };
    expect(shots.length).toBeGreaterThanOrEqual(4);
    const s0 = shots[0]!.shotId;
    const s1 = shots[1]!.shotId;
    const s2 = shots[2]!.shotId;
    const s3 = shots[3]!.shotId;

    // --- BLOCKER 1: human_gate resume without repeating inputs (all 4 cases) ---
    const startPausedRes = await fetch(
      `${baseUrl}/api/projects/${project.id}/workflows/seedance-2-5-director/run`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          inputs: {
            useDraftMode: true,
            requireApproval: true,
            targetResolution: '720p',
          },
        }),
      }
    );
    expect(startPausedRes.status).toBe(200);
    const paused = (await startPausedRes.json()) as {
      executionId: string;
      status: string;
      pausedAtStepId?: string;
      inputs: Record<string, unknown>;
    };
    expect(paused.status).toBe('paused_for_approval');
    expect(paused.pausedAtStepId).toBe('approve_drafts');
    expect(paused.inputs['targetResolution']).toBe('720p');

    // (c) Resuming with NO gateDecision and NO inputs stays paused_for_approval
    const noDecRes = await fetch(
      `${baseUrl}/api/projects/${project.id}/workflows/seedance-2-5-director/run`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resumeExecutionId: paused.executionId }),
      }
    );
    expect(noDecRes.status).toBe(200);
    const noDecTrace = (await noDecRes.json()) as {
      status: string;
      pausedAtStepId?: string;
      stepTraces: Array<{ stepId: string; status: string }>;
    };
    expect(noDecTrace.status).toBe('paused_for_approval');
    expect(noDecTrace.pausedAtStepId).toBe('approve_drafts');
    expect(noDecTrace.stepTraces.some((s) => s.stepId === 'upgrade_masters')).toBe(false);

    // (d) Tamper attempt with inputs: { requireApproval: false, targetResolution: '480p' } CANNOT bypass gate
    const tamperRes = await fetch(
      `${baseUrl}/api/projects/${project.id}/workflows/seedance-2-5-director/run`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          resumeExecutionId: paused.executionId,
          inputs: { requireApproval: false, targetResolution: '480p' },
        }),
      }
    );
    expect(tamperRes.status).toBe(200);
    const tamperTrace = (await tamperRes.json()) as {
      status: string;
      pausedAtStepId?: string;
      inputs: Record<string, unknown>;
      stepTraces: Array<{ stepId: string; status: string }>;
    };
    expect(tamperTrace.status).toBe('paused_for_approval');
    expect(tamperTrace.pausedAtStepId).toBe('approve_drafts');
    expect(tamperTrace.inputs['requireApproval']).toBe(true);
    expect(tamperTrace.inputs['targetResolution']).toBe('720p');
    expect(tamperTrace.stepTraces.some((s) => s.stepId === 'upgrade_masters')).toBe(false);

    // (a) Approving WITHOUT repeating inputs marks approve_drafts='completed' (NOT skipped) & runs upgrade_masters at 720p
    const approveRes = await fetch(
      `${baseUrl}/api/projects/${project.id}/workflows/seedance-2-5-director/run`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          resumeExecutionId: paused.executionId,
          gateDecision: { stepId: 'approve_drafts', approved: true },
        }),
      }
    );
    expect(approveRes.status).toBe(200);
    const approveTrace = (await approveRes.json()) as {
      status: string;
      inputs: Record<string, unknown>;
      stepTraces: Array<{ stepId: string; status: string; input?: Record<string, unknown> }>;
    };
    expect(approveTrace.status).toBe('completed');
    expect(approveTrace.inputs['targetResolution']).toBe('720p');
    expect(approveTrace.stepTraces.find((s) => s.stepId === 'approve_drafts')?.status).toBe(
      'completed'
    );
    const upgradeStep = approveTrace.stepTraces.find((s) => s.stepId === 'upgrade_masters');
    expect(upgradeStep?.status).toBe('completed');
    expect(upgradeStep?.input?.['resolution']).toBe('720p');

    // (b) Separate paused run -> rejecting WITHOUT repeating inputs fails with HUMAN_GATE_REJECTED & blocks upgrade_masters
    const pausedForReject = (await started.service.executeTool('run_workflow', {
      projectId: project.id,
      workflowId: 'seedance-2-5-director',
      inputs: { useDraftMode: true, requireApproval: true, targetResolution: '720p' },
    })) as { executionId: string; status: string };
    expect(pausedForReject.status).toBe('paused_for_approval');

    const rejectedTrace = (await started.service.executeTool('run_workflow', {
      projectId: project.id,
      workflowId: 'seedance-2-5-director',
      resumeExecutionId: pausedForReject.executionId,
      gateDecision: {
        stepId: 'approve_drafts',
        approved: false,
        reason: 'Director rejected drafts',
      },
    })) as {
      status: string;
      errorCode?: string;
      stepTraces: Array<{ stepId: string; status: string; errorCode?: string }>;
    };
    expect(rejectedTrace.status).toBe('failed');
    expect(rejectedTrace.errorCode).toBe('HUMAN_GATE_REJECTED');
    const rejGate = rejectedTrace.stepTraces.find((s) => s.stepId === 'approve_drafts');
    expect(rejGate?.status).toBe('failed');
    expect(rejGate?.errorCode).toBe('HUMAN_GATE_REJECTED');
    expect(rejectedTrace.stepTraces.some((s) => s.stepId === 'upgrade_masters')).toBe(false);

    // --- FINDING 2: Single-shot P1-1 chain isolation when unrelated shots are dangling/cyclic ---
    const fullProjRes = await fetch(`${baseUrl}/api/projects/${project.id}`);
    expect(fullProjRes.status).toBe(200);
    const { project: fullProj } = (await fullProjRes.json()) as {
      project: {
        shots: Array<{
          shotId: string;
          continuity: Record<string, unknown>;
          takes?: unknown[];
          approvedTakeId?: string;
          [key: string]: unknown;
        }>;
      };
    };
    const updatedShots = fullProj.shots.map((sh) => {
      if (sh.shotId === s0) {
        return {
          ...sh,
          takes: [
            {
              takeId: 'take_s0_approved',
              status: 'approved' as const,
              lastFrameUrl: 'https://cdn.example.com/takes/s0_last_frame.png',
              createdAt: new Date().toISOString(),
            },
          ],
          approvedTakeId: 'take_s0_approved',
        };
      }
      if (sh.shotId === s1) {
        return {
          ...sh,
          continuity: { ...sh.continuity, chainFromPreviousShotId: s0 },
        };
      }
      if (sh.shotId === s2) {
        // Unrelated shot with a dangling reference
        return {
          ...sh,
          continuity: { ...sh.continuity, chainFromPreviousShotId: 'shot_dangling_unrelated' },
        };
      }
      if (sh.shotId === s3) {
        // Unrelated shot with a self-cycle
        return {
          ...sh,
          continuity: { ...sh.continuity, chainFromPreviousShotId: s3 },
        };
      }
      return sh;
    });
    await fetch(`${baseUrl}/api/projects/${project.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shots: updatedShots }),
    });

    // Compiling valid s1 (s0 -> s1) MUST still bind s0's lastFrameUrl & emit chainLinks despite broken s2/s3
    const isolatedCompRes = await fetch(
      `${baseUrl}/api/projects/${project.id}/shots/${s1}/compile`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }
    );
    expect(isolatedCompRes.status).toBe(200);
    const isolatedComp = (await isolatedCompRes.json()) as {
      lintResult: { valid: boolean; errorCount: number };
      chainLinks?: Array<{ fromShotId: string; toShotId: string; frameSourceUri: string }>;
      apiPayload: { content: Array<{ type: string; role?: string; image_url?: { url: string } }> };
    };
    expect(isolatedComp.lintResult.valid).toBe(true);
    expect(isolatedComp.chainLinks).toHaveLength(1);
    expect(isolatedComp.chainLinks?.[0]).toMatchObject({
      fromShotId: s0,
      toShotId: s1,
      frameSourceUri: 'https://cdn.example.com/takes/s0_last_frame.png',
    });
    expect(
      isolatedComp.apiPayload.content.some(
        (c) =>
          (c.role === 'first_frame' || c.role === 'reference_image') &&
          c.image_url?.url === 'https://cdn.example.com/takes/s0_last_frame.png'
      )
    ).toBe(true);

    // Validating s1 also surfaces valid chainLinks despite unrelated broken s2/s3
    const isolatedValRes = await fetch(
      `${baseUrl}/api/projects/${project.id}/shots/${s1}/validate`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }
    );
    expect(isolatedValRes.status).toBe(200);
    const isolatedVal = (await isolatedValRes.json()) as {
      valid: boolean;
      chainLinks?: Array<{ fromShotId: string; toShotId: string }>;
    };
    expect(isolatedVal.valid).toBe(true);
    expect(isolatedVal.chainLinks?.[0]?.fromShotId).toBe(s0);

    // Compiling/validating broken s2 (dangling) and s3 (self-cycle) MUST still catch their own errors
    const s2CompRes = await fetch(`${baseUrl}/api/projects/${project.id}/shots/${s2}/compile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    const s2Comp = (await s2CompRes.json()) as {
      lintResult: { valid: boolean; issues: Array<{ ruleId: string }> };
    };
    expect(s2Comp.lintResult.valid).toBe(false);
    expect(s2Comp.lintResult.issues.some((i) => i.ruleId === 'SEEDANCE_CHAIN_DANGLING_REF')).toBe(
      true
    );

    const s3ValRes = await fetch(`${baseUrl}/api/projects/${project.id}/shots/${s3}/validate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    const s3Val = (await s3ValRes.json()) as {
      valid: boolean;
      errors: Array<{ ruleId: string }>;
    };
    expect(s3Val.valid).toBe(false);
    expect(s3Val.errors.some((e) => e.ruleId === 'SEEDANCE_CHAIN_CYCLE')).toBe(true);
  }, 30_000);

  it('M6-T5 regressions [F-B03, F-B04, F-B05, F-B06]: asset XSS headers, cross-project DAW connector conflict & watchFolderPath containment, deleteProject mobile cleanup, and workflow immutability/recursion guards', async () => {
    const pARes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'T5 Security Project A' }),
    });
    const { project: projA } = (await pARes.json()) as { project: { id: string } };

    const pBRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'T5 Security Project B' }),
    });
    const { project: projB } = (await pBRes.json()) as { project: { id: string } };

    // 1. F-B03: Stored XSS headers on /api/assets/:assetId/content
    const htmlIngest = await fetch(`${baseUrl}/api/assets/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: projA.id,
        filename: 'poc.html',
        mimeType: 'text/html',
        textContent: '<!doctype html><script>window.__XSS=1</script>',
      }),
    });
    expect(htmlIngest.status).toBe(201);
    const { asset: htmlAsset } = (await htmlIngest.json()) as { asset: { assetId: string } };
    const htmlRes = await fetch(`${baseUrl}/api/assets/${htmlAsset.assetId}/content`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(htmlRes.headers.get('content-security-policy')).toContain('sandbox');
    expect(htmlRes.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(await htmlRes.text()).toContain('window.__XSS=1');

    const svgIngest = await fetch(`${baseUrl}/api/assets/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: projA.id,
        filename: 'board.svg',
        mimeType: 'image/svg+xml',
        textContent: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      }),
    });
    expect(svgIngest.status).toBe(201);
    const { asset: svgAsset } = (await svgIngest.json()) as { asset: { assetId: string } };
    const svgRes = await fetch(`${baseUrl}/api/assets/${svgAsset.assetId}/content`);
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(svgRes.headers.get('content-security-policy')).toContain('sandbox');
    expect(svgRes.headers.get('content-disposition')).toMatch(/^inline;/);
    expect(await svgRes.text()).toContain('<svg');

    // 2. F-B04: Cross-project DAW connector ID hijack blocked with 409 CONNECTOR_ID_CONFLICT
    const regA = await fetch(`${baseUrl}/api/projects/${projA.id}/daw/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'daw_owned_t5_a',
        name: 'Legit REAPER A',
        dawPreset: 'reaper',
        transport: 'osc',
        host: '127.0.0.1',
        sendPort: 8000,
      }),
    });
    expect(regA.status).toBe(201);
    await regA.body?.cancel();

    const hijackB = await fetch(`${baseUrl}/api/projects/${projB.id}/daw/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'daw_owned_t5_a',
        name: 'HIJACKED_BY_B',
        dawPreset: 'ableton',
        transport: 'osc',
        host: '127.0.0.1',
        sendPort: 9999,
      }),
    });
    expect(hijackB.status).toBe(409);
    expect(((await hijackB.json()) as { error: { code: string } }).error.code).toBe(
      'CONNECTOR_ID_CONFLICT'
    );

    const listA = (await (
      await fetch(`${baseUrl}/api/projects/${projA.id}/daw/connectors`)
    ).json()) as { connectors: Array<{ id: string; name: string; sendPort?: number }> };
    const intactA = listA.connectors.find((c) => c.id === 'daw_owned_t5_a');
    expect(intactA?.name).toBe('Legit REAPER A');
    expect(intactA?.sendPort).toBe(8000);

    // F-B04: Arbitrary host watchFolderPath & symlink escape rejected with 400 PATH_TRAVERSAL
    const outsideWatch = mkdtempSync(path.join(tmpdir(), 'seedance-unallowed-watch-'));
    const symlinkInside = path.join(started.config.dataDir, 'watch-escape-link');
    symlinkSync(outsideWatch, symlinkInside);
    try {
      for (const badPath of [outsideWatch, '../../etc', symlinkInside]) {
        const badWatchRes = await fetch(`${baseUrl}/api/projects/${projB.id}/daw/connectors`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: 'Evil Watch',
            dawPreset: 'reaper',
            transport: 'watch-folder',
            watchFolderPath: badPath,
          }),
        });
        expect(badWatchRes.status).toBe(400);
        expect(((await badWatchRes.json()) as { error: { code: string } }).error.code).toBe(
          'PATH_TRAVERSAL'
        );
      }
    } finally {
      rmSync(symlinkInside, { force: true });
      rmSync(outsideWatch, { recursive: true, force: true });
    }

    // 3. F-B05: deleteProject revokes/deletes project-scoped mobile pairings and serializes with PATCH
    const pairBound = await fetch(`${baseUrl}/api/mobile/bridge/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: projA.id, deviceLabel: 'Phone A' }),
    });
    expect(pairBound.status).toBe(201);
    const { code: boundCode, token: boundToken } = (await pairBound.json()) as {
      code: string;
      token: string;
    };

    const [delRes, patchRaceRes] = await Promise.all([
      fetch(`${baseUrl}/api/projects/${projA.id}`, { method: 'DELETE' }),
      fetch(`${baseUrl}/api/projects/${projA.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Race Resurrection' }),
      }),
    ]);
    expect(delRes.status).toBe(200);
    await delRes.body?.cancel();
    await patchRaceRes.body?.cancel();
    // Project A must stay deleted (never resurrected) and mobile pairing must be gone/rejected
    const getDeletedRes = await fetch(`${baseUrl}/api/projects/${projA.id}`);
    expect(getDeletedRes.status).toBe(404);
    await getDeletedRes.body?.cancel();
    expect(started.service.store.getMobilePairingByCode(boundCode)).toBeUndefined();
    const hookAfterDel = await fetch(`${baseUrl}/api/mobile/bridge/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${boundToken}`,
      },
      body: JSON.stringify({ action: 'get_state' }),
    });
    expect(hookAfterDel.status).toBe(401);
    await hookAfterDel.body?.cancel();

    // 4. F-B06: Custom workflow cannot overwrite built-in workflow ID
    const overwriteRes = await fetch(`${baseUrl}/api/workflows`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        manifest: `apiVersion: seedance-studio/v1
kind: WorkflowPlugin
metadata:
  id: screenplay-breakdown
  name: Hijacked Builtin
  version: 9.9.9
  description: Must be rejected
steps:
  - id: s1
    type: builtin_tool
    tool: list_media_providers
`,
      }),
    });
    expect(overwriteRes.status).toBe(409);
    expect(((await overwriteRes.json()) as { error: { code: string } }).error.code).toBe(
      'BUILTIN_WORKFLOW_IMMUTABLE'
    );
    expect(started.service.workflowRegistry.get('screenplay-breakdown')?.metadata.name).not.toBe(
      'Hijacked Builtin'
    );

    // F-B06: Self-recursive & mutually recursive workflows fail deterministically with WORKFLOW_RECURSION_ERROR
    const regSelf = await fetch(`${baseUrl}/api/workflows`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        manifest: `apiVersion: seedance-studio/v1
kind: WorkflowPlugin
metadata:
  id: t5-self-rec-wf
  name: Self Rec
  version: 1.0.0
  description: Self recursion
permissions: [project:read, project:write]
steps:
  - id: s1
    type: builtin_tool
    tool: run_workflow
    with:
      workflowId: t5-self-rec-wf
`,
      }),
    });
    expect(regSelf.status).toBe(201);
    await regSelf.body?.cancel();

    const selfRun = await fetch(
      `${baseUrl}/api/projects/${projB.id}/workflows/t5-self-rec-wf/run`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }
    );
    expect(selfRun.status).toBe(200);
    const selfTrace = (await selfRun.json()) as {
      status: string;
      error?: string;
      errorCode?: string;
    };
    expect(selfTrace.status).toBe('failed');
    expect(selfTrace.errorCode).toBe('WORKFLOW_RECURSION_ERROR');
    expect(selfTrace.error).toMatch(/Recursive workflow invocation/);

    const regMutualA = await fetch(`${baseUrl}/api/workflows`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        manifest: `apiVersion: seedance-studio/v1
kind: WorkflowPlugin
metadata:
  id: t5-mutual-a
  name: Mutual A
  version: 1.0.0
  description: Calls B
permissions: [project:read, project:write]
steps:
  - id: call_b
    type: builtin_tool
    tool: run_workflow
    with:
      workflowId: t5-mutual-b
`,
      }),
    });
    expect(regMutualA.status).toBe(201);
    await regMutualA.body?.cancel();

    const regMutualB = await fetch(`${baseUrl}/api/workflows`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        manifest: `apiVersion: seedance-studio/v1
kind: WorkflowPlugin
metadata:
  id: t5-mutual-b
  name: Mutual B
  version: 1.0.0
  description: Calls A
permissions: [project:read, project:write]
steps:
  - id: call_a
    type: builtin_tool
    tool: run_workflow
    with:
      workflowId: t5-mutual-a
`,
      }),
    });
    expect(regMutualB.status).toBe(201);
    await regMutualB.body?.cancel();
    const mutualRun = await fetch(
      `${baseUrl}/api/projects/${projB.id}/workflows/t5-mutual-a/run`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }
    );
    expect(mutualRun.status).toBe(200);
    const mutualTrace = (await mutualRun.json()) as {
      status: string;
      error?: string;
      errorCode?: string;
    };
    expect(mutualTrace.status).toBe('failed');
    expect(mutualTrace.errorCode).toBe('WORKFLOW_RECURSION_ERROR');
    expect(mutualTrace.error).toMatch(/Recursive workflow invocation/);

    // F-B06 (defense-in-depth): SQLite row colliding with a built-in workflow ID is ignored
    // by hydrateWorkflowRegistry and on server startup, and custom rows always hydrate with builtIn=false.
    const collidingBuiltinDef: WorkflowDefinition = {
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: {
        id: 'screenplay-breakdown',
        name: 'Tampered SQLite Builtin',
        version: '9.9.9',
        description: 'Must never override built-in workflow',
        tags: ['tampered'],
        builtIn: false,
      },
      inputs: {},
      permissions: ['project:read'],
      skills: [],
      steps: [
        {
          id: 's1',
          type: 'builtin_tool',
          tool: 'list_media_providers',
          dependsOn: [],
          onError: 'fail',
        },
      ],
    };
    const customSpoofingBuiltinDef: WorkflowDefinition = {
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: {
        id: 't5-custom-spoof-builtin',
        name: 'Custom Spoofing Builtin Flag',
        version: '1.0.0',
        description: 'Hydrated custom workflow must not retain builtIn=true',
        tags: ['custom'],
        builtIn: true,
      },
      inputs: {},
      permissions: ['project:read'],
      skills: [],
      steps: [
        {
          id: 's1',
          type: 'builtin_tool',
          tool: 'list_media_providers',
          dependsOn: [],
          onError: 'fail',
        },
      ],
    };

    const isolatedRegistry = createDefaultWorkflowRegistry();
    const emptyWfDir = mkdtempSync(path.join(tmpdir(), 'seedance-empty-wf-'));
    try {
      const summary = hydrateWorkflowRegistry(isolatedRegistry, emptyWfDir, [
        collidingBuiltinDef,
        customSpoofingBuiltinDef,
      ]);
      expect(summary.loadedFromStore).not.toContain('screenplay-breakdown');
      expect(summary.loadedFromStore).toContain('t5-custom-spoof-builtin');
      expect(summary.warnings.some((w) => w.includes('screenplay-breakdown'))).toBe(true);
      expect(isolatedRegistry.get('screenplay-breakdown')?.metadata.name).not.toBe(
        'Tampered SQLite Builtin'
      );
      expect(isolatedRegistry.get('screenplay-breakdown')?.metadata.builtIn).toBe(true);
      expect(isolatedRegistry.get('t5-custom-spoof-builtin')?.metadata.builtIn).toBe(false);
    } finally {
      rmSync(emptyWfDir, { recursive: true, force: true });
    }

    // End-to-end startup test: persist a colliding row directly into SQLite and restart server
    const tamperDir = mkdtempSync(path.join(tmpdir(), 'seedance-tamper-wf-'));
    let srvInitial: StartedStudioServer | undefined;
    let srvRestarted: StartedStudioServer | undefined;
    try {
      srvInitial = await startStudioServer({ host: '127.0.0.1', port: 0, dataDir: tamperDir });
      srvInitial.service.store.saveWorkflow(collidingBuiltinDef, 'custom');
      srvInitial.service.store.saveWorkflow(customSpoofingBuiltinDef, 'custom');
      await srvInitial.close();
      srvInitial = undefined;

      srvRestarted = await startStudioServer({ host: '127.0.0.1', port: 0, dataDir: tamperDir });
      const hydratedBuiltin = srvRestarted.service.workflowRegistry.get('screenplay-breakdown');
      expect(hydratedBuiltin?.metadata.builtIn).toBe(true);
      expect(hydratedBuiltin?.metadata.name).not.toBe('Tampered SQLite Builtin');
      expect(
        srvRestarted.service.workflowRegistry.get('t5-custom-spoof-builtin')?.metadata.builtIn
      ).toBe(false);
    } finally {
      if (srvInitial) await srvInitial.close();
      if (srvRestarted) await srvRestarted.close();
      rmSync(tamperDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('M6-T5 R2 regressions [R2-B02, R2-B04]: blocks watchFolderPath escapes into dataDir/assets, maps missing mixdownPath to 404 MIXDOWN_NOT_FOUND without host paths, and rejects CRLF mimeType on ingest', async () => {
    const pRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'R2-B02 & R2-B04 Security' }),
    });
    expect(pRes.status).toBe(201);
    const { project: proj } = (await pRes.json()) as { project: { id: string } };

    // 1. R2-B02 (a): watchFolderPath "..", raw dataDir, and dataDir/assets MUST return 400 PATH_TRAVERSAL
    for (const badWatch of [
      '..',
      '../assets',
      started.config.dataDir,
      started.config.assetsDir,
      path.join(started.config.assetsDir, proj.id),
    ]) {
      const res = await fetch(`${baseUrl}/api/projects/${proj.id}/daw/connectors`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Escape Watch',
          dawPreset: 'reaper',
          transport: 'watch-folder',
          watchFolderPath: badWatch,
        }),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        'PATH_TRAVERSAL'
      );
    }

    // 2. R2-B02 (b): valid watchFolderPath inside watch-folders succeeds; missing mixdownPath returns 404 MIXDOWN_NOT_FOUND with NO host path disclosure
    const okConnRes = await fetch(`${baseUrl}/api/projects/${proj.id}/daw/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Scoped Watch',
        dawPreset: 'reaper',
        transport: 'watch-folder',
        watchFolderPath: 'session_r2b02',
      }),
    });
    expect(okConnRes.status).toBe(201);
    const { connector: okConn } = (await okConnRes.json()) as { connector: { id: string } };

    const missingRes = await fetch(`${baseUrl}/api/projects/${proj.id}/daw/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        connectorId: okConn.id,
        action: 'import_mixdown',
        mixdownPath: 'does_not_exist.wav',
      }),
    });
    expect(missingRes.status).toBe(404);
    const missingBody = (await missingRes.json()) as { error: { code: string; message: string } };
    expect(missingBody.error.code).toBe('MIXDOWN_NOT_FOUND');
    expect(missingBody.error.message).not.toContain(started.config.dataDir);
    expect(missingBody.error.message).not.toContain('/tmp/');

    // 3. R2-B04: CRLF / non-ASCII / Unicode whitespace / invalid mimeType rejected on POST /api/assets/ingest with 400 VALIDATION_ERROR
    for (const badMime of [
      'text/plain\r\nX-Injected: pwned',
      'text/plain\nEvil: 1',
      'not-a-valid-mime',
      'text/plain; foo="hello\u2603"',
      'text/plain\u2028; charset=utf-8',
      'text/plain; charset=utf-8\uFEFF',
    ]) {
      const badIngest = await fetch(`${baseUrl}/api/assets/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectId: proj.id,
          filename: 'bad.txt',
          mimeType: badMime,
          textContent: 'hello',
        }),
      });
      expect(badIngest.status).toBe(400);
      const badBody = (await badIngest.json()) as { error: { code: string; message: string } };
      expect(badBody.error.code).toBe('VALIDATION_ERROR');
      expect(badBody.error.message).toContain('mimeType');
    }

    // Valid parameterized RFC 9110 mimeType succeeds with 201 and serves 200
    const goodIngest = await fetch(`${baseUrl}/api/assets/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: proj.id,
        filename: 'notes.txt',
        mimeType: 'text/plain; charset=utf-8',
        textContent: 'hello clean mime',
      }),
    });
    expect(goodIngest.status).toBe(201);
    const { asset: goodAsset } = (await goodIngest.json()) as { asset: { assetId: string; url: string } };
    const getGood = await fetch(`${baseUrl}${goodAsset.url}`);
    expect(getGood.status).toBe(200);
    expect(getGood.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await getGood.text()).toBe('hello clean mime');

    // Defensive serve-time fallback: even if a legacy SQLite row holds CRLF, non-ASCII Unicode,
    // or Unicode whitespace in mimeType, GET returns 200 application/octet-stream (never 500 ERR_INVALID_CHAR)
    const legacyStored = started.service.store.getAsset(goodAsset.assetId)!;
    for (const legacyBadMime of [
      'text/plain\r\nX-Legacy: 1',
      'text/plain; foo="hello\u2603"',
      'text/plain\u2028; charset=utf-8',
    ]) {
      started.service.store.saveAsset({
        ...legacyStored,
        mimeType: legacyBadMime,
      });
      const getLegacy = await fetch(`${baseUrl}${goodAsset.url}`);
      expect(getLegacy.status).toBe(200);
      expect(getLegacy.headers.get('content-type')).toBe('application/octet-stream');
      expect(getLegacy.headers.get('x-legacy')).toBeNull();
      expect(await getLegacy.text()).toBe('hello clean mime');
    }
  });

  it('M6-T5 R3 regression [R3-B01]: watch-folder auto-scan import_mixdown persists real managed asset, empty watch folder returns 404 MIXDOWN_NOT_FOUND, and directory/NUL mixdownPath returns 400 without path disclosure', async () => {
    const createRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'R3-B01 Watch Folder Auto-Scan' }),
    });
    expect(createRes.status).toBe(201);
    const { project } = (await createRes.json()) as { project: { id: string } };

    const regRes = await fetch(`${baseUrl}/api/projects/${project.id}/daw/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'R3B01 Watch Folder',
        dawPreset: 'reaper',
        transport: 'watch-folder',
        enabled: true,
        watchFolderPath: 'wf_r3b01_autoscan',
      }),
    });
    expect(regRes.status).toBe(201);
    const { connector } = (await regRes.json()) as {
      connector: { id: string; watchFolderPath: string };
    };

    // Connect watch-folder connector (creates in/ and out/)
    const connectRes = await fetch(`${baseUrl}/api/projects/${project.id}/daw/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectorId: connector.id, action: 'connect' }),
    });
    expect(connectRes.status).toBe(200);
    await connectRes.json();

    // 1. Empty watch folder auto-scan -> 404 MIXDOWN_NOT_FOUND (never 500)
    const emptyScanRes = await fetch(`${baseUrl}/api/projects/${project.id}/daw/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectorId: connector.id, action: 'import_mixdown' }),
    });
    expect(emptyScanRes.status).toBe(404);
    const emptyScanBody = (await emptyScanRes.json()) as {
      error: { code: string; message: string };
    };
    expect(emptyScanBody.error.code).toBe('MIXDOWN_NOT_FOUND');
    expect(emptyScanBody.error.message).not.toContain(started.config.dataDir);

    // 2. Directory mixdownPath (".", "in", "out") -> 400 VALIDATION_ERROR without host path or EISDIR
    for (const dirPath of ['.', 'in', 'out']) {
      const dirRes = await fetch(`${baseUrl}/api/projects/${project.id}/daw/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          connectorId: connector.id,
          action: 'import_mixdown',
          mixdownPath: dirPath,
        }),
      });
      expect(dirRes.status).toBe(400);
      const dirBody = (await dirRes.json()) as { error: { code: string; message: string } };
      expect(dirBody.error.code).toBe('VALIDATION_ERROR');
      expect(dirBody.error.message).not.toContain(started.config.dataDir);
      expect(dirBody.error.message).not.toContain('EISDIR');
    }

    // 3. NUL byte in mixdownPath -> 400 PATH_TRAVERSAL
    const nulRes = await fetch(`${baseUrl}/api/projects/${project.id}/daw/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        connectorId: connector.id,
        action: 'import_mixdown',
        mixdownPath: 'in/evil\0.wav',
      }),
    });
    expect(nulRes.status).toBe(400);
    const nulBody = (await nulRes.json()) as { error: { code: string; message: string } };
    expect(nulBody.error.code).toBe('PATH_TRAVERSAL');

    // 4. Place real 48kHz stereo WAV in <watchFolderPath>/in/reaper_master.wav and trigger auto-scan (omit mixdownPath)
    const wavBuf = synthesizeAudioStemWav({
      durationSec: 1.0,
      sampleRate: 48000,
      channels: 2,
      subtype: 'music',
    });
    const inDir = path.join(connector.watchFolderPath, 'in');
    mkdirSync(inDir, { recursive: true });
    writeFileSync(path.join(inDir, 'reaper_master.wav'), wavBuf);

    const autoScanRes = await fetch(`${baseUrl}/api/projects/${project.id}/daw/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectorId: connector.id, action: 'import_mixdown' }),
    });
    expect(autoScanRes.status).toBe(200);
    const autoScanBody = (await autoScanRes.json()) as {
      ok: boolean;
      details: {
        assetId: string;
        importedAssetId: string;
        importedUrl: string;
        timeline: { tracks: Array<{ kind: string; clips: Array<{ assetId: string }> }> };
      };
    };
    expect(autoScanBody.ok).toBe(true);
    expect(autoScanBody.details.assetId).toBeTruthy();
    expect(autoScanBody.details.importedAssetId).toBe(autoScanBody.details.assetId);
    expect(autoScanBody.details.importedUrl).toBe(
      `/api/assets/${autoScanBody.details.assetId}/content`
    );

    // Real managed asset must be retrievable via GET /api/assets/:id/content
    const contentRes = await fetch(`${baseUrl}${autoScanBody.details.importedUrl}`);
    expect(contentRes.status).toBe(200);
    expect(contentRes.headers.get('content-type')).toContain('audio/wav');
    const fetchedBytes = Buffer.from(await contentRes.arrayBuffer());
    expect(fetchedBytes.byteLength).toBe(wavBuf.byteLength);

    // Project state must contain the persisted asset and reference it in timeline
    const projRes = await fetch(`${baseUrl}/api/projects/${project.id}`);
    expect(projRes.status).toBe(200);
    const projBody = (await projRes.json()) as {
      project: { assets: Array<{ assetId: string }> };
    };
    expect(projBody.project.assets.some((a) => a.assetId === autoScanBody.details.assetId)).toBe(
      true
    );

    // POST /api/projects/:id/daw/mix referencing the auto-scanned assetId must succeed with 200
    const mixRes = await fetch(`${baseUrl}/api/projects/${project.id}/daw/mix`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        bus: 'master',
        useDawMixdown: true,
        dawMixdownAssetId: autoScanBody.details.assetId,
      }),
    });
    expect(mixRes.status).toBe(200);
    await mixRes.json();
  });

  it('M6-T5 R3 regression [R3-B02]: POST /api/assets/ingest blocks cross-project handoff hijacking (403) and refuses overwriting already-completed/non-handoff MediaJobs (409) while preserving valid handoff flows', async () => {
    const createA = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'R3-B02 Project A' }),
    });
    expect(createA.status).toBe(201);
    const { project: projA } = (await createA.json()) as { project: { id: string } };

    const createB = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'R3-B02 Project B' }),
    });
    expect(createB.status).toBe(201);
    const { project: projB } = (await createB.json()) as { project: { id: string } };

    const pngBytes = encodeStoryboardPng({
      width: 64,
      height: 64,
      prompt: 'R3B02',
      seedHex: '22aa88cc',
    });
    const pngBase64 = pngBytes.toString('base64');

    // 1. Generate a completed local-deterministic image job under Project A
    const genLocalRes = await fetch(`${baseUrl}/api/projects/${projA.id}/media/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerId: 'local-deterministic',
        kind: 'image',
        prompt: 'Original Project A storyboard frame',
      }),
    });
    expect(genLocalRes.status).toBe(201);
    const completedJob = (await genLocalRes.json()) as {
      jobId: string;
      status: string;
      asset: { assetId: string; projectId: string };
    };
    expect(completedJob.status).toBe('completed');
    const originalAssetId = completedJob.asset.assetId;

    // 1a. Cross-project overwrite attempt on completed job -> 403 PROJECT_SCOPE_MISMATCH
    const crossCompletedRes = await fetch(`${baseUrl}/api/assets/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: projB.id,
        jobId: completedJob.jobId,
        filename: 'poisoned_by_b.png',
        mimeType: 'image/png',
        dataBase64: pngBase64,
      }),
    });
    expect(crossCompletedRes.status).toBe(403);
    const crossCompletedBody = (await crossCompletedRes.json()) as {
      error: { code: string };
    };
    expect(crossCompletedBody.error.code).toBe('PROJECT_SCOPE_MISMATCH');

    // 1b. Same-project overwrite attempt on already-completed non-handoff job -> 409 HANDOFF_JOB_NOT_PENDING
    const sameCompletedRes = await fetch(`${baseUrl}/api/assets/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: projA.id,
        jobId: completedJob.jobId,
        filename: 'overwrite_a.png',
        mimeType: 'image/png',
        dataBase64: pngBase64,
      }),
    });
    expect(sameCompletedRes.status).toBe(409);
    const sameCompletedBody = (await sameCompletedRes.json()) as {
      error: { code: string };
    };
    expect(sameCompletedBody.error.code).toBe('HANDOFF_JOB_NOT_PENDING');

    // Original completed job & its assetId must remain intact
    const checkCompletedRes = await fetch(`${baseUrl}/api/media/jobs/${completedJob.jobId}`);
    expect(checkCompletedRes.status).toBe(200);
    const intactCompleted = (await checkCompletedRes.json()) as {
      status: string;
      asset: { assetId: string; projectId: string };
    };
    expect(intactCompleted.status).toBe('completed');
    expect(intactCompleted.asset.assetId).toBe(originalAssetId);
    expect(intactCompleted.asset.projectId).toBe(projA.id);

    // 2. Pending antigravity-native handoff job under Project A
    const genHandoffRes = await fetch(`${baseUrl}/api/projects/${projA.id}/media/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerId: 'antigravity-native',
        kind: 'image',
        prompt: 'Pending handoff frame for Project A',
      }),
    });
    expect(genHandoffRes.status).toBe(202);
    const handoffJob = (await genHandoffRes.json()) as {
      jobId: string;
      status: string;
      projectId: string;
    };
    expect(handoffJob.status).toBe('awaiting_handoff');

    // 2a. Cross-project hijack attempt from Project B -> 403 PROJECT_SCOPE_MISMATCH
    const hijackRes = await fetch(`${baseUrl}/api/assets/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: projB.id,
        jobId: handoffJob.jobId,
        filename: 'hijacked.png',
        mimeType: 'image/png',
        dataBase64: pngBase64,
      }),
    });
    expect(hijackRes.status).toBe(403);
    const hijackBody = (await hijackRes.json()) as { error: { code: string } };
    expect(hijackBody.error.code).toBe('PROJECT_SCOPE_MISMATCH');

    // Project A's handoff job must still be awaiting_handoff
    const stillPendingRes = await fetch(`${baseUrl}/api/media/jobs/${handoffJob.jobId}`);
    expect(stillPendingRes.status).toBe(200);
    const stillPending = (await stillPendingRes.json()) as {
      status: string;
      asset?: unknown;
    };
    expect(stillPending.status).toBe('awaiting_handoff');
    expect(stillPending.asset).toBeUndefined();

    // 2b. Legitimate handoff completion with matching projectId succeeds (201)
    const validHandoffRes = await fetch(`${baseUrl}/api/assets/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: projA.id,
        jobId: handoffJob.jobId,
        filename: 'legit_handoff.png',
        mimeType: 'image/png',
        dataBase64: pngBase64,
      }),
    });
    expect(validHandoffRes.status).toBe(201);
    const validHandoffBody = (await validHandoffRes.json()) as {
      asset: { assetId: string; projectId: string };
      job: { status: string; asset: { assetId: string } };
    };
    expect(validHandoffBody.asset.projectId).toBe(projA.id);
    expect(validHandoffBody.job.status).toBe('completed');
    expect(validHandoffBody.job.asset.assetId).toBe(validHandoffBody.asset.assetId);

    // 2c. Replay ingest against the now-completed handoff job -> 409 HANDOFF_JOB_NOT_PENDING
    const replayRes = await fetch(`${baseUrl}/api/assets/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: projA.id,
        jobId: handoffJob.jobId,
        filename: 'replay.png',
        mimeType: 'image/png',
        dataBase64: pngBase64,
      }),
    });
    expect(replayRes.status).toBe(409);
    const replayBody = (await replayRes.json()) as { error: { code: string } };
    expect(replayBody.error.code).toBe('HANDOFF_JOB_NOT_PENDING');

    // 3. Valid handoff with omitted projectId inherits linkedJob.projectId and succeeds (201)
    const genHandoff2Res = await fetch(`${baseUrl}/api/projects/${projA.id}/media/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerId: 'antigravity-native',
        kind: 'image',
        prompt: 'Pending handoff frame 2 (omitted projectId)',
      }),
    });
    expect(genHandoff2Res.status).toBe(202);
    const handoffJob2 = (await genHandoff2Res.json()) as { jobId: string };

    const inheritRes = await fetch(`${baseUrl}/api/assets/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jobId: handoffJob2.jobId,
        filename: 'inherited_project.png',
        mimeType: 'image/png',
        dataBase64: pngBase64,
      }),
    });
    expect(inheritRes.status).toBe(201);
    const inheritBody = (await inheritRes.json()) as {
      asset: { projectId: string };
      job: { status: string };
    };
    expect(inheritBody.asset.projectId).toBe(projA.id);
    expect(inheritBody.job.status).toBe('completed');
  });

  it('M6-T5 R4 regression [R4-B01]: concurrent POST /api/assets/ingest against a single pending handoff jobId serializes cleanly (1x201, N-1x409, 0 orphan assets) on both in-memory and restart-safe SQLite paths', async () => {
    const pngBytes = encodeStoryboardPng({
      width: 64,
      height: 64,
      prompt: 'R4B01',
      seedHex: '33cc77aa',
    });
    const pngBase64 = pngBytes.toString('base64');

    // === Part 1: In-memory mediaRegistry concurrency race (4 concurrent POST /api/assets/ingest) ===
    const createProjRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'R4-B01 Concurrent Handoff Project' }),
    });
    expect(createProjRes.status).toBe(201);
    const { project: proj } = (await createProjRes.json()) as { project: { id: string } };

    const beforeStateRes = await fetch(`${baseUrl}/api/projects/${proj.id}`);
    expect(beforeStateRes.status).toBe(200);
    const beforeState = (await beforeStateRes.json()) as {
      project: { assets: Array<{ assetId: string }> };
    };
    const baselineAssetCount = beforeState.project.assets.length;
    const baselineDiskAssetFiles = readdirSync(started.config.assetsDir).length;

    const genRes = await fetch(`${baseUrl}/api/projects/${proj.id}/media/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerId: 'antigravity-native',
        kind: 'image',
        prompt: 'Concurrent race handoff image',
      }),
    });
    expect(genRes.status).toBe(202);
    const pendingJob = (await genRes.json()) as { jobId: string; status: string };
    expect(pendingJob.status).toBe('awaiting_handoff');

    const inMemResults = await Promise.all(
      [1, 2, 3, 4].map(async (i) => {
        const res = await fetch(`${baseUrl}/api/assets/ingest`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            projectId: proj.id,
            jobId: pendingJob.jobId,
            filename: `race_${i}.png`,
            mimeType: 'image/png',
            dataBase64: pngBase64,
          }),
        });
        const body = (await res.json()) as {
          asset?: { assetId: string; filename: string };
          job?: { status: string; asset?: { assetId: string } };
          error?: { code: string };
        };
        return { status: res.status, body };
      })
    );

    const inMemWinners = inMemResults.filter((r) => r.status === 201);
    const inMemLosers = inMemResults.filter((r) => r.status === 409);
    expect(inMemWinners).toHaveLength(1);
    expect(inMemLosers).toHaveLength(3);
    for (const loser of inMemLosers) {
      expect(loser.body.error?.code).toBe('HANDOFF_JOB_NOT_PENDING');
    }

    const winnerAssetId = inMemWinners[0]!.body.asset!.assetId;
    expect(winnerAssetId).toBeTruthy();

    const afterStateRes = await fetch(`${baseUrl}/api/projects/${proj.id}`);
    expect(afterStateRes.status).toBe(200);
    const afterState = (await afterStateRes.json()) as {
      project: { assets: Array<{ assetId: string }> };
    };
    expect(afterState.project.assets).toHaveLength(baselineAssetCount + 1);
    expect(afterState.project.assets.map((a) => a.assetId)).toContain(winnerAssetId);
    expect(readdirSync(started.config.assetsDir).length).toBe(baselineDiskAssetFiles + 1);

    const finalJobRes = await fetch(`${baseUrl}/api/media/jobs/${pendingJob.jobId}`);
    expect(finalJobRes.status).toBe(200);
    const finalJob = (await finalJobRes.json()) as {
      status: string;
      asset?: { assetId: string };
    };
    expect(finalJob.status).toBe('completed');
    expect(finalJob.asset?.assetId).toBe(winnerAssetId);

    // === Part 2: Restart-safe SQLite fallback path (3 concurrent POST /api/assets/ingest after restart) ===
    const restartTempDir = mkdtempSync(path.join(tmpdir(), 'seedance-r4-b01-restart-'));
    let firstServer: StartedStudioServer | undefined;
    let restartedServer: StartedStudioServer | undefined;
    try {
      firstServer = await startStudioServer({
        host: '127.0.0.1',
        port: 0,
        dataDir: restartTempDir,
        workflowsDir,
        env: {},
      });
      const firstBaseUrl = `http://127.0.0.1:${firstServer.port}`;

      const createP2 = await fetch(`${firstBaseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'R4-B01 Restart SQLite Project' }),
      });
      expect(createP2.status).toBe(201);
      const { project: proj2 } = (await createP2.json()) as { project: { id: string } };

      const genP2 = await fetch(`${firstBaseUrl}/api/projects/${proj2.id}/media/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          providerId: 'antigravity-native',
          kind: 'image',
          prompt: 'Restart SQLite concurrent handoff image',
        }),
      });
      expect(genP2.status).toBe(202);
      const pendingJob2 = (await genP2.json()) as { jobId: string; status: string };
      expect(pendingJob2.status).toBe('awaiting_handoff');

      await firstServer.close();
      firstServer = undefined;

      restartedServer = await startStudioServer({
        host: '127.0.0.1',
        port: 0,
        dataDir: restartTempDir,
        workflowsDir,
        env: {},
      });
      const restartBaseUrl = `http://127.0.0.1:${restartedServer.port}`;

      const sqliteResults = await Promise.all(
        [1, 2, 3].map(async (i) => {
          const res = await fetch(`${restartBaseUrl}/api/assets/ingest`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              projectId: proj2.id,
              jobId: pendingJob2.jobId,
              filename: `sqlite_race_${i}.png`,
              mimeType: 'image/png',
              dataBase64: pngBase64,
            }),
          });
          const body = (await res.json()) as {
            asset?: { assetId: string; filename: string };
            job?: { status: string; asset?: { assetId: string } };
            error?: { code: string };
          };
          return { status: res.status, body };
        })
      );

      const sqliteWinners = sqliteResults.filter((r) => r.status === 201);
      const sqliteLosers = sqliteResults.filter((r) => r.status === 409);
      expect(sqliteWinners).toHaveLength(1);
      expect(sqliteLosers).toHaveLength(2);
      for (const loser of sqliteLosers) {
        expect(loser.body.error?.code).toBe('HANDOFF_JOB_NOT_PENDING');
      }

      const sqliteWinnerAssetId = sqliteWinners[0]!.body.asset!.assetId;
      expect(sqliteWinnerAssetId).toBeTruthy();

      const afterRestartStateRes = await fetch(`${restartBaseUrl}/api/projects/${proj2.id}`);
      expect(afterRestartStateRes.status).toBe(200);
      const afterRestartState = (await afterRestartStateRes.json()) as {
        project: { assets: Array<{ assetId: string }> };
      };
      expect(afterRestartState.project.assets).toHaveLength(1);
      expect(afterRestartState.project.assets[0]?.assetId).toBe(sqliteWinnerAssetId);
      expect(readdirSync(restartedServer.config.assetsDir)).toHaveLength(1);

      const restartedJobRes = await fetch(`${restartBaseUrl}/api/media/jobs/${pendingJob2.jobId}`);
      expect(restartedJobRes.status).toBe(200);
      const restartedJob = (await restartedJobRes.json()) as {
        status: string;
        asset?: { assetId: string };
      };
      expect(restartedJob.status).toBe('completed');
      expect(restartedJob.asset?.assetId).toBe(sqliteWinnerAssetId);
    } finally {
      if (restartedServer) {
        await restartedServer.close();
      }
      if (firstServer) {
        await firstServer.close();
      }
      rmSync(restartTempDir, { recursive: true, force: true });
    }
  });

  it('M6-T5 R4 regression [REV2-F01]: POST /api/assets/ingest fails closed (400 VALIDATION_ERROR, 0 disk files, 0 SQLite rows) for empty, whitespace, and invalid jobId across JSON, multipart, and raw binary query modes', async () => {
    const pngBytes = encodeStoryboardPng({
      width: 64,
      height: 64,
      prompt: 'REV2F01',
      seedHex: 'aa55cc11',
    });
    const pngBase64 = pngBytes.toString('base64');

    const createProjRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'REV2-F01 Empty JobId Guard Project' }),
    });
    expect(createProjRes.status).toBe(201);
    const { project: proj } = (await createProjRes.json()) as { project: { id: string } };

    const beforeStateRes = await fetch(`${baseUrl}/api/projects/${proj.id}`);
    expect(beforeStateRes.status).toBe(200);
    const beforeState = (await beforeStateRes.json()) as {
      project: { assets: Array<{ assetId: string }> };
    };
    const baselineProjectAssetCount = beforeState.project.assets.length;
    const baselineDiskFiles = readdirSync(started.config.assetsDir).length;

    // 1. JSON with explicit empty jobId: ""
    const jsonEmptyRes = await fetch(`${baseUrl}/api/assets/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: proj.id,
        jobId: '',
        filename: 'empty_json.png',
        mimeType: 'image/png',
        dataBase64: pngBase64,
      }),
    });
    expect(jsonEmptyRes.status).toBe(400);
    const jsonEmptyBody = (await jsonEmptyRes.json()) as { error?: { code?: string } };
    expect(jsonEmptyBody.error?.code).toBe('VALIDATION_ERROR');

    // 2. Multipart FormData with explicit empty jobId = ""
    const form = new FormData();
    form.append('projectId', proj.id);
    form.append('jobId', '');
    form.append('file', new Blob([new Uint8Array(pngBytes)], { type: 'image/png' }), 'empty_mp.png');
    const mpEmptyRes = await fetch(`${baseUrl}/api/assets/ingest`, {
      method: 'POST',
      body: form,
    });
    expect(mpEmptyRes.status).toBe(400);
    const mpEmptyBody = (await mpEmptyRes.json()) as { error?: { code?: string } };
    expect(mpEmptyBody.error?.code).toBe('VALIDATION_ERROR');

    // 3. Raw binary body with explicit empty query ?jobId=
    const binEmptyRes = await fetch(
      `${baseUrl}/api/assets/ingest?projectId=${encodeURIComponent(proj.id)}&jobId=&filename=empty_bin.png`,
      {
        method: 'POST',
        headers: { 'content-type': 'image/png' },
        body: new Uint8Array(pngBytes),
      }
    );
    expect(binEmptyRes.status).toBe(400);
    const binEmptyBody = (await binEmptyRes.json()) as { error?: { code?: string } };
    expect(binEmptyBody.error?.code).toBe('VALIDATION_ERROR');

    // 4. JSON with whitespace-only jobId: "   "
    const jsonWsRes = await fetch(`${baseUrl}/api/assets/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: proj.id,
        jobId: '   ',
        filename: 'ws_json.png',
        mimeType: 'image/png',
        dataBase64: pngBase64,
      }),
    });
    expect(jsonWsRes.status).toBe(400);
    const jsonWsBody = (await jsonWsRes.json()) as { error?: { code?: string } };
    expect(jsonWsBody.error?.code).toBe('VALIDATION_ERROR');

    // 5. JSON with path-traversal jobId: "../bad"
    const jsonBadRes = await fetch(`${baseUrl}/api/assets/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: proj.id,
        jobId: '../bad',
        filename: 'bad_json.png',
        mimeType: 'image/png',
        dataBase64: pngBase64,
      }),
    });
    expect(jsonBadRes.status).toBe(400);
    const jsonBadBody = (await jsonBadRes.json()) as { error?: { code?: string } };
    expect(jsonBadBody.error?.code).toBe('VALIDATION_ERROR');

    // Verify 0 disk files and 0 SQLite asset rows were added
    const afterStateRes = await fetch(`${baseUrl}/api/projects/${proj.id}`);
    expect(afterStateRes.status).toBe(200);
    const afterState = (await afterStateRes.json()) as {
      project: { assets: Array<{ assetId: string }> };
    };
    expect(afterState.project.assets).toHaveLength(baselineProjectAssetCount);
    expect(readdirSync(started.config.assetsDir).length).toBe(baselineDiskFiles);
  });

  it('M6-T5 R5 regression [R5-B01]: POST /api/assets/ingest leaves 0 orphaned disk files and 0 SQLite rows on invalid metadata, duplicate shotId/sourceType, or post-write persistence failure', async () => {
    const pngBytes = encodeStoryboardPng({
      width: 64,
      height: 64,
      prompt: 'R5B01',
      seedHex: 'b0112233',
    });
    const pngBase64 = pngBytes.toString('base64');

    const createProjRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'R5-B01 Zero Orphan Disk Files Project' }),
    });
    expect(createProjRes.status).toBe(201);
    const { project: proj } = (await createProjRes.json()) as { project: { id: string } };

    const beforeStateRes = await fetch(`${baseUrl}/api/projects/${proj.id}`);
    expect(beforeStateRes.status).toBe(200);
    const beforeState = (await beforeStateRes.json()) as {
      project: { assets: Array<{ assetId: string }> };
    };
    const baselineProjectAssetCount = beforeState.project.assets.length;
    const baselineDiskFiles = readdirSync(started.config.assetsDir).length;

    // 1. JSON invalid metadata (array, string, null, number)
    for (const badMetadata of [[1, 2, 3], 'bad', null, 42]) {
      const res = await fetch(`${baseUrl}/api/assets/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectId: proj.id,
          filename: 'bad_meta.png',
          mimeType: 'image/png',
          dataBase64: pngBase64,
          metadata: badMetadata,
        }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe('VALIDATION_ERROR');
      expect(readdirSync(started.config.assetsDir).length).toBe(baselineDiskFiles);
    }

    // 2. Duplicate ?shotId=s1&shotId=s2 and ?sourceType=a&sourceType=b (raw binary)
    for (const qs of [
      `projectId=${encodeURIComponent(proj.id)}&shotId=s1&shotId=s2`,
      `projectId=${encodeURIComponent(proj.id)}&sourceType=a&sourceType=b`,
    ]) {
      const res = await fetch(`${baseUrl}/api/assets/ingest?${qs}`, {
        method: 'POST',
        headers: { 'content-type': 'image/png' },
        body: new Uint8Array(pngBytes),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe('VALIDATION_ERROR');
      expect(readdirSync(started.config.assetsDir).length).toBe(baselineDiskFiles);
    }

    // 3. Simulated post-write SQLite persistence failure must unlink written file (0 orphans)
    const originalSaveAsset = started.service.store.saveAsset.bind(started.service.store);
    let failOnce = true;
    started.service.store.saveAsset = ((asset) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('Simulated SQLite persistence failure');
      }
      return originalSaveAsset(asset);
    }) as typeof started.service.store.saveAsset;

    try {
      const failRes = await fetch(`${baseUrl}/api/assets/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectId: proj.id,
          filename: 'rollback_test.png',
          mimeType: 'image/png',
          dataBase64: pngBase64,
        }),
      });
      expect(failRes.status).toBe(500);
      const failBody = (await failRes.json()) as { error?: { code?: string } };
      expect(failBody.error?.code).toBe('INTERNAL_ERROR');
    } finally {
      started.service.store.saveAsset = originalSaveAsset;
    }

    // Verify 0 orphaned disk files and 0 SQLite asset rows
    const afterStateRes = await fetch(`${baseUrl}/api/projects/${proj.id}`);
    expect(afterStateRes.status).toBe(200);
    const afterState = (await afterStateRes.json()) as {
      project: { assets: Array<{ assetId: string }> };
    };
    expect(afterState.project.assets).toHaveLength(baselineProjectAssetCount);
    expect(readdirSync(started.config.assetsDir).length).toBe(baselineDiskFiles);
  });

  it('M6-T5 R5 regression [R5-B02]: duplicate query parameters return 400 VALIDATION_ERROR (never 500) on /api/assets/ingest, /api/workflows, and adjacent query routes', async () => {
    const pngBytes = encodeStoryboardPng({
      width: 64,
      height: 64,
      prompt: 'R5B02',
      seedHex: 'b0223344',
    });

    const createProjRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'R5-B02 Duplicate Query Params Project' }),
    });
    expect(createProjRes.status).toBe(201);
    const { project: proj } = (await createProjRes.json()) as { project: { id: string } };

    const baselineDiskFiles = readdirSync(started.config.assetsDir).length;

    // 1. Duplicate query params on POST /api/assets/ingest (raw binary)
    for (const qs of [
      `projectId=${encodeURIComponent(proj.id)}&jobId=a&jobId=b`,
      `projectId=${encodeURIComponent(proj.id)}&mimeType=text/plain&mimeType=image/png`,
      `projectId=${encodeURIComponent(proj.id)}&filename=a.png&filename=b.png`,
      `projectId=${encodeURIComponent(proj.id)}&projectId=other`,
      `projectId=${encodeURIComponent(proj.id)}&kind=image&kind=video`,
    ]) {
      const res = await fetch(`${baseUrl}/api/assets/ingest?${qs}`, {
        method: 'POST',
        headers: { 'content-type': 'image/png' },
        body: new Uint8Array(pngBytes),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe('VALIDATION_ERROR');
    }

    // 2. Duplicate query params on GET /api/workflows
    for (const qs of [
      'tag=a&tag=b',
      'model=seedance-2.5&model=seedance-2.0',
      'builtInOnly=true&builtInOnly=false',
    ]) {
      const res = await fetch(`${baseUrl}/api/workflows?${qs}`);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe('VALIDATION_ERROR');
    }

    // 3. Adjacent routes with query parameters
    for (const url of [
      `${baseUrl}/api/media/providers?kind=image&kind=video`,
      `${baseUrl}/api/projects/${encodeURIComponent(proj.id)}?includeAst=true&includeAst=false`,
      `${baseUrl}/api/projects/${encodeURIComponent(proj.id)}/daw/companion-scripts?script=reaper-lua&script=watch-folder-mjs`,
    ]) {
      const res = await fetch(url);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe('VALIDATION_ERROR');
    }

    // Confirm 0 disk files and 0 SQLite asset rows leaked
    const stateRes = await fetch(`${baseUrl}/api/projects/${proj.id}`);
    expect(stateRes.status).toBe(200);
    const state = (await stateRes.json()) as { project: { assets: Array<{ assetId: string }> } };
    expect(state.project.assets).toHaveLength(0);
    expect(readdirSync(started.config.assetsDir).length).toBe(baselineDiskFiles);
  });

  it('M6-T5 R5 regression [R5-B03]: JSON POST /api/assets/ingest fails closed (400 VALIDATION_ERROR, 0 disk files, 0 DB rows) on non-string jobId/projectId/kind/mimeType and protects pending handoff jobs', async () => {
    const pngBytes = encodeStoryboardPng({
      width: 64,
      height: 64,
      prompt: 'R5B03',
      seedHex: 'b0334455',
    });
    const pngBase64 = pngBytes.toString('base64');

    const createProjRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'R5-B03 Non-String JSON Fields Project' }),
    });
    expect(createProjRes.status).toBe(201);
    const { project: proj } = (await createProjRes.json()) as { project: { id: string } };

    // Create a pending Antigravity handoff job
    const handoffRes = await fetch(`${baseUrl}/api/projects/${proj.id}/media/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'image',
        providerId: 'antigravity-native',
        prompt: 'R5-B03 handoff guard test',
        fallbackToLocal: false,
      }),
    });
    expect(handoffRes.status).toBe(202);
    const handoffJob = (await handoffRes.json()) as { jobId: string; status: string };
    expect(handoffJob.status).toBe('awaiting_handoff');

    const baselineDiskFiles = readdirSync(started.config.assetsDir).length;

    // 1. Non-string jobId values without query string
    for (const badJobId of [null, 12345, [], {}, false]) {
      const res = await fetch(`${baseUrl}/api/assets/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectId: proj.id,
          jobId: badJobId,
          textContent: 'should-fail',
        }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe('VALIDATION_ERROR');
    }

    // 2. Non-string jobId: null combined with valid ?jobId=<handoffJobId> MUST fail closed
    const conflictRes = await fetch(
      `${baseUrl}/api/assets/ingest?jobId=${encodeURIComponent(handoffJob.jobId)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectId: proj.id,
          jobId: null,
          textContent: 'conflict-should-not-complete',
        }),
      }
    );
    expect(conflictRes.status).toBe(400);
    const conflictBody = (await conflictRes.json()) as { error?: { code?: string } };
    expect(conflictBody.error?.code).toBe('VALIDATION_ERROR');

    // Verify pending handoff job is STILL awaiting_handoff
    const jobCheckRes = await fetch(`${baseUrl}/api/media/jobs/${encodeURIComponent(handoffJob.jobId)}`);
    expect(jobCheckRes.status).toBe(200);
    const jobCheck = (await jobCheckRes.json()) as { status: string };
    expect(jobCheck.status).toBe('awaiting_handoff');

    // 3. Non-string projectId, kind, mimeType, shotId, filename, sourceType & array body
    for (const badPayload of [
      { projectId: 123, textContent: 'hi' },
      { projectId: proj.id, kind: 123, textContent: 'hi' },
      { projectId: proj.id, mimeType: 123, textContent: 'hi' },
      { projectId: proj.id, shotId: 123, textContent: 'hi' },
      { projectId: proj.id, filename: 123, textContent: 'hi' },
      { projectId: proj.id, sourceType: 123, textContent: 'hi' },
      [1, 2, 3],
    ]) {
      const res = await fetch(`${baseUrl}/api/assets/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(badPayload),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe('VALIDATION_ERROR');
    }

    // Confirm 0 disk files and 0 SQLite asset rows before valid completion
    const midStateRes = await fetch(`${baseUrl}/api/projects/${proj.id}`);
    expect(midStateRes.status).toBe(200);
    const midState = (await midStateRes.json()) as { project: { assets: Array<{ assetId: string }> } };
    expect(midState.project.assets).toHaveLength(0);
    expect(readdirSync(started.config.assetsDir).length).toBe(baselineDiskFiles);

    // 4. Legitimate handoff completion with valid plain-object metadata still succeeds (201)
    const okRes = await fetch(`${baseUrl}/api/assets/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: proj.id,
        jobId: handoffJob.jobId,
        filename: 'valid_r5_b03.png',
        mimeType: 'image/png',
        dataBase64: pngBase64,
        metadata: { source: 'r5-b03' },
      }),
    });
    expect(okRes.status).toBe(201);
    const okBody = (await okRes.json()) as {
      asset: { assetId: string; metadata?: Record<string, unknown> };
      job?: { status: string };
    };
    expect(okBody.job?.status).toBe('completed');
    expect(okBody.asset.metadata).toEqual({ source: 'r5-b03' });
    expect(readdirSync(started.config.assetsDir).length).toBe(baselineDiskFiles + 1);
  });
});






