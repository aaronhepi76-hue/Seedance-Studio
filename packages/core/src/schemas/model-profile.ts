import { z } from 'zod';
import {
  AspectRatioSchema,
  ResolutionSchema,
  SeedanceOutputFormatSchema,
} from './common.js';

export const SeedanceModelFamilySchema = z.enum(['2.0', '2.5']);
export type SeedanceModelFamily = z.infer<typeof SeedanceModelFamilySchema>;

export const SeedanceTierSchema = z.enum(['standard', 'fast', 'mini', 'flash']);
export type SeedanceTier = z.infer<typeof SeedanceTierSchema>;

export const OfficialSeedanceModelIdSchema = z.enum([
  'dreamina-seedance-2-0-260128',
  'dreamina-seedance-2-0-fast-260128',
  'dreamina-seedance-2-0-mini-260615',
  'dreamina-seedance-2-5-260628',
  'dreamina-seedance-2-5-flash-261115',
]);
export type OfficialSeedanceModelId = z.infer<typeof OfficialSeedanceModelIdSchema>;

export const SeedanceTaskModeSchema = z.enum([
  't2v',
  'first_frame_i2v',
  'first_last_frame_i2v',
  'omni_r2v',
  'edit_video',
  'edit_audio',
  'extend_forward',
  'extend_backward',
  'seamless_transition',
  'white_model_render',
  'green_screen_render',
]);
export type SeedanceTaskMode = z.infer<typeof SeedanceTaskModeSchema>;

export const SeedanceMediaLimitsSchema = z.object({
  image: z.object({
    formats: z.array(z.string()),
    maxBytesExclusive: z.number().int().positive(),
    minSidePx: z.number().int().positive(),
    maxSidePx: z.number().int().positive(),
    minAspectRatio: z.number().positive(),
    maxAspectRatio: z.number().positive(),
  }),
  video: z.object({
    formats: z.array(z.string()),
    maxBytesInclusive: z.number().int().positive(),
    minSidePx: z.number().int().positive(),
    maxSidePx: z.number().int().positive(),
    minTotalPixels: z.number().int().positive(),
    maxTotalPixels: z.number().int().positive(),
    minAspectRatio: z.number().positive(),
    maxAspectRatio: z.number().positive(),
    minFps: z.number().positive(),
    maxFps: z.number().positive(),
    minClipSec: z.number().positive(),
    maxClipSec: z.number().positive(),
    maxTotalSec: z.number().positive(),
    editMinClipSec: z.number().positive(),
    editMaxClipSec: z.number().positive(),
  }),
  audio: z.object({
    formats: z.array(z.string()),
    maxBytesInclusive: z.number().int().positive(),
    minClipSec: z.number().positive(),
    maxClipSec: z.number().positive(),
    maxTotalSec: z.number().positive(),
  }),
  maxJsonPayloadBytes: z.number().int().positive(),
});
export type SeedanceMediaLimits = z.infer<typeof SeedanceMediaLimitsSchema>;

export const ModelCapabilityProfileSchema = z.object({
  id: z.string().min(1),
  shortAlias: z.string().min(1),
  displayName: z.string().min(1),
  family: SeedanceModelFamilySchema,
  tier: SeedanceTierSchema,
  durationSec: z.object({
    min: z.number().int().positive(),
    max: z.number().int().positive(),
    supportsAuto: z.boolean(),
    defaultValue: z.number().int(),
    recommendedMaxSec: z.number().int().positive(),
  }),
  resolutions: z.array(ResolutionSchema).min(1),
  native4k: z.boolean(),
  upscaledResolutions: z.array(ResolutionSchema).default([]),
  bitDepthByResolution: z.record(z.string(), z.union([z.literal(8), z.literal(10)])),
  fps: z.literal(24),
  adjustableFps: z.boolean().default(false),
  aspectRatios: z.array(AspectRatioSchema).min(1),
  outputFormats: z.array(SeedanceOutputFormatSchema).min(1),
  preferredEditExtendFormat: SeedanceOutputFormatSchema.default('mp4'),
  maxReferences: z.object({
    total: z.number().int().nonnegative(),
    images: z.number().int().nonnegative(),
    videos: z.number().int().nonnegative(),
    audios: z.number().int().nonnegative(),
  }),
  supportsNativeAudio: z.boolean(),
  supportsAudioOnlyRef: z.boolean(),
  supportsFirstLastFrame: z.boolean(),
  supportsReturnLastFrame: z.boolean(),
  supportsDraftMode: z.boolean(),
  supportsLockedUnlockedModes: z.boolean(),
  supportsVideoInstructionEdit: z.boolean(),
  supportsAudioEdit: z.boolean(),
  supportsNativeExtension: z.boolean(),
  supportsSeamlessTransition: z.boolean(),
  supportsWhiteModelRender: z.boolean(),
  supportsGreenScreenPhysics: z.boolean(),
  supportsOfficialAudioSubNegatives: z.boolean(),
  supportsDedicatedNegativePromptField: z.boolean(),
  supportsSeed: z.boolean(),
  seedRange: z.object({ min: z.number().int(), max: z.number().int() }).optional(),
  supportsNumericDurationOnly: z.boolean().default(false),
  enforcesRealFaceAssetLibrary: z.boolean().default(true),
  forbidsMixingFramingAndReferenceRoles: z.boolean().default(true),
  maxPromptChars: z.number().int().positive().default(10000),
  uiSoftPromptChars: z.number().int().positive().default(4000),
  promptTimelineFormat: z.enum(['shot_markers', 'timecoded_beats']),
  mediaLimits: SeedanceMediaLimitsSchema,
  rpmLimits: z.record(z.string(), z.union([z.number(), z.boolean()])).optional(),
});
export type ModelCapabilityProfile = z.infer<typeof ModelCapabilityProfileSchema>;

export const ProviderProfileOverrideSchema = z.object({
  providerId: z.string().min(1),
  displayName: z.string().min(1),
  modelIdOverrides: z.record(z.string(), z.string()).optional(),
  maxReferencesCap: z
    .object({
      total: z.number().int().positive().optional(),
      images: z.number().int().nonnegative().optional(),
      videos: z.number().int().nonnegative().optional(),
      audios: z.number().int().nonnegative().optional(),
    })
    .optional(),
  additionalResolutions: z.array(ResolutionSchema).optional(),
  upscaledResolutions: z.array(ResolutionSchema).optional(),
  allowedOutputFormats: z.array(SeedanceOutputFormatSchema).optional(),
  supportsSeed: z.boolean().optional(),
  seedRange: z.object({ min: z.number().int(), max: z.number().int() }).optional(),
  supportsDedicatedNegativePromptField: z.boolean().optional(),
  supportsNumericDurationOnly: z.boolean().optional(),
  supportsDraftModeOverride: z.boolean().optional(),
  enforcesRealFaceAssetLibrary: z.boolean().optional(),
  uiSoftPromptChars: z.number().int().positive().optional(),
});
export type ProviderProfileOverride = z.infer<typeof ProviderProfileOverrideSchema>;

export const EffectiveModelCapabilityProfileSchema = ModelCapabilityProfileSchema.extend({
  canonicalModelId: z.string().min(1),
  effectiveModelId: z.string().min(1),
  providerId: z.string().min(1),
  providerDisplayName: z.string().min(1),
});
export type EffectiveModelCapabilityProfile = z.infer<
  typeof EffectiveModelCapabilityProfileSchema
>;

export const CostEstimateResultSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: z.literal(24),
  inputVideoSeconds: z.number().nonnegative(),
  outputSeconds: z.number().nonnegative(),
  rawTokens: z.number().nonnegative(),
  billedTokens: z.number().int().nonnegative(),
  estimatedUsd: z.number().nonnegative(),
  hasVideoInput: z.boolean(),
  unmeasurableVideoSpike: z.boolean(),
  potentialExtraTokens: z.number().int().nonnegative(),
  potentialExtraUsd: z.number().nonnegative(),
  isEstimate: z.boolean(),
  notes: z.array(z.string()).default([]),
});
export type CostEstimateResult = z.infer<typeof CostEstimateResultSchema>;
