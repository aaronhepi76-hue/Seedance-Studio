import type {
  ArkContentItem,
  AudioMode,
  EffectiveModelCapabilityProfile,
  LintIssue,
  LintResult,
  MultimodalRefSlot,
  Resolution,
  SeedanceTaskMode,
  Shot,
  TimedBeat,
  VisualBible,
} from '../schemas/index.js';
import { deepClone, utf8ByteLength } from '../utils/id.js';
import {
  AT_REF_TAG_REGEX,
  create30sNarrativeBeatTemplate,
  detectScriptLanguage,
  getLanguageDisplayName,
  isNonEnZhLanguage,
  normalizeAtTag,
} from './compiler.js';
import { resolveEffectiveProfile } from './profiles.js';

export const ASSET_LIBRARY_URI_REGEX = /^asset:\/\/[a-zA-Z0-9._-]+$/;

const LOCKED_TASK_MODES = new Set<SeedanceTaskMode>([
  'first_frame_i2v',
  'first_last_frame_i2v',
  'edit_video',
  'edit_audio',
  'extend_forward',
  'extend_backward',
  'seamless_transition',
]);

const SEEDANCE_25_ONLY_MODES = new Set<SeedanceTaskMode>([
  'edit_video',
  'edit_audio',
  'extend_forward',
  'extend_backward',
  'seamless_transition',
  'white_model_render',
  'green_screen_render',
]);

const EDIT_TRIGGER_REGEX =
  /\b(edit\s+video|add\s+(?:a|an|the|some)?|insert|remove|delete|modify|replace|change\s+[^.,;!?]{1,40}\s+to)\b/i;

const EXTEND_TRIGGER_REGEX =
  /\b(extend\s+(?:forward|backward|the\s+story)|continue\s+(?:from|the\s+video|the\s+shot)|extend|continue)\b/i;

const ALLOWLISTED_NEGATIVE_TARGETS = new Set([
  'subtitle',
  'subtitles',
  'bgm',
  'background music',
  'music',
  'watermark',
  'watermarks',
  'audio',
  'sound',
  'sounds',
  'dialogue',
  'dialog',
  'caption',
  'captions',
  'soundtrack',
  'score',
  'narration',
  'voiceover',
  'voice-over',
]);

const GENERAL_NO_NEGATIVE_REGEX = /\bno\s+(background\s+music|[a-z][a-z-]*)\b/gi;
const GENERAL_WITHOUT_NEGATIVE_REGEX =
  /\bwithout\s+(?:any\s+|a\s+|an\s+|the\s+)?(background\s+music|[a-z][a-z-]*)\b/gi;

const VISUAL_NEGATIVE_PATTERNS: Array<{ regex: RegExp; replacement: string; label: string }> = [
  { regex: /\bno\s+blur(?:ry|riness)?\b/gi, replacement: 'sharp crisp focus', label: 'no blur' },
  { regex: /\bdon'?t\s+show\s+hands?\b/gi, replacement: 'framed chest-up', label: "don't show hands" },
  { regex: /\bdo\s+not\s+show\s+hands?\b/gi, replacement: 'framed chest-up', label: 'do not show hands' },
  { regex: /\bno\s+hands?\b/gi, replacement: 'framed chest-up', label: 'no hands' },
  { regex: /\bno\s+crowds?\b/gi, replacement: 'empty quiet space', label: 'no crowds' },
  { regex: /\bno\s+extra\s+fingers?\b/gi, replacement: 'natural anatomically accurate hands', label: 'no extra fingers' },
  { regex: /\bno\s+distortion\b/gi, replacement: 'clean optical geometry', label: 'no distortion' },
  { regex: /\bno\s+artifacts?\b/gi, replacement: 'clean cinema image detail', label: 'no artifacts' },
  { regex: /\bdon'?t\s+show\s+([a-z0-9 ]{2,24})/gi, replacement: 'clean uncluttered frame', label: "don't show ..." },
  { regex: /\bdo\s+not\s+show\s+([a-z0-9 ]{2,24})/gi, replacement: 'clean uncluttered frame', label: 'do not show ...' },
  { regex: /\bavoid\s+(?:blur|distortion|hands|crowds|artifacts|jitter|flicker)\b/gi, replacement: 'stable crisp cinematography', label: 'avoid visual defect' },
];

function isAllowlistedNegativeTarget(target: string): boolean {
  const normalized = target.trim().toLowerCase().replace(/\s+/g, ' ');
  return ALLOWLISTED_NEGATIVE_TARGETS.has(normalized);
}

function stripDialogueBraces(text: string): string {
  return text.replace(/\{[^}]*\}/g, ' ');
}

function findVisualNegativeHit(
  prompt: string
): { label: string; replacement: string } | null {
  const scannable = stripDialogueBraces(prompt);
  for (const pat of VISUAL_NEGATIVE_PATTERNS) {
    pat.regex.lastIndex = 0;
    if (pat.regex.test(scannable)) {
      return { label: pat.label, replacement: pat.replacement };
    }
  }

  GENERAL_NO_NEGATIVE_REGEX.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = GENERAL_NO_NEGATIVE_REGEX.exec(scannable)) !== null) {
    const target = m[1]!;
    if (!isAllowlistedNegativeTarget(target)) {
      return { label: m[0], replacement: 'clear unobstructed scene' };
    }
  }

  GENERAL_WITHOUT_NEGATIVE_REGEX.lastIndex = 0;
  while ((m = GENERAL_WITHOUT_NEGATIVE_REGEX.exec(scannable)) !== null) {
    const target = m[1]!;
    if (!isAllowlistedNegativeTarget(target)) {
      return { label: m[0], replacement: 'with clean unobstructed framing' };
    }
  }

  return null;
}

const CAMERA_MOVE_PATTERNS = [
  /\bpush[- ]?in\b/i,
  /\bpull[- ]?out\b/i,
  /\borbit\b/i,
  /\bwhip\s+pan\b/i,
  /\bcrane\s+(?:up|down)\b/i,
  /\btracking\s+shot\b/i,
  /\bdolly\s+(?:follow|in|out|zoom)\b/i,
  /\bhandheld\b/i,
];

export interface LintShotOptions {
  profile: EffectiveModelCapabilityProfile;
  visualBible?: VisualBible;
  audioMode?: AudioMode;
  strict?: boolean;
}

export interface AutoFixOptions extends LintShotOptions {
  framingStrategy?: 'omni_workaround' | 'two_pass';
  preferDraftUpgradeModel?: boolean;
}

export interface TwoPassWorkaroundPlan {
  pass1ImageGenPrompt: string;
  pass1References: MultimodalRefSlot[];
  pass2TaskMode: 'first_frame_i2v';
  note: string;
}

export interface AutoFixResult {
  shot: Shot;
  appliedRuleIds: string[];
  changes: Array<{ ruleId: string; description: string }>;
  remainingLint: LintResult;
  twoPassWorkaroundPlan?: TwoPassWorkaroundPlan;
}

export interface ShotChainLink {
  fromShotId: string;
  toShotId: string;
  frameSourceUri: string;
  resolvedMode: 'first_frame_i2v' | 'omni_r2v_workaround' | 'two_pass_required';
  conflictWithRefs: boolean;
  note: string;
}

export interface ShotChainResult {
  shots: Shot[];
  links: ShotChainLink[];
  errors: LintIssue[];
}

export function estimateShotDialogueSeconds(shot: Shot): {
  effectiveWords: number;
  speakerTurns: number;
  estimatedSec: number;
} {
  let effectiveWords = 0;
  let speakerTurns = 0;
  let prevSpeaker: string | null = null;

  for (const beat of shot.timedBeats) {
    for (const d of beat.dialogue) {
      const speakerKey = d.speakerId ?? d.speakerName;
      if (speakerKey !== prevSpeaker) {
        speakerTurns += 1;
        prevSpeaker = speakerKey;
      }
      const text = d.line.trim();
      if (!text) continue;
      const cjkChars = (text.match(/[\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/g) ?? []).length;
      const nonCjk = text.replace(/[\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/g, ' ').trim();
      const latinWords = nonCjk ? nonCjk.split(/\s+/).length : 0;
      effectiveWords += latinWords + cjkChars / 1.6;
    }
  }

  const estimatedSec =
    effectiveWords > 0
      ? Number((effectiveWords / 2.3 + 0.5 * speakerTurns).toFixed(2))
      : 0;
  return {
    effectiveWords: Math.round(effectiveWords),
    speakerTurns,
    estimatedSec,
  };
}

function getEffectivePrompt(shot: Shot): string {
  if (shot.compiledPrompt.trim().length > 0) return shot.compiledPrompt;
  const textItem = shot.apiPayload?.content.find((c) => c.type === 'text');
  if (textItem && textItem.type === 'text') return textItem.text;
  const parts: string[] = [];
  if (shot.description.trim().length > 0) {
    parts.push(shot.description.trim());
  }
  for (const beat of shot.timedBeats ?? []) {
    if (beat.action.trim().length > 0) {
      parts.push(beat.action.trim());
    }
  }
  return parts.join('\n');
}

function buildLintResult(
  issues: LintIssue[],
  profile: EffectiveModelCapabilityProfile
): LintResult {
  let errorCount = 0;
  let warningCount = 0;
  let infoCount = 0;
  for (const issue of issues) {
    if (issue.severity === 'error') errorCount += 1;
    else if (issue.severity === 'warning') warningCount += 1;
    else infoCount += 1;
  }
  return {
    valid: errorCount === 0,
    modelId: profile.canonicalModelId,
    providerId: profile.providerId,
    issues,
    errorCount,
    warningCount,
    infoCount,
  };
}

function findCharacterForRef(
  ref: MultimodalRefSlot,
  visualBible?: VisualBible
) {
  if (!visualBible) return undefined;
  return visualBible.characters.find(
    (c) =>
      (ref.characterId && c.id === ref.characterId) ||
      c.name.toLowerCase() === ref.assignedJob.toLowerCase()
  );
}

/**
 * Pre-Flight Seedance 2.0 / 2.5 API & Prompt Linter covering E1–E11, E17, E18, E20 + F1–F9 caps.
 */
export function lintSeedanceShot(shot: Shot, options: LintShotOptions): LintResult {
  const { profile, visualBible } = options;
  const audioMode = shot.audioModeOverride ?? options.audioMode;
  const issues: LintIssue[] = [];
  const prompt = getEffectivePrompt(shot);
  const refs = shot.multimodalRefs;
  const payload = shot.apiPayload;

  const effectiveDuration = payload?.duration ?? shot.durationSec;
  const effectiveRatio = payload?.ratio;
  const effectiveResolution = payload?.resolution;
  const effectiveFormat = payload?.output_format ?? shot.outputContainer ?? 'mp4';
  const effectiveDraft = payload?.draft ?? shot.draftMode ?? false;
  const effectiveDraftTaskId = payload?.draft_task_id ?? shot.draftTaskId;
  const effectiveGenerateAudio =
    payload?.generate_audio ?? (audioMode === 'silent_for_daw' ? false : true);

  // Task mode support check (Seedance 2.5 only features on 2.0)
  if (SEEDANCE_25_ONLY_MODES.has(shot.seedanceTaskMode) && profile.family === '2.0') {
    issues.push({
      ruleId: 'SEEDANCE_TASK_MODE_UNSUPPORTED',
      severity: 'error',
      field: 'seedanceTaskMode',
      shotId: shot.shotId,
      sceneId: shot.sceneId,
      message: `Task mode "${shot.seedanceTaskMode}" is only supported on Seedance 2.5 models, not ${profile.displayName}.`,
      remediation: 'Switch shot modelProfileOverride to dreamina-seedance-2-5-260628.',
      autoFixable: true,
      autoFixDescription: 'Switch modelProfileOverride to dreamina-seedance-2-5-260628.',
    });
  }

  // E1: Framing vs Reference Role Mutual Exclusion
  const framingRefs = refs.filter(
    (r) => r.apiRole === 'first_frame' || r.apiRole === 'last_frame'
  );
  const omniRefs = refs.filter(
    (r) =>
      r.apiRole === 'reference_image' ||
      r.apiRole === 'reference_video' ||
      r.apiRole === 'reference_audio'
  );
  if (
    profile.forbidsMixingFramingAndReferenceRoles &&
    framingRefs.length > 0 &&
    omniRefs.length > 0
  ) {
    issues.push({
      ruleId: 'SEEDANCE_ROLE_COLLISION',
      edgeCaseId: 'E1',
      severity: 'error',
      field: 'multimodalRefs',
      shotId: shot.shotId,
      sceneId: shot.sceneId,
      message:
        'Cannot mix framing roles (first_frame / last_frame) with multimodal reference roles (reference_image / reference_video / reference_audio) in a single ModelArk task.',
      remediation:
        'Convert to Omni-Reference mode with "@Image 1 as the first frame." or split into a 2-pass image-compose -> I2V flow.',
      autoFixable: true,
      autoFixDescription:
        'Convert first_frame to reference_image at @Image 1, switch to omni_r2v, and inject "@Image 1 as the first frame." preamble.',
    });
  }

  // E2: Accidental Seedance 2.5 Video Edit / Extend Trigger
  const hasRefVideo = refs.some((r) => r.apiRole === 'reference_video');
  const isUnlockedR2V =
    shot.seedanceTaskMode === 'omni_r2v' ||
    shot.seedanceTaskMode === 't2v' ||
    shot.seedanceTaskMode === 'white_model_render' ||
    shot.seedanceTaskMode === 'green_screen_render';

  if (profile.family === '2.5' && isUnlockedR2V && hasRefVideo) {
    const editHit = prompt.match(EDIT_TRIGGER_REGEX);
    const extendHit = prompt.match(EXTEND_TRIGGER_REGEX);
    if (editHit || extendHit) {
      const triggerWord = editHit?.[0] ?? extendHit?.[0] ?? 'edit/extend trigger';
      issues.push({
        ruleId: 'SEEDANCE_25_ACCIDENTAL_EDIT_TRIGGER',
        edgeCaseId: 'E2',
        severity: options.strict ? 'error' : 'warning',
        field: 'compiledPrompt',
        shotId: shot.shotId,
        sceneId: shot.sceneId,
        message: `Prompt contains "${triggerWord}" while a reference_video is attached in unlocked ${shot.seedanceTaskMode} mode; Seedance 2.5 may misclassify this as Locked Video Edit/Extend.`,
        remediation:
          'Rewrite trigger verbs into R2V-safe descriptive phrasing ("featuring X", "following the motion of @Video 1") or explicitly switch taskMode to edit_video / extend_forward.',
        autoFixable: true,
        autoFixDescription: 'Rewrite accidental edit/extend verbs into R2V-safe phrasing.',
      });
    }
  }

  // E3: First/Last Frame Aspect Ratio Mismatch (>2%)
  const firstFrameRef = refs.find((r) => r.apiRole === 'first_frame');
  const lastFrameRef = refs.find((r) => r.apiRole === 'last_frame');
  if (
    firstFrameRef?.mediaMeta?.width &&
    firstFrameRef?.mediaMeta?.height &&
    lastFrameRef?.mediaMeta?.width &&
    lastFrameRef?.mediaMeta?.height
  ) {
    const ar1 = firstFrameRef.mediaMeta.width / firstFrameRef.mediaMeta.height;
    const ar2 = lastFrameRef.mediaMeta.width / lastFrameRef.mediaMeta.height;
    const relDiff = Math.abs(ar1 - ar2) / Math.max(ar1, ar2);
    if (relDiff > 0.02) {
      issues.push({
        ruleId: 'SEEDANCE_FIRST_LAST_FRAME_AR_MISMATCH',
        edgeCaseId: 'E3',
        severity: 'error',
        field: 'multimodalRefs',
        shotId: shot.shotId,
        sceneId: shot.sceneId,
        message: `First frame (${firstFrameRef.mediaMeta.width}x${firstFrameRef.mediaMeta.height}, AR ${ar1.toFixed(2)}) and last frame (${lastFrameRef.mediaMeta.width}x${lastFrameRef.mediaMeta.height}, AR ${ar2.toFixed(2)}) aspect ratios differ by ${(relDiff * 100).toFixed(1)}% (>2%).`,
        remediation:
          'Crop or pad last_frame to match first_frame dimensions before submission so Seedance does not stretch the closing frame.',
        autoFixable: true,
        autoFixDescription:
          'Attach crop_or_pad preprocessDirective on last_frame matching first_frame dimensions.',
      });
    }
  }

  // E4: Seedance 2.5 Locked Task Parameter Violations
  if (profile.supportsLockedUnlockedModes && LOCKED_TASK_MODES.has(shot.seedanceTaskMode)) {
    if (effectiveRatio && effectiveRatio !== 'adaptive') {
      issues.push({
        ruleId: 'SEEDANCE_25_LOCKED_PARAM_VIOLATION',
        edgeCaseId: 'E4',
        severity: 'error',
        field: 'apiPayload.ratio',
        shotId: shot.shotId,
        sceneId: shot.sceneId,
        message: `Seedance 2.5 locked task "${shot.seedanceTaskMode}" requires ratio: "adaptive", received "${effectiveRatio}".`,
        remediation: 'Set apiPayload.ratio to "adaptive".',
        autoFixable: true,
        autoFixDescription: 'Set apiPayload.ratio = "adaptive".',
      });
    }
    if (
      (shot.seedanceTaskMode === 'edit_video' || shot.seedanceTaskMode === 'edit_audio') &&
      effectiveDuration !== -1
    ) {
      issues.push({
        ruleId: 'SEEDANCE_25_LOCKED_PARAM_VIOLATION',
        edgeCaseId: 'E4',
        severity: 'error',
        field: 'apiPayload.duration',
        shotId: shot.shotId,
        sceneId: shot.sceneId,
        message: `Seedance 2.5 surgical edit task "${shot.seedanceTaskMode}" requires duration: -1 (auto-match input clip), received ${effectiveDuration}.`,
        remediation: 'Set apiPayload.duration to -1.',
        autoFixable: true,
        autoFixDescription: 'Set apiPayload.duration = -1.',
      });
    }
    if (shot.seedanceTaskMode === 'edit_video' || shot.seedanceTaskMode === 'edit_audio') {
      for (let i = 0; i < refs.length; i++) {
        const r = refs[i]!;
        if (r.apiRole === 'reference_video' && r.mediaMeta?.durationSec !== undefined) {
          if (
            r.mediaMeta.durationSec < profile.mediaLimits.video.editMinClipSec ||
            r.mediaMeta.durationSec > profile.mediaLimits.video.editMaxClipSec
          ) {
            issues.push({
              ruleId: 'SEEDANCE_25_LOCKED_PARAM_VIOLATION',
              edgeCaseId: 'E4',
              severity: 'error',
              field: `multimodalRefs[${i}].mediaMeta.durationSec`,
              shotId: shot.shotId,
              sceneId: shot.sceneId,
              message: `Video editing input clip (${r.mediaMeta.durationSec}s) must be between ${profile.mediaLimits.video.editMinClipSec}s and ${profile.mediaLimits.video.editMaxClipSec}s.`,
              remediation: 'Trim or extend source clip into the 4–30s editing window.',
              autoFixable: false,
            });
          }
        }
      }
    }
  }

  // E5: Draft Mode Guard
  if ((effectiveDraft || Boolean(effectiveDraftTaskId)) && !profile.supportsDraftMode) {
    issues.push({
      ruleId: 'SEEDANCE_DRAFT_MODE_UNSUPPORTED',
      edgeCaseId: 'E5',
      severity: 'error',
      field: 'apiPayload.draft',
      shotId: shot.shotId,
      sceneId: shot.sceneId,
      message: `Draft Mode (draft / draft_task_id) is unsupported on ${profile.displayName} (${profile.canonicalModelId}) and will return HTTP 400.`,
      remediation:
        'Disable draft mode on this model or switch to Seedance 2.5 Standard (dreamina-seedance-2-5-260628).',
      autoFixable: true,
      autoFixDescription: 'Disable draft / draft_task_id (or switch to Seedance 2.5 Standard).',
    });
  }

  // E6: Native 4K / Resolution Unsupported
  if (effectiveResolution && !profile.resolutions.includes(effectiveResolution)) {
    const is4kCase = effectiveResolution === '4k';
    issues.push({
      ruleId: 'SEEDANCE_NATIVE_4K_UNSUPPORTED',
      edgeCaseId: 'E6',
      severity: 'error',
      field: 'apiPayload.resolution',
      shotId: shot.shotId,
      sceneId: shot.sceneId,
      message: is4kCase
        ? `Resolution "4k" is not supported on ${profile.displayName} via ${profile.providerDisplayName}. Native 10-bit 4K is exclusive to dreamina-seedance-2-0-260128 (<=15s).`
        : `Resolution "${effectiveResolution}" is unsupported on ${profile.displayName} (supported: ${profile.resolutions.join(', ')}).`,
      remediation:
        'Route <=15s compatible shots to dreamina-seedance-2-0-260128 for native 4K, use a gateway 4K upscaler, or clamp to max supported resolution.',
      autoFixable: true,
      autoFixDescription:
        'Route compatible <=15s 4K shot to 2.0 Standard or clamp resolution and mark postProcessUpscale4k.',
    });
  }

  // E7: Unmeasurable Reference Video Billing Spike
  refs.forEach((ref, idx) => {
    if (ref.apiRole !== 'reference_video') return;
    const meta = ref.mediaMeta;
    const unmeasurable =
      meta?.durationSec === undefined ||
      meta?.supportsHttpRange === false ||
      meta?.hasMoovFaststart === false;
    if (unmeasurable) {
      issues.push({
        ruleId: 'SEEDANCE_UNMEASURABLE_REF_VIDEO_BILLING',
        edgeCaseId: 'E7',
        severity: 'warning',
        field: `multimodalRefs[${idx}]`,
        shotId: shot.shotId,
        sceneId: shot.sceneId,
        message: `Reference video ${ref.slotTag} lacks measurable duration/HTTP Range/+faststart metadata; gateway may bill full ${profile.mediaLimits.video.maxClipSec}s cap.`,
        remediation:
          'Re-upload via Studio managed asset storage with HTTP Range support and MP4 +faststart moov atom.',
        autoFixable: false,
      });
    }
  });

  // E8: Real-Human Face Asset Library Policy
  if (profile.enforcesRealFaceAssetLibrary) {
    refs.forEach((ref, idx) => {
      if (
        ref.apiRole !== 'reference_image' &&
        ref.apiRole !== 'first_frame' &&
        ref.apiRole !== 'last_frame'
      ) {
        return;
      }
      const char = findCharacterForRef(ref, visualBible);
      const isVerifiedActor = char?.realHumanFacePolicy === 'asset_library_verified';
      const isUnverifiedPhoto =
        char?.realHumanFacePolicy === 'unverified_real_photo' ||
        ref.isRealHumanFace === true ||
        ref.mediaMeta?.containsRealHumanFace === true;

      if ((isVerifiedActor || isUnverifiedPhoto) && !ASSET_LIBRARY_URI_REGEX.test(ref.uri)) {
        const candidateUri =
          char?.assetLibraryUri ||
          char?.wardrobeStates.find((w) => w.assetLibraryUri)?.assetLibraryUri;
        issues.push({
          ruleId: 'SEEDANCE_REAL_FACE_ASSET_POLICY',
          edgeCaseId: 'E8',
          severity: isVerifiedActor ? 'error' : 'warning',
          field: `multimodalRefs[${idx}].uri`,
          shotId: shot.shotId,
          sceneId: shot.sceneId,
          message: `Reference ${ref.slotTag} contains a real human face with raw URI "${ref.uri}". ModelArk requires verified BytePlus Asset Library URIs (asset://<id>).`,
          remediation: candidateUri
            ? `Substitute URI with verified asset library URI "${candidateUri}".`
            : 'Upload portrait to BytePlus Asset Library and bind its asset://<id> URI, or switch to a stylized AI turnaround.',
          autoFixable: Boolean(candidateUri && ASSET_LIBRARY_URI_REGEX.test(candidateUri)),
          autoFixDescription: candidateUri
            ? `Swap ref.uri to verified ${candidateUri}.`
            : undefined,
        });
      }
    });
  }

  // E9: Reference Count Ceilings (Model x Provider min)
  const imgCount = refs.filter(
    (r) =>
      r.apiRole === 'reference_image' ||
      r.apiRole === 'first_frame' ||
      r.apiRole === 'last_frame'
  ).length;
  const vidCount = refs.filter((r) => r.apiRole === 'reference_video').length;
  const audCount = refs.filter((r) => r.apiRole === 'reference_audio').length;
  const totalRefs = refs.length;
  const cap = profile.maxReferences;

  if (
    totalRefs > cap.total ||
    imgCount > cap.images ||
    vidCount > cap.videos ||
    audCount > cap.audios
  ) {
    const excessParts: string[] = [];
    if (totalRefs > cap.total) excessParts.push(`total ${totalRefs}/${cap.total}`);
    if (imgCount > cap.images) excessParts.push(`images ${imgCount}/${cap.images}`);
    if (vidCount > cap.videos) excessParts.push(`videos ${vidCount}/${cap.videos}`);
    if (audCount > cap.audios) excessParts.push(`audios ${audCount}/${cap.audios}`);

    issues.push({
      ruleId: 'SEEDANCE_REFERENCE_CAP_EXCEEDED',
      edgeCaseId: 'E9',
      severity: 'error',
      field: 'multimodalRefs',
      shotId: shot.shotId,
      sceneId: shot.sceneId,
      message: `Reference cap exceeded for ${profile.displayName} on ${profile.providerDisplayName}: ${excessParts.join(', ')}.`,
      remediation:
        'Trim lowest-priority non-framing references, switch gateway provider, or upgrade to Seedance 2.5 Standard (50 refs).',
      autoFixable: true,
      autoFixDescription: 'Trim lowest-priority references to fit within active cap.',
    });
  }

  // Audio-only reference guard on Seedance 2.0
  if (!profile.supportsAudioOnlyRef && audCount > 0 && imgCount === 0 && vidCount === 0) {
    issues.push({
      ruleId: 'SEEDANCE_AUDIO_ONLY_REF_UNSUPPORTED',
      severity: 'error',
      field: 'multimodalRefs',
      shotId: shot.shotId,
      sceneId: shot.sceneId,
      message: `${profile.displayName} does not support audio-only references without at least one image or video reference.`,
      remediation: 'Attach a visual reference image/video or switch to Seedance 2.5.',
      autoFixable: false,
    });
  }

  // E10: Non-EN/ZH Dialogue Missing Language Tag
  const checkedDialogueLines = new Set<string>();
  for (const beat of shot.timedBeats) {
    for (const d of beat.dialogue) {
      const trimmedLine = d.line.trim();
      if (trimmedLine) {
        checkedDialogueLines.add(trimmedLine);
      }
      const char = visualBible?.characters.find(
        (c) => c.id === d.speakerId || c.name.toLowerCase() === d.speakerName.toLowerCase()
      );
      const lang =
        d.language?.trim() || detectScriptLanguage(d.line) || char?.voiceProfile.language;
      if (isNonEnZhLanguage(lang)) {
        const displayName = getLanguageDisplayName(lang!);
        const escapedLine = trimmedLine.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const expectedPattern = new RegExp(
          `in\\s+${displayName}[^\\n{}]{0,20}\\{${escapedLine}\\}`,
          'i'
        );
        if (prompt.includes(`{${trimmedLine}}`) && !expectedPattern.test(prompt)) {
          issues.push({
            ruleId: 'SEEDANCE_DIALOGUE_MISSING_LANG_TAG',
            edgeCaseId: 'E10',
            severity: 'warning',
            field: 'compiledPrompt',
            shotId: shot.shotId,
            sceneId: shot.sceneId,
            message: `Non-EN/ZH dialogue line (${displayName}) lacks explicit "in ${displayName}" prefix before "{${trimmedLine}}".`,
            remediation: `Prefix dialogue with "says in ${displayName} {${trimmedLine}}" for accurate pronunciation and lip-sync.`,
            autoFixable: true,
            autoFixDescription: `Insert "in ${displayName}" tag before dialogue braces.`,
          });
        }
      }
    }
  }

  // Also check inline braced {dialogue} spans in raw prompt strings not already checked via timedBeats
  const inlineDialogueRegex = /\{([^{}]+)\}/g;
  let inlineDialogueMatch: RegExpExecArray | null;
  while ((inlineDialogueMatch = inlineDialogueRegex.exec(prompt)) !== null) {
    const inner = (inlineDialogueMatch[1] ?? '').trim();
    if (!inner || checkedDialogueLines.has(inner)) continue;
    const lang = detectScriptLanguage(inner);
    if (isNonEnZhLanguage(lang)) {
      const displayName = getLanguageDisplayName(lang!);
      const rawStart = Math.max(0, inlineDialogueMatch.index - 40);
      const rawWindow = prompt.slice(rawStart, inlineDialogueMatch.index);
      const lastBoundary = Math.max(rawWindow.lastIndexOf('\n'), rawWindow.lastIndexOf('}'));
      const prefixWindow = lastBoundary >= 0 ? rawWindow.slice(lastBoundary + 1) : rawWindow;
      const escapedDisplay = displayName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const hasLangTag = new RegExp(`(?:in\\s+)?\\b${escapedDisplay}\\b`, 'i').test(prefixWindow);
      if (!hasLangTag) {
        issues.push({
          ruleId: 'SEEDANCE_DIALOGUE_MISSING_LANG_TAG',
          edgeCaseId: 'E10',
          severity: 'warning',
          field: 'compiledPrompt',
          shotId: shot.shotId,
          sceneId: shot.sceneId,
          message: `Non-EN/ZH dialogue line (${displayName}) lacks explicit "in ${displayName}" language tag before "{${inner}}".`,
          remediation: `Prefix dialogue with "says in ${displayName} {${inner}}" for accurate pronunciation and lip-sync.`,
          autoFixable: true,
          autoFixDescription: `Insert "in ${displayName}" tag before dialogue braces.`,
        });
      }
    }
  }

  // E11: Visual Negative Prompt Boomerang (ignoring allowlisted audio/overlay negatives)
  const negHit = findVisualNegativeHit(prompt);
  if (negHit) {
    issues.push({
      ruleId: 'SEEDANCE_VISUAL_NEGATIVE_BOOMERANG',
      edgeCaseId: 'E11',
      severity: 'warning',
      field: 'compiledPrompt',
      shotId: shot.shotId,
      sceneId: shot.sceneId,
      message: `Inline visual negative phrase ("${negHit.label}") triggers token-salience boomerang artifacts in Seedance.`,
      remediation: `Rephrase positively (e.g., "${negHit.replacement}"). Only official audio/overlay negatives ("No subtitles", "No BGM", "(No music)", "No watermark") are safe.`,
      autoFixable: true,
      autoFixDescription: `Replace "${negHit.label}" with positive phrasing "${negHit.replacement}".`,
    });
  }

  // E17: Dual Dialogue Simultaneous Lip-Sync Caution
  const hasDualDialogue = shot.timedBeats.some((beat) => {
    const distinctSpeakers = new Set(beat.dialogue.map((d) => d.speakerId ?? d.speakerName));
    return (
      beat.dialogue.some((d) => d.isDualDialogue) ||
      (distinctSpeakers.size >= 2 && beat.dialogue.length >= 2 && beat.endSec - beat.startSec <= 4)
    );
  });
  if (hasDualDialogue) {
    issues.push({
      ruleId: 'SEEDANCE_DUAL_DIALOGUE_LIPSYNC_WARN',
      edgeCaseId: 'E17',
      severity: 'warning',
      field: 'timedBeats',
      shotId: shot.shotId,
      sceneId: shot.sceneId,
      message:
        'Shot contains simultaneous/dual dialogue in one beat; Seedance simultaneous multi-speaker lip-sync accuracy is lower than alternating singles.',
      remediation:
        'Split dual dialogue into sequential sub-beats/alternating OTS coverage or route secondary speaker to DAW ADR.',
      autoFixable: true,
      autoFixDescription: 'Split dual-dialogue beat into sequential sub-beats.',
    });
  }

  // E18: Dialogue Duration Overflow
  const dialogueBudget = estimateShotDialogueSeconds(shot);
  if (effectiveDuration > 0 && dialogueBudget.estimatedSec > effectiveDuration * 0.9) {
    const severe = dialogueBudget.estimatedSec > effectiveDuration * 1.25;
    const neededSec = Math.ceil(dialogueBudget.estimatedSec / 0.85);
    const canExtend = neededSec <= profile.durationSec.max;
    issues.push({
      ruleId: 'SEEDANCE_DIALOGUE_DURATION_OVERFLOW',
      edgeCaseId: 'E18',
      severity: severe ? 'error' : 'warning',
      field: 'durationSec',
      shotId: shot.shotId,
      sceneId: shot.sceneId,
      message: `Dialogue requires ~${dialogueBudget.estimatedSec}s (${dialogueBudget.effectiveWords} words, ${dialogueBudget.speakerTurns} turns), exceeding 90% of ${effectiveDuration}s shot budget.`,
      remediation: canExtend
        ? `Extend shot duration to ${neededSec}s (within ${profile.durationSec.max}s max) or split across multiple coverage shots.`
        : `Split monologue across multiple shots; ${neededSec}s exceeds ${profile.displayName} max of ${profile.durationSec.max}s.`,
      autoFixable: canExtend,
      autoFixDescription: canExtend ? `Extend shot duration to ${neededSec}s.` : undefined,
    });
  }

  // E20: DAW BGM Bleed Risk
  if (audioMode === 'silent_for_daw' && effectiveGenerateAudio !== false) {
    issues.push({
      ruleId: 'SEEDANCE_DAW_BGM_BLEED',
      edgeCaseId: 'E20',
      severity: 'error',
      field: 'apiPayload.generate_audio',
      shotId: shot.shotId,
      sceneId: shot.sceneId,
      message:
        'audioMode is "silent_for_daw" but generate_audio is not false; Seedance will bake native audio into the video.',
      remediation: 'Set apiPayload.generate_audio = false.',
      autoFixable: true,
      autoFixDescription: 'Set apiPayload.generate_audio = false.',
    });
  } else if (
    audioMode === 'native_dialogue_sfx_no_bgm' &&
    !/(\(no\s+(music|bgm)\)|\bno\s+(bgm|background\s+music)\b)/i.test(prompt)
  ) {
    issues.push({
      ruleId: 'SEEDANCE_DAW_BGM_BLEED',
      edgeCaseId: 'E20',
      severity: 'warning',
      field: 'compiledPrompt',
      shotId: shot.shotId,
      sceneId: shot.sceneId,
      message:
        'audioMode is "native_dialogue_sfx_no_bgm" for external DAW scoring, but prompt lacks "(No music)" or "No BGM" suppression directive.',
      remediation: 'Append "(No music) No BGM." to prevent baked-in background score.',
      autoFixable: true,
      autoFixDescription: 'Append "(No music) No BGM." to compiled prompt.',
    });
  }

  // Duration Bounds Check
  if (effectiveDuration === -1) {
    if (profile.supportsNumericDurationOnly) {
      issues.push({
        ruleId: 'SEEDANCE_DURATION_OUT_OF_RANGE',
        severity: 'error',
        field: 'durationSec',
        shotId: shot.shotId,
        sceneId: shot.sceneId,
        message: `Provider ${profile.providerDisplayName} requires an explicit numeric duration (auto duration -1 is unsupported).`,
        remediation: `Set duration between ${profile.durationSec.min} and ${profile.durationSec.max} seconds.`,
        autoFixable: true,
        autoFixDescription: `Set duration to ${Math.max(profile.durationSec.min, Math.min(profile.durationSec.max, 5))}s.`,
      });
    }
  } else if (
    !Number.isInteger(effectiveDuration) ||
    effectiveDuration < profile.durationSec.min ||
    effectiveDuration > profile.durationSec.max
  ) {
    issues.push({
      ruleId: 'SEEDANCE_DURATION_OUT_OF_RANGE',
      severity: 'error',
      field: 'durationSec',
      shotId: shot.shotId,
      sceneId: shot.sceneId,
      message: `Shot duration ${effectiveDuration}s is outside ${profile.displayName} integer bounds [${profile.durationSec.min}, ${profile.durationSec.max}].`,
      remediation: `Adjust duration to an integer between ${profile.durationSec.min} and ${profile.durationSec.max}s (or split shot).`,
      autoFixable: true,
      autoFixDescription: `Clamp duration to [${profile.durationSec.min}, ${profile.durationSec.max}].`,
    });
  }

  // Long Take Needs Timed Beats (>15s on 2.5)
  if (profile.family === '2.5' && effectiveDuration > 15 && shot.timedBeats.length < 2) {
    issues.push({
      ruleId: 'SEEDANCE_LONG_TAKE_NEEDS_BEATS',
      severity: 'warning',
      field: 'timedBeats',
      shotId: shot.shotId,
      sceneId: shot.sceneId,
      message: `Long Seedance 2.5 take (${effectiveDuration}s > 15s) has fewer than 2 timed beats; pacing may drift.`,
      remediation: 'Segment into 3–4 integer-second [start-end] narrative beats.',
      autoFixable: true,
      autoFixDescription: 'Auto-scaffold 4-beat Seedance 2.5 narrative timeline.',
    });
  }

  // Timed Beats Integrity
  if (shot.timedBeats.length > 0 && effectiveDuration > 0) {
    let beatsInvalid = false;
    for (let i = 0; i < shot.timedBeats.length; i++) {
      const b = shot.timedBeats[i]!;
      const prev = i > 0 ? shot.timedBeats[i - 1]! : null;
      if (
        !Number.isInteger(b.startSec) ||
        !Number.isInteger(b.endSec) ||
        b.startSec < 0 ||
        b.startSec >= b.endSec ||
        b.endSec > effectiveDuration ||
        (i === 0 && b.startSec !== 0) ||
        (prev && b.startSec !== prev.endSec)
      ) {
        beatsInvalid = true;
        break;
      }
    }
    if (beatsInvalid) {
      issues.push({
        ruleId: 'SEEDANCE_TIMED_BEATS_INVALID',
        severity: 'error',
        field: 'timedBeats',
        shotId: shot.shotId,
        sceneId: shot.sceneId,
        message: `Timed beats contain non-integer bounds, non-zero start, gaps/overlaps, or exceed shot duration (${effectiveDuration}s).`,
        remediation: `Normalize beats into contiguous integer intervals within [0, ${effectiveDuration}].`,
        autoFixable: true,
        autoFixDescription: 'Normalize beats into contiguous non-overlapping integer intervals.',
      });
    }
  }

  // Seedance 2.5 Missing End State
  if (profile.family === '2.5' && !shot.continuity.endState.trim()) {
    issues.push({
      ruleId: 'SEEDANCE_25_END_STATE_MISSING',
      severity: 'warning',
      field: 'continuity.endState',
      shotId: shot.shotId,
      sceneId: shot.sceneId,
      message: 'Seedance 2.5 shot is missing explicit continuity.endState resting pose.',
      remediation:
        'Specify a clear end-state pose to avoid abrupt clip cutoff and improve return_last_frame chaining.',
      autoFixable: true,
      autoFixDescription: 'Populate default resting-pose endState.',
    });
  }

  // Unbound @-Reference Tag Check
  const wmCount = refs.filter((r) => r.sourceType === 'white_model').length;
  const boundImgCount = refs.filter(
    (r) =>
      r.sourceType !== 'white_model' &&
      (r.apiRole === 'reference_image' ||
        r.apiRole === 'first_frame' ||
        r.apiRole === 'last_frame')
  ).length;
  const boundVidCount = refs.filter(
    (r) => r.sourceType !== 'white_model' && r.apiRole === 'reference_video'
  ).length;
  AT_REF_TAG_REGEX.lastIndex = 0;
  let tagMatch: RegExpExecArray | null;
  const reportedUnbound = new Set<string>();
  while ((tagMatch = AT_REF_TAG_REGEX.exec(prompt)) !== null) {
    const rawKind = tagMatch[1]!;
    const idx = Number.parseInt(tagMatch[2]!, 10);
    const lower = rawKind.toLowerCase();
    let maxForKind = 0;
    if (lower === 'image') maxForKind = boundImgCount;
    else if (lower === 'video') maxForKind = boundVidCount;
    else if (lower === 'audio') maxForKind = audCount;
    else if (lower === 'whitemodel' || rawKind === '白模') maxForKind = wmCount;

    if (idx < 1 || idx > maxForKind) {
      const normalized = normalizeAtTag(rawKind, idx);
      if (!reportedUnbound.has(normalized)) {
        reportedUnbound.add(normalized);
        issues.push({
          ruleId: 'SEEDANCE_UNBOUND_REF_TAG',
          severity: 'error',
          field: 'compiledPrompt',
          shotId: shot.shotId,
          sceneId: shot.sceneId,
          message: `Prompt references ${normalized}, but only ${maxForKind} matching asset(s) are bound in multimodalRefs.`,
          remediation: `Attach the missing asset or remove ${normalized} from the prompt.`,
          autoFixable: false,
        });
      }
    }
  }

  // Prompt Character Bounds
  if (prompt.length > profile.maxPromptChars) {
    issues.push({
      ruleId: 'SEEDANCE_PROMPT_LENGTH_EXCEEDED',
      severity: 'error',
      field: 'compiledPrompt',
      shotId: shot.shotId,
      sceneId: shot.sceneId,
      message: `Prompt length (${prompt.length} chars) exceeds hard API limit of ${profile.maxPromptChars} chars.`,
      remediation: 'Compress beat descriptions to stay under 10,000 characters.',
      autoFixable: false,
    });
  } else if (prompt.length > profile.uiSoftPromptChars) {
    issues.push({
      ruleId: 'SEEDANCE_PROMPT_LENGTH_EXCEEDED',
      severity: 'warning',
      field: 'compiledPrompt',
      shotId: shot.shotId,
      sceneId: shot.sceneId,
      message: `Prompt length (${prompt.length} chars) exceeds soft UI limit of ${profile.uiSoftPromptChars} chars.`,
      remediation: 'Consider tightening descriptions for optimal prompt adherence.',
      autoFixable: false,
    });
  }

  // Aspect Ratio Support Check
  if (effectiveRatio && !profile.aspectRatios.includes(effectiveRatio)) {
    issues.push({
      ruleId: 'SEEDANCE_ASPECT_RATIO_UNSUPPORTED',
      severity: 'error',
      field: 'apiPayload.ratio',
      shotId: shot.shotId,
      sceneId: shot.sceneId,
      message: `Aspect ratio "${effectiveRatio}" is unsupported on ${profile.displayName} (supported: ${profile.aspectRatios.join(', ')}).`,
      remediation: 'Switch to a supported aspect ratio (e.g. 9:16) or upgrade to Seedance 2.5.',
      autoFixable: true,
      autoFixDescription: 'Coerce unsupported 9:21 ratio to 9:16.',
    });
  }

  // Container Format Support Check
  if (!profile.outputFormats.includes(effectiveFormat)) {
    issues.push({
      ruleId: 'SEEDANCE_CONTAINER_FORMAT_UNSUPPORTED',
      severity: 'warning',
      field: 'apiPayload.output_format',
      shotId: shot.shotId,
      sceneId: shot.sceneId,
      message: `Output container "${effectiveFormat}" is not supported on ${profile.displayName} via ${profile.providerDisplayName} (supported: ${profile.outputFormats.join(', ')}).`,
      remediation: 'Switch output_format to "mp4".',
      autoFixable: true,
      autoFixDescription: 'Set output_format to "mp4".',
    });
  }

  // Media Limits & Cumulative Duration Checks
  const limits = profile.mediaLimits;
  let cumulativeVideoSec = 0;
  let cumulativeAudioSec = 0;

  refs.forEach((ref, idx) => {
    const meta = ref.mediaMeta;
    if (!meta) return;

    const isImage =
      ref.apiRole === 'reference_image' ||
      ref.apiRole === 'first_frame' ||
      ref.apiRole === 'last_frame';
    const isVideo = ref.apiRole === 'reference_video';
    const isAudio = ref.apiRole === 'reference_audio';

    if (isImage) {
      if (meta.format && !limits.image.formats.includes(meta.format.toLowerCase())) {
        issues.push({
          ruleId: 'SEEDANCE_MEDIA_LIMIT_VIOLATION',
          severity: 'error',
          field: `multimodalRefs[${idx}].mediaMeta.format`,
          shotId: shot.shotId,
          message: `Image format "${meta.format}" unsupported (allowed: ${limits.image.formats.join(', ')}).`,
          remediation: 'Convert image to PNG, JPEG, or WebP.',
          autoFixable: false,
        });
      }
      if (meta.fileSizeBytes !== undefined && meta.fileSizeBytes >= limits.image.maxBytesExclusive) {
        issues.push({
          ruleId: 'SEEDANCE_MEDIA_LIMIT_VIOLATION',
          severity: 'error',
          field: `multimodalRefs[${idx}].mediaMeta.fileSizeBytes`,
          shotId: shot.shotId,
          message: `Image size ${(meta.fileSizeBytes / (1024 * 1024)).toFixed(1)}MB must be strictly < 30MB.`,
          remediation: 'Compress image under 30MB.',
          autoFixable: false,
        });
      }
      if (
        (meta.width !== undefined &&
          (meta.width < limits.image.minSidePx || meta.width > limits.image.maxSidePx)) ||
        (meta.height !== undefined &&
          (meta.height < limits.image.minSidePx || meta.height > limits.image.maxSidePx))
      ) {
        issues.push({
          ruleId: 'SEEDANCE_MEDIA_LIMIT_VIOLATION',
          severity: 'error',
          field: `multimodalRefs[${idx}].mediaMeta`,
          shotId: shot.shotId,
          message: `Image dimensions ${meta.width}x${meta.height} outside 300–6000px bounds.`,
          remediation: 'Resize image within 300–6000px per side.',
          autoFixable: false,
        });
      }
      if (meta.width && meta.height) {
        const ar = meta.width / meta.height;
        if (ar < limits.image.minAspectRatio || ar > limits.image.maxAspectRatio) {
          issues.push({
            ruleId: 'SEEDANCE_MEDIA_LIMIT_VIOLATION',
            severity: 'error',
            field: `multimodalRefs[${idx}].mediaMeta`,
            shotId: shot.shotId,
            message: `Image aspect ratio ${ar.toFixed(2)} outside [0.4, 2.5].`,
            remediation: 'Crop or pad image within aspect ratio 0.4–2.5.',
            autoFixable: false,
          });
        }
      }
    }

    if (isVideo) {
      if (meta.format && !limits.video.formats.includes(meta.format.toLowerCase())) {
        issues.push({
          ruleId: 'SEEDANCE_MEDIA_LIMIT_VIOLATION',
          severity: 'error',
          field: `multimodalRefs[${idx}].mediaMeta.format`,
          shotId: shot.shotId,
          message: `Video format "${meta.format}" unsupported (allowed: mp4, mov).`,
          remediation: 'Transcode reference video to MP4 or MOV.',
          autoFixable: false,
        });
      }
      if (meta.fileSizeBytes !== undefined && meta.fileSizeBytes > limits.video.maxBytesInclusive) {
        issues.push({
          ruleId: 'SEEDANCE_MEDIA_LIMIT_VIOLATION',
          severity: 'error',
          field: `multimodalRefs[${idx}].mediaMeta.fileSizeBytes`,
          shotId: shot.shotId,
          message: `Video size ${(meta.fileSizeBytes / (1024 * 1024)).toFixed(1)}MB exceeds 200MB limit.`,
          remediation: 'Re-encode reference video <= 200MB.',
          autoFixable: false,
        });
      }
      if (
        (meta.width !== undefined &&
          (meta.width < limits.video.minSidePx || meta.width > limits.video.maxSidePx)) ||
        (meta.height !== undefined &&
          (meta.height < limits.video.minSidePx || meta.height > limits.video.maxSidePx))
      ) {
        issues.push({
          ruleId: 'SEEDANCE_MEDIA_LIMIT_VIOLATION',
          severity: 'error',
          field: `multimodalRefs[${idx}].mediaMeta`,
          shotId: shot.shotId,
          message: `Video dimensions ${meta.width}x${meta.height} outside 300–6000px bounds.`,
          remediation: 'Scale video within 300–6000px per side.',
          autoFixable: false,
        });
      }
      if (meta.width && meta.height) {
        const totalPx = meta.width * meta.height;
        if (totalPx < limits.video.minTotalPixels || totalPx > limits.video.maxTotalPixels) {
          issues.push({
            ruleId: 'SEEDANCE_MEDIA_LIMIT_VIOLATION',
            severity: 'error',
            field: `multimodalRefs[${idx}].mediaMeta`,
            shotId: shot.shotId,
            message: `Video total pixels ${totalPx} outside [${limits.video.minTotalPixels}, ${limits.video.maxTotalPixels}].`,
            remediation: 'Scale reference video between 480p and 4K pixel bounds.',
            autoFixable: false,
          });
        }
        const ar = meta.width / meta.height;
        if (ar < limits.video.minAspectRatio || ar > limits.video.maxAspectRatio) {
          issues.push({
            ruleId: 'SEEDANCE_MEDIA_LIMIT_VIOLATION',
            severity: 'error',
            field: `multimodalRefs[${idx}].mediaMeta`,
            shotId: shot.shotId,
            message: `Video aspect ratio ${ar.toFixed(2)} outside [0.4, 2.5].`,
            remediation: 'Crop or pad video within aspect ratio 0.4–2.5.',
            autoFixable: false,
          });
        }
      }
      if (
        meta.fps !== undefined &&
        (meta.fps < limits.video.minFps || meta.fps > limits.video.maxFps)
      ) {
        issues.push({
          ruleId: 'SEEDANCE_MEDIA_LIMIT_VIOLATION',
          severity: 'error',
          field: `multimodalRefs[${idx}].mediaMeta.fps`,
          shotId: shot.shotId,
          message: `Video frame rate ${meta.fps}fps outside [${limits.video.minFps}, ${limits.video.maxFps}] fps.`,
          remediation: 'Conform reference video to 24–60 fps.',
          autoFixable: false,
        });
      }
      if (meta.durationSec !== undefined) {
        cumulativeVideoSec += meta.durationSec;
        if (
          meta.durationSec < limits.video.minClipSec ||
          meta.durationSec > limits.video.maxClipSec
        ) {
          issues.push({
            ruleId: 'SEEDANCE_MEDIA_LIMIT_VIOLATION',
            severity: 'error',
            field: `multimodalRefs[${idx}].mediaMeta.durationSec`,
            shotId: shot.shotId,
            message: `Reference video clip duration ${meta.durationSec}s outside [${limits.video.minClipSec}, ${limits.video.maxClipSec}]s for Seedance ${profile.family}.`,
            remediation: `Trim video clip within ${limits.video.minClipSec}–${limits.video.maxClipSec}s.`,
            autoFixable: false,
          });
        }
      }
    }

    if (isAudio) {
      if (meta.format && !limits.audio.formats.includes(meta.format.toLowerCase())) {
        issues.push({
          ruleId: 'SEEDANCE_MEDIA_LIMIT_VIOLATION',
          severity: 'error',
          field: `multimodalRefs[${idx}].mediaMeta.format`,
          shotId: shot.shotId,
          message: `Audio format "${meta.format}" unsupported (allowed: wav, mp3).`,
          remediation: 'Transcode reference audio to WAV or MP3.',
          autoFixable: false,
        });
      }
      if (meta.fileSizeBytes !== undefined && meta.fileSizeBytes > limits.audio.maxBytesInclusive) {
        issues.push({
          ruleId: 'SEEDANCE_MEDIA_LIMIT_VIOLATION',
          severity: 'error',
          field: `multimodalRefs[${idx}].mediaMeta.fileSizeBytes`,
          shotId: shot.shotId,
          message: `Audio size ${(meta.fileSizeBytes / (1024 * 1024)).toFixed(1)}MB exceeds 15MB limit.`,
          remediation: 'Compress reference audio <= 15MB.',
          autoFixable: false,
        });
      }
      if (meta.durationSec !== undefined) {
        cumulativeAudioSec += meta.durationSec;
        if (
          meta.durationSec < limits.audio.minClipSec ||
          meta.durationSec > limits.audio.maxClipSec
        ) {
          issues.push({
            ruleId: 'SEEDANCE_MEDIA_LIMIT_VIOLATION',
            severity: 'error',
            field: `multimodalRefs[${idx}].mediaMeta.durationSec`,
            shotId: shot.shotId,
            message: `Reference audio clip duration ${meta.durationSec}s outside [${limits.audio.minClipSec}, ${limits.audio.maxClipSec}]s for Seedance ${profile.family}.`,
            remediation: `Trim audio clip within ${limits.audio.minClipSec}–${limits.audio.maxClipSec}s.`,
            autoFixable: false,
          });
        }
      }
    }
  });

  if (cumulativeVideoSec > limits.video.maxTotalSec) {
    issues.push({
      ruleId: 'SEEDANCE_MEDIA_LIMIT_VIOLATION',
      severity: 'error',
      field: 'multimodalRefs',
      shotId: shot.shotId,
      message: `Cumulative reference video duration ${cumulativeVideoSec}s exceeds ${limits.video.maxTotalSec}s cap for Seedance ${profile.family}.`,
      remediation: `Reduce combined reference video duration to <= ${limits.video.maxTotalSec}s.`,
      autoFixable: false,
    });
  }
  if (cumulativeAudioSec > limits.audio.maxTotalSec) {
    issues.push({
      ruleId: 'SEEDANCE_MEDIA_LIMIT_VIOLATION',
      severity: 'error',
      field: 'multimodalRefs',
      shotId: shot.shotId,
      message: `Cumulative reference audio duration ${cumulativeAudioSec}s exceeds ${limits.audio.maxTotalSec}s cap for Seedance ${profile.family}.`,
      remediation: `Reduce combined reference audio duration to <= ${limits.audio.maxTotalSec}s.`,
      autoFixable: false,
    });
  }

  // Max JSON payload size check (<= 64MB incl. Base64 URIs)
  if (payload) {
    const payloadBytes = utf8ByteLength(JSON.stringify(payload));
    if (payloadBytes > limits.maxJsonPayloadBytes) {
      issues.push({
        ruleId: 'SEEDANCE_MEDIA_LIMIT_VIOLATION',
        severity: 'error',
        field: 'apiPayload',
        shotId: shot.shotId,
        message: `Serialized API payload (${(payloadBytes / (1024 * 1024)).toFixed(1)}MB) exceeds 64MB ModelArk request cap.`,
        remediation: 'Replace inline Base64 data URIs with hosted asset URLs.',
        autoFixable: false,
      });
    }
  }

  // Multi-Subject Overload (> 3 foreground characters)
  const activeCharIds = new Set<string>(shot.continuity.framePositions.map((p) => p.characterId));
  for (const beat of shot.timedBeats) {
    for (const d of beat.dialogue) {
      if (d.speakerId) activeCharIds.add(d.speakerId);
    }
  }
  if (activeCharIds.size > 3) {
    issues.push({
      ruleId: 'SEEDANCE_MULTI_SUBJECT_OVERLOAD',
      severity: 'warning',
      field: 'continuity.framePositions',
      shotId: shot.shotId,
      sceneId: shot.sceneId,
      message: `Shot tracks ${activeCharIds.size} active foreground subjects (>3); face identity stability degrades above 3 subjects.`,
      remediation: 'Use Wide Establishing Master + paired OTS/Singles with <= 2–3 foreground subjects.',
      autoFixable: false,
    });
  }

  // Multi-Camera Move Conflict in a Single Beat
  for (const beat of shot.timedBeats) {
    const text = `${beat.camera ?? ''} ${beat.action}`;
    let moveHits = 0;
    for (const pat of CAMERA_MOVE_PATTERNS) {
      if (pat.test(text)) moveHits += 1;
    }
    if (moveHits >= 2) {
      issues.push({
        ruleId: 'SEEDANCE_MULTI_CAMERA_MOVE',
        severity: 'warning',
        field: 'timedBeats',
        shotId: shot.shotId,
        sceneId: shot.sceneId,
        message: 'Single beat combines multiple competing camera movements.',
        remediation: 'Restrict each beat to one primary operator camera move.',
        autoFixable: false,
      });
      break;
    }
  }

  return buildLintResult(issues, profile);
}

function rewriteAccidentalEditTriggers(text: string): string {
  let out = text;
  out = out.replace(
    /\bchange\s+([^.,;!?]{1,40}?)\s+to\s+([^.,;!?]{1,40})/gi,
    'featuring $2 instead of $1'
  );
  out = out.replace(
    /\breplace\s+([^.,;!?]{1,40}?)\s+with\s+([^.,;!?]{1,40})/gi,
    'featuring $2 in place of $1'
  );
  out = out.replace(/\breplace\s+/gi, 'reimagining ');
  out = out.replace(/\breplace\b/gi, 'reimagining');
  out = out.replace(/\bedit\s+video\b/gi, 'draw visual reference from the video');
  out = out.replace(/\b(?:add|insert)\s+/gi, 'including ');
  out = out.replace(/\b(?:remove|delete)\s+/gi, 'leaving out ');
  out = out.replace(/\bmodify\s+/gi, 'reimagining ');
  out = out.replace(
    /\bextend\s+(?:forward|backward|the\s+story)(?:\s+(?:from|before)\s+@Video\s*\d+)?\b/gi,
    (match) => {
      const refMatch = match.match(/@Video\s*\d+/i);
      return `following the motion of ${refMatch ? refMatch[0] : '@Video 1'}`;
    }
  );
  out = out.replace(
    /\bcontinue\s+(?:from\s+@Video\s*\d+|from|the\s+video|the\s+shot)\b/gi,
    (match) => {
      const refMatch = match.match(/@Video\s*\d+/i);
      return `following the motion of ${refMatch ? refMatch[0] : '@Video 1'}`;
    }
  );
  out = out.replace(/\bextend\s+/gi, 'carrying forward ');
  out = out.replace(/\bextend\b/gi, 'carrying forward');
  out = out.replace(/\bcontinue\s+/gi, 'carrying on ');
  out = out.replace(/\bcontinue\b/gi, 'carrying on');
  return out;
}

function rewriteVisualNegativesOutsideDialogue(segment: string): string {
  let out = segment;
  for (const pat of VISUAL_NEGATIVE_PATTERNS) {
    pat.regex.lastIndex = 0;
    out = out.replace(pat.regex, pat.replacement);
  }
  GENERAL_NO_NEGATIVE_REGEX.lastIndex = 0;
  out = out.replace(GENERAL_NO_NEGATIVE_REGEX, (match, target: string) =>
    isAllowlistedNegativeTarget(target) ? match : 'clear unobstructed scene'
  );
  GENERAL_WITHOUT_NEGATIVE_REGEX.lastIndex = 0;
  out = out.replace(GENERAL_WITHOUT_NEGATIVE_REGEX, (match, target: string) =>
    isAllowlistedNegativeTarget(target) ? match : 'with clean unobstructed framing'
  );
  return out;
}

function rewriteVisualNegatives(text: string): string {
  // Preserve spoken dialogue inside {...} while rewriting visual negatives outside braces
  const parts = text.split(/(\{[^}]*\})/g);
  return parts
    .map((part) => (part.startsWith('{') && part.endsWith('}') ? part : rewriteVisualNegativesOutsideDialogue(part)))
    .join('');
}

function isImageRole(role: MultimodalRefSlot['apiRole']): boolean {
  return role === 'reference_image' || role === 'first_frame' || role === 'last_frame';
}

function rebuildPayloadContentFromRefs(
  prompt: string,
  refs: MultimodalRefSlot[]
): ArkContentItem[] {
  const items: ArkContentItem[] = [{ type: 'text', text: prompt }];
  for (const ref of refs) {
    if (ref.apiRole === 'reference_video') {
      items.push({
        type: 'video_url',
        video_url: { url: ref.uri },
        role: 'reference_video',
      });
    } else if (ref.apiRole === 'reference_audio') {
      items.push({
        type: 'audio_url',
        audio_url: { url: ref.uri },
        role: 'reference_audio',
      });
    } else {
      items.push({
        type: 'image_url',
        image_url: { url: ref.uri },
        role: ref.apiRole,
      });
    }
  }
  return items;
}

function reindexImageTagsInPrompt(prompt: string, shiftBy: number): string {
  if (shiftBy === 0) return prompt;
  return prompt.replace(/@Image\s*(\d+)/gi, (_match, numStr: string) => {
    const idx = Number.parseInt(numStr, 10);
    return `@Image ${idx + shiftBy}`;
  });
}

function remapImageTagsInPrompt(
  prompt: string,
  permutation: Map<number, number>
): string {
  return prompt.replace(/@Image\s*(\d+)/gi, (match, numStr: string) => {
    const oldIdx = Number.parseInt(numStr, 10);
    const newIdx = permutation.get(oldIdx);
    return newIdx !== undefined ? `@Image ${newIdx}` : match;
  });
}

function remapOrDropAtTagsInPrompt(
  prompt: string,
  maps: {
    image: Map<number, number>;
    video: Map<number, number>;
    audio: Map<number, number>;
    whitemodel: Map<number, number>;
  }
): string {
  const DROPPED_SENTINEL = '__SEEDANCE_DROPPED_REF__';
  const replaced = prompt.replace(
    /@(Image|Video|Audio|WhiteModel|白模)\s*(\d+)/gi,
    (_match, rawKind: string, numStr: string) => {
      const oldIdx = Number.parseInt(numStr, 10);
      const lower = rawKind.toLowerCase();
      if (lower === 'image') {
        const nextIdx = maps.image.get(oldIdx);
        return nextIdx !== undefined ? `@Image ${nextIdx}` : DROPPED_SENTINEL;
      }
      if (lower === 'video') {
        const nextIdx = maps.video.get(oldIdx);
        return nextIdx !== undefined ? `@Video ${nextIdx}` : DROPPED_SENTINEL;
      }
      if (lower === 'audio') {
        const nextIdx = maps.audio.get(oldIdx);
        return nextIdx !== undefined ? `@Audio ${nextIdx}` : DROPPED_SENTINEL;
      }
      const nextIdx = maps.whitemodel.get(oldIdx);
      if (nextIdx === undefined) return DROPPED_SENTINEL;
      return rawKind === '白模' ? `@白模${nextIdx}` : `@WhiteModel ${nextIdx}`;
    }
  );

  // Clean up dropped tag connectors cleanly without leaving dangling punctuation
  return replaced
    .replace(/\s*(?:,\s*|\s+(?:and|or)\s+)__SEEDANCE_DROPPED_REF__/gi, '')
    .replace(/__SEEDANCE_DROPPED_REF__\s*(?:,\s*|\s+(?:and|or)\s+)/gi, '')
    .replace(/__SEEDANCE_DROPPED_REF__/g, 'additional visual detail')
    .replace(/\s+([.,;!?])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function normalizeSlotTagKey(tag: string): string {
  return tag.trim().replace(/\s+/g, '').toLowerCase();
}

function refPriorityScore(
  ref: MultimodalRefSlot,
  omniFirstFrameSlotTag?: string,
  omniLastFrameSlotTag?: string
): number {
  if (ref.apiRole === 'first_frame' || ref.apiRole === 'last_frame') return 100;
  const normalizedTag = normalizeSlotTagKey(ref.slotTag);
  if (
    omniFirstFrameSlotTag &&
    normalizedTag === normalizeSlotTagKey(omniFirstFrameSlotTag)
  ) {
    return 100;
  }
  if (
    omniLastFrameSlotTag &&
    normalizedTag === normalizeSlotTagKey(omniLastFrameSlotTag)
  ) {
    return 98;
  }
  switch (ref.sourceType) {
    case 'character':
    case 'edit_source':
    case 'white_model':
    case 'green_screen':
      return 90;
    case 'prev_last_frame':
      return 85;
    case 'location':
      return 75;
    case 'camera_motion':
    case 'audio_voice':
      return 65;
    case 'storyboard':
      return 50;
    case 'prop':
      return 40;
    case 'audio_sfx':
    case 'audio_music':
      return 35;
    case 'style':
    default:
      return 20;
  }
}

/**
 * Deterministic immutable auto-fix engine covering all auto-fixable rules across E1–E20.
 */
export function autoFixSeedanceShot(shot: Shot, options: AutoFixOptions): AutoFixResult {
  const next = deepClone(shot);
  let activeProfile = options.profile;
  const appliedRuleIds: string[] = [];
  const changes: Array<{ ruleId: string; description: string }> = [];
  let twoPassWorkaroundPlan: TwoPassWorkaroundPlan | undefined;

  const initialLint = lintSeedanceShot(next, options);
  const hasRule = (id: string) => initialLint.issues.some((i) => i.ruleId === id);

  const syncPromptToPayload = () => {
    if (next.apiPayload) {
      const textItem = next.apiPayload.content.find((c) => c.type === 'text');
      if (textItem && textItem.type === 'text') {
        textItem.text = next.compiledPrompt;
      }
    }
  };

  // Task mode unsupported on 2.0 -> upgrade to 2.5 Standard
  if (hasRule('SEEDANCE_TASK_MODE_UNSUPPORTED')) {
    next.modelProfileOverride = 'dreamina-seedance-2-5-260628';
    activeProfile = resolveEffectiveProfile('dreamina-seedance-2-5-260628', activeProfile.providerId);
    if (next.apiPayload) {
      next.apiPayload.model = activeProfile.effectiveModelId;
    }
    appliedRuleIds.push('SEEDANCE_TASK_MODE_UNSUPPORTED');
    changes.push({
      ruleId: 'SEEDANCE_TASK_MODE_UNSUPPORTED',
      description: 'Switched modelProfileOverride to dreamina-seedance-2-5-260628 for 2.5 task mode.',
    });
  }

  // E1: Framing + Reference role collision
  let omniLastFrameSlotTag: string | undefined;
  if (hasRule('SEEDANCE_ROLE_COLLISION')) {
    const firstFrameIdx = next.multimodalRefs.findIndex((r) => r.apiRole === 'first_frame');
    const lastFrameIdx = next.multimodalRefs.findIndex((r) => r.apiRole === 'last_frame');

    if (options.framingStrategy === 'two_pass') {
      // Record original per-kind 1-based indices BEFORE filtering out non-framing refs
      let origImg = 0;
      let origVid = 0;
      let origAud = 0;
      let origWm = 0;
      const taggedOriginal = next.multimodalRefs.map((ref) => {
        if (ref.sourceType === 'white_model') {
          origWm += 1;
          return { ref, kind: 'whitemodel' as const, oldIdx: origWm };
        }
        if (ref.apiRole === 'reference_video') {
          origVid += 1;
          return { ref, kind: 'video' as const, oldIdx: origVid };
        }
        if (ref.apiRole === 'reference_audio') {
          origAud += 1;
          return { ref, kind: 'audio' as const, oldIdx: origAud };
        }
        origImg += 1;
        return { ref, kind: 'image' as const, oldIdx: origImg };
      });

      const nonFraming = next.multimodalRefs.filter(
        (r) => r.apiRole !== 'first_frame' && r.apiRole !== 'last_frame'
      );
      twoPassWorkaroundPlan = {
        pass1ImageGenPrompt: `Compose exact opening keyframe matching references: ${next.description}`,
        pass1References: deepClone(nonFraming),
        pass2TaskMode: 'first_frame_i2v',
        note: 'Run Pass 1 image generation to fuse identity/environment references into one composite keyframe, then run Pass 2 as strict first_frame_i2v.',
      };

      // Filter to surviving framing refs (first_frame first, then last_frame) and reindex to @Image 1 (, @Image 2)
      const survivingFraming = taggedOriginal
        .filter((e) => e.ref.apiRole === 'first_frame' || e.ref.apiRole === 'last_frame')
        .sort((a, b) => {
          const rankA = a.ref.apiRole === 'first_frame' ? 0 : 1;
          const rankB = b.ref.apiRole === 'first_frame' ? 0 : 1;
          return rankA - rankB;
        });

      const maps = {
        image: new Map<number, number>(),
        video: new Map<number, number>(),
        audio: new Map<number, number>(),
        whitemodel: new Map<number, number>(),
      };
      const reindexedFraming: MultimodalRefSlot[] = [];
      let newImgIdx = 0;
      for (const entry of survivingFraming) {
        const clonedRef = deepClone(entry.ref);
        newImgIdx += 1;
        clonedRef.slotTag = `@Image ${newImgIdx}`;
        if (entry.kind === 'image') {
          maps.image.set(entry.oldIdx, newImgIdx);
        }
        reindexedFraming.push(clonedRef);
      }

      next.multimodalRefs = reindexedFraming;
      next.seedanceTaskMode =
        lastFrameIdx >= 0 ? 'first_last_frame_i2v' : 'first_frame_i2v';
      delete next.omniFirstFrameSlotTag;
      if (next.compiledPrompt) {
        next.compiledPrompt = remapOrDropAtTagsInPrompt(next.compiledPrompt, maps);
      }
      if (next.apiPayload) {
        next.apiPayload.content = rebuildPayloadContentFromRefs(
          next.compiledPrompt,
          next.multimodalRefs
        );
        if (activeProfile.supportsLockedUnlockedModes) {
          next.apiPayload.ratio = 'adaptive';
          delete next.apiPayload.omni_reference_task_type;
        }
      }
      appliedRuleIds.push('SEEDANCE_ROLE_COLLISION');
      changes.push({
        ruleId: 'SEEDANCE_ROLE_COLLISION',
        description:
          'Generated 2-pass keyframe composition plan, isolated & reindexed framing refs for strict Pass 2 I2V, cleaned dropped prompt tags, and synced apiPayload.content.',
      });
    } else {
      // Default F5 Omni-Reference workaround:
      // Record each image ref's original 1-based image index BEFORE reordering.
      let origImgIdx = 0;
      const indexedEntries = next.multimodalRefs.map((ref) => {
        const isImg = ref.sourceType !== 'white_model' && isImageRole(ref.apiRole);
        const oldImgIndex = isImg ? ++origImgIdx : null;
        return {
          ref,
          oldImgIndex,
          wasFirstFrame: ref.apiRole === 'first_frame',
          wasLastFrame: ref.apiRole === 'last_frame',
        };
      });

      const reorderedEntries =
        firstFrameIdx >= 0
          ? [
              indexedEntries[firstFrameIdx]!,
              ...indexedEntries.filter((_, idx) => idx !== firstFrameIdx),
            ]
          : [...indexedEntries];

      const imgPermutation = new Map<number, number>();
      let newImgCounter = 0;
      let newLastFrameTag: string | undefined;
      const reordered: MultimodalRefSlot[] = [];

      for (const entry of reorderedEntries) {
        const r = deepClone(entry.ref);
        if (r.apiRole === 'first_frame' || r.apiRole === 'last_frame') {
          r.apiRole = 'reference_image';
        }
        if (r.sourceType !== 'white_model' && isImageRole(r.apiRole)) {
          newImgCounter += 1;
          r.slotTag = `@Image ${newImgCounter}`;
          if (entry.oldImgIndex !== null) {
            imgPermutation.set(entry.oldImgIndex, newImgCounter);
          }
          if (entry.wasLastFrame) {
            newLastFrameTag = r.slotTag;
          }
        }
        reordered.push(r);
      }

      next.multimodalRefs = reordered;
      next.seedanceTaskMode = 'omni_r2v';
      omniLastFrameSlotTag = newLastFrameTag;

      if (firstFrameIdx >= 0) {
        next.omniFirstFrameSlotTag = '@Image 1';
        if (next.compiledPrompt) {
          let updated = remapImageTagsInPrompt(next.compiledPrompt, imgPermutation);
          if (!/@Image 1 as the first frame/i.test(updated)) {
            updated = `@Image 1 as the first frame.\n\n${updated}`;
          }
          next.compiledPrompt = updated;
        } else {
          next.compiledPrompt = '@Image 1 as the first frame.';
        }
      } else {
        // last_frame-only + reference_image collision: do NOT mislabel @Image 1 as first frame
        delete next.omniFirstFrameSlotTag;
        const endDirective = newLastFrameTag
          ? `${newLastFrameTag} as the ending frame.`
          : '';
        if (next.compiledPrompt) {
          let updated = remapImageTagsInPrompt(next.compiledPrompt, imgPermutation);
          if (endDirective && !/as the (?:ending|last|final(?:\s+target)?) frame/i.test(updated)) {
            updated = `${endDirective}\n\n${updated}`;
          }
          next.compiledPrompt = updated;
        } else if (endDirective) {
          next.compiledPrompt = endDirective;
        }
      }

      if (next.apiPayload) {
        next.apiPayload.content = rebuildPayloadContentFromRefs(
          next.compiledPrompt,
          next.multimodalRefs
        );
        if (activeProfile.family === '2.5') {
          next.apiPayload.omni_reference_task_type = 'auto';
        }
      }

      appliedRuleIds.push('SEEDANCE_ROLE_COLLISION');
      changes.push({
        ruleId: 'SEEDANCE_ROLE_COLLISION',
        description:
          firstFrameIdx >= 0
            ? 'Converted first_frame to reference_image at @Image 1, remapped image tags accurately, synced apiPayload.content, switched to omni_r2v, and prepended "@Image 1 as the first frame."'
            : `Converted last_frame to reference_image at ${newLastFrameTag ?? '@Image N'}, synced apiPayload.content, switched to omni_r2v, and referenced ${newLastFrameTag ?? 'it'} as the ending frame.`,
      });
    }
  }

  // E2: Accidental 2.5 edit/extend triggers
  if (hasRule('SEEDANCE_25_ACCIDENTAL_EDIT_TRIGGER')) {
    next.compiledPrompt = rewriteAccidentalEditTriggers(next.compiledPrompt);
    next.description = rewriteAccidentalEditTriggers(next.description);
    for (const beat of next.timedBeats) {
      beat.action = rewriteAccidentalEditTriggers(beat.action);
    }
    syncPromptToPayload();
    appliedRuleIds.push('SEEDANCE_25_ACCIDENTAL_EDIT_TRIGGER');
    changes.push({
      ruleId: 'SEEDANCE_25_ACCIDENTAL_EDIT_TRIGGER',
      description: 'Rewrote edit/extend trigger verbs into R2V-safe phrasing.',
    });
  }

  // E3: First/Last Frame AR Mismatch
  if (hasRule('SEEDANCE_FIRST_LAST_FRAME_AR_MISMATCH')) {
    const ff = next.multimodalRefs.find((r) => r.apiRole === 'first_frame');
    const lf = next.multimodalRefs.find((r) => r.apiRole === 'last_frame');
    if (ff?.mediaMeta?.width && ff?.mediaMeta?.height && lf) {
      lf.mediaMeta = {
        ...(lf.mediaMeta ?? {}),
        width: ff.mediaMeta.width,
        height: ff.mediaMeta.height,
        preprocessDirective: {
          action: 'crop_or_pad',
          targetWidth: ff.mediaMeta.width,
          targetHeight: ff.mediaMeta.height,
        },
      };
      appliedRuleIds.push('SEEDANCE_FIRST_LAST_FRAME_AR_MISMATCH');
      changes.push({
        ruleId: 'SEEDANCE_FIRST_LAST_FRAME_AR_MISMATCH',
        description: `Attached crop_or_pad directive on last_frame to match ${ff.mediaMeta.width}x${ff.mediaMeta.height}.`,
      });
    }
  }

  // E4: Locked Task Parameter Coercion
  if (hasRule('SEEDANCE_25_LOCKED_PARAM_VIOLATION')) {
    let changed = false;
    if (
      next.apiPayload &&
      LOCKED_TASK_MODES.has(next.seedanceTaskMode) &&
      next.apiPayload.ratio !== 'adaptive'
    ) {
      next.apiPayload.ratio = 'adaptive';
      changed = true;
    }
    if (next.seedanceTaskMode === 'edit_video' || next.seedanceTaskMode === 'edit_audio') {
      if (next.durationSec !== -1) {
        next.durationSec = -1;
        changed = true;
      }
      if (next.apiPayload && next.apiPayload.duration !== -1) {
        next.apiPayload.duration = -1;
        changed = true;
      }
    }
    if (changed) {
      appliedRuleIds.push('SEEDANCE_25_LOCKED_PARAM_VIOLATION');
      changes.push({
        ruleId: 'SEEDANCE_25_LOCKED_PARAM_VIOLATION',
        description: 'Coerced locked Seedance 2.5 parameters (ratio: "adaptive", edit duration: -1).',
      });
    }
  }

  // E5: Draft Mode Unsupported
  if (hasRule('SEEDANCE_DRAFT_MODE_UNSUPPORTED')) {
    if (options.preferDraftUpgradeModel) {
      next.modelProfileOverride = 'dreamina-seedance-2-5-260628';
      activeProfile = resolveEffectiveProfile('dreamina-seedance-2-5-260628', activeProfile.providerId);
      if (next.apiPayload) {
        next.apiPayload.model = activeProfile.effectiveModelId;
      }
      appliedRuleIds.push('SEEDANCE_DRAFT_MODE_UNSUPPORTED');
      changes.push({
        ruleId: 'SEEDANCE_DRAFT_MODE_UNSUPPORTED',
        description: 'Upgraded model to dreamina-seedance-2-5-260628 to support Draft Mode.',
      });
    } else {
      next.draftMode = false;
      delete next.draftTaskId;
      if (next.apiPayload) {
        next.apiPayload.draft = false;
        delete next.apiPayload.draft_task_id;
      }
      appliedRuleIds.push('SEEDANCE_DRAFT_MODE_UNSUPPORTED');
      changes.push({
        ruleId: 'SEEDANCE_DRAFT_MODE_UNSUPPORTED',
        description: 'Disabled unsupported draft / draft_task_id flags.',
      });
    }
  }

  // E6: Native 4K / Resolution Unsupported
  if (hasRule('SEEDANCE_NATIVE_4K_UNSUPPORTED') && next.apiPayload) {
    const requested4k = next.apiPayload.resolution === '4k';
    const dur = next.apiPayload.duration > 0 ? next.apiPayload.duration : next.durationSec;
    const is20Compatible =
      dur <= 15 &&
      !SEEDANCE_25_ONLY_MODES.has(next.seedanceTaskMode) &&
      next.multimodalRefs.length <= 15 &&
      !next.draftMode;

    if (requested4k && is20Compatible) {
      next.modelProfileOverride = 'dreamina-seedance-2-0-260128';
      activeProfile = resolveEffectiveProfile('dreamina-seedance-2-0-260128', activeProfile.providerId);
      next.apiPayload.model = activeProfile.effectiveModelId;
      appliedRuleIds.push('SEEDANCE_NATIVE_4K_UNSUPPORTED');
      changes.push({
        ruleId: 'SEEDANCE_NATIVE_4K_UNSUPPORTED',
        description: 'Routed <=15s native 4K shot to dreamina-seedance-2-0-260128 (10-bit native 4K).',
      });
    } else {
      const order: Resolution[] = ['1080p', '720p', '480p'];
      const highest = order.find((r) => activeProfile.resolutions.includes(r)) ?? '720p';
      next.apiPayload.resolution = highest;
      if (requested4k) {
        next.postProcessUpscale4k = true;
      }
      appliedRuleIds.push('SEEDANCE_NATIVE_4K_UNSUPPORTED');
      changes.push({
        ruleId: 'SEEDANCE_NATIVE_4K_UNSUPPORTED',
        description: `Clamped resolution to ${highest}${requested4k ? ' and enabled postProcessUpscale4k' : ''}.`,
      });
    }
  }

  // E8: Real-Human Face Asset Library URI Substitution
  if (hasRule('SEEDANCE_REAL_FACE_ASSET_POLICY')) {
    let swapped = false;
    for (const ref of next.multimodalRefs) {
      if (!isImageRole(ref.apiRole)) continue;
      if (ASSET_LIBRARY_URI_REGEX.test(ref.uri)) continue;
      const char = findCharacterForRef(ref, options.visualBible);
      const candidate =
        char?.assetLibraryUri ||
        char?.wardrobeStates.find((w) => w.assetLibraryUri)?.assetLibraryUri;
      if (candidate && ASSET_LIBRARY_URI_REGEX.test(candidate)) {
        const oldUri = ref.uri;
        ref.uri = candidate;
        swapped = true;
        if (next.apiPayload) {
          for (const item of next.apiPayload.content) {
            if (item.type === 'image_url' && item.image_url.url === oldUri) {
              item.image_url.url = candidate;
            }
          }
        }
      }
    }
    if (swapped) {
      appliedRuleIds.push('SEEDANCE_REAL_FACE_ASSET_POLICY');
      changes.push({
        ruleId: 'SEEDANCE_REAL_FACE_ASSET_POLICY',
        description: 'Substituted raw real-face URI with verified BytePlus asset:// URI.',
      });
    }
  }

  // E9: Trim Excess References to Active Model x Provider Cap
  if (hasRule('SEEDANCE_REFERENCE_CAP_EXCEEDED')) {
    const cap = activeProfile.maxReferences;
    const currentImgCount = next.multimodalRefs.filter((r) => isImageRole(r.apiRole)).length;
    const currentVidCount = next.multimodalRefs.filter(
      (r) => r.apiRole === 'reference_video'
    ).length;
    const currentAudCount = next.multimodalRefs.filter(
      (r) => r.apiRole === 'reference_audio'
    ).length;
    const stillExceedsCap =
      next.multimodalRefs.length > cap.total ||
      currentImgCount > cap.images ||
      currentVidCount > cap.videos ||
      currentAudCount > cap.audios;

    if (stillExceedsCap) {
      let origImg = 0;
      let origVid = 0;
      let origAud = 0;
      let origWm = 0;
      const taggedOriginal = next.multimodalRefs.map((ref) => {
        if (ref.sourceType === 'white_model') {
          origWm += 1;
          return { ref, kind: 'whitemodel' as const, oldIdx: origWm };
        }
        if (ref.apiRole === 'reference_video') {
          origVid += 1;
          return { ref, kind: 'video' as const, oldIdx: origVid };
        }
        if (ref.apiRole === 'reference_audio') {
          origAud += 1;
          return { ref, kind: 'audio' as const, oldIdx: origAud };
        }
        origImg += 1;
        return { ref, kind: 'image' as const, oldIdx: origImg };
      });

      const sorted = [...taggedOriginal].sort(
        (a, b) =>
          refPriorityScore(b.ref, next.omniFirstFrameSlotTag, omniLastFrameSlotTag) -
          refPriorityScore(a.ref, next.omniFirstFrameSlotTag, omniLastFrameSlotTag)
      );
      const keptEntries: typeof taggedOriginal = [];
      let img = 0;
      let vid = 0;
      let aud = 0;

      for (const entry of sorted) {
        if (keptEntries.length >= cap.total) break;
        const ref = entry.ref;
        const isImg = isImageRole(ref.apiRole);
        const isVid = ref.apiRole === 'reference_video';
        const isAud = ref.apiRole === 'reference_audio';
        if (isImg && img >= cap.images) continue;
        if (isVid && vid >= cap.videos) continue;
        if (isAud && aud >= cap.audios) continue;
        if (isImg) img += 1;
        if (isVid) vid += 1;
        if (isAud) aud += 1;
        keptEntries.push(entry);
      }

      // Re-index slot tags cleanly and build permutation maps for surviving tags
      const maps = {
        image: new Map<number, number>(),
        video: new Map<number, number>(),
        audio: new Map<number, number>(),
        whitemodel: new Map<number, number>(),
      };
      let iIdx = 0;
      let vIdx = 0;
      let aIdx = 0;
      let wIdx = 0;
      const kept: MultimodalRefSlot[] = [];

      for (const entry of keptEntries) {
        const r = entry.ref;
        if (entry.kind === 'whitemodel') {
          wIdx += 1;
          const isZh = r.slotTag.includes('白模');
          r.slotTag = isZh ? `@白模${wIdx}` : `@WhiteModel ${wIdx}`;
          maps.whitemodel.set(entry.oldIdx, wIdx);
        } else if (entry.kind === 'video') {
          vIdx += 1;
          r.slotTag = `@Video ${vIdx}`;
          maps.video.set(entry.oldIdx, vIdx);
        } else if (entry.kind === 'audio') {
          aIdx += 1;
          r.slotTag = `@Audio ${aIdx}`;
          maps.audio.set(entry.oldIdx, aIdx);
        } else {
          iIdx += 1;
          r.slotTag = `@Image ${iIdx}`;
          maps.image.set(entry.oldIdx, iIdx);
        }
        kept.push(r);
      }

      next.multimodalRefs = kept;

      // Keep omniFirstFrameSlotTag synchronized with the surviving image slot index
      if (next.omniFirstFrameSlotTag) {
        const match = /^@Image\s*(\d+)$/i.exec(next.omniFirstFrameSlotTag.trim());
        if (match) {
          const oldFirstIdx = Number.parseInt(match[1]!, 10);
          const newFirstIdx = maps.image.get(oldFirstIdx);
          if (newFirstIdx !== undefined) {
            next.omniFirstFrameSlotTag = `@Image ${newFirstIdx}`;
          } else {
            delete next.omniFirstFrameSlotTag;
          }
        }
      }

      if (next.compiledPrompt) {
        next.compiledPrompt = remapOrDropAtTagsInPrompt(next.compiledPrompt, maps);
      }
      if (next.apiPayload) {
        next.apiPayload.content = rebuildPayloadContentFromRefs(
          next.compiledPrompt,
          next.multimodalRefs
        );
      }
      appliedRuleIds.push('SEEDANCE_REFERENCE_CAP_EXCEEDED');
      changes.push({
        ruleId: 'SEEDANCE_REFERENCE_CAP_EXCEEDED',
        description: `Trimmed references to ${kept.length}/${cap.total}, remapped prompt tags, and synced apiPayload.content to fit ${activeProfile.providerDisplayName} ceiling.`,
      });
    }
  }

  // E10: Non-EN/ZH Dialogue Missing Language Tag
  if (hasRule('SEEDANCE_DIALOGUE_MISSING_LANG_TAG')) {
    let tagged = false;
    for (const beat of next.timedBeats) {
      for (const d of beat.dialogue) {
        const char = options.visualBible?.characters.find(
          (c) => c.id === d.speakerId || c.name.toLowerCase() === d.speakerName.toLowerCase()
        );
        const lang =
          d.language?.trim() || detectScriptLanguage(d.line) || char?.voiceProfile.language;
        if (isNonEnZhLanguage(lang)) {
          d.language = lang!;
          const displayName = getLanguageDisplayName(lang!);
          const trimmedLine = d.line.trim();
          const targetBrace = `{${trimmedLine}}`;
          const escapedLine = trimmedLine.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const localTagRegex = new RegExp(
            `in\\s+${displayName}[^\\n{}]{0,20}\\{${escapedLine}\\}`,
            'i'
          );
          if (
            next.compiledPrompt.includes(targetBrace) &&
            !localTagRegex.test(next.compiledPrompt)
          ) {
            next.compiledPrompt = next.compiledPrompt.replace(
              targetBrace,
              `in ${displayName} ${targetBrace}`
            );
            tagged = true;
          }
        }
      }
    }
    // Also fix inline braced {dialogue} spans in compiledPrompt lacking a language tag
    const inlineDialogueRegex = /\{([^{}]+)\}/g;
    let inlineMatch: RegExpExecArray | null;
    let cursor = 0;
    let rewrittenPrompt = '';
    let inlineChanged = false;
    while ((inlineMatch = inlineDialogueRegex.exec(next.compiledPrompt)) !== null) {
      const matchStart = inlineMatch.index;
      const matchEnd = matchStart + inlineMatch[0].length;
      const inner = (inlineMatch[1] ?? '').trim();
      const lang = inner ? detectScriptLanguage(inner) : undefined;
      if (isNonEnZhLanguage(lang)) {
        const displayName = getLanguageDisplayName(lang!);
        const rawStart = Math.max(0, matchStart - 40);
        const rawWindow = next.compiledPrompt.slice(rawStart, matchStart);
        const lastBoundary = Math.max(rawWindow.lastIndexOf('\n'), rawWindow.lastIndexOf('}'));
        const prefixWindow = lastBoundary >= 0 ? rawWindow.slice(lastBoundary + 1) : rawWindow;
        const escapedDisplay = displayName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const hasLangTag = new RegExp(`(?:in\\s+)?\\b${escapedDisplay}\\b`, 'i').test(prefixWindow);
        if (!hasLangTag) {
          rewrittenPrompt += next.compiledPrompt.slice(cursor, matchStart);
          rewrittenPrompt += `in ${displayName} {${inner}}`;
          cursor = matchEnd;
          inlineChanged = true;
          tagged = true;
        }
      }
    }
    if (inlineChanged) {
      rewrittenPrompt += next.compiledPrompt.slice(cursor);
      next.compiledPrompt = rewrittenPrompt;
    }

    if (tagged) {
      syncPromptToPayload();
      appliedRuleIds.push('SEEDANCE_DIALOGUE_MISSING_LANG_TAG');
      changes.push({
        ruleId: 'SEEDANCE_DIALOGUE_MISSING_LANG_TAG',
        description: 'Inserted explicit language tag before non-EN/ZH dialogue braces.',
      });
    }
  }

  // E11: Visual Negative Boomerang Rewrite
  if (hasRule('SEEDANCE_VISUAL_NEGATIVE_BOOMERANG')) {
    next.compiledPrompt = rewriteVisualNegatives(next.compiledPrompt);
    next.description = rewriteVisualNegatives(next.description);
    for (const beat of next.timedBeats) {
      beat.action = rewriteVisualNegatives(beat.action);
    }
    syncPromptToPayload();
    appliedRuleIds.push('SEEDANCE_VISUAL_NEGATIVE_BOOMERANG');
    changes.push({
      ruleId: 'SEEDANCE_VISUAL_NEGATIVE_BOOMERANG',
      description: 'Replaced inline visual negative phrases with positive visual descriptions.',
    });
  }

  // E17: Split Dual Dialogue into Sequential Sub-Beats
  if (hasRule('SEEDANCE_DUAL_DIALOGUE_LIPSYNC_WARN')) {
    const splitBeats: TimedBeat[] = [];
    for (const beat of next.timedBeats) {
      const hasDual =
        beat.dialogue.some((d) => d.isDualDialogue) ||
        (new Set(beat.dialogue.map((d) => d.speakerId ?? d.speakerName)).size >= 2 &&
          beat.endSec - beat.startSec <= 4);
      if (hasDual && beat.dialogue.length >= 2) {
        const mid = Math.max(
          beat.startSec + 1,
          Math.floor((beat.startSec + beat.endSec) / 2)
        );
        const firstLine = { ...beat.dialogue[0]!, isDualDialogue: false };
        const restLines = beat.dialogue.slice(1).map((d) => ({ ...d, isDualDialogue: false }));
        if (mid < beat.endSec) {
          splitBeats.push({
            ...beat,
            endSec: mid,
            dialogue: [firstLine],
          });
          splitBeats.push({
            ...beat,
            startSec: mid,
            dialogue: restLines,
          });
        } else {
          splitBeats.push({
            ...beat,
            dialogue: [firstLine, ...restLines],
          });
        }
      } else {
        splitBeats.push(beat);
      }
    }
    next.timedBeats = splitBeats;
    appliedRuleIds.push('SEEDANCE_DUAL_DIALOGUE_LIPSYNC_WARN');
    changes.push({
      ruleId: 'SEEDANCE_DUAL_DIALOGUE_LIPSYNC_WARN',
      description: 'Split overlapping dual-dialogue beat into sequential single-speaker sub-beats.',
    });
  }

  // E18: Extend Duration to Fit Dialogue Budget (when within profile max)
  if (hasRule('SEEDANCE_DIALOGUE_DURATION_OVERFLOW')) {
    const budget = estimateShotDialogueSeconds(next);
    const neededSec = Math.ceil(budget.estimatedSec / 0.85);
    if (neededSec <= activeProfile.durationSec.max) {
      next.durationSec = Math.max(activeProfile.durationSec.min, neededSec);
      if (next.apiPayload && next.apiPayload.duration !== -1) {
        next.apiPayload.duration = next.durationSec;
      }
      // Adjust final beat endSec to stay aligned
      if (next.timedBeats.length > 0) {
        next.timedBeats[next.timedBeats.length - 1]!.endSec = next.durationSec;
      }
      appliedRuleIds.push('SEEDANCE_DIALOGUE_DURATION_OVERFLOW');
      changes.push({
        ruleId: 'SEEDANCE_DIALOGUE_DURATION_OVERFLOW',
        description: `Extended shot duration to ${next.durationSec}s to fit dialogue budget.`,
      });
    }
  }

  // E20: DAW BGM Suppression
  if (hasRule('SEEDANCE_DAW_BGM_BLEED')) {
    const effectiveAudioMode = next.audioModeOverride ?? options.audioMode;
    if (effectiveAudioMode === 'silent_for_daw') {
      if (next.apiPayload) {
        next.apiPayload.generate_audio = false;
      }
      appliedRuleIds.push('SEEDANCE_DAW_BGM_BLEED');
      changes.push({
        ruleId: 'SEEDANCE_DAW_BGM_BLEED',
        description: 'Set apiPayload.generate_audio = false for silent_for_daw mode.',
      });
    } else if (effectiveAudioMode === 'native_dialogue_sfx_no_bgm') {
      next.compiledPrompt = `${next.compiledPrompt.trim()} (No music) No BGM.`.trim();
      syncPromptToPayload();
      appliedRuleIds.push('SEEDANCE_DAW_BGM_BLEED');
      changes.push({
        ruleId: 'SEEDANCE_DAW_BGM_BLEED',
        description: 'Injected "(No music) No BGM." into prompt for DAW scoring mode.',
      });
    }
  }

  // Duration Out of Range
  if (hasRule('SEEDANCE_DURATION_OUT_OF_RANGE')) {
    const clamped =
      next.durationSec === -1
        ? Math.max(activeProfile.durationSec.min, Math.min(activeProfile.durationSec.max, 5))
        : Math.max(
            activeProfile.durationSec.min,
            Math.min(activeProfile.durationSec.max, Math.round(next.durationSec))
          );
    next.durationSec = clamped;
    if (next.apiPayload) {
      next.apiPayload.duration = clamped;
    }
    appliedRuleIds.push('SEEDANCE_DURATION_OUT_OF_RANGE');
    changes.push({
      ruleId: 'SEEDANCE_DURATION_OUT_OF_RANGE',
      description: `Clamped shot duration to ${clamped}s.`,
    });
  }

  // Long Take Needs Timed Beats
  if (hasRule('SEEDANCE_LONG_TAKE_NEEDS_BEATS')) {
    next.timedBeats = create30sNarrativeBeatTemplate(next.durationSec, next.description);
    appliedRuleIds.push('SEEDANCE_LONG_TAKE_NEEDS_BEATS');
    changes.push({
      ruleId: 'SEEDANCE_LONG_TAKE_NEEDS_BEATS',
      description: `Scaffolded ${next.timedBeats.length}-beat Seedance 2.5 narrative timeline.`,
    });
  }

  // Timed Beats Invalid (also re-check if duration was clamped earlier in this pass)
  const hasInvalidTimedBeats = (beats: TimedBeat[], durationSec: number): boolean => {
    for (let i = 0; i < beats.length; i++) {
      const b = beats[i]!;
      const prev = i > 0 ? beats[i - 1]! : null;
      if (
        !Number.isInteger(b.startSec) ||
        !Number.isInteger(b.endSec) ||
        b.startSec < 0 ||
        b.startSec >= b.endSec ||
        b.endSec > durationSec ||
        (i === 0 && b.startSec !== 0) ||
        (prev && b.startSec !== prev.endSec)
      ) {
        return true;
      }
    }
    return false;
  };

  if (
    next.durationSec > 0 &&
    next.timedBeats.length > 0 &&
    (hasRule('SEEDANCE_TIMED_BEATS_INVALID') ||
      hasInvalidTimedBeats(next.timedBeats, next.durationSec))
  ) {
    const count = next.timedBeats.length;
    const total = Math.max(1, Math.floor(next.durationSec));
    if (count > total) {
      const mergedBeats: TimedBeat[] = [];
      for (let bIdx = 0; bIdx < total; bIdx++) {
        const startIdx = Math.floor((bIdx * count) / total);
        const endIdx = Math.floor(((bIdx + 1) * count) / total);
        const group = next.timedBeats.slice(startIdx, endIdx);
        const actions = group
          .map((b) => b.action.trim())
          .filter((s) => s.length > 0);
        const cameras = Array.from(
          new Set(
            group
              .map((b) => b.camera?.trim())
              .filter((s): s is string => Boolean(s))
          )
        );
        const musics = Array.from(
          new Set(
            group
              .map((b) => b.music?.trim())
              .filter((s): s is string => Boolean(s))
          )
        );
        mergedBeats.push({
          startSec: bIdx,
          endSec: bIdx + 1,
          action: actions.join('; '),
          ...(cameras.length > 0 ? { camera: cameras.join('; ') } : {}),
          dialogue: group.flatMap((b) => b.dialogue ?? []),
          sfx: group.flatMap((b) => b.sfx ?? []),
          ...(musics.length > 0 ? { music: musics.join('; ') } : {}),
          subtitles: group.flatMap((b) => b.subtitles ?? []),
        });
      }
      next.timedBeats = mergedBeats;
    } else {
      next.timedBeats = next.timedBeats.map((b, idx) => ({
        ...b,
        startSec: Math.floor((idx * total) / count),
        endSec: Math.floor(((idx + 1) * total) / count),
      }));
    }
    appliedRuleIds.push('SEEDANCE_TIMED_BEATS_INVALID');
    changes.push({
      ruleId: 'SEEDANCE_TIMED_BEATS_INVALID',
      description:
        count > total
          ? `Coalesced ${count} timed beats into ${total} contiguous 1s integer intervals without dropping content.`
          : 'Normalized timed beats into contiguous non-overlapping integer intervals.',
    });
  }

  // Missing End State on 2.5
  if (hasRule('SEEDANCE_25_END_STATE_MISSING')) {
    next.continuity.endState =
      'Subject settles into composed stillness as camera holds steady.';
    appliedRuleIds.push('SEEDANCE_25_END_STATE_MISSING');
    changes.push({
      ruleId: 'SEEDANCE_25_END_STATE_MISSING',
      description: 'Populated default resting-pose continuity.endState.',
    });
  }

  // Aspect Ratio Unsupported
  if (hasRule('SEEDANCE_ASPECT_RATIO_UNSUPPORTED') && next.apiPayload) {
    next.apiPayload.ratio =
      next.apiPayload.ratio === '9:21' ? '9:16' : activeProfile.aspectRatios[0] ?? '16:9';
    appliedRuleIds.push('SEEDANCE_ASPECT_RATIO_UNSUPPORTED');
    changes.push({
      ruleId: 'SEEDANCE_ASPECT_RATIO_UNSUPPORTED',
      description: `Coerced unsupported aspect ratio to ${next.apiPayload.ratio}.`,
    });
  }

  // Container Format Unsupported
  if (hasRule('SEEDANCE_CONTAINER_FORMAT_UNSUPPORTED')) {
    next.outputContainer = 'mp4';
    if (next.apiPayload) {
      next.apiPayload.output_format = 'mp4';
    }
    appliedRuleIds.push('SEEDANCE_CONTAINER_FORMAT_UNSUPPORTED');
    changes.push({
      ruleId: 'SEEDANCE_CONTAINER_FORMAT_UNSUPPORTED',
      description: 'Coerced output container format to mp4.',
    });
  }

  const remainingLint = lintSeedanceShot(next, {
    ...options,
    profile: activeProfile,
  });
  next.lintResults = remainingLint.issues;

  return {
    shot: next,
    appliedRuleIds,
    changes,
    remainingLint,
    twoPassWorkaroundPlan,
  };
}

/**
 * F5: Propagates return_last_frame links across consecutive shots with DFS cycle detection
 * and automatic E1 framing+reference Omni workaround resolution.
 */
/**
 * Extracts only the shots reachable by following `continuity.chainFromPreviousShotId`
 * starting from `targetShotId` (terminating cleanly on cycles via a visited set).
 * Ensures single-shot compilation/validation is isolated from unrelated broken or cyclic
 * shots elsewhere in the project while preserving all cycles and dangling references
 * reachable from `targetShotId`.
 */
export function extractReachableChainSubgraph(
  shots: readonly Shot[],
  targetShotId: string
): Shot[] {
  const byId = new Map<string, Shot>();
  for (const s of shots) {
    byId.set(s.shotId, s);
  }
  const subgraph: Shot[] = [];
  const visited = new Set<string>();
  let currentId: string | undefined = targetShotId;
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const current = byId.get(currentId);
    if (!current) break;
    subgraph.push(current);
    currentId = current.continuity.chainFromPreviousShotId;
  }
  return subgraph;
}

export function applyReturnLastFrameChaining(
  shots: Shot[],
  profileResolver: (shot: Shot) => EffectiveModelCapabilityProfile,
  options?: { conflictStrategy?: 'omni_workaround' | 'two_pass' }
): ShotChainResult {
  const strategy = options?.conflictStrategy ?? 'omni_workaround';
  const cloned = deepClone(shots);
  const byId = new Map<string, Shot>();
  for (const s of cloned) {
    byId.set(s.shotId, s);
  }

  const errors: LintIssue[] = [];
  const links: ShotChainLink[] = [];

  // Validate references & detect cycles via DFS
  const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
  const detectCycle = (shotId: string, stack: string[]): boolean => {
    const st = state.get(shotId) ?? 0;
    if (st === 1) {
      const idx = stack.indexOf(shotId);
      const cycle = [...stack.slice(idx), shotId];
      errors.push({
        ruleId: 'SEEDANCE_CHAIN_CYCLE',
        severity: 'error',
        shotId,
        field: 'continuity.chainFromPreviousShotId',
        message: `Cyclic return_last_frame chain detected: ${cycle.join(' -> ')}.`,
        remediation: 'Break the circular chainFromPreviousShotId reference.',
        autoFixable: false,
      });
      return true;
    }
    if (st === 2) return false;
    state.set(shotId, 1);
    const shot = byId.get(shotId);
    const parentId = shot?.continuity.chainFromPreviousShotId;
    if (parentId) {
      if (!byId.has(parentId)) {
        errors.push({
          ruleId: 'SEEDANCE_CHAIN_DANGLING_REF',
          severity: 'error',
          shotId,
          field: 'continuity.chainFromPreviousShotId',
          message: `Shot "${shotId}" references missing predecessor shot "${parentId}".`,
          remediation: 'Point chainFromPreviousShotId to an existing shot ID.',
          autoFixable: false,
        });
      } else {
        detectCycle(parentId, [...stack, shotId]);
      }
    }
    state.set(shotId, 2);
    return false;
  };

  for (const s of cloned) {
    if ((state.get(s.shotId) ?? 0) === 0) {
      detectCycle(s.shotId, []);
    }
  }

  if (errors.length > 0) {
    return { shots: cloned, links, errors };
  }

  for (const curr of cloned) {
    const prevId = curr.continuity.chainFromPreviousShotId;
    if (!prevId) continue;
    const prev = byId.get(prevId);
    if (!prev) continue;

    const prevProfile = profileResolver(prev);
    const currProfile = profileResolver(curr);

    if (!prevProfile.supportsReturnLastFrame) {
      errors.push({
        ruleId: 'SEEDANCE_RETURN_LAST_FRAME_UNSUPPORTED',
        severity: 'error',
        shotId: prev.shotId,
        message: `${prevProfile.displayName} does not support return_last_frame.`,
        remediation: 'Use a Seedance profile that supports return_last_frame.',
        autoFixable: false,
      });
      continue;
    }

    // Mark predecessor return_last_frame: true
    prev.continuity.returnLastFrame = true;
    if (prev.apiPayload) {
      prev.apiPayload.return_last_frame = true;
    }

    // Resolve frame source URI from approved or rendered take, else deterministic chain URI
    const approvedTake =
      prev.takes.find((t) => t.takeId === prev.approvedTakeId && t.lastFrameUrl) ??
      prev.takes.find((t) => t.status === 'approved' && t.lastFrameUrl) ??
      prev.takes.find((t) => t.status === 'rendered' && t.lastFrameUrl);
    const frameSourceUri =
      approvedTake?.lastFrameUrl ?? `chain://${prev.shotId}/last_frame`;

    const hasExistingOmniRefs = curr.multimodalRefs.some(
      (r) =>
        r.apiRole === 'reference_image' ||
        r.apiRole === 'reference_video' ||
        r.apiRole === 'reference_audio'
    );

    if (!hasExistingOmniRefs) {
      // Case A: clean first_frame_i2v
      const withoutOldChain = curr.multimodalRefs.filter(
        (r) => r.sourceType !== 'prev_last_frame' && r.apiRole !== 'first_frame'
      );
      curr.multimodalRefs = [
        {
          slotTag: '@Image 1',
          apiRole: 'first_frame',
          sourceType: 'prev_last_frame',
          uri: frameSourceUri,
          assignedJob: `exact visual continuation from ${prev.shotCode} last frame`,
        },
        ...withoutOldChain,
      ];
      curr.seedanceTaskMode = curr.multimodalRefs.some((r) => r.apiRole === 'last_frame')
        ? 'first_last_frame_i2v'
        : 'first_frame_i2v';
      if (curr.apiPayload) {
        if (currProfile.supportsLockedUnlockedModes) {
          curr.apiPayload.ratio = 'adaptive';
        }
        const promptText =
          curr.compiledPrompt ??
          curr.apiPayload.content.find((item) => item.type === 'text')?.text ??
          '';
        curr.apiPayload.content = rebuildPayloadContentFromRefs(promptText, curr.multimodalRefs);
      }
      links.push({
        fromShotId: prev.shotId,
        toShotId: curr.shotId,
        frameSourceUri,
        resolvedMode: 'first_frame_i2v',
        conflictWithRefs: false,
        note: `Bound ${prev.shotCode} last frame directly as first_frame.`,
      });
    } else if (strategy === 'omni_workaround') {
      // Case B1: E1 conflict resolved via Omni-Reference "@Image 1 as the first frame"
      const withoutOldChain = curr.multimodalRefs.filter(
        (r) => r.sourceType !== 'prev_last_frame'
      );
      const updatedRefs: MultimodalRefSlot[] = [
        {
          slotTag: '@Image 1',
          apiRole: 'reference_image',
          sourceType: 'prev_last_frame',
          uri: frameSourceUri,
          assignedJob: `opening frame continuation from ${prev.shotCode}`,
        },
        ...withoutOldChain.map((r) => ({
          ...r,
          apiRole:
            r.apiRole === 'first_frame' || r.apiRole === 'last_frame'
              ? ('reference_image' as const)
              : r.apiRole,
        })),
      ];
      let imgIdx = 0;
      for (const r of updatedRefs) {
        if (r.apiRole === 'reference_image') {
          imgIdx += 1;
          r.slotTag = `@Image ${imgIdx}`;
        }
      }
      curr.multimodalRefs = updatedRefs;
      curr.seedanceTaskMode = 'omni_r2v';
      curr.omniFirstFrameSlotTag = '@Image 1';
      if (curr.compiledPrompt && !/@Image 1 as the first frame/i.test(curr.compiledPrompt)) {
        curr.compiledPrompt = `@Image 1 as the first frame.\n\n${reindexImageTagsInPrompt(curr.compiledPrompt, 1)}`;
      }
      if (curr.apiPayload) {
        if (currProfile.family === '2.5') {
          curr.apiPayload.omni_reference_task_type = 'auto';
        }
        const existingText =
          curr.compiledPrompt ??
          curr.apiPayload.content.find((item) => item.type === 'text')?.text ??
          '';
        const syncedPrompt =
          existingText && !/@Image 1 as the first frame/i.test(existingText)
            ? `@Image 1 as the first frame.\n\n${reindexImageTagsInPrompt(existingText, 1)}`
            : existingText;
        curr.apiPayload.content = rebuildPayloadContentFromRefs(syncedPrompt, curr.multimodalRefs);
      }
      links.push({
        fromShotId: prev.shotId,
        toShotId: curr.shotId,
        frameSourceUri,
        resolvedMode: 'omni_r2v_workaround',
        conflictWithRefs: true,
        note: `Target shot had existing reference slots; switched to omni_r2v with @Image 1 as the first frame.`,
      });
    } else {
      // Case B2: Two-pass strategy flagged
      links.push({
        fromShotId: prev.shotId,
        toShotId: curr.shotId,
        frameSourceUri,
        resolvedMode: 'two_pass_required',
        conflictWithRefs: true,
        note: 'Strict pixel-locked first_frame conflicts with existing reference slots; run 2-pass keyframe compose -> I2V.',
      });
    }
  }

  return { shots: cloned, links, errors };
}
