import type {
  AssetRecord,
  MediaGenerationRequest,
  MediaJob,
  MediaJobError,
  MediaKind,
  MediaProviderCapabilities,
} from '@seedance/core';

export type MediaErrorCode =
  | 'AUTH_FAILED'
  | 'RATE_LIMITED'
  | 'CONTENT_POLICY'
  | 'TIMEOUT'
  | 'PROVIDER_UNCONFIGURED'
  | 'VALIDATION_ERROR'
  | 'UPSTREAM_ERROR'
  | 'NOT_FOUND';

export class MediaProviderError extends Error {
  public readonly code: MediaErrorCode;
  public readonly retryable: boolean;
  public readonly providerId?: string;
  public readonly httpStatus?: number;
  public readonly details?: unknown;

  constructor(
    code: MediaErrorCode,
    message: string,
    options?: {
      retryable?: boolean;
      providerId?: string;
      httpStatus?: number;
      details?: unknown;
      cause?: unknown;
    }
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'MediaProviderError';
    this.code = code;
    this.retryable =
      options?.retryable ??
      (code === 'RATE_LIMITED' || code === 'TIMEOUT' || code === 'UPSTREAM_ERROR');
    this.providerId = options?.providerId;
    this.httpStatus = options?.httpStatus;
    this.details = options?.details;
  }

  public toMediaJobError(): MediaJobError {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
    };
  }
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface ExecFileOptions {
  timeout?: number;
  env?: NodeJS.ProcessEnv;
  input?: string;
  maxBuffer?: number;
}

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options?: ExecFileOptions
) => Promise<{ stdout: string; stderr: string }>;

export interface ProviderValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export interface MediaProviderAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly supportedKinds: MediaKind[];
  readonly capabilities: MediaProviderCapabilities;
  isConfigured(req?: MediaGenerationRequest): Promise<{ ready: boolean; reason?: string }>;
  validateRequest(req: MediaGenerationRequest): ProviderValidationResult;
  submit(req: MediaGenerationRequest): Promise<MediaJob>;
  poll(jobId: string, externalTaskId?: string): Promise<MediaJob>;
  cancel?(jobId: string, externalTaskId?: string): Promise<void>;
  completeHandoff?(jobId: string, asset: AssetRecord): MediaJob | undefined;
}

export interface AdapterBaseOptions {
  fetch?: FetchLike;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  outputDir?: string;
  assetBaseUrl?: string;
  now?: () => Date;
  allowLocalhostUrls?: boolean;
}
