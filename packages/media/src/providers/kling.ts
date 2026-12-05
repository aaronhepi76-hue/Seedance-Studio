import { createHmac } from 'node:crypto';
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
  scrubSecretsFromText,
} from './http-utils.js';
import {
  MediaProviderError,
  type AdapterBaseOptions,
  type MediaProviderAdapter,
  type ProviderValidationResult,
} from './types.js';

export const KLING_API_BASE_URL = 'https://api.klingai.com/v1';

export interface KlingAdapterOptions extends AdapterBaseOptions {
  accessKey?: string;
  secretKey?: string;
  baseUrl?: string;
  defaultModelId?: string;
}

function base64UrlEncode(data: Buffer | string): string {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

/**
 * Mints a fresh HS256 JWT for Kling API authentication using Node crypto HMAC-SHA256.
 * Payload: { iss: accessKey, exp: nowSec + 1800, nbf: nowSec - 5 }.
 */
export function createKlingJwt(
  accessKey: string,
  secretKey: string,
  nowSec: number = Math.floor(Date.now() / 1000)
): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iss: accessKey,
      exp: Math.floor(nowSec) + 1800,
      nbf: Math.floor(nowSec) - 5,
    })
  );
  const signingInput = `${header}.${payload}`;
  const sig = createHmac('sha256', secretKey).update(signingInput).digest();
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

interface TrackedKlingJob {
  job: MediaJob;
  endpoint: 'text2video' | 'image2video' | 'video-extend';
}

export class KlingAdapter implements MediaProviderAdapter {
  public readonly id = 'kling';
  public readonly displayName = 'Kling AI Video API';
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
  private readonly accessKeyOverride?: string;
  private readonly secretKeyOverride?: string;
  private readonly baseUrl: string;
  private readonly defaultModelId: string;
  private readonly allowLocalhostUrls: boolean;
  private readonly jobs = new Map<string, TrackedKlingJob>();

  constructor(options?: KlingAdapterOptions) {
    this.fetchImpl = options?.fetch ?? globalThis.fetch;
    this.env = options?.env ?? process.env;
    this.timeoutMs = options?.timeoutMs ?? 30_000;
    this.now = options?.now ?? (() => new Date());
    this.accessKeyOverride = options?.accessKey;
    this.secretKeyOverride = options?.secretKey;
    this.baseUrl = (options?.baseUrl ?? KLING_API_BASE_URL).replace(/\/$/, '');
    this.defaultModelId = options?.defaultModelId ?? 'kling-v2-master';
    this.allowLocalhostUrls = options?.allowLocalhostUrls ?? false;
  }

  private getCredentials(): { accessKey?: string; secretKey?: string } {
    return {
      accessKey: this.accessKeyOverride?.trim() || this.env.KLING_ACCESS_KEY?.trim() || undefined,
      secretKey: this.secretKeyOverride?.trim() || this.env.KLING_SECRET_KEY?.trim() || undefined,
    };
  }

  private collectSecrets(token?: string): string[] {
    const { accessKey, secretKey } = this.getCredentials();
    return [token, accessKey, secretKey].filter(
      (s): s is string => typeof s === 'string' && s.trim().length > 0
    );
  }

  private mintFreshToken(): string {
    const { accessKey, secretKey } = this.getCredentials();
    if (!accessKey || !secretKey) {
      throw new MediaProviderError(
        'PROVIDER_UNCONFIGURED',
        'KLING_ACCESS_KEY and KLING_SECRET_KEY are required',
        { providerId: this.id }
      );
    }
    return createKlingJwt(accessKey, secretKey, Math.floor(this.now().getTime() / 1000));
  }

  public async isConfigured(): Promise<{ ready: boolean; reason?: string }> {
    const { accessKey, secretKey } = this.getCredentials();
    if (!accessKey || !secretKey) {
      return {
        ready: false,
        reason: 'KLING_ACCESS_KEY and KLING_SECRET_KEY environment variables are not configured',
      };
    }
    return { ready: true };
  }

  public validateRequest(req: MediaGenerationRequest): ProviderValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    if (req.kind !== 'video') {
      errors.push(`Kling adapter only supports video generation, received kind="${req.kind}"`);
    }
    return { valid: errors.length === 0, errors, warnings };
  }

  public async submit(req: MediaGenerationRequest): Promise<MediaJob> {
    const token = this.mintFreshToken();
    const firstFrame = req.references?.find(
      (r) => r.role === 'first_frame' || r.role === 'reference_image'
    );
    const lastFrame = req.references?.find((r) => r.role === 'last_frame');
    const endpoint: TrackedKlingJob['endpoint'] =
      req.taskMode === 'video_extend'
        ? 'video-extend'
        : firstFrame
          ? 'image2video'
          : 'text2video';

    const submitUrl = `${this.baseUrl}/videos/${endpoint}`;
    assertSafeOutboundUrl(submitUrl, { allowHttpLocalhost: this.allowLocalhostUrls });

    const modelId = req.modelId ?? this.defaultModelId;
    const duration = req.durationSec !== undefined && req.durationSec >= 8 ? '10' : '5';
    const body: Record<string, unknown> = {
      model_name: modelId,
      prompt: req.prompt,
      duration,
      ...(req.negativePrompt ? { negative_prompt: req.negativePrompt } : {}),
      ...(req.aspectRatio && req.aspectRatio !== 'adaptive'
        ? { aspect_ratio: req.aspectRatio }
        : {}),
      ...(firstFrame ? { image: firstFrame.url } : {}),
      ...(lastFrame ? { image_tail: lastFrame.url } : {}),
    };

    const res = await fetchJsonChecked<{
      code?: number;
      message?: string;
      data?: { task_id?: string; task_status?: string };
    }>(
      this.fetchImpl,
      submitUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      },
      this.timeoutMs,
      this.id,
      {
        urlGuard: { allowHttpLocalhost: this.allowLocalhostUrls },
        extraSecrets: this.collectSecrets(token),
      }
    );

    if (res.code !== undefined && res.code !== 0) {
      throw this.classifyKlingApiError(res.code, res.message, this.collectSecrets(token));
    }

    const taskId = res.data?.task_id;
    if (!taskId) {
      throw new MediaProviderError('UPSTREAM_ERROR', 'Kling submit response missing data.task_id', {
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
      status: res.data?.task_status === 'processing' ? 'in_progress' : 'queued',
      progress: 10,
      createdAt: nowIso,
      updatedAt: nowIso,
      externalTaskId: taskId,
      engine: 'remote',
    });

    this.jobs.set(jobId, { job, endpoint });
    return job;
  }

  public async poll(jobId: string, externalTaskId?: string): Promise<MediaJob> {
    // Always mint a fresh HS256 JWT on every poll request
    const token = this.mintFreshToken();
    const tracked = this.jobs.get(jobId);
    const taskId = externalTaskId ?? tracked?.job.externalTaskId;
    if (!taskId) {
      throw new MediaProviderError('NOT_FOUND', `Kling job not found: ${jobId}`, {
        providerId: this.id,
      });
    }
    assertSafePathSegment(taskId, 'externalTaskId');

    const endpoint = tracked?.endpoint ?? 'text2video';
    const pollUrl = `${this.baseUrl}/videos/${endpoint}/${encodeURIComponent(taskId)}`;
    assertSafeOutboundUrl(pollUrl, { allowHttpLocalhost: this.allowLocalhostUrls });

    const res = await fetchJsonChecked<{
      code?: number;
      message?: string;
      data?: {
        task_id?: string;
        task_status?: string;
        task_status_msg?: string;
        task_result?: {
          videos?: Array<{ url?: string; duration?: string }>;
        };
      };
    }>(
      this.fetchImpl,
      pollUrl,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      },
      this.timeoutMs,
      this.id,
      {
        urlGuard: { allowHttpLocalhost: this.allowLocalhostUrls },
        extraSecrets: this.collectSecrets(token),
      }
    );

    if (res.code !== undefined && res.code !== 0) {
      throw this.classifyKlingApiError(res.code, res.message, this.collectSecrets(token));
    }

    const nowIso = this.now().toISOString();
    const baseJob: MediaJob = tracked?.job ?? {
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

    const status = res.data?.task_status;
    let updated: MediaJob;
    switch (status) {
      case 'submitted':
        updated = buildMediaJob({ ...baseJob, status: 'queued', progress: 15, updatedAt: nowIso });
        break;
      case 'processing':
        updated = buildMediaJob({
          ...baseJob,
          status: 'in_progress',
          progress: 55,
          updatedAt: nowIso,
        });
        break;
      case 'succeed': {
        const video = res.data?.task_result?.videos?.[0];
        if (!video?.url) {
          throw new MediaProviderError(
            'UPSTREAM_ERROR',
            'Kling task succeeded without video URL',
            { providerId: this.id }
          );
        }
        const dur = video.duration ? Number.parseFloat(video.duration) : undefined;
        const asset = makeAssetRecord({
          projectId: baseJob.projectId ?? 'default',
          shotId: baseJob.shotId,
          kind: 'video',
          mimeType: 'video/mp4',
          filename: `${taskId}.mp4`,
          url: video.url,
          durationSec: dur && Number.isFinite(dur) ? dur : undefined,
          fileSizeBytes: 0,
          providerId: this.id,
          modelId: baseJob.modelId,
          sourceType: 'kling',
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
      case 'failed': {
        const err = classifyUpstreamFailure(
          res.data?.task_status_msg ?? res.message ?? 'Kling generation failed',
          this.id,
          undefined,
          this.collectSecrets(token)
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

    this.jobs.set(jobId, { job: updated, endpoint });
    return updated;
  }

  private classifyKlingApiError(
    code: number,
    message?: string,
    extraSecrets?: readonly string[]
  ): MediaProviderError {
    const secrets = extraSecrets ?? this.collectSecrets();
    const rawMsg = message?.trim() || `Kling error code ${code}`;
    const msg = scrubSecretsFromText(rawMsg, secrets);
    if (
      (code >= 1000 && code <= 1004) ||
      /\b(auth|jwt|token|unauthorized|signature|access[_\s-]?key|secret[_\s-]?key)\b/i.test(msg)
    ) {
      return new MediaProviderError('AUTH_FAILED', msg, {
        retryable: false,
        providerId: this.id,
      });
    }
    if (
      code === 1302 ||
      code === 1303 ||
      /\b(rate[_\s-]?limit|too many requests|quota|throttl)/i.test(msg)
    ) {
      return new MediaProviderError('RATE_LIMITED', msg, {
        retryable: true,
        providerId: this.id,
      });
    }
    if (code === 1301) {
      return new MediaProviderError('CONTENT_POLICY', msg, {
        retryable: false,
        providerId: this.id,
      });
    }
    return classifyUpstreamFailure(msg, this.id, String(code), secrets);
  }
}
