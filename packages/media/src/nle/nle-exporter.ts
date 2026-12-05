import path from 'node:path';
import {
  secondsToFrames,
  secondsToTimecode,
  type TimelineClip,
  type TimelineProject,
  type TimelineTrack,
} from '@seedance/core';
import { escapeXml } from '../utils/xml.js';

export interface ExportAssetMeta {
  assetId: string;
  filename: string;
  url?: string;
  localPath?: string;
  durationSec?: number;
  width?: number;
  height?: number;
  hasVideo?: boolean;
  hasAudio?: boolean;
  sampleRate?: number;
  channels?: number;
}

export type AssetLookup = ReadonlyMap<string, ExportAssetMeta> | Record<string, ExportAssetMeta>;

function toAssetMap(assets?: AssetLookup): Map<string, ExportAssetMeta> {
  if (!assets) return new Map();
  return assets instanceof Map ? new Map(assets) : new Map(Object.entries(assets));
}

function toTargetUrl(asset: ExportAssetMeta | undefined, fallbackName: string): string {
  if (asset?.localPath) {
    const resolved = path.resolve(asset.localPath);
    return `file://${encodeURI(resolved)}`;
  }
  if (asset?.url) return asset.url;
  return `file:///media/${encodeURIComponent(fallbackName)}`;
}

/**
 * Formats seconds into an exact FCPXML rational time string (never emitting /0s or floats).
 */
export function toFcpxmlRational(seconds: number, fps: number): string {
  const safeFps = Number.isInteger(fps) && fps > 0 ? fps : 24;
  const frames = Math.max(0, Math.round(seconds * safeFps));
  return frames === 0 ? '0s' : `${frames}/${safeFps}s`;
}

/**
 * Converts an arbitrary string into a deterministic CMX 3600 reel ID strictly matching /^[A-Z0-9]{1,8}$/.
 */
export function toEdlReelId(seed: string, fallbackIndex: number): string {
  const cleaned = seed.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  if (cleaned.length > 0) return cleaned;
  return `REEL${String(fallbackIndex).padStart(4, '0')}`.slice(0, 8);
}

/**
 * Formats seconds into an exact SubRip timestamp (HH:MM:SS,mmm) using integer millisecond math
 * to prevent floating-point rollover (e.g. 0.9999 -> 00:00:01,000).
 */
export function formatSrtTimestamp(seconds: number): string {
  const totalMs = Math.max(0, Math.round(seconds * 1000));
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const ss = totalSec % 60;
  const mm = Math.floor(totalSec / 60) % 60;
  const hh = Math.floor(totalSec / 3600);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function rationalTime(value: number, rate: number) {
  return {
    OTIO_SCHEMA: 'RationalTime.1',
    rate,
    value,
  };
}

function timeRange(startValue: number, durationValue: number, rate: number) {
  return {
    OTIO_SCHEMA: 'TimeRange.1',
    start_time: rationalTime(startValue, rate),
    duration: rationalTime(Math.max(0, durationValue), rate),
  };
}

export class NLEExporter {
  /**
   * Exports timeline as OpenTimelineIO (.otio) v0.18.1 JSON.
   */
  public exportOtio(timeline: TimelineProject, assets?: AssetLookup): string {
    const assetMap = toAssetMap(assets);
    const fps = timeline.fps || 24;

    const otioTracks = timeline.tracks.map((track) => {
      const sorted = [...track.clips].sort((a, b) => a.startSec - b.startSec);
      const otioKind =
        track.kind === 'video' || track.kind === 'subtitle' || track.kind === 'overlay'
          ? 'Video'
          : 'Audio';

      const children: Array<Record<string, unknown>> = [];
      let cursorFrames = 0;

      for (let i = 0; i < sorted.length; i++) {
        const clip = sorted[i]!;
        const startFrames = secondsToFrames(clip.startSec, fps);
        const durFrames = Math.max(1, secondsToFrames(clip.durationSec, fps));
        const sourceInFrames = secondsToFrames(clip.sourceInSec ?? 0, fps);
        const sourceOutSec = clip.sourceOutSec ?? clip.sourceInSec + clip.durationSec * clip.speed;
        const sourceSpanFrames = Math.max(
          1,
          secondsToFrames(Math.max(0.04, sourceOutSec - (clip.sourceInSec ?? 0)), fps)
        );

        if (startFrames > cursorFrames) {
          children.push({
            OTIO_SCHEMA: 'Gap.1',
            name: '',
            source_range: timeRange(0, startFrames - cursorFrames, fps),
            effects: [],
            markers: [],
            metadata: {},
          });
          cursorFrames = startFrames;
        }

        // Insert Transition.1 between adjacent clips if configured
        const prevClip = i > 0 ? sorted[i - 1] : undefined;
        const boundaryTrans =
          prevClip && Math.abs(clip.startSec - (prevClip.startSec + prevClip.durationSec)) < 0.05
            ? clip.transitionIn && clip.transitionIn.type !== 'cut'
              ? clip.transitionIn
              : prevClip.transitionOut && prevClip.transitionOut.type !== 'cut'
                ? prevClip.transitionOut
                : undefined
            : undefined;

        if (boundaryTrans && boundaryTrans.durationSec > 0) {
          const totalTransFrames = Math.max(1, secondsToFrames(boundaryTrans.durationSec, fps));
          const inFrames = Math.floor(totalTransFrames / 2);
          const outFrames = Math.max(1, totalTransFrames - inFrames);
          const otioTransType =
            boundaryTrans.type === 'wipe_left' || boundaryTrans.type === 'wipe_right'
              ? 'Custom_Transition'
              : 'SMPTE_Dissolve';
          children.push({
            OTIO_SCHEMA: 'Transition.1',
            name: boundaryTrans.type,
            transition_type: otioTransType,
            in_offset: rationalTime(inFrames, fps),
            out_offset: rationalTime(outFrames, fps),
            metadata: {
              seedance_studio: {
                transitionType: boundaryTrans.type,
                durationSec: boundaryTrans.durationSec,
              },
            },
          });
        }

        const asset = clip.assetId ? assetMap.get(clip.assetId) : undefined;
        const availFrames = Math.max(
          sourceInFrames + sourceSpanFrames,
          asset?.durationSec ? secondsToFrames(asset.durationSec, fps) : sourceInFrames + sourceSpanFrames
        );

        const mediaReference = asset
          ? {
              OTIO_SCHEMA: 'ExternalReference.1',
              name: asset.filename,
              target_url: toTargetUrl(asset, asset.filename),
              available_range: timeRange(0, availFrames, fps),
              metadata: {},
            }
          : {
              OTIO_SCHEMA: 'MissingReference.1',
              name: clip.label,
              metadata: {},
            };

        const effects: Array<Record<string, unknown>> = [];
        if (Math.abs(clip.speed - 1.0) > 1e-4) {
          effects.push({
            OTIO_SCHEMA: 'LinearTimeWarp.1',
            name: 'Speed',
            effect_name: 'LinearTimeWarp',
            time_scalar: clip.speed,
            metadata: {},
          });
        }

        children.push({
          OTIO_SCHEMA: 'Clip.2',
          name: clip.label,
          source_range: timeRange(sourceInFrames, sourceSpanFrames, fps),
          media_reference: mediaReference,
          effects,
          markers: [],
          metadata: {
            seedance_studio: {
              clipId: clip.id,
              shotId: clip.shotId,
              assetId: clip.assetId,
              speed: clip.speed,
              volumeDb: clip.volumeDb,
              pan: clip.pan,
              overlay: clip.overlay,
            },
          },
        });

        cursorFrames = Math.max(cursorFrames, startFrames + durFrames);
      }

      return {
        OTIO_SCHEMA: 'Track.1',
        name: track.name,
        kind: otioKind,
        children,
        effects: [],
        markers: [],
        metadata: {
          seedance_studio: {
            trackId: track.id,
            trackKind: track.kind,
            muted: track.muted,
            solo: track.solo,
            locked: track.locked,
            volumeDb: track.volumeDb,
            pan: track.pan,
            eq: track.eq,
          },
        },
      };
    });

    const markers = timeline.markers.map((m) => ({
      OTIO_SCHEMA: 'Marker.2',
      name: m.label,
      color: (m.color ?? 'GREEN').toUpperCase(),
      marked_range: timeRange(secondsToFrames(m.timeSec, fps), 1, fps),
      metadata: {
        seedance_studio: {
          markerId: m.id,
          cueId: m.cueId,
        },
      },
    }));

    const doc = {
      OTIO_SCHEMA: 'Timeline.1',
      name: timeline.name,
      global_start_time: rationalTime(0, fps),
      tracks: {
        OTIO_SCHEMA: 'Stack.1',
        name: 'tracks',
        children: otioTracks,
        effects: [],
        markers,
        metadata: {},
      },
      metadata: {
        seedance_studio: {
          schema_version: '0.18.1',
          timelineId: timeline.id,
          projectId: timeline.projectId,
          width: timeline.width,
          height: timeline.height,
          fps,
          sampleRate: timeline.sampleRate,
          revision: timeline.revision,
        },
      },
    };

    return JSON.stringify(doc, null, 2);
  }

  /**
   * Exports timeline as Final Cut Pro XML (.fcpxml) v1.11.
   */
  public exportFcpxml(timeline: TimelineProject, assets?: AssetLookup): string {
    const assetMap = toAssetMap(assets);
    const fps = timeline.fps || 24;
    const sampleRate = timeline.sampleRate || 48000;

    // Collect unique asset resources
    const refIdByAssetId = new Map<string, string>();
    const resourceLines: string[] = [
      `    <format id="r1" name="FFVideoFormat${timeline.height}p${fps}" frameDuration="1/${fps}s" width="${timeline.width}" height="${timeline.height}" colorSpace="1-1-1 (Rec. 709)"/>`,
    ];

    let nextResNum = 2;
    let needsTitleEffect = false;

    for (const track of timeline.tracks) {
      for (const clip of track.clips) {
        if (clip.overlay?.text) needsTitleEffect = true;
        if (!clip.assetId || refIdByAssetId.has(clip.assetId)) continue;
        const refId = `r${nextResNum++}`;
        refIdByAssetId.set(clip.assetId, refId);
        const meta = assetMap.get(clip.assetId);
        const isVideoTrack = track.kind === 'video';
        const hasVideo = meta?.hasVideo ?? isVideoTrack;
        const hasAudio = meta?.hasAudio ?? true;
        const durSec = meta?.durationSec ?? Math.max(clip.durationSec * clip.speed + clip.sourceInSec, 1);
        const filename = meta?.filename ?? `${clip.assetId}.${isVideoTrack ? 'mp4' : 'wav'}`;
        const src = toTargetUrl(meta, filename);
        resourceLines.push(
          `    <asset id="${refId}" name="${escapeXml(filename)}" uid="${escapeXml(clip.assetId)}" start="0s" duration="${toFcpxmlRational(durSec, fps)}" hasVideo="${hasVideo ? '1' : '0'}" hasAudio="${hasAudio ? '1' : '0'}" format="r1" audioSources="${hasAudio ? '1' : '0'}" audioChannels="${meta?.channels ?? 2}" audioRate="${meta?.sampleRate ?? sampleRate}">` +
            `<media-rep kind="original-media" src="${escapeXml(src)}"/>` +
            `</asset>`
        );
      }
    }

    const titleEffectId = `r${nextResNum++}`;
    if (needsTitleEffect) {
      resourceLines.push(
        `    <effect id="${titleEffectId}" name="Basic Title" uid=".../Titles.localized/Bumper:Opener.localized/Basic Title.localized/Basic Title.moti"/>`
      );
    }

    // Build attached audio lane elements and subtitle/overlay title elements
    const audioTracks = timeline.tracks.filter(
      (t) =>
        t.kind === 'dialogue' ||
        t.kind === 'sfx' ||
        t.kind === 'ambience' ||
        t.kind === 'music' ||
        t.kind === 'master_mix'
    );
    const attachedLines: string[] = [];

    audioTracks.forEach((track, idx) => {
      const lane = -(idx + 1);
      const sorted = [...track.clips].sort((a, b) => a.startSec - b.startSec);
      for (const clip of sorted) {
        const refId = clip.assetId ? refIdByAssetId.get(clip.assetId) : undefined;
        if (!refId) continue;
        attachedLines.push(
          `              <asset-clip ref="${refId}" lane="${lane}" name="${escapeXml(clip.label)}" offset="${toFcpxmlRational(clip.startSec, fps)}" duration="${toFcpxmlRational(clip.durationSec, fps)}" start="${toFcpxmlRational(clip.sourceInSec, fps)}"/>`
        );
      }
    });

    let titleStyleCounter = 1;
    for (const track of timeline.tracks) {
      for (const clip of track.clips) {
        if (!clip.overlay?.text) continue;
        const tsId = `ts${titleStyleCounter++}`;
        const fullText = clip.overlay.subtext
          ? `${clip.overlay.text}\n${clip.overlay.subtext}`
          : clip.overlay.text;
        attachedLines.push(
          `              <title ref="${titleEffectId}" lane="1" name="${escapeXml(clip.label)}" offset="${toFcpxmlRational(clip.startSec, fps)}" duration="${toFcpxmlRational(clip.durationSec, fps)}" start="0s">` +
            `<text><text-style ref="${tsId}">${escapeXml(fullText)}</text-style></text>` +
            `<text-style-def id="${tsId}"><text-style font="Helvetica" fontSize="${clip.overlay.fontSize ?? 42}" fontColor="1 1 1 1" alignment="center"/></text-style-def>` +
            `</title>`
        );
      }
    }

    for (const marker of timeline.markers) {
      attachedLines.push(
        `              <marker start="${toFcpxmlRational(marker.timeSec, fps)}" duration="1/${fps}s" value="${escapeXml(marker.label)}"/>`
      );
    }

    // Build video spine
    const primaryVideo: TimelineTrack | undefined = timeline.tracks.find(
      (t) => t.kind === 'video' && t.clips.length > 0
    );
    const spineLines: string[] = [];
    let totalDurSec = 0;

    if (!primaryVideo) {
      // Non-empty <event> and <spine> guard
      const maxOther = timeline.tracks
        .flatMap((t) => t.clips)
        .reduce((m, c) => Math.max(m, c.startSec + c.durationSec), 0);
      totalDurSec = Math.max(maxOther, 1 / fps);
      if (attachedLines.length > 0) {
        spineLines.push(
          `            <gap name="Slug" offset="0s" duration="${toFcpxmlRational(totalDurSec, fps)}" start="0s">`,
          ...attachedLines,
          `            </gap>`
        );
      } else {
        spineLines.push(
          `            <gap name="Slug" offset="0s" duration="${toFcpxmlRational(totalDurSec, fps)}" start="0s"/>`
        );
      }
    } else {
      const sorted = [...primaryVideo.clips].sort((a, b) => a.startSec - b.startSec);
      let cursorSec = 0;
      let attachedEmitted = false;

      for (let i = 0; i < sorted.length; i++) {
        const clip = sorted[i]!;
        if (clip.startSec - cursorSec > 1 / (fps * 2)) {
          const gapDur = clip.startSec - cursorSec;
          if (!attachedEmitted && attachedLines.length > 0) {
            attachedEmitted = true;
            spineLines.push(
              `            <gap name="Gap" offset="${toFcpxmlRational(cursorSec, fps)}" duration="${toFcpxmlRational(gapDur, fps)}" start="0s">`,
              ...attachedLines,
              `            </gap>`
            );
          } else {
            spineLines.push(
              `            <gap name="Gap" offset="${toFcpxmlRational(cursorSec, fps)}" duration="${toFcpxmlRational(gapDur, fps)}" start="0s"/>`
            );
          }
          cursorSec = clip.startSec;
        }

        // Transition between previous clip and current clip
        const prevClip = i > 0 ? sorted[i - 1] : undefined;
        const trans =
          prevClip && Math.abs(clip.startSec - (prevClip.startSec + prevClip.durationSec)) < 0.05
            ? clip.transitionIn && clip.transitionIn.type !== 'cut'
              ? clip.transitionIn
              : prevClip.transitionOut && prevClip.transitionOut.type !== 'cut'
                ? prevClip.transitionOut
                : undefined
            : undefined;
        if (trans && trans.durationSec > 0) {
          const transOffset = Math.max(0, clip.startSec - trans.durationSec / 2);
          spineLines.push(
            `            <transition name="${escapeXml(trans.type)}" offset="${toFcpxmlRational(transOffset, fps)}" duration="${toFcpxmlRational(trans.durationSec, fps)}"/>`
          );
        }

        const refId = clip.assetId ? refIdByAssetId.get(clip.assetId) : undefined;
        const innerLines: string[] = [];
        if (Math.abs(clip.speed - 1.0) > 1e-4) {
          const sourceOut = clip.sourceOutSec ?? clip.sourceInSec + clip.durationSec * clip.speed;
          innerLines.push(
            `              <timeMap><timept time="0s" value="${toFcpxmlRational(clip.sourceInSec, fps)}" interp="linear"/><timept time="${toFcpxmlRational(clip.durationSec, fps)}" value="${toFcpxmlRational(sourceOut, fps)}" interp="linear"/></timeMap>`
          );
        }
        if (!attachedEmitted && attachedLines.length > 0) {
          attachedEmitted = true;
          innerLines.push(...attachedLines);
        }

        if (refId) {
          if (innerLines.length > 0) {
            spineLines.push(
              `            <asset-clip ref="${refId}" name="${escapeXml(clip.label)}" offset="${toFcpxmlRational(clip.startSec, fps)}" duration="${toFcpxmlRational(clip.durationSec, fps)}" start="${toFcpxmlRational(clip.sourceInSec, fps)}">`,
              ...innerLines,
              `            </asset-clip>`
            );
          } else {
            spineLines.push(
              `            <asset-clip ref="${refId}" name="${escapeXml(clip.label)}" offset="${toFcpxmlRational(clip.startSec, fps)}" duration="${toFcpxmlRational(clip.durationSec, fps)}" start="${toFcpxmlRational(clip.sourceInSec, fps)}"/>`
            );
          }
        } else {
          if (innerLines.length > 0) {
            spineLines.push(
              `            <gap name="${escapeXml(clip.label)}" offset="${toFcpxmlRational(clip.startSec, fps)}" duration="${toFcpxmlRational(clip.durationSec, fps)}" start="0s">`,
              ...innerLines,
              `            </gap>`
            );
          } else {
            spineLines.push(
              `            <gap name="${escapeXml(clip.label)}" offset="${toFcpxmlRational(clip.startSec, fps)}" duration="${toFcpxmlRational(clip.durationSec, fps)}" start="0s"/>`
            );
          }
        }

        cursorSec = Math.max(cursorSec, clip.startSec + clip.durationSec);
      }

      totalDurSec = Math.max(
        cursorSec,
        timeline.tracks
          .flatMap((t) => t.clips)
          .reduce((m, c) => Math.max(m, c.startSec + c.durationSec), 0)
      );
    }

    return [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<!DOCTYPE fcpxml>`,
      `<fcpxml version="1.11">`,
      `  <resources>`,
      ...resourceLines,
      `  </resources>`,
      `  <library>`,
      `    <event name="${escapeXml(timeline.name)}">`,
      `      <project name="${escapeXml(timeline.name)}">`,
      `        <sequence format="r1" duration="${toFcpxmlRational(totalDurSec, fps)}" tcStart="0s" tcFormat="NDF">`,
      `          <spine>`,
      ...spineLines,
      `          </spine>`,
      `        </sequence>`,
      `      </project>`,
      `    </event>`,
      `  </library>`,
      `</fcpxml>`,
      '',
    ].join('\n');
  }

  /**
   * Exports timeline as CMX 3600 EDL (.edl) using @seedance/core SMPTE timecodes.
   */
  public exportEdl(timeline: TimelineProject, assets?: AssetLookup): string {
    const assetMap = toAssetMap(assets);
    const fps = timeline.fps || 24;
    const safeTitle =
      timeline.name
        .toUpperCase()
        .replace(/[^A-Z0-9 _-]/g, '')
        .trim() || 'SEEDANCE_TIMELINE';

    const lines: string[] = [`TITLE: ${safeTitle}`, 'FCM: NON-DROP FRAME', ''];

    const primaryVideo = timeline.tracks.find((t) => t.kind === 'video' && t.clips.length > 0);
    const audioTracks = timeline.tracks.filter(
      (t) =>
        (t.kind === 'dialogue' ||
          t.kind === 'sfx' ||
          t.kind === 'ambience' ||
          t.kind === 'music' ||
          t.kind === 'master_mix') &&
        t.clips.length > 0
    );

    const events: Array<{
      clip: TimelineClip;
      channel: 'V' | 'AA/V' | 'AA';
      prevClip?: TimelineClip;
    }> = [];

    if (primaryVideo) {
      const sorted = [...primaryVideo.clips].sort((a, b) => a.startSec - b.startSec);
      sorted.forEach((clip, idx) => {
        const meta = clip.assetId ? assetMap.get(clip.assetId) : undefined;
        events.push({
          clip,
          channel: meta?.hasAudio ? 'AA/V' : 'V',
          prevClip: idx > 0 ? sorted[idx - 1] : undefined,
        });
      });
    } else if (audioTracks.length > 0) {
      for (const track of audioTracks) {
        const sorted = [...track.clips].sort((a, b) => a.startSec - b.startSec);
        for (const clip of sorted) {
          events.push({ clip, channel: 'AA' });
        }
      }
    }

    if (events.length === 0) {
      lines.push('* EMPTY TIMELINE', '');
      return lines.join('\n');
    }

    let eventNum = 1;
    for (const ev of events) {
      const { clip, channel, prevClip } = ev;
      const meta = clip.assetId ? assetMap.get(clip.assetId) : undefined;
      const filename = meta?.filename ?? clip.label;
      const reelId = toEdlReelId(clip.assetId ?? filename, eventNum).padEnd(8, ' ');
      const chPad = channel.padEnd(5, ' ');
      const srcIn = secondsToTimecode(clip.sourceInSec ?? 0, fps);
      const srcOutSec = clip.sourceOutSec ?? (clip.sourceInSec ?? 0) + clip.durationSec * clip.speed;
      const srcOut = secondsToTimecode(srcOutSec, fps);
      const recIn = secondsToTimecode(clip.startSec, fps);
      const recOut = secondsToTimecode(clip.startSec + clip.durationSec, fps);

      const trans =
        prevClip && clip.transitionIn && clip.transitionIn.type !== 'cut' && clip.transitionIn.durationSec > 0
          ? clip.transitionIn
          : prevClip?.transitionOut && prevClip.transitionOut.type !== 'cut' && prevClip.transitionOut.durationSec > 0
            ? prevClip.transitionOut
            : undefined;

      const evStr = String(eventNum).padStart(3, '0');
      if (trans) {
        const transFrames = String(
          Math.max(1, Math.min(999, secondsToFrames(trans.durationSec, fps)))
        ).padStart(3, '0');
        const editCode =
          trans.type === 'wipe_left'
            ? `W001 ${transFrames}`
            : trans.type === 'wipe_right'
              ? `W002 ${transFrames}`
              : `D    ${transFrames}`;
        lines.push(`${evStr}  ${reelId} ${chPad} ${editCode} ${srcIn} ${srcOut} ${recIn} ${recOut}`);
      } else {
        lines.push(`${evStr}  ${reelId} ${chPad} C        ${srcIn} ${srcOut} ${recIn} ${recOut}`);
      }

      const safeMetaFilename = meta?.filename?.replace(/[\r\n]+/g, ' ').trim();
      const safeLabel = (clip.label ?? '').replace(/[\r\n]+/g, ' ').trim();
      const isSyntheticAssetFilename =
        Boolean(safeMetaFilename) && /^(?:job|asset|local)_/i.test(safeMetaFilename!);
      const primaryClipName =
        isSyntheticAssetFilename && safeLabel && safeLabel !== 'Clip'
          ? safeLabel
          : safeMetaFilename || safeLabel || 'CLIP';
      lines.push(`* FROM CLIP NAME: ${primaryClipName}`);
      if (safeLabel && safeLabel !== primaryClipName && safeLabel !== 'Clip' && safeLabel !== clip.id) {
        lines.push(`* COMMENT: ${safeLabel}`);
      }
      if (Math.abs(clip.speed - 1.0) > 1e-4) {
        lines.push(`* SPEED: ${clip.speed.toFixed(2)}X`);
      }
      lines.push('');
      eventNum += 1;
    }

    return lines.join('\n');
  }

  /**
   * Exports subtitle/overlay clips as SubRip (.srt).
   */
  public exportSrt(timeline: TimelineProject): string {
    const cues: TimelineClip[] = [];
    for (const track of timeline.tracks) {
      if (track.muted) continue;
      for (const clip of track.clips) {
        if (clip.overlay && clip.overlay.text.trim().length > 0) {
          cues.push(clip);
        }
      }
    }

    if (cues.length === 0) return '';

    cues.sort((a, b) => {
      if (Math.abs(a.startSec - b.startSec) > 1e-6) return a.startSec - b.startSec;
      return a.id.localeCompare(b.id);
    });

    const sanitizeSrtText = (raw: string): string =>
      raw
        .replace(/\r\n?/g, '\n')
        .replace(/\n(?:[ \t]*\n)+/g, '\n')
        .trim();

    return (
      cues
        .map((clip, idx) => {
          const start = formatSrtTimestamp(clip.startSec);
          const end = formatSrtTimestamp(clip.startSec + clip.durationSec);
          const mainText = sanitizeSrtText(clip.overlay!.text);
          const subText = clip.overlay!.subtext ? sanitizeSrtText(clip.overlay!.subtext) : '';
          const body = subText ? `${mainText}\n${subText}` : mainText;
          return `${idx + 1}\n${start} --> ${end}\n${body}`;
        })
        .join('\n\n') + '\n'
    );
  }
}
