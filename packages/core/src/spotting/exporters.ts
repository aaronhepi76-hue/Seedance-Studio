import type { SpottingSheet } from '../schemas/index.js';
import { SpottingSheetSchema } from '../schemas/index.js';

function escapeCsvCell(value: string | number | undefined): string {
  const str = value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

const CSV_HEADERS = [
  'Cue ID',
  'Reel',
  'Stem',
  'TC In',
  'TC Out',
  'Duration Frames',
  'Duration Sec',
  'Scene',
  'Shot',
  'Audio Source',
  'Sync Tolerance (+/- Frames)',
  'Description',
  'Notes',
];

/**
 * Exports a SpottingSheet to strict RFC-4180 CSV format.
 */
export function exportSpottingSheetCsv(sheet: SpottingSheet): string {
  const rows: string[] = [CSV_HEADERS.map(escapeCsvCell).join(',')];

  for (const cue of sheet.cues) {
    rows.push(
      [
        cue.cueId,
        cue.reel,
        cue.stem,
        cue.tcIn,
        cue.tcOut,
        cue.durationFrames,
        cue.durationSec,
        cue.sceneId,
        cue.shotCode || cue.shotId,
        cue.audioSource,
        cue.syncToleranceFrames,
        cue.description,
        cue.notes ?? '',
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }

  return `${rows.join('\n')}\n`;
}

/**
 * Exports a SpottingSheet to canonical validated JSON.
 */
export function exportSpottingSheetJson(sheet: SpottingSheet): string {
  const validated = SpottingSheetSchema.parse(sheet);
  return JSON.stringify(validated, null, 2);
}
