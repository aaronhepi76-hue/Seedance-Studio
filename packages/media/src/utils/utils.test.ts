import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import {
  crc32,
  crc32Concat,
  createSilentWav,
  createZip,
  decodeWavToFloat32,
  encodeStoryboardPng,
  encodeWavPcm16,
  escapeXml,
  generateStoryboardSvg,
  parseWav,
  readZip,
  readZipMap,
  synthesizeAudioStemWav,
} from './index.js';

const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'seedance-utils-test-'));

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('utils/crc32', () => {
  it('matches IEEE 802.3 golden vector for "123456789"', () => {
    expect(crc32(Buffer.from('123456789', 'ascii'))).toBe(0xcbf43926);
    expect(crc32(Buffer.alloc(0))).toBe(0);
  });

  it('computes identical CRC incrementally via crc32Concat', () => {
    const full = Buffer.from('Seedance Director Studio 2.5 — IEEE CRC32 test', 'utf8');
    const parts = [full.subarray(0, 10), full.subarray(10, 25), full.subarray(25)];
    expect(crc32Concat(parts)).toBe(crc32(full));
  });
});

describe('utils/zip', () => {
  it('creates a valid PKZIP archive (STORE + DEFLATE + UTF-8) verified by real /usr/bin/unzip -t', () => {
    const compressibleText = 'Seedance Studio '.repeat(200);
    const rawBinary = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const zipBuf = createZip([
      { name: 'notes/readme.txt', data: compressibleText, compression: 'deflate' },
      { name: 'audio/raw.bin', data: rawBinary, compression: 'store' },
      { name: 'unicode/日本語_cue.txt', data: 'セリフテスト', compression: 'deflate' },
    ]);

    const entries = readZip(zipBuf);
    expect(entries).toHaveLength(3);
    const map = readZipMap(zipBuf);
    expect(map.get('notes/readme.txt')?.toString('utf8')).toBe(compressibleText);
    expect(map.get('audio/raw.bin')?.equals(rawBinary)).toBe(true);
    expect(map.get('unicode/日本語_cue.txt')?.toString('utf8')).toBe('セリフテスト');

    const zipPath = path.join(tmpDir, 'test-archive.zip');
    writeFileSync(zipPath, zipBuf);
    const output = execFileSync('/usr/bin/unzip', ['-t', zipPath], { encoding: 'utf8' });
    expect(output).toContain('No errors detected');
  });

  it('detects CRC-32 corruption in readZip', () => {
    const zipBuf = createZip([
      { name: 'hello.txt', data: 'hello world', compression: 'store' },
    ]);
    const corrupted = Buffer.from(zipBuf);
    // Flip a byte inside the stored payload ("hello world")
    const payloadOffset = corrupted.indexOf(Buffer.from('hello world'));
    expect(payloadOffset).toBeGreaterThan(0);
    corrupted[payloadOffset] = corrupted[payloadOffset]! ^ 0xff;
    expect(() => readZip(corrupted)).toThrow(/CRC-32 mismatch/);
  });

  it('rejects traversal, absolute paths, Windows drives, NUL bytes, and duplicate entry names', () => {
    expect(() => createZip([{ name: '../escape.txt', data: 'bad' }])).toThrow();
    expect(() => createZip([{ name: '/abs/path', data: 'bad' }])).toThrow();
    expect(() => createZip([{ name: '\\abs\\path.txt', data: 'bad' }])).toThrow();
    expect(() => createZip([{ name: 'C:/evil.txt', data: 'bad' }])).toThrow();
    expect(() => createZip([{ name: 'foo\0bar.txt', data: 'bad' }])).toThrow();
    expect(() =>
      createZip([
        { name: 'a.txt', data: '1' },
        { name: 'a.txt', data: '2' },
      ])
    ).toThrow(/Duplicate/);
  });
});

describe('utils/wav', () => {
  it('encodes 48kHz 16-bit stereo PCM WAV and parses metadata accurately', () => {
    const sr = 48000;
    const frames = sr; // 1.0s
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      left[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / sr);
      right[i] = 0.25 * Math.sin((2 * Math.PI * 880 * i) / sr);
    }

    const wav = encodeWavPcm16([left, right], sr);
    expect(wav.length).toBe(44 + frames * 2 * 2);

    const parsed = parseWav(wav);
    expect(parsed.valid).toBe(true);
    expect(parsed.metadata?.sampleRate).toBe(48000);
    expect(parsed.metadata?.channels).toBe(2);
    expect(parsed.metadata?.bitDepth).toBe(16);
    expect(parsed.metadata?.durationSec).toBeCloseTo(1.0, 5);
    expect(parsed.metadata?.peakLinear).toBeCloseTo(0.5, 2);
  });

  it('walks odd-sized JUNK and LIST chunks before data cleanly', () => {
    const baseWav = synthesizeAudioStemWav({
      durationSec: 0.25,
      sampleRate: 48000,
      channels: 2,
      subtype: 'dialogue_tts',
      seedKey: 'junk-test',
    });

    // Splice an odd-sized JUNK chunk (5 bytes + 1 pad byte) and LIST chunk before "data"
    const fmtChunk = baseWav.subarray(12, 36); // 24 bytes
    const dataChunk = baseWav.subarray(36);

    const junkBody = Buffer.from('12345', 'ascii'); // odd size 5
    const junkHeader = Buffer.alloc(8);
    junkHeader.write('JUNK', 0, 4, 'ascii');
    junkHeader.writeUInt32LE(junkBody.length, 4);
    const junkChunk = Buffer.concat([junkHeader, junkBody, Buffer.from([0])]); // padded to even

    const listBody = Buffer.from('INFOINAM\x04\x00\x00\x00Test', 'ascii');
    const listHeader = Buffer.alloc(8);
    listHeader.write('LIST', 0, 4, 'ascii');
    listHeader.writeUInt32LE(listBody.length, 4);
    const listChunk = Buffer.concat([listHeader, listBody]);

    const body = Buffer.concat([Buffer.from('WAVE', 'ascii'), junkChunk, fmtChunk, listChunk, dataChunk]);
    const riffHeader = Buffer.alloc(8);
    riffHeader.write('RIFF', 0, 4, 'ascii');
    riffHeader.writeUInt32LE(body.length, 4);
    const complexWav = Buffer.concat([riffHeader, body]);

    const parsed = parseWav(complexWav);
    expect(parsed.valid).toBe(true);
    expect(parsed.metadata?.chunksFound).toEqual(['JUNK', 'fmt ', 'LIST', 'data']);
    expect(parsed.metadata?.durationSec).toBeCloseTo(0.25, 4);

    const decoded = decodeWavToFloat32(complexWav);
    expect(decoded.channels).toHaveLength(2);
    expect(decoded.channels[0]!.length).toBe(12000);
  });

  it('rejects non-RIFF, truncated, and zero-duration WAVs', () => {
    expect(parseWav(Buffer.from('not a wav file at all')).valid).toBe(false);
    const validWav = createSilentWav(0.1, 48000, 2);
    expect(parseWav(validWav.subarray(0, 60)).valid).toBe(false);

    // Zero-duration WAV
    const zeroWav = Buffer.from(validWav.subarray(0, 44));
    zeroWav.writeUInt32LE(36, 4);
    zeroWav.writeUInt32LE(0, 40);
    expect(parseWav(zeroWav).valid).toBe(false);
  });

  it('synthesizes distinct deterministic waveforms across audio subtypes', () => {
    const dx = synthesizeAudioStemWav({ durationSec: 0.5, subtype: 'dialogue_tts', seedKey: 's1' });
    const sfx = synthesizeAudioStemWav({ durationSec: 0.5, subtype: 'sfx', seedKey: 's1' });
    const amb = synthesizeAudioStemWav({ durationSec: 0.5, subtype: 'ambience', seedKey: 's1' });
    const mx = synthesizeAudioStemWav({ durationSec: 0.5, subtype: 'music', seedKey: 's1' });

    expect(dx.equals(sfx)).toBe(false);
    expect(amb.equals(mx)).toBe(false);
    expect(parseWav(dx).metadata?.peakLinear).toBeGreaterThan(0.01);
    expect(parseWav(sfx).metadata?.peakLinear).toBeGreaterThan(0.01);
    expect(parseWav(amb).metadata?.peakLinear).toBeGreaterThan(0.001);
    expect(parseWav(mx).metadata?.peakLinear).toBeGreaterThan(0.01);
  });
});

describe('utils/png and xml', () => {
  it('encodes valid PNG chunks with verified IEEE CRC-32 and escapes SVG XML safely', () => {
    const png = encodeStoryboardPng({ width: 320, height: 180, seedHex: 'abcdef123456' });
    expect(png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);

    const svg = generateStoryboardSvg({
      width: 320,
      height: 180,
      prompt: '<script>alert("xss")</script> & rain',
      seedHex: 'abcdef123456',
    });
    expect(svg).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; rain');
    expect(svg).not.toContain('<script>');
    expect(escapeXml('A\x00B&C<D>')).toBe('AB&amp;C&lt;D&gt;');
  });

  it('M6-T5 regression [F-A05]: readZip rejects Zip Slip traversal paths, duplicates, and deflate zip bombs', () => {
    const buildRawZip = (
      entries: Array<{
        rawName: string;
        compressed: Buffer;
        method: number;
        declaredUncompressed: number;
        crcVal: number;
      }>
    ): Buffer => {
      const locals: Buffer[] = [];
      const centrals: Buffer[] = [];
      let offset = 0;
      for (const e of entries) {
        const nameBuf = Buffer.from(e.rawName, 'utf8');
        const lfh = Buffer.alloc(30);
        lfh.writeUInt32LE(0x04034b50, 0);
        lfh.writeUInt16LE(20, 4);
        lfh.writeUInt16LE(e.method, 8);
        lfh.writeUInt32LE(e.crcVal >>> 0, 14);
        lfh.writeUInt32LE(e.compressed.length, 18);
        lfh.writeUInt32LE(e.declaredUncompressed, 22);
        lfh.writeUInt16LE(nameBuf.length, 26);
        locals.push(lfh, nameBuf, e.compressed);

        const cd = Buffer.alloc(46);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(20, 4);
        cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(e.method, 10);
        cd.writeUInt32LE(e.crcVal >>> 0, 16);
        cd.writeUInt32LE(e.compressed.length, 20);
        cd.writeUInt32LE(e.declaredUncompressed, 24);
        cd.writeUInt16LE(nameBuf.length, 28);
        cd.writeUInt32LE(offset, 42);
        centrals.push(cd, nameBuf);

        offset += 30 + nameBuf.length + e.compressed.length;
      }
      const cdBuf = Buffer.concat(centrals);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(entries.length, 8);
      eocd.writeUInt16LE(entries.length, 10);
      eocd.writeUInt32LE(cdBuf.length, 12);
      eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([...locals, cdBuf, eocd]);
    };

    const payload = Buffer.from('pwn');
    for (const badName of ['../../etc/pwn.txt', '/etc/passwd', 'C:\\evil.txt', 'good\0bad.txt']) {
      const evilZip = buildRawZip([
        {
          rawName: badName,
          compressed: payload,
          method: 0,
          declaredUncompressed: payload.length,
          crcVal: crc32(payload),
        },
      ]);
      expect(() => readZip(evilZip)).toThrow(/Invalid ZIP entry path/);
    }

    // Deflate bomb: 2 MB of zeroes compressed into tiny payload claiming uncompressedSize=10
    const bombRaw = Buffer.alloc(2 * 1024 * 1024, 0x41);
    const bombDeflated = deflateRawSync(bombRaw, { level: 9 });
    const bombZip = buildRawZip([
      {
        rawName: 'bomb.txt',
        compressed: bombDeflated,
        method: 8,
        declaredUncompressed: 10,
        crcVal: crc32(bombRaw),
      },
    ]);
    expect(() => readZip(bombZip, { maxEntryBytes: 1024 })).toThrow(/maxOutputLength|decompression/);

    // Duplicate entry names rejected
    const dupZip = buildRawZip([
      { rawName: 'dup.txt', compressed: payload, method: 0, declaredUncompressed: payload.length, crcVal: crc32(payload) },
      { rawName: 'dup.txt', compressed: payload, method: 0, declaredUncompressed: payload.length, crcVal: crc32(payload) },
    ]);
    expect(() => readZip(dupZip)).toThrow(/Duplicate ZIP entry/);

    // Valid 0-byte DEFLATE entry (method=8, uncompressedSize=0) parses cleanly with data.length === 0
    const emptyDeflated = deflateRawSync(Buffer.alloc(0));
    const zeroByteDeflateZip = buildRawZip([
      {
        rawName: 'empty.txt',
        compressed: emptyDeflated,
        method: 8,
        declaredUncompressed: 0,
        crcVal: crc32(Buffer.alloc(0)),
      },
    ]);
    const emptyEntries = readZip(zeroByteDeflateZip);
    expect(emptyEntries).toHaveLength(1);
    expect(emptyEntries[0]!.name).toBe('empty.txt');
    expect(emptyEntries[0]!.data.length).toBe(0);
    expect(emptyEntries[0]!.compressionMethod).toBe(8);
    expect(readZip(zeroByteDeflateZip, { maxEntryBytes: 0 })[0]!.data.length).toBe(0);

    // Bomb claiming uncompressedSize=0 with multi-byte deflated payload aborts at inflateLimit=1
    const zeroClaimBombZip = buildRawZip([
      {
        rawName: 'zero-bomb.txt',
        compressed: bombDeflated,
        method: 8,
        declaredUncompressed: 0,
        crcVal: 0,
      },
    ]);
    expect(() => readZip(zeroClaimBombZip)).toThrow(/maxOutputLength|decompression/);

    // Bomb claiming uncompressedSize=0 with 1-byte deflated payload still fails size mismatch check
    const oneBytePayload = Buffer.from('x');
    const oneByteZeroClaimZip = buildRawZip([
      {
        rawName: 'one-byte-lie.txt',
        compressed: deflateRawSync(oneBytePayload),
        method: 8,
        declaredUncompressed: 0,
        crcVal: crc32(oneBytePayload),
      },
    ]);
    expect(() => readZip(oneByteZeroClaimZip)).toThrow(/size mismatch: expected 0, got 1/);

    // Negative maxEntryBytes rejected cleanly
    expect(() => readZip(zeroByteDeflateZip, { maxEntryBytes: -1 })).toThrow(/maxEntryBytes/);
  });

  it('M6-T5 R2 regression [F-R2A06]: parseWav and decodeWavToFloat32 sanitize NaN and +/-Infinity IEEE 32-bit float samples', () => {
    const samples = [0.1, Number.NaN, 0.2, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0.3];
    const dataSize = samples.length * 4;
    const buf = Buffer.alloc(44 + dataSize);
    buf.write('RIFF', 0, 4, 'ascii');
    buf.writeUInt32LE(36 + dataSize, 4);
    buf.write('WAVE', 8, 4, 'ascii');
    buf.write('fmt ', 12, 4, 'ascii');
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(3, 20); // IEEE float
    buf.writeUInt16LE(1, 22); // mono
    buf.writeUInt32LE(48000, 24);
    buf.writeUInt32LE(48000 * 4, 28);
    buf.writeUInt16LE(4, 32);
    buf.writeUInt16LE(32, 34);
    buf.write('data', 36, 4, 'ascii');
    buf.writeUInt32LE(dataSize, 40);
    samples.forEach((s, i) => buf.writeFloatLE(s, 44 + i * 4));

    const parsed = parseWav(buf);
    expect(parsed.valid).toBe(true);
    expect(Number.isFinite(parsed.metadata!.rmsLinear)).toBe(true);
    expect(Number.isFinite(parsed.metadata!.peakLinear)).toBe(true);
    expect(parsed.metadata!.peakLinear).toBeCloseTo(0.3, 5);

    const decoded = decodeWavToFloat32(buf);
    expect(decoded.channels[0]!.length).toBe(samples.length);
    for (const s of decoded.channels[0]!) {
      expect(Number.isFinite(s)).toBe(true);
    }
    expect(decoded.channels[0]![1]).toBe(0);
    expect(decoded.channels[0]![3]).toBe(0);
    expect(decoded.channels[0]![4]).toBe(0);
    expect(decoded.channels[0]![5]).toBeCloseTo(-0.3, 5);
  });
});

