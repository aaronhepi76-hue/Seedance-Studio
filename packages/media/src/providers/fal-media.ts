import {
  generateId,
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

export const FAL_QUEUE_BASE_URL = 'https://queue.fal.run';

export interface FalMediaAdapterOptions extends AdapterBaseOptions {
  apiKey?: string;
  baseUrl?: string;
  defaultVideoModel?: string;
  defaultImageModel?: string;
  defaultAudioModel?: string;
}

interface TrackedFalJob {
  job: MediaJob;
  modelId: string;
  statusUrl: string;
  responseUrl: string;
  cancelUrl?: string;
}

function extractFalOutputUrl(payload: Record<string, unknown>): { url?: string; mimeType?: string } {
  const video = payload.video as Record<string, unknown> | undefined;
  if (video && typeof video.url === 'string') {
    return {
      url: video.url,
      mimeType: typeof video.content_type === 'string' ? video.content_type : 'video/mp4',
    };
  }
  const images = payload.images as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(images) && images[0] && typeof images[0].url === 'string') {
    return {
      url: images[0].url,
      mimeType: typeof images[0].content_type === 'string' ? images[0].content_type : 'image/png',
    };
  }
  const image = payload.image as Record<string, unknown> | undefined;
  if (image && typeof image.url === 'string') {
    return {
      url: image.url,
      mimeType: typeof image.content_type === 'string' ? image.content_type : 'image/png',
    };
  }
  const audioFile = (payload.audio_file ?? payload.audio) as Record<string, unknown> | undefined;
  if (audioFile && typeof audioFile.url === 'string') {
    return {
      url: audioFile.url,
      mimeType:
        typeof audioFile.content_type === 'string' ? audioFile.content_type : 'audio/wav',
    };
  }
  if (typeof payload.url === 'string') {
    return { url: payload.url };
  }
  return {};
}

export class FalMediaAdapter implements MediaProviderAdapter {
  public readonly id = 'fal-media';
  public readonly displayName = 'Fal.ai Queue Media (Video, Image, Audio)';
  public readonly supportedKinds: MediaKind[] = ['video', 'image', 'audio'];
  public readonly capabilities: MediaProviderCapabilities = {
    supportsReferences: true,
    maxReferenceImages: 12,
    maxReferenceVideos: 4,
    maxReferenceAudios: 4,
    supportedDurationsSec: { min: 1, max: 30 },
    supportedResolutions: ['480p', '720p', '1080p', '4k'],
    supportsNativeAudio: true,
    supportsAsyncPolling: true,
    requiresApiKey: true,
  };

  private readonly fetchImpl;
  private readonly env: Record<string, string | undefined>;
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  private readonly apiKeyOverride?: string;
  private readonly baseUrl: string;
  private readonly defaultModels: Record<MediaKind, string>;
  private readonly allowLocalhostUrls: boolean;
  private readonly jobs = new Map<string, TrackedFalJob>();

  constructor(options?: FalMediaAdapterOptions) {
    this.fetchImpl = options?.fetch ?? globalThis.fetch;
    this.env = options?.env ?? process.env;
    this.timeoutMs = options?.timeoutMs ?? 30_000;
    this.now = options?.now ?? (() => new Date());
    this.apiKeyOverride = options?.apiKey;
    this.baseUrl = (options?.baseUrl ?? FAL_QUEUE_BASE_URL).replace(/\/$/, '');
    this.defaultModels = {
      video: options?.defaultVideoModel ?? 'fal-ai/bytedance/seedance/v1/pro/text-to-video',
      image: options?.defaultImageModel ?? 'fal-ai/flux/schnell',
      audio: options?.defaultAudioModel ?? 'fal-ai/stable-audio',
    };
    this.allowLocalhostUrls = options?.allowLocalhostUrls ?? false;
  }

  private getApiKey(): string | undefined {
    return this.apiKeyOverride?.trim() || this.env.FAL_KEY?.trim() || undefined;
  }

  private getFalUrlGuard() {
    const baseHost = new URL(this.baseUrl).hostname.toLowerCase();
    return {
      allowHttpLocalhost: this.allowLocalhostUrls,
      allowedHostSuffixes: [baseHost, 'fal.run', 'fal.ai'],
    };
  }

  private assertSafeFalUrl(rawUrl: string): URL {
    return assertSafeOutboundUrl(rawUrl, this.getFalUrlGuard());
  }

  public async isConfigured(): Promise<{ ready: boolean; reason?: string }> {
    if (!this.getApiKey()) {
      return { ready: false, reason: 'FAL_KEY environment variable is not configured' };
    }
    return { ready: true };
  }

  public validateRequest(req: MediaGenerationRequest): ProviderValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    const modelId = req.modelId ?? this.defaultModels[req.kind];
    try {
      assertSafePathSegment(modelId, 'modelId', /^[a-zA-Z0-9._/-]+$/);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
    if ((req.references?.length ?? 0) > 12) {
      errors.push('Fal.ai gateway enforces a maximum of 12 multimodal references');
    }
    return { valid: errors.length === 0, errors, warnings };
  }

  public async submit(req: MediaGenerationRequest): Promise<MediaJob> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new MediaProviderError('PROVIDER_UNCONFIGURED', 'FAL_KEY is not configured', {
        providerId: this.id,
      });
    }

    const modelId = assertSafePathSegment(
      req.modelId ?? this.defaultModels[req.kind],
      'modelId',
      /^[a-zA-Z0-9._/-]+$/
    ).replace(/^\/+/, '');

    const submitUrl = `${this.baseUrl}/${modelId}`;
    this.assertSafeFalUrl(submitUrl);

    const body: Record<string, unknown> = {
      prompt: req.prompt,
      ...(req.negativePrompt ? { negative_prompt: req.negativePrompt } : {}),
      ...(req.aspectRatio && req.aspectRatio !== 'adaptive'
        ? { aspect_ratio: req.aspectRatio }
        : {}),
      ...(req.resolution ? { resolution: req.resolution } : {}),
      ...(req.durationSec !== undefined ? { duration: String(req.durationSec) } : {}),
      ...(req.seed !== undefined ? { seed: req.seed } : {}),
      ...(req.generateAudio !== undefined ? { generate_audio: req.generateAudio } : {}),
    };

    const firstFrame = req.references?.find((r) => r.role === 'first_frame');
    if (firstFrame) {
      body.image_url = firstFrame.url;
    }
    const lastFrame = req.references?.find((r) => r.role === 'last_frame');
    if (lastFrame) {
      body.end_image_url = lastFrame.url;
    }
    const extraRefs = req.references?.filter(
      (r) => r.role !== 'first_frame' && r.role !== 'last_frame'
    );
    if (extraRefs && extraRefs.length > 0) {
      body.reference_urls = extraRefs.map((r) => r.url);
    }

    const data = await fetchJsonChecked<{
      request_id?: string;
      status_url?: string;
      response_url?: string;
      cancel_url?: string;
      status?: string;
    }>(
      this.fetchImpl,
      submitUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Key ${apiKey}`,
        },
        body: JSON.stringify(body),
      },
      this.timeoutMs,
      this.id,
      { urlGuard: this.getFalUrlGuard() }
    );

    const requestId = data.request_id;
    if (!requestId) {
      throw new MediaProviderError('UPSTREAM_ERROR', 'Fal queue submit missing request_id', {
        providerId: this.id,
      });
    }

    const statusUrl = data.status_url ?? `${this.baseUrl}/${modelId}/requests/${requestId}/status`;
    const responseUrl = data.response_url ?? `${this.baseUrl}/${modelId}/requests/${requestId}`;
    const cancelUrl = data.cancel_url ?? `${this.baseUrl}/${modelId}/requests/${requestId}/cancel`;

    // SSRF domain-affinity verification on upstream-returned queue URLs
    this.assertSafeFalUrl(statusUrl);
    this.assertSafeFalUrl(responseUrl);
    this.assertSafeFalUrl(cancelUrl);

    const jobId = generateId('job');
    const nowIso = this.now().toISOString();
    const job = buildMediaJob({
      jobId,
      projectId: req.projectId,
      shotId: req.shotId,
      providerId: this.id,
      modelId,
      kind: req.kind,
      status: data.status === 'IN_PROGRESS' ? 'in_progress' : 'queued',
      progress: data.status === 'IN_PROGRESS' ? 30 : 10,
      createdAt: nowIso,
      updatedAt: nowIso,
      externalTaskId: requestId,
      engine: 'remote',
    });

    this.jobs.set(jobId, { job, modelId, statusUrl, responseUrl, cancelUrl });
    return job;
  }

  public async poll(jobId: string, externalTaskId?: string): Promise<MediaJob> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new MediaProviderError('PROVIDER_UNCONFIGURED', 'FAL_KEY is not configured', {
        providerId: this.id,
      });
    }

    const tracked = this.jobs.get(jobId);
    if (!tracked) {
      throw new MediaProviderError(
        'NOT_FOUND',
        `Fal media job not found: ${jobId}${externalTaskId ? ` (${externalTaskId})` : ''}`,
        { providerId: this.id }
      );
    }

    this.assertSafeFalUrl(tracked.statusUrl);
    const statusData = await fetchJsonChecked<{
      status?: string;
      error?: string;
      response_url?: string;
    }>(
      this.fetchImpl,
      tracked.statusUrl,
      {
        method: 'GET',
        headers: { Authorization: `Key ${apiKey}` },
      },
      this.timeoutMs,
      this.id,
      { urlGuard: this.getFalUrlGuard() }
    );

    const nowIso = this.now().toISOString();
    let updated: MediaJob;

    switch (statusData.status) {
      case 'IN_QUEUE':
        updated = buildMediaJob({ ...tracked.job, status: 'queued', progress: 15, updatedAt: nowIso });
        break;
      case 'IN_PROGRESS':
        updated = buildMediaJob({
          ...tracked.job,
          status: 'in_progress',
          progress: 55,
          updatedAt: nowIso,
        });
        break;
      case 'COMPLETED': {
        const respUrl = statusData.response_url ?? tracked.responseUrl;
        this.assertSafeFalUrl(respUrl);
        const resultData = await fetchJsonChecked<Record<string, unknown>>(
          this.fetchImpl,
          respUrl,
          {
            method: 'GET',
            headers: { Authorization: `Key ${apiKey}` },
          },
          this.timeoutMs,
          this.id,
          { urlGuard: this.getFalUrlGuard() }
        );
        const extracted = extractFalOutputUrl(resultData);
        if (!extracted.url) {
          throw new MediaProviderError(
            'UPSTREAM_ERROR',
            'Fal response completed without an output media URL',
            { providerId: this.id }
          );
        }
        const fallbackMime =
          tracked.job.kind === 'video'
            ? 'video/mp4'
            : tracked.job.kind === 'image'
              ? 'image/png'
              : 'audio/wav';
        const ext =
          tracked.job.kind === 'video' ? 'mp4' : tracked.job.kind === 'image' ? 'png' : 'wav';
        const asset = makeAssetRecord({
          projectId: tracked.job.projectId ?? 'default',
          shotId: tracked.job.shotId,
          kind: tracked.job.kind,
          mimeType: extracted.mimeType ?? fallbackMime,
          filename: `${tracked.job.externalTaskId ?? jobId}.${ext}`,
          url: extracted.url,
          fileSizeBytes: 0,
          providerId: this.id,
          modelId: tracked.modelId,
          sourceType: 'fal-media',
          createdAt: nowIso,
        });
        updated = buildMediaJob({
          ...tracked.job,
          status: 'completed',
          progress: 100,
          updatedAt: nowIso,
          asset,
        });
        break;
      }
      case 'FAILED': {
        const err = classifyUpstreamFailure(
          statusData.error ?? 'Fal job failed',
          this.id,
          undefined,
          [apiKey]
        );
        updated = buildMediaJob({
          ...tracked.job,
          status: 'failed',
          updatedAt: nowIso,
          error: err.toMediaJobError(),
        });
        break;
      }
      default:
        updated = buildMediaJob({
          ...tracked.job,
          status: 'in_progress',
          progress: 40,
          updatedAt: nowIso,
        });
        break;
    }

    tracked.job = updated;
    return updated;
  }

  public async cancel(jobId: string): Promise<void> {
    const apiKey = this.getApiKey();
    const tracked = this.jobs.get(jobId);
    if (!apiKey || !tracked?.cancelUrl) return;
    this.assertSafeFalUrl(tracked.cancelUrl);
    const res = await fetchWithTimeout(
      this.fetchImpl,
      tracked.cancelUrl,
      {
        method: 'PUT',
        headers: { Authorization: `Key ${apiKey}` },
      },
      this.timeoutMs,
      this.id,
      { urlGuard: this.getFalUrlGuard() }
    );
    if (!res.ok && res.status !== 404) {
      const body = await readResponseTextSafe(res);
      throw normalizeHttpError(res.status, body, this.id, [apiKey]);
    }
    tracked.job = buildMediaJob({
      ...tracked.job,
      status: 'cancelled',
      updatedAt: this.now().toISOString(),
    });
  }
}
