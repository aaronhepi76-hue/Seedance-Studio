import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseXml } from '@seedance/core';
import { LocalDeterministicMediaEngine } from '../providers/local-deterministic.js';
import { synthesizeAudioStemWav } from '../utils/wav.js';
import {
  FFmpegRenderer,
  NLEExporter,
  TimelineEngine,
  TimelineError,
  buildAtempoChain,
  escapeDrawtext,
  formatSrtTimestamp,
  probeFfmpeg,
  probeMediaFile,
  toEdlReelId,
  toFcpxmlRational,
  type TimelineAssetInput,
} from './index.js';

const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'seedance-nle-test-'));
let videoWithAudioPath: string;
let silentVideoPath: string;
let dialogueWavPath: string;
let musicWavPath: string;

beforeAll(async () => {
  const engine = new LocalDeterministicMediaEngine({ outputDir: tmpDir });
  const v1 = await engine.generateMp4File({
    outputPath: path.join(tmpDir, 'clip_with_audio.mp4'),
    width: 320,
    height: 180,
    fps: 24,
    durationSec: 2,
    generateAudio: true,
    prompt: 'Opening shot with dialogue',
    seedHex: '112233445566',
  });
  videoWithAudioPath = v1.localPath;

  const v2 = await engine.generateMp4File({
    outputPath: path.join(tmpDir, 'clip_silent.mp4'),
    width: 320,
    height: 180,
    fps: 24,
    durationSec: 2,
    generateAudio: false,
    prompt: 'Silent B-roll cutaway',
    seedHex: 'aabbccddeeff',
  });
  silentVideoPath = v2.localPath;

  dialogueWavPath = path.join(tmpDir, 'dialogue.wav');
  musicWavPath = path.join(tmpDir, 'music.wav');
  writeFileSync(
    dialogueWavPath,
    synthesizeAudioStemWav({ durationSec: 2, subtype: 'dialogue_tts', seedKey: 'nle-dx' })
  );
  writeFileSync(
    musicWavPath,
    synthesizeAudioStemWav({ durationSec: 3, subtype: 'music', seedKey: 'nle-mx' })
  );
});

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('F19 — TimelineEngine (Operations, Invariants & Undo/Redo)', () => {
  it('supports track CRUD, locked track guard, unlock, and parameter clamping', () => {
    const engine = TimelineEngine.createDefault({ name: 'Test Cut' });
    engine.addTrack({ id: 'a_amb', name: 'Ambience', kind: 'ambience' });
    engine.updateTrack('a_amb', { volumeDb: 99, pan: -5, eq: { lowDb: 40, midDb: -40, highDb: 3 }, locked: true });

    const track = engine.getState().tracks.find((t) => t.id === 'a_amb')!;
    expect(track.volumeDb).toBe(12);
    expect(track.pan).toBe(-1);
    expect(track.eq).toEqual({ lowDb: 24, midDb: -24, highDb: 3 });
    expect(track.locked).toBe(true);

    expect(() =>
      engine.addClip('a_amb', { id: 'c1', label: 'Wind', startSec: 0, durationSec: 2 })
    ).toThrow(TimelineError);
    expect(() => engine.removeTrack('a_amb')).toThrow(TimelineError);

    engine.updateTrack('a_amb', { locked: false });
    engine.removeTrack('a_amb');
    expect(engine.getState().tracks.some((t) => t.id === 'a_amb')).toBe(false);
  });

  it('supports add, trim, split (at 2x speed), move, reorder, slip, duplicate, ripple delete, speed, transitions, overlays, and undo/redo', () => {
    const engine = TimelineEngine.createDefault({ name: 'Edit Suite' });
    engine.registerAssetDuration('asset_v1', 10);

    engine.addClip('v1', {
      id: 'c1',
      assetId: 'asset_v1',
      label: 'Shot 1A',
      startSec: 0,
      durationSec: 4,
      sourceInSec: 0,
      sourceOutSec: 4,
    });
    engine.addClip('v1', {
      id: 'c2',
      assetId: 'asset_v1',
      label: 'Shot 1B',
      startSec: 4,
      durationSec: 4,
      sourceInSec: 4,
      sourceOutSec: 8,
    });

    // Transition clamped to <= min(4, 4)/2 = 2
    engine.setTransition('c2', 'in', { type: 'crossfade', durationSec: 5 });
    let c2 = engine.getState().tracks[0]!.clips.find((c) => c.id === 'c2')!;
    expect(c2.transitionIn?.durationSec).toBe(2);

    // Speed change to 2.0x halves duration to 2s and re-clamps transition to <= min(4, 2)/2 = 1s
    engine.setClipSpeed('c2', 2.0);
    c2 = engine.getState().tracks[0]!.clips.find((c) => c.id === 'c2')!;
    expect(c2.durationSec).toBeCloseTo(2, 5);
    expect(c2.transitionIn?.durationSec).toBeCloseTo(1, 5);

    // Split c2 at 5.0s (midpoint of [4, 6] at 2.0x -> splitSourceSec = 4 + 1*2 = 6)
    const split = engine.splitClip('c2', 5.0);
    expect(split.leftClip.sourceInSec).toBeCloseTo(4, 5);
    expect(split.leftClip.sourceOutSec).toBeCloseTo(6, 5);
    expect(split.rightClip.sourceInSec).toBeCloseTo(6, 5);
    expect(split.rightClip.sourceOutSec).toBeCloseTo(8, 5);

    // Failed split at boundary does NOT corrupt state or undo stack
    const revBefore = engine.getState().revision;
    expect(() => engine.splitClip('c1', 0)).toThrow(TimelineError);
    expect(engine.getState().revision).toBe(revBefore);

    // Slip clip preserves startSec & durationSec and clamps to mediaDuration
    engine.slipClip('c1', 3);
    let c1 = engine.getState().tracks[0]!.clips.find((c) => c.id === 'c1')!;
    expect(c1.startSec).toBe(0);
    expect(c1.durationSec).toBe(4);
    expect(c1.sourceInSec).toBe(3);
    expect(c1.sourceOutSec).toBe(7);

    // Ripple delete c1 shifts later clips left by 4s
    engine.deleteClip('c1', { ripple: true });
    const afterRipple = engine.getState().tracks[0]!.clips;
    expect(afterRipple[0]!.startSec).toBeCloseTo(0, 5);

    // Undo restores c1 and redo deletes it again
    expect(engine.canUndo()).toBe(true);
    engine.undo();
    expect(engine.getState().tracks[0]!.clips.some((c) => c.id === 'c1')).toBe(true);
    expect(engine.canRedo()).toBe(true);
    engine.redo();
    expect(engine.getState().tracks[0]!.clips.some((c) => c.id === 'c1')).toBe(false);

    // Tool call compatibility (`edit_timeline`)
    const toolRes = engine.applyToolCall({
      operation: 'add_overlay',
      trackId: 'sub1',
      payload: {
        startSec: 0,
        durationSec: 2,
        overlay: { style: 'subtitle', text: 'Hold the line.', position: 'bottom' },
      },
    });
    expect(toolRes.appliedOperation).toBe('add_overlay');
    expect(toolRes.canUndo).toBe(true);
    expect(toolRes.timeline.tracks.find((t) => t.id === 'sub1')!.clips).toHaveLength(1);
  });

  it('rejects inverted, empty, and past-mediaDur source bounds in addClip and trimClip without mutating state or undo history', () => {
    const engine = TimelineEngine.createDefault({ name: 'Bounds Guard', fps: 24 });

    // addClip rejects inverted source bounds even when asset duration is unregistered
    expect(() =>
      engine.addClip('v1', {
        id: 'bad_inverted',
        label: 'Bad',
        startSec: 0,
        durationSec: 2,
        sourceInSec: 5,
        sourceOutSec: 3,
      })
    ).toThrow(TimelineError);
    expect(() =>
      engine.addClip('v1', {
        id: 'bad_equal',
        label: 'Bad Equal',
        startSec: 0,
        durationSec: 2,
        sourceInSec: 4,
        sourceOutSec: 4,
      })
    ).toThrow(TimelineError);
    expect(engine.getState().tracks[0]!.clips).toHaveLength(0);

    engine.registerAssetDuration('a1', 10.0);
    engine.addClip('v1', {
      id: 'c1',
      assetId: 'a1',
      label: 'Good Clip',
      startSec: 0,
      durationSec: 4,
      sourceInSec: 2,
      sourceOutSec: 6,
    });

    const snapshotBefore = engine.getState();

    // trimClip rejects inverted, empty, past-mediaDur, and sub-minimum ranges without mutating state/undo
    expect(() => engine.trimClip('c1', { sourceInSec: 5, sourceOutSec: 3 })).toThrow(TimelineError);
    expect(() => engine.trimClip('c1', { sourceInSec: 4, sourceOutSec: 4 })).toThrow(TimelineError);
    expect(() => engine.trimClip('c1', { sourceInSec: 12, sourceOutSec: 15 })).toThrow(TimelineError);
    expect(() => engine.trimClip('c1', { sourceInSec: 9.98, sourceOutSec: 12 })).toThrow(TimelineError);
    expect(() => engine.trimClip('c1', { sourceInSec: 5.99 })).toThrow(TimelineError);

    expect(engine.getState()).toEqual(snapshotBefore);

    // Valid trim at exact min-duration boundary near mediaDur never stores durationSec < 0.04
    engine.trimClip('c1', { sourceInSec: 9.96, sourceOutSec: 10.0 });
    const trimmed = engine.getState().tracks[0]!.clips.find((c) => c.id === 'c1')!;
    expect(trimmed.durationSec).toBeGreaterThanOrEqual(0.04);
  });
});

describe('F19 — FFmpegRenderer (Real FFmpeg Render, Solo/Mute, Immutability, Fallback)', () => {
  it('probes system FFmpeg/ffprobe and computes exact atempo chains & drawtext escaping', async () => {
    const probe = await probeFfmpeg();
    expect(probe.ffmpegAvailable).toBe(true);
    expect(probe.ffprobeAvailable).toBe(true);
    expect(probe.encoders).toContain('libx264');
    expect(probe.encoders).toContain('aac');
    expect(probe.filters).toContain('xfade');
    expect(probe.filters).toContain('drawtext');
    expect(probe.defaultFontPath).toBeDefined();

    expect(buildAtempoChain(0.25)).toEqual(['atempo=0.5', 'atempo=0.5']);
    expect(buildAtempoChain(4.0)).toEqual(['atempo=2.0', 'atempo=2.0']);
    expect(buildAtempoChain(1.0)).toEqual([]);
    expect(escapeDrawtext("100% Ready: It's [Scene 1]\\n")).toContain('\\:');
  });

  it('renders multi-clip timeline with audio+silent video, crossfade, speed, overlapping audio, and special-char overlays', async () => {
    const engine = TimelineEngine.createDefault({ name: 'Master Edit', width: 320, height: 180, fps: 24 });
    engine.addClip('v1', {
      id: 'vc1',
      assetId: 'v_audio',
      label: 'Clip 1',
      startSec: 0,
      durationSec: 2,
      sourceInSec: 0,
      sourceOutSec: 2,
    });
    engine.addClip('v1', {
      id: 'vc2',
      assetId: 'v_silent',
      label: 'Clip 2 (Silent)',
      startSec: 2,
      durationSec: 2,
      sourceInSec: 0,
      sourceOutSec: 2,
      transitionIn: { type: 'crossfade', durationSec: 0.5 },
    });
    engine.addClip('a_dx', {
      id: 'ac1',
      assetId: 'dx_1',
      label: 'Dialogue 1',
      startSec: 0.25,
      durationSec: 1.5,
      sourceInSec: 0,
      sourceOutSec: 1.5,
      fadeInSec: 0.1,
      fadeOutSec: 0.1,
    });
    engine.addClip('a_mx', {
      id: 'ac2',
      assetId: 'mx_1',
      label: 'Music Bed',
      startSec: 0,
      durationSec: 3,
      sourceInSec: 0,
      sourceOutSec: 3,
      volumeDb: -6,
    });
    engine.addOverlay('sub1', {
      startSec: 0.2,
      durationSec: 2.5,
      overlay: {
        style: 'lower_third',
        text: "100% Ready: It's [Scene 1]",
        subtext: 'INT. LAB - NIGHT',
        position: 'bottom_left',
      },
    });

    const assets: Record<string, TimelineAssetInput> = {
      v_audio: { assetId: 'v_audio', localPath: videoWithAudioPath, kind: 'video', hasAudio: true },
      v_silent: { assetId: 'v_silent', localPath: silentVideoPath, kind: 'video', hasAudio: false },
      dx_1: { assetId: 'dx_1', localPath: dialogueWavPath, kind: 'audio', hasAudio: true },
      mx_1: { assetId: 'mx_1', localPath: musicWavPath, kind: 'audio', hasAudio: true },
    };

    const outputPath = path.join(tmpDir, 'rendered_master.mp4');
    const scriptPath = path.join(tmpDir, 'rendered_master.sh');
    const renderer = new FFmpegRenderer();
    const res = await renderer.render(engine.getState(), assets, {
      outputPath,
      scriptPath,
      preset: 'ultrafast',
    });

    expect(res.ok).toBe(true);
    expect(res.engine).toBe('ffmpeg');
    expect(res.renderScriptSh.startsWith('#!/usr/bin/env bash')).toBe(true);
    expect(res.filterComplex).toContain('xfade=transition=fade');
    expect(res.filterComplex).toContain('expansion=none');
    expect(res.filterComplex).toContain('normalize=0:dropout_transition=0');
    expect(res.probe?.hasVideo).toBe(true);
    expect(res.probe?.hasAudio).toBe(true);
    expect(res.probe?.videoCodec).toBe('h264');
    expect(res.probe?.audioCodec).toBe('aac');
    expect(res.probe?.width).toBe(320);
    expect(res.probe?.height).toBe(180);
    expect(res.probe?.durationSec).toBeGreaterThan(3.0);

    const directProbe = await probeMediaFile(outputPath);
    expect(directProbe.fileSizeBytes).toBeGreaterThan(1000);
  });

  it('respects domain-separated solo/mute precedence, enforces source immutability, and falls back when ffmpeg missing', async () => {
    const engine = TimelineEngine.createDefault({ name: 'Solo Test', width: 320, height: 180 });
    engine.addClip('v1', { id: 'vc1', assetId: 'v_audio', label: 'V', startSec: 0, durationSec: 1.5 });
    engine.addClip('a_dx', { id: 'dx', assetId: 'dx_1', label: 'DX', startSec: 0, durationSec: 1.5 });
    engine.addClip('a_mx', { id: 'mx', assetId: 'mx_1', label: 'MX', startSec: 0, durationSec: 1.5 });
    // Solo dialogue: video stays visible, music & video embedded audio excluded
    engine.updateTrack('a_dx', { solo: true });

    const assets: Record<string, TimelineAssetInput> = {
      v_audio: { assetId: 'v_audio', localPath: videoWithAudioPath, kind: 'video', hasAudio: true },
      dx_1: { assetId: 'dx_1', localPath: dialogueWavPath, kind: 'audio', hasAudio: true },
      mx_1: { assetId: 'mx_1', localPath: musicWavPath, kind: 'audio', hasAudio: true },
    };

    const renderer = new FFmpegRenderer();
    const compiled = await renderer.compileFilterGraph(engine.getState(), assets, {
      outputPath: path.join(tmpDir, 'solo_out.mp4'),
    });
    expect(compiled.filterComplex).toContain('[vout]');
    expect(compiled.filterComplex).not.toContain('[vaudio]');
    expect(compiled.inputPaths).toContain(dialogueWavPath);
    expect(compiled.inputPaths).not.toContain(musicWavPath);

    // Source-file immutability guard
    const origSize = statSync(videoWithAudioPath).size;
    await expect(
      renderer.render(engine.getState(), assets, { outputPath: videoWithAudioPath })
    ).rejects.toMatchObject({ code: 'OUTPUT_OVERWRITES_INPUT' });
    expect(statSync(videoWithAudioPath).size).toBe(origSize);

    // Missing ffmpeg binary graceful fallback
    const fallback = await renderer.render(engine.getState(), assets, {
      outputPath: path.join(tmpDir, 'missing_bin.mp4'),
      ffmpegBin: '/nonexistent/ffmpeg-missing',
    });
    expect(fallback.ok).toBe(false);
    expect(fallback.engine).toBe('fallback');
    expect(fallback.diagnostics.ffmpegAvailable).toBe(false);
    expect(fallback.renderScriptSh).toContain('#!/usr/bin/env bash');
  });

  it('renders an empty timeline to a valid 1s MP4 with EMPTY_VIDEO_TIMELINE warning', async () => {
    const empty = TimelineEngine.createDefault({ name: 'Empty', width: 320, height: 180 });
    const renderer = new FFmpegRenderer();
    const res = await renderer.render(empty.getState(), {}, {
      outputPath: path.join(tmpDir, 'empty_timeline.mp4'),
      preset: 'ultrafast',
    });
    expect(res.ok).toBe(true);
    expect(res.warnings.some((w) => w.includes('EMPTY_VIDEO_TIMELINE'))).toBe(true);
    expect(res.probe?.hasVideo).toBe(true);
    expect(res.probe?.hasAudio).toBe(true);
  });
});

describe('F19 — NLEExporter (.otio, .fcpxml, .edl, .srt)', () => {
  it('exports valid OTIO v0.18.1, FCPXML v1.11, CMX 3600 EDL, and SRT with edge-case safety', () => {
    const engine = TimelineEngine.createDefault({ name: 'Tom & Jerry <Cut>', fps: 24 });
    engine.addClip('v1', {
      id: 'v_c1',
      assetId: 'asset_long_name_001',
      label: 'Scene 1 & Rain',
      startSec: 0,
      durationSec: 4,
      sourceInSec: 0,
      sourceOutSec: 4,
    });
    engine.addClip('v1', {
      id: 'v_c2',
      assetId: 'asset_long_name_002',
      label: 'Scene 2 <Fast>',
      startSec: 4,
      durationSec: 2,
      sourceInSec: 0,
      sourceOutSec: 4,
      speed: 2.0,
      transitionIn: { type: 'crossfade', durationSec: 0.5 },
    });
    engine.addClip('a_dx', {
      id: 'a_c1',
      assetId: 'dx_asset',
      label: 'Line 1',
      startSec: 0.5,
      durationSec: 2,
    });
    engine.addOverlay('sub1', {
      startSec: 0.9999,
      durationSec: 2.5,
      overlay: { style: 'subtitle', text: 'First line', subtext: 'Second line', position: 'bottom' },
    });
    engine.addMarker({ id: 'm1', timeSec: 4.0, label: 'Act Break & Beat' });

    const exporter = new NLEExporter();
    const assets = {
      asset_long_name_001: { assetId: 'asset_long_name_001', filename: 'scene_01_master_take.mp4', durationSec: 8, hasVideo: true, hasAudio: true },
      asset_long_name_002: { assetId: 'asset_long_name_002', filename: 'scene_02_insert.mp4', durationSec: 8, hasVideo: true, hasAudio: false },
      dx_asset: { assetId: 'dx_asset', filename: 'dialogue_01.wav', durationSec: 4, hasVideo: false, hasAudio: true },
    };

    // OTIO v0.18.1
    const otio = JSON.parse(exporter.exportOtio(engine.getState(), assets));
    expect(otio.OTIO_SCHEMA).toBe('Timeline.1');
    expect(otio.metadata.seedance_studio.schema_version).toBe('0.18.1');
    expect(otio.tracks.OTIO_SCHEMA).toBe('Stack.1');
    const vTrackChildren = otio.tracks.children[0].children;
    expect(vTrackChildren.some((c: { OTIO_SCHEMA: string }) => c.OTIO_SCHEMA === 'Transition.1')).toBe(true);
    expect(
      vTrackChildren.some(
        (c: { effects?: Array<{ OTIO_SCHEMA: string }> }) =>
          c.effects?.some((e) => e.OTIO_SCHEMA === 'LinearTimeWarp.1')
      )
    ).toBe(true);

    // FCPXML v1.11
    const fcpxml = exporter.exportFcpxml(engine.getState(), assets);
    expect(fcpxml).toContain('<fcpxml version="1.11">');
    expect(fcpxml).toContain('lane="-1"');
    expect(fcpxml).toContain('Tom &amp; Jerry &lt;Cut&gt;');
    expect(fcpxml).not.toContain('/0s');
    expect(() => parseXml(fcpxml)).not.toThrow();

    // Non-empty <event>/<spine> guard on empty timeline
    const emptyFcpxml = exporter.exportFcpxml(TimelineEngine.createDefault({ name: 'Empty' }).getState());
    expect(emptyFcpxml).toContain('<gap name="Slug"');
    expect(() => parseXml(emptyFcpxml)).not.toThrow();

    // CMX 3600 EDL
    const edl = exporter.exportEdl(engine.getState(), assets);
    expect(edl).toContain('TITLE: TOM  JERRY CUT');
    expect(edl).toContain('FCM: NON-DROP FRAME');
    expect(edl).toContain('* FROM CLIP NAME: scene_01_master_take.mp4');
    const nlEdl = exporter.exportEdl(engine.getState(), {
      ...assets,
      asset_long_name_001: { ...assets.asset_long_name_001, filename: 'scene_01\r\ninjected.mp4' },
    });
    expect(nlEdl).toContain('* FROM CLIP NAME: scene_01 injected.mp4');
    expect(nlEdl).not.toContain('scene_01\r\ninjected.mp4');
    expect(toEdlReelId('---!!!', 3)).toBe('REEL0003');
    expect(/^[A-Z0-9]{1,8}$/.test(toEdlReelId('scene_01_very_long_name.mp4', 1))).toBe(true);

    // SRT rollover safety
    expect(formatSrtTimestamp(0.9999)).toBe('00:00:01,000');
    expect(toFcpxmlRational(1.5, 24)).toBe('36/24s');
    const srt = exporter.exportSrt(engine.getState());
    expect(srt).toContain('00:00:01,000 --> 00:00:03,500');
    expect(srt).toContain('First line\nSecond line');
    expect(exporter.exportSrt(TimelineEngine.createDefault({ name: 'None' }).getState())).toBe('');

    // M6-T2 regression: synthetic generated asset filename (job_*) defers to explicit clip.label in * FROM CLIP NAME:
    const syntheticEngine = TimelineEngine.createDefault({ name: 'EDL Label Test' });
    const vTrack = syntheticEngine.getState().tracks.find((t) => t.kind === 'video')!;
    syntheticEngine.addClip(vTrack.id, {
      id: 'clip_long_label',
      assetId: 'asset_syn_001',
      label: 'extremely_long_scene_01_shot_1A_take_03.mp4',
      startSec: 0,
      durationSec: 2,
    });
    const synEdl = exporter.exportEdl(syntheticEngine.getState(), {
      asset_syn_001: { assetId: 'asset_syn_001', filename: 'job_abc123_deadbeef.mp4', durationSec: 2 },
    });
    expect(synEdl).toContain('* FROM CLIP NAME: extremely_long_scene_01_shot_1A_take_03.mp4');

    // M6-T5 regression [F-A10]: exportSrt collapses internal blank lines so a single cue never splits into an orphan block
    const srtEngine = TimelineEngine.createDefault({ name: 'SRT Blank Line Test' });
    const subTrack = srtEngine.getState().tracks.find((t) => t.kind === 'subtitle')!;
    srtEngine.addClip(subTrack.id, {
      id: 'sub_blank_1',
      label: 'Multi-para cue',
      startSec: 0,
      durationSec: 3,
      overlay: {
        style: 'subtitle',
        position: 'bottom',
        text: 'Line 1\n\nLine 2\r\n\r\nLine 3',
      },
    });
    const cleanSrt = exporter.exportSrt(srtEngine.getState()).trim();
    const blocks = cleanSrt.split(/\n\n+/);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toBe('1\n00:00:00,000 --> 00:00:03,000\nLine 1\nLine 2\nLine 3');
  });

  it('M6-T5 R2 regression [F-R2A03]: sanitizes malformed overlay colors (black@0.5.5, red@., #1234567) to white and renders cleanly with real FFmpeg', async () => {
    const engine = TimelineEngine.createDefault({ name: 'Malformed Color Sanitize Test' });
    const vTrack = engine.getState().tracks.find((t) => t.kind === 'video')!;
    const subTrack = engine.getState().tracks.find((t) => t.kind === 'subtitle')!;
    engine.addClip(vTrack.id, {
      id: 'v_color_test',
      assetId: 'clip_audio',
      label: 'Base Video',
      startSec: 0,
      durationSec: 1.0,
      sourceInSec: 0,
      sourceOutSec: 1.0,
    });
    const malformedPairs: Array<{ color: string; bgColor: string }> = [
      { color: 'black@0.5.5', bgColor: 'red@.' },
      { color: '#1234567', bgColor: 'blue@1.5' },
    ];
    malformedPairs.forEach((pair, idx) => {
      engine.addClip(subTrack.id, {
        id: `ov_bad_${idx}`,
        label: `Bad Color ${idx}`,
        startSec: idx * 0.4,
        durationSec: 0.4,
        overlay: {
          style: 'title',
          position: 'center',
          text: `Overlay ${idx}`,
          color: pair.color,
          bgColor: pair.bgColor,
        },
      });
    });

    const assets: Record<string, TimelineAssetInput> = {
      clip_audio: {
        assetId: 'clip_audio',
        localPath: videoWithAudioPath,
        kind: 'video',
        durationSec: 2,
        hasAudio: true,
      },
    };
    const outMp4 = path.join(tmpDir, 'malformed_color_sanitized.mp4');
    const renderer = new FFmpegRenderer();
    const compiled = await renderer.compileFilterGraph(engine.getState(), assets, {
      outputPath: outMp4,
      width: 320,
      height: 180,
      fps: 24,
    });
    expect(compiled.filterComplex).not.toContain('black@0.5.5');
    expect(compiled.filterComplex).not.toContain('red@.');
    expect(compiled.filterComplex).not.toContain('#1234567');
    expect(compiled.filterComplex).not.toContain('blue@1.5');
    expect(compiled.filterComplex).toContain('fontcolor=white');
    expect(compiled.filterComplex).toContain('boxcolor=white');

    const renderRes = await renderer.render(engine.getState(), assets, {
      outputPath: outMp4,
      width: 320,
      height: 180,
      fps: 24,
      preset: 'ultrafast',
    });
    expect(renderRes.ok).toBe(true);
    expect(statSync(outMp4).size).toBeGreaterThan(1000);
  });

  it('M6-T5 R3 regression [F-R3A04]: FFmpegRenderer sanitizes unrecognized alphabetic color names (notacolor, bogus@0.5, offwhite, rebeccapurple, grey, lightgray) to white while preserving valid FFmpeg colors and renders cleanly with real FFmpeg', async () => {
    const engine = TimelineEngine.createDefault({ id: 'tl_color_r3', name: 'Color Allowlist R3' });
    const vTrack = engine.getState().tracks.find((t) => t.kind === 'video')!;
    const subTrack = engine.getState().tracks.find((t) => t.kind === 'subtitle')!;
    engine.addClip(vTrack.id, {
      id: 'v_color_r3',
      assetId: 'clip_audio',
      label: 'Base Video',
      startSec: 0,
      durationSec: 1.0,
      sourceInSec: 0,
      sourceOutSec: 1.0,
    });

    const invalidColors = [
      { color: 'notacolor', bgColor: 'bogus@0.5' },
      { color: 'offwhite', bgColor: 'rebeccapurple' },
      { color: 'grey', bgColor: 'lightgray' },
    ];
    invalidColors.forEach((pair, idx) => {
      engine.addClip(subTrack.id, {
        id: `ov_invalid_name_${idx}`,
        label: `Invalid Name ${idx}`,
        startSec: idx * 0.25,
        durationSec: 0.25,
        overlay: {
          style: 'title',
          position: 'center',
          text: `Invalid ${idx}`,
          color: pair.color,
          bgColor: pair.bgColor,
        },
      });
    });

    // Valid FFmpeg named colors, hex, and @alpha should be preserved
    engine.addClip(subTrack.id, {
      id: 'ov_valid_colors',
      label: 'Valid Colors',
      startSec: 0.75,
      durationSec: 0.25,
      overlay: {
        style: 'title',
        position: 'bottom',
        text: 'Valid Color',
        color: 'DarkOrange@0.8',
        bgColor: '#11223380',
      },
    });

    const assets: Record<string, TimelineAssetInput> = {
      clip_audio: {
        assetId: 'clip_audio',
        localPath: videoWithAudioPath,
        kind: 'video',
        durationSec: 2,
        hasAudio: true,
      },
    };
    const outMp4 = path.join(tmpDir, 'r3a04_color_allowlist.mp4');
    const renderer = new FFmpegRenderer();
    const compiled = await renderer.compileFilterGraph(engine.getState(), assets, {
      outputPath: outMp4,
      width: 320,
      height: 180,
      fps: 24,
    });

    for (const forbidden of ['notacolor', 'bogus@0.5', 'offwhite', 'rebeccapurple', 'grey', 'lightgray']) {
      expect(compiled.filterComplex).not.toContain(forbidden);
    }
    expect(compiled.filterComplex).toContain('fontcolor=DarkOrange@0.8');
    expect(compiled.filterComplex).toContain('boxcolor=#11223380');

    const renderRes = await renderer.render(engine.getState(), assets, {
      outputPath: outMp4,
      width: 320,
      height: 180,
      fps: 24,
      preset: 'ultrafast',
    });
    expect(renderRes.ok).toBe(true);
    expect(renderRes.diagnostics.exitCode).toBe(0);
    expect(statSync(outMp4).size).toBeGreaterThan(1000);
  });
});

