import type { TimelineProject } from '@seedance/core';

export type MixerBusId = 'dialogue' | 'sfx' | 'ambience' | 'music' | 'master';
export type StemBusId = 'dialogue' | 'sfx' | 'ambience' | 'music';

export const STEM_BUS_IDS: readonly StemBusId[] = ['dialogue', 'sfx', 'ambience', 'music'];
export const ALL_BUS_IDS: readonly MixerBusId[] = [
  'dialogue',
  'sfx',
  'ambience',
  'music',
  'master',
];

export interface BusEqState {
  lowDb: number;
  midDb: number;
  highDb: number;
}

export interface MixerBusState {
  busId: MixerBusId;
  label: string;
  volumeDb: number;
  pan: number;
  muted: boolean;
  solo: boolean;
  eq: BusEqState;
  compressorEnabled: boolean;
  vuLevel: number;
  peakHold: number;
}

export interface MixerEngineState {
  buses: Record<MixerBusId, MixerBusState>;
  isPlaying: boolean;
  currentTimeSec: number;
  durationSec: number;
  audioStatus: 'uninitialized' | 'ready' | 'suspended' | 'unavailable';
  useDawMixdown: boolean;
  dawMixdownAssetId?: string;
}

export interface MixerClipInput {
  clipId: string;
  busId: StemBusId;
  assetId?: string;
  audioUrl?: string;
  startSec: number;
  durationSec: number;
  sourceInSec?: number;
  speed?: number;
  volumeDb?: number;
  fadeInSec?: number;
  fadeOutSec?: number;
}

export interface AudioBufferLike {
  readonly numberOfChannels: number;
  readonly length: number;
  readonly sampleRate: number;
  getChannelData(channel: number): Float32Array;
}

export interface RenderMixdownResult {
  blob: Blob;
  bytes: Uint8Array;
  durationSec: number;
  sampleRate: number;
  channels: number;
  engine: 'offline-audio-context' | 'pcm-fallback';
}

const BUS_LABELS: Record<MixerBusId, string> = {
  dialogue: 'Dialogue',
  sfx: 'SFX',
  ambience: 'Ambience',
  music: 'Music',
  master: 'Master',
};

const BUS_TONE_FREQ: Record<StemBusId, number> = {
  dialogue: 260,
  sfx: 520,
  ambience: 110,
  music: 330,
};

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

/**
 * Converts dB in [-60, +12] to linear amplitude gain.
 * Hard-silences at <= -60 dB or non-finite values.
 */
export function dbToGain(db: number): number {
  if (!Number.isFinite(db) || db <= -60) return 0;
  const clamped = Math.min(12, db);
  return Math.pow(10, clamped / 20);
}

/**
 * Resolves effective linear gains for all 5 buses matching server mixdown.ts semantics:
 * - Master mute silences output.
 * - If any stem bus is soloed, non-soloed stems are silenced.
 * - A muted stem bus is ALWAYS silenced even when soloed.
 */
export function resolveBusGains(
  buses: Record<MixerBusId, Pick<MixerBusState, 'volumeDb' | 'muted' | 'solo'>>
): Record<MixerBusId, { audible: boolean; linearGain: number }> {
  const anyStemSolo = STEM_BUS_IDS.some((id) => buses[id].solo);
  const result = {} as Record<MixerBusId, { audible: boolean; linearGain: number }>;

  for (const id of STEM_BUS_IDS) {
    const bus = buses[id];
    const audible = !bus.muted && (!anyStemSolo || bus.solo);
    result[id] = {
      audible,
      linearGain: audible ? dbToGain(bus.volumeDb) : 0,
    };
  }

  const master = buses.master;
  const masterAudible = !master.muted;
  result.master = {
    audible: masterAudible,
    linearGain: masterAudible ? dbToGain(master.volumeDb) : 0,
  };

  return result;
}

export function createDefaultBusStates(): Record<MixerBusId, MixerBusState> {
  const buses = {} as Record<MixerBusId, MixerBusState>;
  for (const busId of ALL_BUS_IDS) {
    buses[busId] = {
      busId,
      label: BUS_LABELS[busId],
      volumeDb: 0,
      pan: 0,
      muted: false,
      solo: false,
      eq: { lowDb: 0, midDb: 0, highDb: 0 },
      compressorEnabled: false,
      vuLevel: 0,
      peakHold: 0,
    };
  }
  return buses;
}

export function resolveSyncTrackId(
  busId: MixerBusId,
  timeline?: TimelineProject | null
): string {
  if (busId === 'master') {
    const existingMaster = timeline?.mixBuses?.find((b) => b.kind === 'master');
    return existingMaster?.busId ?? 'bus_master';
  }
  const track = timeline?.tracks.find((t) => t.kind === busId);
  if (track) return track.id;
  const existingBus = timeline?.mixBuses?.find((b) => b.kind === busId);
  if (existingBus) return existingBus.busId;
  return `a_${busId}`;
}

export function hydrateMixerStateFromTimeline(
  timeline?: TimelineProject | null
): {
  buses: Record<MixerBusId, MixerBusState>;
  useDawMixdown: boolean;
  dawMixdownAssetId?: string;
} {
  const buses = createDefaultBusStates();
  let useDawMixdown = false;
  let dawMixdownAssetId: string | undefined;

  if (timeline) {
    for (const stemId of STEM_BUS_IDS) {
      const track = timeline.tracks.find((t) => t.kind === stemId);
      if (track) {
        buses[stemId] = {
          ...buses[stemId],
          volumeDb: clampNumber(track.volumeDb, -60, 12),
          pan: clampNumber(track.pan, -1, 1),
          muted: Boolean(track.muted),
          solo: Boolean(track.solo),
          eq: {
            lowDb: clampNumber(track.eq?.lowDb ?? 0, -24, 24),
            midDb: clampNumber(track.eq?.midDb ?? 0, -24, 24),
            highDb: clampNumber(track.eq?.highDb ?? 0, -24, 24),
          },
        };
      }
    }

    const masterTrack = timeline.tracks.find((t) => t.kind === 'master_mix');
    if (masterTrack) {
      useDawMixdown = !masterTrack.muted && masterTrack.clips.length > 0;
      dawMixdownAssetId = masterTrack.clips[0]?.assetId;
    }

    const seenBusKinds = new Set<MixerBusId>();
    for (const bus of timeline.mixBuses ?? []) {
      const id = bus.kind as MixerBusId;
      if (!ALL_BUS_IDS.includes(id) || seenBusKinds.has(id)) continue;
      seenBusKinds.add(id);
      buses[id] = {
        ...buses[id],
        volumeDb: clampNumber(bus.volumeDb, -60, 12),
        pan: clampNumber(bus.pan, -1, 1),
        muted: Boolean(bus.muted),
        solo: Boolean(bus.solo),
        eq: {
          lowDb: clampNumber(bus.eq?.lowDb ?? 0, -24, 24),
          midDb: clampNumber(bus.eq?.midDb ?? 0, -24, 24),
          highDb: clampNumber(bus.eq?.highDb ?? 0, -24, 24),
        },
        compressorEnabled:
          bus.compressor !== undefined
            ? Boolean(bus.compressor.enabled)
            : buses[id].compressorEnabled,
      };
      if (id === 'master') {
        if (bus.useDawMixdown !== undefined) {
          useDawMixdown = Boolean(bus.useDawMixdown);
        }
        if (bus.dawMixdownAssetId) {
          dawMixdownAssetId = bus.dawMixdownAssetId;
        }
      }
    }
  }

  return { buses, useDawMixdown, dawMixdownAssetId };
}

export function getMasterCompressorStorageKey(projectId: string): string {
  return `seedance:mixer:comp:${projectId}`;
}

export function readStoredMasterCompressor(projectId: string): boolean | null {
  try {
    if (typeof globalThis.localStorage === 'undefined') return null;
    const raw = globalThis.localStorage.getItem(getMasterCompressorStorageKey(projectId));
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return null;
  } catch {
    return null;
  }
}

export function writeStoredMasterCompressor(projectId: string, enabled: boolean): void {
  try {
    if (typeof globalThis.localStorage === 'undefined') return;
    globalThis.localStorage.setItem(
      getMasterCompressorStorageKey(projectId),
      enabled ? 'true' : 'false'
    );
  } catch {
    // Ignore restricted/sandboxed storage environments
  }
}

/**
 * Pure-TS browser-safe 16-bit PCM RIFF/WAVE encoder compatible with server parseWav().
 */
export function encodeChannelsToWavBytes(
  channels: readonly Float32Array[],
  sampleRate = 48000
): Uint8Array {
  const numChannels = channels.length;
  if (numChannels < 1 || numChannels > 8) {
    throw new Error(`Invalid WAV channel count: ${numChannels}`);
  }
  const frameCount = channels[0]!.length;
  for (let c = 1; c < numChannels; c++) {
    if (channels[c]!.length !== frameCount) {
      throw new Error('All WAV channels must have identical length');
    }
  }

  const bitsPerSample = 16;
  const blockAlign = numChannels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const dataSize = frameCount * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < frameCount; i++) {
    for (let c = 0; c < numChannels; c++) {
      const raw = channels[c]![i]!;
      const clamped = Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0;
      const scaled = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
      const int16 = Math.max(-32768, Math.min(32767, scaled));
      view.setInt16(offset, int16, true);
      offset += 2;
    }
  }

  return new Uint8Array(buffer);
}

export function encodeAudioBufferToWav(audioBuffer: AudioBufferLike): {
  blob: Blob;
  bytes: Uint8Array;
} {
  const left = audioBuffer.getChannelData(0);
  const right = audioBuffer.numberOfChannels >= 2 ? audioBuffer.getChannelData(1) : left;
  const bytes = encodeChannelsToWavBytes([left, right], audioBuffer.sampleRate);
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'audio/wav' });
  return { blob, bytes };
}

interface BusNodeChain {
  input: GainNode;
  lowEq: BiquadFilterNode;
  midEq: BiquadFilterNode;
  highEq: BiquadFilterNode;
  panner: StereoPannerNode;
  fader: GainNode;
  analyser?: AnalyserNode;
}

interface BuiltAudioGraph {
  buses: Record<MixerBusId, BusNodeChain>;
  masterCompressor: DynamicsCompressorNode;
}

function buildAudioGraph(
  ctx: BaseAudioContext,
  busesState: Record<MixerBusId, MixerBusState>,
  withAnalysers: boolean
): BuiltAudioGraph {
  const gains = resolveBusGains(busesState);

  const createBusNodes = (busId: MixerBusId): BusNodeChain => {
    const cfg = busesState[busId];
    const input = ctx.createGain();
    input.gain.value = 1;

    const lowEq = ctx.createBiquadFilter();
    lowEq.type = 'lowshelf';
    lowEq.frequency.value = 100;
    lowEq.gain.value = cfg.eq.lowDb;

    const midEq = ctx.createBiquadFilter();
    midEq.type = 'peaking';
    midEq.frequency.value = 1000;
    midEq.Q.value = 1.0;
    midEq.gain.value = cfg.eq.midDb;

    const highEq = ctx.createBiquadFilter();
    highEq.type = 'highshelf';
    highEq.frequency.value = 8000;
    highEq.gain.value = cfg.eq.highDb;

    const panner = ctx.createStereoPanner();
    panner.pan.value = clampNumber(cfg.pan, -1, 1);

    const fader = ctx.createGain();
    fader.gain.value = gains[busId].linearGain;

    let analyser: AnalyserNode | undefined;
    if (withAnalysers) {
      analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.75;
    }

    input.connect(lowEq);
    lowEq.connect(midEq);
    midEq.connect(highEq);
    highEq.connect(panner);

    if (busId !== 'master') {
      panner.connect(fader);
      if (analyser) {
        fader.connect(analyser);
      }
    }

    return { input, lowEq, midEq, highEq, panner, fader, analyser };
  };

  const masterNodes = createBusNodes('master');
  const masterCompressor = ctx.createDynamicsCompressor();
  masterCompressor.threshold.value = -18;
  masterCompressor.knee.value = 12;
  masterCompressor.ratio.value = 3;
  masterCompressor.attack.value = 0.01;
  masterCompressor.release.value = 0.12;

  if (busesState.master.compressorEnabled) {
    masterNodes.panner.connect(masterCompressor);
    masterCompressor.connect(masterNodes.fader);
  } else {
    masterNodes.panner.connect(masterNodes.fader);
  }

  if (masterNodes.analyser) {
    masterNodes.fader.connect(masterNodes.analyser);
    masterNodes.analyser.connect(ctx.destination);
  } else {
    masterNodes.fader.connect(ctx.destination);
  }

  const busChains = {
    master: masterNodes,
  } as Record<MixerBusId, BusNodeChain>;

  for (const stemId of STEM_BUS_IDS) {
    const chain = createBusNodes(stemId);
    if (chain.analyser) {
      chain.analyser.connect(masterNodes.input);
    } else {
      chain.fader.connect(masterNodes.input);
    }
    busChains[stemId] = chain;
  }

  return { buses: busChains, masterCompressor };
}

function createSyntheticToneBuffer(
  ctx: BaseAudioContext,
  freqHz: number,
  durationSec: number,
  amplitude = 0.08
): AudioBuffer {
  const sampleRate = ctx.sampleRate || 48000;
  const frameCount = Math.max(1, Math.ceil(durationSec * sampleRate));
  const buffer = ctx.createBuffer(2, frameCount, sampleRate);
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);
  const fadeFrames = Math.min(Math.floor(sampleRate * 0.02), Math.floor(frameCount / 4));

  for (let i = 0; i < frameCount; i++) {
    const env =
      i < fadeFrames
        ? i / Math.max(1, fadeFrames)
        : i > frameCount - fadeFrames
          ? (frameCount - i) / Math.max(1, fadeFrames)
          : 1;
    const sample = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude * env;
    left[i] = sample;
    right[i] = sample;
  }
  return buffer;
}

export class WebAudioMixerEngine {
  private state: MixerEngineState;
  private ctx: AudioContext | null = null;
  private graph: BuiltAudioGraph | null = null;
  private activeSources: AudioBufferSourceNode[] = [];
  private decodedCache = new Map<string, AudioBuffer>();
  private meterRafId: number | null = null;
  private playStartCtxTime = 0;
  private playOffsetSec = 0;
  private playToken = 0;
  private listeners = new Set<(state: MixerEngineState) => void>();

  constructor(initialBuses?: Record<MixerBusId, MixerBusState>) {
    this.state = {
      buses: initialBuses ?? createDefaultBusStates(),
      isPlaying: false,
      currentTimeSec: 0,
      durationSec: 4,
      audioStatus: 'uninitialized',
      useDawMixdown: false,
    };
  }

  subscribe(listener: (state: MixerEngineState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  getState(): MixerEngineState {
    const busesCopy = {} as Record<MixerBusId, MixerBusState>;
    for (const id of ALL_BUS_IDS) {
      const b = this.state.buses[id];
      busesCopy[id] = { ...b, eq: { ...b.eq } };
    }
    return {
      ...this.state,
      buses: busesCopy,
    };
  }

  hydrateFromTimeline(
    timeline?: TimelineProject | null,
    options?: {
      compressorEnabledOverride?: boolean | null;
      preserveCompressor?: boolean;
    }
  ): void {
    const hydrated = hydrateMixerStateFromTimeline(timeline);
    const hasServerMasterCompressor =
      timeline?.mixBuses?.find((b) => b.kind === 'master')?.compressor !== undefined;
    for (const id of ALL_BUS_IDS) {
      const prev = this.state.buses[id];
      let compressorEnabled = hydrated.buses[id].compressorEnabled;
      if (id === 'master') {
        if (
          options?.compressorEnabledOverride !== undefined &&
          options.compressorEnabledOverride !== null
        ) {
          compressorEnabled = options.compressorEnabledOverride;
        } else if (options?.preserveCompressor && !hasServerMasterCompressor) {
          compressorEnabled = prev.compressorEnabled;
        }
      }
      this.state.buses[id] = {
        ...hydrated.buses[id],
        compressorEnabled,
        vuLevel: prev.vuLevel,
        peakHold: prev.peakHold,
      };
    }
    this.state.useDawMixdown = hydrated.useDawMixdown;
    this.state.dawMixdownAssetId = hydrated.dawMixdownAssetId;
    this.applyAllParamsToGraph();
    this.emit();
  }

  async ensureAudioContext(): Promise<AudioContext | null> {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') {
        await this.ctx.resume().catch(() => undefined);
      }
      this.state.audioStatus = this.ctx.state === 'running' ? 'ready' : 'suspended';
      this.emit();
      return this.ctx;
    }

    const globalAny = globalThis as unknown as {
      AudioContext?: typeof AudioContext;
      webkitAudioContext?: typeof AudioContext;
    };
    const AudioCtxCtor = globalAny.AudioContext ?? globalAny.webkitAudioContext;
    if (typeof AudioCtxCtor !== 'function') {
      this.state.audioStatus = 'unavailable';
      this.emit();
      return null;
    }

    try {
      const ctx = new AudioCtxCtor();
      this.ctx = ctx;
      this.graph = buildAudioGraph(ctx, this.state.buses, true);
      if (ctx.state === 'suspended') {
        await ctx.resume().catch(() => undefined);
      }
      this.state.audioStatus = ctx.state === 'running' ? 'ready' : 'suspended';
      this.emit();
      return ctx;
    } catch {
      this.state.audioStatus = 'unavailable';
      this.emit();
      return null;
    }
  }

  setBusVolume(busId: MixerBusId, volumeDb: number): void {
    this.state.buses[busId].volumeDb = clampNumber(volumeDb, -60, 12);
    this.applyGainParamsToGraph();
    this.emit();
  }

  setBusPan(busId: MixerBusId, pan: number): void {
    this.state.buses[busId].pan = clampNumber(pan, -1, 1);
    if (this.ctx && this.graph) {
      this.graph.buses[busId].panner.pan.setTargetAtTime(
        this.state.buses[busId].pan,
        this.ctx.currentTime,
        0.015
      );
    }
    this.emit();
  }

  setBusMute(busId: MixerBusId, muted: boolean): void {
    this.state.buses[busId].muted = muted;
    this.applyGainParamsToGraph();
    this.emit();
  }

  setBusSolo(busId: MixerBusId, solo: boolean): void {
    if (busId === 'master') return;
    this.state.buses[busId].solo = solo;
    this.applyGainParamsToGraph();
    this.emit();
  }

  setBusEq(busId: MixerBusId, eqPatch: Partial<BusEqState>): void {
    const eq = this.state.buses[busId].eq;
    if (eqPatch.lowDb !== undefined) eq.lowDb = clampNumber(eqPatch.lowDb, -24, 24);
    if (eqPatch.midDb !== undefined) eq.midDb = clampNumber(eqPatch.midDb, -24, 24);
    if (eqPatch.highDb !== undefined) eq.highDb = clampNumber(eqPatch.highDb, -24, 24);
    if (this.ctx && this.graph) {
      const chain = this.graph.buses[busId];
      chain.lowEq.gain.setTargetAtTime(eq.lowDb, this.ctx.currentTime, 0.015);
      chain.midEq.gain.setTargetAtTime(eq.midDb, this.ctx.currentTime, 0.015);
      chain.highEq.gain.setTargetAtTime(eq.highDb, this.ctx.currentTime, 0.015);
    }
    this.emit();
  }

  setCompressorEnabled(enabled: boolean): void {
    this.state.buses.master.compressorEnabled = enabled;
    if (this.graph) {
      const master = this.graph.buses.master;
      const comp = this.graph.masterCompressor;
      try {
        master.panner.disconnect();
      } catch {
        // ignore if not connected
      }
      try {
        comp.disconnect();
      } catch {
        // ignore if not connected
      }
      if (enabled) {
        master.panner.connect(comp);
        comp.connect(master.fader);
      } else {
        master.panner.connect(master.fader);
      }
    }
    this.emit();
  }

  setUseDawMixdown(useDawMixdown: boolean, assetId?: string): void {
    this.state.useDawMixdown = useDawMixdown;
    if (assetId !== undefined) {
      this.state.dawMixdownAssetId = assetId;
    }
    this.emit();
  }

  private applyGainParamsToGraph(): void {
    if (!this.ctx || !this.graph) return;
    const gains = resolveBusGains(this.state.buses);
    for (const id of ALL_BUS_IDS) {
      this.graph.buses[id].fader.gain.setTargetAtTime(
        gains[id].linearGain,
        this.ctx.currentTime,
        0.015
      );
    }
  }

  private applyAllParamsToGraph(): void {
    if (!this.ctx || !this.graph) return;
    this.applyGainParamsToGraph();
    for (const id of ALL_BUS_IDS) {
      const bus = this.state.buses[id];
      const chain = this.graph.buses[id];
      chain.panner.pan.setTargetAtTime(bus.pan, this.ctx.currentTime, 0.015);
      chain.lowEq.gain.setTargetAtTime(bus.eq.lowDb, this.ctx.currentTime, 0.015);
      chain.midEq.gain.setTargetAtTime(bus.eq.midDb, this.ctx.currentTime, 0.015);
      chain.highEq.gain.setTargetAtTime(bus.eq.highDb, this.ctx.currentTime, 0.015);
    }
    this.setCompressorEnabled(this.state.buses.master.compressorEnabled);
  }

  private async loadBufferForClip(
    ctx: BaseAudioContext,
    clip: MixerClipInput
  ): Promise<AudioBuffer> {
    if (clip.audioUrl) {
      const cached = this.decodedCache.get(clip.audioUrl);
      if (cached && cached.sampleRate === ctx.sampleRate) {
        return cached;
      }
      try {
        const res = await fetch(clip.audioUrl);
        if (res.ok) {
          const arr = await res.arrayBuffer();
          const decoded = await ctx.decodeAudioData(arr.slice(0));
          if (ctx === this.ctx) {
            this.decodedCache.set(clip.audioUrl, decoded);
          }
          return decoded;
        }
      } catch {
        // fall through to deterministic tone
      }
    }
    return createSyntheticToneBuffer(
      ctx,
      BUS_TONE_FREQ[clip.busId],
      Math.max(0.5, clip.durationSec),
      0.07
    );
  }

  async play(clips: readonly MixerClipInput[], startOffsetSec = 0): Promise<void> {
    this.stop();
    const token = ++this.playToken;
    const ctx = await this.ensureAudioContext();
    if (token !== this.playToken) {
      return;
    }

    const effectiveClips: MixerClipInput[] =
      clips.length > 0
        ? [...clips]
        : [
            {
              clipId: 'preview_dialogue',
              busId: 'dialogue',
              startSec: 0,
              durationSec: 2,
            },
            {
              clipId: 'preview_music',
              busId: 'music',
              startSec: 0,
              durationSec: 2,
            },
          ];

    const maxEnd = effectiveClips.reduce(
      (acc, c) => Math.max(acc, c.startSec + c.durationSec),
      2
    );
    this.state.durationSec = maxEnd;
    this.playOffsetSec = clampNumber(startOffsetSec, 0, maxEnd);
    this.state.currentTimeSec = this.playOffsetSec;

    if (!ctx || !this.graph) {
      this.state.isPlaying = false;
      this.emit();
      return;
    }

    const playableClips = effectiveClips.filter(
      (clip) => clip.startSec + clip.durationSec > this.playOffsetSec
    );
    const loadedClips = await Promise.all(
      playableClips.map(async (clip) => ({
        clip,
        buffer: await this.loadBufferForClip(ctx, clip),
      }))
    );
    if (token !== this.playToken || !this.ctx || !this.graph) {
      return;
    }

    const now = ctx.currentTime + 0.02;
    this.playStartCtxTime = now;

    for (const { clip, buffer } of loadedClips) {
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.playbackRate.value = clampNumber(clip.speed ?? 1, 0.25, 4.0);

      const clipGainNode = ctx.createGain();
      const baseGain = dbToGain(clip.volumeDb ?? 0);
      clipGainNode.gain.value = baseGain;

      const relStart = Math.max(0, clip.startSec - this.playOffsetSec);
      const offsetIntoClip = Math.max(0, this.playOffsetSec - clip.startSec);
      const remainingDur = Math.max(0.05, clip.durationSec - offsetIntoClip);
      const startAt = now + relStart;
      const endAt = startAt + remainingDur;

      if (clip.fadeInSec && clip.fadeInSec > 0 && offsetIntoClip === 0) {
        const fade = Math.min(clip.fadeInSec, remainingDur / 2);
        clipGainNode.gain.setValueAtTime(0, startAt);
        clipGainNode.gain.linearRampToValueAtTime(baseGain, startAt + fade);
      }
      if (clip.fadeOutSec && clip.fadeOutSec > 0) {
        const fade = Math.min(clip.fadeOutSec, remainingDur / 2);
        clipGainNode.gain.setValueAtTime(baseGain, Math.max(startAt, endAt - fade));
        clipGainNode.gain.linearRampToValueAtTime(0, endAt);
      }

      source.connect(clipGainNode);
      clipGainNode.connect(this.graph.buses[clip.busId].input);
      source.start(startAt, (clip.sourceInSec ?? 0) + offsetIntoClip, remainingDur);
      this.activeSources.push(source);
    }

    this.state.isPlaying = true;
    this.startMeterLoop();
    this.emit();
  }

  stop(): void {
    this.playToken += 1;
    for (const src of this.activeSources) {
      try {
        src.stop();
      } catch {
        // already stopped
      }
      try {
        src.disconnect();
      } catch {
        // ignore
      }
    }
    this.activeSources = [];
    if (this.meterRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.meterRafId);
      this.meterRafId = null;
    }
    this.state.isPlaying = false;
    for (const id of ALL_BUS_IDS) {
      this.state.buses[id].vuLevel = 0;
      this.state.buses[id].peakHold = 0;
    }
    this.emit();
  }

  private startMeterLoop(): void {
    if (typeof requestAnimationFrame !== 'function') return;
    const sampleBuf = new Float32Array(256);

    const tick = () => {
      if (!this.state.isPlaying || !this.ctx || !this.graph) return;
      const elapsed = Math.max(0, this.ctx.currentTime - this.playStartCtxTime);
      this.state.currentTimeSec = Math.min(this.state.durationSec, this.playOffsetSec + elapsed);

      for (const id of ALL_BUS_IDS) {
        const analyser = this.graph.buses[id].analyser;
        if (!analyser) continue;
        let sumSq = 0;
        let peak = 0;
        if (typeof analyser.getFloatTimeDomainData === 'function') {
          analyser.getFloatTimeDomainData(sampleBuf);
          for (let i = 0; i < sampleBuf.length; i++) {
            const v = Math.abs(sampleBuf[i]!);
            sumSq += v * v;
            if (v > peak) peak = v;
          }
        }
        const rms = Math.sqrt(sumSq / sampleBuf.length);
        const vu = clampNumber(Math.max(rms * 2.4, peak * 0.9), 0, 1);
        const prevPeak = this.state.buses[id].peakHold;
        this.state.buses[id].vuLevel = vu;
        this.state.buses[id].peakHold = Math.max(vu, prevPeak * 0.95);
      }

      if (this.state.currentTimeSec >= this.state.durationSec) {
        this.stop();
        return;
      }

      this.emit();
      this.meterRafId = requestAnimationFrame(tick);
    };

    this.meterRafId = requestAnimationFrame(tick);
  }

  /**
   * Renders a real 48kHz stereo 16-bit PCM WAV mixdown using OfflineAudioContext
   * when available in browser, or pure-TS PCM fallback in Node/Vitest.
   */
  async renderMixdownWav(
    clips: readonly MixerClipInput[],
    options: { durationSec?: number; sampleRate?: number } = {}
  ): Promise<RenderMixdownResult> {
    const rawSampleRate = options.sampleRate ?? 48000;
    const sampleRate =
      Number.isFinite(rawSampleRate) && rawSampleRate > 0
        ? Math.round(clampNumber(rawSampleRate, 8000, 192000))
        : 48000;

    const sanitizedClips: MixerClipInput[] = [];
    for (const c of clips) {
      if (!Number.isFinite(c.startSec) || !Number.isFinite(c.durationSec) || c.durationSec <= 0) {
        continue;
      }
      sanitizedClips.push({
        ...c,
        startSec: Math.max(0, c.startSec),
        durationSec: clampNumber(c.durationSec, 0.01, 3600),
        volumeDb: c.volumeDb !== undefined && Number.isFinite(c.volumeDb) ? c.volumeDb : 0,
      });
    }

    const maxClipEnd = sanitizedClips.reduce(
      (acc, c) => Math.max(acc, c.startSec + c.durationSec),
      0
    );
    const rawDuration =
      options.durationSec !== undefined &&
      Number.isFinite(options.durationSec) &&
      options.durationSec > 0
        ? options.durationSec
        : maxClipEnd > 0
          ? maxClipEnd
          : 2.0;
    const totalDurationSec = clampNumber(rawDuration, 1.0, 3600);
    const frameCount = Math.max(1, Math.ceil(totalDurationSec * sampleRate));

    const globalAny = globalThis as unknown as {
      OfflineAudioContext?: typeof OfflineAudioContext;
      webkitOfflineAudioContext?: typeof OfflineAudioContext;
    };
    const OfflineCtxCtor = globalAny.OfflineAudioContext ?? globalAny.webkitOfflineAudioContext;

    if (typeof OfflineCtxCtor === 'function') {
      try {
        const offlineCtx = new OfflineCtxCtor(2, frameCount, sampleRate);
        const offlineGraph = buildAudioGraph(offlineCtx, this.state.buses, false);
        const effectiveClips: MixerClipInput[] =
          sanitizedClips.length > 0
            ? [...sanitizedClips]
            : [
                {
                  clipId: 'stem_dialogue',
                  busId: 'dialogue',
                  startSec: 0,
                  durationSec: totalDurationSec,
                },
                {
                  clipId: 'stem_music',
                  busId: 'music',
                  startSec: 0,
                  durationSec: totalDurationSec,
                },
              ];

        for (const clip of effectiveClips) {
          const buffer = await this.loadBufferForClip(offlineCtx, clip);
          const source = offlineCtx.createBufferSource();
          source.buffer = buffer;
          source.playbackRate.value = clampNumber(clip.speed ?? 1, 0.25, 4.0);

          const clipGainNode = offlineCtx.createGain();
          const baseGain = dbToGain(clip.volumeDb ?? 0);
          clipGainNode.gain.value = baseGain;

          if (clip.fadeInSec && clip.fadeInSec > 0) {
            const fade = Math.min(clip.fadeInSec, clip.durationSec / 2);
            clipGainNode.gain.setValueAtTime(0, clip.startSec);
            clipGainNode.gain.linearRampToValueAtTime(baseGain, clip.startSec + fade);
          }
          if (clip.fadeOutSec && clip.fadeOutSec > 0) {
            const fade = Math.min(clip.fadeOutSec, clip.durationSec / 2);
            const endAt = clip.startSec + clip.durationSec;
            clipGainNode.gain.setValueAtTime(baseGain, Math.max(clip.startSec, endAt - fade));
            clipGainNode.gain.linearRampToValueAtTime(0, endAt);
          }

          source.connect(clipGainNode);
          clipGainNode.connect(offlineGraph.buses[clip.busId].input);
          source.start(clip.startSec, clip.sourceInSec ?? 0, clip.durationSec);
        }

        const rendered = await offlineCtx.startRendering();
        const { blob, bytes } = encodeAudioBufferToWav(rendered);
        return {
          blob,
          bytes,
          durationSec: rendered.length / rendered.sampleRate,
          sampleRate: rendered.sampleRate,
          channels: 2,
          engine: 'offline-audio-context',
        };
      } catch {
        // Fall through cleanly to PCM fallback
      }
    }

    // Pure-TS 48kHz Stereo PCM fallback (used in Node/Vitest or environments without OfflineAudioContext)
    const left = new Float32Array(frameCount);
    const right = new Float32Array(frameCount);
    const gains = resolveBusGains(this.state.buses);
    const masterGain = gains.master.linearGain;
    const masterPan = this.state.buses.master.pan;
    const masterPanL = Math.min(1, 1 - masterPan);
    const masterPanR = Math.min(1, 1 + masterPan);

    const effectiveClips: MixerClipInput[] =
      sanitizedClips.length > 0
        ? [...sanitizedClips]
        : [
            {
              clipId: 'fallback_dialogue',
              busId: 'dialogue',
              startSec: 0,
              durationSec: totalDurationSec,
            },
          ];

    for (const clip of effectiveClips) {
      const busGain = gains[clip.busId].linearGain * dbToGain(clip.volumeDb ?? 0);
      if (busGain === 0 || masterGain === 0) continue;
      const pan = this.state.buses[clip.busId].pan;
      const panL = Math.min(1, 1 - pan) * masterPanL;
      const panR = Math.min(1, 1 + pan) * masterPanR;
      const freq = BUS_TONE_FREQ[clip.busId];
      const startIdx = Math.max(0, Math.floor(clip.startSec * sampleRate));
      const endIdx = Math.min(frameCount, Math.ceil((clip.startSec + clip.durationSec) * sampleRate));
      for (let i = startIdx; i < endIdx; i++) {
        const s = Math.sin((2 * Math.PI * freq * i) / sampleRate) * 0.08 * busGain * masterGain;
        left[i] = clampNumber(left[i]! + s * panL, -1, 1);
        right[i] = clampNumber(right[i]! + s * panR, -1, 1);
      }
    }

    const bytes = encodeChannelsToWavBytes([left, right], sampleRate);
    const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'audio/wav' });
    return {
      blob,
      bytes,
      durationSec: frameCount / sampleRate,
      sampleRate,
      channels: 2,
      engine: 'pcm-fallback',
    };
  }

  dispose(): void {
    this.stop();
    if (this.ctx) {
      this.ctx.close().catch(() => undefined);
      this.ctx = null;
      this.graph = null;
    }
    this.listeners.clear();
  }
}
