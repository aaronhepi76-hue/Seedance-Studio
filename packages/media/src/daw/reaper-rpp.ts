import { createHash } from 'node:crypto';
import type { TrackKind } from '@seedance/core';
import type { DAWExportInput } from './dawproject.js';
import { dbToLinear } from './mixdown.js';

export interface DAWTextExport {
  format: 'rpp' | 'otio' | 'fcpxml' | 'edl';
  filename: string;
  mimeType: string;
  content: string;
  fileCount: number;
  warnings: string[];
}

const AUDIO_KINDS = new Set<TrackKind>(['dialogue', 'sfx', 'ambience', 'music', 'master_mix']);

/**
 * Quotes a string safely for REAPER .rpp project files so whitespace, quotes, and newlines
 * never corrupt chunk nesting.
 */
export function quoteRppString(value: string): string {
  const singleLine = value.replace(/[\r\n]+/g, ' ').trim();
  if (singleLine.length === 0) return '""';
  const needsQuoting = /[\s"'`]/.test(singleLine);
  if (!needsQuoting) return singleLine;
  if (!singleLine.includes('"')) return `"${singleLine}"`;
  if (!singleLine.includes("'")) return `'${singleLine}'`;
  const noBackticks = singleLine.replace(/`/g, "'");
  return `\`${noBackticks}\``;
}

function deterministicGuid(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex').toUpperCase();
  return `{${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}}`;
}

function safeToken(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 64) : 'seedance_project';
}

/**
 * Generates a valid REAPER .rpp project file with TEMPO, SAMPLERATE, MARKER entries,
 * audio TRACK chunks, and ITEM/SOURCE WAVE blocks.
 */
export async function exportReaperRpp(input: DAWExportInput): Promise<DAWTextExport> {
  const { timeline, spottingSheet } = input;
  const sampleRate = timeline.sampleRate ?? 48000;
  const bpm = input.bpm ?? 120;
  if (!Number.isFinite(bpm) || bpm < 4 || bpm > 999) {
    throw new Error(`Invalid REAPER RPP BPM (${bpm}): must be a finite number between 4 and 999`);
  }
  const warnings: string[] = [];

  const lines: string[] = [
    `<REAPER_PROJECT 0.1 "7.0" 1735689600`,
    `  RIPPLE 0`,
    `  GROUPOVERRIDE 0 0 0`,
    `  AUTOXFADE 1`,
    `  SAMPLERATE ${sampleRate} 0 0`,
    `  TEMPO ${bpm.toFixed(3)} 4 4`,
    `  PROJOFFS 0 0 0`,
    `  MAXPROJLEN 0 600`,
    `  RENDER_FMT 0 2 ${sampleRate}`,
  ];

  // Markers from timeline + spotting cues
  let markerId = 1;
  for (const m of timeline.markers) {
    lines.push(`  MARKER ${markerId++} ${m.timeSec.toFixed(6)} ${quoteRppString(m.label)} 0 0 1 R`);
  }
  if (spottingSheet) {
    for (const cue of spottingSheet.cues) {
      const tSec = cue.framesIn / (spottingSheet.fps || 24);
      const label = `[${cue.cueId}] ${cue.stem}: ${cue.description}`;
      lines.push(`  MARKER ${markerId++} ${tSec.toFixed(6)} ${quoteRppString(label)} 0 0 1 R`);
    }
  }

  const audioTracks = timeline.tracks.filter((t) => AUDIO_KINDS.has(t.kind));
  if (audioTracks.length === 0) {
    warnings.push('EMPTY_AUDIO_TRACKS: No audio tracks present; exported empty REAPER project');
  }

  for (const track of audioTracks) {
    const volLinear = dbToLinear(track.volumeDb);
    const muteFlag = track.muted ? 1 : 0;
    const soloFlag = track.solo ? 2 : 0;
    lines.push(
      `  <TRACK ${deterministicGuid(`track:${timeline.id}:${track.id}`)}`,
      `    NAME ${quoteRppString(track.name)}`,
      `    VOLPAN ${volLinear.toFixed(6)} ${track.pan.toFixed(6)} -1 -1 1`,
      `    MUTESOLO ${muteFlag} ${soloFlag} 0`,
      `    ISBUS 0 0`
    );

    const sortedClips = [...track.clips].sort((a, b) => a.startSec - b.startSec);
    for (const clip of sortedClips) {
      const clipVol = dbToLinear(clip.volumeDb ?? 0);
      const wavePath = clip.assetId
        ? `audio/${safeToken(clip.assetId)}.wav`
        : `audio/${safeToken(clip.id)}.wav`;
      lines.push(
        `    <ITEM`,
        `      POSITION ${clip.startSec.toFixed(6)}`,
        `      LENGTH ${clip.durationSec.toFixed(6)}`,
        `      LOOP 0`,
        `      SOFFS ${(clip.sourceInSec ?? 0).toFixed(6)}`,
        `      PLAYRATE ${clip.speed.toFixed(6)} 1 0 -1 0 0.0025`,
        `      FADEIN 1 ${(clip.fadeInSec ?? 0).toFixed(6)} 0 1 0 0 0`,
        `      FADEOUT 1 ${(clip.fadeOutSec ?? 0).toFixed(6)} 0 1 0 0 0`,
        `      VOLPAN ${clipVol.toFixed(6)} ${(clip.pan ?? 0).toFixed(6)} 1 -1`,
        `      NAME ${quoteRppString(clip.label)}`,
        `      GUID ${deterministicGuid(`item:${timeline.id}:${clip.id}`)}`,
        `      <SOURCE WAVE`,
        `        FILE ${quoteRppString(wavePath)}`,
        `      >`,
        `    >`
      );
    }

    lines.push(`  >`);
  }

  lines.push(`>`, '');
  const content = lines.join('\n');
  const safeBase = safeToken(input.projectTitle ?? timeline.name);

  return {
    format: 'rpp',
    filename: `${safeBase}.rpp`,
    mimeType: 'text/plain; charset=utf-8',
    content,
    fileCount: 1,
    warnings,
  };
}
