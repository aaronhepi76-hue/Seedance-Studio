import {
  generateId,
  type MediaGenerationRequest,
  type MediaJob,
  type MediaKind,
  type MediaProviderCapabilities,
} from '@seedance/core';
import {
  assertSafeOutboundUrl,
  buildMediaJob,
  classifyUpstreamFailure,
  extractSecretsFromHeaders,
  fetchJsonChecked,
  makeAssetRecord,
} from './http-utils.js';
import {
  MediaProviderError,
  type AdapterBaseOptions,
  type MediaProviderAdapter,
  type ProviderValidationResult,
} from './types.js';

const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Safely extracts a nested value from JSON data using dot/bracket JSONPath syntax
 * (e.g. "$.data.outputs[0].url"). Blocks prototype pollution keys and uses zero eval.
 */
export function extractJsonPath(data: unknown, pathExpr: string): unknown {
  const trimmed = pathExpr.trim();
  if (!trimmed) return undefined;
  const withoutRoot = trimmed.startsWith('$.')
    ? trimmed.slice(2)
    : trimmed.startsWith('$')
      ? trimmed.slice(1)
      : trimmed;

  if (!withoutRoot) return data;

  const tokens: Array<string | number> = [];
  const tokenRegex = /([^[.\]]+)|\[(\d+|'[^']*'|"[^"]*")\]/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(withoutRoot)) !== null) {
    if (match[1] !== undefined) {
      const key = match[1];
      if (FORBIDDEN_PATH_KEYS.has(key)) {
        throw new MediaProviderError(
          'VALIDATION_ERROR',
          `Forbidden JSONPath segment "${key}" blocked for security`
        );
      }
      tokens.push(key);
    } else if (match[2] !== undefined) {
      const rawBracket = match[2];
      if (/^\d+$/.test(rawBracket)) {
        tokens.push(Number.parseInt(rawBracket, 10));
      } else {
        const unquoted = rawBracket.slice(1, -1);
        if (FORBIDDEN_PATH_KEYS.has(unquoted)) {
          throw new MediaProviderError(
            'VALIDATION_ERROR',
            `Forbidden JSONPath segment "${unquoted}" blocked for security`
          );
        }
        tokens.push(unquoted);
      }
    }
  }

  let current: unknown = data;
  for (const token of tokens) {
    if (current === null || current === undefined) return undefined;
    if (typeof token === 'number') {
      if (!Array.isArray(current)) return undefined;
      current = current[token];
    } else {
      if (typeof current !== 'object') return undefined;
      const obj = current as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(obj, token)) return undefined;
      current = obj[token];
    }
  }
  return current;
}

function resolveTemplateValue(
  keyPath: string,
  ctx: {
    req: MediaGenerationRequest;
    env: Record<string, string | undefined>;
    taskId?: string;
  }
): unknown {
  const parts = keyPath.trim().split('.');
  for (const part of parts) {
    if (FORBIDDEN_PATH_KEYS.has(part)) {
      throw new MediaProviderError(
        'VALIDATION_ERROR',
        `Forbidden template key "${part}" blocked for security`
      );
    }
  }

  if (parts[0] === 'env' && parts[1]) {
    return ctx.env[parts[1]] ?? '';
  }
  if (parts[0] === 'taskId') {
    return ctx.taskId ?? '';
  }

  const root: Record<string, unknown> = {
    prompt: ctx.req.prompt,
    negativePrompt: ctx.req.negativePrompt ?? '',
    kind: ctx.req.kind,
    modelId: ctx.req.modelId ?? '',
    aspectRatio: ctx.req.aspectRatio ?? '16:9',
    resolution: ctx.req.resolution ?? '1080p',
    durationSec: ctx.req.durationSec ?? 5,
    seed: ctx.req.seed ?? 0,
    voiceId: ctx.req.voiceId ?? '',
    audioSubtype: ctx.req.audioSubtype ?? '',
    req: ctx.req,
  };

  let cur: unknown = root;
  for (const p of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return '';
    const rec = cur as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(rec, p)) return '';
    cur = rec[p];
  }
  return cur ?? '';
}

function renderStringTemplate(
  template: string,
  ctx: {
    req: MediaGenerationRequest;
    env: Record<string, string | undefined>;
    taskId?: string;
  },
  urlEncodeValues = false
): string {
  return template.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_full, expr: string) => {
    const val = resolveTemplateValue(expr, ctx);
    const str = typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean'
      ? String(val)
      : JSON.stringify(val);
    return urlEncodeValues ? encodeURIComponent(str) : str;
  });
}

function renderBodyTemplate(
  node: unknown,
  ctx: {
    req: MediaGenerationRequest;
    env: Record<string, string | undefined>;
    taskId?: string;
  }
): unknown {
  if (typeof node === 'string') {
    const exactMatch = /^\{\{\s*([^}]+?)\s*\}\}$/.exec(node);
    if (exactMatch) {
      return resolveTemplateValue(exactMatch[1]!, ctx);
    }
    return renderStringTemplate(node, ctx, false);
  }
  if (Array.isArray(node)) {
    return node.map((item) => renderBodyTemplate(item, ctx));
  }
  if (node !== null && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (FORBIDDEN_PATH_KEYS.has(k)) continue;
      out[k] = renderBodyTemplate(v, ctx);
    }
    return out;
  }
  return node;
}

export interface GenericHttpAdapterOptions extends AdapterBaseOptions {
  id?: string;
  displayName?: string;
  supportedKinds?: MediaKind[];
  submitUrlTemplate?: string;
  method?: 'POST' | 'PUT';
  headers?: Record<string, string>;
  bodyTemplate?: Record<string, unknown>;
  outputUrlPath?: string;
  taskIdPath?: string;
  pollUrlTemplate?: string;
  statusPath?: string;
  completedStatuses?: string[];
  failedStatuses?: string[];
  errorMessagePath?: string;
}

interface TrackedGenericJob {
  job: MediaJob;
  req: MediaGenerationRequest;
  pollUrl?: string;
}

export class GenericHttpAdapter implements MediaProviderAdapter {
  public readonly id: string;
  public readonly displayName: string;
  public readonly supportedKinds: MediaKind[];
  public readonly capabilities: MediaProviderCapabilities;

  private readonly fetchImpl;
  private readonly env: Record<string, string | undefined>;
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  private readonly submitUrlTemplate?: string;
  private readonly method: 'POST' | 'PUT';
  private readonly headersTemplate: Record<string, string>;
  private readonly bodyTemplate: Record<string, unknown>;
  private readonly outputUrlPath: string;
  private readonly taskIdPath?: string;
  private readonly pollUrlTemplate?: string;
  private readonly statusPath: string;
  private readonly completedStatuses: Set<string>;
  private readonly failedStatuses: Set<string>;
  private readonly errorMessagePath: string;
  private readonly allowLocalhostUrls: boolean;
  private readonly jobs = new Map<string, TrackedGenericJob>();

  constructor(options?: GenericHttpAdapterOptions) {
    this.id = options?.id ?? 'generic-http';
    this.displayName = options?.displayName ?? 'Generic HTTP Media Adapter (Custom / Suno / ComfyUI)';
    this.supportedKinds = options?.supportedKinds ?? ['image', 'video', 'audio'];
    this.fetchImpl = options?.fetch ?? globalThis.fetch;
    this.env = options?.env ?? process.env;
    this.timeoutMs = options?.timeoutMs ?? 30_000;
    this.now = options?.now ?? (() => new Date());
    this.submitUrlTemplate = options?.submitUrlTemplate ?? this.env.GENERIC_MEDIA_SUBMIT_URL;
    this.method = options?.method ?? 'POST';
    this.headersTemplate = options?.headers ?? {};
    this.bodyTemplate = options?.bodyTemplate ?? {
      prompt: '{{prompt}}',
      kind: '{{kind}}',
      model: '{{modelId}}',
      aspect_ratio: '{{aspectRatio}}',
      duration: '{{durationSec}}',
    };
    this.outputUrlPath = options?.outputUrlPath ?? '$.url';
    this.taskIdPath = options?.taskIdPath;
    this.pollUrlTemplate = options?.pollUrlTemplate ?? this.env.GENERIC_MEDIA_POLL_URL;
    this.statusPath = options?.statusPath ?? '$.status';
    this.completedStatuses = new Set(
      (options?.completedStatuses ?? ['completed', 'succeeded', 'done', 'success']).map((s) =>
        s.toLowerCase()
      )
    );
    this.failedStatuses = new Set(
      (options?.failedStatuses ?? ['failed', 'error', 'cancelled']).map((s) => s.toLowerCase())
    );
    this.errorMessagePath = options?.errorMessagePath ?? '$.error';
    this.allowLocalhostUrls = options?.allowLocalhostUrls ?? false;

    this.capabilities = {
      supportsReferences: true,
      supportedResolutions: ['480p', '720p', '1080p', '4k'],
      supportsNativeAudio: true,
      supportsAsyncPolling: Boolean(this.pollUrlTemplate),
      requiresApiKey: false,
    };
  }

  public async isConfigured(): Promise<{ ready: boolean; reason?: string }> {
    if (!this.submitUrlTemplate?.trim()) {
      return {
        ready: false,
        reason: 'Generic HTTP submitUrlTemplate (or GENERIC_MEDIA_SUBMIT_URL) is not configured',
      };
    }
    return { ready: true };
  }

  public validateRequest(req: MediaGenerationRequest): ProviderValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    if (!this.submitUrlTemplate?.trim()) {
      errors.push('Generic HTTP submitUrlTemplate is not configured');
    } else {
      try {
        const rendered = renderStringTemplate(
          this.submitUrlTemplate,
          { req, env: this.env },
          false
        );
        assertSafeOutboundUrl(rendered, { allowHttpLocalhost: this.allowLocalhostUrls });
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    return { valid: errors.length === 0, errors, warnings };
  }

  private renderHeaders(req: MediaGenerationRequest, taskId?: string): Record<string, string> {
    const out: Record<string, string> = { 'Content-Type': 'application/json' };
    for (const [k, v] of Object.entries(this.headersTemplate)) {
      out[k] = renderStringTemplate(v, { req, env: this.env, taskId }, false);
    }
    return out;
  }

  public async submit(req: MediaGenerationRequest): Promise<MediaJob> {
    if (!this.submitUrlTemplate?.trim()) {
      throw new MediaProviderError(
        'PROVIDER_UNCONFIGURED',
        'Generic HTTP submitUrlTemplate is not configured',
        { providerId: this.id }
      );
    }

    const submitUrl = renderStringTemplate(this.submitUrlTemplate, { req, env: this.env }, false);
    assertSafeOutboundUrl(submitUrl, { allowHttpLocalhost: this.allowLocalhostUrls });

    const body = renderBodyTemplate(this.bodyTemplate, { req, env: this.env });
    const data = await fetchJsonChecked<unknown>(
      this.fetchImpl,
      submitUrl,
      {
        method: this.method,
        headers: this.renderHeaders(req),
        body: JSON.stringify(body),
      },
      this.timeoutMs,
      this.id,
      {
        urlGuard: { allowHttpLocalhost: this.allowLocalhostUrls },
        allowArray: true,
      }
    );

    const jobId = generateId('job');
    const nowIso = this.now().toISOString();
    const modelId = req.modelId ?? this.id;

    const directUrl = extractJsonPath(data, this.outputUrlPath);
    if (typeof directUrl === 'string' && directUrl.length > 0) {
      const mime =
        req.kind === 'video' ? 'video/mp4' : req.kind === 'image' ? 'image/png' : 'audio/wav';
      const ext = req.kind === 'video' ? 'mp4' : req.kind === 'image' ? 'png' : 'wav';
      const asset = makeAssetRecord({
        req,
        mimeType: mime,
        filename: `${jobId}.${ext}`,
        url: directUrl,
        fileSizeBytes: 0,
        providerId: this.id,
        modelId,
        sourceType: this.id,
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
      this.jobs.set(jobId, { job, req });
      return job;
    }

    const taskIdRaw = this.taskIdPath ? extractJsonPath(data, this.taskIdPath) : undefined;
    const externalTaskId =
      typeof taskIdRaw === 'string' || typeof taskIdRaw === 'number'
        ? String(taskIdRaw).trim()
        : undefined;

    if (!externalTaskId || !this.pollUrlTemplate) {
      throw new MediaProviderError(
        'UPSTREAM_ERROR',
        `Generic HTTP response matched neither outputUrlPath ("${this.outputUrlPath}") nor async taskIdPath`,
        { providerId: this.id }
      );
    }

    const pollUrl = renderStringTemplate(
      this.pollUrlTemplate,
      { req, env: this.env, taskId: encodeURIComponent(externalTaskId) },
      false
    );
    assertSafeOutboundUrl(pollUrl, { allowHttpLocalhost: this.allowLocalhostUrls });

    const job = buildMediaJob({
      jobId,
      projectId: req.projectId,
      shotId: req.shotId,
      providerId: this.id,
      modelId,
      kind: req.kind,
      status: 'queued',
      progress: 10,
      createdAt: nowIso,
      updatedAt: nowIso,
      externalTaskId,
      engine: 'remote',
    });
    this.jobs.set(jobId, { job, req, pollUrl });
    return job;
  }

  public async poll(jobId: string, externalTaskId?: string): Promise<MediaJob> {
    const tracked = this.jobs.get(jobId);
    if (!tracked) {
      throw new MediaProviderError('NOT_FOUND', `Generic HTTP job not found: ${jobId}`, {
        providerId: this.id,
      });
    }
    if (tracked.job.status === 'completed' || tracked.job.status === 'failed') {
      return tracked.job;
    }

    const resolvedTaskId = (externalTaskId ?? tracked.job.externalTaskId)?.trim();
    const pollUrl =
      tracked.pollUrl ??
      (this.pollUrlTemplate && resolvedTaskId
        ? renderStringTemplate(
            this.pollUrlTemplate,
            {
              req: tracked.req,
              env: this.env,
              taskId: encodeURIComponent(resolvedTaskId),
            },
            false
          )
        : undefined);

    if (!pollUrl) {
      throw new MediaProviderError('VALIDATION_ERROR', 'No pollUrlTemplate configured', {
        providerId: this.id,
      });
    }
    assertSafeOutboundUrl(pollUrl, { allowHttpLocalhost: this.allowLocalhostUrls });

    const pollHeaders = this.renderHeaders(
      tracked.req,
      externalTaskId ?? tracked.job.externalTaskId
    );
    const data = await fetchJsonChecked<unknown>(
      this.fetchImpl,
      pollUrl,
      {
        method: 'GET',
        headers: pollHeaders,
      },
      this.timeoutMs,
      this.id,
      {
        urlGuard: { allowHttpLocalhost: this.allowLocalhostUrls },
        allowArray: true,
      }
    );

    const nowIso = this.now().toISOString();
    const rawStatus = extractJsonPath(data, this.statusPath);
    const statusStr = typeof rawStatus === 'string' ? rawStatus.toLowerCase() : '';
    const outputUrl = extractJsonPath(data, this.outputUrlPath);

    let updated: MediaJob;
    if (
      this.completedStatuses.has(statusStr) ||
      (typeof outputUrl === 'string' && outputUrl.length > 0 && !this.failedStatuses.has(statusStr))
    ) {
      if (typeof outputUrl !== 'string' || outputUrl.length === 0) {
        throw new MediaProviderError(
          'UPSTREAM_ERROR',
          `Generic HTTP poll completed without output URL at "${this.outputUrlPath}"`,
          { providerId: this.id }
        );
      }
      const mime =
        tracked.job.kind === 'video'
          ? 'video/mp4'
          : tracked.job.kind === 'image'
            ? 'image/png'
            : 'audio/wav';
      const ext =
        tracked.job.kind === 'video' ? 'mp4' : tracked.job.kind === 'image' ? 'png' : 'wav';
      const asset = makeAssetRecord({
        req: tracked.req,
        mimeType: mime,
        filename: `${tracked.job.externalTaskId ?? jobId}.${ext}`,
        url: outputUrl,
        fileSizeBytes: 0,
        providerId: this.id,
        modelId: tracked.job.modelId,
        sourceType: this.id,
        createdAt: nowIso,
      });
      updated = buildMediaJob({
        ...tracked.job,
        status: 'completed',
        progress: 100,
        updatedAt: nowIso,
        asset,
      });
    } else if (this.failedStatuses.has(statusStr)) {
      const errVal = extractJsonPath(data, this.errorMessagePath);
      const errMsg = typeof errVal === 'string' ? errVal : 'Generic HTTP job failed';
      const err = classifyUpstreamFailure(
        errMsg,
        this.id,
        undefined,
        extractSecretsFromHeaders(pollHeaders)
      );
      updated = buildMediaJob({
        ...tracked.job,
        status: 'failed',
        updatedAt: nowIso,
        error: err.toMediaJobError(),
      });
    } else {
      updated = buildMediaJob({
        ...tracked.job,
        status: 'in_progress',
        progress: 50,
        updatedAt: nowIso,
      });
    }

    tracked.job = updated;
    return updated;
  }
}
