import type { AudioSubtype } from '@seedance/core';

export interface WavMetadata {
  audioFormat: number; // 1 = PCM, 3 = IEEE Float
  channels: number;
  sampleRate: number;
  bitDepth: number;
  byteRate: number;
  blockAlign: number;
  dataOffset: number;
  dataSize: number;
  frameCount: number;
  durationSec: number;
  peakLinear: number;
  peakDb: number;
  rmsLinear: number;
  rmsDb: number;
  chunksFound: string[];
}

export interface WavValidationResult {
  valid: boolean;
  error?: string;
  metadata?: WavMetadata;
}

export interface SynthesizeAudioStemOptions {
  durationSec: number;
  sampleRate?: 48000 | 44100;
  channels?: 1 | 2;
  subtype?: AudioSubtype | 'silence';
  seedKey?: string;
  gainLinear?: number;
}

function clampSample(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(-1, Math.min(1, v));
}

function hashSeed(seedKey: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedKey.length; i++) {
    h ^= seedKey.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h === 0 ? 0x9e3779b9 : h;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Encodes floating-point PCM channels (values in [-1, 1]) into a standard 44-byte header
 * RIFF/WAVE 16-bit signed little-endian PCM buffer.
 */
export function encodeWavPcm16(
  channels: readonly Float32Array[],
  sampleRate = 48000
): Buffer {
  if (channels.length < 1 || channels.length > 8) {
    throw new Error(`Invalid WAV channel count: ${channels.length}`);
  }
  const numChannels = channels.length;
  const frameCount = channels[0]!.length;
  for (let c = 1; c < numChannels; c++) {
    if (channels[c]!.length !== frameCount) {
      throw new Error('All WAV channels must have identical frameCount');
    }
  }

  const bitsPerSample = 16;
  const blockAlign = numChannels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const dataSize = frameCount * blockAlign;
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write('RIFF', 0, 4, 'ascii');
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8, 4, 'ascii');
  buffer.write('fmt ', 12, 4, 'ascii');
  buffer.writeUInt32LE(16, 16); // PCM fmt chunk size
  buffer.writeUInt16LE(1, 20); // AudioFormat = 1 (PCM)
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write('data', 36, 4, 'ascii');
  buffer.writeUInt32LE(dataSize, 40);

  let offset = 44;
  for (let i = 0; i < frameCount; i++) {
    for (let c = 0; c < numChannels; c++) {
      const sample = clampSample(channels[c]![i]!);
      const scaled = sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767);
      const int16 = Math.max(-32768, Math.min(32767, scaled));
      buffer.writeInt16LE(int16, offset);
      offset += 2;
    }
  }

  return buffer;
}

/**
 * Dynamically walks RIFF/WAVE subchunks (properly skipping JUNK, bext, LIST, INFO, fact,
 * and applying 2-byte word-alignment padding) and validates audio format + payload bounds.
 */
export function parseWav(buffer: Buffer): WavValidationResult {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44) {
    return { valid: false, error: 'WAV buffer is smaller than minimum 44-byte RIFF header' };
  }

  const riff = buffer.toString('ascii', 0, 4);
  const wave = buffer.toString('ascii', 8, 12);
  if (riff !== 'RIFF' || wave !== 'WAVE') {
    return { valid: false, error: `Invalid WAV header: expected RIFF/WAVE, got ${riff}/${wave}` };
  }

  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let byteRate = 0;
  let blockAlign = 0;
  let bitDepth = 0;
  let fmtFound = false;

  let dataOffset = -1;
  let dataSize = 0;
  let dataFound = false;
  const chunksFound: string[] = [];

  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString('ascii', offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const chunkBodyStart = offset + 8;
    chunksFound.push(chunkId);

    if (chunkBodyStart + chunkSize > buffer.length) {
      return {
        valid: false,
        error: `Truncated WAV chunk "${chunkId}": declares ${chunkSize} bytes at offset ${chunkBodyStart}, buffer length is ${buffer.length}`,
      };
    }

    if (chunkId === 'fmt ') {
      if (chunkSize < 16) {
        return { valid: false, error: `Invalid fmt chunk size ${chunkSize} (must be >= 16)` };
      }
      audioFormat = buffer.readUInt16LE(chunkBodyStart);
      channels = buffer.readUInt16LE(chunkBodyStart + 2);
      sampleRate = buffer.readUInt32LE(chunkBodyStart + 4);
      byteRate = buffer.readUInt32LE(chunkBodyStart + 8);
      blockAlign = buffer.readUInt16LE(chunkBodyStart + 12);
      bitDepth = buffer.readUInt16LE(chunkBodyStart + 14);
      fmtFound = true;
    } else if (chunkId === 'data') {
      dataOffset = chunkBodyStart;
      dataSize = chunkSize;
      dataFound = true;
    }

    // RIFF chunks are padded to an even byte boundary
    offset = chunkBodyStart + chunkSize + (chunkSize & 1);
  }

  if (!fmtFound) {
    return { valid: false, error: 'WAV missing required "fmt " chunk' };
  }
  if (!dataFound) {
    return { valid: false, error: 'WAV missing required "data" chunk' };
  }
  if (audioFormat !== 1 && audioFormat !== 3) {
    return {
      valid: false,
      error: `Unsupported WAV audioFormat ${audioFormat} (only PCM=1 and IEEE float=3 supported)`,
    };
  }
  if (channels < 1 || channels > 8) {
    return { valid: false, error: `Unsupported WAV channel count ${channels}` };
  }
  if (sampleRate < 8000 || sampleRate > 192000) {
    return { valid: false, error: `Unsupported WAV sampleRate ${sampleRate}` };
  }
  if (
    (audioFormat === 1 && bitDepth !== 16 && bitDepth !== 24 && bitDepth !== 32) ||
    (audioFormat === 3 && bitDepth !== 32)
  ) {
    return {
      valid: false,
      error: `Unsupported WAV bitDepth ${bitDepth} for format ${audioFormat}`,
    };
  }

  const expectedBlockAlign = channels * (bitDepth / 8);
  const safeBlockAlign = blockAlign > 0 ? blockAlign : expectedBlockAlign;
  if (safeBlockAlign !== expectedBlockAlign) {
    return {
      valid: false,
      error: `Invalid WAV blockAlign ${blockAlign} (expected ${expectedBlockAlign})`,
    };
  }

  if (dataSize <= 0) {
    return { valid: false, error: 'WAV data chunk has zero duration (0 bytes)' };
  }
  const frameCount = Math.floor(dataSize / safeBlockAlign);
  if (frameCount <= 0) {
    return { valid: false, error: 'WAV data chunk contains 0 complete audio frames' };
  }

  // Analyze peak and RMS across samples
  const bytesPerSample = bitDepth / 8;
  let peakLinear = 0;
  let sumSq = 0;
  let totalSamples = 0;

  for (let f = 0; f < frameCount; f++) {
    const frameBase = dataOffset + f * safeBlockAlign;
    for (let c = 0; c < channels; c++) {
      const samplePos = frameBase + c * bytesPerSample;
      let val = 0;
      if (audioFormat === 3 && bitDepth === 32) {
        const rawFloat = buffer.readFloatLE(samplePos);
        val = Number.isFinite(rawFloat) ? rawFloat : 0;
      } else if (bitDepth === 16) {
        val = buffer.readInt16LE(samplePos) / 32768;
      } else if (bitDepth === 24) {
        const b0 = buffer[samplePos]!;
        const b1 = buffer[samplePos + 1]!;
        const b2 = buffer[samplePos + 2]!;
        let signed = b0 | (b1 << 8) | (b2 << 16);
        if (signed & 0x800000) signed |= ~0xffffff;
        val = signed / 8388608;
      } else if (bitDepth === 32) {
        val = buffer.readInt32LE(samplePos) / 2147483648;
      }
      const abs = Math.abs(val);
      if (abs > peakLinear) peakLinear = abs;
      sumSq += val * val;
      totalSamples++;
    }
  }

  const rmsLinear = totalSamples > 0 ? Math.sqrt(sumSq / totalSamples) : 0;
  const peakDb = peakLinear > 1e-12 ? 20 * Math.log10(peakLinear) : -Infinity;
  const rmsDb = rmsLinear > 1e-12 ? 20 * Math.log10(rmsLinear) : -Infinity;

  return {
    valid: true,
    metadata: {
      audioFormat,
      channels,
      sampleRate,
      bitDepth,
      byteRate,
      blockAlign: safeBlockAlign,
      dataOffset,
      dataSize,
      frameCount,
      durationSec: frameCount / sampleRate,
      peakLinear,
      peakDb,
      rmsLinear,
      rmsDb,
      chunksFound,
    },
  };
}

/**
 * Decodes a validated RIFF/WAVE buffer (16/24/32-bit PCM or 32-bit IEEE float) to Float32Array channels.
 */
export function decodeWavToFloat32(buffer: Buffer): {
  sampleRate: number;
  channels: Float32Array[];
  metadata: WavMetadata;
} {
  const parsed = parseWav(buffer);
  if (!parsed.valid || !parsed.metadata) {
    throw new Error(parsed.error ?? 'Invalid WAV buffer');
  }
  const meta = parsed.metadata;
  const outChannels: Float32Array[] = Array.from(
    { length: meta.channels },
    () => new Float32Array(meta.frameCount)
  );
  const bytesPerSample = meta.bitDepth / 8;

  for (let f = 0; f < meta.frameCount; f++) {
    const frameBase = meta.dataOffset + f * meta.blockAlign;
    for (let c = 0; c < meta.channels; c++) {
      const samplePos = frameBase + c * bytesPerSample;
      let val = 0;
      if (meta.audioFormat === 3 && meta.bitDepth === 32) {
        const rawFloat = buffer.readFloatLE(samplePos);
        val = Number.isFinite(rawFloat) ? rawFloat : 0;
      } else if (meta.bitDepth === 16) {
        val = buffer.readInt16LE(samplePos) / 32768;
      } else if (meta.bitDepth === 24) {
        const b0 = buffer[samplePos]!;
        const b1 = buffer[samplePos + 1]!;
        const b2 = buffer[samplePos + 2]!;
        let signed = b0 | (b1 << 8) | (b2 << 16);
        if (signed & 0x800000) signed |= ~0xffffff;
        val = signed / 8388608;
      } else if (meta.bitDepth === 32) {
        val = buffer.readInt32LE(samplePos) / 2147483648;
      }
      outChannels[c]![f] = val;
    }
  }

  return { sampleRate: meta.sampleRate, channels: outChannels, metadata: meta };
}

/**
 * Creates a valid silent 16-bit PCM WAV buffer of exact duration.
 */
export function createSilentWav(
  durationSec: number,
  sampleRate: 48000 | 44100 = 48000,
  channels: 1 | 2 = 2
): Buffer {
  const safeDur = Math.max(0.01, durationSec);
  const frameCount = Math.max(1, Math.round(safeDur * sampleRate));
  const bufs = Array.from({ length: channels }, () => new Float32Array(frameCount));
  return encodeWavPcm16(bufs, sampleRate);
}

/**
 * Deterministically synthesizes a playable 48 kHz 16-bit PCM WAV buffer for any audio subtype.
 */
export function synthesizeAudioStemWav(options: SynthesizeAudioStemOptions): Buffer {
  const sampleRate = options.sampleRate ?? 48000;
  const channelCount = options.channels ?? 2;
  const subtype = options.subtype ?? 'dialogue_tts';
  const durationSec = Math.max(0.05, Math.min(120, options.durationSec));
  const frameCount = Math.max(1, Math.round(durationSec * sampleRate));
  const gain = options.gainLinear ?? 0.6;

  if (subtype === 'silence') {
    return createSilentWav(durationSec, sampleRate, channelCount);
  }

  const seed = hashSeed(`${subtype}:${options.seedKey ?? 'seedance-default'}`);
  const rand = mulberry32(seed);
  const left = new Float32Array(frameCount);
  const right = channelCount === 2 ? new Float32Array(frameCount) : undefined;

  const fadeFrames = Math.min(Math.floor(frameCount * 0.08), Math.round(sampleRate * 0.03));

  if (subtype === 'dialogue_tts') {
    const baseFreq = 145 + rand() * 85; // 145..230 Hz vocal fundamental
    const syllableRate = 3.2 + rand() * 1.4; // 3.2..4.6 syllables/sec
    for (let i = 0; i < frameCount; i++) {
      const t = i / sampleRate;
      const pitchBend = 1 + 0.04 * Math.sin(2 * Math.PI * 1.1 * t);
      const f0 = baseFreq * pitchBend;
      const cadence = Math.max(0, Math.sin(2 * Math.PI * syllableRate * t));
      const wordPause = Math.sin(2 * Math.PI * 0.65 * t + 0.5) > -0.65 ? 1 : 0.08;
      const env = Math.pow(cadence, 0.7) * wordPause;
      const sig =
        0.55 * Math.sin(2 * Math.PI * f0 * t) +
        0.28 * Math.sin(2 * Math.PI * f0 * 2.01 * t) +
        0.14 * Math.sin(2 * Math.PI * f0 * 3.03 * t) +
        0.06 * Math.sin(2 * Math.PI * 1180 * t);
      const sample = sig * env * gain * 0.55;
      left[i] = sample;
      if (right) right[i] = sample * 0.98;
    }
  } else if (subtype === 'sfx') {
    // Deterministic transient hits + decaying noise burst
    const hitCount = Math.max(1, Math.min(6, Math.ceil(durationSec / 0.8)));
    const hitTimes: number[] = [];
    for (let h = 0; h < hitCount; h++) {
      hitTimes.push((h + 0.15 + rand() * 0.35) * (durationSec / hitCount));
    }
    const baseTone = 90 + rand() * 180;
    let lpNoiseL = 0;
    let lpNoiseR = 0;
    for (let i = 0; i < frameCount; i++) {
      const t = i / sampleRate;
      let env = 0;
      for (const ht of hitTimes) {
        const dt = t - ht;
        if (dt >= 0 && dt < 0.45) {
          const attack = Math.min(1, dt / 0.005);
          env += attack * Math.exp(-dt * 12);
        }
      }
      const whiteL = rand() * 2 - 1;
      const whiteR = rand() * 2 - 1;
      lpNoiseL = 0.75 * lpNoiseL + 0.25 * whiteL;
      lpNoiseR = 0.75 * lpNoiseR + 0.25 * whiteR;
      const thump = Math.sin(2 * Math.PI * (baseTone * Math.exp(-t * 0.8) + 45) * t);
      left[i] = (0.55 * thump + 0.45 * lpNoiseL) * Math.min(1.2, env) * gain * 0.65;
      if (right) {
        right[i] = (0.55 * thump + 0.45 * lpNoiseR) * Math.min(1.2, env) * gain * 0.65;
      }
    }
  } else if (subtype === 'ambience') {
    // Warm low-level stereo room-tone brown/pink bed (-24 dBFS range)
    let brownL = 0;
    let brownR = 0;
    for (let i = 0; i < frameCount; i++) {
      const t = i / sampleRate;
      const modL = 0.75 + 0.25 * Math.sin(2 * Math.PI * 0.18 * t);
      const modR = 0.75 + 0.25 * Math.cos(2 * Math.PI * 0.14 * t + 0.7);
      brownL = (brownL + 0.04 * (rand() * 2 - 1)) * 0.992;
      brownR = (brownR + 0.04 * (rand() * 2 - 1)) * 0.992;
      const hum = 0.04 * Math.sin(2 * Math.PI * 110 * t);
      left[i] = (brownL * 1.4 + hum) * modL * gain * 0.28;
      if (right) {
        right[i] = (brownR * 1.4 + hum * 0.9) * modR * gain * 0.28;
      }
    }
  } else if (subtype === 'music') {
    // Cinematic triad progression (C minor -> Ab -> Eb -> Bb)
    const chords: Array<[number, number, number]> = [
      [130.81, 155.56, 196.0], // Cm
      [103.83, 130.81, 155.56], // Ab
      [155.56, 196.0, 233.08], // Eb
      [116.54, 146.83, 174.61], // Bb
    ];
    const chordDur = Math.max(0.5, durationSec / Math.min(4, Math.max(1, Math.ceil(durationSec / 2))));
    for (let i = 0; i < frameCount; i++) {
      const t = i / sampleRate;
      const chordIdx = Math.floor(t / chordDur) % chords.length;
      const chord = chords[chordIdx]!;
      const localT = t % chordDur;
      const chordEnv = Math.min(1, localT / 0.08) * Math.min(1, (chordDur - localT) / 0.08 + 0.2);
      const lVal =
        0.45 * Math.sin(2 * Math.PI * chord[0] * t) +
        0.3 * Math.sin(2 * Math.PI * chord[1] * 2 * t) +
        0.25 * Math.sin(2 * Math.PI * chord[2] * 2 * t + 0.3);
      const rVal =
        0.45 * Math.sin(2 * Math.PI * chord[0] * 1.002 * t + 0.2) +
        0.3 * Math.sin(2 * Math.PI * chord[1] * 2.001 * t + 0.5) +
        0.25 * Math.sin(2 * Math.PI * chord[2] * 1.999 * t);
      left[i] = lVal * chordEnv * gain * 0.45;
      if (right) right[i] = rVal * chordEnv * gain * 0.45;
    }
  } else {
    // mixdown composite
    const f0 = 174.61 + (seed % 50);
    for (let i = 0; i < frameCount; i++) {
      const t = i / sampleRate;
      const pulse = 0.65 + 0.35 * Math.sin(2 * Math.PI * 2.0 * t);
      const bed =
        0.5 * Math.sin(2 * Math.PI * f0 * t) +
        0.3 * Math.sin(2 * Math.PI * f0 * 1.5 * t) +
        0.2 * Math.sin(2 * Math.PI * f0 * 2.0 * t);
      left[i] = bed * pulse * gain * 0.45;
      if (right) right[i] = bed * pulse * gain * 0.44;
    }
  }

  // Smooth edge fades to avoid clicks
  for (let i = 0; i < fadeFrames; i++) {
    const f = i / Math.max(1, fadeFrames);
    left[i] = left[i]! * f;
    left[frameCount - 1 - i] = left[frameCount - 1 - i]! * f;
    if (right) {
      right[i] = right[i]! * f;
      right[frameCount - 1 - i] = right[frameCount - 1 - i]! * f;
    }
  }

  return encodeWavPcm16(right ? [left, right] : [left], sampleRate);
}
