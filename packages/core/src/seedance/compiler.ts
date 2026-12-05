import type {
  AudioMode,
  CameraMovement,
  DialogueLine,
  EffectiveModelCapabilityProfile,
  GlobalStyle,
  MultimodalRefSlot,
  Scene,
  Shot,
  TimedBeat,
  VisualBible,
} from '../schemas/index.js';
import { deepClone } from '../utils/id.js';

export interface CompilePromptOptions {
  profile: EffectiveModelCapabilityProfile;
  audioMode: AudioMode;
  visualBible?: VisualBible;
  scene?: Scene;
  globalStyle?: GlobalStyle;
  whiteModelTagStyle?: 'en' | 'zh';
  omniFirstFrameSlotTag?: string;
  omniLastFrameSlotTag?: string;
  explicitNoSubtitles?: boolean;
  watermark?: boolean;
  extraConstraints?: string[];
}

export interface CompiledPromptResult {
  compiledPrompt: string;
  layers: {
    layer1References: string;
    layer2SubjectAction: string;
    layer3EnvironmentCinematography: string;
    layer4CameraContinuity: string;
    layer5TimelineAndAudio: string;
    constraintsFooter: string;
  };
  orderedMediaRefs: MultimodalRefSlot[];
  boundTags: string[];
  referencedTagsInPrompt: string[];
  unboundTags: string[];
  unusedRefSlots: string[];
  charCount: number;
  exceedsHardCharLimit: boolean;
  exceedsSoftCharLimit: boolean;
  languageTagsInjected: Array<{ line: string; language: string; formatted: string }>;
  bgmSuppressed: boolean;
  generateAudioRecommended: boolean;
  timelineFormat: 'seedance-2.0-shots' | 'seedance-2.5-timecoded';
}

const LANGUAGE_DISPLAY_NAMES: Record<string, string> = {
  en: 'English',
  zh: 'Chinese',
  ja: 'Japanese',
  ko: 'Korean',
  fr: 'French',
  es: 'Spanish',
  de: 'German',
  it: 'Italian',
  pt: 'Portuguese',
  ru: 'Russian',
  ar: 'Arabic',
  hi: 'Hindi',
  th: 'Thai',
  vi: 'Vietnamese',
  nl: 'Dutch',
  pl: 'Polish',
  tr: 'Turkish',
  sv: 'Swedish',
  uk: 'Ukrainian',
};

const CAMERA_MOVEMENT_PHRASES: Record<CameraMovement, string> = {
  static: 'Locked-off static camera on tripod',
  slow_push_in: 'Slow, steady dolly push-in',
  pull_out: 'Smooth dolly pull-out revealing the space',
  pan_left: 'Measured pan left across the scene',
  pan_right: 'Measured pan right across the scene',
  tilt_up: 'Controlled tilt upward',
  tilt_down: 'Controlled tilt downward',
  tracking_lateral: 'Smooth lateral tracking shot parallel to subject',
  dolly_follow: 'Steady dolly follow behind subject pace',
  crane_up: 'Gradual crane rise overhead',
  crane_down: 'Gradual crane descent into frame',
  orbit: 'Controlled arc orbit around subject',
  handheld: 'Subtle handheld camera with natural breathing motion',
  whip_pan: 'Crisp whip pan transition',
  rack_focus: 'Deliberate rack focus from foreground to background',
  fpv: 'Fluid first-person motion camera',
};

export const AT_REF_TAG_REGEX = /@(Image|Video|Audio|WhiteModel|白模)\s*(\d+)/gi;

/**
 * Deterministic Unicode script & keyword language detector for E10 dialogue tagging.
 */
export function detectScriptLanguage(text: string): string | null {
  if (/[\u3040-\u309F\u30A0-\u30FF]/.test(text)) return 'ja';
  if (/[\uAC00-\uD7AF\u1100-\u11FF]/.test(text)) return 'ko';
  if (/[\u0400-\u04FF]/.test(text)) return 'ru';
  if (/[\u0600-\u06FF]/.test(text)) return 'ar';
  if (/[\u0900-\u097F]/.test(text)) return 'hi';
  if (/[\u0E00-\u0E7F]/.test(text)) return 'th';
  if (/[\u4E00-\u9FFF]/.test(text)) return 'zh';

  const lower = text.toLowerCase();
  if (/\b(bonjour|merci|tout le monde|je suis|s'il vous|bonsoir|au revoir|mon ami)\b/i.test(lower)) {
    return 'fr';
  }
  if (/\b(hola|gracias|buenos d[ií]as|buenas noches|por favor|adi[oó]s|lo siento)\b/i.test(lower)) {
    return 'es';
  }
  if (/\b(hallo|danke|guten tag|guten morgen|bitte sch[oö]n|auf wiedersehen|ich bin)\b/i.test(lower)) {
    return 'de';
  }
  if (/\b(ciao|grazie|buongiorno|buonasera|arrivederci|per favore)\b/i.test(lower)) {
    return 'it';
  }
  if (/\b(ol[aá]|obrigado|obrigada|bom dia|boa noite|tudo bem)\b/i.test(lower)) {
    return 'pt';
  }
  return null;
}

export function getLanguageDisplayName(isoCode: string): string {
  const normalized = isoCode.toLowerCase().split(/[-_]/)[0] ?? isoCode.toLowerCase();
  return LANGUAGE_DISPLAY_NAMES[normalized] ?? isoCode;
}

export function isNonEnZhLanguage(isoCode: string | null | undefined): boolean {
  if (!isoCode) return false;
  const base = isoCode.toLowerCase().split(/[-_]/)[0] ?? '';
  return base !== '' && base !== 'en' && base !== 'zh';
}

export function normalizeAtTag(kindRaw: string, index: number, whiteModelStyle: 'en' | 'zh' = 'en'): string {
  const lower = kindRaw.toLowerCase();
  if (lower === 'image') return `@Image ${index}`;
  if (lower === 'video') return `@Video ${index}`;
  if (lower === 'audio') return `@Audio ${index}`;
  if (lower === 'whitemodel' || kindRaw === '白模') {
    return whiteModelStyle === 'zh' ? `@白模${index}` : `@WhiteModel ${index}`;
  }
  return `@${kindRaw} ${index}`;
}

/**
 * Generates a canonical 4-beat narrative template for Seedance 2.5 long takes (16-30s).
 */
export function create30sNarrativeBeatTemplate(totalSec: number, baseAction = ''): TimedBeat[] {
  const clamped = Math.max(4, Math.min(30, Math.round(totalSec)));
  if (clamped <= 6) {
    return [
      {
        startSec: 0,
        endSec: clamped,
        action: baseAction || 'Opening movement and primary dramatic beat',
        dialogue: [],
        sfx: [],
        subtitles: [],
      },
    ];
  }
  if (clamped <= 15) {
    const mid = Math.max(2, Math.round(clamped * 0.5));
    return [
      {
        startSec: 0,
        endSec: mid,
        action: baseAction || 'Opening setup and initial action',
        dialogue: [],
        sfx: [],
        subtitles: [],
      },
      {
        startSec: mid,
        endSec: clamped,
        action: 'Beat escalation and visual resolution',
        dialogue: [],
        sfx: [],
        subtitles: [],
      },
    ];
  }
  // Canonical 4-beat 30s Seedance 2.5 narrative cadence scaled proportionally
  const b1 = Math.max(3, Math.round((5 / 30) * clamped));
  const b2 = Math.max(b1 + 3, Math.round((16 / 30) * clamped));
  const b3 = Math.max(b2 + 3, Math.round((25 / 30) * clamped));
  return [
    {
      startSec: 0,
      endSec: b1,
      action: baseAction || 'Hook: establish spatial geography and subject entry',
      dialogue: [],
      sfx: [],
      subtitles: [],
    },
    {
      startSec: b1,
      endSec: b2,
      action: 'Development: primary interaction and rising dramatic tension',
      dialogue: [],
      sfx: [],
      subtitles: [],
    },
    {
      startSec: b2,
      endSec: b3,
      action: 'Escalation: emotional turn and decisive physical beat',
      dialogue: [],
      sfx: [],
      subtitles: [],
    },
    {
      startSec: b3,
      endSec: clamped,
      action: 'Resolution: settle into clear final visual composition',
      dialogue: [],
      sfx: [],
      subtitles: [],
    },
  ];
}

function wrapAngleSfx(raw: string): string {
  const trimmed = raw.trim().replace(/^<+/, '').replace(/>+$/, '').trim();
  return `<${trimmed}>`;
}

function wrapParenMusic(raw: string): string {
  const trimmed = raw.trim().replace(/^\(+/, '').replace(/\)+$/, '').trim();
  return `(${trimmed})`;
}

function wrapBracketSubtitle(raw: string): string {
  const trimmed = raw.trim().replace(/^\[+/, '').replace(/\]+$/, '').trim();
  return `[${trimmed}]`;
}

function normalizeAndOrderRefs(
  refs: MultimodalRefSlot[],
  whiteModelStyle: 'en' | 'zh'
): { ordered: MultimodalRefSlot[]; boundTags: string[]; kindCounts: Record<string, number> } {
  const cloned = deepClone(refs);
  let imgIdx = 0;
  let vidIdx = 0;
  let audIdx = 0;
  let wmIdx = 0;

  const boundTags: string[] = [];

  for (const ref of cloned) {
    if (ref.sourceType === 'white_model') {
      wmIdx += 1;
      ref.slotTag = whiteModelStyle === 'zh' ? `@白模${wmIdx}` : `@WhiteModel ${wmIdx}`;
      boundTags.push(ref.slotTag);
    } else if (
      ref.apiRole === 'reference_image' ||
      ref.apiRole === 'first_frame' ||
      ref.apiRole === 'last_frame'
    ) {
      imgIdx += 1;
      ref.slotTag = `@Image ${imgIdx}`;
      boundTags.push(ref.slotTag);
    } else if (ref.apiRole === 'reference_video') {
      vidIdx += 1;
      ref.slotTag = `@Video ${vidIdx}`;
      boundTags.push(ref.slotTag);
    } else if (ref.apiRole === 'reference_audio') {
      audIdx += 1;
      ref.slotTag = `@Audio ${audIdx}`;
      boundTags.push(ref.slotTag);
    }
  }

  return {
    ordered: cloned,
    boundTags,
    kindCounts: {
      image: imgIdx,
      video: vidIdx,
      audio: audIdx,
      whitemodel: wmIdx,
    },
  };
}

function buildLayer1References(
  orderedRefs: MultimodalRefSlot[],
  options: CompilePromptOptions,
  visualBible?: VisualBible
): string {
  if (orderedRefs.length === 0) return '';

  const lines: string[] = [];
  const firstFrameSlot = options.omniFirstFrameSlotTag;
  const lastFrameSlot = options.omniLastFrameSlotTag;

  for (const ref of orderedRefs) {
    const job = ref.assignedJob?.trim() || 'visual reference';
    if (firstFrameSlot && ref.slotTag === firstFrameSlot) {
      lines.push(`${ref.slotTag} as the first frame, showing ${job}.`);
      continue;
    }
    if (lastFrameSlot && ref.slotTag === lastFrameSlot) {
      lines.push(`${ref.slotTag} as the final target frame, showing ${job}.`);
      continue;
    }

    if (ref.sourceType === 'white_model') {
      const firstMatImg = orderedRefs.find(
        (r) => r.sourceType !== 'white_model' && r.apiRole === 'reference_image'
      );
      const matClause = firstMatImg
        ? ` with materials, textures, and lighting from ${firstMatImg.slotTag}`
        : '';
      lines.push(
        `Render geometry, blocking, and camera path from ${ref.slotTag} (${job})${matClause}.`
      );
    } else if (ref.sourceType === 'green_screen') {
      lines.push(
        `Extract actor performance from green-screen clip ${ref.slotTag} (${job}), relighting skin, hair, and cloth physics to match the scene environment.`
      );
    } else if (ref.sourceType === 'character') {
      const char = visualBible?.characters.find(
        (c) => c.id === ref.characterId || c.name.toLowerCase() === job.toLowerCase()
      );
      const label = char ? `${char.name} (${job})` : job;
      lines.push(`Use ${label} from ${ref.slotTag} as subject identity.`);
    } else if (ref.sourceType === 'location') {
      lines.push(`Use ${job} from ${ref.slotTag} as the scene environment.`);
    } else if (ref.sourceType === 'camera_motion') {
      lines.push(`Follow the camera trajectory and pacing from ${ref.slotTag} (${job}).`);
    } else if (ref.apiRole === 'reference_audio') {
      lines.push(`Match vocal timbre / sound reference from ${ref.slotTag} (${job}).`);
    } else if (ref.apiRole === 'first_frame') {
      lines.push(`${ref.slotTag} establishes the exact opening frame (${job}).`);
    } else if (ref.apiRole === 'last_frame') {
      lines.push(`${ref.slotTag} defines the exact closing frame (${job}).`);
    } else if (ref.apiRole === 'reference_video') {
      lines.push(`Reference motion and timing from ${ref.slotTag} (${job}).`);
    } else {
      lines.push(`Reference ${job} from ${ref.slotTag}.`);
    }
  }

  return lines.join(' ');
}

function buildLayer2SubjectAction(shot: Shot, visualBible?: VisualBible): string {
  const parts: string[] = [];
  const charIds = new Set<string>();

  for (const pos of shot.continuity.framePositions) {
    charIds.add(pos.characterId);
  }
  for (const beat of shot.timedBeats) {
    for (const d of beat.dialogue) {
      if (d.speakerId) charIds.add(d.speakerId);
    }
  }

  if (visualBible) {
    for (const charId of charIds) {
      const entry = visualBible.characters.find((c) => c.id === charId);
      if (!entry) continue;
      const activeWardrobeId = shot.continuity.wardrobeStateMap[charId];
      const wardrobe =
        entry.wardrobeStates.find((w) => w.stateId === activeWardrobeId) ??
        entry.wardrobeStates[0];
      const wardrobeClause = wardrobe ? ` Wearing ${wardrobe.label}.` : '';
      const desc = entry.canonicalDescription.trim();
      parts.push(`${entry.name}: ${desc}${wardrobeClause}`);
    }
  }

  if (shot.continuity.startState.trim()) {
    parts.push(`Opening state: ${shot.continuity.startState.trim()}.`);
  } else if (parts.length === 0 && shot.description.trim()) {
    parts.push(shot.description.trim());
  }

  return parts.join(' ');
}

function buildLayer3EnvironmentCinematography(
  shot: Shot,
  scene?: Scene,
  visualBible?: VisualBible,
  globalStyle?: GlobalStyle
): string {
  const parts: string[] = [];
  const location = visualBible?.locations.find((l) => l.id === scene?.locationId);

  if (location) {
    parts.push(
      `Location: ${location.intExt}. ${location.name} (${location.timeOfDay}), ${location.lightingSpec}, key light from ${location.keyLightDirection}.`
    );
  } else if (scene?.slugline) {
    parts.push(`Setting: ${scene.slugline}.`);
  }

  if (shot.lightingSpec?.trim()) {
    parts.push(`Lighting: ${shot.lightingSpec.trim()}.`);
  } else if (scene?.continuityFloorplan.lightingLock) {
    parts.push(`Lighting continuity: ${scene.continuityFloorplan.lightingLock}.`);
  }

  const framing = `${shot.shotSize} ${shot.cameraAngle.replace(/_/g, ' ')} on ${shot.lensSpec}`;
  parts.push(`Cinematography: ${framing}.`);

  if (globalStyle) {
    parts.push(`${globalStyle.colorGrade}, ${globalStyle.filmTexture}.`);
  }

  return parts.join(' ');
}

function buildLayer4CameraContinuity(shot: Shot, scene?: Scene, visualBible?: VisualBible): string {
  const parts: string[] = [];
  const movePhrase = CAMERA_MOVEMENT_PHRASES[shot.cameraMovement] ?? 'Steady camera';
  parts.push(`${movePhrase}.`);

  if (scene?.continuityFloorplan.axisOfAction) {
    parts.push(scene.continuityFloorplan.axisOfAction);
  }

  for (const pos of shot.continuity.framePositions) {
    const charName =
      pos.characterName ??
      visualBible?.characters.find((c) => c.id === pos.characterId)?.name ??
      pos.characterId;
    const offscreen = pos.offscreenTarget ? `; ${pos.offscreenTarget} off-screen` : '';
    parts.push(
      `${charName} positioned frame-${pos.side} looking ${pos.eyeline}${offscreen}.`
    );
  }

  return parts.join(' ');
}

function formatDialogueLine(
  d: DialogueLine,
  visualBible: VisualBible | undefined,
  languageTagsInjected: Array<{ line: string; language: string; formatted: string }>
): string {
  const charEntry = visualBible?.characters.find(
    (c) => c.id === d.speakerId || c.name.toLowerCase() === d.speakerName.toLowerCase()
  );
  const resolvedLang =
    d.language?.trim() ||
    detectScriptLanguage(d.line) ||
    charEntry?.voiceProfile.language ||
    'en';

  const deliveryPart = d.delivery?.trim() ? ` (${d.delivery.trim()})` : '';
  const cleanLine = d.line.trim().replace(/^\{+/, '').replace(/\}+$/, '');

  if (isNonEnZhLanguage(resolvedLang)) {
    const displayName = getLanguageDisplayName(resolvedLang);
    const formatted = `${d.speakerName}${deliveryPart} says in ${displayName} {${cleanLine}}`;
    languageTagsInjected.push({ line: cleanLine, language: resolvedLang, formatted });
    return formatted;
  }

  return `${d.speakerName}${deliveryPart} says {${cleanLine}}`;
}

/**
 * Compiles a Shot into a best-practice 5-layer Seedance 2.0 or 2.5 prompt with
 * @-tag binding validation, official audio/subtitle markup, E10 language tagging,
 * dual-format timeline output, and E20 DAW BGM suppression.
 */
export function compileSeedancePrompt(
  shot: Shot,
  options: CompilePromptOptions
): CompiledPromptResult {
  const whiteModelStyle = options.whiteModelTagStyle ?? 'en';
  const audioMode = shot.audioModeOverride ?? options.audioMode;
  const { ordered, boundTags, kindCounts } = normalizeAndOrderRefs(
    shot.multimodalRefs,
    whiteModelStyle
  );

  const layer1References = buildLayer1References(
    ordered,
    {
      ...options,
      omniFirstFrameSlotTag: options.omniFirstFrameSlotTag ?? shot.omniFirstFrameSlotTag,
    },
    options.visualBible
  );
  const layer2SubjectAction = buildLayer2SubjectAction(shot, options.visualBible);
  const layer3EnvironmentCinematography = buildLayer3EnvironmentCinematography(
    shot,
    options.scene,
    options.visualBible,
    options.globalStyle
  );
  const layer4CameraContinuity = buildLayer4CameraContinuity(
    shot,
    options.scene,
    options.visualBible
  );

  const languageTagsInjected: Array<{ line: string; language: string; formatted: string }> = [];
  const beats: TimedBeat[] =
    shot.timedBeats.length > 0
      ? shot.timedBeats
      : [
          {
            startSec: 0,
            endSec: Math.max(4, shot.durationSec > 0 ? shot.durationSec : 5),
            action: shot.description || 'Primary shot action.',
            dialogue: [],
            sfx: [],
            subtitles: [],
          },
        ];

  const isSeedance25 = options.profile.family === '2.5';
  const timelineFormat: CompiledPromptResult['timelineFormat'] = isSeedance25
    ? 'seedance-2.5-timecoded'
    : 'seedance-2.0-shots';

  let anySubtitles = false;
  const beatLines: string[] = [];

  for (let i = 0; i < beats.length; i++) {
    const beat = beats[i]!;
    const segments: string[] = [];

    if (beat.camera?.trim()) {
      segments.push(`${beat.camera.trim()}.`);
    }
    if (beat.action.trim()) {
      segments.push(beat.action.trim());
    }

    if (audioMode !== 'silent_for_daw') {
      if (beat.dialogue.length > 0) {
        const formattedLines = beat.dialogue.map((d) =>
          formatDialogueLine(d, options.visualBible, languageTagsInjected)
        );
        // Link consecutive speakers with natural connector
        const joinedDialogue = formattedLines.reduce((acc, cur, idx) => {
          if (idx === 0) return cur;
          return `${acc}, then ${cur}`;
        }, '');
        segments.push(joinedDialogue);
      }

      if (beat.sfx.length > 0) {
        segments.push(beat.sfx.map(wrapAngleSfx).join(' '));
      }

      if (audioMode === 'native_dialogue_sfx_no_bgm') {
        if (i === 0 || beat.music) {
          segments.push('(No music)');
        }
      } else if (beat.music?.trim()) {
        segments.push(wrapParenMusic(beat.music));
      }
    }

    if (beat.subtitles.length > 0) {
      anySubtitles = true;
      segments.push(beat.subtitles.map(wrapBracketSubtitle).join(' '));
    }

    const body = segments.join(' ').trim();
    if (isSeedance25) {
      const start = Math.round(beat.startSec);
      const end = Math.round(beat.endSec);
      beatLines.push(`[${start}-${end}s] ${body}`);
    } else {
      beatLines.push(`Shot ${i + 1}: ${body}`);
    }
  }

  if (isSeedance25) {
    const endStateText =
      shot.continuity.endState.trim() ||
      'Subject settles into a clear resting pose as camera holds steady.';
    beatLines.push(`End state: ${endStateText}`);
  }

  const layer5TimelineAndAudio = beatLines.join('\n');

  // Constraints footer (positive stability anchors + official audio/overlay negatives ONLY)
  const constraintParts: string[] = [
    'Faces and body proportions remain stable with natural continuous physics.',
  ];
  const bgmSuppressed =
    audioMode === 'native_dialogue_sfx_no_bgm' || audioMode === 'silent_for_daw';
  const generateAudioRecommended = audioMode !== 'silent_for_daw';

  if (options.explicitNoSubtitles !== false && !anySubtitles) {
    constraintParts.push('No subtitles.');
  }
  if (audioMode === 'native_dialogue_sfx_no_bgm') {
    constraintParts.push('(No music) No BGM.');
  } else if (audioMode === 'silent_for_daw') {
    constraintParts.push('No BGM.');
  }
  if (options.watermark === false) {
    constraintParts.push('No watermark.');
  }
  if (options.extraConstraints) {
    for (const extra of options.extraConstraints) {
      if (extra.trim()) constraintParts.push(extra.trim());
    }
  }
  const constraintsFooter = constraintParts.join(' ');

  const compiledPrompt = [
    layer1References,
    layer2SubjectAction,
    layer3EnvironmentCinematography,
    layer4CameraContinuity,
    layer5TimelineAndAudio,
    constraintsFooter,
  ]
    .filter((section) => section.trim().length > 0)
    .join('\n\n');

  // Scan full compiled prompt (plus any raw shot.compiledPrompt if present) for @ tags
  const referencedSet = new Set<string>();
  const unboundSet = new Set<string>();

  const scanText = (text: string) => {
    AT_REF_TAG_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = AT_REF_TAG_REGEX.exec(text)) !== null) {
      const rawKind = match[1]!;
      const idx = Number.parseInt(match[2]!, 10);
      const norm = normalizeAtTag(rawKind, idx, whiteModelStyle);
      referencedSet.add(norm);

      const lowerKind = rawKind.toLowerCase();
      let maxForKind = 0;
      if (lowerKind === 'image') maxForKind = kindCounts.image ?? 0;
      else if (lowerKind === 'video') maxForKind = kindCounts.video ?? 0;
      else if (lowerKind === 'audio') maxForKind = kindCounts.audio ?? 0;
      else if (lowerKind === 'whitemodel' || rawKind === '白模') {
        maxForKind = kindCounts.whitemodel ?? 0;
      }

      if (idx < 1 || idx > maxForKind) {
        unboundSet.add(norm);
      }
    }
  };

  scanText(compiledPrompt);
  if (shot.compiledPrompt && shot.compiledPrompt !== compiledPrompt) {
    // Also detect unbound tags manually typed in beat actions already included above
    // (already scanned inside compiledPrompt)
  }

  const unusedRefSlots = boundTags.filter((tag) => !referencedSet.has(tag));

  return {
    compiledPrompt,
    layers: {
      layer1References,
      layer2SubjectAction,
      layer3EnvironmentCinematography,
      layer4CameraContinuity,
      layer5TimelineAndAudio,
      constraintsFooter,
    },
    orderedMediaRefs: ordered,
    boundTags,
    referencedTagsInPrompt: Array.from(referencedSet),
    unboundTags: Array.from(unboundSet),
    unusedRefSlots,
    charCount: compiledPrompt.length,
    exceedsHardCharLimit: compiledPrompt.length > options.profile.maxPromptChars,
    exceedsSoftCharLimit: compiledPrompt.length > options.profile.uiSoftPromptChars,
    languageTagsInjected,
    bgmSuppressed,
    generateAudioRecommended,
    timelineFormat,
  };
}
