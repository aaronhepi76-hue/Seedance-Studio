import type {
  ArkContentItem,
  AspectRatio,
  AudioMode,
  CostEstimateResult,
  EffectiveModelCapabilityProfile,
  GlobalStyle,
  LintResult,
  MediaGenerationRequest,
  MediaTaskMode,
  MultimodalRefSlot,
  Resolution,
  Scene,
  SeedanceArkTaskPayload,
  SeedanceOutputFormat,
  SeedanceTaskMode,
  Shot,
  VisualBible,
} from '../schemas/index.js';
import { deepClone } from '../utils/id.js';
import { compileSeedancePrompt } from './compiler.js';
import {
  DEFAULT_MODELARK_PRICING,
  estimateShotTokenCost,
  type PricingRateTable,
} from './cost.js';
import { ASSET_LIBRARY_URI_REGEX, lintSeedanceShot } from './linter.js';
import { resolveEffectiveProfile } from './profiles.js';

export class SeedanceUnsupportedFeatureError extends Error {
  public readonly feature: string;
  public readonly modelId: string;

  constructor(feature: string, modelId: string, message: string) {
    super(message);
    this.name = 'SeedanceUnsupportedFeatureError';
    this.feature = feature;
    this.modelId = modelId;
  }
}

export interface RealFaceComplianceViolation {
  slotTag: string;
  characterId?: string;
  characterName?: string;
  currentUri: string;
  recommendedAssetUri?: string;
  reason: string;
  severity: 'error' | 'warning';
}

export interface RealFaceComplianceReport {
  compliant: boolean;
  violations: RealFaceComplianceViolation[];
}

export interface BuiltSeedanceTask {
  payload: SeedanceArkTaskPayload;
  lint: LintResult;
  cost: CostEstimateResult;
  realFaceReport: RealFaceComplianceReport;
}

export interface TaskBuilderContext {
  modelIdOrAlias?: string;
  providerId?: string;
  profile?: EffectiveModelCapabilityProfile;
  visualBible?: VisualBible;
  scene?: Scene;
  globalStyle?: GlobalStyle;
  audioMode?: AudioMode;
  pricingTable?: PricingRateTable;
  watermark?: boolean;
  seed?: number;
}

/**
 * F9: Validates BytePlus Asset Library URI syntax (asset://<id>).
 */
export function isValidAssetLibraryUri(uri: string): boolean {
  return ASSET_LIBRARY_URI_REGEX.test(uri);
}

/**
 * F9: Audits multimodal reference slots for ModelArk real-human face policy compliance.
 */
export function auditRealFaceCompliance(
  refs: MultimodalRefSlot[],
  profile: EffectiveModelCapabilityProfile,
  visualBible?: VisualBible
): RealFaceComplianceReport {
  if (!profile.enforcesRealFaceAssetLibrary) {
    return { compliant: true, violations: [] };
  }

  const violations: RealFaceComplianceViolation[] = [];
  for (const ref of refs) {
    if (
      ref.apiRole !== 'reference_image' &&
      ref.apiRole !== 'first_frame' &&
      ref.apiRole !== 'last_frame'
    ) {
      continue;
    }

    const char = visualBible?.characters.find(
      (c) =>
        (ref.characterId && c.id === ref.characterId) ||
        c.name.toLowerCase() === ref.assignedJob.toLowerCase()
    );
    const isVerifiedActor = char?.realHumanFacePolicy === 'asset_library_verified';
    const isRealFace =
      isVerifiedActor ||
      char?.realHumanFacePolicy === 'unverified_real_photo' ||
      ref.isRealHumanFace === true ||
      ref.mediaMeta?.containsRealHumanFace === true;

    if (isRealFace && !isValidAssetLibraryUri(ref.uri)) {
      const recommended =
        char?.assetLibraryUri ||
        char?.wardrobeStates.find((w) => w.assetLibraryUri)?.assetLibraryUri;
      violations.push({
        slotTag: ref.slotTag,
        characterId: char?.id ?? ref.characterId,
        characterName: char?.name,
        currentUri: ref.uri,
        recommendedAssetUri: recommended,
        reason: isVerifiedActor
          ? 'Character policy requires verified BytePlus Asset Library asset://<id> URI.'
          : 'Unverified real-human photo may fail ModelArk face moderation; bind asset://<id> or use stylized AI sheet.',
        severity: isVerifiedActor ? 'error' : 'warning',
      });
    }
  }

  return {
    compliant: violations.every((v) => v.severity !== 'error'),
    violations,
  };
}

/**
 * F9: Auto-substitutes raw real-face URIs with verified asset://<id> URIs from VisualBible when available.
 */
export function resolveCompliantRefs(
  refs: MultimodalRefSlot[],
  profile: EffectiveModelCapabilityProfile,
  visualBible?: VisualBible
): {
  refs: MultimodalRefSlot[];
  substitutedSlots: string[];
  report: RealFaceComplianceReport;
} {
  const cloned = deepClone(refs);
  const substitutedSlots: string[] = [];

  if (profile.enforcesRealFaceAssetLibrary && visualBible) {
    for (const ref of cloned) {
      if (
        ref.apiRole !== 'reference_image' &&
        ref.apiRole !== 'first_frame' &&
        ref.apiRole !== 'last_frame'
      ) {
        continue;
      }
      if (isValidAssetLibraryUri(ref.uri)) continue;
      const char = visualBible.characters.find(
        (c) =>
          (ref.characterId && c.id === ref.characterId) ||
          c.name.toLowerCase() === ref.assignedJob.toLowerCase()
      );
      const isReal =
        char?.realHumanFacePolicy === 'asset_library_verified' ||
        char?.realHumanFacePolicy === 'unverified_real_photo' ||
        ref.isRealHumanFace === true ||
        ref.mediaMeta?.containsRealHumanFace === true;
      if (!isReal) continue;

      const candidate =
        char?.assetLibraryUri ||
        char?.wardrobeStates.find((w) => w.assetLibraryUri)?.assetLibraryUri;
      if (candidate && isValidAssetLibraryUri(candidate)) {
        ref.uri = candidate;
        substitutedSlots.push(ref.slotTag);
      }
    }
  }

  const report = auditRealFaceCompliance(cloned, profile, visualBible);
  return { refs: cloned, substitutedSlots, report };
}

function getProfileFromContext(ctx: TaskBuilderContext): EffectiveModelCapabilityProfile {
  if (ctx.profile) return ctx.profile;
  return resolveEffectiveProfile(
    ctx.modelIdOrAlias ?? 'seedance-2.5',
    ctx.providerId ?? 'byteplus-modelark'
  );
}

function refsToArkContent(prompt: string, refs: MultimodalRefSlot[]): ArkContentItem[] {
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

function finalizeTask(
  payload: SeedanceArkTaskPayload,
  taskMode: SeedanceTaskMode,
  refs: MultimodalRefSlot[],
  prompt: string,
  profile: EffectiveModelCapabilityProfile,
  ctx: TaskBuilderContext,
  shotBase?: Shot
): BuiltSeedanceTask {
  const syntheticShot: Shot = shotBase
    ? {
        ...deepClone(shotBase),
        seedanceTaskMode: taskMode,
        compiledPrompt: prompt,
        multimodalRefs: refs,
        apiPayload: payload,
        durationSec: payload.duration,
      }
    : {
        shotId: 'task_shot',
        sceneId: ctx.scene?.sceneId ?? 'sc_01',
        shotCode: '1A',
        orderIndex: 0,
        description: prompt,
        coverageRole: 'master',
        shotSize: 'MS',
        cameraAngle: 'eye_level',
        cameraAzimuthDeg: 90,
        cameraZoneSide: 'A',
        cameraMovement: 'static',
        lensSpec: '35mm f/2.8',
        durationSec: payload.duration,
        seedanceTaskMode: taskMode,
        continuity: {
          framePositions: [],
          startState: '',
          endState: 'Subject holds steady in final frame.',
          wardrobeStateMap: {},
        },
        multimodalRefs: refs,
        timedBeats: [],
        compiledPrompt: prompt,
        apiPayload: payload,
        lintResults: [],
        takes: [],
      };

  const lint = lintSeedanceShot(syntheticShot, {
    profile,
    visualBible: ctx.visualBible,
    audioMode: ctx.audioMode,
  });

  const sourceVideoDuration = refs.find(
    (r) => r.apiRole === 'reference_video' && r.mediaMeta?.durationSec !== undefined
  )?.mediaMeta?.durationSec;
  const estimatedOutputSeconds =
    payload.duration > 0 ? payload.duration : (sourceVideoDuration ?? 5);

  const cost = estimateShotTokenCost(
    {
      resolution: payload.resolution,
      aspectRatio: payload.ratio,
      outputSeconds: estimatedOutputSeconds,
      multimodalRefs: refs,
      generateAudio: payload.generate_audio,
    },
    profile,
    ctx.pricingTable ?? DEFAULT_MODELARK_PRICING
  );

  const realFaceReport = auditRealFaceCompliance(refs, profile, ctx.visualBible);

  return { payload, lint, cost, realFaceReport };
}

function pickDefaultResolution(
  profile: EffectiveModelCapabilityProfile,
  requested?: Resolution
): Resolution {
  if (requested !== undefined) return requested;
  if (profile.resolutions.includes('1080p')) return '1080p';
  const order: Resolution[] = ['4k', '1080p', '720p', '480p'];
  return (
    order.find((r) => profile.resolutions.includes(r)) ??
    profile.resolutions[profile.resolutions.length - 1] ??
    '720p'
  );
}

function pickOutputFormat(
  profile: EffectiveModelCapabilityProfile,
  requested?: SeedanceOutputFormat,
  preferEditExtend = false
): SeedanceOutputFormat {
  if (requested && profile.outputFormats.includes(requested)) return requested;
  if (preferEditExtend && profile.outputFormats.includes(profile.preferredEditExtendFormat)) {
    return profile.preferredEditExtendFormat;
  }
  return profile.outputFormats.includes('mp4') ? 'mp4' : profile.outputFormats[0] ?? 'mp4';
}

// 1. T2V Task
export function buildT2VTask(
  params: {
    prompt: string;
    ratio?: AspectRatio;
    duration?: number;
    resolution?: Resolution;
    generateAudio?: boolean;
    returnLastFrame?: boolean;
    outputFormat?: SeedanceOutputFormat;
  },
  ctx: TaskBuilderContext = {}
): BuiltSeedanceTask {
  const profile = getProfileFromContext(ctx);
  const payload: SeedanceArkTaskPayload = {
    model: profile.effectiveModelId,
    content: [{ type: 'text', text: params.prompt }],
    ratio: params.ratio ?? ctx.globalStyle?.aspectRatio ?? '16:9',
    duration: params.duration ?? 5,
    resolution: params.resolution ?? ctx.globalStyle?.resolution ?? '720p',
    output_format: pickOutputFormat(profile, params.outputFormat),
    generate_audio: params.generateAudio ?? ctx.audioMode !== 'silent_for_daw',
    ...(params.returnLastFrame !== undefined ? { return_last_frame: params.returnLastFrame } : {}),
    ...(ctx.watermark !== undefined ? { watermark: ctx.watermark } : {}),
    ...(profile.supportsSeed && ctx.seed !== undefined ? { seed: ctx.seed } : {}),
  };
  return finalizeTask(payload, 't2v', [], params.prompt, profile, ctx);
}

// 2. First-Frame I2V Task
export function buildFirstFrameI2VTask(
  params: {
    prompt: string;
    firstFrame: MultimodalRefSlot;
    ratio?: AspectRatio;
    duration?: number;
    resolution?: Resolution;
    generateAudio?: boolean;
    returnLastFrame?: boolean;
    outputFormat?: SeedanceOutputFormat;
  },
  ctx: TaskBuilderContext = {}
): BuiltSeedanceTask {
  const profile = getProfileFromContext(ctx);
  const ref: MultimodalRefSlot = {
    ...deepClone(params.firstFrame),
    apiRole: 'first_frame',
    slotTag: '@Image 1',
  };
  const { refs } = resolveCompliantRefs([ref], profile, ctx.visualBible);
  const ratio: AspectRatio = profile.supportsLockedUnlockedModes
    ? 'adaptive'
    : (params.ratio ?? ctx.globalStyle?.aspectRatio ?? '16:9');

  const payload: SeedanceArkTaskPayload = {
    model: profile.effectiveModelId,
    content: refsToArkContent(params.prompt, refs),
    ratio,
    duration: params.duration ?? 5,
    resolution: params.resolution ?? '720p',
    output_format: pickOutputFormat(profile, params.outputFormat),
    generate_audio: params.generateAudio ?? ctx.audioMode !== 'silent_for_daw',
    ...(params.returnLastFrame !== undefined ? { return_last_frame: params.returnLastFrame } : {}),
    ...(ctx.watermark !== undefined ? { watermark: ctx.watermark } : {}),
    ...(profile.supportsSeed && ctx.seed !== undefined ? { seed: ctx.seed } : {}),
  };
  return finalizeTask(payload, 'first_frame_i2v', refs, params.prompt, profile, ctx);
}

// 3. First + Last Frame I2V Task
export function buildFirstLastFrameI2VTask(
  params: {
    prompt: string;
    firstFrame: MultimodalRefSlot;
    lastFrame: MultimodalRefSlot;
    ratio?: AspectRatio;
    duration?: number;
    resolution?: Resolution;
    generateAudio?: boolean;
    returnLastFrame?: boolean;
    outputFormat?: SeedanceOutputFormat;
  },
  ctx: TaskBuilderContext = {}
): BuiltSeedanceTask {
  const profile = getProfileFromContext(ctx);
  const rawRefs: MultimodalRefSlot[] = [
    { ...deepClone(params.firstFrame), apiRole: 'first_frame', slotTag: '@Image 1' },
    { ...deepClone(params.lastFrame), apiRole: 'last_frame', slotTag: '@Image 2' },
  ];
  const { refs } = resolveCompliantRefs(rawRefs, profile, ctx.visualBible);
  const ratio: AspectRatio = profile.supportsLockedUnlockedModes
    ? 'adaptive'
    : (params.ratio ?? ctx.globalStyle?.aspectRatio ?? '16:9');

  const payload: SeedanceArkTaskPayload = {
    model: profile.effectiveModelId,
    content: refsToArkContent(params.prompt, refs),
    ratio,
    duration: params.duration ?? 5,
    resolution: params.resolution ?? '720p',
    output_format: pickOutputFormat(profile, params.outputFormat),
    generate_audio: params.generateAudio ?? ctx.audioMode !== 'silent_for_daw',
    ...(params.returnLastFrame !== undefined ? { return_last_frame: params.returnLastFrame } : {}),
    ...(ctx.watermark !== undefined ? { watermark: ctx.watermark } : {}),
    ...(profile.supportsSeed && ctx.seed !== undefined ? { seed: ctx.seed } : {}),
  };
  return finalizeTask(payload, 'first_last_frame_i2v', refs, params.prompt, profile, ctx);
}

// 4. Omni-Reference R2V Task
export function buildOmniReferenceTask(
  params: {
    prompt: string;
    references: MultimodalRefSlot[];
    ratio?: AspectRatio;
    duration?: number;
    resolution?: Resolution;
    generateAudio?: boolean;
    returnLastFrame?: boolean;
    outputFormat?: SeedanceOutputFormat;
  },
  ctx: TaskBuilderContext = {}
): BuiltSeedanceTask {
  const profile = getProfileFromContext(ctx);
  const { refs } = resolveCompliantRefs(params.references, profile, ctx.visualBible);

  const payload: SeedanceArkTaskPayload = {
    model: profile.effectiveModelId,
    content: refsToArkContent(params.prompt, refs),
    ratio: params.ratio ?? ctx.globalStyle?.aspectRatio ?? '16:9',
    duration: params.duration ?? 6,
    resolution: pickDefaultResolution(profile, params.resolution),
    output_format: pickOutputFormat(profile, params.outputFormat),
    generate_audio: params.generateAudio ?? ctx.audioMode !== 'silent_for_daw',
    ...(profile.family === '2.5' ? { omni_reference_task_type: 'auto' as const } : {}),
    ...(params.returnLastFrame !== undefined ? { return_last_frame: params.returnLastFrame } : {}),
    ...(ctx.watermark !== undefined ? { watermark: ctx.watermark } : {}),
    ...(profile.supportsSeed && ctx.seed !== undefined ? { seed: ctx.seed } : {}),
  };
  return finalizeTask(payload, 'omni_r2v', refs, params.prompt, profile, ctx);
}

// 5a. Draft Mode Stage 1 (480p — 2.5 Standard ONLY)
export function buildDraftTask(
  params: {
    prompt: string;
    references?: MultimodalRefSlot[];
    ratio?: AspectRatio;
    duration?: number;
    generateAudio?: boolean;
    taskMode?: SeedanceTaskMode;
  },
  ctx: TaskBuilderContext = {}
): BuiltSeedanceTask {
  const profile = getProfileFromContext(ctx);
  if (!profile.supportsDraftMode) {
    throw new SeedanceUnsupportedFeatureError(
      'draft_mode',
      profile.canonicalModelId,
      `Draft Mode is exclusive to Seedance 2.5 Standard; ${profile.displayName} (${profile.canonicalModelId}) rejects draft: true with HTTP 400.`
    );
  }
  const refs = params.references
    ? resolveCompliantRefs(params.references, profile, ctx.visualBible).refs
    : [];
  const taskMode = params.taskMode ?? (refs.length > 0 ? 'omni_r2v' : 't2v');

  const payload: SeedanceArkTaskPayload = {
    model: profile.effectiveModelId,
    content: refsToArkContent(params.prompt, refs),
    ratio: params.ratio ?? ctx.globalStyle?.aspectRatio ?? '16:9',
    duration: params.duration ?? 6,
    resolution: '480p',
    output_format: 'mp4',
    generate_audio: params.generateAudio ?? ctx.audioMode !== 'silent_for_daw',
    draft: true,
    ...(taskMode === 'omni_r2v' ? { omni_reference_task_type: 'auto' as const } : {}),
  };
  return finalizeTask(payload, taskMode, refs, params.prompt, profile, ctx);
}

// 5b. Draft Mode Stage 2 Upgrade (draft_task_id -> 720p/1080p — 2.5 Standard ONLY)
export function buildDraftUpgradeTask(
  params: {
    draftTaskId: string;
    prompt: string;
    targetResolution: '720p' | '1080p';
    ratio?: AspectRatio;
    duration?: number;
    outputFormat?: SeedanceOutputFormat;
    generateAudio?: boolean;
  },
  ctx: TaskBuilderContext = {}
): BuiltSeedanceTask {
  const profile = getProfileFromContext(ctx);
  if (!profile.supportsDraftMode) {
    throw new SeedanceUnsupportedFeatureError(
      'draft_mode_upgrade',
      profile.canonicalModelId,
      `Draft upgrade via draft_task_id is exclusive to Seedance 2.5 Standard; unsupported on ${profile.displayName}.`
    );
  }

  const payload: SeedanceArkTaskPayload = {
    model: profile.effectiveModelId,
    content: [{ type: 'text', text: params.prompt }],
    ratio: params.ratio ?? '16:9',
    duration: params.duration ?? 6,
    resolution: params.targetResolution,
    output_format: pickOutputFormat(profile, params.outputFormat),
    generate_audio: params.generateAudio ?? ctx.audioMode !== 'silent_for_daw',
    draft: false,
    draft_task_id: params.draftTaskId,
  };
  return finalizeTask(payload, 't2v', [], params.prompt, profile, ctx);
}

// 6. Surgical Video & Audio Instruction Edit (F7 — 2.5)
export function buildSurgicalEditTask(
  params: {
    sourceVideo: MultimodalRefSlot;
    editDomain: 'video' | 'audio' | 'both';
    operation: 'add' | 'modify' | 'remove';
    instruction: string;
    audioTarget?: 'vocals' | 'music' | 'sfx';
    windowSec?: { startSec: number; endSec: number };
    additionalRefs?: MultimodalRefSlot[];
    resolution?: Resolution;
    outputFormat?: SeedanceOutputFormat;
    generateAudio?: boolean;
  },
  ctx: TaskBuilderContext = {}
): BuiltSeedanceTask {
  const profile = getProfileFromContext(ctx);
  if (!profile.supportsVideoInstructionEdit) {
    throw new SeedanceUnsupportedFeatureError(
      'surgical_edit',
      profile.canonicalModelId,
      `Surgical video/audio editing requires Seedance 2.5; unsupported on ${profile.displayName}.`
    );
  }

  const videoRef: MultimodalRefSlot = {
    ...deepClone(params.sourceVideo),
    apiRole: 'reference_video',
    sourceType: 'edit_source',
    slotTag: '@Video 1',
  };
  const extra = (params.additionalRefs ?? []).map((r) => deepClone(r));
  const { refs } = resolveCompliantRefs([videoRef, ...extra], profile, ctx.visualBible);

  const windowPrefix = params.windowSec
    ? `[${Math.round(params.windowSec.startSec)}-${Math.round(params.windowSec.endSec)}s] `
    : '';
  const verb =
    params.operation.charAt(0).toUpperCase() + params.operation.slice(1);
  const targetDesc =
    params.editDomain === 'audio'
      ? `@Video 1 ${params.audioTarget ?? 'audio'}`
      : params.editDomain === 'both'
        ? `@Video 1 video and ${params.audioTarget ?? 'audio'}`
        : '@Video 1';

  const prompt = `${windowPrefix}${verb} ${targetDesc}: ${params.instruction.trim()}`;
  const taskMode: SeedanceTaskMode =
    params.editDomain === 'audio' ? 'edit_audio' : 'edit_video';

  const payload: SeedanceArkTaskPayload = {
    model: profile.effectiveModelId,
    content: refsToArkContent(prompt, refs),
    ratio: 'adaptive',
    duration: -1,
    resolution: pickDefaultResolution(profile, params.resolution),
    output_format: pickOutputFormat(profile, params.outputFormat, true),
    generate_audio: params.generateAudio ?? true,
  };
  return finalizeTask(payload, taskMode, refs, prompt, profile, ctx);
}

// 7. Forward & Backward Video Extension (F7 — 2.5)
export function buildVideoExtensionTask(
  params: {
    sourceVideo: MultimodalRefSlot;
    direction: 'forward' | 'backward';
    extensionSec: number;
    instruction: string;
    roundIndex?: number;
    additionalRefs?: MultimodalRefSlot[];
    resolution?: Resolution;
    outputFormat?: SeedanceOutputFormat;
    generateAudio?: boolean;
  },
  ctx: TaskBuilderContext = {}
): BuiltSeedanceTask {
  const profile = getProfileFromContext(ctx);
  if (!profile.supportsNativeExtension) {
    throw new SeedanceUnsupportedFeatureError(
      'video_extension',
      profile.canonicalModelId,
      `Native forward/backward video extension requires Seedance 2.5; unsupported on ${profile.displayName}.`
    );
  }

  const videoRef: MultimodalRefSlot = {
    ...deepClone(params.sourceVideo),
    apiRole: 'reference_video',
    slotTag: '@Video 1',
  };
  const { refs } = resolveCompliantRefs(
    [videoRef, ...(params.additionalRefs ?? [])],
    profile,
    ctx.visualBible
  );

  const dirClause =
    params.direction === 'forward'
      ? 'Extend forward from @Video 1:'
      : 'Extend backward before @Video 1:';
  const prompt = `${dirClause} ${params.instruction.trim()}`;
  const taskMode: SeedanceTaskMode =
    params.direction === 'forward' ? 'extend_forward' : 'extend_backward';

  const payload: SeedanceArkTaskPayload = {
    model: profile.effectiveModelId,
    content: refsToArkContent(prompt, refs),
    ratio: 'adaptive',
    duration: Math.round(params.extensionSec),
    resolution: pickDefaultResolution(profile, params.resolution),
    output_format: pickOutputFormat(profile, params.outputFormat, true),
    generate_audio: params.generateAudio ?? ctx.audioMode !== 'silent_for_daw',
  };
  return finalizeTask(payload, taskMode, refs, prompt, profile, ctx);
}

// 8. Seamless In-Between Video Transition (F7 — 2.5)
export function buildSeamlessTransitionTask(
  params: {
    outgoingVideo: MultimodalRefSlot;
    incomingVideo: MultimodalRefSlot;
    transitionDurationSec: number;
    instruction: string;
    resolution?: Resolution;
    outputFormat?: SeedanceOutputFormat;
    generateAudio?: boolean;
  },
  ctx: TaskBuilderContext = {}
): BuiltSeedanceTask {
  const profile = getProfileFromContext(ctx);
  if (!profile.supportsSeamlessTransition) {
    throw new SeedanceUnsupportedFeatureError(
      'seamless_transition',
      profile.canonicalModelId,
      `Seamless in-between video transitions require Seedance 2.5; unsupported on ${profile.displayName}.`
    );
  }

  const refs: MultimodalRefSlot[] = [
    { ...deepClone(params.outgoingVideo), apiRole: 'reference_video', slotTag: '@Video 1' },
    { ...deepClone(params.incomingVideo), apiRole: 'reference_video', slotTag: '@Video 2' },
  ];
  const prompt = `Generate a seamless in-between transition bridging the end of @Video 1 smoothly into the opening frame of @Video 2: ${params.instruction.trim()}`;

  const payload: SeedanceArkTaskPayload = {
    model: profile.effectiveModelId,
    content: refsToArkContent(prompt, refs),
    ratio: 'adaptive',
    duration: Math.round(params.transitionDurationSec),
    resolution: pickDefaultResolution(profile, params.resolution),
    output_format: pickOutputFormat(profile, params.outputFormat, true),
    generate_audio: params.generateAudio ?? ctx.audioMode !== 'silent_for_daw',
  };
  return finalizeTask(payload, 'seamless_transition', refs, prompt, profile, ctx);
}

// 9. 3D White-Model / Clay Pre-Vis Render (F8 — 2.5)
export function buildWhiteModelRenderTask(
  params: {
    whiteModelVideo: MultimodalRefSlot;
    materialImageRefs: MultimodalRefSlot[];
    instruction: string;
    tagStyle?: 'en' | 'zh';
    ratio?: AspectRatio;
    duration?: number;
    resolution?: Resolution;
    generateAudio?: boolean;
  },
  ctx: TaskBuilderContext = {}
): BuiltSeedanceTask {
  const profile = getProfileFromContext(ctx);
  if (!profile.supportsWhiteModelRender) {
    throw new SeedanceUnsupportedFeatureError(
      'white_model_render',
      profile.canonicalModelId,
      `3D White-Model rendering requires Seedance 2.5; unsupported on ${profile.displayName}.`
    );
  }

  const tagStyle = params.tagStyle ?? 'en';
  const wmTag = tagStyle === 'zh' ? '@白模1' : '@WhiteModel 1';
  const wmRef: MultimodalRefSlot = {
    ...deepClone(params.whiteModelVideo),
    apiRole: 'reference_video',
    sourceType: 'white_model',
    slotTag: wmTag,
  };
  const matRefs = params.materialImageRefs.map((r, i) => ({
    ...deepClone(r),
    apiRole: 'reference_image' as const,
    slotTag: `@Image ${i + 1}`,
  }));

  const { refs } = resolveCompliantRefs([wmRef, ...matRefs], profile, ctx.visualBible);
  const matTagList = matRefs.map((m) => m.slotTag).join(', ');
  const prompt = `Render 3D greybox geometry, blocking, and camera trajectory from ${wmTag}${matTagList ? ` applying materials, textures, and lighting from ${matTagList}` : ''}: ${params.instruction.trim()}`;

  const payload: SeedanceArkTaskPayload = {
    model: profile.effectiveModelId,
    content: refsToArkContent(prompt, refs),
    ratio: params.ratio ?? ctx.globalStyle?.aspectRatio ?? '16:9',
    duration: params.duration ?? Math.round(wmRef.mediaMeta?.durationSec ?? 6),
    resolution: pickDefaultResolution(profile, params.resolution),
    output_format: pickOutputFormat(profile, undefined),
    generate_audio: params.generateAudio ?? ctx.audioMode !== 'silent_for_daw',
    omni_reference_task_type: 'auto',
  };
  return finalizeTask(payload, 'white_model_render', refs, prompt, profile, ctx);
}

// 10. Green-Screen Physics Rendering (F8 — 2.5)
export function buildGreenScreenPhysicsTask(
  params: {
    greenScreenVideo: MultimodalRefSlot;
    environmentImageRefs: MultimodalRefSlot[];
    instruction: string;
    ratio?: AspectRatio;
    duration?: number;
    resolution?: Resolution;
    generateAudio?: boolean;
  },
  ctx: TaskBuilderContext = {}
): BuiltSeedanceTask {
  const profile = getProfileFromContext(ctx);
  if (!profile.supportsGreenScreenPhysics) {
    throw new SeedanceUnsupportedFeatureError(
      'green_screen_render',
      profile.canonicalModelId,
      `Green-Screen physics relighting requires Seedance 2.5; unsupported on ${profile.displayName}.`
    );
  }

  const gsRef: MultimodalRefSlot = {
    ...deepClone(params.greenScreenVideo),
    apiRole: 'reference_video',
    sourceType: 'green_screen',
    slotTag: '@Video 1',
  };
  const envRefs = params.environmentImageRefs.map((r, i) => ({
    ...deepClone(r),
    apiRole: 'reference_image' as const,
    slotTag: `@Image ${i + 1}`,
  }));

  const { refs } = resolveCompliantRefs([gsRef, ...envRefs], profile, ctx.visualBible);
  const envTagList = envRefs.map((e) => e.slotTag).join(', ');
  const prompt = `Extract actor performance from green-screen clip @Video 1${envTagList ? ` into the environment of ${envTagList}` : ''}, naturally relighting skin, hair, cloth dynamics, and shadow interaction to match scene physics: ${params.instruction.trim()}`;

  const payload: SeedanceArkTaskPayload = {
    model: profile.effectiveModelId,
    content: refsToArkContent(prompt, refs),
    ratio: params.ratio ?? ctx.globalStyle?.aspectRatio ?? '16:9',
    duration: params.duration ?? Math.round(gsRef.mediaMeta?.durationSec ?? 6),
    resolution: pickDefaultResolution(profile, params.resolution),
    output_format: pickOutputFormat(profile, undefined),
    generate_audio: params.generateAudio ?? ctx.audioMode !== 'silent_for_daw',
    omni_reference_task_type: 'auto',
  };
  return finalizeTask(payload, 'green_screen_render', refs, prompt, profile, ctx);
}

/**
 * Lossless mapper between @seedance/core Shot.seedanceTaskMode and @seedance/media MediaGenerationRequest.taskMode.
 */
export function mapSeedanceTaskModeToMediaTaskMode(mode: SeedanceTaskMode): {
  taskMode: MediaTaskMode;
  providerOptions: Record<string, unknown>;
} {
  switch (mode) {
    case 't2v':
      return { taskMode: 't2v', providerOptions: {} };
    case 'first_frame_i2v':
      return { taskMode: 'i2v', providerOptions: {} };
    case 'first_last_frame_i2v':
      return { taskMode: 'first_last_frame', providerOptions: {} };
    case 'omni_r2v':
      return { taskMode: 'omni_reference', providerOptions: {} };
    case 'white_model_render':
      return {
        taskMode: 'omni_reference',
        providerOptions: { seedanceSubMode: 'white_model_render' },
      };
    case 'green_screen_render':
      return {
        taskMode: 'omni_reference',
        providerOptions: { seedanceSubMode: 'green_screen_render' },
      };
    case 'edit_video':
      return { taskMode: 'video_edit', providerOptions: { editDomain: 'video' } };
    case 'edit_audio':
      return { taskMode: 'video_edit', providerOptions: { editDomain: 'audio' } };
    case 'extend_forward':
      return { taskMode: 'video_extend', providerOptions: { extendDirection: 'forward' } };
    case 'extend_backward':
      return { taskMode: 'video_extend', providerOptions: { extendDirection: 'backward' } };
    case 'seamless_transition':
      return {
        taskMode: 'video_extend',
        providerOptions: { seedanceSubMode: 'seamless_transition' },
      };
  }
}

/**
 * High-level bridge building a complete SeedanceArkTaskPayload + MediaGenerationRequest directly from a Shot.
 */
export function buildSeedanceTaskFromShot(
  shot: Shot,
  ctx: TaskBuilderContext = {}
): BuiltSeedanceTask & { mediaRequest: MediaGenerationRequest } {
  const profile =
    ctx.profile ??
    resolveEffectiveProfile(
      shot.modelProfileOverride ?? ctx.modelIdOrAlias ?? 'seedance-2.5',
      ctx.providerId ?? 'byteplus-modelark'
    );
  const audioMode = shot.audioModeOverride ?? ctx.audioMode ?? ctx.globalStyle?.audioMode ?? 'native_full';

  const compiled = compileSeedancePrompt(shot, {
    profile,
    audioMode,
    visualBible: ctx.visualBible,
    scene: ctx.scene,
    globalStyle: ctx.globalStyle,
    omniFirstFrameSlotTag: shot.omniFirstFrameSlotTag,
    watermark: ctx.watermark,
  });

  const { refs } = resolveCompliantRefs(compiled.orderedMediaRefs, profile, ctx.visualBible);
  const isLocked =
    profile.supportsLockedUnlockedModes &&
    (shot.seedanceTaskMode === 'first_frame_i2v' ||
      shot.seedanceTaskMode === 'first_last_frame_i2v' ||
      shot.seedanceTaskMode === 'edit_video' ||
      shot.seedanceTaskMode === 'edit_audio' ||
      shot.seedanceTaskMode === 'extend_forward' ||
      shot.seedanceTaskMode === 'extend_backward' ||
      shot.seedanceTaskMode === 'seamless_transition');

  const isEdit =
    shot.seedanceTaskMode === 'edit_video' || shot.seedanceTaskMode === 'edit_audio';

  const ratio: AspectRatio = isLocked
    ? 'adaptive'
    : (shot.apiPayload?.ratio ?? ctx.globalStyle?.aspectRatio ?? '16:9');
  const duration = isEdit ? -1 : shot.durationSec;
  const resolution: Resolution = shot.draftMode
    ? '480p'
    : pickDefaultResolution(
        profile,
        shot.apiPayload?.resolution ?? ctx.globalStyle?.resolution
      );

  const payload: SeedanceArkTaskPayload = {
    model: profile.effectiveModelId,
    content: refsToArkContent(compiled.compiledPrompt, refs),
    ratio,
    duration,
    resolution,
    output_format: pickOutputFormat(
      profile,
      shot.outputContainer ?? shot.apiPayload?.output_format,
      isEdit ||
        shot.seedanceTaskMode === 'extend_forward' ||
        shot.seedanceTaskMode === 'extend_backward' ||
        shot.seedanceTaskMode === 'seamless_transition'
    ),
    generate_audio: compiled.generateAudioRecommended,
    ...(shot.continuity.returnLastFrame !== undefined
      ? { return_last_frame: shot.continuity.returnLastFrame }
      : {}),
    ...(shot.draftMode ? { draft: true } : {}),
    ...(shot.draftTaskId ? { draft_task_id: shot.draftTaskId } : {}),
    ...(profile.family === '2.5' &&
    (shot.seedanceTaskMode === 'omni_r2v' ||
      shot.seedanceTaskMode === 'white_model_render' ||
      shot.seedanceTaskMode === 'green_screen_render')
      ? { omni_reference_task_type: 'auto' as const }
      : {}),
    ...(ctx.watermark !== undefined ? { watermark: ctx.watermark } : {}),
    ...(profile.supportsSeed && ctx.seed !== undefined ? { seed: ctx.seed } : {}),
  };

  const built = finalizeTask(
    payload,
    shot.seedanceTaskMode,
    refs,
    compiled.compiledPrompt,
    profile,
    ctx,
    shot
  );

  const mapped = mapSeedanceTaskModeToMediaTaskMode(shot.seedanceTaskMode);
  const mediaRequest: MediaGenerationRequest = {
    shotId: shot.shotId,
    kind: 'video',
    providerId: 'seedance-ark',
    modelId: profile.effectiveModelId,
    prompt: compiled.compiledPrompt,
    aspectRatio: payload.ratio,
    resolution: payload.resolution,
    durationSec: payload.duration,
    fps: 24,
    generateAudio: payload.generate_audio,
    returnLastFrame: payload.return_last_frame,
    draft: payload.draft,
    draftTaskId: payload.draft_task_id,
    outputFormat: payload.output_format,
    taskMode: mapped.taskMode,
    references: refs.map((r) => ({
      role: r.sourceType === 'white_model' ? 'white_model' : r.apiRole,
      url: r.uri,
      assetId: r.assetId,
      label: r.slotTag,
      durationSec: r.mediaMeta?.durationSec,
    })),
    providerOptions: mapped.providerOptions,
  };

  return { ...built, mediaRequest };
}
