import { z } from 'zod';
import {
  AspectRatioSchema,
  IsoTimestampSchema,
  OutputContainerSchema,
  ResolutionSchema,
} from './common.js';

export const MediaKindSchema = z.enum(['image', 'video', 'audio']);
export type MediaKind = z.infer<typeof MediaKindSchema>;

export const AudioSubtypeSchema = z.enum([
  'dialogue_tts',
  'sfx',
  'music',
  'ambience',
  'mixdown',
]);
export type AudioSubtype = z.infer<typeof AudioSubtypeSchema>;

export const JobStatusSchema = z.enum([
  'queued',
  'in_progress',
  'completed',
  'failed',
  'cancelled',
  'awaiting_handoff',
]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export const MediaReferenceSchema = z.object({
  role: z.enum([
    'first_frame',
    'last_frame',
    'reference_image',
    'reference_video',
    'reference_audio',
    'style_ref',
    'character_ref',
    'white_model',
  ]),
  url: z.string().min(1),
  assetId: z.string().optional(),
  label: z.string().optional(),
  durationSec: z.number().positive().optional(),
});
export type MediaReference = z.infer<typeof MediaReferenceSchema>;

export const MediaTaskModeSchema = z.enum([
  't2v',
  'i2v',
  'first_last_frame',
  'omni_reference',
  'video_edit',
  'video_extend',
  'seamless_transition',
  'white_model_render',
  'green_screen_render',
  't2i',
  'i2i',
  'tts',
  'sfx',
  'music',
]);
export type MediaTaskMode = z.infer<typeof MediaTaskModeSchema>;

export const MediaGenerationRequestSchema = z.object({
  projectId: z.string().optional(),
  shotId: z.string().optional(),
  kind: MediaKindSchema,
  providerId: z.string().min(1),
  modelId: z.string().optional(),
  prompt: z.string().min(1),
  negativePrompt: z.string().optional(),
  aspectRatio: AspectRatioSchema.optional(),
  resolution: ResolutionSchema.optional(),
  durationSec: z.number().optional(),
  fps: z.number().int().positive().optional(),
  seed: z.number().int().optional(),
  generateAudio: z.boolean().optional(),
  returnLastFrame: z.boolean().optional(),
  draft: z.boolean().optional(),
  draftTaskId: z.string().optional(),
  outputFormat: OutputContainerSchema.optional(),
  audioSubtype: AudioSubtypeSchema.optional(),
  voiceId: z.string().optional(),
  references: z.array(MediaReferenceSchema).optional(),
  taskMode: MediaTaskModeSchema.optional(),
  providerOptions: z.record(z.string(), z.unknown()).optional(),
});
export type MediaGenerationRequest = z.infer<typeof MediaGenerationRequestSchema>;

export const AssetRecordSchema = z.object({
  assetId: z.string().min(1),
  projectId: z.string().min(1),
  shotId: z.string().optional(),
  kind: MediaKindSchema,
  mimeType: z.string().min(1),
  filename: z.string().min(1),
  url: z.string().min(1),
  localPath: z.string().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  durationSec: z.number().nonnegative().optional(),
  fps: z.number().positive().optional(),
  sampleRate: z.number().int().positive().optional(),
  channels: z.number().int().positive().optional(),
  hasAudio: z.boolean().optional(),
  fileSizeBytes: z.number().int().nonnegative(),
  providerId: z.string().optional(),
  modelId: z.string().optional(),
  sourceType: z.string().optional(),
  createdAt: IsoTimestampSchema,
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type AssetRecord = z.infer<typeof AssetRecordSchema>;

export const AntigravityHandoffSchema = z.object({
  action: z.literal('invoke_native_tool'),
  toolName: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()),
  ingestEndpoint: z.string().min(1),
  jobId: z.string().min(1),
});
export type AntigravityHandoff = z.infer<typeof AntigravityHandoffSchema>;

export const MediaJobErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  retryable: z.boolean().default(false),
});
export type MediaJobError = z.infer<typeof MediaJobErrorSchema>;

export const MediaJobSchema = z.object({
  jobId: z.string().min(1),
  projectId: z.string().optional(),
  shotId: z.string().optional(),
  providerId: z.string().min(1),
  modelId: z.string(),
  kind: MediaKindSchema,
  status: JobStatusSchema,
  progress: z.number().min(0).max(100).optional(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  externalTaskId: z.string().optional(),
  engine: z.enum(['ffmpeg', 'fallback', 'remote', 'antigravity-handoff']).optional(),
  asset: AssetRecordSchema.optional(),
  lastFrameAsset: AssetRecordSchema.optional(),
  handoff: AntigravityHandoffSchema.optional(),
  error: MediaJobErrorSchema.optional(),
});
export type MediaJob = z.infer<typeof MediaJobSchema>;

export const MediaProviderCapabilitiesSchema = z.object({
  supportsReferences: z.boolean().default(false),
  maxReferenceImages: z.number().int().nonnegative().optional(),
  maxReferenceVideos: z.number().int().nonnegative().optional(),
  maxReferenceAudios: z.number().int().nonnegative().optional(),
  supportedDurationsSec: z
    .object({ min: z.number().positive(), max: z.number().positive() })
    .optional(),
  supportedResolutions: z.array(ResolutionSchema).optional(),
  supportsNativeAudio: z.boolean().optional(),
  supportsAsyncPolling: z.boolean().default(true),
  requiresApiKey: z.boolean().default(true),
});
export type MediaProviderCapabilities = z.infer<typeof MediaProviderCapabilitiesSchema>;

export const MediaProviderInfoSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  supportedKinds: z.array(MediaKindSchema).min(1),
  ready: z.boolean(),
  reason: z.string().optional(),
  capabilities: MediaProviderCapabilitiesSchema,
});
export type MediaProviderInfo = z.infer<typeof MediaProviderInfoSchema>;
