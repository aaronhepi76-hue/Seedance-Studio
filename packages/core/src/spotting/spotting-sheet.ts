import type {
  AudioMode,
  AudioSourceRoute,
  Scene,
  Shot,
  SpottingSheet,
  SpottingSheetCue,
  SpottingSheetWarning,
  SpottingStem,
  VisualBible,
} from '../schemas/index.js';
import {
  FRAMES_PER_SECOND,
  framesToSeconds,
  framesToTimecode,
  secondsToFrames,
} from './timecode.js';

export interface GenerateSpottingSheetInput {
  projectId: string;
  scenes: Scene[];
  shots: Shot[];
  visualBible?: VisualBible;
  audioMode: AudioMode;
  reelDurationSec?: number; // Default 1200s (20-minute film reel)
}

const STEM_LETTERS: Record<SpottingStem, string> = {
  DX: 'D',
  BG: 'B',
  FOLEY: 'F',
  SFX: 'S',
  MX: 'M',
};

const FOLEY_KEYWORDS =
  /\b(footsteps|door|glass|rustl|zipper|keys|chair|cloth|step|boots|knock|tap|scrape)\b/i;

export function resolveAudioSourceRoute(
  stem: SpottingStem,
  audioMode: AudioMode,
  options?: { hasExternalVoiceRef?: boolean; isVoiceOver?: boolean }
): AudioSourceRoute {
  if (audioMode === 'native_full') {
    if (stem === 'DX' && options?.isVoiceOver && options?.hasExternalVoiceRef) {
      return 'external-audio';
    }
    return 'seedance-native';
  }

  if (audioMode === 'native_dialogue_sfx_no_bgm') {
    if (stem === 'MX' || stem === 'BG') return 'daw-mix';
    return 'seedance-native';
  }

  // silent_for_daw
  if (stem === 'DX') {
    return options?.hasExternalVoiceRef ? 'external-audio' : 'daw-mix';
  }
  if (stem === 'SFX') {
    return 'daw-mix';
  }
  return 'daw-mix';
}

/**
 * F13: Generates a frame-accurate 24fps SMPTE 5-stem (DX/BG/FOLEY/SFX/MX) Spotting Sheet
 * with reel-cue IDs (1M1, 1S1, 1D1, 1B1, 1F1), ±2-frame sync targets, and E20 DAW BGM routing.
 */
export function generateSpottingSheet(input: GenerateSpottingSheetInput): SpottingSheet {
  const reelDurationFrames = (input.reelDurationSec ?? 1200) * FRAMES_PER_SECOND;
  const sortedShots = [...input.shots].sort((a, b) => a.orderIndex - b.orderIndex);
  const sceneMap = new Map<string, Scene>();
  for (const sc of input.scenes) {
    sceneMap.set(sc.sceneId, sc);
  }

  const cues: SpottingSheetCue[] = [];
  const warnings: SpottingSheetWarning[] = [];
  const counters = new Map<string, number>();

  const nextCueId = (framesIn: number, stem: SpottingStem): { cueId: string; reel: number } => {
    const reel = Math.floor(framesIn / reelDurationFrames) + 1;
    const key = `${reel}:${stem}`;
    const next = (counters.get(key) ?? 0) + 1;
    counters.set(key, next);
    return { cueId: `${reel}${STEM_LETTERS[stem]}${next}`, reel };
  };

  // Track scene timeline bounds for seamless BG room-tone beds
  const sceneBounds = new Map<
    string,
    { framesIn: number; framesOut: number; firstShotId: string; firstShotCode: string }
  >();

  let cursorFrames = 0;

  for (const shot of sortedShots) {
    const shotDurSec = shot.durationSec > 0 ? shot.durationSec : 5;
    const shotDurationFrames = secondsToFrames(shotDurSec, FRAMES_PER_SECOND);
    const shotStartFrame = cursorFrames;
    const shotEndFrame = shotStartFrame + shotDurationFrames;

    const existingBound = sceneBounds.get(shot.sceneId);
    if (!existingBound) {
      sceneBounds.set(shot.sceneId, {
        framesIn: shotStartFrame,
        framesOut: shotEndFrame,
        firstShotId: shot.shotId,
        firstShotCode: shot.shotCode,
      });
    } else {
      existingBound.framesOut = Math.max(existingBound.framesOut, shotEndFrame);
    }

    const effectiveAudioMode = shot.audioModeOverride ?? input.audioMode;

    for (const beat of shot.timedBeats) {
      const beatStartFrame = shotStartFrame + secondsToFrames(beat.startSec, FRAMES_PER_SECOND);
      const beatEndFrame = Math.max(
        beatStartFrame + 1,
        shotStartFrame + secondsToFrames(beat.endSec, FRAMES_PER_SECOND)
      );

      if (beatEndFrame > shotEndFrame) {
        warnings.push({
          code: 'CUE_EXCEEDS_SHOT_BOUNDS',
          shotId: shot.shotId,
          message: `Beat ending at frame ${beatEndFrame} exceeds shot ${shot.shotCode} end frame ${shotEndFrame}.`,
        });
      }

      // 1. DX cues
      for (const d of beat.dialogue) {
        const char = input.visualBible?.characters.find(
          (c) => c.id === d.speakerId || c.name.toLowerCase() === d.speakerName.toLowerCase()
        );
        const hasExternalVoiceRef = Boolean(
          char?.voiceProfile.audioRefUrl || char?.voiceProfile.externalVoiceId
        );
        const audioSource = resolveAudioSourceRoute('DX', effectiveAudioMode, {
          hasExternalVoiceRef,
          isVoiceOver: d.isVoiceOver,
        });
        const { cueId, reel } = nextCueId(beatStartFrame, 'DX');
        const clampedOut = Math.min(beatEndFrame, shotEndFrame);
        const finalOut = Math.max(beatStartFrame + 1, clampedOut);
        const durationFrames = finalOut - beatStartFrame;

        const notesParts: string[] = [];
        if (d.delivery) notesParts.push(`Delivery: ${d.delivery}`);
        if (d.isDualDialogue) {
          notesParts.push('Dual dialogue: consider DAW ADR split for clean lip-sync.');
          warnings.push({
            code: 'DUAL_DIALOGUE_ADR_RECOMMENDED',
            cueId,
            shotId: shot.shotId,
            message: `Dual dialogue cue ${cueId} (${d.speakerName}) recommended for DAW ADR mix.`,
          });
        }
        if (
          effectiveAudioMode === 'silent_for_daw' &&
          !d.isOffScreen &&
          !d.isVoiceOver &&
          !hasExternalVoiceRef
        ) {
          warnings.push({
            code: 'SILENT_MODE_LIPSYNC_GAP',
            cueId,
            shotId: shot.shotId,
            message: `Shot ${shot.shotCode} is in silent_for_daw mode with on-camera dialogue "${d.speakerName}" and no external voice reference URI; lip-sync timing must be guided by reference audio.`,
          });
        }

        cues.push({
          cueId,
          reel,
          stem: 'DX',
          framesIn: beatStartFrame,
          framesOut: finalOut,
          tcIn: framesToTimecode(beatStartFrame),
          tcOut: framesToTimecode(finalOut),
          durationFrames,
          durationSec: Number(framesToSeconds(durationFrames).toFixed(3)),
          sceneId: shot.sceneId,
          shotId: shot.shotId,
          shotCode: shot.shotCode,
          audioSource,
          syncToleranceFrames: 2,
          description: `${d.speakerName}: "${d.line}"`,
          notes: notesParts.length > 0 ? notesParts.join(' | ') : undefined,
          speakerId: d.speakerId,
          speakerName: d.speakerName,
          language: d.language ?? char?.voiceProfile.language ?? 'en',
        });
      }

      // 2. SFX & FOLEY cues
      for (const sfxDesc of beat.sfx) {
        const stem: SpottingStem = FOLEY_KEYWORDS.test(sfxDesc) ? 'FOLEY' : 'SFX';
        const { cueId, reel } = nextCueId(beatStartFrame, stem);
        const finalOut = Math.max(beatStartFrame + 1, Math.min(beatEndFrame, shotEndFrame));
        const durationFrames = finalOut - beatStartFrame;
        cues.push({
          cueId,
          reel,
          stem,
          framesIn: beatStartFrame,
          framesOut: finalOut,
          tcIn: framesToTimecode(beatStartFrame),
          tcOut: framesToTimecode(finalOut),
          durationFrames,
          durationSec: Number(framesToSeconds(durationFrames).toFixed(3)),
          sceneId: shot.sceneId,
          shotId: shot.shotId,
          shotCode: shot.shotCode,
          audioSource: resolveAudioSourceRoute(stem, effectiveAudioMode),
          syncToleranceFrames: 2,
          description: sfxDesc,
        });
      }

      // 3. MX cues
      if (beat.music?.trim()) {
        const { cueId, reel } = nextCueId(beatStartFrame, 'MX');
        const finalOut = Math.max(beatStartFrame + 1, Math.min(beatEndFrame, shotEndFrame));
        const durationFrames = finalOut - beatStartFrame;
        const audioSource = resolveAudioSourceRoute('MX', effectiveAudioMode);
        cues.push({
          cueId,
          reel,
          stem: 'MX',
          framesIn: beatStartFrame,
          framesOut: finalOut,
          tcIn: framesToTimecode(beatStartFrame),
          tcOut: framesToTimecode(finalOut),
          durationFrames,
          durationSec: Number(framesToSeconds(durationFrames).toFixed(3)),
          sceneId: shot.sceneId,
          shotId: shot.shotId,
          shotCode: shot.shotCode,
          audioSource,
          syncToleranceFrames: 2,
          description: beat.music.trim(),
          notes:
            effectiveAudioMode === 'native_dialogue_sfx_no_bgm'
              ? 'Seedance BGM suppressed via (No music) No BGM; score mixed in DAW.'
              : effectiveAudioMode === 'silent_for_daw'
                ? 'Seedance audio disabled (generate_audio: false); score mixed in DAW.'
                : undefined,
        });
      }
    }

    cursorFrames = shotEndFrame;
  }

  // 4. Scene-wide BG room-tone beds
  for (const [sceneId, bounds] of sceneBounds.entries()) {
    const scene = sceneMap.get(sceneId);
    const loc = input.visualBible?.locations.find((l) => l.id === scene?.locationId);
    const desc = loc?.roomToneSpec ?? `Room tone & ambience bed (${scene?.slugline ?? sceneId})`;
    const { cueId, reel } = nextCueId(bounds.framesIn, 'BG');
    const durationFrames = Math.max(1, bounds.framesOut - bounds.framesIn);
    cues.push({
      cueId,
      reel,
      stem: 'BG',
      framesIn: bounds.framesIn,
      framesOut: bounds.framesOut,
      tcIn: framesToTimecode(bounds.framesIn),
      tcOut: framesToTimecode(bounds.framesOut),
      durationFrames,
      durationSec: Number(framesToSeconds(durationFrames).toFixed(3)),
      sceneId,
      shotId: bounds.firstShotId,
      shotCode: bounds.firstShotCode,
      audioSource: resolveAudioSourceRoute('BG', input.audioMode),
      syncToleranceFrames: 2,
      description: desc,
      notes: 'Continuous scene-wide ambience bed',
    });
  }

  // Sort cues chronologically by framesIn then stem priority
  const stemOrder: Record<SpottingStem, number> = { DX: 0, FOLEY: 1, SFX: 2, BG: 3, MX: 4 };
  cues.sort((a, b) => a.framesIn - b.framesIn || stemOrder[a.stem] - stemOrder[b.stem]);

  const stemCounts: SpottingSheet['stemCounts'] = { DX: 0, BG: 0, FOLEY: 0, SFX: 0, MX: 0 };
  for (const cue of cues) {
    stemCounts[cue.stem] += 1;
  }

  return {
    projectId: input.projectId,
    fps: 24,
    timecodeFormat: 'SMPTE-24-NDF',
    audioMode: input.audioMode,
    suppressSeedanceBgm: input.audioMode === 'native_dialogue_sfx_no_bgm',
    generateSeedanceAudio: input.audioMode !== 'silent_for_daw',
    totalFrames: cursorFrames,
    totalDurationTc: framesToTimecode(cursorFrames),
    cues,
    stemCounts,
    warnings,
  };
}
