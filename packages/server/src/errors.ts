import {
  SeedanceUnsupportedFeatureError,
  UnknownModelProfileError,
  WorkflowDagError,
  WorkflowInputError,
} from '@seedance/core';
import { DAWBridgeError, MediaProviderError, TimelineError } from '@seedance/media';
import { ZodError } from 'zod';

export class StudioError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'StudioError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function notFound(message: string, code = 'NOT_FOUND', details?: unknown): StudioError {
  return new StudioError(404, code, message, details);
}

export function badRequest(message: string, code = 'VALIDATION_ERROR', details?: unknown): StudioError {
  return new StudioError(400, code, message, details);
}

export function unauthorized(message: string, code = 'UNAUTHORIZED', details?: unknown): StudioError {
  return new StudioError(401, code, message, details);
}

export function forbidden(message: string, code = 'FORBIDDEN', details?: unknown): StudioError {
  return new StudioError(403, code, message, details);
}

export function tooManyRequests(message: string, code = 'RATE_LIMITED', details?: unknown): StudioError {
  return new StudioError(429, code, message, details);
}

const ENV_SECRET_KEYS = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'OPENAI_COMPAT_API_KEY',
  'ANTIGRAVITY_LLM_API_KEY',
  'KIMI_API_KEY',
  'MOONSHOT_API_KEY',
  'ARK_API_KEY',
  'SEEDANCE_API_KEY',
  'FAL_KEY',
  'RUNWAYML_API_SECRET',
  'KLING_ACCESS_KEY',
  'KLING_SECRET_KEY',
  'ELEVENLABS_API_KEY',
] as const;

export function collectEnvSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  for (const key of ENV_SECRET_KEYS) {
    const val = env[key]?.trim();
    if (val && val.length >= 6) {
      out.push(val);
    }
  }
  return out;
}

export function redactSecrets(text: string, extraSecrets?: readonly string[]): string {
  let out = text;
  if (extraSecrets) {
    for (const secret of extraSecrets) {
      if (typeof secret === 'string' && secret.length >= 6) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
  }
  out = out
    .replace(/\bsk-ant-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]')
    .replace(/\bsdm_[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._-]{12,}\b/gi, '$1[REDACTED]')
    .replace(/([?&](?:key|api_key|token|access_token)=)[^&\s]+/gi, '$1[REDACTED]');
  return out;
}

export function redactSecretsDeep(
  value: unknown,
  extraSecrets?: readonly string[],
  seen = new WeakSet<object>()
): unknown {
  if (typeof value === 'string') {
    return redactSecrets(value, extraSecrets);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    return value.map((item) => redactSecretsDeep(item, extraSecrets, seen));
  }
  if (value && typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactSecretsDeep(v, extraSecrets, seen);
    }
    return out;
  }
  return value;
}

export interface HttpErrorEnvelope {
  statusCode: number;
  body: {
    error: {
      code: string;
      message: string;
      details?: unknown;
      issues?: unknown;
    };
  };
}

export function mapErrorToHttpResponse(
  err: unknown,
  extraSecrets?: readonly string[]
): HttpErrorEnvelope {
  const allSecrets = [...collectEnvSecrets(), ...(extraSecrets ?? [])];

  if (err instanceof StudioError) {
    return {
      statusCode: err.statusCode,
      body: {
        error: {
          code: err.code,
          message: redactSecrets(err.message, allSecrets),
          ...(err.details !== undefined
            ? { details: redactSecretsDeep(err.details, allSecrets) }
            : {}),
        },
      },
    };
  }

  if (err instanceof ZodError) {
    return {
      statusCode: 400,
      body: {
        error: {
          code: 'VALIDATION_ERROR',
          message: redactSecrets(
            err.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; '),
            allSecrets
          ),
          issues: redactSecretsDeep(err.issues, allSecrets),
        },
      },
    };
  }

  if (err instanceof UnknownModelProfileError) {
    return {
      statusCode: 400,
      body: {
        error: {
          code: 'UNKNOWN_MODEL_PROFILE',
          message: redactSecrets(err.message, allSecrets),
        },
      },
    };
  }

  if (err instanceof SeedanceUnsupportedFeatureError) {
    return {
      statusCode: 400,
      body: {
        error: {
          code: 'UNSUPPORTED_FEATURE',
          message: redactSecrets(err.message, allSecrets),
          details: redactSecretsDeep({ feature: err.feature, modelId: err.modelId }, allSecrets),
        },
      },
    };
  }

  if (err instanceof WorkflowDagError) {
    return {
      statusCode: 400,
      body: {
        error: {
          code: 'INVALID_WORKFLOW',
          message: redactSecrets(err.message, allSecrets),
          details: redactSecretsDeep({ dagCode: err.code, cyclePath: err.cyclePath }, allSecrets),
        },
      },
    };
  }

  if (err instanceof WorkflowInputError) {
    return {
      statusCode: 400,
      body: {
        error: {
          code: 'MISSING_WORKFLOW_INPUT',
          message: redactSecrets(err.message, allSecrets),
          details: redactSecretsDeep({ missingInputs: err.missingInputs }, allSecrets),
        },
      },
    };
  }

  if (err instanceof DAWBridgeError) {
    return {
      statusCode: err.code === 'DAW_BRIDGE_TIMEOUT' ? 504 : 502,
      body: {
        error: {
          code: err.code,
          message: redactSecrets(err.message, allSecrets),
          ...(err.httpStatus !== undefined ? { details: { upstreamStatus: err.httpStatus } } : {}),
        },
      },
    };
  }

  if (err instanceof TimelineError) {
    const isNotFound =
      err.code === 'TRACK_NOT_FOUND' ||
      err.code === 'CLIP_NOT_FOUND' ||
      err.code === 'MARKER_NOT_FOUND';
    return {
      statusCode: isNotFound ? 404 : 400,
      body: {
        error: {
          code: err.code,
          message: redactSecrets(err.message, allSecrets),
        },
      },
    };
  }

  if (err instanceof MediaProviderError) {
    const statusMap: Record<MediaProviderError['code'], number> = {
      AUTH_FAILED: 401,
      NOT_FOUND: 404,
      RATE_LIMITED: 429,
      VALIDATION_ERROR: 400,
      CONTENT_POLICY: 422,
      PROVIDER_UNCONFIGURED: 503,
      TIMEOUT: 504,
      UPSTREAM_ERROR: 502,
    };
    return {
      statusCode: statusMap[err.code] ?? 500,
      body: {
        error: {
          code: err.code,
          message: redactSecrets(err.message, allSecrets),
          ...(err.details !== undefined
            ? { details: redactSecretsDeep(err.details, allSecrets) }
            : {}),
        },
      },
    };
  }

  // Fastify built-in error codes
  if (err && typeof err === 'object') {
    const fErr = err as { code?: string; statusCode?: number; message?: string };
    if (
      fErr.code === 'FST_ERR_CTP_INVALID_JSON_BODY' ||
      fErr.code === 'FST_ERR_CTP_EMPTY_JSON_BODY' ||
      err instanceof SyntaxError
    ) {
      return {
        statusCode: 400,
        body: {
          error: {
            code: 'INVALID_JSON',
            message: redactSecrets(fErr.message ?? 'Malformed JSON body', allSecrets),
          },
        },
      };
    }
    if (
      fErr.code === 'FST_ERR_CTP_BODY_TOO_LARGE' ||
      fErr.code === 'FST_REQ_FILE_TOO_LARGE' ||
      fErr.statusCode === 413
    ) {
      return {
        statusCode: 413,
        body: {
          error: {
            code: 'PAYLOAD_TOO_LARGE',
            message: redactSecrets(fErr.message ?? 'Request payload too large', allSecrets),
          },
        },
      };
    }
    if (fErr.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' || fErr.statusCode === 415) {
      return {
        statusCode: 415,
        body: {
          error: {
            code: 'UNSUPPORTED_MEDIA_TYPE',
            message: redactSecrets(fErr.message ?? 'Unsupported media type', allSecrets),
          },
        },
      };
    }
    if (typeof fErr.statusCode === 'number' && fErr.statusCode >= 400 && fErr.statusCode < 500) {
      return {
        statusCode: fErr.statusCode,
        body: {
          error: {
            code: fErr.code ?? 'BAD_REQUEST',
            message: redactSecrets(fErr.message ?? 'Bad request', allSecrets),
          },
        },
      };
    }
  }

  const message = err instanceof Error ? err.message : String(err);
  return {
    statusCode: 500,
    body: {
      error: {
        code: 'INTERNAL_ERROR',
        message: redactSecrets(message || 'Internal server error', allSecrets),
      },
    },
  };
}
