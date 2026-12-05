import { describe, expect, it, vi } from 'vitest';
import type { TimelineProject } from '@seedance/core';
import {
  createDefaultBusStates,
  dbToGain,
  encodeAudioBufferToWav,
  encodeChannelsToWavBytes,
  getMasterCompressorStorageKey,
  hydrateMixerStateFromTimeline,
  readStoredMasterCompressor,
  resolveBusGains,
  resolveSyncTrackId,
  WebAudioMixerEngine,
  writeStoredMasterCompressor,
} from './web-audio-mixer';

const makeBaseTimeline = (): TimelineProject => ({
  id: 'tl_base',
  name: 'Main',
  fps: 24,
  width: 1920,
  height: 1080,
  sampleRate: 48000,
  revision: 1,
  markers: [],
  tracks: [],
  mixBuses: [],
});

describe('Web Audio 5-Bus Mixer Engine', () => {
  it('converts dB to linear amplitude accurately and silences <= -60 dB', () => {
    expect(dbToGain(-60)).toBe(0);
    expect(dbToGain(-90)).toBe(0);
    expect(dbToGain(-Infinity)).toBe(0);
    expect(dbToGain(Number.NaN)).toBe(0);
    expect(dbToGain(0)).toBeCloseTo(1, 5);
    expect(dbToGain(-6)).toBeCloseTo(0.501187, 4);
    expect(dbToGain(12)).toBeCloseTo(3.98107, 4);
    expect(dbToGain(30)).toBeCloseTo(dbToGain(12), 5);
  });

  it('resolves mute and solo bus rules identically to server mixdown semantics', () => {
    const buses = createDefaultBusStates();
    const initial = resolveBusGains(buses);
    expect(initial.dialogue.audible).toBe(true);
    expect(initial.sfx.audible).toBe(true);
    expect(initial.ambience.audible).toBe(true);
    expect(initial.music.audible).toBe(true);
    expect(initial.master.audible).toBe(true);

    // Solo dialogue silences other stems
    buses.dialogue.solo = true;
    const soloed = resolveBusGains(buses);
    expect(soloed.dialogue.audible).toBe(true);
    expect(soloed.sfx.audible).toBe(false);
    expect(soloed.sfx.linearGain).toBe(0);
    expect(soloed.music.audible).toBe(false);

    // Muting a soloed stem silences it
    buses.dialogue.muted = true;
    const mutedSolo = resolveBusGains(buses);
    expect(mutedSolo.dialogue.audible).toBe(false);
    expect(mutedSolo.dialogue.linearGain).toBe(0);

    // Master mute silences master output
    buses.master.muted = true;
    const masterMuted = resolveBusGains(buses);
    expect(masterMuted.master.audible).toBe(false);
    expect(masterMuted.master.linearGain).toBe(0);
  });

  it('encodes valid 44-byte RIFF/WAVE 48kHz stereo 16-bit PCM bytes with clamping', () => {
    const left = new Float32Array([0, 0.5, -0.5, 1.5, -1.5]);
    const right = new Float32Array([0, -0.25, 0.25, 1.0, -1.0]);
    const bytes = encodeChannelsToWavBytes([left, right], 48000);
    const view = new DataView(bytes.buffer);

    const ascii = (start: number, len: number) =>
      String.fromCharCode(...bytes.slice(start, start + len));

    expect(ascii(0, 4)).toBe('RIFF');
    expect(view.getUint32(4, true)).toBe(36 + left.length * 4);
    expect(ascii(8, 4)).toBe('WAVE');
    expect(ascii(12, 4)).toBe('fmt ');
    expect(view.getUint32(16, true)).toBe(16);
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(2); // Stereo
    expect(view.getUint32(24, true)).toBe(48000);
    expect(view.getUint32(28, true)).toBe(192000);
    expect(view.getUint16(32, true)).toBe(4);
    expect(view.getUint16(34, true)).toBe(16);
    expect(ascii(36, 4)).toBe('data');
    expect(view.getUint32(40, true)).toBe(left.length * 4);

    // Sample 3 left clamped to +32767, sample 4 left clamped to -32768
    expect(view.getInt16(44 + 3 * 4, true)).toBe(32767);
    expect(view.getInt16(44 + 4 * 4, true)).toBe(-32768);
  });

  it('duplicates mono AudioBufferLike cleanly to stereo WAV Blob', () => {
    const monoData = new Float32Array([0.25, -0.25, 0.5, -0.5]);
    const { blob, bytes } = encodeAudioBufferToWav({
      numberOfChannels: 1,
      length: monoData.length,
      sampleRate: 48000,
      getChannelData: () => monoData,
    });
    expect(blob.type).toBe('audio/wav');
    const view = new DataView(bytes.buffer);
    expect(view.getUint16(22, true)).toBe(2);
    expect(view.getInt16(44, true)).toBe(view.getInt16(46, true));
  });

  it('renders a valid 48kHz stereo WAV mixdown and stays resilient without browser AudioContext', async () => {
    const engine = new WebAudioMixerEngine();
    engine.setBusVolume('dialogue', -3);
    engine.setBusPan('music', -0.4);
    engine.setBusEq('sfx', { lowDb: 3, midDb: -2, highDb: 4 });
    engine.setCompressorEnabled(true);

    const state = engine.getState();
    expect(state.buses.dialogue.volumeDb).toBe(-3);
    expect(state.buses.music.pan).toBeCloseTo(-0.4, 5);
    expect(state.buses.sfx.eq).toEqual({ lowDb: 3, midDb: -2, highDb: 4 });
    expect(state.buses.master.compressorEnabled).toBe(true);

    // Safe play/stop without Web Audio API in jsdom
    await expect(engine.play([], 0)).resolves.toBeUndefined();
    engine.stop();

    const rendered = await engine.renderMixdownWav(
      [
        { clipId: 'c1', busId: 'dialogue', startSec: 0, durationSec: 1.0 },
        { clipId: 'c2', busId: 'music', startSec: 0, durationSec: 1.0 },
      ],
      { durationSec: 1.0, sampleRate: 48000 }
    );
    expect(rendered.blob.type).toBe('audio/wav');
    expect(rendered.sampleRate).toBe(48000);
    expect(rendered.channels).toBe(2);
    expect(rendered.bytes.byteLength).toBe(44 + 48000 * 4);
    expect(String.fromCharCode(...rendered.bytes.slice(0, 4))).toBe('RIFF');
  });

  it('hydrates bus state from TimelineProject and resolves track IDs cleanly', () => {
    const timeline: TimelineProject = {
      id: 'tl_1',
      name: 'Main',
      fps: 24,
      width: 1920,
      height: 1080,
      sampleRate: 48000,
      revision: 2,
      markers: [],
      tracks: [
        {
          id: 'a_dx',
          name: 'Dialogue',
          kind: 'dialogue',
          muted: false,
          solo: true,
          locked: false,
          volumeDb: -4,
          pan: -0.2,
          eq: { lowDb: -2, midDb: 3, highDb: 1 },
          clips: [],
        },
        {
          id: 'a_sfx',
          name: 'SFX',
          kind: 'sfx',
          muted: true,
          solo: false,
          locked: false,
          volumeDb: -6,
          pan: 0.3,
          clips: [],
        },
      ],
      mixBuses: [
        {
          busId: 'master',
          name: 'Master',
          kind: 'master',
          volumeDb: -1,
          pan: 0,
          muted: false,
          solo: false,
          eq: { lowDb: 0, midDb: 0, highDb: 0 },
          compressor: { enabled: true, thresholdDb: -18, ratio: 3, attackMs: 10, releaseMs: 120 },
          useDawMixdown: true,
          dawMixdownAssetId: 'ast_mix_1',
        },
      ],
    };

    const hydrated = hydrateMixerStateFromTimeline(timeline);
    expect(hydrated.buses.dialogue.volumeDb).toBe(-4);
    expect(hydrated.buses.dialogue.solo).toBe(true);
    expect(hydrated.buses.sfx.muted).toBe(true);
    expect(hydrated.buses.master.compressorEnabled).toBe(true);
    expect(hydrated.useDawMixdown).toBe(true);
    expect(hydrated.dawMixdownAssetId).toBe('ast_mix_1');

    expect(resolveSyncTrackId('dialogue', timeline)).toBe('a_dx');
    expect(resolveSyncTrackId('sfx', timeline)).toBe('a_sfx');
    expect(resolveSyncTrackId('master', timeline)).toBe('master');
    expect(resolveSyncTrackId('ambience', timeline)).toBe('a_ambience');
  });

  it('resolves master busId to bus_master by default, preserves legacy master, and avoids split-brain duplicates', () => {
    expect(resolveSyncTrackId('master', undefined)).toBe('bus_master');

    const emptyTl = makeBaseTimeline();
    expect(resolveSyncTrackId('master', emptyTl)).toBe('bus_master');

    const standardTl: TimelineProject = {
      ...makeBaseTimeline(),
      mixBuses: [
        {
          busId: 'bus_master',
          name: 'Master',
          kind: 'master',
          volumeDb: -2,
          pan: 0,
          muted: false,
          solo: false,
          eq: { lowDb: 0, midDb: 0, highDb: 0 },
        },
      ],
    };
    expect(resolveSyncTrackId('master', standardTl)).toBe('bus_master');

    const legacyTl: TimelineProject = {
      ...makeBaseTimeline(),
      mixBuses: [
        {
          busId: 'master',
          name: 'Master',
          kind: 'master',
          volumeDb: -1.5,
          pan: 0,
          muted: false,
          solo: false,
          eq: { lowDb: 0, midDb: 0, highDb: 0 },
        },
      ],
    };
    expect(resolveSyncTrackId('master', legacyTl)).toBe('master');

    const dupTl: TimelineProject = {
      ...makeBaseTimeline(),
      mixBuses: [
        {
          busId: 'bus_master',
          name: 'Master',
          kind: 'master',
          volumeDb: -2,
          pan: 0,
          muted: false,
          solo: false,
          eq: { lowDb: 1, midDb: 0, highDb: -1 },
          useDawMixdown: true,
          dawMixdownAssetId: 'ast_1',
        },
        {
          busId: 'master',
          name: 'Master Shadow',
          kind: 'master',
          volumeDb: 0,
          pan: 0,
          muted: true,
          solo: false,
          eq: { lowDb: 0, midDb: 0, highDb: 0 },
          useDawMixdown: false,
        },
      ],
    };
    expect(resolveSyncTrackId('master', dupTl)).toBe('bus_master');
    const hydrated = hydrateMixerStateFromTimeline(dupTl);
    expect(hydrated.useDawMixdown).toBe(true);
    expect(hydrated.buses.master.volumeDb).toBe(-2);
    expect(hydrated.buses.master.muted).toBe(false);
  });

  it('resolves and hydrates ambience track state when added to timeline', () => {
    const withoutAmbience = makeBaseTimeline();
    expect(resolveSyncTrackId('ambience', withoutAmbience)).toBe('a_ambience');
    const defaultHydrated = hydrateMixerStateFromTimeline(withoutAmbience);
    expect(defaultHydrated.buses.ambience).toMatchObject({
      volumeDb: 0,
      pan: 0,
      muted: false,
      solo: false,
      eq: { lowDb: 0, midDb: 0, highDb: 0 },
    });

    const withAmbience: TimelineProject = {
      ...makeBaseTimeline(),
      tracks: [
        {
          id: 'a_ambience',
          name: 'Ambience',
          kind: 'ambience',
          muted: true,
          solo: false,
          locked: false,
          volumeDb: -9.5,
          pan: -0.5,
          eq: { lowDb: 2, midDb: 1, highDb: -2 },
          clips: [],
        },
      ],
    };
    expect(resolveSyncTrackId('ambience', withAmbience)).toBe('a_ambience');
    const hydrated = hydrateMixerStateFromTimeline(withAmbience);
    expect(hydrated.buses.ambience).toMatchObject({
      volumeDb: -9.5,
      pan: -0.5,
      muted: true,
      solo: false,
      eq: { lowDb: 2, midDb: 1, highDb: -2 },
    });

    const customAmbience: TimelineProject = {
      ...makeBaseTimeline(),
      tracks: [
        {
          id: 'trk_amb_custom',
          name: 'Room Tone',
          kind: 'ambience',
          muted: false,
          solo: false,
          locked: false,
          volumeDb: -3,
          pan: 0.1,
          clips: [],
        },
      ],
    };
    expect(resolveSyncTrackId('ambience', customAmbience)).toBe('trk_amb_custom');
  });

  it('persists and restores Master compressor state per project via localStorage without overwriting on hydration', () => {
    localStorage.clear();
    expect(getMasterCompressorStorageKey('proj_a')).toBe('seedance:mixer:comp:proj_a');
    expect(readStoredMasterCompressor('proj_a')).toBeNull();

    writeStoredMasterCompressor('proj_a', true);
    expect(readStoredMasterCompressor('proj_a')).toBe(true);
    expect(readStoredMasterCompressor('proj_b')).toBeNull();

    writeStoredMasterCompressor('proj_b', false);
    expect(readStoredMasterCompressor('proj_b')).toBe(false);
    expect(readStoredMasterCompressor('proj_a')).toBe(true);

    const tlNoComp: TimelineProject = {
      ...makeBaseTimeline(),
      mixBuses: [
        {
          busId: 'bus_master',
          name: 'Master',
          kind: 'master',
          volumeDb: -3,
          pan: 0,
          muted: false,
          solo: false,
          eq: { lowDb: 0, midDb: 0, highDb: 0 },
        },
      ],
    };

    const engine = new WebAudioMixerEngine();
    engine.hydrateFromTimeline(tlNoComp, {
      compressorEnabledOverride: readStoredMasterCompressor('proj_a'),
    });
    expect(engine.getState().buses.master.compressorEnabled).toBe(true);

    engine.hydrateFromTimeline(tlNoComp, { preserveCompressor: true });
    expect(engine.getState().buses.master.compressorEnabled).toBe(true);

    // Safe fallback when Storage throws SecurityError
    const getSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError');
    });
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError');
    });
    try {
      expect(readStoredMasterCompressor('proj_a')).toBeNull();
      expect(() => writeStoredMasterCompressor('proj_a', false)).not.toThrow();
    } finally {
      getSpy.mockRestore();
      setSpy.mockRestore();
    }
  });

  it('cancels in-flight play() buffer loading when stop() is invoked before decode completes', async () => {
    let resolveDecode!: (buf: AudioBuffer) => void;
    const decodePromise = new Promise<AudioBuffer>((resolve) => {
      resolveDecode = resolve;
    });
    const sourceStartSpy = vi.fn();

    const makeParam = () => ({
      value: 0,
      setTargetAtTime: vi.fn(),
      setValueAtTime: vi.fn(),
      linearRampToValueAtTime: vi.fn(),
    });
    const makeNode = () => ({
      connect: vi.fn(),
      disconnect: vi.fn(),
    });

    class MockAudioContext {
      state: AudioContextState = 'running';
      currentTime = 1.0;
      sampleRate = 48000;
      destination = makeNode();
      resume = vi.fn().mockResolvedValue(undefined);
      close = vi.fn().mockResolvedValue(undefined);
      createGain = () => ({ ...makeNode(), gain: makeParam() });
      createBiquadFilter = () => ({
        ...makeNode(),
        type: 'lowshelf',
        frequency: makeParam(),
        Q: makeParam(),
        gain: makeParam(),
      });
      createStereoPanner = () => ({ ...makeNode(), pan: makeParam() });
      createDynamicsCompressor = () => ({
        ...makeNode(),
        threshold: makeParam(),
        knee: makeParam(),
        ratio: makeParam(),
        attack: makeParam(),
        release: makeParam(),
      });
      createAnalyser = () => ({
        ...makeNode(),
        fftSize: 256,
        smoothingTimeConstant: 0.75,
        getFloatTimeDomainData: vi.fn(),
      });
      createBufferSource = () => ({
        ...makeNode(),
        buffer: null as AudioBuffer | null,
        playbackRate: makeParam(),
        start: sourceStartSpy,
        stop: vi.fn(),
      });
      decodeAudioData = vi.fn().mockReturnValue(decodePromise);
    }

    const origAudioCtx = (globalThis as { AudioContext?: typeof AudioContext }).AudioContext;
    const origFetch = globalThis.fetch;
    (globalThis as { AudioContext?: unknown }).AudioContext = MockAudioContext;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(16)),
    }) as unknown as typeof fetch;

    try {
      const engine = new WebAudioMixerEngine();
      const playPromise = engine.play([
        {
          clipId: 'c1',
          busId: 'dialogue',
          audioUrl: '/api/assets/a1/content',
          startSec: 0,
          durationSec: 1,
        },
      ]);

      // Allow ensureAudioContext & fetch to reach decodeAudioData
      await new Promise((r) => setTimeout(r, 10));
      engine.stop();
      resolveDecode({ sampleRate: 48000 } as AudioBuffer);
      await playPromise;

      expect(sourceStartSpy).not.toHaveBeenCalled();
      expect(engine.getState().isPlaying).toBe(false);
    } finally {
      (globalThis as { AudioContext?: typeof AudioContext }).AudioContext = origAudioCtx;
      globalThis.fetch = origFetch;
    }
  });

  it('M6-T5 regression [F-B08]: sanitizes NaN/Infinity clip timings and invalid sampleRate in renderMixdownWav without throwing', async () => {
    const engine = new WebAudioMixerEngine();
    const zeroRateRes = await engine.renderMixdownWav([], { durationSec: 2, sampleRate: 0 });
    expect(zeroRateRes.sampleRate).toBe(48000);
    expect(Number.isFinite(zeroRateRes.durationSec)).toBe(true);
    expect(zeroRateRes.bytes.length).toBeGreaterThan(44);

    const nanRateRes = await engine.renderMixdownWav(
      [
        { clipId: 'bad_inf', busId: 'dialogue', startSec: 0, durationSec: Number.POSITIVE_INFINITY },
        { clipId: 'bad_nan', busId: 'music', startSec: Number.NaN, durationSec: 2 },
        { clipId: 'good_clip', busId: 'sfx', startSec: 0, durationSec: 1.5 },
      ],
      { durationSec: Number.NaN, sampleRate: Number.NaN }
    );
    expect(nanRateRes.sampleRate).toBe(48000);
    expect(nanRateRes.durationSec).toBeCloseTo(1.5, 1);
    expect(nanRateRes.bytes.length).toBeGreaterThan(44);
    engine.dispose();
  });
});

