import { createHash, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  AssetRecordSchema,
  ChatMessageSchema,
  DAWConnectorConfigSchema,
  MediaJobSchema,
  ScreenplayProjectSchema,
  TimelineProjectSchema,
  WorkflowDefinitionSchema,
  type AssetRecord,
  type ChatMessage,
  type DAWConnectorConfig,
  type MediaJob,
  type ScreenplayProject,
  type TimelineProject,
  type WorkflowDefinition,
  type WorkflowExecutionTrace,
} from '@seedance/core';
import { StudioError } from '../errors.js';

export interface ProjectSummary {
  id: string;
  title: string;
  targetModelProfile: string;
  formatSource: string;
  sceneCount: number;
  shotCount: number;
  assetCount: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectUndoSnapshot {
  snapshotId: string;
  projectId: string;
  chatMessageId?: string;
  revision: number;
  project: ScreenplayProject;
  createdAt: string;
}

export interface MobilePairingRecord {
  id: string;
  code: string;
  tokenHash: string;
  projectId?: string;
  deviceLabel?: string;
  status: 'pending' | 'paired' | 'revoked';
  createdAt: string;
  expiresAt: string;
  pairedAt?: string;
  lastUsedAt?: string;
}

export interface ShareIntakeRecord {
  id: string;
  projectId?: string;
  title?: string;
  text?: string;
  url?: string;
  files: Array<{ filename: string; mimeType: string; assetId?: string }>;
  createdAt: string;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function timingSafeHexEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

export class StudioStore {
  public readonly dbPath: string;
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath, {
      enableForeignKeyConstraints: true,
      timeout: 5000,
    });
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        target_model_profile TEXT NOT NULL DEFAULT 'seedance-2.5',
        format_source TEXT NOT NULL DEFAULT 'fountain',
        revision INTEGER NOT NULL DEFAULT 1,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS timeline_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        stack TEXT NOT NULL CHECK(stack IN ('undo', 'redo')),
        seq INTEGER NOT NULL,
        timeline_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_timeline_history_proj ON timeline_history(project_id, stack, seq);

      CREATE TABLE IF NOT EXISTS project_snapshots (
        snapshot_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        chat_message_id TEXT,
        revision INTEGER NOT NULL,
        project_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_project_snapshots_project ON project_snapshots(project_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS assets (
        asset_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        shot_id TEXT,
        kind TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        filename TEXT NOT NULL,
        url TEXT NOT NULL,
        local_path TEXT,
        file_size_bytes INTEGER NOT NULL DEFAULT 0,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_assets_project ON assets(project_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_assets_shot ON assets(shot_id);

      CREATE TABLE IF NOT EXISTS media_jobs (
        job_id TEXT PRIMARY KEY,
        project_id TEXT,
        shot_id TEXT,
        provider_id TEXT NOT NULL,
        status TEXT NOT NULL,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_media_jobs_project ON media_jobs(project_id, created_at);

      CREATE TABLE IF NOT EXISTS daw_connectors (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        daw_preset TEXT NOT NULL,
        transport TEXT NOT NULL,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_daw_connectors_project ON daw_connectors(project_id);

      CREATE TABLE IF NOT EXISTS workflows (
        id TEXT PRIMARY KEY,
        version TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'custom',
        definition_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workflow_executions (
        execution_id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        status TEXT NOT NULL,
        trace_json TEXT NOT NULL,
        started_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_wf_exec_project ON workflow_executions(project_id, started_at);

      CREATE TABLE IF NOT EXISTS chat_messages (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        role TEXT NOT NULL,
        seq INTEGER NOT NULL,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_chat_messages_project ON chat_messages(project_id, seq);

      CREATE TABLE IF NOT EXISTS mobile_pairings (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        token_hash TEXT NOT NULL UNIQUE,
        project_id TEXT,
        device_label TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        paired_at TEXT,
        last_used_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_mobile_pairings_expires ON mobile_pairings(expires_at);

      CREATE TABLE IF NOT EXISTS share_intakes (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        title TEXT,
        text TEXT,
        url TEXT,
        files_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );
    `);
  }

  public runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  public getJournalMode(): string {
    const row = this.db.prepare('PRAGMA journal_mode;').get() as Record<string, unknown> | undefined;
    return String(row?.['journal_mode'] ?? '');
  }

  // ---------------------------------------------------------------------------
  // Projects
  // ---------------------------------------------------------------------------

  public createProject(project: ScreenplayProject): ScreenplayProject {
    const validated = ScreenplayProjectSchema.parse(project);
    this.runInTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO projects (id, title, target_model_profile, format_source, revision, data_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          validated.id,
          validated.title,
          validated.targetModelProfile,
          validated.formatSource,
          validated.revision,
          JSON.stringify(validated),
          validated.createdAt,
          validated.updatedAt
        );
    });
    return validated;
  }

  public saveProject(project: ScreenplayProject, options?: { bumpRevision?: boolean }): ScreenplayProject {
    const next: ScreenplayProject = {
      ...project,
      revision: options?.bumpRevision === false ? project.revision : project.revision + 1,
      updatedAt: new Date().toISOString(),
    };
    const validated = ScreenplayProjectSchema.parse(next);
    this.runInTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO projects (id, title, target_model_profile, format_source, revision, data_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             title = excluded.title,
             target_model_profile = excluded.target_model_profile,
             format_source = excluded.format_source,
             revision = excluded.revision,
             data_json = excluded.data_json,
             updated_at = excluded.updated_at`
        )
        .run(
          validated.id,
          validated.title,
          validated.targetModelProfile,
          validated.formatSource,
          validated.revision,
          JSON.stringify(validated),
          validated.createdAt,
          validated.updatedAt
        );
    });
    return validated;
  }

  public getProject(id: string): ScreenplayProject | undefined {
    const row = this.db
      .prepare('SELECT data_json FROM projects WHERE id = ?')
      .get(id) as { data_json: string } | undefined;
    if (!row) return undefined;

    const parsed = ScreenplayProjectSchema.parse(JSON.parse(row.data_json));
    parsed.assets = this.listAssetsByProject(id);
    parsed.dawConnectors = this.listDawConnectors(id);
    parsed.chatHistory = this.listChatMessages(id);
    return parsed;
  }

  public listProjects(): ProjectSummary[] {
    const rows = this.db
      .prepare('SELECT id, title, target_model_profile, format_source, revision, data_json, created_at, updated_at FROM projects ORDER BY updated_at DESC')
      .all() as Array<{
      id: string;
      title: string;
      target_model_profile: string;
      format_source: string;
      revision: number;
      data_json: string;
      created_at: string;
      updated_at: string;
    }>;

    const assetCountStmt = this.db.prepare(
      'SELECT COUNT(*) AS cnt FROM assets WHERE project_id = ?'
    );

    return rows.map((row) => {
      const data = JSON.parse(row.data_json) as ScreenplayProject;
      const assetRow = assetCountStmt.get(row.id) as { cnt: number } | undefined;
      return {
        id: row.id,
        title: row.title,
        targetModelProfile: row.target_model_profile,
        formatSource: row.format_source,
        sceneCount: Array.isArray(data.scenes) ? data.scenes.length : 0,
        shotCount: Array.isArray(data.shots) ? data.shots.length : 0,
        assetCount: Number(assetRow?.cnt ?? 0),
        revision: Number(row.revision),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });
  }

  public deleteProject(id: string): { deleted: boolean; deletedAssets: AssetRecord[] } {
    const existing = this.getProject(id);
    if (!existing) {
      return { deleted: false, deletedAssets: [] };
    }
    const assets = this.listAssetsByProject(id);
    this.runInTransaction(() => {
      this.db.prepare('DELETE FROM assets WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM media_jobs WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM workflow_executions WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM mobile_pairings WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM share_intakes WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    });
    return { deleted: true, deletedAssets: assets };
  }

  // ---------------------------------------------------------------------------
  // Timeline Undo / Redo History (Restart-Safe)
  // ---------------------------------------------------------------------------

  public getTimelineStacks(projectId: string): {
    undo: TimelineProject[];
    redo: TimelineProject[];
  } {
    const rows = this.db
      .prepare(
        'SELECT stack, timeline_json FROM timeline_history WHERE project_id = ? ORDER BY stack ASC, seq ASC'
      )
      .all(projectId) as Array<{ stack: 'undo' | 'redo'; timeline_json: string }>;

    const undo: TimelineProject[] = [];
    const redo: TimelineProject[] = [];
    for (const row of rows) {
      const tl = TimelineProjectSchema.parse(JSON.parse(row.timeline_json));
      if (row.stack === 'undo') undo.push(tl);
      else redo.push(tl);
    }
    return { undo, redo };
  }

  public saveTimelineStacks(
    projectId: string,
    undo: readonly TimelineProject[],
    redo: readonly TimelineProject[],
    maxHistory = 50
  ): void {
    const trimmedUndo = undo.slice(-maxHistory);
    const trimmedRedo = redo.slice(-maxHistory);
    const now = new Date().toISOString();
    this.runInTransaction(() => {
      this.db.prepare('DELETE FROM timeline_history WHERE project_id = ?').run(projectId);
      const insert = this.db.prepare(
        `INSERT INTO timeline_history (project_id, stack, seq, timeline_json, created_at)
         VALUES (?, ?, ?, ?, ?)`
      );
      trimmedUndo.forEach((tl, idx) => {
        insert.run(projectId, 'undo', idx, JSON.stringify(tl), now);
      });
      trimmedRedo.forEach((tl, idx) => {
        insert.run(projectId, 'redo', idx, JSON.stringify(tl), now);
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Project Undo Snapshots (for Chat Composer Undo)
  // ---------------------------------------------------------------------------

  public saveProjectSnapshot(snapshot: ProjectUndoSnapshot): void {
    this.db
      .prepare(
        `INSERT INTO project_snapshots (snapshot_id, project_id, chat_message_id, revision, project_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        snapshot.snapshotId,
        snapshot.projectId,
        snapshot.chatMessageId ?? null,
        snapshot.revision,
        JSON.stringify(snapshot.project),
        snapshot.createdAt
      );
  }

  public getProjectSnapshot(projectId: string, snapshotId: string): ProjectUndoSnapshot | undefined {
    const row = this.db
      .prepare(
        `SELECT snapshot_id, project_id, chat_message_id, revision, project_json, created_at
         FROM project_snapshots WHERE project_id = ? AND snapshot_id = ?`
      )
      .get(projectId, snapshotId) as
      | {
          snapshot_id: string;
          project_id: string;
          chat_message_id: string | null;
          revision: number;
          project_json: string;
          created_at: string;
        }
      | undefined;
    if (!row) return undefined;
    return {
      snapshotId: row.snapshot_id,
      projectId: row.project_id,
      chatMessageId: row.chat_message_id ?? undefined,
      revision: Number(row.revision),
      project: ScreenplayProjectSchema.parse(JSON.parse(row.project_json)),
      createdAt: row.created_at,
    };
  }

  public getLatestProjectSnapshot(projectId: string): ProjectUndoSnapshot | undefined {
    const row = this.db
      .prepare(
        `SELECT snapshot_id, project_id, chat_message_id, revision, project_json, created_at
         FROM project_snapshots WHERE project_id = ? ORDER BY rowid DESC LIMIT 1`
      )
      .get(projectId) as
      | {
          snapshot_id: string;
          project_id: string;
          chat_message_id: string | null;
          revision: number;
          project_json: string;
          created_at: string;
        }
      | undefined;
    if (!row) return undefined;
    return {
      snapshotId: row.snapshot_id,
      projectId: row.project_id,
      chatMessageId: row.chat_message_id ?? undefined,
      revision: Number(row.revision),
      project: ScreenplayProjectSchema.parse(JSON.parse(row.project_json)),
      createdAt: row.created_at,
    };
  }

  public listProjectSnapshots(projectId: string): Array<{
    snapshotId: string;
    chatMessageId?: string;
    revision: number;
    createdAt: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT snapshot_id, chat_message_id, revision, created_at
         FROM project_snapshots WHERE project_id = ? ORDER BY rowid DESC LIMIT 50`
      )
      .all(projectId) as Array<{
      snapshot_id: string;
      chat_message_id: string | null;
      revision: number;
      created_at: string;
    }>;
    return rows.map((r) => ({
      snapshotId: r.snapshot_id,
      chatMessageId: r.chat_message_id ?? undefined,
      revision: Number(r.revision),
      createdAt: r.created_at,
    }));
  }

  // ---------------------------------------------------------------------------
  // Assets
  // ---------------------------------------------------------------------------

  public saveAsset(asset: AssetRecord): AssetRecord {
    const validated = AssetRecordSchema.parse(asset);
    this.db
      .prepare(
        `INSERT INTO assets (asset_id, project_id, shot_id, kind, mime_type, filename, url, local_path, file_size_bytes, data_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(asset_id) DO UPDATE SET
           project_id = excluded.project_id,
           shot_id = excluded.shot_id,
           kind = excluded.kind,
           mime_type = excluded.mime_type,
           filename = excluded.filename,
           url = excluded.url,
           local_path = excluded.local_path,
           file_size_bytes = excluded.file_size_bytes,
           data_json = excluded.data_json`
      )
      .run(
        validated.assetId,
        validated.projectId,
        validated.shotId ?? null,
        validated.kind,
        validated.mimeType,
        validated.filename,
        validated.url,
        validated.localPath ?? null,
        validated.fileSizeBytes,
        JSON.stringify(validated),
        validated.createdAt
      );
    return validated;
  }

  public getAsset(assetId: string): AssetRecord | undefined {
    const row = this.db
      .prepare('SELECT data_json FROM assets WHERE asset_id = ?')
      .get(assetId) as { data_json: string } | undefined;
    if (!row) return undefined;
    return AssetRecordSchema.parse(JSON.parse(row.data_json));
  }

  public listAssetsByProject(projectId: string): AssetRecord[] {
    const rows = this.db
      .prepare('SELECT data_json FROM assets WHERE project_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(projectId) as Array<{ data_json: string }>;
    return rows.map((r) => AssetRecordSchema.parse(JSON.parse(r.data_json)));
  }

  public deleteAsset(assetId: string): void {
    this.db.prepare('DELETE FROM assets WHERE asset_id = ?').run(assetId);
  }

  // ---------------------------------------------------------------------------
  // Media Jobs
  // ---------------------------------------------------------------------------

  public saveMediaJob(job: MediaJob): MediaJob {
    const validated = MediaJobSchema.parse(job);
    this.db
      .prepare(
        `INSERT INTO media_jobs (job_id, project_id, shot_id, provider_id, status, data_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET
           status = excluded.status,
           data_json = excluded.data_json,
           updated_at = excluded.updated_at`
      )
      .run(
        validated.jobId,
        validated.projectId ?? null,
        validated.shotId ?? null,
        validated.providerId,
        validated.status,
        JSON.stringify(validated),
        validated.createdAt,
        validated.updatedAt
      );
    return validated;
  }

  public getMediaJob(jobId: string): MediaJob | undefined {
    const row = this.db
      .prepare('SELECT data_json FROM media_jobs WHERE job_id = ?')
      .get(jobId) as { data_json: string } | undefined;
    if (!row) return undefined;
    return MediaJobSchema.parse(JSON.parse(row.data_json));
  }

  public listMediaJobsByProject(projectId: string): MediaJob[] {
    const rows = this.db
      .prepare('SELECT data_json FROM media_jobs WHERE project_id = ? ORDER BY created_at DESC')
      .all(projectId) as Array<{ data_json: string }>;
    return rows.map((r) => MediaJobSchema.parse(JSON.parse(r.data_json)));
  }

  // ---------------------------------------------------------------------------
  // DAW Connectors
  // ---------------------------------------------------------------------------

  public getDawConnectorOwner(connectorId: string): string | undefined {
    const row = this.db
      .prepare('SELECT project_id FROM daw_connectors WHERE id = ?')
      .get(connectorId) as { project_id: string } | undefined;
    return row?.project_id;
  }

  public saveDawConnector(projectId: string, config: DAWConnectorConfig): DAWConnectorConfig {
    const validated = DAWConnectorConfigSchema.parse(config);
    const existingOwner = this.getDawConnectorOwner(validated.id);
    if (existingOwner && existingOwner !== projectId) {
      throw new StudioError(
        409,
        'CONNECTOR_ID_CONFLICT',
        `DAW connector "${validated.id}" already belongs to another project`
      );
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO daw_connectors (id, project_id, name, daw_preset, transport, data_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           daw_preset = excluded.daw_preset,
           transport = excluded.transport,
           data_json = excluded.data_json,
           updated_at = excluded.updated_at`
      )
      .run(
        validated.id,
        projectId,
        validated.name,
        validated.dawPreset,
        validated.transport,
        JSON.stringify(validated),
        now,
        now
      );
    return validated;
  }

  public listDawConnectors(projectId: string): DAWConnectorConfig[] {
    const rows = this.db
      .prepare('SELECT data_json FROM daw_connectors WHERE project_id = ? ORDER BY created_at ASC')
      .all(projectId) as Array<{ data_json: string }>;
    return rows.map((r) => DAWConnectorConfigSchema.parse(JSON.parse(r.data_json)));
  }

  public listAllDawConnectors(): Array<{ projectId: string; config: DAWConnectorConfig }> {
    const rows = this.db
      .prepare('SELECT project_id, data_json FROM daw_connectors ORDER BY created_at ASC')
      .all() as Array<{ project_id: string; data_json: string }>;
    return rows.map((r) => ({
      projectId: r.project_id,
      config: DAWConnectorConfigSchema.parse(JSON.parse(r.data_json)),
    }));
  }

  // ---------------------------------------------------------------------------
  // Custom Workflows & Workflow Executions
  // ---------------------------------------------------------------------------

  public saveWorkflow(definition: WorkflowDefinition, source = 'custom'): WorkflowDefinition {
    const validated = WorkflowDefinitionSchema.parse(definition);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO workflows (id, version, source, definition_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           version = excluded.version,
           source = excluded.source,
           definition_json = excluded.definition_json,
           updated_at = excluded.updated_at`
      )
      .run(
        validated.metadata.id,
        validated.metadata.version,
        source,
        JSON.stringify(validated),
        now,
        now
      );
    return validated;
  }

  public listCustomWorkflows(): WorkflowDefinition[] {
    const rows = this.db
      .prepare('SELECT definition_json FROM workflows ORDER BY created_at ASC')
      .all() as Array<{ definition_json: string }>;
    return rows.map((r) => WorkflowDefinitionSchema.parse(JSON.parse(r.definition_json)));
  }

  public saveWorkflowExecution(trace: WorkflowExecutionTrace): void {
    this.db
      .prepare(
        `INSERT INTO workflow_executions (execution_id, workflow_id, project_id, status, trace_json, started_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(execution_id) DO UPDATE SET
           status = excluded.status,
           trace_json = excluded.trace_json,
           completed_at = excluded.completed_at`
      )
      .run(
        trace.executionId,
        trace.workflowId,
        trace.projectId,
        trace.status,
        JSON.stringify(trace),
        trace.startedAt,
        trace.completedAt ?? null
      );
  }

  public getWorkflowExecution(executionId: string): WorkflowExecutionTrace | undefined {
    const row = this.db
      .prepare('SELECT trace_json FROM workflow_executions WHERE execution_id = ?')
      .get(executionId) as { trace_json: string } | undefined;
    if (!row) return undefined;
    return JSON.parse(row.trace_json) as WorkflowExecutionTrace;
  }

  // ---------------------------------------------------------------------------
  // Chat Messages
  // ---------------------------------------------------------------------------

  public appendChatMessage(projectId: string, message: ChatMessage): ChatMessage {
    const validated = ChatMessageSchema.parse({ ...message, projectId });
    this.runInTransaction(() => {
      const seqRow = this.db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM chat_messages WHERE project_id = ?')
        .get(projectId) as { max_seq: number } | undefined;
      const nextSeq = Number(seqRow?.max_seq ?? 0) + 1;
      this.db
        .prepare(
          `INSERT INTO chat_messages (id, project_id, role, seq, data_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          validated.id,
          projectId,
          validated.role,
          nextSeq,
          JSON.stringify(validated),
          validated.createdAt
        );
    });
    return validated;
  }

  public updateChatMessage(projectId: string, message: ChatMessage): ChatMessage {
    const validated = ChatMessageSchema.parse({ ...message, projectId });
    this.db
      .prepare('UPDATE chat_messages SET data_json = ? WHERE id = ? AND project_id = ?')
      .run(JSON.stringify(validated), validated.id, projectId);
    return validated;
  }

  public listChatMessages(projectId: string): ChatMessage[] {
    const rows = this.db
      .prepare('SELECT data_json FROM chat_messages WHERE project_id = ? ORDER BY seq ASC')
      .all(projectId) as Array<{ data_json: string }>;
    return rows.map((r) => ChatMessageSchema.parse(JSON.parse(r.data_json)));
  }

  // ---------------------------------------------------------------------------
  // Mobile Pairings (Hashed Tokens Only — NEVER Plaintext!)
  // ---------------------------------------------------------------------------

  public createMobilePairing(record: MobilePairingRecord): MobilePairingRecord {
    this.db
      .prepare(
        `INSERT INTO mobile_pairings (id, code, token_hash, project_id, device_label, status, created_at, expires_at, paired_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.code,
        record.tokenHash,
        record.projectId ?? null,
        record.deviceLabel ?? null,
        record.status,
        record.createdAt,
        record.expiresAt,
        record.pairedAt ?? null,
        record.lastUsedAt ?? null
      );
    return record;
  }

  private mapPairingRow(row: {
    id: string;
    code: string;
    token_hash: string;
    project_id: string | null;
    device_label: string | null;
    status: string;
    created_at: string;
    expires_at: string;
    paired_at: string | null;
    last_used_at: string | null;
  }): MobilePairingRecord {
    return {
      id: row.id,
      code: row.code,
      tokenHash: row.token_hash,
      projectId: row.project_id ?? undefined,
      deviceLabel: row.device_label ?? undefined,
      status: row.status as MobilePairingRecord['status'],
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      pairedAt: row.paired_at ?? undefined,
      lastUsedAt: row.last_used_at ?? undefined,
    };
  }

  public getMobilePairingByCode(code: string): MobilePairingRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM mobile_pairings WHERE code = ?')
      .get(code) as Parameters<StudioStore['mapPairingRow']>[0] | undefined;
    return row ? this.mapPairingRow(row) : undefined;
  }

  public verifyMobilePairingToken(rawBearerToken: string): MobilePairingRecord | undefined {
    const candidateHash = sha256Hex(rawBearerToken);
    const row = this.db
      .prepare('SELECT * FROM mobile_pairings WHERE token_hash = ?')
      .get(candidateHash) as Parameters<StudioStore['mapPairingRow']>[0] | undefined;
    if (!row) return undefined;
    if (!timingSafeHexEquals(row.token_hash, candidateHash)) {
      return undefined;
    }
    return this.mapPairingRow(row);
  }

  public markMobilePairingPaired(id: string, newTokenHash: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE mobile_pairings
         SET token_hash = ?, status = 'paired', paired_at = ?, last_used_at = ?
         WHERE id = ?`
      )
      .run(newTokenHash, now, now, id);
  }

  public touchMobilePairing(id: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE mobile_pairings SET last_used_at = ? WHERE id = ?')
      .run(now, id);
  }

  public revokeMobilePairing(id: string): void {
    this.db
      .prepare(`UPDATE mobile_pairings SET status = 'revoked' WHERE id = ?`)
      .run(id);
  }

  // ---------------------------------------------------------------------------
  // Share Intakes
  // ---------------------------------------------------------------------------

  public saveShareIntake(record: ShareIntakeRecord): ShareIntakeRecord {
    this.db
      .prepare(
        `INSERT INTO share_intakes (id, project_id, title, text, url, files_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.projectId ?? null,
        record.title ?? null,
        record.text ?? null,
        record.url ?? null,
        JSON.stringify(record.files),
        record.createdAt
      );
    return record;
  }

  public getShareIntake(id: string): ShareIntakeRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM share_intakes WHERE id = ?')
      .get(id) as
      | {
          id: string;
          project_id: string | null;
          title: string | null;
          text: string | null;
          url: string | null;
          files_json: string;
          created_at: string;
        }
      | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      projectId: row.project_id ?? undefined,
      title: row.title ?? undefined,
      text: row.text ?? undefined,
      url: row.url ?? undefined,
      files: JSON.parse(row.files_json) as ShareIntakeRecord['files'],
      createdAt: row.created_at,
    };
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // ignore double close
    }
  }
}
