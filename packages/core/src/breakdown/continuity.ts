import type {
  EffectiveModelCapabilityProfile,
  Scene,
  Shot,
  ShotSize,
} from '../schemas/index.js';

export type ContinuityRuleCode =
  | 'MISSING_MASTER_SHOT'
  | 'AXIS_180_VIOLATION'
  | 'EYELINE_FLIP'
  | 'UNINTENDED_LENS_LOOK'
  | 'JUMP_CUT_30_DEG'
  | 'DIALOGUE_DURATION_OVERFLOW'
  | 'DURATION_OUT_OF_BOUNDS'
  | 'LONG_TAKE_MISSING_TIMED_BEATS'
  | 'MULTI_SUBJECT_OVERLOAD'
  | 'WARDROBE_DRIFT';

export interface ContinuityAuditIssue {
  code: ContinuityRuleCode;
  severity: 'error' | 'warning';
  sceneId: string;
  shotId?: string;
  previousShotId?: string;
  message: string;
  suggestedFix: string;
}

export interface ContinuityAuditReport {
  valid: boolean;
  errorCount: number;
  warningCount: number;
  issues: ContinuityAuditIssue[];
}

export const SHOT_SIZE_RANK: Record<ShotSize, number> = {
  EWS: 0,
  WS: 1,
  MWS: 2,
  MS: 3,
  MCU: 4,
  CU: 5,
  ECU: 6,
};

const NEUTRAL_BRIDGE_ROLES = new Set(['insert', 'cutaway']);

function isNeutralAxisBridgeShot(shot: Shot): boolean {
  if (NEUTRAL_BRIDGE_ROLES.has(shot.coverageRole)) return true;
  if (shot.coverageRole === 'establishing') {
    return Boolean(shot.isNeutralAxisBridge) && shot.continuity.framePositions.length === 0;
  }
  return Boolean(shot.isNeutralAxisBridge);
}

/**
 * Exact F12 / E18 dialogue duration budget:
 * wordCount / 2.3 + 0.5 * speakerTurns (supporting Latin words + CJK ideographs/kana/hangul).
 */
export function estimateDialogueDurationSec(
  lines: Array<{ speakerId?: string; speakerName?: string; line: string; language?: string }>
): { wordCount: number; speakerTurns: number; estimatedSec: number } {
  let effectiveWords = 0;
  let speakerTurns = 0;
  let prevSpeaker: string | null = null;

  for (const item of lines) {
    const key = item.speakerId ?? item.speakerName ?? 'UNKNOWN';
    if (key !== prevSpeaker) {
      speakerTurns += 1;
      prevSpeaker = key;
    }
    const text = item.line.trim();
    if (!text) continue;
    const cjkChars = (text.match(/[\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/g) ?? []).length;
    const nonCjk = text.replace(/[\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/g, ' ').trim();
    const latinWords = nonCjk ? nonCjk.split(/\s+/).length : 0;
    effectiveWords += latinWords + cjkChars / 1.6;
  }

  const estimatedSec =
    effectiveWords > 0
      ? Number((effectiveWords / 2.3 + 0.5 * speakerTurns).toFixed(2))
      : 0;
  return {
    wordCount: Math.round(effectiveWords),
    speakerTurns,
    estimatedSec,
  };
}

/**
 * F12: Audits 180° axis-of-action, eyeline matching, 30° jump-cut rule, dialogue duration
 * budgeting (E18), model duration bounds, timed beats, multi-subject load, and wardrobe continuity.
 */
export function auditShotContinuity(
  scenes: Scene[],
  shots: Shot[],
  profile?: EffectiveModelCapabilityProfile
): ContinuityAuditReport {
  const issues: ContinuityAuditIssue[] = [];
  const maxDuration = profile?.durationSec.max ?? 30;
  const minDuration = profile?.durationSec.min ?? 4;

  const shotsByScene = new Map<string, Shot[]>();
  for (const shot of shots) {
    const list = shotsByScene.get(shot.sceneId) ?? [];
    list.push(shot);
    shotsByScene.set(shot.sceneId, list);
  }

  for (const scene of scenes) {
    if (scene.omitted) continue;
    const sceneShots = [...(shotsByScene.get(scene.sceneId) ?? [])].sort(
      (a, b) => a.orderIndex - b.orderIndex
    );
    if (sceneShots.length === 0) continue;

    // 1. Master-First Coverage Check
    const dialogueShots = sceneShots.filter((s) =>
      s.timedBeats.some((b) => b.dialogue.length > 0)
    );
    const firstCoverageIdx = sceneShots.findIndex(
      (s) =>
        s.coverageRole === 'ots' ||
        s.coverageRole === 'single_mcu' ||
        s.coverageRole === 'close_up'
    );
    const firstMasterIdx = sceneShots.findIndex(
      (s) => s.coverageRole === 'establishing' || s.coverageRole === 'master'
    );
    if (
      dialogueShots.length >= 2 &&
      (firstMasterIdx === -1 || (firstCoverageIdx !== -1 && firstMasterIdx > firstCoverageIdx))
    ) {
      issues.push({
        code: 'MISSING_MASTER_SHOT',
        severity: 'warning',
        sceneId: scene.sceneId,
        shotId: sceneShots[0]!.shotId,
        message: `Scene ${scene.sceneNumber} opens tight coverage before establishing geography with a Master/Establishing shot.`,
        suggestedFix: 'Insert a WS/MWS Master shot (1A) before OTS/MCU/CU coverage.',
      });
    }

    // Per-shot & consecutive-pair checks
    for (let i = 0; i < sceneShots.length; i++) {
      const curr = sceneShots[i]!;
      const prev = i > 0 ? sceneShots[i - 1]! : null;

      // Duration bounds
      if (curr.durationSec !== -1 && (curr.durationSec < minDuration || curr.durationSec > maxDuration)) {
        issues.push({
          code: 'DURATION_OUT_OF_BOUNDS',
          severity: 'error',
          sceneId: scene.sceneId,
          shotId: curr.shotId,
          message: `Shot ${curr.shotCode} duration ${curr.durationSec}s is outside model bounds [${minDuration}, ${maxDuration}]s.`,
          suggestedFix: `Clamp duration to [${minDuration}, ${maxDuration}]s or split shot.`,
        });
      }

      // Long take missing timed beats
      if (curr.durationSec > 15 && curr.timedBeats.length < 2) {
        issues.push({
          code: 'LONG_TAKE_MISSING_TIMED_BEATS',
          severity: 'warning',
          sceneId: scene.sceneId,
          shotId: curr.shotId,
          message: `Shot ${curr.shotCode} (${curr.durationSec}s > 15s) lacks multi-beat integer [start-end] segmentation.`,
          suggestedFix: 'Segment shot into 3–4 integer-second timed beats.',
        });
      }

      // Multi-subject overload
      if (curr.continuity.framePositions.length > 3) {
        issues.push({
          code: 'MULTI_SUBJECT_OVERLOAD',
          severity: 'warning',
          sceneId: scene.sceneId,
          shotId: curr.shotId,
          message: `Shot ${curr.shotCode} includes ${curr.continuity.framePositions.length} active foreground subjects (>3).`,
          suggestedFix: 'Use Wide Master + paired OTS/Singles with <= 2–3 foreground subjects.',
        });
      }

      // E18 Dialogue Duration Overflow
      const allDialogue = curr.timedBeats.flatMap((b) => b.dialogue);
      if (allDialogue.length > 0 && curr.durationSec > 0) {
        const budget = estimateDialogueDurationSec(allDialogue);
        if (budget.estimatedSec > curr.durationSec * 0.9) {
          issues.push({
            code: 'DIALOGUE_DURATION_OVERFLOW',
            severity: 'error',
            sceneId: scene.sceneId,
            shotId: curr.shotId,
            message: `Shot ${curr.shotCode} dialogue requires ~${budget.estimatedSec}s (${budget.wordCount} words, ${budget.speakerTurns} turns) > 90% of ${curr.durationSec}s budget.`,
            suggestedFix: 'Extend shot duration within model cap or split monologue across multiple coverage shots.',
          });
        }
      }

      // Unintended lens look
      for (const pos of curr.continuity.framePositions) {
        if (pos.eyeline === 'camera' && !curr.breakFourthWall && !pos.breakFourthWall) {
          issues.push({
            code: 'UNINTENDED_LENS_LOOK',
            severity: 'warning',
            sceneId: scene.sceneId,
            shotId: curr.shotId,
            message: `Character "${pos.characterName ?? pos.characterId}" looks directly into camera in Shot ${curr.shotCode} without breakFourthWall: true.`,
            suggestedFix: 'Restore character eyeline to scene floorplan direction (L->R or R->L).',
          });
        }
      }

      if (!prev) continue;

      const isNeutralPair = isNeutralAxisBridgeShot(prev) || isNeutralAxisBridgeShot(curr);

      const axisCrossAllowed =
        Boolean(curr.cameraCrossesAxis) || Boolean(curr.continuity.intentionalAxisCross);

      // 180° Axis Violation
      if (prev.cameraZoneSide !== curr.cameraZoneSide && !axisCrossAllowed && !isNeutralPair) {
        issues.push({
          code: 'AXIS_180_VIOLATION',
          severity: 'error',
          sceneId: scene.sceneId,
          shotId: curr.shotId,
          previousShotId: prev.shotId,
          message: `180° axis violation between ${prev.shotCode} (Zone ${prev.cameraZoneSide}) and ${curr.shotCode} (Zone ${curr.cameraZoneSide}) without neutral cutaway or explicit axis cross.`,
          suggestedFix: `Return ${curr.shotCode} to Zone ${prev.cameraZoneSide} or insert a neutral cutaway/tracking cross beat.`,
        });
      }

      // Eyeline & Screen-Side Flip
      if (!axisCrossAllowed && !isNeutralPair) {
        for (const currPos of curr.continuity.framePositions) {
          if (currPos.characterMovesAcrossFrame) continue;
          const prevPos = prev.continuity.framePositions.find(
            (p) => p.characterId === currPos.characterId
          );
          if (!prevPos) continue;

          const eyelineFlipped =
            (prevPos.eyeline === 'L->R' && currPos.eyeline === 'R->L') ||
            (prevPos.eyeline === 'R->L' && currPos.eyeline === 'L->R');
          const sideFlipped =
            (prevPos.side === 'left' && currPos.side === 'right') ||
            (prevPos.side === 'right' && currPos.side === 'left');

          if (eyelineFlipped || sideFlipped) {
            issues.push({
              code: 'EYELINE_FLIP',
              severity: 'error',
              sceneId: scene.sceneId,
              shotId: curr.shotId,
              previousShotId: prev.shotId,
              message: `Eyeline / 180° continuity violation: Character "${currPos.characterName ?? currPos.characterId}" flips spatial orientation (${prevPos.side}/${prevPos.eyeline} -> ${currPos.side}/${currPos.eyeline}) from ${prev.shotCode} to ${curr.shotCode}.`,
              suggestedFix: `Restore ${curr.shotCode} spatial state to match scene continuity floorplan.`,
            });
          }
        }
      }

      // 30° Jump-Cut Rule
      const sharedSubjects = curr.continuity.framePositions.some((cp) =>
        prev.continuity.framePositions.some((pp) => pp.characterId === cp.characterId)
      );
      if (sharedSubjects && !curr.continuity.intentionalJumpCut) {
        const rawDiff = Math.abs(curr.cameraAzimuthDeg - prev.cameraAzimuthDeg) % 360;
        const angleDiff = Math.min(rawDiff, 360 - rawDiff);
        const sizeDiff = Math.abs(SHOT_SIZE_RANK[curr.shotSize] - SHOT_SIZE_RANK[prev.shotSize]);
        if (angleDiff < 30 && sizeDiff < 2) {
          issues.push({
            code: 'JUMP_CUT_30_DEG',
            severity: 'warning',
            sceneId: scene.sceneId,
            shotId: curr.shotId,
            previousShotId: prev.shotId,
            message: `Potential 30° jump cut from ${prev.shotCode} (${prev.shotSize}, ${prev.cameraAzimuthDeg}°) to ${curr.shotCode} (${curr.shotSize}, ${curr.cameraAzimuthDeg}°): angle shift ${angleDiff}° < 30° and shot size step ${sizeDiff} < 2.`,
            suggestedFix: 'Shift cameraAzimuthDeg by >=35° within active camera zone OR step shotSize by >=2 ranks (e.g. MS -> CU).',
          });
        }
      }

      // Wardrobe Drift Check
      if (!curr.continuity.wardrobeChangeJustified) {
        for (const [charId, currWardrobe] of Object.entries(curr.continuity.wardrobeStateMap)) {
          const prevWardrobe = prev.continuity.wardrobeStateMap[charId];
          if (prevWardrobe && prevWardrobe !== currWardrobe) {
            issues.push({
              code: 'WARDROBE_DRIFT',
              severity: 'warning',
              sceneId: scene.sceneId,
              shotId: curr.shotId,
              previousShotId: prev.shotId,
              message: `Character "${charId}" changed wardrobe (${prevWardrobe} -> ${currWardrobe}) between ${prev.shotCode} and ${curr.shotCode} within the same scene.`,
              suggestedFix: `Restore wardrobeStateMap["${charId}"] = "${prevWardrobe}" or set wardrobeChangeJustified: true.`,
            });
          }
        }
      }
    }
  }

  let errorCount = 0;
  let warningCount = 0;
  for (const issue of issues) {
    if (issue.severity === 'error') errorCount += 1;
    else warningCount += 1;
  }

  return {
    valid: errorCount === 0,
    errorCount,
    warningCount,
    issues,
  };
}
