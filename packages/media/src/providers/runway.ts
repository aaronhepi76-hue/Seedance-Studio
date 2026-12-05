import {
  generateId,
  type AspectRatio,
  type MediaGenerationRequest,
  type MediaJob,
  type MediaKind,
  type MediaProviderCapabilities,
} from '@seedance/core';
import {
  assertSafeOutboundUrl,
  assertSafePathSegment,
  buildMediaJob,
  classifyUpstreamFailure,
  fetchJsonChecked,
  fetchWithTimeout,
  makeAssetRecord,
  normalizeHttpError,
  readResponseTextSafe,
} from './http-utils.js';
import {
  MediaProviderError,
  type AdapterBaseOptions,
  type MediaProviderAdapter,
  type ProviderValidationResult,
} from './types.js';

export const RUNWAY_API_BASE_URL = 'https://api.dev.runwayml.com/v1';
export const RUNWAY_API_VERSION = '2024-11-06';

export interface RunwayAdapterOptions extends AdapterBaseOptions {
  apiKey?: string;
  baseUrl?: string;
  apiVersion?: string;
  defaultModelId?: string;
}

function mapRunwayRatio(aspectRatio: AspectRatio | undefined): string {
  switch (aspectRatio) {
    case '9:16':
    case '9:21':
      return '720:1280';
    case '1:1':
      return '960:960';
    case '21:9':
      return '1584:672';
    case '4:3':
      return '1104:832';
    case '3:4':
      return '832:1104';
    default:
      return '1280:720';
  }
}

export class RunwayAdapter implements MediaProviderAdapter {
  public readonly id = 'runway';
  public readonly displayName = 'Runway Gen-4 / Gen-3 Video API';
  public readonly supportedKinds: MediaKind[] = ['video'];
  public readonly capabilities: MediaProviderCapabilities = {
    supportsReferences: true,
    maxReferenceImages: 2,
    supportedDurationsSec: { min: 5, max: 10 },
    supportedResolutions: ['720p', '1080p'],
    supportsNativeAudio: false,
    supportsAsyncPolling: true,
    requiresApiKey: true,
  };

  private readonly fetchImpl;
  private readonly env: Record<string, string | undefined>;
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  private readonly apiKeyOverride?: string;
  private readonly baseUrl: string;
  private readonly apiVersion: string;
  private readonly defaultModelId: string;
  private readonly allowLocalhostUrls: boolean;
  private readonly jobs = new Map<string, MediaJob>();

  constructor(options?: RunwayAdapterOptions) {
    this.fetchImpl = options?.fetch ?? globalThis.fetch;
    this.env = options?.env ?? process.env;
    this.timeoutMs = options?.timeoutMs ?? 30_000;
    this.now = options?.now ?? (() => new Date());
    this.apiKeyOverride = options?.apiKey;
    this.baseUrl = (options?.baseUrl ?? RUNWAY_API_BASE_URL).replace(/\/$/, '');
    this.apiVersion = options?.apiVersion ?? RUNWAY_API_VERSION;
    this.defaultModelId = options?.defaultModelId ?? 'gen4_turbo';
    this.allowLocalhostUrls = options?.allowLocalhostUrls ?? false;
  }

  private getApiKey(): string | undefined {
    return this.apiKeyOverride?.trim() || this.env.RUNWAYML_API_SECRET?.trim() || undefined;
  }

  private buildHeaders(apiKey: string, hasBody = false): Record<string, string> {
    return {
      Authorization: `Bearer ${apiKey}`,
      'X-Runway-Version': this.apiVersion,
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
    };
  }

  public async isConfigured(): Promise<{ ready: boolean; reason?: string }> {
    if (!this.getApiKey()) {
      return { ready: false, reason: 'RUNWAYML_API_SECRET environment variable is not configured' };
    }
    return { ready: true };
  }

  public validateRequest(req: MediaGenerationRequest): ProviderValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    if (req.kind !== 'video') {
      errors.push(`Runway adapter only supports video generation, received kind="${req.kind}"`);
    }
    if (req.durationSec !== undefined && (req.durationSec < 1 || req.durationSec > 10)) {
      warnings.push('Runway typically accepts 5s or 10s durations; duration will be clamped');
    }
    return { valid: errors.length === 0, errors, warnings };
  }

  public async submit(req: MediaGenerationRequest): Promise<MediaJob> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new MediaProviderError('PROVIDER_UNCONFIGURED', 'RUNWAYML_API_SECRET is not configured', {
        providerId: this.id,
      });
    }

    const firstFrame = req.references?.find(
      (r) => r.role === 'first_frame' || r.role === 'reference_image'
    );
    const endpoint = firstFrame ? 'image_to_video' : 'text_to_video';
    const submitUrl = `${this.baseUrl}/${endpoint}`;
    assertSafeOutboundUrl(submitUrl, { allowHttpLocalhost: this.allowLocalhostUrls });

    const modelId = req.modelId ?? this.defaultModelId;
    const duration = req.durationSec !== undefined && req.durationSec >= 8 ? 10 : 5;
    const body: Record<string, unknown> = {
      model: modelId,
      promptText: req.prompt,
      ratio: mapRunwayRatio(req.aspectRatio),
      duration,
      ...(firstFrame ? { promptImage: firstFrame.url } : {}),
      ...(req.seed !== undefined ? { seed: req.seed } : {}),
    };

    const data = await fetchJsonChecked<{ id?: string }>(
      this.fetchImpl,
      submitUrl,
      {
        method: 'POST',
        headers: this.buildHeaders(apiKey, true),
        body: JSON.stringify(body),
      },
      this.timeoutMs,
      this.id,
      { urlGuard: { allowHttpLocalhost: this.allowLocalhostUrls } }
    );

    if (!data.id) {
      throw new MediaProviderError('UPSTREAM_ERROR', 'Runway submit response missing task id', {
        providerId: this.id,
      });
    }

    const jobId = generateId('job');
    const nowIso = this.now().toISOString();
    const job = buildMediaJob({
      jobId,
      projectId: req.projectId,
      shotId: req.shotId,
      providerId: this.id,
      modelId,
      kind: 'video',
      status: 'queued',
      progress: 10,
      createdAt: nowIso,
      updatedAt: nowIso,
      externalTaskId: data.id,
      engine: 'remote',
    });
    this.jobs.set(jobId, job);
    return job;
  }

  public async poll(jobId: string, externalTaskId?: string): Promise<MediaJob> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new MediaProviderError('PROVIDER_UNCONFIGURED', 'RUNWAYML_API_SECRET is not configured', {
        providerId: this.id,
      });
    }

    const existing = this.jobs.get(jobId);
    const taskId = externalTaskId ?? existing?.externalTaskId;
    if (!taskId) {
      throw new MediaProviderError('NOT_FOUND', `Runway job not found: ${jobId}`, {
        providerId: this.id,
      });
    }
    assertSafePathSegment(taskId, 'externalTaskId');

    const pollUrl = `${this.baseUrl}/tasks/${encodeURIComponent(taskId)}`;
    assertSafeOutboundUrl(pollUrl, { allowHttpLocalhost: this.allowLocalhostUrls });

    const data = await fetchJsonChecked<{
      id?: string;
      status?: string;
      progress?: number;
      output?: string[];
      failure?: string;
      failureCode?: string;
    }>(
      this.fetchImpl,
      pollUrl,
      {
        method: 'GET',
        headers: this.buildHeaders(apiKey, false),
      },
      this.timeoutMs,
      this.id,
      { urlGuard: { allowHttpLocalhost: this.allowLocalhostUrls } }
    );

    const nowIso = this.now().toISOString();
    const baseJob: MediaJob = existing ?? {
      jobId,
      providerId: this.id,
      modelId: this.defaultModelId,
      kind: 'video',
      status: 'in_progress',
      createdAt: nowIso,
      updatedAt: nowIso,
      externalTaskId: taskId,
      engine: 'remote',
    };

    let updated: MediaJob;
    switch (data.status) {
      case 'PENDING':
      case 'THROTTLED':
        updated = buildMediaJob({ ...baseJob, status: 'queued', progress: 15, updatedAt: nowIso });
        break;
      case 'RUNNING': {
        const pct =
          typeof data.progress === 'number'
            ? Math.max(0, Math.min(99, Math.round(data.progress <= 1 ? data.progress * 100 : data.progress)))
            : 50;
        updated = buildMediaJob({ ...baseJob, status: 'in_progress', progress: pct, updatedAt: nowIso });
        break;
      }
      case 'SUCCEEDED': {
        const outputUrl = data.output?.[0];
        if (!outputUrl) {
          throw new MediaProviderError('UPSTREAM_ERROR', 'Runway task succeeded without output URL', {
            providerId: this.id,
          });
        }
        const asset = makeAssetRecord({
          projectId: baseJob.projectId ?? 'default',
          shotId: baseJob.shotId,
          kind: 'video',
          mimeType: 'video/mp4',
          filename: `${taskId}.mp4`,
          url: outputUrl,
          fileSizeBytes: 0,
          providerId: this.id,
          modelId: baseJob.modelId,
          sourceType: 'runway',
          createdAt: nowIso,
        });
        updated = buildMediaJob({
          ...baseJob,
          status: 'completed',
          progress: 100,
          updatedAt: nowIso,
          asset,
        });
        break;
      }
      case 'CANCELLED':
        updated = buildMediaJob({ ...baseJob, status: 'cancelled', updatedAt: nowIso });
        break;
      case 'FAILED': {
        const err = classifyUpstreamFailure(
          data.failure ?? 'Runway generation failed',
          this.id,
          data.failureCode,
          [apiKey]
        );
        updated = buildMediaJob({
          ...baseJob,
          status: 'failed',
          updatedAt: nowIso,
          error: err.toMediaJobError(),
        });
        break;
      }
      default:
        updated = buildMediaJob({ ...baseJob, status: 'in_progress', progress: 40, updatedAt: nowIso });
        break;
    }

    this.jobs.set(jobId, updated);
    return updated;
  }

  public async cancel(jobId: string, externalTaskId?: string): Promise<void> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new MediaProviderError('PROVIDER_UNCONFIGURED', 'RUNWAYML_API_SECRET is not configured', {
        providerId: this.id,
      });
    }
    const existing = this.jobs.get(jobId);
    const taskId = externalTaskId ?? existing?.externalTaskId;
    if (!taskId) return;
    assertSafePathSegment(taskId, 'externalTaskId');

    const cancelUrl = `${this.baseUrl}/tasks/${encodeURIComponent(taskId)}`;
    assertSafeOutboundUrl(cancelUrl, { allowHttpLocalhost: this.allowLocalhostUrls });

    const res = await fetchWithTimeout(
      this.fetchImpl,
      cancelUrl,
      {
        method: 'DELETE',
        headers: this.buildHeaders(apiKey, false),
      },
      this.timeoutMs,
      this.id,
      { urlGuard: { allowHttpLocalhost: this.allowLocalhostUrls } }
    );
    if (!res.ok && res.status !== 404) {
      const body = await readResponseTextSafe(res);
      throw normalizeHttpError(res.status, body, this.id, [apiKey]);
    }
    if (existing) {
      this.jobs.set(
        jobId,
        buildMediaJob({ ...existing, status: 'cancelled', updatedAt: this.now().toISOString() })
      );
    }
  }
}
