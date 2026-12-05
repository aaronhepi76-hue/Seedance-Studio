import { z } from 'zod';
import {
  AspectRatioSchema,
  AudioModeSchema,
  IsoTimestampSchema,
  ResolutionSchema,
  SeedanceOutputFormatSchema,
} from './common.js';
import { LintIssueSchema } from './lint.js';
import { SeedanceTaskModeSchema } from './model-profile.js';
import { KeyLightDirectionSchema } from './visual-bible.js';

export const CameraZoneSideSchema = z.enum(['A', 'B']);
export type CameraZoneSide = z.infer<typeof CameraZoneSideSchema>;

export const FrameSideSchema = z.enum([
  'left',
  'center',
  'right',
  'offscreen-left',
  'offscreen-right',
]);
export type FrameSide = z.infer<typeof FrameSideSchema>;

export const EyelineDirectionSchema = z.enum([
  'L->R',
  'R->L',
  'camera',
  'up',
  'down',
  'off-camera-left',
  'off-camera-right',
]);
export type EyelineDirection = z.infer<typeof EyelineDirectionSchema>;

export const SubjectSpatialStateSchema = z.object({
  characterId: z.string().min(1),
  characterName: z.string().min(1),
  frameSide: FrameSideSchema,
  eyeline: EyelineDirectionSchema,
  heightNote: z.string().optional(),
  offscreenTarget: z.string().optional(),
});
export type SubjectSpatialState = z.infer<typeof SubjectSpatialStateSchema>;

export const ContinuityFloorplanSchema = z.object({
  sceneId: z.string().optional(),
  lineOfActionDeg: z.number().min(0).max(179).default(0),
  cameraZoneSide: CameraZoneSideSchema.default('A'),
  axisOfAction: z.string(),
  subjectPositions: z.record(z.string(), SubjectSpatialStateSchema).default({}),
  lightingLock: z.string(),
  keyLightDirection: KeyLightDirectionSchema.default('screen-left'),
  notes: z.string().optional(),
});
export type ContinuityFloorplan = z.infer<typeof ContinuityFloorplanSchema>;

export const DramaticFunctionSchema = z.enum([
  'establish',
  'escalate',
  'turn',
  'reaction',
  'reveal',
  'transition',
  'payoff',
  'climax',
]);
export type DramaticFunction = z.infer<typeof DramaticFunctionSchema>;

export const BeatSchema = z.object({
  beatId: z.string().min(1),
  sceneId: z.string().optional(),
  summary: z.string(),
  dramaticFunction: DramaticFunctionSchema,
  sourceElementRange: z.tuple([
    z.number().int().nonnegative(),
    z.number().int().nonnegative(),
  ]),
  estimatedDurationSec: z.number().nonnegative().optional(),
  shots: z.array(z.string()).default([]),
});
export type Beat = z.infer<typeof BeatSchema>;

export const SceneSchema = z.object({
  sceneId: z.string().min(1),
  sceneNumber: z.string(),
  slugline: z.string(),
  locationId: z.string().optional(),
  pageEighths: z.number().int().min(1).default(1),
  estimatedDurationSec: z.number().nonnegative().default(8),
  omitted: z.boolean().default(false),
  continuityFloorplan: ContinuityFloorplanSchema,
  beats: z.array(BeatSchema).default([]),
  notes: z.array(z.string()).default([]),
});
export type Scene = z.infer<typeof SceneSchema>;

export const CoverageRoleSchema = z.enum([
  'establishing',
  'master',
  'two_shot',
  'ots',
  'single_mcu',
  'close_up',
  'ecu',
  'insert',
  'reaction',
  'pov',
  'cutaway',
  'transition',
]);
export type CoverageRole = z.infer<typeof CoverageRoleSchema>;

export const ShotSizeSchema = z.enum([
  'EWS',
  'WS',
  'MWS',
  'MS',
  'MCU',
  'CU',
  'ECU',
]);
export type ShotSize = z.infer<typeof ShotSizeSchema>;

export const CameraAngleSchema = z.enum([
  'eye_level',
  'low_angle',
  'high_angle',
  'dutch',
  'birds_eye',
  'worms_eye',
  'ots',
  'pov',
]);
export type CameraAngle = z.infer<typeof CameraAngleSchema>;

export const CameraMovementSchema = z.enum([
  'static',
  'slow_push_in',
  'pull_out',
  'pan_left',
  'pan_right',
  'tilt_up',
  'tilt_down',
  'tracking_lateral',
  'dolly_follow',
  'crane_up',
  'crane_down',
  'orbit',
  'handheld',
  'whip_pan',
  'rack_focus',
  'fpv',
]);
export type CameraMovement = z.infer<typeof CameraMovementSchema>;

export const MultimodalApiRoleSchema = z.enum([
  'reference_image',
  'reference_video',
  'reference_audio',
  'first_frame',
  'last_frame',
]);
export type MultimodalApiRole = z.infer<typeof MultimodalApiRoleSchema>;

export const MultimodalSourceTypeSchema = z.enum([
  'character',
  'location',
  'prop',
  'storyboard',
  'style',
  'white_model',
  'green_screen',
  'camera_motion',
  'audio_voice',
  'audio_sfx',
  'audio_music',
  'prev_last_frame',
  'edit_source',
]);
export type MultimodalSourceType = z.infer<typeof MultimodalSourceTypeSchema>;

export const MultimodalMediaMetaSchema = z.object({
  format: z.string().optional(),
  mimeType: z.string().optional(),
  fileSizeBytes: z.number().nonnegative().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  durationSec: z.number().nonnegative().optional(),
  fps: z.number().positive().optional(),
  supportsHttpRange: z.boolean().optional(),
  hasMoovFaststart: z.boolean().optional(),
  containsRealHumanFace: z.boolean().optional(),
  preprocessDirective: z
    .object({
      action: z.enum(['crop_or_pad', 'transcode_faststart', 'resize']),
      targetWidth: z.number().int().positive().optional(),
      targetHeight: z.number().int().positive().optional(),
    })
    .optional(),
  requiresManagedReupload: z.boolean().optional(),
});
export type MultimodalMediaMeta = z.infer<typeof MultimodalMediaMetaSchema>;

export const MultimodalRefSlotSchema = z.object({
  slotTag: z.string().min(1),
  apiRole: MultimodalApiRoleSchema,
  sourceType: MultimodalSourceTypeSchema,
  uri: z.string().min(1),
  assetId: z.string().optional(),
  characterId: z.string().optional(),
  assignedJob: z.string(),
  isRealHumanFace: z.boolean().optional(),
  mediaMeta: MultimodalMediaMetaSchema.optional(),
});
export type MultimodalRefSlot = z.infer<typeof MultimodalRefSlotSchema>;
export type MultimodalRef = MultimodalRefSlot;

export const DialogueLineSchema = z.object({
  speakerId: z.string().optional(),
  speakerName: z.string().min(1),
  language: z.string().optional(),
  delivery: z.string().optional(),
  line: z.string(),
  isDualDialogue: z.boolean().optional(),
  isOffScreen: z.boolean().optional(),
  isVoiceOver: z.boolean().optional(),
});
export type DialogueLine = z.infer<typeof DialogueLineSchema>;

export const TimedBeatSchema = z.object({
  startSec: z.number().nonnegative(),
  endSec: z.number().positive(),
  action: z.string(),
  camera: z.string().optional(),
  dialogue: z.array(DialogueLineSchema).default([]),
  sfx: z.array(z.string()).default([]),
  music: z.string().optional(),
  subtitles: z.array(z.string()).default([]),
});
export type TimedBeat = z.infer<typeof TimedBeatSchema>;

export const FramePositionSchema = z.object({
  characterId: z.string().min(1),
  characterName: z.string().optional(),
  side: FrameSideSchema,
  eyeline: EyelineDirectionSchema,
  offscreenTarget: z.string().optional(),
  breakFourthWall: z.boolean().optional(),
  characterMovesAcrossFrame: z.boolean().optional(),
});
export type FramePosition = z.infer<typeof FramePositionSchema>;

export const ShotContinuitySchema = z.object({
  chainFromPreviousShotId: z.string().optional(),
  returnLastFrame: z.boolean().optional(),
  framePositions: z.array(FramePositionSchema).default([]),
  startState: z.string().default(''),
  endState: z.string().default(''),
  wardrobeStateMap: z.record(z.string(), z.string()).default({}),
  intentionalAxisCross: z.boolean().optional(),
  intentionalJumpCut: z.boolean().optional(),
  wardrobeChangeJustified: z.boolean().optional(),
});
export type ShotContinuity = z.infer<typeof ShotContinuitySchema>;

export const ArkContentItemSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({
    type: z.literal('image_url'),
    image_url: z.object({ url: z.string().min(1) }),
    role: z.enum(['first_frame', 'last_frame', 'reference_image']),
  }),
  z.object({
    type: z.literal('video_url'),
    video_url: z.object({ url: z.string().min(1) }),
    role: z.literal('reference_video'),
  }),
  z.object({
    type: z.literal('audio_url'),
    audio_url: z.object({ url: z.string().min(1) }),
    role: z.literal('reference_audio'),
  }),
]);
export type ArkContentItem = z.infer<typeof ArkContentItemSchema>;

export const SeedanceArkTaskPayloadSchema = z.object({
  model: z.string().min(1),
  content: z.array(ArkContentItemSchema).min(1),
  ratio: AspectRatioSchema,
  duration: z.number().int(),
  resolution: ResolutionSchema,
  output_format: SeedanceOutputFormatSchema.default('mp4'),
  generate_audio: z.boolean().default(true),
  return_last_frame: z.boolean().optional(),
  watermark: z.boolean().optional(),
  draft: z.boolean().optional(),
  draft_task_id: z.string().optional(),
  omni_reference_task_type: z.literal('auto').optional(),
  seed: z.number().int().optional(),
  negative_prompt: z.string().optional(),
});
export type SeedanceArkTaskPayload = z.infer<typeof SeedanceArkTaskPayloadSchema>;
export type SeedanceApiPayload = SeedanceArkTaskPayload;

export const ShotTakeSchema = z.object({
  takeId: z.string().min(1),
  status: z.enum([
    'draft',
    'queued',
    'rendering',
    'rendered',
    'approved',
    'rejected',
  ]),
  modelId: z.string().optional(),
  seed: z.number().int().optional(),
  draftTaskId: z.string().optional(),
  jobId: z.string().optional(),
  assetId: z.string().optional(),
  videoUrl: z.string().optional(),
  lastFrameUrl: z.string().optional(),
  costEstimateUsd: z.number().nonnegative().optional(),
  createdAt: IsoTimestampSchema,
  notes: z.string().optional(),
});
export type ShotTake = z.infer<typeof ShotTakeSchema>;

export const ShotSchema = z.object({
  shotId: z.string().min(1),
  sceneId: z.string().min(1),
  beatId: z.string().optional(),
  shotCode: z.string().min(1),
  orderIndex: z.number().int().nonnegative(),
  title: z.string().optional(),
  description: z.string(),
  coverageRole: CoverageRoleSchema,
  shotSize: ShotSizeSchema,
  cameraAngle: CameraAngleSchema.default('eye_level'),
  cameraAzimuthDeg: z.number().min(0).max(360).default(90),
  cameraZoneSide: CameraZoneSideSchema.default('A'),
  cameraCrossesAxis: z.boolean().optional(),
  isNeutralAxisBridge: z.boolean().optional(),
  breakFourthWall: z.boolean().optional(),
  cameraMovement: CameraMovementSchema.default('static'),
  secondaryCameraMovement: CameraMovementSchema.optional(),
  lensSpec: z.string().default('35mm f/2.8'),
  lightingSpec: z.string().optional(),
  durationSec: z.number().int(),
  modelProfileOverride: z.string().optional(),
  seedanceTaskMode: SeedanceTaskModeSchema.default('t2v'),
  audioModeOverride: AudioModeSchema.optional(),
  draftMode: z.boolean().optional(),
  draftTaskId: z.string().optional(),
  outputContainer: SeedanceOutputFormatSchema.optional(),
  postProcessUpscale4k: z.boolean().optional(),
  omniFirstFrameSlotTag: z.string().optional(),
  continuity: ShotContinuitySchema,
  multimodalRefs: z.array(MultimodalRefSlotSchema).default([]),
  timedBeats: z.array(TimedBeatSchema).default([]),
  compiledPrompt: z.string().default(''),
  apiPayload: SeedanceArkTaskPayloadSchema.optional(),
  lintResults: z.array(LintIssueSchema).default([]),
  takes: z.array(ShotTakeSchema).default([]),
  approvedTakeId: z.string().optional(),
});
export type Shot = z.infer<typeof ShotSchema>;
