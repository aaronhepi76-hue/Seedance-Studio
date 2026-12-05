import os from 'node:os';
import path from 'node:path';
import {
  AntigravityHandoffSchema,
  AssetRecordSchema,
  generateId,
  type AssetRecord,
  type MediaGenerationRequest,
  type MediaJob,
  type MediaKind,
  type MediaProviderCapabilities,
} from '@seedance/core';
import {
  assertSafeOutboundUrl,
  buildMediaJob,
  classifyUpstreamFailure,
  defaultExecFile,
  fetchJsonChecked,
  makeAssetRecord,
  scrubSecretsFromText,
} from './http-utils.js';
import {
  MediaProviderError,
  type AdapterBaseOptions,
  type ExecFileLike,
  type MediaProviderAdapter,
  type ProviderValidationResult,
} from './types.js';

export type AntigravityBridgeMode =
  | 'antigravity-mcp-proxy'
  | 'antigravity-env-hook'
  | 'antigravity-tool-handoff';

export interface AntigravityNativeAdapterOptions extends AdapterBaseOptions {
  mcpProxyUrl?: string;
  mcpProxyToken?: string;
  ingestBaseUrl?: string;
  execFile?: ExecFileLike;
  imageCmd?: string;
  videoCmd?: string;
  audioCmd?: string;
}

const SHELL_METACHAR_REGEX = /[;|&$`><\n\r]/;

function splitSafeCommand(cmd: string): { binary: string; args: string[] } {
  if (SHELL_METACHAR_REGEX.test(cmd)) {
    throw new MediaProviderError(
      'VALIDATION_ERROR',
      'Antigravity env hook command contains forbidden shell metacharacters',
      { providerId: 'antigravity-native' }
    );
  }
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (quote) {
    throw new MediaProviderError('VALIDATION_ERROR', 'Unterminated quote in env hook command', {
      providerId: 'antigravity-native',
    });
  }
  if (current.length > 0) tokens.push(current);
  if (tokens.length === 0) {
    throw new MediaProviderError('VALIDATION_ERROR', 'Empty env hook command', {
      providerId: 'antigravity-native',
    });
  }
  return { binary: tokens[0]!, args: tokens.slice(1) };
}

function nativeToolNameForKind(kind: MediaKind): string {
  if (kind === 'image') return 'generate_image';
  if (kind === 'video') return 'generate_video';
  return 'generate_audio';
}

function buildNativeToolArguments(req: MediaGenerationRequest): Record<string, unknown> {
  const args: Record<string, unknown> = {
    prompt: req.prompt,
  };
  if (req.aspectRatio) args.aspectRatio = req.aspectRatio;
  if (req.resolution) args.resolution = req.resolution;
  if (req.durationSec !== undefined) args.durationSec = req.durationSec;
  if (req.audioSubtype) args.audioSubtype = req.audioSubtype;
  if (req.voiceId) args.voiceId = req.voiceId;
  if (req.generateAudio !== undefined) args.generateAudio = req.generateAudio;
  if (req.references && req.references.length > 0) {
    args.references = req.references.map((r) => ({ role: r.role, url: r.url, label: r.label }));
  }
  return args;
}

export class AntigravityNativeAdapter implements MediaProviderAdapter {
  public readonly id = 'antigravity-native';
  public readonly displayName = 'Antigravity Native Media Bridge';
  public readonly supportedKinds: MediaKind[] = ['image', 'video', 'audio'];
  public readonly capabilities: MediaProviderCapabilities = {
    supportsReferences: true,
    maxReferenceImages: 16,
    maxReferenceVideos: 4,
    maxReferenceAudios: 4,
    supportedDurationsSec: { min: 1, max: 30 },
    supportedResolutions: ['480p', '720p', '1080p', '4k'],
    supportsNativeAudio: true,
    supportsAsyncPolling: true,
    requiresApiKey: false,
  };

  private readonly fetchImpl;
  private readonly env: Record<string, string | undefined>;
  private readonly timeoutMs: number;
  private readonly outputDir: string;
  private readonly ingestBaseUrl: string;
  private readonly execFile: ExecFileLike;
  private readonly now: () => Date;
  private readonly mcpProxyUrlOverride?: string;
  private readonly mcpProxyTokenOverride?: string;
  private readonly cmdOverrides: Partial<Record<MediaKind, string>>;
  private readonly jobs = new Map<string, MediaJob>();

  constructor(options?: AntigravityNativeAdapterOptions) {
    this.fetchImpl = options?.fetch ?? globalThis.fetch;
    this.env = options?.env ?? process.env;
    this.timeoutMs = options?.timeoutMs ?? 60_000;
    this.outputDir = options?.outputDir ?? path.join(os.tmpdir(), 'seedance-antigravity-media');
    this.ingestBaseUrl = options?.ingestBaseUrl ?? 'http://127.0.0.1:4173';
    this.execFile = options?.execFile ?? defaultExecFile;
    this.now = options?.now ?? (() => new Date());
    this.mcpProxyUrlOverride = options?.mcpProxyUrl;
    this.mcpProxyTokenOverride = options?.mcpProxyToken;
    this.cmdOverrides = {
      image: options?.imageCmd,
      video: options?.videoCmd,
      audio: options?.audioCmd,
    };
  }

  private getMcpProxyUrl(): string | undefined {
    const raw = this.mcpProxyUrlOverride ?? this.env.ANTIGRAVITY_MEDIA_MCP_URL;
    return raw?.trim() || undefined;
  }

  private getEnvHookCommand(kind: MediaKind): string | undefined {
    const override = this.cmdOverrides[kind];
    if (override?.trim()) return override.trim();
    const key =
      kind === 'image'
        ? 'ANTIGRAVITY_IMAGE_CMD'
        : kind === 'video'
          ? 'ANTIGRAVITY_VIDEO_CMD'
          : 'ANTIGRAVITY_AUDIO_CMD';
    return this.env[key]?.trim() || undefined;
  }

  public resolveMode(req: MediaGenerationRequest): AntigravityBridgeMode {
    const requested = req.providerOptions?.mode;
    if (
      requested === 'antigravity-mcp-proxy' ||
      requested === 'antigravity-env-hook' ||
      requested === 'antigravity-tool-handoff'
    ) {
      return requested;
    }
    if (this.getMcpProxyUrl()) {
      return 'antigravity-mcp-proxy';
    }
    if (this.getEnvHookCommand(req.kind)) {
      return 'antigravity-env-hook';
    }
    return 'antigravity-tool-handoff';
  }

  public async isConfigured(): Promise<{ ready: boolean; reason?: string }> {
    // Always ready because antigravity-tool-handoff works out-of-the-box without external keys
    return { ready: true };
  }

  public validateRequest(req: MediaGenerationRequest): ProviderValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    if (!req.prompt.trim()) {
      errors.push('Prompt must be non-empty');
    }
    const mode = this.resolveMode(req);
    if (mode === 'antigravity-mcp-proxy' && !this.getMcpProxyUrl()) {
      errors.push('ANTIGRAVITY_MEDIA_MCP_URL is required for antigravity-mcp-proxy mode');
    }
    if (mode === 'antigravity-env-hook') {
      const cmd = this.getEnvHookCommand(req.kind);
      if (!cmd) {
        errors.push(`No ANTIGRAVITY_${req.kind.toUpperCase()}_CMD configured for env-hook mode`);
      } else {
        try {
          splitSafeCommand(cmd);
        } catch (err) {
          errors.push(
            err instanceof MediaProviderError
              ? err.message
              : err instanceof Error
                ? err.message
                : String(err)
          );
        }
      }
    }
    return { valid: errors.length === 0, errors, warnings };
  }

  public async submit(req: MediaGenerationRequest): Promise<MediaJob> {
    const mode = this.resolveMode(req);
    if (mode === 'antigravity-mcp-proxy') {
      return this.submitMcpProxy(req);
    }
    if (mode === 'antigravity-env-hook') {
      return this.submitEnvHook(req);
    }
    return this.submitToolHandoff(req);
  }

  private async submitMcpProxy(req: MediaGenerationRequest): Promise<MediaJob> {
    const mcpUrl = this.getMcpProxyUrl();
    if (!mcpUrl) {
      throw new MediaProviderError(
        'PROVIDER_UNCONFIGURED',
        'ANTIGRAVITY_MEDIA_MCP_URL is not configured',
        { providerId: this.id }
      );
    }
    assertSafeOutboundUrl(mcpUrl, { allowHttpLocalhost: true, allowPrivateNetwork: true });

    const jobId = generateId('job');
    const nowIso = this.now().toISOString();
    const modelId = req.modelId ?? 'antigravity-mcp-proxy';
    const token = this.mcpProxyTokenOverride ?? this.env.ANTIGRAVITY_MEDIA_MCP_TOKEN;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const rpcBody = {
      jsonrpc: '2.0',
      id: jobId,
      method: 'tools/call',
      params: {
        name: nativeToolNameForKind(req.kind),
        arguments: buildNativeToolArguments(req),
      },
    };

    const extraSecrets = token ? [token] : undefined;

    const payload = await fetchJsonChecked<{
      result?: {
        structuredContent?: Record<string, unknown>;
        content?: Array<{ type?: string; text?: string }>;
        isError?: boolean;
      };
      error?: { code?: number; message?: string };
    }>(
      this.fetchImpl,
      mcpUrl,
      { method: 'POST', headers, body: JSON.stringify(rpcBody) },
      this.timeoutMs,
      this.id,
      {
        urlGuard: { allowHttpLocalhost: true, allowPrivateNetwork: true },
        extraSecrets,
      }
    );

    if (payload.error) {
      throw new MediaProviderError(
        'UPSTREAM_ERROR',
        scrubSecretsFromText(
          payload.error.message ?? 'Antigravity MCP proxy returned error',
          extraSecrets
        ),
        { providerId: this.id }
      );
    }

    if (payload.result?.isError) {
      const errText =
        payload.result.content
          ?.map((c) => c.text?.trim())
          .filter((t): t is string => Boolean(t))
          .join(' ') ||
        (typeof payload.result.structuredContent?.error === 'string'
          ? payload.result.structuredContent.error
          : undefined) ||
        'Antigravity MCP tool returned error';
      throw classifyUpstreamFailure(errText, this.id, undefined, extraSecrets);
    }

    let parsed: Record<string, unknown> = payload.result?.structuredContent ?? {};
    if (Object.keys(parsed).length === 0 && payload.result?.content?.[0]?.text) {
      const rawText = payload.result.content[0].text.trim();
      try {
        const jsonVal: unknown = JSON.parse(rawText);
        if (jsonVal && typeof jsonVal === 'object' && !Array.isArray(jsonVal)) {
          parsed = jsonVal as Record<string, unknown>;
        } else {
          throw new MediaProviderError(
            'UPSTREAM_ERROR',
            `Antigravity MCP proxy returned non-object JSON payload: ${scrubSecretsFromText(rawText, extraSecrets).slice(0, 200)}`,
            { providerId: this.id }
          );
        }
      } catch (err) {
        if (err instanceof MediaProviderError) throw err;
        if (/^(https?:|file:|data:)/i.test(rawText)) {
          parsed = { url: rawText };
        } else {
          throw new MediaProviderError(
            'UPSTREAM_ERROR',
            `Antigravity MCP proxy returned non-URL text payload: ${scrubSecretsFromText(rawText, extraSecrets).slice(0, 200)}`,
            { providerId: this.id }
          );
        }
      }
    }

    const externalTaskId =
      typeof parsed.externalTaskId === 'string'
        ? parsed.externalTaskId
        : typeof parsed.taskId === 'string'
          ? parsed.taskId
          : undefined;

    const url =
      typeof parsed.url === 'string'
        ? parsed.url
        : typeof parsed.localPath === 'string'
          ? `file://${parsed.localPath}`
          : undefined;

    if (url) {
      const defaultMime =
        req.kind === 'image' ? 'image/png' : req.kind === 'video' ? 'video/mp4' : 'audio/wav';
      const defaultExt = req.kind === 'image' ? 'png' : req.kind === 'video' ? 'mp4' : 'wav';
      const asset = makeAssetRecord({
        req,
        mimeType: typeof parsed.mimeType === 'string' ? parsed.mimeType : defaultMime,
        filename:
          typeof parsed.filename === 'string' ? parsed.filename : `${jobId}.${defaultExt}`,
        url,
        localPath: typeof parsed.localPath === 'string' ? parsed.localPath : undefined,
        width: typeof parsed.width === 'number' ? parsed.width : undefined,
        height: typeof parsed.height === 'number' ? parsed.height : undefined,
        durationSec: typeof parsed.durationSec === 'number' ? parsed.durationSec : req.durationSec,
        fileSizeBytes: typeof parsed.fileSizeBytes === 'number' ? parsed.fileSizeBytes : 0,
        providerId: this.id,
        modelId,
        sourceType: 'antigravity-mcp-proxy',
        createdAt: nowIso,
      });

      const job = buildMediaJob({
        jobId,
        projectId: req.projectId,
        shotId: req.shotId,
        providerId: this.id,
        modelId,
        kind: req.kind,
        status: 'completed',
        progress: 100,
        createdAt: nowIso,
        updatedAt: nowIso,
        externalTaskId,
        engine: 'remote',
        asset,
      });
      this.jobs.set(jobId, job);
      return job;
    }

    const job = buildMediaJob({
      jobId,
      projectId: req.projectId,
      shotId: req.shotId,
      providerId: this.id,
      modelId,
      kind: req.kind,
      status: externalTaskId ? 'in_progress' : 'queued',
      progress: 20,
      createdAt: nowIso,
      updatedAt: nowIso,
      externalTaskId,
      engine: 'remote',
    });
    this.jobs.set(jobId, job);
    return job;
  }

  private async submitEnvHook(req: MediaGenerationRequest): Promise<MediaJob> {
    const cmd = this.getEnvHookCommand(req.kind);
    if (!cmd) {
      throw new MediaProviderError(
        'PROVIDER_UNCONFIGURED',
        `No ANTIGRAVITY_${req.kind.toUpperCase()}_CMD configured`,
        { providerId: this.id }
      );
    }

    const { binary, args } = splitSafeCommand(cmd);
    const jobId = generateId('job');
    const nowIso = this.now().toISOString();
    const modelId = req.modelId ?? 'antigravity-env-hook';

    const safeEnv: NodeJS.ProcessEnv = {
      PATH: this.env.PATH ?? process.env.PATH,
      HOME: this.env.HOME ?? process.env.HOME,
      SEEDANCE_MEDIA_JOB_ID: jobId,
      SEEDANCE_MEDIA_KIND: req.kind,
      SEEDANCE_MEDIA_OUTPUT_DIR: this.outputDir,
    };

    let stdout: string;
    try {
      const execRes = await this.execFile(binary, args, {
        timeout: this.timeoutMs,
        env: safeEnv,
        input: JSON.stringify(req),
      });
      stdout = execRes.stdout;
    } catch (err) {
      if (err instanceof MediaProviderError) throw err;
      const errCode = (err as NodeJS.ErrnoException | undefined)?.code;
      const errMessage = err instanceof Error ? err.message : String(err);
      if (errCode === 'ETIMEDOUT' || /timed?\s*out/i.test(errMessage)) {
        throw new MediaProviderError('TIMEOUT', `Antigravity env hook timed out: ${errMessage}`, {
          retryable: true,
          providerId: this.id,
          cause: err,
        });
      }
      if (errCode === 'ENOENT') {
        throw new MediaProviderError(
          'PROVIDER_UNCONFIGURED',
          `Antigravity env hook binary not found (${binary}): ${errMessage}`,
          {
            retryable: false,
            providerId: this.id,
            cause: err,
          }
        );
      }
      throw new MediaProviderError('UPSTREAM_ERROR', `Antigravity env hook failed: ${errMessage}`, {
        retryable: true,
        providerId: this.id,
        cause: err,
      });
    }

    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(stdout.trim());
    } catch {
      throw new MediaProviderError(
        'UPSTREAM_ERROR',
        `Antigravity env hook returned invalid JSON stdout: ${stdout.slice(0, 200)}`,
        { providerId: this.id }
      );
    }
    if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
      throw new MediaProviderError(
        'UPSTREAM_ERROR',
        'Antigravity env hook returned non-object JSON payload',
        { providerId: this.id }
      );
    }
    const parsed = rawParsed as Record<string, unknown>;

    const localPath = typeof parsed.localPath === 'string' ? parsed.localPath : undefined;
    const url =
      typeof parsed.url === 'string'
        ? parsed.url
        : localPath
          ? `file://${localPath}`
          : undefined;
    if (!url) {
      throw new MediaProviderError(
        'UPSTREAM_ERROR',
        'Antigravity env hook JSON response must contain "url" or "localPath"',
        { providerId: this.id }
      );
    }

    const defaultMime =
      req.kind === 'image' ? 'image/png' : req.kind === 'video' ? 'video/mp4' : 'audio/wav';
    const defaultExt = req.kind === 'image' ? 'png' : req.kind === 'video' ? 'mp4' : 'wav';
    const filename =
      typeof parsed.filename === 'string'
        ? parsed.filename
        : localPath
          ? path.basename(localPath)
          : `${jobId}.${defaultExt}`;

    const asset = makeAssetRecord({
      req,
      mimeType: typeof parsed.mimeType === 'string' ? parsed.mimeType : defaultMime,
      filename,
      url,
      localPath,
      width: typeof parsed.width === 'number' ? parsed.width : undefined,
      height: typeof parsed.height === 'number' ? parsed.height : undefined,
      durationSec: typeof parsed.durationSec === 'number' ? parsed.durationSec : req.durationSec,
      fileSizeBytes: typeof parsed.fileSizeBytes === 'number' ? parsed.fileSizeBytes : 0,
      providerId: this.id,
      modelId,
      sourceType: 'antigravity-env-hook',
      createdAt: nowIso,
    });

    const job = buildMediaJob({
      jobId,
      projectId: req.projectId,
      shotId: req.shotId,
      providerId: this.id,
      modelId,
      kind: req.kind,
      status: 'completed',
      progress: 100,
      createdAt: nowIso,
      updatedAt: nowIso,
      engine: 'remote',
      asset,
    });
    this.jobs.set(jobId, job);
    return job;
  }

  private submitToolHandoff(req: MediaGenerationRequest): MediaJob {
    const jobId = generateId('job');
    const nowIso = this.now().toISOString();
    const modelId = req.modelId ?? 'antigravity-native';
    const ingestEndpoint = `${this.ingestBaseUrl.replace(/\/$/, '')}/api/assets/ingest`;

    const handoff = AntigravityHandoffSchema.parse({
      action: 'invoke_native_tool',
      toolName: nativeToolNameForKind(req.kind),
      arguments: buildNativeToolArguments(req),
      ingestEndpoint,
      jobId,
    });

    const job = buildMediaJob({
      jobId,
      projectId: req.projectId,
      shotId: req.shotId,
      providerId: this.id,
      modelId,
      kind: req.kind,
      status: 'awaiting_handoff',
      progress: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
      engine: 'antigravity-handoff',
      handoff,
    });
    this.jobs.set(jobId, job);
    return job;
  }

  public completeHandoff(jobId: string, asset: AssetRecord): MediaJob | undefined {
    const existing = this.jobs.get(jobId);
    if (!existing) return undefined;
    if (existing.status !== 'awaiting_handoff') {
      throw new MediaProviderError(
        'VALIDATION_ERROR',
        `Media job "${jobId}" is not awaiting handoff (status: ${existing.status})`,
        { providerId: this.id }
      );
    }
    const validAsset = AssetRecordSchema.parse(asset);
    const updated = buildMediaJob({
      ...existing,
      status: 'completed',
      progress: 100,
      asset: validAsset,
      updatedAt: this.now().toISOString(),
    });
    this.jobs.set(jobId, updated);
    return updated;
  }

  public async poll(jobId: string): Promise<MediaJob> {
    const existing = this.jobs.get(jobId);
    if (!existing) {
      throw new MediaProviderError('NOT_FOUND', `Antigravity job not found: ${jobId}`, {
        providerId: this.id,
      });
    }
    return existing;
  }
}
