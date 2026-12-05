import { createHash } from 'node:crypto';
import { mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  generateId,
  type AudioSubtype,
  type MediaGenerationRequest,
  type MediaJob,
  type MediaKind,
  type MediaProviderCapabilities,
} from '@seedance/core';
import {
  encodeStoryboardPng,
  generateStoryboardSvg,
  synthesizeAudioStemWav,
} from '../utils/index.js';
import {
  buildMediaJob,
  defaultExecFile,
  makeAssetRecord,
  resolveDimensions,
} from './http-utils.js';
import {
  MediaProviderError,
  type ExecFileLike,
  type MediaProviderAdapter,
  type ProviderValidationResult,
} from './types.js';

export interface LocalFFmpegProbe {
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  ffmpegVersion?: string;
}

export interface LocalVideoResult {
  engine: 'ffmpeg' | 'fallback';
  localPath: string;
  mimeType: string;
  width: number;
  height: number;
  durationSec: number;
  fps: number;
  hasAudio: boolean;
  fileSizeBytes: number;
  lastFramePath?: string;
  fallbackReason?: string;
  ffprobeSummary?: {
    videoCodec?: string;
    pixelFormat?: string;
    audioCodec?: string;
    durationSec?: number;
  };
}

export interface LocalDeterministicEngineOptions {
  outputDir?: string;
  assetBaseUrl?: string;
  ffmpegPath?: string;
  ffprobePath?: string;
  execFile?: ExecFileLike;
  now?: () => Date;
}

export class LocalDeterministicMediaEngine {
  private readonly outputDir: string;
  private readonly assetBaseUrl?: string;
  private readonly ffmpegPath: string;
  private readonly ffprobePath: string;
  private readonly execFile: ExecFileLike;
  private readonly now: () => Date;
  private cachedProbe?: LocalFFmpegProbe;

  constructor(options?: LocalDeterministicEngineOptions) {
    this.outputDir = options?.outputDir ?? path.join(os.tmpdir(), 'seedance-local-media');
    this.assetBaseUrl = options?.assetBaseUrl;
    this.ffmpegPath = options?.ffmpegPath ?? 'ffmpeg';
    this.ffprobePath = options?.ffprobePath ?? 'ffprobe';
    this.execFile = options?.execFile ?? defaultExecFile;
    this.now = options?.now ?? (() => new Date());
  }

  public computeSeedHex(req: Partial<MediaGenerationRequest>): string {
    const normalized = JSON.stringify({
      prompt: req.prompt ?? '',
      kind: req.kind ?? 'video',
      modelId: req.modelId ?? 'local-deterministic',
      aspectRatio: req.aspectRatio ?? '16:9',
      resolution: req.resolution ?? '720p',
      durationSec: req.durationSec ?? 4,
      audioSubtype: req.audioSubtype ?? 'dialogue_tts',
      seed: req.seed ?? 0,
    });
    return createHash('sha256').update(normalized).digest('hex');
  }

  public async probeFFmpeg(): Promise<LocalFFmpegProbe> {
    if (this.cachedProbe) {
      return this.cachedProbe;
    }

    let ffmpegAvailable = false;
    let ffprobeAvailable = false;
    let ffmpegVersion: string | undefined;

    try {
      const res = await this.execFile(this.ffmpegPath, ['-version'], { timeout: 5000 });
      ffmpegAvailable = true;
      const firstLine = res.stdout.split(/\r?\n/)[0]?.trim();
      if (firstLine) {
        ffmpegVersion = firstLine;
      }
    } catch {
      ffmpegAvailable = false;
    }

    try {
      await this.execFile(this.ffprobePath, ['-version'], { timeout: 5000 });
      ffprobeAvailable = true;
    } catch {
      ffprobeAvailable = false;
    }

    this.cachedProbe = { ffmpegAvailable, ffprobeAvailable, ffmpegVersion };
    return this.cachedProbe;
  }

  public generatePngBuffer(options: {
    width: number;
    height: number;
    seedHex: string;
    prompt: string;
    aspectRatio?: string;
  }): Buffer {
    return encodeStoryboardPng(options);
  }

  public generateStoryboardSvg(options: {
    width: number;
    height: number;
    prompt: string;
    shotId?: string;
    aspectRatio?: string;
    seedHex: string;
    cameraNote?: string;
  }): string {
    return generateStoryboardSvg(options);
  }

  public generateWavBuffer(options: {
    durationSec: number;
    sampleRate?: 48000 | 44100;
    channels?: 1 | 2;
    subtype?: AudioSubtype;
    seedHex: string;
  }): Buffer {
    return synthesizeAudioStemWav({
      durationSec: options.durationSec,
      sampleRate: options.sampleRate ?? 48000,
      channels: options.channels ?? 2,
      subtype: options.subtype ?? 'dialogue_tts',
      seedKey: options.seedHex,
    });
  }

  public async generateMp4File(options: {
    outputPath: string;
    width: number;
    height: number;
    fps?: number;
    durationSec: number;
    generateAudio?: boolean;
    prompt: string;
    seedHex: string;
    shotId?: string;
    aspectRatio?: string;
    saveLastFramePath?: string;
  }): Promise<LocalVideoResult> {
    const width = Math.max(2, Math.round(options.width) & ~1);
    const height = Math.max(2, Math.round(options.height) & ~1);
    const fps = options.fps && options.fps > 0 ? Math.round(options.fps) : 24;
    const rawDuration = options.durationSec > 0 ? options.durationSec : 4;
    const durationSec = Math.max(0.25, Math.min(60, rawDuration));
    const withAudio = options.generateAudio !== false;

    const dir = path.dirname(options.outputPath);
    await mkdir(dir, { recursive: true });

    const pngBuf = this.generatePngBuffer({
      width,
      height,
      seedHex: options.seedHex,
      prompt: options.prompt,
      aspectRatio: options.aspectRatio,
    });

    if (options.saveLastFramePath) {
      await mkdir(path.dirname(options.saveLastFramePath), { recursive: true });
      await writeFile(options.saveLastFramePath, pngBuf);
    }

    const probe = await this.probeFFmpeg();
    if (!probe.ffmpegAvailable) {
      const fallbackPath = options.outputPath.replace(/\.mp4$/i, '') + '_fallback.png';
      await writeFile(fallbackPath, pngBuf);
      return {
        engine: 'fallback',
        localPath: fallbackPath,
        mimeType: 'image/png',
        width,
        height,
        durationSec,
        fps,
        hasAudio: false,
        fileSizeBytes: pngBuf.length,
        lastFramePath: options.saveLastFramePath,
        fallbackReason: 'ffmpeg binary not available on PATH',
      };
    }

    const tmpBase = path.join(
      dir,
      `.tmp_${options.seedHex.slice(0, 12)}_${Date.now()}_${generateId('tmp')}`
    );
    const tmpPng = `${tmpBase}.png`;
    const tmpWav = `${tmpBase}.wav`;

    try {
      await writeFile(tmpPng, pngBuf);
      const args: string[] = [
        '-y',
        '-loop',
        '1',
        '-framerate',
        String(fps),
        '-t',
        durationSec.toFixed(3),
        '-i',
        tmpPng,
      ];

      if (withAudio) {
        const wavBuf = this.generateWavBuffer({
          durationSec,
          sampleRate: 48000,
          channels: 2,
          subtype: 'mixdown',
          seedHex: options.seedHex,
        });
        await writeFile(tmpWav, wavBuf);
        args.push('-i', tmpWav);
      }

      args.push(
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-tune',
        'stillimage',
        '-pix_fmt',
        'yuv420p',
        '-r',
        String(fps),
        '-movflags',
        '+faststart'
      );

      if (withAudio) {
        args.push('-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2', '-shortest');
      } else {
        args.push('-an');
      }

      args.push(options.outputPath);

      await this.execFile(this.ffmpegPath, args, { timeout: 60_000 });

      const st = await stat(options.outputPath);
      let ffprobeSummary: LocalVideoResult['ffprobeSummary'];
      let verifiedHasAudio = withAudio;
      let verifiedDuration = durationSec;

      if (probe.ffprobeAvailable) {
        try {
          const probeRes = await this.execFile(
            this.ffprobePath,
            [
              '-v',
              'error',
              '-print_format',
              'json',
              '-show_format',
              '-show_streams',
              options.outputPath,
            ],
            { timeout: 10_000 }
          );
          const parsed = JSON.parse(probeRes.stdout) as {
            streams?: Array<{ codec_type?: string; codec_name?: string; pix_fmt?: string }>;
            format?: { duration?: string };
          };
          const vStream = parsed.streams?.find((s) => s.codec_type === 'video');
          const aStream = parsed.streams?.find((s) => s.codec_type === 'audio');
          verifiedHasAudio = Boolean(aStream);
          if (parsed.format?.duration) {
            const d = Number.parseFloat(parsed.format.duration);
            if (Number.isFinite(d) && d > 0) verifiedDuration = d;
          }
          ffprobeSummary = {
            videoCodec: vStream?.codec_name,
            pixelFormat: vStream?.pix_fmt,
            audioCodec: aStream?.codec_name,
            durationSec: verifiedDuration,
          };
        } catch {
          // Keep ffmpeg success if ffprobe fails unexpectedly
        }
      }

      return {
        engine: 'ffmpeg',
        localPath: options.outputPath,
        mimeType: 'video/mp4',
        width,
        height,
        durationSec: verifiedDuration,
        fps,
        hasAudio: verifiedHasAudio,
        fileSizeBytes: st.size,
        lastFramePath: options.saveLastFramePath,
        ffprobeSummary,
      };
    } catch (err) {
      const fallbackPath = options.outputPath.replace(/\.mp4$/i, '') + '_fallback.png';
      await writeFile(fallbackPath, pngBuf);
      return {
        engine: 'fallback',
        localPath: fallbackPath,
        mimeType: 'image/png',
        width,
        height,
        durationSec,
        fps,
        hasAudio: false,
        fileSizeBytes: pngBuf.length,
        lastFramePath: options.saveLastFramePath,
        fallbackReason: err instanceof Error ? err.message : 'ffmpeg render failed',
      };
    } finally {
      await unlink(tmpPng).catch(() => undefined);
      await unlink(tmpWav).catch(() => undefined);
    }
  }

  public async generate(req: MediaGenerationRequest): Promise<MediaJob> {
    const jobId = generateId('job');
    const nowIso = this.now().toISOString();
    const seedHex = this.computeSeedHex(req);
    const modelId = req.modelId ?? 'local-deterministic-v1';
    const { width, height } = resolveDimensions(req.aspectRatio, req.resolution ?? '720p');
    const rawProjectId = req.projectId ?? 'default';
    if (
      rawProjectId.trim().length === 0 ||
      rawProjectId.includes('\0') ||
      rawProjectId.includes('/') ||
      rawProjectId.includes('\\') ||
      rawProjectId.includes('..') ||
      rawProjectId === '.' ||
      !/^[a-zA-Z0-9._-]+$/.test(rawProjectId)
    ) {
      throw new MediaProviderError(
        'VALIDATION_ERROR',
        `Invalid projectId "${rawProjectId}": path traversal or separator characters are forbidden`,
        { providerId: 'local-deterministic' }
      );
    }
    const resolvedRoot = path.resolve(this.outputDir);
    const targetDir = path.resolve(resolvedRoot, rawProjectId);
    const relTarget = path.relative(resolvedRoot, targetDir);
    if (!relTarget || relTarget.startsWith('..') || path.isAbsolute(relTarget)) {
      throw new MediaProviderError(
        'VALIDATION_ERROR',
        `Invalid projectId "${rawProjectId}": resolved output directory escapes outputDir`,
        { providerId: 'local-deterministic' }
      );
    }
    await mkdir(targetDir, { recursive: true });

    const makeUrl = (filename: string, localPath: string): string =>
      this.assetBaseUrl
        ? `${this.assetBaseUrl.replace(/\/$/, '')}/${encodeURIComponent(filename)}`
        : `file://${localPath}`;

    if (req.kind === 'image') {
      const wantsSvg = req.providerOptions?.format === 'svg';
      const svg = this.generateStoryboardSvg({
        width,
        height,
        prompt: req.prompt,
        shotId: req.shotId,
        aspectRatio: req.aspectRatio,
        seedHex,
      });

      if (wantsSvg) {
        const filename = `${jobId}_${seedHex.slice(0, 8)}.svg`;
        const localPath = path.join(targetDir, filename);
        const svgBuf = Buffer.from(svg, 'utf8');
        await writeFile(localPath, svgBuf);
        const asset = makeAssetRecord({
          req,
          kind: 'image',
          mimeType: 'image/svg+xml',
          filename,
          url: makeUrl(filename, localPath),
          localPath,
          width,
          height,
          fileSizeBytes: svgBuf.length,
          providerId: 'local-deterministic',
          modelId,
          sourceType: 'local-deterministic',
          createdAt: nowIso,
          metadata: { seedHex, storyboardSvg: svg },
        });
        return buildMediaJob({
          jobId,
          projectId: req.projectId,
          shotId: req.shotId,
          providerId: 'local-deterministic',
          modelId,
          kind: 'image',
          status: 'completed',
          progress: 100,
          createdAt: nowIso,
          updatedAt: nowIso,
          engine: 'fallback',
          asset,
        });
      }

      const pngBuf = this.generatePngBuffer({
        width,
        height,
        seedHex,
        prompt: req.prompt,
        aspectRatio: req.aspectRatio,
      });
      const filename = `${jobId}_${seedHex.slice(0, 8)}.png`;
      const localPath = path.join(targetDir, filename);
      await writeFile(localPath, pngBuf);

      const asset = makeAssetRecord({
        req,
        kind: 'image',
        mimeType: 'image/png',
        filename,
        url: makeUrl(filename, localPath),
        localPath,
        width,
        height,
        fileSizeBytes: pngBuf.length,
        providerId: 'local-deterministic',
        modelId,
        sourceType: 'local-deterministic',
        createdAt: nowIso,
        metadata: { seedHex, storyboardSvg: svg },
      });

      return buildMediaJob({
        jobId,
        projectId: req.projectId,
        shotId: req.shotId,
        providerId: 'local-deterministic',
        modelId,
        kind: 'image',
        status: 'completed',
        progress: 100,
        createdAt: nowIso,
        updatedAt: nowIso,
        engine: 'fallback',
        asset,
      });
    }

    if (req.kind === 'audio') {
      const durationSec = req.durationSec && req.durationSec > 0 ? req.durationSec : 3;
      const subtype = req.audioSubtype ?? 'dialogue_tts';
      const channels: 1 | 2 = req.providerOptions?.channels === 1 ? 1 : 2;
      const sampleRate: 48000 | 44100 = req.providerOptions?.sampleRate === 44100 ? 44100 : 48000;
      const wavBuf = this.generateWavBuffer({
        durationSec,
        sampleRate,
        channels,
        subtype,
        seedHex,
      });
      const filename = `${jobId}_${subtype}_${seedHex.slice(0, 8)}.wav`;
      const localPath = path.join(targetDir, filename);
      await writeFile(localPath, wavBuf);

      const asset = makeAssetRecord({
        req,
        kind: 'audio',
        mimeType: 'audio/wav',
        filename,
        url: makeUrl(filename, localPath),
        localPath,
        durationSec,
        sampleRate,
        channels,
        hasAudio: true,
        fileSizeBytes: wavBuf.length,
        providerId: 'local-deterministic',
        modelId,
        sourceType: subtype,
        createdAt: nowIso,
        metadata: { seedHex, audioSubtype: subtype },
      });

      return buildMediaJob({
        jobId,
        projectId: req.projectId,
        shotId: req.shotId,
        providerId: 'local-deterministic',
        modelId,
        kind: 'audio',
        status: 'completed',
        progress: 100,
        createdAt: nowIso,
        updatedAt: nowIso,
        engine: 'fallback',
        asset,
      });
    }

    // Video generation
    const durationSec = req.durationSec && req.durationSec > 0 ? req.durationSec : 4;
    const filename = `${jobId}_${seedHex.slice(0, 8)}.mp4`;
    const outputPath = path.join(targetDir, filename);
    const lastFrameFilename = `${jobId}_${seedHex.slice(0, 8)}_last_frame.png`;
    const lastFramePath = req.returnLastFrame
      ? path.join(targetDir, lastFrameFilename)
      : undefined;

    const videoRes = await this.generateMp4File({
      outputPath,
      width,
      height,
      fps: req.fps ?? 24,
      durationSec,
      generateAudio: req.generateAudio ?? true,
      prompt: req.prompt,
      seedHex,
      shotId: req.shotId,
      aspectRatio: req.aspectRatio,
      saveLastFramePath: lastFramePath,
    });

    const actualFilename = path.basename(videoRes.localPath);
    const asset = makeAssetRecord({
      req,
      kind: videoRes.engine === 'ffmpeg' ? 'video' : 'image',
      mimeType: videoRes.mimeType,
      filename: actualFilename,
      url: makeUrl(actualFilename, videoRes.localPath),
      localPath: videoRes.localPath,
      width: videoRes.width,
      height: videoRes.height,
      durationSec: videoRes.durationSec,
      fps: videoRes.fps,
      hasAudio: videoRes.hasAudio,
      channels: videoRes.hasAudio ? 2 : undefined,
      sampleRate: videoRes.hasAudio ? 48000 : undefined,
      fileSizeBytes: videoRes.fileSizeBytes,
      providerId: 'local-deterministic',
      modelId,
      sourceType: videoRes.engine === 'ffmpeg' ? 'local-ffmpeg' : 'local-fallback-png',
      createdAt: nowIso,
      metadata: {
        seedHex,
        fallbackReason: videoRes.fallbackReason,
        ffprobeSummary: videoRes.ffprobeSummary,
      },
    });

    let lastFrameAsset;
    if (videoRes.lastFramePath) {
      const st = await stat(videoRes.lastFramePath);
      lastFrameAsset = makeAssetRecord({
        req,
        kind: 'image',
        mimeType: 'image/png',
        filename: lastFrameFilename,
        url: makeUrl(lastFrameFilename, videoRes.lastFramePath),
        localPath: videoRes.lastFramePath,
        width: videoRes.width,
        height: videoRes.height,
        fileSizeBytes: st.size,
        providerId: 'local-deterministic',
        modelId,
        sourceType: 'last_frame',
        createdAt: nowIso,
      });
    }

    return buildMediaJob({
      jobId,
      projectId: req.projectId,
      shotId: req.shotId,
      providerId: 'local-deterministic',
      modelId,
      kind: 'video',
      status: 'completed',
      progress: 100,
      createdAt: nowIso,
      updatedAt: nowIso,
      engine: videoRes.engine,
      asset,
      lastFrameAsset,
    });
  }
}

export class LocalDeterministicAdapter implements MediaProviderAdapter {
  public readonly id = 'local-deterministic';
  public readonly displayName = 'Local Deterministic Synth (Offline Zero-Key)';
  public readonly supportedKinds: MediaKind[] = ['image', 'video', 'audio'];
  public readonly capabilities: MediaProviderCapabilities = {
    supportsReferences: true,
    maxReferenceImages: 50,
    maxReferenceVideos: 10,
    maxReferenceAudios: 10,
    supportedDurationsSec: { min: 0.25, max: 60 },
    supportedResolutions: ['480p', '720p', '1080p', '4k'],
    supportsNativeAudio: true,
    supportsAsyncPolling: false,
    requiresApiKey: false,
  };

  private readonly engine: LocalDeterministicMediaEngine;
  private readonly jobs = new Map<string, MediaJob>();

  constructor(options?: LocalDeterministicEngineOptions | LocalDeterministicMediaEngine) {
    this.engine =
      options instanceof LocalDeterministicMediaEngine
        ? options
        : new LocalDeterministicMediaEngine(options);
  }

  public getEngine(): LocalDeterministicMediaEngine {
    return this.engine;
  }

  public async isConfigured(): Promise<{ ready: boolean; reason?: string }> {
    return { ready: true };
  }

  public validateRequest(req: MediaGenerationRequest): ProviderValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    if (!req.prompt.trim()) {
      errors.push('Prompt must be non-empty');
    }
    if (req.durationSec !== undefined && req.durationSec > 60) {
      warnings.push('Local deterministic engine clamps duration to 60 seconds');
    }
    return { valid: errors.length === 0, errors, warnings };
  }

  public async submit(req: MediaGenerationRequest): Promise<MediaJob> {
    const job = await this.engine.generate(req);
    this.jobs.set(job.jobId, job);
    return job;
  }

  public async poll(jobId: string): Promise<MediaJob> {
    const existing = this.jobs.get(jobId);
    if (!existing) {
      throw new MediaProviderError('NOT_FOUND', `Local deterministic job not found: ${jobId}`, {
        providerId: this.id,
      });
    }
    return existing;
  }
}
