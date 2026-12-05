import {
  UnknownModelProfileError,
  generateId,
  lintSeedanceShot,
  resolveEffectiveProfile,
  type ArkContentItem,
  type EffectiveModelCapabilityProfile,
  type MediaGenerationRequest,
  type MediaJob,
  type MediaKind,
  type MediaProviderCapabilities,
  type MediaReference,
  type MultimodalApiRole,
  type MultimodalRefSlot,
  type MultimodalSourceType,
  type SeedanceArkTaskPayload,
  type SeedanceTaskMode,
  type Shot,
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

export const BYTEPLUS_ARK_BASE_URL = 'https://ark.ap-southeast.bytepluses.com/api/v3';
export const VOLCENGINE_ARK_BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3';

export interface SeedanceArkAdapterOptions extends AdapterBaseOptions {
  apiKey?: string;
  baseUrl?: string;
  region?: 'intl' | 'cn';
  defaultModelId?: string;
}

const LOCKED_TASK_MODES = new Set<SeedanceTaskMode>([
  'first_frame_i2v',
  'first_last_frame_i2v',
  'edit_video',
  'edit_audio',
  'extend_forward',
  'extend_backward',
  'seamless_transition',
]);

function mapMediaTaskModeToSeedance(req: MediaGenerationRequest): SeedanceTaskMode {
  const opts = req.providerOptions ?? {};
  const explicitMode = opts.seedanceTaskMode ?? opts.seedanceSubMode;
  if (typeof explicitMode === 'string') {
    return explicitMode as SeedanceTaskMode;
  }

  switch (req.taskMode) {
    case 't2v':
      return 't2v';
    case 'i2v':
      return 'first_frame_i2v';
    case 'first_last_frame':
      return 'first_last_frame_i2v';
    case 'omni_reference':
      return 'omni_r2v';
    case 'video_edit':
      return opts.audioOnlyEdit === true || opts.editDomain === 'audio' ? 'edit_audio' : 'edit_video';
    case 'video_extend':
      return opts.direction === 'backward' || opts.extendDirection === 'backward'
        ? 'extend_backward'
        : 'extend_forward';
    case 'seamless_transition':
      return 'seamless_transition';
    case 'white_model_render':
      return 'white_model_render';
    case 'green_screen_render':
      return 'green_screen_render';
    default: {
      const refs = req.references ?? [];
      const hasFirst = refs.some((r) => r.role === 'first_frame');
      const hasLast = refs.some((r) => r.role === 'last_frame');
      const hasOtherRef = refs.some(
        (r) =>
          r.role === 'reference_image' ||
          r.role === 'reference_video' ||
          r.role === 'reference_audio' ||
          r.role === 'character_ref' ||
          r.role === 'style_ref' ||
          r.role === 'white_model'
      );
      if (hasFirst && hasLast) return 'first_last_frame_i2v';
      if (hasFirst) return 'first_frame_i2v';
      if (hasOtherRef) return 'omni_r2v';
      return 't2v';
    }
  }
}

function mapMediaRefToSlotAndContent(
  ref: MediaReference,
  counters: { image: number; video: number; audio: number }
): { slot: MultimodalRefSlot; contentItem: ArkContentItem } {
  if (ref.role === 'reference_video' || ref.role === 'white_model') {
    counters.video += 1;
    const slotTag =
      ref.role === 'white_model' ? `@WhiteModel ${counters.video}` : `@Video ${counters.video}`;
    const sourceType: MultimodalSourceType =
      ref.role === 'white_model' ? 'white_model' : 'camera_motion';
    return {
      slot: {
        slotTag,
        apiRole: 'reference_video',
        sourceType,
        uri: ref.url,
        assetId: ref.assetId,
        assignedJob: ref.label ?? ref.role,
        mediaMeta: ref.durationSec ? { durationSec: ref.durationSec } : undefined,
      },
      contentItem: {
        type: 'video_url',
        video_url: { url: ref.url },
        role: 'reference_video',
      },
    };
  }

  if (ref.role === 'reference_audio') {
    counters.audio += 1;
    return {
      slot: {
        slotTag: `@Audio ${counters.audio}`,
        apiRole: 'reference_audio',
        sourceType: 'audio_sfx',
        uri: ref.url,
        assetId: ref.assetId,
        assignedJob: ref.label ?? 'reference_audio',
        mediaMeta: ref.durationSec ? { durationSec: ref.durationSec } : undefined,
      },
      contentItem: {
        type: 'audio_url',
        audio_url: { url: ref.url },
        role: 'reference_audio',
      },
    };
  }

  counters.image += 1;
  const apiRole: MultimodalApiRole =
    ref.role === 'first_frame'
      ? 'first_frame'
      : ref.role === 'last_frame'
        ? 'last_frame'
        : 'reference_image';
  const sourceType: MultimodalSourceType =
    ref.role === 'character_ref'
      ? 'character'
      : ref.role === 'style_ref'
        ? 'style'
        : 'storyboard';

  return {
    slot: {
      slotTag: `@Image ${counters.image}`,
      apiRole,
      sourceType,
      uri: ref.url,
      assetId: ref.assetId,
      assignedJob: ref.label ?? ref.role,
    },
    contentItem: {
      type: 'image_url',
      image_url: { url: ref.url },
      role: apiRole,
    },
  };
}

interface TrackedArkJob {
  job: MediaJob;
  baseUrl: string;
  outputFormat: 'mp4' | 'mov';
}

export class SeedanceArkAdapter implements MediaProviderAdapter {
  public readonly id = 'seedance-ark';
  public readonly displayName = 'BytePlus / Volcengine Seedance Ark (2.0 & 2.5)';
  public readonly supportedKinds: MediaKind[] = ['video'];
  public readonly capabilities: MediaProviderCapabilities = {
    supportsReferences: true,
    maxReferenceImages: 30,
    maxReferenceVideos: 10,
    maxReferenceAudios: 10,
    supportedDurationsSec: { min: 4, max: 30 },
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
  private readonly baseUrlOverride?: string;
  private readonly regionDefault: 'intl' | 'cn';
  private readonly defaultModelId: string;
  private readonly allowLocalhostUrls: boolean;
  private readonly jobs = new Map<string, TrackedArkJob>();

  constructor(options?: SeedanceArkAdapterOptions) {
    this.fetchImpl = options?.fetch ?? globalThis.fetch;
    this.env = options?.env ?? process.env;
    this.timeoutMs = options?.timeoutMs ?? 30_000;
    this.now = options?.now ?? (() => new Date());
    this.apiKeyOverride = options?.apiKey;
    this.baseUrlOverride = options?.baseUrl;
    this.regionDefault = options?.region ?? (this.env.ARK_REGION === 'cn' ? 'cn' : 'intl');
    this.defaultModelId = options?.defaultModelId ?? 'dreamina-seedance-2-5-260628';
    this.allowLocalhostUrls = options?.allowLocalhostUrls ?? false;
  }

  private getApiKey(): string | undefined {
    return this.apiKeyOverride?.trim() || this.env.ARK_API_KEY?.trim() || undefined;
  }

  private resolveRegion(req?: MediaGenerationRequest): 'intl' | 'cn' {
    const reqRegion = req?.providerOptions?.region;
    if (reqRegion === 'cn' || reqRegion === 'intl') return reqRegion;
    return this.regionDefault;
  }

  private resolveBaseUrl(req?: MediaGenerationRequest): string {
    const configured = (this.baseUrlOverride ?? this.env.ARK_BASE_URL)?.trim().replace(/\/$/, '');
    const reqBaseUrl =
      typeof req?.providerOptions?.baseUrl === 'string' && req.providerOptions.baseUrl.trim().length > 0
        ? req.providerOptions.baseUrl.trim().replace(/\/$/, '')
        : undefined;

    if (reqBaseUrl) {
      const parsedReq = assertSafeOutboundUrl(reqBaseUrl, {
        allowHttpLocalhost: this.allowLocalhostUrls,
      });
      const reqHost = parsedReq.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
      const isOfficialArkHost =
        reqHost === 'bytepluses.com' ||
        reqHost.endsWith('.bytepluses.com') ||
        reqHost === 'volces.com' ||
        reqHost.endsWith('.volces.com');

      let matchesConfiguredOrigin = false;
      if (configured) {
        try {
          matchesConfiguredOrigin = new URL(configured).origin === parsedReq.origin;
        } catch {
          matchesConfiguredOrigin = false;
        }
      }

      if (!isOfficialArkHost && !matchesConfiguredOrigin) {
        throw new MediaProviderError(
          'VALIDATION_ERROR',
          `Untrusted providerOptions.baseUrl "${parsedReq.origin}" is not permitted when using server ARK_API_KEY`,
          { providerId: this.id }
        );
      }
      return reqBaseUrl;
    }

    if (configured) {
      return configured;
    }
    return this.resolveRegion(req) === 'cn' ? VOLCENGINE_ARK_BASE_URL : BYTEPLUS_ARK_BASE_URL;
  }

  public async isConfigured(): Promise<{ ready: boolean; reason?: string }> {
    const key = this.getApiKey();
    if (!key) {
      return { ready: false, reason: 'ARK_API_KEY environment variable is not configured' };
    }
    return { ready: true };
  }

  public buildPayloadAndShot(req: MediaGenerationRequest): {
    profile: EffectiveModelCapabilityProfile;
    payload: SeedanceArkTaskPayload;
    syntheticShot: Shot;
    extraErrors: string[];
    extraWarnings: string[];
  } {
    const extraErrors: string[] = [];
    const extraWarnings: string[] = [];
    const region = this.resolveRegion(req);
    const providerProfileId = region === 'cn' ? 'volcengine-cn' : 'byteplus-modelark';
    const profile = resolveEffectiveProfile(req.modelId ?? this.defaultModelId, providerProfileId);
    const taskMode = mapMediaTaskModeToSeedance(req);

    if (req.outputFormat === 'webm') {
      extraErrors.push('Seedance Ark does not support webm output; use mp4 or mov');
    }
    const outputFormat: 'mp4' | 'mov' = req.outputFormat === 'mov' ? 'mov' : 'mp4';

    const counters = { image: 0, video: 0, audio: 0 };
    const slots: MultimodalRefSlot[] = [];
    const content: ArkContentItem[] = [{ type: 'text', text: req.prompt }];

    for (const ref of req.references ?? []) {
      const mapped = mapMediaRefToSlotAndContent(ref, counters);
      slots.push(mapped.slot);
      content.push(mapped.contentItem);
    }

    const isLocked = LOCKED_TASK_MODES.has(taskMode);
    const autoCoerce = req.providerOptions?.autoCoerceLockedParams === true;

    let ratio = req.aspectRatio ?? (isLocked && profile.family === '2.5' ? 'adaptive' : '16:9');
    if (isLocked && profile.family === '2.5' && ratio !== 'adaptive' && autoCoerce) {
      extraWarnings.push(`Auto-coerced Locked task ratio from "${ratio}" to "adaptive"`);
      ratio = 'adaptive';
    }

    let duration: number;
    if (taskMode === 'edit_video' || taskMode === 'edit_audio') {
      duration = req.durationSec ?? -1;
      if (duration !== -1 && autoCoerce) {
        extraWarnings.push(`Auto-coerced edit duration from ${duration} to -1`);
        duration = -1;
      }
    } else {
      duration = req.durationSec ?? 5;
    }

    if (req.draft && req.resolution && req.resolution !== '480p') {
      extraWarnings.push(
        `Draft mode renders at 480p; requested resolution "${req.resolution}" will be overridden`
      );
    }

    const resolution = req.draft
      ? '480p'
      : (req.resolution ?? (profile.resolutions.includes('1080p') ? '1080p' : '720p'));

    const isOmniLike =
      taskMode === 'omni_r2v' ||
      taskMode === 'white_model_render' ||
      taskMode === 'green_screen_render';

    const payload: SeedanceArkTaskPayload = {
      model: profile.effectiveModelId,
      content,
      ratio,
      duration: Math.round(duration),
      resolution,
      output_format: outputFormat,
      generate_audio: req.generateAudio ?? true,
      ...(req.returnLastFrame !== undefined ? { return_last_frame: req.returnLastFrame } : {}),
      ...(req.draft !== undefined ? { draft: req.draft } : {}),
      ...(req.draftTaskId !== undefined ? { draft_task_id: req.draftTaskId } : {}),
      ...(isOmniLike && profile.family === '2.5'
        ? { omni_reference_task_type: 'auto' as const }
        : {}),
      ...(req.seed !== undefined ? { seed: req.seed } : {}),
      ...(req.negativePrompt !== undefined ? { negative_prompt: req.negativePrompt } : {}),
    };

    const syntheticShot: Shot = {
      shotId: req.shotId ?? 'shot_preflight',
      sceneId: 'scene_preflight',
      shotCode: '1A',
      orderIndex: 0,
      description: req.prompt,
      coverageRole: 'master',
      shotSize: 'MS',
      cameraAngle: 'eye_level',
      cameraAzimuthDeg: 90,
      cameraZoneSide: 'A',
      cameraMovement: 'static',
      lensSpec: '35mm f/2.8',
      durationSec: Math.round(duration),
      seedanceTaskMode: taskMode,
      draftMode: req.draft,
      draftTaskId: req.draftTaskId,
      outputContainer: outputFormat,
      continuity: {
        returnLastFrame: req.returnLastFrame,
        framePositions: [],
        startState: '',
        endState: '',
        wardrobeStateMap: {},
      },
      multimodalRefs: slots,
      timedBeats: [],
      compiledPrompt: req.prompt,
      apiPayload: payload,
      lintResults: [],
      takes: [],
    };

    return { profile, payload, syntheticShot, extraErrors, extraWarnings };
  }

  public validateRequest(req: MediaGenerationRequest): ProviderValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (req.kind !== 'video') {
      errors.push(`seedance-ark only supports video generation, received kind="${req.kind}"`);
      return { valid: false, errors, warnings };
    }

    let built;
    try {
      built = this.buildPayloadAndShot(req);
    } catch (err) {
      if (err instanceof UnknownModelProfileError || err instanceof Error) {
        errors.push(err.message);
      } else {
        errors.push(String(err));
      }
      return { valid: false, errors, warnings };
    }

    errors.push(...built.extraErrors);
    warnings.push(...built.extraWarnings);

    const lintResult = lintSeedanceShot(built.syntheticShot, { profile: built.profile });
    for (const issue of lintResult.issues) {
      if (issue.severity === 'error') {
        errors.push(`[${issue.ruleId}] ${issue.message}`);
      } else if (issue.severity === 'warning') {
        warnings.push(`[${issue.ruleId}] ${issue.message}`);
      }
    }

    return { valid: errors.length === 0, errors, warnings };
  }

  public async submit(req: MediaGenerationRequest): Promise<MediaJob> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new MediaProviderError('PROVIDER_UNCONFIGURED', 'ARK_API_KEY is not configured', {
        providerId: this.id,
      });
    }

    const validation = this.validateRequest(req);
    if (!validation.valid) {
      throw new MediaProviderError('VALIDATION_ERROR', validation.errors.join('; '), {
        providerId: this.id,
        details: validation,
      });
    }

    const { payload } = this.buildPayloadAndShot(req);
    const baseUrl = this.resolveBaseUrl(req);
    const submitUrl = `${baseUrl}/contents/generations/tasks`;
    assertSafeOutboundUrl(submitUrl, { allowHttpLocalhost: this.allowLocalhostUrls });

    const response = await fetchJsonChecked<{
      id?: string;
      task_id?: string;
      status?: string;
    }>(
      this.fetchImpl,
      submitUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(payload),
      },
      this.timeoutMs,
      this.id,
      { urlGuard: { allowHttpLocalhost: this.allowLocalhostUrls } }
    );

    const externalTaskId = response.id ?? response.task_id;
    if (!externalTaskId) {
      throw new MediaProviderError(
        'UPSTREAM_ERROR',
        'Seedance Ark submit response missing task id',
        { providerId: this.id }
      );
    }

    const jobId = generateId('job');
    const nowIso = this.now().toISOString();
    const job = buildMediaJob({
      jobId,
      projectId: req.projectId,
      shotId: req.shotId,
      providerId: this.id,
      modelId: payload.model,
      kind: 'video',
      status: response.status === 'running' ? 'in_progress' : 'queued',
      progress: response.status === 'running' ? 25 : 10,
      createdAt: nowIso,
      updatedAt: nowIso,
      externalTaskId,
      engine: 'remote',
    });

    this.jobs.set(jobId, { job, baseUrl, outputFormat: payload.output_format });
    return job;
  }

  public async poll(jobId: string, externalTaskId?: string): Promise<MediaJob> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new MediaProviderError('PROVIDER_UNCONFIGURED', 'ARK_API_KEY is not configured', {
        providerId: this.id,
      });
    }

    const tracked = this.jobs.get(jobId);
    const taskId = externalTaskId ?? tracked?.job.externalTaskId;
    if (!taskId) {
      throw new MediaProviderError('NOT_FOUND', `Seedance Ark job not found: ${jobId}`, {
        providerId: this.id,
      });
    }
    assertSafePathSegment(taskId, 'externalTaskId');

    const baseUrl = tracked?.baseUrl ?? this.resolveBaseUrl();
    const pollUrl = `${baseUrl}/contents/generations/tasks/${encodeURIComponent(taskId)}`;
    assertSafeOutboundUrl(pollUrl, { allowHttpLocalhost: this.allowLocalhostUrls });

    const data = await fetchJsonChecked<{
      id?: string;
      status?: string;
      content?: {
        video_url?: string;
        last_frame_url?: string;
      };
      error?: {
        code?: string;
        message?: string;
      };
      duration?: number;
      ratio?: string;
      resolution?: string;
      framespersecond?: number;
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
    const outputFormat = tracked?.outputFormat ?? 'mp4';

    let updated: MediaJob;
    switch (data.status) {
      case 'queued':
        updated = buildMediaJob({ ...baseJob, status: 'queued', progress: 10, updatedAt: nowIso });
        break;
      case 'running':
        updated = buildMediaJob({
          ...baseJob,
          status: 'in_progress',
          progress: 50,
          updatedAt: nowIso,
        });
        break;
      case 'succeeded': {
        const videoUrl = data.content?.video_url;
        if (!videoUrl) {
          throw new MediaProviderError(
            'UPSTREAM_ERROR',
            'Seedance Ark task succeeded without content.video_url',
            { providerId: this.id }
          );
        }
        const mimeType = outputFormat === 'mov' ? 'video/quicktime' : 'video/mp4';
        const asset = makeAssetRecord({
          projectId: baseJob.projectId ?? 'default',
          shotId: baseJob.shotId,
          kind: 'video',
          mimeType,
          filename: `${taskId}.${outputFormat}`,
          url: videoUrl,
          durationSec: data.duration,
          fps: data.framespersecond ?? 24,
          fileSizeBytes: 0,
          providerId: this.id,
          modelId: baseJob.modelId,
          sourceType: 'seedance-ark',
          createdAt: nowIso,
        });

        const lastFrameAsset = data.content?.last_frame_url
          ? makeAssetRecord({
              projectId: baseJob.projectId ?? 'default',
              shotId: baseJob.shotId,
              kind: 'image',
              mimeType: 'image/png',
              filename: `${taskId}_last_frame.png`,
              url: data.content.last_frame_url,
              fileSizeBytes: 0,
              providerId: this.id,
              modelId: baseJob.modelId,
              sourceType: 'last_frame',
              createdAt: nowIso,
            })
          : undefined;

        updated = buildMediaJob({
          ...baseJob,
          status: 'completed',
          progress: 100,
          updatedAt: nowIso,
          asset,
          lastFrameAsset,
        });
        break;
      }
      case 'cancelled':
        updated = buildMediaJob({ ...baseJob, status: 'cancelled', updatedAt: nowIso });
        break;
      case 'expired':
        updated = buildMediaJob({
          ...baseJob,
          status: 'failed',
          updatedAt: nowIso,
          error: {
            code: 'TIMEOUT',
            message: 'Seedance Ark task expired before completion',
            retryable: true,
          },
        });
        break;
      case 'failed': {
        const err = classifyUpstreamFailure(
          data.error?.message ?? 'Seedance Ark generation failed',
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
        break;
      }
      default:
        updated = buildMediaJob({
          ...baseJob,
          status: 'in_progress',
          progress: 35,
          updatedAt: nowIso,
        });
        break;
    }

    this.jobs.set(jobId, { job: updated, baseUrl, outputFormat });
    return updated;
  }

  public async cancel(jobId: string, externalTaskId?: string): Promise<void> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new MediaProviderError('PROVIDER_UNCONFIGURED', 'ARK_API_KEY is not configured', {
        providerId: this.id,
      });
    }
    const tracked = this.jobs.get(jobId);
    const taskId = externalTaskId ?? tracked?.job.externalTaskId;
    if (!taskId) return;
    assertSafePathSegment(taskId, 'externalTaskId');

    const baseUrl = tracked?.baseUrl ?? this.resolveBaseUrl();
    const cancelUrl = `${baseUrl}/contents/generations/tasks/${encodeURIComponent(taskId)}`;
    assertSafeOutboundUrl(cancelUrl, { allowHttpLocalhost: this.allowLocalhostUrls });

    const res = await fetchWithTimeout(
      this.fetchImpl,
      cancelUrl,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${apiKey}` },
      },
      this.timeoutMs,
      this.id,
      { urlGuard: { allowHttpLocalhost: this.allowLocalhostUrls } }
    );
    if (!res.ok && res.status !== 404) {
      const body = await readResponseTextSafe(res);
      throw normalizeHttpError(res.status, body, this.id, [apiKey]);
    }
    if (tracked) {
      tracked.job = buildMediaJob({
        ...tracked.job,
        status: 'cancelled',
        updatedAt: this.now().toISOString(),
      });
    }
  }
}
