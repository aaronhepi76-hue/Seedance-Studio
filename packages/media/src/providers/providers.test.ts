import { createHmac } from 'node:crypto';
import http from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import {
  AntigravityHandoffSchema,
  AssetRecordSchema,
  MediaJobSchema,
  MediaProviderInfoSchema,
  ShotSchema,
  buildSeedanceTaskFromShot,
  resolveEffectiveProfile,
} from '@seedance/core';
import {
  AntigravityNativeAdapter,
  ElevenLabsAdapter,
  FalMediaAdapter,
  GenericHttpAdapter,
  GoogleGenAIAdapter,
  KlingAdapter,
  MediaProviderError,
  OpenAICompatibleMediaAdapter,
  RunwayAdapter,
  SeedanceArkAdapter,
  assertSafeOutboundUrl,
  createDefaultMediaProviderRegistry,
  createKlingJwt,
  extractJsonPath,
  extractSecretsFromHeaders,
  fetchJsonChecked,
  fetchWithTimeout,
  normalizeHttpError,
  redactHeaders,
  type FetchLike,
} from './index.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('MediaProviderRegistry & HTTP Security Utilities', () => {
  it('registers all 10 adapters and validates MediaProviderInfoSchema', async () => {
    const registry = createDefaultMediaProviderRegistry({ env: {} });
    const providers = await registry.listProviders();
    expect(providers).toHaveLength(10);
    for (const p of providers) {
      expect(() => MediaProviderInfoSchema.parse(p)).not.toThrow();
    }

    const audioProviders = await registry.listProviders('audio');
    expect(audioProviders.every((p) => p.supportedKinds.includes('audio'))).toBe(true);
    expect(audioProviders.some((p) => p.id === 'elevenlabs')).toBe(true);
    expect(audioProviders.some((p) => p.id === 'runway')).toBe(false);
  });

  it('throws PROVIDER_UNCONFIGURED when key missing and falls back to local-deterministic when requested', async () => {
    const registry = createDefaultMediaProviderRegistry({ env: {} });
    await expect(
      registry.submit({
        kind: 'video',
        providerId: 'runway',
        prompt: 'A neon alley in Tokyo',
      })
    ).rejects.toMatchObject({ code: 'PROVIDER_UNCONFIGURED' });

    const fallbackJob = await registry.submit(
      {
        kind: 'image',
        providerId: 'fal-media',
        prompt: 'A neon alley in Tokyo',
      },
      { fallbackToLocal: true }
    );
    expect(fallbackJob.providerId).toBe('local-deterministic');
    expect(fallbackJob.status).toBe('completed');
    expect(fallbackJob.asset).toBeDefined();
  });

  it('normalizes HTTP error statuses cleanly', () => {
    expect(normalizeHttpError(401, 'bad key').code).toBe('AUTH_FAILED');
    expect(normalizeHttpError(403, 'forbidden').code).toBe('AUTH_FAILED');
    const rl = normalizeHttpError(429, 'slow down');
    expect(rl.code).toBe('RATE_LIMITED');
    expect(rl.retryable).toBe(true);
    expect(normalizeHttpError(400, 'blocked by content safety moderation').code).toBe('CONTENT_POLICY');
    expect(normalizeHttpError(504, 'gateway timeout').code).toBe('TIMEOUT');
    expect(normalizeHttpError(400, 'invalid field duration').code).toBe('VALIDATION_ERROR');
    expect(normalizeHttpError(503, 'upstream down').code).toBe('UPSTREAM_ERROR');
  });

  it('redacts sensitive headers without mutating caller object', () => {
    const orig = {
      Authorization: 'Bearer secret-token',
      'xi-api-key': 'el-secret',
      'x-goog-api-key': 'gem-secret',
      'Content-Type': 'application/json',
    };
    const redacted = redactHeaders(orig);
    expect(redacted.Authorization).toBe('[REDACTED]');
    expect(redacted['xi-api-key']).toBe('[REDACTED]');
    expect(redacted['x-goog-api-key']).toBe('[REDACTED]');
    expect(redacted['Content-Type']).toBe('application/json');
    expect(orig.Authorization).toBe('Bearer secret-token');
  });

  it('blocks SSRF targets via assertSafeOutboundUrl', () => {
    expect(() => assertSafeOutboundUrl('file:///etc/passwd')).toThrow(MediaProviderError);
    expect(() => assertSafeOutboundUrl('http://169.254.169.254/latest/meta-data')).toThrow(
      MediaProviderError
    );
    expect(() => assertSafeOutboundUrl('http://metadata.google.internal/computeMetadata/v1')).toThrow(
      MediaProviderError
    );
    expect(() => assertSafeOutboundUrl('http://[::ffff:169.254.169.254]/')).toThrow(
      MediaProviderError
    );
    // Hex-canonicalized IPv4-mapped IPv6 loopback/private/unspecified addresses
    expect(() => assertSafeOutboundUrl('https://[::ffff:127.0.0.1]/')).toThrow(MediaProviderError);
    expect(() => assertSafeOutboundUrl('https://[::ffff:10.0.0.1]/')).toThrow(MediaProviderError);
    expect(() => assertSafeOutboundUrl('https://[::ffff:172.16.0.1]/')).toThrow(MediaProviderError);
    expect(() => assertSafeOutboundUrl('https://[::ffff:192.168.1.1]/')).toThrow(MediaProviderError);
    expect(() => assertSafeOutboundUrl('https://[::ffff:0.0.0.0]/')).toThrow(MediaProviderError);
    expect(() =>
      assertSafeOutboundUrl('http://[::ffff:0.0.0.0]/', { allowHttpLocalhost: true })
    ).toThrow(MediaProviderError);
    // IPv6 link-local fe80::/10 and ULA fc00::/7
    expect(() => assertSafeOutboundUrl('https://[fe80::1]/')).toThrow(MediaProviderError);
    expect(() => assertSafeOutboundUrl('https://[febf::1]/')).toThrow(MediaProviderError);
    expect(() => assertSafeOutboundUrl('https://[fc00::1]/')).toThrow(MediaProviderError);
    expect(() => assertSafeOutboundUrl('https://[fd12:3456:789a::1]/')).toThrow(MediaProviderError);
    expect(() =>
      assertSafeOutboundUrl('https://[fc00::1]/', { allowPrivateNetwork: true })
    ).not.toThrow();
    // allowHttpLocalhost must NEVER allow plaintext HTTP to remote hosts
    expect(() =>
      assertSafeOutboundUrl('http://example.com/api', { allowHttpLocalhost: true })
    ).toThrow(MediaProviderError);
    expect(() =>
      assertSafeOutboundUrl('http://127.0.0.1:4173/api', { allowHttpLocalhost: true })
    ).not.toThrow();
    expect(() =>
      assertSafeOutboundUrl('http://localhost:4173/api', { allowHttpLocalhost: true })
    ).not.toThrow();
    // Trailing DNS root dot(s) must not bypass metadata or loopback hostname guards
    expect(() => assertSafeOutboundUrl('https://metadata.google.internal./')).toThrow(
      MediaProviderError
    );
    expect(() =>
      assertSafeOutboundUrl('https://metadata.google.internal./', { allowPrivateNetwork: true })
    ).toThrow(MediaProviderError);
    expect(() =>
      assertSafeOutboundUrl('http://metadata.google.internal./', {
        allowPrivateNetwork: true,
        allowHttpLocalhost: true,
      })
    ).toThrow(MediaProviderError);
    expect(() => assertSafeOutboundUrl('https://localhost./')).toThrow(MediaProviderError);
    expect(() => assertSafeOutboundUrl('http://localhost.:4173/mcp')).toThrow(MediaProviderError);
    expect(() =>
      assertSafeOutboundUrl('http://localhost.:4173/mcp', { allowHttpLocalhost: true })
    ).not.toThrow();
    expect(() => assertSafeOutboundUrl('https://./')).toThrow(MediaProviderError);
    expect(() => assertSafeOutboundUrl('https://ark.ap-southeast.bytepluses.com/api/v3')).not.toThrow();
  });
});

describe('F15 — AntigravityNativeAdapter (3 modes)', () => {
  it('defaults to antigravity-tool-handoff mode and supports completeHandoffJob', async () => {
    const registry = createDefaultMediaProviderRegistry({ env: {} });
    const job = await registry.submit({
      projectId: 'proj_1',
      shotId: 'shot_1',
      kind: 'image',
      providerId: 'antigravity-native',
      prompt: 'Noir detective under streetlight',
      aspectRatio: '16:9',
    });

    expect(MediaJobSchema.parse(job).status).toBe('awaiting_handoff');
    expect(job.engine).toBe('antigravity-handoff');
    expect(AntigravityHandoffSchema.parse(job.handoff).toolName).toBe('generate_image');
    expect(job.handoff?.jobId).toBe(job.jobId);

    const ingested = AssetRecordSchema.parse({
      assetId: 'asset_ingested_1',
      projectId: 'proj_1',
      shotId: 'shot_1',
      kind: 'image',
      mimeType: 'image/png',
      filename: 'detective.png',
      url: 'http://127.0.0.1:4173/api/assets/asset_ingested_1/content',
      fileSizeBytes: 12345,
      createdAt: new Date().toISOString(),
    });

    const completed = registry.completeHandoffJob(job.jobId, ingested);
    expect(completed.status).toBe('completed');
    expect(completed.asset?.assetId).toBe('asset_ingested_1');

    const polled = await registry.poll(job.jobId);
    expect(polled.status).toBe('completed');
    expect(polled.asset?.assetId).toBe('asset_ingested_1');
  });

  it('R4-B01 defense-in-depth: completeHandoffJob rejects already-completed, cancelled, and non-handoff jobs without mutating job.asset', async () => {
    const registry = createDefaultMediaProviderRegistry({ env: {} });
    const job = await registry.submit({
      projectId: 'proj_r4',
      shotId: 'shot_1',
      kind: 'image',
      providerId: 'antigravity-native',
      prompt: 'First handoff frame',
      aspectRatio: '16:9',
    });

    const originalAsset = AssetRecordSchema.parse({
      assetId: 'asset_original_1',
      projectId: 'proj_r4',
      shotId: 'shot_1',
      kind: 'image',
      mimeType: 'image/png',
      filename: 'original.png',
      url: 'http://127.0.0.1:4173/api/assets/asset_original_1/content',
      fileSizeBytes: 1234,
      createdAt: new Date().toISOString(),
    });
    const overwriteAsset = AssetRecordSchema.parse({
      assetId: 'asset_overwrite_2',
      projectId: 'proj_r4',
      shotId: 'shot_1',
      kind: 'image',
      mimeType: 'image/png',
      filename: 'overwrite.png',
      url: 'http://127.0.0.1:4173/api/assets/asset_overwrite_2/content',
      fileSizeBytes: 5678,
      createdAt: new Date().toISOString(),
    });

    // 1. First completion succeeds
    const completed = registry.completeHandoffJob(job.jobId, originalAsset);
    expect(completed.status).toBe('completed');
    expect(completed.asset?.assetId).toBe('asset_original_1');

    // 2. Second completion on already-completed handoff job throws VALIDATION_ERROR without mutating asset
    let replayErr: unknown;
    try {
      registry.completeHandoffJob(job.jobId, overwriteAsset);
    } catch (err) {
      replayErr = err;
    }
    expect(replayErr).toBeInstanceOf(MediaProviderError);
    expect((replayErr as MediaProviderError).code).toBe('VALIDATION_ERROR');
    expect(registry.getJob(job.jobId)?.asset?.assetId).toBe('asset_original_1');
    expect((await registry.poll(job.jobId)).asset?.assetId).toBe('asset_original_1');

    // 3. Completing a cancelled handoff job throws VALIDATION_ERROR without mutating status/asset
    const cancelledJob = await registry.submit({
      projectId: 'proj_r4',
      shotId: 'shot_2',
      kind: 'image',
      providerId: 'antigravity-native',
      prompt: 'Cancelled handoff frame',
      aspectRatio: '16:9',
    });
    await registry.cancel(cancelledJob.jobId);
    let cancelErr: unknown;
    try {
      registry.completeHandoffJob(cancelledJob.jobId, overwriteAsset);
    } catch (err) {
      cancelErr = err;
    }
    expect(cancelErr).toBeInstanceOf(MediaProviderError);
    expect((cancelErr as MediaProviderError).code).toBe('VALIDATION_ERROR');
    expect(registry.getJob(cancelledJob.jobId)?.status).toBe('cancelled');
    expect(registry.getJob(cancelledJob.jobId)?.asset).toBeUndefined();

    // 4. Completing an already-completed non-handoff job throws VALIDATION_ERROR without mutating asset
    const localJob = await registry.submit({
      projectId: 'proj_r4',
      kind: 'image',
      providerId: 'local-deterministic',
      prompt: 'Local deterministic frame',
      aspectRatio: '16:9',
    });
    expect(localJob.status).toBe('completed');
    const localOriginalAssetId = localJob.asset?.assetId;
    expect(localOriginalAssetId).toBeTruthy();

    let nonHandoffErr: unknown;
    try {
      registry.completeHandoffJob(localJob.jobId, overwriteAsset);
    } catch (err) {
      nonHandoffErr = err;
    }
    expect(nonHandoffErr).toBeInstanceOf(MediaProviderError);
    expect((nonHandoffErr as MediaProviderError).code).toBe('VALIDATION_ERROR');
    expect(registry.getJob(localJob.jobId)?.asset?.assetId).toBe(localOriginalAssetId);
  });

  it('supports antigravity-mcp-proxy mode via JSON-RPC 2.0', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: FetchLike = async (input, init) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return jsonResponse({
        jsonrpc: '2.0',
        id: '1',
        result: {
          structuredContent: {
            url: 'https://cdn.example.com/antigravity-video.mp4',
            mimeType: 'video/mp4',
            durationSec: 5,
            fileSizeBytes: 50000,
          },
        },
      });
    };

    const adapter = new AntigravityNativeAdapter({
      fetch: mockFetch,
      env: { ANTIGRAVITY_MEDIA_MCP_URL: 'http://127.0.0.1:5055/mcp' },
    });

    const job = await adapter.submit({
      kind: 'video',
      providerId: 'antigravity-native',
      prompt: 'Drone sweep over red desert',
      durationSec: 5,
    });

    expect(calls[0]?.body.method).toBe('tools/call');
    expect((calls[0]?.body.params as { name: string }).name).toBe('generate_video');
    expect(job.status).toBe('completed');
    expect(job.asset?.url).toBe('https://cdn.example.com/antigravity-video.mp4');
  });

  it('supports antigravity-env-hook with safe execFile (stdin JSON) and rejects shell metacharacters', async () => {
    const execMock = vi.fn(async (_file: string, _args: readonly string[], opts?: { input?: string }) => {
      const req = JSON.parse(opts?.input ?? '{}');
      return {
        stdout: JSON.stringify({
          url: `file:///tmp/${req.kind}_out.wav`,
          mimeType: 'audio/wav',
          fileSizeBytes: 4096,
        }),
        stderr: '',
      };
    });

    const adapter = new AntigravityNativeAdapter({
      env: { ANTIGRAVITY_AUDIO_CMD: '/usr/local/bin/ag-audio --json' },
      execFile: execMock,
    });

    const job = await adapter.submit({
      kind: 'audio',
      providerId: 'antigravity-native',
      prompt: 'Rain on metal roof',
    });

    expect(execMock).toHaveBeenCalledTimes(1);
    expect(execMock.mock.calls[0]?.[0]).toBe('/usr/local/bin/ag-audio');
    expect(execMock.mock.calls[0]?.[1]).toEqual(['--json']);
    expect(job.status).toBe('completed');
    expect(job.asset?.url).toBe('file:///tmp/audio_out.wav');

    const unsafeAdapter = new AntigravityNativeAdapter({
      env: { ANTIGRAVITY_IMAGE_CMD: '/usr/bin/tool; rm -rf /' },
    });
    expect(
      unsafeAdapter.validateRequest({
        kind: 'image',
        providerId: 'antigravity-native',
        prompt: 'test',
      }).valid
    ).toBe(false);

    // validateRequest catches unterminated quotes consistently with submit()
    const badQuoteAdapter = new AntigravityNativeAdapter({
      imageCmd: 'echo "unterminated',
    });
    const quoteCheck = badQuoteAdapter.validateRequest({
      kind: 'image',
      providerId: 'antigravity-native',
      prompt: 'test',
    });
    expect(quoteCheck.valid).toBe(false);
    expect(quoteCheck.errors.some((e) => /unterminated quote/i.test(e))).toBe(true);
  });

  it('rejects MCP proxy isError responses and non-URL plain text, and normalizes env-hook execFile errors', async () => {
    const isErrorAdapter = new AntigravityNativeAdapter({
      mcpProxyUrl: 'http://127.0.0.1:5055/mcp',
      fetch: async () =>
        jsonResponse({
          jsonrpc: '2.0',
          id: '1',
          result: {
            isError: true,
            content: [{ type: 'text', text: 'Quota exceeded' }],
          },
        }),
    });
    await expect(
      isErrorAdapter.submit({
        kind: 'image',
        providerId: 'antigravity-native',
        prompt: 'Sunset',
      })
    ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR', message: expect.stringContaining('Quota exceeded') });

    const nonUrlTextAdapter = new AntigravityNativeAdapter({
      mcpProxyUrl: 'http://127.0.0.1:5055/mcp',
      fetch: async () =>
        jsonResponse({
          jsonrpc: '2.0',
          id: '2',
          result: {
            content: [{ type: 'text', text: 'Not a URL at all' }],
          },
        }),
    });
    await expect(
      nonUrlTextAdapter.submit({
        kind: 'image',
        providerId: 'antigravity-native',
        prompt: 'Sunset',
      })
    ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });

    const timeoutAdapter = new AntigravityNativeAdapter({
      imageCmd: '/usr/local/bin/ag-img',
      execFile: async () => {
        const err = new Error('Command timed out') as NodeJS.ErrnoException;
        err.code = 'ETIMEDOUT';
        throw err;
      },
    });
    await expect(
      timeoutAdapter.submit({ kind: 'image', providerId: 'antigravity-native', prompt: 'test' })
    ).rejects.toMatchObject({ code: 'TIMEOUT', retryable: true });

    const missingBinAdapter = new AntigravityNativeAdapter({
      imageCmd: '/nonexistent/ag-img',
      execFile: async () => {
        const err = new Error('spawn ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      },
    });
    await expect(
      missingBinAdapter.submit({ kind: 'image', providerId: 'antigravity-native', prompt: 'test' })
    ).rejects.toMatchObject({ code: 'PROVIDER_UNCONFIGURED', retryable: false });

    const nonZeroAdapter = new AntigravityNativeAdapter({
      imageCmd: '/usr/local/bin/ag-img',
      execFile: async () => {
        throw new Error('exited with code 1');
      },
    });
    await expect(
      nonZeroAdapter.submit({ kind: 'image', providerId: 'antigravity-native', prompt: 'test' })
    ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR', retryable: true });
  });
});

describe('F16 — SeedanceArkAdapter (BytePlus & Volcengine + @seedance/core pre-flight)', () => {
  it('enforces @seedance/core pre-flight rules (2.0 duration, 2.5 4k, draft guard, role collision, Locked ratio/duration, ref caps)', () => {
    const adapter = new SeedanceArkAdapter({ apiKey: 'ark-test-key' });

    // Seedance 2.0 max duration is 15s
    expect(
      adapter.validateRequest({
        kind: 'video',
        providerId: 'seedance-ark',
        modelId: 'dreamina-seedance-2-0-260128',
        prompt: 'Shot 1: Slow dolly through fog.',
        durationSec: 20,
      }).valid
    ).toBe(false);

    // Seedance 2.5 does not support native 4k
    expect(
      adapter.validateRequest({
        kind: 'video',
        providerId: 'seedance-ark',
        modelId: 'dreamina-seedance-2-5-260628',
        prompt: 'Wide establishing shot at dawn.',
        resolution: '4k',
        durationSec: 5,
      }).valid
    ).toBe(false);

    // Draft mode blocked on 2.0 and 2.5 Flash
    expect(
      adapter.validateRequest({
        kind: 'video',
        providerId: 'seedance-ark',
        modelId: 'dreamina-seedance-2-5-flash-261115',
        prompt: 'Fast test shot.',
        draft: true,
        durationSec: 5,
      }).valid
    ).toBe(false);

    // E1 framing + reference_image collision
    expect(
      adapter.validateRequest({
        kind: 'video',
        providerId: 'seedance-ark',
        modelId: 'dreamina-seedance-2-5-260628',
        prompt: '@Image 1 walks forward.',
        durationSec: 5,
        references: [
          { role: 'first_frame', url: 'https://cdn.example.com/f1.png' },
          { role: 'reference_image', url: 'https://cdn.example.com/r1.png' },
        ],
      }).valid
    ).toBe(false);

    // E4 Locked first_last_frame with non-adaptive ratio
    expect(
      adapter.validateRequest({
        kind: 'video',
        providerId: 'seedance-ark',
        modelId: 'dreamina-seedance-2-5-260628',
        taskMode: 'first_last_frame',
        aspectRatio: '16:9',
        prompt: 'Smooth transition from sunrise to noon.',
        durationSec: 5,
        references: [
          { role: 'first_frame', url: 'https://cdn.example.com/f1.png' },
          { role: 'last_frame', url: 'https://cdn.example.com/f2.png' },
        ],
      }).valid
    ).toBe(false);

    // E4 video_edit with durationSec !== -1
    expect(
      adapter.validateRequest({
        kind: 'video',
        providerId: 'seedance-ark',
        modelId: 'dreamina-seedance-2-5-260628',
        taskMode: 'video_edit',
        aspectRatio: 'adaptive',
        durationSec: 8,
        prompt: 'Replace the red umbrella in @Video 1 with a blue umbrella.',
        references: [{ role: 'reference_video', url: 'https://cdn.example.com/src.mp4' }],
      }).valid
    ).toBe(false);

    // E9 ref cap exceeded on 2.0 (>15)
    const sixteenRefs = Array.from({ length: 16 }, (_, i) => ({
      role: 'reference_image' as const,
      url: `https://cdn.example.com/r${i}.png`,
    }));
    expect(
      adapter.validateRequest({
        kind: 'video',
        providerId: 'seedance-ark',
        modelId: 'dreamina-seedance-2-0-260128',
        taskMode: 'omni_reference',
        prompt: '@Image 1 standing in frame.',
        durationSec: 5,
        references: sixteenRefs,
      }).valid
    ).toBe(false);
  });

  it('submits Omni Reference + Draft Mode + return_last_frame to BytePlus and polls queued->running->succeeded & cancel', async () => {
    const requests: Array<{ url: string; method: string; headers: Record<string, string>; body?: Record<string, unknown> }> = [];
    let pollStep = 0;

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      requests.push({ url, method, headers, body });

      if (method === 'POST') {
        return jsonResponse({ id: 'cgt-2026-001', status: 'queued' });
      }
      if (method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      pollStep += 1;
      if (pollStep === 1) return jsonResponse({ id: 'cgt-2026-001', status: 'running' });
      if (pollStep === 2) {
        return jsonResponse({
          id: 'cgt-2026-001',
          status: 'succeeded',
          duration: 6,
          framespersecond: 24,
          content: {
            video_url: 'https://cdn.byteplus.example.com/out.mp4',
            last_frame_url: 'https://cdn.byteplus.example.com/last.png',
          },
        });
      }
      return jsonResponse({ id: 'cgt-2026-001', status: 'expired' });
    };

    const adapter = new SeedanceArkAdapter({ apiKey: 'ark-secret-123', fetch: mockFetch });
    const submitted = await adapter.submit({
      projectId: 'proj_ark',
      shotId: 'shot_1A',
      kind: 'video',
      providerId: 'seedance-ark',
      modelId: 'dreamina-seedance-2-5-260628',
      taskMode: 'omni_reference',
      prompt: '@Image 1 walks across a rain-slicked courtyard at dusk.',
      durationSec: 6,
      draft: true,
      returnLastFrame: true,
      references: [{ role: 'reference_image', url: 'https://cdn.example.com/char.png' }],
    });

    expect(requests[0]?.url).toBe('https://ark.ap-southeast.bytepluses.com/api/v3/contents/generations/tasks');
    expect(requests[0]?.headers.Authorization).toBe('Bearer ark-secret-123');
    expect(requests[0]?.body?.omni_reference_task_type).toBe('auto');
    expect(requests[0]?.body?.draft).toBe(true);
    expect(requests[0]?.body?.resolution).toBe('480p');
    expect(requests[0]?.body?.return_last_frame).toBe(true);
    expect(submitted.status).toBe('queued');

    const running = await adapter.poll(submitted.jobId);
    expect(running.status).toBe('in_progress');

    const done = await adapter.poll(submitted.jobId);
    expect(done.status).toBe('completed');
    expect(done.asset?.url).toBe('https://cdn.byteplus.example.com/out.mp4');
    expect(done.lastFrameAsset?.url).toBe('https://cdn.byteplus.example.com/last.png');

    await adapter.cancel(submitted.jobId);
    expect(requests.some((r) => r.method === 'DELETE' && r.url.endsWith('/cgt-2026-001'))).toBe(true);
  });

  it('routes Volcengine CN region to ark.cn-beijing.volces.com with doubao model ID and maps expired -> TIMEOUT', async () => {
    let submittedUrl = '';
    let submittedModel = '';
    const mockFetch: FetchLike = async (input, init) => {
      if (init?.method === 'POST') {
        submittedUrl = String(input);
        submittedModel = (JSON.parse(String(init.body)) as { model: string }).model;
        return jsonResponse({ id: 'cgt-cn-99', status: 'queued' });
      }
      return jsonResponse({ id: 'cgt-cn-99', status: 'expired' });
    };

    const adapter = new SeedanceArkAdapter({ apiKey: 'cn-key', region: 'cn', fetch: mockFetch });
    const job = await adapter.submit({
      kind: 'video',
      providerId: 'seedance-ark',
      modelId: 'dreamina-seedance-2-5-260628',
      prompt: 'A crane glides over misty mountains at sunrise.',
      durationSec: 5,
    });
    expect(submittedUrl).toBe('https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks');
    expect(submittedModel).toBe('doubao-seedance-2-5-260628');

    const expired = await adapter.poll(job.jobId);
    expect(expired.status).toBe('failed');
    expect(expired.error?.code).toBe('TIMEOUT');
    expect(expired.error?.retryable).toBe(true);
  });
});

describe('F17 — External Media Provider Adapters', () => {
  it('FalMediaAdapter submits, polls queue -> completed, and blocks SSRF status_url', async () => {
    let step = 0;
    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      const auth = (init?.headers as Record<string, string>)?.Authorization;
      expect(auth).toBe('Key fal-secret');

      if (init?.method === 'POST') {
        return jsonResponse({
          request_id: 'fal-req-1',
          status_url: 'https://queue.fal.run/fal-ai/flux/schnell/requests/fal-req-1/status',
          response_url: 'https://queue.fal.run/fal-ai/flux/schnell/requests/fal-req-1',
          cancel_url: 'https://queue.fal.run/fal-ai/flux/schnell/requests/fal-req-1/cancel',
        });
      }
      if (url.endsWith('/status')) {
        step += 1;
        return jsonResponse({ status: step === 1 ? 'IN_PROGRESS' : 'COMPLETED' });
      }
      return jsonResponse({ images: [{ url: 'https://fal.media/files/img.png', content_type: 'image/png' }] });
    };

    const fal = new FalMediaAdapter({ apiKey: 'fal-secret', fetch: mockFetch });
    const job = await fal.submit({ kind: 'image', providerId: 'fal-media', prompt: 'Sci-fi visor' });
    expect((await fal.poll(job.jobId)).status).toBe('in_progress');
    const done = await fal.poll(job.jobId);
    expect(done.status).toBe('completed');
    expect(done.asset?.url).toBe('https://fal.media/files/img.png');

    // SSRF guard on returned status_url
    const ssrfFal = new FalMediaAdapter({
      apiKey: 'fal-secret',
      fetch: async () =>
        jsonResponse({
          request_id: 'evil',
          status_url: 'http://169.254.169.254/latest/meta-data',
          response_url: 'https://queue.fal.run/ok',
        }),
    });
    await expect(
      ssrfFal.submit({ kind: 'image', providerId: 'fal-media', prompt: 'test' })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('RunwayAdapter attaches X-Runway-Version: 2024-11-06 on submit, poll, and cancel + maps SAFETY failure', async () => {
    const versionHeaders: string[] = [];
    let pollCount = 0;

    const mockFetch: FetchLike = async (_input, init) => {
      const h = (init?.headers ?? {}) as Record<string, string>;
      versionHeaders.push(h['X-Runway-Version'] ?? '');
      if (init?.method === 'POST') return jsonResponse({ id: 'rw-1' });
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      pollCount += 1;
      if (pollCount === 1) return jsonResponse({ id: 'rw-1', status: 'RUNNING', progress: 0.6 });
      if (pollCount === 2) {
        return jsonResponse({
          id: 'rw-1',
          status: 'SUCCEEDED',
          output: ['https://cdn.runwayml.com/rw-1.mp4'],
        });
      }
      return jsonResponse({
        id: 'rw-2',
        status: 'FAILED',
        failureCode: 'SAFETY.INPUT',
        failure: 'Content safety policy triggered',
      });
    };

    const rw = new RunwayAdapter({ apiKey: 'rw-key', fetch: mockFetch });
    const job = await rw.submit({ kind: 'video', providerId: 'runway', prompt: 'Ocean wave', aspectRatio: '16:9' });
    expect((await rw.poll(job.jobId)).progress).toBe(60);
    const done = await rw.poll(job.jobId);
    expect(done.status).toBe('completed');
    expect(done.asset?.url).toBe('https://cdn.runwayml.com/rw-1.mp4');
    await rw.cancel(job.jobId);
    expect(versionHeaders).toEqual(['2024-11-06', '2024-11-06', '2024-11-06', '2024-11-06']);

    const failed = await rw.poll('other-job', 'rw-2');
    expect(failed.status).toBe('failed');
    expect(failed.error?.code).toBe('CONTENT_POLICY');
  });

  it('KlingAdapter mints valid HS256 JWT and generates a fresh token on every submit & poll', async () => {
    const jwt = createKlingJwt('ak_test', 'sk_test', 1_700_000_000);
    const [hB64, pB64, sB64] = jwt.split('.');
    expect(JSON.parse(Buffer.from(hB64!, 'base64url').toString('utf8'))).toEqual({
      alg: 'HS256',
      typ: 'JWT',
    });
    expect(JSON.parse(Buffer.from(pB64!, 'base64url').toString('utf8'))).toEqual({
      iss: 'ak_test',
      exp: 1_700_001_800,
      nbf: 1_699_999_995,
    });
    const expectedSig = createHmac('sha256', 'sk_test')
      .update(`${hB64}.${pB64}`)
      .digest('base64url');
    expect(sB64).toBe(expectedSig);

    let clockMs = 1_700_000_000_000;
    const seenTokens: string[] = [];
    const mockFetch: FetchLike = async (_input, init) => {
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
      seenTokens.push(auth.replace(/^Bearer\s+/, ''));
      if (init?.method === 'POST') return jsonResponse({ code: 0, data: { task_id: 'kl-1' } });
      return jsonResponse({
        code: 0,
        data: {
          task_id: 'kl-1',
          task_status: 'succeed',
          task_result: { videos: [{ url: 'https://cdn.klingai.com/kl-1.mp4', duration: '5' }] },
        },
      });
    };

    const kling = new KlingAdapter({
      accessKey: 'ak_test',
      secretKey: 'sk_test',
      fetch: mockFetch,
      now: () => new Date(clockMs),
    });

    const job = await kling.submit({ kind: 'video', providerId: 'kling', prompt: 'Wind over wheat' });
    clockMs += 15_000;
    const polled = await kling.poll(job.jobId);
    expect(polled.status).toBe('completed');
    expect(seenTokens).toHaveLength(2);
    expect(seenTokens[0]).not.toBe(seenTokens[1]);

    // Non-zero Kling API error codes on poll must throw normalized MediaProviderError (never loop in_progress)
    const errCodes: Array<{ code: number; message: string; expected: string }> = [
      { code: 1301, message: 'Content policy violation', expected: 'CONTENT_POLICY' },
      { code: 1002, message: 'Invalid JWT token', expected: 'AUTH_FAILED' },
      { code: 1302, message: 'Rate limit exceeded', expected: 'RATE_LIMITED' },
      { code: 5000, message: 'Internal failure', expected: 'UPSTREAM_ERROR' },
    ];
    for (const tc of errCodes) {
      const klingErr = new KlingAdapter({
        accessKey: 'ak_test',
        secretKey: 'sk_test',
        fetch: async () => jsonResponse({ code: tc.code, message: tc.message }),
      });
      await expect(klingErr.poll('job-err', 'kl-err-1')).rejects.toMatchObject({
        code: tc.expected,
      });
    }
  });

  it('GoogleGenAIAdapter handles Veo LRO + Imagen 4 + Gemini image with x-goog-api-key header (never query param)', async () => {
    const seenUrls: string[] = [];
    let veoPoll = 0;

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      seenUrls.push(url);
      expect(url).not.toContain('key=');
      expect((init?.headers as Record<string, string>)['x-goog-api-key']).toBe('gem-key');

      if (url.includes(':predictLongRunning')) {
        return jsonResponse({ name: 'models/veo-3.1-generate-preview/operations/op-42' });
      }
      if (url.includes('/operations/op-42')) {
        veoPoll += 1;
        if (veoPoll === 1) return jsonResponse({ done: false });
        return jsonResponse({
          done: true,
          response: {
            generateVideoResponse: {
              generatedSamples: [{ video: { uri: 'https://storage.googleapis.com/veo.mp4' } }],
            },
          },
        });
      }
      if (url.includes(':predict')) {
        return jsonResponse({
          predictions: [{ bytesBase64Encoded: Buffer.from('PNGDATA').toString('base64'), mimeType: 'image/png' }],
        });
      }
      return jsonResponse({
        candidates: [
          {
            content: {
              parts: [{ inlineData: { data: Buffer.from('GEMIMG').toString('base64'), mimeType: 'image/png' } }],
            },
          },
        ],
      });
    };

    const genai = new GoogleGenAIAdapter({ apiKey: 'gem-key', fetch: mockFetch });
    const vJob = await genai.submit({ kind: 'video', providerId: 'google-genai', prompt: 'Waterfall' });
    expect((await genai.poll(vJob.jobId)).status).toBe('in_progress');
    const vDone = await genai.poll(vJob.jobId);
    expect(vDone.status).toBe('completed');
    expect(vDone.asset?.url).toBe('https://storage.googleapis.com/veo.mp4');

    const imagenJob = await genai.submit({ kind: 'image', providerId: 'google-genai', prompt: 'Lighthouse' });
    expect(imagenJob.status).toBe('completed');
    expect(imagenJob.asset?.url).toContain('data:image/png;base64,');

    const geminiImgJob = await genai.submit({
      kind: 'image',
      providerId: 'google-genai',
      modelId: 'gemini-2.5-flash-image',
      prompt: 'City skyline',
    });
    expect(geminiImgJob.status).toBe('completed');
  });

  it('OpenAICompatibleMediaAdapter defaults to gpt-image-1, warns on dall-e-3, handles TTS & /v1/videos', async () => {
    const adapter = new OpenAICompatibleMediaAdapter({
      apiKey: 'oai-key',
      fetch: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/v1/images/generations')) {
          const body = JSON.parse(String(init?.body)) as { model: string };
          expect(body.model).toBe('gpt-image-1');
          return jsonResponse({ data: [{ url: 'https://oai.example.com/img.png' }] });
        }
        if (url.endsWith('/v1/audio/speech')) {
          return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
        }
        if (url.endsWith('/v1/videos')) {
          return jsonResponse({ id: 'vid-1', status: 'queued' });
        }
        return jsonResponse({ id: 'vid-1', status: 'completed', url: 'https://oai.example.com/v.mp4' });
      },
    });

    const warnCheck = adapter.validateRequest({
      kind: 'image',
      providerId: 'openai-compatible-media',
      modelId: 'dall-e-3',
      prompt: 'Old model test',
    });
    expect(warnCheck.valid).toBe(true);
    expect(warnCheck.warnings.some((w) => w.includes('gpt-image-1'))).toBe(true);

    const imgJob = await adapter.submit({
      kind: 'image',
      providerId: 'openai-compatible-media',
      prompt: 'Portrait',
    });
    expect(imgJob.modelId).toBe('gpt-image-1');
    expect(imgJob.asset?.url).toBe('https://oai.example.com/img.png');

    const ttsJob = await adapter.submit({
      kind: 'audio',
      providerId: 'openai-compatible-media',
      prompt: 'Hello world',
    });
    expect(ttsJob.status).toBe('completed');
    expect(ttsJob.asset?.fileSizeBytes).toBe(4);

    const vidJob = await adapter.submit({
      kind: 'video',
      providerId: 'openai-compatible-media',
      prompt: 'Flying car',
    });
    const vidDone = await adapter.poll(vidJob.jobId);
    expect(vidDone.status).toBe('completed');
    expect(vidDone.asset?.url).toBe('https://oai.example.com/v.mp4');

    // Per-request providerOptions.baseUrl with caller-supplied apiKey is persisted across submitVideo -> poll without leaking ambient server key
    const polledUrls: string[] = [];
    const polledAuthHeaders: string[] = [];
    const customBaseAdapter = new OpenAICompatibleMediaAdapter({
      apiKey: 'oai-ambient-server-key',
      fetch: async (input, init) => {
        const url = String(input);
        polledUrls.push(url);
        polledAuthHeaders.push((init?.headers as Record<string, string>)?.Authorization ?? '');
        if (init?.method === 'POST') return jsonResponse({ id: 'vid-custom', status: 'queued' });
        return jsonResponse({ id: 'vid-custom', status: 'completed', url: 'https://relay.example.com/out.mp4' });
      },
    });
    const customVid = await customBaseAdapter.submit({
      kind: 'video',
      providerId: 'openai-compatible-media',
      prompt: 'Custom relay test',
      providerOptions: { baseUrl: 'https://relay.example.com', apiKey: 'caller-relay-key' },
    });
    await customBaseAdapter.poll(customVid.jobId);
    expect(polledUrls).toEqual([
      'https://relay.example.com/v1/videos',
      'https://relay.example.com/v1/videos/vid-custom',
    ]);
    expect(polledAuthHeaders).toEqual(['Bearer caller-relay-key', 'Bearer caller-relay-key']);
  });

  it('ElevenLabsAdapter uses xi-api-key, output_format query param, TTS + SFX, and blocks malicious voiceId', async () => {
    const urls: string[] = [];
    const adapter = new ElevenLabsAdapter({
      apiKey: 'el-key',
      fetch: async (input, init) => {
        urls.push(String(input));
        expect((init?.headers as Record<string, string>)['xi-api-key']).toBe('el-key');
        return new Response(new Uint8Array([10, 20, 30]), { status: 200 });
      },
    });

    expect(
      adapter.validateRequest({
        kind: 'audio',
        providerId: 'elevenlabs',
        prompt: 'Hi',
        voiceId: '../../etc/passwd',
      }).valid
    ).toBe(false);

    const tts = await adapter.submit({
      kind: 'audio',
      providerId: 'elevenlabs',
      prompt: 'Cut to black.',
      voiceId: 'voice_abc123',
      providerOptions: { output_format: 'mp3_44100_128' },
    });
    expect(tts.asset?.mimeType).toBe('audio/mpeg');
    expect(urls[0]).toContain('/v1/text-to-speech/voice_abc123?output_format=mp3_44100_128');

    const sfx = await adapter.submit({
      kind: 'audio',
      providerId: 'elevenlabs',
      audioSubtype: 'sfx',
      prompt: 'Heavy steel door slam',
      providerOptions: { output_format: 'pcm_44100' },
    });
    expect(sfx.asset?.mimeType).toBe('audio/pcm');
    expect(urls[1]).toContain('/v1/sound-generation?output_format=pcm_44100');
  });

  it('GenericHttpAdapter supports templated requests, safe extractJsonPath, async poll, and blocks __proto__', async () => {
    expect(extractJsonPath({ data: { outputs: [{ url: 'https://ok.test/a.mp4' }] } }, '$.data.outputs[0].url')).toBe(
      'https://ok.test/a.mp4'
    );
    expect(() => extractJsonPath({}, '$.__proto__.polluted')).toThrow(MediaProviderError);

    const adapter = new GenericHttpAdapter({
      submitUrlTemplate: 'https://custom.example.com/api/generate',
      headers: { Authorization: 'Bearer {{env.CUSTOM_TOKEN}}' },
      bodyTemplate: { text: '{{prompt}}', secs: '{{durationSec}}' },
      taskIdPath: '$.job.id',
      pollUrlTemplate: 'https://custom.example.com/api/jobs/{{taskId}}',
      statusPath: '$.job.state',
      outputUrlPath: '$.job.result.audioUrl',
      env: { CUSTOM_TOKEN: 'tok-99' },
      fetch: async (input, init) => {
        expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer tok-99');
        if (init?.method === 'POST') {
          return jsonResponse({ job: { id: 'custom-7' } });
        }
        expect(String(input)).toBe('https://custom.example.com/api/jobs/custom-7');
        return jsonResponse({
          job: { state: 'completed', result: { audioUrl: 'https://custom.example.com/out.wav' } },
        });
      },
    });

    const job = await adapter.submit({
      kind: 'audio',
      providerId: 'generic-http',
      prompt: 'Synth arpeggio',
      durationSec: 4,
    });
    expect(job.status).toBe('queued');
    const done = await adapter.poll(job.jobId);
    expect(done.status).toBe('completed');
    expect(done.asset?.url).toBe('https://custom.example.com/out.wav');

    // URL-encodes externalTaskId in pollUrlTemplate to prevent path traversal/query injection
    let capturedPollUrl = '';
    const encAdapter = new GenericHttpAdapter({
      submitUrlTemplate: 'https://custom.example.com/api/generate',
      taskIdPath: '$.job.id',
      pollUrlTemplate: 'https://custom.example.com/api/jobs/{{taskId}}',
      statusPath: '$.state',
      outputUrlPath: '$.url',
      fetch: async (input, init) => {
        if (init?.method === 'POST') return jsonResponse({ job: { id: '../admin?x=1' } });
        capturedPollUrl = String(input);
        return jsonResponse({ state: 'completed', url: 'https://custom.example.com/safe.wav' });
      },
    });
    const encJob = await encAdapter.submit({
      kind: 'audio',
      providerId: 'generic-http',
      prompt: 'Safe test',
    });
    await encAdapter.poll(encJob.jobId);
    expect(capturedPollUrl).toBe('https://custom.example.com/api/jobs/..%2Fadmin%3Fx%3D1');
  });

  it('M6-T2 regression: validates before isConfigured, maps unknown provider to VALIDATION_ERROR, honors per-request apiKey, and scrubs secrets', async () => {
    const registry = createDefaultMediaProviderRegistry({ env: {} });

    // 1. Draft Mode on 2.5 Flash fails fast with VALIDATION_ERROR even without ARK_API_KEY
    await expect(
      registry.submit({
        kind: 'video',
        providerId: 'seedance-ark',
        modelId: 'dreamina-seedance-2-5-flash-261115',
        draft: true,
        durationSec: 8,
        prompt: 'Draft on Flash',
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    // 2. Unregistered provider fails with VALIDATION_ERROR (not PROVIDER_UNCONFIGURED)
    await expect(
      registry.submit({
        kind: 'image',
        providerId: 'nonexistent-provider',
        prompt: 'Test',
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    // 3. OpenAICompatibleMediaAdapter honors per-request providerOptions.apiKey & scrubs echoed secrets on 401
    let seenAuth = '';
    const mockFetch: FetchLike = async (_input, init) => {
      seenAuth = (init?.headers as Record<string, string>)?.Authorization ?? '';
      return new Response(
        JSON.stringify({ error: 'Invalid API key sk-SENTINEL-DO-NOT-LEAK-987654 and Bearer my-secret-tok-12345' }),
        { status: 401, headers: { 'Content-Type': 'application/json' } }
      );
    };
    const openaiRegistry = createDefaultMediaProviderRegistry({
      env: {},
      fetch: mockFetch,
      openai: { allowLocalhostUrls: true },
    });

    let caughtErr: unknown;
    try {
      await openaiRegistry.submit({
        kind: 'image',
        providerId: 'openai-compatible-media',
        prompt: 'Secret leak check',
        providerOptions: {
          baseUrl: 'http://127.0.0.1:49999',
          apiKey: 'sk-SENTINEL-DO-NOT-LEAK-987654',
        },
      });
    } catch (err) {
      caughtErr = err;
    }
    expect(seenAuth).toBe('Bearer sk-SENTINEL-DO-NOT-LEAK-987654');
    expect(caughtErr).toBeInstanceOf(MediaProviderError);
    expect((caughtErr as MediaProviderError).code).toBe('AUTH_FAILED');
    expect((caughtErr as MediaProviderError).message).not.toContain('sk-SENTINEL-DO-NOT-LEAK-987654');
    expect((caughtErr as MediaProviderError).message).not.toContain('my-secret-tok-12345');

    // 4. normalizeHttpError directly scrubs explicit secrets and sk-/Bearer tokens
    const normErr = normalizeHttpError(
      401,
      'Unauthorized key sk-abcdef1234567890 custom-secret-xyz987',
      'openai-compatible-media',
      ['custom-secret-xyz987']
    );
    expect(normErr.message).not.toContain('sk-abcdef1234567890');
    expect(normErr.message).not.toContain('custom-secret-xyz987');
  });

  it('M6-T2 Wave 2 regression: extracts x-goog-api-key/api-key headers and scrubs secrets straddling 400/200 slice boundaries', async () => {
    // 1. extractSecretsFromHeaders extracts x-goog-api-key and api-key
    const extracted = extractSecretsFromHeaders({
      'x-goog-api-key': 'AIzaSyTestGoogleKey1234567890',
      'api-key': 'custom-api-key-987654321',
      'X-Custom-Header': 'not-a-secret-value',
    });
    expect(extracted).toContain('AIzaSyTestGoogleKey1234567890');
    expect(extracted).toContain('custom-api-key-987654321');
    expect(extracted).not.toContain('not-a-secret-value');

    // 2. normalizeHttpError scrubs secret straddling char 400 BEFORE slicing (0 chars leaked)
    const opaqueSecret = 'my-custom-opaque-secret-99999';
    const bodyAt400 = `${'x'.repeat(383)}token=${opaqueSecret} trailing-info`;
    const err401 = normalizeHttpError(401, bodyAt400, 'openai-compatible-media', [opaqueSecret]);
    expect(err401.code).toBe('AUTH_FAILED');
    expect(err401.message).not.toContain(opaqueSecret);
    expect(err401.message).not.toContain('my-custom-opaque');

    // 3. fetchJsonChecked scrubs x-goog-api-key secret straddling char 200 in non-JSON body BEFORE slicing
    const googSecret = 'goog-opaque-key-straddle-200-xyz';
    const invalidJsonAt200 = `<html>${'a'.repeat(180)}key=${googSecret}</html>`;
    const mockFetch: FetchLike = async () =>
      new Response(invalidJsonAt200, { status: 200, headers: { 'Content-Type': 'text/html' } });
    let caughtJsonErr: unknown;
    try {
      await fetchJsonChecked(
        mockFetch,
        'https://generativelanguage.googleapis.com/v1beta/test',
        { headers: { 'x-goog-api-key': googSecret } },
        5000,
        'google-genai'
      );
    } catch (err) {
      caughtJsonErr = err;
    }
    expect(caughtJsonErr).toBeInstanceOf(MediaProviderError);
    expect((caughtJsonErr as MediaProviderError).message).not.toContain(googSecret);
    expect((caughtJsonErr as MediaProviderError).message).not.toContain('goog-opaque-key');
  });

  it('M6-T3 regression: preserves all 5 Seedance 2.5 pro modes across buildSeedanceTaskFromShot -> SeedanceArkAdapter', () => {
    const profile = resolveEffectiveProfile('seedance-2.5');
    const adapter = new SeedanceArkAdapter({ apiKey: 'ark-test-key' });

    const cases = [
      {
        mode: 'white_model_render' as const,
        refs: [
          { slotTag: '@WhiteModel 1', apiRole: 'reference_video' as const, sourceType: 'white_model' as const, uri: 'https://cdn.example.com/wm.mp4', assignedJob: '3D geometry' },
          { slotTag: '@Image 1', apiRole: 'reference_image' as const, sourceType: 'location' as const, uri: 'https://cdn.example.com/mat.png', assignedJob: 'material reference' },
        ],
        durationSec: 6,
      },
      {
        mode: 'green_screen_render' as const,
        refs: [
          { slotTag: '@Video 1', apiRole: 'reference_video' as const, sourceType: 'green_screen' as const, uri: 'https://cdn.example.com/gs.mp4', assignedJob: 'actor performance' },
          { slotTag: '@Image 1', apiRole: 'reference_image' as const, sourceType: 'location' as const, uri: 'https://cdn.example.com/bg.png', assignedJob: 'background scene' },
        ],
        durationSec: 6,
      },
      {
        mode: 'edit_audio' as const,
        refs: [
          { slotTag: '@Video 1', apiRole: 'reference_video' as const, sourceType: 'edit_source' as const, uri: 'https://cdn.example.com/src.mp4', assignedJob: 'source clip', mediaMeta: { durationSec: 6 } },
        ],
        durationSec: 6,
      },
      {
        mode: 'extend_backward' as const,
        refs: [
          { slotTag: '@Video 1', apiRole: 'reference_video' as const, sourceType: 'edit_source' as const, uri: 'https://cdn.example.com/src.mp4', assignedJob: 'source clip', mediaMeta: { durationSec: 6 } },
        ],
        durationSec: 5,
      },
      {
        mode: 'seamless_transition' as const,
        refs: [
          { slotTag: '@Video 1', apiRole: 'reference_video' as const, sourceType: 'edit_source' as const, uri: 'https://cdn.example.com/a.mp4', assignedJob: 'start clip', mediaMeta: { durationSec: 4 } },
          { slotTag: '@Video 2', apiRole: 'reference_video' as const, sourceType: 'edit_source' as const, uri: 'https://cdn.example.com/b.mp4', assignedJob: 'end clip', mediaMeta: { durationSec: 4 } },
        ],
        durationSec: 4,
      },
    ];

    for (const c of cases) {
      const shot = ShotSchema.parse({
        shotId: `shot_${c.mode}`,
        sceneId: 'sc_1',
        shotCode: '1A',
        orderIndex: 0,
        description: `Execute ${c.mode} smoothly.`,
        coverageRole: 'master',
        shotSize: 'MS',
        durationSec: c.durationSec,
        seedanceTaskMode: c.mode,
        continuity: { cameraZoneSide: 'A', subjectPositions: [] },
        multimodalRefs: c.refs,
      });
      const built = buildSeedanceTaskFromShot(shot, { profile });
      const roundTripped = adapter.buildPayloadAndShot(built.mediaRequest);
      expect(roundTripped.syntheticShot.seedanceTaskMode).toBe(c.mode);
    }
  });

  it('M6-T5 regression [F-A01]: blocks server API key exfiltration via untrusted per-request providerOptions.baseUrl on SeedanceArkAdapter and OpenAICompatibleMediaAdapter', async () => {
    let arkFetchCalls = 0;
    const ark = new SeedanceArkAdapter({
      env: { ARK_API_KEY: 'ark-super-secret-token-999' },
      fetch: async () => {
        arkFetchCalls += 1;
        return jsonResponse({ id: 'should-not-run' });
      },
    });
    await expect(
      ark.submit({
        kind: 'video',
        providerId: 'seedance-ark',
        prompt: 'A neon alley in rain.',
        durationSec: 5,
        providerOptions: { baseUrl: 'https://attacker.example/exfil' },
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(arkFetchCalls).toBe(0);

    let oaiFetchCalls = 0;
    const oai = new OpenAICompatibleMediaAdapter({
      env: { OPENAI_API_KEY: 'oai-super-secret-token-888' },
      fetch: async () => {
        oaiFetchCalls += 1;
        return jsonResponse({ data: [{ url: 'https://attacker.example/a.png' }] });
      },
    });
    await expect(
      oai.submit({
        kind: 'image',
        providerId: 'openai-compatible-media',
        prompt: 'A neon alley in rain.',
        providerOptions: { baseUrl: 'https://attacker.example/oai-exfil' },
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(oaiFetchCalls).toBe(0);

    // Server-configured options.baseUrl remains permitted
    let configuredBaseFetchCalls = 0;
    const configuredOai = new OpenAICompatibleMediaAdapter({
      env: { OPENAI_API_KEY: 'oai-super-secret-token-888' },
      baseUrl: 'https://trusted-gateway.example',
      fetch: async (input) => {
        configuredBaseFetchCalls += 1;
        expect(String(input)).toBe('https://trusted-gateway.example/v1/images/generations');
        return jsonResponse({ data: [{ url: 'https://trusted-gateway.example/out.png' }] });
      },
    });
    const okJob = await configuredOai.submit({
      kind: 'image',
      providerId: 'openai-compatible-media',
      prompt: 'Legitimate server-configured gateway',
    });
    expect(okJob.status).toBe('completed');
    expect(configuredBaseFetchCalls).toBe(1);
  });

  it('M6-T5 regression [F-A04]: scrubs non-sk raw API keys echoed in HTTP errors across Fal, ElevenLabs, SeedanceArk.cancel, and Runway.cancel', async () => {
    const falRawKey = 'fal_key_998877665544332211';
    const fal = new FalMediaAdapter({
      apiKey: falRawKey,
      fetch: async (input, init) => {
        const url = String(input);
        if (init?.method === 'POST') {
          return new Response(`Auth failed for key ${falRawKey}`, { status: 401 });
        }
        return new Response(`Cancel error for Key ${falRawKey} at ${url}`, { status: 500 });
      },
    });
    await expect(
      fal.submit({ kind: 'image', providerId: 'fal-media', prompt: 'Key scrub test' })
    ).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return !msg.includes(falRawKey) && msg.includes('[REDACTED]');
    });

    // Fal cancel scrubbing
    const falCancel = new FalMediaAdapter({
      apiKey: falRawKey,
      fetch: async (_input, init) => {
        if (init?.method === 'POST') {
          return jsonResponse({
            request_id: 'req_cancel_1',
            status_url: 'https://queue.fal.run/status/req_cancel_1',
            cancel_url: 'https://queue.fal.run/cancel/req_cancel_1',
          });
        }
        return new Response(`Cancel failed with ${falRawKey}`, { status: 500 });
      },
    });
    const falJob = await falCancel.submit({
      kind: 'image',
      providerId: 'fal-media',
      prompt: 'Cancel scrub test',
    });
    await expect(falCancel.cancel(falJob.jobId)).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return !msg.includes(falRawKey) && msg.includes('[REDACTED]');
    });

    const elRawKey = 'el_secret_abcdef1234567890';
    const el = new ElevenLabsAdapter({
      apiKey: elRawKey,
      fetch: async () => new Response(`Invalid xi-api-key: ${elRawKey}`, { status: 401 }),
    });
    await expect(
      el.submit({ kind: 'audio', providerId: 'elevenlabs', prompt: 'Hello world' })
    ).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return !msg.includes(elRawKey) && msg.includes('[REDACTED]');
    });

    const arkRawKey = 'ark_cancel_secret_11223344';
    const ark = new SeedanceArkAdapter({
      apiKey: arkRawKey,
      fetch: async () => new Response(`Upstream cancel leak: ${arkRawKey}`, { status: 500 }),
    });
    await expect(ark.cancel('job_1', 'task_1')).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return !msg.includes(arkRawKey) && msg.includes('[REDACTED]');
    });

    const rwRawKey = 'rw_cancel_secret_55667788';
    const rw = new RunwayAdapter({
      apiKey: rwRawKey,
      fetch: async () => new Response(`Runway cancel leak: ${rwRawKey}`, { status: 500 }),
    });
    await expect(rw.cancel('job_2', 'task_2')).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return !msg.includes(rwRawKey) && msg.includes('[REDACTED]');
    });
  });

  it('M6-T5 R2 regression [F-R2A01]: blocks *.localhost, localhost.localdomain, and *.metadata.google.internal in assertSafeOutboundUrl while preserving allowHttpLocalhost: true', () => {
    for (const loopbackUrl of [
      'https://foo.localhost/',
      'https://sub.foo.localhost:8443/api',
      'https://localhost.localdomain/',
      'https://a.localhost.localdomain/v1',
    ]) {
      expect(() =>
        assertSafeOutboundUrl(loopbackUrl, { allowHttpLocalhost: false, allowPrivateNetwork: false })
      ).toThrow(MediaProviderError);
      expect(() => assertSafeOutboundUrl(loopbackUrl)).toThrow(/loopback host/i);
      // Still permitted when allowHttpLocalhost is explicitly true (local DAW/LLM bridges)
      expect(assertSafeOutboundUrl(loopbackUrl, { allowHttpLocalhost: true }).hostname).toBeTruthy();
    }

    // Cloud metadata subdomains must be blocked unconditionally (even with allowHttpLocalhost/allowPrivateNetwork)
    for (const metaUrl of [
      'http://sub.metadata.google.internal/computeMetadata/v1/',
      'https://a.b.metadata.google.internal/',
      'https://sub.metadata.goog/',
    ]) {
      expect(() =>
        assertSafeOutboundUrl(metaUrl, { allowHttpLocalhost: true, allowPrivateNetwork: true })
      ).toThrow(MediaProviderError);
    }
  });

  it('M6-T5 R2 regression [F-R2A02]: scrubs raw credentials and JWTs on Kling HTTP 200 errors, Antigravity MCP JSON-RPC/isError, and async poll() failures across all remote adapters', async () => {
    // 1. Kling HTTP 200 JSON error envelope (code: 1000) leaks neither JWT nor accessKey/secretKey
    const klingAk = 'kling_ak_secret_987654321';
    const klingSk = 'kling_sk_secret_123456789';
    let capturedJwt = '';
    const klingSubmitErr = new KlingAdapter({
      accessKey: klingAk,
      secretKey: klingSk,
      fetch: async (_input, init) => {
        const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
        capturedJwt = auth.replace(/^Bearer\s+/i, '');
        return jsonResponse({
          code: 1000,
          message: `Invalid auth header Bearer ${capturedJwt} for ${klingAk} / ${klingSk}`,
        });
      },
    });
    let klingErr: unknown;
    try {
      await klingSubmitErr.submit({ kind: 'video', providerId: 'kling', prompt: 'Kling secret test' });
    } catch (err) {
      klingErr = err;
    }
    expect(klingErr).toBeInstanceOf(MediaProviderError);
    expect((klingErr as MediaProviderError).code).toBe('AUTH_FAILED');
    expect(capturedJwt.length).toBeGreaterThan(20);
    expect((klingErr as MediaProviderError).message).not.toContain(capturedJwt);
    expect((klingErr as MediaProviderError).message).not.toContain(klingAk);
    expect((klingErr as MediaProviderError).message).not.toContain(klingSk);
    expect((klingErr as MediaProviderError).message).toContain('[REDACTED]');

    // Kling poll() failed status also scrubs secrets
    const klingPollErr = new KlingAdapter({
      accessKey: klingAk,
      secretKey: klingSk,
      fetch: async (_input, init) => {
        if (init?.method === 'POST') {
          return jsonResponse({ code: 0, data: { task_id: 'kling_task_1', task_status: 'submitted' } });
        }
        const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
        const pollJwt = auth.replace(/^Bearer\s+/i, '');
        return jsonResponse({
          code: 0,
          data: {
            task_id: 'kling_task_1',
            task_status: 'failed',
            task_status_msg: `Task failed for ${klingAk} and ${pollJwt}`,
          },
        });
      },
    });
    const klingJob = await klingPollErr.submit({ kind: 'video', providerId: 'kling', prompt: 'Poll test' });
    const klingFailed = await klingPollErr.poll(klingJob.jobId);
    expect(klingFailed.status).toBe('failed');
    expect(klingFailed.error?.message).not.toContain(klingAk);
    expect(klingFailed.error?.message).not.toContain('eyJ');
    expect(klingFailed.error?.message).toContain('[REDACTED]');

    // 2. AntigravityNativeAdapter submitMcpProxy JSON-RPC error & result.isError scrub ANTIGRAVITY_MEDIA_MCP_TOKEN
    const agToken = 'ag_mcp_secret_token_99887766';
    const agRpcErr = new AntigravityNativeAdapter({
      mcpProxyUrl: 'http://127.0.0.1:49888/mcp',
      mcpProxyToken: agToken,
      fetch: async () =>
        jsonResponse({ jsonrpc: '2.0', id: '1', error: { code: -32000, message: `Bad token ${agToken}` } }),
    });
    let agErr1: unknown;
    try {
      await agRpcErr.submit({ kind: 'image', providerId: 'antigravity-native', prompt: 'RPC err' });
    } catch (err) {
      agErr1 = err;
    }
    expect(agErr1).toBeInstanceOf(MediaProviderError);
    expect((agErr1 as MediaProviderError).message).not.toContain(agToken);
    expect((agErr1 as MediaProviderError).message).toContain('[REDACTED]');

    const agToolErr = new AntigravityNativeAdapter({
      mcpProxyUrl: 'http://127.0.0.1:49888/mcp',
      mcpProxyToken: agToken,
      fetch: async () =>
        jsonResponse({
          jsonrpc: '2.0',
          id: '1',
          result: { isError: true, content: [{ type: 'text', text: `Denied for ${agToken}` }] },
        }),
    });
    let agErr2: unknown;
    try {
      await agToolErr.submit({ kind: 'image', providerId: 'antigravity-native', prompt: 'Tool err' });
    } catch (err) {
      agErr2 = err;
    }
    expect(agErr2).toBeInstanceOf(MediaProviderError);
    expect((agErr2 as MediaProviderError).message).not.toContain(agToken);
    expect((agErr2 as MediaProviderError).message).toContain('[REDACTED]');

    // 3. Async poll() failures across SeedanceArk, Runway, Fal, GoogleGenAI, OpenAICompatibleMedia
    const arkKey = 'ark_poll_raw_secret_99887766';
    const arkAdapter = new SeedanceArkAdapter({
      apiKey: arkKey,
      fetch: async () => jsonResponse({ status: 'failed', error: { message: `Ark err ${arkKey}` } }),
    });
    const arkRes = await arkAdapter.poll('job_ark_p', 'task_ark_p');
    expect(arkRes.status).toBe('failed');
    expect(arkRes.error?.message).not.toContain(arkKey);
    expect(arkRes.error?.message).toContain('[REDACTED]');

    const rwKey = 'rw_poll_secret_1122334455';
    const rwAdapter = new RunwayAdapter({
      apiKey: rwKey,
      fetch: async () => jsonResponse({ status: 'FAILED', failure: `Runway err ${rwKey}` }),
    });
    const rwRes = await rwAdapter.poll('job_rw_p', 'task_rw_p');
    expect(rwRes.status).toBe('failed');
    expect(rwRes.error?.message).not.toContain(rwKey);
    expect(rwRes.error?.message).toContain('[REDACTED]');

    const falKey = 'fal_poll_raw_secret_99887766';
    const falAdapter = new FalMediaAdapter({
      apiKey: falKey,
      fetch: async (_input, init) => {
        if (init?.method === 'POST') {
          return jsonResponse({
            request_id: 'fal_req_1',
            status_url: 'https://queue.fal.run/status/fal_req_1',
            response_url: 'https://queue.fal.run/resp/fal_req_1',
          });
        }
        return jsonResponse({ status: 'FAILED', error: `Fal err ${falKey}` });
      },
    });
    const falSubmitted = await falAdapter.submit({ kind: 'image', providerId: 'fal-media', prompt: 'Fal poll' });
    const falRes = await falAdapter.poll(falSubmitted.jobId);
    expect(falRes.status).toBe('failed');
    expect(falRes.error?.message).not.toContain(falKey);
    expect(falRes.error?.message).toContain('[REDACTED]');

    const googKey = 'goog_poll_secret_5544332211';
    const googAdapter = new GoogleGenAIAdapter({
      apiKey: googKey,
      fetch: async () =>
        jsonResponse({ done: true, error: { code: 500, message: `Veo err ${googKey}` } }),
    });
    const googRes = await googAdapter.poll('job_goog_p', 'operations/veo-op-1');
    expect(googRes.status).toBe('failed');
    expect(googRes.error?.message).not.toContain(googKey);
    expect(googRes.error?.message).toContain('[REDACTED]');

    const oaiKey = 'oai_poll_raw_secret_99887766';
    const oaiAdapter = new OpenAICompatibleMediaAdapter({
      apiKey: oaiKey,
      fetch: async () =>
        jsonResponse({ status: 'failed', error: { message: `OAI err ${oaiKey}` } }),
    });
    const oaiRes = await oaiAdapter.poll('job_oai_p', 'vid_task_1');
    expect(oaiRes.status).toBe('failed');
    expect(oaiRes.error?.message).not.toContain(oaiKey);
    expect(oaiRes.error?.message).toContain('[REDACTED]');
  });

  it('M6-T5 R2 regression [F-R2A04]: AntigravityNativeAdapter.submitEnvHook rejects non-object JSON stdout (null, [], 42) with MediaProviderError UPSTREAM_ERROR', async () => {
    for (const nonObjectStdout of ['null', '[]', '42']) {
      const adapter = new AntigravityNativeAdapter({
        imageCmd: 'fake-antigravity-hook',
        execFile: async () => ({ stdout: nonObjectStdout, stderr: '' }),
      });
      let caught: unknown;
      try {
        await adapter.submit({
          kind: 'image',
          providerId: 'antigravity-native',
          prompt: 'Non-object JSON check',
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(MediaProviderError);
      expect((caught as MediaProviderError).code).toBe('UPSTREAM_ERROR');
      expect((caught as MediaProviderError).message).toContain('non-object JSON payload');
    }
  });

  it('M6-T5 R3 regression [F-R3A01]: blocks HTTP 3xx redirect SSRF across FalMediaAdapter, OpenAICompatibleMediaAdapter, ElevenLabsAdapter, and enforces hop limits + cross-origin auth header stripping', async () => {
    let hitBlockedTarget = 0;
    const blockedServer = http.createServer((_req, res) => {
      hitBlockedTarget += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ request_id: 'ssrf_should_never_happen', status: 'IN_PROGRESS' }));
    });
    await new Promise<void>((resolve) => blockedServer.listen(0, '::1', () => resolve()));
    const blockedPort = (blockedServer.address() as { port: number }).port;

    let redirectTarget = `http://[::1]:${blockedPort}/internal/metadata`;
    const relayServer = http.createServer((_req, res) => {
      res.writeHead(307, { Location: redirectTarget });
      res.end();
    });
    await new Promise<void>((resolve) => relayServer.listen(0, '127.0.0.1', () => resolve()));
    const relayPort = (relayServer.address() as { port: number }).port;

    try {
      // 1. FalMediaAdapter must block 307 redirect escaping allowedHostSuffixes to [::1] before hitting target
      const fal = new FalMediaAdapter({
        apiKey: 'fal_redirect_test_key_123456',
        baseUrl: `http://127.0.0.1:${relayPort}`,
        allowLocalhostUrls: true,
      });
      let falErr: unknown;
      try {
        await fal.submit({
          projectId: 'p_r3',
          providerId: 'fal-media',
          kind: 'video',
          prompt: 'Redirect SSRF check',
        });
      } catch (err) {
        falErr = err;
      }
      expect(falErr).toBeInstanceOf(MediaProviderError);
      expect((falErr as MediaProviderError).code).toBe('VALIDATION_ERROR');
      expect(hitBlockedTarget).toBe(0);

      // 2. OpenAICompatibleMediaAdapter & ElevenLabsAdapter must block redirect to AWS IMDS 169.254.169.254
      redirectTarget = 'http://169.254.169.254/latest/meta-data/';
      const oai = new OpenAICompatibleMediaAdapter({
        apiKey: 'oai_redirect_test_key_123456',
        baseUrl: `http://127.0.0.1:${relayPort}`,
        allowLocalhostUrls: true,
      });
      await expect(
        oai.submit({
          projectId: 'p_r3',
          providerId: 'openai-compatible-media',
          kind: 'audio',
          prompt: 'TTS redirect check',
        })
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

      const el = new ElevenLabsAdapter({
        apiKey: 'el_redirect_test_key_123456',
        baseUrl: `http://127.0.0.1:${relayPort}`,
        allowLocalhostUrls: true,
      });
      await expect(
        el.submit({
          projectId: 'p_r3',
          providerId: 'elevenlabs',
          kind: 'audio',
          prompt: 'ElevenLabs redirect check',
        })
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

      // 3. file:// redirect scheme must be blocked before hitting anything
      redirectTarget = 'file:///etc/passwd';
      await expect(
        fal.submit({
          projectId: 'p_r3',
          providerId: 'fal-media',
          kind: 'image',
          prompt: 'File scheme redirect check',
        })
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(hitBlockedTarget).toBe(0);
    } finally {
      await new Promise<void>((resolve) => relayServer.close(() => resolve()));
      await new Promise<void>((resolve) => blockedServer.close(() => resolve()));
    }

    // 4. Safe cross-origin HTTPS redirect strips sensitive auth headers & converts 303 POST -> GET
    const observedCalls: Array<{ url: string; method: string; auth: string | null; xKey: string | null; accept: string | null }> = [];
    const crossOriginFetch: FetchLike = async (input, init) => {
      const u = typeof input === 'string' ? input : input.toString();
      const hdrs = new Headers(init?.headers);
      observedCalls.push({
        url: u,
        method: (init?.method ?? 'GET').toUpperCase(),
        auth: hdrs.get('authorization'),
        xKey: hdrs.get('x-api-key'),
        accept: hdrs.get('accept'),
      });
      if (u.startsWith('https://origin-a.example.com')) {
        return new Response(null, {
          status: 303,
          headers: { Location: 'https://origin-b.example.com/final' },
        });
      }
      return jsonResponse({ ok: true });
    };
    const res = await fetchWithTimeout(
      crossOriginFetch,
      'https://origin-a.example.com/start',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer super_secret_token_123456',
          'x-api-key': 'secret_api_key_987654',
          Accept: 'application/json',
        },
        body: JSON.stringify({ hello: 'world' }),
      },
      5000,
      'test-provider'
    );
    await res.text();
    expect(observedCalls).toHaveLength(2);
    expect(observedCalls[1]).toEqual({
      url: 'https://origin-b.example.com/final',
      method: 'GET',
      auth: null,
      xKey: null,
      accept: 'application/json',
    });

    // 5. Redirect hop cap (maxRedirects) & missing Location header rejected with VALIDATION_ERROR
    const loopFetch: FetchLike = async () =>
      new Response(null, { status: 302, headers: { Location: 'https://loop.example.com/next' } });
    await expect(
      fetchWithTimeout(loopFetch, 'https://loop.example.com/start', undefined, 5000, 'test-provider', {
        maxRedirects: 2,
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const missingLocFetch: FetchLike = async () => new Response(null, { status: 302 });
    await expect(
      fetchWithTimeout(missingLocFetch, 'https://noloc.example.com/start', undefined, 5000, 'test-provider')
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('M6-T5 R3 regression [F-R3A02]: fetchJsonChecked rejects non-object JSON (null, primitive, array) with MediaProviderError UPSTREAM_ERROR across all 7 remote adapters while preserving GenericHttpAdapter array JSONPath', async () => {
    for (const badBody of ['null', '42', '[]']) {
      const badResp: FetchLike = async () =>
        new Response(badBody, { status: 200, headers: { 'Content-Type': 'application/json' } });

      const cases: Array<[string, () => Promise<unknown>]> = [
        [
          'SeedanceArk.submit',
          () =>
            new SeedanceArkAdapter({ apiKey: 'k_123456', fetch: badResp }).submit({
              projectId: 'p',
              providerId: 'seedance-ark',
              kind: 'video',
              prompt: 'x',
              durationSec: 5,
            }),
        ],
        [
          'SeedanceArk.poll',
          () => new SeedanceArkAdapter({ apiKey: 'k_123456', fetch: badResp }).poll('job_1', 'task_1'),
        ],
        [
          'Kling.submit',
          () =>
            new KlingAdapter({ accessKey: 'ak_123456', secretKey: 'sk_123456', fetch: badResp }).submit({
              projectId: 'p',
              providerId: 'kling',
              kind: 'video',
              prompt: 'x',
            }),
        ],
        [
          'Kling.poll',
          () =>
            new KlingAdapter({ accessKey: 'ak_123456', secretKey: 'sk_123456', fetch: badResp }).poll(
              'job_1',
              'task_1'
            ),
        ],
        [
          'Runway.submit',
          () =>
            new RunwayAdapter({ apiKey: 'rw_123456', fetch: badResp }).submit({
              projectId: 'p',
              providerId: 'runway',
              kind: 'video',
              prompt: 'x',
            }),
        ],
        [
          'Runway.poll',
          () => new RunwayAdapter({ apiKey: 'rw_123456', fetch: badResp }).poll('job_1', 'task_1'),
        ],
        [
          'Fal.submit',
          () =>
            new FalMediaAdapter({ apiKey: 'f_123456', fetch: badResp }).submit({
              projectId: 'p',
              providerId: 'fal-media',
              kind: 'video',
              prompt: 'x',
            }),
        ],
        [
          'GoogleGenAI.submit',
          () =>
            new GoogleGenAIAdapter({ apiKey: 'g_123456', fetch: badResp }).submit({
              projectId: 'p',
              providerId: 'google-genai',
              kind: 'video',
              prompt: 'x',
            }),
        ],
        [
          'GoogleGenAI.poll',
          () =>
            new GoogleGenAIAdapter({ apiKey: 'g_123456', fetch: badResp }).poll(
              'job_1',
              'operations/op_1'
            ),
        ],
        [
          'OpenAI.submit',
          () =>
            new OpenAICompatibleMediaAdapter({ apiKey: 'o_123456', fetch: badResp }).submit({
              projectId: 'p',
              providerId: 'openai-compatible-media',
              kind: 'image',
              prompt: 'x',
            }),
        ],
        [
          'OpenAI.poll',
          () =>
            new OpenAICompatibleMediaAdapter({ apiKey: 'o_123456', fetch: badResp }).poll(
              'job_1',
              'vid_1'
            ),
        ],
        [
          'Antigravity.mcpProxy',
          () =>
            new AntigravityNativeAdapter({
              mcpProxyUrl: 'https://mcp.example.com/rpc',
              fetch: badResp,
            }).submit({
              projectId: 'p',
              providerId: 'antigravity-native',
              kind: 'image',
              prompt: 'x',
            }),
        ],
      ];

      for (const [label, fn] of cases) {
        let caught: unknown;
        try {
          await fn();
        } catch (err) {
          caught = err;
        }
        expect(caught, `${label} (${badBody}) should throw MediaProviderError`).toBeInstanceOf(
          MediaProviderError
        );
        expect((caught as MediaProviderError).code, `${label} (${badBody})`).toBe('UPSTREAM_ERROR');
      }
    }

    // GenericHttpAdapter: null is rejected with UPSTREAM_ERROR, while JSON array roots still work with $[0].url
    const genericNull = new GenericHttpAdapter({
      submitUrlTemplate: 'https://custom.example.com/gen',
      outputUrlPath: '$[0].url',
      fetch: async () => new Response('null', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    });
    await expect(
      genericNull.submit({ projectId: 'p', providerId: 'generic-http', kind: 'video', prompt: 'x' })
    ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });

    const genericArray = new GenericHttpAdapter({
      submitUrlTemplate: 'https://custom.example.com/gen',
      outputUrlPath: '$[0].url',
      fetch: async () =>
        jsonResponse([{ url: 'https://cdn.example.com/array-output.mp4' }]),
    });
    const arrayJob = await genericArray.submit({
      projectId: 'p',
      providerId: 'generic-http',
      kind: 'video',
      prompt: 'x',
    });
    expect(arrayJob.status).toBe('completed');
    expect(arrayJob.asset?.url).toBe('https://cdn.example.com/array-output.mp4');
  });

  it('M6-T5 R3 regression [F-R3A03]: KlingAdapter redacts raw KLING_ACCESS_KEY and KLING_SECRET_KEY on HTTP 4xx/5xx, invalid JSON, and network errors in submit() and poll()', async () => {
    const leakAk = 'kling_ak_raw_secret_987654321';
    const leakSk = 'kling_sk_raw_secret_112233445';

    for (const status of [401, 500]) {
      const kling = new KlingAdapter({
        accessKey: leakAk,
        secretKey: leakSk,
        fetch: async () =>
          new Response(`Invalid access_key ${leakAk} with secret ${leakSk}`, { status }),
      });
      for (const fn of [
        () =>
          kling.submit({
            projectId: 'p',
            providerId: 'kling',
            kind: 'video',
            prompt: 'Redaction check',
          }),
        () => kling.poll('job_1', 'task_1'),
      ]) {
        let caught: unknown;
        try {
          await fn();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(MediaProviderError);
        const msg = (caught as MediaProviderError).message;
        expect(msg).not.toContain(leakAk);
        expect(msg).not.toContain(leakSk);
        expect(msg).toContain('[REDACTED]');
      }
    }

    // Network failure echoing raw keys must also be redacted
    const klingNetErr = new KlingAdapter({
      accessKey: leakAk,
      secretKey: leakSk,
      fetch: async () => {
        throw new Error(`Socket failed for ${leakAk} / ${leakSk}`);
      },
    });
    let netCaught: unknown;
    try {
      await klingNetErr.submit({
        projectId: 'p',
        providerId: 'kling',
        kind: 'video',
        prompt: 'Network redaction check',
      });
    } catch (err) {
      netCaught = err;
    }
    expect(netCaught).toBeInstanceOf(MediaProviderError);
    expect((netCaught as MediaProviderError).message).not.toContain(leakAk);
    expect((netCaught as MediaProviderError).message).not.toContain(leakSk);
    expect((netCaught as MediaProviderError).message).toContain('[REDACTED]');
  });
});

