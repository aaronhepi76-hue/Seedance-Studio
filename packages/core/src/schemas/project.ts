import { z } from 'zod';
import { ChatMessageSchema } from './chat.js';
import {
  AudioModeSchema,
  IsoTimestampSchema,
  ProjectAspectRatioSchema,
  ResolutionSchema,
} from './common.js';
import { DAWConnectorConfigSchema } from './daw.js';
import { AssetRecordSchema } from './media.js';
import { ScreenplayASTSchema, ScreenplayFormatSourceSchema } from './screenplay.js';
import { SceneSchema, ShotSchema } from './shot.js';
import { SpottingSheetCueSchema } from './spotting.js';
import { TimelineProjectSchema } from './timeline.js';
import { VisualBibleSchema } from './visual-bible.js';

export const GlobalStyleSchema = z.object({
  aspectRatio: ProjectAspectRatioSchema.default('16:9'),
  fps: z.literal(24).default(24),
  resolution: ResolutionSchema.default('1080p'),
  colorGrade: z.string().default('natural cinematic color with balanced shadow detail'),
  lensPackage: z.string().default('spherical cinema primes (35mm/50mm/85mm)'),
  filmTexture: z.string().default('subtle organic 35mm film grain'),
  audioMode: AudioModeSchema.default('native_full'),
});
export type GlobalStyle = z.infer<typeof GlobalStyleSchema>;

export const ScreenplayProjectSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  formatSource: ScreenplayFormatSourceSchema.default('fountain'),
  rawScreenplay: z.string().optional(),
  screenplayAst: ScreenplayASTSchema.optional(),
  targetModelProfile: z.string().default('seedance-2.5'),
  globalStyle: GlobalStyleSchema.default({}),
  visualBible: VisualBibleSchema.default({}),
  scenes: z.array(SceneSchema).default([]),
  shots: z.array(ShotSchema).default([]),
  spottingSheet: z.array(SpottingSheetCueSchema).default([]),
  timeline: TimelineProjectSchema.optional(),
  assets: z.array(AssetRecordSchema).default([]),
  dawConnectors: z.array(DAWConnectorConfigSchema).default([]),
  chatHistory: z.array(ChatMessageSchema).default([]),
  activeWorkflowIds: z.array(z.string()).default([]),
  revision: z.number().int().min(1).default(1),
});
export type ScreenplayProject = z.infer<typeof ScreenplayProjectSchema>;
