import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  AssetRecordSchema,
  MediaJobSchema,
  generateId,
  type AspectRatio,
  type AssetRecord,
  type MediaGenerationRequest,
  type MediaJob,
  type MediaKind,
  type Resolution,
} from '@seedance/core';
import {
  MediaProviderError,
  type ExecFileLike,
  type ExecFileOptions,
  type FetchLike,
} from './types.js';

const SENSITIVE_HEADER_KEYS = new Set([
  'authorization',
  'xi-api-key',
  'x-goog-api-key',
  'x-api-key',
  'api-key',
  'proxy-authorization',
  'cookie',
  'set-cookie',
]);

const POLICY_KEYWORDS =
  /\b(content[_\s-]?policy|safety|moderation|nsfw|prohibited|violat(?:e|ed|ion)|inappropriate|blocked|real[_\s-]?face|guardrail|harmful)\b/i;

/**
 * Executes an external binary safely with shell: false and optional UTF-8 stdin payload.
 */
export const defaultExecFile: ExecFileLike = (
  file: string,
  args: readonly string[],
  options?: ExecFileOptions
): Promise<{ stdout: string; stderr: string }> => {
  return new Promise((resolve, reject) => {
    const child = spawn(file, [...args], {
      shell: false,
      env: options?.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const maxBuffer = options?.maxBuffer ?? 10 * 1024 * 1024;
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    };

    if (options?.timeout && options.timeout > 0) {
      timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore kill failure
        }
        const err = new Error(`Command timed out after ${options.timeout}ms: ${file}`);
        (err as NodeJS.ErrnoException).code = 'ETIMEDOUT';
        finishError(err);
      }, options.timeout);
    }

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.length > maxBuffer) {
        child.kill('SIGKILL');
        finishError(new Error(`stdout exceeded maxBuffer (${maxBuffer} bytes) for ${file}`));
      }
    });

    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
      if (stderr.length > maxBuffer) {
        child.kill('SIGKILL');
        finishError(new Error(`stderr exceeded maxBuffer (${maxBuffer} bytes) for ${file}`));
      }
    });

    child.on('error', (err) => {
      finishError(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        const err = new Error(
          `${file} exited with code ${code ?? 'null'}${stderr ? `: ${stderr.trim()}` : ''}`
        );
        (err as NodeJS.ErrnoException & { exitCode?: number | null; stderr?: string }).exitCode =
          code;
        (err as NodeJS.ErrnoException & { stderr?: string }).stderr = stderr;
        reject(err);
      }
    });

    if (options?.input !== undefined) {
      child.stdin.write(options.input, 'utf8');
    }
    child.stdin.end();
  });
};

/**
 * Returns a new header record with sensitive auth/API-key headers redacted.
 * Never mutates the caller's object.
 */
export function redactHeaders(
  headers: Record<string, string> | Headers | undefined
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  const entries: Array<[string, string]> =
    headers instanceof Headers ? Array.from(headers.entries()) : Object.entries(headers);
  for (const [k, v] of entries) {
    if (SENSITIVE_HEADER_KEYS.has(k.toLowerCase())) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = v;
    }
  }
  return out;
}

function isIpv4InPrivateOrLinkLocal(ip: string): {
  isMetadataOrLinkLocal: boolean;
  isPrivateOrLoopback: boolean;
} {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return { isMetadataOrLinkLocal: false, isPrivateOrLoopback: false };
  }
  const [a, b] = parts as [number, number, number, number];
  const isMetadataOrLinkLocal = (a === 169 && b === 254) || a === 0;
  const isPrivateOrLoopback =
    a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  return { isMetadataOrLinkLocal, isPrivateOrLoopback };
}

export interface OutboundUrlGuardOptions {
  allowHttpLocalhost?: boolean;
  allowPrivateNetwork?: boolean;
  allowedHostSuffixes?: readonly string[];
}

function decodeIpv4MappedIpv6(host: string): string | undefined {
  if (!host.startsWith('::ffff:')) return undefined;
  const rest = host.slice('::ffff:'.length);
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(rest)) {
    return rest;
  }
  const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(rest);
  if (hexMatch) {
    const hi = Number.parseInt(hexMatch[1]!, 16);
    const lo = Number.parseInt(hexMatch[2]!, 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff].join('.');
  }
  return undefined;
}

/**
 * Guards outbound HTTP requests against SSRF (blocks non-HTTP(S) schemes, cloud metadata IPs,
 * link-local addresses, IPv4-mapped IPv6 metadata/private/loopback addresses, IPv6 ULA,
 * and remote plaintext HTTP).
 */
export function assertSafeOutboundUrl(
  rawUrl: string,
  options?: OutboundUrlGuardOptions
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new MediaProviderError('VALIDATION_ERROR', `Invalid outbound URL: ${rawUrl}`);
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new MediaProviderError(
      'VALIDATION_ERROR',
      `Blocked outbound URL scheme "${parsed.protocol}" (only http/https allowed)`
    );
  }

  const host = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');

  if (!host) {
    throw new MediaProviderError('VALIDATION_ERROR', `Invalid outbound URL host: ${rawUrl}`);
  }

  // Always block cloud metadata hostnames & link-local addresses (incl. IPv6 fe80::/10 and AWS IPv6 IMDS)
  if (
    host === 'metadata.google.internal' ||
    host.endsWith('.metadata.google.internal') ||
    host === 'metadata.goog' ||
    host.endsWith('.metadata.goog') ||
    host === '169.254.169.254' ||
    host === 'fd00:ec2::254' ||
    host === '0.0.0.0' ||
    host === '::' ||
    /^fe[89ab][0-9a-f]:/i.test(host) ||
    host.startsWith('::ffff:169.254.') ||
    host.startsWith('::ffff:a9fe:')
  ) {
    throw new MediaProviderError(
      'VALIDATION_ERROR',
      `Blocked outbound URL targeting restricted metadata/link-local host: ${host}`
    );
  }

  // Decode IPv4-mapped IPv6 (both dotted-quad ::ffff:127.0.0.1 and WHATWG hex ::ffff:7f00:1)
  const ipv4Candidate = decodeIpv4MappedIpv6(host) ?? host;

  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ipv4Candidate)) {
    const check = isIpv4InPrivateOrLinkLocal(ipv4Candidate);
    if (check.isMetadataOrLinkLocal) {
      throw new MediaProviderError(
        'VALIDATION_ERROR',
        `Blocked outbound URL targeting link-local/unspecified IP: ${host}`
      );
    }
    const isLoopback = ipv4Candidate.startsWith('127.');
    if (check.isPrivateOrLoopback) {
      if (isLoopback && options?.allowHttpLocalhost) {
        // explicitly allowed
      } else if (!isLoopback && options?.allowPrivateNetwork) {
        // explicitly allowed
      } else {
        throw new MediaProviderError(
          'VALIDATION_ERROR',
          `Blocked outbound URL targeting private/loopback IP: ${host}`
        );
      }
    }
    if (parsed.protocol === 'http:' && !isLoopback && !options?.allowPrivateNetwork) {
      throw new MediaProviderError(
        'VALIDATION_ERROR',
        `Plaintext HTTP outbound URL is not allowed for remote host "${host}"; use HTTPS`
      );
    }
  } else if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'localhost.localdomain' ||
    host.endsWith('.localhost.localdomain') ||
    host === '::1'
  ) {
    if (!options?.allowHttpLocalhost) {
      throw new MediaProviderError(
        'VALIDATION_ERROR',
        `Blocked outbound URL targeting loopback host: ${host}`
      );
    }
  } else if (/^f[cd][0-9a-f]{2}:/i.test(host)) {
    // IPv6 Unique Local Address (fc00::/7)
    if (!options?.allowPrivateNetwork) {
      throw new MediaProviderError(
        'VALIDATION_ERROR',
        `Blocked outbound URL targeting private IPv6 ULA host: ${host}`
      );
    }
  } else if (parsed.protocol === 'http:' && !options?.allowPrivateNetwork) {
    // Loopback hosts are already handled above; remote hosts must use HTTPS
    throw new MediaProviderError(
      'VALIDATION_ERROR',
      `Plaintext HTTP outbound URL is not allowed for remote host "${host}"; use HTTPS`
    );
  }

  if (options?.allowedHostSuffixes && options.allowedHostSuffixes.length > 0) {
    const allowed = options.allowedHostSuffixes.some(
      (suffix) => host === suffix || host.endsWith(`.${suffix}`)
    );
    if (!allowed) {
      throw new MediaProviderError(
        'VALIDATION_ERROR',
        `Blocked outbound URL host "${host}": outside allowed domain affinity (${options.allowedHostSuffixes.join(', ')})`
      );
    }
  }

  return parsed;
}

/**
 * Validates path segments (modelId, voiceId, taskId) against path traversal and control characters.
 */
export function assertSafePathSegment(
  value: string,
  label: string,
  pattern: RegExp = /^[a-zA-Z0-9._:/-]+$/
): string {
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes('..') ||
    trimmed.includes('\\') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    !pattern.test(trimmed)
  ) {
    throw new MediaProviderError(
      'VALIDATION_ERROR',
      `Invalid ${label}: contains forbidden path characters`
    );
  }
  return trimmed;
}

/**
 * Scrubs sensitive credentials (sk-..., Bearer tokens, and explicit secret strings) from text
 * before surfacing upstream errors or logs.
 */
export function scrubSecretsFromText(text: string, extraSecrets?: readonly string[]): string {
  let out = text;
  if (extraSecrets) {
    for (const secret of extraSecrets) {
      const trimmed = secret.trim();
      if (trimmed.length >= 6) {
        out = out.split(trimmed).join('[REDACTED]');
      }
    }
  }
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
  out = out.replace(/\b((?:Bearer|Key|Token|Basic)\s+)[A-Za-z0-9._~+/=:-]{8,}\b/gi, '$1[REDACTED]');
  return out;
}

export function extractSecretsFromHeaders(headers?: RequestInit['headers']): string[] {
  const secrets: string[] = [];
  if (!headers) return secrets;
  const inspectPair = (key: string, val: string) => {
    const k = key.toLowerCase();
    if (
      SENSITIVE_HEADER_KEYS.has(k) ||
      k.includes('api-key') ||
      k.includes('token') ||
      k.includes('secret')
    ) {
      const trimmed = val.trim();
      const schemeMatch = /^(?:bearer|key|token|basic)\s+(.+)$/i.exec(trimmed);
      if (schemeMatch) {
        const token = schemeMatch[1]!.trim();
        if (token.length >= 6) secrets.push(token);
      }
      if (trimmed.length >= 6) {
        secrets.push(trimmed);
      }
    }
  };
  if (headers instanceof Headers) {
    headers.forEach((v, k) => inspectPair(k, v));
  } else if (Array.isArray(headers)) {
    for (const [k, v] of headers) {
      if (typeof k === 'string' && typeof v === 'string') inspectPair(k, v);
    }
  } else {
    for (const [k, v] of Object.entries(headers)) {
      if (typeof v === 'string') inspectPair(k, v);
    }
  }
  return secrets;
}

/**
 * Normalizes HTTP error statuses and upstream error messages into canonical MediaProviderError codes.
 */
export function normalizeHttpError(
  status: number,
  bodyText: string,
  providerId?: string,
  extraSecrets?: readonly string[]
): MediaProviderError {
  const snippet = scrubSecretsFromText(bodyText.trim(), extraSecrets).slice(0, 400);
  if (status === 401 || status === 403) {
    return new MediaProviderError(
      'AUTH_FAILED',
      `Authentication failed (${status})${snippet ? `: ${snippet}` : ''}`,
      { retryable: false, providerId, httpStatus: status }
    );
  }
  if (status === 404) {
    return new MediaProviderError(
      'NOT_FOUND',
      `Resource not found (${status})${snippet ? `: ${snippet}` : ''}`,
      { retryable: false, providerId, httpStatus: status }
    );
  }
  if (status === 429) {
    return new MediaProviderError(
      'RATE_LIMITED',
      `Provider rate limit exceeded (${status})${snippet ? `: ${snippet}` : ''}`,
      { retryable: true, providerId, httpStatus: status }
    );
  }
  if (status === 408 || status === 504) {
    return new MediaProviderError(
      'TIMEOUT',
      `Provider request timed out (${status})${snippet ? `: ${snippet}` : ''}`,
      { retryable: true, providerId, httpStatus: status }
    );
  }
  if (status === 451 || ((status === 400 || status === 422) && POLICY_KEYWORDS.test(snippet))) {
    return new MediaProviderError(
      'CONTENT_POLICY',
      `Content policy rejection (${status})${snippet ? `: ${snippet}` : ''}`,
      { retryable: false, providerId, httpStatus: status }
    );
  }
  if (status >= 400 && status < 500) {
    return new MediaProviderError(
      'VALIDATION_ERROR',
      `Provider rejected request (${status})${snippet ? `: ${snippet}` : ''}`,
      { retryable: false, providerId, httpStatus: status }
    );
  }
  return new MediaProviderError(
    'UPSTREAM_ERROR',
    `Upstream provider error (${status})${snippet ? `: ${snippet}` : ''}`,
    { retryable: true, providerId, httpStatus: status }
  );
}

/**
 * Classifies an upstream task failure message into CONTENT_POLICY, TIMEOUT, or UPSTREAM_ERROR.
 */
export function classifyUpstreamFailure(
  message: string,
  providerId?: string,
  codeHint?: string,
  extraSecrets?: readonly string[]
): MediaProviderError {
  const safeMessage = scrubSecretsFromText(message, extraSecrets);
  const combined = `${codeHint ?? ''} ${safeMessage}`;
  if (POLICY_KEYWORDS.test(combined)) {
    return new MediaProviderError('CONTENT_POLICY', safeMessage || 'Blocked by content policy', {
      retryable: false,
      providerId,
    });
  }
  if (/\b(timeout|timed[_\s-]?out|expired)\b/i.test(combined)) {
    return new MediaProviderError('TIMEOUT', safeMessage || 'Upstream task timed out', {
      retryable: true,
      providerId,
    });
  }
  return new MediaProviderError('UPSTREAM_ERROR', safeMessage || 'Upstream task failed', {
    retryable: true,
    providerId,
  });
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_REDIRECTS = 3;

export interface FetchWithTimeoutOptions {
  /** Outbound URL guard options enforced on the initial URL and every HTTP 3xx redirect hop. */
  urlGuard?: OutboundUrlGuardOptions;
  /** Additional secrets (e.g., raw access/secret keys not directly present in request headers) to scrub from error messages. */
  extraSecrets?: readonly string[];
  /** Maximum number of validated HTTP 3xx redirect hops to follow (default 3; 0 rejects all redirects). */
  maxRedirects?: number;
}

export interface FetchJsonCheckedOptions extends FetchWithTimeoutOptions {
  /** Allow JSON array roots (e.g., for GenericHttpAdapter JSONPath extraction). Default false. */
  allowArray?: boolean;
  /** Allow any non-object JSON root (primitives, null, arrays). Default false. */
  allowNonObject?: boolean;
}

function isSensitiveHeaderKey(key: string): boolean {
  const k = key.toLowerCase();
  return (
    SENSITIVE_HEADER_KEYS.has(k) ||
    k.includes('api-key') ||
    k.includes('token') ||
    k.includes('secret')
  );
}

function cloneHeadersFiltered(
  headers: RequestInit['headers'] | undefined,
  predicate: (key: string) => boolean
): Headers | undefined {
  if (!headers) return undefined;
  const next = new Headers();
  const appendIfAllowed = (key: string, value: string) => {
    if (predicate(key)) {
      next.append(key, value);
    }
  };
  if (headers instanceof Headers) {
    headers.forEach((v, k) => appendIfAllowed(k, v));
  } else if (Array.isArray(headers)) {
    for (const [k, v] of headers) {
      if (typeof k === 'string' && typeof v === 'string') appendIfAllowed(k, v);
    }
  } else {
    for (const [k, v] of Object.entries(headers)) {
      if (typeof v === 'string') appendIfAllowed(k, v);
    }
  }
  return next;
}

function validateOutboundHop(
  targetUrl: string,
  urlGuard: OutboundUrlGuardOptions | undefined,
  providerId?: string
): URL {
  try {
    return assertSafeOutboundUrl(targetUrl, urlGuard);
  } catch (err) {
    if (err instanceof MediaProviderError) {
      if (!err.providerId && providerId) {
        throw new MediaProviderError(err.code, err.message, {
          retryable: err.retryable,
          providerId,
          httpStatus: err.httpStatus,
          details: err.details,
          cause: err,
        });
      }
      throw err;
    }
    throw err;
  }
}

/**
 * Executes an HTTP request with AbortController timeout, SSRF-safe manual HTTP 3xx redirect
 * validation, cross-origin sensitive header stripping, and normalized MediaProviderError handling.
 */
export async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string | URL,
  init?: RequestInit,
  timeoutMs = 30_000,
  providerId?: string,
  options?: FetchWithTimeoutOptions
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const allSecrets = [
    ...extractSecretsFromHeaders(init?.headers),
    ...(options?.extraSecrets ?? []),
  ];
  const maxRedirects = Math.max(
    0,
    options?.maxRedirects ?? (init?.redirect === 'error' ? 0 : DEFAULT_MAX_REDIRECTS)
  );

  try {
    let currentUrl = typeof url === 'string' ? url : url.toString();
    let currentParsed = validateOutboundHop(currentUrl, options?.urlGuard, providerId);
    let currentInit: RequestInit = {
      ...init,
      redirect: 'manual',
      signal: init?.signal ?? controller.signal,
    };

    for (let hop = 0; ; hop += 1) {
      const response = await fetchImpl(currentUrl, currentInit);

      if (!REDIRECT_STATUSES.has(response.status)) {
        return response;
      }

      // Always drain/cancel redirect bodies so sockets are never leaked
      await response.body?.cancel().catch(() => undefined);

      if (hop >= maxRedirects) {
        throw new MediaProviderError(
          'VALIDATION_ERROR',
          `Blocked outbound HTTP redirect: exceeded maximum of ${maxRedirects} redirect hop(s)`,
          { retryable: false, providerId, httpStatus: response.status }
        );
      }

      const location = response.headers.get('location')?.trim();
      if (!location) {
        throw new MediaProviderError(
          'VALIDATION_ERROR',
          `Blocked outbound HTTP ${response.status} redirect without Location header`,
          { retryable: false, providerId, httpStatus: response.status }
        );
      }

      let resolvedNextUrl: string;
      try {
        resolvedNextUrl = new URL(location, currentUrl).toString();
      } catch {
        throw new MediaProviderError(
          'VALIDATION_ERROR',
          `Blocked outbound HTTP ${response.status} redirect with invalid Location header`,
          { retryable: false, providerId, httpStatus: response.status }
        );
      }

      const nextParsed = validateOutboundHop(resolvedNextUrl, options?.urlGuard, providerId);

      // Strip auth/API-key headers on cross-origin redirects
      let nextHeaders = currentInit.headers;
      if (nextParsed.origin !== currentParsed.origin) {
        nextHeaders = cloneHeadersFiltered(nextHeaders, (key) => !isSensitiveHeaderKey(key));
      }

      // Apply RFC 9110 redirect method/body rules:
      // 303 always switches to GET (except HEAD); 301/302 switch POST -> GET; 307/308 preserve method & body.
      const prevMethod = (currentInit.method ?? 'GET').toUpperCase();
      let nextMethod = currentInit.method;
      let nextBody = currentInit.body;
      if (
        (response.status === 303 && prevMethod !== 'HEAD') ||
        ((response.status === 301 || response.status === 302) && prevMethod === 'POST')
      ) {
        nextMethod = 'GET';
        nextBody = undefined;
        nextHeaders = cloneHeadersFiltered(
          nextHeaders,
          (key) => key.toLowerCase() !== 'content-type' && key.toLowerCase() !== 'content-length'
        );
      }

      currentUrl = nextParsed.toString();
      currentParsed = nextParsed;
      currentInit = {
        ...currentInit,
        method: nextMethod,
        body: nextBody,
        headers: nextHeaders,
        redirect: 'manual',
      };
    }
  } catch (err) {
    if (err instanceof MediaProviderError) throw err;
    const isAbort =
      err instanceof Error &&
      (err.name === 'AbortError' ||
        err.name === 'TimeoutError' ||
        /aborted|timed?\s*out/i.test(err.message));
    if (isAbort) {
      throw new MediaProviderError(
        'TIMEOUT',
        `Request timed out after ${timeoutMs}ms`,
        { retryable: true, providerId, cause: err }
      );
    }
    throw new MediaProviderError(
      'UPSTREAM_ERROR',
      scrubSecretsFromText(err instanceof Error ? err.message : String(err), allSecrets),
      { retryable: true, providerId, cause: err }
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function readResponseTextSafe(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return '';
  }
}

export async function fetchJsonChecked<T = Record<string, unknown>>(
  fetchImpl: FetchLike,
  url: string | URL,
  init: RequestInit | undefined,
  timeoutMs: number,
  providerId: string,
  options?: FetchJsonCheckedOptions
): Promise<T> {
  const allSecrets = [
    ...extractSecretsFromHeaders(init?.headers),
    ...(options?.extraSecrets ?? []),
  ];
  const res = await fetchWithTimeout(fetchImpl, url, init, timeoutMs, providerId, options);
  if (!res.ok) {
    const body = await readResponseTextSafe(res);
    throw normalizeHttpError(res.status, body, providerId, allSecrets);
  }
  const text = await readResponseTextSafe(res);
  if (!text.trim()) {
    return {} as T;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new MediaProviderError(
      'UPSTREAM_ERROR',
      `Invalid JSON response from ${providerId}: ${scrubSecretsFromText(text, allSecrets).slice(0, 200)}`,
      { retryable: true, providerId }
    );
  }
  if (
    !options?.allowNonObject &&
    (parsed === null ||
      typeof parsed !== 'object' ||
      (!options?.allowArray && Array.isArray(parsed)))
  ) {
    const kind = parsed === null ? 'null' : Array.isArray(parsed) ? 'array' : typeof parsed;
    throw new MediaProviderError(
      'UPSTREAM_ERROR',
      `Expected JSON object response from ${providerId}, received ${kind}`,
      { retryable: true, providerId }
    );
  }
  return parsed as T;
}

/**
 * Resolves even pixel dimensions (required by libx264 + yuv420p) for aspectRatio + resolution.
 */
export function resolveDimensions(
  aspectRatio: AspectRatio | undefined,
  resolution: Resolution | undefined
): { width: number; height: number } {
  const baseShortSide =
    resolution === '480p'
      ? 480
      : resolution === '720p'
        ? 720
        : resolution === '4k'
          ? 2160
          : 1080;

  let ratioW = 16;
  let ratioH = 9;
  switch (aspectRatio) {
    case '21:9':
      ratioW = 21;
      ratioH = 9;
      break;
    case '4:3':
      ratioW = 4;
      ratioH = 3;
      break;
    case '1:1':
      ratioW = 1;
      ratioH = 1;
      break;
    case '3:4':
      ratioW = 3;
      ratioH = 4;
      break;
    case '9:16':
      ratioW = 9;
      ratioH = 16;
      break;
    case '9:21':
      ratioW = 9;
      ratioH = 21;
      break;
    default:
      ratioW = 16;
      ratioH = 9;
      break;
  }

  let width: number;
  let height: number;
  if (ratioW >= ratioH) {
    height = baseShortSide;
    width = Math.round((baseShortSide * ratioW) / ratioH);
  } else {
    width = baseShortSide;
    height = Math.round((baseShortSide * ratioH) / ratioW);
  }

  // Enforce even dimensions (min 2) for H.264 yuv420p
  width = Math.max(2, width & ~1);
  height = Math.max(2, height & ~1);
  return { width, height };
}

export function makeAssetRecord(params: {
  req?: Pick<MediaGenerationRequest, 'projectId' | 'shotId' | 'kind'>;
  projectId?: string;
  shotId?: string;
  kind?: MediaKind;
  assetId?: string;
  mimeType: string;
  filename: string;
  url: string;
  localPath?: string;
  width?: number;
  height?: number;
  durationSec?: number;
  fps?: number;
  sampleRate?: number;
  channels?: number;
  hasAudio?: boolean;
  fileSizeBytes: number;
  providerId?: string;
  modelId?: string;
  sourceType?: string;
  createdAt?: string;
  metadata?: Record<string, unknown>;
}): AssetRecord {
  const safeFilename = path.basename(params.filename) || 'asset.bin';
  return AssetRecordSchema.parse({
    assetId: params.assetId ?? generateId('asset'),
    projectId: params.projectId ?? params.req?.projectId ?? 'default',
    shotId: params.shotId ?? params.req?.shotId,
    kind: params.kind ?? params.req?.kind ?? 'video',
    mimeType: params.mimeType,
    filename: safeFilename,
    url: params.url,
    localPath: params.localPath,
    width: params.width,
    height: params.height,
    durationSec: params.durationSec,
    fps: params.fps,
    sampleRate: params.sampleRate,
    channels: params.channels,
    hasAudio: params.hasAudio,
    fileSizeBytes: Math.max(0, Math.round(params.fileSizeBytes)),
    providerId: params.providerId,
    modelId: params.modelId,
    sourceType: params.sourceType,
    createdAt: params.createdAt ?? new Date().toISOString(),
    metadata: params.metadata,
  });
}

export function buildMediaJob(input: MediaJob): MediaJob {
  return MediaJobSchema.parse(input);
}

/**
 * Optionally writes a binary asset to outputDir and returns { localPath, url }.
 * If outputDir is omitted, returns a data: URI with localPath undefined.
 */
export async function materializeBinaryAsset(params: {
  data: Buffer;
  filename: string;
  mimeType: string;
  outputDir?: string;
  assetBaseUrl?: string;
}): Promise<{ localPath?: string; url: string }> {
  const safeName = path.basename(params.filename);
  if (params.outputDir) {
    await mkdir(params.outputDir, { recursive: true });
    const fullPath = path.join(params.outputDir, safeName);
    await writeFile(fullPath, params.data);
    const url = params.assetBaseUrl
      ? `${params.assetBaseUrl.replace(/\/$/, '')}/${encodeURIComponent(safeName)}`
      : `file://${fullPath}`;
    return { localPath: fullPath, url };
  }
  const b64 = params.data.toString('base64');
  return { url: `data:${params.mimeType};base64,${b64}` };
}
