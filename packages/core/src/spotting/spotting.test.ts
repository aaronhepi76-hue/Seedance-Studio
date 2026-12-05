import { describe, expect, it } from 'vitest';
import {
  addFrames,
  diffFrames,
  exportSpottingSheetCsv,
  exportSpottingSheetJson,
  framesToTimecode,
  generateSpottingSheet,
  isWithinSyncTolerance,
  secondsToFrames,
  secondsToTimecode,
  SpottingSheetSchema,
  timecodeToFrames,
  type Scene,
  type Shot,
} from '../index.js';

describe('F13 — 24fps SMPTE Timecode Math & 5-Stem Spotting Sheet', () => {
  it('performs exact integer 24fps SMPTE NDF math and rejects invalid frame counts', () => {
    expect(framesToTimecode(0)).toBe('00:00:00:00');
    expect(framesToTimecode(24)).toBe('00:00:01:00');
    expect(framesToTimecode(25)).toBe('00:00:01:01');
    expect(framesToTimecode(192)).toBe('00:00:08:00');
    expect(framesToTimecode(86400)).toBe('01:00:00:00');

    expect(timecodeToFrames('00:00:08:00')).toBe(192);
    expect(timecodeToFrames('01:00:00:00')).toBe(86400);
    expect(secondsToFrames(0.5)).toBe(12);
    expect(secondsToTimecode(1.5)).toBe('00:00:01:12');

    expect(addFrames('00:00:01:22', 4)).toBe('00:00:02:02');
    expect(diffFrames('00:00:01:00', '00:00:03:12')).toBe(60);
    expect(isWithinSyncTolerance(100, 102, 2)).toBe(true);
    expect(isWithinSyncTolerance(100, 103, 2)).toBe(false);

    // Reject FF >= 24 at 24fps
    expect(() => timecodeToFrames('00:00:01:24')).toThrow(RangeError);
    expect(() => framesToTimecode(-1)).toThrow(RangeError);
  });

  it('generates 5-stem (DX/BG/FOLEY/SFX/MX) spotting sheets with reel-cue IDs, E20 BGM suppression, and RFC-4180 CSV/JSON export', () => {
    const scene: Scene = {
      sceneId: 'sc_01',
      sceneNumber: '1',
      slugline: 'EXT. RAIN-SLICK ALLEY - NIGHT',
      pageEighths: 2,
      estimatedDurationSec: 15,
      omitted: false,
      continuityFloorplan: {
        sceneId: 'sc_01',
        lineOfActionDeg: 0,
        cameraZoneSide: 'A',
        axisOfAction: 'Locked',
        subjectPositions: {},
        lightingLock: 'Neon night',
        keyLightDirection: 'screen-left',
      },
      beats: [],
      notes: [],
    };

    const shot: Shot = {
      shotId: 'sc_01_sh_01',
      sceneId: 'sc_01',
      shotCode: '1A',
      orderIndex: 0,
      description: 'Alley confrontation',
      coverageRole: 'master',
      shotSize: 'WS',
      cameraAngle: 'eye_level',
      cameraAzimuthDeg: 90,
      cameraZoneSide: 'A',
      cameraMovement: 'static',
      lensSpec: '35mm',
      durationSec: 8,
      seedanceTaskMode: 't2v',
      continuity: {
        framePositions: [],
        startState: '',
        endState: '',
        wardrobeStateMap: {},
      },
      multimodalRefs: [],
      timedBeats: [
        {
          startSec: 0,
          endSec: 4,
          action: 'Mara steps through rain.',
          dialogue: [
            {
              speakerId: 'char_01',
              speakerName: 'MARA',
              language: 'en',
              line: 'Stay back, "partner", we move now.',
            },
          ],
          sfx: ['footsteps splashing in puddles', 'distant thunder crack'],
          music: 'dark cello pulse, rising tension',
          subtitles: [],
        },
        {
          startSec: 4,
          endSec: 8,
          action: 'Silence falls.',
          dialogue: [],
          sfx: [],
          subtitles: [],
        },
      ],
      compiledPrompt: '',
      lintResults: [],
      takes: [],
    };

    // E20: native_dialogue_sfx_no_bgm routes MX & BG to daw-mix and sets suppressSeedanceBgm = true
    const noBgmSheet = generateSpottingSheet({
      projectId: 'proj_1',
      scenes: [scene],
      shots: [shot],
      audioMode: 'native_dialogue_sfx_no_bgm',
    });

    expect(noBgmSheet.fps).toBe(24);
    expect(noBgmSheet.suppressSeedanceBgm).toBe(true);
    expect(noBgmSheet.generateSeedanceAudio).toBe(true);
    expect(noBgmSheet.totalFrames).toBe(192);
    expect(noBgmSheet.totalDurationTc).toBe('00:00:08:00');

    expect(noBgmSheet.stemCounts).toEqual({ DX: 1, BG: 1, FOLEY: 1, SFX: 1, MX: 1 });
    expect(noBgmSheet.cues.find((c) => c.stem === 'DX')?.cueId).toBe('1D1');
    expect(noBgmSheet.cues.find((c) => c.stem === 'FOLEY')?.cueId).toBe('1F1');
    expect(noBgmSheet.cues.find((c) => c.stem === 'SFX')?.cueId).toBe('1S1');
    expect(noBgmSheet.cues.find((c) => c.stem === 'BG')?.cueId).toBe('1B1');
    const mxCue = noBgmSheet.cues.find((c) => c.stem === 'MX');
    expect(mxCue?.cueId).toBe('1M1');
    expect(mxCue?.audioSource).toBe('daw-mix');

    // RFC-4180 CSV escaping (commas & quotes doubled) and JSON schema round-trip
    const csv = exportSpottingSheetCsv(noBgmSheet);
    expect(csv.split('\n')[0]).toContain('Cue ID,Reel,Stem,TC In,TC Out');
    expect(csv).toContain('""partner""');
    expect(csv).toContain('"dark cello pulse, rising tension"');

    const json = exportSpottingSheetJson(noBgmSheet);
    expect(() => SpottingSheetSchema.parse(JSON.parse(json))).not.toThrow();

    // silent_for_daw sets generateSeedanceAudio = false and emits SILENT_MODE_LIPSYNC_GAP warning
    const silentSheet = generateSpottingSheet({
      projectId: 'proj_1',
      scenes: [scene],
      shots: [shot],
      audioMode: 'silent_for_daw',
    });
    expect(silentSheet.generateSeedanceAudio).toBe(false);
    expect(silentSheet.warnings.some((w) => w.code === 'SILENT_MODE_LIPSYNC_GAP')).toBe(true);
  });
});
