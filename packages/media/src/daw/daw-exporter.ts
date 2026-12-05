import type { DAWExportFormat } from '@seedance/core';
import { NLEExporter, type AssetLookup } from '../nle/nle-exporter.js';
import {
  exportDawProjectZip,
  type DAWBinaryExport,
  type DAWExportInput,
} from './dawproject.js';
import { exportMidiMarkers } from './midi.js';
import { exportReaperRpp, type DAWTextExport } from './reaper-rpp.js';
import { exportWavStemBundleZip } from './stem-bundle.js';

export interface DAWExportUnifiedInput extends DAWExportInput {
  format: DAWExportFormat;
  assets?: AssetLookup;
}

export interface DAWExportOutput {
  format: DAWExportFormat;
  filename: string;
  mimeType: string;
  buffer: Buffer;
  content?: string;
  fileCount: number;
  stemCount?: number;
  spottingSheetIncluded?: boolean;
  warnings: string[];
}

function safeToken(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 64) : 'seedance_timeline';
}

export class DAWExporter {
  private readonly nleExporter: NLEExporter;

  constructor(options?: { nleExporter?: NLEExporter }) {
    this.nleExporter = options?.nleExporter ?? new NLEExporter();
  }

  public async exportDawProject(input: DAWExportInput): Promise<DAWBinaryExport> {
    return exportDawProjectZip(input);
  }

  public async exportStemBundle(input: DAWExportInput): Promise<DAWBinaryExport> {
    return exportWavStemBundleZip(input);
  }

  public async exportReaperRpp(input: DAWExportInput): Promise<DAWTextExport> {
    return exportReaperRpp(input);
  }

  public async exportMidi(input: DAWExportInput): Promise<DAWBinaryExport> {
    return exportMidiMarkers(input);
  }

  /**
   * Unified dispatcher handling all 7 canonical DAWExportFormat values:
   * 'dawproject' | 'stems-zip' | 'rpp' | 'midi' | 'otio' | 'fcpxml' | 'edl'.
   */
  public async export(input: DAWExportUnifiedInput): Promise<DAWExportOutput> {
    const safeBase = safeToken(input.projectTitle ?? input.timeline.name);

    switch (input.format) {
      case 'dawproject': {
        const res = await this.exportDawProject(input);
        return res;
      }
      case 'stems-zip': {
        const res = await this.exportStemBundle(input);
        return res;
      }
      case 'midi': {
        const res = await this.exportMidi(input);
        return res;
      }
      case 'rpp': {
        const res = await this.exportReaperRpp(input);
        return {
          format: 'rpp',
          filename: res.filename,
          mimeType: res.mimeType,
          buffer: Buffer.from(res.content, 'utf8'),
          content: res.content,
          fileCount: res.fileCount,
          warnings: res.warnings,
        };
      }
      case 'otio': {
        const content = this.nleExporter.exportOtio(input.timeline, input.assets);
        return {
          format: 'otio',
          filename: `${safeBase}.otio`,
          mimeType: 'application/json',
          buffer: Buffer.from(content, 'utf8'),
          content,
          fileCount: 1,
          warnings: [],
        };
      }
      case 'fcpxml': {
        const content = this.nleExporter.exportFcpxml(input.timeline, input.assets);
        return {
          format: 'fcpxml',
          filename: `${safeBase}.fcpxml`,
          mimeType: 'application/xml',
          buffer: Buffer.from(content, 'utf8'),
          content,
          fileCount: 1,
          warnings: [],
        };
      }
      case 'edl': {
        const content = this.nleExporter.exportEdl(input.timeline, input.assets);
        return {
          format: 'edl',
          filename: `${safeBase}.edl`,
          mimeType: 'text/plain; charset=utf-8',
          buffer: Buffer.from(content, 'utf8'),
          content,
          fileCount: 1,
          warnings: [],
        };
      }
    }
  }
}
