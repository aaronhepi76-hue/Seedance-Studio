import {
  AssetRecordSchema,
  MediaGenerationRequestSchema,
  MediaProviderInfoSchema,
  type AssetRecord,
  type MediaGenerationRequest,
  type MediaJob,
  type MediaKind,
  type MediaProviderInfo,
} from '@seedance/core';
import { AntigravityNativeAdapter, type AntigravityNativeAdapterOptions } from './antigravity-native.js';
import { ElevenLabsAdapter, type ElevenLabsAdapterOptions } from './elevenlabs.js';
import { FalMediaAdapter, type FalMediaAdapterOptions } from './fal-media.js';
import { GenericHttpAdapter, type GenericHttpAdapterOptions } from './generic-http.js';
import { GoogleGenAIAdapter, type GoogleGenAIAdapterOptions } from './google-genai.js';
import { buildMediaJob } from './http-utils.js';
import { KlingAdapter, type KlingAdapterOptions } from './kling.js';
import {
  LocalDeterministicAdapter,
  type LocalDeterministicEngineOptions,
} from './local-deterministic.js';
import {
  OpenAICompatibleMediaAdapter,
  type OpenAICompatibleMediaAdapterOptions,
} from './openai-compatible-media.js';
import { RunwayAdapter, type RunwayAdapterOptions } from './runway.js';
import { SeedanceArkAdapter, type SeedanceArkAdapterOptions } from './seedance-ark.js';
import {
  MediaProviderError,
  type AdapterBaseOptions,
  type MediaProviderAdapter,
  type ProviderValidationResult,
} from './types.js';

export interface SubmitOptions {
  fallbackToLocal?: boolean;
}

export class MediaProviderRegistry {
  private readonly adapters = new Map<string, MediaProviderAdapter>();
  private readonly jobs = new Map<string, MediaJob>();

  public register(adapter: MediaProviderAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  public unregister(providerId: string): boolean {
    return this.adapters.delete(providerId);
  }

  public has(providerId: string): boolean {
    return this.adapters.has(providerId);
  }

  public get(providerId: string): MediaProviderAdapter | undefined {
    return this.adapters.get(providerId);
  }

  public listAdapters(kind?: MediaKind): MediaProviderAdapter[] {
    const all = Array.from(this.adapters.values());
    if (!kind) return all;
    return all.filter((a) => a.supportedKinds.includes(kind));
  }

  public async listProviders(kind?: MediaKind): Promise<MediaProviderInfo[]> {
    const adapters = this.listAdapters(kind);
    const infos = await Promise.all(
      adapters.map(async (adapter) => {
        const cfg = await adapter.isConfigured();
        return MediaProviderInfoSchema.parse({
          id: adapter.id,
          displayName: adapter.displayName,
          supportedKinds: adapter.supportedKinds,
          ready: cfg.ready,
          reason: cfg.reason,
          capabilities: adapter.capabilities,
        });
      })
    );
    return infos;
  }

  public validateRequest(req: MediaGenerationRequest): ProviderValidationResult {
    const parsed = MediaGenerationRequestSchema.safeParse(req);
    if (!parsed.success) {
      return {
        valid: false,
        errors: parsed.error.issues.map((i) => `${i.path.join('.') || 'request'}: ${i.message}`),
        warnings: [],
      };
    }

    const adapter = this.adapters.get(parsed.data.providerId);
    if (!adapter) {
      return {
        valid: false,
        errors: [`Media provider "${parsed.data.providerId}" is not registered`],
        warnings: [],
      };
    }

    if (!adapter.supportedKinds.includes(parsed.data.kind)) {
      return {
        valid: false,
        errors: [
          `Provider "${adapter.id}" does not support kind="${parsed.data.kind}" (supported: ${adapter.supportedKinds.join(', ')})`,
        ],
        warnings: [],
      };
    }

    return adapter.validateRequest(parsed.data);
  }

  public async submit(req: MediaGenerationRequest, options?: SubmitOptions): Promise<MediaJob> {
    const parsed = MediaGenerationRequestSchema.safeParse(req);
    if (!parsed.success) {
      throw new MediaProviderError(
        'VALIDATION_ERROR',
        parsed.error.issues.map((i) => `${i.path.join('.') || 'request'}: ${i.message}`).join('; ')
      );
    }

    let request = parsed.data;
    let adapter = this.adapters.get(request.providerId);
    if (!adapter) {
      if (options?.fallbackToLocal && this.adapters.has('local-deterministic')) {
        adapter = this.adapters.get('local-deterministic')!;
        request = { ...request, providerId: 'local-deterministic' };
      } else {
        throw new MediaProviderError(
          'VALIDATION_ERROR',
          `Media provider "${request.providerId}" is not registered`,
          { providerId: request.providerId }
        );
      }
    }

    if (!adapter.supportedKinds.includes(request.kind)) {
      throw new MediaProviderError(
        'VALIDATION_ERROR',
        `Provider "${adapter.id}" does not support kind="${request.kind}"`,
        { providerId: adapter.id }
      );
    }

    // Fail-fast pre-flight validation BEFORE provider configuration check when not falling back to local
    if (!options?.fallbackToLocal) {
      const validation = adapter.validateRequest(request);
      if (!validation.valid) {
        throw new MediaProviderError('VALIDATION_ERROR', validation.errors.join('; '), {
          providerId: adapter.id,
          details: validation,
        });
      }
    }

    const cfg = await adapter.isConfigured(request);
    if (!cfg.ready) {
      if (options?.fallbackToLocal && this.adapters.has('local-deterministic')) {
        adapter = this.adapters.get('local-deterministic')!;
        request = { ...request, providerId: 'local-deterministic' };
      } else {
        throw new MediaProviderError(
          'PROVIDER_UNCONFIGURED',
          cfg.reason ?? `Media provider "${adapter.id}" is not configured`,
          { providerId: adapter.id }
        );
      }
    }

    if (options?.fallbackToLocal) {
      const validation = adapter.validateRequest(request);
      if (!validation.valid) {
        throw new MediaProviderError('VALIDATION_ERROR', validation.errors.join('; '), {
          providerId: adapter.id,
          details: validation,
        });
      }
    }

    const job = await adapter.submit(request);
    this.jobs.set(job.jobId, job);
    return job;
  }

  public async poll(jobId: string): Promise<MediaJob> {
    const tracked = this.jobs.get(jobId);
    if (!tracked) {
      throw new MediaProviderError('NOT_FOUND', `Media job not found: ${jobId}`);
    }

    if (
      tracked.status === 'completed' ||
      tracked.status === 'failed' ||
      tracked.status === 'cancelled'
    ) {
      return tracked;
    }

    const adapter = this.adapters.get(tracked.providerId);
    if (!adapter) {
      throw new MediaProviderError(
        'PROVIDER_UNCONFIGURED',
        `Adapter "${tracked.providerId}" is no longer registered`,
        { providerId: tracked.providerId }
      );
    }

    const updated = await adapter.poll(jobId, tracked.externalTaskId);
    this.jobs.set(jobId, updated);
    return updated;
  }

  public async cancel(jobId: string): Promise<MediaJob> {
    const tracked = this.jobs.get(jobId);
    if (!tracked) {
      throw new MediaProviderError('NOT_FOUND', `Media job not found: ${jobId}`);
    }

    const adapter = this.adapters.get(tracked.providerId);
    if (adapter?.cancel) {
      await adapter.cancel(jobId, tracked.externalTaskId);
    }

    const updated = buildMediaJob({
      ...tracked,
      status: 'cancelled',
      updatedAt: new Date().toISOString(),
    });
    this.jobs.set(jobId, updated);
    return updated;
  }

  public completeHandoffJob(jobId: string, asset: AssetRecord): MediaJob {
    const tracked = this.jobs.get(jobId);
    if (!tracked) {
      throw new MediaProviderError('NOT_FOUND', `Media job not found: ${jobId}`);
    }
    if (tracked.status !== 'awaiting_handoff') {
      throw new MediaProviderError(
        'VALIDATION_ERROR',
        `Media job "${jobId}" is not awaiting handoff (status: ${tracked.status})`,
        { providerId: tracked.providerId }
      );
    }

    const validAsset = AssetRecordSchema.parse(asset);
    const adapter = this.adapters.get(tracked.providerId);
    const adapterUpdated = adapter?.completeHandoff?.(jobId, validAsset);

    const updated =
      adapterUpdated ??
      buildMediaJob({
        ...tracked,
        status: 'completed',
        progress: 100,
        asset: validAsset,
        updatedAt: new Date().toISOString(),
      });

    this.jobs.set(jobId, updated);
    return updated;
  }

  public getJob(jobId: string): MediaJob | undefined {
    return this.jobs.get(jobId);
  }

  public listJobs(projectId?: string): MediaJob[] {
    const all = Array.from(this.jobs.values());
    if (!projectId) return all;
    return all.filter((j) => j.projectId === projectId);
  }
}

export interface DefaultMediaRegistryOptions extends AdapterBaseOptions {
  antigravity?: AntigravityNativeAdapterOptions;
  seedanceArk?: SeedanceArkAdapterOptions;
  fal?: FalMediaAdapterOptions;
  runway?: RunwayAdapterOptions;
  kling?: KlingAdapterOptions;
  googleGenAI?: GoogleGenAIAdapterOptions;
  openai?: OpenAICompatibleMediaAdapterOptions;
  elevenlabs?: ElevenLabsAdapterOptions;
  genericHttp?: GenericHttpAdapterOptions;
  localDeterministic?: LocalDeterministicEngineOptions;
}

export function createDefaultMediaProviderRegistry(
  options?: DefaultMediaRegistryOptions
): MediaProviderRegistry {
  const shared: AdapterBaseOptions = {
    fetch: options?.fetch,
    env: options?.env,
    timeoutMs: options?.timeoutMs,
    outputDir: options?.outputDir,
    assetBaseUrl: options?.assetBaseUrl,
    now: options?.now,
    allowLocalhostUrls: options?.allowLocalhostUrls,
  };

  const registry = new MediaProviderRegistry();
  registry.register(new AntigravityNativeAdapter({ ...shared, ...options?.antigravity }));
  registry.register(new SeedanceArkAdapter({ ...shared, ...options?.seedanceArk }));
  registry.register(new FalMediaAdapter({ ...shared, ...options?.fal }));
  registry.register(new RunwayAdapter({ ...shared, ...options?.runway }));
  registry.register(new KlingAdapter({ ...shared, ...options?.kling }));
  registry.register(new GoogleGenAIAdapter({ ...shared, ...options?.googleGenAI }));
  registry.register(new OpenAICompatibleMediaAdapter({ ...shared, ...options?.openai }));
  registry.register(new ElevenLabsAdapter({ ...shared, ...options?.elevenlabs }));
  registry.register(new GenericHttpAdapter({ ...shared, ...options?.genericHttp }));
  registry.register(
    new LocalDeterministicAdapter({
      outputDir: options?.outputDir,
      assetBaseUrl: options?.assetBaseUrl,
      now: options?.now,
      ...options?.localDeterministic,
    })
  );
  return registry;
}
