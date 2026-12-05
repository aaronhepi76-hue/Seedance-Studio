import { z } from 'zod';
import { AudioModeSchema, SmpteTimecodeSchema } from './common.js';

export const SpottingStemSchema = z.enum(['DX', 'BG', 'FOLEY', 'SFX', 'MX']);
export type SpottingStem = z.infer<typeof SpottingStemSchema>;
export type AudioStem = SpottingStem;

export const AudioSourceRouteSchema = z.enum([
  'seedance-native',
  'external-audio',
  'daw-mix',
]);
export type AudioSourceRoute = z.infer<typeof AudioSourceRouteSchema>;

export const SpottingSheetCueSchema = z.object({
  cueId: z.string().min(1),
  reel: z.number().int().min(1).default(1),
  stem: SpottingStemSchema,
  framesIn: z.number().int().nonnegative(),
  framesOut: z.number().int().positive(),
  tcIn: SmpteTimecodeSchema,
  tcOut: SmpteTimecodeSchema,
  durationFrames: z.number().int().positive(),
  durationSec: z.number().positive(),
  sceneId: z.string(),
  shotId: z.string(),
  shotCode: z.string().default(''),
  audioSource: AudioSourceRouteSchema,
  syncToleranceFrames: z.number().int().nonnegative().default(2),
  description: z.string(),
  notes: z.string().optional(),
  speakerId: z.string().optional(),
  speakerName: z.string().optional(),
  language: z.string().optional(),
  volumeDb: z.number().optional(),
  pan: z.number().min(-1).max(1).optional(),
  assetId: z.string().optional(),
  intentionalOverhang: z.boolean().optional(),
});
export type SpottingSheetCue = z.infer<typeof SpottingSheetCueSchema>;

export const SpottingSheetWarningSchema = z.object({
  code: z.string(),
  cueId: z.string().optional(),
  shotId: z.string().optional(),
  message: z.string(),
});
export type SpottingSheetWarning = z.infer<typeof SpottingSheetWarningSchema>;

export const SpottingSheetSchema = z.object({
  projectId: z.string(),
  fps: z.literal(24),
  timecodeFormat: z.literal('SMPTE-24-NDF'),
  audioMode: AudioModeSchema,
  suppressSeedanceBgm: z.boolean(),
  generateSeedanceAudio: z.boolean(),
  totalFrames: z.number().int().nonnegative(),
  totalDurationTc: SmpteTimecodeSchema,
  cues: z.array(SpottingSheetCueSchema),
  stemCounts: z.object({
    DX: z.number().int().nonnegative(),
    BG: z.number().int().nonnegative(),
    FOLEY: z.number().int().nonnegative(),
    SFX: z.number().int().nonnegative(),
    MX: z.number().int().nonnegative(),
  }),
  warnings: z.array(SpottingSheetWarningSchema).default([]),
});
export type SpottingSheet = z.infer<typeof SpottingSheetSchema>;
