import { z } from 'zod';

export const ProjectAspectRatioSchema = z.enum([
  '21:9',
  '16:9',
  '4:3',
  '1:1',
  '3:4',
  '9:16',
  '9:21',
]);
export type ProjectAspectRatio = z.infer<typeof ProjectAspectRatioSchema>;

export const AspectRatioSchema = z.enum([
  '21:9',
  '16:9',
  '4:3',
  '1:1',
  '3:4',
  '9:16',
  '9:21',
  'adaptive',
]);
export type AspectRatio = z.infer<typeof AspectRatioSchema>;

export const ResolutionSchema = z.enum(['480p', '720p', '1080p', '4k']);
export type Resolution = z.infer<typeof ResolutionSchema>;

export const OutputContainerSchema = z.enum(['mp4', 'mov', 'webm']);
export type OutputContainer = z.infer<typeof OutputContainerSchema>;

export const SeedanceOutputFormatSchema = z.enum(['mp4', 'mov']);
export type SeedanceOutputFormat = z.infer<typeof SeedanceOutputFormatSchema>;

export const AudioModeSchema = z.enum([
  'native_full',
  'native_dialogue_sfx_no_bgm',
  'silent_for_daw',
]);
export type AudioMode = z.infer<typeof AudioModeSchema>;

export const SmpteTimecodeSchema = z
  .string()
  .regex(/^\d{2,}:\d{2}:\d{2}:\d{2}$/, 'Must be 24fps SMPTE HH:MM:SS:FF');
export type SmpteTimecode = z.infer<typeof SmpteTimecodeSchema>;

export const IsoTimestampSchema = z.string().min(1);
export type IsoTimestamp = z.infer<typeof IsoTimestampSchema>;

export const JsonSchemaObjectSchema = z.record(z.string(), z.unknown());
export type JsonSchemaObject = z.infer<typeof JsonSchemaObjectSchema>;

export const JsonPatchOpSchema = z.object({
  op: z.enum(['add', 'replace', 'remove']),
  path: z.string().min(1),
  value: z.unknown().optional(),
});
export type JsonPatchOp = z.infer<typeof JsonPatchOpSchema>;
