import {
  MixBusStateSchema,
  TimelineProjectSchema,
  deepClone,
  type AudioSubtype,
  type MixBusState,
  type TimelineClip,
  type TimelineProject,
  type TimelineTrack,
  type TrackEq,
  type TrackKind,
} from '@seedance/core';
import {
  decodeWavToFloat32,
  encodeWavPcm16,
  synthesizeAudioStemWav,
} from '../utils/wav.js';

export type AudioTrackKind = 'dialogue' | 'sfx' | 'ambience' | 'music' | 'master_mix';

const AUDIO_TRACK_KINDS = new Set<TrackKind>([
  'dialogue',
  'sfx',
  'ambience',
  'music',
  'master_mix',
]);

export type MixdownAssetResolver = (
  assetId: string,
  clip: TimelineClip,
  track: TimelineTrack
) => Promise<Buffer | undefined> | Buffer | undefined;

export interface MixdownOptions {
  sampleRate?: 48000 | 44100;
  totalDurationSec?: number;
  includeKinds?: readonly AudioTrackKind[];
  ignoreTrackMute?: boolean;
  ignoreSolo?: boolean;
  panLaw?: 'constant-power' | 'linear';
  limiter?: 'soft' | 'hard';
  assetResolver?: MixdownAssetResolver;
  synthesizeMissing?: boolean;
}

export interface MixdownResult {
  wavBuffer: Buffer;
  sampleRate: 48000 | 44100;
  channels: 2;
  bitDepth: 16;
  frameCount: number;
  durationSec: number;
  peakLinear: number;
  peakDb: number;
  rmsLinear: number;
  rmsDb: number;
  clippedSamples: number;
  activeTrackIds: string[];
  warnings: string[];
}

export interface MixBusUpdateInput {
  trackId: string;
  volumeDb?: number;
  pan?: number;
  muted?: boolean;
  solo?: boolean;
  eq?: Partial<TrackEq>;
  useDawMixdown?: boolean;
  dawMixdownAssetId?: string;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function dbToLinear(db: number): number {
  if (!Number.isFinite(db) || db <= -96) return 0;
  return Math.pow(10, clamp(db, -60, 24) / 20);
}

function trackKindToSubtype(kind: TrackKind): AudioSubtype {
  switch (kind) {
    case 'dialogue':
      return 'dialogue_tts';
    case 'sfx':
      return 'sfx';
    case 'ambience':
      return 'ambience';
    case 'music':
      return 'music';
    default:
      return 'mixdown';
  }
}

function computePanGains(
  pan: number,
  isMono: boolean,
  law: 'constant-power' | 'linear'
): { left: number; right: number } {
  const p = clamp(pan, -1, 1);
  if (law === 'linear') {
    return {
      left: p > 0 ? 1 - p : 1,
      right: p < 0 ? 1 + p : 1,
    };
  }
  if (isMono) {
    const theta = ((p + 1) / 2) * (Math.PI / 2);
    return { left: Math.cos(theta), right: Math.sin(theta) };
  }
  if (Math.abs(p) < 1e-6) return { left: 1.0, right: 1.0 };
  if (p < 0) return { left: 1.0, right: Math.cos((-p * Math.PI) / 2) };
  return { left: Math.cos((p * Math.PI) / 2), right: 1.0 };
}

function softLimit(x: number): { value: number; clipped: boolean } {
  if (!Number.isFinite(x)) return { value: 0, clipped: true };
  const abs = Math.abs(x);
  if (abs <= 0.9) return { value: x, clipped: false };
  const sign = x >= 0 ? 1 : -1;
  const limited = sign * (0.9 + 0.1 * Math.tanh((abs - 0.9) / 0.1));
  return { value: clamp(limited, -1, 1), clipped: abs > 1.0 };
}

function hardLimit(x: number): { value: number; clipped: boolean } {
  if (!Number.isFinite(x)) return { value: 0, clipped: true };
  if (x > 1) return { value: 1, clipped: true };
  if (x < -1) return { value: -1, clipped: true };
  return { value: x, clipped: false };
}

/**
 * Pure-TS server-side multitrack 48 kHz 16-bit stereo PCM WAV mixdown engine.
 * Supports dB gain, constant-power/linear pan, mute/solo precedence, overlapping fade clamping,
 * speed/resampling, and soft/hard limiting.
 */
export async function renderMultitrackMixdown(
  timeline: TimelineProject,
  options?: MixdownOptions
): Promise<MixdownResult> {
  const sampleRate: 48000 | 44100 = options?.sampleRate ?? timeline.sampleRate ?? 48000;
  const panLaw = options?.panLaw ?? 'constant-power';
  const limiter = options?.limiter ?? 'soft';
  const synthesizeMissing = options?.synthesizeMissing ?? true;
  const warnings: string[] = [];

  const audioTracks = timeline.tracks.filter((t) => AUDIO_TRACK_KINDS.has(t.kind));
  const kindFilter = options?.includeKinds ? new Set<TrackKind>(options.includeKinds) : undefined;
  const candidateTracks = kindFilter
    ? audioTracks.filter((t) => kindFilter.has(t.kind))
    : audioTracks;

  // Determine canonical duration
  let maxEndSec = 0;
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      maxEndSec = Math.max(maxEndSec, clip.startSec + clip.durationSec);
    }
  }

  let totalDurationSec = options?.totalDurationSec ?? maxEndSec;
  if (!Number.isFinite(totalDurationSec) || totalDurationSec <= 0) {
    totalDurationSec = 1.0;
    warnings.push('EMPTY_AUDIO_TIMELINE: Timeline has no audio duration; emitting 1.0s silent WAV');
  }

  const frameCount = Math.max(1, Math.ceil(totalDurationSec * sampleRate));
  const actualDurationSec = frameCount / sampleRate;

  const mixBuses = timeline.mixBuses ?? [];
  const busByKind = new Map<string, MixBusState>();
  for (const bus of mixBuses) {
    busByKind.set(bus.kind, bus);
  }
  const masterBus = busByKind.get('master');

  if (masterBus?.muted && !options?.ignoreTrackMute) {
    const silent = encodeWavPcm16(
      [new Float32Array(frameCount), new Float32Array(frameCount)],
      sampleRate
    );
    return {
      wavBuffer: silent,
      sampleRate,
      channels: 2,
      bitDepth: 16,
      frameCount,
      durationSec: actualDurationSec,
      peakLinear: 0,
      peakDb: -Infinity,
      rmsLinear: 0,
      rmsDb: -Infinity,
      clippedSamples: 0,
      activeTrackIds: [],
      warnings,
    };
  }

  const anySolo =
    !options?.ignoreSolo &&
    candidateTracks.some((t) => t.solo || Boolean(busByKind.get(t.kind)?.solo));

  const activeTracks = candidateTracks.filter((t) => {
    const bus = busByKind.get(t.kind);
    const muted = !options?.ignoreTrackMute && (t.muted || Boolean(bus?.muted));
    if (muted) return false;
    if (anySolo) {
      return t.solo || Boolean(bus?.solo);
    }
    return true;
  });

  const accLeft = new Float64Array(frameCount);
  const accRight = new Float64Array(frameCount);
  const activeTrackIds: string[] = [];

  for (const track of activeTracks) {
    activeTrackIds.push(track.id);
    const bus = busByKind.get(track.kind);

    for (const clip of track.clips) {
      let wavBuf: Buffer | undefined;
      if (clip.assetId && options?.assetResolver) {
        wavBuf = await options.assetResolver(clip.assetId, clip, track);
      }

      if (!wavBuf) {
        if (!synthesizeMissing) {
          warnings.push(`MISSING_AUDIO_BUFFER: Skipped clip "${clip.id}" on track "${track.id}"`);
          continue;
        }
        const sourceSpan = Math.max(
          0.05,
          (clip.sourceOutSec ?? clip.sourceInSec + clip.durationSec * clip.speed) - clip.sourceInSec
        );
        wavBuf = synthesizeAudioStemWav({
          durationSec: Math.max(clip.sourceInSec + sourceSpan, clip.durationSec),
          sampleRate,
          channels: 2,
          subtype: trackKindToSubtype(track.kind),
          seedKey: `${track.id}:${clip.id}:${clip.label}`,
        });
      }

      let decoded;
      try {
        decoded = decodeWavToFloat32(wavBuf);
      } catch (err) {
        warnings.push(
          `INVALID_WAV_CLIP: Could not decode clip "${clip.id}": ${err instanceof Error ? err.message : String(err)}`
        );
        continue;
      }

      const srcRate = decoded.sampleRate;
      const srcChannels = decoded.channels;
      const isMono = srcChannels.length === 1;
      const srcL = srcChannels[0]!;
      const srcR = isMono ? srcL : srcChannels[1]!;

      const isMasterMixTrack = track.kind === 'master_mix';
      const effectiveDb = isMasterMixTrack
        ? (clip.volumeDb ?? 0) + (masterBus ? masterBus.volumeDb : track.volumeDb)
        : (clip.volumeDb ?? 0) + (bus ? bus.volumeDb : track.volumeDb) + (masterBus?.volumeDb ?? 0);
      const linearGain = dbToLinear(effectiveDb);
      if (linearGain <= 0) continue;

      const effectivePan = clamp(
        (clip.pan ?? 0) +
          (isMasterMixTrack ? (masterBus ? masterBus.pan : track.pan) : bus ? bus.pan : track.pan),
        -1,
        1
      );
      const { left: panL, right: panR } = computePanGains(effectivePan, isMono, panLaw);

      const startFrame = Math.max(0, Math.round(clip.startSec * sampleRate));
      const clipFrames = Math.max(1, Math.round(clip.durationSec * sampleRate));
      const endFrame = Math.min(frameCount, startFrame + clipFrames);

      let fadeInFrames = Math.min(clipFrames, Math.max(0, Math.round((clip.fadeInSec ?? 0) * sampleRate)));
      let fadeOutFrames = Math.min(clipFrames, Math.max(0, Math.round((clip.fadeOutSec ?? 0) * sampleRate)));
      if (fadeInFrames + fadeOutFrames > clipFrames && fadeInFrames + fadeOutFrames > 0) {
        const scale = clipFrames / (fadeInFrames + fadeOutFrames);
        fadeInFrames = Math.floor(fadeInFrames * scale);
        fadeOutFrames = Math.floor(fadeOutFrames * scale);
      }

      const sourceInSample = Math.max(0, (clip.sourceInSec ?? 0) * srcRate);
      const stepPerOutFrame = (srcRate / sampleRate) * clip.speed;

      for (let outF = startFrame; outF < endFrame; outF++) {
        const localF = outF - startFrame;
        const srcPos = sourceInSample + localF * stepPerOutFrame;
        const idx0 = Math.floor(srcPos);
        if (idx0 < 0 || idx0 >= srcL.length) continue;
        const idx1 = Math.min(srcL.length - 1, idx0 + 1);
        const frac = srcPos - idx0;

        const sL0 = Number.isFinite(srcL[idx0]!) ? srcL[idx0]! : 0;
        const sL1 = Number.isFinite(srcL[idx1]!) ? srcL[idx1]! : 0;
        const sR0 = Number.isFinite(srcR[idx0]!) ? srcR[idx0]! : 0;
        const sR1 = Number.isFinite(srcR[idx1]!) ? srcR[idx1]! : 0;
        const rawL = sL0 * (1 - frac) + sL1 * frac;
        const rawR = sR0 * (1 - frac) + sR1 * frac;

        let env = 1.0;
        if (fadeInFrames > 0 && localF < fadeInFrames) {
          env *= localF / fadeInFrames;
        }
        if (fadeOutFrames > 0 && localF >= clipFrames - fadeOutFrames) {
          const rem = clipFrames - 1 - localF;
          env *= Math.max(0, rem) / fadeOutFrames;
        }

        accLeft[outF] = accLeft[outF]! + rawL * linearGain * panL * env;
        accRight[outF] = accRight[outF]! + rawR * linearGain * panR * env;
      }
    }
  }

  const outL = new Float32Array(frameCount);
  const outR = new Float32Array(frameCount);
  let peakLinear = 0;
  let sumSq = 0;
  let clippedSamples = 0;

  for (let i = 0; i < frameCount; i++) {
    const limL = limiter === 'hard' ? hardLimit(accLeft[i]!) : softLimit(accLeft[i]!);
    const limR = limiter === 'hard' ? hardLimit(accRight[i]!) : softLimit(accRight[i]!);
    if (limL.clipped) clippedSamples += 1;
    if (limR.clipped) clippedSamples += 1;
    outL[i] = limL.value;
    outR[i] = limR.value;
    const absMax = Math.max(Math.abs(limL.value), Math.abs(limR.value));
    if (absMax > peakLinear) peakLinear = absMax;
    sumSq += limL.value * limL.value + limR.value * limR.value;
  }

  const rmsLinear = Math.sqrt(sumSq / (frameCount * 2));
  const peakDb = peakLinear > 1e-12 ? 20 * Math.log10(peakLinear) : -Infinity;
  const rmsDb = rmsLinear > 1e-12 ? 20 * Math.log10(rmsLinear) : -Infinity;
  const wavBuffer = encodeWavPcm16([outL, outR], sampleRate);

  return {
    wavBuffer,
    sampleRate,
    channels: 2,
    bitDepth: 16,
    frameCount,
    durationSec: actualDurationSec,
    peakLinear,
    peakDb,
    rmsLinear,
    rmsDb,
    clippedSamples,
    activeTrackIds,
    warnings,
  };
}

const CANONICAL_BUS_META: Record<
  MixBusState['kind'],
  { defaultBusId: string; name: string }
> = {
  dialogue: { defaultBusId: 'bus_dialogue', name: 'Dialogue' },
  sfx: { defaultBusId: 'bus_sfx', name: 'SFX' },
  ambience: { defaultBusId: 'bus_ambience', name: 'Ambience' },
  music: { defaultBusId: 'bus_music', name: 'Music' },
  master: { defaultBusId: 'bus_master', name: 'Master' },
};

function resolveCanonicalBusKind(
  trackId: string,
  matchedTrack?: TimelineTrack
): MixBusState['kind'] | undefined {
  const lower = trackId.trim().toLowerCase();
  if (lower === 'master' || lower === 'bus_master' || lower === 'master_mix') {
    return 'master';
  }
  if (lower === 'dialogue' || lower === 'bus_dialogue' || lower === 'dx') {
    return 'dialogue';
  }
  if (lower === 'sfx' || lower === 'bus_sfx') {
    return 'sfx';
  }
  if (lower === 'ambience' || lower === 'bus_ambience' || lower === 'bg') {
    return 'ambience';
  }
  if (lower === 'music' || lower === 'bus_music' || lower === 'mx') {
    return 'music';
  }
  if (
    matchedTrack &&
    (matchedTrack.kind === 'dialogue' ||
      matchedTrack.kind === 'sfx' ||
      matchedTrack.kind === 'ambience' ||
      matchedTrack.kind === 'music')
  ) {
    return matchedTrack.kind;
  }
  if (matchedTrack && matchedTrack.kind === 'master_mix') {
    return 'master';
  }
  return undefined;
}

/**
 * Immutably updates a timeline track and/or matching MixBusState for the `update_mix_bus` tool.
 */
export function applyMixBusUpdate(
  timeline: TimelineProject,
  update: MixBusUpdateInput
): { timeline: TimelineProject; updatedTrack?: TimelineTrack; updatedBus?: MixBusState } {
  const next = deepClone(timeline);
  let updatedTrack: TimelineTrack | undefined;
  let updatedBus: MixBusState | undefined;

  const lowerTarget = update.trackId.trim().toLowerCase();
  const track = next.tracks.find(
    (t) => t.id === update.trackId || t.kind.toLowerCase() === lowerTarget
  );
  if (track) {
    if (update.volumeDb !== undefined) track.volumeDb = clamp(update.volumeDb, -60, 12);
    if (update.pan !== undefined) track.pan = clamp(update.pan, -1, 1);
    if (update.muted !== undefined) track.muted = update.muted;
    if (update.solo !== undefined) track.solo = update.solo;
    if (update.eq !== undefined) {
      const cur = track.eq ?? { lowDb: 0, midDb: 0, highDb: 0 };
      track.eq = {
        lowDb: clamp(update.eq.lowDb ?? cur.lowDb, -24, 24),
        midDb: clamp(update.eq.midDb ?? cur.midDb, -24, 24),
        highDb: clamp(update.eq.highDb ?? cur.highDb, -24, 24),
      };
    }
    updatedTrack = track;
  }

  const canonicalKind = resolveCanonicalBusKind(update.trackId, track);
  next.mixBuses = next.mixBuses ?? [];
  let bus = next.mixBuses.find(
    (b) =>
      b.busId === update.trackId ||
      b.kind === lowerTarget ||
      (canonicalKind !== undefined && b.kind === canonicalKind) ||
      (track && b.kind === track.kind)
  );
  if (!bus && canonicalKind) {
    const meta = CANONICAL_BUS_META[canonicalKind];
    const busId =
      update.trackId === 'master' || update.trackId === 'bus_master'
        ? update.trackId
        : meta.defaultBusId;
    bus = MixBusStateSchema.parse({
      busId,
      name: meta.name,
      kind: canonicalKind,
    });
    next.mixBuses.push(bus);
  }
  if (bus) {
    if (update.volumeDb !== undefined) bus.volumeDb = clamp(update.volumeDb, -60, 12);
    if (update.pan !== undefined) bus.pan = clamp(update.pan, -1, 1);
    if (update.muted !== undefined) bus.muted = update.muted;
    if (update.solo !== undefined) bus.solo = update.solo;
    if (update.eq !== undefined) {
      bus.eq = {
        lowDb: clamp(update.eq.lowDb ?? bus.eq.lowDb, -24, 24),
        midDb: clamp(update.eq.midDb ?? bus.eq.midDb, -24, 24),
        highDb: clamp(update.eq.highDb ?? bus.eq.highDb, -24, 24),
      };
    }
    if (update.useDawMixdown !== undefined) bus.useDawMixdown = update.useDawMixdown;
    if (update.dawMixdownAssetId !== undefined) bus.dawMixdownAssetId = update.dawMixdownAssetId;
    updatedBus = bus;
  }

  next.revision += 1;
  return {
    timeline: TimelineProjectSchema.parse(next),
    updatedTrack,
    updatedBus,
  };
}
