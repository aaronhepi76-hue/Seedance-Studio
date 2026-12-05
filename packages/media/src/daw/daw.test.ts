import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { SpottingSheetSchema, TimelineProjectSchema, parseXml } from '@seedance/core';
import {
  decodeWavToFloat32,
  encodeWavPcm16,
  parseWav,
  readZipMap,
  synthesizeAudioStemWav,
} from '../utils/index.js';
import {
  DAWBridgeError,
  DAWConnector,
  DAWConnectorRegistry,
  DAWExporter,
  OscUdpTransport,
  applyMixBusUpdate,
  decodeOscPacket,
  decodeVlq,
  encodeOscBundle,
  encodeOscMessage,
  encodeOscString,
  encodeVlq,
  exportDawProjectZip,
  exportMidiMarkers,
  exportReaperRpp,
  generateReaperLuaScript,
  generateWatchFolderCliMjs,
  generateWatchFolderShellScript,
  importMixdownToTimeline,
  parseMidi,
  quoteRppString,
  renderMultitrackMixdown,
  toggleMasterMixAB,
  type OscPacket,
} from './index.js';

const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'seedance-daw-test-'));
const openTransports: OscUdpTransport[] = [];
const activeRegistries: DAWConnectorRegistry[] = [];

afterEach(async () => {
  while (openTransports.length > 0) {
    await openTransports.pop()!.close();
  }
  while (activeRegistries.length > 0) {
    await activeRegistries.pop()!.disconnectAll();
  }
});

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function makeConstantWav(amplitude: number, durationSec = 0.25, sampleRate = 48000): Buffer {
  const frames = Math.round(durationSec * sampleRate);
  const left = new Float32Array(frames).fill(amplitude);
  const right = new Float32Array(frames).fill(amplitude);
  return encodeWavPcm16([left, right], sampleRate);
}

describe('F20 — PCM Multitrack Mixdown Engine', () => {
  it('applies dB gain, constant-power pan, mute/solo precedence, overlapping fades, and hot-sum soft limiting', async () => {
    const wavHalf = makeConstantWav(0.5, 0.2);

    // 1. Gain accuracy (-6 dB ≈ 0.501x)
    const gainTimeline = TimelineProjectSchema.parse({
      id: 'tl_gain',
      name: 'Gain Test',
      tracks: [
        {
          id: 't_dx',
          name: 'DX',
          kind: 'dialogue',
          volumeDb: -6,
          clips: [{ id: 'c1', trackId: 't_dx', assetId: 'a1', label: 'Tone', startSec: 0, durationSec: 0.2 }],
        },
      ],
    });
    const gainRes = await renderMultitrackMixdown(gainTimeline, {
      assetResolver: () => wavHalf,
      limiter: 'hard',
    });
    expect(gainRes.peakLinear).toBeCloseTo(0.5 * Math.pow(10, -6 / 20), 2);

    // 2. Stereo Pan (-1 => right silent; +1 => left silent)
    const panLeftTl = TimelineProjectSchema.parse({
      id: 'tl_pan_l',
      name: 'Pan Left',
      tracks: [
        {
          id: 't_dx',
          name: 'DX',
          kind: 'dialogue',
          pan: -1,
          clips: [{ id: 'c1', trackId: 't_dx', assetId: 'a1', label: 'Tone', startSec: 0, durationSec: 0.1 }],
        },
      ],
    });
    const panLeftRes = await renderMultitrackMixdown(panLeftTl, { assetResolver: () => wavHalf });
    const decL = decodeWavToFloat32(panLeftRes.wavBuffer);
    expect(Math.abs(decL.channels[0]![1000]!)).toBeGreaterThan(0.45);
    expect(Math.abs(decL.channels[1]![1000]!)).toBeLessThan(0.001);

    // 3. Mute vs Solo precedence (solo silences non-solo; solo+muted stays silent; master muted => silence)
    const soloTl = TimelineProjectSchema.parse({
      id: 'tl_solo',
      name: 'Solo Test',
      tracks: [
        {
          id: 't_dx',
          name: 'DX',
          kind: 'dialogue',
          solo: true,
          muted: true, // muted overrides solo
          clips: [{ id: 'c1', trackId: 't_dx', assetId: 'a1', label: 'DX', startSec: 0, durationSec: 0.1 }],
        },
        {
          id: 't_mx',
          name: 'MX',
          kind: 'music',
          solo: false,
          clips: [{ id: 'c2', trackId: 't_mx', assetId: 'a1', label: 'MX', startSec: 0, durationSec: 0.1 }],
        },
      ],
    });
    const soloRes = await renderMultitrackMixdown(soloTl, { assetResolver: () => wavHalf });
    expect(soloRes.peakLinear).toBe(0);

    // 4. Overlapping fade clamping & hot sum (+12 dB x 4 tracks) never wraps int16
    const hotTl = TimelineProjectSchema.parse({
      id: 'tl_hot',
      name: 'Hot Sum',
      tracks: [0, 1, 2, 3].map((i) => ({
        id: `t_${i}`,
        name: `Track ${i}`,
        kind: 'sfx' as const,
        volumeDb: 12,
        clips: [
          {
            id: `c_${i}`,
            trackId: `t_${i}`,
            assetId: 'a1',
            label: 'Hot',
            startSec: 0,
            durationSec: 0.2,
            fadeInSec: 0.15,
            fadeOutSec: 0.15, // sum 0.30 > 0.20 duration -> clamped proportionally
          },
        ],
      })),
    });
    const hotRes = await renderMultitrackMixdown(hotTl, { assetResolver: () => makeConstantWav(0.8, 0.2) });
    expect(hotRes.peakLinear).toBeLessThanOrEqual(1.0);
    const hotDec = decodeWavToFloat32(hotRes.wavBuffer);
    // Start and end of fade must be near 0, middle positive (never wrapped negative!)
    expect(Math.abs(hotDec.channels[0]![0]!)).toBeLessThan(0.01);
    expect(hotDec.channels[0]![Math.floor(hotDec.channels[0]!.length / 2)]!).toBeGreaterThan(0.9);

    // 5. Empty timeline -> valid 1.0s silent WAV + warning
    const emptyRes = await renderMultitrackMixdown(
      TimelineProjectSchema.parse({ id: 'tl_empty', name: 'Empty' })
    );
    expect(emptyRes.durationSec).toBeCloseTo(1.0, 4);
    expect(emptyRes.warnings.length).toBeGreaterThan(0);
    expect(parseWav(emptyRes.wavBuffer).valid).toBe(true);
  });
});

describe('F20 — DAWExporter (.dawproject, stems-zip, .rpp, .mid, + NLE delegation)', () => {
  const sampleTimeline = TimelineProjectSchema.parse({
    id: 'tl_daw_1',
    projectId: 'proj_daw',
    name: 'Tom & Jerry <"Score">',
    fps: 24,
    sampleRate: 48000,
    tracks: [
      {
        id: 't_dx',
        name: 'Dialogue "Hero"',
        kind: 'dialogue',
        clips: [{ id: 'c_dx', trackId: 't_dx', label: 'Line 1 & 2', startSec: 0.2, durationSec: 0.8 }],
      },
      {
        id: 't_sfx',
        name: "SFX 'Impacts'",
        kind: 'sfx',
        clips: [{ id: 'c_sfx', trackId: 't_sfx', label: 'Door\nSlam', startSec: 0.5, durationSec: 0.6 }],
      },
      {
        id: 't_amb',
        name: 'Ambience',
        kind: 'ambience',
        clips: [{ id: 'c_amb', trackId: 't_amb', label: 'Room Tone', startSec: 0, durationSec: 1.5 }],
      },
      {
        id: 't_mx',
        name: 'Music',
        kind: 'music',
        clips: [{ id: 'c_mx', trackId: 't_mx', label: 'Cue 1M1', startSec: 0, durationSec: 1.5 }],
      },
    ],
    markers: [
      { id: 'm2', timeSec: 1.2, label: 'Second Marker' },
      { id: 'm1', timeSec: 0.3, label: 'First & Marker' },
    ],
  });

  it('exports valid .dawproject v1.0 ZIP verified by real unzip -t, parseXml, and parseWav', async () => {
    const exporter = new DAWExporter();
    const out = await exporter.export({ timeline: sampleTimeline, format: 'dawproject' });
    expect(out.filename.endsWith('.dawproject')).toBe(true);

    const zipPath = path.join(tmpDir, 'test.dawproject');
    writeFileSync(zipPath, out.buffer);
    expect(execFileSync('/usr/bin/unzip', ['-t', zipPath], { encoding: 'utf8' })).toContain(
      'No errors detected'
    );

    const map = readZipMap(out.buffer);
    const metaXml = map.get('metadata.xml')!.toString('utf8');
    const projXml = map.get('project.xml')!.toString('utf8');
    expect(() => parseXml(metaXml)).not.toThrow();
    const projDoc = parseXml(projXml);
    expect(projDoc.tag).toBe('Project');
    expect(projDoc.attributes.version).toBe('1.0');

    const wavKeys = Array.from(map.keys()).filter((k) => k.startsWith('audio/') && k.endsWith('.wav'));
    expect(wavKeys.length).toBe(4);
    for (const k of wavKeys) {
      const parsed = parseWav(map.get(k)!);
      expect(parsed.valid).toBe(true);
      expect(parsed.metadata?.sampleRate).toBe(48000);
    }

    // Clip with sourceInSec > 0 synthesizes WAV >= sourceInSec + durationSec
    const offsetTl = TimelineProjectSchema.parse({
      id: 'tl_offset',
      name: 'Offset Test',
      tracks: [
        {
          id: 't_dx',
          name: 'DX',
          kind: 'dialogue',
          clips: [
            {
              id: 'c_off',
              trackId: 't_dx',
              label: 'Offset Line',
              startSec: 0,
              durationSec: 1.0,
              sourceInSec: 2.0,
              sourceOutSec: 3.0,
            },
          ],
        },
      ],
    });
    const offsetOut = await exporter.export({ timeline: offsetTl, format: 'dawproject' });
    const offsetMap = readZipMap(offsetOut.buffer);
    const offsetWavKey = Array.from(offsetMap.keys()).find((k) => k.endsWith('.wav'))!;
    const offsetWav = parseWav(offsetMap.get(offsetWavKey)!);
    expect(offsetWav.valid).toBe(true);
    expect(offsetWav.metadata!.durationSec).toBeGreaterThanOrEqual(3.0 - 1e-4);
    expect(offsetMap.get('project.xml')!.toString('utf8')).toContain('duration="3.000000"');
  });

  it('exports time-aligned WAV stem bundle ZIP verified by unzip -t with equal-length stems & spotting sheet', async () => {
    const exporter = new DAWExporter();
    const out = await exporter.export({ timeline: sampleTimeline, format: 'stems-zip' });

    const zipPath = path.join(tmpDir, 'stems.zip');
    writeFileSync(zipPath, out.buffer);
    expect(execFileSync('/usr/bin/unzip', ['-t', zipPath], { encoding: 'utf8' })).toContain(
      'No errors detected'
    );

    const map = readZipMap(out.buffer);
    const stemNames = [
      '00_Guide_Mix.wav',
      '01_Dialogue.wav',
      '02_SFX.wav',
      '03_Ambience.wav',
      '04_Music.wav',
    ];
    const frameCounts = new Set<number>();
    for (const name of stemNames) {
      const buf = map.get(name);
      expect(buf).toBeDefined();
      const parsed = parseWav(buf!);
      expect(parsed.valid).toBe(true);
      expect(parsed.metadata?.sampleRate).toBe(48000);
      frameCounts.add(parsed.metadata!.frameCount);
    }
    expect(frameCounts.size).toBe(1); // All 5 stems have identical frame count

    const csv = map.get('spotting-sheet.csv')!.toString('utf8');
    expect(csv.split(/\r?\n/).filter((l) => l.trim().length > 0).length).toBeGreaterThanOrEqual(2);
    const sheetJson = JSON.parse(map.get('spotting-sheet.json')!.toString('utf8'));
    expect(() => SpottingSheetSchema.parse(sheetJson)).not.toThrow();
    expect(map.has('manifest.json')).toBe(true);
  });

  it('exports valid REAPER .rpp with safe quoting and balanced chunk nesting', async () => {
    expect(quoteRppString('Plain')).toBe('Plain');
    expect(quoteRppString('Has Space')).toBe('"Has Space"');
    expect(quoteRppString('Has "Quote"')).toBe('\'Has "Quote"\'');
    expect(quoteRppString(`Has "Both" 'Quotes'\nLine2`)).toBe("`Has \"Both\" 'Quotes' Line2`");

    const exporter = new DAWExporter();
    const out = await exporter.export({ timeline: sampleTimeline, format: 'rpp' });
    const text = out.content!;
    expect(text).toContain('<REAPER_PROJECT');
    expect(text).toContain('SAMPLERATE 48000');
    expect(text).toContain('<TRACK ');
    expect(text).toContain('<ITEM');
    expect(text).toContain('<SOURCE WAVE');

    // Verify balanced chunk depth
    let depth = 0;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith('<')) depth += 1;
      else if (line === '>') depth -= 1;
      expect(depth).toBeGreaterThanOrEqual(0);
    }
    expect(depth).toBe(0);
  });

  it('exports binary SMF Type 1 .mid with VLQ boundaries, sorted markers/cues, tempo, SMPTE, and FF 2F 00', async () => {
    for (const v of [0, 127, 128, 16383, 16384, 0x0fffffff]) {
      const enc = encodeVlq(v);
      const dec = decodeVlq(enc, 0);
      expect(dec.value).toBe(v);
      expect(dec.nextOffset).toBe(enc.length);
    }

    const exporter = new DAWExporter();
    const out = await exporter.export({ timeline: sampleTimeline, format: 'midi', bpm: 120 });
    const parsed = parseMidi(out.buffer);
    expect(parsed.format).toBe(1);
    expect(parsed.numTracks).toBe(2);
    expect(parsed.tempoMicros).toBe(500000);
    expect(parsed.smpteFps).toBe(24);
    expect(parsed.tracks.every((t) => t.hasEndOfTrack)).toBe(true);
    // Markers must be sorted chronologically despite unsorted input
    expect(parsed.markers.map((m) => m.text)).toEqual(['First & Marker', 'Second Marker']);
    expect(parsed.markers[0]!.tick).toBeLessThan(parsed.markers[1]!.tick);
    expect(parsed.textCues.length).toBe(4);
  });

  it('delegates otio, fcpxml, and edl through unified DAWExporter.export()', async () => {
    const exporter = new DAWExporter();
    for (const fmt of ['otio', 'fcpxml', 'edl'] as const) {
      const res = await exporter.export({ timeline: sampleTimeline, format: fmt });
      expect(res.format).toBe(fmt);
      expect(res.buffer.length).toBeGreaterThan(20);
    }
  });
});

describe('F20 — OSC 1.0 Codec, Live UDP Loopback, Companion Bridge & Round-Trip Mixdown A/B', () => {
  it('enforces exact OSC 1.0 4-byte null padding, blob padding, types, and #bundle round-trip', () => {
    expect(encodeOscString('/bar').length).toBe(8); // 4 bytes + 4 null bytes
    expect(encodeOscString('/play').length).toBe(8); // 5 bytes + 3 null bytes

    const msgBuf = encodeOscMessage('/test/all', [
      { type: 'i', value: 42 },
      { type: 'f', value: 0.75 },
      { type: 's', value: 'hello' },
      { type: 'b', value: Buffer.from([1, 2, 3, 4]) }, // 4 bytes -> 0 pad bytes
      { type: 'T', value: true },
      { type: 'F', value: false },
    ]);
    const decoded = decodeOscPacket(msgBuf);
    expect(decoded.kind).toBe('message');
    if (decoded.kind === 'message') {
      expect(decoded.address).toBe('/test/all');
      expect(decoded.args[0]).toEqual({ type: 'i', value: 42 });
      expect(decoded.args[1]?.type).toBe('f');
      expect(decoded.args[2]).toEqual({ type: 's', value: 'hello' });
      expect(decoded.args[3]).toEqual({ type: 'b', value: Buffer.from([1, 2, 3, 4]) });
      expect(decoded.args[4]).toEqual({ type: 'T', value: true });
      expect(decoded.args[5]).toEqual({ type: 'F', value: false });
    }

    const bundleBuf = encodeOscBundle([
      encodeOscMessage('/play', [{ type: 'i', value: 1 }]),
      encodeOscMessage('/time', [{ type: 'f', value: 12.5 }]),
    ]);
    const decodedBundle = decodeOscPacket(bundleBuf);
    expect(decodedBundle.kind).toBe('bundle');
    if (decodedBundle.kind === 'bundle') {
      expect(decodedBundle.elements).toHaveLength(2);
    }
  });

  it('delivers live localhost UDP OSC packets for REAPER, AbletonOSC, and Custom presets', async () => {
    const received: OscPacket[] = [];
    const receiver = new OscUdpTransport({
      host: '127.0.0.1',
      listenPort: 0,
      onPacket: (pkt) => received.push(pkt),
    });
    openTransports.push(receiver);
    const { port } = await receiver.open();

    const registry = new DAWConnectorRegistry();
    activeRegistries.push(registry);

    registry.register({
      id: 'conn_reaper',
      name: 'REAPER Local',
      dawPreset: 'reaper',
      transport: 'osc',
      host: '127.0.0.1',
      sendPort: port,
      enabled: true,
    });
    registry.register({
      id: 'conn_ableton',
      name: 'AbletonOSC',
      dawPreset: 'ableton',
      transport: 'osc',
      host: '127.0.0.1',
      sendPort: port,
      enabled: true,
    });
    registry.register({
      id: 'conn_custom',
      name: 'Custom OSC',
      dawPreset: 'custom',
      transport: 'osc',
      host: '127.0.0.1',
      sendPort: port,
      oscAddressMap: { volume: '/mixer/ch/{track}/fader' },
      enabled: true,
    });

    await registry.executeSyncCommand({ connectorId: 'conn_reaper', action: 'play' });
    await registry.executeSyncCommand({
      connectorId: 'conn_reaper',
      action: 'track_param',
      trackIndex: 0,
      param: 'pan',
      value: 0,
    });
    await registry.executeSyncCommand({ connectorId: 'conn_ableton', action: 'seek', timeSec: 10, bpm: 120 });
    await registry.executeSyncCommand({
      connectorId: 'conn_ableton',
      action: 'track_param',
      trackIndex: 0,
      param: 'volume',
      value: 0.8,
    });
    await registry.executeSyncCommand({
      connectorId: 'conn_custom',
      action: 'track_param',
      trackIndex: 2,
      param: 'volume',
      value: 0.6,
    });

    // Wait briefly for loopback UDP delivery
    const deadline = Date.now() + 2000;
    while (received.length < 5 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }

    expect(received.length).toBe(5);
    const addrs = received.map((p) => (p.kind === 'message' ? p.address : 'bundle'));
    expect(addrs).toContain('/play');
    expect(addrs).toContain('/track/1/pan');
    expect(addrs).toContain('/live/song/set/current_song_time');
    expect(addrs).toContain('/live/track/set/volume');
    expect(addrs).toContain('/mixer/ch/3/fader');

    const reaperPan = received.find((p) => p.kind === 'message' && p.address === '/track/1/pan');
    if (reaperPan?.kind === 'message' && reaperPan.args[0]?.type === 'f') {
      expect(reaperPan.args[0].value).toBeCloseTo(0.5, 4); // center pan = 0.5 in REAPER
    }

    const abletonSeek = received.find(
      (p) => p.kind === 'message' && p.address === '/live/song/set/current_song_time'
    );
    if (abletonSeek?.kind === 'message' && abletonSeek.args[0]?.type === 'f') {
      expect(abletonSeek.args[0].value).toBeCloseTo(20, 4); // 10s @ 120bpm = 20 beats
    }
  });

  it('supports HTTP/WS Companion bridge with injectable fetch and generates companion scripts', async () => {
    const calls: string[] = [];
    const registry = new DAWConnectorRegistry({
      fetchImpl: async (input) => {
        calls.push(String(input));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    activeRegistries.push(registry);

    registry.register({
      id: 'conn_http',
      name: 'HTTP Bridge',
      dawPreset: 'logic',
      transport: 'http-ws-bridge',
      bridgeUrl: 'http://127.0.0.1:4199',
      enabled: true,
    });

    await registry.executeSyncCommand({ connectorId: 'conn_http', action: 'connect' });
    await registry.executeSyncCommand({ connectorId: 'conn_http', action: 'play' });
    await registry.executeSyncCommand({
      connectorId: 'conn_http',
      action: 'track_param',
      trackIndex: 1,
      param: 'mute',
      value: true,
    });
    expect(calls).toEqual([
      'http://127.0.0.1:4199/health',
      'http://127.0.0.1:4199/transport',
      'http://127.0.0.1:4199/track',
    ]);

    expect(generateReaperLuaScript({ projectId: 'p1' })).toContain('reaper.InsertMedia');
    expect(generateWatchFolderCliMjs({ projectId: 'p1' })).toContain('/api/projects/');
    expect(generateWatchFolderShellScript({ projectId: 'p1' })).toContain('#!/usr/bin/env bash');

    // Adversarial shell & Lua escaping regression (quotes, command substitution, newlines)
    const trickyOpts = {
      projectId: 'proj"1\nprint("pwn")',
      studioApiUrl: 'http://127.0.0.1:4173',
      watchFolderPath: '/tmp/my "daw" $(echo pwned)',
    };
    const trickySh = generateWatchFolderShellScript(trickyOpts);
    const shPath = path.join(tmpDir, 'tricky-watch.sh');
    writeFileSync(shPath, trickySh, 'utf8');
    // bash -n syntax check must succeed with exit 0
    expect(() => execFileSync('bash', ['-n', shPath], { encoding: 'utf8' })).not.toThrow();
    // Evaluating the exported vars in bash must NOT execute $(echo pwned)
    const evalOut = execFileSync(
      'bash',
      [
        '-c',
        `${trickySh.split('\n').filter((l) => !l.startsWith('exec node')).join('\n')}\nprintf '%s' "$SEEDANCE_WATCH_FOLDER"`,
      ],
      { encoding: 'utf8' }
    );
    expect(evalOut).toBe('/tmp/my "daw" $(echo pwned)');

    const trickyLua = generateReaperLuaScript(trickyOpts);
    // Project ID comment must remain single-line (no injected print("pwn") statement line)
    expect(trickyLua.split('\n').some((l) => l.trim().startsWith('print('))).toBe(false);
    expect(trickyLua).toContain('local WATCH_DIR = "/tmp/my \\"daw\\" $(echo pwned)"');
  });

  it('validates Round-Trip Mixdown WAV import and guarantees idempotent 1-click A/B stem mute toggle', () => {
    const tl = TimelineProjectSchema.parse({
      id: 'tl_ab',
      name: 'AB Test',
      tracks: [
        { id: 't_dx', name: 'DX', kind: 'dialogue', muted: false, clips: [] },
        { id: 't_sfx', name: 'SFX', kind: 'sfx', muted: false, clips: [] },
        { id: 't_amb', name: 'Ambience', kind: 'ambience', muted: true, clips: [] }, // Pre-muted!
        { id: 't_mx', name: 'Music', kind: 'music', muted: false, clips: [] },
      ],
    });

    // Rejects invalid WAV buffer
    expect(() => importMixdownToTimeline(tl, Buffer.from('corrupt'))).toThrow(/Invalid DAW mixdown WAV/);

    // Accepts valid 48kHz WAV
    const mixWav = synthesizeAudioStemWav({ durationSec: 2.0, subtype: 'mixdown', seedKey: 'ab' });
    const imported = importMixdownToTimeline(tl, mixWav, {
      filename: 'master_bounce.wav',
      activateMasterMix: true,
    });

    expect(imported.wavMetadata.durationSec).toBeCloseTo(2.0, 4);
    expect(imported.masterMixActive).toBe(true);

    // Calling enable=true a SECOND time must be idempotent and NOT clobber saved pre-muted state!
    const afterDoubleEnable = toggleMasterMixAB(imported.timeline, true);
    expect(afterDoubleEnable.tracks.find((t) => t.kind === 'master_mix')!.muted).toBe(false);
    expect(afterDoubleEnable.tracks.find((t) => t.id === 't_dx')!.muted).toBe(true);
    expect(afterDoubleEnable.tracks.find((t) => t.id === 't_amb')!.muted).toBe(true);

    // Toggling off restores exact pre-A/B mute booleans (ambience stays muted, others unmuted!)
    const restored = toggleMasterMixAB(afterDoubleEnable, false);
    expect(restored.tracks.find((t) => t.kind === 'master_mix')!.muted).toBe(true);
    expect(restored.tracks.find((t) => t.id === 't_dx')!.muted).toBe(false);
    expect(restored.tracks.find((t) => t.id === 't_sfx')!.muted).toBe(false);
    expect(restored.tracks.find((t) => t.id === 't_mx')!.muted).toBe(false);
    expect(restored.tracks.find((t) => t.id === 't_amb')!.muted).toBe(true);

    // Scenario 1: false -> true -> true -> false starting from activateMasterMix: false preserves pre-muted ambience
    const inactiveImp = importMixdownToTimeline(tl, mixWav, { activateMasterMix: false });
    const f1 = toggleMasterMixAB(inactiveImp.timeline, false);
    expect(f1.tracks.find((t) => t.id === 't_amb')!.muted).toBe(true);
    const t1 = toggleMasterMixAB(f1, true);
    const t2 = toggleMasterMixAB(t1, true);
    const f2 = toggleMasterMixAB(t2, false);
    expect(f2.tracks.find((t) => t.id === 't_amb')!.muted).toBe(true);
    expect(f2.tracks.find((t) => t.id === 't_dx')!.muted).toBe(false);

    // Scenario 2: true -> false -> user manually mutes t_dx -> redundant false preserves manual mute
    const edited = structuredClone(restored);
    edited.tracks.find((t) => t.id === 't_dx')!.muted = true;
    const afterRedundantFalse = toggleMasterMixAB(edited, false);
    expect(afterRedundantFalse.tracks.find((t) => t.id === 't_dx')!.muted).toBe(true);
    expect(afterRedundantFalse.tracks.find((t) => t.id === 't_amb')!.muted).toBe(true);
  });

  it('deactivates Master Mix, restores saved stem mutes, and updates dawMixdownAssetId when re-importing with activateMasterMix: false while active', () => {
    const baseTl = TimelineProjectSchema.parse({
      id: 'tl_probe_2d',
      name: 'Probe 2D Regression',
      tracks: [
        { id: 't_dx', name: 'DX', kind: 'dialogue', muted: false, clips: [] },
        { id: 't_sfx', name: 'SFX', kind: 'sfx', muted: false, clips: [] },
        { id: 't_amb', name: 'Ambience', kind: 'ambience', muted: true, clips: [] },
        { id: 't_mx', name: 'Music', kind: 'music', muted: false, clips: [] },
      ],
    });

    const wav1 = synthesizeAudioStemWav({ durationSec: 1.0, subtype: 'mixdown', seedKey: 'probe-2d-v1' });
    const wav2 = synthesizeAudioStemWav({ durationSec: 1.25, subtype: 'mixdown', seedKey: 'probe-2d-v2' });
    const wav3 = synthesizeAudioStemWav({ durationSec: 1.5, subtype: 'mixdown', seedKey: 'probe-2d-v3' });

    // 1. Initial active import (mix_v1)
    const imp1 = importMixdownToTimeline(baseTl, wav1, {
      activateMasterMix: true,
      assetId: 'mix_v1',
    });
    expect(imp1.masterMixActive).toBe(true);
    const masterTrack1 = imp1.timeline.tracks.find((t) => t.kind === 'master_mix')!;
    const masterBus1 = imp1.timeline.mixBuses?.find((b) => b.kind === 'master');
    expect(masterBus1).toBeDefined();
    expect(masterTrack1.muted).toBe(false);
    expect(imp1.timeline.tracks.find((t) => t.id === 't_dx')!.muted).toBe(true);
    expect(imp1.timeline.tracks.find((t) => t.id === 't_amb')!.muted).toBe(true);
    expect(masterBus1!.useDawMixdown).toBe(true);
    expect(masterBus1!.dawMixdownAssetId).toBe('mix_v1');
    expect(masterTrack1.clips[0]!.metadata?.abMasterMixActive).toBe(true);

    // 2. Active -> Active re-import (mix_v2) keeps active state and updates asset ID without clobbering saved mutes
    const imp2 = importMixdownToTimeline(imp1.timeline, wav2, {
      activateMasterMix: true,
      assetId: 'mix_v2',
    });
    expect(imp2.masterMixActive).toBe(true);
    expect(imp2.timeline.mixBuses?.find((b) => b.kind === 'master')?.dawMixdownAssetId).toBe('mix_v2');

    // 3. Active -> Inactive re-import (mix_v3 with activateMasterMix: false)
    const imp3 = importMixdownToTimeline(imp2.timeline, wav3, {
      activateMasterMix: false,
      assetId: 'mix_v3',
    });
    const masterTrack3 = imp3.timeline.tracks.find((t) => t.kind === 'master_mix')!;
    const masterBus3 = imp3.timeline.mixBuses?.find((b) => b.kind === 'master');
    expect(masterBus3).toBeDefined();

    expect(imp3.masterMixActive).toBe(false);
    expect(masterTrack3.muted).toBe(true);
    expect(imp3.timeline.tracks.find((t) => t.id === 't_dx')!.muted).toBe(false);
    expect(imp3.timeline.tracks.find((t) => t.id === 't_sfx')!.muted).toBe(false);
    expect(imp3.timeline.tracks.find((t) => t.id === 't_mx')!.muted).toBe(false);
    expect(imp3.timeline.tracks.find((t) => t.id === 't_amb')!.muted).toBe(true);
    expect(masterBus3!.useDawMixdown).toBe(false);
    expect(masterTrack3.clips[0]!.metadata?.abMasterMixActive).toBe(false);
    expect(masterBus3!.dawMixdownAssetId).toBe('mix_v3');

    // 4. Subsequent toggle true -> false works cleanly and still preserves mix_v3 & stem mutes
    const toggledOn = toggleMasterMixAB(imp3.timeline, true);
    expect(toggledOn.tracks.find((t) => t.kind === 'master_mix')!.muted).toBe(false);
    expect(toggledOn.tracks.find((t) => t.id === 't_dx')!.muted).toBe(true);
    expect(toggledOn.tracks.find((t) => t.id === 't_amb')!.muted).toBe(true);
    expect(toggledOn.mixBuses?.find((b) => b.kind === 'master')?.useDawMixdown).toBe(true);
    expect(toggledOn.mixBuses?.find((b) => b.kind === 'master')?.dawMixdownAssetId).toBe('mix_v3');

    const toggledOff = toggleMasterMixAB(toggledOn, false);
    expect(toggledOff.tracks.find((t) => t.kind === 'master_mix')!.muted).toBe(true);
    expect(toggledOff.tracks.find((t) => t.id === 't_dx')!.muted).toBe(false);
    expect(toggledOff.tracks.find((t) => t.id === 't_sfx')!.muted).toBe(false);
    expect(toggledOff.tracks.find((t) => t.id === 't_mx')!.muted).toBe(false);
    expect(toggledOff.tracks.find((t) => t.id === 't_amb')!.muted).toBe(true);
    expect(toggledOff.mixBuses?.find((b) => b.kind === 'master')?.useDawMixdown).toBe(false);
    expect(toggledOff.mixBuses?.find((b) => b.kind === 'master')?.dawMixdownAssetId).toBe('mix_v3');
  });

  it('M6-T1 regression: emits Track 0 0xFF 0x06 MIDI markers from spottingSheet/fallback when timeline.markers is empty and auto-creates canonical MixBusState entries by kind', async () => {
    const emptyMarkersTl = TimelineProjectSchema.parse({
      id: 'tl_midi_fallback',
      name: 'MIDI Fallback Test',
      fps: 24,
      tracks: [
        { id: 'v1', name: 'Video 1', kind: 'video', clips: [] },
        { id: 'a_dx', name: 'Dialogue', kind: 'dialogue', clips: [] },
        { id: 'a_mx', name: 'Music', kind: 'music', clips: [] },
      ],
      markers: [],
    });

    const spotting = SpottingSheetSchema.parse({
      projectId: 'proj_midi',
      fps: 24,
      timecodeFormat: 'SMPTE-24-NDF',
      audioMode: 'silent_for_daw',
      suppressSeedanceBgm: true,
      generateSeedanceAudio: false,
      totalFrames: 96,
      totalDurationTc: '00:00:04:00',
      stemCounts: { DX: 0, BG: 0, FOLEY: 0, SFX: 0, MX: 1 },
      cues: [
        {
          cueId: '1M1',
          stem: 'MX',
          tcIn: '00:00:00:00',
          tcOut: '00:00:04:00',
          framesIn: 0,
          framesOut: 96,
          durationFrames: 96,
          durationSec: 4,
          sceneId: 'sc_1',
          shotId: 'sh_1',
          description: 'Opening drone',
          audioSource: 'daw-mix',
        },
      ],
    });

    const midiWithSpotting = await exportMidiMarkers({
      timeline: emptyMarkersTl,
      spottingSheet: spotting,
    });
    const parsedWithSpotting = parseMidi(midiWithSpotting.buffer);
    expect(parsedWithSpotting.markers.length).toBeGreaterThanOrEqual(1);
    expect(parsedWithSpotting.markers[0]?.text).toContain('1M1');

    const midiEmpty = await exportMidiMarkers({ timeline: emptyMarkersTl });
    const parsedEmpty = parseMidi(midiEmpty.buffer);
    expect(parsedEmpty.markers.length).toBe(1);
    expect(parsedEmpty.markers[0]?.text).toContain('00:00:00:00');

    // applyMixBusUpdate matches by track kind and auto-creates canonical dialogue & music buses
    const r1 = applyMixBusUpdate(emptyMarkersTl, {
      trackId: 'dialogue',
      volumeDb: -2,
      eq: { lowDb: -3, midDb: 2, highDb: 1 },
    });
    const r2 = applyMixBusUpdate(r1.timeline, {
      trackId: 'music',
      volumeDb: -12,
      muted: false,
    });
    expect(r2.timeline.tracks.find((t) => t.id === 'a_dx')?.volumeDb).toBe(-2);
    expect(r2.timeline.tracks.find((t) => t.id === 'a_mx')?.volumeDb).toBe(-12);
    expect(r2.timeline.mixBuses?.find((b) => b.kind === 'dialogue')?.volumeDb).toBe(-2);
    expect(r2.timeline.mixBuses?.find((b) => b.kind === 'music')?.volumeDb).toBe(-12);
  });

  it('M6-T2 regression: http-ws-bridge enforces bounded bridgeTimeoutMs and throws typed DAWBridgeError', async () => {
    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'TimeoutError';
          reject(err);
        });
      });

    const registry = new DAWConnectorRegistry({
      fetchImpl: hangingFetch,
      bridgeTimeoutMs: 80,
    });
    activeRegistries.push(registry);

    registry.register({
      id: 'conn_timeout',
      name: 'Timeout Bridge',
      dawPreset: 'reaper',
      transport: 'http-ws-bridge',
      bridgeUrl: 'http://127.0.0.1:49998',
      enabled: true,
    });

    const start = Date.now();
    await expect(
      registry.executeSyncCommand({ connectorId: 'conn_timeout', action: 'play' })
    ).rejects.toMatchObject({
      name: 'DAWBridgeError',
      code: 'DAW_BRIDGE_TIMEOUT',
    });
    expect(Date.now() - start).toBeLessThan(1500);

    const failingRegistry = new DAWConnectorRegistry({
      fetchImpl: async () => {
        throw new TypeError('fetch failed');
      },
    });
    activeRegistries.push(failingRegistry);
    failingRegistry.register({
      id: 'conn_refused',
      name: 'Refused Bridge',
      dawPreset: 'reaper',
      transport: 'http-ws-bridge',
      bridgeUrl: 'http://127.0.0.1:1',
      enabled: true,
    });
    let errCaught: unknown;
    try {
      await failingRegistry.executeSyncCommand({ connectorId: 'conn_refused', action: 'play' });
    } catch (err) {
      errCaught = err;
    }
    expect(errCaught).toBeInstanceOf(DAWBridgeError);
    expect((errCaught as DAWBridgeError).code).toBe('DAW_BRIDGE_UNREACHABLE');
  });

  it('M6-T3 regression: applyMixBusUpdate(-6 dB) + renderMultitrackMixdown attenuates by ~6 dB (not ~12 dB) and applies pan once', async () => {
    const baseTimeline = TimelineProjectSchema.parse({
      id: 'tl_gain_check',
      name: 'Gain Check',
      tracks: [
        {
          id: 'a_dx',
          name: 'Dialogue',
          kind: 'dialogue',
          volumeDb: 0,
          pan: 0,
          clips: [
            {
              id: 'clip_dx_1',
              trackId: 'a_dx',
              label: 'Line 1',
              startSec: 0,
              durationSec: 1.5,
              sourceInSec: 0,
              sourceOutSec: 1.5,
              speed: 1,
              volumeDb: 0,
              pan: 0,
            },
          ],
        },
      ],
      mixBuses: [
        { busId: 'bus_dialogue', name: 'Dialogue', kind: 'dialogue', volumeDb: 0, pan: 0, muted: false, solo: false },
        { busId: 'bus_master', name: 'Master', kind: 'master', volumeDb: 0, pan: 0, muted: false, solo: false },
      ],
    });

    const baseline = await renderMultitrackMixdown(baseTimeline, { synthesizeMissing: true });
    const updated = applyMixBusUpdate(baseTimeline, {
      trackId: 'dialogue',
      volumeDb: -6,
      pan: 0,
    });
    const attenuated = await renderMultitrackMixdown(updated.timeline, { synthesizeMissing: true });

    const deltaRmsDb = baseline.rmsDb - attenuated.rmsDb;
    expect(deltaRmsDb).toBeGreaterThan(5.4);
    expect(deltaRmsDb).toBeLessThan(6.6);
  });

  it('M6-T3 Wave 1 regression: master_mix track + applyMixBusUpdate(master_mix, -6 dB) attenuates by ~6 dB (not ~12 dB)', async () => {
    const masterMixTimeline = TimelineProjectSchema.parse({
      id: 'tl_master_mix_gain',
      name: 'Master Mix Gain Check',
      tracks: [
        {
          id: 'trk_master_mix',
          name: 'Master Mix',
          kind: 'master_mix',
          volumeDb: 0,
          pan: 0,
          muted: false,
          clips: [
            {
              id: 'clip_master_1',
              trackId: 'trk_master_mix',
              label: 'External Master Mixdown',
              startSec: 0,
              durationSec: 1.5,
              sourceInSec: 0,
              sourceOutSec: 1.5,
              speed: 1,
              volumeDb: 0,
              pan: 0,
            },
          ],
        },
      ],
      mixBuses: [
        { busId: 'bus_master', name: 'Master', kind: 'master', volumeDb: 0, pan: 0, muted: false, solo: false },
      ],
    });

    const baseline = await renderMultitrackMixdown(masterMixTimeline, { synthesizeMissing: true });
    const updated = applyMixBusUpdate(masterMixTimeline, {
      trackId: 'master_mix',
      volumeDb: -6,
      pan: 0,
    });
    const attenuated = await renderMultitrackMixdown(updated.timeline, { synthesizeMissing: true });

    const deltaRmsDb = baseline.rmsDb - attenuated.rmsDb;
    expect(deltaRmsDb).toBeGreaterThan(5.4);
    expect(deltaRmsDb).toBeLessThan(6.6);
  });

  it('M6-T4 regression [P0-1]: stems-zip bounces to timeline maxClipEnd when clips exist despite long spottingSheet, and falls back to spottingSheet when timeline is empty', async () => {
    const exporter = new DAWExporter();
    const longSpotting = SpottingSheetSchema.parse({
      projectId: 'proj_long_spot',
      fps: 24,
      timecodeFormat: 'SMPTE-24-NDF',
      audioMode: 'silent_for_daw',
      suppressSeedanceBgm: true,
      generateSeedanceAudio: false,
      totalFrames: 24 * 82, // 82 seconds planned script
      totalDurationTc: '00:01:22:00',
      cues: [
        {
          cueId: '1D1',
          reel: 1,
          stem: 'DX',
          framesIn: 0,
          framesOut: 96,
          tcIn: '00:00:00:00',
          tcOut: '00:00:04:00',
          durationFrames: 96,
          durationSec: 4,
          sceneId: 'sc_01',
          shotId: 'sh_1',
          shotCode: '1A',
          audioSource: 'daw-mix',
          syncToleranceFrames: 2,
          description: 'Opening line',
        },
      ],
      stemCounts: { DX: 1, BG: 0, FOLEY: 0, SFX: 0, MX: 0 },
      warnings: [],
    });

    const shortTimeline = TimelineProjectSchema.parse({
      id: 'tl_short_8s',
      projectId: 'proj_long_spot',
      name: 'Short 2s Cut',
      fps: 24,
      sampleRate: 48000,
      tracks: [
        {
          id: 't_dx',
          name: 'Dialogue',
          kind: 'dialogue',
          clips: [{ id: 'c1', trackId: 't_dx', label: 'DX', startSec: 0, durationSec: 2.0 }],
        },
      ],
    });

    const out = await exporter.export({
      timeline: shortTimeline,
      format: 'stems-zip',
      spottingSheet: longSpotting,
    });
    const map = readZipMap(out.buffer);
    const manifest = JSON.parse(map.get('manifest.json')!.toString('utf8')) as {
      durationSec: number;
      frameCount: number;
      stems: Array<{ filename: string; frameCount: number; durationSec: number }>;
    };
    expect(manifest.durationSec).toBeCloseTo(2.0, 2);
    expect(manifest.frameCount).toBe(48000 * 2);
    expect(manifest.stems).toHaveLength(5);
    expect(manifest.stems.every((s) => s.frameCount === 48000 * 2)).toBe(true);
    // Full spotting sheet still preserved intact
    expect(map.get('spotting-sheet.csv')!.toString('utf8')).toContain('1D1');
    expect(map.get('spotting-sheet.json')!.toString('utf8')).toContain('00:01:22:00');

    // Empty timeline falls back to spottingSheet duration
    const emptyTimeline = TimelineProjectSchema.parse({
      id: 'tl_empty_spot',
      projectId: 'proj_long_spot',
      name: 'Empty Cut',
      fps: 24,
      sampleRate: 48000,
      tracks: [],
    });
    const shortSpotting = {
      ...longSpotting,
      totalFrames: 24 * 3,
      totalDurationTc: '00:00:03:00',
    };
    const emptyOut = await exporter.export({
      timeline: emptyTimeline,
      format: 'stems-zip',
      spottingSheet: shortSpotting,
    });
    const emptyManifest = JSON.parse(
      readZipMap(emptyOut.buffer).get('manifest.json')!.toString('utf8')
    ) as { durationSec: number };
    expect(emptyManifest.durationSec).toBeCloseTo(3.0, 2);
  });

  it('M6-T5 regression [F-A02]: enforces realpath watchFolderPath containment in import_mixdown and SSRF guard on http-ws-bridge (incl. AWS IPv6 IMDS)', async () => {
    const watchRoot = mkdtempSync(path.join(tmpDir, 'wf-root-'));
    const outsideDir = mkdtempSync(path.join(tmpDir, 'wf-outside-'));
    const outsideWav = path.join(outsideDir, 'secret.wav');
    writeFileSync(outsideWav, synthesizeAudioStemWav({ durationSec: 0.5, subtype: 'sfx' }));
    symlinkSync(outsideWav, path.join(watchRoot, 'escape_link.wav'));

    const tl = TimelineProjectSchema.parse({
      id: 'tl_daw_sec',
      name: 'DAW Security',
      fps: 24,
      sampleRate: 48000,
      tracks: [],
    });

    const reg = new DAWConnectorRegistry();
    activeRegistries.push(reg);
    reg.register({
      id: 'wf_sec',
      name: 'Watch Sec',
      dawPreset: 'reaper',
      transport: 'watch-folder',
      watchFolderPath: watchRoot,
      enabled: true,
    });

    await expect(
      reg.executeSyncCommand({
        connectorId: 'wf_sec',
        action: 'import_mixdown',
        mixdownPath: outsideWav,
        timeline: tl,
      })
    ).rejects.toThrow(/watchFolderPath|boundary/);

    await expect(
      reg.executeSyncCommand({
        connectorId: 'wf_sec',
        action: 'import_mixdown',
        mixdownPath: '../outside.wav',
        timeline: tl,
      })
    ).rejects.toThrow(/watchFolderPath|boundary/);

    await expect(
      reg.executeSyncCommand({
        connectorId: 'wf_sec',
        action: 'import_mixdown',
        mixdownPath: 'escape_link.wav',
        timeline: tl,
      })
    ).rejects.toThrow(/symlink|watchFolderPath|boundary/);

    // SSRF guard on http-ws-bridge (blocks IMDS IPv4/IPv6, GCP metadata, file:// before fetchImpl)
    let fetchCalls = 0;
    const bridgeReg = new DAWConnectorRegistry({
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response('ok', { status: 200 });
      },
    });
    activeRegistries.push(bridgeReg);

    for (const badUrl of [
      'http://169.254.169.254/latest/meta-data',
      'http://[fd00:ec2::254]/latest/meta-data',
      'http://metadata.google.internal/computeMetadata/v1/',
      'file:///etc/passwd',
    ]) {
      expect(() =>
        bridgeReg.register({
          id: 'ssrf_bridge',
          name: 'SSRF Bridge',
          dawPreset: 'reaper',
          transport: 'http-ws-bridge',
          bridgeUrl: badUrl,
          enabled: true,
        })
      ).toThrow(/Blocked outbound URL/);
    }
    expect(fetchCalls).toBe(0);

    // Localhost companion bridge remains allowed
    const okConn = bridgeReg.register({
      id: 'local_bridge',
      name: 'Local Bridge',
      dawPreset: 'reaper',
      transport: 'http-ws-bridge',
      bridgeUrl: 'http://127.0.0.1:41999',
      enabled: true,
    });
    const res = await okConn.connect();
    expect(res.transport).toBe('http-ws-bridge');
    expect(fetchCalls).toBe(1);
  });

  it('M6-T5 regression [F-A08]: rejects invalid BPM across MIDI/RPP/DAWproject and enforces chunk bounds + non-zero tempo in parseMidi()', async () => {
    const tl = TimelineProjectSchema.parse({
      id: 'tl_bpm',
      name: 'BPM Validation',
      fps: 24,
      sampleRate: 48000,
      tracks: [],
    });

    for (const badBpm of [0, -120, Number.NaN, Number.POSITIVE_INFINITY, 1]) {
      await expect(exportMidiMarkers({ timeline: tl, bpm: badBpm })).rejects.toThrow(/Invalid MIDI BPM/);
      await expect(exportReaperRpp({ timeline: tl, bpm: badBpm })).rejects.toThrow(/Invalid REAPER RPP BPM/);
      await expect(exportDawProjectZip({ timeline: tl, bpm: badBpm })).rejects.toThrow(/Invalid DAWproject BPM/);
    }

    // Truncated meta-event (declares 127 bytes with only 2 remaining) must throw
    const mthd = Buffer.from([
      0x4d, 0x54, 0x68, 0x64, 0x00, 0x00, 0x00, 0x06,
      0x00, 0x01, 0x00, 0x01, 0x01, 0xe0,
    ]);
    const truncBody = Buffer.from([0x00, 0xff, 0x06, 0x7f, 0x41, 0x42]);
    const truncTrkHdr = Buffer.alloc(8);
    truncTrkHdr.write('MTrk', 0, 4, 'ascii');
    truncTrkHdr.writeUInt32BE(truncBody.length, 4);
    expect(() => parseMidi(Buffer.concat([mthd, truncTrkHdr, truncBody]))).toThrow(/Truncated MIDI meta-event/);

    // Zero-tempo meta event (FF 51 03 00 00 00) must throw instead of Infinity BPM
    const zeroTempoBody = Buffer.from([
      0x00, 0xff, 0x51, 0x03, 0x00, 0x00, 0x00,
      0x00, 0xff, 0x2f, 0x00,
    ]);
    const zeroTrkHdr = Buffer.alloc(8);
    zeroTrkHdr.write('MTrk', 0, 4, 'ascii');
    zeroTrkHdr.writeUInt32BE(zeroTempoBody.length, 4);
    expect(() => parseMidi(Buffer.concat([mthd, zeroTrkHdr, zeroTempoBody]))).toThrow(/microseconds per quarter note/);
  });

  it('M6-T5 regression [F-A09]: hardens OSC encoding/decoding, prevents bundle stack overflow, cleans up bind error socket, and disconnects overwritten connectors', async () => {
    // Embedded NUL byte rejected
    expect(() => encodeOscString('foo\0bar')).toThrow(/NUL/);
    expect(() => encodeOscMessage('/test', [{ type: 's', value: 'a\0b' }])).toThrow(/NUL/);

    // Out-of-range int32 & non-finite float32 rejected cleanly
    expect(() => encodeOscMessage('/test', [{ type: 'i', value: 3_000_000_000 }])).toThrow(/out of range/);
    expect(() => encodeOscMessage('/test', [{ type: 'i', value: Number.NaN }])).toThrow(/finite/);
    expect(() => encodeOscMessage('/test', [{ type: 'f', value: Number.POSITIVE_INFINITY }])).toThrow(/finite/);

    // Deeply nested #bundle rejected at depth cap (no stack overflow)
    let nested = encodeOscMessage('/leaf', [{ type: 'i', value: 1 }]);
    for (let i = 0; i < 40; i++) {
      nested = encodeOscBundle([nested]);
    }
    expect(() => decodeOscPacket(nested)).toThrow(/nesting depth exceeded/);

    // OscUdpTransport.open() bind error cleans up socket
    const holder = new OscUdpTransport({ host: '127.0.0.1', sendPort: 8000, listenPort: 0 });
    openTransports.push(holder);
    const { port } = await holder.open();
    const conflict = new OscUdpTransport({ host: '127.0.0.1', sendPort: 8000, listenPort: port });
    await expect(conflict.open()).rejects.toThrow();
    expect(conflict.isOpen()).toBe(false);
    expect(conflict.getBoundPort()).toBeUndefined();

    // DAWConnectorRegistry.register() overwrite disconnects previous active connector
    const reg = new DAWConnectorRegistry();
    activeRegistries.push(reg);
    const c1 = reg.register({
      id: 'osc_dup',
      name: 'OSC 1',
      dawPreset: 'reaper',
      transport: 'osc',
      host: '127.0.0.1',
      sendPort: port,
      enabled: true,
    });
    await c1.connect();
    expect(c1.isConnected()).toBe(true);
    reg.register({
      id: 'osc_dup',
      name: 'OSC 2',
      dawPreset: 'reaper',
      transport: 'osc',
      host: '127.0.0.1',
      sendPort: port,
      enabled: true,
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(c1.isConnected()).toBe(false);
  });

  it('M6-T5 R2 regression [F-R2A06]: renderMultitrackMixdown produces finite metrics and valid 16-bit PCM WAV when input float32 WAV contains NaN and +/-Infinity samples', async () => {
    const sampleCount = 480;
    const dataSize = sampleCount * 4;
    const floatWav = Buffer.alloc(44 + dataSize);
    floatWav.write('RIFF', 0, 4, 'ascii');
    floatWav.writeUInt32LE(36 + dataSize, 4);
    floatWav.write('WAVE', 8, 4, 'ascii');
    floatWav.write('fmt ', 12, 4, 'ascii');
    floatWav.writeUInt32LE(16, 16);
    floatWav.writeUInt16LE(3, 20); // IEEE float
    floatWav.writeUInt16LE(1, 22); // mono
    floatWav.writeUInt32LE(48000, 24);
    floatWav.writeUInt32LE(48000 * 4, 28);
    floatWav.writeUInt16LE(4, 32);
    floatWav.writeUInt16LE(32, 34);
    floatWav.write('data', 36, 4, 'ascii');
    floatWav.writeUInt32LE(dataSize, 40);
    for (let i = 0; i < sampleCount; i++) {
      const val =
        i % 4 === 1
          ? Number.NaN
          : i % 4 === 2
            ? Number.POSITIVE_INFINITY
            : i % 4 === 3
              ? Number.NEGATIVE_INFINITY
              : 0.25;
      floatWav.writeFloatLE(val, 44 + i * 4);
    }

    const tl = TimelineProjectSchema.parse({
      id: 'tl_float_nan',
      name: 'Float NaN Mixdown Test',
      fps: 24,
      sampleRate: 48000,
      tracks: [
        {
          id: 't_dx',
          name: 'Dialogue',
          kind: 'dialogue',
          clips: [
            {
              id: 'c_nan',
              trackId: 't_dx',
              assetId: 'asset_nan_wav',
              label: 'Corrupt Float WAV',
              startSec: 0,
              durationSec: 0.01,
              sourceInSec: 0,
              sourceOutSec: 0.01,
            },
          ],
        },
      ],
    });

    const mixed = await renderMultitrackMixdown(tl, {
      assetResolver: async () => floatWav,
      synthesizeMissing: false,
    });
    expect(Number.isFinite(mixed.rmsLinear)).toBe(true);
    expect(Number.isFinite(mixed.peakLinear)).toBe(true);
    expect(mixed.peakLinear).toBeGreaterThan(0);
    expect(mixed.peakLinear).toBeLessThanOrEqual(1);
    const reparsed = parseWav(mixed.wavBuffer);
    expect(reparsed.valid).toBe(true);
    expect(reparsed.metadata!.audioFormat).toBe(1);
    expect(reparsed.metadata!.bitDepth).toBe(16);
    expect(Number.isFinite(reparsed.metadata!.rmsLinear)).toBe(true);
    expect(Number.isFinite(reparsed.metadata!.peakLinear)).toBe(true);
  });

  it('M6-T5 R3 regression [F-R3A01]: DAWConnector.fetchBridge blocks HTTP 3xx redirects before hitting redirected targets', async () => {
    let hitBlockedTarget = 0;
    const blockedServer = http.createServer((_req, res) => {
      hitBlockedTarget += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => blockedServer.listen(0, '::1', () => resolve()));
    const blockedPort = (blockedServer.address() as { port: number }).port;

    let locationHeader = `http://[::1]:${blockedPort}/internal/metadata`;
    const relayServer = http.createServer((_req, res) => {
      res.writeHead(307, { Location: locationHeader });
      res.end();
    });
    await new Promise<void>((resolve) => relayServer.listen(0, '127.0.0.1', () => resolve()));
    const relayPort = (relayServer.address() as { port: number }).port;

    try {
      const daw = new DAWConnector({
        id: 'daw_r3a01',
        name: 'Redirect Test Bridge',
        dawPreset: 'reaper',
        transport: 'http-ws-bridge',
        enabled: true,
        bridgeUrl: `http://127.0.0.1:${relayPort}`,
      });

      let caught: unknown;
      try {
        await daw.connect();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DAWBridgeError);
      expect((caught as DAWBridgeError).code).toBe('DAW_BRIDGE_HTTP_ERROR');
      expect((caught as DAWBridgeError).message).toMatch(/redirect/i);
      expect(hitBlockedTarget).toBe(0);

      // Also verify 302 to AWS IMDS is rejected without following
      locationHeader = 'http://169.254.169.254/latest/meta-data/';
      await expect(daw.connect()).rejects.toMatchObject({ code: 'DAW_BRIDGE_HTTP_ERROR' });
      expect(hitBlockedTarget).toBe(0);
    } finally {
      await new Promise<void>((resolve) => relayServer.close(() => resolve()));
      await new Promise<void>((resolve) => blockedServer.close(() => resolve()));
    }
  });
});


