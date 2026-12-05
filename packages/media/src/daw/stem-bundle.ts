import {
  SpottingSheetSchema,
  exportSpottingSheetCsv,
  exportSpottingSheetJson,
  framesToTimecode,
  secondsToFrames,
  type SpottingSheet,
  type SpottingSheetCue,
  type SpottingStem,
  type TimelineProject,
  type TrackKind,
} from '@seedance/core';
import { createZip, type ZipEntryInput } from '../utils/index.js';
import type { DAWBinaryExport, DAWExportInput } from './dawproject.js';
import { renderMultitrackMixdown, type AudioTrackKind } from './mixdown.js';

function trackKindToSpottingStem(kind: TrackKind): SpottingStem {
  switch (kind) {
    case 'dialogue':
      return 'DX';
    case 'sfx':
      return 'SFX';
    case 'ambience':
      return 'BG';
    case 'music':
      return 'MX';
    default:
      return 'BG';
  }
}

function buildFallbackSpottingSheet(
  timeline: TimelineProject,
  totalDurationSec: number
): SpottingSheet {
  const fps = 24;
  const totalFrames = Math.max(24, secondsToFrames(totalDurationSec, fps));
  const cues: SpottingSheetCue[] = [];
  const counters: Record<SpottingStem, number> = {
    DX: 0,
    BG: 0,
    FOLEY: 0,
    SFX: 0,
    MX: 0,
  };

  for (const track of timeline.tracks) {
    if (
      track.kind !== 'dialogue' &&
      track.kind !== 'sfx' &&
      track.kind !== 'ambience' &&
      track.kind !== 'music'
    ) {
      continue;
    }
    const stem = trackKindToSpottingStem(track.kind);
    const letter = stem === 'DX' ? 'D' : stem === 'SFX' ? 'S' : stem === 'MX' ? 'M' : 'B';

    for (const clip of track.clips) {
      counters[stem] += 1;
      const framesIn = secondsToFrames(clip.startSec, fps);
      const framesOut = Math.max(framesIn + 1, secondsToFrames(clip.startSec + clip.durationSec, fps));
      cues.push({
        cueId: `1${letter}${counters[stem]}`,
        reel: 1,
        stem,
        framesIn,
        framesOut,
        tcIn: framesToTimecode(framesIn, fps),
        tcOut: framesToTimecode(framesOut, fps),
        durationFrames: framesOut - framesIn,
        durationSec: (framesOut - framesIn) / fps,
        sceneId: 'scene_1',
        shotId: clip.shotId ?? 'shot_1',
        shotCode: clip.label.slice(0, 12),
        audioSource: 'daw-mix',
        syncToleranceFrames: 2,
        description: clip.label,
        volumeDb: clip.volumeDb ?? track.volumeDb,
        pan: clip.pan ?? track.pan,
        assetId: clip.assetId,
      });
    }
  }

  // Guarantee at least 1 cue row so spotting-sheet.csv always has header + >=1 data row
  if (cues.length === 0) {
    counters.BG = 1;
    cues.push({
      cueId: '1B1',
      reel: 1,
      stem: 'BG',
      framesIn: 0,
      framesOut: totalFrames,
      tcIn: framesToTimecode(0, fps),
      tcOut: framesToTimecode(totalFrames, fps),
      durationFrames: totalFrames,
      durationSec: totalFrames / fps,
      sceneId: 'scene_1',
      shotId: 'shot_1',
      shotCode: 'GUIDE',
      audioSource: 'daw-mix',
      syncToleranceFrames: 2,
      description: 'Guide room tone bed',
    });
  }

  cues.sort((a, b) => a.framesIn - b.framesIn);

  return SpottingSheetSchema.parse({
    projectId: timeline.projectId ?? timeline.id,
    fps: 24,
    timecodeFormat: 'SMPTE-24-NDF',
    audioMode: 'silent_for_daw',
    suppressSeedanceBgm: true,
    generateSeedanceAudio: false,
    totalFrames,
    totalDurationTc: framesToTimecode(totalFrames, fps),
    cues,
    stemCounts: counters,
    warnings: [],
  });
}

function safeToken(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 64) : 'seedance_stems';
}

/**
 * Exports Universal Time-Aligned 48 kHz 16-bit Stereo WAV Stem Bundle ZIP:
 * 00_Guide_Mix.wav, 01_Dialogue.wav, 02_SFX.wav, 03_Ambience.wav, 04_Music.wav
 * (all identical length starting at 00:00:00:00) + spotting-sheet.csv + spotting-sheet.json + manifest.json.
 */
export async function exportWavStemBundleZip(input: DAWExportInput): Promise<DAWBinaryExport> {
  const { timeline } = input;
  const sampleRate: 48000 | 44100 = timeline.sampleRate ?? 48000;
  const warnings: string[] = [];

  let maxClipEnd = 0;
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      maxClipEnd = Math.max(maxClipEnd, clip.startSec + clip.durationSec);
    }
  }
  const spottingDurSec = input.spottingSheet
    ? input.spottingSheet.totalFrames / (input.spottingSheet.fps || 24)
    : 0;
  const totalDurationSec =
    maxClipEnd > 0 ? Math.max(1.0, maxClipEnd) : Math.max(1.0, spottingDurSec);

  const stemSpecs: Array<{
    filename: string;
    name: string;
    includeKinds?: readonly AudioTrackKind[];
    ignoreMute: boolean;
    ignoreSolo: boolean;
  }> = [
    {
      filename: '00_Guide_Mix.wav',
      name: 'Guide Mix',
      includeKinds: undefined,
      ignoreMute: false,
      ignoreSolo: false,
    },
    {
      filename: '01_Dialogue.wav',
      name: 'Dialogue',
      includeKinds: ['dialogue'],
      ignoreMute: true,
      ignoreSolo: true,
    },
    {
      filename: '02_SFX.wav',
      name: 'SFX',
      includeKinds: ['sfx'],
      ignoreMute: true,
      ignoreSolo: true,
    },
    {
      filename: '03_Ambience.wav',
      name: 'Ambience',
      includeKinds: ['ambience'],
      ignoreMute: true,
      ignoreSolo: true,
    },
    {
      filename: '04_Music.wav',
      name: 'Music',
      includeKinds: ['music'],
      ignoreMute: true,
      ignoreSolo: true,
    },
  ];

  const entries: ZipEntryInput[] = [];
  const manifestStems: Array<{
    filename: string;
    name: string;
    frameCount: number;
    durationSec: number;
    peakDb: number;
    fileSizeBytes: number;
  }> = [];

  let canonicalFrameCount = 0;

  for (const spec of stemSpecs) {
    const res = await renderMultitrackMixdown(timeline, {
      sampleRate,
      totalDurationSec,
      includeKinds: spec.includeKinds,
      ignoreTrackMute: spec.ignoreMute,
      ignoreSolo: spec.ignoreSolo,
      assetResolver: input.assetResolver,
      synthesizeMissing: true,
    });
    canonicalFrameCount = res.frameCount;
    for (const w of res.warnings) {
      if (!warnings.includes(w)) warnings.push(w);
    }

    entries.push({
      name: spec.filename,
      data: res.wavBuffer,
      compression: 'store',
    });

    manifestStems.push({
      filename: spec.filename,
      name: spec.name,
      frameCount: res.frameCount,
      durationSec: res.durationSec,
      peakDb: Number.isFinite(res.peakDb) ? Number(res.peakDb.toFixed(2)) : -120,
      fileSizeBytes: res.wavBuffer.length,
    });
  }

  const includeSpotting = input.includeSpottingSheet !== false;
  if (includeSpotting) {
    const sheet = input.spottingSheet ?? buildFallbackSpottingSheet(timeline, totalDurationSec);
    entries.push({
      name: 'spotting-sheet.csv',
      data: exportSpottingSheetCsv(sheet),
      compression: 'deflate',
    });
    entries.push({
      name: 'spotting-sheet.json',
      data: exportSpottingSheetJson(sheet),
      compression: 'deflate',
    });
  }

  const manifest = {
    schema: 'seedance-stem-bundle/v1',
    projectId: timeline.projectId ?? timeline.id,
    name: input.projectTitle ?? timeline.name,
    fps: timeline.fps,
    sampleRate,
    bitDepth: 16,
    channels: 2,
    startTimecode: '00:00:00:00',
    durationSec: canonicalFrameCount / sampleRate,
    frameCount: canonicalFrameCount,
    stems: manifestStems,
  };
  entries.push({
    name: 'manifest.json',
    data: JSON.stringify(manifest, null, 2),
    compression: 'deflate',
  });

  const buffer = createZip(entries);
  const safeBase = safeToken(input.projectTitle ?? timeline.name);

  return {
    format: 'stems-zip',
    filename: `${safeBase}_stems.zip`,
    mimeType: 'application/zip',
    buffer,
    fileCount: entries.length,
    stemCount: stemSpecs.length,
    spottingSheetIncluded: includeSpotting,
    warnings,
  };
}
