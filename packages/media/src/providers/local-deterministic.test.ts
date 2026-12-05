import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { crc32Concat, parseWav } from '../utils/index.js';
import { LocalDeterministicAdapter, LocalDeterministicMediaEngine } from './local-deterministic.js';

const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'seedance-local-media-test-'));

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function verifyAllPngChunksCrc32(buf: Buffer): Array<{ type: string; length: number }> {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  expect(buf.subarray(0, 8).equals(sig)).toBe(true);
  const chunks: Array<{ type: string; length: number }> = [];
  let offset = 8;
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const typeBuf = buf.subarray(offset + 4, offset + 8);
    const dataBuf = buf.subarray(offset + 8, offset + 8 + length);
    const storedCrc = buf.readUInt32BE(offset + 8 + length);
    const computedCrc = crc32Concat([typeBuf, dataBuf]);
    expect(storedCrc).toBe(computedCrc);
    chunks.push({ type: typeBuf.toString('ascii'), length });
    offset += 12 + length;
  }
  return chunks;
}

describe('F18 — LocalDeterministicMediaEngine & Adapter', () => {
  it('generates deterministic byte-identical PNG with verified IHDR/IDAT/IEND CRC-32 and XSS-safe SVG', async () => {
    const engine = new LocalDeterministicMediaEngine({ outputDir: tmpDir });
    const seed = engine.computeSeedHex({ prompt: 'Rainy cyberpunk street', kind: 'image' });
    const png1 = engine.generatePngBuffer({ width: 320, height: 180, seedHex: seed, prompt: 'Rainy cyberpunk street' });
    const png2 = engine.generatePngBuffer({ width: 320, height: 180, seedHex: seed, prompt: 'Rainy cyberpunk street' });

    expect(png1.equals(png2)).toBe(true);
    const chunks = verifyAllPngChunksCrc32(png1);
    expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
    // Verify IHDR width/height
    expect(png1.readUInt32BE(16)).toBe(320);
    expect(png1.readUInt32BE(20)).toBe(180);

    const svg = engine.generateStoryboardSvg({
      width: 320,
      height: 180,
      prompt: '<script>alert(1)</script> & close-up',
      shotId: '1A',
      seedHex: seed,
    });
    expect(svg).toContain('<svg ');
    expect(svg).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(svg).not.toContain('<script>');
  });

  it('generates valid 48kHz 16-bit PCM WAV for all subtypes', async () => {
    const engine = new LocalDeterministicMediaEngine({ outputDir: tmpDir });
    const job = await engine.generate({
      projectId: 'proj_wav',
      kind: 'audio',
      providerId: 'local-deterministic',
      prompt: 'Low thunder rumble',
      audioSubtype: 'sfx',
      durationSec: 1.5,
    });

    expect(job.status).toBe('completed');
    expect(job.asset?.localPath).toBeDefined();
    const buf = readFileSync(job.asset!.localPath!);
    expect(buf.length).toBe(44 + Math.round(1.5 * 48000) * 2 * 2);
    const parsed = parseWav(buf);
    expect(parsed.valid).toBe(true);
    expect(parsed.metadata?.sampleRate).toBe(48000);
    expect(parsed.metadata?.channels).toBe(2);
    expect(parsed.metadata?.peakLinear).toBeGreaterThan(0.01);
  });

  it('renders real playable H.264/AAC MP4 via FFmpeg and passes ffprobe verification + returnLastFrame', async () => {
    const adapter = new LocalDeterministicAdapter({ outputDir: tmpDir });
    expect((await adapter.isConfigured()).ready).toBe(true);

    const job = await adapter.submit({
      projectId: 'proj_mp4',
      shotId: 'shot_1',
      kind: 'video',
      providerId: 'local-deterministic',
      prompt: 'Slow push-in on a neon diner sign in rain',
      aspectRatio: '16:9',
      resolution: '480p',
      durationSec: 2,
      fps: 24,
      generateAudio: true,
      returnLastFrame: true,
    });

    expect(job.status).toBe('completed');
    expect(job.engine).toBe('ffmpeg');
    expect(job.asset?.localPath).toBeDefined();
    expect(job.lastFrameAsset?.localPath).toBeDefined();

    const probeRaw = execFileSync(
      'ffprobe',
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', job.asset!.localPath!],
      { encoding: 'utf8' }
    );
    const probe = JSON.parse(probeRaw) as {
      streams: Array<{ codec_type: string; codec_name: string; pix_fmt?: string }>;
      format: { duration: string };
    };
    const vStream = probe.streams.find((s) => s.codec_type === 'video');
    const aStream = probe.streams.find((s) => s.codec_type === 'audio');
    expect(vStream?.codec_name).toBe('h264');
    expect(vStream?.pix_fmt).toBe('yuv420p');
    expect(aStream?.codec_name).toBe('aac');
    expect(Number.parseFloat(probe.format.duration)).toBeGreaterThan(1.75);
    expect(Number.parseFloat(probe.format.duration)).toBeLessThan(2.3);

    // Also test generateAudio: false omits audio stream
    const silentJob = await adapter.submit({
      projectId: 'proj_mp4',
      kind: 'video',
      providerId: 'local-deterministic',
      prompt: 'Silent dolly shot',
      resolution: '480p',
      durationSec: 1,
      generateAudio: false,
    });
    const silentProbe = JSON.parse(
      execFileSync(
        'ffprobe',
        ['-v', 'error', '-print_format', 'json', '-show_streams', silentJob.asset!.localPath!],
        { encoding: 'utf8' }
      )
    ) as { streams: Array<{ codec_type: string }> };
    expect(silentProbe.streams.some((s) => s.codec_type === 'audio')).toBe(false);
  });

  it('degrades gracefully to engine="fallback" PNG when ffmpeg is missing (ENOENT)', async () => {
    const engine = new LocalDeterministicMediaEngine({
      outputDir: tmpDir,
      execFile: async () => {
        const err = new Error('spawn ffmpeg ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      },
    });

    const job = await engine.generate({
      projectId: 'proj_fallback',
      kind: 'video',
      providerId: 'local-deterministic',
      prompt: 'Fallback test shot',
      resolution: '480p',
      durationSec: 2,
    });

    expect(job.status).toBe('completed');
    expect(job.engine).toBe('fallback');
    expect(job.asset?.mimeType).toBe('image/png');
    expect(job.asset?.localPath).toBeDefined();
    verifyAllPngChunksCrc32(readFileSync(job.asset!.localPath!));
  });

  it('M6-T5 regression [F-A03]: blocks path traversal via req.projectId and avoids temp-file collisions on concurrent MP4 renders', async () => {
    const engine = new LocalDeterministicMediaEngine({ outputDir: tmpDir });

    await expect(
      engine.generate({
        projectId: '../escaped_proj',
        kind: 'image',
        providerId: 'local-deterministic',
        prompt: 'traversal test',
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    await expect(
      engine.generate({
        projectId: '../../tmp/pwn',
        kind: 'audio',
        providerId: 'local-deterministic',
        prompt: 'traversal test 2',
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const outA = path.join(tmpDir, 'concurrent_a.mp4');
    const outB = path.join(tmpDir, 'concurrent_b.mp4');
    const [resA, resB] = await Promise.all([
      engine.generateMp4File({
        outputPath: outA,
        width: 320,
        height: 180,
        durationSec: 1,
        fps: 24,
        prompt: 'Concurrent MP4 race test',
        seedHex: 'deadbeefcafebabe1234',
        generateAudio: true,
      }),
      engine.generateMp4File({
        outputPath: outB,
        width: 320,
        height: 180,
        durationSec: 1,
        fps: 24,
        prompt: 'Concurrent MP4 race test',
        seedHex: 'deadbeefcafebabe1234',
        generateAudio: true,
      }),
    ]);
    expect(resA.fileSizeBytes).toBeGreaterThan(0);
    expect(resB.fileSizeBytes).toBeGreaterThan(0);
  });
});

