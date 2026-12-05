import { z } from 'zod';
import { IntExtSchema } from './screenplay.js';

export const RealHumanFacePolicySchema = z.enum([
  'stylized_ai',
  'asset_library_verified',
  'unverified_real_photo',
]);
export type RealHumanFacePolicy = z.infer<typeof RealHumanFacePolicySchema>;

export const WardrobeStateSchema = z.object({
  stateId: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  imageRefUrl: z.string().optional(),
  assetLibraryUri: z.string().optional(),
  sceneIds: z.array(z.string()).default([]),
});
export type WardrobeState = z.infer<typeof WardrobeStateSchema>;

export const TurnaroundSheetSchema = z.object({
  front: z.string().optional(),
  threeQuarter: z.string().optional(),
  side: z.string().optional(),
  back: z.string().optional(),
  compositeSheetUrl: z.string().optional(),
});
export type TurnaroundSheet = z.infer<typeof TurnaroundSheetSchema>;

export const TurnaroundPromptsSchema = z.object({
  front: z.string(),
  threeQuarter: z.string(),
  side: z.string(),
  back: z.string(),
});
export type TurnaroundPrompts = z.infer<typeof TurnaroundPromptsSchema>;

export const VoiceProfileSchema = z.object({
  timbre: z.string(),
  language: z.string().default('en'),
  accent: z.string().optional(),
  pitch: z.string().optional(),
  pace: z.string().optional(),
  audioRefUrl: z.string().optional(),
  externalVoiceId: z.string().optional(),
});
export type VoiceProfile = z.infer<typeof VoiceProfileSchema>;

export const CharacterEntrySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  aliases: z.array(z.string()).optional(),
  canonicalDescription: z.string(),
  anchorLocked: z.boolean().default(false),
  ageBuildHair: z.string().default(''),
  wardrobeStates: z.array(WardrobeStateSchema).default([]),
  turnaroundSheetUrls: TurnaroundSheetSchema.default({}),
  turnaroundPrompts: TurnaroundPromptsSchema.optional(),
  voiceProfile: VoiceProfileSchema,
  realHumanFacePolicy: RealHumanFacePolicySchema.default('stylized_ai'),
  assetLibraryUri: z.string().optional(),
  notes: z.string().optional(),
});
export type CharacterEntry = z.infer<typeof CharacterEntrySchema>;

export const KeyLightDirectionSchema = z.enum([
  'screen-left',
  'screen-right',
  'overhead',
  'backlight',
  'front-soft',
  'practical-mixed',
]);
export type KeyLightDirection = z.infer<typeof KeyLightDirectionSchema>;

export const LocationEntrySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  intExt: IntExtSchema.default('INT'),
  timeOfDay: z.string().default('DAY'),
  lightingSpec: z.string(),
  keyLightDirection: KeyLightDirectionSchema.default('screen-left'),
  referenceImages: z.array(z.string()).default([]),
  roomToneSpec: z.string().default('quiet room tone'),
  colorPalette: z.array(z.string()).optional(),
  sceneIds: z.array(z.string()).default([]),
  notes: z.string().optional(),
});
export type LocationEntry = z.infer<typeof LocationEntrySchema>;

export const PropEntrySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(''),
  imageRefUrl: z.string().optional(),
  assetLibraryUri: z.string().optional(),
  ownerCharacterId: z.string().optional(),
  sceneIds: z.array(z.string()).default([]),
});
export type PropEntry = z.infer<typeof PropEntrySchema>;

export const AudioMotifSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  stem: z.enum(['DX', 'BG', 'FOLEY', 'SFX', 'MX']),
  description: z.string(),
  instrumentationOrSource: z.string().optional(),
  referenceAudioUrl: z.string().optional(),
  associatedEntityIds: z.array(z.string()).optional(),
});
export type AudioMotif = z.infer<typeof AudioMotifSchema>;

export const VisualBibleSchema = z.object({
  characters: z.array(CharacterEntrySchema).default([]),
  locations: z.array(LocationEntrySchema).default([]),
  props: z.array(PropEntrySchema).default([]),
  audioMotifs: z.array(AudioMotifSchema).default([]),
  styleNotes: z.string().optional(),
  negativeAvoidanceNotes: z.array(z.string()).optional(),
});
export type VisualBible = z.infer<typeof VisualBibleSchema>;
