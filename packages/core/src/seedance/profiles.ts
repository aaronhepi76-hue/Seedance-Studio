import type {
  EffectiveModelCapabilityProfile,
  ModelCapabilityProfile,
  OfficialSeedanceModelId,
  ProviderProfileOverride,
  Resolution,
  SeedanceMediaLimits,
  SeedanceOutputFormat,
} from '../schemas/index.js';
import {
  ModelCapabilityProfileSchema,
} from '../schemas/index.js';
import { deepClone } from '../utils/id.js';

export class UnknownModelProfileError extends Error {
  public readonly requestedModel: string;
  public readonly supportedModelIds: string[];
  public readonly supportedAliases: string[];

  constructor(requestedModel: string, supportedModelIds: string[], supportedAliases: string[]) {
    super(
      `Unknown Seedance model profile "${requestedModel}". Supported canonical IDs: [${supportedModelIds.join(', ')}]; aliases: [${supportedAliases.join(', ')}].`
    );
    this.name = 'UnknownModelProfileError';
    this.requestedModel = requestedModel;
    this.supportedModelIds = supportedModelIds;
    this.supportedAliases = supportedAliases;
  }
}

function makeMediaLimits(family: '2.0' | '2.5'): SeedanceMediaLimits {
  const maxClip = family === '2.5' ? 30 : 15;
  return {
    image: {
      formats: ['jpeg', 'jpg', 'png', 'webp', 'bmp', 'tiff', 'gif', 'heic', 'heif'],
      maxBytesExclusive: 30 * 1024 * 1024,
      minSidePx: 300,
      maxSidePx: 6000,
      minAspectRatio: 0.4,
      maxAspectRatio: 2.5,
    },
    video: {
      formats: ['mp4', 'mov'],
      maxBytesInclusive: 200 * 1024 * 1024,
      minSidePx: 300,
      maxSidePx: 6000,
      minTotalPixels: 407_696,
      maxTotalPixels: 8_295_044,
      minAspectRatio: 0.4,
      maxAspectRatio: 2.5,
      minFps: 24,
      maxFps: 60,
      minClipSec: 2,
      maxClipSec: maxClip,
      maxTotalSec: maxClip,
      editMinClipSec: 4,
      editMaxClipSec: 30,
    },
    audio: {
      formats: ['wav', 'mp3'],
      maxBytesInclusive: 15 * 1024 * 1024,
      minClipSec: 2,
      maxClipSec: maxClip,
      maxTotalSec: maxClip,
    },
    maxJsonPayloadBytes: 64 * 1024 * 1024,
  };
}

export const OFFICIAL_SEEDANCE_PROFILES: Readonly<
  Record<OfficialSeedanceModelId, ModelCapabilityProfile>
> = {
  'dreamina-seedance-2-0-260128': {
    id: 'dreamina-seedance-2-0-260128',
    shortAlias: 'seedance-2.0',
    displayName: 'Seedance 2.0 Standard',
    family: '2.0',
    tier: 'standard',
    durationSec: { min: 4, max: 15, supportsAuto: true, defaultValue: -1, recommendedMaxSec: 15 },
    resolutions: ['480p', '720p', '1080p', '4k'],
    native4k: true,
    upscaledResolutions: [],
    bitDepthByResolution: { '480p': 8, '720p': 8, '1080p': 8, '4k': 10 },
    fps: 24,
    adjustableFps: false,
    aspectRatios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16', 'adaptive'],
    outputFormats: ['mp4'],
    preferredEditExtendFormat: 'mp4',
    maxReferences: { total: 15, images: 9, videos: 3, audios: 3 },
    supportsNativeAudio: true,
    supportsAudioOnlyRef: false,
    supportsFirstLastFrame: true,
    supportsReturnLastFrame: true,
    supportsDraftMode: false,
    supportsLockedUnlockedModes: false,
    supportsVideoInstructionEdit: false,
    supportsAudioEdit: false,
    supportsNativeExtension: false,
    supportsSeamlessTransition: false,
    supportsWhiteModelRender: false,
    supportsGreenScreenPhysics: false,
    supportsOfficialAudioSubNegatives: false,
    supportsDedicatedNegativePromptField: false,
    supportsSeed: false,
    supportsNumericDurationOnly: false,
    enforcesRealFaceAssetLibrary: true,
    forbidsMixingFramingAndReferenceRoles: true,
    maxPromptChars: 10000,
    uiSoftPromptChars: 4000,
    promptTimelineFormat: 'shot_markers',
    mediaLimits: makeMediaLimits('2.0'),
    rpmLimits: { non4kEnterprise: 600, non4kIndividual: 180, fourK: 15 },
  },
  'dreamina-seedance-2-0-fast-260128': {
    id: 'dreamina-seedance-2-0-fast-260128',
    shortAlias: 'seedance-2.0-fast',
    displayName: 'Seedance 2.0 Fast',
    family: '2.0',
    tier: 'fast',
    durationSec: { min: 4, max: 15, supportsAuto: true, defaultValue: -1, recommendedMaxSec: 15 },
    resolutions: ['480p', '720p'],
    native4k: false,
    upscaledResolutions: [],
    bitDepthByResolution: { '480p': 8, '720p': 8 },
    fps: 24,
    adjustableFps: false,
    aspectRatios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16', 'adaptive'],
    outputFormats: ['mp4'],
    preferredEditExtendFormat: 'mp4',
    maxReferences: { total: 15, images: 9, videos: 3, audios: 3 },
    supportsNativeAudio: true,
    supportsAudioOnlyRef: false,
    supportsFirstLastFrame: true,
    supportsReturnLastFrame: true,
    supportsDraftMode: false,
    supportsLockedUnlockedModes: false,
    supportsVideoInstructionEdit: false,
    supportsAudioEdit: false,
    supportsNativeExtension: false,
    supportsSeamlessTransition: false,
    supportsWhiteModelRender: false,
    supportsGreenScreenPhysics: false,
    supportsOfficialAudioSubNegatives: false,
    supportsDedicatedNegativePromptField: false,
    supportsSeed: false,
    supportsNumericDurationOnly: false,
    enforcesRealFaceAssetLibrary: true,
    forbidsMixingFramingAndReferenceRoles: true,
    maxPromptChars: 10000,
    uiSoftPromptChars: 4000,
    promptTimelineFormat: 'shot_markers',
    mediaLimits: makeMediaLimits('2.0'),
    rpmLimits: { tiered: true },
  },
  'dreamina-seedance-2-0-mini-260615': {
    id: 'dreamina-seedance-2-0-mini-260615',
    shortAlias: 'seedance-2.0-mini',
    displayName: 'Seedance 2.0 Mini',
    family: '2.0',
    tier: 'mini',
    durationSec: { min: 4, max: 15, supportsAuto: true, defaultValue: -1, recommendedMaxSec: 15 },
    resolutions: ['480p', '720p'],
    native4k: false,
    upscaledResolutions: [],
    bitDepthByResolution: { '480p': 8, '720p': 8 },
    fps: 24,
    adjustableFps: false,
    aspectRatios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16', 'adaptive'],
    outputFormats: ['mp4'],
    preferredEditExtendFormat: 'mp4',
    maxReferences: { total: 15, images: 9, videos: 3, audios: 3 },
    supportsNativeAudio: true,
    supportsAudioOnlyRef: false,
    supportsFirstLastFrame: true,
    supportsReturnLastFrame: true,
    supportsDraftMode: false,
    supportsLockedUnlockedModes: false,
    supportsVideoInstructionEdit: false,
    supportsAudioEdit: false,
    supportsNativeExtension: false,
    supportsSeamlessTransition: false,
    supportsWhiteModelRender: false,
    supportsGreenScreenPhysics: false,
    supportsOfficialAudioSubNegatives: false,
    supportsDedicatedNegativePromptField: false,
    supportsSeed: false,
    supportsNumericDurationOnly: false,
    enforcesRealFaceAssetLibrary: true,
    forbidsMixingFramingAndReferenceRoles: true,
    maxPromptChars: 10000,
    uiSoftPromptChars: 4000,
    promptTimelineFormat: 'shot_markers',
    mediaLimits: makeMediaLimits('2.0'),
    rpmLimits: { tiered: true },
  },
  'dreamina-seedance-2-5-260628': {
    id: 'dreamina-seedance-2-5-260628',
    shortAlias: 'seedance-2.5',
    displayName: 'Seedance 2.5 Standard',
    family: '2.5',
    tier: 'standard',
    durationSec: { min: 4, max: 30, supportsAuto: true, defaultValue: -1, recommendedMaxSec: 15 },
    resolutions: ['480p', '720p', '1080p'],
    native4k: false,
    upscaledResolutions: [],
    bitDepthByResolution: { '480p': 8, '720p': 8, '1080p': 8 },
    fps: 24,
    adjustableFps: false,
    aspectRatios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16', '9:21', 'adaptive'],
    outputFormats: ['mp4', 'mov'],
    preferredEditExtendFormat: 'mov',
    maxReferences: { total: 50, images: 30, videos: 10, audios: 10 },
    supportsNativeAudio: true,
    supportsAudioOnlyRef: true,
    supportsFirstLastFrame: true,
    supportsReturnLastFrame: true,
    supportsDraftMode: true,
    supportsLockedUnlockedModes: true,
    supportsVideoInstructionEdit: true,
    supportsAudioEdit: true,
    supportsNativeExtension: true,
    supportsSeamlessTransition: true,
    supportsWhiteModelRender: true,
    supportsGreenScreenPhysics: true,
    supportsOfficialAudioSubNegatives: true,
    supportsDedicatedNegativePromptField: false,
    supportsSeed: false,
    supportsNumericDurationOnly: false,
    enforcesRealFaceAssetLibrary: true,
    forbidsMixingFramingAndReferenceRoles: true,
    maxPromptChars: 10000,
    uiSoftPromptChars: 4000,
    promptTimelineFormat: 'timecoded_beats',
    mediaLimits: makeMediaLimits('2.5'),
    rpmLimits: { tiered: true },
  },
  'dreamina-seedance-2-5-flash-261115': {
    id: 'dreamina-seedance-2-5-flash-261115',
    shortAlias: 'seedance-2.5-flash',
    displayName: 'Seedance 2.5 Flash',
    family: '2.5',
    tier: 'flash',
    durationSec: { min: 4, max: 30, supportsAuto: true, defaultValue: -1, recommendedMaxSec: 15 },
    resolutions: ['480p', '720p'],
    native4k: false,
    upscaledResolutions: [],
    bitDepthByResolution: { '480p': 8, '720p': 8 },
    fps: 24,
    adjustableFps: false,
    aspectRatios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16', '9:21', 'adaptive'],
    outputFormats: ['mp4'],
    preferredEditExtendFormat: 'mp4',
    maxReferences: { total: 20, images: 10, videos: 5, audios: 5 },
    supportsNativeAudio: true,
    supportsAudioOnlyRef: true,
    supportsFirstLastFrame: true,
    supportsReturnLastFrame: true,
    supportsDraftMode: false,
    supportsLockedUnlockedModes: true,
    supportsVideoInstructionEdit: true,
    supportsAudioEdit: true,
    supportsNativeExtension: true,
    supportsSeamlessTransition: true,
    supportsWhiteModelRender: true,
    supportsGreenScreenPhysics: true,
    supportsOfficialAudioSubNegatives: true,
    supportsDedicatedNegativePromptField: false,
    supportsSeed: false,
    supportsNumericDurationOnly: false,
    enforcesRealFaceAssetLibrary: true,
    forbidsMixingFramingAndReferenceRoles: true,
    maxPromptChars: 10000,
    uiSoftPromptChars: 4000,
    promptTimelineFormat: 'timecoded_beats',
    mediaLimits: makeMediaLimits('2.5'),
    rpmLimits: { tiered: true, relativeCostFactor: 0.66 },
  },
};

export const MODEL_ID_ALIASES: Readonly<Record<string, OfficialSeedanceModelId>> = {
  'seedance-2.0': 'dreamina-seedance-2-0-260128',
  'seedance-2-0': 'dreamina-seedance-2-0-260128',
  'doubao-seedance-2-0-260128': 'dreamina-seedance-2-0-260128',
  'seedance-2.0-fast': 'dreamina-seedance-2-0-fast-260128',
  'seedance-2-0-fast': 'dreamina-seedance-2-0-fast-260128',
  'doubao-seedance-2-0-fast-260128': 'dreamina-seedance-2-0-fast-260128',
  'seedance-2.0-mini': 'dreamina-seedance-2-0-mini-260615',
  'seedance-2-0-mini': 'dreamina-seedance-2-0-mini-260615',
  'doubao-seedance-2-0-mini-260615': 'dreamina-seedance-2-0-mini-260615',
  'seedance-2.5': 'dreamina-seedance-2-5-260628',
  'seedance-2-5': 'dreamina-seedance-2-5-260628',
  'doubao-seedance-2-5-260628': 'dreamina-seedance-2-5-260628',
  'seedance-2.5-flash': 'dreamina-seedance-2-5-flash-261115',
  'seedance-2-5-flash': 'dreamina-seedance-2-5-flash-261115',
  'doubao-seedance-2-5-flash-261115': 'dreamina-seedance-2-5-flash-261115',
};

export const PROVIDER_PROFILE_OVERRIDES: Readonly<Record<string, ProviderProfileOverride>> = {
  'byteplus-modelark': {
    providerId: 'byteplus-modelark',
    displayName: 'BytePlus ModelArk (International)',
    enforcesRealFaceAssetLibrary: true,
  },
  'volcengine-cn': {
    providerId: 'volcengine-cn',
    displayName: 'Volcengine Ark (China)',
    modelIdOverrides: {
      'dreamina-seedance-2-0-260128': 'doubao-seedance-2-0-260128',
      'dreamina-seedance-2-0-fast-260128': 'doubao-seedance-2-0-fast-260128',
      'dreamina-seedance-2-0-mini-260615': 'doubao-seedance-2-0-mini-260615',
      'dreamina-seedance-2-5-260628': 'doubao-seedance-2-5-260628',
      'dreamina-seedance-2-5-flash-261115': 'doubao-seedance-2-5-flash-261115',
    },
    allowedOutputFormats: ['mp4'],
    enforcesRealFaceAssetLibrary: true,
  },
  'dreamina-web': {
    providerId: 'dreamina-web',
    displayName: 'Dreamina Web / Studio',
    additionalResolutions: ['4k'],
    upscaledResolutions: ['4k'],
    uiSoftPromptChars: 4000,
    enforcesRealFaceAssetLibrary: false,
  },
  'fal-ai': {
    providerId: 'fal-ai',
    displayName: 'Fal.ai Seedance Gateway',
    maxReferencesCap: { total: 12 },
    enforcesRealFaceAssetLibrary: false,
  },
  venice: {
    providerId: 'venice',
    displayName: 'Venice AI Gateway',
    additionalResolutions: ['4k'],
    upscaledResolutions: ['4k'],
    enforcesRealFaceAssetLibrary: false,
  },
  magnific: {
    providerId: 'magnific',
    displayName: 'Magnific Video Gateway',
    supportsSeed: true,
    seedRange: { min: 0, max: 4294967295 },
    supportsDedicatedNegativePromptField: true,
    enforcesRealFaceAssetLibrary: false,
  },
  'third-party-12ref': {
    providerId: 'third-party-12ref',
    displayName: 'Third-Party 12-Ref Gateway',
    maxReferencesCap: { total: 12 },
    enforcesRealFaceAssetLibrary: false,
  },
};

const customProfiles = new Map<string, ModelCapabilityProfile>();
const customAliases = new Map<string, string>();

/**
 * Registers a custom or future Seedance capability profile without code forks.
 */
export function registerCustomProfile(
  profile: ModelCapabilityProfile,
  aliases: string[] = []
): void {
  const validated = ModelCapabilityProfileSchema.parse(profile);
  customProfiles.set(validated.id, deepClone(validated));
  customAliases.set(validated.id.toLowerCase(), validated.id);
  customAliases.set(validated.shortAlias.toLowerCase(), validated.id);
  for (const alias of aliases) {
    customAliases.set(alias.toLowerCase(), validated.id);
  }
}

export function clearCustomProfiles(): void {
  customProfiles.clear();
  customAliases.clear();
}

export function resolveModelId(input: string): string {
  const normalized = input.trim();
  const lower = normalized.toLowerCase();

  if (normalized in OFFICIAL_SEEDANCE_PROFILES) {
    return normalized;
  }
  if (lower in OFFICIAL_SEEDANCE_PROFILES) {
    return lower as OfficialSeedanceModelId;
  }
  if (lower in MODEL_ID_ALIASES) {
    return MODEL_ID_ALIASES[lower];
  }
  if (customProfiles.has(normalized)) {
    return normalized;
  }
  const customHit = customAliases.get(lower);
  if (customHit) {
    return customHit;
  }

  const supportedIds = [
    ...Object.keys(OFFICIAL_SEEDANCE_PROFILES),
    ...Array.from(customProfiles.keys()),
  ];
  const supportedAliases = [
    ...Object.keys(MODEL_ID_ALIASES),
    ...Array.from(customAliases.keys()),
  ];
  throw new UnknownModelProfileError(input, supportedIds, supportedAliases);
}

export function getBaseProfile(modelIdOrAlias: string): ModelCapabilityProfile {
  const canonicalId = resolveModelId(modelIdOrAlias);
  if (canonicalId in OFFICIAL_SEEDANCE_PROFILES) {
    return deepClone(OFFICIAL_SEEDANCE_PROFILES[canonicalId as OfficialSeedanceModelId]);
  }
  const custom = customProfiles.get(canonicalId);
  if (!custom) {
    throw new UnknownModelProfileError(
      modelIdOrAlias,
      Object.keys(OFFICIAL_SEEDANCE_PROFILES),
      Object.keys(MODEL_ID_ALIASES)
    );
  }
  return deepClone(custom);
}

export function resolveEffectiveProfile(
  modelIdOrAlias: string,
  providerId = 'byteplus-modelark',
  customOverride?: Partial<ProviderProfileOverride>
): EffectiveModelCapabilityProfile {
  const base = getBaseProfile(modelIdOrAlias);
  const preset = PROVIDER_PROFILE_OVERRIDES[providerId];
  const override: ProviderProfileOverride = {
    providerId: customOverride?.providerId ?? preset?.providerId ?? providerId,
    displayName: customOverride?.displayName ?? preset?.displayName ?? providerId,
    modelIdOverrides: {
      ...(preset?.modelIdOverrides ?? {}),
      ...(customOverride?.modelIdOverrides ?? {}),
    },
    maxReferencesCap: customOverride?.maxReferencesCap ?? preset?.maxReferencesCap,
    additionalResolutions:
      customOverride?.additionalResolutions ?? preset?.additionalResolutions,
    upscaledResolutions:
      customOverride?.upscaledResolutions ?? preset?.upscaledResolutions,
    allowedOutputFormats:
      customOverride?.allowedOutputFormats ?? preset?.allowedOutputFormats,
    supportsSeed: customOverride?.supportsSeed ?? preset?.supportsSeed,
    seedRange: customOverride?.seedRange ?? preset?.seedRange,
    supportsDedicatedNegativePromptField:
      customOverride?.supportsDedicatedNegativePromptField ??
      preset?.supportsDedicatedNegativePromptField,
    supportsNumericDurationOnly:
      customOverride?.supportsNumericDurationOnly ?? preset?.supportsNumericDurationOnly,
    supportsDraftModeOverride:
      customOverride?.supportsDraftModeOverride ?? preset?.supportsDraftModeOverride,
    enforcesRealFaceAssetLibrary:
      customOverride?.enforcesRealFaceAssetLibrary ?? preset?.enforcesRealFaceAssetLibrary,
    uiSoftPromptChars: customOverride?.uiSoftPromptChars ?? preset?.uiSoftPromptChars,
  };

  // Apply reference ceilings via Math.min(modelCap, providerCap) — enforces E9
  const maxReferences = { ...base.maxReferences };
  if (override.maxReferencesCap) {
    if (override.maxReferencesCap.total !== undefined) {
      maxReferences.total = Math.min(maxReferences.total, override.maxReferencesCap.total);
    }
    if (override.maxReferencesCap.images !== undefined) {
      maxReferences.images = Math.min(maxReferences.images, override.maxReferencesCap.images);
    }
    if (override.maxReferencesCap.videos !== undefined) {
      maxReferences.videos = Math.min(maxReferences.videos, override.maxReferencesCap.videos);
    }
    if (override.maxReferencesCap.audios !== undefined) {
      maxReferences.audios = Math.min(maxReferences.audios, override.maxReferencesCap.audios);
    }
  }

  // Intersect output formats (always keeping at least mp4)
  let outputFormats: SeedanceOutputFormat[] = [...base.outputFormats];
  if (override.allowedOutputFormats && override.allowedOutputFormats.length > 0) {
    const allowedSet = new Set(override.allowedOutputFormats);
    const filtered = outputFormats.filter((fmt) => allowedSet.has(fmt));
    outputFormats = filtered.length > 0 ? filtered : ['mp4'];
  }
  const preferredEditExtendFormat: SeedanceOutputFormat = outputFormats.includes(
    base.preferredEditExtendFormat
  )
    ? base.preferredEditExtendFormat
    : outputFormats[0] ?? 'mp4';

  // Merge additional resolutions while keeping native4k false when 4k is upscaled
  const resolutions: Resolution[] = [...base.resolutions];
  const upscaledResolutions: Resolution[] = [...base.upscaledResolutions];
  if (override.additionalResolutions) {
    for (const res of override.additionalResolutions) {
      // Only add upscaled 4k on standard-tier models (avoid silently turning flash/fast/mini into 4k unless explicitly requested via customOverride)
      if (res === '4k' && base.tier !== 'standard' && !customOverride?.additionalResolutions) {
        continue;
      }
      if (!resolutions.includes(res)) {
        resolutions.push(res);
      }
    }
  }
  if (override.upscaledResolutions) {
    for (const res of override.upscaledResolutions) {
      if (resolutions.includes(res) && !base.native4k && !upscaledResolutions.includes(res)) {
        upscaledResolutions.push(res);
      }
    }
  }

  const effectiveModelId = override.modelIdOverrides?.[base.id] ?? base.id;

  return {
    ...base,
    canonicalModelId: base.id,
    effectiveModelId,
    providerId: override.providerId,
    providerDisplayName: override.displayName,
    maxReferences,
    outputFormats,
    preferredEditExtendFormat,
    resolutions,
    upscaledResolutions,
    supportsSeed: override.supportsSeed ?? base.supportsSeed,
    seedRange: override.seedRange ?? base.seedRange,
    supportsDedicatedNegativePromptField:
      override.supportsDedicatedNegativePromptField ??
      base.supportsDedicatedNegativePromptField,
    supportsNumericDurationOnly:
      override.supportsNumericDurationOnly ?? base.supportsNumericDurationOnly,
    supportsDraftMode: override.supportsDraftModeOverride ?? base.supportsDraftMode,
    enforcesRealFaceAssetLibrary:
      override.enforcesRealFaceAssetLibrary ?? base.enforcesRealFaceAssetLibrary,
    uiSoftPromptChars: override.uiSoftPromptChars ?? base.uiSoftPromptChars,
  };
}

export function listModelProfiles(providerId = 'byteplus-modelark'): EffectiveModelCapabilityProfile[] {
  const allIds = [
    ...Object.keys(OFFICIAL_SEEDANCE_PROFILES),
    ...Array.from(customProfiles.keys()),
  ];
  return allIds.map((id) => resolveEffectiveProfile(id, providerId));
}
