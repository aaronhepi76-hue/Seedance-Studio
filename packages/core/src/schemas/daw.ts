import { z } from 'zod';
import { IsoTimestampSchema } from './common.js';

export const DAWExportFormatSchema = z.enum([
  'dawproject',
  'stems-zip',
  'rpp',
  'midi',
  'otio',
  'fcpxml',
  'edl',
]);
export type DAWExportFormat = z.infer<typeof DAWExportFormatSchema>;

export const DAWTransportTypeSchema = z.enum([
  'osc',
  'webmidi-mtc',
  'http-ws-bridge',
  'watch-folder',
]);
export type DAWTransportType = z.infer<typeof DAWTransportTypeSchema>;

export const DAWPresetSchema = z.enum([
  'reaper',
  'ableton',
  'logic',
  'protools',
  'flstudio',
  'ardour',
  'garageband',
  'bitwig',
  'cubase',
  'studioone',
  'custom',
]);
export type DAWPreset = z.infer<typeof DAWPresetSchema>;

export const DAWConnectorConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  dawPreset: DAWPresetSchema,
  transport: DAWTransportTypeSchema,
  host: z.string().optional(),
  sendPort: z.number().int().min(1).max(65535).optional(),
  listenPort: z.number().int().min(1).max(65535).optional(),
  bridgeUrl: z.string().optional(),
  watchFolderPath: z.string().optional(),
  oscAddressMap: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().default(true),
});
export type DAWConnectorConfig = z.infer<typeof DAWConnectorConfigSchema>;

export const DAWSyncCommandSchema = z.object({
  connectorId: z.string().min(1),
  action: z.enum([
    'connect',
    'disconnect',
    'transport',
    'track_param',
    'push_project',
    'import_mixdown',
  ]),
  transportCmd: z.enum(['play', 'stop', 'pause', 'seek']).optional(),
  timeSec: z.number().nonnegative().optional(),
  trackIndex: z.number().int().nonnegative().optional(),
  param: z.enum(['volume', 'pan', 'mute', 'solo']).optional(),
  value: z.union([z.number(), z.boolean()]).optional(),
  exportFormat: DAWExportFormatSchema.optional(),
  mixdownPath: z.string().optional(),
});
export type DAWSyncCommand = z.infer<typeof DAWSyncCommandSchema>;

export const DAWExportResultSchema = z.object({
  exportId: z.string().min(1),
  projectId: z.string().min(1),
  format: DAWExportFormatSchema,
  assetId: z.string().min(1),
  url: z.string().min(1),
  filename: z.string().min(1),
  fileSizeBytes: z.number().int().nonnegative(),
  stemCount: z.number().int().nonnegative().optional(),
  spottingSheetIncluded: z.boolean().optional(),
  warnings: z.array(z.string()).default([]),
  createdAt: IsoTimestampSchema,
});
export type DAWExportResult = z.infer<typeof DAWExportResultSchema>;
