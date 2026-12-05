import type {
  AudioMode,
  Beat,
  ContinuityFloorplan,
  DialogueLine,
  EffectiveModelCapabilityProfile,
  FramePosition,
  GlobalStyle,
  Scene,
  SceneNode,
  ScreenplayAST,
  Shot,
  SubjectSpatialState,
  TimedBeat,
  VisualBible,
} from '../schemas/index.js';
import { compileSeedancePrompt, create30sNarrativeBeatTemplate } from '../seedance/compiler.js';
import { resolveEffectiveProfile } from '../seedance/profiles.js';
import {
  auditShotContinuity,
  estimateDialogueDurationSec,
  SHOT_SIZE_RANK,
  type ContinuityAuditReport,
} from './continuity.js';

export interface ShotBreakdownOptions {
  targetModelProfile?: string;
  providerId?: string;
  profile?: EffectiveModelCapabilityProfile;
  audioMode?: AudioMode;
  pacing?: 'tight' | 'balanced' | 'long_take';
  globalStyle?: GlobalStyle;
  sceneIds?: string[];
}

export interface ShotBreakdownResult {
  scenes: Scene[];
  shots: Shot[];
  floorplans: ContinuityFloorplan[];
  continuityAudit: ContinuityAuditReport;
  warnings: string[];
}

function indexToAlpha(index: number): string {
  let n = index;
  let out = '';
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

const CJK_CHAR_REGEX = /[\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/g;

function countEffectiveWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const cjkChars = (trimmed.match(CJK_CHAR_REGEX) ?? []).length;
  const nonCjk = trimmed.replace(CJK_CHAR_REGEX, ' ').trim();
  const latinWords = nonCjk ? nonCjk.split(/\s+/).length : 0;
  return latinWords + cjkChars / 1.6;
}

function joinDialogueFragments(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  const aEndsCjk = /[\u3000-\u30FF\u3400-\u9FFF\uAC00-\uD7AF\uFF00-\uFFEF]$/.test(a);
  const bStartsCjk = /^[\u3000-\u30FF\u3400-\u9FFF\uAC00-\uD7AF\uFF00-\uFFEF]/.test(b);
  return aEndsCjk && bStartsCjk ? `${a}${b}` : `${a} ${b}`;
}

function splitByWordOrCharBudget(unit: string, maxWordsPerChunk: number): string[] {
  const trimmed = unit.trim();
  if (!trimmed) return [];
  if (countEffectiveWords(trimmed) <= maxWordsPerChunk) return [trimmed];

  const maxChars = Math.max(8, Math.floor(maxWordsPerChunk * 1.6));
  const words = trimmed.split(/\s+/).filter(Boolean);

  if (words.length <= 1) {
    // Space-free CJK or single over-long token: slice by character budget
    const chunks: string[] = [];
    for (let i = 0; i < trimmed.length; i += maxChars) {
      chunks.push(trimmed.slice(i, i + maxChars));
    }
    return chunks;
  }

  const chunks: string[] = [];
  let current = '';
  for (const word of words) {
    if (countEffectiveWords(word) > maxWordsPerChunk) {
      if (current) {
        chunks.push(current.trim());
        current = '';
      }
      for (let i = 0; i < word.length; i += maxChars) {
        chunks.push(word.slice(i, i + maxChars));
      }
      continue;
    }
    const candidate = current ? `${current} ${word}` : word;
    if (current && countEffectiveWords(candidate) > maxWordsPerChunk) {
      chunks.push(current.trim());
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

function splitOversizedSentence(sentence: string, maxWordsPerChunk: number): string[] {
  const trimmed = sentence.trim();
  if (!trimmed) return [];
  if (countEffectiveWords(trimmed) <= maxWordsPerChunk) return [trimmed];

  // Try clause boundaries first (Latin and CJK punctuation)
  const clauses = trimmed
    .split(/(?<=[,;:\u3001\uFF0C\uFF1B\uFF1A])\s*/)
    .map((c) => c.trim())
    .filter(Boolean);

  if (clauses.length > 1) {
    const atomicClauses: string[] = [];
    for (const clause of clauses) {
      if (countEffectiveWords(clause) > maxWordsPerChunk) {
        atomicClauses.push(...splitByWordOrCharBudget(clause, maxWordsPerChunk));
      } else {
        atomicClauses.push(clause);
      }
    }
    const packed: string[] = [];
    let current = '';
    for (const piece of atomicClauses) {
      const candidate = joinDialogueFragments(current, piece);
      if (current && countEffectiveWords(candidate) > maxWordsPerChunk) {
        packed.push(current.trim());
        current = piece;
      } else {
        current = candidate;
      }
    }
    if (current.trim()) packed.push(current.trim());
    return packed;
  }

  return splitByWordOrCharBudget(trimmed, maxWordsPerChunk);
}

function splitLongTextBySentence(text: string, maxWordsPerChunk: number): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (countEffectiveWords(trimmed) <= maxWordsPerChunk) return [trimmed];

  const sentences = trimmed
    .split(/(?<=[.!?。！？])\s*/)
    .map((s) => s.trim())
    .filter(Boolean);

  const atomicUnits: string[] = [];
  for (const sentence of sentences) {
    if (countEffectiveWords(sentence) > maxWordsPerChunk) {
      atomicUnits.push(...splitOversizedSentence(sentence, maxWordsPerChunk));
    } else {
      atomicUnits.push(sentence);
    }
  }

  const chunks: string[] = [];
  let current = '';
  for (const unit of atomicUnits) {
    const candidate = joinDialogueFragments(current, unit);
    if (current && countEffectiveWords(candidate) > maxWordsPerChunk) {
      chunks.push(current.trim());
      current = unit;
    } else {
      current = candidate;
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

function buildSceneFloorplan(
  sceneNode: SceneNode,
  visualBible: VisualBible,
  warnings: string[]
): { floorplan: ContinuityFloorplan; locationId?: string; activeCharIds: string[] } {
  const locEntry = visualBible.locations.find(
    (l) => l.name.toUpperCase() === sceneNode.location.toUpperCase()
  );

  // Ordered distinct characters appearing in this scene
  const activeCharIds: string[] = [];
  const seen = new Set<string>();
  for (const el of sceneNode.elements) {
    if (el.type === 'character') {
      const name = (el.characterName ?? el.text).trim().toUpperCase();
      const entry = visualBible.characters.find((c) => c.name.toUpperCase() === name);
      const charId = entry?.id ?? name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
      if (!seen.has(charId)) {
        seen.add(charId);
        activeCharIds.push(charId);
      }
    }
  }

  if (activeCharIds.length > 3) {
    warnings.push(
      `MULTI_SUBJECT_COVERAGE_HINT: Scene ${sceneNode.sceneNumber} has ${activeCharIds.length} speaking characters; keep active foreground subjects <= 2-3 per shot.`
    );
  }

  const subjectPositions: Record<string, SubjectSpatialState> = {};
  const charNameOf = (id: string) =>
    visualBible.characters.find((c) => c.id === id)?.name ?? id;

  if (activeCharIds.length === 1) {
    const id0 = activeCharIds[0]!;
    const name0 = charNameOf(id0);
    subjectPositions[id0] = {
      characterId: id0,
      characterName: name0,
      frameSide: 'center',
      eyeline: 'L->R',
    };
  } else if (activeCharIds.length >= 2) {
    const id0 = activeCharIds[0]!;
    const id1 = activeCharIds[1]!;
    const name0 = charNameOf(id0);
    const name1 = charNameOf(id1);

    subjectPositions[id0] = {
      characterId: id0,
      characterName: name0,
      frameSide: 'left',
      eyeline: 'L->R',
      offscreenTarget: `${name1} screen-right`,
    };
    subjectPositions[id1] = {
      characterId: id1,
      characterName: name1,
      frameSide: 'right',
      eyeline: 'R->L',
      offscreenTarget: `${name0} screen-left`,
    };

    for (let k = 2; k < activeCharIds.length; k++) {
      const idk = activeCharIds[k]!;
      const namek = charNameOf(idk);
      subjectPositions[idk] = {
        characterId: idk,
        characterName: namek,
        frameSide: k % 2 === 0 ? 'center' : 'right',
        eyeline: k % 2 === 0 ? 'L->R' : 'R->L',
        offscreenTarget: `${name0} screen-left`,
      };
    }
  }

  const spatialDescriptions = Object.values(subjectPositions).map(
    (s) => `${s.characterName} frame-${s.frameSide} looking ${s.eyeline}`
  );
  const axisOfAction =
    spatialDescriptions.length > 0
      ? `180-degree axis locked (Zone A, 0° horizontal): ${spatialDescriptions.join('; ')}.`
      : `180-degree axis locked (Zone A, 0° horizontal) establishing ${sceneNode.location}.`;

  const floorplan: ContinuityFloorplan = {
    sceneId: sceneNode.sceneId,
    lineOfActionDeg: 0,
    cameraZoneSide: 'A',
    axisOfAction,
    subjectPositions,
    lightingLock:
      locEntry?.lightingSpec ?? `${sceneNode.intExt} ${sceneNode.timeOfDay} consistent key lighting`,
    keyLightDirection: locEntry?.keyLightDirection ?? 'screen-left',
  };

  return { floorplan, locationId: locEntry?.id, activeCharIds };
}

function buildWardrobeMap(charIds: string[], sceneId: string, visualBible: VisualBible): Record<string, string> {
  const map: Record<string, string> = {};
  for (const cid of charIds) {
    const entry = visualBible.characters.find((c) => c.id === cid);
    if (!entry) continue;
    const match =
      entry.wardrobeStates.find((w) => w.sceneIds.includes(sceneId)) ??
      entry.wardrobeStates[0];
    if (match) map[cid] = match.stateId;
  }
  return map;
}

function buildTimedBeatsForShot(
  durationSec: number,
  action: string,
  dialogue: DialogueLine[],
  sfx: string[],
  music: string | undefined,
  family: '2.0' | '2.5'
): TimedBeat[] {
  if (durationSec > 15 && family === '2.5' && dialogue.length === 0) {
    return create30sNarrativeBeatTemplate(durationSec, action);
  }
  if (durationSec <= 6 || dialogue.length <= 1) {
    return [
      {
        startSec: 0,
        endSec: durationSec,
        action,
        dialogue,
        sfx,
        music,
        subtitles: [],
      },
    ];
  }
  // Split into 2 balanced beats for multi-line exchanges
  const mid = Math.max(2, Math.floor(durationSec / 2));
  const half = Math.ceil(dialogue.length / 2);
  return [
    {
      startSec: 0,
      endSec: mid,
      action,
      dialogue: dialogue.slice(0, half),
      sfx,
      music,
      subtitles: [],
    },
    {
      startSec: mid,
      endSec: durationSec,
      action: 'Follow-through reaction and physical beat resolution.',
      dialogue: dialogue.slice(half),
      sfx: [],
      subtitles: [],
    },
  ];
}

/**
 * F12: Master-first Scene -> Beat -> Shot breakdown generator with 180° continuity floorplans,
 * 30° jump-cut safety by construction, and E18 monologue auto-splitting.
 */
export function generateShotBreakdown(
  ast: ScreenplayAST,
  visualBible: VisualBible,
  options: ShotBreakdownOptions = {}
): ShotBreakdownResult {
  const profile =
    options.profile ??
    resolveEffectiveProfile(
      options.targetModelProfile ?? 'seedance-2.5',
      options.providerId ?? 'byteplus-modelark'
    );
  const audioMode = options.audioMode ?? options.globalStyle?.audioMode ?? 'native_full';
  const pacing = options.pacing ?? 'balanced';
  const shotBudgetCap =
    pacing === 'long_take' && profile.family === '2.5'
      ? Math.min(24, profile.durationSec.max)
      : Math.min(15, profile.durationSec.max);

  const scenes: Scene[] = [];
  const allShots: Shot[] = [];
  const floorplans: ContinuityFloorplan[] = [];
  const warnings: string[] = [];
  let globalOrder = 0;

  const targetSceneSet = options.sceneIds ? new Set(options.sceneIds) : null;

  for (const sceneNode of ast.scenes) {
    if (targetSceneSet && !targetSceneSet.has(sceneNode.sceneId)) continue;

    const { floorplan, locationId, activeCharIds } = buildSceneFloorplan(
      sceneNode,
      visualBible,
      warnings
    );
    floorplans.push(floorplan);

    if (sceneNode.omitted) {
      scenes.push({
        sceneId: sceneNode.sceneId,
        sceneNumber: sceneNode.sceneNumber,
        slugline: sceneNode.slugline,
        locationId,
        pageEighths: sceneNode.pageEighths,
        estimatedDurationSec: 0,
        omitted: true,
        continuityFloorplan: floorplan,
        beats: [],
        notes: sceneNode.directorNotes,
      });
      continue;
    }

    const sceneBeats: Beat[] = [];
    const sceneShots: Shot[] = [];
    let shotIdxInScene = 0;
    let beatIdxInScene = 0;

    const toFramePositions = (charIds: string[]): FramePosition[] => {
      const out: FramePosition[] = [];
      for (const cid of charIds.slice(0, 3)) {
        const sp = floorplan.subjectPositions[cid];
        if (!sp) continue;
        out.push({
          characterId: sp.characterId,
          characterName: sp.characterName,
          side: sp.frameSide,
          eyeline: sp.eyeline,
          offscreenTarget: sp.offscreenTarget,
        });
      }
      return out;
    };

    // Extract raw opening actions, dialogue turns, lyrics, and closing actions
    interface DialogueTurn {
      characterId: string;
      speakerName: string;
      delivery?: string;
      line: string;
      language: string;
      isDualDialogue?: boolean;
      dualGroupId?: string;
      elementIdx: number;
    }

    const openingActions: string[] = [];
    const dialogueTurns: DialogueTurn[] = [];
    const closingActions: string[] = [];
    const sceneSfx: string[] = [];
    let sceneMusic: string | undefined;

    let seenFirstDialogue = false;
    let activeSpeakerName = '';
    let activeSpeakerId = '';
    let activeDelivery: string | undefined;

    sceneNode.elements.forEach((el, idx) => {
      if (el.type === 'action') {
        if (!seenFirstDialogue) openingActions.push(el.text);
        else closingActions.push(el.text);
        if (/\b(thunder|rain|gunshot|crash|slam|siren|footsteps|door)\b/i.test(el.text)) {
          sceneSfx.push(el.text.slice(0, 60));
        }
      } else if (el.type === 'lyric') {
        sceneMusic = `Vocals/score: ${el.text}`;
      } else if (el.type === 'character') {
        seenFirstDialogue = true;
        activeSpeakerName = (el.characterName ?? el.text).trim();
        const entry = visualBible.characters.find(
          (c) => c.name.toUpperCase() === activeSpeakerName.toUpperCase()
        );
        activeSpeakerId =
          entry?.id ?? activeSpeakerName.toLowerCase().replace(/[^a-z0-9]+/g, '_');
        activeDelivery = undefined;
      } else if (el.type === 'parenthetical') {
        activeDelivery = el.text.replace(/^\(/, '').replace(/\)$/, '').trim();
      } else if (el.type === 'dialogue' && activeSpeakerName) {
        const entry = visualBible.characters.find((c) => c.id === activeSpeakerId);
        dialogueTurns.push({
          characterId: activeSpeakerId,
          speakerName: activeSpeakerName,
          delivery: activeDelivery,
          line: el.text,
          language: entry?.voiceProfile.language ?? 'en',
          isDualDialogue: el.isDualDialogue,
          dualGroupId: el.dualDialogueGroupId,
          elementIdx: sceneNode.elementRange[0] + idx,
        });
        activeDelivery = undefined;
      }
    });

    const addShot = (
      beat: Beat,
      spec: {
        title: string;
        description: string;
        coverageRole: Shot['coverageRole'];
        shotSize: Shot['shotSize'];
        cameraAngle: Shot['cameraAngle'];
        cameraAzimuthDeg: number;
        cameraMovement: Shot['cameraMovement'];
        lensSpec: string;
        durationSec: number;
        charIds: string[];
        dialogue: DialogueLine[];
        sfx?: string[];
        music?: string;
        startState: string;
        endState: string;
        isNeutralAxisBridge?: boolean;
      }
    ) => {
      const shotCode = `${sceneNode.sceneNumber}${indexToAlpha(shotIdxInScene)}`;
      const shotId = `${sceneNode.sceneId}_sh_${String(shotIdxInScene + 1).padStart(2, '0')}`;
      shotIdxInScene += 1;

      const clampedDuration = Math.max(
        profile.durationSec.min,
        Math.min(profile.durationSec.max, Math.round(spec.durationSec))
      );

      const timedBeats = buildTimedBeatsForShot(
        clampedDuration,
        spec.description,
        spec.dialogue,
        spec.sfx ?? [],
        spec.music,
        profile.family
      );

      const shot: Shot = {
        shotId,
        sceneId: sceneNode.sceneId,
        beatId: beat.beatId,
        shotCode,
        orderIndex: globalOrder,
        title: spec.title,
        description: spec.description,
        coverageRole: spec.coverageRole,
        shotSize: spec.shotSize,
        cameraAngle: spec.cameraAngle,
        cameraAzimuthDeg: spec.cameraAzimuthDeg,
        cameraZoneSide: floorplan.cameraZoneSide,
        isNeutralAxisBridge: spec.isNeutralAxisBridge,
        cameraMovement: spec.cameraMovement,
        lensSpec: spec.lensSpec,
        lightingSpec: floorplan.lightingLock,
        durationSec: clampedDuration,
        seedanceTaskMode: 't2v',
        continuity: {
          framePositions: toFramePositions(spec.charIds),
          startState: spec.startState,
          endState: spec.endState,
          wardrobeStateMap: buildWardrobeMap(spec.charIds, sceneNode.sceneId, visualBible),
        },
        multimodalRefs: [],
        timedBeats,
        compiledPrompt: '',
        lintResults: [],
        takes: [],
      };

      const compiled = compileSeedancePrompt(shot, {
        profile,
        audioMode,
        visualBible,
        scene: {
          sceneId: sceneNode.sceneId,
          sceneNumber: sceneNode.sceneNumber,
          slugline: sceneNode.slugline,
          locationId,
          pageEighths: sceneNode.pageEighths,
          estimatedDurationSec: sceneNode.estimatedDurationSec,
          omitted: false,
          continuityFloorplan: floorplan,
          beats: [],
          notes: sceneNode.directorNotes,
        },
        globalStyle: options.globalStyle,
      });
      shot.compiledPrompt = compiled.compiledPrompt;

      globalOrder += 1;
      beat.shots.push(shotId);
      sceneShots.push(shot);
      allShots.push(shot);
    };

    // 1. Master / Establishing Shot (1A — ALWAYS Master-First!)
    beatIdxInScene += 1;
    const masterBeat: Beat = {
      beatId: `${sceneNode.sceneId}_b_${String(beatIdxInScene).padStart(2, '0')}`,
      sceneId: sceneNode.sceneId,
      summary: openingActions[0] ?? `Establish ${sceneNode.location} (${sceneNode.timeOfDay})`,
      dramaticFunction: 'establish',
      sourceElementRange: sceneNode.elementRange,
      shots: [],
    };
    sceneBeats.push(masterBeat);

    const openDesc =
      openingActions.join(' ').trim() ||
      `Wide master establishing ${sceneNode.location} (${sceneNode.timeOfDay}).`;
    addShot(masterBeat, {
      title: `${sceneNode.location} — Master Establishing`,
      description: openDesc,
      coverageRole: openingActions.length > 0 ? 'establishing' : 'master',
      shotSize: 'WS',
      cameraAngle: 'eye_level',
      cameraAzimuthDeg: 90, // Squarely perpendicular in Zone A
      cameraMovement: 'slow_push_in',
      lensSpec: '35mm f/2.8',
      durationSec: pacing === 'tight' ? 5 : 6,
      charIds: activeCharIds,
      dialogue: [],
      sfx: sceneSfx.slice(0, 1),
      music: sceneMusic,
      startState: `Opening establishing composition of ${sceneNode.location}`,
      endState: `Subjects settled in spatial geography ready for coverage cut`,
    });

    // 2. Dialogue Coverage Shots (30° rule safe: Speaker 1 @ 50° MCU, Speaker 2 @ 130° MCU)
    let turnIdx = 0;
    while (turnIdx < dialogueTurns.length) {
      const turn = dialogueTurns[turnIdx]!;

      // Check Dual Dialogue pair (E17)
      if (turn.dualGroupId && dialogueTurns[turnIdx + 1]?.dualGroupId === turn.dualGroupId) {
        const rightTurn = dialogueTurns[turnIdx + 1]!;
        warnings.push(
          `DUAL_DIALOGUE_COVERAGE_CAUTION: Scene ${sceneNode.sceneNumber} contains simultaneous dialogue (${turn.speakerName} & ${rightTurn.speakerName}); Seedance lip-sync works best if split or mixed in DAW.`
        );
        beatIdxInScene += 1;
        const ddBeat: Beat = {
          beatId: `${sceneNode.sceneId}_b_${String(beatIdxInScene).padStart(2, '0')}`,
          sceneId: sceneNode.sceneId,
          summary: `Dual dialogue: ${turn.speakerName} & ${rightTurn.speakerName}`,
          dramaticFunction: 'escalate',
          sourceElementRange: [turn.elementIdx, rightTurn.elementIdx],
          shots: [],
        };
        sceneBeats.push(ddBeat);

        const ddLines: DialogueLine[] = [
          {
            speakerId: turn.characterId,
            speakerName: turn.speakerName,
            language: turn.language,
            delivery: turn.delivery,
            line: turn.line,
            isDualDialogue: true,
          },
          {
            speakerId: rightTurn.characterId,
            speakerName: rightTurn.speakerName,
            language: rightTurn.language,
            delivery: rightTurn.delivery,
            line: rightTurn.line,
            isDualDialogue: true,
          },
        ];
        const budget = estimateDialogueDurationSec(ddLines);
        addShot(ddBeat, {
          title: `Two-Shot — ${turn.speakerName} & ${rightTurn.speakerName} (Dual)`,
          description: `${turn.speakerName} and ${rightTurn.speakerName} speak over each other across the frame.`,
          coverageRole: 'two_shot',
          shotSize: 'MS',
          cameraAngle: 'eye_level',
          cameraAzimuthDeg: 90,
          cameraMovement: 'static',
          lensSpec: '40mm f/2.0',
          durationSec: Math.max(5, Math.min(shotBudgetCap, Math.ceil(budget.estimatedSec / 0.8))),
          charIds: [turn.characterId, rightTurn.characterId],
          dialogue: ddLines,
          startState: `${turn.speakerName} and ${rightTurn.speakerName} squared off in two-shot`,
          endState: `Both characters hold tense eyelines after overlapping exchange`,
        });
        turnIdx += 2;
        continue;
      }

      // E18: Monologue Auto-Split when single line exceeds 90% of shotBudgetCap
      const singleBudget = estimateDialogueDurationSec([
        { speakerId: turn.characterId, speakerName: turn.speakerName, line: turn.line },
      ]);
      const maxWordsForCap = Math.max(12, Math.floor((shotBudgetCap * 0.85 - 0.5) * 2.3));
      const chunks =
        singleBudget.estimatedSec > shotBudgetCap * 0.9
          ? splitLongTextBySentence(turn.line, maxWordsForCap)
          : [turn.line];

      const charOrderIdx = activeCharIds.indexOf(turn.characterId);
      const isLeftSpeaker = charOrderIdx <= 0 || charOrderIdx % 2 === 0;
      const baseAzimuth = isLeftSpeaker ? 50 : 130;

      chunks.forEach((chunkText, cIdx) => {
        beatIdxInScene += 1;
        const isEscalation = cIdx > 0 || turnIdx === dialogueTurns.length - 1;
        const beat: Beat = {
          beatId: `${sceneNode.sceneId}_b_${String(beatIdxInScene).padStart(2, '0')}`,
          sceneId: sceneNode.sceneId,
          summary: `${turn.speakerName}: ${chunkText.slice(0, 60)}`,
          dramaticFunction: isEscalation ? 'turn' : 'escalate',
          sourceElementRange: [turn.elementIdx, turn.elementIdx],
          shots: [],
        };
        sceneBeats.push(beat);

        const lineObj: DialogueLine = {
          speakerId: turn.characterId,
          speakerName: turn.speakerName,
          language: turn.language,
          delivery: turn.delivery,
          line: chunkText,
        };
        const chunkBudget = estimateDialogueDurationSec([lineObj]);
        const targetDur = Math.max(
          profile.durationSec.min,
          Math.min(shotBudgetCap, Math.ceil(chunkBudget.estimatedSec / 0.8) + 1)
        );

        // Vary shot size & azimuth on split chunks so 30° jump-cut rule is ALWAYS satisfied!
        let chunkShotSize: Shot['shotSize'] =
          cIdx === 0 ? 'MCU' : cIdx % 2 === 1 ? 'CU' : 'MS';
        let chunkAzimuth =
          cIdx === 0
            ? baseAzimuth
            : isLeftSpeaker
              ? Math.max(15, baseAzimuth - 35)
              : Math.min(165, baseAzimuth + 35);

        const prevChunkShot = sceneShots[sceneShots.length - 1];
        if (prevChunkShot) {
          const sharesSpeaker = prevChunkShot.continuity.framePositions.some(
            (p) => p.characterId === turn.characterId
          );
          if (sharesSpeaker) {
            const angleDiff = Math.abs(chunkAzimuth - prevChunkShot.cameraAzimuthDeg);
            const sizeDiff = Math.abs(
              SHOT_SIZE_RANK[chunkShotSize] - SHOT_SIZE_RANK[prevChunkShot.shotSize]
            );
            if (angleDiff < 35 && sizeDiff < 2) {
              chunkAzimuth =
                prevChunkShot.cameraAzimuthDeg <= 90
                  ? Math.min(165, prevChunkShot.cameraAzimuthDeg + 40)
                  : Math.max(15, prevChunkShot.cameraAzimuthDeg - 40);
            }
          }
        }

        addShot(beat, {
          title: `${turn.speakerName} — ${cIdx === 0 ? 'Single MCU' : 'Coverage Progression'}`,
          description: `${turn.speakerName} delivers line with focused expression and natural gesture.`,
          coverageRole: chunkShotSize === 'CU' ? 'close_up' : 'single_mcu',
          shotSize: chunkShotSize,
          cameraAngle: 'eye_level',
          cameraAzimuthDeg: chunkAzimuth,
          cameraMovement: cIdx > 0 ? 'slow_push_in' : 'static',
          lensSpec: chunkShotSize === 'CU' ? '85mm f/1.8' : '50mm f/2.0',
          durationSec: targetDur,
          charIds: [turn.characterId],
          dialogue: [lineObj],
          startState: `${turn.speakerName} engaged in conversation looking along floorplan eyeline`,
          endState: `${turn.speakerName} finishes phrase and holds eyeline`,
        });
      });

      turnIdx += 1;
    }

    // 3. Closing Action / Button Shot (if closing action exists)
    if (closingActions.length > 0) {
      beatIdxInScene += 1;
      const closeBeat: Beat = {
        beatId: `${sceneNode.sceneId}_b_${String(beatIdxInScene).padStart(2, '0')}`,
        sceneId: sceneNode.sceneId,
        summary: closingActions[closingActions.length - 1]!,
        dramaticFunction: 'transition',
        sourceElementRange: sceneNode.elementRange,
        shots: [],
      };
      sceneBeats.push(closeBeat);

      const prevShot = sceneShots[sceneShots.length - 1];
      let closeShotSize: Shot['shotSize'] = 'CU';
      let closeAzimuth = 15;
      if (prevShot) {
        const angleDiff = Math.abs(closeAzimuth - prevShot.cameraAzimuthDeg);
        const sizeDiff = Math.abs(
          SHOT_SIZE_RANK[closeShotSize] - SHOT_SIZE_RANK[prevShot.shotSize]
        );
        if (angleDiff < 35 && sizeDiff < 2) {
          closeAzimuth =
            prevShot.cameraAzimuthDeg <= 90
              ? Math.min(165, prevShot.cameraAzimuthDeg + 45)
              : Math.max(15, prevShot.cameraAzimuthDeg - 45);
          if (prevShot.shotSize === 'CU' || prevShot.shotSize === 'ECU') {
            closeShotSize = 'MS';
          }
        }
      }

      addShot(closeBeat, {
        title: `${sceneNode.location} — Closing Beat`,
        description: closingActions.join(' '),
        coverageRole: 'reaction',
        shotSize: closeShotSize,
        cameraAngle: 'eye_level',
        cameraAzimuthDeg: closeAzimuth,
        cameraMovement: 'static',
        lensSpec: closeShotSize === 'CU' ? '85mm f/2.0' : '50mm f/2.0',
        durationSec: 4,
        charIds: activeCharIds.slice(0, 1),
        dialogue: [],
        sfx: sceneSfx.slice(1, 2),
        startState: 'Quiet aftermath of exchange',
        endState: 'Subject holds silent visual button before scene cut',
      });
    }

    scenes.push({
      sceneId: sceneNode.sceneId,
      sceneNumber: sceneNode.sceneNumber,
      slugline: sceneNode.slugline,
      locationId,
      pageEighths: sceneNode.pageEighths,
      estimatedDurationSec: sceneNode.estimatedDurationSec,
      omitted: false,
      continuityFloorplan: floorplan,
      beats: sceneBeats,
      notes: sceneNode.directorNotes,
    });
  }

  const continuityAudit = auditShotContinuity(scenes, allShots, profile);

  return {
    scenes,
    shots: allShots,
    floorplans,
    continuityAudit,
    warnings,
  };
}
