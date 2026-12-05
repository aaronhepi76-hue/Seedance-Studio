import type { AudioSubtype, SpottingSheet, TimelineProject, TrackKind } from '@seedance/core';
import {
  createSilentWav,
  createZip,
  escapeXml,
  parseWav,
  sanitizeXmlName,
  synthesizeAudioStemWav,
  type ZipEntryInput,
} from '../utils/index.js';
import { dbToLinear, type MixdownAssetResolver } from './mixdown.js';

export interface DAWExportInput {
  timeline: TimelineProject;
  spottingSheet?: SpottingSheet;
  assetResolver?: MixdownAssetResolver;
  bpm?: number;
  projectTitle?: string;
  includeSpottingSheet?: boolean;
}

export interface DAWBinaryExport {
  format: 'dawproject' | 'stems-zip' | 'midi';
  filename: string;
  mimeType: string;
  buffer: Buffer;
  fileCount: number;
  stemCount?: number;
  spottingSheetIncluded?: boolean;
  warnings: string[];
}

const AUDIO_KINDS = new Set<TrackKind>(['dialogue', 'sfx', 'ambience', 'music', 'master_mix']);

function safeFilenameToken(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 64) : fallback;
}

function trackKindToSubtype(kind: TrackKind): AudioSubtype {
  switch (kind) {
    case 'dialogue':
      return 'dialogue_tts';
    case 'sfx':
      return 'sfx';
    case 'ambience':
      return 'ambience';
    case 'music':
      return 'music';
    default:
      return 'mixdown';
  }
}

/**
 * Exports a spec-compliant .dawproject v1.0 ZIP archive containing metadata.xml,
 * project.xml, and real embedded 48 kHz 16-bit PCM audio/*.wav stems.
 */
export async function exportDawProjectZip(input: DAWExportInput): Promise<DAWBinaryExport> {
  const { timeline, spottingSheet } = input;
  const sampleRate: 48000 | 44100 = timeline.sampleRate ?? 48000;
  const bpm = input.bpm ?? 120.0;
  if (!Number.isFinite(bpm) || bpm < 4 || bpm > 999) {
    throw new Error(`Invalid DAWproject BPM (${bpm}): must be a finite number between 4 and 999`);
  }
  const title = sanitizeXmlName(input.projectTitle ?? timeline.name, 'Seedance Project');
  const warnings: string[] = [];

  const audioTracks = timeline.tracks.filter((t) => AUDIO_KINDS.has(t.kind));
  const zipEntries: ZipEntryInput[] = [];
  const structureTrackLines: string[] = [];
  const laneLines: string[] = [];

  // Master track
  const masterBus = timeline.mixBuses?.find((b) => b.kind === 'master');
  const masterVol = dbToLinear(masterBus?.volumeDb ?? 0).toFixed(4);
  const masterPan = (((masterBus?.pan ?? 0) + 1) / 2).toFixed(4);
  const masterMuted = masterBus?.muted ? 'true' : 'false';

  structureTrackLines.push(
    `    <Track id="track_master" name="Master" contentType="audio">`,
    `      <Channel id="ch_master" role="master" audioChannels="2" solo="false">`,
    `        <Volume id="vol_master" value="${masterVol}" unit="linear"/>`,
    `        <Pan id="pan_master" value="${masterPan}" unit="normalized"/>`,
    `        <Mute id="mute_master" value="${masterMuted}"/>`,
    `      </Channel>`,
    `    </Track>`
  );

  let embeddedAudioCount = 0;

  if (audioTracks.length === 0 || audioTracks.every((t) => t.clips.length === 0)) {
    warnings.push(
      'EMPTY_AUDIO_TIMELINE: Added default Guide track with 1.0s silent WAV for valid .dawproject structure'
    );
    const guideWav = createSilentWav(1.0, sampleRate, 2);
    const wavRelPath = 'audio/guide_silence.wav';
    zipEntries.push({ name: wavRelPath, data: guideWav, compression: 'store' });
    embeddedAudioCount += 1;

    structureTrackLines.push(
      `    <Track id="track_guide" name="Guide" contentType="audio">`,
      `      <Channel id="ch_guide" role="regular" audioChannels="2" destination="ch_master" solo="false">`,
      `        <Volume id="vol_guide" value="1.0000" unit="linear"/>`,
      `        <Pan id="pan_guide" value="0.5000" unit="normalized"/>`,
      `        <Mute id="mute_guide" value="false"/>`,
      `      </Channel>`,
      `    </Track>`
    );

    laneLines.push(
      `      <Lanes track="track_guide">`,
      `        <Clips>`,
      `          <Clip id="clip_guide" name="Guide Silence" time="0.000000" duration="1.000000" playStart="0.000000">`,
      `            <Audio sampleRate="${sampleRate}" channels="2" duration="1.000000">`,
      `              <File path="${escapeXml(wavRelPath)}" external="false"/>`,
      `            </Audio>`,
      `          </Clip>`,
      `        </Clips>`,
      `      </Lanes>`
    );
  } else {
    for (let tIdx = 0; tIdx < audioTracks.length; tIdx++) {
      const track = audioTracks[tIdx]!;
      const trackXmlId = `track_${tIdx}_${safeFilenameToken(track.id, String(tIdx))}`;
      const chXmlId = `ch_${tIdx}_${safeFilenameToken(track.id, String(tIdx))}`;
      const volLinear = dbToLinear(track.volumeDb).toFixed(4);
      const panNorm = ((track.pan + 1) / 2).toFixed(4);

      structureTrackLines.push(
        `    <Track id="${escapeXml(trackXmlId)}" name="${escapeXml(sanitizeXmlName(track.name))}" contentType="audio">`,
        `      <Channel id="${escapeXml(chXmlId)}" role="regular" audioChannels="2" destination="ch_master" solo="${track.solo ? 'true' : 'false'}">`,
        `        <Volume id="vol_${escapeXml(trackXmlId)}" value="${volLinear}" unit="linear"/>`,
        `        <Pan id="pan_${escapeXml(trackXmlId)}" value="${panNorm}" unit="normalized"/>`,
        `        <Mute id="mute_${escapeXml(trackXmlId)}" value="${track.muted ? 'true' : 'false'}"/>`,
        `      </Channel>`,
        `    </Track>`
      );

      const clipLines: string[] = [];
      for (let cIdx = 0; cIdx < track.clips.length; cIdx++) {
        const clip = track.clips[cIdx]!;
        let wavBuf: Buffer | undefined;
        if (clip.assetId && input.assetResolver) {
          wavBuf = await input.assetResolver(clip.assetId, clip, track);
        }
        const requiredAudioDurSec = Math.max(0.1, (clip.sourceInSec ?? 0) + clip.durationSec);
        if (!wavBuf) {
          warnings.push(
            `SYNTHESIZED_STEM_CLIP: Synthesized 48kHz WAV for clip "${clip.id}" on track "${track.name}"`
          );
          wavBuf = synthesizeAudioStemWav({
            durationSec: requiredAudioDurSec,
            sampleRate,
            channels: 2,
            subtype: trackKindToSubtype(track.kind),
            seedKey: `${track.id}:${clip.id}:${clip.label}`,
          });
        }

        const parsed = parseWav(wavBuf);
        const audioDur = parsed.valid && parsed.metadata ? parsed.metadata.durationSec : requiredAudioDurSec;
        const audioRate = parsed.valid && parsed.metadata ? parsed.metadata.sampleRate : sampleRate;
        const audioChannels = parsed.valid && parsed.metadata ? parsed.metadata.channels : 2;

        const wavName = `${String(tIdx + 1).padStart(2, '0')}_${safeFilenameToken(track.kind, 'trk')}_${String(cIdx + 1).padStart(2, '0')}_${safeFilenameToken(clip.id, 'clip')}.wav`;
        const wavRelPath = `audio/${wavName}`;
        zipEntries.push({ name: wavRelPath, data: wavBuf, compression: 'store' });
        embeddedAudioCount += 1;

        const fadeInAttr = clip.fadeInSec ? ` fadeInTime="${clip.fadeInSec.toFixed(6)}"` : '';
        const fadeOutAttr = clip.fadeOutSec ? ` fadeOutTime="${clip.fadeOutSec.toFixed(6)}"` : '';

        clipLines.push(
          `          <Clip id="${escapeXml(sanitizeXmlName(clip.id))}" name="${escapeXml(sanitizeXmlName(clip.label))}" time="${clip.startSec.toFixed(6)}" duration="${clip.durationSec.toFixed(6)}" playStart="${(clip.sourceInSec ?? 0).toFixed(6)}"${fadeInAttr}${fadeOutAttr}>`,
          `            <Audio sampleRate="${audioRate}" channels="${audioChannels}" duration="${audioDur.toFixed(6)}">`,
          `              <File path="${escapeXml(wavRelPath)}" external="false"/>`,
          `            </Audio>`,
          `          </Clip>`
        );
      }

      laneLines.push(
        `      <Lanes track="${escapeXml(trackXmlId)}">`,
        `        <Clips>`,
        ...clipLines,
        `        </Clips>`,
        `      </Lanes>`
      );
    }
  }

  // Markers from timeline + spotting cues
  const markerLines: string[] = [];
  for (const m of timeline.markers) {
    markerLines.push(
      `        <Marker id="${escapeXml(sanitizeXmlName(m.id))}" name="${escapeXml(sanitizeXmlName(m.label))}" time="${m.timeSec.toFixed(6)}"/>`
    );
  }
  if (spottingSheet) {
    for (const cue of spottingSheet.cues) {
      const timeSec = cue.framesIn / (spottingSheet.fps || 24);
      markerLines.push(
        `        <Marker id="cue_${escapeXml(sanitizeXmlName(cue.cueId))}" name="${escapeXml(sanitizeXmlName(`[${cue.cueId}] ${cue.stem}: ${cue.description}`))}" time="${timeSec.toFixed(6)}"/>`
      );
    }
  }

  const metadataXml = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<MetaData>`,
    `  <Title>${escapeXml(title)}</Title>`,
    `  <Artist>Seedance Director Studio</Artist>`,
    `  <Comment>${escapeXml(`Exported from Seedance Studio (${timeline.fps}fps, ${sampleRate}Hz)`)}</Comment>`,
    `</MetaData>`,
    '',
  ].join('\n');

  const projectXml = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<Project version="1.0">`,
    `  <Application name="Seedance Director Studio" version="0.1.0"/>`,
    `  <Transport>`,
    `    <Tempo id="tempo" value="${bpm.toFixed(2)}" unit="bpm"/>`,
    `    <TimeSignature id="timesig" numerator="4" denominator="4"/>`,
    `  </Transport>`,
    `  <Structure>`,
    ...structureTrackLines,
    `  </Structure>`,
    `  <Arrangement id="arrangement">`,
    `    <Lanes timeUnit="seconds">`,
    ...(markerLines.length > 0
      ? [`      <Markers>`, ...markerLines, `      </Markers>`]
      : [`      <Markers/>`]),
    ...laneLines,
    `    </Lanes>`,
    `  </Arrangement>`,
    `  <Scenes/>`,
    `</Project>`,
    '',
  ].join('\n');

  const allEntries: ZipEntryInput[] = [
    { name: 'metadata.xml', data: metadataXml, compression: 'deflate' },
    { name: 'project.xml', data: projectXml, compression: 'deflate' },
    ...zipEntries,
  ];

  const buffer = createZip(allEntries);
  const safeBase = safeFilenameToken(title, 'seedance_project');

  return {
    format: 'dawproject',
    filename: `${safeBase}.dawproject`,
    mimeType: 'application/vnd.bitwig.dawproject',
    buffer,
    fileCount: allEntries.length,
    stemCount: embeddedAudioCount,
    spottingSheetIncluded: Boolean(spottingSheet),
    warnings,
  };
}
