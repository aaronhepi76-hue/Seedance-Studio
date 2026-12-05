import { z } from 'zod';

export const ScreenplayFormatSourceSchema = z.enum([
  'fountain',
  'fdx',
  'markdown',
  'plaintext',
]);
export type ScreenplayFormatSource = z.infer<typeof ScreenplayFormatSourceSchema>;
export type ScreenplayFormat = ScreenplayFormatSource;

export const ScreenplayElementTypeSchema = z.enum([
  'scene_heading',
  'action',
  'character',
  'parenthetical',
  'dialogue',
  'transition',
  'centered',
  'lyric',
  'page_break',
  'section',
  'synopsis',
  'note',
  'boneyard',
  'shot',
  'cast_list',
  'general',
  'new_act',
  'end_of_act',
]);
export type ScreenplayElementType = z.infer<typeof ScreenplayElementTypeSchema>;

export const IntExtSchema = z.enum(['INT', 'EXT', 'INT/EXT', 'EST', 'UNKNOWN']);
export type IntExt = z.infer<typeof IntExtSchema>;

export const TextRunSchema = z.object({
  text: z.string(),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
  revisionId: z.string().optional(),
});
export type TextRun = z.infer<typeof TextRunSchema>;

export const ScreenplayElementSchema = z.object({
  id: z.string(),
  type: ScreenplayElementTypeSchema,
  text: z.string(),
  rawText: z.string(),
  lineStart: z.number().int().min(1),
  lineEnd: z.number().int().min(1),
  forced: z.boolean().optional(),
  runs: z.array(TextRunSchema).optional(),
  inlineNotes: z.array(z.string()).optional(),
  sceneNumber: z.string().optional(),
  intExt: IntExtSchema.optional(),
  location: z.string().optional(),
  timeOfDay: z.string().optional(),
  omitted: z.boolean().optional(),
  characterName: z.string().optional(),
  characterExtensions: z.array(z.string()).optional(),
  isDualDialogue: z.boolean().optional(),
  dualDialogueGroupId: z.string().optional(),
  dualDialoguePosition: z.enum(['left', 'right']).optional(),
  sectionDepth: z.number().int().min(1).max(6).optional(),
  fdxType: z.string().optional(),
  isShotLine: z.boolean().optional(),
  startsNewPage: z.boolean().optional(),
  fdxPageEighths: z.number().int().min(1).optional(),
  fdxSceneTitle: z.string().optional(),
  fdxArcBeats: z
    .array(z.object({ name: z.string(), text: z.string() }))
    .optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type ScreenplayElement = z.infer<typeof ScreenplayElementSchema>;

export const TitlePageSchema = z.object({
  title: z.string().optional(),
  credit: z.string().optional(),
  authors: z.array(z.string()).optional(),
  source: z.string().optional(),
  draftDate: z.string().optional(),
  contact: z.string().optional(),
  copyright: z.string().optional(),
  notes: z.string().optional(),
  custom: z.record(z.string(), z.string()).default({}),
});
export type TitlePage = z.infer<typeof TitlePageSchema>;

export const SceneNodeSchema = z.object({
  sceneId: z.string(),
  sceneNumber: z.string(),
  slugline: z.string(),
  intExt: IntExtSchema,
  location: z.string(),
  timeOfDay: z.string(),
  omitted: z.boolean().default(false),
  synopsis: z.string().optional(),
  sectionPath: z.array(z.string()).default([]),
  elementRange: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]),
  elements: z.array(ScreenplayElementSchema),
  directorNotes: z.array(z.string()).default([]),
  pageEighths: z.number().int().min(1).default(1),
  estimatedDurationSec: z.number().nonnegative().default(8),
  fdxPageEighths: z.number().int().min(1).optional(),
  fdxSceneTitle: z.string().optional(),
  fdxArcBeats: z
    .array(z.object({ name: z.string(), text: z.string() }))
    .optional(),
});
export type SceneNode = z.infer<typeof SceneNodeSchema>;

export const FdxTagEntrySchema = z.object({
  category: z.string(),
  label: z.string(),
  sceneIds: z.array(z.string()).default([]),
});
export type FdxTagEntry = z.infer<typeof FdxTagEntrySchema>;

export const ParseWarningSchema = z.object({
  code: z.string(),
  severity: z.enum(['info', 'warning', 'error']),
  line: z.number().int().min(1).optional(),
  column: z.number().int().min(1).optional(),
  message: z.string(),
  confidence: z.number().min(0).max(1).optional(),
});
export type ParseWarning = z.infer<typeof ParseWarningSchema>;

export const FdxConversionFidelityReportSchema = z.object({
  fdxVersion: z.string(),
  documentType: z.string(),
  preserved: z.array(
    z.object({
      feature: z.string(),
      count: z.number().int().nonnegative(),
      details: z.string().optional(),
    })
  ),
  approximated: z.array(
    z.object({
      feature: z.string(),
      count: z.number().int().nonnegative(),
      note: z.string(),
    })
  ),
  dropped: z.array(
    z.object({
      feature: z.string(),
      count: z.number().int().nonnegative(),
      reason: z.string(),
    })
  ),
  omittedScenesCount: z.number().int().nonnegative(),
  dualDialogueCount: z.number().int().nonnegative().default(0),
  scriptNotesCount: z.number().int().nonnegative().default(0),
  revisionIdsFound: z.array(z.string()),
  lockedPageNumbersPreserved: z.boolean(),
});
export type FdxConversionFidelityReport = z.infer<typeof FdxConversionFidelityReportSchema>;

export const BoneyardBlockSchema = z.object({
  text: z.string(),
  lineStart: z.number().int().min(1),
  lineEnd: z.number().int().min(1),
});
export type BoneyardBlock = z.infer<typeof BoneyardBlockSchema>;

export const ScreenplayStatsSchema = z.object({
  totalLines: z.number().int().nonnegative(),
  totalScenes: z.number().int().nonnegative(),
  activeScenes: z.number().int().nonnegative(),
  omittedScenes: z.number().int().nonnegative(),
  dialogueLineCount: z.number().int().nonnegative(),
  estimatedPageEighths: z.number().int().nonnegative(),
  estimatedTotalDurationSec: z.number().nonnegative(),
});
export type ScreenplayStats = z.infer<typeof ScreenplayStatsSchema>;

export const ScreenplayASTSchema = z.object({
  format: ScreenplayFormatSourceSchema,
  titlePage: TitlePageSchema,
  elements: z.array(ScreenplayElementSchema),
  scenes: z.array(SceneNodeSchema),
  boneyardBlocks: z.array(BoneyardBlockSchema).default([]),
  fdxTags: z.array(FdxTagEntrySchema).default([]),
  warnings: z.array(ParseWarningSchema).default([]),
  fidelityReport: FdxConversionFidelityReportSchema.optional(),
  stats: ScreenplayStatsSchema,
});
export type ScreenplayAST = z.infer<typeof ScreenplayASTSchema>;
