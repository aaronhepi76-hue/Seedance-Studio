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
  makeAssetRecord,
  materializeBinaryAsset,
} from './http-utils.js';
import {
  MediaProviderError,
  type AdapterBaseOptions,
  type MediaProviderAdapter,
  type ProviderValidationResult,
} from './types.js';

export const GOOGLE_GENAI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

export interface GoogleGenAIAdapterOptions extends AdapterBaseOptions {
  apiKey?: string;
  baseUrl?: string;
  defaultVideoModel?: string;
  defaultImageModel?: string;
}

export class GoogleGenAIAdapter implements MediaProviderAdapter {
  public readonly id = 'google-genai';
  public readonly displayName = 'Google GenAI (Veo 3/3.1 & Imagen 4 / Gemini Image)';
  public readonly supportedKinds: MediaKind[] = ['video', 'image'];
  public readonly capabilities: MediaProviderCapabilities = {
    supportsReferences: true,
    maxReferenceImages: 3,
    supportedDurationsSec: { min: 4, max: 8 },
    supportedResolutions: ['720p', '1080p'],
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
  private readonly baseUrl: string;
  private readonly defaultVideoModel: string;
  private readonly defaultImageModel: string;
  private readonly allowLocalhostUrls: boolean;
  private readonly jobs = new Map<string, MediaJob>();

  constructor(options?: GoogleGenAIAdapterOptions) {
    this.fetchImpl = options?.fetch ?? globalThis.fetch;
    this.env = options?.env ?? process.env;
    this.timeoutMs = options?.timeoutMs ?? 60_000;
    this.outputDir = options?.outputDir;
    this.assetBaseUrl = options?.assetBaseUrl;
    this.now = options?.now ?? (() => new Date());
    this.apiKeyOverride = options?.apiKey;
    this.baseUrl = (options?.baseUrl ?? GOOGLE_GENAI_BASE_URL).replace(/\/$/, '');
    this.defaultVideoModel = options?.defaultVideoModel ?? 'veo-3.1-generate-preview';
    this.defaultImageModel = options?.defaultImageModel ?? 'imagen-4.0-generate-001';
    this.allowLocalhostUrls = options?.allowLocalhostUrls ?? false;
  }

  private getApiKey(): string | undefined {
    return (
      this.apiKeyOverride?.trim() ||
      this.env.GEMINI_API_KEY?.trim() ||
      this.env.GOOGLE_API_KEY?.trim() ||
      undefined
    );
  }

  public async isConfigured(): Promise<{ ready: boolean; reason?: string }> {
    if (!this.getApiKey()) {
      return { ready: false, reason: 'GEMINI_API_KEY environment variable is not configured' };
    }
    return { ready: true };
  }

  public validateRequest(req: MediaGenerationRequest): ProviderValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    if (req.kind !== 'video' && req.kind !== 'image') {
      errors.push(`Google GenAI adapter supports video and image, received kind="${req.kind}"`);
    }
    const modelId =
      req.modelId ?? (req.kind === 'video' ? this.defaultVideoModel : this.defaultImageModel);
    try {
      assertSafePathSegment(modelId, 'modelId', /^[a-zA-Z0-9._-]+$/);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
    return { valid: errors.length === 0, errors, warnings };
  }

  public async submit(req: MediaGenerationRequest): Promise<MediaJob> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new MediaProviderError('PROVIDER_UNCONFIGURED', 'GEMINI_API_KEY is not configured', {
        providerId: this.id,
      });
    }

    if (req.kind === 'video') {
      return this.submitVeo(req, apiKey);
    }
    return this.submitImage(req, apiKey);
  }

  private async submitVeo(req: MediaGenerationRequest, apiKey: string): Promise<MediaJob> {
    const modelId = assertSafePathSegment(
      req.modelId ?? this.defaultVideoModel,
      'modelId',
      /^[a-zA-Z0-9._-]+$/
    );
    const submitUrl = `${this.baseUrl}/models/${encodeURIComponent(modelId)}:predictLongRunning`;
    assertSafeOutboundUrl(submitUrl, { allowHttpLocalhost: this.allowLocalhostUrls });

    const instance: Record<string, unknown> = { prompt: req.prompt };
    const firstFrame = req.references?.find((r) => r.role === 'first_frame');
    if (firstFrame) {
      instance.image = { gcsUri: firstFrame.url };
    }

    const parameters: Record<string, unknown> = {
      ...(req.aspectRatio && req.aspectRatio !== 'adaptive'
        ? { aspectRatio: req.aspectRatio }
        : {}),
      ...(req.durationSec !== undefined ? { durationSeconds: req.durationSec } : {}),
      ...(req.generateAudio !== undefined ? { generateAudio: req.generateAudio } : {}),
      ...(req.negativePrompt ? { negativePrompt: req.negativePrompt } : {}),
    };

    const data = await fetchJsonChecked<{ name?: string }>(
      this.fetchImpl,
      submitUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({ instances: [instance], parameters }),
      },
      this.timeoutMs,
      this.id,
      { urlGuard: { allowHttpLocalhost: this.allowLocalhostUrls } }
    );

    if (!data.name) {
      throw new MediaProviderError('UPSTREAM_ERROR', 'Google Veo submit missing LRO name', {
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
      status: 'in_progress',
      progress: 15,
      createdAt: nowIso,
      updatedAt: nowIso,
      externalTaskId: data.name,
      engine: 'remote',
    });
    this.jobs.set(jobId, job);
    return job;
  }

  private async submitImage(req: MediaGenerationRequest, apiKey: string): Promise<MediaJob> {
    const modelId = assertSafePathSegment(
      req.modelId ?? this.defaultImageModel,
      'modelId',
      /^[a-zA-Z0-9._-]+$/
    );
    const jobId = generateId('job');
    const nowIso = this.now().toISOString();
    const isGeminiImage = modelId.toLowerCase().includes('gemini');

    let b64Data: string | undefined;
    let mimeType = 'image/png';

    if (isGeminiImage) {
      const url = `${this.baseUrl}/models/${encodeURIComponent(modelId)}:generateContent`;
      assertSafeOutboundUrl(url, { allowHttpLocalhost: this.allowLocalhostUrls });
      const data = await fetchJsonChecked<{
        candidates?: Array<{
          content?: {
            parts?: Array<{ inlineData?: { data?: string; mimeType?: string } }>;
          };
        }>;
      }>(
        this.fetchImpl,
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: req.prompt }] }],
            generationConfig: { responseModalities: ['IMAGE'] },
          }),
        },
        this.timeoutMs,
        this.id,
        { urlGuard: { allowHttpLocalhost: this.allowLocalhostUrls } }
      );

      const parts = data.candidates?.[0]?.content?.parts ?? [];
      const imgPart = parts.find((p) => p.inlineData?.data);
      b64Data = imgPart?.inlineData?.data;
      if (imgPart?.inlineData?.mimeType) mimeType = imgPart.inlineData.mimeType;
    } else {
      const url = `${this.baseUrl}/models/${encodeURIComponent(modelId)}:predict`;
      assertSafeOutboundUrl(url, { allowHttpLocalhost: this.allowLocalhostUrls });
      const data = await fetchJsonChecked<{
        predictions?: Array<{ bytesBase64Encoded?: string; mimeType?: string }>;
      }>(
        this.fetchImpl,
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify({
            instances: [{ prompt: req.prompt }],
            parameters: {
              sampleCount: 1,
              ...(req.aspectRatio && req.aspectRatio !== 'adaptive'
                ? { aspectRatio: req.aspectRatio }
                : {}),
            },
          }),
        },
        this.timeoutMs,
        this.id,
        { urlGuard: { allowHttpLocalhost: this.allowLocalhostUrls } }
      );
      b64Data = data.predictions?.[0]?.bytesBase64Encoded;
      if (data.predictions?.[0]?.mimeType) mimeType = data.predictions[0].mimeType;
    }

    if (!b64Data) {
      throw new MediaProviderError(
        'UPSTREAM_ERROR',
        'Google GenAI image response contained no base64 image payload',
        { providerId: this.id }
      );
    }

    const buf = Buffer.from(b64Data, 'base64');
    const ext = mimeType.includes('jpeg') ? 'jpg' : mimeType.includes('webp') ? 'webp' : 'png';
    const filename = `${jobId}.${ext}`;
    const mat = await materializeBinaryAsset({
      data: buf,
      filename,
      mimeType,
      outputDir: this.outputDir,
      assetBaseUrl: this.assetBaseUrl,
    });

    const asset = makeAssetRecord({
      req,
      kind: 'image',
      mimeType,
      filename,
      url: mat.url,
      localPath: mat.localPath,
      fileSizeBytes: buf.length,
      providerId: this.id,
      modelId,
      sourceType: 'google-genai',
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
    this.jobs.set(jobId, job);
    return job;
  }

  public async poll(jobId: string, externalTaskId?: string): Promise<MediaJob> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new MediaProviderError('PROVIDER_UNCONFIGURED', 'GEMINI_API_KEY is not configured', {
        providerId: this.id,
      });
    }

    const existing = this.jobs.get(jobId);
    if (existing && (existing.status === 'completed' || existing.status === 'failed')) {
      return existing;
    }

    const opName = externalTaskId ?? existing?.externalTaskId;
    if (!opName) {
      throw new MediaProviderError('NOT_FOUND', `Google GenAI job not found: ${jobId}`, {
        providerId: this.id,
      });
    }
    const cleanOp = assertSafePathSegment(opName, 'operationName', /^[a-zA-Z0-9._/-]+$/).replace(
      /^\/+/,
      ''
    );

    const pollUrl = `${this.baseUrl}/${cleanOp}`;
    assertSafeOutboundUrl(pollUrl, { allowHttpLocalhost: this.allowLocalhostUrls });

    const data = await fetchJsonChecked<{
      name?: string;
      done?: boolean;
      error?: { code?: number; message?: string };
      response?: {
        generateVideoResponse?: {
          generatedSamples?: Array<{ video?: { uri?: string } }>;
        };
      };
    }>(
      this.fetchImpl,
      pollUrl,
      {
        method: 'GET',
        headers: { 'x-goog-api-key': apiKey },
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
      externalTaskId: cleanOp,
      engine: 'remote',
    };

    if (!data.done) {
      const updated = buildMediaJob({
        ...baseJob,
        status: 'in_progress',
        progress: 50,
        updatedAt: nowIso,
      });
      this.jobs.set(jobId, updated);
      return updated;
    }

    if (data.error) {
      const err = classifyUpstreamFailure(
        data.error.message ?? 'Google Veo operation failed',
        this.id,
        data.error.code !== undefined ? String(data.error.code) : undefined,
        [apiKey]
      );
      const updated = buildMediaJob({
        ...baseJob,
        status: 'failed',
        updatedAt: nowIso,
        error: err.toMediaJobError(),
      });
      this.jobs.set(jobId, updated);
      return updated;
    }

    const videoUri = data.response?.generateVideoResponse?.generatedSamples?.[0]?.video?.uri;
    if (!videoUri) {
      throw new MediaProviderError(
        'UPSTREAM_ERROR',
        'Google Veo operation completed without generated video URI',
        { providerId: this.id }
      );
    }

    const asset = makeAssetRecord({
      projectId: baseJob.projectId ?? 'default',
      shotId: baseJob.shotId,
      kind: 'video',
      mimeType: 'video/mp4',
      filename: `${jobId}.mp4`,
      url: videoUri,
      fileSizeBytes: 0,
      providerId: this.id,
      modelId: baseJob.modelId,
      sourceType: 'google-genai',
      createdAt: nowIso,
    });

    const updated = buildMediaJob({
      ...baseJob,
      status: 'completed',
      progress: 100,
      updatedAt: nowIso,
      asset,
    });
    this.jobs.set(jobId, updated);
    return updated;
  }
}
