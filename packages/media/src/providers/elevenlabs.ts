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

export const ELEVENLABS_BASE_URL = 'https://api.elevenlabs.io';
const VOICE_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

export interface ElevenLabsAdapterOptions extends AdapterBaseOptions {
  apiKey?: string;
  baseUrl?: string;
  defaultVoiceId?: string;
  defaultModelId?: string;
  defaultOutputFormat?: string;
}

function mimeAndExtForOutputFormat(outputFormat: string): { mimeType: string; ext: string } {
  const lower = outputFormat.toLowerCase();
  if (lower.startsWith('mp3_')) return { mimeType: 'audio/mpeg', ext: 'mp3' };
  if (lower.startsWith('opus_')) return { mimeType: 'audio/ogg', ext: 'ogg' };
  if (lower.startsWith('pcm_')) return { mimeType: 'audio/pcm', ext: 'pcm' };
  if (lower.startsWith('ulaw_')) return { mimeType: 'audio/basic', ext: 'ulaw' };
  return { mimeType: 'audio/mpeg', ext: 'mp3' };
}

export class ElevenLabsAdapter implements MediaProviderAdapter {
  public readonly id = 'elevenlabs';
  public readonly displayName = 'ElevenLabs (TTS & Sound Effects)';
  public readonly supportedKinds: MediaKind[] = ['audio'];
  public readonly capabilities: MediaProviderCapabilities = {
    supportsReferences: false,
    supportedDurationsSec: { min: 0.5, max: 22 },
    supportsNativeAudio: true,
    supportsAsyncPolling: false,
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
  private readonly defaultVoiceId: string;
  private readonly defaultModelId: string;
  private readonly defaultOutputFormat: string;
  private readonly allowLocalhostUrls: boolean;
  private readonly jobs = new Map<string, MediaJob>();

  constructor(options?: ElevenLabsAdapterOptions) {
    this.fetchImpl = options?.fetch ?? globalThis.fetch;
    this.env = options?.env ?? process.env;
    this.timeoutMs = options?.timeoutMs ?? 60_000;
    this.outputDir = options?.outputDir;
    this.assetBaseUrl = options?.assetBaseUrl;
    this.now = options?.now ?? (() => new Date());
    this.apiKeyOverride = options?.apiKey;
    this.baseUrl = (options?.baseUrl ?? ELEVENLABS_BASE_URL).replace(/\/$/, '');
    this.defaultVoiceId = options?.defaultVoiceId ?? '21m00Tcm4TlvDq8ikWAM';
    this.defaultModelId = options?.defaultModelId ?? 'eleven_multilingual_v2';
    this.defaultOutputFormat = options?.defaultOutputFormat ?? 'mp3_44100_128';
    this.allowLocalhostUrls = options?.allowLocalhostUrls ?? false;
  }

  private getApiKey(): string | undefined {
    return this.apiKeyOverride?.trim() || this.env.ELEVENLABS_API_KEY?.trim() || undefined;
  }

  public async isConfigured(): Promise<{ ready: boolean; reason?: string }> {
    if (!this.getApiKey()) {
      return { ready: false, reason: 'ELEVENLABS_API_KEY environment variable is not configured' };
    }
    return { ready: true };
  }

  public validateRequest(req: MediaGenerationRequest): ProviderValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    if (req.kind !== 'audio') {
      errors.push(`ElevenLabs adapter only supports audio generation, received kind="${req.kind}"`);
    }
    const isSfx = req.audioSubtype === 'sfx' || req.taskMode === 'sfx';
    if (!isSfx) {
      const voiceId = req.voiceId ?? this.defaultVoiceId;
      if (!VOICE_ID_REGEX.test(voiceId)) {
        errors.push(`Invalid ElevenLabs voiceId "${voiceId}": must match /^[a-zA-Z0-9_-]+$/`);
      }
    }
    return { valid: errors.length === 0, errors, warnings };
  }

  public async submit(req: MediaGenerationRequest): Promise<MediaJob> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new MediaProviderError('PROVIDER_UNCONFIGURED', 'ELEVENLABS_API_KEY is not configured', {
        providerId: this.id,
      });
    }

    const validation = this.validateRequest(req);
    if (!validation.valid) {
      throw new MediaProviderError('VALIDATION_ERROR', validation.errors.join('; '), {
        providerId: this.id,
      });
    }

    const isSfx = req.audioSubtype === 'sfx' || req.taskMode === 'sfx';
    const outputFormat =
      typeof req.providerOptions?.output_format === 'string'
        ? req.providerOptions.output_format
        : this.defaultOutputFormat;
    const modelId = req.modelId ?? this.defaultModelId;

    let endpointUrl: string;
    let body: Record<string, unknown>;

    if (isSfx) {
      endpointUrl = `${this.baseUrl}/v1/sound-generation?output_format=${encodeURIComponent(outputFormat)}`;
      body = {
        text: req.prompt,
        ...(req.durationSec !== undefined ? { duration_seconds: req.durationSec } : {}),
        ...(typeof req.providerOptions?.prompt_influence === 'number'
          ? { prompt_influence: req.providerOptions.prompt_influence }
          : {}),
      };
    } else {
      const voiceId = req.voiceId ?? this.defaultVoiceId;
      if (!VOICE_ID_REGEX.test(voiceId)) {
        throw new MediaProviderError('VALIDATION_ERROR', `Invalid ElevenLabs voiceId: ${voiceId}`, {
          providerId: this.id,
        });
      }
      endpointUrl = `${this.baseUrl}/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${encodeURIComponent(outputFormat)}`;
      body = {
        text: req.prompt,
        model_id: modelId,
        ...(req.providerOptions?.voice_settings
          ? { voice_settings: req.providerOptions.voice_settings }
          : {}),
      };
    }

    assertSafeOutboundUrl(endpointUrl, { allowHttpLocalhost: this.allowLocalhostUrls });

    const res = await fetchWithTimeout(
      this.fetchImpl,
      endpointUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'xi-api-key': apiKey,
        },
        body: JSON.stringify(body),
      },
      this.timeoutMs,
      this.id,
      { urlGuard: { allowHttpLocalhost: this.allowLocalhostUrls } }
    );

    if (!res.ok) {
      const text = await readResponseTextSafe(res);
      throw normalizeHttpError(res.status, text, this.id, [apiKey]);
    }

    const buf = Buffer.from(await res.arrayBuffer());
    const { mimeType, ext } = mimeAndExtForOutputFormat(outputFormat);
    const jobId = generateId('job');
    const nowIso = this.now().toISOString();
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
      kind: 'audio',
      mimeType,
      filename,
      url: mat.url,
      localPath: mat.localPath,
      durationSec: req.durationSec,
      hasAudio: true,
      fileSizeBytes: buf.length,
      providerId: this.id,
      modelId: isSfx ? 'eleven_sound_generation' : modelId,
      sourceType: isSfx ? 'elevenlabs-sfx' : 'elevenlabs-tts',
      createdAt: nowIso,
      metadata: { outputFormat },
    });

    const job = buildMediaJob({
      jobId,
      projectId: req.projectId,
      shotId: req.shotId,
      providerId: this.id,
      modelId: isSfx ? 'eleven_sound_generation' : modelId,
      kind: 'audio',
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

  public async poll(jobId: string): Promise<MediaJob> {
    const existing = this.jobs.get(jobId);
    if (!existing) {
      throw new MediaProviderError('NOT_FOUND', `ElevenLabs job not found: ${jobId}`, {
        providerId: this.id,
      });
    }
    return existing;
  }
}
