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
  materializeBinaryAsset,
  normalizeHttpError,
  readResponseTextSafe,
} from './http-utils.js';
import {
  MediaProviderError,
  type AdapterBaseOptions,
  type MediaProviderAdapter,
  type ProviderValidationResult,
} from './types.js';

export const OPENAI_DEFAULT_BASE_URL = 'https://api.openai.com';

export interface OpenAICompatibleMediaAdapterOptions extends AdapterBaseOptions {
  apiKey?: string;
  baseUrl?: string;
  defaultImageModel?: string;
  defaultAudioModel?: string;
  defaultVideoModel?: string;
}

function mapOpenAIImageSize(aspectRatio?: string): string {
  if (aspectRatio === '9:16' || aspectRatio === '3:4') return '1024x1536';
  if (aspectRatio === '16:9' || aspectRatio === '21:9' || aspectRatio === '4:3') return '1536x1024';
  return '1024x1024';
}

export class OpenAICompatibleMediaAdapter implements MediaProviderAdapter {
  public readonly id = 'openai-compatible-media';
  public readonly displayName = 'OpenAI-Compatible Media (gpt-image-1, TTS, /v1/videos)';
  public readonly supportedKinds: MediaKind[] = ['image', 'audio', 'video'];
  public readonly capabilities: MediaProviderCapabilities = {
    supportsReferences: true,
    maxReferenceImages: 4,
    supportedDurationsSec: { min: 1, max: 30 },
    supportedResolutions: ['480p', '720p', '1080p'],
    supportsNativeAudio: true,
    supportsAsyncPolling: true,
    requiresApiKey: true,
  };

  private readonly fetchImpl;
  private readonly env: Record<string, string | undefined>;
  private readonly timeoutMs: number;
  private readonly outputDir?: string;
  private readonly assetBaseUrl?: string;
  private readonly now: () => Date;
  private readonly apiKeyOverride?: string;
  private readonly baseUrlOverride?: string;
  private readonly defaultImageModel: string;
  private readonly defaultAudioModel: string;
  private readonly defaultVideoModel: string;
  private readonly allowLocalhostUrls: boolean;
  private readonly jobs = new Map<string, { job: MediaJob; baseUrl: string; apiKey?: string }>();

  constructor(options?: OpenAICompatibleMediaAdapterOptions) {
    this.fetchImpl = options?.fetch ?? globalThis.fetch;
    this.env = options?.env ?? process.env;
    this.timeoutMs = options?.timeoutMs ?? 60_000;
    this.outputDir = options?.outputDir;
    this.assetBaseUrl = options?.assetBaseUrl;
    this.now = options?.now ?? (() => new Date());
    this.apiKeyOverride = options?.apiKey;
    this.baseUrlOverride = options?.baseUrl;
    this.defaultImageModel = options?.defaultImageModel ?? 'gpt-image-1';
    this.defaultAudioModel = options?.defaultAudioModel ?? 'gpt-4o-mini-tts';
    this.defaultVideoModel = options?.defaultVideoModel ?? 'sora-2';
    this.allowLocalhostUrls = options?.allowLocalhostUrls ?? false;
  }

  private getCallerApiKey(req?: MediaGenerationRequest): string | undefined {
    return typeof req?.providerOptions?.apiKey === 'string' &&
      req.providerOptions.apiKey.trim().length > 0
      ? req.providerOptions.apiKey.trim()
      : undefined;
  }

  private getApiKey(req?: MediaGenerationRequest): string | undefined {
    const reqKey = this.getCallerApiKey(req);
    return (
      reqKey ||
      this.apiKeyOverride?.trim() ||
      this.env.OPENAI_API_KEY?.trim() ||
      this.env.OPENAI_MEDIA_API_KEY?.trim() ||
      undefined
    );
  }

  private getConfiguredBaseUrl(): string {
    const raw =
      this.baseUrlOverride ??
      this.env.OPENAI_MEDIA_BASE_URL ??
      this.env.OPENAI_BASE_URL ??
      OPENAI_DEFAULT_BASE_URL;
    return raw.trim().replace(/\/v1\/?$/, '').replace(/\/$/, '');
  }

  private getBaseUrl(req?: MediaGenerationRequest): string {
    const configured = this.getConfiguredBaseUrl();
    const reqBaseUrl =
      typeof req?.providerOptions?.baseUrl === 'string' && req.providerOptions.baseUrl.trim().length > 0
        ? req.providerOptions.baseUrl.trim().replace(/\/v1\/?$/, '').replace(/\/$/, '')
        : undefined;

    if (reqBaseUrl) {
      const parsedReq = assertSafeOutboundUrl(reqBaseUrl, {
        allowHttpLocalhost: this.allowLocalhostUrls,
      });
      let configuredOrigin: string | undefined;
      try {
        configuredOrigin = new URL(configured).origin;
      } catch {
        configuredOrigin = undefined;
      }
      if (parsedReq.origin !== configuredOrigin && !this.getCallerApiKey(req)) {
        throw new MediaProviderError(
          'VALIDATION_ERROR',
          `Per-request providerOptions.baseUrl "${parsedReq.origin}" requires a caller-supplied providerOptions.apiKey when targeting a different origin than the server-configured endpoint`,
          { providerId: this.id }
        );
      }
      return reqBaseUrl;
    }

    return configured;
  }

  public async isConfigured(req?: MediaGenerationRequest): Promise<{ ready: boolean; reason?: string }> {
    if (!this.getApiKey(req)) {
      return { ready: false, reason: 'OPENAI_API_KEY environment variable is not configured' };
    }
    return { ready: true };
  }

  public validateRequest(req: MediaGenerationRequest): ProviderValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    if (!req.prompt.trim()) {
      errors.push('Prompt must be non-empty');
    }
    if (req.kind === 'image' && (req.modelId === 'dall-e-3' || req.modelId === 'dall-e-2')) {
      warnings.push(
        `Model "${req.modelId}" is deprecated; migrate to "gpt-image-1" for higher fidelity and better prompt adherence.`
      );
    }
    return { valid: errors.length === 0, errors, warnings };
  }

  public async submit(req: MediaGenerationRequest): Promise<MediaJob> {
    const apiKey = this.getApiKey(req);
    if (!apiKey) {
      throw new MediaProviderError('PROVIDER_UNCONFIGURED', 'OPENAI_API_KEY is not configured', {
        providerId: this.id,
      });
    }

    if (req.kind === 'image') {
      return this.submitImage(req, apiKey);
    }
    if (req.kind === 'audio') {
      return this.submitAudio(req, apiKey);
    }
    return this.submitVideo(req, apiKey);
  }

  private async submitImage(req: MediaGenerationRequest, apiKey: string): Promise<MediaJob> {
    const baseUrl = this.getBaseUrl(req);
    const url = `${baseUrl}/v1/images/generations`;
    assertSafeOutboundUrl(url, { allowHttpLocalhost: this.allowLocalhostUrls });

    const modelId = req.modelId ?? this.defaultImageModel;
    const data = await fetchJsonChecked<{
      data?: Array<{ b64_json?: string; url?: string }>;
    }>(
      this.fetchImpl,
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: modelId,
          prompt: req.prompt,
          size: mapOpenAIImageSize(req.aspectRatio),
          n: 1,
        }),
      },
      this.timeoutMs,
      this.id,
      { urlGuard: { allowHttpLocalhost: this.allowLocalhostUrls } }
    );

    const item = data.data?.[0];
    if (!item || (!item.b64_json && !item.url)) {
      throw new MediaProviderError(
        'UPSTREAM_ERROR',
        'OpenAI image response missing data[0].b64_json and data[0].url',
        { providerId: this.id }
      );
    }

    const jobId = generateId('job');
    const nowIso = this.now().toISOString();
    const filename = `${jobId}.png`;
    let assetUrl: string;
    let localPath: string | undefined;
    let fileSizeBytes = 0;

    if (item.b64_json) {
      const buf = Buffer.from(item.b64_json, 'base64');
      fileSizeBytes = buf.length;
      const mat = await materializeBinaryAsset({
        data: buf,
        filename,
        mimeType: 'image/png',
        outputDir: this.outputDir,
        assetBaseUrl: this.assetBaseUrl,
      });
      assetUrl = mat.url;
      localPath = mat.localPath;
    } else {
      assetUrl = item.url!;
    }

    const asset = makeAssetRecord({
      req,
      kind: 'image',
      mimeType: 'image/png',
      filename,
      url: assetUrl,
      localPath,
      fileSizeBytes,
      providerId: this.id,
      modelId,
      sourceType: 'openai-compatible-media',
      createdAt: nowIso,
    });

    const job = buildMediaJob({
      jobId,
      projectId: req.projectId,
      shotId: req.shotId,
      providerId: this.id,
      modelId,
      kind: 'image',
      status: 'completed',
      progress: 100,
      createdAt: nowIso,
      updatedAt: nowIso,
      engine: 'remote',
      asset,
    });
    this.jobs.set(jobId, { job, baseUrl, apiKey: this.getCallerApiKey(req) });
    return job;
  }

  private async submitAudio(req: MediaGenerationRequest, apiKey: string): Promise<MediaJob> {
    const baseUrl = this.getBaseUrl(req);
    const url = `${baseUrl}/v1/audio/speech`;
    assertSafeOutboundUrl(url, { allowHttpLocalhost: this.allowLocalhostUrls });

    const modelId = req.modelId ?? this.defaultAudioModel;
    const format =
      typeof req.providerOptions?.response_format === 'string'
        ? req.providerOptions.response_format
        : 'wav';
    const voice = req.voiceId ?? 'alloy';

    const res = await fetchWithTimeout(
      this.fetchImpl,
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: modelId,
          voice,
          input: req.prompt,
          response_format: format,
        }),
      },
      this.timeoutMs,
      this.id,
      { urlGuard: { allowHttpLocalhost: this.allowLocalhostUrls } }
    );

    if (!res.ok) {
      const body = await readResponseTextSafe(res);
      throw normalizeHttpError(res.status, body, this.id, [apiKey]);
    }

    const buf = Buffer.from(await res.arrayBuffer());
    const mimeType =
      format === 'mp3'
        ? 'audio/mpeg'
        : format === 'opus'
          ? 'audio/ogg'
          : format === 'flac'
            ? 'audio/flac'
            : 'audio/wav';
    const jobId = generateId('job');
    const nowIso = this.now().toISOString();
    const filename = `${jobId}.${format}`;

    const mat = await materializeBinaryAsset({
      data: buf,
      filename,
      mimeType,
      outputDir: this.outputDir,
      assetBaseUrl: this.assetBaseUrl,
    });

    const asset = makeAssetRecord({
      req,
      kind: 'audio',
      mimeType,
      filename,
      url: mat.url,
      localPath: mat.localPath,
      hasAudio: true,
      fileSizeBytes: buf.length,
      providerId: this.id,
      modelId,
      sourceType: 'openai-compatible-media',
      createdAt: nowIso,
    });

    const job = buildMediaJob({
      jobId,
      projectId: req.projectId,
      shotId: req.shotId,
      providerId: this.id,
      modelId,
      kind: 'audio',
      status: 'completed',
      progress: 100,
      createdAt: nowIso,
      updatedAt: nowIso,
      engine: 'remote',
      asset,
    });
    this.jobs.set(jobId, { job, baseUrl, apiKey: this.getCallerApiKey(req) });
    return job;
  }

  private async submitVideo(req: MediaGenerationRequest, apiKey: string): Promise<MediaJob> {
    const baseUrl = this.getBaseUrl(req);
    const url = `${baseUrl}/v1/videos`;
    assertSafeOutboundUrl(url, { allowHttpLocalhost: this.allowLocalhostUrls });

    const modelId = req.modelId ?? this.defaultVideoModel;
    const data = await fetchJsonChecked<{ id?: string; status?: string; url?: string }>(
      this.fetchImpl,
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: modelId,
          prompt: req.prompt,
          ...(req.durationSec !== undefined ? { seconds: req.durationSec } : {}),
          ...(req.aspectRatio && req.aspectRatio !== 'adaptive'
            ? { aspect_ratio: req.aspectRatio }
            : {}),
        }),
      },
      this.timeoutMs,
      this.id,
      { urlGuard: { allowHttpLocalhost: this.allowLocalhostUrls } }
    );

    const jobId = generateId('job');
    const nowIso = this.now().toISOString();

    if (data.status === 'completed' && data.url) {
      const asset = makeAssetRecord({
        req,
        kind: 'video',
        mimeType: 'video/mp4',
        filename: `${data.id ?? jobId}.mp4`,
        url: data.url,
        fileSizeBytes: 0,
        providerId: this.id,
        modelId,
        sourceType: 'openai-compatible-media',
        createdAt: nowIso,
      });
      const job = buildMediaJob({
        jobId,
        projectId: req.projectId,
        shotId: req.shotId,
        providerId: this.id,
        modelId,
        kind: 'video',
        status: 'completed',
        progress: 100,
        createdAt: nowIso,
        updatedAt: nowIso,
        externalTaskId: data.id,
        engine: 'remote',
        asset,
      });
      this.jobs.set(jobId, { job, baseUrl });
      return job;
    }

    if (!data.id) {
      throw new MediaProviderError('UPSTREAM_ERROR', 'OpenAI /v1/videos response missing id', {
        providerId: this.id,
      });
    }

    const job = buildMediaJob({
      jobId,
      projectId: req.projectId,
      shotId: req.shotId,
      providerId: this.id,
      modelId,
      kind: 'video',
      status: data.status === 'in_progress' ? 'in_progress' : 'queued',
      progress: 15,
      createdAt: nowIso,
      updatedAt: nowIso,
      externalTaskId: data.id,
      engine: 'remote',
    });
    this.jobs.set(jobId, { job, baseUrl, apiKey: this.getCallerApiKey(req) });
    return job;
  }

  public async poll(jobId: string, externalTaskId?: string): Promise<MediaJob> {
    const tracked = this.jobs.get(jobId);
    const existing = tracked?.job;
    if (existing && (existing.status === 'completed' || existing.status === 'failed')) {
      return existing;
    }
    const configuredBaseUrl = this.getConfiguredBaseUrl();
    const baseUrl = tracked?.baseUrl ?? configuredBaseUrl;
    const parsedTarget = assertSafeOutboundUrl(`${baseUrl}/v1/videos`, {
      allowHttpLocalhost: this.allowLocalhostUrls,
    });
    let configuredOrigin: string | undefined;
    try {
      configuredOrigin = new URL(configuredBaseUrl).origin;
    } catch {
      configuredOrigin = undefined;
    }
    if (parsedTarget.origin !== configuredOrigin && !tracked?.apiKey) {
      throw new MediaProviderError(
        'VALIDATION_ERROR',
        `Refusing to poll untrusted origin "${parsedTarget.origin}" with server OPENAI_API_KEY`,
        { providerId: this.id }
      );
    }

    const apiKey = tracked?.apiKey ?? this.getApiKey();
    if (!apiKey) {
      throw new MediaProviderError('PROVIDER_UNCONFIGURED', 'OPENAI_API_KEY is not configured', {
        providerId: this.id,
      });
    }

    const taskId = externalTaskId ?? existing?.externalTaskId;
    if (!taskId) {
      throw new MediaProviderError('NOT_FOUND', `OpenAI-compatible media job not found: ${jobId}`, {
        providerId: this.id,
      });
    }
    assertSafePathSegment(taskId, 'externalTaskId');

    const pollUrl = `${baseUrl}/v1/videos/${encodeURIComponent(taskId)}`;
    assertSafeOutboundUrl(pollUrl, { allowHttpLocalhost: this.allowLocalhostUrls });

    const data = await fetchJsonChecked<{
      id?: string;
      status?: string;
      progress?: number;
      url?: string;
      video_url?: string;
      error?: { message?: string; code?: string };
    }>(
      this.fetchImpl,
      pollUrl,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}` },
      },
      this.timeoutMs,
      this.id,
      { urlGuard: { allowHttpLocalhost: this.allowLocalhostUrls } }
    );

    const nowIso = this.now().toISOString();
    const baseJob: MediaJob = existing ?? {
      jobId,
      providerId: this.id,
      modelId: this.defaultVideoModel,
      kind: 'video',
      status: 'in_progress',
      createdAt: nowIso,
      updatedAt: nowIso,
      externalTaskId: taskId,
      engine: 'remote',
    };

    let updated: MediaJob;
    if (data.status === 'completed' || data.status === 'succeeded') {
      const videoUrl = data.url ?? data.video_url;
      if (!videoUrl) {
        throw new MediaProviderError(
          'UPSTREAM_ERROR',
          'OpenAI /v1/videos completed without output URL',
          { providerId: this.id }
        );
      }
      const asset = makeAssetRecord({
        projectId: baseJob.projectId ?? 'default',
        shotId: baseJob.shotId,
        kind: 'video',
        mimeType: 'video/mp4',
        filename: `${taskId}.mp4`,
        url: videoUrl,
        fileSizeBytes: 0,
        providerId: this.id,
        modelId: baseJob.modelId,
        sourceType: 'openai-compatible-media',
        createdAt: nowIso,
      });
      updated = buildMediaJob({
        ...baseJob,
        status: 'completed',
        progress: 100,
        updatedAt: nowIso,
        asset,
      });
    } else if (data.status === 'failed') {
      const err = classifyUpstreamFailure(
        data.error?.message ?? 'OpenAI video generation failed',
        this.id,
        data.error?.code,
        [apiKey]
      );
      updated = buildMediaJob({
        ...baseJob,
        status: 'failed',
        updatedAt: nowIso,
        error: err.toMediaJobError(),
      });
    } else {
      updated = buildMediaJob({
        ...baseJob,
        status: data.status === 'queued' ? 'queued' : 'in_progress',
        progress: typeof data.progress === 'number' ? data.progress : 50,
        updatedAt: nowIso,
      });
    }

    this.jobs.set(jobId, { job: updated, baseUrl, apiKey: tracked?.apiKey });
    return updated;
  }
}
