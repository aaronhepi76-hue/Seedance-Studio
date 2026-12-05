import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ChatMessageSchema,
  DAWConnectorConfigSchema,
  ScreenplayProjectSchema,
  WorkflowDefinitionSchema,
  generateId,
  parseScreenplay,
} from '@seedance/core';
import { TimelineEngine, buildMediaJob, makeAssetRecord } from '@seedance/media';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveStudioConfig } from '../config.js';
import { StudioStore, sha256Hex } from './studio-store.js';

describe('StudioStore (node:sqlite) & Config Resolution', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'seedance-store-test-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('respects SQLITE_PATH, DB_PATH, STUDIO_DATA_DIR, DATA_DIR, and STORAGE_DIR env vars', () => {
    const d1 = makeTempDir();
    const cfg1 = resolveStudioConfig({
      env: { SQLITE_PATH: path.join(d1, 'custom.sqlite') },
    });
    expect(cfg1.dbPath).toBe(path.join(d1, 'custom.sqlite'));
    expect(cfg1.dataDir).toBe(d1);

    const d2 = makeTempDir();
    const cfg2 = resolveStudioConfig({
      env: { DB_PATH: path.join(d2, 'alt.sqlite') },
    });
    expect(cfg2.dbPath).toBe(path.join(d2, 'alt.sqlite'));

    const d3 = makeTempDir();
    const cfg3 = resolveStudioConfig({ env: { DATA_DIR: d3 } });
    expect(cfg3.dataDir).toBe(d3);
    expect(cfg3.dbPath).toBe(path.join(d3, 'studio.sqlite'));

    const d4 = makeTempDir();
    const cfg4 = resolveStudioConfig({ env: { STUDIO_DATA_DIR: d4 } });
    expect(cfg4.dataDir).toBe(d4);

    const d5 = makeTempDir();
    const cfg5 = resolveStudioConfig({ env: { STORAGE_DIR: d5 } });
    expect(cfg5.dataDir).toBe(d5);
  });

  it('persists all 11 tables across full close + reopen and hashes mobile pairing tokens', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'studio.sqlite');
    const store1 = new StudioStore(dbPath);

    expect(store1.getJournalMode().toLowerCase()).toBe('wal');

    const now = new Date().toISOString();
    const projId = generateId('proj');
    const ast = parseScreenplay('INT. STUDIO - DAY\n\nALICE\nTesting SQLite persistence.\n');
    const tl = TimelineEngine.createDefault({ projectId: projId, name: 'Main' }).getState();

    const project = ScreenplayProjectSchema.parse({
      id: projId,
      title: 'Persistence Feature',
      createdAt: now,
      updatedAt: now,
      rawScreenplay: 'INT. STUDIO - DAY\n\nALICE\nTesting SQLite persistence.\n',
      screenplayAst: ast,
      timeline: tl,
    });
    store1.createProject(project);
    store1.saveTimelineStacks(projId, [tl], []);
    store1.saveProjectSnapshot({
      snapshotId: 'snap_1',
      projectId: projId,
      revision: 1,
      project,
      createdAt: now,
    });

    const asset = makeAssetRecord({
      assetId: 'asset_1',
      projectId: projId,
      kind: 'image',
      mimeType: 'image/png',
      filename: 'frame.png',
      url: '/api/assets/asset_1/content',
      localPath: path.join(dir, 'frame.png'),
      fileSizeBytes: 128,
    });
    store1.saveAsset(asset);

    const job = buildMediaJob({
      jobId: 'job_1',
      projectId: projId,
      providerId: 'antigravity-native',
      modelId: 'antigravity-native',
      kind: 'image',
      status: 'awaiting_handoff',
      progress: 0,
      createdAt: now,
      updatedAt: now,
    });
    store1.saveMediaJob(job);

    const connector = DAWConnectorConfigSchema.parse({
      id: 'daw_1',
      name: 'REAPER OSC',
      dawPreset: 'reaper',
      transport: 'osc',
      host: '127.0.0.1',
      sendPort: 8000,
    });
    store1.saveDawConnector(projId, connector);

    const customWf = WorkflowDefinitionSchema.parse({
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: {
        id: 'custom-persisted-wf',
        name: 'Custom Persisted',
        version: '1.0.0',
        description: 'Persisted custom workflow',
      },
      steps: [
        {
          id: 'step_1',
          name: 'List Providers',
          type: 'builtin_tool',
          tool: 'list_media_providers',
          input: {},
        },
      ],
    });
    store1.saveWorkflow(customWf);

    store1.appendChatMessage(
      projId,
      ChatMessageSchema.parse({
        id: 'msg_1',
        projectId: projId,
        role: 'user',
        content: 'Hello Director',
        createdAt: now,
      })
    );

    const rawBearerToken = 'sdm_secret_token_never_stored_plaintext_12345';
    store1.createMobilePairing({
      id: 'pair_1',
      code: '482910',
      tokenHash: sha256Hex(rawBearerToken),
      projectId: projId,
      status: 'pending',
      createdAt: now,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    store1.saveShareIntake({
      id: 'share_1',
      projectId: projId,
      title: 'Shared Scene',
      text: 'INT. CAFE - NIGHT',
      files: [],
      createdAt: now,
    });

    store1.close();

    // Reopen fresh handle against exact same SQLite file
    const store2 = new StudioStore(dbPath);
    try {
      const reloaded = store2.getProject(projId);
      expect(reloaded).toBeDefined();
      expect(reloaded?.title).toBe('Persistence Feature');
      expect(reloaded?.assets).toHaveLength(1);
      expect(reloaded?.dawConnectors).toHaveLength(1);
      expect(reloaded?.chatHistory).toHaveLength(1);
      expect(reloaded?.chatHistory[0]?.content).toBe('Hello Director');

      const stacks = store2.getTimelineStacks(projId);
      expect(stacks.undo).toHaveLength(1);
      expect(store2.getLatestProjectSnapshot(projId)?.snapshotId).toBe('snap_1');
      expect(store2.getMediaJob('job_1')?.status).toBe('awaiting_handoff');
      expect(store2.listCustomWorkflows().map((w) => w.metadata.id)).toContain('custom-persisted-wf');
      expect(store2.getShareIntake('share_1')?.title).toBe('Shared Scene');

      // Hashed token verification
      const pairingByCode = store2.getMobilePairingByCode('482910');
      expect(pairingByCode?.tokenHash).not.toBe(rawBearerToken);
      expect(pairingByCode?.tokenHash).toBe(sha256Hex(rawBearerToken));
      expect(store2.verifyMobilePairingToken(rawBearerToken)?.id).toBe('pair_1');
      expect(store2.verifyMobilePairingToken('sdm_wrong_token')).toBeUndefined();

      // Foreign key cascade on deleteProject
      const del = store2.deleteProject(projId);
      expect(del.deleted).toBe(true);
      expect(store2.getProject(projId)).toBeUndefined();
      expect(store2.listChatMessages(projId)).toHaveLength(0);
      expect(store2.listDawConnectors(projId)).toHaveLength(0);
      expect(store2.getTimelineStacks(projId).undo).toHaveLength(0);
    } finally {
      store2.close();
    }
  });
});
