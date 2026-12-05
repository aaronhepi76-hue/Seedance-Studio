import { existsSync, realpathSync } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  ClipTransition,
  TimelineClip,
  TimelineProject,
  TimelineTrack,
  TrackKind,
} from '@seedance/core';
import { defaultExecFile } from '../providers/http-utils.js';
import type { ExecFileLike } from '../providers/types.js';
import { TimelineError } from './timeline-engine.js';

export interface FfmpegProbeResult {
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  ffmpegVersion?: string;
  ffprobeVersion?: string;
  encoders: string[];
  filters: string[];
  defaultFontPath?: string;
  cjkFontPath?: string;
}

export interface MediaFileProbe {
  filePath: string;
  durationSec: number;
  width?: number;
  height?: number;
  fps?: number;
  hasVideo: boolean;
  hasAudio: boolean;
  sampleRate?: number;
  channels?: number;
  videoCodec?: string;
  audioCodec?: string;
  pixelFormat?: string;
  fileSizeBytes: number;
}

export interface TimelineAssetInput {
  assetId: string;
  localPath: string;
  kind: 'image' | 'video' | 'audio';
  durationSec?: number;
  hasAudio?: boolean;
  filename?: string;
  url?: string;
}

export interface RenderOptions {
  outputPath: string;
  scriptPath?: string;
  resolution?: '480p' | '720p' | '1080p';
  width?: number;
  height?: number;
  fps?: number;
  preset?: 'ultrafast' | 'veryfast' | 'fast' | 'medium';
  crf?: number;
  audioBitrate?: string;
  ffmpegBin?: string;
  ffprobeBin?: string;
  skipExecute?: boolean;
}

export interface CompiledFilterGraph {
  inputs: Array<{ args: string[]; filePath: string; kind: 'image' | 'video' | 'audio'; hasAudio: boolean }>;
  filterComplex: string;
  videoMap: string;
  audioMap: string;
  ffmpegArgs: string[];
  renderScriptSh: string;
  totalDurationSec: number;
  targetWidth: number;
  targetHeight: number;
  targetFps: number;
  sampleRate: number;
  warnings: string[];
  inputPaths: string[];
}

export interface RenderResult {
  ok: boolean;
  engine: 'ffmpeg' | 'fallback';
  outputPath?: string;
  scriptPath?: string;
  renderScriptSh: string;
  filterComplex: string;
  ffmpegArgs: string[];
  probe?: MediaFileProbe;
  warnings: string[];
  diagnostics: {
    ffmpegAvailable: boolean;
    ffprobeAvailable: boolean;
    ffmpegVersion?: string;
    exitCode?: number;
    stderr?: string;
    errorCode?: string;
    message?: string;
  };
}

const LATIN_FONT_CANDIDATES = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
  '/usr/share/fonts/truetype/freefont/FreeSans.ttf',
  '/System/Library/Fonts/Helvetica.ttc',
];

const CJK_FONT_CANDIDATES = [
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
];

const AUDIO_CAPABLE_KINDS = new Set<TrackKind>([
  'video',
  'dialogue',
  'sfx',
  'ambience',
  'music',
  'master_mix',
]);

const DEDICATED_AUDIO_KINDS = new Set<TrackKind>([
  'dialogue',
  'sfx',
  'ambience',
  'music',
  'master_mix',
]);

/**
 * Builds an array of FFmpeg `atempo=...` filters satisfying FFmpeg's [0.5, 2.0] per-stage bound.
 */
export function buildAtempoChain(speed: number): string[] {
  const clamped = Math.max(0.25, Math.min(4.0, Number.isFinite(speed) ? speed : 1.0));
  if (Math.abs(clamped - 1.0) < 1e-4) return [];

  const chain: string[] = [];
  let rem = clamped;
  while (rem > 2.0 + 1e-4) {
    chain.push('atempo=2.0');
    rem /= 2.0;
  }
  while (rem < 0.5 - 1e-4) {
    chain.push('atempo=0.5');
    rem /= 0.5;
  }
  if (Math.abs(rem - 1.0) > 1e-4) {
    const formatted = Math.abs(rem - 0.5) < 1e-6 ? '0.5' : Math.abs(rem - 2.0) < 1e-6 ? '2.0' : rem.toFixed(6);
    chain.push(`atempo=${formatted}`);
  }
  return chain;
}

/**
 * Escapes overlay text for FFmpeg `drawtext` with `expansion=none`.
 */
export function escapeDrawtext(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "'\\''")
    .replace(/\r?\n/g, ' ');
}

function escapeFilterPath(filePath: string): string {
  return filePath.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

/**
 * Exact set of 140 lowercased named colors supported by FFmpeg libavutil/parseutils.c (`ffmpeg -colors`).
 */
const FFMPEG_NAMED_COLORS: ReadonlySet<string> = new Set([
  'aliceblue', 'antiquewhite', 'aqua', 'aquamarine', 'azure',
  'beige', 'bisque', 'black', 'blanchedalmond', 'blue',
  'blueviolet', 'brown', 'burlywood', 'cadetblue', 'chartreuse',
  'chocolate', 'coral', 'cornflowerblue', 'cornsilk', 'crimson',
  'cyan', 'darkblue', 'darkcyan', 'darkgoldenrod', 'darkgray',
  'darkgreen', 'darkkhaki', 'darkmagenta', 'darkolivegreen', 'darkorange',
  'darkorchid', 'darkred', 'darksalmon', 'darkseagreen', 'darkslateblue',
  'darkslategray', 'darkturquoise', 'darkviolet', 'deeppink', 'deepskyblue',
  'dimgray', 'dodgerblue', 'firebrick', 'floralwhite', 'forestgreen',
  'fuchsia', 'gainsboro', 'ghostwhite', 'gold', 'goldenrod',
  'gray', 'green', 'greenyellow', 'honeydew', 'hotpink',
  'indianred', 'indigo', 'ivory', 'khaki', 'lavender',
  'lavenderblush', 'lawngreen', 'lemonchiffon', 'lightblue', 'lightcoral',
  'lightcyan', 'lightgoldenrodyellow', 'lightgreen', 'lightgrey', 'lightpink',
  'lightsalmon', 'lightseagreen', 'lightskyblue', 'lightslategray', 'lightsteelblue',
  'lightyellow', 'lime', 'limegreen', 'linen', 'magenta',
  'maroon', 'mediumaquamarine', 'mediumblue', 'mediumorchid', 'mediumpurple',
  'mediumseagreen', 'mediumslateblue', 'mediumspringgreen', 'mediumturquoise', 'mediumvioletred',
  'midnightblue', 'mintcream', 'mistyrose', 'moccasin', 'navajowhite',
  'navy', 'oldlace', 'olive', 'olivedrab', 'orange',
  'orangered', 'orchid', 'palegoldenrod', 'palegreen', 'paleturquoise',
  'palevioletred', 'papayawhip', 'peachpuff', 'peru', 'pink',
  'plum', 'powderblue', 'purple', 'red', 'rosybrown',
  'royalblue', 'saddlebrown', 'salmon', 'sandybrown', 'seagreen',
  'seashell', 'sienna', 'silver', 'skyblue', 'slateblue',
  'slategray', 'snow', 'springgreen', 'steelblue', 'tan',
  'teal', 'thistle', 'tomato', 'turquoise', 'violet',
  'wheat', 'white', 'whitesmoke', 'yellow', 'yellowgreen',
]);

const FFMPEG_ALPHA_PATTERN = '(?:0(?:\\.\\d+)?|1(?:\\.0+)?|\\.\\d+)';
const FFMPEG_HEX_COLOR_RE = new RegExp(
  `^(?:#|0x)(?:[0-9a-fA-F]{6}(?:@${FFMPEG_ALPHA_PATTERN})?|[0-9a-fA-F]{8})$`
);
const FFMPEG_NAMED_COLOR_RE = new RegExp(`^([a-zA-Z]+)(?:@(${FFMPEG_ALPHA_PATTERN}))?$`);

function sanitizeColor(color: string): string {
  const trimmed = color.trim();
  if (FFMPEG_HEX_COLOR_RE.test(trimmed)) {
    return trimmed;
  }
  const namedMatch = FFMPEG_NAMED_COLOR_RE.exec(trimmed);
  if (namedMatch && FFMPEG_NAMED_COLORS.has(namedMatch[1]!.toLowerCase())) {
    return trimmed;
  }
  return 'white';
}

function shellQuote(arg: string): string {
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}

function canonicalizePath(filePath: string): string {
  const resolved = path.resolve(filePath);
  if (existsSync(resolved)) {
    try {
      return realpathSync(resolved);
    } catch {
      return resolved;
    }
  }
  const dir = path.dirname(resolved);
  if (existsSync(dir)) {
    try {
      return path.join(realpathSync(dir), path.basename(resolved));
    } catch {
      return resolved;
    }
  }
  return resolved;
}

/**
 * Guarantees that the rendered output path NEVER overwrites any source input file.
 */
export function assertOutputDoesNotOverwriteInputs(
  outputPath: string,
  inputPaths: readonly string[]
): void {
  const canonOut = canonicalizePath(outputPath);
  for (const inputPath of inputPaths) {
    const canonIn = canonicalizePath(inputPath);
    if (canonOut === canonIn) {
      throw new TimelineError(
        'OUTPUT_OVERWRITES_INPUT',
        `Render output path "${outputPath}" would overwrite source input file "${inputPath}"`
      );
    }
  }
}

export async function probeFfmpeg(
  ffmpegBin = 'ffmpeg',
  ffprobeBin = 'ffprobe',
  execFileImpl: ExecFileLike = defaultExecFile
): Promise<FfmpegProbeResult> {
  let ffmpegAvailable = false;
  let ffprobeAvailable = false;
  let ffmpegVersion: string | undefined;
  let ffprobeVersion: string | undefined;
  const encoders: string[] = [];
  const filters: string[] = [];

  try {
    const res = await execFileImpl(ffmpegBin, ['-version'], { timeout: 5000 });
    ffmpegAvailable = true;
    const first = res.stdout.split(/\r?\n/)[0]?.trim();
    if (first) ffmpegVersion = first;
  } catch {
    ffmpegAvailable = false;
  }

  try {
    const res = await execFileImpl(ffprobeBin, ['-version'], { timeout: 5000 });
    ffprobeAvailable = true;
    const first = res.stdout.split(/\r?\n/)[0]?.trim();
    if (first) ffprobeVersion = first;
  } catch {
    ffprobeAvailable = false;
  }

  if (ffmpegAvailable) {
    try {
      const enc = await execFileImpl(ffmpegBin, ['-hide_banner', '-encoders'], { timeout: 5000 });
      for (const line of enc.stdout.split(/\r?\n/)) {
        const m = /^\s+[VAS.][F.][S.][X.][B.][D.]\s+(\S+)/.exec(line);
        if (m?.[1]) encoders.push(m[1]);
      }
    } catch {
      // non-fatal
    }

    try {
      const flt = await execFileImpl(ffmpegBin, ['-hide_banner', '-filters'], { timeout: 5000 });
      for (const line of flt.stdout.split(/\r?\n/)) {
        const m = /^\s+[T.][S.][C.]\s+(\S+)\s+/.exec(line);
        if (m?.[1]) filters.push(m[1]);
      }
    } catch {
      // non-fatal
    }
  }

  const defaultFontPath = LATIN_FONT_CANDIDATES.find((p) => existsSync(p));
  const cjkFontPath = CJK_FONT_CANDIDATES.find((p) => existsSync(p));

  return {
    ffmpegAvailable,
    ffprobeAvailable,
    ffmpegVersion,
    ffprobeVersion,
    encoders,
    filters,
    defaultFontPath,
    cjkFontPath,
  };
}

export async function probeMediaFile(
  filePath: string,
  ffprobeBin = 'ffprobe',
  execFileImpl: ExecFileLike = defaultExecFile
): Promise<MediaFileProbe> {
  const st = await stat(filePath);
  const res = await execFileImpl(
    ffprobeBin,
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { timeout: 10_000 }
  );

  const parsed = JSON.parse(res.stdout) as {
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      r_frame_rate?: string;
      pix_fmt?: string;
      sample_rate?: string;
      channels?: number;
      duration?: string;
    }>;
    format?: { duration?: string };
  };

  const vStream = parsed.streams?.find((s) => s.codec_type === 'video');
  const aStream = parsed.streams?.find((s) => s.codec_type === 'audio');

  let fps: number | undefined;
  if (vStream?.r_frame_rate && vStream.r_frame_rate.includes('/')) {
    const [num, den] = vStream.r_frame_rate.split('/').map(Number);
    if (num && den && den > 0) fps = num / den;
  }

  const rawDur =
    parsed.format?.duration ?? vStream?.duration ?? aStream?.duration ?? '0';
  const durationSec = Number.parseFloat(rawDur) || 0;

  return {
    filePath,
    durationSec,
    width: vStream?.width,
    height: vStream?.height,
    fps,
    hasVideo: Boolean(vStream),
    hasAudio: Boolean(aStream),
    sampleRate: aStream?.sample_rate ? Number.parseInt(aStream.sample_rate, 10) : undefined,
    channels: aStream?.channels,
    videoCodec: vStream?.codec_name,
    audioCodec: aStream?.codec_name,
    pixelFormat: vStream?.pix_fmt,
    fileSizeBytes: st.size,
  };
}

function mapXfadeTransition(type: ClipTransition['type']): string {
  switch (type) {
    case 'fade_to_black':
      return 'fadeblack';
    case 'wipe_left':
      return 'wipeleft';
    case 'wipe_right':
      return 'wiperight';
    default:
      return 'fade';
  }
}

function resolveTargetResolution(
  timeline: TimelineProject,
  options: RenderOptions
): { width: number; height: number } {
  let width = options.width ?? timeline.width ?? 1920;
  let height = options.height ?? timeline.height ?? 1080;

  if (options.resolution && !options.width && !options.height) {
    const shortSide =
      options.resolution === '480p' ? 480 : options.resolution === '720p' ? 720 : 1080;
    const isPortrait = height > width;
    const isSquare = height === width;
    if (isSquare) {
      width = shortSide;
      height = shortSide;
    } else if (isPortrait) {
      width = shortSide;
      height = Math.round((shortSide * timeline.height) / Math.max(1, timeline.width));
    } else {
      height = shortSide;
      width = Math.round((shortSide * timeline.width) / Math.max(1, timeline.height));
    }
  }

  width = Math.max(2, Math.round(width) & ~1);
  height = Math.max(2, Math.round(height) & ~1);
  return { width, height };
}

function buildRenderScriptSh(ffmpegBin: string, ffmpegArgs: readonly string[]): string {
  const lines = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    '# Generated by Seedance Studio FFmpegRenderer',
    `${shellQuote(ffmpegBin)} \\`,
  ];
  for (let i = 0; i < ffmpegArgs.length; i++) {
    const suffix = i < ffmpegArgs.length - 1 ? ' \\' : '';
    lines.push(`  ${shellQuote(ffmpegArgs[i]!)}${suffix}`);
  }
  lines.push('');
  return lines.join('\n');
}

function buildPanFilter(pan: number): string {
  const p = Math.max(-1, Math.min(1, pan));
  const left = p > 0 ? Math.cos((p * Math.PI) / 2) : 1.0;
  const right = p < 0 ? Math.cos((-p * Math.PI) / 2) : 1.0;
  return `pan=stereo|c0=${left.toFixed(4)}*c0|c1=${right.toFixed(4)}*c1`;
}

function buildEqFilters(track: TimelineTrack): string[] {
  const eq = track.eq;
  if (!eq) return [];
  const out: string[] = [];
  if (Math.abs(eq.lowDb) > 0.05) {
    out.push(`bass=g=${eq.lowDb.toFixed(2)}:f=120`);
  }
  if (Math.abs(eq.midDb) > 0.05) {
    out.push(`equalizer=f=1000:t=q:w=1.0:g=${eq.midDb.toFixed(2)}`);
  }
  if (Math.abs(eq.highDb) > 0.05) {
    out.push(`treble=g=${eq.highDb.toFixed(2)}:f=4000`);
  }
  return out;
}

interface SpineSegment {
  kind: 'clip' | 'gap';
  clip?: TimelineClip;
  inputIndex?: number;
  assetKind?: 'image' | 'video';
  hasAudio: boolean;
  durationSec: number;
  vLabel: string;
  aLabel: string;
}

export class FFmpegRenderer {
  private readonly execFile: ExecFileLike;

  constructor(options?: { execFile?: ExecFileLike }) {
    this.execFile = options?.execFile ?? defaultExecFile;
  }

  public async compileFilterGraph(
    timeline: TimelineProject,
    assets: ReadonlyMap<string, TimelineAssetInput> | Record<string, TimelineAssetInput>,
    options: RenderOptions,
    probeOverride?: FfmpegProbeResult
  ): Promise<CompiledFilterGraph> {
    const assetMap =
      assets instanceof Map ? assets : new Map(Object.entries(assets));
    const ffmpegBin = options.ffmpegBin ?? 'ffmpeg';
    const ffprobeBin = options.ffprobeBin ?? 'ffprobe';
    const probe = probeOverride ?? (await probeFfmpeg(ffmpegBin, ffprobeBin, this.execFile));

    const { width: targetWidth, height: targetHeight } = resolveTargetResolution(timeline, options);
    const targetFps = options.fps && options.fps > 0 ? Math.round(options.fps) : timeline.fps;
    const sampleRate = timeline.sampleRate ?? 48000;
    const warnings: string[] = [];
    const filterParts: string[] = [];
    const inputs: CompiledFilterGraph['inputs'] = [];
    const inputPaths: string[] = [];

    // Helper to resolve whether a media asset has audio (probing via ffprobe if omitted)
    const probedAudioCache = new Map<string, boolean>();
    const resolveAssetHasAudio = async (asset: TimelineAssetInput): Promise<boolean> => {
      if (asset.kind === 'image') return false;
      if (asset.kind === 'audio') return true;
      if (asset.hasAudio !== undefined) return asset.hasAudio;
      if (probedAudioCache.has(asset.localPath)) {
        return probedAudioCache.get(asset.localPath)!;
      }
      if (probe.ffprobeAvailable && existsSync(asset.localPath)) {
        try {
          const mp = await probeMediaFile(asset.localPath, ffprobeBin, this.execFile);
          probedAudioCache.set(asset.localPath, mp.hasAudio);
          return mp.hasAudio;
        } catch {
          probedAudioCache.set(asset.localPath, false);
          return false;
        }
      }
      return false;
    };

    // 1. Domain-separated Solo vs Mute precedence
    const videoTracks = timeline.tracks.filter((t) => t.kind === 'video');
    const anyVideoSolo = videoTracks.some((t) => t.solo);
    const isVideoTrackVisible = (t: TimelineTrack): boolean =>
      anyVideoSolo ? t.solo && !t.muted : !t.muted;

    const audioCapableTracks = timeline.tracks.filter((t) => AUDIO_CAPABLE_KINDS.has(t.kind));
    const anyAudioSolo = audioCapableTracks.some((t) => t.solo);
    const isTrackAudible = (t: TimelineTrack): boolean =>
      anyAudioSolo ? t.solo && !t.muted : !t.muted;

    const activeVideoTrack = videoTracks.find((t) => isVideoTrackVisible(t) && t.clips.length > 0);
    const videoAudioAudible = activeVideoTrack ? isTrackAudible(activeVideoTrack) : false;

    // Determine max audio/overlay timeline end
    let maxNonVideoEnd = 0;
    for (const track of timeline.tracks) {
      if (track.kind === 'video') continue;
      for (const clip of track.clips) {
        maxNonVideoEnd = Math.max(maxNonVideoEnd, clip.startSec + clip.durationSec);
      }
    }

    // 2. Build Video Spine
    let currentVLabel = '[vbase]';
    let videoTotalDur = 0;
    const segments: SpineSegment[] = [];

    if (!activeVideoTrack) {
      videoTotalDur = Math.max(maxNonVideoEnd, 1.0);
      warnings.push('EMPTY_VIDEO_TIMELINE: No active video clips; synthesizing black canvas');
      filterParts.push(
        `color=c=black:s=${targetWidth}x${targetHeight}:r=${targetFps}:d=${videoTotalDur.toFixed(6)},format=yuv420p,setsar=1,settb=AVTB[vbase]`
      );
    } else {
      const sortedClips = [...activeVideoTrack.clips].sort((a, b) => a.startSec - b.startSec);
      let cursor = 0;
      let segIdx = 0;

      for (const clip of sortedClips) {
        const asset = clip.assetId ? assetMap.get(clip.assetId) : undefined;
        if (!asset || !existsSync(asset.localPath)) {
          warnings.push(`MISSING_VIDEO_ASSET: Clip "${clip.id}" asset missing; substituting gap`);
          continue;
        }

        if (clip.startSec - cursor > 0.001) {
          const gapDur = clip.startSec - cursor;
          const vLabel = `[vseg_${segIdx}]`;
          const aLabel = `[aseg_${segIdx}]`;
          filterParts.push(
            `color=c=black:s=${targetWidth}x${targetHeight}:r=${targetFps}:d=${gapDur.toFixed(6)},format=yuv420p,setsar=1,settb=AVTB${vLabel}`
          );
          if (videoAudioAudible) {
            filterParts.push(
              `anullsrc=r=${sampleRate}:cl=stereo:d=${gapDur.toFixed(6)},atrim=0:${gapDur.toFixed(6)},asetpts=PTS-STARTPTS${aLabel}`
            );
          }
          segments.push({ kind: 'gap', hasAudio: false, durationSec: gapDur, vLabel, aLabel });
          cursor += gapDur;
          segIdx += 1;
        }

        const hasAudio = await resolveAssetHasAudio(asset);
        const inputIndex = inputs.length;
        inputPaths.push(asset.localPath);
        if (asset.kind === 'image') {
          inputs.push({
            args: ['-loop', '1', '-t', clip.durationSec.toFixed(6), '-i', asset.localPath],
            filePath: asset.localPath,
            kind: 'image',
            hasAudio: false,
          });
        } else {
          inputs.push({
            args: ['-i', asset.localPath],
            filePath: asset.localPath,
            kind: 'video',
            hasAudio,
          });
        }

        const vLabel = `[vseg_${segIdx}]`;
        const aLabel = `[aseg_${segIdx}]`;
        const sourceIn = Math.max(0, clip.sourceInSec ?? 0);
        const sourceOut = clip.sourceOutSec ?? sourceIn + clip.durationSec * clip.speed;
        const scalePad = `scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease,pad=${targetWidth}:${targetHeight}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=${targetFps},format=yuv420p,settb=AVTB`;

        const vFilters: string[] = [];
        if (asset.kind === 'image') {
          vFilters.push(`trim=0:${clip.durationSec.toFixed(6)}`, 'setpts=PTS-STARTPTS', scalePad);
        } else {
          vFilters.push(
            `trim=start=${sourceIn.toFixed(6)}:end=${sourceOut.toFixed(6)}`,
            `setpts=(PTS-STARTPTS)/${clip.speed.toFixed(6)}`,
            scalePad
          );
        }

        // Edge fade-to-black if standalone on first/last clip
        if (segIdx === 0 && clip.transitionIn?.type === 'fade_to_black' && clip.transitionIn.durationSec > 0) {
          const d = Math.min(clip.transitionIn.durationSec, clip.durationSec / 2);
          vFilters.push(`fade=t=in:st=0:d=${d.toFixed(6)}`);
        }
        if (
          clip === sortedClips[sortedClips.length - 1] &&
          clip.transitionOut?.type === 'fade_to_black' &&
          clip.transitionOut.durationSec > 0
        ) {
          const d = Math.min(clip.transitionOut.durationSec, clip.durationSec / 2);
          vFilters.push(`fade=t=out:st=${Math.max(0, clip.durationSec - d).toFixed(6)}:d=${d.toFixed(6)}`);
        }

        filterParts.push(`[${inputIndex}:v]${vFilters.join(',')}${vLabel}`);

        if (videoAudioAudible) {
          if (asset.kind === 'video' && hasAudio) {
            const aFilters: string[] = [
              `aformat=sample_rates=${sampleRate}:channel_layouts=stereo`,
              `atrim=start=${sourceIn.toFixed(6)}:end=${sourceOut.toFixed(6)}`,
              'asetpts=PTS-STARTPTS',
              ...buildAtempoChain(clip.speed),
              `atrim=0:${clip.durationSec.toFixed(6)}`,
              'asetpts=PTS-STARTPTS',
            ];
            if (clip.fadeInSec && clip.fadeInSec > 0) {
              aFilters.push(`afade=t=in:st=0:d=${Math.min(clip.fadeInSec, clip.durationSec).toFixed(6)}`);
            }
            if (clip.fadeOutSec && clip.fadeOutSec > 0) {
              const fo = Math.min(clip.fadeOutSec, clip.durationSec);
              aFilters.push(`afade=t=out:st=${Math.max(0, clip.durationSec - fo).toFixed(6)}:d=${fo.toFixed(6)}`);
            }
            aFilters.push(...buildEqFilters(activeVideoTrack));
            const combinedDb = (clip.volumeDb ?? 0) + activeVideoTrack.volumeDb;
            if (Math.abs(combinedDb) > 0.05) {
              aFilters.push(`volume=${combinedDb.toFixed(2)}dB`);
            }
            const combinedPan = Math.max(-1, Math.min(1, (clip.pan ?? 0) + activeVideoTrack.pan));
            if (Math.abs(combinedPan) > 0.01) {
              aFilters.push(buildPanFilter(combinedPan));
            }
            filterParts.push(`[${inputIndex}:a]${aFilters.join(',')}${aLabel}`);
          } else {
            filterParts.push(
              `anullsrc=r=${sampleRate}:cl=stereo:d=${clip.durationSec.toFixed(6)},atrim=0:${clip.durationSec.toFixed(6)},asetpts=PTS-STARTPTS${aLabel}`
            );
          }
        }

        segments.push({
          kind: 'clip',
          clip,
          inputIndex,
          assetKind: asset.kind === 'image' ? 'image' : 'video',
          hasAudio,
          durationSec: clip.durationSec,
          vLabel,
          aLabel,
        });
        cursor = Math.max(cursor, clip.startSec + clip.durationSec);
        segIdx += 1;
      }

      if (segments.length === 0) {
        videoTotalDur = Math.max(maxNonVideoEnd, 1.0);
        warnings.push('EMPTY_VIDEO_TIMELINE: No valid video assets; synthesizing black canvas');
        filterParts.push(
          `color=c=black:s=${targetWidth}x${targetHeight}:r=${targetFps}:d=${videoTotalDur.toFixed(6)},format=yuv420p,setsar=1,settb=AVTB[vbase]`
        );
      } else {
        currentVLabel = segments[0]!.vLabel;
        let currentALabel = segments[0]!.aLabel;
        let accDur = segments[0]!.durationSec;

        for (let i = 1; i < segments.length; i++) {
          const prev = segments[i - 1]!;
          const cur = segments[i]!;
          const outV = `[vx_${i}]`;
          const outA = `[ax_${i}]`;

          const trans =
            prev.kind === 'clip' && cur.kind === 'clip'
              ? cur.clip?.transitionIn && cur.clip.transitionIn.type !== 'cut'
                ? cur.clip.transitionIn
                : prev.clip?.transitionOut && prev.clip.transitionOut.type !== 'cut'
                  ? prev.clip.transitionOut
                  : undefined
              : undefined;

          if (trans && trans.durationSec > 0) {
            const d = Math.min(trans.durationSec, prev.durationSec / 2, cur.durationSec / 2);
            const offset = Math.max(0, accDur - d);
            const xfadeType = mapXfadeTransition(trans.type);
            filterParts.push(
              `${currentVLabel}${cur.vLabel}xfade=transition=${xfadeType}:duration=${d.toFixed(6)}:offset=${offset.toFixed(6)},settb=AVTB${outV}`
            );
            if (videoAudioAudible) {
              filterParts.push(
                `${currentALabel}${cur.aLabel}acrossfade=d=${d.toFixed(6)}:c1=tri:c2=tri${outA}`
              );
              currentALabel = outA;
            }
            accDur = accDur + cur.durationSec - d;
          } else {
            filterParts.push(`${currentVLabel}${cur.vLabel}concat=n=2:v=1:a=0,settb=AVTB${outV}`);
            if (videoAudioAudible) {
              filterParts.push(`${currentALabel}${cur.aLabel}concat=n=2:v=0:a=1${outA}`);
              currentALabel = outA;
            }
            accDur += cur.durationSec;
          }
          currentVLabel = outV;
        }

        videoTotalDur = accDur;
        if (videoAudioAudible) {
          filterParts.push(`${currentALabel}anull[vaudio]`);
        }
      }
    }

    const totalDurationSec = Math.max(videoTotalDur, maxNonVideoEnd, 0.1);

    // Pad video if audio extends past video spine
    if (totalDurationSec - videoTotalDur > 0.05 && segments.length > 0) {
      const padDur = totalDurationSec - videoTotalDur;
      filterParts.push(
        `color=c=black:s=${targetWidth}x${targetHeight}:r=${targetFps}:d=${padDur.toFixed(6)},format=yuv420p,setsar=1,settb=AVTB[vtail]`
      );
      filterParts.push(`${currentVLabel}[vtail]concat=n=2:v=1:a=0,settb=AVTB[vpad]`);
      currentVLabel = '[vpad]';
    }

    // 3. Burn-in Overlays / Subtitles via drawtext
    const overlayClips: TimelineClip[] = [];
    for (const track of timeline.tracks) {
      if (track.muted) continue;
      for (const clip of track.clips) {
        if (clip.overlay && clip.overlay.text.trim().length > 0) {
          overlayClips.push(clip);
        }
      }
    }
    overlayClips.sort((a, b) => a.startSec - b.startSec);

    if (overlayClips.length > 0) {
      const canDrawtext =
        (probe.filters.includes('drawtext') || !probe.ffmpegAvailable) &&
        Boolean(probe.defaultFontPath || probe.cjkFontPath);
      if (!canDrawtext) {
        warnings.push('DRAWTEXT_UNAVAILABLE: drawtext filter or system font unavailable; skipping text burn-in');
      } else {
        let ovIdx = 0;
        for (const clip of overlayClips) {
          const ov = clip.overlay!;
          const isCjk = /[\u3000-\u9fff\uac00-\ud7af]/.test(ov.text);
          const fontPath = (isCjk ? probe.cjkFontPath : probe.defaultFontPath) ?? probe.defaultFontPath ?? probe.cjkFontPath!;
          const start = clip.startSec.toFixed(3);
          const end = (clip.startSec + clip.durationSec).toFixed(3);
          const fontColor = sanitizeColor(ov.color ?? 'white');

          let fontSize = ov.fontSize ?? Math.round(targetHeight * 0.038);
          let xExpr = '(w-text_w)/2';
          let yExpr = 'h-text_h-48';
          let boxExpr = ':box=1:boxcolor=black@0.6:boxborderw=8';

          if (ov.style === 'title') {
            fontSize = ov.fontSize ?? Math.round(targetHeight * 0.06);
            xExpr = '(w-text_w)/2';
            yExpr = '(h-text_h)/2';
            boxExpr = ov.bgColor ? `:box=1:boxcolor=${sanitizeColor(ov.bgColor)}:boxborderw=10` : '';
          } else if (ov.style === 'lower_third') {
            fontSize = ov.fontSize ?? Math.round(targetHeight * 0.036);
            xExpr = '48';
            yExpr = 'h-text_h-72';
            boxExpr = ':box=1:boxcolor=black@0.65:boxborderw=10';
          }

          if (ov.position === 'top') {
            yExpr = '40';
          } else if (ov.position === 'center') {
            xExpr = '(w-text_w)/2';
            yExpr = '(h-text_h)/2';
          } else if (ov.position === 'bottom_left') {
            xExpr = '48';
            yExpr = 'h-text_h-60';
          }

          const nextLabel = `[vov_${ovIdx}]`;
          filterParts.push(
            `${currentVLabel}drawtext=fontfile=${escapeFilterPath(fontPath)}:expansion=none:text='${escapeDrawtext(ov.text)}':fontcolor=${fontColor}:fontsize=${fontSize}:x=${xExpr}:y=${yExpr}${boxExpr}:enable='between(t,${start},${end})'${nextLabel}`
          );
          currentVLabel = nextLabel;
          ovIdx += 1;

          if (ov.subtext && ov.subtext.trim().length > 0) {
            const subLabel = `[vov_${ovIdx}]`;
            const subSize = Math.max(12, Math.round(fontSize * 0.72));
            filterParts.push(
              `${currentVLabel}drawtext=fontfile=${escapeFilterPath(fontPath)}:expansion=none:text='${escapeDrawtext(ov.subtext)}':fontcolor=${fontColor}:fontsize=${subSize}:x=${xExpr}:y=h-text_h-24:box=1:boxcolor=black@0.55:boxborderw=6:enable='between(t,${start},${end})'${subLabel}`
            );
            currentVLabel = subLabel;
            ovIdx += 1;
          }
        }
      }
    }

    const finalVLabel = '[vout]';
    filterParts.push(`${currentVLabel}format=yuv420p${finalVLabel}`);

    // 4. Multi-Track Audio Mixing Graph
    filterParts.push(
      `anullsrc=r=${sampleRate}:cl=stereo:d=${totalDurationSec.toFixed(6)},atrim=0:${totalDurationSec.toFixed(6)},asetpts=PTS-STARTPTS[abase]`
    );

    const mixInputs: string[] = ['[abase]'];
    if (videoAudioAudible && segments.length > 0) {
      mixInputs.push('[vaudio]');
    }

    let audioBranchIdx = 0;
    for (const track of timeline.tracks) {
      if (!DEDICATED_AUDIO_KINDS.has(track.kind)) continue;
      if (!isTrackAudible(track)) continue;

      for (const clip of track.clips) {
        const asset = clip.assetId ? assetMap.get(clip.assetId) : undefined;
        if (!asset || !existsSync(asset.localPath)) {
          warnings.push(`MISSING_AUDIO_ASSET: Clip "${clip.id}" asset missing; skipping`);
          continue;
        }
        const hasAudio = await resolveAssetHasAudio(asset);
        if (!hasAudio) continue;

        const inputIdx = inputs.length;
        inputPaths.push(asset.localPath);
        inputs.push({
          args: ['-i', asset.localPath],
          filePath: asset.localPath,
          kind: asset.kind,
          hasAudio: true,
        });

        const sourceIn = Math.max(0, clip.sourceInSec ?? 0);
        const sourceOut = clip.sourceOutSec ?? sourceIn + clip.durationSec * clip.speed;
        const aLabel = `[aclip_${audioBranchIdx}]`;
        const chain: string[] = [
          `aformat=sample_rates=${sampleRate}:channel_layouts=stereo`,
          `atrim=start=${sourceIn.toFixed(6)}:end=${sourceOut.toFixed(6)}`,
          'asetpts=PTS-STARTPTS',
          ...buildAtempoChain(clip.speed),
          `atrim=0:${clip.durationSec.toFixed(6)}`,
          'asetpts=PTS-STARTPTS',
        ];
        if (clip.fadeInSec && clip.fadeInSec > 0) {
          chain.push(`afade=t=in:st=0:d=${Math.min(clip.fadeInSec, clip.durationSec).toFixed(6)}`);
        }
        if (clip.fadeOutSec && clip.fadeOutSec > 0) {
          const fo = Math.min(clip.fadeOutSec, clip.durationSec);
          chain.push(`afade=t=out:st=${Math.max(0, clip.durationSec - fo).toFixed(6)}:d=${fo.toFixed(6)}`);
        }
        chain.push(...buildEqFilters(track));
        const combinedDb = (clip.volumeDb ?? 0) + track.volumeDb;
        if (Math.abs(combinedDb) > 0.05) {
          chain.push(`volume=${combinedDb.toFixed(2)}dB`);
        }
        const combinedPan = Math.max(-1, Math.min(1, (clip.pan ?? 0) + track.pan));
        if (Math.abs(combinedPan) > 0.01) {
          chain.push(buildPanFilter(combinedPan));
        }
        const delayMs = Math.max(0, Math.round(clip.startSec * 1000));
        if (delayMs > 0) {
          chain.push(`adelay=${delayMs}:all=1`);
        }

        filterParts.push(`[${inputIdx}:a]${chain.join(',')}${aLabel}`);
        mixInputs.push(aLabel);
        audioBranchIdx += 1;
      }
    }

    let finalALabel = '[abase]';
    if (mixInputs.length > 1) {
      finalALabel = '[aout]';
      filterParts.push(
        `${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=first:normalize=0:dropout_transition=0,atrim=0:${totalDurationSec.toFixed(6)},asetpts=PTS-STARTPTS${finalALabel}`
      );
    }

    const filterComplex = filterParts.join(';\n');
    const ffmpegArgs: string[] = ['-y'];
    for (const inp of inputs) {
      ffmpegArgs.push(...inp.args);
    }
    ffmpegArgs.push(
      '-filter_complex',
      filterComplex,
      '-map',
      finalVLabel,
      '-map',
      finalALabel,
      '-c:v',
      'libx264',
      '-preset',
      options.preset ?? 'veryfast',
      '-crf',
      String(options.crf ?? 23),
      '-pix_fmt',
      'yuv420p',
      '-r',
      String(targetFps),
      '-c:a',
      'aac',
      '-b:a',
      options.audioBitrate ?? '192k',
      '-ar',
      String(sampleRate),
      '-ac',
      '2',
      '-movflags',
      '+faststart',
      options.outputPath
    );

    const renderScriptSh = buildRenderScriptSh(ffmpegBin, ffmpegArgs);

    return {
      inputs,
      filterComplex,
      videoMap: finalVLabel,
      audioMap: finalALabel,
      ffmpegArgs,
      renderScriptSh,
      totalDurationSec,
      targetWidth,
      targetHeight,
      targetFps,
      sampleRate,
      warnings,
      inputPaths,
    };
  }

  public async render(
    timeline: TimelineProject,
    assets: ReadonlyMap<string, TimelineAssetInput> | Record<string, TimelineAssetInput>,
    options: RenderOptions
  ): Promise<RenderResult> {
    const ffmpegBin = options.ffmpegBin ?? 'ffmpeg';
    const ffprobeBin = options.ffprobeBin ?? 'ffprobe';

    const probe = await probeFfmpeg(ffmpegBin, ffprobeBin, this.execFile);
    const compiled = await this.compileFilterGraph(timeline, assets, options, probe);

    // Source-file immutability guard BEFORE touching disk or spawning ffmpeg
    assertOutputDoesNotOverwriteInputs(options.outputPath, compiled.inputPaths);

    if (options.scriptPath) {
      await mkdir(path.dirname(options.scriptPath), { recursive: true });
      await writeFile(options.scriptPath, compiled.renderScriptSh, { encoding: 'utf8', mode: 0o755 });
    }

    if (options.skipExecute) {
      return {
        ok: true,
        engine: probe.ffmpegAvailable ? 'ffmpeg' : 'fallback',
        outputPath: options.outputPath,
        scriptPath: options.scriptPath,
        renderScriptSh: compiled.renderScriptSh,
        filterComplex: compiled.filterComplex,
        ffmpegArgs: compiled.ffmpegArgs,
        warnings: compiled.warnings,
        diagnostics: {
          ffmpegAvailable: probe.ffmpegAvailable,
          ffprobeAvailable: probe.ffprobeAvailable,
          ffmpegVersion: probe.ffmpegVersion,
          message: 'Compile-only dry run (skipExecute=true)',
        },
      };
    }

    if (!probe.ffmpegAvailable) {
      return {
        ok: false,
        engine: 'fallback',
        scriptPath: options.scriptPath,
        renderScriptSh: compiled.renderScriptSh,
        filterComplex: compiled.filterComplex,
        ffmpegArgs: compiled.ffmpegArgs,
        warnings: [...compiled.warnings, 'FFMPEG_MISSING: ffmpeg binary not found; emitted standalone .sh render script'],
        diagnostics: {
          ffmpegAvailable: false,
          ffprobeAvailable: probe.ffprobeAvailable,
          errorCode: 'FFMPEG_MISSING',
          message: `ffmpeg binary "${ffmpegBin}" is not available; use the generated renderScriptSh on a machine with FFmpeg`,
        },
      };
    }

    await mkdir(path.dirname(options.outputPath), { recursive: true });

    try {
      const execRes = await this.execFile(ffmpegBin, compiled.ffmpegArgs, {
        timeout: 180_000,
        maxBuffer: 10 * 1024 * 1024,
      });

      let mediaProbe: MediaFileProbe | undefined;
      if (probe.ffprobeAvailable) {
        mediaProbe = await probeMediaFile(options.outputPath, ffprobeBin, this.execFile);
      }

      return {
        ok: true,
        engine: 'ffmpeg',
        outputPath: options.outputPath,
        scriptPath: options.scriptPath,
        renderScriptSh: compiled.renderScriptSh,
        filterComplex: compiled.filterComplex,
        ffmpegArgs: compiled.ffmpegArgs,
        probe: mediaProbe,
        warnings: compiled.warnings,
        diagnostics: {
          ffmpegAvailable: true,
          ffprobeAvailable: probe.ffprobeAvailable,
          ffmpegVersion: probe.ffmpegVersion,
          exitCode: 0,
          stderr: execRes.stderr.slice(-1000),
        },
      };
    } catch (err) {
      const e = err as Error & { exitCode?: number | null; stderr?: string };
      return {
        ok: false,
        engine: 'fallback',
        scriptPath: options.scriptPath,
        renderScriptSh: compiled.renderScriptSh,
        filterComplex: compiled.filterComplex,
        ffmpegArgs: compiled.ffmpegArgs,
        warnings: compiled.warnings,
        diagnostics: {
          ffmpegAvailable: true,
          ffprobeAvailable: probe.ffprobeAvailable,
          ffmpegVersion: probe.ffmpegVersion,
          exitCode: e.exitCode ?? 1,
          stderr: e.stderr?.slice(-2000),
          errorCode: 'FFMPEG_RENDER_FAILED',
          message: e.message,
        },
      };
    }
  }
}
